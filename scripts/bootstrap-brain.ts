import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BrainStore, type BrainFileName } from '../src/brain/store.js';
import { loadConfig, type PeerBotConfig } from '../src/config.js';
import { runStructuredAgentJson } from '../src/agents/structured-llm.js';
import { ensureDir, expandHome, resolveBinary } from '../src/utils/paths.js';

const execFileAsync = promisify(execFile);

export interface HistoricalReviewItem {
  repo: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  reviewState?: string;
  filePath?: string;
  diffHunkSnippet?: string;
  body: string;
  createdAt: string;
}

export interface BootstrapCliArgs {
  repos: string[];
  user?: string;
  limit: number;
  dryRun: boolean;
  outDir?: string;
}

const NOISE_PATTERNS = [
  /^(lgtm|looks good(?: to me)?|\+1|ship it|approved?|merged?|done|fixed|thx|thanks|收到|好的|没问题|已修|修了)[!.\s👍🎉]*$/i,
];

export function isSubstantiveReviewComment(body: string): boolean {
  const cleaned = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 12) return false;
  for (const pat of NOISE_PATTERNS) {
    if (pat.test(cleaned)) return false;
  }
  return true;
}

export function parseBootstrapArgs(argv: string[]): BootstrapCliArgs {
  let repos: string[] = [];
  let user: string | undefined;
  let limit = 60;
  let dryRun = false;
  let outDir: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--repos' && argv[i + 1]) {
      repos = argv[++i]!
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg?.startsWith('--repos=')) {
      repos = arg
        .slice('--repos='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--user' && argv[i + 1]) {
      user = argv[++i]!.trim();
    } else if (arg?.startsWith('--user=')) {
      user = arg.slice('--user='.length).trim();
    } else if (arg === '--limit' && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i]!, 10);
      if (Number.isFinite(parsed) && parsed > 0) limit = Math.min(parsed, 200);
    } else if (arg?.startsWith('--limit=')) {
      const parsed = Number.parseInt(arg.slice('--limit='.length), 10);
      if (Number.isFinite(parsed) && parsed > 0) limit = Math.min(parsed, 200);
    } else if (arg === '--out-dir' && argv[i + 1]) {
      outDir = expandHome(argv[++i]!);
    } else if (arg?.startsWith('--out-dir=')) {
      outDir = expandHome(arg.slice('--out-dir='.length));
    }
  }

  return { repos, user, limit, dryRun, outDir };
}

const REVIEW_SEARCH_GRAPHQL = `
query($searchQuery: String!, $first: Int!, $after: String) {
  search(query: $searchQuery, type: ISSUE, first: $first, after: $after) {
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes {
      ... on PullRequest {
        number
        title
        url
        repository {
          nameWithOwner
        }
        reviews(first: 25) {
          nodes {
            author {
              login
            }
            state
            body
            submittedAt
            comments(first: 25) {
              nodes {
                path
                body
                diffHunk
                createdAt
              }
            }
          }
        }
        comments(first: 20) {
          nodes {
            author {
              login
            }
            body
            createdAt
          }
        }
      }
    }
  }
}
`;

