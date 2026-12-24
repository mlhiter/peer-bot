import type {
  InteractiveCard,
  InteractiveCardActionItem,
  InteractiveCardElement,
} from '@larksuiteoapi/node-sdk';
import type { EscalationRecord, OwnerBriefPayload } from '../db/repositories.js';
import type { BrainFileName } from '../brain/store.js';
import type { GitHubReviewSyncResult } from '../workspace/github-review.js';

const MAX_MESSAGE_MARKDOWN_CHARS = 12_000;

export function truncateForFeishuMessage(
  markdown: string,
  maxChars = MAX_MESSAGE_MARKDOWN_CHARS
): string {
  const trimmed = markdown.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n\n（内容较长已截断，需要看哪块细节直接问我就行）`;
}

/**
 * Minimal card used ONLY when owner explicitly configures `githubReview.mode = 'manual'`
 * so the user still has an optional one-click publish trigger for the prepared PR review.
 * Default (`auto` / `off`) colleague replies are sent as pure chat bubbles without cards.
 */
export function buildManualGitHubReviewSyncCard(params: {
  taskId: string;
  sessionId: string;
  answerMarkdown: string;
  sync: GitHubReviewSyncResult;
}): InteractiveCard {
  const elements: InteractiveCardElement[] = [
    {
      tag: 'markdown',
      content: truncateForFeishuMessage(params.answerMarkdown || '看完了。'),
    },
  ];

  const sync = params.sync;
  if (sync.state === 'synced') {
    const linkLabel = sync.reviewUrl
      ? `[已同步到 GitHub PR](${sync.reviewUrl})`
      : '已同步到 GitHub PR';
    const parts: string[] = [];
    if (sync.inlineCommentCount > 0) parts.push(`${sync.inlineCommentCount} 条行评`);
    if (sync.resolvedThreadCount > 0) parts.push(`已 Resolve ${sync.resolvedThreadCount} 条`);
    elements.push({
      tag: 'note',
      elements: [
        {
          tag: 'plain_text',
          content: parts.length > 0 ? `${linkLabel}（${parts.join('，')}）` : linkLabel,
        },
      ],
    });
  } else if (sync.state === 'pending_manual' || sync.state === 'failed') {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: sync.state === 'failed' ? '重试同步到 GitHub PR' : '同步行评到 GitHub PR',
          },
          type: 'default',
          value: {
            action: 'sync_github_review',
            sessionId: params.sessionId,
            taskId: params.taskId,
          },
        },
      ],
    });
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    elements,
  };
}

const RISK_HEADER_MAP: Record<
  OwnerBriefPayload['riskLevel'],
  { badge: string; template: 'red' | 'orange' | 'yellow' | 'turquoise' }
> = {
  blocker: { badge: '红线阻塞', template: 'red' },
  high: { badge: '高风险', template: 'orange' },
  medium: { badge: '待确认', template: 'yellow' },
  low: { badge: '知会', template: 'turquoise' },
};

export function buildOwnerBriefCard(params: {
  escalation: EscalationRecord;
}): InteractiveCard {
  const { escalation } = params;
  const { brief } = escalation;
  const isFyi = escalation.kind === 'fyi';
  const riskMeta = RISK_HEADER_MAP[brief.riskLevel] ?? RISK_HEADER_MAP.medium;
  const guestDisplay = escalation.guestName || escalation.guestOpenId;
  const targetLine =
    escalation.repo && escalation.prNumber && escalation.prUrl
      ? `[${escalation.repo}#${escalation.prNumber}](${escalation.prUrl})${escalation.prTitle ? ` · ${escalation.prTitle}` : ''}`
      : escalation.repo
        ? `\`${escalation.repo}\``
        : null;

  const actions: InteractiveCardActionItem[] = [];
  if (escalation.prUrl) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '查看 PR' },
      type: 'primary',
      url: escalation.prUrl,
    });
  }

  // Only decision escalations enter reminders, so only they need a quick dismiss button
  if (!isFyi && escalation.status === 'pending') {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '已知晓 / 已处理' },
      type: 'default',
      value: {
        action: 'dismiss_escalation',
        escalationId: escalation.id,
      },
    });
  }

  const statusBanner =
    escalation.status === 'replied'
      ? `\n\n---\n✅ **你已回复**：${escalation.ownerReplyText || ''}`
      : escalation.status === 'dismissed'
        ? `\n\n---\n✅ **已处理**`
        : escalation.status === 'merged_or_closed'
          ? `\n\n---\n✅ **对应 PR 已合并或关闭**`
          : '';

  const lines: string[] = [
    `**${guestDisplay}**${targetLine ? ` · ${targetLine}` : ''}`,
    '',
    brief.conclusion,
  ];
  if (brief.decisionNeeded && brief.decisionNeeded !== brief.conclusion) {
    lines.push(
      '',
      isFyi ? `**同步原因**：${brief.decisionNeeded}` : `**需要你定一下**：${brief.decisionNeeded}`
    );
  }
  if (
    brief.verification &&
    !brief.verification.includes('未执行') &&
    !brief.verification.includes('纯静态')
  ) {
    lines.push(`**本地验证**：${brief.verification}`);
  }
  if (statusBanner) {
    lines.push(statusBanner);
  }

  const headerTitle = isFyi
    ? `💬 顺手同步你一下 · ${brief.headline}`
    : `📌 ${riskMeta.badge} · ${brief.headline}`;
  const headerTemplate =
    escalation.status === 'replied' ||
    escalation.status === 'dismissed' ||
    escalation.status === 'merged_or_closed'
      ? 'green'
      : isFyi
        ? 'wathet'
        : riskMeta.template;

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: headerTitle },
      template: headerTemplate,
    },
    elements: [
      {
        tag: 'markdown',
        content: lines.join('\n'),
      },
      ...(actions.length > 0
        ? [
            {
              tag: 'action' as const,
              actions,
            },
          ]
        : []),
      {
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: isFyi
              ? `仅知会，不会催办；如需补充意见直接引用回复即可转告 ${guestDisplay}。`
              : `直接引用回复这条消息，会自动转告 ${guestDisplay}。`,
          },
        ],
      },
    ],
  };
}

