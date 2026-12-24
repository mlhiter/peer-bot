import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ensureDir } from '../utils/paths.js';

export const BRAIN_FILES = ['SOUL.md', 'REDLINES.md', 'PREFS.md', 'LESSONS.md'] as const;
export type BrainFileName = (typeof BRAIN_FILES)[number];

export interface BrainSnapshot {
  brainDir: string;
  files: Record<BrainFileName, string>;
}

export interface AppendBrainResult {
  targetFile: BrainFileName;
  entryMarkdown: string;
  commitSha: string | null;
  duplicated: boolean;
}

export class BrainStore {
  constructor(
    private readonly brainDir: string,
    private readonly templatesBrainDir: string
  ) {}

  private git(args: string[]): string {
    return execFileSync('/usr/bin/git', args, {
      cwd: this.brainDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  ensureInitialized(): void {
    ensureDir(this.brainDir);

    for (const fileName of BRAIN_FILES) {
      const dest = path.join(this.brainDir, fileName);
      if (!fs.existsSync(dest)) {
        const templatePath = path.join(this.templatesBrainDir, fileName);
        const content = fs.existsSync(templatePath)
          ? fs.readFileSync(templatePath, 'utf8')
          : `# ${fileName}\n\n## 持续沉淀记录\n`;
        fs.writeFileSync(dest, content, 'utf8');
      }
    }

    const gitDir = path.join(this.brainDir, '.git');
    if (!fs.existsSync(gitDir)) {
      this.git(['init']);
      this.git(['config', 'user.name', 'peer-bot']);
      this.git(['config', 'user.email', 'peer-bot@localhost']);
      this.git(['add', ...BRAIN_FILES]);
      this.git(['commit', '-m', 'chore(brain): initialize peer-bot brain templates']);
    }
  }

  readSnapshot(): BrainSnapshot {
    this.ensureInitialized();
    const files = {} as Record<BrainFileName, string>;
    for (const fileName of BRAIN_FILES) {
      files[fileName] = fs.readFileSync(path.join(this.brainDir, fileName), 'utf8');
    }
    return {
      brainDir: this.brainDir,
      files,
    };
  }

  appendRule(params: {
    targetFile: BrainFileName;
    title: string;
    detail: string;
    sourceRef?: string;
    dateStr?: string;
  }): AppendBrainResult {
    this.ensureInitialized();
    const filePath = path.join(this.brainDir, params.targetFile);
    const existing = fs.readFileSync(filePath, 'utf8');

    const cleanTitle = params.title.trim().replace(/\r?\n/g, ' ');
    const cleanDetail = params.detail.trim();
    if (existing.includes(cleanDetail) || (cleanTitle.length >= 8 && existing.includes(cleanTitle))) {
      return {
        targetFile: params.targetFile,
        entryMarkdown: `- **${cleanTitle}**：${cleanDetail}`,
        commitSha: null,
        duplicated: true,
      };
    }

    const dateTag = params.dateStr ?? new Date().toISOString().slice(0, 10);
    const sourceSuffix = params.sourceRef ? ` _(来源: ${params.sourceRef}, ${dateTag})_` : ` _(${dateTag})_`;
    const entryMarkdown = `- **${cleanTitle}**：${cleanDetail}${sourceSuffix}`;

    let updated: string;
    if (existing.includes('## 持续沉淀记录')) {
      updated = `${existing.trimEnd()}\n${entryMarkdown}\n`;
    } else {
      updated = `${existing.trimEnd()}\n\n## 持续沉淀记录\n${entryMarkdown}\n`;
    }

    fs.writeFileSync(filePath, updated, 'utf8');
    this.git(['add', params.targetFile]);

    let commitSha: string | null = null;
    const status = this.git(['status', '--porcelain', params.targetFile]);
    if (status) {
      this.git(['commit', '-m', `chore(brain): add rule to ${params.targetFile} - ${cleanTitle.slice(0, 48)}`]);
      commitSha = this.git(['rev-parse', 'HEAD']);
    }

    return {
      targetFile: params.targetFile,
      entryMarkdown,
      commitSha,
      duplicated: false,
    };
  }

  overwriteAllFromBootstrap(
    generated: Record<BrainFileName, string>,
    commitMessage = 'feat(brain): bootstrap brain from historical GitHub PR reviews'
  ): string | null {
    this.ensureInitialized();
    for (const fileName of BRAIN_FILES) {
      const content = generated[fileName];
      if (content && content.trim()) {
        fs.writeFileSync(path.join(this.brainDir, fileName), `${content.trimEnd()}\n`, 'utf8');
      }
    }
    this.git(['add', ...BRAIN_FILES]);
    const status = this.git(['status', '--porcelain']);
    if (!status) return null;
    this.git(['commit', '-m', commitMessage]);
    return this.git(['rev-parse', 'HEAD']);
  }

  revertCommit(commitSha: string): boolean {
    this.ensureInitialized();
    try {
      this.git(['revert', '--no-edit', commitSha]);
      return true;
    } catch {
      try {
        this.git(['revert', '--abort']);
      } catch {
        // ignore
      }
      return false;
    }
  }
}
