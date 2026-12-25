import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { isRepoAllowed, type PeerBotConfig } from '../config.js';
import type { PeerBotRepository } from '../db/repositories.js';
import type {
  GitHubHostClient,
  OwnerAssignedIssueSummary,
  OwnerOpenPrSummary,
  OwnerRecentMergedPrSummary,
} from '../workspace/github.js';
import { ensureDir, safeRealpath } from '../utils/paths.js';
import { logger } from '../utils/logger.js';

export type AgentActivityState = 'running' | 'active' | 'recent';

export interface AgentActivityItem {
  source: 'AGY' | 'Codex' | 'Claude';
  project: string;
  fullRepo: string | null;
  branch: string | null;
  title: string;
  state: AgentActivityState;
  updatedAtMs: number;
}

export interface LocalBranchActivityItem {
  project: string;
  fullRepo: string | null;
  branch: string;
  updatedAtMs: number;
}

export interface OwnerActivitySnapshot {
  generatedAtMs: number;
  lookbackHours: number;
  onlyAllowedRepos: boolean;
  pauseReason: string | null;
  manualNote: string | null;
  manualNoteUpdatedAtMs: number | null;
  agentSessions: AgentActivityItem[];
  activeBranches: LocalBranchActivityItem[];
  openPrs: OwnerOpenPrSummary[];
  recentMergedPrs?: OwnerRecentMergedPrSummary[];
  assignedIssues?: OwnerAssignedIssueSummary[];
  omittedPrivateCount: number;
}

export type ActivityTrackerGitHubClient = Pick<GitHubHostClient, 'listOwnerOpenPrs'> &
  Partial<
    Pick<
      GitHubHostClient,
      'listOwnerOpenPrsDetailed' | 'listOwnerRecentMergedPrs' | 'listOwnerAssignedIssues'
    >
  >;

export interface OwnerActivityTrackerOptions {
  config: PeerBotConfig;
  repo: PeerBotRepository;
  github?: ActivityTrackerGitHubClient | null;
  agyDbPath?: string;
  codexDbPath?: string;
  claudeProjectsDir?: string;
  claudeSessionsDir?: string;
  nowFn?: () => number;
}

const NOISE_TITLES = new Set([
  'hi',
  'hello',
  'hey',
  'test',
  'testing',
  'ping',
  'ok',
  'okay',
  '你好',
  '您好',
  '测试',
  '在吗',
  '谢谢',
  '好的',
]);

const DEFAULT_BRANCH_NAMES = new Set(['main', 'master', 'HEAD', 'develop', 'dev']);

export function parseGitRemoteToFullRepo(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl) return null;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  // Match SSH (git@host:owner/repo.git) or URL (https://.../owner/repo.git)
  const sshMatch = /^[^@\s]+@[^:\s]+:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (sshMatch?.[1] && sshMatch[2]) {
    return `${sshMatch[1]}/${sshMatch[2]}`;
  }

  const urlMatch = /^[a-z]+:\/\/(?:[^@\s]+@)?[^/\s]+\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
    trimmed
  );
  if (urlMatch?.[1] && urlMatch[2]) {
    return `${urlMatch[1]}/${urlMatch[2]}`;
  }

  return null;
}

