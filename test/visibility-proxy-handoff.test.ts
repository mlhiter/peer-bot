import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { InteractiveCard } from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../src/brain/store.js';
import { detectMentionedAllowedRepo, loadConfig } from '../src/config.js';
import { GuestController } from '../src/core/guest-handler.js';
import { OwnerController } from '../src/core/owner-handler.js';
import { SerialTaskQueue } from '../src/core/queue.js';
import { PeerBotRouter } from '../src/core/router.js';
import { openDatabase } from '../src/db/client.js';
import { PeerBotRepository } from '../src/db/repositories.js';
import type { FeishuMessenger } from '../src/feishu/types.js';
import { buildSanitizedGuestEnv } from '../src/sandbox/env.js';
import { prepareSandboxHome } from '../src/sandbox/home.js';
import { buildSeatbeltProfile, wrapCommandWithSeatbelt } from '../src/sandbox/seatbelt.js';
import type { AgentRunner, AgentTurnInput, AgentTurnResult } from '../src/agents/types.js';
import {
  extractGitHubIssueLinks,
  extractHashNumberReferences,
  type GitHubHostClient,
  type IssueMetadata,
} from '../src/workspace/github.js';
import { GitHubReadOnlyProxyServer } from '../src/workspace/github-ro-proxy.js';
import type { PreparedWorktree, WorktreeManager } from '../src/workspace/worktree.js';
import { renderActivityMarkdown } from '../src/activity/tracker.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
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
    card: InteractiveCard;
  }> = [];
  readonly patchedCards: Array<{ messageId: string; card: InteractiveCard }> = [];
  readonly sentTexts: Array<{ messageId: string; chatId: string; text: string }> = [];
  readonly sentPosts: Array<{ messageId: string; chatId: string; markdown: string }> = [];

  async sendCardToChat(chatId: string, card: InteractiveCard): Promise<string> {
    const messageId = `om_card_${this.seq++}`;
    this.sentCards.push({ messageId, target: chatId, card });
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

  async sendTextToChat(chatId: string, text: string): Promise<string> {
    const messageId = `om_txt_${this.seq++}`;
    this.sentTexts.push({ messageId, chatId, text });
    return messageId;
  }

  async sendPostToChat(chatId: string, markdown: string): Promise<string> {
    const messageId = `om_post_${this.seq++}`;
    this.sentPosts.push({ messageId, chatId, markdown });
    return messageId;
  }

  async resolveUserName(openId: string): Promise<string | null> {
    if (openId === 'ou_guest_jingyang') return '朱静洋';
    if (openId === 'ou_owner_me') return '李晨洋';
    return null;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('URL repo parsing, Read-Only GitHub Proxy, Live Receipts, Error Alerts & Task Handoff', () => {
  it('parses GitHub issue URLs cleanly without mistaking URL segments like lafwork/issues for a repository', () => {
    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: makeTempDir('peer-bot-url-'),
        PEER_BOT_ALLOWED_REPOS: 'lafwork/*,labring/*',
      },
    });

    const msg = [
      'https://github.com/lafwork/lafwork/issues/229',
      '#229 RustFS 准入验证',
      '#230 桌面发行工具支持 S3',
      '#231 Service S3 存储适配',
      '把这个 issue assign 给自己，开始执行',
    ].join('\n');

    expect(detectMentionedAllowedRepo(cfg, msg)).toBe('lafwork/lafwork');
    expect(extractGitHubIssueLinks(msg)).toEqual([
      {
        url: 'https://github.com/lafwork/lafwork/issues/229',
        owner: 'lafwork',
        repo: 'lafwork',
        fullRepo: 'lafwork/lafwork',
        issueNumber: 229,
      },
    ]);
    expect(extractHashNumberReferences(msg)).toEqual([229, 230, 231]);
  });

  it('serves whitelisted read-only GitHub queries via peer-gh inside macOS sandbox-exec while rejecting non-whitelisted repos and non-GET requests', async () => {
    const dataDir = makeTempDir('peer-bot-proxy-');
    const workDir = makeTempDir('peer-bot-proxy-wt-');
    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_ALLOWED_REPOS: 'lafwork/*',
        PEER_BOT_SANDBOX_ENABLED: 'true',
      },
    });
    fs.mkdirSync(cfg.paths.brainDir, { recursive: true });
    prepareSandboxHome(cfg);

    const proxy = new GitHubReadOnlyProxyServer(cfg, {
      async fetchIssueDetails(repo, num) {
        return {
          repo,
          number: num,
          title: `Issue #${num} title`,
          state: 'OPEN',
          url: `https://github.com/${repo}/issues/${num}`,
          author: 'jingyang',
          assignees: ['mlhiter'],
          labels: ['s3'],
          body: 'RustFS qualification',
          comments: [],
          updatedAt: '2026-12-25T08:00:00Z',
        };
      },
      async listRepoIssues(repo) {
        return [
          {
            repo,
            number: 229,
            title: 'RustFS 准入验证',
            state: 'CLOSED',
            url: `https://github.com/${repo}/issues/229`,
            assignees: ['mlhiter'],
            labels: [],
            updatedAt: '2026-12-25T08:00:00Z',
          },
        ];
      },
      async listRepoPrs(repo) {
        return [
          {
            repo,
            number: 253,
            title: 'feat(service): add S3 adapter',
            state: 'OPEN',
            isDraft: false,
            url: `https://github.com/${repo}/pull/253`,
            author: 'mlhiter',
            headRefName: 'feat/s3',
            baseRefName: 'master',
            reviewDecision: 'APPROVED',
            checksSummary: 'ci: SUCCESS',
            updatedAt: '2026-12-25T08:00:00Z',
            mergedAt: null,
          },
        ];
      },
      async fetchPrSummary(repo, num) {
        return { repo, number: num, title: 'PR summary', state: 'OPEN', reviewDecision: 'APPROVED' };
      },
      async fetchPrDiff(_repo, num) {
        return `diff --git a/file-${num}.ts b/file-${num}.ts\n+console.log('ok');\n`;
      },
    });

    const conn = await proxy.start();
    try {
      // 1. Direct HTTP security checks: bad token (401), POST (405), non-whitelisted repo (403)
      const unauth = await fetch(`${conn.url}/v1/issue?repo=lafwork/lafwork&number=229`);
      expect(unauth.status).toBe(401);

      const postAttempt = await fetch(`${conn.url}/v1/issue?repo=lafwork/lafwork&number=229`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${conn.token}` },
      });
      expect(postAttempt.status).toBe(405);

      const forbidden = await fetch(`${conn.url}/v1/issue?repo=secret-org/private&number=1`, {
        headers: { Authorization: `Bearer ${conn.token}` },
      });
      expect(forbidden.status).toBe(403);

      // 2. Run `peer-gh` CLI inside Seatbelt sandbox (with zero GH_TOKEN in env)
      const env = buildSanitizedGuestEnv({
        config: cfg,
        sessionId: 'sess-proxy-test',
        githubProxy: conn,
      });
      expect(env.GH_TOKEN).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();

      const profile = buildSeatbeltProfile({ config: cfg, workspaceDir: workDir });
      const peerGhBin = path.join(cfg.paths.sandboxHomeDir, 'bin', 'peer-gh');

      const okCmd = wrapCommandWithSeatbelt(true, profile, peerGhBin, [
        'issue',
        'view',
        'lafwork/lafwork',
        '229',
      ]);
      const { stdout } = await execFileAsync(okCmd.command, okCmd.args, { cwd: workDir, env });
      const parsed = JSON.parse(stdout) as IssueMetadata;
      expect(parsed.number).toBe(229);
      expect(parsed.title).toBe('Issue #229 title');

      // Non-whitelisted repo via peer-gh fails cleanly
      const blockedCmd = wrapCommandWithSeatbelt(true, profile, peerGhBin, [
        'issue',
        'view',
        'secret-org/private',
        '1',
      ]);
      await expect(
        execFileAsync(blockedCmd.command, blockedCmd.args, { cwd: workDir, env })
      ).rejects.toThrow(/403/);
    } finally {
      await proxy.stop();
    }
  });

  it('delivers live receipt in-place updates, mandatory error alerts, one-click issue assign approval, non-overlapping session escalations, owner context injection, and /recent', async () => {
    const dataDir = makeTempDir('peer-bot-vis-');
    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_OWNER_OPEN_ID: 'ou_owner_me',
        PEER_BOT_OWNER_NAME: '李晨洋',
        PEER_BOT_OWNER_GITHUB_LOGIN: 'mlhiter',
        PEER_BOT_ALLOWED_REPOS: 'lafwork/*',
        PEER_BOT_OWNER_NOTIFY_MODE: 'live',
        PEER_BOT_OWNER_ALERT_ON_ERROR: 'true',
        PEER_BOT_GITHUB_REVIEW_MODE: 'off',
        PEER_BOT_AGY_BIN: '/nonexistent/agy',
        PEER_BOT_CODEX_BIN: '/nonexistent/codex',
      },
    });
    const brain = new BrainStore(cfg.paths.brainDir, path.join(cfg.paths.templatesDir, 'brain'));
    brain.ensureInitialized();

    const db = openDatabase(':memory:');
    const repo = new PeerBotRepository(db);
    const messenger = new FakeMessenger();
    const queue = new SerialTaskQueue();

    const assignedCalls: Array<{ repo: string; issueNumber: number; assignee?: string }> = [];
    const fakeGithub = {
      async fetchIssueDetails(repoName: string, num: number): Promise<IssueMetadata> {
        return {
          repo: repoName,
          number: num,
          title: num === 229 ? 'RustFS 准入验证' : '桌面发行工具支持 S3',
          state: 'OPEN',
          url: `https://github.com/${repoName}/issues/${num}`,
          author: 'jingyang',
          assignees: [],
          labels: [],
          body: `Issue #${num} body`,
          comments: [],
          updatedAt: '2026-12-25T08:00:00Z',
        };
      },
      async assignIssueToUser(repoName: string, issueNumber: number, assignee?: string) {
        assignedCalls.push({ repo: repoName, issueNumber, assignee });
        return {
          repo: repoName,
          number: issueNumber,
          assignee: assignee || '@me',
          url: `https://github.com/${repoName}/issues/${issueNumber}`,
        };
      },
    } as unknown as GitHubHostClient;

    let shouldFailWorktree = false;
    const fakeWorktrees = {
      getBareRepoDir(repoName: string) {
        return path.join(dataDir, 'repos', `${repoName.replace('/', '__')}.git`);
      },
      async prepareRepoDefaultWorktree(repoName: string, sessionId: string): Promise<PreparedWorktree> {
        if (shouldFailWorktree) {
          throw new Error('simulated git fetch network timeout');
        }
        const wtDir = path.join(dataDir, 'workspaces', sessionId);
        fs.mkdirSync(wtDir, { recursive: true });
        return {
          repo: repoName,
          bareRepoDir: path.join(dataDir, 'repos', 'lafwork__lafwork.git'),
          worktreeDir: wtDir,
          gitWorktreeAdminDir: null,
          checkedOutSha: 'abc1234',
        };
      },
    } as unknown as WorktreeManager;

    const prompts: AgentTurnInput[] = [];
    let scriptedAnswer = '';
    const fakeRunner: AgentRunner = {
      engine: 'agy',
      async runTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
        prompts.push(input);
        return {
          engine: 'agy',
          engineSessionId: input.engineSessionId ?? `agy-${prompts.length}`,
          answer: scriptedAnswer,
          executedCommands: [],
          durationMs: 50,
        };
      },
    };

    const fakeProxy = {
      getConnectionInfo: () => ({ url: 'http://127.0.0.1:19999', token: 'tok' }),
    };

    const guestController = new GuestController({
      config: cfg,
      repo,
      brain,
      messenger,
      queue,
      github: fakeGithub,
      githubProxy: fakeProxy,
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
      github: fakeGithub,
    });

    const router = new PeerBotRouter({
      config: cfg,
      repo,
      messenger,
      queue,
      guestController,
      ownerController,
    });

    // 1. Routine Q&A in `live` mode -> sends ONE live receipt card (⏳ -> patched in-place to ✅)
    scriptedAnswer = '#229 和 #232 已合入，#230（PR #247）已过审，#231 正在收尾。';
    await router.handleMessage({
      eventKey: 'msg:live_qa_1',
      messageId: 'om_qa_1',
      chatId: 'oc_jy_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_jingyang',
      text: 'S3 的 issue 进展如何了？',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => prompts.length === 1 && queue.stats.runningTaskId === null);

    // Prompt included peer-gh instructions!
    expect(prompts[0]?.prompt).toContain('peer-gh');
    const ownerCards1 = messenger.sentCards.filter((c) => c.target === 'ou_owner_me');
    expect(ownerCards1).toHaveLength(1);
    expect(JSON.stringify(ownerCards1[0]!.card)).toContain('正在处理');
    const patchedReceipt = messenger.patchedCards.find((p) => p.messageId === ownerCards1[0]!.messageId)!;
    expect(JSON.stringify(patchedReceipt.card)).toContain('已回复');
    expect(JSON.stringify(patchedReceipt.card)).toContain('#229 和 #232 已合入');

    // Owner can quote-reply even a routine live receipt card to chime in!
    await router.handleMessage({
      eventKey: 'msg:owner_quote_receipt',
      messageId: 'om_owner_q1',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_me',
      parentId: ownerCards1[0]!.messageId,
      text: '补充一句：#231 今天下午合并。',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(messenger.sentPosts.filter((p) => p.chatId === 'oc_jy_p2p').at(-1)?.markdown).toContain(
      '今天下午合并'
    );

    // 2. Task Handoff (Issue URL + #230 + "assign 给自己，开始执行") ->
    //    Upgrades live receipt in-place to `📥 任务派单` card with one-click Assign button!
    scriptedAnswer = '这两个 issue 我先摸完底了，#229 和 #230 都可以并行开始。';
    await router.handleMessage({
      eventKey: 'msg:handoff_1',
      messageId: 'om_handoff_1',
      chatId: 'oc_jy_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_jingyang',
      text: 'https://github.com/lafwork/lafwork/issues/229\n#230\n把这个 issue assign 给自己，开始执行',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => prompts.length === 2 && queue.stats.runningTaskId === null);

    // Pre-fetched issue details were injected into prompt!
    expect(prompts[1]?.prompt).toContain('Issue lafwork/lafwork#229: RustFS 准入验证');
    expect(prompts[1]?.prompt).toContain('Issue lafwork/lafwork#230: 桌面发行工具支持 S3');

    const ownerCards2 = messenger.sentCards.filter((c) => c.target === 'ou_owner_me');
    expect(ownerCards2).toHaveLength(2); // still 1 card per turn (upgraded in-place!)
    const handoffCardMsgId = ownerCards2[1]!.messageId;
    const handoffPatched = messenger.patchedCards.filter((p) => p.messageId === handoffCardMsgId).at(-1)!;
    const handoffCardJson = JSON.stringify(handoffPatched.card);
    expect(handoffCardJson).toContain('任务派单');
    expect(handoffCardJson).toContain('assign_issues');
    expect(handoffCardJson).toContain('#229');
    expect(handoffCardJson).toContain('#230');

    // Owner clicks the `assign_issues` button -> host calls assignIssueToUser & notifies colleague!
    const handoffEsc = repo.getEscalationByOwnerBriefMessageId(handoffCardMsgId)!;
    expect(handoffEsc.kind).toBe('task_assign');
    await router.handleCardAction({
      eventKey: 'act:assign_1',
      messageId: handoffCardMsgId,
      chatId: 'oc_owner_p2p',
      operatorOpenId: 'ou_owner_me',
      value: { action: 'assign_issues', escalationId: handoffEsc.id },
    });
    await waitForCondition(
      () =>
        assignedCalls.length === 2 &&
        messenger.sentPosts.some(
          (p) => p.chatId === 'oc_jy_p2p' && p.markdown.includes('已经认领并把自己 Assign')
        )
    );
    expect(assignedCalls).toEqual([
      { repo: 'lafwork/lafwork', issueNumber: 229, assignee: 'mlhiter' },
      { repo: 'lafwork/lafwork', issueNumber: 230, assignee: 'mlhiter' },
    ]);
    expect(repo.getEscalationById(handoffEsc.id)?.status).toBe('assigned');
    expect(messenger.sentPosts.filter((p) => p.chatId === 'oc_jy_p2p').at(-1)?.markdown).toContain(
      '已经认领并把自己 Assign 到 lafwork/lafwork 的 #229、#230'
    );

    // 2b. Verify two distinct non-PR escalations in the same session do NOT overwrite each other!
    scriptedAnswer = [
      '线上迁移冲突确实高风险，我转给李晨洋定一下。',
      '```peer-bot-escalation',
      JSON.stringify({
        level: 'decision',
        riskLevel: 'high',
        headline: '品誉库 0007 迁移冲突',
        summary: '临时镜像写入了未合入的 0007 迁移',
        reason: '需要确认线上迁移对齐方案',
      }),
      '```',
    ].join('\n');
    await router.handleMessage({
      eventKey: 'msg:topic_a',
      messageId: 'om_topic_a',
      chatId: 'oc_jy_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_jingyang',
      text: '品誉库迁移冲突了，帮我确认下',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => prompts.length === 3 && queue.stats.runningTaskId === null);

    scriptedAnswer = [
      '另一件事也需要确认排期。',
      '```peer-bot-escalation',
      JSON.stringify({
        level: 'decision',
        riskLevel: 'medium',
        headline: '发布节奏调整确认',
        summary: '同事询问本周五发版窗口',
        reason: '需要本人确认是否调整发版窗口',
      }),
      '```',
    ].join('\n');
    await router.handleMessage({
      eventKey: 'msg:topic_b',
      messageId: 'om_topic_b',
      chatId: 'oc_jy_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_jingyang',
      text: '本周五发版窗口要调整吗？',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => prompts.length === 4 && queue.stats.runningTaskId === null);

    const pendingHeadlines = repo.listPendingEscalations().map((e) => e.brief.headline);
    expect(pendingHeadlines).toContain('品誉库 0007 迁移冲突');
    expect(pendingHeadlines).toContain('发布节奏调整确认');

    // 3. Error Alert: when a task crashes before LLM runs, owner gets a red `❌ 处理失败` card!
    // Reset session so prepareRepoDefaultWorktree is invoked and fails
    repo.resetActiveSession({
      sessionKey: 'p2p:oc_jy_p2p',
      chatId: 'oc_jy_p2p',
      guestOpenId: 'ou_guest_jingyang',
      guestName: '朱静洋',
      engine: 'agy',
    });
    shouldFailWorktree = true;
    await router.handleMessage({
      eventKey: 'msg:err_1',
      messageId: 'om_err_1',
      chatId: 'oc_jy_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_guest_jingyang',
      text: '帮我查下 lafwork/lafwork 的配置',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(
      () =>
        queue.stats.runningTaskId === null &&
        messenger.patchedCards.some((p) => JSON.stringify(p.card).includes('处理失败'))
    );
    const errorCardPatch = messenger.patchedCards.find((p) =>
      JSON.stringify(p.card).includes('处理失败')
    )!;
    expect(JSON.stringify(errorCardPatch.card)).toContain('simulated git fetch network timeout');
    shouldFailWorktree = false;

    // 4. Owner follow-up amnesia fix: owner asks directly without quoting -> prompt includes recent guest context!
    scriptedAnswer = '刚刚朱静洋问的是 S3 进展和 #229/#230 认领。';
    await router.handleMessage({
      eventKey: 'msg:owner_followup',
      messageId: 'om_owner_fu',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_me',
      text: '帮我查下上面朱静洋问的那个问题',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => prompts.length === 5 && queue.stats.runningTaskId === null);
    expect(prompts[4]?.prompt).toContain('最近刚处理/同步给你的同事对话上下文');
    expect(prompts[4]?.prompt).toContain('朱静洋');

    // 5. Owner `/recent` command shows recent tasks including the failure
    await router.handleMessage({
      eventKey: 'msg:owner_recent',
      messageId: 'om_owner_recent',
      chatId: 'oc_owner_p2p',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_me',
      text: '/recent',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    const recentReply = messenger.sentTexts.filter((t) => t.chatId === 'oc_owner_p2p').at(-1)!.text;
    expect(recentReply).toContain('最近');
    expect(recentReply).toContain('朱静洋');
    expect(recentReply).toContain('simulated git fetch network timeout');

    db.close();
  });

  it('renders enriched CURRENT_WORK.md with Open PR CI/Review badges, recent merged PRs, and assigned open issues', () => {
    const md = renderActivityMarkdown('李晨洋', {
      generatedAtMs: Date.parse('2026-12-25T08:00:00Z'),
      lookbackHours: 24,
      onlyAllowedRepos: true,
      pauseReason: null,
      manualNote: null,
      manualNoteUpdatedAtMs: null,
      agentSessions: [],
      activeBranches: [],
      openPrs: [
        {
          repo: 'lafwork/lafwork',
          number: 253,
          title: 'feat(service): S3 adapter',
          url: 'https://github.com/lafwork/lafwork/pull/253',
          isDraft: false,
          updatedAt: '2026-12-25T07:55:00Z',
          checksState: 'SUCCESS',
          reviewDecision: 'APPROVED',
        },
      ],
      recentMergedPrs: [
        {
          repo: 'lafwork/lafwork',
          number: 246,
          title: 'feat(deploy): RustFS 1.1.0 GA qualification',
          url: 'https://github.com/lafwork/lafwork/pull/246',
          mergedAt: '2026-12-25T06:00:00Z',
        },
      ],
      assignedIssues: [
        {
          repo: 'lafwork/lafwork',
          number: 231,
          title: 'Service S3 存储适配',
          url: 'https://github.com/lafwork/lafwork/issues/231',
          labels: ['s3', 'priority:high'],
          updatedAt: '2026-12-25T07:00:00Z',
        },
      ],
      omittedPrivateCount: 0,
    });

    expect(md).toContain('[Open | CI ✅ | 已过审] lafwork/lafwork#253');
    expect(md).toContain('近期已合并的 GitHub PR');
    expect(md).toContain('[Merged] lafwork/lafwork#246');
    expect(md).toContain('名下进行中的 GitHub Issues');
    expect(md).toContain('lafwork/lafwork#231 Service S3 存储适配 [s3, priority:high]');
  });
});
