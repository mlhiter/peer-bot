import path from 'node:path';
import {
  detectMentionedAllowedRepo,
  isRepoAllowed,
  type PeerBotConfig,
} from '../config.js';
import type { BrainStore } from '../brain/store.js';
import type { OwnerActivityTracker } from '../activity/tracker.js';
import type {
  EscalationKind,
  OwnerBriefPayload,
  PeerBotRepository,
  SessionRecord,
  TaskKind,
} from '../db/repositories.js';
import {
  buildManualGitHubReviewSyncCard,
  buildOwnerBriefCard,
  truncateForFeishuMessage,
} from '../feishu/cards.js';
import type { FeishuMessenger, InboundMessageEvent } from '../feishu/types.js';
import { ensureSessionScratchDir } from '../sandbox/home.js';
import {
  extractGitHubPrLinks,
  type GitHubHostClient,
  type PrMetadata,
} from '../workspace/github.js';
import {
  buildPreparedGitHubReviewSync,
  extractStructuredGitHubReview,
  type GitHubReviewSyncResult,
  type PreparedGitHubReviewSync,
} from '../workspace/github-review.js';
import type { WorktreeManager } from '../workspace/worktree.js';
import { buildGuestTurnPrompt } from '../agents/prompt.js';
import { buildFallbackOwnerBrief } from '../agents/structured-llm.js';
import type { AgentRunner } from '../agents/types.js';
import {
  detectExplicitColleagueEscalationRequest,
  extractStructuredEscalation,
  hasNaturalEscalationMention,
  stripAllInternalBlocks,
  type EscalationDecisionLevel,
  type StructuredEscalationSignal,
} from './escalation.js';
import type { SerialTaskQueue } from './queue.js';
import { logger } from '../utils/logger.js';

export interface GuestControllerDeps {
  config: PeerBotConfig;
  repo: PeerBotRepository;
  brain: BrainStore;
  messenger: FeishuMessenger;
  queue: SerialTaskQueue;
  github: GitHubHostClient;
  worktrees: WorktreeManager;
  activityTracker?: Pick<OwnerActivityTracker, 'ensureFresh' | 'readCurrentMarkdown'> | null;
  runnerFactory: (engine: SessionRecord['engine']) => AgentRunner;
}

const RECHECK_INTENT_REGEX = /(再看|复查|push|推了|改好|修了|更新了|重跑|recheck)/i;

export class GuestController {
  private readonly syncingTasks = new Set<string>();

  constructor(private readonly deps: GuestControllerDeps) {}

  private buildSessionKey(chatId: string): string {
    return `p2p:${chatId}`;
  }

  private isOwnerUser(openId: string): boolean {
    return Boolean(this.deps.config.owner.openId && openId === this.deps.config.owner.openId);
  }

  private async sendColleagueReply(
    chatId: string,
    markdown: string,
    replyToMessageId?: string
  ): Promise<string> {
    const content = truncateForFeishuMessage(markdown);
    if (typeof this.deps.messenger.sendPostToChat === 'function') {
      return this.deps.messenger.sendPostToChat(chatId, content, replyToMessageId);
    }
    return this.deps.messenger.sendTextToChat(chatId, content, replyToMessageId);
  }

  private formatGitHubReviewLine(sync: GitHubReviewSyncResult): string | null {
    if (sync.state !== 'synced') return null;
    const parts: string[] = [];
    if (sync.inlineCommentCount > 0) {
      parts.push(`${sync.inlineCommentCount} 条行评`);
    }
    if (sync.resolvedThreadCount > 0) {
      parts.push(`自动 Resolve ${sync.resolvedThreadCount} 条旧 thread`);
    }
    if (sync.repliedThreadCount > 0) {
      parts.push(`回复了 ${sync.repliedThreadCount} 条旧 thread`);
    }
    if (parts.length === 0 && !sync.reviewUrl) {
      return null;
    }
    const target = sync.reviewUrl ? `[GitHub PR](${sync.reviewUrl})` : 'GitHub PR';
    return parts.length > 0
      ? `行评也顺手同步到 ${target} 了（${parts.join('，')}）。`
      : `评审意见已顺手同步到 ${target}。`;
  }

