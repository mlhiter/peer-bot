import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OwnerActivityTracker,
  parseGitRemoteToFullRepo,
  sanitizeActivityText,
} from '../src/activity/tracker.js';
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
import type { GitHubHostClient, OwnerOpenPrSummary } from '../src/workspace/github.js';
import type { WorktreeManager } from '../src/workspace/worktree.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepoWithRemote(dir: string, remoteUrl: string, branchName: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('/usr/bin/git', ['init', '-b', branchName], { cwd: dir, stdio: 'ignore' });
  execFileSync('/usr/bin/git', ['remote', 'add', 'origin', remoteUrl], {
    cwd: dir,
    stdio: 'ignore',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('OwnerActivityTracker sanitization & privacy isolation', () => {
  it('parses SSH and HTTPS git remotes into owner/repo', () => {
    expect(parseGitRemoteToFullRepo('git@github.com:lafwork/lafwork.git')).toBe('lafwork/lafwork');
    expect(parseGitRemoteToFullRepo('https://github.com/labring/sealos.git')).toBe('labring/sealos');
    expect(parseGitRemoteToFullRepo('https://tok:sec@github.com/fastgpt-apps/vege-basket')).toBe(
      'fastgpt-apps/vege-basket'
    );
    expect(parseGitRemoteToFullRepo('ssh://git@github.com/meoXlab/demo.git')).toBe('meoXlab/demo');
    expect(parseGitRemoteToFullRepo('')).toBeNull();
  });

  it('strips system_instruction wrappers, secrets, local paths, and noise titles', () => {
    const wrapped = [
      '<system_instruction>',
      'You are working inside Conductor in /Users/alice/conductor/workspaces/foo/bar.',
      '</system_instruction>',
      '修复插件热更新 ghp_1234567890abcdef12345 路径 /Users/alice/secret/key.pem',
      '<user-preferences>use skill</user-preferences>',
    ].join('\n');

    const cleaned = sanitizeActivityText(wrapped);
    expect(cleaned).not.toContain('system_instruction');
    expect(cleaned).not.toContain('ghp_1234567890');
    expect(cleaned).not.toContain('/Users/alice');
    expect(cleaned).toContain('修复插件热更新');
    expect(cleaned).toContain('[REDACTED]');
    expect(cleaned).toContain('[local-path]');

    expect(sanitizeActivityText('你好')).toBe('');
    expect(sanitizeActivityText('<system_instruction>truncated without close')).toBe('');
  });

  it('aggregates AGY, Codex, Claude, local git worktrees, and GitHub PRs while strictly hiding non-whitelisted/excluded repos', async () => {
    // Place fixture root inside workspace .context/tmp (outside /tmp so isInternalOrTempPath does not skip test repos!)
    const testBase = path.join(process.cwd(), '.context', 'tmp');
    fs.mkdirSync(testBase, { recursive: true });
    const fixtureRoot = fs.mkdtempSync(path.join(testBase, 'act-test-'));
    tempDirs.push(fixtureRoot);

    const dataDir = path.join(fixtureRoot, 'bot-data');
    const wsRoot = path.join(fixtureRoot, 'workspaces');

    const allowedWs = path.join(wsRoot, 'lafwork-v2', 'moroni');
    initGitRepoWithRemote(allowedWs, 'git@github.com:lafwork/lafwork.git', 'feat/hot-upgrade');

    const branchOnlyWs = path.join(wsRoot, 'sealos', 'beijing');
    initGitRepoWithRemote(branchOnlyWs, 'git@github.com:labring/sealos.git', 'fix/ingress-tls');

    const privateWs = path.join(wsRoot, 'private-sealos', 'secret');
    initGitRepoWithRemote(privateWs, 'git@github.com:customer/private-sealos.git', 'feat/customer-secret');

    const excludedWs = path.join(wsRoot, 'lafwork-v2', 'excluded-slot');
    initGitRepoWithRemote(excludedWs, 'git@github.com:lafwork/secret-billing.git', 'feat/payroll');

    const nowMs = new Date('2026-12-24T14:30:00+08:00').getTime();

    // 1. Mock AGY conversation_summaries.db
    const agyDbPath = path.join(fixtureRoot, 'conversation_summaries.db');
    const agyDb = new DatabaseSync(agyDbPath);
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        not_fully_idle NUMERIC NOT NULL DEFAULT 0,
        killed NUMERIC NOT NULL DEFAULT 0,
        last_modified_time DATETIME NOT NULL
      );
    `);
    agyDb
      .prepare(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, '', ?, 0, ?)`
      )
      .run(
        'conv-1',
        '插件未生效原因排查',
        JSON.stringify([`file://${allowedWs}`]),
        'CASCADE_RUN_STATUS_RUNNING',
        1,
        new Date(nowMs - 2 * 60_000).toISOString()
      );
    agyDb
      .prepare(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, '', ?, 0, ?)`
      )
      .run(
        'conv-private',
        '客户私有机密部署',
        JSON.stringify([`file://${privateWs}`]),
        'CASCADE_RUN_STATUS_RUNNING',
        1,
        new Date(nowMs - 1 * 60_000).toISOString()
      );
    agyDb.close();

    // 2. Mock Codex state_5.sqlite
    const codexDbPath = path.join(fixtureRoot, 'state_5.sqlite');
    const codexDb = new DatabaseSync(codexDbPath);
    codexDb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        name TEXT,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        git_branch TEXT,
        git_origin_url TEXT,
        updated_at INTEGER NOT NULL,
        updated_at_ms INTEGER,
        archived INTEGER NOT NULL DEFAULT 0
      );
    `);
    codexDb
      .prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`)
      .run(
        'th-1',
        '',
        '<system_instruction>boilerplate</system_instruction>\n排查专家缓存刷新逻辑',
        allowedWs,
        'feat/hot-upgrade',
        'git@github.com:lafwork/lafwork.git',
        Math.floor((nowMs - 5 * 60_000) / 1000),
        nowMs - 5 * 60_000
      );
    codexDb
      .prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`)
      .run(
        'th-excluded',
        '薪酬系统重构',
        '薪酬系统重构',
        excludedWs,
        'feat/payroll',
        'git@github.com:lafwork/secret-billing.git',
        Math.floor((nowMs - 3 * 60_000) / 1000),
        nowMs - 3 * 60_000
      );
    codexDb.close();

    // 3. Mock Claude project jsonl
    const claudeProjectsDir = path.join(fixtureRoot, 'claude-projects');
    const projSlug = path.join(claudeProjectsDir, 'lafwork-slot');
    fs.mkdirSync(projSlug, { recursive: true });
    fs.writeFileSync(
      path.join(projSlug, 'sess-1.jsonl'),
      [
        JSON.stringify({ cwd: allowedWs, gitBranch: 'feat/hot-upgrade', type: 'user' }),
        JSON.stringify({ type: 'summary', summary: 'Claude 辅助核对单测覆盖率' }),
      ].join('\n'),
      'utf8'
    );

    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_OWNER_NAME: '李晨洋',
        PEER_BOT_ALLOWED_REPOS: 'lafwork/*,labring/*',
        PEER_BOT_ACTIVITY_ENABLED: 'true',
        PEER_BOT_ACTIVITY_ONLY_ALLOWED_REPOS: 'true',
        PEER_BOT_ACTIVITY_WORKSPACE_ROOTS: wsRoot,
        PEER_BOT_ACTIVITY_EXCLUDE_PROJECTS: 'secret-billing',
      },
    });

    const db = openDatabase(':memory:');
    const repo = new PeerBotRepository(db);
    repo.setActivityNote('下午重点修 lafwork 插件热更新，4 点后统一看 PR', nowMs - 10 * 60_000);

    const fakeGithub = {
      async listOwnerOpenPrs(): Promise<OwnerOpenPrSummary[]> {
        return [
          {
            repo: 'lafwork/lafwork',
            number: 224,
            title: 'feat(experts,desktop): support seamless expert hot-upgrade',
            url: 'https://github.com/lafwork/lafwork/pull/224',
            isDraft: false,
            updatedAt: new Date(nowMs - 60 * 60_000).toISOString(),
          },
          {
            repo: 'customer/private-sealos',
            number: 99,
            title: 'secret customer rollout',
            url: 'https://github.com/customer/private-sealos/pull/99',
            isDraft: false,
            updatedAt: new Date(nowMs - 30 * 60_000).toISOString(),
          },
        ];
      },
    };

    const tracker = new OwnerActivityTracker({
      config: cfg,
      repo,
      github: fakeGithub,
      agyDbPath,
      codexDbPath,
      claudeProjectsDir,
      claudeSessionsDir: path.join(fixtureRoot, 'claude-sessions-none'),
      nowFn: () => nowMs,
    });

    const snapshot = await tracker.refresh({ forcePrRefresh: true });
    const md = fs.readFileSync(cfg.paths.activityFile, 'utf8');

    // Allowed items are included
    expect(snapshot.agentSessions.map((s) => s.title)).toContain('插件未生效原因排查');
    expect(snapshot.agentSessions.map((s) => s.title)).toContain('排查专家缓存刷新逻辑');
    expect(snapshot.agentSessions.map((s) => s.title)).toContain('Claude 辅助核对单测覆盖率');
    expect(snapshot.activeBranches.map((b) => `${b.project}:${b.branch}`)).toContain(
      'labring/sealos:fix/ingress-tls'
    );
    expect(snapshot.openPrs).toHaveLength(1);
    expect(snapshot.openPrs[0]?.number).toBe(224);

    // Private / excluded items are strictly omitted from snapshot and rendered markdown
    expect(md).toContain('插件未生效原因排查');
    expect(md).toContain('排查专家缓存刷新逻辑');
    expect(md).toContain('Claude 辅助核对单测覆盖率');
    expect(md).toContain('fix/ingress-tls');
    expect(md).toContain('lafwork/lafwork#224');
    expect(md).toContain('下午重点修 lafwork 插件热更新');
    expect(md).not.toContain('客户私有机密部署');
    expect(md).not.toContain('private-sealos');
    expect(md).not.toContain('薪酬系统重构');
    expect(md).not.toContain('secret-billing');
    expect(md).not.toContain('secret customer rollout');
    expect(md).not.toContain('system_instruction');
    expect(snapshot.omittedPrivateCount).toBeGreaterThanOrEqual(3);

    db.close();
  });

  it('injects sanitized activity snapshot into guest prompts and supports owner /note and /activity commands', async () => {
    const dataDir = makeTempDir('peer-bot-act-e2e-');
    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_OWNER_OPEN_ID: 'ou_owner',
        PEER_BOT_OWNER_NAME: '李晨洋',
        PEER_BOT_ALLOWED_REPOS: 'lafwork/*',
        PEER_BOT_ACTIVITY_ENABLED: 'true',
        PEER_BOT_ACTIVITY_WORKSPACE_ROOTS: path.join(dataDir, 'empty-ws'),
      },
    });

    const brain = new BrainStore(
      cfg.paths.brainDir,
      path.join(cfg.paths.templatesDir, 'brain')
    );
    brain.ensureInitialized();

    const db = openDatabase(':memory:');
    const repo = new PeerBotRepository(db);
    const queue = new SerialTaskQueue();

    const tracker = new OwnerActivityTracker({
      config: cfg,
      repo,
      github: null,
      agyDbPath: path.join(dataDir, 'no-agy.db'),
      codexDbPath: path.join(dataDir, 'no-codex.db'),
      claudeProjectsDir: path.join(dataDir, 'no-claude'),
      claudeSessionsDir: path.join(dataDir, 'no-claude-sess'),
    });

    const sentTexts: string[] = [];
    const messenger: FeishuMessenger = {
      async sendCardToChat() {
        return 'om_card_1';
      },
      async sendCardToOpenId() {
        return { messageId: 'om_owner_1', chatId: 'oc_owner' };
      },
      async patchCard() {},
      async sendTextToChat(_chatId, text) {
        sentTexts.push(text);
        return 'om_txt_1';
      },
      async resolveUserName() {
        return '同事A';
      },
    };

    const prompts: AgentTurnInput[] = [];
    const runner: AgentRunner = {
      engine: 'codex',
      async runTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
        prompts.push(input);
        return {
          engine: 'codex',
          engineSessionId: 'sess-1',
          answer: '李晨洋目前正在处理 lafwork 插件热更新。',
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
      activityTracker: tracker,
      runnerFactory: () => runner,
    });

    const ownerController = new OwnerController({
      config: cfg,
      repo,
      brain,
      messenger,
      queue,
      guestController,
      activityTracker: tracker,
    });

    const router = new PeerBotRouter({
      config: cfg,
      repo,
      messenger,
      queue,
      guestController,
      ownerController,
    });

    // Owner sets manual note via /note and previews via /activity
    await router.handleMessage({
      eventKey: 'msg:owner_note',
      messageId: 'om_1',
      chatId: 'oc_owner',
      chatType: 'p2p',
      senderOpenId: 'ou_owner',
      text: '/note 正在跑 lafwork 插件热更新回归测试',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(sentTexts.at(-1)).toContain('正在跑 lafwork 插件热更新回归测试');

    await router.handleMessage({
      eventKey: 'msg:owner_act',
      messageId: 'om_2',
      chatId: 'oc_owner',
      chatType: 'p2p',
      senderOpenId: 'ou_owner',
      text: '/activity',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(sentTexts.at(-1)).toContain('当前对同事可见的脱敏工作摘要预览');
    expect(sentTexts.at(-1)).toContain('正在跑 lafwork 插件热更新回归测试');

    // Guest asks what owner's agent is running -> prompt includes <OWNER_ACTIVITY_SNAPSHOT>
    await router.handleMessage({
      eventKey: 'msg:guest_q',
      messageId: 'om_3',
      chatId: 'oc_guest',
      chatType: 'p2p',
      senderOpenId: 'ou_guest',
      text: '李晨洋现在的 agent 在跑什么？',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });

    const deadline = Date.now() + 3000;
    while (prompts.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.prompt).toContain('<OWNER_ACTIVITY_SNAPSHOT');
    expect(prompts[0]?.prompt).toContain('正在跑 lafwork 插件热更新回归测试');

    // Owner clears note
    await router.handleMessage({
      eventKey: 'msg:owner_note_clear',
      messageId: 'om_4',
      chatId: 'oc_owner',
      chatType: 'p2p',
      senderOpenId: 'ou_owner',
      text: '/note clear',
      mentionedBot: false,
      createTimeMs: Date.now(),
    });
    expect(repo.getActivityNote().note).toBeNull();

    db.close();
  });
});
