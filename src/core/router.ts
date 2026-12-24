import type { PeerBotConfig } from '../config.js';
import type { BrainFileName } from '../brain/store.js';
import type { PeerBotRepository } from '../db/repositories.js';
import type {
  CardActionCallbackResponse,
  FeishuMessenger,
  InboundCardActionEvent,
  InboundMessageEvent,
} from '../feishu/types.js';
import type { GuestController } from './guest-handler.js';
import type { OwnerController } from './owner-handler.js';
import type { SerialTaskQueue } from './queue.js';
import { logger } from '../utils/logger.js';

export interface PeerBotRouterDeps {
  config: PeerBotConfig;
  repo: PeerBotRepository;
  messenger: FeishuMessenger;
  queue: SerialTaskQueue;
  guestController: GuestController;
  ownerController: OwnerController;
}

export class PeerBotRouter {
  constructor(private readonly deps: PeerBotRouterDeps) {}

  private isOwner(openId: string): boolean {
    return Boolean(
      this.deps.config.owner.openId && openId === this.deps.config.owner.openId
    );
  }

  async handleMessage(event: InboundMessageEvent): Promise<void> {
    // At-least-once event idempotency check
    if (!this.deps.repo.tryClaimEvent(event.eventKey)) {
      return;
    }

    // First-boot pairing aid when PEER_BOT_OWNER_OPEN_ID is not yet configured
    if (!this.deps.config.owner.openId) {
      logger.info(
        `[认主提示] 收到来自 open_id=${event.senderOpenId} 的消息。若这是你本人，请将其填入 .env 的 PEER_BOT_OWNER_OPEN_ID`
      );
    }

    // MVP scope: P2P private chat only
    if (event.chatType !== 'p2p') {
      if (event.mentionedBot) {
        await this.deps.messenger.sendTextToChat(
          event.chatId,
          `👋 当前 ${this.deps.config.feishu.botName} 仅开放**私聊**协作，请直接点击我的头像发私聊（支持丢 PR 链接本地验证与多轮技术问答）。`,
          event.messageId
        );
      }
      return;
    }

    if (this.isOwner(event.senderOpenId)) {
      await this.deps.ownerController.handleInboundMessage(event);
    } else {
      await this.deps.guestController.handleInboundMessage(event);
    }
  }