  async handleInboundMessage(event: InboundMessageEvent): Promise<void> {
    const text = event.text.trim();
    if (!text) return;

    const guestName =
      event.senderName ||
      (await this.deps.messenger.resolveUserName(event.senderOpenId)) ||
      `同事(${event.senderOpenId.slice(-6)})`;

    const sessionKey = this.buildSessionKey(event.chatId);

    // Quiet power-user reset shortcut (never pushed in UI)
    if (text === '/new' || text === '/reset') {
      this.deps.repo.resetActiveSession({
        sessionKey,
        chatId: event.chatId,
        guestOpenId: event.senderOpenId,
        guestName,
        engine: this.deps.config.agent.defaultEngine,
      });
      await this.deps.messenger.sendTextToChat(
        event.chatId,
        '好，新聊一个，说吧。',
        event.messageId
      );
      return;
    }

    if (text === '/help') {
      await this.deps.messenger.sendTextToChat(
        event.chatId,
        `直接发 PR 链接或者代码问题给我就行，看完回复你；需要拍板或高风险的地方我会顺手同步给 ${this.deps.config.owner.name}。`,
        event.messageId
      );
      return;
    }

    // Check PR links against allowedRepos whitelist upfront
    const prLinks = extractGitHubPrLinks(text);
    const primaryPrLink = prLinks[0] ?? null;
    if (primaryPrLink && !isRepoAllowed(this.deps.config, primaryPrLink.fullRepo)) {
      await this.deps.messenger.sendTextToChat(
        event.chatId,
        `\`${primaryPrLink.fullRepo}\` 这边我没权限拉代码，你可以直接贴下相关片段或者问题描述，咱直接聊。`,
        event.messageId
      );
      return;
    }

    let session = this.deps.repo.getOrCreateActiveSession({
      sessionKey,
      chatId: event.chatId,
      guestOpenId: event.senderOpenId,
      guestName,
      engine: this.deps.config.agent.defaultEngine,
    });

    // Respect owner /pause mode: friendly plain reply + auto-forward to owner (zero buttons!)
    const pauseState = this.deps.repo.getPauseState();
    if (pauseState.paused && !this.isOwnerUser(event.senderOpenId)) {
      const reasonPart = pauseState.reason ? `（${pauseState.reason}）` : '';
      const replyText = `${this.deps.config.owner.name} 这会儿不太方便处理${reasonPart}，我先帮你把话带给他，等他空了看。`;
      const guestReplyMsgId = await this.deps.messenger.sendTextToChat(
        event.chatId,
        replyText,
        event.messageId
      );
      await this.deliverAutonomousEscalation({
        session,
        taskId: null,
        guestName,
        guestReplyMessageId: guestReplyMsgId,
        level: 'decision',
        riskLevel: 'medium',
        headline: `暂停期间来自 ${guestName} 的消息`,
        summary: text.slice(0, 220),
        reason: `当前处于暂停状态${reasonPart}，已自动转交给你。`,
        verificationSummary: null,
        pr: primaryPrLink
          ? {
              repo: primaryPrLink.fullRepo,
              number: primaryPrLink.prNumber,
              url: primaryPrLink.url,
              title: null,
            }
          : null,
      });
      return;
    }

    // Automatic invisible context switching so colleagues never manage "sessions"
    session = this.maybeAutoSwitchSession({
      session,
      sessionKey,
      chatId: event.chatId,
      guestOpenId: event.senderOpenId,
      guestName,
      text,
      primaryPrLink,
      nowMs: event.createTimeMs || Date.now(),
    });

    if (session.engine !== this.deps.config.agent.defaultEngine) {
      session =
        this.deps.repo.updateSession(session.id, {
          engine: this.deps.config.agent.defaultEngine,
          engineSessionId: null,
        }) ?? session;
    }

    const kind: TaskKind = primaryPrLink ? 'pr_review' : 'chat';
    await this.enqueueGuestTurn({
      session,
      guestOpenId: event.senderOpenId,
      guestName,
      userMessage: text,
      kind,
      replyToMessageId: event.messageId,
      explicitPrLink: primaryPrLink,
      forcePrRecheck: false,
    });
  }

