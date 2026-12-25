import type { PeerBotConfig } from '../config.js';
import { isRepoAllowed } from '../config.js';
import type { BrainFileName, BrainStore } from '../brain/store.js';
import type { OwnerActivityTracker } from '../activity/tracker.js';
import type { PeerBotRepository } from '../db/repositories.js';
import type { GitHubHostClient } from '../workspace/github.js';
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
  github?: Pick<GitHubHostClient, 'assignIssueToUser'> | null;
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
          `- 底层引擎: \`${config.agent.defaultEngine}\` | 沙箱: \`${config.sandbox.enabled ? '已开启' : '未开启'}\` | 只读 GitHub 代理: \`${config.githubReadProxy.enabled ? '已开启' : '已关闭'}\``,
          `- 主人感知: \`${config.ownerNotify.mode}\` (异常告警: \`${config.ownerNotify.alertOnError ? '开启' : '关闭'}\`) | 自主上升: \`${config.escalation.mode}\` | 自动沉淀 Brain: \`${config.brain.autoLearn ? '已开启' : '已关闭'}\``,
          `- 串行队列: 执行中 \`${qStats.runningTaskId ? '1' : '0'}\` | 排队中 \`${qStats.queuedCount}\``,
          `- 待拍板/待认领事项: \`${pendingEscalations.length}\` 条`,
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

    if (text === '/recent' || text.startsWith('/recent ')) {
      const arg = Number.parseInt(text.slice('/recent'.length).trim(), 10);
      const limit = Number.isFinite(arg) && arg > 0 ? Math.min(arg, 20) : 8;
      const tasks = repo.listRecentGuestTasks(limit, config.owner.openId);
      if (tasks.length === 0) {
        await messenger.sendTextToChat(
          event.chatId,
          '最近还没有同事对话记录。',
          event.messageId
        );
        return;
      }
      const lines = tasks.map((t, idx) => {
        const icon =
          t.status === 'completed'
            ? '✅'
            : t.status === 'failed'
              ? '❌'
              : t.status === 'running'
                ? '⏳'
                : '⚪';
        const who = t.guestName || t.guestOpenId.slice(-6);
        const repoPart = t.activeRepo
          ? t.activePrNumber
            ? ` \`${t.activeRepo}#${t.activePrNumber}\``
            : ` \`${t.activeRepo}\``
          : '';
        const q = t.prompt.replace(/\s+/g, ' ').trim().slice(0, 72);
        const detail =
          t.status === 'failed' && t.errorText
            ? ` | 报错: ${t.errorText.replace(/\s+/g, ' ').slice(0, 90)}`
            : '';
        return `${idx + 1}. ${icon} **${who}**${repoPart}：${q}${detail}`;
      });
      await messenger.sendTextToChat(
        event.chatId,
        `🧾 **最近 ${tasks.length} 条同事交互记录**\n\n${lines.join('\n')}`,
        event.messageId
      );
      return;
    }

    if (text === '/owner-help' || text === '/help') {
      await messenger.sendTextToChat(
        event.chatId,
        [
          `👑 **主人控制台指令**`,
          `- **引用回复任意卡片（回执 / 派单 / 上升 / 异常告警）**：你的意见会自动用自然语气转告给发起同事；可复用规则会后台静默沉淀进 \`brain/*.md\`。`,
          `- \`/pause [原因]\` / \`/resume\`：暂停或恢复自动接单（暂停期间同事消息会自动转交给你）。`,
          `- \`/status\`：查看运行状态、队列、感知模式、只读代理和待处理事项。`,
          `- \`/recent [条数]\`：查看最近同事交互记录与报错摘要。`,
          `- \`/activity\`：立即刷新并预览同事可见的脱敏工作摘要。`,
          `- \`/note <说明>\`：设置置顶在忙说明（清空发 \`/note clear\`）。`,
          `- \`/learn <规则或经验>\`：手动沉淀一条规则写入 \`brain/*.md\`。`,
          `- **直接发 PR 链接或问题**：本人也可以直接私聊自测，并自动带入最近同事对话上下文。`,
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

  async handleAssignIssues(escalationId: string, cardMessageId: string): Promise<void> {
    const { config, repo, messenger, github } = this.deps;
    const escalation = repo.getEscalationById(escalationId);
    if (!escalation || escalation.status === 'assigned') return;

    const assignTarget = escalation.brief.assignTarget;
    if (!assignTarget || !assignTarget.repo || assignTarget.issues.length === 0) {
      return;
    }

    const ownerChatId = escalation.ownerChatId ?? repo.getOwnerChatId();
    if (!isRepoAllowed(config, assignTarget.repo)) {
      if (ownerChatId) {
        await messenger.sendTextToChat(
          ownerChatId,
          `仓库 \`${assignTarget.repo}\` 不在 allowedRepos 白名单内，已拒绝自动 Assign。`
        );
      }
      return;
    }

    if (!github || typeof github.assignIssueToUser !== 'function') {
      if (ownerChatId) {
        await messenger.sendTextToChat(ownerChatId, '当前未配置宿主机 GitHub 客户端，无法执行 Assign。');
      }
      return;
    }

    const assignedNumbers: number[] = [];
    const failedNumbers: Array<{ number: number; error: string }> = [];
    const assigneeLogin = config.owner.githubLogin || '@me';

    for (const iss of assignTarget.issues) {
      try {
        await github.assignIssueToUser(assignTarget.repo, iss.number, assigneeLogin);
        assignedNumbers.push(iss.number);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failedNumbers.push({ number: iss.number, error: msg.slice(0, 120) });
        logger.warn(`Failed to assign ${assignTarget.repo}#${iss.number}`, err);
      }
    }

    if (assignedNumbers.length === 0) {
      if (ownerChatId) {
        const detail = failedNumbers.map((f) => `#${f.number}: ${f.error}`).join('; ');
        await messenger.sendTextToChat(ownerChatId, `❌ Assign 失败：${detail}`);
      }
      return;
    }

    const numText = assignedNumbers.map((n) => `#${n}`).join('、');
    const colleagueNotice = `刚跟 ${config.owner.name} 确认了，他已经认领并把自己 Assign 到 ${assignTarget.repo} 的 ${numText} 了。`;

    const updated = repo.markEscalationAssigned(escalation.id, assignedNumbers, colleagueNotice);
    repo.appendPendingOwnerNote(
      escalation.sessionId,
      `已确认认领并 Assign ${assignTarget.repo} ${numText}`
    );

    if (updated) {
      await messenger
        .patchCard(cardMessageId, buildOwnerBriefCard({ escalation: updated }))
        .catch((err) => logger.warn('Failed to patch assigned task card', err));
    }

    // Notify colleague naturally
    if (typeof messenger.sendPostToChat === 'function') {
      await messenger.sendPostToChat(
        escalation.guestChatId,
        colleagueNotice,
        escalation.guestCardMessageId ?? undefined
      );
    } else {
      await messenger.sendTextToChat(
        escalation.guestChatId,
        colleagueNotice,
        escalation.guestCardMessageId ?? undefined
      );
    }

    if (failedNumbers.length > 0 && ownerChatId) {
      const detail = failedNumbers.map((f) => `#${f.number} (${f.error})`).join('；');
      await messenger.sendTextToChat(
        ownerChatId,
        `已 Assign ${numText} 并通知 ${escalation.guestName || '对方'}；部分失败：${detail}`
      );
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
