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
import { PeerBotRouter } from '../src/core/router.js';
import { openDatabase } from '../src/db/client.js';
import { PeerBotRepository } from '../src/db/repositories.js';
import type { FeishuMessenger } from '../src/feishu/types.js';
import type { AgentRunner, AgentTurnInput, AgentTurnResult } from '../src/agents/types.js';
import type {
  GitHubHostClient,
  PrMetadata,
  PrReviewThread,
  SubmitPullRequestReviewResult,
} from '../src/workspace/github.js';
import {
  buildPreparedGitHubReviewSync,
  extractFallbackFindingsFromMarkdown,
  extractStructuredGitHubReview,
  isDiffLineValid,
  isDiffRangeInSameHunk,
  isPeerBotReviewCommentBody,
  parseUnifiedDiffValidLines,
  PEER_BOT_COMMENT_MARKER_PREFIX,
  stripGitHubReviewBlock,
  type PreparedGitHubInlineComment,
} from '../src/workspace/github-review.js';
import type { PreparedWorktree, WorktreeManager } from '../src/workspace/worktree.js';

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

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_DIFF = [
  'diff --git a/src/cache.ts b/src/cache.ts',
  '--- a/src/cache.ts',
  '+++ b/src/cache.ts',
  '@@ -10,4 +10,6 @@ export class SessionCache {',
  '   private map = new Map<string, string>();',
  '-  set(k: string, v: string) {',
  '-    this.map.set(k, v);',
  '+  set(k: string, v: string, ttlMs?: number) {',
  '+    // TODO: enforce max size',
  '+    this.map.set(k, v);',
  '+    if (ttlMs) setTimeout(() => this.map.delete(k), ttlMs);',
  '   }',
  '@@ -40,2 +42,3 @@ export class SessionCache {',
  '   clear() {',
  '+    this.map.clear();',
  '   }',
].join('\n');