  private maybeAutoSwitchSession(params: {
    session: SessionRecord;
    sessionKey: string;
    chatId: string;
    guestOpenId: string;
    guestName: string;
    text: string;
    primaryPrLink: { fullRepo: string; prNumber: number; url: string } | null;
    nowMs: number;
  }): SessionRecord {
    const { session, primaryPrLink, text, nowMs } = params;
    const hasPriorTurn = Boolean(session.lastTurnQuestion || session.engineSessionId);
    if (!hasPriorTurn) return session;

    // 1. Switched to a different PR link -> start fresh context automatically
    if (
      primaryPrLink &&
      session.activeRepo &&
      session.activePrNumber &&
      (session.activeRepo.toLowerCase() !== primaryPrLink.fullRepo.toLowerCase() ||
        session.activePrNumber !== primaryPrLink.prNumber)
    ) {
      logger.info(
        `Auto-switching session for ${params.sessionKey}: PR ${session.activeRepo}#${session.activePrNumber} -> ${primaryPrLink.fullRepo}#${primaryPrLink.prNumber}`
      );
      return this.deps.repo.resetActiveSession({
        sessionKey: params.sessionKey,
        chatId: params.chatId,
        guestOpenId: params.guestOpenId,
        guestName: params.guestName,
        engine: this.deps.config.agent.defaultEngine,
      });
    }

    // 2. Idle timeout reset when starting an unrelated new conversation (preserve PR rechecks even after hours)
    const idleMs = Math.max(1, this.deps.config.session.idleResetHours) * 3_600_000;
    const isIdleExpired = nowMs - session.updatedAt >= idleMs;
    if (isIdleExpired && !primaryPrLink) {
      const mentionsActivePr =
        Boolean(session.activePrNumber) &&
        (RECHECK_INTENT_REGEX.test(text) ||
          text.includes(`#${session.activePrNumber}`) ||
          /这个\s*pr|上面那个\s*pr/i.test(text));
      if (!mentionsActivePr) {
        logger.info(
          `Auto-resetting idle session ${session.id} (${params.sessionKey}) after >= ${this.deps.config.session.idleResetHours}h`
        );
        return this.deps.repo.resetActiveSession({
          sessionKey: params.sessionKey,
          chatId: params.chatId,
          guestOpenId: params.guestOpenId,
          guestName: params.guestName,
          engine: this.deps.config.agent.defaultEngine,
        });
      }
    }

    // 3. Pure Q&A mentioning a different whitelisted repo when not talking about the active PR
    if (!primaryPrLink && !RECHECK_INTENT_REGEX.test(text)) {
      const mentionedRepo = detectMentionedAllowedRepo(this.deps.config, text);
      if (
        mentionedRepo &&
        session.activeRepo &&
        mentionedRepo.toLowerCase() !== session.activeRepo.toLowerCase()
      ) {
        logger.info(
          `Auto-switching session for ${params.sessionKey}: repo ${session.activeRepo} -> ${mentionedRepo}`
        );
        return this.deps.repo.resetActiveSession({
          sessionKey: params.sessionKey,
          chatId: params.chatId,
          guestOpenId: params.guestOpenId,
          guestName: params.guestName,
          engine: this.deps.config.agent.defaultEngine,
        });
      }
    }

    return session;
  }

