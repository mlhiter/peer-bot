import path from 'node:path';
import {
  detectMentionedAllowedRepo,
  isRepoAllowed,
  type PeerBotConfig,
} from '../config.js';
import type { BrainStore } from '../brain/store.js';
import type { PeerBotRepository, SessionRecord, TaskKind } from '../db/repositories.js';
import {
  buildGuestTaskCard,
  buildOwnerBriefCard,
  buildPausedNoticeCard,
  type GuestCardState,
} from '../feishu/cards.js';
import { ThrottledCardStreamer } from '../feishu/streamer.js';
import type { FeishuMessenger, InboundMessageEvent } from '../feishu/types.js';
import { ensureSessionScratchDir } from '../sandbox/home.js';
import {
  extractGitHubPrLinks,
  type GitHubHostClient,
  type PrMetadata,
} from '../workspace/github.js';
import type { WorktreeManager } from '../workspace/worktree.js';
import { buildGuestTurnPrompt } from '../agents/prompt.js';
import { generateOwnerBrief } from '../agents/structured-llm.js';
import type { AgentRunner } from '../agents/types.js';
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
  runnerFactory: (engine: SessionRecord['engine']) => AgentRunner;
}

export class GuestController {
  private readonly escalatingCards = new Set<string>();

  constructor(private readonly deps: GuestControllerDeps) {}

  private buildSessionKey(chatId: string): string {
    return `p2p:${chatId}`;
  }

