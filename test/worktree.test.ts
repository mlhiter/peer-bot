import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { WorktreeManager } from '../src/workspace/worktree.js';
import type { PrMetadata } from '../src/workspace/github.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('/usr/bin/git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('WorktreeManager Isolated Checkout & Incremental PR Push Diff', () => {
  it('checks out isolated detached worktree, updates on incremental push, and GCs stale worktrees', async () => {
    const root = makeTempDir('peer-bot-wt-');
    const upstreamRepo = path.join(root, 'upstream');
    fs.mkdirSync(upstreamRepo, { recursive: true });

    git(upstreamRepo, ['init', '-b', 'main']);
    git(upstreamRepo, ['config', 'user.name', 'Test']);
    git(upstreamRepo, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(upstreamRepo, 'app.ts'), 'export const v = 1;\n');
    git(upstreamRepo, ['add', '.']);
    git(upstreamRepo, ['commit', '-m', 'init main']);

    // Simulate PR #9 commit 1
    git(upstreamRepo, ['checkout', '-b', 'feat-pr-9']);
    fs.writeFileSync(path.join(upstreamRepo, 'app.ts'), 'export const v = 2;\n');
    git(upstreamRepo, ['add', '.']);
    git(upstreamRepo, ['commit', '-m', 'feat: bump v to 2']);
    const sha1 = git(upstreamRepo, ['rev-parse', 'HEAD']);
    git(upstreamRepo, ['update-ref', 'refs/pull/9/head', sha1]);

    // Pre-clone bare repo into peer-bot reposDir pointing origin at upstreamRepo
    const dataDir = path.join(root, 'data');
    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_WORKTREE_TTL_HOURS: '1',
      },
    });
    const manager = new WorktreeManager(cfg);
    const bareDir = manager.getBareRepoDir('acme/demo');
    fs.mkdirSync(path.dirname(bareDir), { recursive: true });
    git(root, ['clone', '--bare', upstreamRepo, bareDir]);

    const pr1: PrMetadata = {
      repo: 'acme/demo',
      number: 9,
      title: 'feat: update version',
      state: 'OPEN',
      url: 'https://github.com/acme/demo/pull/9',
      author: 'alice',
      baseRefName: 'main',
      headRefName: 'feat-pr-9',
      headRefOid: sha1,
      body: 'Update v',
      additions: 1,
      deletions: 1,
      changedFiles: 1,
      checksSummary: 'build: SUCCESS',
      commits: [{ oid: sha1, messageHeadline: 'feat: bump v to 2' }],
      reviewComments: [],
      diffText: '+export const v = 2;',
    };

    const wt1 = await manager.preparePrWorktree({
      pr: pr1,
      sessionId: 'sess-alpha',
    });

    expect(wt1.checkedOutSha).toBe(sha1);
    expect(fs.readFileSync(path.join(wt1.worktreeDir, 'app.ts'), 'utf8')).toContain('v = 2');
    // .peer-bot-context must be excluded from git status so guest tests see a clean worktree
    expect(git(wt1.worktreeDir, ['status', '--porcelain'])).toBe('');

    // Simulate author pushing commit 2 to PR #9
    fs.writeFileSync(
      path.join(upstreamRepo, 'app.ts'),
      'export const v = 2;\nexport const fixed = true;\n'
    );
    git(upstreamRepo, ['add', '.']);
    git(upstreamRepo, ['commit', '-m', 'fix: address review feedback']);
    const sha2 = git(upstreamRepo, ['rev-parse', 'HEAD']);
    git(upstreamRepo, ['update-ref', 'refs/pull/9/head', sha2]);

    const wt2 = await manager.preparePrWorktree({
      pr: { ...pr1, headRefOid: sha2 },
      sessionId: 'sess-alpha',
      previousReviewedSha: sha1,
    });

    expect(wt2.checkedOutSha).toBe(sha2);
    expect(wt2.incrementalDiffPath).toBeTruthy();
    expect(fs.readFileSync(wt2.incrementalDiffPath!, 'utf8')).toContain('fixed = true');
    expect(wt2.incrementalCommitLog).toContain('fix: address review feedback');

    // Backdate an inactive worktree mtime and verify GC cleans it while sparing active sessions
    const staleWt = await manager.prepareRepoDefaultWorktree('acme/demo', 'sess-stale');
    const oldDate = new Date(Date.now() - 5 * 3600 * 1000);
    fs.utimesSync(staleWt.worktreeDir, oldDate, oldDate);

    const removed = await manager.cleanupStaleWorktrees(new Set([wt2.worktreeDir]));
    expect(removed).toBe(1);
    expect(fs.existsSync(staleWt.worktreeDir)).toBe(false);
    expect(fs.existsSync(wt2.worktreeDir)).toBe(true);
  });
});
