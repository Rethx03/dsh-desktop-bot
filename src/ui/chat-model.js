/**
 * Claw 事件 → claw-messages 消息的折叠器（纯逻辑，不碰 DOM）。
 *
 * 产出「动作」而不是直接改页面，UI 只需要把动作翻译成
 * stream.append / controller.push / stream.update。
 */
import { toolLabel, toolTarget } from './tool-labels.js';

let seq = 0;
const nextId = (prefix) => `${prefix}-${++seq}`;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** DSH 附件元数据 → claw-messages 消息里的 atts（图片带 src，文件带大小）。 */
function messageAttachments(attachments) {
  return attachments.map((item) => ({
    kind: item.kind,
    name: item.name ?? '',
    ...(typeof item.size === 'number' ? { size: formatBytes(item.size) } : {}),
    ...(item.kind === 'image' && item.url ? { src: item.url } : {}),
  }));
}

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
  #questionById = new Map();
  #agentsId = null;
  #failureId = null;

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
        this.#openText = null;
        this.#openThinking = null;
        this.#agentsId = null;
        this.#failureId = null;
        {
          const attachments = Array.isArray(event.attachments) ? event.attachments : [];
          // 附件跟输入框里一样显示在用户消息气泡内（claw-messages 的 atts）：
          // 图片是缩略图，文件是图标 + 名称 + 大小；不再把文件名塞进正文。
          const message = {
            id: nextId('user'),
            kind: 'text',
            role: 'user',
            text: String(event.prompt ?? '').trim(),
            ...(attachments.length > 0 ? { atts: messageAttachments(attachments) } : {}),
          };
          this.#messages.push(message);
          return [{ op: 'append', message }];
        }

      case 'reasoning.delta': {
        if (event.afterTurn === true) return [];
        if (this.#openText) return [];
        const actions = [];
        if (!this.#openThinking) {
          // 不写 label：组件按 done 自己切换「正在思考 / 已思考」。
          // open 只给回放用：正在思考的块默认展开，结束后收起。
          const message = { id: nextId('think'), kind: 'thinking', text: '', done: false, open: true };
          this.#messages.push(message);
          this.#openThinking = message.id;
          actions.push({ op: 'append', message });
        }
        this.#pushText(this.#openThinking, event.text ?? '');
        if (event.text) actions.push({ op: 'push', id: this.#openThinking, text: event.text });
        return actions;
      }

      case 'assistant.delta': {
        if (event.afterTurn === true) return [];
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
          // 标题里已经写了动作，不再挂一个同文的 capability 标签。
          title: `需要确认：${toolLabel(event.tool)}`,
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
        const message = {
          id: event.askId,
          kind: 'question',
          askId: event.askId,
          ...(event.turnId ? { turnId: event.turnId } : {}),
          questions: (event.questions ?? []).map((question, index) => ({
            id: question.id ?? String(index),
            text: question.text ?? '',
            detail: question.detail ?? '',
            header: question.header ?? '',
            options: (Array.isArray(question.optionDetails) && question.optionDetails.length > 0
              ? question.optionDetails
              : (question.options ?? []).map((label) => ({ label }))
            ).map((option) => ({
              label: String(option.label ?? ''),
              ...(option.description ? { description: String(option.description) } : {}),
            })),
            multiSelect: question.multiSelect === true,
          })),
          status: 'pending',
        };
        this.#messages.push(message);
        this.#questionById.set(message.id, message);
        actions.push({ op: 'append', message });
        return actions;
      }

      case 'question.decided': {
        const message = this.#questionById.get(event.askId);
        if (!message) return [];
        message.status = event.answered === true ? 'answered' : 'skipped';
        message.answers = Array.isArray(event.answers) ? event.answers : null;
        return [{ op: 'update', id: message.id }];
      }

      case 'image.created': {
        const message = { id: nextId('image'), kind: 'image', src: event.src, caption: event.caption ?? '' };
        this.#messages.push(message);
        return [{ op: 'append', message }];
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
          // 轮次没收尾，不该还有卡片停在「进行中 / 等确认」：
          // 工具卡收成已取消；被停掉时还挂着的审批就地收成已拒绝，别留一排点不动的按钮。
          for (const tool of this.#toolById.values()) {
            if (tool.status !== 'run') continue;
            tool.status = 'idle';
            actions.push({ op: 'update', id: tool.id });
          }
          if (event.status === 'cancelled') {
            for (const ask of this.#askById.values()) {
              if (ask.status !== 'pending') continue;
              Object.assign(ask, { status: 'denied', reason: '已停止' });
              actions.push({ op: 'update', id: ask.id });
            }
          }
          for (const question of this.#questionById.values()) {
            if (question.status !== 'pending') continue;
            if (event.turnId && question.turnId && event.turnId !== question.turnId) continue;
            question.status = 'expired';
            actions.push({ op: 'update', id: question.id });
          }
        }
        if (event.status !== 'completed' && !event.resumeRejected) {
          const failure = this.#failureId ? this.#messages.find((item) => item.id === this.#failureId) : null;
          if (failure) {
            // 这一轮确实失败了：给已经那张「运行出错」补上重试，不再追加一张同义卡。
            Object.assign(failure, { tone: 'fail', actions: ['重试'] });
            actions.push({ op: 'update', id: failure.id });
          } else {
            const notice = {
              id: nextId('notice'),
              kind: 'notice',
              title: event.status === 'cancelled' ? '已停止' : '这一轮没有完成',
              detail: event.error?.message ?? event.error?.code ?? '',
              tone: event.status === 'cancelled' ? 'warn' : 'fail',
              actions: event.status === 'cancelled' ? undefined : ['重试'],
            };
            this.#messages.push(notice);
            actions.push({ op: 'append', message: notice });
          }
        }
        this.#failureId = null;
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
        // 先记下这张卡：轮次若以失败收场，由它代表这次失败（turn.ended 不再补一张）。
        const notice = {
          id: nextId('notice'),
          kind: 'notice',
          title: '运行出错',
          detail: `${event.code ?? ''} ${event.message ?? ''}`.trim(),
          tone: 'warn',
        };
        this.#messages.push(notice);
        this.#failureId = notice.id;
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
    if (message && message.kind === 'thinking') Object.assign(message, { done: true, open: false });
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
