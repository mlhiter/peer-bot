import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveBinary } from '../utils/paths.js';

const execFileAsync = promisify(execFile);

export interface ParsedPrLink {
  url: string;
  owner: string;
  repo: string;
  fullRepo: string;
  prNumber: number;
}

export interface PrReviewCommentSummary {
  author: string;
  path?: string;
  line?: number | null;
  body: string;
  createdAt?: string;
}

export interface PrMetadata {
  repo: string;
  number: number;
  title: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED' | string;
  url: string;
  author: string;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  body: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  checksSummary: string;
  commits: Array<{ oid: string; messageHeadline: string }>;
  reviewComments: PrReviewCommentSummary[];
  diffText: string;
}

export interface PrLiveState {
  state: 'OPEN' | 'CLOSED' | 'MERGED' | string;
  title: string;
  url: string;
}

export interface OwnerOpenPrSummary {
  repo: string;
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  updatedAt: string;
}

const PR_URL_REGEX =
  /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/[^\s)>]*)?/gi;

export function extractGitHubPrLinks(text: string): ParsedPrLink[] {
  const results: ParsedPrLink[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(PR_URL_REGEX)) {
    const owner = match[1];
    const repo = match[2];
    const numStr = match[3];
    if (!owner || !repo || !numStr) continue;
    const prNumber = Number.parseInt(numStr, 10);
    if (!Number.isFinite(prNumber) || prNumber <= 0) continue;
    const fullRepo = `${owner}/${repo}`;
    const key = `${fullRepo.toLowerCase()}#${prNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      url: `https://github.com/${fullRepo}/pull/${prNumber}`,
      owner,
      repo,
      fullRepo,
      prNumber,
    });
  }
  return results;
}

export class GitHubHostClient {
  private readonly ghBin: string;

  constructor(ghBinOverride?: string) {
    const found = resolveBinary(ghBinOverride, 'gh');
    if (!found) {
      throw new Error('未找到本机 `gh` (GitHub CLI)，请先安装并执行 `gh auth login`。');
    }
    this.ghBin = found;
  }

  private async runGh(args: string[], timeoutMs = 45_000): Promise<string> {
    const { stdout } = await execFileAsync(this.ghBin, args, {
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
      env: process.env,
    });
    return stdout;
  }

  async detectViewerLogin(): Promise<string> {
    const out = await this.runGh(['api', 'user', '--jq', '.login'], 15_000);
    return out.trim();
  }

  async listOwnerOpenPrs(authorLogin?: string, limit = 15): Promise<OwnerOpenPrSummary[]> {
    const author = authorLogin?.trim() || '@me';
    const raw = await this.runGh(
      [
        'search',
        'prs',
        '--author',
        author,
        '--state',
        'open',
        '--sort',
        'updated',
        '--order',
        'desc',
        '--limit',
        String(limit),
        '--json',
        'repository,number,title,url,updatedAt,isDraft',
      ],
      20_000
    );
    const parsed = JSON.parse(raw || '[]') as Array<Record<string, any>>;
    if (!Array.isArray(parsed)) return [];
    const items: OwnerOpenPrSummary[] = [];
    for (const row of parsed) {
      const repoName = String(row?.repository?.nameWithOwner ?? '').trim();
      const num = Number(row?.number);
      const title = String(row?.title ?? '').trim();
      const url = String(row?.url ?? '').trim();
      if (!repoName || !Number.isFinite(num) || !title) continue;
      items.push({
        repo: repoName,
        number: num,
        title,
        url: url || `https://github.com/${repoName}/pull/${num}`,
        isDraft: Boolean(row?.isDraft),
        updatedAt: String(row?.updatedAt ?? ''),
      });
    }
    return items;
  }