  private async enqueueGuestTurn(params: {
    session: SessionRecord;
    guestOpenId: string;
    guestName: string;
    userMessage: string;
    kind: TaskKind;
    replyToMessageId?: string;
    explicitPrLink: { fullRepo: string; prNumber: number; url: string } | null;
    forcePrRecheck: boolean;
  }): Promise<void> {
    const { config, repo, messenger, queue } = this.deps;
    const task = repo.createTask({
      sessionId: params.session.id,
      triggerMessageId: params.replyToMessageId ?? null,
      kind: params.kind,
      prompt: params.userMessage,
    });

    // Subtle human-like ack: add "OnIt" emoji reaction on the colleague's message (no noisy progress cards!)
    let reactionId: string | null = null;
    if (params.replyToMessageId && typeof messenger.addReaction === 'function') {
      reactionId = await messenger.addReaction(params.replyToMessageId, 'OnIt');
    }

    const willQueue = Boolean(queue.stats.runningTaskId) || queue.stats.queuedCount > 0;
    if (willQueue) {
      await messenger.sendTextToChat(
        params.session.chatId,
        '前面还在看一个东西，马上轮到你哈。',
        params.replyToMessageId
      );
    }

    const cleanupReaction = async () => {
      if (reactionId && params.replyToMessageId && typeof messenger.removeReaction === 'function') {
        await messenger.removeReaction(params.replyToMessageId, reactionId);
        reactionId = null;
      }
    };

    queue.enqueue({
      taskId: task.id,
      sessionId: params.session.id,
      onCancelledWhileQueued: async () => {
        repo.updateTask(task.id, {
          status: 'cancelled',
          finishedAt: Date.now(),
        });
        await cleanupReaction();
      },
      execute: async (signal) => {
        const latestSession = repo.getSessionById(params.session.id) ?? params.session;
        repo.updateTask(task.id, { status: 'running', startedAt: Date.now() });

        try {
          let cwd = latestSession.worktreePath || '';
          let bareRepoDir: string | null = null;
          let gitWorktreeAdminDir: string | null = null;
          let prContext: PrMetadata | null = null;
          let isPrReviewTurn = false;
          let incrementalInfo: {
            previousSha: string;
            newSha: string;
            incrementalDiffRelPath?: string;
            commitLog?: string;
          } | null = null;

          const targetPrRepo = params.explicitPrLink?.fullRepo ?? latestSession.activeRepo;
          const targetPrNumber = params.explicitPrLink?.prNumber ?? latestSession.activePrNumber;

          // Case 1: Explicit PR link in this message
          if (params.explicitPrLink) {
            isPrReviewTurn = true;
            prContext = await this.deps.github.fetchFullPrContext(
              params.explicitPrLink.fullRepo,
              params.explicitPrLink.prNumber
            );

            const isSamePr =
              latestSession.activeRepo?.toLowerCase() === prContext.repo.toLowerCase() &&
              latestSession.activePrNumber === prContext.number;
            const prevSha = isSamePr ? latestSession.lastReviewedSha : null;

            const wt = await this.deps.worktrees.preparePrWorktree({
              pr: prContext,
              sessionId: latestSession.id,
              previousReviewedSha: prevSha,
            });

            cwd = wt.worktreeDir;
            bareRepoDir = wt.bareRepoDir;
            gitWorktreeAdminDir = wt.gitWorktreeAdminDir;

            if (prevSha && prevSha !== wt.checkedOutSha) {
              incrementalInfo = {
                previousSha: prevSha,
                newSha: wt.checkedOutSha,
                incrementalDiffRelPath: wt.incrementalDiffPath
                  ? path.relative(wt.worktreeDir, wt.incrementalDiffPath)
                  : undefined,
                commitLog: wt.incrementalCommitLog,
              };
            }

            repo.updateSession(latestSession.id, {
              activeRepo: prContext.repo,
              activePrNumber: prContext.number,
              activePrUrl: prContext.url,
              activePrTitle: prContext.title,
              lastReviewedSha: wt.checkedOutSha,
              worktreePath: wt.worktreeDir,
            });
          } else if (targetPrRepo && targetPrNumber) {
            // Case 2: Session already bound to a PR — check if guest pushed new commits
            const looksLikeRecheckRequest =
              params.forcePrRecheck || RECHECK_INTENT_REGEX.test(params.userMessage);

            if (looksLikeRecheckRequest || !cwd) {
              isPrReviewTurn = looksLikeRecheckRequest;
              prContext = await this.deps.github.fetchFullPrContext(targetPrRepo, targetPrNumber);
              const prevSha = latestSession.lastReviewedSha;

              if (!cwd || prevSha !== prContext.headRefOid) {
                if (prevSha && prevSha !== prContext.headRefOid) {
                  isPrReviewTurn = true;
                }
                const wt = await this.deps.worktrees.preparePrWorktree({
                  pr: prContext,
                  sessionId: latestSession.id,
                  previousReviewedSha: prevSha,
                });
                cwd = wt.worktreeDir;
                bareRepoDir = wt.bareRepoDir;
                gitWorktreeAdminDir = wt.gitWorktreeAdminDir;

                if (prevSha && prevSha !== wt.checkedOutSha) {
                  incrementalInfo = {
                    previousSha: prevSha,
                    newSha: wt.checkedOutSha,
                    incrementalDiffRelPath: wt.incrementalDiffPath
                      ? path.relative(wt.worktreeDir, wt.incrementalDiffPath)
                      : undefined,
                    commitLog: wt.incrementalCommitLog,
                  };
                }

                repo.updateSession(latestSession.id, {
                  activePrTitle: prContext.title,
                  lastReviewedSha: wt.checkedOutSha,
                  worktreePath: wt.worktreeDir,
                });
              } else {
                bareRepoDir = this.deps.worktrees.getBareRepoDir(targetPrRepo);
                gitWorktreeAdminDir = path.join(bareRepoDir, 'worktrees', path.basename(cwd));
              }
            } else {
              bareRepoDir = this.deps.worktrees.getBareRepoDir(targetPrRepo);
              gitWorktreeAdminDir = path.join(bareRepoDir, 'worktrees', path.basename(cwd));
            }
          } else {
            // Case 3: Pure Q&A without an active PR — auto-mount whitelisted repo if mentioned
            const mentionedRepo = detectMentionedAllowedRepo(config, params.userMessage);
            const repoToMount = latestSession.activeRepo ?? mentionedRepo;
            if (repoToMount && isRepoAllowed(config, repoToMount)) {
              if (!cwd) {
                const wt = await this.deps.worktrees.prepareRepoDefaultWorktree(
                  repoToMount,
                  latestSession.id
                );
                cwd = wt.worktreeDir;
                bareRepoDir = wt.bareRepoDir;
                gitWorktreeAdminDir = wt.gitWorktreeAdminDir;
                repo.updateSession(latestSession.id, {
                  activeRepo: repoToMount,
                  lastReviewedSha: wt.checkedOutSha,
                  worktreePath: wt.worktreeDir,
                });
              } else {
                bareRepoDir = this.deps.worktrees.getBareRepoDir(repoToMount);
                gitWorktreeAdminDir = path.join(bareRepoDir, 'worktrees', path.basename(cwd));
              }
            } else {
              cwd = ensureSessionScratchDir(config, latestSession.id);
            }
          }

          const brainSnapshot = this.deps.brain.readSnapshot();
          const activitySummary = this.deps.activityTracker
            ? await this.deps.activityTracker.ensureFresh().catch((err) => {
                logger.warn('按需刷新主人工作状态摘要失败（继续执行任务）', err);
                return this.deps.activityTracker?.readCurrentMarkdown() ?? null;
              })
            : null;
          const pendingOwnerNotes = repo.consumePendingOwnerNotes(latestSession.id);
          const strippedWithoutUrl = params.explicitPrLink
            ? params.userMessage.replace(params.explicitPrLink.url, '').trim()
            : params.userMessage.trim();
          const isBarePrLinkOnly = Boolean(params.explicitPrLink && strippedWithoutUrl.length < 4);
          const openPeerBotThreads = (prContext?.reviewThreads ?? []).filter(
            (t) => !t.isResolved && t.isPeerBot
          );
          const shouldCollectGitHubReview = Boolean(
            prContext &&
              isPrReviewTurn &&
              config.githubReview.mode !== 'off' &&
              prContext.state === 'OPEN'
          );
          const canAutoEscalate =
            Boolean(config.owner.openId) &&
            !this.isOwnerUser(params.guestOpenId) &&
            config.escalation.mode !== 'off';

          const refreshedSession = repo.getSessionById(latestSession.id) ?? latestSession;
          const prompt = buildGuestTurnPrompt({
            config,
            brain: brainSnapshot,
            isResumeTurn: Boolean(refreshedSession.engineSessionId),
            guestName: params.guestName,
            userMessage: params.userMessage,
            activeRepo: refreshedSession.activeRepo,
            pr: prContext,
            isBarePrLinkOnly,
            incrementalInfo,
            openPeerBotThreads,
            includeGitHubReviewOutput: shouldCollectGitHubReview,
            includeEscalationOutput: canAutoEscalate,
            pendingOwnerNotes,
            activitySummary,
            activityFilePath: config.activity.enabled ? config.paths.activityFile : null,
          });

          const runner = this.deps.runnerFactory(refreshedSession.engine);
          const turnResult = await runner.runTurn({
            sessionId: refreshedSession.id,
            engineSessionId: refreshedSession.engineSessionId,
            cwd,
            bareRepoDir,
            gitWorktreeAdminDir,
            prompt,
            signal,
          });

          const { structured: structuredReview } = extractStructuredGitHubReview(turnResult.answer);
          const { signal: escalationSignal } = extractStructuredEscalation(turnResult.answer);
          const cleanAnswer = stripAllInternalBlocks(turnResult.answer, { streaming: false });
          const finalAnswerMarkdown = cleanAnswer || turnResult.answer.trim();

          const verificationSummary =
            turnResult.executedCommands.length > 0
              ? turnResult.executedCommands.slice(-6).join('; ')
              : '纯静态代码审查（未执行本地构建命令）';

          let githubReviewPayloadJson: string | null = null;
          let githubReviewSync: GitHubReviewSyncResult | null = null;

          if (prContext && isPrReviewTurn && config.githubReview.mode !== 'off') {
            if (prContext.state !== 'OPEN') {
              githubReviewSync = {
                state: 'skipped',
                inlineCommentCount: 0,
                resolvedThreadCount: 0,
                repliedThreadCount: 0,
                demotedCount: 0,
                message: `PR 当前状态为 ${prContext.state}`,
              };
            } else {
              const prepared = buildPreparedGitHubReviewSync({
                repo: prContext.repo,
                prNumber: prContext.number,
                headSha: prContext.headRefOid,
                botName: config.feishu.botName,
                diffText: prContext.diffText,
                displayMarkdown: finalAnswerMarkdown,
                structured: structuredReview,
                openPeerBotThreads,
                executedCommands: turnResult.executedCommands,
                autoResolveThreads: config.githubReview.autoResolveThreads,
                requestChangesOnBlocker: config.githubReview.requestChangesOnBlocker,
              });
              githubReviewPayloadJson = JSON.stringify(prepared);

              if (config.githubReview.mode === 'auto') {
                githubReviewSync = await this.executeGitHubReviewSync(prepared);
              } else {
                githubReviewSync = {
                  state: 'pending_manual',
                  event: prepared.event,
                  inlineCommentCount: prepared.inlineComments.length,
                  resolvedThreadCount: prepared.resolvedThreads.length,
                  repliedThreadCount: prepared.threadReplies.length,
                  demotedCount: prepared.demotedFindingsCount,
                };
              }
            }
          }

          // Determine whether to autonomously escalate to the owner
          const resolvedEscalation = canAutoEscalate
            ? this.resolveEscalationDecision({
                userMessage: params.userMessage,
                answerMarkdown: finalAnswerMarkdown,
                signal: escalationSignal,
                hasBlocker: Boolean(structuredReview?.hasBlocker),
                pr: prContext,
                session: refreshedSession,
              })
            : null;

          // Compose clean, natural colleague message
          let colleagueReply = finalAnswerMarkdown;
          if (githubReviewSync) {
            const ghLine = this.formatGitHubReviewLine(githubReviewSync);
            if (ghLine) {
              colleagueReply = `${colleagueReply}\n\n${ghLine}`;
            }
          }
          if (
            resolvedEscalation &&
            !hasNaturalEscalationMention(colleagueReply, config.owner.name)
          ) {
            const noteLine =
              resolvedEscalation.level === 'decision'
                ? `这块我顺手同步给 ${config.owner.name} 了，等他看一眼确认完我告诉你。`
                : `这块我顺手跟 ${config.owner.name} 同步了一声。`;
            colleagueReply = `${colleagueReply}\n\n${noteLine}`;
          }

          repo.updateSession(refreshedSession.id, {
            engineSessionId: turnResult.engineSessionId,
            lastTurnQuestion: params.userMessage,
            lastTurnAnswer: finalAnswerMarkdown,
            lastVerificationSummary: verificationSummary,
          });

          let sentMessageId = '';
          const shouldUseManualSyncCard = Boolean(
            config.githubReview.mode === 'manual' &&
              githubReviewSync &&
              (githubReviewSync.state === 'pending_manual' || githubReviewSync.state === 'failed')
          );

          if (shouldUseManualSyncCard && githubReviewSync) {
            sentMessageId = await messenger.sendCardToChat(
              refreshedSession.chatId,
              buildManualGitHubReviewSyncCard({
                taskId: task.id,
                sessionId: refreshedSession.id,
                answerMarkdown: colleagueReply,
                sync: githubReviewSync,
              }),
              params.replyToMessageId
            );
          } else {
            sentMessageId = await this.sendColleagueReply(
              refreshedSession.chatId,
              colleagueReply,
              params.replyToMessageId
            );
          }

          repo.updateTask(task.id, {
            cardMessageId: sentMessageId || null,
            status: 'completed',
            resultText: finalAnswerMarkdown,
            githubReviewPayload: githubReviewPayloadJson,
            githubReviewResult: githubReviewSync ? JSON.stringify(githubReviewSync) : null,
            finishedAt: Date.now(),
          });

          await cleanupReaction();

          // Deliver autonomous escalation to owner after replying to colleague
          if (resolvedEscalation) {
            await this.deliverAutonomousEscalation({
              session: repo.getSessionById(refreshedSession.id) ?? refreshedSession,
              taskId: task.id,
              guestName: params.guestName,
              guestReplyMessageId: sentMessageId || null,
              level: resolvedEscalation.level,
              riskLevel: resolvedEscalation.riskLevel,
              headline: resolvedEscalation.headline,
              summary: resolvedEscalation.summary,
              reason: resolvedEscalation.reason,
              verificationSummary,
              pr: prContext
                ? {
                    repo: prContext.repo,
                    number: prContext.number,
                    url: prContext.url,
                    title: prContext.title,
                  }
                : null,
            });
          }
        } catch (err) {
          const isCancelled = signal.aborted;
          const errMsg = err instanceof Error ? err.message : String(err);
          logger.warn(`Task ${task.id} terminated (cancelled=${isCancelled}): ${errMsg}`);

          repo.updateTask(task.id, {
            status: isCancelled ? 'cancelled' : 'failed',
            errorText: errMsg,
            finishedAt: Date.now(),
          });

          await cleanupReaction();
          if (!isCancelled) {
            await messenger
              .sendTextToChat(
                latestSession.chatId,
                `刚才看这块的时候卡住了，你可以再发一次或者直接找 ${config.owner.name} 看下。`,
                params.replyToMessageId
              )
              .catch(() => {});
          }
        }
      },
    });
  }

