/**
 * 确定性的 mock runtime：按 docs/PROTOCOL.md 表演各种情形，
 * 让 Claw 核心的测试不依赖模型、不碰系统文件。
 *
 * 通过 MOCK_MODE 选择行为：
 *   normal | resume_rejected | crash | slow | approval | silent | bad_frame | no_ready
 */
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';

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
    case 'shutdown':
      process.exit(0);
      return;
    default:
      write({ v: 1, type: 'protocol_error', code: 'CLAW_INVALID_COMMAND', message: `unknown ${command.type}` });
  }
});

rl.on('close', () => process.exit(0));
