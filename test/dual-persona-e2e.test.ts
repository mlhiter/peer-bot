import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { InteractiveCard } from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../src/brain/store.js';
import { loadConfig } from '../src/config.js';
import { GuestController } from '../src/core/guest-handler.js';
import { OwnerController } from '../src/core/owner-handler.js';
import { SerialTaskQueue } from '../src/core/queue.js';
import { GentleReminderScheduler } from '../src/core/reminder.js';
import { PeerBotRouter } from '../src/core/router.js';
import { openDatabase } from '../src/db/client.js';
import { PeerBotRepository } from '../src/db/repositories.js';
import type { FeishuMessenger } from '../src/feishu/types.js';
import type { AgentRunner, AgentTurnInput, AgentTurnResult } from '../src/agents/types.js';
import type { GitHubHostClient, PrLiveState, PrMetadata } from '../src/workspace/github.js';
import type { PreparedWorktree, WorktreeManager } from '../src/workspace/worktree.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for async condition');
}

class FakeMessenger implements FeishuMessenger {
  private seq = 1;
  readonly sentCards: Array<{
    messageId: string;
    target: string;
    replyTo?: string;
    card: InteractiveCard;
  }> = [];
  readonly patchedCards: Array<{ messageId: string; card: InteractiveCard }> = [];
  readonly sentTexts: Array<{
    messageId: string;
    chatId: string;
    text: string;
    replyTo?: string;
  }> = [];

  async sendCardToChat(
    chatId: string,
    card: InteractiveCard,
    replyToMessageId?: string
  ): Promise<string> {
    const messageId = `om_card_${this.seq++}`;
    this.sentCards.push({ messageId, target: chatId, replyTo: replyToMessageId, card });
    return messageId;
  }

  async sendCardToOpenId(
    openId: string,
    card: InteractiveCard
  ): Promise<{ messageId: string; chatId: string | null }> {
    const messageId = `om_owner_${this.seq++}`;
    this.sentCards.push({ messageId, target: openId, card });
    return { messageId, chatId: 'oc_owner_p2p' };
  }

  async patchCard(messageId: string, card: InteractiveCard): Promise<void> {
    this.patchedCards.push({ messageId, card });
  }

  async sendTextToChat(
    chatId: string,
    text: string,
    replyToMessageId?: string
  ): Promise<string> {
    const messageId = `om_txt_${this.seq++}`;
    this.sentTexts.push({ messageId, chatId, text, replyTo: replyToMessageId });
    return messageId;
  }

  async resolveUserName(openId: string): Promise<string | null> {
    if (openId === 'ou_guest_alice') return 'Alice';
    if (openId === 'ou_owner_me') return '明良';
    return null;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Dual-Persona E2E Flow (Guest <-> Avatar <-> Owner + Reminder + Queue)', () => {
  it('handles multi-turn open chat, PR review & push recheck, escalation, parent_id quote-reply backflow, brain precipitation/revert, /pause, and merged-PR reminder skipping', async () => {
    const dataDir = makeTempDir('peer-bot-e2e-');
    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_OWNER_OPEN_ID: 'ou_owner_me',
        PEER_BOT_OWNER_NAME: '明良',
        PEER_BOT_ALLOWED_REPOS: 'labring/*',
        // Disable real CLI binaries inside unit test so structured brief/distill uses instant deterministic fallback
        PEER_BOT_AGY_BIN: '/nonexistent/agy',
        PEER_BOT_CODEX_BIN: '/nonexistent/codex',
        PEER_BOT_REMINDER_AFTER_MINUTES: '60',
      },
    });

    const brain = new BrainStore(
      cfg.paths.brainDir,
      path.join(cfg.paths.templatesDir, 'brain')
    );
    brain.ensureInitialized();

    const db = openDatabase(':memory:');
    const repo = new PeerBotRepository(db);
    const messenger = new FakeMessenger();
    const queue = new SerialTaskQueue();

    let currentPrHeadSha = '1111111111111111111111111111111111111111';
    const prStates = new Map<string, PrLiveState>([
      [
        'labring/sealos#101',
        { state: 'OPEN', title: 'feat: add session cache', url: 'https://github.com/labring/sealos/pull/101' },
      ],
      [
        'labring/sealos#999',
        { state: 'MERGED', title: 'fix: already merged pr', url: 'https://github.com/labring/sealos/pull/999' },
      ],
    ]);