describe('GitHub Inline Review Diff Parser & Payload Builder', () => {
  it('parses unified diff valid LEFT/RIGHT lines and enforces same-hunk multi-line checks', () => {
    const idx = parseUnifiedDiffValidLines(SAMPLE_DIFF);

    // RIGHT lines in hunk 1: 10 (context), 11, 12, 13, 14 (added), 15 (context)
    expect(isDiffLineValid(idx, 'src/cache.ts', 10, 'RIGHT')).toBe(true);
    expect(isDiffLineValid(idx, 'src/cache.ts', 12, 'RIGHT')).toBe(true);
    expect(isDiffLineValid(idx, 'src/cache.ts', 14, 'RIGHT')).toBe(true);
    expect(isDiffLineValid(idx, 'src/cache.ts', 25, 'RIGHT')).toBe(false);

    // LEFT lines in hunk 1: 10 (context), 11, 12 (deleted), 13 (context)
    expect(isDiffLineValid(idx, 'src/cache.ts', 11, 'LEFT')).toBe(true);
    expect(isDiffLineValid(idx, 'src/cache.ts', 12, 'LEFT')).toBe(true);
    expect(isDiffLineValid(idx, 'src/cache.ts', 14, 'LEFT')).toBe(false);

    // Same-hunk vs cross-hunk multi-line range
    expect(isDiffRangeInSameHunk(idx, 'src/cache.ts', 11, 14, 'RIGHT')).toBe(true);
    expect(isDiffRangeInSameHunk(idx, 'src/cache.ts', 12, 43, 'RIGHT')).toBe(false);
  });

  it('strips peer-bot-github-review fenced JSON during streaming and extracts structured output', () => {
    const partialStream = [
      '### 结论总览',
      '发现 1 个阻塞问题。',
      '',
      '```peer-bot-github-review',
      '{"summary": "incomplete json...',
    ].join('\n');
    expect(stripGitHubReviewBlock(partialStream, { streaming: true })).toBe(
      '### 结论总览\n发现 1 个阻塞问题。'
    );

    const complete = [
      '### 结论总览',
      '发现 1 个红线问题，请修复后复查。',
      '',
      '```peer-bot-github-review',
      JSON.stringify({
        summary: '发现 1 个阻塞项：未限制缓存容量。',
        hasBlocker: true,
        inlineComments: [
          {
            path: './src/cache.ts',
            line: 13,
            startLine: 11,
            side: 'RIGHT',
            severity: 'blocker',
            title: '缺少容量上限',
            body: '建议增加 LRU 上限，避免 OOM。',
          },
          {
            path: 'src/cache.ts',
            line: 99,
            side: 'RIGHT',
            severity: 'nit',
            body: '文件末尾建议补注释（不在 diff 中）',
          },
        ],
        resolvedThreads: [
          { threadId: 'PRRT_peer_1', resolutionNote: '已补齐边界检查' },
          { threadId: 'PRRT_human_99', resolutionNote: '不应误关人类线程' },
        ],
        threadReplies: [],
      }),
      '```',
    ].join('\n');

    const { displayMarkdown, structured } = extractStructuredGitHubReview(complete);
    expect(displayMarkdown).toBe('### 结论总览\n发现 1 个红线问题，请修复后复查。');
    expect(structured?.hasBlocker).toBe(true);
    expect(structured?.inlineComments).toHaveLength(2);

    const openPeerThreads: PrReviewThread[] = [
      {
        id: 'PRRT_peer_1',
        isResolved: false,
        isOutdated: true,
        path: 'src/cache.ts',
        line: null,
        originalLine: 11,
        diffSide: 'RIGHT',
        isPeerBot: true,
        firstCommentAuthor: 'mlhiter',
        firstCommentBody: `${PEER_BOT_COMMENT_MARKER_PREFIX} severity=risk -->\n旧问题`,
        commentsCount: 1,
      },
    ];

    const prepared = buildPreparedGitHubReviewSync({
      repo: 'labring/sealos',
      prNumber: 101,
      headSha: 'abcdef1234567890',
      botName: '明良分身',
      diffText: SAMPLE_DIFF,
      displayMarkdown,
      structured,
      openPeerBotThreads: openPeerThreads,
      executedCommands: ['pnpm test (exit 0)'],
      autoResolveThreads: true,
      requestChangesOnBlocker: true,
    });

    expect(prepared.event).toBe('REQUEST_CHANGES');
    expect(prepared.inlineComments).toHaveLength(1);
    expect(prepared.inlineComments[0]?.path).toBe('src/cache.ts');
    expect(prepared.inlineComments[0]?.line).toBe(13);
    expect(prepared.inlineComments[0]?.startLine).toBe(11);
    expect(isPeerBotReviewCommentBody(prepared.inlineComments[0]!.body)).toBe(true);
    // Out-of-diff line 99 is safely demoted into summaryBody
    expect(prepared.demotedFindingsCount).toBe(1);
    expect(prepared.summaryBody).toContain('src/cache.ts:99');
    // Only open peer-bot thread PRRT_peer_1 is allowed to resolve; unknown/human thread is filtered out
    expect(prepared.resolvedThreads).toEqual([
      { threadId: 'PRRT_peer_1', resolutionNote: '已补齐边界检查' },
    ]);
  });

  it('falls back to parsing markdown findings when agent omits fenced JSON and deduplicates open threads', () => {
    const md = [
      '1. **结论总览**：建议修改后复查。',
      '- [Risk / 建议修改] `src/cache.ts:13` 缺少最大条目数保护',
    ].join('\n');

    const fallback = extractFallbackFindingsFromMarkdown(md);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]?.path).toBe('src/cache.ts');
    expect(fallback[0]?.line).toBe(13);

    // If an open peer-bot thread already sits on src/cache.ts:13, convert to threadReply instead of duplicate inline thread
    const existingOpen: PrReviewThread[] = [
      {
        id: 'PRRT_existing_13',
        isResolved: false,
        isOutdated: false,
        path: 'src/cache.ts',
        line: 13,
        originalLine: 13,
        diffSide: 'RIGHT',
        isPeerBot: true,
        firstCommentAuthor: 'mlhiter',
        firstCommentBody: `${PEER_BOT_COMMENT_MARKER_PREFIX} severity=risk -->\n旧评论`,
        commentsCount: 1,
      },
    ];

    const prepared = buildPreparedGitHubReviewSync({
      repo: 'labring/sealos',
      prNumber: 101,
      headSha: '2222222222222222',
      botName: '明良分身',
      diffText: SAMPLE_DIFF,
      displayMarkdown: md,
      structured: null,
      openPeerBotThreads: existingOpen,
      executedCommands: [],
      autoResolveThreads: true,
      requestChangesOnBlocker: true,
    });

    expect(prepared.event).toBe('COMMENT');
    expect(prepared.inlineComments).toHaveLength(0);
    expect(prepared.threadReplies).toHaveLength(1);
    expect(prepared.threadReplies[0]?.threadId).toBe('PRRT_existing_13');
  });

  it('loads githubReview environment overrides correctly', () => {
    const dataDir = makeTempDir('peer-bot-ghr-cfg-');
    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_GITHUB_REVIEW_MODE: 'manual',
        PEER_BOT_GITHUB_REVIEW_AUTO_RESOLVE: 'false',
        PEER_BOT_GITHUB_REVIEW_REQUEST_CHANGES_ON_BLOCKER: 'false',
      },
    });
    expect(cfg.githubReview).toEqual({
      mode: 'manual',
      autoResolveThreads: false,
      requestChangesOnBlocker: false,
    });
  });
});

