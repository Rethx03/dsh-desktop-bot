import { randomUUID } from 'node:crypto';

export function installHostTools(server, defineTool, tools) {
  const pending = new Map();
  const register = (name, description, parameters) => tools.register(defineTool({
    name,
    host: 'independent',
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      const requestId = server.activeRequestId;
      if (!requestId || exec.agent !== server.activeAgent || server.afterTurnPhase) {
        throw new Error('只有当前主 Bot 可以管理产品子 Bot');
      }
      exec.signal.throwIfAborted();
      const callId = randomUUID();
      const result = await new Promise((resolve, reject) => {
        const finish = (error, value) => {
          clearTimeout(timer);
          exec.signal.removeEventListener('abort', abort);
          pending.delete(callId);
          if (error) reject(error);
          else resolve(value);
        };
        const abort = () => finish(exec.signal.reason ?? new Error('宿主工具调用已取消'));
        const timer = setTimeout(() => finish(new Error('宿主工具应答超时')), 15_000);
        timer.unref();
        pending.set(callId, { requestId, finish });
        exec.signal.addEventListener('abort', abort, { once: true });
        server.write({ type: 'host_tool_request', request_id: requestId, call_id: callId, name, arguments: args });
      });
      return JSON.stringify(result);
    },
  }));
  const string = (description, required = false) => ({
    type: 'string', description, ...(required ? { required: true } : {}),
  });
  const unregister = [
    register('bot_child_create', '创建持久的 Desktop Bot 子 Bot。返回 botId。创建后使用 bot_child_send 委派任务。', {
      name: string('子 Bot 的显示名称', true),
      role: string('子 Bot 的职责', true),
      color: string('形象颜色，例如 blue、green、magenta、yellow、violet'),
      shape: string('形象形状，例如 blob、pebble、leaf、heart、star'),
    }),
    register('bot_child_send', '异步发送任务或追问给已有子 Bot，立即返回任务 ID。子 Bot 完成后宿主会另行通知；你可以先继续自己的工作。', {
      bot_id: string('已有子 Bot 的 ID', true),
      message: string('任务内容或追问', true),
    }),
    register('bot_child_manage', '查询或管理持久子 Bot。sleep 释放运行资源，wake 恢复已有子 Bot，stop 停止任务，archive 归档，update 修改名称、职责或形象。', {
      action: { type: 'string', enum: ['list', 'sleep', 'wake', 'stop', 'archive', 'update'], required: true },
      bot_id: string('子 Bot ID。list 时省略'),
      name: string('新的显示名称，仅 update 使用'),
      role: string('新的职责，仅 update 使用'),
      color: string('新的形象颜色，仅 update 使用'),
      shape: string('新的形象形状，仅 update 使用'),
    }),
    register('bot_child_answer', '回答子 Bot 发给你的原生 DSH 问题。问答通知给出 askId 和问题 ID。若需要用户决定，可先向用户确认。', {
      ask_id: string('通知给出的 askId', true),
      answers: {
        type: 'array', required: true, description: '每个问题的回答。空数组表示跳过。',
        items: {
          type: 'object', additionalProperties: false, properties: {
            id: string('问题 ID', true),
            selected: { type: 'array', items: { type: 'string' }, description: '选项的原文' },
            custom: string('自定义回答'),
          },
        },
      },
    }),
  ];
  return {
    reply(command) {
      const entry = pending.get(command.call_id);
      if (!entry || entry.requestId !== command.request_id) return;
      const result = command.result;
      if (result && !Array.isArray(result) && result.ok === true) {
        entry.finish(null, result);
      } else {
        const error = result?.ok === false && typeof result.error === 'string' && result.error.trim();
        entry.finish(new Error(error || '宿主工具返回了无效的应答'));
      }
    },
    close() {
      for (const entry of pending.values()) entry.finish(new Error('宿主工具连接已关闭'));
      for (const dispose of unregister) dispose();
    },
  };
}
