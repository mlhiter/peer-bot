import type { PrReviewThread } from './github.js';

export type ReviewFindingSeverity = 'blocker' | 'risk' | 'nit' | 'question';

export interface StructuredInlineComment {
  path: string;
  line: number;
  startLine?: number;
  side?: 'RIGHT' | 'LEFT';
  severity: ReviewFindingSeverity;
  title?: string;
  body: string;
}

export interface StructuredResolvedThread {
  threadId: string;
  resolutionNote?: string;
}

export interface StructuredThreadReply {
  threadId: string;
  body: string;
}

export interface StructuredGitHubReviewPayload {
  summary: string;
  hasBlocker?: boolean;
  inlineComments: StructuredInlineComment[];
  resolvedThreads: StructuredResolvedThread[];
  threadReplies: StructuredThreadReply[];
}

export interface PreparedGitHubInlineComment {
  path: string;
  line: number;
  startLine?: number;
  side: 'RIGHT' | 'LEFT';
  severity: ReviewFindingSeverity;
  body: string;
}

export interface PreparedGitHubReviewSync {
  repo: string;
  prNumber: number;
  headSha: string;
  summaryBody: string;
  event: 'COMMENT' | 'REQUEST_CHANGES';
  inlineComments: PreparedGitHubInlineComment[];
  demotedFindingsCount: number;
  resolvedThreads: Array<{
    threadId: string;
    resolutionNote: string;
  }>;
  threadReplies: Array<{
    threadId: string;
    body: string;
  }>;
}

export interface GitHubReviewSyncResult {
  state: 'synced' | 'pending_manual' | 'skipped' | 'failed';
  reviewId?: number | null;
  reviewUrl?: string | null;
  event?: 'COMMENT' | 'REQUEST_CHANGES';
  downgradedFromRequestChanges?: boolean;
  inlineCommentCount: number;
  resolvedThreadCount: number;
  repliedThreadCount: number;
  demotedCount: number;
  message?: string;
}

export const PEER_BOT_COMMENT_MARKER_PREFIX = '<!-- peer-bot:comment';
export const PEER_BOT_REVIEW_MARKER_PREFIX = '<!-- peer-bot:review';
export const REVIEW_JSON_FENCE_TAG = 'peer-bot-github-review';

export function isPeerBotReviewCommentBody(body: string): boolean {
  return body.includes(PEER_BOT_COMMENT_MARKER_PREFIX);
}

interface DiffHunkLines {
  rightLines: Set<number>;
  leftLines: Set<number>;
}

export interface FileDiffLineIndex {
  rightLines: Set<number>;
  leftLines: Set<number>;
  hunks: DiffHunkLines[];
}

export type UnifiedDiffIndex = Map<string, FileDiffLineIndex>;

function unquoteDiffPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

