import type { PeerBotConfig } from '../config.js';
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

    // P2P private chat only
    if (event.chatType !== 'p2p') {
      if (event.mentionedBot) {
        await this.deps.messenger.sendTextToChat(
          event.chatId,
          '私聊我发链接或问题就行，群里不太方便展开~',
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

    if (action === 'sync_github_review') {
      const taskId = String(event.value.taskId ?? '');
      if (!taskId) return;
      void this.deps.guestController
        .handleSyncGitHubReview({
          taskId,
          cardMessageId: event.messageId,
        })
        .catch((err) => logger.error('sync_github_review failed', err));
      return {
        toast: { type: 'info', content: '正在同步行评到 GitHub PR...' },
      };
    }

    // Owner-only card actions
    if (
      action === 'dismiss_escalation' ||
      action === 'assign_issues' ||
      action === 'revert_brain_mutation'
    ) {
      if (!this.isOwner(event.operatorOpenId)) {
        return {
          toast: { type: 'warning', content: '仅本人可执行该操作' },
        };
      }

      if (action === 'dismiss_escalation') {
        const escalationId = String(event.value.escalationId ?? '');
        if (escalationId) {
          void this.deps.ownerController.handleDismissEscalation(escalationId, event.messageId);
        }
        return { toast: { type: 'success', content: '已标记为已处理，不再提醒' } };
      }

      if (action === 'assign_issues') {
        const escalationId = String(event.value.escalationId ?? '');
        if (escalationId) {
          void this.deps.ownerController
            .handleAssignIssues(escalationId, event.messageId)
            .catch((err) => logger.error('assign_issues failed', err));
        }
        return { toast: { type: 'info', content: '正在执行 GitHub Assign 并通知同事...' } };
      }

      if (action === 'revert_brain_mutation') {
        const mutationId = String(event.value.mutationId ?? '');
        void this.deps.ownerController
          .handleRevertBrainMutation(mutationId, event.messageId)
          .catch((err) => logger.error('revert_brain_mutation failed', err));
        return {
          toast: { type: 'info', content: '正在回滚该条记录...' },
        };
      }
    }

    return undefined;
  }
}
