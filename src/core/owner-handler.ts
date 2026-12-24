import type { PeerBotConfig } from '../config.js';
import type { BrainFileName, BrainStore } from '../brain/store.js';
import type { OwnerActivityTracker } from '../activity/tracker.js';
import type { PeerBotRepository } from '../db/repositories.js';
import {
  buildBrainPrecipitatedCard,
  buildOwnerBriefCard,
} from '../feishu/cards.js';
import type { FeishuMessenger, InboundMessageEvent } from '../feishu/types.js';
import { distillBrainRule, maybeDistillBrainRule } from '../agents/structured-llm.js';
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
  activityTracker?: Pick<OwnerActivityTracker, 'refresh' | 'readCurrentMarkdown'> | null;
}

export class OwnerController {
  constructor(private readonly deps: OwnerControllerDeps) {}

  async handleInboundMessage(event: InboundMessageEvent): Promise<void> {
    const { config, repo, messenger } = this.deps;
    repo.setOwnerChatId(event.chatId);

    const text = event.text.trim();
    if (!text) return;

    // 1. Check if owner is quote-replying (parent_id / root_id) to an Escalation, FYI, or Reminder card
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

    // 2. Owner slash commands
    if (text === '/pause' || text.startsWith('/pause ')) {
      const reason = text.slice('/pause'.length).trim() || null;
      repo.setPauseState(true, reason);
      await messenger.sendTextToChat(
        event.chatId,
        `⏸ 已暂停自动接单${reason ? `（${reason}）` : ''}。暂停期间同事发来的消息会自动转给你，发 \`/resume\` 恢复。`,
        event.messageId
      );
      return;
    }

    if (text === '/resume') {
      repo.setPauseState(false, null);
      await messenger.sendTextToChat(
        event.chatId,
        '▶️ 已恢复自动接单。',
        event.messageId
      );
      return;
    }

    if (text === '/status') {
      const pause = repo.getPauseState();
      const note = repo.getActivityNote();
      const qStats = this.deps.queue.stats;
      const pendingEscalations = repo.listPendingEscalations();
      const reposDesc =
        config.repos.allowedRepos.length > 0
          ? config.repos.allowedRepos.join(', ')
          : '未配置（默认不检出代码）';
      await messenger.sendTextToChat(
        event.chatId,
        [
          `📊 **${config.feishu.botName} 运行状态**`,
          `- 接单状态: ${pause.paused ? `⏸ 已暂停${pause.reason ? ` (${pause.reason})` : ''}` : '🟢 正常接单中'}`,
          `- 底层引擎: \`${config.agent.defaultEngine}\` | 沙箱: \`${config.sandbox.enabled ? '已开启' : '未开启'}\``,
          `- 自主上升: \`${config.escalation.mode}\` | 自动沉淀 Brain: \`${config.brain.autoLearn ? '已开启' : '已关闭'}\` | 上下文自动重置: \`${config.session.idleResetHours}h\``,
          `- 串行队列: 执行中 \`${qStats.runningTaskId ? '1' : '0'}\` | 排队中 \`${qStats.queuedCount}\``,
          `- 待拍板事项: \`${pendingEscalations.length}\` 条`,
          `- 允许检出仓库: \`${reposDesc}\``,
          `- 在忙摘要: \`${config.activity.enabled ? `已开启（每 ${config.activity.refreshIntervalMinutes}m 刷新）` : '已关闭'}\`${note.note ? ` | 手动备注: ${note.note}` : ''}`,
          `- Brain 目录: \`${config.paths.brainDir}\``,
        ].join('\n'),
        event.messageId
      );
      return;
    }

    if (text === '/note' || text.startsWith('/note ')) {
      const arg = text.slice('/note'.length).trim();
      if (!arg) {
        const cur = repo.getActivityNote();
        await messenger.sendTextToChat(
          event.chatId,
          cur.note
            ? `📝 当前手动状态备注：${cur.note}\n发送 \`/note <新说明>\` 更新，或 \`/note clear\` 清空。`
            : '当前未设置手动状态备注。用法：`/note <正在忙的事情或回复预期>`，清空请发 `/note clear`。',
          event.messageId
        );
        return;
      }
      if (arg.toLowerCase() === 'clear' || arg === '清空' || arg === 'off') {
        repo.setActivityNote(null);
        await this.deps.activityTracker?.refresh({ forcePrRefresh: false }).catch(() => {});
        await messenger.sendTextToChat(
          event.chatId,
          '🧹 已清空手动状态备注，并同步更新脱敏工作摘要。',
          event.messageId
        );
        return;
      }
      repo.setActivityNote(arg);
      await this.deps.activityTracker?.refresh({ forcePrRefresh: false }).catch(() => {});
      await messenger.sendTextToChat(
        event.chatId,
        `📝 已更新手动状态备注：「${arg}」（清空请发 \`/note clear\`）。`,
        event.messageId
      );
      return;
    }

    if (text === '/activity' || text === '/activity refresh') {
      if (!config.activity.enabled) {
        await messenger.sendTextToChat(
          event.chatId,
          '当前已关闭脱敏工作摘要（`activity.enabled=false`）。可在 `~/.peer-bot/config.yaml` 或 `.env` 中开启 `PEER_BOT_ACTIVITY_ENABLED=true`。',
          event.messageId
        );
        return;
      }
      if (this.deps.activityTracker) {
        await this.deps.activityTracker.refresh({ forcePrRefresh: true }).catch((err) => {
          logger.warn('手动刷新工作摘要失败', err);
        });
      }
      const preview =
        this.deps.activityTracker?.readCurrentMarkdown() || '（暂无可展示的脱敏工作摘要）';
      await messenger.sendTextToChat(
        event.chatId,
        `👁️ **当前对同事可见的脱敏工作摘要预览**（已刷新）：\n\n${preview}`,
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
          `👑 **主人控制台指令**`,
          `- **引用回复上升/知会消息**：你的意见会自动用自然语气转告给发起同事；如果里面有可复用的长期规则，后台会自动静默沉淀进 \`brain/*.md\`。`,
          `- \`/pause [原因]\` / \`/resume\`：暂停或恢复自动接单（暂停期间同事消息会自动转交给你）。`,
          `- \`/status\`：查看运行状态、队列、自主上升和待拍板事项。`,
          `- \`/activity\`：立即刷新并预览同事可见的脱敏工作摘要。`,
          `- \`/note <说明>\`：设置置顶在忙说明（清空发 \`/note clear\`）。`,
          `- \`/learn <规则或经验>\`：手动沉淀一条规则写入 \`brain/*.md\`。`,
          `- **直接发 PR 链接或问题**：本人也可以直接私聊自测。`,
        ].join('\n'),
        event.messageId
      );
      return;
    }