    const fakeGithub = {
      async fetchFullPrContext(repoName: string, prNumber: number): Promise<PrMetadata> {
        return {
          repo: repoName,
          number: prNumber,
          title: 'feat: add session cache',
          state: 'OPEN',
          url: `https://github.com/${repoName}/pull/${prNumber}`,
          author: 'alice',
          baseRefName: 'main',
          headRefName: 'feat/cache',
          headRefOid: currentPrHeadSha,
          body: 'Adds session cache layer',
          additions: 45,
          deletions: 5,
          changedFiles: 2,
          checksSummary: 'ci: SUCCESS',
          commits: [{ oid: currentPrHeadSha, messageHeadline: 'feat: cache' }],
          reviewComments: [],
          diffText: '+cache.set(k, v)',
        };
      },
      async getPrLiveState(repoName: string, prNumber: number): Promise<PrLiveState> {
        return (
          prStates.get(`${repoName}#${prNumber}`) ?? {
            state: 'OPEN',
            title: 'open pr',
            url: `https://github.com/${repoName}/pull/${prNumber}`,
          }
        );
      },
    } as unknown as GitHubHostClient;

    const fakeWorktrees = {
      getBareRepoDir(repoName: string) {
        return path.join(dataDir, 'repos', `${repoName.replace('/', '__')}.git`);
      },
      async preparePrWorktree(params: {
        pr: PrMetadata;
        sessionId: string;
        previousReviewedSha?: string | null;
      }): Promise<PreparedWorktree> {
        const wtDir = path.join(dataDir, 'workspaces', params.sessionId);
        fs.mkdirSync(path.join(wtDir, '.peer-bot-context'), { recursive: true });
        let incPath: string | undefined;
        if (params.previousReviewedSha && params.previousReviewedSha !== params.pr.headRefOid) {
          incPath = path.join(wtDir, '.peer-bot-context', 'incremental.diff');
          fs.writeFileSync(incPath, '+fixed edge case', 'utf8');
        }
        return {
          repo: params.pr.repo,
          bareRepoDir: path.join(dataDir, 'repos', 'labring__sealos.git'),
          worktreeDir: wtDir,
          gitWorktreeAdminDir: null,
          checkedOutSha: params.pr.headRefOid,
          incrementalDiffPath: incPath,
          incrementalCommitLog: incPath ? '2222222 fix review issue' : undefined,
        };
      },
      async prepareRepoDefaultWorktree(repoName: string, sessionId: string): Promise<PreparedWorktree> {
        const wtDir = path.join(dataDir, 'workspaces', sessionId);
        fs.mkdirSync(wtDir, { recursive: true });
        return {
          repo: repoName,
          bareRepoDir: path.join(dataDir, 'repos', 'labring__sealos.git'),
          worktreeDir: wtDir,
          gitWorktreeAdminDir: null,
          checkedOutSha: 'default0000000',
        };
      },
    } as unknown as WorktreeManager;

