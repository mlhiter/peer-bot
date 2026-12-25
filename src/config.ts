import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import YAML from 'yaml';
import { z } from 'zod';
import { expandHome } from './utils/paths.js';

export type AgentEngineName = 'codex' | 'agy';

const RepoHintSchema = z.object({
  aliases: z.array(z.string()).default([]),
  verifyCommands: z.array(z.string()).default([]),
  notes: z.string().optional(),
});

const RawConfigSchema = z.object({
  dataDir: z.string().default('~/.peer-bot'),
  feishu: z
    .object({
      appId: z.string().default(''),
      appSecret: z.string().default(''),
      domain: z.enum(['feishu', 'lark']).default('feishu'),
      botName: z.string().default('技术分身'),
    })
    .default({}),
  owner: z
    .object({
      openId: z.string().default(''),
      name: z.string().default('主人'),
      githubLogin: z.string().default(''),
    })
    .default({}),
  agent: z
    .object({
      defaultEngine: z.enum(['codex', 'agy']).default('agy'),
      model: z.string().default(''),
      codexBin: z.string().default(''),
      agyBin: z.string().default(''),
      taskTimeoutMs: z.number().int().positive().default(600_000),
      idleTimeoutMs: z.number().int().positive().default(300_000),
    })
    .default({}),
  repos: z
    .object({
      allowedRepos: z.array(z.string()).default([]),
      worktreeTtlHours: z.number().positive().default(48),
      repoHints: z.record(z.string(), RepoHintSchema).default({}),
    })
    .default({}),
  sandbox: z
    .object({
      enabled: z.boolean().default(true),
      maxOldSpaceSizeMb: z.number().int().min(512).max(12288).default(4096),
      extraReadOnlyPaths: z.array(z.string()).default([]),
    })
    .default({}),
  reminder: z
    .object({
      enabled: z.boolean().default(true),
      afterMinutes: z.number().positive().default(120),
      checkIntervalMinutes: z.number().positive().default(15),
      maxReminders: z.number().int().min(0).max(10).default(2),
      activeHoursStart: z.number().int().min(0).max(23).default(10),
      activeHoursEnd: z.number().int().min(1).max(24).default(20),
      weekdaysOnly: z.boolean().default(true),
    })
    .default({}),
  activity: z
    .object({
      enabled: z.boolean().default(true),
      refreshIntervalMinutes: z.number().int().min(1).max(120).default(5),
      lookbackHours: z.number().positive().max(168).default(24),
      onlyAllowedRepos: z.boolean().default(true),
      includeOpenPrs: z.boolean().default(true),
      workspaceRoots: z.array(z.string()).default(['~/conductor/workspaces']),
      excludeProjects: z.array(z.string()).default([]),
    })
    .default({}),
  githubReview: z
    .object({
      mode: z.enum(['auto', 'manual', 'off']).default('auto'),
      autoResolveThreads: z.boolean().default(true),
      requestChangesOnBlocker: z.boolean().default(true),
    })
    .default({}),
  escalation: z
    .object({
      mode: z.enum(['smart', 'decision_only', 'off']).default('smart'),
    })
    .default({}),
  ownerNotify: z
    .object({
      mode: z.enum(['live', 'important_only', 'off']).default('live'),
      alertOnError: z.boolean().default(true),
    })
    .default({}),
  githubReadProxy: z
    .object({
      enabled: z.boolean().default(true),
    })
    .default({}),
  session: z
    .object({
      idleResetHours: z.number().positive().max(168).default(6),
    })
    .default({}),
  brain: z
    .object({
      autoLearn: z.boolean().default(true),
    })
    .default({}),
});

export interface RuntimePaths {
  projectRoot: string;
  templatesDir: string;
  dataDir: string;
  configFile: string;
  brainDir: string;
  activityDir: string;
  activityFile: string;
  stateDir: string;
  sqlitePath: string;
  sandboxHomeDir: string;
  runtimeDir: string;
  reposDir: string;
  workspacesDir: string;
  cacheDir: string;
  logsDir: string;
}

export type PeerBotConfig = z.infer<typeof RawConfigSchema> & {
  paths: RuntimePaths;
};