    // 3. Open usage: route normal messages through GuestController so owner can dogfood directly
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
    const { config, brain, repo, messenger } = this.deps;
    const escalation = repo.getEscalationById(escalationId);
    if (!escalation) return;

    const updated = repo.markEscalationReplied(escalation.id, ownerReplyText);
    repo.appendPendingOwnerNote(escalation.sessionId, ownerReplyText);

    // Send a natural colleague-style chat message (zero card chrome!)
    const prHint =
      escalation.repo && escalation.prNumber
        ? escalation.prUrl
          ? `（[${escalation.repo}#${escalation.prNumber}](${escalation.prUrl})）`
          : `（${escalation.repo}#${escalation.prNumber}）`
        : '';
    const guestMessage = `刚跟 ${config.owner.name} 确认了下${prHint}：\n${ownerReplyText}`;

    if (typeof messenger.sendPostToChat === 'function') {
      await messenger.sendPostToChat(
        escalation.guestChatId,
        guestMessage,
        escalation.guestCardMessageId ?? undefined
      );
    } else {
      await messenger.sendTextToChat(
        escalation.guestChatId,
        guestMessage,
        escalation.guestCardMessageId ?? undefined
      );
    }

    // Patch original brief card to show green replied status
    if (updated && updated.ownerBriefMessageId) {
      await messenger
        .patchCard(updated.ownerBriefMessageId, buildOwnerBriefCard({ escalation: updated }))
        .catch((err) => logger.warn('Failed to patch owner brief card after reply', err));
    }

    // Silently evaluate whether this reply contains a reusable rule to persist into brain/*.md
    let learnedNote = '';
    if (config.brain.autoLearn) {
      try {
        const decision = await maybeDistillBrainRule({
          config,
          ownerDecisionText: ownerReplyText,
          contextSummary: `${escalation.brief.headline}: ${escalation.brief.decisionNeeded}`,
        });
        if (decision.shouldSave && decision.rule) {
          const sourceRef =
            escalation.repo && escalation.prNumber
              ? `${escalation.repo}#${escalation.prNumber}`
              : escalation.brief.headline;
          const appendRes = brain.appendRule({
            targetFile: decision.rule.targetFile,
            title: decision.rule.title,
            detail: decision.rule.detail,
            sourceRef,
          });
          if (!appendRes.duplicated) {
            repo.recordBrainMutation({
              targetFile: appendRes.targetFile,
              ruleTitle: decision.rule.title,
              entryMarkdown: appendRes.entryMarkdown,
              sourceRef,
              gitCommitSha: appendRes.commitSha,
            });
            learnedNote = `（顺手记入 \`brain/${appendRes.targetFile}\`：${decision.rule.title}）`;
          }
        }
      } catch (err) {
        logger.warn('Silent auto brain learning skipped due to error', err);
      }
    }

    const guestName = escalation.guestName || '对方';
    await messenger.sendTextToChat(
      ownerEvent.chatId,
      `已转告 ${guestName}${learnedNote}。`,
      ownerEvent.messageId
    );
  }

  async handleDismissEscalation(escalationId: string, cardMessageId: string): Promise<void> {
    const updated = this.deps.repo.markEscalationStatus(escalationId, 'dismissed');
    if (updated) {
      await this.deps.messenger
        .patchCard(cardMessageId, buildOwnerBriefCard({ escalation: updated }))
        .catch((err) => logger.warn('Failed to patch dismissed brief card', err));
    }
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
