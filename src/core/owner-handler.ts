import type { PeerBotConfig } from '../config.js';
import type { BrainFileName, BrainStore } from '../brain/store.js';
import type { PeerBotRepository } from '../db/repositories.js';
import {
  buildBrainPrecipitatedCard,
  buildOwnerBriefCard,
  buildOwnerReplyAckCard,
  buildOwnerReplyForwardedToGuestCard,
} from '../feishu/cards.js';
import type { FeishuMessenger, InboundMessageEvent } from '../feishu/types.js';
import { distillBrainRule } from '../agents/structured-llm.js';
import type { SerialTaskQueue } from './queue.js';
import type { GuestController } from './guest-handler.js';
import { logger } from '../utils/logger.js';

export interface OwnerControllerDeps {
  config: PeerBotConfig;
  repo: PeerBotRepository;
  brain: BrainStore;
  messenger: FeishuMessenger;
  queue: SerialTaskQueue;
  guestController: GuestController;
}

export class OwnerController {
  constructor(private readonly deps: OwnerControllerDeps) {}

  async handleInboundMessage(event: InboundMessageEvent): Promise<void> {
    const { config, repo, messenger } = this.deps;
    repo.setOwnerChatId(event.chatId);

    const text = event.text.trim();
    if (!text) return;

    // 1. Check if owner is quote-replying (parent_id / root_id) to an Escalation Brief or Gentle Reminder card!
    const quotedCandidates = [event.parentId, event.rootId].filter(
      (id): id is string => Boolean(id)
    );
    for (const quotedMsgId of quotedCandidates) {
      const escalation = repo.getEscalationByOwnerBriefMessageId(quotedMsgId);
      if (escalation) {
        await this.forwardOwnerQuoteReplyToGuest(escalation.id, text, event);
        return;
      }
    }

    // 2. Owner slash commands (/pause, /resume, /status, /learn, /help)
    if (text === '/pause' || text.startsWith('/pause ')) {
      const reason = text.slice('/pause'.length).trim() || null;
      repo.setPauseState(true, reason);
      await messenger.sendTextToChat(
        event.chatId,
        `⏸ 已暂停本机分身自动接单${reason ? `（原因：${reason}）` : ''}。\n暂停期间同事私聊会收到礼貌提示，仍可一键留言转交给你。发送 \`/resume\` 即可恢复接单。`,
        event.messageId
      );
      return;
    }

    if (text === '/resume') {
      repo.setPauseState(false, null);
      await messenger.sendTextToChat(
        event.chatId,
        `▶️ 已恢复本机分身自动接单。`,
        event.messageId
      );
      return;
    }

    if (text === '/status') {
      const pause = repo.getPauseState();
      const qStats = this.deps.queue.stats;
      const pendingEscalations = repo.listPendingEscalations();
      const reposDesc =
        config.repos.allowedRepos.length > 0
          ? config.repos.allowedRepos.join(', ')
          : '未配置（默认不检出代码）';
      await messenger.sendTextToChat(
        event.chatId,
        [
          `📊 **${config.feishu.botName} 本机运行状态**`,
          `- 接单状态: ${pause.paused ? `⏸ 已暂停${pause.reason ? ` (${pause.reason})` : ''}` : '🟢 正常接单中'}`,
          `- 底层引擎: \`${config.agent.defaultEngine}\` | 物理沙箱: \`${config.sandbox.enabled ? 'sandbox-exec 已开启' : '未开启'}\``,
          `- 串行队列: 执行中 \`${qStats.runningTaskId ? '1' : '0'}\` | 排队中 \`${qStats.queuedCount}\``,
          `- 待拍板简报: \`${pendingEscalations.length}\` 条`,
          `- 允许检出仓库: \`${reposDesc}\``,
          `- Brain 目录: \`${config.paths.brainDir}\``,
        ].join('\n'),
        event.messageId
      );
      return;
    }

    if (text.startsWith('/learn ')) {
      const rawLesson = text.slice('/learn '.length).trim();
      if (!rawLesson) {
        await messenger.sendTextToChat(
          event.chatId,
          '用法：`/learn <需要沉淀进 brain/*.md 的规则、偏好或踩坑经验>`',
          event.messageId
        );
        return;
      }
      await this.precipitateRawRuleToBrain({
        ownerChatId: event.chatId,
        ownerDecisionText: rawLesson,
        sourceRef: '主人私聊 /learn',
        replyToMessageId: event.messageId,
      });
      return;
    }

    if (text === '/owner-help' || text === '/help') {
      await messenger.sendTextToChat(
        event.chatId,
        [
          `👑 **主人模式控制台指令**`,
          `- **引用回复简报卡**：对着任何「30s 终态简报卡」或「温和提醒卡」直接点飞书回复，你的意见会自动回流给发起同事并支持一键沉淀至 \`brain/*.md\`。`,
          `- \`/pause [原因]\`：暂停本机自动接单（开会/高负载编译时使用）。`,
          `- \`/resume\`：恢复本机自动接单。`,
          `- \`/status\`：查看队列、沙箱、待拍板单据与白名单仓库状态。`,
          `- \`/learn <判断或经验>\`：随时将一条规则提炼写入 \`brain/*.md\`。`,
          `- \`/new\`：重置你自己与分身的自用测试会话。`,
          `- **直接发 PR 链接或技术问题**：主人也可直接在私聊中使用和自测分身能力。`,
        ].join('\n'),
        event.messageId
      );
      return;
    }

    // 3. Open usage: if owner sends a normal question or PR link (not a control command or brief quote-reply),
    // route through GuestController so owner can directly use/dogfood their own local avatar!
    await this.deps.guestController.handleInboundMessage({
      ...event,
      senderName: config.owner.name,
    });
  }