class FakeMessenger implements FeishuMessenger {
  private seq = 1;
  readonly sentCards: Array<{ messageId: string; target: string; card: InteractiveCard }> = [];
  readonly patchedCards: Array<{ messageId: string; card: InteractiveCard }> = [];
  readonly sentTexts: Array<{ messageId: string; chatId: string; text: string }> = [];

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
    return { messageId, chatId: 'oc_owner' };
  }
  async patchCard(messageId: string, card: InteractiveCard): Promise<void> {
    this.patchedCards.push({ messageId, card });
  }
  async sendTextToChat(chatId: string, text: string): Promise<string> {
    const messageId = `om_txt_${this.seq++}`;
    this.sentTexts.push({ messageId, chatId, text });
    return messageId;
  }
  async resolveUserName(): Promise<string | null> {
    return 'Alice';
  }
}

describe('End-to-End GitHub Inline Review Sync & Auto-Resolve in GuestController', () => {
  it('auto-syncs inline REQUEST_CHANGES review, skips casual Q&A, and auto-resolves fixed thread on push recheck', async () => {
    const dataDir = makeTempDir('peer-bot-ghr-e2e-');
    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_OWNER_OPEN_ID: 'ou_owner',
        PEER_BOT_OWNER_NAME: '明良',
        PEER_BOT_ALLOWED_REPOS: 'labring/*',
        PEER_BOT_GITHUB_REVIEW_MODE: 'auto',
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

    let headSha = '1111111111111111111111111111111111111111';
    let liveThreads: PrReviewThread[] = [];
    const submittedReviews: Array<{
      event: string;
      commitId: string;
      body: string;
      comments: PreparedGitHubInlineComment[];
    }> = [];
    const threadReplies: Array<{ threadId: string; body: string }> = [];
    const resolvedThreadIds: string[] = [];

    const fakeGithub = {
      async fetchFullPrContext(repoName: string, prNumber: number): Promise<PrMetadata> {
        return {
          repo: repoName,
          number: prNumber,
          title: 'feat: cache',
          state: 'OPEN',
          url: `https://github.com/${repoName}/pull/${prNumber}`,
          author: 'alice',
          baseRefName: 'main',
          headRefName: 'feat/cache',
          headRefOid: headSha,
          body: 'Add cache',
          additions: 6,
          deletions: 2,
          changedFiles: 1,
          checksSummary: 'ci: SUCCESS',
          commits: [{ oid: headSha, messageHeadline: 'feat: cache' }],
          reviewComments: [],
          reviewThreads: liveThreads,
          diffText: SAMPLE_DIFF,
        };
      },
      async replyToReviewThread(threadId: string, body: string): Promise<void> {
        threadReplies.push({ threadId, body });
      },
      async resolveReviewThread(threadId: string): Promise<void> {
        resolvedThreadIds.push(threadId);
      },
      async submitPullRequestReview(params: {
        repo: string;
        prNumber: number;
        commitId: string;
        event: 'COMMENT' | 'REQUEST_CHANGES';
        body: string;
        comments: PreparedGitHubInlineComment[];
      }): Promise<SubmitPullRequestReviewResult> {
        submittedReviews.push({
          event: params.event,
          commitId: params.commitId,
          body: params.body,
          comments: params.comments,
        });
        return {
          reviewId: 500 + submittedReviews.length,
          htmlUrl: `https://github.com/${params.repo}/pull/${params.prNumber}#pullrequestreview-${500 + submittedReviews.length}`,
          event: params.event,
          downgradedFromRequestChanges: false,
          postedInlineCount: params.comments.length,
          demotedToBodyCount: 0,
        };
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
        return {
          repo: params.pr.repo,
          bareRepoDir: path.join(dataDir, 'repos', 'labring__sealos.git'),
          worktreeDir: wtDir,
          gitWorktreeAdminDir: null,
          checkedOutSha: params.pr.headRefOid,
        };
      },
    } as unknown as WorktreeManager;

    let turnCounter = 0;
    const receivedPrompts: string[] = [];
    const fakeRunner: AgentRunner = {
      engine: 'agy',
      async runTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
        turnCounter++;
        receivedPrompts.push(input.prompt);
        if (turnCounter === 1) {
          return {
            engine: 'agy',
            engineSessionId: 'agy-sess-1',
            answer: [
              '发现 1 处红线问题：缓存未设上限。',
              '',
              '```peer-bot-github-review',
              JSON.stringify({
                summary: '存在红线问题：缺少缓存容量限制。',
                hasBlocker: true,
                inlineComments: [
                  {
                    path: 'src/cache.ts',
                    line: 13,
                    side: 'RIGHT',
                    severity: 'blocker',
                    title: '未设置缓存容量上限',
                    body: '请加上最大容量淘汰策略。',
                  },
                ],
                resolvedThreads: [],
                threadReplies: [],
              }),
              '```',
            ].join('\n'),
            executedCommands: ['pnpm typecheck (exit 0)'],
            durationMs: 100,
          };
        }
        if (turnCounter === 2) {
          return {
            engine: 'agy',
            engineSessionId: 'agy-sess-1',
            answer: '因为无上限 Map 在高并发下会无限增长导致 OOM。',
            executedCommands: [],
            durationMs: 50,
          };
        }
        return {
          engine: 'agy',
          engineSessionId: 'agy-sess-1',
          answer: [
            '复查通过，此前容量上限问题已妥善修复。',
            '',
            '```peer-bot-github-review',
            JSON.stringify({
              summary: '增量复查通过：已添加容量上限，未发现新阻塞项。',
              hasBlocker: false,
              inlineComments: [],
              resolvedThreads: [
                {
                  threadId: 'PRRT_peer_blocker_1',
                  resolutionNote: '已增加容量上限与淘汰逻辑',
                },
              ],
              threadReplies: [],
            }),
            '```',
          ].join('\n'),
          executedCommands: ['pnpm test (exit 0)'],
          durationMs: 80,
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

    // Turn 1: Send PR link -> auto-syncs REQUEST_CHANGES + 1 inline comment
    await router.handleMessage({
      eventKey: 'msg-1',
      messageId: 'om_1',
      chatId: 'oc_guest',
      chatType: 'p2p',
      senderOpenId: 'ou_alice',
      text: 'https://github.com/labring/sealos/pull/101',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => submittedReviews.length === 1 && !queue.stats.runningTaskId);

    expect(submittedReviews[0]?.event).toBe('REQUEST_CHANGES');
    expect(submittedReviews[0]?.comments).toHaveLength(1);
    expect(submittedReviews[0]?.comments[0]?.path).toBe('src/cache.ts');
    expect(submittedReviews[0]?.comments[0]?.line).toBe(13);

    const guestReply1 = messenger.sentTexts.filter((t) => t.chatId === 'oc_guest').at(-1)?.text ?? '';
    expect(guestReply1).toContain('pullrequestreview-501');
    expect(guestReply1).not.toContain('peer-bot-github-review');
    // Colleague gets pure chat bubble, NOT a workflow card
    expect(messenger.sentCards.filter((c) => c.target === 'oc_guest')).toHaveLength(0);
    // Blocker PR review also autonomously escalated to owner!
    expect(messenger.sentCards.some((c) => c.target === 'ou_owner')).toBe(true);

    // Turn 2: Casual Q&A without recheck -> does NOT post another GitHub review
    await router.handleMessage({
      eventKey: 'msg-2',
      messageId: 'om_2',
      chatId: 'oc_guest',
      chatType: 'p2p',
      senderOpenId: 'ou_alice',
      text: '为什么要限制缓存上限？',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => turnCounter === 2 && !queue.stats.runningTaskId);
    expect(submittedReviews).toHaveLength(1);

    // Turn 3: Push new commit + recheck -> auto-resolves PRRT_peer_blocker_1 & posts COMMENT review
    headSha = '2222222222222222222222222222222222222222';
    liveThreads = [
      {
        id: 'PRRT_peer_blocker_1',
        isResolved: false,
        isOutdated: true,
        path: 'src/cache.ts',
        line: null,
        originalLine: 13,
        diffSide: 'RIGHT',
        isPeerBot: true,
        firstCommentAuthor: 'mlhiter',
        firstCommentBody: submittedReviews[0]!.comments[0]!.body,
        commentsCount: 1,
      },
    ];

    await router.handleMessage({
      eventKey: 'msg-3',
      messageId: 'om_3',
      chatId: 'oc_guest',
      chatType: 'p2p',
      senderOpenId: 'ou_alice',
      text: '改好了再看下',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => submittedReviews.length === 2 && !queue.stats.runningTaskId);

    expect(receivedPrompts[2]).toContain('PRRT_peer_blocker_1');
    expect(threadReplies).toHaveLength(1);
    expect(threadReplies[0]?.threadId).toBe('PRRT_peer_blocker_1');
    expect(threadReplies[0]?.body).toContain('2222222');
    expect(resolvedThreadIds).toEqual(['PRRT_peer_blocker_1']);
    expect(submittedReviews[1]?.event).toBe('COMMENT');
    expect(submittedReviews[1]?.comments).toHaveLength(0);

    const guestReply3 = messenger.sentTexts.filter((t) => t.chatId === 'oc_guest').at(-1)?.text ?? '';
    expect(guestReply3).toContain('自动 Resolve 1 条旧 thread');
  });

  it('supports manual mode with one-click sync_github_review card button', async () => {
    const dataDir = makeTempDir('peer-bot-ghr-manual-');
    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_OWNER_OPEN_ID: 'ou_owner',
        PEER_BOT_ALLOWED_REPOS: 'labring/*',
        PEER_BOT_GITHUB_REVIEW_MODE: 'manual',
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

    let submitCount = 0;
    const fakeGithub = {
      async fetchFullPrContext(repoName: string, prNumber: number): Promise<PrMetadata> {
        return {
          repo: repoName,
          number: prNumber,
          title: 'feat: cache',
          state: 'OPEN',
          url: `https://github.com/${repoName}/pull/${prNumber}`,
          author: 'alice',
          baseRefName: 'main',
          headRefName: 'feat/cache',
          headRefOid: '3333333333333333333333333333333333333333',
          body: 'Add cache',
          additions: 6,
          deletions: 2,
          changedFiles: 1,
          checksSummary: 'ci: SUCCESS',
          commits: [{ oid: '33333333', messageHeadline: 'feat: cache' }],
          reviewComments: [],
          reviewThreads: [],
          diffText: SAMPLE_DIFF,
        };
      },
      async submitPullRequestReview(): Promise<SubmitPullRequestReviewResult> {
        submitCount++;
        return {
          reviewId: 777,
          htmlUrl: 'https://github.com/labring/sealos/pull/101#pullrequestreview-777',
          event: 'COMMENT',
          downgradedFromRequestChanges: false,
          postedInlineCount: 1,
          demotedToBodyCount: 0,
        };
      },
    } as unknown as GitHubHostClient;

    const fakeWorktrees = {
      getBareRepoDir() {
        return path.join(dataDir, 'repos', 'labring__sealos.git');
      },
      async preparePrWorktree(params: { pr: PrMetadata; sessionId: string }): Promise<PreparedWorktree> {
        const wtDir = path.join(dataDir, 'workspaces', params.sessionId);
        fs.mkdirSync(path.join(wtDir, '.peer-bot-context'), { recursive: true });
        return {
          repo: params.pr.repo,
          bareRepoDir: path.join(dataDir, 'repos', 'labring__sealos.git'),
          worktreeDir: wtDir,
          gitWorktreeAdminDir: null,
          checkedOutSha: params.pr.headRefOid,
        };
      },
    } as unknown as WorktreeManager;

    const fakeRunner: AgentRunner = {
      engine: 'agy',
      async runTurn(): Promise<AgentTurnResult> {
        return {
          engine: 'agy',
          engineSessionId: 'agy-m-1',
          answer: [
            '- [Nit / 可选优化] `src/cache.ts:12` 可以补一下注释说明',
          ].join('\n'),
          executedCommands: [],
          durationMs: 30,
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

    await router.handleMessage({
      eventKey: 'm-1',
      messageId: 'om_m_1',
      chatId: 'oc_guest_m',
      chatType: 'p2p',
      senderOpenId: 'ou_alice',
      text: 'https://github.com/labring/sealos/pull/101',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    await waitForCondition(() => !queue.stats.runningTaskId && messenger.sentCards.length > 0);

    // Not auto-posted in manual mode
    expect(submitCount).toBe(0);
    const manualCard = messenger.sentCards.filter((c) => c.target === 'oc_guest_m').at(-1)!;
    const cardStr = JSON.stringify(manualCard.card);
    expect(cardStr).toContain('sync_github_review');
    expect(cardStr).toContain('同步行评到 GitHub PR');

    // Extract taskId from action payload and trigger manual card action
    const taskIdMatch = /"taskId":"([^"]+)"/.exec(cardStr);
    expect(taskIdMatch?.[1]).toBeTruthy();

    await router.handleCardAction({
      eventKey: 'act-sync-1',
      messageId: manualCard.messageId,
      chatId: 'oc_guest_m',
      operatorOpenId: 'ou_alice',
      value: { action: 'sync_github_review', taskId: taskIdMatch![1]! },
    });
    await waitForCondition(() => submitCount === 1);

    const afterSyncCard = JSON.stringify(
      messenger.patchedCards[messenger.patchedCards.length - 1]?.card
    );
    expect(afterSyncCard).toContain('pullrequestreview-777');
  });
});
