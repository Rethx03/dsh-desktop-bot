import { AsyncLocalStorage } from 'node:async_hooks';

const OUTPUT_LIMIT = 12_000;
const JOB_STATUS = { running: 'run', stopping: 'run', completed: 'ok', failed: 'fail', killed: 'idle' };
const WORKFLOW_STATUS = { completed: 'ok', error: 'fail', cancelled: 'idle' };
const STEP_STATUS = { completed: 'done', failed: 'fail', cancelled: 'fail' };
const GOAL_STATUS = { active: 'run', paused: 'paused', blocked: 'fail', complete: 'ok' };

/** Native streams belong to a DSH session and can outlive a host execute request. */
export class FeatureBridge {
  #ctx;
  #send;
  #log;
  #sessions = new Map();
  #scope = new AsyncLocalStorage();
  #dispose = [];

  constructor(ctx, send, log) {
    this.#ctx = ctx;
    this.#send = send;
    this.#log = log;
  }

  start() {
    const on = (event, cb) => this.#dispose.push(this.#ctx.on(event, cb, { global: true }));
    on('session/event', (session, event) => this.#sessionEvent(this.#sessions.get(String(session.id)), event));
    on('goal/changed', ({ agent, change }) => {
      const state = this.#sessions.get(String(agent.id));
      if (state && change.goal) this.#publishGoal(state, change.goal);
    });
    on('goal/activation-changed', ({ sessionId, goal }) => {
      const state = this.#sessions.get(String(sessionId));
      if (!state?.goal || !goal || state.goal.id !== goal.id || state.goal.revision !== goal.revision) return;
      this.#publishGoal(state, { ...state.goal, activation: goal.activation });
    });
    on('tools/execute', (execution, next) => this.#workflowCall(execution, next));
    on('tools/result', (execution, result) => {
      const state = this.#sessions.get(String(execution.agent?.id));
      if (execution.name !== 'workflow' || result.isError || result.value?.kind !== 'background') return;
      const { runId, jobId } = result.value;
      const run = state?.workflows.get(runId);
      if (!run || typeof jobId !== 'string') return;
      run.jobId = jobId;
      if (run.card.status === 'run') this.#patchWorkflow(state, run, { controls: ['cancel'] });
    });
    on('workflow/phase', (info, title) => this.#workflowOutput(info, `▸ ${title}\n`));
    on('workflow/log', (info, message) => this.#workflowOutput(info, `${message}\n`));

    const jobs = this.#ctx.get('jobs');
    if (jobs?.events?.subscribe) {
      this.#dispose.push(jobs.events.subscribe({ owners: 'all' }, (event) => {
        const state = this.#sessions.get(String(event.job?.owner ?? event.owner));
        if (!state) return;
        if (event.type === 'output') {
          const job = state.jobs.get(event.id);
          if (job && !job.timer) {
            job.timer = setTimeout(() => this.#flushJob(state, job), 160);
            job.timer.unref?.();
          }
        } else if (event.type !== 'removed') {
          this.#publishJob(state, event.job);
        } else {
          const job = state.jobs.get(event.job.id);
          if (job) this.#flushJob(state, job);
          state.jobs.delete(event.job.id);
        }
      }));
    }
  }

  bind(agent) {
    const id = String(agent.id);
    const state = this.#sessions.get(id) ?? { id, jobs: new Map(), workflows: new Map(), goal: null };
    state.agent = agent;
    this.#sessions.set(id, state);
    const goal = this.#ctx.get('goals')?.get(agent);
    if (goal) this.#publishGoal(state, goal);
  }

  #card(state, card) {
    this.#send({ type: 'dsh_card', session_id: state.id, card });
  }

  #publishJob(state, view) {
    if (view.kind === 'workflow' || !JOB_STATUS[view.status]) return;
    const job = state.jobs.get(view.id) ?? { id: view.id, offset: 0, timer: null };
    const status = JOB_STATUS[view.status];
    const progress = typeof view.progress === 'string' ? view.progress : '';
    const counters = /^(\d+)\s*\/\s*(\d+)$/.exec(progress);
    if (status !== 'run') this.#flushJob(state, job);
    state.jobs.set(view.id, job);
    job.view = view;
    this.#card(state, {
      kind: 'job', id: view.id, title: view.label || view.id, status,
      controls: view.status === 'running' ? ['cancel'] : [],
      progress: counters && Number(counters[2]) > 0 ? { value: Number(counters[1]), max: Number(counters[2]) } : null,
      meta: [view.status === 'stopping' ? '正在停止' : '', !counters ? progress : '', view.detail].filter(Boolean),
    });
  }

  #flushJob(state, job) {
    clearTimeout(job.timer);
    job.timer = null;
    if (!job.view) return;
    try {
      const read = this.#ctx.get('jobs').readAt(job.id, job.offset, state.id);
      job.offset = read.next;
      const outputDelta = read.chunks.map((chunk) => chunk.text).join('').slice(-OUTPUT_LIMIT);
      if (outputDelta) this.#card(state, { kind: 'job', id: job.id, outputDelta });
    } catch (error) {
      this.#log(`无法读取 Job 输出：${error.message}`);
    }
  }

  #publishGoal(state, value) {
    const previous = state.goal;
    if (previous?.id === value.id && previous.revision === value.revision
      && previous.activation === value.activation && previous.roundsStarted === value.roundsStarted) return;
    state.goal = value;
    const { id, objective, phase, roundsStarted, maxGoalRounds, revision, activation } = value;
    if (!GOAL_STATUS[phase]) return;
    const waiting = phase === 'active' && activation === 'disarmed';
    const resumable = (waiting || phase === 'paused' || phase === 'blocked') && roundsStarted < maxGoalRounds;
    this.#card(state, {
      kind: 'goal', id, title: '目标', detail: objective, revision,
      status: waiting ? 'paused' : GOAL_STATUS[phase],
      controls: phase === 'complete' ? [] : [...(phase === 'active' && !waiting ? ['pause'] : resumable ? ['resume'] : []), 'cancel'],
      progress: Number.isFinite(roundsStarted) && maxGoalRounds > 0 ? { value: roundsStarted, max: maxGoalRounds } : null,
      meta: value.blockedReason?.message ? [value.blockedReason.message] : waiting ? ['等待继续目标'] : [],
    });
  }

  async #workflowCall(execution, next) {
    const state = this.#sessions.get(String(execution.agent?.id));
    if (execution.name !== 'workflow' || !state || execution.arguments?.run_in_background === true) return next();
    const cancel = new AbortController();
    const previous = execution.signal;
    execution.signal = AbortSignal.any([previous, cancel.signal]);
    try {
      return await this.#scope.run({ state, cancel }, next);
    } finally {
      execution.signal = previous;
    }
  }

  #patchWorkflow(state, run, patch) {
    Object.assign(run.card, patch);
    this.#card(state, { kind: 'workflow', id: run.card.id, ...patch });
  }

  #workflowOutput(info, output) {
    for (const state of this.#sessions.values()) {
      const run = state.workflows.get(info.id);
      if (!run || run.card.status !== 'run') continue;
      run.output = (run.output + output).slice(-OUTPUT_LIMIT);
      if (!run.timer) {
        run.timer = setTimeout(() => this.#flushWorkflow(state, run), 160);
        run.timer.unref?.();
      }
      break;
    }
  }

  #flushWorkflow(state, run) {
    clearTimeout(run.timer);
    run.timer = null;
    if (!run.output) return;
    this.#card(state, { kind: 'workflow', id: run.card.id, outputDelta: run.output });
    run.output = '';
  }

  #sessionEvent(state, event) {
    if (!state) return;
    const data = event.data;
    switch (event.type) {
      case 'goal/change':
        if (data.operation === 'clear') {
          const id = data.cleared.id;
          state.goal = null;
          this.#card(state, { kind: 'goal', id, status: 'idle', controls: [], meta: ['目标已清除'] });
        } else if (data.goal) {
          this.#publishGoal(state, { ...data.goal, roundsStarted: data.roundsStarted });
        }
        return;
      case 'user/message': {
        const source = data.source;
        if (source?.kind === 'goal' && state.goal?.id === source.goalId && state.goal.revision === source.revision) {
          this.#publishGoal(state, { ...state.goal, roundsStarted: source.round });
        }
        return;
      }
      case 'tool-workflow/run-start': {
        const running = this.#scope.getStore();
        const cancel = running?.state === state ? running.cancel : null;
        const card = { kind: 'workflow', id: data.runId, title: data.name || '工作流', status: 'run', controls: cancel ? ['cancel'] : [] };
        state.workflows.set(data.runId, { card, cancel, steps: new Map(), output: '', timer: null });
        this.#card(state, card);
        return;
      }
      case 'tool-workflow/agent-start':
      case 'tool-workflow/agent-end': {
        const run = state.workflows.get(data.runId);
        if (!run) return;
        if (event.type === 'tool-workflow/agent-start') {
          run.steps.set(data.seq, { text: data.phase ? `${data.phase} · ${data.label}` : data.label, state: 'run' });
        } else {
          const step = run.steps.get(data.seq);
          if (!step) return;
          run.steps.set(data.seq, { ...step, state: STEP_STATUS[data.outcome] ?? 'fail' });
        }
        this.#patchWorkflow(state, run, { steps: [...run.steps.values()] });
        return;
      }
      case 'tool-workflow/run-end': {
        const run = state.workflows.get(data.runId);
        if (!run) return;
        this.#flushWorkflow(state, run);
        this.#patchWorkflow(state, run, { status: WORKFLOW_STATUS[data.stopReason] ?? 'fail', controls: [] });
        state.workflows.delete(data.runId);
        return;
      }
      case 'deliverables/presented': {
        const files = data.files.filter((file) => typeof file.path === 'string' && file.path.length > 0);
        if (!files.length) return;
        const cwd = this.#ctx.get('workingDirectory')?.get(state.agent.session) ?? state.agent.session.header?.cwd;
        if (typeof cwd !== 'string') return;
        this.#card(state, { kind: 'delivery', id: String(event.seq ?? data.callId), title: '交付文件', cwd, files });
      }
    }
  }

  control({ session_id: sessionId, kind, id, action, revision }) {
    const state = this.#sessions.get(sessionId);
    if (!state) throw new Error('此 DSH 会话当前不可控制');
    const jobs = this.#ctx.get('jobs');
    if (kind === 'job' && action === 'cancel') {
      const view = jobs?.get(id, sessionId);
      if (view?.owner !== sessionId || view.status !== 'running' || view.kind === 'workflow') throw new Error('Job 已结束或不可停止');
      jobs.kill(id, sessionId, '用户从工作台停止');
      return;
    }
    if (kind === 'workflow' && action === 'cancel') {
      const run = state.workflows.get(id);
      if (run?.jobId) {
        const view = jobs.get(run.jobId, sessionId);
        if (view.owner !== sessionId || view.status !== 'running') throw new Error('工作流已结束或正在停止');
        jobs.kill(run.jobId, sessionId, '用户从工作台停止');
        return;
      }
      if (run?.cancel && !run.cancel.signal.aborted) {
        run.cancel.abort();
        return;
      }
      throw new Error('工作流已结束或不可停止');
    }
    if (kind === 'goal' && ['pause', 'resume', 'cancel'].includes(action)) {
      const goal = this.#ctx.get('goals');
      const agent = this.#ctx.get('agents')?.get(sessionId);
      const current = agent && goal?.get(agent);
      if (!current || current.id !== id || current.revision !== revision || current.phase === 'complete') {
        throw new Error('目标已变化，请按最新状态操作');
      }
      const ref = { id, revision };
      if (action === 'cancel') goal.clear(agent, ref);
      else goal[action](agent, ref);
      return;
    }
    throw new Error('此 DSH 动作不可用');
  }

  close() {
    for (const state of this.#sessions.values()) {
      for (const job of state.jobs.values()) this.#flushJob(state, job);
      for (const workflow of state.workflows.values()) this.#flushWorkflow(state, workflow);
    }
    for (const dispose of this.#dispose) dispose?.();
    this.#sessions.clear();
  }
}
