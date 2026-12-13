/**
 * Claw 事件 → claw-messages 消息的折叠器（纯逻辑，不碰 DOM）。
 *
 * 产出「动作」而不是直接改页面，UI 只需要把动作翻译成
 * stream.append / controller.push / stream.update。
 */
import { toolLabel, toolTarget } from './tool-labels.js';

let seq = 0;
const nextId = (prefix) => `${prefix}-${++seq}`;

/** 重置内部计数（测试用）。 */
export function resetIds() {
  seq = 0;
}

export class ChatModel {
  #messages = [];
  #openText = null;
  #openThinking = null;
  #toolById = new Map();
  #askById = new Map();
  #agentsId = null;
  #afterTurnText = '';

  get messages() {
    return this.#messages;
  }

  snapshot() {
    return this.#messages.map((message) => ({ ...message }));
  }

  /**
   * @param {object} event Claw 事件（core.onEvent 的输出）
   * @returns {Array<object>} 动作
   */
  apply(event) {
    switch (event.kind) {
      case 'turn.started':
        this.#afterTurnText = '';
        this.#openText = null;
        this.#openThinking = null;
        this.#agentsId = null;
        {
          const message = { id: nextId('user'), kind: 'text', role: 'user', text: event.prompt ?? '' };
          this.#messages.push(message);
          return [{ op: 'append', message }];
        }

      case 'reasoning.delta': {
        if (event.afterTurn === true) return [];
        if (this.#openText) return [];
        const actions = [];
        if (!this.#openThinking) {
          const message = { id: nextId('think'), kind: 'thinking', text: '', done: false, label: '正在思考' };
          this.#messages.push(message);
          this.#openThinking = message.id;
          actions.push({ op: 'append', message });
        }
        this.#pushText(this.#openThinking, event.text ?? '');
        if (event.text) actions.push({ op: 'push', id: this.#openThinking, text: event.text });
        return actions;
      }

      case 'assistant.delta': {
        if (event.afterTurn === true) {
          this.#afterTurnText += event.text ?? '';
          return [];
        }
        const actions = [];
        if (this.#openThinking) {
          this.#finishMessage(this.#openThinking);
          actions.push({ op: 'finish', id: this.#openThinking });
          this.#openThinking = null;
        }
        if (!this.#openText) {
          const message = { id: nextId('bot'), kind: 'text', role: 'bot', text: '' };
          this.#messages.push(message);
          this.#openText = message.id;
          actions.push({ op: 'append', message });
        }
        this.#pushText(this.#openText, event.text ?? '');
        if (event.text) actions.push({ op: 'push', id: this.#openText, text: event.text });
        return actions;
      }

      case 'tool.started': {
        const actions = this.#closeOpen();
        const message = {
          id: event.callId ?? nextId('tool'),
          kind: 'tool',
          action: toolLabel(event.tool),
          icon: 'tool',
          target: toolTarget(event.input),
          status: 'run',
          input: typeof event.input === 'string' ? event.input : JSON.stringify(event.input ?? {}),
        };
        this.#messages.push(message);
        this.#toolById.set(message.id, message);
        actions.push({ op: 'append', message });
        return actions;
      }

      case 'tool.finished': {
        const tool = this.#toolById.get(event.callId);
        if (!tool) return [];
        const patch = {
          status: event.isError ? 'fail' : 'ok',
          output: String(event.output ?? ''),
        };
        Object.assign(tool, patch);
        return [{ op: 'update', id: tool.id, patch }];
      }

      case 'approval.requested': {
        const actions = this.#closeOpen();
        const message = {
          id: event.approvalId,
          kind: 'ask',
          title: `需要确认：${toolLabel(event.tool)}`,
          capability: toolLabel(event.tool),
          target: event.summary ?? '',
          status: 'pending',
          danger: false,
        };
        this.#messages.push(message);
        this.#askById.set(message.id, message);
        actions.push({ op: 'append', message });
        return actions;
      }

      case 'approval.decided': {
        const ask = this.#askById.get(event.approvalId);
        if (!ask) return [];
        const patch = {
          status: event.decision === 'deny' ? 'denied' : 'allowed',
          by: '你',
          reason: event.reason === 'timeout' ? '超时自动拒绝' : event.reason === 'policy-never' ? '策略：自动执行' : '',
        };
        Object.assign(ask, patch);
        return [{ op: 'update', id: ask.id, patch }];
      }

      case 'plan.updated': {
        const actions = this.#closeOpen();
        // claw-messages 的 plan.steps 是字符串数组；带状态的是 progress。
        const message = {
          id: nextId('plan'),
          kind: 'plan',
          title: event.title ?? '任务计划',
          steps: (event.steps ?? []).map((step) => (typeof step === 'string' ? step : step.text)).filter(Boolean),
        };
        this.#messages.push(message);
        actions.push({ op: 'append', message });
        return actions;
      }

      case 'progress.updated': {
        const message = { id: nextId('progress'), kind: 'progress', title: event.title ?? '任务进度', steps: event.steps ?? [] };
        this.#messages.push(message);
        return [{ op: 'append', message }];
      }

      case 'artifact.created': {
        const message = {
          id: nextId('artifact'),
          kind: 'artifact',
          name: event.name ?? String(event.path ?? '').split(/[\\/]/).pop() ?? '产物',
          meta: event.action === 'edit' ? '编辑' : '写入',
        };
        this.#messages.push(message);
        return [{ op: 'append', message }];
      }

      case 'agents.updated': {
        const agents = event.agents ?? [];
        if (this.#agentsId) {
          const existing = this.#messages.find((item) => item.id === this.#agentsId);
          if (existing) {
            existing.agents = agents;
            return [{ op: 'update', id: existing.id, patch: { agents } }];
          }
        }
        const message = { id: nextId('agents'), kind: 'agents', title: '子代理', agents };
        this.#messages.push(message);
        this.#agentsId = message.id;
        return [{ op: 'append', message }];
      }

      case 'question.asked': {
        const actions = this.#closeOpen();
        const [first] = event.questions ?? [];
        const message = {
          id: event.askId,
          kind: 'choice',
          q: first?.text ?? '需要你确认',
          options: first?.options ?? [],
          questionId: first?.id ?? null,
        };
        this.#messages.push(message);
        actions.push({ op: 'append', message });
        return actions;
      }

      case 'image.created': {
        const message = { id: nextId('image'), kind: 'image', src: event.src, caption: event.caption ?? '' };
        this.#messages.push(message);
        return [{ op: 'append', message }];
      }

      case 'memory.written': {
        const message = { id: event.id, kind: 'memory', text: event.text };
        this.#messages.push(message);
        return [{ op: 'append', message }];
      }

      case 'memory.removed': {
        this.#messages = this.#messages.filter((item) => item.id !== event.id);
        return [{ op: 'remove', id: event.id }];
      }

      case 'turn.summary': {
        const message = {
          id: nextId('summary'),
          kind: 'summary',
          title: event.title ?? '本轮总结',
          stats: event.stats ?? [],
          files: event.files ?? [],
        };
        this.#messages.push(message);
        return [{ op: 'append', message }];
      }

      case 'turn.ended': {
        const actions = this.#closeOpen();
        if (event.status !== 'completed') {
          const notice = {
            id: nextId('notice'),
            kind: 'notice',
            title: event.status === 'cancelled' ? '已停止' : '这一轮没有完成',
            detail: event.error?.message ?? event.error?.code ?? '',
            tone: event.status === 'cancelled' ? 'warn' : 'fail',
          };
          this.#messages.push(notice);
          actions.push({ op: 'append', message: notice });
        }
        const afterText = event.afterTurn?.output || this.#afterTurnText;
        if (event.afterTurn?.status === 'completed' && afterText && !/^无[\s。.!！]*$/.test(afterText.trim())) {
          const note = { id: nextId('after'), kind: 'notice', title: '小动作', detail: afterText.trim(), tone: '' };
          this.#messages.push(note);
          actions.push({ op: 'append', message: note });
        }
        this.#afterTurnText = '';
        return actions;
      }

      case 'session.lost': {
        const notice = {
          id: nextId('notice'),
          kind: 'notice',
          title: '无法接续上次会话',
          detail: '会话已在底层丢失。你可以新开一个会话继续。',
          tone: 'fail',
          actions: ['新开会话'],
        };
        this.#messages.push(notice);
        return [{ op: 'append', message: notice }];
      }

      case 'run.failed': {
        const notice = {
          id: nextId('notice'),
          kind: 'notice',
          title: '运行出错',
          detail: `${event.code ?? ''} ${event.message ?? ''}`.trim(),
          tone: 'warn',
          actions: ['重试'],
        };
        this.#messages.push(notice);
        return [{ op: 'append', message: notice }];
      }

      default:
        return [];
    }
  }

  #pushText(id, text) {
    const message = this.#messages.find((item) => item.id === id);
    if (message) message.text = `${message.text ?? ''}${text}`;
  }

  #finishMessage(id) {
    const message = this.#messages.find((item) => item.id === id);
    if (message && message.kind === 'thinking') message.done = true;
  }

  #closeOpen() {
    const actions = [];
    if (this.#openThinking) {
      this.#finishMessage(this.#openThinking);
      actions.push({ op: 'finish', id: this.#openThinking });
      this.#openThinking = null;
    }
    if (this.#openText) {
      const message = this.#messages.find((item) => item.id === this.#openText);
      if (message?.text === '') {
        this.#messages = this.#messages.filter((item) => item.id !== this.#openText);
        actions.push({ op: 'remove', id: this.#openText });
      } else {
        actions.push({ op: 'finish', id: this.#openText });
      }
      this.#openText = null;
    }
    return actions;
  }
}
