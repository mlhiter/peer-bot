import type { OwnerBriefPayload } from '../db/repositories.js';
import { stripGitHubReviewBlock } from '../workspace/github-review.js';

export const ESCALATION_JSON_FENCE_TAG = 'peer-bot-escalation';

export type EscalationDecisionLevel = 'none' | 'fyi' | 'decision';

export interface StructuredEscalationSignal {
  level: EscalationDecisionLevel;
  riskLevel: OwnerBriefPayload['riskLevel'];
  headline: string;
  summary: string;
  reason: string;
}

const COMPLETE_ESCALATION_FENCE_REGEX = /```peer-bot-escalation(?:\s+json)?\s*\r?\n([\s\S]*?)```/gi;
const TRAILING_OPEN_ESCALATION_FENCE_REGEX = /```peer-bot-escalation[\s\S]*$/i;

export function stripEscalationBlock(
  markdown: string,
  opts?: { streaming?: boolean }
): string {
  let cleaned = markdown.replace(COMPLETE_ESCALATION_FENCE_REGEX, '');
  if (opts?.streaming) {
    cleaned = cleaned.replace(TRAILING_OPEN_ESCALATION_FENCE_REGEX, '');
  }
  return cleaned.replace(/\n{3,}/g, '\n\n').trim();
}

export function stripAllInternalBlocks(
  markdown: string,
  opts?: { streaming?: boolean }
): string {
  const withoutReview = stripGitHubReviewBlock(markdown, opts);
  return stripEscalationBlock(withoutReview, opts);
}

function normalizeLevel(raw: unknown): EscalationDecisionLevel {
  const v = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (
    v === 'decision' ||
    v === 'escalate' ||
    v === 'blocker' ||
    v === 'confirm' ||
    v === 'urgent'
  ) {
    return 'decision';
  }
  if (v === 'fyi' || v === 'notify' || v === 'info' || v === 'heads_up') {
    return 'fyi';
  }
  return 'none';
}

function normalizeRiskLevel(
  raw: unknown,
  level: EscalationDecisionLevel
): OwnerBriefPayload['riskLevel'] {
  const v = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (v === 'blocker' || v === 'critical' || v.includes('红线')) return 'blocker';
  if (v === 'high') return 'high';
  if (v === 'medium') return 'medium';
  if (v === 'low') return 'low';
  return level === 'decision' ? 'medium' : 'low';
}

export function extractStructuredEscalation(rawAnswer: string): {
  displayMarkdown: string;
  signal: StructuredEscalationSignal | null;
} {
  const displayMarkdown = stripEscalationBlock(rawAnswer, { streaming: false });
  const matches = [...rawAnswer.matchAll(COMPLETE_ESCALATION_FENCE_REGEX)];
  if (matches.length === 0) {
    return { displayMarkdown, signal: null };
  }

  const jsonText = (matches[matches.length - 1]?.[1] ?? '').trim();
  if (!jsonText) {
    return { displayMarkdown, signal: null };
  }

  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') {
      return { displayMarkdown, signal: null };
    }

    const level = normalizeLevel(parsed.level);
    const riskLevel = normalizeRiskLevel(parsed.riskLevel ?? parsed.risk, level);
    const headline = String(parsed.headline ?? '').trim().slice(0, 80);
    const summary = String(parsed.summary ?? parsed.conclusion ?? '').trim().slice(0, 260);
    const reason = String(parsed.reason ?? parsed.decisionNeeded ?? '').trim().slice(0, 260);

    return {
      displayMarkdown,
      signal: {
        level,
        riskLevel,
        headline,
        summary,
        reason,
      },
    };
  } catch {
    return { displayMarkdown, signal: null };
  }
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Detects when a colleague naturally asks the bot to pass a message or escalate to the owner,
 * without needing any UI button.
 */
export function detectExplicitColleagueEscalationRequest(
  userMessage: string,
  ownerName: string
): boolean {
  const text = userMessage.trim();
  if (!text) return false;

  const ownerTokens = ['本人', '老板', '他本人'];
  if (ownerName && ownerName.trim() && ownerName.trim() !== '主人') {
    ownerTokens.push(escapeRegExp(ownerName.trim()));
  }
  const targetPattern = `(?:${ownerTokens.join('|')})`;

  const patterns = [
    new RegExp(`(?:帮我|麻烦|顺便|请)?(?:转告|告诉|同步给|通知|问下|问一下|叫下|找下|喊下).*?${targetPattern}`, 'i'),
    new RegExp(`(?:跟|和|向)${targetPattern}(?:说一声|说一下|讲一声|提一声|提一下|同步一下|同步下|确认一下|确认下|沟通下|反馈下)`, 'i'),
    new RegExp(`(?:让|请|叫|找)${targetPattern}(?:看下|看一下|确认|拍板|定一下|决定|知道|过目|评估)`, 'i'),
    new RegExp(`${targetPattern}(?:知道一下|知晓|看一眼|来确认|拍个板)`, 'i'),
    /(?:转给|转交)(?:本人|老板)/i,
  ];

  return patterns.some((re) => re.test(text));
}

/**
 * Checks whether the bot's reply already naturally informed the colleague that the owner was looped in.
 */
export function hasNaturalEscalationMention(answerText: string, ownerName: string): boolean {
  const text = answerText.trim();
  if (!text) return false;

  const target =
    ownerName && ownerName.trim() && ownerName.trim() !== '主人'
      ? `(?:${escapeRegExp(ownerName.trim())}|本人|他)`
      : '(?:本人|他)';

  const re = new RegExp(
    `(?:同步给|发给|转告|告诉|跟|和|知会|通知|叫下|拉一下|已转交).*?${target}`,
    'i'
  );
  return re.test(text);
}