export function buildBrainPrecipitatedCard(params: {
  mutationId: string;
  targetFile: BrainFileName;
  entryMarkdown: string;
  commitSha: string | null;
  duplicated?: boolean;
  reverted?: boolean;
}): InteractiveCard {
  if (params.reverted) {
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: { tag: 'plain_text', content: `↩️ 已撤销写入 (${params.targetFile})` },
        template: 'grey',
      },
      elements: [
        {
          tag: 'markdown',
          content: `已回滚：\n${params.entryMarkdown}`,
        },
      ],
    };
  }

  if (params.duplicated) {
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: { tag: 'plain_text', content: `已存在相同记录 (${params.targetFile})` },
        template: 'wathet',
      },
      elements: [
        {
          tag: 'markdown',
          content: params.entryMarkdown,
        },
      ],
    };
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: `🧠 已记入 brain/${params.targetFile}` },
      template: 'purple',
    },
    elements: [
      {
        tag: 'markdown',
        content: `${params.entryMarkdown}${params.commitSha ? `\n\ncommit \`${params.commitSha.slice(0, 7)}\`` : ''}`,
      },
      ...(params.commitSha
        ? [
            {
              tag: 'action' as const,
              actions: [
                {
                  tag: 'button' as const,
                  text: { tag: 'plain_text' as const, content: '↩️ 撤销' },
                  type: 'default' as const,
                  value: {
                    action: 'revert_brain_mutation',
                    mutationId: params.mutationId,
                  },
                },
              ],
            },
          ]
        : []),
    ],
  };
}

export function buildOwnerGentleReminderCard(params: {
  escalation: EscalationRecord;
  waitingHoursText: string;
}): InteractiveCard {
  const { escalation, waitingHoursText } = params;
  const guestDisplay = escalation.guestName || escalation.guestOpenId;
  const prLine =
    escalation.repo && escalation.prNumber && escalation.prUrl
      ? `[${escalation.repo}#${escalation.prNumber}](${escalation.prUrl})\n`
      : '';

  const actions: InteractiveCardActionItem[] = [];
  if (escalation.prUrl) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '查看 PR' },
      type: 'primary',
      url: escalation.prUrl,
    });
  }
  actions.push({
    tag: 'button',
    text: { tag: 'plain_text', content: '已处理' },
    type: 'default',
    value: {
      action: 'dismiss_escalation',
      escalationId: escalation.id,
    },
  });

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: {
        tag: 'plain_text',
        content: `⏰ 提醒一下 · ${guestDisplay} 等确认已 ${waitingHoursText}`,
      },
      template: 'indigo',
    },
    elements: [
      {
        tag: 'markdown',
        content: `${prLine}**${escalation.brief.headline}**\n${escalation.brief.decisionNeeded}`,
      },
      {
        tag: 'action',
        actions,
      },
      {
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: `直接引用回复这条消息即可转告 ${guestDisplay}。`,
          },
        ],
      },
    ],
  };
}