export function normalizeRepoRelativePath(rawPath: string): string {
  let p = rawPath.trim().replace(/\\/g, '/');
  p = p.replace(/^`+|`+$/g, '').trim();
  if (p.startsWith('a/') || p.startsWith('b/')) {
    p = p.slice(2);
  }
  p = p.replace(/^\.\//, '').replace(/^\/+/, '');
  return p;
}

/**
 * Parses a unified diff (e.g., from `gh pr diff`) into per-file valid LEFT/RIGHT line sets
 * and hunk groupings so inline comments never trigger GitHub's 422 "Line could not be resolved".
 */
export function parseUnifiedDiffValidLines(diffText: string): UnifiedDiffIndex {
  const index: UnifiedDiffIndex = new Map();
  if (!diffText || !diffText.trim()) return index;

  let currentFile: string | null = null;
  let currentOldFile: string | null = null;
  let currentHunk: DiffHunkLines | null = null;
  let oldLine = 0;
  let newLine = 0;

  const ensureEntry = (filePath: string): FileDiffLineIndex => {
    const normalized = normalizeRepoRelativePath(filePath);
    let entry = index.get(normalized);
    if (!entry) {
      entry = { rightLines: new Set(), leftLines: new Set(), hunks: [] };
      index.set(normalized, entry);
    }
    return entry;
  };

  const lines = diffText.split(/\r?\n/);
  for (const rawLine of lines) {
    if (rawLine.startsWith('diff --git ')) {
      currentHunk = null;
      currentFile = null;
      currentOldFile = null;
      const match = /^diff --git (?:"([^"]+)"|(\S+)) (?:"([^"]+)"|(\S+))/.exec(rawLine);
      if (match) {
        const aPath = match[1] ?? match[2] ?? '';
        const bPath = match[3] ?? match[4] ?? '';
        currentOldFile = normalizeRepoRelativePath(aPath);
        currentFile = normalizeRepoRelativePath(bPath);
      }
      continue;
    }

    if (rawLine.startsWith('--- ')) {
      const target = unquoteDiffPath(rawLine.slice(4).split('\t')[0] ?? '');
      if (target !== '/dev/null') {
        currentOldFile = normalizeRepoRelativePath(target);
      }
      continue;
    }

    if (rawLine.startsWith('+++ ')) {
      const target = unquoteDiffPath(rawLine.slice(4).split('\t')[0] ?? '');
      if (target === '/dev/null') {
        // Deleted file: anchor comments on the old file path (LEFT side)
        currentFile = currentOldFile;
      } else {
        currentFile = normalizeRepoRelativePath(target);
      }
      continue;
    }

    if (rawLine.startsWith('@@ ')) {
      const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
      if (hunkMatch && currentFile) {
        oldLine = Number.parseInt(hunkMatch[1] ?? '0', 10);
        newLine = Number.parseInt(hunkMatch[2] ?? '0', 10);
        currentHunk = { rightLines: new Set(), leftLines: new Set() };
        ensureEntry(currentFile).hunks.push(currentHunk);
      } else {
        currentHunk = null;
      }
      continue;
    }

    if (!currentFile || !currentHunk) continue;

    if (rawLine.startsWith('\\ No newline at end of file')) {
      continue;
    }

    const prefix = rawLine[0];
    const entry = ensureEntry(currentFile);
    if (prefix === '+') {
      entry.rightLines.add(newLine);
      currentHunk.rightLines.add(newLine);
      newLine++;
    } else if (prefix === '-') {
      entry.leftLines.add(oldLine);
      currentHunk.leftLines.add(oldLine);
      oldLine++;
    } else if (prefix === ' ') {
      entry.leftLines.add(oldLine);
      entry.rightLines.add(newLine);
      currentHunk.leftLines.add(oldLine);
      currentHunk.rightLines.add(newLine);
      oldLine++;
      newLine++;
    }
  }

  return index;
}

export function isDiffLineValid(
  index: UnifiedDiffIndex,
  filePath: string,
  line: number,
  side: 'RIGHT' | 'LEFT'
): boolean {
  if (!Number.isInteger(line) || line <= 0) return false;
  const entry = index.get(normalizeRepoRelativePath(filePath));
  if (!entry) return false;
  return side === 'LEFT' ? entry.leftLines.has(line) : entry.rightLines.has(line);
}

export function isDiffRangeInSameHunk(
  index: UnifiedDiffIndex,
  filePath: string,
  startLine: number,
  endLine: number,
  side: 'RIGHT' | 'LEFT'
): boolean {
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine >= endLine) {
    return false;
  }
  const entry = index.get(normalizeRepoRelativePath(filePath));
  if (!entry) return false;
  return entry.hunks.some((h) => {
    const set = side === 'LEFT' ? h.leftLines : h.rightLines;
    return set.has(startLine) && set.has(endLine);
  });
}