export async function collectHistoricalReviews(params: {
  ghBin: string;
  login: string;
  repos: string[];
  limitPrs: number;
}): Promise<HistoricalReviewItem[]> {
  const repoQualifiers =
    params.repos.length > 0 ? ` ${params.repos.map((r) => `repo:${r}`).join(' ')}` : '';
  const searchQuery = `is:pr reviewed-by:${params.login}${repoQualifiers} sort:updated-desc`;

  const items: HistoricalReviewItem[] = [];
  let remaining = params.limitPrs;
  let after: string | null = null;
  const targetLower = params.login.toLowerCase();

  while (remaining > 0) {
    const pageSize = Math.min(remaining, 35);
    const args = [
      'api',
      'graphql',
      '-f',
      `query=${REVIEW_SEARCH_GRAPHQL}`,
      '-f',
      `searchQuery=${searchQuery}`,
      '-F',
      `first=${pageSize}`,
    ];
    if (after) {
      args.push('-f', `after=${after}`);
    }

    const { stdout } = await execFileAsync(params.ghBin, args, {
      timeout: 60_000,
      maxBuffer: 25 * 1024 * 1024,
    });

    const payload = JSON.parse(stdout) as Record<string, any>;
    const searchConn = payload?.data?.search;
    const nodes: Array<Record<string, any>> = Array.isArray(searchConn?.nodes)
      ? searchConn.nodes
      : [];

    for (const pr of nodes) {
      if (!pr?.number || !pr?.repository?.nameWithOwner) continue;
      const repo = String(pr.repository.nameWithOwner);
      const prNumber = Number(pr.number);
      const prTitle = String(pr.title ?? '');
      const prUrl = String(pr.url ?? '');

      const reviews = Array.isArray(pr.reviews?.nodes) ? pr.reviews.nodes : [];
      for (const rev of reviews) {
        if (String(rev?.author?.login ?? '').toLowerCase() !== targetLower) continue;
        const reviewBody = String(rev.body ?? '').trim();
        if (isSubstantiveReviewComment(reviewBody)) {
          items.push({
            repo,
            prNumber,
            prTitle,
            prUrl,
            reviewState: String(rev.state ?? ''),
            body: reviewBody,
            createdAt: String(rev.submittedAt ?? ''),
          });
        }

        const inlineNodes = Array.isArray(rev?.comments?.nodes) ? rev.comments.nodes : [];
        for (const ic of inlineNodes) {
          const icBody = String(ic?.body ?? '').trim();
          if (!isSubstantiveReviewComment(icBody)) continue;
          const rawHunk = String(ic?.diffHunk ?? '').trim();
          const hunkLines = rawHunk ? rawHunk.split('\n').slice(-6).join('\n') : undefined;
          items.push({
            repo,
            prNumber,
            prTitle,
            prUrl,
            reviewState: String(rev.state ?? ''),
            filePath: ic?.path ? String(ic.path) : undefined,
            diffHunkSnippet: hunkLines,
            body: icBody,
            createdAt: String(ic?.createdAt ?? rev?.submittedAt ?? ''),
          });
        }
      }

      const issueComments = Array.isArray(pr.comments?.nodes) ? pr.comments.nodes : [];
      for (const c of issueComments) {
        if (String(c?.author?.login ?? '').toLowerCase() !== targetLower) continue;
        const cBody = String(c?.body ?? '').trim();
        if (!isSubstantiveReviewComment(cBody)) continue;
        items.push({
          repo,
          prNumber,
          prTitle,
          prUrl,
          body: cBody,
          createdAt: String(c?.createdAt ?? ''),
        });
      }
    }

    remaining -= nodes.length;
    if (!searchConn?.pageInfo?.hasNextPage || !searchConn?.pageInfo?.endCursor || nodes.length === 0) {
      break;
    }
    after = String(searchConn.pageInfo.endCursor);
  }

  return items;
}