  private resolveEscalationDecision(params: {
    userMessage: string;
    answerMarkdown: string;
    signal: StructuredEscalationSignal | null;
    hasBlocker: boolean;
    pr: PrMetadata | null;
    session: SessionRecord;
  }): {
    level: Exclude<EscalationDecisionLevel, 'none'>;
    riskLevel: OwnerBriefPayload['riskLevel'];
    headline: string;
    summary: string;
    reason: string;
  } | null {
    const { config } = this.deps;
    const explicitAsk = detectExplicitColleagueEscalationRequest(
      params.userMessage,
      config.owner.name
    );

    let level: EscalationDecisionLevel = params.signal?.level ?? 'none';
    if (explicitAsk || params.hasBlocker) {
      level = 'decision';
    }

    if (level === 'none') return null;
    if (config.escalation.mode === 'decision_only' && level === 'fyi') {
      return null;
    }

    const topicLabel =
      params.pr
        ? `${params.pr.repo}#${params.pr.number} ${params.pr.title}`.trim()
        : params.session.activeRepo && params.session.activePrNumber
          ? `${params.session.activeRepo}#${params.session.activePrNumber} ${params.session.activePrTitle || ''}`.trim()
          : params.session.activeRepo
            ? `${params.session.activeRepo} 技术讨论`
            : '技术问题确认';

    const fallbackBrief = buildFallbackOwnerBrief({
      topicLabel,
      question: params.userMessage,
      answer: params.answerMarkdown,
    });

    const riskLevel: OwnerBriefPayload['riskLevel'] = params.hasBlocker
      ? 'blocker'
      : params.signal?.riskLevel ?? (level === 'decision' ? fallbackBrief.riskLevel : 'low');

    return {
      level,
      riskLevel,
      headline: params.signal?.headline || fallbackBrief.headline,
      summary: params.signal?.summary || fallbackBrief.conclusion,
      reason:
        params.signal?.reason ||
        (explicitAsk
          ? `同事希望转告你：${params.userMessage.slice(0, 140)}`
          : fallbackBrief.decisionNeeded),
    };
  }