  private async forwardOwnerQuoteReplyToGuest(
    escalationId: string,
    ownerReplyText: string,
    ownerEvent: InboundMessageEvent
  ): Promise<void> {
    const { config, repo, messenger } = this.deps;
    const escalation = repo.getEscalationById(escalationId);
    if (!escalation) return;

    const updated = repo.markEscalationReplied(escalation.id, ownerReplyText);
    repo.appendPendingOwnerNote(escalation.sessionId, ownerReplyText);

    const guestCard = buildOwnerReplyForwardedToGuestCard({
      ownerName: config.owner.name,
      replyText: ownerReplyText,
      prUrl: escalation.prUrl,
      repo: escalation.repo,
      prNumber: escalation.prNumber,
    });

    await messenger.sendCardToChat(
      escalation.guestChatId,
      guestCard,
      escalation.guestCardMessageId ?? undefined
    );

    // Patch original brief card to show green replied status
    if (updated && updated.ownerBriefMessageId) {
      await messenger
        .patchCard(updated.ownerBriefMessageId, buildOwnerBriefCard({ escalation: updated }))
        .catch((err) => logger.warn('Failed to patch owner brief card after reply', err));
    }

    // Send 1-click brain precipitation card to owner
    const ackCard = buildOwnerReplyAckCard({
      escalationId: escalation.id,
      guestName: escalation.guestName || '发起同事',
      ownerReplyText,
    });
    await messenger.sendCardToChat(ownerEvent.chatId, ackCard, ownerEvent.messageId);
  }

  async handleDismissEscalation(escalationId: string, cardMessageId: string): Promise<void> {
    const updated = this.deps.repo.markEscalationStatus(escalationId, 'dismissed');
    if (updated) {
      await this.deps.messenger
        .patchCard(cardMessageId, buildOwnerBriefCard({ escalation: updated }))
        .catch((err) => logger.warn('Failed to patch dismissed brief card', err));
    }
  }

  async handlePrecipitateEscalationToBrain(params: {
    escalationId: string;
    ownerChatId: string;
    source: 'owner_reply' | 'brief';
    preferredTarget?: Extract<BrainFileName, 'REDLINES.md' | 'PREFS.md' | 'LESSONS.md'>;
    replyToMessageId?: string;
  }): Promise<void> {
    const escalation = this.deps.repo.getEscalationById(params.escalationId);
    if (!escalation) return;

    const rawDecision =
      params.source === 'owner_reply' && escalation.ownerReplyText
        ? escalation.ownerReplyText
        : escalation.brief.conclusion;

    const sourceRef =
      escalation.repo && escalation.prNumber
        ? `${escalation.repo}#${escalation.prNumber}`
        : escalation.brief.headline;

    await this.precipitateRawRuleToBrain({
      ownerChatId: params.ownerChatId,
      ownerDecisionText: rawDecision,
      contextSummary: `${escalation.brief.headline}: ${escalation.brief.decisionNeeded}`,
      preferredTarget: params.preferredTarget,
      sourceRef,
      replyToMessageId: params.replyToMessageId,
    });
  }

  async precipitateRawRuleToBrain(params: {
    ownerChatId: string;
    ownerDecisionText: string;
    contextSummary?: string;
    preferredTarget?: Extract<BrainFileName, 'REDLINES.md' | 'PREFS.md' | 'LESSONS.md'>;
    sourceRef?: string;
    replyToMessageId?: string;
  }): Promise<void> {
    const { config, brain, repo, messenger } = this.deps;

    const distilled = await distillBrainRule({
      config,
      ownerDecisionText: params.ownerDecisionText,
      contextSummary: params.contextSummary,
      preferredTarget: params.preferredTarget,
    });

    const appendRes = brain.appendRule({
      targetFile: distilled.targetFile,
      title: distilled.title,
      detail: distilled.detail,
      sourceRef: params.sourceRef,
    });

    const mutation = repo.recordBrainMutation({
      targetFile: appendRes.targetFile,
      ruleTitle: distilled.title,
      entryMarkdown: appendRes.entryMarkdown,
      sourceRef: params.sourceRef ?? null,
      gitCommitSha: appendRes.commitSha,
    });

    const card = buildBrainPrecipitatedCard({
      mutationId: mutation.id,
      targetFile: appendRes.targetFile,
      entryMarkdown: appendRes.entryMarkdown,
      commitSha: appendRes.commitSha,
      duplicated: appendRes.duplicated,
    });

    await messenger.sendCardToChat(params.ownerChatId, card, params.replyToMessageId);
  }

  async handleRevertBrainMutation(mutationId: string, cardMessageId: string): Promise<boolean> {
    const mutation = this.deps.repo.getBrainMutationById(mutationId);
    if (!mutation || mutation.reverted || !mutation.gitCommitSha) {
      return false;
    }

    const ok = this.deps.brain.revertCommit(mutation.gitCommitSha);
    if (ok) {
      this.deps.repo.markBrainMutationReverted(mutation.id);
      await this.deps.messenger.patchCard(
        cardMessageId,
        buildBrainPrecipitatedCard({
          mutationId: mutation.id,
          targetFile: mutation.targetFile,
          entryMarkdown: mutation.entryMarkdown,
          commitSha: mutation.gitCommitSha,
          reverted: true,
        })
      );
    }
    return ok;
  }
}