const COMPLETE_FENCE_REGEX = /```peer-bot-github-review(?:\s+json)?\s*\r?\n([\s\S]*?)```/gi;
const TRAILING_OPEN_FENCE_REGEX = /```peer-bot-github-review[\s\S]*$/i;

/**
 * Strips the machine-readable `peer-bot-github-review` fenced JSON block before
 * displaying the markdown in Feishu cards (including incomplete fences during streaming).
 */
export function stripGitHubReviewBlock(
  markdown: string,
  opts?: { streaming?: boolean }
): string {
  let cleaned = markdown.replace(COMPLETE_FENCE_REGEX, '');
  if (opts?.streaming) {
    cleaned = cleaned.replace(TRAILING_OPEN_FENCE_REGEX, '');
  }
  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

function normalizeSeverity(raw: unknown): ReviewFindingSeverity {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (s === 'blocker' || s === 'error' || s === 'critical' || s.includes('红线')) {
    return 'blocker';
  }
  if (s === 'risk' || s === 'warning' || s === 'warn' || s.includes('建议')) {
    return 'risk';
  }
  if (s === 'question' || s === 'ask' || s.includes('待确认')) {
    return 'question';
  }
  return 'nit';
}

export function extractStructuredGitHubReview(rawAnswer: string): {
  displayMarkdown: string;
  structured: StructuredGitHubReviewPayload | null;
} {
  const displayMarkdown = stripGitHubReviewBlock(rawAnswer, { streaming: false });
  const matches = [...rawAnswer.matchAll(COMPLETE_FENCE_REGEX)];
  if (matches.length === 0) {
    return { displayMarkdown, structured: null };
  }

  // Prefer the last block if the agent emitted more than one
  const jsonText = (matches[matches.length - 1]?.[1] ?? '').trim();
  if (!jsonText) {
    return { displayMarkdown, structured: null };
  }

  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') {
      return { displayMarkdown, structured: null };
    }

    const inlineComments: StructuredInlineComment[] = [];
    if (Array.isArray(parsed.inlineComments)) {
      for (const item of parsed.inlineComments) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const rawPath = String(rec.path ?? '').trim();
        const lineNum = Number(rec.line);
        const body = String(rec.body ?? '').trim();
        if (!rawPath || !Number.isInteger(lineNum) || lineNum <= 0 || !body) continue;

        const startLineRaw = rec.startLine !== undefined ? Number(rec.startLine) : undefined;
        const sideRaw = String(rec.side ?? 'RIGHT')
          .trim()
          .toUpperCase();
        const side: 'RIGHT' | 'LEFT' = sideRaw === 'LEFT' ? 'LEFT' : 'RIGHT';

        inlineComments.push({
          path: normalizeRepoRelativePath(rawPath),
          line: lineNum,
          startLine:
            startLineRaw !== undefined && Number.isInteger(startLineRaw) && startLineRaw > 0
              ? startLineRaw
              : undefined,
          side,
          severity: normalizeSeverity(rec.severity),
          title: rec.title ? String(rec.title).trim() : undefined,
          body,
        });
      }
    }

    const resolvedThreads: StructuredResolvedThread[] = [];
    if (Array.isArray(parsed.resolvedThreads)) {
      for (const item of parsed.resolvedThreads) {
        if (typeof item === 'string' && item.trim()) {
          resolvedThreads.push({ threadId: item.trim() });
          continue;
        }
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const threadId = String(rec.threadId ?? rec.id ?? '').trim();
        if (!threadId) continue;
        resolvedThreads.push({
          threadId,
          resolutionNote: rec.resolutionNote ? String(rec.resolutionNote).trim() : undefined,
        });
      }
    }

    const threadReplies: StructuredThreadReply[] = [];
    if (Array.isArray(parsed.threadReplies)) {
      for (const item of parsed.threadReplies) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const threadId = String(rec.threadId ?? rec.id ?? '').trim();
        const body = String(rec.body ?? '').trim();
        if (!threadId || !body) continue;
        threadReplies.push({ threadId, body });
      }
    }

    return {
      displayMarkdown,
      structured: {
        summary: String(parsed.summary ?? '').trim(),
        hasBlocker: typeof parsed.hasBlocker === 'boolean' ? parsed.hasBlocker : undefined,
        inlineComments,
        resolvedThreads,
        threadReplies,
      },
    };
  } catch {
    return { displayMarkdown, structured: null };
  }
}

/**
 * Deterministic fallback when the agent omits the fenced JSON block:
 * extracts severity-tagged bullet findings with `path/to/file.ext:123` references.
 */
export function extractFallbackFindingsFromMarkdown(
  markdown: string
): StructuredInlineComment[] {
  const results: StructuredInlineComment[] = [];
  const lines = markdown.split(/\r?\n/);

  const findingRegex =
    /\[(Blocker(?:\s*\/\s*红线)?|Risk(?:\s*\/\s*建议修改)?|Nit(?:\s*\/\s*可选优化)?|Question(?:\s*\/\s*待确认)?)\]/i;
  const pathLineRegex =
    /`?([A-Za-z0-9_./-]+\.[A-Za-z0-9_-]+):L?(\d+)(?:-L?(\d+))?`?/;

  for (const raw of lines) {
    const sevMatch = findingRegex.exec(raw);
    const locMatch = pathLineRegex.exec(raw);
    if (!sevMatch || !locMatch) continue;

    const filePath = normalizeRepoRelativePath(locMatch[1] ?? '');
    const firstLine = Number.parseInt(locMatch[2] ?? '0', 10);
    const secondLine = locMatch[3] ? Number.parseInt(locMatch[3], 10) : undefined;
    if (!filePath || !Number.isInteger(firstLine) || firstLine <= 0) continue;

    const line = secondLine && secondLine > firstLine ? secondLine : firstLine;
    const startLine = secondLine && secondLine > firstLine ? firstLine : undefined;

    const cleanBody = raw
      .replace(/^[-*]\s*/, '')
      .replace(findingRegex, '')
      .trim();
    if (!cleanBody) continue;

    results.push({
      path: filePath,
      line,
      startLine,
      side: 'RIGHT',
      severity: normalizeSeverity(sevMatch[1]),
      body: cleanBody,
    });
  }

  return results;
}

const SEVERITY_LABEL: Record<ReviewFindingSeverity, string> = {
  blocker: '🛑 **[Blocker / 红线]**',
  risk: '🟠 **[Risk / 建议修改]**',
  nit: '💡 **[Nit / 可选优化]**',
  question: '❓ **[Question / 待确认]**',
};

export function formatInlineCommentBody(params: {
  comment: StructuredInlineComment;
  botName: string;
}): string {
  const { comment, botName } = params;
  const badge = SEVERITY_LABEL[comment.severity] ?? SEVERITY_LABEL.nit;
  const header = comment.title ? `${badge} ${comment.title}` : badge;
  const marker = `${PEER_BOT_COMMENT_MARKER_PREFIX} severity=${comment.severity} -->`;
  return [
    marker,
    header,
    '',
    comment.body.trim(),
    '',
    `<sub>by ${botName}</sub>`,
  ].join('\n');
}

function buildFallbackSummaryFromMarkdown(markdown: string): string {
  const lines = markdown
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('```'));
  return lines.slice(0, 5).join('\n').slice(0, 900) || '已完成本地代码审查与核对。';
}

