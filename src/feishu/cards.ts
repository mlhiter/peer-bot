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

function isMeaningfulVerification(verification: string | undefined): boolean {
  if (!verification) return false;
  const trimmed = verification.trim();
  if (!trimmed) return false;
  if (trimmed.includes('未执行') || trimmed.includes('纯静态')) return false;
  const parts = trimmed
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p && p !== 'run_command');
  return parts.length > 0;
}

function compactOneLine(text: string | undefined, maxLen: number): string {
  if (!text) return '';
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

export function buildOwnerBriefCard(params: {
  escalation: EscalationRecord;
}): InteractiveCard {
  const { escalation } = params;
  const { brief } = escalation;
  const guestDisplay = escalation.guestName || escalation.guestOpenId;
  const targetLine =
    escalation.repo && escalation.prNumber && escalation.prUrl
      ? `[${escalation.repo}#${escalation.prNumber}](${escalation.prUrl})${escalation.prTitle ? ` · ${escalation.prTitle}` : ''}`
      : escalation.repo
        ? `\`${escalation.repo}\``
        : null;

  // 1. Live Receipt card (running -> completed)
  if (escalation.kind === 'receipt') {
    const isRunning = escalation.status === 'running';
    const isReplied = escalation.status === 'replied';
    const headerTitle = isRunning
      ? `⏳ 正在处理 · ${guestDisplay}`
      : isReplied
        ? `✅ 已接管回复 · ${guestDisplay}`
        : `✅ 已回复 · ${guestDisplay}`;
    const headerTemplate = isRunning ? 'wathet' : isReplied ? 'green' : 'grey';

    const lines: string[] = [];
    if (targetLine) {
      lines.push(`**${guestDisplay}** · ${targetLine}`);
    }
    const q = compactOneLine(brief.guestMessage || brief.headline, 140);
    if (q) {
      lines.push(`**问**：${q}`);
    }
    if (!isRunning) {
      const replySummary = compactOneLine(brief.botReply || brief.conclusion, 240);
      if (replySummary) {
        lines.push(`**答**：${replySummary}`);
      }
    } else {
      lines.push('正在检索代码与上下文，完成后将原地更新本条卡片。');
    }
    if (isReplied && escalation.ownerReplyText) {
      lines.push(`\n---\n✅ **你已补充转告**：${escalation.ownerReplyText}`);
    }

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
        {
          tag: 'note',
          elements: [
            {
              tag: 'plain_text',
              content: isRunning
                ? `实时回执（处理中），不会催办。`
                : `仅实时回执，不会催办；如需纠偏或补充，直接引用回复即可转告 ${guestDisplay}。`,
            },
          ],
        },
      ],
    };
  }

  // 2. Mandatory Error Alert card
  if (escalation.kind === 'error') {
    const isResolved = escalation.status === 'replied' || escalation.status === 'dismissed';
    const lines: string[] = [
      `**${guestDisplay}**${targetLine ? ` · ${targetLine}` : ''}`,
    ];
    const q = compactOneLine(brief.guestMessage || brief.headline, 180);
    if (q) {
      lines.push(`**同事原话**：${q}`);
    }
    if (brief.errorDetail || brief.conclusion) {
      lines.push(`**报错原因**：\`${compactOneLine(brief.errorDetail || brief.conclusion, 260)}\``);
    }
    if (brief.decisionNeeded) {
      lines.push(`**已给同事兜底回复**：${brief.decisionNeeded}`);
    }
    if (escalation.status === 'replied' && escalation.ownerReplyText) {
      lines.push(`\n---\n✅ **你已接管回复**：${escalation.ownerReplyText}`);
    } else if (escalation.status === 'dismissed') {
      lines.push(`\n---\n✅ **已处理**`);
    }

    const actions: InteractiveCardActionItem[] = [];
    if (!isResolved) {
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '已知晓' },
        type: 'default',
        value: {
          action: 'dismiss_escalation',
          escalationId: escalation.id,
        },
      });
    }

    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: {
          tag: 'plain_text',
          content: isResolved
            ? `✅ 异常已处理 · ${guestDisplay}`
            : `❌ 处理失败 · ${brief.headline || guestDisplay}`,
        },
        template: isResolved ? 'green' : 'red',
      },
      elements: [
        {
          tag: 'markdown',
          content: lines.join('\n'),
        },
        ...(actions.length > 0 ? [{ tag: 'action' as const, actions }] : []),
        {
          tag: 'note',
          elements: [
            {
              tag: 'plain_text',
              content: `直接引用回复这条消息即可由你接管回复 ${guestDisplay}。`,
            },
          ],
        },
      ],
    };
  }

  // 3. Task Assignment / Handoff Approval card
  if (escalation.kind === 'task_assign') {
    const assignTarget = brief.assignTarget;
    const issues = assignTarget?.issues ?? [];
    const isResolved =
      escalation.status === 'assigned' ||
      escalation.status === 'replied' ||
      escalation.status === 'dismissed' ||
      escalation.status === 'merged_or_closed';

    const lines: string[] = [
      `**${guestDisplay}**${targetLine ? ` · ${targetLine}` : ''}`,
      '',
      brief.conclusion,
    ];

    if (issues.length > 0) {
      const issueLinks = issues
        .map((iss) => {
          const url =
            iss.url ||
            (assignTarget?.repo
              ? `https://github.com/${assignTarget.repo}/issues/${iss.number}`
              : '');
          const label = `#${iss.number}${iss.title ? ` ${compactOneLine(iss.title, 40)}` : ''}`;
          return url ? `[${label}](${url})` : label;
        })
        .join(' · ');
      lines.push('', `**涉及 Issue**：${issueLinks}`);
    }

    if (brief.decisionNeeded && brief.decisionNeeded !== brief.conclusion) {
      lines.push('', `**待确认**：${brief.decisionNeeded}`);
    }

    if (escalation.status === 'assigned') {
      const nums = assignTarget?.assignedNumbers?.length
        ? assignTarget.assignedNumbers.map((n) => `#${n}`).join(', ')
        : issues.map((i) => `#${i.number}`).join(', ');
      lines.push(`\n---\n✅ **已认领并 Assign 给你**：${nums}`);
    } else if (escalation.status === 'replied') {
      lines.push(`\n---\n✅ **你已回复**：${escalation.ownerReplyText || ''}`);
    } else if (escalation.status === 'dismissed') {
      lines.push(`\n---\n✅ **已处理 / 暂不认领**`);
    }

    const actions: InteractiveCardActionItem[] = [];
    if (!isResolved && assignTarget && issues.length > 0) {
      actions.push({
        tag: 'button',
        text: {
          tag: 'plain_text',
          content:
            issues.length === 1
              ? `✅ 认领 #${issues[0]!.number}（Assign 给我）`
              : `✅ 全部认领（Assign ${issues.length} 个 Issue）`,
        },
        type: 'primary',
        value: {
          action: 'assign_issues',
          escalationId: escalation.id,
        },
      });
    }
    if (!isResolved) {
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '暂不认领 / 已处理' },
        type: 'default',
        value: {
          action: 'dismiss_escalation',
          escalationId: escalation.id,
        },
      });
    }

    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: {
          tag: 'plain_text',
          content: `📥 任务派单 · ${brief.headline}`,
        },
        template: isResolved ? 'green' : 'orange',
      },
      elements: [
        {
          tag: 'markdown',
          content: lines.join('\n'),
        },
        ...(actions.length > 0 ? [{ tag: 'action' as const, actions }] : []),
        {
          tag: 'note',
          elements: [
            {
              tag: 'plain_text',
              content: `点击「认领」由宿主机执行 GitHub Assign 并通知 ${guestDisplay}；也可直接引用回复说明排期或调整。`,
            },
          ],
        },
      ],
    };
  }

  // 4. Decision / FYI cards (original behavior with clean verification filtering)
  const isFyi = escalation.kind === 'fyi';
  const riskMeta = RISK_HEADER_MAP[brief.riskLevel] ?? RISK_HEADER_MAP.medium;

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
  if (isMeaningfulVerification(brief.verification)) {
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
