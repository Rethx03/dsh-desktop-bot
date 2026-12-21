/**
 * 确定性的 mock runtime：按 docs/PROTOCOL.md 表演各种情形，
 * 让 Claw 核心的测试不依赖模型、不碰系统文件。
 *
 * 通过 MOCK_MODE 选择行为：
 *   normal | resume_rejected | crash | slow | approval | silent | bad_frame | no_ready
 */
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const mode = process.env.MOCK_MODE ?? 'normal';
const commandLog = process.env.MOCK_COMMAND_LOG ?? '';
const write = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let busy = false;
let activeRequest = null;
let activeSessionId = null;
let approvalResolver = null;
let questionResolver = null;
const cancelled = new Set();
const hostReplies = new Map();
const featureSessions = new Set();
const dshCard = (sessionId, card) => write({ v: 1, type: 'dsh_card', session_id: sessionId, card });

function hostTool(requestId, name, args) {
  const callId = `${requestId}-host-${hostReplies.size}`;
  return new Promise((resolve, reject) => {
    hostReplies.set(callId, (result) => result.ok ? resolve(result) : reject(new Error(result.error)));
    write({ v: 1, type: 'host_tool_request', request_id: requestId, call_id: callId, name, arguments: args });
  });
}

async function subBotTurn(command) {
  const { request_id: req, session_id: session, cwd, prompt } = command;
  const savedSession = path.join(cwd, `mock-${session}.txt`);
  let answer;
  if (process.env.CLAW_HOST_BOT_TOOLS === '0') {
    if (prompt === '记住档案代号 MOSS-72') {
      while (!existsSync(path.join(cwd, 'release-first-turn')) && !cancelled.has(req)) await sleep(25);
      if (cancelled.has(req)) return;
      const answers = await new Promise((resolve) => {
        questionResolver = resolve;
        write({
          v: 1, type: 'question', request_id: req, ask_id: `ask-${req}`,
          questions: [{ id: 'confirmation', question: '归入档案？', options: [{ label: '归档' }] }],
        });
      });
      if (answers?.[0]?.selected?.[0] !== '归档') throw new Error('主 Bot 未回应子 Bot 的提问');
      writeFileSync(savedSession, 'MOSS-72');
      answer = '已记住 MOSS-72';
    } else {
      if (!command.expect_existing) throw new Error('续接时必须要求旧会话');
      answer = readFileSync(savedSession, 'utf8');
    }
  } else if (command.child_notice) {
    const notice = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
    if (notice.askId) {
      await expectHostError(req, 'bot_child_answer', {
        ask_id: notice.askId, answers: [{ id: 'confirmation', selected: ['未知选项'] }],
      }, '问题 ID 或选项无效');
      await hostTool(req, 'bot_child_answer', {
        ask_id: notice.askId, answers: [{ id: 'confirmation', selected: ['归档'] }],
      });
      answer = '已回答档案员的问题';
    } else if (notice.reply === '已记住 MOSS-72') {
      await hostTool(req, 'bot_child_send', { bot_id: notice.botId, message: '刚才的档案代号是什么？' });
      answer = '已追问';
    } else {
      const reportCount = Number(readFileSync(path.join(cwd, 'report-count'), 'utf8'));
      writeFileSync(path.join(cwd, 'report-count'), String(reportCount + 1));
      if (reportCount === 0) await hostTool(req, 'bot_child_manage', { action: 'sleep', bot_id: notice.botId });
      answer = `收到子 Bot 回复：${notice.reply}`;
    }
  } else if (prompt === '创建档案员') {
    const { botId } = await hostTool(req, 'bot_child_create', { name: '档案员', role: '整理档案', color: 'green', shape: 'leaf' });
    await hostTool(req, 'bot_child_send', { bot_id: botId, message: '记住档案代号 MOSS-72' });
    answer = '已经委派，继续主 Bot 的工作。';
  } else if (prompt === '检查宿主错误') {
    await expectHostError(req, 'bot_child_send', { bot_id: 'missing', message: '任务' }, '子 Bot 不存在');
    await expectHostError(req, 'bot_child_create', { name: '坏颜色', role: '测试', color: 'unknown' }, '未知的子 Bot 颜色');
    const { bots } = await hostTool(req, 'bot_child_manage', { action: 'list' });
    await expectHostError(req, 'bot_child_send', { bot_id: bots[0].id, message: '任务' }, '请先唤醒子 Bot');
    answer = '宿主错误已正确返回。';
  } else if (prompt === '归档档案员') {
    const { bots } = await hostTool(req, 'bot_child_manage', { action: 'list' });
    await hostTool(req, 'bot_child_manage', { action: 'archive', bot_id: bots[0].id });
    answer = '已归档档案员。';
  } else {
    const { bots } = await hostTool(req, 'bot_child_manage', { action: 'list' });
    await hostTool(req, 'bot_child_manage', { action: 'wake', bot_id: bots[0].id });
    await hostTool(req, 'bot_child_send', { bot_id: bots[0].id, message: '重启后档案代号是什么？' });
    answer = '已唤醒原来的档案员。';
  }
  write({ v: 1, type: 'text', request_id: req, content: answer });
  sendResult(req, session, 'completed', { output: answer, stop_reason: 'completed' });
}