export function sanitizeActivityText(raw: string | null | undefined, maxLen = 96): string {
  if (!raw) return '';
  let text = String(raw);

  // Strip Conductor/system XML wrapper blocks completely
  text = text.replace(
    /<(system_instruction|user-preferences|system_message|attachment|attachments)\b[^>]*>[\s\S]*?<\/\1>/gi,
    ' '
  );
  // Also strip truncated/unclosed system wrapper blocks
  text = text.replace(
    /<(system_instruction|user-preferences|system_message)\b[^>]*>[\s\S]*$/gi,
    ' '
  );
  // Remove leftover attachment paths like `.context/attachments/...`
  text = text.replace(/\.context\/attachments\/[^\s]+/gi, ' ');

  // Mask potential tokens, credentials, and absolute user paths
  text = text
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|cli_[A-Za-z0-9]{10,})\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{10,}/gi, 'Bearer [REDACTED]')
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, 'https://***@')
    .replace(/\/Users\/[^/\s"'`]+(?:\/[^\s"'`]+)?/g, '[local-path]')
    .replace(/\/home\/[^/\s"'`]+(?:\/[^\s"'`]+)?/g, '[local-path]');

  // Pick the first meaningful line after cleanup
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^[#>*\-\s]+/, '').trim())
    .filter((l) => l.length > 0 && !l.startsWith('<'));

  const collapsed = (lines[0] ?? '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (NOISE_TITLES.has(collapsed.toLowerCase())) return '';

  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Distinguish seconds vs milliseconds
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n > 1e12 ? n : n * 1000;
    }
    // Normalize SQLite datetime like "2026-12-24 06:11:28.692947+00:00"
    const normalized = trimmed
      .replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, '$1T$2')
      .replace(/(\.\d{3})\d+/, '$1');
    const parsed = Date.parse(normalized);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function formatLocalTimestamp(ms: number): string {
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

function formatRelativeTime(updatedAtMs: number, nowMs: number): string {
  const diffMin = Math.max(0, Math.round((nowMs - updatedAtMs) / 60_000));
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours} 小时前`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays} 天前`;
}

function extractProjectNameFromDir(dirPath: string): string {
  const normalized = path.resolve(dirPath);
  const parts = normalized.split(path.sep).filter(Boolean);
  // Conductor workspaces look like: .../conductor/workspaces/<repoName>/<slotName>
  const wsIdx = parts.lastIndexOf('workspaces');
  if (wsIdx >= 0 && parts[wsIdx + 1]) {
    return parts[wsIdx + 1]!;
  }
  return parts[parts.length - 1] ?? 'unknown';
}

function parseFirstWorkspacePathFromUris(rawUris: string): string | null {
  if (!rawUris) return null;
  try {
    const parsed = JSON.parse(rawUris) as unknown;
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of arr) {
      const s = String(item ?? '').trim();
      if (!s) continue;
      if (s.startsWith('file://')) {
        try {
          return decodeURIComponent(new URL(s).pathname);
        } catch {
          return s.replace(/^file:\/\//, '');
        }
      }
      return s;
    }
  } catch {
    if (rawUris.startsWith('file://')) {
      return rawUris.replace(/^file:\/\//, '');
    }
    if (rawUris.startsWith('/')) {
      return rawUris;
    }
  }
  return null;
}

function isInternalOrTempPath(targetPath: string, dataDir: string): boolean {
  const resolved = path.resolve(targetPath);
  const realDataDir = safeRealpath(dataDir);
  const realTmp = safeRealpath(os.tmpdir());
  const blockedPrefixes = [
    path.resolve(dataDir),
    realDataDir,
    '/tmp',
    '/private/tmp',
    '/var/folders',
    realTmp,
  ];
  return blockedPrefixes.some(
    (prefix) => resolved === prefix || resolved.startsWith(`${prefix}${path.sep}`)
  );
}

interface WorkspaceGitMeta {
  fullRepo: string | null;
  branch: string | null;
  project: string;
}

function resolveWorkspaceGitMeta(
  dirPath: string,
  cache: Map<string, WorkspaceGitMeta>
): WorkspaceGitMeta {
  const key = path.resolve(dirPath);
  const cached = cache.get(key);
  if (cached) return cached;

  const project = extractProjectNameFromDir(key);
  let fullRepo: string | null = null;
  let branch: string | null = null;

  if (fs.existsSync(key)) {
    try {
      const remoteUrl = execFileSync('/usr/bin/git', ['-C', key, 'remote', 'get-url', 'origin'], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      fullRepo = parseGitRemoteToFullRepo(remoteUrl);
    } catch {
      // no origin remote or not a git repo
    }

    try {
      const rawBranch = execFileSync(
        '/usr/bin/git',
        ['-C', key, 'symbolic-ref', '--short', 'HEAD'],
        {
          encoding: 'utf8',
          timeout: 1500,
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      ).trim();
      if (rawBranch && rawBranch !== 'HEAD') {
        branch = sanitizeActivityText(rawBranch, 64) || null;
      }
    } catch {
      // fallback for detached HEAD or older git states
      try {
        const rawBranch = execFileSync(
          '/usr/bin/git',
          ['-C', key, 'rev-parse', '--abbrev-ref', 'HEAD'],
          {
            encoding: 'utf8',
            timeout: 1500,
            stdio: ['ignore', 'pipe', 'ignore'],
          }
        ).trim();
        if (rawBranch && rawBranch !== 'HEAD') {
          branch = sanitizeActivityText(rawBranch, 64) || null;
        }
      } catch {
        // ignore
      }
    }
  }

  const meta: WorkspaceGitMeta = {
    fullRepo,
    branch,
    project: fullRepo ?? project,
  };
  cache.set(key, meta);
  return meta;
}

export function shouldExposeProject(params: {
  config: PeerBotConfig;
  fullRepo: string | null;
  projectName: string;
  branch?: string | null;
}): boolean {
  const { config, fullRepo, projectName, branch } = params;
  const candidates = [fullRepo, projectName, branch]
    .filter((v): v is string => Boolean(v))
    .map((v) => v.toLowerCase());

  for (const rawPattern of config.activity.excludeProjects) {
    const pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.endsWith('/*')) {
      const prefix = pattern.slice(0, -1);
      if (candidates.some((c) => c.startsWith(prefix))) return false;
    } else if (candidates.some((c) => c === pattern || c.includes(pattern))) {
      return false;
    }
  }

  if (config.activity.onlyAllowedRepos && config.repos.allowedRepos.length > 0) {
    if (!fullRepo) return false;
    return isRepoAllowed(config, fullRepo);
  }

  return true;
}

function resolveGitDirMtimeMs(workspaceDir: string): number | null {
  const dotGit = path.join(workspaceDir, '.git');
  if (!fs.existsSync(dotGit)) return null;

  let actualGitDir = dotGit;
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match?.[1]) {
        actualGitDir = path.resolve(workspaceDir, match[1].trim());
      }
    }
  } catch {
    return null;
  }

  const probeFiles = [
    path.join(actualGitDir, 'index'),
    path.join(actualGitDir, 'HEAD'),
    path.join(actualGitDir, 'logs', 'HEAD'),
  ];

  let latest = 0;
  for (const f of probeFiles) {
    try {
      if (fs.existsSync(f)) {
        const m = fs.statSync(f).mtimeMs;
        if (m > latest) latest = m;
      }
    } catch {
      // ignore
    }
  }
  return latest > 0 ? latest : null;
}

function statePriority(state: AgentActivityState): number {
  if (state === 'running') return 3;
  if (state === 'active') return 2;
  return 1;
}

function stateLabel(state: AgentActivityState): string {
  if (state === 'running') return '运行中';
  if (state === 'active') return '刚活跃';
  return '近期活跃';
}

export function renderActivityMarkdown(
  ownerName: string,
  snapshot: OwnerActivitySnapshot
): string {
  const lines: string[] = [
    `# ${ownerName} 当前工作与 Agent 活跃摘要（脱敏快照）`,
    '',
    `- 更新时间: ${formatLocalTimestamp(snapshot.generatedAtMs)}`,
    `- 统计窗口: 最近 ${snapshot.lookbackHours} 小时（仅含脱敏后的任务标题、分支与公开/白名单 PR，不含对话细节与未提交代码）`,
  ];

  if (snapshot.pauseReason) {
    lines.push(`- 接单状态: ⏸ 暂停自动接单（${sanitizeActivityText(snapshot.pauseReason, 120)}）`);
  }

  if (snapshot.manualNote) {
    const noteTime = snapshot.manualNoteUpdatedAtMs
      ? `（更新于 ${formatRelativeTime(snapshot.manualNoteUpdatedAtMs, snapshot.generatedAtMs)}）`
      : '';
    lines.push('', '## 主人手动状态备注', `- ${sanitizeActivityText(snapshot.manualNote, 200)}${noteTime}`);
  }

  lines.push('', '## 正在运行 / 近期活跃的 Agent 任务');
  if (snapshot.agentSessions.length === 0) {
    lines.push('- 暂无公开/白名单仓库内的活跃 Agent 任务记录。');
  } else {
    for (const item of snapshot.agentSessions) {
      const branchPart = item.branch && !DEFAULT_BRANCH_NAMES.has(item.branch) ? ` (\`${item.branch}\`)` : '';
      const rel = formatRelativeTime(item.updatedAtMs, snapshot.generatedAtMs);
      lines.push(
        `- [${stateLabel(item.state)}] \`${item.project}\`${branchPart} — ${item.title} (${item.source}, ${rel})`
      );
    }
  }

  if (snapshot.activeBranches.length > 0) {
    lines.push('', '## 近期活跃的本地开发分支');
    for (const b of snapshot.activeBranches) {
      const rel = formatRelativeTime(b.updatedAtMs, snapshot.generatedAtMs);
      lines.push(`- \`${b.project}\` · 分支 \`${b.branch}\` (${rel})`);
    }
  }

  if (snapshot.openPrs.length > 0) {
    lines.push('', '## 跟进中的 GitHub PR');
    for (const pr of snapshot.openPrs) {
      const badgeParts = [pr.isDraft ? 'Draft' : 'Open'];
      if (pr.checksState === 'SUCCESS') badgeParts.push('CI ✅');
      else if (pr.checksState === 'FAILURE' || pr.checksState === 'ERROR') badgeParts.push('CI ❌');
      else if (pr.checksState === 'PENDING' || pr.checksState === 'EXPECTED') badgeParts.push('CI ⏳');
      if (pr.reviewDecision === 'APPROVED') badgeParts.push('已过审');
      else if (pr.reviewDecision === 'CHANGES_REQUESTED') badgeParts.push('待修改');
      const badge = badgeParts.join(' | ');
      const updatedMs = parseTimestampMs(pr.updatedAt);
      const rel = updatedMs ? ` · ${formatRelativeTime(updatedMs, snapshot.generatedAtMs)}` : '';
      lines.push(
        `- [${badge}] ${pr.repo}#${pr.number} ${sanitizeActivityText(pr.title, 100)} (${pr.url}${rel})`
      );
    }
  }

  if (snapshot.recentMergedPrs && snapshot.recentMergedPrs.length > 0) {
    lines.push('', '## 近期已合并的 GitHub PR（最近 72 小时）');
    for (const pr of snapshot.recentMergedPrs) {
      const mergedMs = parseTimestampMs(pr.mergedAt);
      const rel = mergedMs ? ` · ${formatRelativeTime(mergedMs, snapshot.generatedAtMs)}` : '';
      lines.push(
        `- [Merged] ${pr.repo}#${pr.number} ${sanitizeActivityText(pr.title, 100)} (${pr.url}${rel})`
      );
    }
  }

  if (snapshot.assignedIssues && snapshot.assignedIssues.length > 0) {
    lines.push('', '## 名下进行中的 GitHub Issues');
    for (const issue of snapshot.assignedIssues) {
      const updatedMs = parseTimestampMs(issue.updatedAt);
      const rel = updatedMs ? ` · ${formatRelativeTime(updatedMs, snapshot.generatedAtMs)}` : '';
      const labelPart = issue.labels.length > 0 ? ` [${issue.labels.slice(0, 3).join(', ')}]` : '';
      lines.push(
        `- ${issue.repo}#${issue.number} ${sanitizeActivityText(issue.title, 100)}${labelPart} (${issue.url}${rel})`
      );
    }
  }

  if (snapshot.omittedPrivateCount > 0) {
    lines.push(
      '',
      `_注：另有 ${snapshot.omittedPrivateCount} 条非白名单或私有项目活动已按隐私策略自动隐藏。_`
    );
  }

  return `${lines.join('\n')}\n`;
}

export class OwnerActivityTracker {
  private readonly config: PeerBotConfig;
  private readonly repo: PeerBotRepository;
  private readonly github: ActivityTrackerGitHubClient | null;
  private readonly agyDbPath: string;
  private readonly codexDbPath: string;
  private readonly claudeProjectsDir: string;
  private readonly claudeSessionsDir: string;
  private readonly nowFn: () => number;

  private timer: NodeJS.Timeout | null = null;
  private refreshingPromise: Promise<OwnerActivitySnapshot> | null = null;
  private lastRefreshAtMs = 0;
  private lastPrFetchAtMs = 0;
  private cachedOpenPrs: OwnerOpenPrSummary[] = [];
  private cachedRecentMergedPrs: OwnerRecentMergedPrSummary[] = [];
  private cachedAssignedIssues: OwnerAssignedIssueSummary[] = [];
  private lastMarkdown = '';

  constructor(opts: OwnerActivityTrackerOptions) {
    this.config = opts.config;
    this.repo = opts.repo;
    this.github = opts.github ?? null;
    const realHome = os.homedir();
    this.agyDbPath =
      opts.agyDbPath ??
      path.join(realHome, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
    this.codexDbPath = opts.codexDbPath ?? path.join(realHome, '.codex', 'state_5.sqlite');
    this.claudeProjectsDir = opts.claudeProjectsDir ?? path.join(realHome, '.claude', 'projects');
    this.claudeSessionsDir = opts.claudeSessionsDir ?? path.join(realHome, '.claude', 'sessions');
    this.nowFn = opts.nowFn ?? (() => Date.now());
  }

  start(): void {
    if (!this.config.activity.enabled || this.timer) return;
    ensureDir(this.config.paths.activityDir, 0o700);
    void this.refresh({ forcePrRefresh: true }).catch((err) => {
      logger.warn('初始工作状态摘要采集失败', err);
    });
    const intervalMs = Math.max(1, this.config.activity.refreshIntervalMinutes) * 60_000;
    this.timer = setInterval(() => {
      void this.refresh({ forcePrRefresh: true }).catch((err) => {
        logger.warn('定期工作状态摘要采集失败', err);
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  readCurrentMarkdown(): string | null {
    if (!this.config.activity.enabled) return null;
    if (this.lastMarkdown) return this.lastMarkdown;
    try {
      if (fs.existsSync(this.config.paths.activityFile)) {
        const text = fs.readFileSync(this.config.paths.activityFile, 'utf8').trim();
        this.lastMarkdown = text;
        return text || null;
      }
    } catch {
      // ignore
    }
    return null;
  }

  async ensureFresh(maxStaleMs = 60_000): Promise<string | null> {
    if (!this.config.activity.enabled) return null;
    const now = this.nowFn();
    if (now - this.lastRefreshAtMs > maxStaleMs || !this.lastMarkdown) {
      await this.refresh({ forcePrRefresh: false });
    }
    return this.readCurrentMarkdown();
  }

  async refresh(opts?: { forcePrRefresh?: boolean }): Promise<OwnerActivitySnapshot> {
    if (this.refreshingPromise) {
      return this.refreshingPromise;
    }
    this.refreshingPromise = this.refreshInternal(Boolean(opts?.forcePrRefresh)).finally(() => {
      this.refreshingPromise = null;
    });
    return this.refreshingPromise;
  }

  private async refreshInternal(forcePrRefresh: boolean): Promise<OwnerActivitySnapshot> {
    const nowMs = this.nowFn();
    const lookbackHours = this.config.activity.lookbackHours;
    const cutoffMs = nowMs - lookbackHours * 3_600_000;
    const gitMetaCache = new Map<string, WorkspaceGitMeta>();

    let omittedPrivateCount = 0;
    const rawAgentItems: AgentActivityItem[] = [];

    // 1. Collect Antigravity (AGY) metadata
    omittedPrivateCount += this.collectAgySessions(cutoffMs, nowMs, gitMetaCache, rawAgentItems);

    // 2. Collect Codex metadata
    omittedPrivateCount += this.collectCodexSessions(cutoffMs, nowMs, gitMetaCache, rawAgentItems);

    // 3. Collect Claude Code metadata
    omittedPrivateCount += this.collectClaudeSessions(cutoffMs, nowMs, gitMetaCache, rawAgentItems);

    // Deduplicate & sort agent sessions
    const dedupedAgents = this.deduplicateAgentSessions(rawAgentItems).slice(0, 12);

    // 4. Collect recently active local git worktrees
    const activeBranches: LocalBranchActivityItem[] = [];
    omittedPrivateCount += this.collectLocalWorktrees(
      cutoffMs,
      gitMetaCache,
      dedupedAgents,
      activeBranches
    );

    // 5. Collect Owner's Open PRs (with CI/Review), recent Merged PRs, and Assigned Issues
    const prTtlMs = Math.max(1, this.config.activity.refreshIntervalMinutes) * 60_000;
    if (
      this.config.activity.includeOpenPrs &&
      this.github &&
      (forcePrRefresh || nowMs - this.lastPrFetchAtMs >= prTtlMs)
    ) {
      const login = this.config.owner.githubLogin || '@me';
      const [openRes, mergedRes, issuesRes] = await Promise.allSettled([
        typeof this.github.listOwnerOpenPrsDetailed === 'function'
          ? this.github.listOwnerOpenPrsDetailed(login, 15)
          : this.github.listOwnerOpenPrs(login, 15),
        typeof this.github.listOwnerRecentMergedPrs === 'function'
          ? this.github.listOwnerRecentMergedPrs(login, 10, 72)
          : Promise.resolve([] as OwnerRecentMergedPrSummary[]),
        typeof this.github.listOwnerAssignedIssues === 'function'
          ? this.github.listOwnerAssignedIssues(login, 12)
          : Promise.resolve([] as OwnerAssignedIssueSummary[]),
      ]);

      if (openRes.status === 'fulfilled') {
        this.cachedOpenPrs = openRes.value;
      } else {
        logger.warn('获取 GitHub Open PR 列表失败（沿用缓存）', openRes.reason);
      }
      if (mergedRes.status === 'fulfilled') {
        this.cachedRecentMergedPrs = mergedRes.value;
      } else {
        logger.warn('获取近期已合并 GitHub PR 列表失败（沿用缓存）', mergedRes.reason);
      }
      if (issuesRes.status === 'fulfilled') {
        this.cachedAssignedIssues = issuesRes.value;
      } else {
        logger.warn('获取名下 GitHub Issues 列表失败（沿用缓存）', issuesRes.reason);
      }
      this.lastPrFetchAtMs = nowMs;
    }

    const prCutoffMs = nowMs - 30 * 24 * 3_600_000;
    const exposedPrs: OwnerOpenPrSummary[] = [];
    for (const pr of this.cachedOpenPrs) {
      const updatedMs = parseTimestampMs(pr.updatedAt);
      if (updatedMs && updatedMs < prCutoffMs) continue;
      if (
        !shouldExposeProject({
          config: this.config,
          fullRepo: pr.repo,
          projectName: pr.repo,
        })
      ) {
        omittedPrivateCount++;
        continue;
      }
      exposedPrs.push(pr);
      if (exposedPrs.length >= 10) break;
    }

    const mergedCutoffMs = nowMs - 72 * 3_600_000;
    const exposedMergedPrs: OwnerRecentMergedPrSummary[] = [];
    for (const pr of this.cachedRecentMergedPrs) {
      const mergedMs = parseTimestampMs(pr.mergedAt);
      if (mergedMs && mergedMs < mergedCutoffMs) continue;
      if (
        !shouldExposeProject({
          config: this.config,
          fullRepo: pr.repo,
          projectName: pr.repo,
        })
      ) {
        omittedPrivateCount++;
        continue;
      }
      exposedMergedPrs.push(pr);
      if (exposedMergedPrs.length >= 8) break;
    }

    const exposedAssignedIssues: OwnerAssignedIssueSummary[] = [];
    for (const issue of this.cachedAssignedIssues) {
      if (
        !shouldExposeProject({
          config: this.config,
          fullRepo: issue.repo,
          projectName: issue.repo,
        })
      ) {
        omittedPrivateCount++;
        continue;
      }
      exposedAssignedIssues.push(issue);
      if (exposedAssignedIssues.length >= 8) break;
    }

    const pause = this.repo.getPauseState();
    const note = this.repo.getActivityNote();

    const snapshot: OwnerActivitySnapshot = {
      generatedAtMs: nowMs,
      lookbackHours,
      onlyAllowedRepos: this.config.activity.onlyAllowedRepos,
      pauseReason: pause.paused ? pause.reason || '主人已暂停接单' : null,
      manualNote: note.note,
      manualNoteUpdatedAtMs: note.updatedAt,
      agentSessions: dedupedAgents,
      activeBranches: activeBranches.slice(0, 8),
      openPrs: exposedPrs,
      recentMergedPrs: exposedMergedPrs,
      assignedIssues: exposedAssignedIssues,
      omittedPrivateCount,
    };

    const markdown = renderActivityMarkdown(this.config.owner.name, snapshot);
    this.writeActivityFile(markdown);
    this.lastMarkdown = markdown.trim();
    this.lastRefreshAtMs = nowMs;

    return snapshot;
  }

  private writeActivityFile(markdown: string): void {
    ensureDir(this.config.paths.activityDir, 0o700);
    const tmpPath = `${this.config.paths.activityFile}.tmp`;
    fs.writeFileSync(tmpPath, markdown, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, this.config.paths.activityFile);
  }

  private collectAgySessions(
    cutoffMs: number,
    nowMs: number,
    gitMetaCache: Map<string, WorkspaceGitMeta>,
    out: AgentActivityItem[]
  ): number {
    if (!fs.existsSync(this.agyDbPath)) return 0;
    let omitted = 0;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.agyDbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT title, workspace_uris, status, not_fully_idle, last_modified_time
           FROM conversation_summaries
           WHERE parent_conversation_id = '' AND killed = 0
           ORDER BY last_modified_time DESC
           LIMIT 35`
        )
        .all() as Array<Record<string, unknown>>;

      for (const row of rows) {
        const updatedAtMs = parseTimestampMs(row.last_modified_time);
        if (!updatedAtMs || updatedAtMs < cutoffMs) continue;

        const title = sanitizeActivityText(String(row.title ?? ''));
        if (!title) continue;

        const wsPath = parseFirstWorkspacePathFromUris(String(row.workspace_uris ?? ''));
        if (!wsPath || isInternalOrTempPath(wsPath, this.config.paths.dataDir)) continue;

        const gitMeta = resolveWorkspaceGitMeta(wsPath, gitMetaCache);
        if (
          !shouldExposeProject({
            config: this.config,
            fullRepo: gitMeta.fullRepo,
            projectName: gitMeta.project,
            branch: gitMeta.branch,
          })
        ) {
          omitted++;
          continue;
        }

        const rawStatus = String(row.status ?? '');
        const notFullyIdle = Number(row.not_fully_idle ?? 0) === 1;
        let state: AgentActivityState = 'recent';
        if (rawStatus === 'CASCADE_RUN_STATUS_RUNNING' && nowMs - updatedAtMs < 30 * 60_000) {
          state = 'running';
        } else if (notFullyIdle && nowMs - updatedAtMs < 15 * 60_000) {
          state = 'active';
        }

        out.push({
          source: 'AGY',
          project: gitMeta.project,
          fullRepo: gitMeta.fullRepo,
          branch: gitMeta.branch,
          title,
          state,
          updatedAtMs,
        });
      }
    } catch (err) {
      logger.warn('读取 AGY 会话摘要失败', err);
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
    return omitted;
  }

  private collectCodexSessions(
    cutoffMs: number,
    nowMs: number,
    gitMetaCache: Map<string, WorkspaceGitMeta>,
    out: AgentActivityItem[]
  ): number {
    if (!fs.existsSync(this.codexDbPath)) return 0;
    let omitted = 0;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.codexDbPath, { readOnly: true });
      const cutoffSec = Math.floor(cutoffMs / 1000);
      const rows = db
        .prepare(
          `SELECT name, title, cwd, git_branch, git_origin_url, updated_at, updated_at_ms
           FROM threads
           WHERE archived = 0 AND updated_at >= ?
           ORDER BY updated_at DESC
           LIMIT 35`
        )
        .all(cutoffSec) as Array<Record<string, unknown>>;

      for (const row of rows) {
        const updatedAtMs = parseTimestampMs(row.updated_at_ms ?? row.updated_at);
        if (!updatedAtMs || updatedAtMs < cutoffMs) continue;

        const cwd = String(row.cwd ?? '').trim();
        if (!cwd || isInternalOrTempPath(cwd, this.config.paths.dataDir)) continue;

        const rawTitle =
          String(row.name ?? '').trim() || String(row.title ?? '').trim();
        const title = sanitizeActivityText(rawTitle);
        if (!title) continue;

        const originRepo = parseGitRemoteToFullRepo(String(row.git_origin_url ?? ''));
        const gitMeta = originRepo
          ? {
              fullRepo: originRepo,
              branch: sanitizeActivityText(String(row.git_branch ?? ''), 64) || null,
              project: originRepo,
            }
          : resolveWorkspaceGitMeta(cwd, gitMetaCache);

        if (
          !shouldExposeProject({
            config: this.config,
            fullRepo: gitMeta.fullRepo,
            projectName: gitMeta.project,
            branch: gitMeta.branch,
          })
        ) {
          omitted++;
          continue;
        }

        const state: AgentActivityState =
          nowMs - updatedAtMs < 10 * 60_000 ? 'active' : 'recent';

        out.push({
          source: 'Codex',
          project: gitMeta.project,
          fullRepo: gitMeta.fullRepo,
          branch: gitMeta.branch,
          title,
          state,
          updatedAtMs,
        });
      }
    } catch (err) {
      logger.warn('读取 Codex 会话摘要失败', err);
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
    return omitted;
  }

  private collectClaudeSessions(
    cutoffMs: number,
    nowMs: number,
    gitMetaCache: Map<string, WorkspaceGitMeta>,
    out: AgentActivityItem[]
  ): number {
    let omitted = 0;

    // 1. Check active session descriptors if present (~/.claude/sessions/*.json)
    const activeSessionCwds = new Set<string>();
    if (fs.existsSync(this.claudeSessionsDir)) {
      try {
        for (const entry of fs.readdirSync(this.claudeSessionsDir)) {
          if (!entry.endsWith('.json')) continue;
          const filePath = path.join(this.claudeSessionsDir, entry);
          const stat = fs.statSync(filePath);
          if (stat.mtimeMs < cutoffMs) continue;
          const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
          const cwd = String(raw.cwd ?? '').trim();
          if (cwd) activeSessionCwds.add(path.resolve(cwd));
        }
      } catch {
        // ignore
      }
    }

    // 2. Scan recent ~/.claude/projects/<encoded>/*.jsonl metadata only (no full body scan)
    if (!fs.existsSync(this.claudeProjectsDir)) return omitted;
    try {
      const projectDirs = fs.readdirSync(this.claudeProjectsDir, { withFileTypes: true });
      for (const dirEntry of projectDirs) {
        if (!dirEntry.isDirectory()) continue;
        const projDir = path.join(this.claudeProjectsDir, dirEntry.name);
        let files: fs.Dirent[];
        try {
          files = fs.readdirSync(projDir, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const f of files) {
          if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
          const fullPath = path.join(projDir, f.name);
          let stat: fs.Stats;
          try {
            stat = fs.statSync(fullPath);
          } catch {
            continue;
          }
          if (stat.mtimeMs < cutoffMs) continue;

          const meta = this.extractClaudeJsonlMetadata(fullPath, stat.size);
          if (!meta.cwd || isInternalOrTempPath(meta.cwd, this.config.paths.dataDir)) continue;

          const gitMeta = resolveWorkspaceGitMeta(meta.cwd, gitMetaCache);
          const branch = meta.gitBranch || gitMeta.branch;

          if (
            !shouldExposeProject({
              config: this.config,
              fullRepo: gitMeta.fullRepo,
              projectName: gitMeta.project,
              branch,
            })
          ) {
            omitted++;
            continue;
          }

          const title =
            sanitizeActivityText(meta.title) ||
            (branch && !DEFAULT_BRANCH_NAMES.has(branch)
              ? `分支 ${branch} 开发协作`
              : '代码开发与排查');

          const isRunning = activeSessionCwds.has(path.resolve(meta.cwd));
          const state: AgentActivityState = isRunning
            ? 'running'
            : nowMs - stat.mtimeMs < 10 * 60_000
              ? 'active'
              : 'recent';

          out.push({
            source: 'Claude',
            project: gitMeta.project,
            fullRepo: gitMeta.fullRepo,
            branch,
            title,
            state,
            updatedAtMs: stat.mtimeMs,
          });
        }
      }
    } catch (err) {
      logger.warn('读取 Claude 会话摘要失败', err);
    }

    return omitted;
  }

  private extractClaudeJsonlMetadata(
    filePath: string,
    fileSize: number
  ): { cwd: string | null; gitBranch: string | null; title: string | null } {
    let cwd: string | null = null;
    let gitBranch: string | null = null;
    let title: string | null = null;

    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const headLen = Math.min(fileSize, 8192);
      const headBuf = Buffer.alloc(headLen);
      fs.readSync(fd, headBuf, 0, headLen, 0);

      const chunks = [headBuf.toString('utf8')];
      if (fileSize > headLen) {
        const tailLen = Math.min(fileSize - headLen, 16_384);
        const tailBuf = Buffer.alloc(tailLen);
        fs.readSync(fd, tailBuf, 0, tailLen, fileSize - tailLen);
        chunks.push(tailBuf.toString('utf8'));
      }

      for (const chunk of chunks) {
        for (const line of chunk.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
          try {
            const obj = JSON.parse(trimmed) as Record<string, unknown>;
            if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) {
              cwd = obj.cwd.trim();
            }
            if (!gitBranch && typeof obj.gitBranch === 'string' && obj.gitBranch.trim()) {
              gitBranch = obj.gitBranch.trim();
            }
            if (typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
              title = obj.customTitle.trim();
            } else if (
              obj.type === 'summary' &&
              typeof obj.summary === 'string' &&
              obj.summary.trim()
            ) {
              title = obj.summary.trim();
            }
          } catch {
            // partial boundary line
          }
        }
      }
    } catch {
      // ignore unreadable file
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }

    return { cwd, gitBranch, title };
  }

  private collectLocalWorktrees(
    cutoffMs: number,
    gitMetaCache: Map<string, WorkspaceGitMeta>,
    agentSessions: AgentActivityItem[],
    out: LocalBranchActivityItem[]
  ): number {
    let omitted = 0;
    const seenRepoBranch = new Set<string>(
      agentSessions
        .filter((s) => s.branch)
        .map((s) => `${s.project.toLowerCase()}::${s.branch!.toLowerCase()}`)
    );

    const candidateDirs: string[] = [];
    for (const root of this.config.activity.workspaceRoots) {
      if (!root || !fs.existsSync(root)) continue;
      if (fs.existsSync(path.join(root, '.git'))) {
        candidateDirs.push(root);
        continue;
      }
      try {
        for (const l1 of fs.readdirSync(root, { withFileTypes: true })) {
          if (!l1.isDirectory() || l1.name.startsWith('.')) continue;
          const p1 = path.join(root, l1.name);
          if (fs.existsSync(path.join(p1, '.git'))) {
            candidateDirs.push(p1);
            continue;
          }
          try {
            for (const l2 of fs.readdirSync(p1, { withFileTypes: true })) {
              if (!l2.isDirectory() || l2.name.startsWith('.')) continue;
              const p2 = path.join(p1, l2.name);
              if (fs.existsSync(path.join(p2, '.git'))) {
                candidateDirs.push(p2);
              }
            }
          } catch {
            // ignore unreadable subdir
          }
        }
      } catch {
        // ignore unreadable root
      }
    }

    for (const wsDir of candidateDirs) {
      if (isInternalOrTempPath(wsDir, this.config.paths.dataDir)) continue;
      const mtimeMs = resolveGitDirMtimeMs(wsDir);
      if (!mtimeMs || mtimeMs < cutoffMs) continue;

      const gitMeta = resolveWorkspaceGitMeta(wsDir, gitMetaCache);
      if (!gitMeta.branch) continue;

      if (
        !shouldExposeProject({
          config: this.config,
          fullRepo: gitMeta.fullRepo,
          projectName: gitMeta.project,
          branch: gitMeta.branch,
        })
      ) {
        omitted++;
        continue;
      }

      const key = `${gitMeta.project.toLowerCase()}::${gitMeta.branch.toLowerCase()}`;
      if (seenRepoBranch.has(key)) continue;
      seenRepoBranch.add(key);

      out.push({
        project: gitMeta.project,
        fullRepo: gitMeta.fullRepo,
        branch: gitMeta.branch,
        updatedAtMs: mtimeMs,
      });
    }

    out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return omitted;
  }

  private deduplicateAgentSessions(items: AgentActivityItem[]): AgentActivityItem[] {
    const map = new Map<string, AgentActivityItem>();
    for (const item of items) {
      const key = `${item.project.toLowerCase()}::${item.title.toLowerCase()}`;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, item);
        continue;
      }
      if (
        statePriority(item.state) > statePriority(existing.state) ||
        (statePriority(item.state) === statePriority(existing.state) &&
          item.updatedAtMs > existing.updatedAtMs)
      ) {
        map.set(key, item);
      }
    }

    return [...map.values()].sort((a, b) => {
      const pDiff = statePriority(b.state) - statePriority(a.state);
      if (pDiff !== 0) return pDiff;
      return b.updatedAtMs - a.updatedAtMs;
    });
  }
}