  async getPrLiveState(repo: string, prNumber: number): Promise<PrLiveState> {
    const raw = await this.runGh(
      ['pr', 'view', String(prNumber), '--repo', repo, '--json', 'state,title,url'],
      20_000
    );
    const parsed = JSON.parse(raw) as { state?: string; title?: string; url?: string };
    return {
      state: (parsed.state || 'UNKNOWN').toUpperCase(),
      title: parsed.title || `${repo}#${prNumber}`,
      url: parsed.url || `https://github.com/${repo}/pull/${prNumber}`,
    };
  }

  async fetchFullPrContext(repo: string, prNumber: number): Promise<PrMetadata> {
    const fields = [
      'number',
      'title',
      'state',
      'url',
      'author',
      'baseRefName',
      'headRefName',
      'headRefOid',
      'body',
      'additions',
      'deletions',
      'changedFiles',
      'commits',
      'reviews',
      'comments',
      'statusCheckRollup',
    ].join(',');

    const [viewRaw, diffRaw, inlineCommentsRaw] = await Promise.all([
      this.runGh(['pr', 'view', String(prNumber), '--repo', repo, '--json', fields]),
      this.runGh(['pr', 'diff', String(prNumber), '--repo', repo]).catch(() => ''),
      this.runGh(['api', `repos/${repo}/pulls/${prNumber}/comments?per_page=40`]).catch(() => '[]'),
    ]);

    const view = JSON.parse(viewRaw) as Record<string, any>;
    const inlineArr = JSON.parse(inlineCommentsRaw || '[]') as Array<Record<string, any>>;

    const reviewComments: PrReviewCommentSummary[] = [];

    for (const r of Array.isArray(view.reviews) ? view.reviews : []) {
      const body = String(r?.body ?? '').trim();
      if (!body) continue;
      reviewComments.push({
        author: r?.author?.login ?? 'unknown',
        body,
        createdAt: r?.submittedAt,
      });
    }

    for (const c of Array.isArray(view.comments) ? view.comments : []) {
      const body = String(c?.body ?? '').trim();
      if (!body) continue;
      reviewComments.push({
        author: c?.author?.login ?? 'unknown',
        body,
        createdAt: c?.createdAt,
      });
    }

    for (const ic of Array.isArray(inlineArr) ? inlineArr : []) {
      const body = String(ic?.body ?? '').trim();
      if (!body) continue;
      reviewComments.push({
        author: ic?.user?.login ?? 'unknown',
        path: ic?.path,
        line: ic?.line ?? ic?.original_line ?? null,
        body,
        createdAt: ic?.created_at,
      });
    }

    const rollup = Array.isArray(view.statusCheckRollup) ? view.statusCheckRollup : [];
    const checksSummary =
      rollup.length === 0
        ? '无 CI 检查记录'
        : rollup
            .slice(0, 15)
            .map((item: Record<string, any>) => {
              const name = item.name || item.context || 'check';
              const state = item.conclusion || item.status || item.state || 'PENDING';
              return `${name}: ${state}`;
            })
            .join(', ');

    const commits = (Array.isArray(view.commits) ? view.commits : []).map(
      (c: Record<string, any>) => ({
        oid: String(c.oid ?? ''),
        messageHeadline: String(c.messageHeadline ?? ''),
      })
    );

    return {
      repo,
      number: Number(view.number ?? prNumber),
      title: String(view.title ?? ''),
      state: String(view.state ?? 'OPEN').toUpperCase(),
      url: String(view.url ?? `https://github.com/${repo}/pull/${prNumber}`),
      author: String(view.author?.login ?? 'unknown'),
      baseRefName: String(view.baseRefName ?? 'main'),
      headRefName: String(view.headRefName ?? ''),
      headRefOid: String(view.headRefOid ?? ''),
      body: String(view.body ?? ''),
      additions: Number(view.additions ?? 0),
      deletions: Number(view.deletions ?? 0),
      changedFiles: Number(view.changedFiles ?? 0),
      checksSummary,
      commits,
      reviewComments: reviewComments.slice(-40),
      diffText: diffRaw,
    };
  }
}
