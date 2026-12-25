import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { isRepoAllowed, type PeerBotConfig } from '../config.js';
import type { GitHubHostClient } from './github.js';
import { logger } from '../utils/logger.js';

export interface GitHubProxyConnectionInfo {
  url: string;
  token: string;
}

export type GitHubReadOnlyClient = Pick<
  GitHubHostClient,
  'fetchIssueDetails' | 'listRepoIssues' | 'listRepoPrs' | 'fetchPrSummary' | 'fetchPrDiff'
>;

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function parsePositiveInt(raw: string | null, fallback?: number): number | null {
  if (raw === null || raw.trim() === '') return fallback ?? null;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function parseIssueState(raw: string | null): 'open' | 'closed' | 'all' {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'open' || v === 'closed' || v === 'all') return v;
  return 'all';
}

function parsePrState(raw: string | null): 'open' | 'closed' | 'merged' | 'all' {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'open' || v === 'closed' || v === 'merged' || v === 'all') return v;
  return 'all';
}

/**
 * Host-side loopback read-only GitHub query proxy for guest sandbox subprocesses.
 *
 * Security invariants:
 * - Binds strictly to 127.0.0.1 on an ephemeral port with a per-process 256-bit Bearer token.
 * - Accepts ONLY HTTP GET requests; zero write endpoints exist.
 * - Enforces `isRepoAllowed(config, repo)` on every request so sandboxed agents can never
 *   read issues/PRs from non-whitelisted private repositories.
 * - `GH_TOKEN` never leaves the host process.
 */
export class GitHubReadOnlyProxyServer {
  private readonly token = crypto.randomBytes(32).toString('hex');
  private server: http.Server | null = null;
  private url: string | null = null;

  constructor(
    private readonly config: PeerBotConfig,
    private readonly github: GitHubReadOnlyClient
  ) {}

  getConnectionInfo(): GitHubProxyConnectionInfo | null {
    if (!this.url) return null;
    return { url: this.url, token: this.token };
  }

  async start(): Promise<GitHubProxyConnectionInfo> {
    if (this.server && this.url) {
      return { url: this.url, token: this.token };
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`GitHub RO proxy error: ${msg}`);
        if (!res.headersSent) {
          sendJson(res, 502, { error: msg.slice(0, 400) });
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr.port !== 'number') {
      server.close();
      throw new Error('Failed to resolve GitHub RO proxy bound port');
    }

    this.server = server;
    this.url = `http://127.0.0.1:${addr.port}`;
    return { url: this.url, token: this.token };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.url = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Read-only proxy only supports GET requests.' });
      return;
    }

    const authHeader = String(req.headers.authorization ?? '');
    const prefix = 'Bearer ';
    if (
      !authHeader.startsWith(prefix) ||
      !constantTimeEquals(authHeader.slice(prefix.length).trim(), this.token)
    ) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const params = parsedUrl.searchParams;

    const repo = (params.get('repo') ?? '').trim();
    if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      sendJson(res, 400, { error: 'Missing or invalid repo parameter (expected owner/repo).' });
      return;
    }

    if (!isRepoAllowed(this.config, repo)) {
      sendJson(res, 403, { error: `Repository "${repo}" is not in allowedRepos whitelist.` });
      return;
    }

    if (pathname === '/v1/issue') {
      const number = parsePositiveInt(params.get('number'));
      if (!number) {
        sendJson(res, 400, { error: 'Missing or invalid issue number.' });
        return;
      }
      const data = await this.github.fetchIssueDetails(repo, number);
      sendJson(res, 200, data);
      return;
    }

    if (pathname === '/v1/issues') {
      const state = parseIssueState(params.get('state'));
      const limit = parsePositiveInt(params.get('limit'), 20) ?? 20;
      const search = params.get('search') ?? undefined;
      const assignee = params.get('assignee') ?? undefined;
      const data = await this.github.listRepoIssues(repo, { state, search, assignee, limit });
      sendJson(res, 200, { repo, items: data });
      return;
    }

    if (pathname === '/v1/pr') {
      const number = parsePositiveInt(params.get('number'));
      if (!number) {
        sendJson(res, 400, { error: 'Missing or invalid PR number.' });
        return;
      }
      const data = await this.github.fetchPrSummary(repo, number);
      sendJson(res, 200, data);
      return;
    }

    if (pathname === '/v1/pr/diff') {
      const number = parsePositiveInt(params.get('number'));
      if (!number) {
        sendJson(res, 400, { error: 'Missing or invalid PR number.' });
        return;
      }
      const maxChars = Math.min(parsePositiveInt(params.get('maxChars'), 40_000) ?? 40_000, 80_000);
      const diff = await this.github.fetchPrDiff(repo, number, maxChars);
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(diff);
      return;
    }

    if (pathname === '/v1/prs') {
      const state = parsePrState(params.get('state'));
      const limit = parsePositiveInt(params.get('limit'), 20) ?? 20;
      const search = params.get('search') ?? undefined;
      const author = params.get('author') ?? undefined;
      const data = await this.github.listRepoPrs(repo, { state, search, author, limit });
      sendJson(res, 200, { repo, items: data });
      return;
    }

    sendJson(res, 404, { error: `Unknown read-only endpoint: ${pathname}` });
  }
}