async function expectHostError(requestId, name, args, expected) {
  try {
    await hostTool(requestId, name, args);
  } catch (error) {
    if (!error.message.includes(expected)) throw error;
    return;
  }
  throw new Error(`宿主错误未返回：${expected}`);
}

function sendResult(requestId, sessionId, status, extra = {}) {
  write({ v: 1, type: 'result', request_id: requestId, status, session_id: sessionId, ...extra });
}

async function runTurn(command) {
  const { request_id: requestId, session_id: sessionId } = command;
  busy = true;
  activeRequest = requestId;
  activeSessionId = sessionId;
  const aborted = () => cancelled.has(requestId);

  try {
    const resumed = String(sessionId).includes('resume');
    if (mode === 'reject_execute') {
      write({ v: 1, type: 'protocol_error', request_id: requestId, code: 'CLAW_BUSY', message: 'runtime is busy' });
      return;
    }
    // fail_before_session_once：第一轮在发 session 帧前直接返回失败，
    // 用来验证「没建立过 DSH 会话的失败轮次」下一轮仍允许新建。
    if (mode === 'fail_before_session_once') {
      const marker = process.env.MOCK_FAIL_BEFORE_SESSION_MARKER;
      if (marker && !existsSync(marker)) {
        writeFileSync(marker, 'failed\n');
        sendResult(requestId, sessionId, 'failed', {
          error: { code: 'MOCK_CREATE_FAILED', message: 'simulated agent creation failure' },
        });
        return;
      }
    }
    write({ v: 1, type: 'session', request_id: requestId, session_id: sessionId, resumed });

    if (mode === 'dsh_cards') {
      if (command.prompt === '启动卡片') {
        featureSessions.add(sessionId);
        dshCard(sessionId, { kind: 'job', id: 'job-1', title: '后台测试', status: 'run', controls: ['cancel'] });
        dshCard(sessionId, { kind: 'goal', id: 'goal-1', title: '目标', detail: '整理资料', status: 'run', revision: 1, controls: ['pause', 'cancel'] });
        dshCard(sessionId, { kind: 'workflow', id: 'workflow-1', title: '文档流程', status: 'run', controls: ['cancel'] });
        dshCard(sessionId, { kind: 'delivery', id: 'present-1', title: '交付文件', cwd: command.cwd,
          files: [{ path: '报告.html' }, { path: '../private.txt' }, { path: 'missing.txt' }] });
      } else {
        for (const owner of featureSessions) dshCard(owner, { kind: 'job', id: 'job-1', outputDelta: '在其它会话运行时产出的日志\n' });
      }
      sendResult(requestId, sessionId, 'completed', { output: '', stop_reason: 'completed' });
      return;
    }

    if (mode === 'sub_bots_shutdown' || mode === 'sub_bots_approval') {
      if (command.child_notice) {
        sendResult(requestId, sessionId, 'completed', { output: '收到结果' });
        return;
      }
      if (process.env.CLAW_HOST_BOT_TOOLS === '1') {
        const { botId } = await hostTool(requestId, 'bot_child_create', { name: '档案员', role: '整理档案' });
        await hostTool(requestId, 'bot_child_send', { bot_id: botId, message: '处理档案' });
      } else if (mode === 'sub_bots_approval') {
        const decision = await new Promise((resolve) => {
          approvalResolver = resolve;
          write({ v: 1, type: 'approval', request_id: requestId, approval_id: 'child-approval', tool: 'write', summary: '写入档案' });
        });
        sendResult(requestId, sessionId, decision === 'deny' ? 'failed' : 'completed', { output: decision });
        return;
      }
      if (mode === 'sub_bots_shutdown') {
        write({ v: 1, type: 'text', request_id: requestId, content: '正在处理' });
        await new Promise(() => {});
        return;
      }
      sendResult(requestId, sessionId, 'completed', { output: '已委派' });
      return;
    }

    if (mode === 'sub_bots') {
      try {
        await subBotTurn(command);
      } catch (error) {
        sendResult(requestId, sessionId, 'failed', { error: { code: 'MOCK_SUB_BOT', message: error.message } });
      }
      return;
    }
    if (mode === 'timeout_once' && command.prompt === '模拟超时') {
      write({ v: 1, type: 'text', request_id: requestId, content: '超时前已输出一部分' });
      await sleep(10_000);
      return;
    }

    // crash_once：每个 marker 文件只崩一次；用于验证「崩溃 → 重启 → resume」。
    if (mode === 'crash_once') {
      const marker = process.env.MOCK_CRASH_MARKER;
      if (marker && !existsSync(marker)) {
        writeFileSync(marker, 'crashed\n');
        process.exit(3);
      }
    }

    if (mode === 'bad_frame') write({ v: 1, type: 'text', request_id: requestId });

    write({ v: 1, type: 'thinking', request_id: requestId, content: 'thinking' });

    if (mode === 'slow' || mode === 'silent') {
      await sleep(10_000);
      return;
    }
    if (aborted()) return;

    write({ v: 1, type: 'text', request_id: requestId, content: 'hello, ' });
    write({ v: 1, type: 'text', request_id: requestId, content: 'I am Claw.' });

    if (mode === 'chat' || mode === 'dead_before_session') {
      sendResult(requestId, sessionId, 'completed', { output: 'hello, I am Claw.', stop_reason: 'completed' });
      return;
    }

    if (mode === 'crash') {
      process.exit(3);
      return;
    }

    if (mode === 'resume_rejected') {
      sendResult(requestId, sessionId, 'failed', {
        resume_rejected: true,
        error: { code: 'CLAW_RESUME_REJECTED', message: 'session is gone' },
      });
      return;
    }

    if (mode === 'rich') {
      const planCall = `call-plan-${requestId}`;
      write({
        v: 1,
        type: 'tool_call',
        request_id: requestId,
        call_id: planCall,
        name: 'todo_write',
        arguments: JSON.stringify({
          title: '整理日程',
          todos: [
            { content: '收集事项', status: 'completed' },
            { content: '合并重复', status: 'in_progress' },
            { content: '排优先级', status: 'pending' },
          ],
        }),
      });
      write({
        v: 1,
        type: 'plan',
        request_id: requestId,
        title: '整理日程',
        steps: [
          { text: '收集事项', state: 'done' },
          { text: '合并重复', state: 'run' },
          { text: '排优先级', state: 'todo' },
        ],
      });
      write({ v: 1, type: 'tool_result', request_id: requestId, call_id: planCall, name: 'todo_write', output: 'ok', is_error: false });

      write({
        v: 1,
        type: 'progress',
        request_id: requestId,
        title: '整理日程',
        steps: [
          { text: '收集事项', state: 'done' },
          { text: '合并重复', state: 'done' },
          { text: '排优先级', state: 'run' },
        ],
      });

      const writeCall = `call-write-${requestId}`;
      write({ v: 1, type: 'tool_call', request_id: requestId, call_id: writeCall, name: 'write', arguments: '{"file_path":"notes.md"}' });
      write({ v: 1, type: 'artifact', request_id: requestId, path: 'notes.md', name: 'notes.md', action: 'write' });
      write({ v: 1, type: 'tool_result', request_id: requestId, call_id: writeCall, name: 'write', output: 'ok', is_error: false });

      const agentCall = `call-agent-${requestId}`;
      write({ v: 1, type: 'tool_call', request_id: requestId, call_id: agentCall, name: 'subagent', arguments: '{"task":"整理日志"}' });
      write({
        v: 1,
        type: 'agents',
        request_id: requestId,
        agents: [{ id: agentCall, name: 'subagent', state: 'running', task: '整理日志' }],
      });
      write({ v: 1, type: 'tool_result', request_id: requestId, call_id: agentCall, name: 'subagent', output: 'done', is_error: false });
      write({
        v: 1,
        type: 'agents',
        request_id: requestId,
        agents: [{ id: agentCall, name: 'subagent', state: 'idle', task: '整理日志' }],
      });

      write({
        v: 1,
        type: 'usage',
        request_id: requestId,
        provider: 'mock',
        model: 'mock-1',
        input_tokens: 30,
        output_tokens: 9,
        cache_read_tokens: 0,
      });
      sendResult(requestId, sessionId, 'completed', { output: '已整理完。', stop_reason: 'completed' });
      return;
    }

    if (mode === 'choice') {
      const askId = `ask-${requestId}`;
      write({
        v: 1,
        type: 'question',
        request_id: requestId,
        ask_id: askId,
        questions: [
          { id: 'q1', question: '选哪个方案？', options: [{ label: '方案 A' }, { label: '方案 B' }] },
        ],
      });
      const answers = await new Promise((resolve) => {
        questionResolver = resolve;
      });
      const picked = answers?.[0]?.selected?.[0] ?? '未选择';
      write({ v: 1, type: 'text', request_id: requestId, content: `你选了 ${picked}。` });
      sendResult(requestId, sessionId, 'completed', { output: `你选了 ${picked}。`, stop_reason: 'completed' });
      return;
    }

    if (mode === 'choice_multi') {
      const askId = `ask-${requestId}`;
      write({
        v: 1,
        type: 'question',
        request_id: requestId,
        ask_id: askId,
        questions: [
          {
            id: 'q1',
            question: '选哪个方案？',
            detail: '会影响后续步骤',
            header: '方案',
            options: [
              { label: '方案 A', description: '更稳' },
              { label: '方案 B', description: '更快' },
            ],
          },
          {
            id: 'q2',
            question: '还要哪些产出？',
            multi_select: true,
            options: [{ label: '日志' }, { label: '截图' }, { label: '指标' }],
          },
        ],
      });
      const answers = await new Promise((resolve) => {
        questionResolver = resolve;
      });
      const pick = (id) => answers?.find((answer) => answer.id === id);
      const first = pick('q1');
      const second = pick('q2');
      const parts = [];
      if (first?.custom) parts.push(`方案=${first.custom}`);
      else if (first?.selected?.length) parts.push(`方案=${first.selected.join('、')}`);
      if (second?.selected?.length) parts.push(`产出=${second.selected.join('、')}`);
      if (second?.custom) parts.push(`补充=${second.custom}`);
      const summary = parts.length > 0 ? `你选了 ${parts.join('；')}。` : '你跳过了提问。';
      write({ v: 1, type: 'text', request_id: requestId, content: summary });
      sendResult(requestId, sessionId, 'completed', { output: summary, stop_reason: 'completed' });
      return;
    }

    if (mode === 'image') {
      write({
        v: 1,
        type: 'image',
        request_id: requestId,
        src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        caption: 'mock 截图',
      });
      sendResult(requestId, sessionId, 'completed', { output: '图已生成。', stop_reason: 'completed' });
      return;
    }

    if (mode === 'media') {
      write({
        v: 1,
        type: 'image',
        request_id: requestId,
        src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        caption: 'mock 截图',
      });
      let afterTurn;
      if (command.after_turn?.prompt) {
        write({ v: 1, type: 'text', request_id: requestId, content: '记下：界面截图已生成。', after_turn: true });
        afterTurn = { status: 'completed', output: '记下：界面截图已生成。' };
      }
      sendResult(requestId, sessionId, 'completed', {
        output: '图已生成。',
        stop_reason: 'completed',
        ...(afterTurn === undefined ? {} : { after_turn: afterTurn }),
      });
      return;
    }

    const callId = `call-${requestId}`;
    write({
      v: 1,
      type: 'tool_call',
      request_id: requestId,
      call_id: callId,
      name: 'write',
      arguments: '{"file_path":"mock.txt"}',
    });

    if (mode === 'approval') {
      write({
        v: 1,
        type: 'approval',
        request_id: requestId,
        approval_id: `ap-${requestId}`,
        call_id: callId,
        tool: 'write',
        summary: 'write mock.txt',
        options: ['allow', 'allow_session', 'deny'],
      });
      const decision = await new Promise((resolve) => {
        approvalResolver = resolve;
      });
      if (decision === 'deny') {
        write({
          v: 1,
          type: 'tool_result',
          request_id: requestId,
          call_id: callId,
          name: 'write',
          output: 'denied',
          is_error: true,
        });
        sendResult(requestId, sessionId, 'completed', { output: 'denied', stop_reason: 'completed' });
        return;
      }
    }

    if (aborted()) return;
    write({
      v: 1,
      type: 'tool_result',
      request_id: requestId,
      call_id: callId,
      name: 'write',
      output: 'written',
      is_error: false,
    });
    write({
      v: 1,
      type: 'usage',
      request_id: requestId,
      provider: 'mock',
      model: 'mock-1',
      input_tokens: 12,
      output_tokens: 7,
      cache_read_tokens: 0,
    });

    // 自发反馈：主回合结束后追加一次「小动作」，帧带 after_turn 标记。
    let afterTurn;
    if (command.after_turn?.prompt) {
      write({ v: 1, type: 'thinking', request_id: requestId, content: '回顾中…', after_turn: true });
      write({ v: 1, type: 'text', request_id: requestId, content: '记下：mock 观察。', after_turn: true });
      afterTurn = { status: 'completed', output: '记下：mock 观察。' };
    }

    sendResult(requestId, sessionId, 'completed', {
      output: 'hello, I am Claw.',
      stop_reason: 'completed',
      ...(afterTurn === undefined ? {} : { after_turn: afterTurn }),
    });
  } finally {
    busy = false;
    activeRequest = null;
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
if (mode !== 'no_ready') {
  write({
    v: 1,
    type: 'ready',
    runtime: 'mock',
    protocol_version: 1,
    capabilities: { session_resume: true, session_cancel: true, approval: true },
  });
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  let command;
  try {
    command = JSON.parse(line);
  } catch {
    write({ v: 1, type: 'protocol_error', code: 'CLAW_INVALID_COMMAND', message: 'bad json' });
    return;
  }
  if (commandLog) {
    try {
      appendFileSync(commandLog, `${JSON.stringify(command)}\n`, 'utf8');
    } catch {
      /* 测试记录失败不影响协议行为 */
    }
  }
  switch (command.type) {
    case 'execute':
      if (busy) {
        write({ v: 1, type: 'protocol_error', request_id: command.request_id, code: 'CLAW_BUSY', message: 'busy' });
        return;
      }
      // 握手成功、命令已读到，但进程在回任何帧之前直接死掉：
      // 复现「runtime stdin is not writable」，用来验证核心会自动重启并重发一次。
      if (mode === 'dead_before_session') {
        const marker = process.env.MOCK_DEAD_MARKER;
        if (marker && !existsSync(marker)) {
          writeFileSync(marker, 'dead\n');
          process.exit(4);
        }
      }
      void runTurn(command);
      return;
    case 'cancel':
      if (mode === 'sub_bots_shutdown') return;
      if (activeRequest === command.request_id) {
        cancelled.add(command.request_id);
        sendResult(command.request_id, activeSessionId, 'cancelled', { stop_reason: 'aborted' });
        busy = false;
        activeRequest = null;
      }
      return;
    case 'approval_reply':
      approvalResolver?.(command.decision);
      approvalResolver = null;
      return;
    case 'question_reply':
      questionResolver?.(command.answers ?? null);
      questionResolver = null;
      return;
    case 'host_tool_reply': {
      const reply = hostReplies.get(command.call_id);
      hostReplies.delete(command.call_id);
      reply?.(command.result);
      return;
    }
    case 'models':
      write({
        v: 1,
        type: 'models',
        providers: [
          {
            provider: 'mock',
            name: 'Mock Provider',
            models: [{ id: 'mock-1', name: 'Mock One', reasoning_options: [{ id: 'low', name: 'Low' }] }],
          },
        ],
      });
      return;
    case 'dsh_control': {
      const { session_id: session, kind, id, action, revision } = command;
      const ok = featureSessions.has(session);
      if (ok) {
        const status = action === 'pause' ? 'paused' : action === 'resume' ? 'run' : 'idle';
        dshCard(session, { kind, id, status, controls: action === 'pause' ? ['resume', 'cancel'] : action === 'resume' ? ['pause', 'cancel'] : [],
          ...(kind === 'goal' ? { revision: revision + 1 } : {}) });
      }
      write({ v: 1, type: 'dsh_control_result', request_id: command.request_id, ok, ...(ok ? {} : { error: 'foreign session' }) });
      return;
    }
    case 'shutdown':
      if (mode === 'sub_bots_shutdown') return;
      process.exit(0);
      return;
    default:
      write({ v: 1, type: 'protocol_error', code: 'CLAW_INVALID_COMMAND', message: `unknown ${command.type}` });
  }
});

rl.on('close', () => process.exit(0));