  async handleInboundMessage(event: InboundMessageEvent): Promise<void> {
    const text = event.text.trim();
    if (!text) return;

    const guestName =
      event.senderName ||
      (await this.deps.messenger.resolveUserName(event.senderOpenId)) ||
      `同事(${event.senderOpenId.slice(-6)})`;

    const sessionKey = this.buildSessionKey(event.chatId);

    // Guest slash commands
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
        `🆕 已开启全新话题上下文。你可以直接发送 GitHub PR 链接触发本地验证与 Review，或自由提问架构、代码设计与历史踩坑问题。`,
        event.messageId
      );
      return;
    }

    if (text === '/help') {
      await this.deps.messenger.sendTextToChat(
        event.chatId,
        [
          `👋 你好，我是 ${this.deps.config.owner.name} 的本地技术分身（${this.deps.config.feishu.botName}）：`,
          `1. **发 PR 链接**：自动在独立沙箱检出 git worktree，结合 ${this.deps.config.owner.name} 的红线与偏好做 Review 与定向本地验证；Push 新提交后可直接说“改好了再看下”增量复查。`,
          `2. **自由问答**：同一会话内随时探讨代码设计、架构背景、历史踩坑经验。`,
          `3. **转交本人**：分身回复卡片下方可一键「转给 ${this.deps.config.owner.name} 确认」，本人拍板后会自动回流到这里。`,
          `4. **重置话题**：发送 \`/new\` 可开启全新会话上下文。`,
        ].join('\n'),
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
    if (session.engine !== this.deps.config.agent.defaultEngine) {
      session =
        this.deps.repo.updateSession(session.id, {
          engine: this.deps.config.agent.defaultEngine,
          engineSessionId: null,
        }) ?? session;
    }

    // Respect owner /pause mode
    const pauseState = this.deps.repo.getPauseState();
    if (pauseState.paused && event.senderOpenId !== this.deps.config.owner.openId) {
      const card = buildPausedNoticeCard({
        botName: this.deps.config.feishu.botName,
        ownerName: this.deps.config.owner.name,
        reason: pauseState.reason,
        sessionId: session.id,
        guestMessage: text,
      });
      await this.deps.messenger.sendCardToChat(event.chatId, card, event.messageId);
      return;
    }

    // Check PR links against allowedRepos whitelist upfront
    const prLinks = extractGitHubPrLinks(text);
    const primaryPrLink = prLinks[0];
    if (primaryPrLink && !isRepoAllowed(this.deps.config, primaryPrLink.fullRepo)) {
      await this.deps.messenger.sendTextToChat(
        event.chatId,
        `⚠️ 仓库 \`${primaryPrLink.fullRepo}\` 当前未在 ${this.deps.config.owner.name} 配置的允许本地检出白名单（\`allowedRepos\`）中，分身不会自动拉取该仓库代码。\n你仍可直接描述具体技术问题与我讨论，或让 ${this.deps.config.owner.name} 将该仓库加入白名单。`,
        event.messageId
      );
      return;
    }

    const kind: TaskKind = primaryPrLink ? 'pr_review' : 'chat';
    await this.enqueueGuestTurn({
      session,
      guestName,
      userMessage: text,
      kind,
      replyToMessageId: event.messageId,
      explicitPrLink: primaryPrLink ?? null,
      forcePrRecheck: false,
    });
  }

  async triggerPrRecheck(params: {
    sessionId: string;
    operatorOpenId: string;
    operatorName?: string;
    replyToMessageId?: string;
  }): Promise<void> {
    const session = this.deps.repo.getSessionById(params.sessionId);
    if (!session || !session.activeRepo || !session.activePrNumber) {
      if (session) {
        await this.deps.messenger.sendTextToChat(
          session.chatId,
          '当前会话尚未绑定任何 GitHub PR，请先发送一条 PR 链接。'
        );
      }
      return;
    }

    const guestName =
      params.operatorName ||
      session.guestName ||
      (await this.deps.messenger.resolveUserName(params.operatorOpenId)) ||
      '同事';

    await this.enqueueGuestTurn({
      session,
      guestName,
      userMessage: `请拉取 ${session.activeRepo}#${session.activePrNumber} 的最新远端提交，针对上次审查后的增量改动进行复查与定向本地验证。`,
      kind: 'pr_recheck',
      replyToMessageId: params.replyToMessageId,
      explicitPrLink: null,
      forcePrRecheck: true,
    });
  }

  private async enqueueGuestTurn(params: {
    session: SessionRecord;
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

    const willQueue = Boolean(queue.stats.runningTaskId) || queue.stats.queuedCount > 0;
    const initialPosition = queue.stats.queuedCount + (queue.stats.runningTaskId ? 1 : 0);

    const cardState: GuestCardState = {
      botName: config.feishu.botName,
      ownerName: config.owner.name,
      sessionId: params.session.id,
      taskId: task.id,
      phase: willQueue ? 'queued' : 'running',
      queuePosition: initialPosition,
      repoLabel: params.explicitPrLink?.fullRepo ?? params.session.activeRepo,
      prNumber: params.explicitPrLink?.prNumber ?? params.session.activePrNumber,
      prUrl: params.explicitPrLink?.url ?? params.session.activePrUrl,
      checkedOutSha: params.session.lastReviewedSha,
      progressLogs: ['正在初始化任务...'],
    };

    const cardMessageId = await messenger.sendCardToChat(
      params.session.chatId,
      buildGuestTaskCard(cardState),
      params.replyToMessageId
    );
    repo.updateTask(task.id, { cardMessageId });

    const streamer = new ThrottledCardStreamer(messenger, cardMessageId, 1000);
    const pushProgress = (logLine?: string, partialText?: string) => {
      if (logLine) {
        const last = cardState.progressLogs?.[cardState.progressLogs.length - 1];
        if (last !== logLine) {
          cardState.progressLogs = [...(cardState.progressLogs ?? []), logLine].slice(-8);
        }
      }
      if (partialText !== undefined) {
        cardState.answerMarkdown = partialText;
      }
      streamer.scheduleUpdate(buildGuestTaskCard(cardState));
    };

    queue.enqueue({
      taskId: task.id,
      sessionId: params.session.id,
      onQueuePositionChange: (pos) => {
        if (cardState.phase === 'queued') {
          cardState.queuePosition = pos;
          streamer.scheduleUpdate(buildGuestTaskCard(cardState));
        }
      },
      onCancelledWhileQueued: async () => {
        repo.updateTask(task.id, {
          status: 'cancelled',
          finishedAt: Date.now(),
        });
        cardState.phase = 'cancelled';
        await streamer.flushFinal(buildGuestTaskCard(cardState));
      },
      execute: async (signal) => {
        const latestSession = repo.getSessionById(params.session.id) ?? params.session;
        repo.updateTask(task.id, { status: 'running', startedAt: Date.now() });
        cardState.phase = 'running';
        pushProgress('已开始执行，正在解析代码与会话上下文...');

        try {
          let cwd = latestSession.worktreePath || '';
          let bareRepoDir: string | null = null;
          let gitWorktreeAdminDir: string | null = null;
          let prContext: PrMetadata | null = null;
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
            pushProgress(
              `正在拉取 PR 元数据与变更: \`${params.explicitPrLink.fullRepo}#${params.explicitPrLink.prNumber}\`...`
            );
            prContext = await this.deps.github.fetchFullPrContext(
              params.explicitPrLink.fullRepo,
              params.explicitPrLink.prNumber
            );

            const isSamePr =
              latestSession.activeRepo?.toLowerCase() === prContext.repo.toLowerCase() &&
              latestSession.activePrNumber === prContext.number;
            const prevSha = isSamePr ? latestSession.lastReviewedSha : null;

            pushProgress(
              `正在检出独立隔离 worktree (\`${prContext.headRefOid.slice(0, 7)}\`)...`
            );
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

            cardState.repoLabel = prContext.repo;
            cardState.prNumber = prContext.number;
            cardState.prUrl = prContext.url;
            cardState.checkedOutSha = wt.checkedOutSha;

            repo.updateSession(latestSession.id, {
              activeRepo: prContext.repo,
              activePrNumber: prContext.number,
              activePrUrl: prContext.url,
              activePrTitle: prContext.title,
              lastReviewedSha: wt.checkedOutSha,
              worktreePath: wt.worktreeDir,
            });
          } else if (targetPrRepo && targetPrNumber) {
            // Case 2: Session already bound to a PR — check if guest pushed new commits (incremental recheck!)
            const looksLikeRecheckRequest =
              params.forcePrRecheck ||
              /(再看|复查|push|推了|改好|修了|更新了|重跑|recheck)/i.test(params.userMessage);

            if (looksLikeRecheckRequest || !cwd) {
              pushProgress(`正在检查 \`${targetPrRepo}#${targetPrNumber}\` 远端最新提交...`);
              prContext = await this.deps.github.fetchFullPrContext(targetPrRepo, targetPrNumber);
              const prevSha = latestSession.lastReviewedSha;

              if (!cwd || prevSha !== prContext.headRefOid) {
                pushProgress(
                  prevSha && prevSha !== prContext.headRefOid
                    ? `检测到新提交 \`${prevSha.slice(0, 7)} -> ${prContext.headRefOid.slice(0, 7)}\`，正在同步增量 worktree...`
                    : `正在准备 PR worktree (\`${prContext.headRefOid.slice(0, 7)}\`)...`
                );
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

                cardState.checkedOutSha = wt.checkedOutSha;
                repo.updateSession(latestSession.id, {
                  activePrTitle: prContext.title,
                  lastReviewedSha: wt.checkedOutSha,
                  worktreePath: wt.worktreeDir,
                });
              } else {
                bareRepoDir = this.deps.worktrees.getBareRepoDir(targetPrRepo);
                gitWorktreeAdminDir = path.join(
                  bareRepoDir,
                  'worktrees',
                  path.basename(cwd)
                );
              }
            } else {
              bareRepoDir = this.deps.worktrees.getBareRepoDir(targetPrRepo);
              gitWorktreeAdminDir = path.join(
                bareRepoDir,
                'worktrees',
                path.basename(cwd)
              );
            }
          } else {
            // Case 3: Pure Q&A without an active PR — auto-mount whitelisted repo if mentioned
            const mentionedRepo = detectMentionedAllowedRepo(config, params.userMessage);
            const repoToMount = latestSession.activeRepo ?? mentionedRepo;
            if (repoToMount && isRepoAllowed(config, repoToMount)) {
              if (!cwd) {
                pushProgress(`正在挂载 \`${repoToMount}\` 只读隔离工作区...`);
                const wt = await this.deps.worktrees.prepareRepoDefaultWorktree(
                  repoToMount,
                  latestSession.id
                );
                cwd = wt.worktreeDir;
                bareRepoDir = wt.bareRepoDir;
                gitWorktreeAdminDir = wt.gitWorktreeAdminDir;
                cardState.repoLabel = repoToMount;
                cardState.checkedOutSha = wt.checkedOutSha;
                repo.updateSession(latestSession.id, {
                  activeRepo: repoToMount,
                  lastReviewedSha: wt.checkedOutSha,
                  worktreePath: wt.worktreeDir,
                });
              } else {
                bareRepoDir = this.deps.worktrees.getBareRepoDir(repoToMount);
                gitWorktreeAdminDir = path.join(
                  bareRepoDir,
                  'worktrees',
                  path.basename(cwd)
                );
              }
            } else {
              cwd = ensureSessionScratchDir(config, latestSession.id);
            }
          }

          const brainSnapshot = this.deps.brain.readSnapshot();
          const pendingOwnerNotes = repo.consumePendingOwnerNotes(latestSession.id);
          const strippedWithoutUrl = params.explicitPrLink
            ? params.userMessage.replace(params.explicitPrLink.url, '').trim()
            : params.userMessage.trim();
          const isBarePrLinkOnly = Boolean(params.explicitPrLink && strippedWithoutUrl.length < 4);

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
            pendingOwnerNotes,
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
            onProgress: (evt) => {
              pushProgress(evt.detail, evt.partialText);
            },
          });

          const verificationSummary =
            turnResult.executedCommands.length > 0
              ? turnResult.executedCommands.slice(-6).join('; ')
              : '纯静态代码审查与知识库核对（未执行 shell 构建命令）';

          repo.updateSession(refreshedSession.id, {
            engineSessionId: turnResult.engineSessionId,
            lastTurnQuestion: params.userMessage,
            lastTurnAnswer: turnResult.answer,
            lastVerificationSummary: verificationSummary,
          });

          repo.updateTask(task.id, {
            status: 'completed',
            resultText: turnResult.answer,
            finishedAt: Date.now(),
          });

          cardState.phase = 'completed';
          cardState.answerMarkdown = turnResult.answer;
          cardState.verificationCommands = turnResult.executedCommands;
          await streamer.flushFinal(buildGuestTaskCard(cardState));
        } catch (err) {
          const isCancelled = signal.aborted;
          const errMsg = err instanceof Error ? err.message : String(err);
          logger.warn(`Task ${task.id} terminated (cancelled=${isCancelled}): ${errMsg}`);

          repo.updateTask(task.id, {
            status: isCancelled ? 'cancelled' : 'failed',
            errorText: errMsg,
            finishedAt: Date.now(),
          });

          cardState.phase = isCancelled ? 'cancelled' : 'failed';
          cardState.errorMessage = errMsg;
          await streamer.flushFinal(buildGuestTaskCard(cardState));
        }
      },
    });
  }

  async handleEscalateToOwner(params: {
    sessionId: string;
    taskId?: string;
    guestCardMessageId: string;
    operatorOpenId: string;
    operatorName?: string;
    pausedRawMessage?: string;
  }): Promise<void> {
    const { config, repo, messenger } = this.deps;
    if (!config.owner.openId) {
      await messenger.sendTextToChat(
        repo.getSessionById(params.sessionId)?.chatId ?? '',
        `⚠️ 尚未在配置中绑定主人 PEER_BOT_OWNER_OPEN_ID，暂时无法转交简报。`
      );
      return;
    }

    // Prevent duplicate concurrent clicks on the same card
    if (this.escalatingCards.has(params.guestCardMessageId)) return;
    if (repo.getEscalationByGuestCardMessageId(params.guestCardMessageId)) return;
    this.escalatingCards.add(params.guestCardMessageId);

    try {
      const session = repo.getSessionById(params.sessionId);
      if (!session) return;

      const guestName =
        params.operatorName ||
        session.guestName ||
        (await messenger.resolveUserName(params.operatorOpenId)) ||
        `同事(${params.operatorOpenId.slice(-6)})`;

      const topicLabel =
        session.activeRepo && session.activePrNumber
          ? `${session.activeRepo}#${session.activePrNumber} ${session.activePrTitle || ''}`.trim()
          : session.activeRepo
            ? `${session.activeRepo} 技术确认`
            : '技术咨询与拍板请求';

      const question = params.pausedRawMessage || session.lastTurnQuestion || '请求本人确认';
      const answer =
        params.pausedRawMessage
          ? `（分身暂停接单期间访客直接发起转交）访客原话：${params.pausedRawMessage}`
          : session.lastTurnAnswer || '（暂无分身输出）';

      const brief = await generateOwnerBrief({
        config,
        topicLabel,
        guestName,
        question,
        answer,
        verificationSummary: session.lastVerificationSummary,
      });

      const escalation = repo.createEscalation({
        sessionId: session.id,
        taskId: params.taskId ?? null,
        guestOpenId: session.guestOpenId,
        guestName,
        guestChatId: session.chatId,
        guestCardMessageId: params.guestCardMessageId,
        repo: session.activeRepo,
        prNumber: session.activePrNumber,
        prUrl: session.activePrUrl,
        prTitle: session.activePrTitle,
        brief,
      });

      const ownerCard = buildOwnerBriefCard({ escalation });
      const sent = await messenger.sendCardToOpenId(config.owner.openId, ownerCard);
      const ownerChatId = sent.chatId ?? repo.getOwnerChatId();
      if (sent.messageId) {
        repo.bindEscalationOwnerMessage(escalation.id, ownerChatId, sent.messageId, true);
      }

      // Update guest card button state to "已转交本人确认" if triggered from a completed task card
      if (params.taskId) {
        const task = repo.getTaskById(params.taskId);
        if (task && task.status === 'completed') {
          const updatedGuestCard = buildGuestTaskCard({
            botName: config.feishu.botName,
            ownerName: config.owner.name,
            sessionId: session.id,
            taskId: task.id,
            phase: 'completed',
            repoLabel: session.activeRepo,
            prNumber: session.activePrNumber,
            prUrl: session.activePrUrl,
            checkedOutSha: session.lastReviewedSha,
            answerMarkdown: task.resultText || session.lastTurnAnswer || '',
            escalated: true,
          });
          await messenger.patchCard(params.guestCardMessageId, updatedGuestCard);
        }
      }
    } catch (err) {
      logger.error('Failed to escalate session to owner', err);
    } finally {
      this.escalatingCards.delete(params.guestCardMessageId);
    }
  }
}