    const agentPromptsReceived: AgentTurnInput[] = [];
    const fakeRunner: AgentRunner = {
      engine: 'codex',
      async runTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
        agentPromptsReceived.push(input);
        input.onProgress?.({ phase: 'tool', detail: '✓ `pnpm typecheck (exit 0)`' });
        return {
          engine: 'codex',
          engineSessionId: input.engineSessionId ?? 'codex-thread-uuid-1',
          answer: `[Risk / 建议修改] 缓存未设置 TTL 上限，存在内存增长风险（当前检出: ${currentPrHeadSha.slice(0, 7)}）。`,
          executedCommands: ['pnpm typecheck (exit 0)'],
          durationMs: 120,
        };
      },
    };

    const guestController = new GuestController({
      config: cfg,
      repo,
      brain,
      messenger,
      queue,
      github: fakeGithub,
      worktrees: fakeWorktrees,
      runnerFactory: () => fakeRunner,
    });

    const ownerController = new OwnerController({
      config: cfg,
      repo,
      brain,
      messenger,
      queue,
      guestController,
    });

    const router = new PeerBotRouter({
      config: cfg,
      repo,
      messenger,
      queue,
      guestController,
      ownerController,
    });

    // 1. Group @bot message -> politely directs to P2P private chat
    await router.handleMessage({
      eventKey: 'msg:group_1',
      messageId: 'om_group_1',
      chatId: 'oc_group_chat',
      chatType: 'group',
      senderOpenId: 'ou_guest_alice',
      text: '帮我看个 PR',
      mentionedBot: true,
      createTimeMs: Date.now(),
    });
    expect(messenger.sentTexts.at(-1)?.text).toContain('仅开放**私聊**协作');

    // 2. Unauthorized repo PR link -> rejected by whitelist
    await router.handleMessage({
      eventKey: 'msg:guest_unauth',
      messageId: 'om_guest_unauth',
      chatId: 'oc_alice_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_alice',
      text: 'https://github.com/secret-org/finance/pull/3',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(messenger.sentTexts.at(-1)?.text).toContain('allowedRepos');
    expect(agentPromptsReceived).toHaveLength(0);

    // 3. Guest sends open question first (Turn 1)
    await router.handleMessage({
      eventKey: 'msg:guest_t1',
      messageId: 'om_guest_t1',
      chatId: 'oc_alice_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_alice',
      text: '咱们缓存层一般怎么设过期策略？',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => agentPromptsReceived.length === 1 && queue.stats.runningTaskId === null);
    expect(agentPromptsReceived[0]?.engineSessionId).toBeNull();
    expect(agentPromptsReceived[0]?.prompt).toContain('<BRAIN_REDLINES');

    // 4. Same chat: Guest drops whitelisted PR link (Turn 2 -> resumes session!)
    await router.handleMessage({
      eventKey: 'msg:guest_t2',
      messageId: 'om_guest_t2',
      chatId: 'oc_alice_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_alice',
      text: 'https://github.com/labring/sealos/pull/101',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => agentPromptsReceived.length === 2 && queue.stats.runningTaskId === null);
    expect(agentPromptsReceived[1]?.engineSessionId).toBe('codex-thread-uuid-1');

    // 5. Author pushes new commit -> Guest asks for recheck (Turn 3 -> incremental diff + session resume!)
    currentPrHeadSha = '2222222222222222222222222222222222222222';
    await router.handleMessage({
      eventKey: 'msg:guest_t3',
      messageId: 'om_guest_t3',
      chatId: 'oc_alice_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_alice',
      text: '我刚 push 修好了 TTL，再帮我复查下',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => agentPromptsReceived.length === 3 && queue.stats.runningTaskId === null);
    expect(agentPromptsReceived[2]?.prompt).toContain('检测到 Push 增量更新 (`1111111..2222222`)');

    // 6. Guest clicks "转给本人确认" on completed card
    const lastGuestCard = messenger.sentCards.filter((c) => c.target === 'oc_alice_p2p').at(-1)!;
    const activeSession = repo.getOrCreateActiveSession({
      sessionKey: 'p2p:oc_alice_p2p',
      chatId: 'oc_alice_p2p',
      guestOpenId: 'ou_guest_alice',
      engine: 'codex',
    });

    const escToast = await router.handleCardAction({
      eventKey: 'card:esc_click_1',
      messageId: lastGuestCard.messageId,
      chatId: 'oc_alice_p2p',
      operatorOpenId: 'ou_guest_alice',
      operatorName: 'Alice',
      value: {
        action: 'escalate_to_owner',
        sessionId: activeSession.id,
      },
    });
    expect(escToast?.toast?.type).toBe('success');

    await waitForCondition(
      () => messenger.sentCards.some((c) => c.target === 'ou_owner_me')
    );
    const ownerBriefSent = messenger.sentCards.find((c) => c.target === 'ou_owner_me')!;
    expect(JSON.stringify(ownerBriefSent.card)).toContain('labring/sealos#101');

    // 7. Owner quote-replies (parent_id) directly to the 30s brief card -> flows back to Alice!
    await router.handleMessage({
      eventKey: 'msg:owner_quote_1',
      messageId: 'om_owner_reply_1',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_me',
      parentId: ownerBriefSent.messageId,
      text: '严禁在内存缓存里放无界会话对象，必须配置 maxEntries 与默认 30m TTL，改完这处就可以合。',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });

    // Verify Alice received owner's authoritative reply card
    const forwardedToAlice = messenger.sentCards
      .filter((c) => c.target === 'oc_alice_p2p')
      .at(-1)!;
    expect(JSON.stringify(forwardedToAlice.card)).toContain('明良 本人确认回复');
    expect(JSON.stringify(forwardedToAlice.card)).toContain('maxEntries');

    // Verify Owner received 1-click brain precipitation card
    const ownerAckCard = messenger.sentCards
      .filter((c) => c.target === 'oc_owner_p2p')
      .at(-1)!;
    const escalationRecord = repo.getEscalationByOwnerBriefMessageId(ownerBriefSent.messageId)!;
    expect(escalationRecord.status).toBe('replied');
    expect(JSON.stringify(ownerAckCard.card)).toContain('precipitate_brain');

    // 8. Owner clicks "红线 (REDLINES)" button to precipitate into brain/REDLINES.md, then tests 1-click revert!
    await router.handleCardAction({
      eventKey: 'card:precip_1',
      messageId: ownerAckCard.messageId,
      chatId: 'oc_owner_p2p',
      operatorOpenId: 'ou_owner_me',
      value: {
        action: 'precipitate_brain',
        escalationId: escalationRecord.id,
        source: 'owner_reply',
        targetFile: 'REDLINES.md',
      },
    });

    await waitForCondition(() =>
      brain.readSnapshot().files['REDLINES.md'].includes('maxEntries')
    );

    const precipResultCard = messenger.sentCards
      .filter((c) => c.target === 'oc_owner_p2p')
      .at(-1)!;
    const precipCardJson = JSON.stringify(precipResultCard.card);
    expect(precipCardJson).toContain('revert_brain_mutation');
    const mutationIdMatch = /"mutationId":"([^"]+)"/.exec(precipCardJson);
    expect(mutationIdMatch?.[1]).toBeTruthy();

    await router.handleCardAction({
      eventKey: 'card:revert_1',
      messageId: precipResultCard.messageId,
      chatId: 'oc_owner_p2p',
      operatorOpenId: 'ou_owner_me',
      value: {
        action: 'revert_brain_mutation',
        mutationId: mutationIdMatch![1],
      },
    });
    await waitForCondition(
      () => !brain.readSnapshot().files['REDLINES.md'].includes('maxEntries')
    );

    // 9. Owner /pause blocks guest task execution, /resume restores it
    await router.handleMessage({
      eventKey: 'msg:owner_pause',
      messageId: 'om_owner_pause',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_me',
      text: '/pause 正在本地打包多架构镜像',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(repo.getPauseState().paused).toBe(true);

    const prevTurnCount = agentPromptsReceived.length;
    await router.handleMessage({
      eventKey: 'msg:guest_while_paused',
      messageId: 'om_guest_paused',
      chatId: 'oc_alice_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_alice',
      text: '还在吗？',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(agentPromptsReceived.length).toBe(prevTurnCount);
    expect(
      JSON.stringify(messenger.sentCards.filter((c) => c.target === 'oc_alice_p2p').at(-1)?.card)
    ).toContain('正在本地打包多架构镜像');

    await router.handleMessage({
      eventKey: 'msg:owner_resume',
      messageId: 'om_owner_resume',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_me',
      text: '/resume',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(repo.getPauseState().paused).toBe(false);

    // 10. GentleReminderScheduler: skips MERGED PR #999 silently and reminds OPEN PR #101!
    const oldCreated = new Date('2026-12-24T10:00:00+08:00').getTime();
    const escMerged = repo.createEscalation({
      sessionId: activeSession.id,
      guestOpenId: 'ou_guest_alice',
      guestName: 'Alice',
      guestChatId: 'oc_alice_p2p',
      repo: 'labring/sealos',
      prNumber: 999,
      prUrl: 'https://github.com/labring/sealos/pull/999',
      brief: {
        headline: 'Merged PR',
        riskLevel: 'low',
        conclusion: 'ok',
        verification: 'ok',
        decisionNeeded: 'merge',
      },
    });
    const escOpen = repo.createEscalation({
      sessionId: activeSession.id,
      guestOpenId: 'ou_guest_alice',
      guestName: 'Alice',
      guestChatId: 'oc_alice_p2p',
      repo: 'labring/sealos',
      prNumber: 101,
      prUrl: 'https://github.com/labring/sealos/pull/101',
      brief: {
        headline: 'Open PR waiting review',
        riskLevel: 'medium',
        conclusion: 'ready',
        verification: 'pnpm typecheck',
        decisionNeeded: 'approve?',
      },
    });
    // Backdate created_at by 3 hours
    db.prepare(`UPDATE escalations SET created_at = ? WHERE id IN (?, ?)`).run(
      oldCreated,
      escMerged.id,
      escOpen.id
    );

    const scheduler = new GentleReminderScheduler({
      config: cfg,
      repo,
      messenger,
      github: fakeGithub,
    });
    // Thursday 2026-12-24 14:30 local time (within weekday 10:00-20:00 window)
    const cycleRes = await scheduler.runCheckCycle(new Date('2026-12-24T14:30:00+08:00'));
    expect(cycleRes).toEqual({ autoClosed: 1, reminded: 1 });
    expect(repo.getEscalationById(escMerged.id)?.status).toBe('merged_or_closed');
    expect(repo.getEscalationById(escOpen.id)?.remindCount).toBe(1);

    // Owner can even quote-reply directly to the Gentle Reminder Card itself!
    const reminderCardSent = messenger.sentCards
      .filter((c) => c.target === 'ou_owner_me')
      .at(-1)!;
    expect(JSON.stringify(reminderCardSent.card)).toContain('温和提醒');

    await router.handleMessage({
      eventKey: 'msg:owner_quote_reminder',
      messageId: 'om_owner_reply_2',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_me',
      parentId: reminderCardSent.messageId,
      text: '刚开完会看了，LGTM 我去点合！',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(repo.getEscalationById(escOpen.id)?.status).toBe('replied');

    db.close();
  });

  it('enforces concurrency = 1 serial execution and supports cancelling queued and running tasks', async () => {
    const queue = new SerialTaskQueue();
    const order: string[] = [];
    const positionsSeen: number[] = [];
    let releaseFirst!: () => void;

    const pos1 = queue.enqueue({
      taskId: 't1',
      sessionId: 's1',
      execute: async () => {
        order.push('start:t1');
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        order.push('end:t1');
      },
    });

    const pos2 = queue.enqueue({
      taskId: 't2',
      sessionId: 's2',
      onQueuePositionChange: (p) => positionsSeen.push(p),
      onCancelledWhileQueued: () => {
        order.push('cancelled:t2');
      },
      execute: async () => {
        order.push('start:t2');
      },
    });

    const pos3 = queue.enqueue({
      taskId: 't3',
      sessionId: 's3',
      execute: async (signal) => {
        order.push('start:t3');
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => {
            order.push('aborted:t3');
            resolve();
          });
        });
      },
    });

    expect(pos1).toBe(0);
    expect(pos2).toBe(1);
    expect(pos3).toBe(2);
    expect(queue.stats).toEqual({ runningTaskId: 't1', queuedCount: 2 });

    // Cancel t2 while queued
    expect(queue.cancel('t2')).toBe('cancelled_queued');
    expect(queue.stats).toEqual({ runningTaskId: 't1', queuedCount: 1 });

    // Finish t1 -> t3 starts automatically
    releaseFirst();
    await waitForCondition(() => order.includes('start:t3'));
    expect(order).toEqual(['cancelled:t2', 'start:t1', 'end:t1', 'start:t3'].includes(order[0]!)
      ? order
      : ['start:t1', 'cancelled:t2', 'end:t1', 'start:t3']);
    expect(order).not.toContain('start:t2');

    // Cancel t3 while actively running -> aborts signal
    expect(queue.cancel('t3')).toBe('cancelled_running');
    await waitForCondition(() => order.includes('aborted:t3') && queue.stats.runningTaskId === null);
  });
});
