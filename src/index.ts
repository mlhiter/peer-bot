import { createAgentRunner } from './agents/index.js';
import { OwnerActivityTracker } from './activity/tracker.js';
import { BrainStore } from './brain/store.js';
import { loadConfig } from './config.js';
import { GuestController } from './core/guest-handler.js';
import { OwnerController } from './core/owner-handler.js';
import { SerialTaskQueue } from './core/queue.js';
import { GentleReminderScheduler } from './core/reminder.js';
import { PeerBotRouter } from './core/router.js';
import { openDatabase } from './db/client.js';
import { PeerBotRepository } from './db/repositories.js';
import { FeishuGateway } from './feishu/gateway.js';
import { prepareSandboxHome } from './sandbox/home.js';
import { logger } from './utils/logger.js';
import { GitHubHostClient } from './workspace/github.js';
import { GitHubReadOnlyProxyServer } from './workspace/github-ro-proxy.js';
import { WorktreeManager } from './workspace/worktree.js';
import path from 'node:path';

async function main(): Promise<void> {
  const config = loadConfig();
  logger.configure({
    logDir: config.paths.logsDir,
    secrets: [config.feishu.appSecret],
  });

  if (!config.feishu.appId || !config.feishu.appSecret) {
    logger.error(
      '缺少 FEISHU_APP_ID 或 FEISHU_APP_SECRET。请复制 .env.template 为 .env 并填入飞书自建应用凭证后重试。'
    );
    process.exit(1);
  }

  // Initialize local brain, isolated sandbox-home, and SQLite state
  const brain = new BrainStore(
    config.paths.brainDir,
    path.join(config.paths.templatesDir, 'brain')
  );
  brain.ensureInitialized();
  const sandboxStatus = prepareSandboxHome(config);

  const db = openDatabase(config.paths.sqlitePath);
  const repo = new PeerBotRepository(db);
  repo.pruneOldProcessedEvents();

  const github = new GitHubHostClient();
  const githubProxy = config.githubReadProxy.enabled
    ? new GitHubReadOnlyProxyServer(config, github)
    : null;
  if (githubProxy) {
    await githubProxy.start();
  }
  const worktrees = new WorktreeManager(config);
  const queue = new SerialTaskQueue();
  const gateway = new FeishuGateway(config);
  const activityTracker = new OwnerActivityTracker({
    config,
    repo,
    github,
  });

  const guestController = new GuestController({
    config,
    repo,
    brain,
    messenger: gateway,
    queue,
    github,
    githubProxy,
    worktrees,
    activityTracker,
    runnerFactory: (engine) => createAgentRunner(config, engine),
  });

  const ownerController = new OwnerController({
    config,
    repo,
    brain,
    messenger: gateway,
    queue,
    guestController,
    github,
    activityTracker,
  });

  const router = new PeerBotRouter({
    config,
    repo,
    messenger: gateway,
    queue,
    guestController,
    ownerController,
  });

  const reminderScheduler = new GentleReminderScheduler({
    config,
    repo,
    messenger: gateway,
    github,
  });

  // Periodic worktree GC (every 2 hours)
  const gcInterval = setInterval(() => {
    const activePaths = new Set(
      repo
        .listAllSessionsWithWorktrees()
        .filter((s) => s.isActive && s.worktreePath)
        .map((s) => s.worktreePath!)
    );
    void worktrees.cleanupStaleWorktrees(activePaths).then((removed) => {
      if (removed > 0) {
        logger.info(`已自动清理 ${removed} 个超过 TTL 的临时 git worktree`);
      }
    });
    repo.pruneOldProcessedEvents();
  }, 2 * 3600 * 1000);
  gcInterval.unref?.();

  logger.info('正在启动 peer-bot 守护进程...', {
    dataDir: config.paths.dataDir,
    engine: config.agent.defaultEngine,
    sandboxEnabled: config.sandbox.enabled,
    activityEnabled: config.activity.enabled,
    githubReviewMode: config.githubReview.mode,
    githubReadProxyEnabled: Boolean(githubProxy),
    ownerNotifyMode: config.ownerNotify.mode,
    escalationMode: config.escalation.mode,
    autoLearnBrain: config.brain.autoLearn,
    codexAuthSynced: sandboxStatus.codexAuthSynced,
    agyAuthSynced: sandboxStatus.agyAuthSynced,
    ownerBound: Boolean(config.owner.openId),
    allowedRepos: config.repos.allowedRepos,
  });

  if (!config.owner.openId) {
    logger.warn(
      '尚未设置 PEER_BOT_OWNER_OPEN_ID！连接成功后请用你本人的飞书给机器人发一条私聊消息，日志将打印你的 open_id。'
    );
  }

  activityTracker.start();
  await gateway.start({
    onMessage: (evt) => router.handleMessage(evt),
    onCardAction: (evt) => router.handleCardAction(evt),
  });
  reminderScheduler.start();

  const shutdown = (sig: string) => {
    logger.info(`收到 ${sig}，正在关闭飞书长连接与后台定时器...`);
    activityTracker.stop();
    reminderScheduler.stop();
    clearInterval(gcInterval);
    void githubProxy?.stop().catch(() => {});
    gateway.stop();
    try {
      db.close();
    } catch {
      // ignore
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.error('peer-bot 启动失败', err);
  process.exit(1);
});