export function buildHeuristicBrainDraft(params: {
  login: string;
  items: HistoricalReviewItem[];
  templates: Record<BrainFileName, string>;
}): Record<BrainFileName, string> {
  const repoCounts = new Map<string, number>();
  const redlineBullets: string[] = [];
  const prefBullets: string[] = [];
  const lessonBullets: string[] = [];

  for (const item of params.items) {
    repoCounts.set(item.repo, (repoCounts.get(item.repo) ?? 0) + 1);
    const oneLine = item.body.replace(/\s+/g, ' ').slice(0, 200);
    const citation = `_(${item.repo}#${item.prNumber}${item.filePath ? ` \`${item.filePath}\`` : ''})_`;

    if (
      item.reviewState === 'CHANGES_REQUESTED' ||
      /(must not|never|禁止|严禁|不能|绝对|漏洞|红线|security|leak|breaking)/i.test(oneLine)
    ) {
      if (redlineBullets.length < 15) redlineBullets.push(`- ${oneLine} ${citation}`);
    } else if (/(bug|crash|race|timeout|oom|memory|deadlock|踩坑|死锁|超时|泄漏|回滚|坑)/i.test(oneLine)) {
      if (lessonBullets.length < 15) lessonBullets.push(`- ${oneLine} ${citation}`);
    } else {
      if (prefBullets.length < 20) prefBullets.push(`- ${oneLine} ${citation}`);
    }
  }

  const topRepos = [...repoCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([repo, count]) => `- \`${repo}\`（历史评审样本 ${count} 条）`);

  const soul = [
    params.templates['SOUL.md'].trimEnd(),
    '',
    `## 历史活跃评审仓库画像 (@${params.login})`,
    ...(topRepos.length > 0 ? topRepos : ['- 暂无历史样本，后续随日常沉淀自动丰富']),
    '',
  ].join('\n');

  const redlines = [
    params.templates['REDLINES.md'].trimEnd(),
    ...(redlineBullets.length > 0 ? ['', '### 历史 PR Review 提炼草稿', ...redlineBullets] : []),
    '',
  ].join('\n');

  const prefs = [
    params.templates['PREFS.md'].trimEnd(),
    ...(prefBullets.length > 0 ? ['', '### 历史 PR Review 提炼草稿', ...prefBullets] : []),
    '',
  ].join('\n');

  const lessons = [
    params.templates['LESSONS.md'].trimEnd(),
    ...(lessonBullets.length > 0 ? ['', '### 历史 PR Review 提炼草稿', ...lessonBullets] : []),
    '',
  ].join('\n');

  return {
    'SOUL.md': soul,
    'REDLINES.md': redlines,
    'PREFS.md': prefs,
    'LESSONS.md': lessons,
  };
}

async function clusterReviewsWithAgent(params: {
  config: PeerBotConfig;
  login: string;
  items: HistoricalReviewItem[];
  templates: Record<BrainFileName, string>;
}): Promise<Record<BrainFileName, string> | null> {
  if (params.items.length === 0) return null;

  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['SOUL.md', 'REDLINES.md', 'PREFS.md', 'LESSONS.md'],
    properties: {
      'SOUL.md': { type: 'string' },
      'REDLINES.md': { type: 'string' },
      'PREFS.md': { type: 'string' },
      'LESSONS.md': { type: 'string' },
    },
  };

  const sampleText = params.items
    .slice(0, 120)
    .map((item, idx) => {
      const loc = item.filePath ? ` | file: ${item.filePath}` : '';
      const state = item.reviewState ? ` | review: ${item.reviewState}` : '';
      const hunk = item.diffHunkSnippet ? `\n  diff:\n${item.diffHunkSnippet}` : '';
      return `[#${idx + 1}] ${item.repo}#${item.prNumber} (${item.prTitle})${state}${loc}\n  comment: ${item.body.slice(0, 500)}${hunk}`;
    })
    .join('\n\n');

  const prompt = [
    `你是工程知识提炼专家。下面是开发者 @${params.login} 在 GitHub 历史 PR Review 中留下的真实评审评论样本。`,
    '请对这些评论做语义聚类与去噪提炼，结合给定的四份基础模板，生成初版个人分身知识库（简体中文 Markdown）：',
    '1. `SOUL.md`：保留基础分身角色边界，同时根据样本补充主人的核心维护仓库/技术域画像与沟通风格特点。',
    '2. `REDLINES.md`：保留基础安全与配置部署红线，并将历史评论中明确的一票否决项、架构禁区、安全/一致性硬约束聚类成清晰规则（末尾附上典型来源如 `_(示例: owner/repo#123)_`，并保留 `## 持续沉淀记录` 章节标题供后续追加）。',
    '3. `PREFS.md`：将代码品味、接口设计、抽象克制、测试与可维护性偏好聚类为高信息密度条目（保留 `## 持续沉淀记录` 章节标题）。',
    '4. `LESSONS.md`：将评论中暴露过的具体线上故障隐患、并发/内存/边界踩坑经验提炼成可复用教训（保留 `## 持续沉淀记录` 章节标题）。',
    '注意：绝对不要编造样本和模板之外的虚假事实，绝不输出任何密钥或敏感信息。',
    '',
    '=== 基础模板 ===',
    ...Object.entries(params.templates).map(([k, v]) => `--- ${k} ---\n${v}`),
    '',
    `=== 历史 PR Review 样本 (共 ${Math.min(params.items.length, 120)} 条) ===`,
    sampleText,
  ].join('\n');

  return runStructuredAgentJson<Record<BrainFileName, string>>({
    config: params.config,
    schema,
    prompt,
    timeoutMs: 180_000,
  });
}

