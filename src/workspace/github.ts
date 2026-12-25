import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveBinary } from '../utils/paths.js';
import { isPeerBotReviewCommentBody, type PreparedGitHubInlineComment } from './github-review.js';

const execFileAsync = promisify(execFile);

export interface ParsedPrLink {
  url: string;
  owner: string;
  repo: string;
  fullRepo: string;
  prNumber: number;
}

export interface ParsedIssueLink {
  url: string;
  owner: string;
  repo: string;
  fullRepo: string;
  issueNumber: number;
}

export interface IssueCommentSummary {
  author: string;
  body: string;
  createdAt?: string;
}

export interface IssueMetadata {
  repo: string;
  number: number;
  title: string;
  state: 'OPEN' | 'CLOSED' | string;
  url: string;
  author: string;
  assignees: string[];
  labels: string[];
  body: string;
  comments: IssueCommentSummary[];
  updatedAt: string;
}

export interface RepoIssueSummary {
  repo: string;
  number: number;
  title: string;
  state: string;
  url: string;
  assignees: string[];
  labels: string[];
  updatedAt: string;
}

export interface RepoPrSummary {
  repo: string;
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  url: string;
  author: string;
  headRefName: string;
  baseRefName: string;
  reviewDecision: string | null;
  checksSummary: string;
  updatedAt: string;
  mergedAt: string | null;
}

export interface OwnerOpenPrSummary {
  repo: string;
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  updatedAt: string;
  reviewDecision?: string | null;
  checksState?: string | null;
}

export interface OwnerRecentMergedPrSummary {
  repo: string;
  number: number;
  title: string;
  url: string;
  mergedAt: string;
}

export interface OwnerAssignedIssueSummary {
  repo: string;
  number: number;
  title: string;
  url: string;
  labels: string[];
  updatedAt: string;
}

export interface PrReviewCommentSummary {
  author: string;
  path?: string;
  line?: number | null;
  body: string;
  createdAt?: string;
}

export interface PrReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  diffSide: 'RIGHT' | 'LEFT';
  isPeerBot: boolean;
  firstCommentAuthor: string;
  firstCommentBody: string;
  firstCommentUrl?: string;
  commentsCount: number;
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
  reviewThreads?: PrReviewThread[];
  diffText: string;
}

export interface SubmitPullRequestReviewResult {
  reviewId: number | null;
  htmlUrl: string | null;
  event: 'COMMENT' | 'REQUEST_CHANGES';
  downgradedFromRequestChanges: boolean;
  postedInlineCount: number;
  demotedToBodyCount: number;
}

export interface PrLiveState {
  state: 'OPEN' | 'CLOSED' | 'MERGED' | string;
  title: string;
  url: string;
}

const PR_URL_REGEX =
  /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/[^\s)>]*)?/gi;

const ISSUE_URL_REGEX =
  /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#][^\s)>]*)?/gi;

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

export function extractGitHubIssueLinks(text: string): ParsedIssueLink[] {
  const results: ParsedIssueLink[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(ISSUE_URL_REGEX)) {
    const owner = match[1];
    const repo = match[2];
    const numStr = match[3];
    if (!owner || !repo || !numStr) continue;
    const issueNumber = Number.parseInt(numStr, 10);
    if (!Number.isFinite(issueNumber) || issueNumber <= 0) continue;
    const fullRepo = `${owner}/${repo}`;
    const key = `${fullRepo.toLowerCase()}#${issueNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      url: `https://github.com/${fullRepo}/issues/${issueNumber}`,
      owner,
      repo,
      fullRepo,
      issueNumber,
    });
  }
  return results;
}

/**
 * Extracts explicit `#123` references from colleague messages (ignoring URLs).
 */