export function buildPreparedGitHubReviewSync(params: {
  repo: string;
  prNumber: number;
  headSha: string;
  botName: string;
  diffText: string;
  displayMarkdown: string;
  structured: StructuredGitHubReviewPayload | null;
  openPeerBotThreads: PrReviewThread[];
  executedCommands: string[];
  autoResolveThreads: boolean;
  requestChangesOnBlocker: boolean;
}): PreparedGitHubReviewSync {
  const diffIndex = parseUnifiedDiffValidLines(params.diffText);
  const openThreadMap = new Map(params.openPeerBotThreads.map((t) => [t.id, t]));

  // 1. Validate resolvedThreads strictly against open peer-bot threads
  const resolvedSet = new Set<string>();
  const resolvedThreads: Array<{ threadId: string; resolutionNote: string }> = [];
  if (params.autoResolveThreads && params.structured?.resolvedThreads) {
    for (const item of params.structured.resolvedThreads) {
      if (!openThreadMap.has(item.threadId) || resolvedSet.has(item.threadId)) continue;
      resolvedSet.add(item.threadId);
      resolvedThreads.push({
        threadId: item.threadId,
        resolutionNote:
          item.resolutionNote?.trim() || '已在最新提交中复查确认修复。',
      });
    }
  }

  // 2. Validate threadReplies against still-open peer-bot threads
  const repliedSet = new Set<string>();
  const threadReplies: Array<{ threadId: string; body: string }> = [];
  if (params.structured?.threadReplies) {
    for (const item of params.structured.threadReplies) {
      if (
        !openThreadMap.has(item.threadId) ||
        resolvedSet.has(item.threadId) ||
        repliedSet.has(item.threadId)
      ) {
        continue;
      }
      repliedSet.add(item.threadId);
      threadReplies.push({
        threadId: item.threadId,
        body: item.body.trim(),
      });
    }
  }

  // Index still-open peer-bot threads by (path, line) to avoid posting duplicate inline threads
  const activeThreadByLocation = new Map<string, PrReviewThread>();
  for (const t of params.openPeerBotThreads) {
    if (resolvedSet.has(t.id)) continue;
    const lineNum = t.line ?? t.originalLine;
    if (t.path && lineNum) {
      activeThreadByLocation.set(
        `${normalizeRepoRelativePath(t.path)}:${lineNum}:${t.diffSide}`,
        t
      );
    }
  }

  // 3. Collect candidate inline findings (structured preferred, deterministic markdown fallback)
  const rawFindings =
    params.structured !== null
      ? params.structured.inlineComments
      : extractFallbackFindingsFromMarkdown(params.displayMarkdown);

  const inlineComments: PreparedGitHubInlineComment[] = [];
  const demotedFindings: StructuredInlineComment[] = [];
  const seenLocations = new Set<string>();
  let hasBlockerFinding = Boolean(params.structured?.hasBlocker);

  if (params.structured === null && /\[Blocker(?:\s*\/\s*红线)?\]/i.test(params.displayMarkdown)) {
    hasBlockerFinding = true;
  }

  for (const finding of rawFindings) {
    if (finding.severity === 'blocker') {
      hasBlockerFinding = true;
    }

    const normPath = normalizeRepoRelativePath(finding.path);
    const preferredSide: 'RIGHT' | 'LEFT' = finding.side === 'LEFT' ? 'LEFT' : 'RIGHT';
    const altSide: 'RIGHT' | 'LEFT' = preferredSide === 'RIGHT' ? 'LEFT' : 'RIGHT';

    let matchedSide: 'RIGHT' | 'LEFT' | null = null;
    if (isDiffLineValid(diffIndex, normPath, finding.line, preferredSide)) {
      matchedSide = preferredSide;
    } else if (isDiffLineValid(diffIndex, normPath, finding.line, altSide)) {
      matchedSide = altSide;
    }

    if (!matchedSide) {
      demotedFindings.push({ ...finding, path: normPath });
      continue;
    }

    const locKey = `${normPath}:${finding.line}:${matchedSide}`;
    if (seenLocations.has(locKey)) {
      continue;
    }
    seenLocations.add(locKey);

    // If an unresolved peer-bot thread already exists on this exact line, don't duplicate it
    const existingOpen = activeThreadByLocation.get(locKey);
    if (existingOpen) {
      if (!repliedSet.has(existingOpen.id)) {
        repliedSet.add(existingOpen.id);
        threadReplies.push({
          threadId: existingOpen.id,
          body: `🔄 在最新提交 \`${params.headSha.slice(0, 7)}\` 复查中该问题仍需关注：\n\n${finding.body.trim()}`,
        });
      }
      continue;
    }

    const validStartLine =
      finding.startLine !== undefined &&
      isDiffRangeInSameHunk(diffIndex, normPath, finding.startLine, finding.line, matchedSide)
        ? finding.startLine
        : undefined;

    inlineComments.push({
      path: normPath,
      line: finding.line,
      startLine: validStartLine,
      side: matchedSide,
      severity: finding.severity,
      body: formatInlineCommentBody({
        comment: { ...finding, path: normPath },
        botName: params.botName,
      }),
    });
  }

  // 4. Decide GitHub Review event
  const event: 'COMMENT' | 'REQUEST_CHANGES' =
    params.requestChangesOnBlocker && hasBlockerFinding ? 'REQUEST_CHANGES' : 'COMMENT';

  // 5. Compose top-level GitHub Review summary body
  const summaryText =
    params.structured?.summary?.trim() || buildFallbackSummaryFromMarkdown(params.displayMarkdown);

  const summarySections: string[] = [
    `${PEER_BOT_REVIEW_MARKER_PREFIX} sha=${params.headSha} -->`,
    `### 🤖 ${params.botName} Code Review (\`${params.headSha.slice(0, 7)}\`)`,
    '',
    summaryText,
  ];

  if (params.executedCommands.length > 0) {
    summarySections.push(
      '',
      '#### 本地验证记录',
      ...params.executedCommands.slice(-8).map((cmd) => `- \`${cmd}\``)
    );
  }

  if (resolvedThreads.length > 0) {
    summarySections.push(
      '',
      `#### 已自动 Resolve 的历史 Review Threads (${resolvedThreads.length})`,
      ...resolvedThreads.map((rt) => {
        const t = openThreadMap.get(rt.threadId);
        const loc = t?.path ? `\`${t.path}${t.line ?? t.originalLine ? `:${t.line ?? t.originalLine}` : ''}\`` : rt.threadId;
        return `- ✅ ${loc}：${rt.resolutionNote}`;
      })
    );
  }

  if (demotedFindings.length > 0) {
    summarySections.push(
      '',
      '#### 其他评审说明（对应行不在本次 PR Diff 范围内）',
      ...demotedFindings.map((f) => {
        const badge = SEVERITY_LABEL[f.severity] ?? SEVERITY_LABEL.nit;
        const titlePart = f.title ? ` ${f.title} —` : '';
        return `- ${badge} \`${f.path}:${f.line}\`${titlePart} ${f.body.trim()}`;
      })
    );
  }

  return {
    repo: params.repo,
    prNumber: params.prNumber,
    headSha: params.headSha,
    summaryBody: summarySections.join('\n'),
    event,
    inlineComments,
    demotedFindingsCount: demotedFindings.length,
    resolvedThreads,
    threadReplies,
  };
}