/**
 * Generates the zero-dependency `peer-gh` CLI wrapper placed in `<sandboxHome>/bin/peer-gh`.
 * Allows sandboxed agents to query whitelisted GitHub issues & PRs (read-only) without
 * ever holding a GitHub token.
 */
export function renderPeerGhCliScript(): string {
  return `#!/usr/bin/env node
'use strict';

const proxyUrl = process.env.PEER_BOT_GH_PROXY_URL;
const proxyToken = process.env.PEER_BOT_GH_PROXY_TOKEN;

function usage() {
  console.error([
    'Usage (read-only GitHub query proxy for allowed repos):',
    '  peer-gh issue view <owner/repo> <number>',
    '  peer-gh issue list <owner/repo> [--state open|closed|all] [--search <query>] [--assignee <user>] [--limit <n>]',
    '  peer-gh pr view <owner/repo> <number>',
    '  peer-gh pr diff <owner/repo> <number>',
    '  peer-gh pr list <owner/repo> [--state open|closed|merged|all] [--search <query>] [--author <user>] [--limit <n>]',
  ].join('\\n'));
}

if (!proxyUrl || !proxyToken) {
  console.error('peer-gh is unavailable: host read-only GitHub proxy is not configured.');
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.length < 3 || args.includes('--help') || args.includes('-h')) {
  usage();
  process.exit(args.includes('--help') || args.includes('-h') ? 0 : 1);
}

const [resource, action, repo, ...rest] = args;
const query = new URLSearchParams({ repo });
let endpoint = '';
let expectText = false;

function parseFlags(tokens) {
  const flags = {};
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('--') && i + 1 < tokens.length) {
      flags[t.slice(2)] = tokens[++i];
    }
  }
  return flags;
}

if (resource === 'issue' && action === 'view') {
  const num = String(rest[0] ?? '').replace(/^#/, '');
  if (!/^\\d+$/.test(num)) {
    usage();
    process.exit(1);
  }
  endpoint = '/v1/issue';
  query.set('number', num);
} else if (resource === 'issue' && action === 'list') {
  const flags = parseFlags(rest);
  endpoint = '/v1/issues';
  if (flags.state) query.set('state', flags.state);
  if (flags.search) query.set('search', flags.search);
  if (flags.assignee) query.set('assignee', flags.assignee);
  if (flags.limit) query.set('limit', flags.limit);
} else if (resource === 'pr' && action === 'view') {
  const num = String(rest[0] ?? '').replace(/^#/, '');
  if (!/^\\d+$/.test(num)) {
    usage();
    process.exit(1);
  }
  endpoint = '/v1/pr';
  query.set('number', num);
} else if (resource === 'pr' && action === 'diff') {
  const num = String(rest[0] ?? '').replace(/^#/, '');
  if (!/^\\d+$/.test(num)) {
    usage();
    process.exit(1);
  }
  endpoint = '/v1/pr/diff';
  query.set('number', num);
  expectText = true;
} else if (resource === 'pr' && action === 'list') {
  const flags = parseFlags(rest);
  endpoint = '/v1/prs';
  if (flags.state) query.set('state', flags.state);
  if (flags.search) query.set('search', flags.search);
  if (flags.author) query.set('author', flags.author);
  if (flags.limit) query.set('limit', flags.limit);
} else {
  usage();
  process.exit(1);
}

const targetUrl = \`\${proxyUrl.replace(/\\/$/, '')}\${endpoint}?\${query.toString()}\`;

(async () => {
  try {
    const res = await fetch(targetUrl, {
      method: 'GET',
      headers: {
        Authorization: \`Bearer \${proxyToken}\`,
        Accept: expectText ? 'text/plain' : 'application/json',
      },
    });
    const text = await res.text();
    if (!res.ok) {
      console.error(\`peer-gh error (\${res.status}): \${text}\`);
      process.exit(1);
    }
    if (expectText) {
      process.stdout.write(text);
    } else {
      try {
        const json = JSON.parse(text);
        process.stdout.write(JSON.stringify(json, null, 2) + '\\n');
      } catch {
        process.stdout.write(text + '\\n');
      }
    }
  } catch (err) {
    console.error(\`peer-gh request failed: \${err instanceof Error ? err.message : String(err)}\`);
    process.exit(1);
  }
})();
`;
}