  private async deliverAutonomousEscalation(params: {
    session: SessionRecord;
    taskId: string | null;
    guestName: string;
    guestReplyMessageId: string | null;
    level: EscalationKind;
    riskLevel: OwnerBriefPayload['riskLevel'];
    headline: string;
    summary: string;
    reason: string;
    verificationSummary: string | null;
    pr: { repo: string; number: number; url: string; title: string | null } | null;
  }): Promise<void> {
    const { config, repo, messenger } = this.deps;
    if (!config.owner.openId) return;

    try {
      const targetRepo = params.pr?.repo ?? params.session.activeRepo;
      const targetPrNumber = params.pr?.number ?? params.session.activePrNumber;
      const targetPrUrl = params.pr?.url ?? params.session.activePrUrl;
      const targetPrTitle = params.pr?.title ?? params.session.activePrTitle;

      const brief: OwnerBriefPayload = {
        headline: params.headline.slice(0, 80),
        riskLevel: params.riskLevel,
        conclusion: params.summary.slice(0, 260),
        verification: params.verificationSummary || '未执行本地命令',
        decisionNeeded: params.reason.slice(0, 260),
      };

      // Deduplicate active escalations for the same PR or same session
      const existing =
        targetRepo && targetPrNumber
          ? repo.findActiveEscalationForPr(targetRepo, targetPrNumber)
          : repo.findActiveEscalationForSession(params.session.id);

      if (existing) {
        const upgradingFromFyi = existing.kind === 'fyi' && params.level === 'decision';
        const nextKind: EscalationKind =
          existing.kind === 'decision' || params.level === 'decision' ? 'decision' : 'fyi';
        const nextStatus = nextKind === 'decision' ? 'pending' : 'fyi';

        const updated = repo.updateEscalationBrief(existing.id, {
          kind: nextKind,
          status: nextStatus,
          brief,
          taskId: params.taskId,
          guestCardMessageId: params.guestReplyMessageId,
        });

        if (updated && updated.ownerBriefMessageId) {
          await messenger
            .patchCard(updated.ownerBriefMessageId, buildOwnerBriefCard({ escalation: updated }))
            .catch((err) => logger.warn('Failed to patch existing owner escalation card', err));
        }

        // If an earlier FYI escalated to a real decision, ping owner cleanly once
        if (upgradingFromFyi && updated) {
          const sent = await messenger.sendCardToOpenId(
            config.owner.openId,
            buildOwnerBriefCard({ escalation: updated })
          );
          if (sent.messageId) {
            repo.bindEscalationOwnerMessage(
              updated.id,
              sent.chatId ?? repo.getOwnerChatId(),
              sent.messageId,
              false
            );
          }
        }
        return;
      }

      const escalation = repo.createEscalation({
        sessionId: params.session.id,
        taskId: params.taskId,
        kind: params.level,
        guestOpenId: params.session.guestOpenId,
        guestName: params.guestName,
        guestChatId: params.session.chatId,
        guestCardMessageId: params.guestReplyMessageId,
        repo: targetRepo,
        prNumber: targetPrNumber,
        prUrl: targetPrUrl,
        prTitle: targetPrTitle,
        brief,
      });

      const ownerCard = buildOwnerBriefCard({ escalation });
      const sent = await messenger.sendCardToOpenId(config.owner.openId, ownerCard);
      const ownerChatId = sent.chatId ?? repo.getOwnerChatId();
      if (sent.messageId) {
        repo.bindEscalationOwnerMessage(escalation.id, ownerChatId, sent.messageId, true);
      }
    } catch (err) {
      logger.error('Failed to deliver autonomous escalation to owner', err);
    }
  }