  async handleCardAction(
    event: InboundCardActionEvent
  ): Promise<CardActionCallbackResponse | void> {
    if (!this.deps.repo.tryClaimEvent(event.eventKey)) {
      return {
        toast: { type: 'info', content: '操作已受理，请勿重复点击' },
      };
    }

    const action = String(event.value.action ?? '');

    if (action === 'noop_already_escalated') {
      return {
        toast: {
          type: 'info',
          content: `该事项已转交 ${this.deps.config.owner.name}，等待本人回复`,
        },
      };
    }

    if (action === 'cancel_task') {
      const taskId = String(event.value.taskId ?? '');
      if (!taskId) return;
      const res = this.deps.queue.cancel(taskId);
      if (res === 'not_found') {
        return { toast: { type: 'info', content: '该任务已结束' } };
      }
      return { toast: { type: 'info', content: '正在终止并回收任务...' } };
    }

    if (action === 'reset_session') {
      const sessionId = String(event.value.sessionId ?? '');
      const existing = sessionId ? this.deps.repo.getSessionById(sessionId) : null;
      const chatId = existing?.chatId ?? event.chatId;
      this.deps.repo.resetActiveSession({
        sessionKey: `p2p:${chatId}`,
        chatId,
        guestOpenId: event.operatorOpenId,
        guestName: event.operatorName ?? existing?.guestName ?? null,
        engine: this.deps.config.agent.defaultEngine,
      });
      void this.deps.messenger
        .sendTextToChat(chatId, '🆕 已为你开启全新会话话题，可以直接发送新的 PR 链接或问题。')
        .catch(() => {});
      return { toast: { type: 'success', content: '已开启新话题' } };
    }

    if (action === 'recheck_pr') {
      const sessionId = String(event.value.sessionId ?? '');
      if (!sessionId) return;
      void this.deps.guestController
        .triggerPrRecheck({
          sessionId,
          operatorOpenId: event.operatorOpenId,
          operatorName: event.operatorName,
          replyToMessageId: event.messageId,
        })
        .catch((err) => logger.error('recheck_pr failed', err));
      return {
        toast: { type: 'info', content: '已加入队列，正在拉取最新 Push 增量复查...' },
      };
    }

    if (action === 'escalate_to_owner' || action === 'escalate_paused_message') {
      const sessionId = String(event.value.sessionId ?? '');
      if (!sessionId) return;
      if (!this.deps.config.owner.openId) {
        return {
          toast: { type: 'warning', content: '主人尚未配置 OWNER_OPEN_ID，暂无法转交' },
        };
      }
      if (this.deps.repo.getEscalationByGuestCardMessageId(event.messageId)) {
        return {
          toast: { type: 'info', content: `已转交给 ${this.deps.config.owner.name}，请耐心等待` },
        };
      }

      void this.deps.guestController
        .handleEscalateToOwner({
          sessionId,
          taskId: event.value.taskId ? String(event.value.taskId) : undefined,
          guestCardMessageId: event.messageId,
          operatorOpenId: event.operatorOpenId,
          operatorName: event.operatorName,
          pausedRawMessage: event.value.guestMessage
            ? String(event.value.guestMessage)
            : undefined,
        })
        .catch((err) => logger.error('escalate_to_owner failed', err));

      return {
        toast: {
          type: 'success',
          content: `正在生成简报并转交给 ${this.deps.config.owner.name}...`,
        },
      };
    }

    // Owner-only card actions
    if (
      action === 'dismiss_escalation' ||
      action === 'precipitate_brain' ||
      action === 'revert_brain_mutation'
    ) {
      if (!this.isOwner(event.operatorOpenId)) {
        return {
          toast: { type: 'warning', content: '仅主人本人可执行该操作' },
        };
      }

      if (action === 'dismiss_escalation') {
        const escalationId = String(event.value.escalationId ?? '');
        if (escalationId) {
          void this.deps.ownerController.handleDismissEscalation(escalationId, event.messageId);
        }
        return { toast: { type: 'success', content: '已标记为已处理，不再催办' } };
      }

      if (action === 'precipitate_brain') {
        const escalationId = String(event.value.escalationId ?? '');
        const source =
          event.value.source === 'owner_reply' ? 'owner_reply' : ('brief' as const);
        const targetRaw = event.value.targetFile ? String(event.value.targetFile) : undefined;
        const preferredTarget =
          targetRaw === 'REDLINES.md' ||
          targetRaw === 'PREFS.md' ||
          targetRaw === 'LESSONS.md'
            ? (targetRaw as Extract<BrainFileName, 'REDLINES.md' | 'PREFS.md' | 'LESSONS.md'>)
            : undefined;

        void this.deps.ownerController
          .handlePrecipitateEscalationToBrain({
            escalationId,
            ownerChatId: event.chatId,
            source,
            preferredTarget,
            replyToMessageId: event.messageId,
          })
          .catch((err) => logger.error('precipitate_brain failed', err));

        return {
          toast: { type: 'info', content: '正在提炼通用规则并写入 brain/*.md...' },
        };
      }

      if (action === 'revert_brain_mutation') {
        const mutationId = String(event.value.mutationId ?? '');
        void this.deps.ownerController
          .handleRevertBrainMutation(mutationId, event.messageId)
          .catch((err) => logger.error('revert_brain_mutation failed', err));
        return {
          toast: { type: 'info', content: '正在回滚该条 Brain 记录...' },
        };
      }
    }

    return undefined;
  }
}