async function runCli(): Promise<void> {
  const args = parseBootstrapArgs(process.argv.slice(2));
  const config = loadConfig();

  const ghBin = resolveBinary(undefined, 'gh');
  if (!ghBin) {
    throw new Error('未检测到 `gh` CLI，请先安装并执行 `gh auth login`。');
  }

  let login = args.user || config.owner.githubLogin;
  if (!login) {
    const { stdout } = await execFileAsync(ghBin, ['api', 'user', '--jq', '.login']);
    login = stdout.trim();
  }
  if (!login) {
    throw new Error('无法识别 GitHub 用户名，请通过 `--user <login>` 指定。');
  }

  const reposToScan = args.repos.length > 0 ? args.repos : config.repos.allowedRepos.filter((r) => !r.includes('*'));
  console.log(
    `🔍 正在拉取 @${login} 的历史 GitHub PR Review 评论（limit=${args.limit}${reposToScan.length ? `, repos=${reposToScan.join(',')}` : ', 全账号检索'}）...`
  );

  const templatesDir = path.join(config.paths.templatesDir, 'brain');
  const brainStore = new BrainStore(config.paths.brainDir, templatesDir);
  brainStore.ensureInitialized();

  const templates = {
    'SOUL.md': fs.readFileSync(path.join(templatesDir, 'SOUL.md'), 'utf8'),
    'REDLINES.md': fs.readFileSync(path.join(templatesDir, 'REDLINES.md'), 'utf8'),
    'PREFS.md': fs.readFileSync(path.join(templatesDir, 'PREFS.md'), 'utf8'),
    'LESSONS.md': fs.readFileSync(path.join(templatesDir, 'LESSONS.md'), 'utf8'),
  };

  const items = await collectHistoricalReviews({
    ghBin,
    login,
    repos: reposToScan,
    limitPrs: args.limit,
  });

  console.log(`📦 共提取到 ${items.length} 条有效实质性评审评论，正在聚类生成初版 brain/*.md...`);

  const clustered =
    (await clusterReviewsWithAgent({
      config,
      login,
      items,
      templates,
    })) ??
    buildHeuristicBrainDraft({
      login,
      items,
      templates,
    });

  if (args.dryRun || args.outDir) {
    const previewDir = args.outDir ?? path.join(config.paths.dataDir, 'brain-draft');
    ensureDir(previewDir);
    for (const [name, content] of Object.entries(clustered)) {
      fs.writeFileSync(path.join(previewDir, name), `${content.trimEnd()}\n`, 'utf8');
    }
    console.log(`✅ 预览草稿已生成至: ${previewDir}`);
    return;
  }

  const commitSha = brainStore.overwriteAllFromBootstrap(
    clustered,
    `feat(brain): bootstrap from ${items.length} historical PR review comments (@${login})`
  );
  console.log(
    `✅ 初版 brain/*.md 已写入并提交至本地 Git 仓库: ${config.paths.brainDir} (${commitSha ? commitSha.slice(0, 7) : '无变更'})`
  );
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]).endsWith('bootstrap-brain.ts');
if (isDirectRun) {
  runCli().catch((err) => {
    console.error('❌ brain:bootstrap 失败:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
