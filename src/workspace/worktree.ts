import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PeerBotConfig } from '../config.js';
import type { PrMetadata } from './github.js';
import { ensureDir, resolveBinary } from '../utils/paths.js';
import { logger } from '../utils/logger.js';

const execFileAsync = promisify(execFile);

export interface PreparedWorktree {
  repo: string;
  bareRepoDir: string;
  worktreeDir: string;
  gitWorktreeAdminDir: string | null;
  checkedOutSha: string;
  incrementalDiffPath?: string;
  incrementalCommitLog?: string;
  contextMarkdownPath?: string;
}

function repoSlug(repoFullName: string): string {
  return repoFullName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '__');
}

export class WorktreeManager {
  private readonly ghBin: string | null;

  constructor(private readonly config: PeerBotConfig) {
    this.ghBin = resolveBinary(undefined, 'gh');
  }

  private async git(cwd: string, args: string[], timeoutMs = 120_000): Promise<string> {
    const { stdout } = await execFileAsync('/usr/bin/git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 30 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    return stdout.trim();
  }

  getBareRepoDir(repo: string): string {
    ensureDir(this.config.paths.reposDir);
    return path.join(this.config.paths.reposDir, `${repoSlug(repo)}.git`);
  }

  getSessionWorktreeDir(repo: string, sessionId: string): string {
    const repoWorkspacesRoot = ensureDir(
      path.join(this.config.paths.workspacesDir, repoSlug(repo))
    );
    return path.join(repoWorkspacesRoot, sessionId);
  }

  private resolveWorktreeAdminDir(worktreeDir: string): string | null {
    const dotGitFile = path.join(worktreeDir, '.git');
    if (!fs.existsSync(dotGitFile)) return null;
    try {
      const stat = fs.statSync(dotGitFile);
      if (stat.isDirectory()) return dotGitFile;
      const content = fs.readFileSync(dotGitFile, 'utf8').trim();
      const prefix = 'gitdir:';
      if (content.startsWith(prefix)) {
        const rawTarget = content.slice(prefix.length).trim();
        return path.resolve(worktreeDir, rawTarget);
      }
    } catch {
      return null;
    }
    return null;
  }

  private ensureExcludeContextFolder(bareRepoDir: string): void {
    const excludeFile = path.join(bareRepoDir, 'info', 'exclude');
    ensureDir(path.dirname(excludeFile));
    const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    if (!current.includes('.peer-bot-context')) {
      fs.writeFileSync(excludeFile, `${current.trimEnd()}\n.peer-bot-context/\n`, 'utf8');
    }
  }

  async ensureBareRepo(repo: string): Promise<string> {
    const bareDir = this.getBareRepoDir(repo);
    if (!fs.existsSync(path.join(bareDir, 'HEAD'))) {
      ensureDir(path.dirname(bareDir));
      if (this.ghBin) {
        await execFileAsync(this.ghBin, ['repo', 'clone', repo, bareDir, '--', '--bare'], {
          timeout: 180_000,
          env: process.env,
        });
      } else {
        await execFileAsync(
          '/usr/bin/git',
          ['clone', '--bare', `https://github.com/${repo}.git`, bareDir],
          {
            timeout: 180_000,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          }
        );
      }
    }
    this.ensureExcludeContextFolder(bareDir);
    return bareDir;
  }

  private async checkoutOrUpdateWorktree(params: {
    bareDir: string;
    worktreeDir: string;
    targetSha: string;
  }): Promise<string | null> {
    const { bareDir, worktreeDir, targetSha } = params;
    if (!fs.existsSync(worktreeDir) || !fs.existsSync(path.join(worktreeDir, '.git'))) {
      if (fs.existsSync(worktreeDir)) {
        fs.rmSync(worktreeDir, { recursive: true, force: true });
      }
      await this.git(bareDir, ['worktree', 'prune']).catch(() => '');
      await this.git(bareDir, ['worktree', 'add', '--detach', worktreeDir, targetSha]);
    } else {
      await this.git(worktreeDir, ['checkout', '--detach', '--force', targetSha]);
      // Preserve node_modules and .peer-bot-context across incremental PR pushes for fast re-checks
      await this.git(worktreeDir, [
        'clean',
        '-fd',
        '-e',
        '.peer-bot-context',
        '-e',
        'node_modules',
      ]);
    }
    return this.resolveWorktreeAdminDir(worktreeDir);
  }

  async prepareRepoDefaultWorktree(repo: string, sessionId: string): Promise<PreparedWorktree> {
    const bareDir = await this.ensureBareRepo(repo);
    await this.git(bareDir, ['fetch', '--prune', 'origin', 'HEAD']);
    const headSha = await this.git(bareDir, ['rev-parse', 'FETCH_HEAD']);
    const worktreeDir = this.getSessionWorktreeDir(repo, sessionId);
    const adminDir = await this.checkoutOrUpdateWorktree({
      bareDir,
      worktreeDir,
      targetSha: headSha,
    });

    return {
      repo,
      bareRepoDir: bareDir,
      worktreeDir,
      gitWorktreeAdminDir: adminDir,
      checkedOutSha: headSha,
    };
  }

  async preparePrWorktree(params: {
    pr: PrMetadata;
    sessionId: string;
    previousReviewedSha?: string | null;
  }): Promise<PreparedWorktree> {
    const { pr, sessionId, previousReviewedSha } = params;
    const bareDir = await this.ensureBareRepo(pr.repo);

    await this.git(bareDir, [
      'fetch',
      '--prune',
      'origin',
      `+refs/pull/${pr.number}/head:refs/peer-bot/pr-${pr.number}`,
      `+refs/heads/${pr.baseRefName}:refs/remotes/origin/${pr.baseRefName}`,
    ]);

    const resolvedSha =
      pr.headRefOid || (await this.git(bareDir, ['rev-parse', `refs/peer-bot/pr-${pr.number}`]));

    const worktreeDir = this.getSessionWorktreeDir(pr.repo, sessionId);
    const adminDir = await this.checkoutOrUpdateWorktree({
      bareDir,
      worktreeDir,
      targetSha: resolvedSha,
    });

    const contextDir = ensureDir(path.join(worktreeDir, '.peer-bot-context'));
    const diffPath = path.join(contextDir, `pr-${pr.number}.diff`);
    fs.writeFileSync(diffPath, pr.diffText || '', 'utf8');

    const contextMdPath = path.join(contextDir, `pr-${pr.number}-context.md`);
    const reviewCommentsMd =
      pr.reviewComments.length === 0
        ? '（暂无历史评论）'
        : pr.reviewComments
            .map((c) => {
              const loc = c.path ? ` (${c.path}${c.line ? `:${c.line}` : ''})` : '';
              return `- **@${c.author}**${loc}: ${c.body.replace(/\r?\n/g, ' ')}`;
            })
            .join('\n');

    const commitsMd =
      pr.commits.length === 0
        ? '（无提交记录）'
        : pr.commits.map((c) => `- \`${c.oid.slice(0, 7)}\` ${c.messageHeadline}`).join('\n');

    const openPeerBotThreads = (pr.reviewThreads ?? []).filter(
      (t) => !t.isResolved && t.isPeerBot
    );
    const openThreadsMd =
      openPeerBotThreads.length === 0
        ? '（无未解决的分身历史 Inline Review Threads）'
        : openPeerBotThreads
            .map((t) => {
              const lineStr = t.line ?? t.originalLine;
              const loc = `${t.path}${lineStr ? `:${lineStr}` : ''} (${t.diffSide}${t.isOutdated ? ', outdated' : ''})`;
              const snippet = t.firstCommentBody
                .replace(/<!--[\s\S]*?-->/g, '')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 220);
              return `- \`threadId=${t.id}\` | \`${loc}\`: ${snippet}`;
            })
            .join('\n');

    const contextMarkdown = [
      `# PR #${pr.number}: ${pr.title}`,
      `- 仓库: \`${pr.repo}\``,
      `- 链接: ${pr.url}`,
      `- 作者: \`@${pr.author}\``,
      `- 状态: \`${pr.state}\``,
      `- 分支: \`${pr.headRefName}\` (\`${resolvedSha}\`) -> \`${pr.baseRefName}\``,
      `- 变更规模: +${pr.additions} / -${pr.deletions} (${pr.changedFiles} files)`,
      `- CI 检查: ${pr.checksSummary}`,
      `- 完整 Diff 文件: \`.peer-bot-context/pr-${pr.number}.diff\``,
      '',
      '## PR 描述',
      pr.body.trim() || '（作者未填写描述）',
      '',
      '## 提交列表',
      commitsMd,
      '',
      '## 已有讨论与评审意见',
      reviewCommentsMd,
      '',
      '## 未解决的分身 Inline Review Threads',
      openThreadsMd,
      '',
    ].join('\n');
    fs.writeFileSync(contextMdPath, contextMarkdown, 'utf8');

    let incrementalDiffPath: string | undefined;
    let incrementalCommitLog: string | undefined;

    if (previousReviewedSha && previousReviewedSha !== resolvedSha) {
      try {
        const incDiff = await this.git(bareDir, [
          'diff',
          `${previousReviewedSha}..${resolvedSha}`,
        ]);
        incrementalCommitLog = await this.git(bareDir, [
          'log',
          '--oneline',
          `${previousReviewedSha}..${resolvedSha}`,
        ]);
        const fileName = `incremental-${previousReviewedSha.slice(0, 7)}..${resolvedSha.slice(0, 7)}.diff`;
        incrementalDiffPath = path.join(contextDir, fileName);
        fs.writeFileSync(incrementalDiffPath, incDiff, 'utf8');
      } catch (err) {
        logger.warn(
          `无法生成 ${previousReviewedSha.slice(0, 7)}..${resolvedSha.slice(0, 7)} 增量 diff（可能发生了 force-push），将退回按最新全量 PR diff 复查`,
          err
        );
      }
    }

    return {
      repo: pr.repo,
      bareRepoDir: bareDir,
      worktreeDir,
      gitWorktreeAdminDir: adminDir,
      checkedOutSha: resolvedSha,
      incrementalDiffPath,
      incrementalCommitLog,
      contextMarkdownPath: contextMdPath,
    };
  }

  async cleanupStaleWorktrees(activeSessionWorktrees: Set<string>): Promise<number> {
    const root = this.config.paths.workspacesDir;
    if (!fs.existsSync(root)) return 0;

    const ttlMs = this.config.repos.worktreeTtlHours * 3600 * 1000;
    const now = Date.now();
    let removed = 0;

    for (const repoEntry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!repoEntry.isDirectory()) continue;
      const repoDir = path.join(root, repoEntry.name);
      for (const wtEntry of fs.readdirSync(repoDir, { withFileTypes: true })) {
        if (!wtEntry.isDirectory()) continue;
        const wtPath = path.join(repoDir, wtEntry.name);
        if (activeSessionWorktrees.has(wtPath)) continue;

        try {
          const stat = fs.statSync(wtPath);
          if (now - stat.mtimeMs > ttlMs) {
            fs.rmSync(wtPath, { recursive: true, force: true });
            removed++;
          }
        } catch {
          // ignore race
        }
      }

      const bareCandidate = path.join(this.config.paths.reposDir, `${repoEntry.name}.git`);
      if (fs.existsSync(bareCandidate)) {
        await this.git(bareCandidate, ['worktree', 'prune']).catch(() => '');
      }
    }

    return removed;
  }
}
