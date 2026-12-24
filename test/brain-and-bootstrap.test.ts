import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BrainStore } from '../src/brain/store.js';
import {
  buildHeuristicBrainDraft,
  isSubstantiveReviewComment,
  parseBootstrapArgs,
} from '../scripts/bootstrap-brain.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('BrainStore Git Versioning & Revert', () => {
  it('initializes templates, appends idempotent rules with commits, and supports git revert', () => {
    const brainDir = path.join(makeTempDir('peer-bot-brain-'), 'brain');
    const templatesDir = path.join(process.cwd(), 'templates', 'brain');
    const store = new BrainStore(brainDir, templatesDir);

    const initial = store.readSnapshot();
    expect(initial.files['SOUL.md']).toContain('沟通风格');
    expect(fs.existsSync(path.join(brainDir, '.git'))).toBe(true);

    const res1 = store.appendRule({
      targetFile: 'REDLINES.md',
      title: '配置新增必须同步模板',
      detail: '任何新增环境变量必须同步写入 .env.template 并注明默认值',
      sourceRef: 'acme/app#42',
      dateStr: '2026-12-24',
    });
    expect(res1.duplicated).toBe(false);
    expect(res1.commitSha).toMatch(/^[0-9a-f]{40}$/);

    // Duplicate append is suppressed
    const resDup = store.appendRule({
      targetFile: 'REDLINES.md',
      title: '配置新增必须同步模板',
      detail: '任何新增环境变量必须同步写入 .env.template 并注明默认值',
    });
    expect(resDup.duplicated).toBe(true);
    expect(resDup.commitSha).toBeNull();

    expect(store.readSnapshot().files['REDLINES.md']).toContain('配置新增必须同步模板');

    // Revert restores clean state
    const reverted = store.revertCommit(res1.commitSha!);
    expect(reverted).toBe(true);
    expect(store.readSnapshot().files['REDLINES.md']).not.toContain('配置新增必须同步模板');
  });
});

describe('Cold-Start PR Review Comment Bootstrap', () => {
  it('filters low-signal noise comments and keeps substantive technical reviews', () => {
    expect(isSubstantiveReviewComment('LGTM!')).toBe(false);
    expect(isSubstantiveReviewComment('+1')).toBe(false);
    expect(isSubstantiveReviewComment('好的，已修')).toBe(false);
    expect(isSubstantiveReviewComment('short')).toBe(false);
    expect(
      isSubstantiveReviewComment(
        '这里不能直接并发跑 tsc 和 oxlint，18GB 机器会触发 swap 抖动，需要加串行锁。'
      )
    ).toBe(true);
  });

  it('parses CLI arguments and synthesizes clustered brain drafts', () => {
    const parsed = parseBootstrapArgs([
      '--repos',
      'labring/sealos,labring/laf',
      '--limit=50',
      '--dry-run',
    ]);
    expect(parsed.repos).toEqual(['labring/sealos', 'labring/laf']);
    expect(parsed.limit).toBe(50);
    expect(parsed.dryRun).toBe(true);

    const templatesDir = path.join(process.cwd(), 'templates', 'brain');
    const templates = {
      'SOUL.md': fs.readFileSync(path.join(templatesDir, 'SOUL.md'), 'utf8'),
      'REDLINES.md': fs.readFileSync(path.join(templatesDir, 'REDLINES.md'), 'utf8'),
      'PREFS.md': fs.readFileSync(path.join(templatesDir, 'PREFS.md'), 'utf8'),
      'LESSONS.md': fs.readFileSync(path.join(templatesDir, 'LESSONS.md'), 'utf8'),
    };

    const draft = buildHeuristicBrainDraft({
      login: 'mlhiter',
      templates,
      items: [
        {
          repo: 'labring/sealos',
          prNumber: 101,
          prTitle: 'feat: desktop build',
          prUrl: 'https://github.com/labring/sealos/pull/101',
          reviewState: 'CHANGES_REQUESTED',
          filePath: 'Dockerfile',
          body: '严禁绕过 CI 使用局部 Dockerfile 构建交付镜像，会导致缺少 prisma 二进制。',
          createdAt: '2026-11-23T00:00:00Z',
        },
        {
          repo: 'labring/sealos',
          prNumber: 102,
          prTitle: 'fix: race condition',
          prUrl: 'https://github.com/labring/sealos/pull/102',
          body: '之前遇到过这里的并发死锁踩坑，重连时必须先清理旧的 timer 句柄。',
          createdAt: '2026-11-25T00:00:00Z',
        },
      ],
    });

    expect(draft['SOUL.md']).toContain('labring/sealos');
    expect(draft['REDLINES.md']).toContain('严禁绕过 CI');
    expect(draft['LESSONS.md']).toContain('并发死锁踩坑');
  });
});