export function extractHashNumberReferences(text: string): number[] {
  const cleaned = text.replace(/https?:\/\/\S+/gi, ' ');
  const seen = new Set<number>();
  const numbers: number[] = [];
  for (const match of cleaned.matchAll(/(?:^|[\s(（【,:，、])#(\d{1,6})\b/g)) {
    const n = Number.parseInt(match[1] ?? '', 10);
    if (Number.isFinite(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      numbers.push(n);
    }
  }
  return numbers;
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

  private async runGhWithStdin(
    args: string[],
    stdinText: string,
    timeoutMs = 45_000
  ): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(this.ghBin, args, {
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGTERM');
        reject(new Error(`gh ${args.slice(0, 2).join(' ')} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve(stdout);
        } else {
          reject(
            new Error(
              `gh exited with code ${code}: ${(stderr || stdout).trim().slice(0, 1200)}`
            )
          );
        }
      });

      child.stdin.end(stdinText, 'utf8');
    });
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

  async listOwnerOpenPrsDetailed(authorLogin?: string, limit = 15): Promise<OwnerOpenPrSummary[]> {
    const author = authorLogin?.trim() || '@me';
    const searchQuery = `is:pr is:open author:${author} sort:updated-desc`;
    const gql = `
      query($q: String!, $limit: Int!) {
        search(query: $q, type: ISSUE, first: $limit) {
          nodes {
            ... on PullRequest {
              number
              title
              url
              isDraft
              updatedAt
              reviewDecision
              repository { nameWithOwner }
              commits(last: 1) {
                nodes {
                  commit {
                    statusCheckRollup {
                      state
                    }
                  }
                }
              }
            }
          }
        }
      }
    `;
    try {
      const raw = await this.runGh(
        [
          'api',
          'graphql',
          '-f',
          `query=${gql}`,
          '-f',
          `q=${searchQuery}`,
          '-F',
          `limit=${Math.min(Math.max(1, limit), 30)}`,
        ],
        20_000
      );
      const parsed = JSON.parse(raw || '{}') as Record<string, any>;
      const nodes = Array.isArray(parsed?.data?.search?.nodes) ? parsed.data.search.nodes : [];
      const items: OwnerOpenPrSummary[] = [];
      for (const node of nodes) {
        const repoName = String(node?.repository?.nameWithOwner ?? '').trim();
        const num = Number(node?.number);
        const title = String(node?.title ?? '').trim();
        if (!repoName || !Number.isFinite(num) || !title) continue;
        const lastCommit = Array.isArray(node?.commits?.nodes) ? node.commits.nodes[0] : null;
        const checksState = lastCommit?.commit?.statusCheckRollup?.state
          ? String(lastCommit.commit.statusCheckRollup.state).toUpperCase()
          : null;
        items.push({
          repo: repoName,
          number: num,
          title,
          url: String(node?.url ?? `https://github.com/${repoName}/pull/${num}`),
          isDraft: Boolean(node?.isDraft),
          updatedAt: String(node?.updatedAt ?? ''),
          reviewDecision: node?.reviewDecision ? String(node.reviewDecision).toUpperCase() : null,
          checksState,
        });
      }
      return items;
    } catch {
      return this.listOwnerOpenPrs(authorLogin, limit);
    }
  }

  async listOwnerRecentMergedPrs(
    authorLogin?: string,
    limit = 10,
    lookbackHours = 72
  ): Promise<OwnerRecentMergedPrSummary[]> {
    const author = authorLogin?.trim() || '@me';
    const sinceIso = new Date(Date.now() - Math.max(1, lookbackHours) * 3_600_000)
      .toISOString()
      .slice(0, 10);
    const searchQuery = `is:pr is:merged author:${author} merged:>=${sinceIso} sort:updated-desc`;
    const gql = `
      query($q: String!, $limit: Int!) {
        search(query: $q, type: ISSUE, first: $limit) {
          nodes {
            ... on PullRequest {
              number
              title
              url
              mergedAt
              repository { nameWithOwner }
            }
          }
        }
      }
    `;
    const raw = await this.runGh(
      [
        'api',
        'graphql',
        '-f',
        `query=${gql}`,
        '-f',
        `q=${searchQuery}`,
        '-F',
        `limit=${Math.min(Math.max(1, limit), 25)}`,
      ],
      20_000
    );
    const parsed = JSON.parse(raw || '{}') as Record<string, any>;
    const nodes = Array.isArray(parsed?.data?.search?.nodes) ? parsed.data.search.nodes : [];
    const items: OwnerRecentMergedPrSummary[] = [];
    for (const node of nodes) {
      const repoName = String(node?.repository?.nameWithOwner ?? '').trim();
      const num = Number(node?.number);
      const title = String(node?.title ?? '').trim();
      if (!repoName || !Number.isFinite(num) || !title) continue;
      items.push({
        repo: repoName,
        number: num,
        title,
        url: String(node?.url ?? `https://github.com/${repoName}/pull/${num}`),
        mergedAt: String(node?.mergedAt ?? ''),
      });
    }
    return items;
  }

  async listOwnerAssignedIssues(
    assigneeLogin?: string,
    limit = 12
  ): Promise<OwnerAssignedIssueSummary[]> {
    const assignee = assigneeLogin?.trim() || '@me';
    const raw = await this.runGh(
      [
        'search',
        'issues',
        '--assignee',
        assignee,
        '--state',
        'open',
        '--sort',
        'updated',
        '--order',
        'desc',
        '--limit',
        String(Math.min(Math.max(1, limit), 25)),
        '--json',
        'repository,number,title,url,updatedAt,labels',
      ],
      20_000
    );
    const parsed = JSON.parse(raw || '[]') as Array<Record<string, any>>;
    if (!Array.isArray(parsed)) return [];
    const items: OwnerAssignedIssueSummary[] = [];
    for (const row of parsed) {
      const repoName = String(row?.repository?.nameWithOwner ?? '').trim();
      const num = Number(row?.number);
      const title = String(row?.title ?? '').trim();
      if (!repoName || !Number.isFinite(num) || !title) continue;
      const labels = Array.isArray(row?.labels)
        ? row.labels.map((l: Record<string, any>) => String(l?.name ?? '')).filter(Boolean)
        : [];
      items.push({
        repo: repoName,
        number: num,
        title,
        url: String(row?.url ?? `https://github.com/${repoName}/issues/${num}`),
        labels,
        updatedAt: String(row?.updatedAt ?? ''),
      });
    }
    return items;
  }

  async fetchIssueDetails(repo: string, issueNumber: number): Promise<IssueMetadata> {
    const raw = await this.runGh(
      [
        'issue',
        'view',
        String(issueNumber),
        '--repo',
        repo,
        '--json',
        'number,title,state,url,author,assignees,labels,body,comments,updatedAt',
      ],
      25_000
    );
    const view = JSON.parse(raw || '{}') as Record<string, any>;
    const assignees = Array.isArray(view.assignees)
      ? view.assignees.map((a: Record<string, any>) => String(a?.login ?? '')).filter(Boolean)
      : [];
    const labels = Array.isArray(view.labels)
      ? view.labels.map((l: Record<string, any>) => String(l?.name ?? '')).filter(Boolean)
      : [];
    const comments: IssueCommentSummary[] = (Array.isArray(view.comments) ? view.comments : [])
      .slice(-20)
      .map((c: Record<string, any>) => ({
        author: String(c?.author?.login ?? 'unknown'),
        body: String(c?.body ?? '').trim().slice(0, 1200),
        createdAt: c?.createdAt ? String(c.createdAt) : undefined,
      }))
      .filter((c) => c.body.length > 0);

    return {
      repo,
      number: Number(view.number ?? issueNumber),
      title: String(view.title ?? ''),
      state: String(view.state ?? 'OPEN').toUpperCase(),
      url: String(view.url ?? `https://github.com/${repo}/issues/${issueNumber}`),
      author: String(view.author?.login ?? 'unknown'),
      assignees,
      labels,
      body: String(view.body ?? '').slice(0, 8000),
      comments,
      updatedAt: String(view.updatedAt ?? ''),
    };
  }

  async listRepoIssues(
    repo: string,
    opts?: { state?: 'open' | 'closed' | 'all'; search?: string; assignee?: string; limit?: number }
  ): Promise<RepoIssueSummary[]> {
    const state = opts?.state ?? 'all';
    const limit = Math.min(Math.max(1, opts?.limit ?? 20), 50);
    const args = [
      'issue',
      'list',
      '--repo',
      repo,
      '--state',
      state,
      '--limit',
      String(limit),
      '--json',
      'number,title,state,url,assignees,labels,updatedAt',
    ];
    if (opts?.search?.trim()) {
      args.push('--search', opts.search.trim());
    }
    if (opts?.assignee?.trim()) {
      args.push('--assignee', opts.assignee.trim());
    }
    const raw = await this.runGh(args, 25_000);
    const parsed = JSON.parse(raw || '[]') as Array<Record<string, any>>;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((row) => ({
      repo,
      number: Number(row.number),
      title: String(row.title ?? ''),
      state: String(row.state ?? 'OPEN').toUpperCase(),
      url: String(row.url ?? `https://github.com/${repo}/issues/${row.number}`),
      assignees: Array.isArray(row.assignees)
        ? row.assignees.map((a: Record<string, any>) => String(a?.login ?? '')).filter(Boolean)
        : [],
      labels: Array.isArray(row.labels)
        ? row.labels.map((l: Record<string, any>) => String(l?.name ?? '')).filter(Boolean)
        : [],
      updatedAt: String(row.updatedAt ?? ''),
    }));
  }

  async listRepoPrs(
    repo: string,
    opts?: {
      state?: 'open' | 'closed' | 'merged' | 'all';
      search?: string;
      author?: string;
      limit?: number;
    }
  ): Promise<RepoPrSummary[]> {
    const state = opts?.state ?? 'all';
    const limit = Math.min(Math.max(1, opts?.limit ?? 20), 50);
    const args = [
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      state,
      '--limit',
      String(limit),
      '--json',
      'number,title,state,isDraft,url,author,headRefName,baseRefName,reviewDecision,statusCheckRollup,updatedAt,mergedAt',
    ];
    if (opts?.search?.trim()) {
      args.push('--search', opts.search.trim());
    }
    if (opts?.author?.trim()) {
      args.push('--author', opts.author.trim());
    }
    const raw = await this.runGh(args, 25_000);
    const parsed = JSON.parse(raw || '[]') as Array<Record<string, any>>;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((row) => {
      const rollup = Array.isArray(row.statusCheckRollup) ? row.statusCheckRollup : [];
      const checksSummary =
        rollup.length === 0
          ? '无 CI 记录'
          : rollup
              .slice(0, 10)
              .map((item: Record<string, any>) => {
                const name = item.name || item.context || 'check';
                const st = item.conclusion || item.status || item.state || 'PENDING';
                return `${name}: ${st}`;
              })
              .join(', ');
      return {
        repo,
        number: Number(row.number),
        title: String(row.title ?? ''),
        state: String(row.state ?? 'OPEN').toUpperCase(),
        isDraft: Boolean(row.isDraft),
        url: String(row.url ?? `https://github.com/${repo}/pull/${row.number}`),
        author: String(row.author?.login ?? 'unknown'),
        headRefName: String(row.headRefName ?? ''),
        baseRefName: String(row.baseRefName ?? 'main'),
        reviewDecision: row.reviewDecision ? String(row.reviewDecision).toUpperCase() : null,
        checksSummary,
        updatedAt: String(row.updatedAt ?? ''),
        mergedAt: row.mergedAt ? String(row.mergedAt) : null,
      };
    });
  }

  async fetchPrSummary(repo: string, prNumber: number): Promise<Record<string, unknown>> {
    const fields = [
      'number',
      'title',
      'state',
      'isDraft',
      'url',
      'author',
      'baseRefName',
      'headRefName',
      'headRefOid',
      'reviewDecision',
      'body',
      'additions',
      'deletions',
      'changedFiles',
      'commits',
      'reviews',
      'comments',
      'statusCheckRollup',
      'mergedAt',
      'updatedAt',
    ].join(',');
    const raw = await this.runGh(['pr', 'view', String(prNumber), '--repo', repo, '--json', fields], 25_000);
    const view = JSON.parse(raw || '{}') as Record<string, any>;
    const rollup = Array.isArray(view.statusCheckRollup) ? view.statusCheckRollup : [];
    const checksSummary =
      rollup.length === 0
        ? '无 CI 检查记录'
        : rollup
            .slice(0, 15)
            .map((item: Record<string, any>) => {
              const name = item.name || item.context || 'check';
              const st = item.conclusion || item.status || item.state || 'PENDING';
              return `${name}: ${st}`;
            })
            .join(', ');
    return {
      repo,
      number: Number(view.number ?? prNumber),
      title: String(view.title ?? ''),
      state: String(view.state ?? 'OPEN').toUpperCase(),
      isDraft: Boolean(view.isDraft),
      url: String(view.url ?? `https://github.com/${repo}/pull/${prNumber}`),
      author: String(view.author?.login ?? 'unknown'),
      baseRefName: String(view.baseRefName ?? 'main'),
      headRefName: String(view.headRefName ?? ''),
      headRefOid: String(view.headRefOid ?? ''),
      reviewDecision: view.reviewDecision ? String(view.reviewDecision).toUpperCase() : null,
      additions: Number(view.additions ?? 0),
      deletions: Number(view.deletions ?? 0),
      changedFiles: Number(view.changedFiles ?? 0),
      checksSummary,
      mergedAt: view.mergedAt ? String(view.mergedAt) : null,
      updatedAt: String(view.updatedAt ?? ''),
      body: String(view.body ?? '').slice(0, 6000),
      commits: (Array.isArray(view.commits) ? view.commits : []).slice(-20).map((c: Record<string, any>) => ({
        oid: String(c?.oid ?? '').slice(0, 10),
        messageHeadline: String(c?.messageHeadline ?? ''),
      })),
      reviews: (Array.isArray(view.reviews) ? view.reviews : []).slice(-15).map((r: Record<string, any>) => ({
        author: String(r?.author?.login ?? 'unknown'),
        state: String(r?.state ?? ''),
        body: String(r?.body ?? '').trim().slice(0, 600),
        submittedAt: r?.submittedAt ? String(r.submittedAt) : undefined,
      })),
      comments: (Array.isArray(view.comments) ? view.comments : []).slice(-15).map((c: Record<string, any>) => ({
        author: String(c?.author?.login ?? 'unknown'),
        body: String(c?.body ?? '').trim().slice(0, 600),
        createdAt: c?.createdAt ? String(c.createdAt) : undefined,
      })),
    };
  }

  async fetchPrDiff(repo: string, prNumber: number, maxChars = 40_000): Promise<string> {
    const diff = await this.runGh(['pr', 'diff', String(prNumber), '--repo', repo], 30_000);
    if (diff.length <= maxChars) return diff;
    return `${diff.slice(0, maxChars)}\n\n... [diff truncated at ${maxChars} chars] ...`;
  }

  /**
   * Host-only write operation: assigns an issue to the owner after explicit owner confirmation
   * via Feishu card action. Never exposed to the guest sandbox.
   */
  async assignIssueToUser(
    repo: string,
    issueNumber: number,
    assigneeLogin?: string
  ): Promise<{ repo: string; number: number; assignee: string; url: string }> {
    const targetAssignee = assigneeLogin?.trim() || '@me';
    await this.runGh(
      ['issue', 'edit', String(issueNumber), '--repo', repo, '--add-assignee', targetAssignee],
      25_000
    );
    return {
      repo,
      number: issueNumber,
      assignee: targetAssignee,
      url: `https://github.com/${repo}/issues/${issueNumber}`,
    };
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

    const [viewRaw, diffRaw, inlineCommentsRaw, reviewThreads] = await Promise.all([
      this.runGh(['pr', 'view', String(prNumber), '--repo', repo, '--json', fields]),
      this.runGh(['pr', 'diff', String(prNumber), '--repo', repo]).catch(() => ''),
      this.runGh(['api', `repos/${repo}/pulls/${prNumber}/comments?per_page=40`]).catch(() => '[]'),
      this.fetchReviewThreads(repo, prNumber).catch(() => [] as PrReviewThread[]),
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
      reviewThreads,
      diffText: diffRaw,
    };
  }

  async fetchReviewThreads(repo: string, prNumber: number): Promise<PrReviewThread[]> {
    const [owner, name] = repo.split('/');
    if (!owner || !name) return [];

    const query = `
      query($owner: String!, $name: String!, $number: Int!, $after: String) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) {
            reviewThreads(first: 100, after: $after) {
              pageInfo {
                hasNextPage
                endCursor
              }
              nodes {
                id
                isResolved
                isOutdated
                path
                line
                originalLine
                diffSide
                comments(first: 20) {
                  totalCount
                  nodes {
                    author { login }
                    body
                    url
                  }
                }
              }
            }
          }
        }
      }
    `;

    const threads: PrReviewThread[] = [];
    let after: string | null = null;

    for (let page = 0; page < 3; page++) {
      const args = [
        'api',
        'graphql',
        '-f',
        `query=${query}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-F',
        `number=${prNumber}`,
      ];
      if (after) {
        args.push('-f', `after=${after}`);
      }
      const raw = await this.runGh(args, 30_000);
      const parsed = JSON.parse(raw || '{}') as Record<string, any>;
      const conn = parsed?.data?.repository?.pullRequest?.reviewThreads;
      const nodes = Array.isArray(conn?.nodes) ? conn.nodes : [];

      for (const node of nodes) {
        if (!node?.id) continue;
        const commentNodes = Array.isArray(node?.comments?.nodes) ? node.comments.nodes : [];
        const firstComment = commentNodes[0] ?? {};
        const firstBody = String(firstComment?.body ?? '').trim();
        const rawSide = String(node?.diffSide ?? 'RIGHT').toUpperCase();
        threads.push({
          id: String(node.id),
          isResolved: Boolean(node.isResolved),
          isOutdated: Boolean(node.isOutdated),
          path: String(node.path ?? ''),
          line: typeof node.line === 'number' ? node.line : null,
          originalLine: typeof node.originalLine === 'number' ? node.originalLine : null,
          diffSide: rawSide === 'LEFT' ? 'LEFT' : 'RIGHT',
          isPeerBot: isPeerBotReviewCommentBody(firstBody),
          firstCommentAuthor: String(firstComment?.author?.login ?? 'unknown'),
          firstCommentBody: firstBody,
          firstCommentUrl: firstComment?.url ? String(firstComment.url) : undefined,
          commentsCount: Number(node?.comments?.totalCount ?? commentNodes.length),
        });
      }

      if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) {
        break;
      }
      after = String(conn.pageInfo.endCursor);
    }

    return threads;
  }

  async replyToReviewThread(threadId: string, body: string): Promise<void> {
    const mutation = `
      mutation($threadId: ID!, $body: String!) {
        addPullRequestReviewThreadReply(input: {
          pullRequestReviewThreadId: $threadId,
          body: $body
        }) {
          comment { id }
        }
      }
    `;
    await this.runGh(
      [
        'api',
        'graphql',
        '-f',
        `query=${mutation}`,
        '-f',
        `threadId=${threadId}`,
        '-f',
        `body=${body}`,
      ],
      30_000
    );
  }

  async resolveReviewThread(threadId: string): Promise<void> {
    const mutation = `
      mutation($threadId: ID!) {
        resolveReviewThread(input: { threadId: $threadId }) {
          thread {
            id
            isResolved
          }
        }
      }
    `;
    await this.runGh(
      [
        'api',
        'graphql',
        '-f',
        `query=${mutation}`,
        '-f',
        `threadId=${threadId}`,
      ],
      30_000
    );
  }

  async submitPullRequestReview(params: {
    repo: string;
    prNumber: number;
    commitId: string;
    event: 'COMMENT' | 'REQUEST_CHANGES';
    body: string;
    comments: PreparedGitHubInlineComment[];
  }): Promise<SubmitPullRequestReviewResult> {
    const endpoint = `repos/${params.repo}/pulls/${params.prNumber}/reviews`;

    const buildApiComments = (includeMultiLine: boolean) =>
      params.comments.map((c) => {
        const entry: Record<string, unknown> = {
          path: c.path,
          line: c.line,
          side: c.side,
          body: c.body,
        };
        if (includeMultiLine && c.startLine !== undefined && c.startLine < c.line) {
          entry.start_line = c.startLine;
          entry.start_side = c.side;
        }
        return entry;
      });

    const postReview = async (opts: {
      event: 'COMMENT' | 'REQUEST_CHANGES';
      body: string;
      comments: Array<Record<string, unknown>>;
    }): Promise<{ id: number | null; html_url: string | null }> => {
      const payload: Record<string, unknown> = {
        commit_id: params.commitId,
        event: opts.event,
        body: opts.body,
      };
      if (opts.comments.length > 0) {
        payload.comments = opts.comments;
      }
      const raw = await this.runGhWithStdin(
        ['api', endpoint, '--method', 'POST', '--input', '-'],
        JSON.stringify(payload),
        45_000
      );
      const parsed = JSON.parse(raw || '{}') as { id?: number; html_url?: string };
      return {
        id: typeof parsed.id === 'number' ? parsed.id : null,
        html_url: typeof parsed.html_url === 'string' ? parsed.html_url : null,
      };
    };

    let currentEvent: 'COMMENT' | 'REQUEST_CHANGES' = params.event;
    let downgraded = false;

    const trySubmitWithInline = async (includeMultiLine: boolean) => {
      const apiComments = buildApiComments(includeMultiLine);
      try {
        const res = await postReview({
          event: currentEvent,
          body: params.body,
          comments: apiComments,
        });
        return {
          reviewId: res.id,
          htmlUrl: res.html_url,
          event: currentEvent,
          downgradedFromRequestChanges: downgraded,
          postedInlineCount: apiComments.length,
          demotedToBodyCount: 0,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // GitHub forbids REQUEST_CHANGES on PRs authored by the same token owner -> fallback to COMMENT
        if (
          currentEvent === 'REQUEST_CHANGES' &&
          /(own pull request|can not request changes|cannot request changes|review your own)/i.test(
            msg
          )
        ) {
          currentEvent = 'COMMENT';
          downgraded = true;
          const res = await postReview({
            event: 'COMMENT',
            body: params.body,
            comments: apiComments,
          });
          return {
            reviewId: res.id,
            htmlUrl: res.html_url,
            event: 'COMMENT' as const,
            downgradedFromRequestChanges: true,
            postedInlineCount: apiComments.length,
            demotedToBodyCount: 0,
          };
        }
        throw err;
      }
    };

    try {
      return await trySubmitWithInline(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isLineError =
        params.comments.length > 0 &&
        /(422|line could not be resolved|start_line|pull_request_review_thread|unprocessable)/i.test(
          msg
        );
      if (!isLineError) {
        throw err;
      }

      // Retry 1: drop start_line / start_side in case multi-line span caused 422
      if (params.comments.some((c) => c.startLine !== undefined)) {
        try {
          return await trySubmitWithInline(false);
        } catch {
          // continue to fallback
        }
      }

      // Retry 2: demote inline comments into the review summary body so feedback is never lost
      const fallbackBlock = params.comments
        .map((c) => `- \`${c.path}:${c.line}\`\n\n  ${c.body.replace(/\r?\n/g, '\n  ')}`)
        .join('\n\n');
      const mergedBody = `${params.body}\n\n#### 评审明细（Inline 行锚定回退至总评）\n\n${fallbackBlock}`;

      try {
        const res = await postReview({
          event: currentEvent,
          body: mergedBody,
          comments: [],
        });
        return {
          reviewId: res.id,
          htmlUrl: res.html_url,
          event: currentEvent,
          downgradedFromRequestChanges: downgraded,
          postedInlineCount: 0,
          demotedToBodyCount: params.comments.length,
        };
      } catch (err2) {
        const msg2 = err2 instanceof Error ? err2.message : String(err2);
        if (
          currentEvent === 'REQUEST_CHANGES' &&
          /(own pull request|can not request changes|cannot request changes|review your own)/i.test(
            msg2
          )
        ) {
          const res = await postReview({
            event: 'COMMENT',
            body: mergedBody,
            comments: [],
          });
          return {
            reviewId: res.id,
            htmlUrl: res.html_url,
            event: 'COMMENT',
            downgradedFromRequestChanges: true,
            postedInlineCount: 0,
            demotedToBodyCount: params.comments.length,
          };
        }
        throw err2;
      }
    }
  }
}
