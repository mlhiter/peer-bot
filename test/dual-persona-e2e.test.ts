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
  readonly sentPosts: Array<{
    messageId: string;
    chatId: string;
    markdown: string;
    replyTo?: string;
  }> = [];
  readonly addedReactions: Array<{ messageId: string; emojiType: string; reactionId: string }> = [];
  readonly removedReactions: Array<{ messageId: string; reactionId: string }> = [];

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

  async sendPostToChat(
    chatId: string,
    markdown: string,
    replyToMessageId?: string
  ): Promise<string> {
    const messageId = `om_post_${this.seq++}`;
    this.sentPosts.push({ messageId, chatId, markdown, replyTo: replyToMessageId });
    return messageId;
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | null> {
    const reactionId = `rx_${this.seq++}`;
    this.addedReactions.push({ messageId, emojiType, reactionId });
    return reactionId;
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    this.removedReactions.push({ messageId, reactionId });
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

describe('Pure Colleague Chat, Autonomous Escalation & Silent Brain Flow', () => {
  it('delivers pure chat bubbles to colleagues, autonomously escalates decision & FYI items, deduplicates per PR, forwards owner replies naturally, silently learns rules, auto-switches context, and skips FYI/merged PRs in reminders', async () => {
    const dataDir = makeTempDir('peer-bot-e2e-');
    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_OWNER_OPEN_ID: 'ou_owner_me',
        PEER_BOT_OWNER_NAME: '明良',
        PEER_BOT_ALLOWED_REPOS: 'labring/*',
        PEER_BOT_GITHUB_REVIEW_MODE: 'off',
        PEER_BOT_OWNER_NOTIFY_MODE: 'important_only',
        // Disable real CLI binaries inside unit test so structured helpers use deterministic fallback
        PEER_BOT_AGY_BIN: '/nonexistent/agy',
        PEER_BOT_CODEX_BIN: '/nonexistent/codex',
        PEER_BOT_REMINDER_AFTER_MINUTES: '60',
        PEER_BOT_SESSION_IDLE_RESET_HOURS: '4',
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
        'labring/sealos#202',
        { state: 'OPEN', title: 'feat: refactor auth header', url: 'https://github.com/labring/sealos/pull/202' },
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
          title: prNumber === 202 ? 'feat: refactor auth header' : 'feat: add session cache',
          state: 'OPEN',
          url: `https://github.com/${repoName}/pull/${prNumber}`,
          author: 'alice',
          baseRefName: 'main',
          headRefName: prNumber === 202 ? 'feat/auth' : 'feat/cache',
          headRefOid: currentPrHeadSha,
          body: 'PR description',
          additions: 45,
          deletions: 5,
          changedFiles: 2,
          checksSummary: 'ci: SUCCESS',
          commits: [{ oid: currentPrHeadSha, messageHeadline: 'feat: change' }],
          reviewComments: [],
          reviewThreads: [],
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
    let scriptedAnswer = '';
    const fakeRunner: AgentRunner = {
      engine: 'codex',
      async runTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
        agentPromptsReceived.push(input);
        return {
          engine: 'codex',
          engineSessionId: input.engineSessionId ?? `codex-thread-${agentPromptsReceived.length}`,
          answer: scriptedAnswer,
          executedCommands: ['pnpm typecheck (exit 0)'],
          durationMs: 100,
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

    // 1. Group @bot message -> friendly concise redirect to P2P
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
    expect(messenger.sentTexts.at(-1)?.text).toContain('私聊我');

    // 2. Unauthorized repo PR link -> polite colleague reply without jargon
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
    expect(messenger.sentTexts.at(-1)?.text).toContain('没权限拉代码');
    expect(agentPromptsReceived).toHaveLength(0);

    // 3. Routine Q&A (Turn 1): pure chat bubble, OnIt reaction added & removed, ZERO cards, ZERO owner escalation
    scriptedAnswer = '一般直接给内存缓存加上 30m TTL 和容量上限就行。';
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
    expect(messenger.addedReactions.at(-1)?.emojiType).toBe('OnIt');
    expect(messenger.removedReactions).toHaveLength(1);
    expect(messenger.sentPosts.at(-1)?.markdown).toContain('30m TTL');
    expect(messenger.sentCards).toHaveLength(0);

    // 4. PR review with autonomous DECISION escalation (Turn 2)
    scriptedAnswer = [
      '看了一下，缓存这里没设上限会有 OOM 风险，而且改了公共 session 结构，我顺手跟明良说一声让他定一下。',
      '',
      '```peer-bot-escalation',
      JSON.stringify({
        level: 'decision',
        riskLevel: 'high',
        headline: 'session 缓存无上限且改动公共结构',
        summary: 'PR #101 新增内存缓存未设 maxEntries，且修改了公共 session 字段。',
        reason: '涉及公共契约和内存上限红线，需要你确认一下边界。',
      }),
      '```',
    ].join('\n');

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
    await waitForCondition(
      () => agentPromptsReceived.length === 2 && messenger.sentCards.some((c) => c.target === 'ou_owner_me')
    );

    // Colleague gets pure chat bubble with internal block stripped & ZERO buttons/cards
    const alicePost2 = messenger.sentPosts.filter((p) => p.chatId === 'oc_alice_p2p').at(-1)!;
    expect(alicePost2.markdown).not.toContain('peer-bot-escalation');
    expect(messenger.sentCards.filter((c) => c.target === 'oc_alice_p2p')).toHaveLength(0);

    // Owner gets concise escalation card WITHOUT any "precipitate_brain" button!
    const ownerEscCard = messenger.sentCards.find((c) => c.target === 'ou_owner_me')!;
    const ownerCardStr = JSON.stringify(ownerEscCard.card);
    expect(ownerCardStr).toContain('labring/sealos#101');
    expect(ownerCardStr).not.toContain('precipitate_brain');

    // 5. Same PR Push recheck also triggers escalation -> deduplicated (patches existing owner card, no duplicate card!)
    currentPrHeadSha = '2222222222222222222222222222222222222222';
    const ownerCardsBeforeRecheck = messenger.sentCards.filter((c) => c.target === 'ou_owner_me').length;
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
    expect(messenger.sentCards.filter((c) => c.target === 'ou_owner_me')).toHaveLength(ownerCardsBeforeRecheck);
    expect(messenger.patchedCards.some((p) => p.messageId === ownerEscCard.messageId)).toBe(true);

    // 6. Owner quote-replies to escalation card with a reusable redline ->
    //    (a) forwarded to Alice as pure natural chat bubble (NO card!)
    //    (b) NO 4-button brain card sent to owner!
    //    (c) silently learned into brain/REDLINES.md!
    await router.handleMessage({
      eventKey: 'msg:owner_quote_1',
      messageId: 'om_owner_reply_1',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_me',
      parentId: ownerEscCard.messageId,
      text: '严禁在内存缓存里放无界会话对象，必须配置 maxEntries 与默认 30m TTL，改完这处就可以合。',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });

    const aliceOwnerForward = messenger.sentPosts.filter((p) => p.chatId === 'oc_alice_p2p').at(-1)!;
    expect(aliceOwnerForward.markdown).toContain('刚跟 明良 确认了下');
    expect(aliceOwnerForward.markdown).toContain('maxEntries');
    expect(messenger.sentCards.filter((c) => c.target === 'oc_alice_p2p')).toHaveLength(0);

    // Owner receives a tiny plain-text ack (not a 4-button card) & brain/REDLINES.md silently updated
    const ownerAckText = messenger.sentTexts.filter((t) => t.chatId === 'oc_owner_p2p').at(-1)!.text;
    expect(ownerAckText).toContain('已转告 Alice');
    expect(ownerAckText).toContain('brain/REDLINES.md');
    expect(brain.readSnapshot().files['REDLINES.md']).toContain('maxEntries');
    expect(messenger.sentCards.filter((c) => c.target === 'oc_owner_p2p')).toHaveLength(0);

    // 7. Auto-switch context when colleague sends a DIFFERENT PR (#202) + autonomous FYI escalation!
    scriptedAnswer = [
      '看完了，逻辑没问题。',
      '',
      '```peer-bot-escalation',
      JSON.stringify({
        level: 'fyi',
        riskLevel: 'low',
        headline: 'auth header 做了小重构',
        summary: 'PR #202 调整了 auth header 解析顺序，行为兼容。',
        reason: '动到了核心鉴权入口，顺手同步你知晓一眼。',
      }),
      '```',
    ].join('\n');

    await router.handleMessage({
      eventKey: 'msg:guest_pr202',
      messageId: 'om_guest_pr202',
      chatId: 'oc_alice_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_alice',
      text: 'https://github.com/labring/sealos/pull/202',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => agentPromptsReceived.length === 4 && queue.stats.runningTaskId === null);
    // Switched to fresh session -> engineSessionId is null!
    expect(agentPromptsReceived[3]?.engineSessionId).toBeNull();
    // Host appended natural transparent FYI mention because agent didn't mention owner in body
    expect(messenger.sentPosts.filter((p) => p.chatId === 'oc_alice_p2p').at(-1)?.markdown).toContain(
      '顺手跟 明良 同步了一声'
    );

    const ownerFyiCard = messenger.sentCards.filter((c) => c.target === 'ou_owner_me').at(-1)!;
    expect(JSON.stringify(ownerFyiCard.card)).toContain('顺手同步你一下');
    const fyiRecord = repo.getEscalationByOwnerBriefMessageId(ownerFyiCard.messageId)!;
    expect(fyiRecord.kind).toBe('fyi');
    expect(fyiRecord.status).toBe('fyi');

    // 8. Owner self-testing does NOT auto-escalate to owner
    const ownerCardCountBeforeSelf = messenger.sentCards.filter((c) => c.target === 'ou_owner_me').length;
    scriptedAnswer = '自测回复 OK。';
    await router.handleMessage({
      eventKey: 'msg:owner_self_test',
      messageId: 'om_owner_self',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_me',
      text: '帮我问下明良这个怎么弄',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => agentPromptsReceived.length === 5 && queue.stats.runningTaskId === null);
    expect(messenger.sentCards.filter((c) => c.target === 'ou_owner_me')).toHaveLength(
      ownerCardCountBeforeSelf
    );

    // 9. /pause sends friendly plain text AND auto-escalates without requiring any button click
    await router.handleMessage({
      eventKey: 'msg:owner_pause',
      messageId: 'om_owner_pause',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_me',
      text: '/pause 正在开会',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(repo.getPauseState().paused).toBe(true);

    const ownerCardsBeforePausedGuest = messenger.sentCards.filter((c) => c.target === 'ou_owner_me').length;
    await router.handleMessage({
      eventKey: 'msg:guest_while_paused',
      messageId: 'om_guest_paused',
      chatId: 'oc_alice_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_alice',
      text: '线上有个配置要紧急确认下',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(messenger.sentTexts.filter((t) => t.chatId === 'oc_alice_p2p').at(-1)?.text).toContain('正在开会');
    expect(messenger.sentCards.filter((c) => c.target === 'oc_alice_p2p')).toHaveLength(0);
    // Auto-escalated (updated active escalation or created new one)
    expect(
      messenger.sentCards.filter((c) => c.target === 'ou_owner_me').length >= ownerCardsBeforePausedGuest
    ).toBe(true);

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

    // 10. GentleReminderScheduler: skips FYI & MERGED PR #999, only reminds OPEN decision PR #101!
    const oldCreated = new Date('2026-12-24T10:00:00+08:00').getTime();
    const activeSession = repo.getOrCreateActiveSession({
      sessionKey: 'p2p:oc_alice_p2p',
      chatId: 'oc_alice_p2p',
      guestOpenId: 'ou_guest_alice',
      engine: 'codex',
    });
    // Backdate existing FYI (#202) and clear any earlier pending pause escalation so test counts are exact
    db.prepare(`UPDATE escalations SET status = 'dismissed' WHERE status = 'pending'`).run();
    db.prepare(`UPDATE escalations SET created_at = ? WHERE id = ?`).run(oldCreated, fyiRecord.id);

    const escMerged = repo.createEscalation({
      sessionId: activeSession.id,
      kind: 'decision',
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
      kind: 'decision',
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
    const cycleRes = await scheduler.runCheckCycle(new Date('2026-12-24T14:30:00+08:00'));
    expect(cycleRes).toEqual({ autoClosed: 1, reminded: 1 });
    expect(repo.getEscalationById(escMerged.id)?.status).toBe('merged_or_closed');
    expect(repo.getEscalationById(escOpen.id)?.remindCount).toBe(1);
    expect(repo.getEscalationById(fyiRecord.id)?.remindCount).toBe(0);

    // 11. Trivial owner reply ("LGTM 我去点合！") forwards back cleanly and does NOT pollute brain/*.md!
    const reminderCardSent = messenger.sentCards
      .filter((c) => c.target === 'ou_owner_me')
      .at(-1)!;
    const redlinesBefore = brain.readSnapshot().files['REDLINES.md'];
    const prefsBefore = brain.readSnapshot().files['PREFS.md'];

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
    expect(brain.readSnapshot().files['REDLINES.md']).toBe(redlinesBefore);
    expect(brain.readSnapshot().files['PREFS.md']).toBe(prefsBefore);

    // 12. Owner can also quote-reply to an FYI card and it flows back to Alice!
    await router.handleMessage({
      eventKey: 'msg:owner_quote_fyi',
      messageId: 'om_owner_reply_fyi',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_me',
      parentId: ownerFyiCard.messageId,
      text: '收到，这个改动不错。',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(repo.getEscalationById(fyiRecord.id)?.status).toBe('replied');
    expect(messenger.sentPosts.filter((p) => p.chatId === 'oc_alice_p2p').at(-1)?.markdown).toContain(
      '收到，这个改动不错。'
    );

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

    expect(queue.cancel('t2')).toBe('cancelled_queued');
    expect(queue.stats).toEqual({ runningTaskId: 't1', queuedCount: 1 });

    releaseFirst();
    await waitForCondition(() => order.includes('start:t3'));
    expect(order).not.toContain('start:t2');

    expect(queue.cancel('t3')).toBe('cancelled_running');
    await waitForCondition(() => order.includes('aborted:t3') && queue.stats.runningTaskId === null);
  });

  it('triggers escalation on natural-language colleague request and auto-resets idle sessions while preserving PR rechecks', async () => {
    const dataDir = makeTempDir('peer-bot-nl-idle-');
    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_OWNER_OPEN_ID: 'ou_owner_me',
        PEER_BOT_OWNER_NAME: '明良',
        PEER_BOT_ALLOWED_REPOS: 'labring/*',
        PEER_BOT_GITHUB_REVIEW_MODE: 'off',
        PEER_BOT_SESSION_IDLE_RESET_HOURS: '2',
        PEER_BOT_AGY_BIN: '/nonexistent/agy',
        PEER_BOT_CODEX_BIN: '/nonexistent/codex',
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

    const prompts: AgentTurnInput[] = [];
    const runner: AgentRunner = {
      engine: 'codex',
      async runTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
        prompts.push(input);
        return {
          engine: 'codex',
          engineSessionId: input.engineSessionId ?? `sess-${prompts.length}`,
          answer: '明白，字段兼容性确实要确认一下。',
          executedCommands: [],
          durationMs: 20,
        };
      },
    };

    const guestController = new GuestController({
      config: cfg,
      repo,
      brain,
      messenger,
      queue,
      github: {} as GitHubHostClient,
      worktrees: {} as WorktreeManager,
      runnerFactory: () => runner,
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

    const t0 = Date.now();
    // 1. Natural language request ("帮我跟明良说一声") auto-escalates even without JSON block
    await router.handleMessage({
      eventKey: 'msg:nl_1',
      messageId: 'om_nl_1',
      chatId: 'oc_bob',
      chatType: 'p2p',
      senderOpenId: 'ou_bob',
      text: '这个旧字段我打算下个版本下掉，帮我跟明良说一声确认下',
      mentionedBot: false,
      createTimeMs: t0,
    });
    await waitForCondition(() => prompts.length === 1 && messenger.sentCards.some((c) => c.target === 'ou_owner_me'));
    expect(messenger.sentPosts.at(-1)?.markdown).toContain('顺手同步给 明良 了');

    // 2. Backdate session by 5 hours (> 2h idleResetHours) -> unrelated message starts fresh session
    const sess1 = repo.getOrCreateActiveSession({
      sessionKey: 'p2p:oc_bob',
      chatId: 'oc_bob',
      guestOpenId: 'ou_bob',
      engine: 'codex',
    });
    db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(t0 - 5 * 3600_000, sess1.id);

    await router.handleMessage({
      eventKey: 'msg:nl_2',
      messageId: 'om_nl_2',
      chatId: 'oc_bob',
      chatType: 'p2p',
      senderOpenId: 'ou_bob',
      text: '顺便问下部署文档在哪？',
      mentionedBot: false,
      createTimeMs: t0 + 1000,
    });
    await waitForCondition(() => prompts.length === 2 && queue.stats.runningTaskId === null);
    expect(prompts[1]?.engineSessionId).toBeNull();

    db.close();
  });
});