  private async executeGitHubReviewSync(
    prepared: PreparedGitHubReviewSync
  ): Promise<GitHubReviewSyncResult> {
    if (!isRepoAllowed(this.deps.config, prepared.repo)) {
      return {
        state: 'skipped',
        inlineCommentCount: 0,
        resolvedThreadCount: 0,
        repliedThreadCount: 0,
        demotedCount: prepared.demotedFindingsCount,
        message: `仓库 ${prepared.repo} 不在 allowedRepos 白名单内`,
      };
    }

    const github = this.deps.github;
    if (typeof github.submitPullRequestReview !== 'function') {
      return {
        state: 'skipped',
        inlineCommentCount: 0,
        resolvedThreadCount: 0,
        repliedThreadCount: 0,
        demotedCount: prepared.demotedFindingsCount,
        message: '当前 GitHub 客户端未启用 Review 写入能力',
      };
    }

    let resolvedThreadCount = 0;
    let repliedThreadCount = 0;

    // 1. Reply & resolve confirmed-fixed peer-bot inline review threads
    for (const rt of prepared.resolvedThreads) {
      try {
        if (typeof github.replyToReviewThread === 'function') {
          const replyBody = `✅ 已在 commit \`${prepared.headSha.slice(0, 7)}\` 中复查确认修复：${rt.resolutionNote}`;
          await github.replyToReviewThread(rt.threadId, replyBody);
        }
        if (typeof github.resolveReviewThread === 'function') {
          await github.resolveReviewThread(rt.threadId);
          resolvedThreadCount++;
        }
      } catch (err) {
        logger.warn(`Auto-resolve review thread ${rt.threadId} failed`, err);
      }
    }

    // 2. Post follow-up replies on still-open peer-bot threads instead of creating duplicates
    for (const tr of prepared.threadReplies) {
      try {
        if (typeof github.replyToReviewThread === 'function') {
          await github.replyToReviewThread(tr.threadId, tr.body);
          repliedThreadCount++;
        }
      } catch (err) {
        logger.warn(`Reply to review thread ${tr.threadId} failed`, err);
      }
    }

    // 3. Submit PR Review with resolvable inline diff comments
    try {
      const submitted = await github.submitPullRequestReview({
        repo: prepared.repo,
        prNumber: prepared.prNumber,
        commitId: prepared.headSha,
        event: prepared.event,
        body: prepared.summaryBody,
        comments: prepared.inlineComments,
      });

      return {
        state: 'synced',
        reviewId: submitted.reviewId,
        reviewUrl: submitted.htmlUrl,
        event: submitted.event,
        downgradedFromRequestChanges: submitted.downgradedFromRequestChanges,
        inlineCommentCount: submitted.postedInlineCount,
        resolvedThreadCount,
        repliedThreadCount,
        demotedCount: prepared.demotedFindingsCount + submitted.demotedToBodyCount,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.warn(
        `Submit GitHub PR review failed for ${prepared.repo}#${prepared.prNumber}: ${errMsg}`
      );
      return {
        state: 'failed',
        event: prepared.event,
        inlineCommentCount: 0,
        resolvedThreadCount,
        repliedThreadCount,
        demotedCount: prepared.demotedFindingsCount,
        message: errMsg.slice(0, 220),
      };
    }
  }

  async handleSyncGitHubReview(params: {
    taskId: string;
    cardMessageId: string;
  }): Promise<void> {
    if (this.syncingTasks.has(params.taskId)) return;
    this.syncingTasks.add(params.taskId);

    try {
      const { repo, messenger } = this.deps;
      const task = repo.getTaskById(params.taskId);
      if (!task || !task.githubReviewPayload) return;

      if (task.githubReviewResult) {
        try {
          const prev = JSON.parse(task.githubReviewResult) as GitHubReviewSyncResult;
          if (prev.state === 'synced') return;
        } catch {
          // ignore malformed prior state and retry
        }
      }

      const session = repo.getSessionById(task.sessionId);
      if (!session) return;

      const prepared = JSON.parse(task.githubReviewPayload) as PreparedGitHubReviewSync;
      const syncResult = await this.executeGitHubReviewSync(prepared);

      repo.updateTask(task.id, {
        githubReviewResult: JSON.stringify(syncResult),
      });

      const updatedCard = buildManualGitHubReviewSyncCard({
        taskId: task.id,
        sessionId: session.id,
        answerMarkdown: task.resultText || session.lastTurnAnswer || '',
        sync: syncResult,
      });
      await messenger.patchCard(params.cardMessageId, updatedCard);
    } catch (err) {
      logger.error('Failed to sync GitHub PR review from card action', err);
    } finally {
      this.syncingTasks.delete(params.taskId);
    }
  }
}