function parseBoolEnv(val: string | undefined): boolean | undefined {
  if (val === undefined || val.trim() === '') return undefined;
  const normalized = val.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

function parseIntEnv(val: string | undefined): number | undefined {
  if (val === undefined || val.trim() === '') return undefined;
  const parsed = Number.parseInt(val.trim(), 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseListEnv(val: string | undefined, separator = ','): string[] | undefined {
  if (val === undefined || val.trim() === '') return undefined;
  return val
    .split(separator)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function resolveProjectRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

export function loadConfig(opts?: {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  skipDotenv?: boolean;
}): PeerBotConfig {
  const cwd = opts?.cwd ?? process.cwd();
  const initialDataDir = expandHome(opts?.env?.PEER_BOT_DATA_DIR?.trim() || process.env.PEER_BOT_DATA_DIR?.trim() || '~/.peer-bot');
  if (!opts?.skipDotenv) {
    dotenv.config({ path: path.join(cwd, '.env'), quiet: true });
    dotenv.config({ path: path.join(initialDataDir, '.env'), quiet: true });
  }
  const env = opts?.env ?? process.env;

  const rawDataDir = env.PEER_BOT_DATA_DIR?.trim() || '~/.peer-bot';
  const dataDir = expandHome(rawDataDir);
  const configFile = env.PEER_BOT_CONFIG_FILE?.trim()
    ? expandHome(env.PEER_BOT_CONFIG_FILE)
    : path.join(dataDir, 'config.yaml');

  let yamlObj: Record<string, unknown> = {};
  if (fs.existsSync(configFile)) {
    const rawText = fs.readFileSync(configFile, 'utf8');
    const parsed = YAML.parse(rawText);
    if (parsed && typeof parsed === 'object') {
      yamlObj = parsed as Record<string, unknown>;
    }
  }

  const base = RawConfigSchema.parse({
    ...yamlObj,
    dataDir,
  });

  // Apply explicit environment variable overrides (process.env > config.yaml > defaults)
  if (env.FEISHU_APP_ID?.trim()) base.feishu.appId = env.FEISHU_APP_ID.trim();
  if (env.FEISHU_APP_SECRET?.trim()) base.feishu.appSecret = env.FEISHU_APP_SECRET.trim();
  if (env.FEISHU_DOMAIN === 'feishu' || env.FEISHU_DOMAIN === 'lark') {
    base.feishu.domain = env.FEISHU_DOMAIN;
  }
  if (env.PEER_BOT_NAME?.trim()) base.feishu.botName = env.PEER_BOT_NAME.trim();

  if (env.PEER_BOT_OWNER_OPEN_ID?.trim()) base.owner.openId = env.PEER_BOT_OWNER_OPEN_ID.trim();
  if (env.PEER_BOT_OWNER_NAME?.trim()) base.owner.name = env.PEER_BOT_OWNER_NAME.trim();
  if (env.PEER_BOT_OWNER_GITHUB_LOGIN?.trim()) {
    base.owner.githubLogin = env.PEER_BOT_OWNER_GITHUB_LOGIN.trim();
  }

  if (env.PEER_BOT_ENGINE === 'codex' || env.PEER_BOT_ENGINE === 'agy') {
    base.agent.defaultEngine = env.PEER_BOT_ENGINE;
  }
  if (env.PEER_BOT_MODEL?.trim()) base.agent.model = env.PEER_BOT_MODEL.trim();
  if (env.PEER_BOT_CODEX_BIN?.trim()) base.agent.codexBin = env.PEER_BOT_CODEX_BIN.trim();
  if (env.PEER_BOT_AGY_BIN?.trim()) base.agent.agyBin = env.PEER_BOT_AGY_BIN.trim();

  const taskTimeout = parseIntEnv(env.PEER_BOT_TASK_TIMEOUT_MS);
  if (taskTimeout !== undefined) base.agent.taskTimeoutMs = taskTimeout;
  const idleTimeout = parseIntEnv(env.PEER_BOT_IDLE_TIMEOUT_MS);
  if (idleTimeout !== undefined) base.agent.idleTimeoutMs = idleTimeout;

  const allowedRepos = parseListEnv(env.PEER_BOT_ALLOWED_REPOS, ',');
  if (allowedRepos !== undefined) base.repos.allowedRepos = allowedRepos;
  const ttlHours = parseIntEnv(env.PEER_BOT_WORKTREE_TTL_HOURS);
  if (ttlHours !== undefined) base.repos.worktreeTtlHours = ttlHours;

  const sandboxEnabled = parseBoolEnv(env.PEER_BOT_SANDBOX_ENABLED);
  if (sandboxEnabled !== undefined) base.sandbox.enabled = sandboxEnabled;
  const maxHeap = parseIntEnv(env.PEER_BOT_MAX_OLD_SPACE_SIZE_MB);
  if (maxHeap !== undefined) base.sandbox.maxOldSpaceSizeMb = maxHeap;
  const extraRo = parseListEnv(env.PEER_BOT_EXTRA_RO_PATHS, ':');
  if (extraRo !== undefined) base.sandbox.extraReadOnlyPaths = extraRo;

  const reminderEnabled = parseBoolEnv(env.PEER_BOT_REMINDER_ENABLED);
  if (reminderEnabled !== undefined) base.reminder.enabled = reminderEnabled;
  const afterMin = parseIntEnv(env.PEER_BOT_REMINDER_AFTER_MINUTES);
  if (afterMin !== undefined) base.reminder.afterMinutes = afterMin;
  const intervalMin = parseIntEnv(env.PEER_BOT_REMINDER_CHECK_INTERVAL_MINUTES);
  if (intervalMin !== undefined) base.reminder.checkIntervalMinutes = intervalMin;
  const maxReminders = parseIntEnv(env.PEER_BOT_REMINDER_MAX_COUNT);
  if (maxReminders !== undefined) base.reminder.maxReminders = maxReminders;
  const startHour = parseIntEnv(env.PEER_BOT_REMINDER_ACTIVE_START_HOUR);
  if (startHour !== undefined) base.reminder.activeHoursStart = startHour;
  const endHour = parseIntEnv(env.PEER_BOT_REMINDER_ACTIVE_END_HOUR);
  if (endHour !== undefined) base.reminder.activeHoursEnd = endHour;
  const weekdaysOnly = parseBoolEnv(env.PEER_BOT_REMINDER_WEEKDAYS_ONLY);
  if (weekdaysOnly !== undefined) base.reminder.weekdaysOnly = weekdaysOnly;

  const activityEnabled = parseBoolEnv(env.PEER_BOT_ACTIVITY_ENABLED);
  if (activityEnabled !== undefined) base.activity.enabled = activityEnabled;
  const activityRefreshMin = parseIntEnv(env.PEER_BOT_ACTIVITY_REFRESH_INTERVAL_MINUTES);
  if (activityRefreshMin !== undefined) base.activity.refreshIntervalMinutes = activityRefreshMin;
  const activityLookbackHours = parseIntEnv(env.PEER_BOT_ACTIVITY_LOOKBACK_HOURS);
  if (activityLookbackHours !== undefined) base.activity.lookbackHours = activityLookbackHours;
  const activityOnlyAllowed = parseBoolEnv(env.PEER_BOT_ACTIVITY_ONLY_ALLOWED_REPOS);
  if (activityOnlyAllowed !== undefined) base.activity.onlyAllowedRepos = activityOnlyAllowed;
  const activityIncludePrs = parseBoolEnv(env.PEER_BOT_ACTIVITY_INCLUDE_OPEN_PRS);
  if (activityIncludePrs !== undefined) base.activity.includeOpenPrs = activityIncludePrs;
  const activityWorkspaceRoots = parseListEnv(env.PEER_BOT_ACTIVITY_WORKSPACE_ROOTS, ':');
  if (activityWorkspaceRoots !== undefined) base.activity.workspaceRoots = activityWorkspaceRoots;
  const activityExclude = parseListEnv(env.PEER_BOT_ACTIVITY_EXCLUDE_PROJECTS, ',');
  if (activityExclude !== undefined) base.activity.excludeProjects = activityExclude;

  const ghReviewMode = env.PEER_BOT_GITHUB_REVIEW_MODE?.trim().toLowerCase();
  if (ghReviewMode === 'auto' || ghReviewMode === 'manual' || ghReviewMode === 'off') {
    base.githubReview.mode = ghReviewMode;
  }
  const ghReviewAutoResolve = parseBoolEnv(env.PEER_BOT_GITHUB_REVIEW_AUTO_RESOLVE);
  if (ghReviewAutoResolve !== undefined) {
    base.githubReview.autoResolveThreads = ghReviewAutoResolve;
  }
  const ghReviewReqChanges = parseBoolEnv(env.PEER_BOT_GITHUB_REVIEW_REQUEST_CHANGES_ON_BLOCKER);
  if (ghReviewReqChanges !== undefined) {
    base.githubReview.requestChangesOnBlocker = ghReviewReqChanges;
  }

  const escMode = env.PEER_BOT_ESCALATION_MODE?.trim().toLowerCase();
  if (escMode === 'smart' || escMode === 'decision_only' || escMode === 'off') {
    base.escalation.mode = escMode;
  }

  const ownerNotifyMode = env.PEER_BOT_OWNER_NOTIFY_MODE?.trim().toLowerCase();
  if (
    ownerNotifyMode === 'live' ||
    ownerNotifyMode === 'important_only' ||
    ownerNotifyMode === 'off'
  ) {
    base.ownerNotify.mode = ownerNotifyMode;
  }
  const alertOnError = parseBoolEnv(env.PEER_BOT_OWNER_ALERT_ON_ERROR);
  if (alertOnError !== undefined) {
    base.ownerNotify.alertOnError = alertOnError;
  }

  const ghRoProxyEnabled = parseBoolEnv(env.PEER_BOT_GITHUB_RO_PROXY_ENABLED);
  if (ghRoProxyEnabled !== undefined) {
    base.githubReadProxy.enabled = ghRoProxyEnabled;
  }

  const idleResetHours = parseIntEnv(env.PEER_BOT_SESSION_IDLE_RESET_HOURS);
  if (idleResetHours !== undefined) {
    base.session.idleResetHours = idleResetHours;
  }

  const autoLearn = parseBoolEnv(env.PEER_BOT_BRAIN_AUTO_LEARN);
  if (autoLearn !== undefined) {
    base.brain.autoLearn = autoLearn;
  }

  const validated = RawConfigSchema.parse(base);
  const projectRoot = resolveProjectRoot();
  const resolvedDataDir = expandHome(validated.dataDir);

  return {
    ...validated,
    dataDir: resolvedDataDir,
    sandbox: {
      ...validated.sandbox,
      extraReadOnlyPaths: validated.sandbox.extraReadOnlyPaths.map(expandHome),
    },
    activity: {
      ...validated.activity,
      workspaceRoots: validated.activity.workspaceRoots.map(expandHome),
    },
    paths: {
      projectRoot,
      templatesDir: path.join(projectRoot, 'templates'),
      dataDir: resolvedDataDir,
      configFile,
      brainDir: path.join(resolvedDataDir, 'brain'),
      activityDir: path.join(resolvedDataDir, 'activity'),
      activityFile: path.join(resolvedDataDir, 'activity', 'CURRENT_WORK.md'),
      stateDir: path.join(resolvedDataDir, 'state'),
      sqlitePath: path.join(resolvedDataDir, 'state', 'peer-bot.sqlite'),
      sandboxHomeDir: path.join(resolvedDataDir, 'sandbox-home'),
      runtimeDir: path.join(resolvedDataDir, 'runtime'),
      reposDir: path.join(resolvedDataDir, 'repos'),
      workspacesDir: path.join(resolvedDataDir, 'workspaces'),
      cacheDir: path.join(resolvedDataDir, 'cache'),
      logsDir: path.join(resolvedDataDir, 'logs'),
    },
  };
}

export function isRepoAllowed(config: PeerBotConfig, repoFullName: string): boolean {
  const normalized = repoFullName.trim().toLowerCase();
  if (!normalized.includes('/')) return false;
  const [owner, repo] = normalized.split('/');
  if (!owner || !repo) return false;

  for (const patternRaw of config.repos.allowedRepos) {
    const pattern = patternRaw.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === '*/*' || pattern === '*') return true;
    if (pattern.endsWith('/*')) {
      const patternOwner = pattern.slice(0, -2);
      if (patternOwner === owner) return true;
    } else if (pattern === normalized) {
      return true;
    }
  }
  return false;
}

export function detectMentionedAllowedRepo(config: PeerBotConfig, text: string): string | null {
  // 1. Explicit GitHub URL mention (e.g. https://github.com/owner/repo/issues/229)
  // Parse owner/repo directly from GitHub URLs first so path segments like `repo/issues`
  // are never mistaken for `owner/repo` names.
  const ghUrlRegex =
    /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:[/?#][^\s)>]*)?/gi;
  for (const match of text.matchAll(ghUrlRegex)) {
    const owner = match[1];
    const repo = match[2]?.replace(/\.git$/i, '');
    if (owner && repo) {
      const candidate = `${owner}/${repo}`;
      if (isRepoAllowed(config, candidate)) {
        return candidate;
      }
    }
  }

  // 2. Explicit owner/repo mention outside of URLs
  const textWithoutUrls = text.replace(/https?:\/\/\S+/gi, ' ');
  const repoRegex = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/g;
  for (const match of textWithoutUrls.matchAll(repoRegex)) {
    const candidate = match[1];
    if (candidate && isRepoAllowed(config, candidate)) {
      return candidate;
    }
  }

  // 3. Configured aliases or exact repo basename in repoHints
  const lower = textWithoutUrls.toLowerCase();
  for (const [repoFullName, hint] of Object.entries(config.repos.repoHints)) {
    if (!isRepoAllowed(config, repoFullName)) continue;
    const [, shortName] = repoFullName.split('/');
    const keywords = [...hint.aliases, ...(shortName ? [shortName] : [])];
    for (const kw of keywords) {
      const trimmed = kw.trim().toLowerCase();
      if (trimmed.length >= 2 && lower.includes(trimmed)) {
        return repoFullName;
      }
    }
  }

  return null;
}
