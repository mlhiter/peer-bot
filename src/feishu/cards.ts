import type {
  InteractiveCard,
  InteractiveCardActionItem,
  InteractiveCardElement,
} from '@larksuiteoapi/node-sdk';
import type { EscalationRecord, OwnerBriefPayload } from '../db/repositories.js';
import type { BrainFileName } from '../brain/store.js';

const MAX_CARD_MARKDOWN_CHARS = 12_000;

export function truncateForFeishuCard(markdown: string, maxChars = MAX_CARD_MARKDOWN_CHARS): string {
  const trimmed = markdown.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n\n---\n_（输出内容较长，已截断展示前 ${maxChars} 字；可直接在会话中追问具体模块或文件细节）_`;
}

export interface GuestCardState {
  botName: string;
  ownerName: string;
  sessionId: string;
  taskId: string;
  phase: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  queuePosition?: number;
  repoLabel?: string | null;
  prUrl?: string | null;
  prNumber?: number | null;
  checkedOutSha?: string | null;
  progressLogs?: string[];
  answerMarkdown?: string;
  verificationCommands?: string[];
  errorMessage?: string;
  escalated?: boolean;
}

export function buildGuestTaskCard(state: GuestCardState): InteractiveCard {
  const elements: InteractiveCardElement[] = [];

  // Context badge row
  const badges: string[] = [];
  if (state.repoLabel) {
    if (state.prNumber && state.prUrl) {
      badges.push(`🔗 [${state.repoLabel}#${state.prNumber}](${state.prUrl})`);
    } else {
      badges.push(`📦 \`${state.repoLabel}\``);
    }
  }
  if (state.checkedOutSha) {
    badges.push(`Commit: \`${state.checkedOutSha.slice(0, 7)}\``);
  }
  if (badges.length > 0) {
    elements.push({
      tag: 'markdown',
      content: badges.join('  |  '),
    });
    elements.push({ tag: 'hr' });
  }

  if (state.phase === 'queued') {
    const pos = Math.max(1, state.queuePosition ?? 1);
    elements.push({
      tag: 'markdown',
      content: `⏳ **已进入本机串行队列**\n前方还有 **${pos}** 个任务正在执行（为保护本机内存采用串行执行，轮到后将自动更新此卡片）。`,
    });
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '✖️ 取消排队' },
          type: 'default',
          value: { action: 'cancel_task', taskId: state.taskId, sessionId: state.sessionId },
        },
      ],
    });
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: { tag: 'plain_text', content: `⏳ ${state.botName} · 排队等待中` },
        template: 'wathet',
      },
      elements,
    };
  }

  if (state.phase === 'running') {
    if (state.answerMarkdown?.trim()) {
      elements.push({
        tag: 'markdown',
        content: truncateForFeishuCard(state.answerMarkdown),
      });
    }
    const logs = (state.progressLogs ?? []).slice(-5);
    if (logs.length > 0) {
      elements.push({
        tag: 'markdown',
        content: ['**实时进展**', ...logs.map((l) => `- ${l}`)].join('\n'),
      });
    } else {
      elements.push({
        tag: 'markdown',
        content: '正在准备隔离沙箱工作区与上下文...',
      });
    }
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '⏹ 终止本次执行' },
          type: 'danger',
          value: { action: 'cancel_task', taskId: state.taskId, sessionId: state.sessionId },
        },
      ],
    });
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: { tag: 'plain_text', content: `🤖 ${state.botName} · 本地分析与验证中` },
        template: 'blue',
      },
      elements,
    };
  }

  if (state.phase === 'cancelled' || state.phase === 'failed') {
    elements.push({
      tag: 'markdown',
      content:
        state.phase === 'cancelled'
          ? '⏹ **本次任务已取消。** 你可以直接发送新消息继续对话。'
          : `⚠️ **执行未能完成**\n${state.errorMessage || '未知异常'}`,
    });
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '🆕 开启新话题' },
          type: 'default',
          value: { action: 'reset_session', sessionId: state.sessionId },
        },
      ],
    });
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: {
          tag: 'plain_text',
          content:
            state.phase === 'cancelled'
              ? `⏹ ${state.botName} · 已取消`
              : `⚠️ ${state.botName} · 执行异常`,
        },
        template: state.phase === 'cancelled' ? 'grey' : 'orange',
      },
      elements,
    };
  }

  // Completed state
  elements.push({
    tag: 'markdown',
    content: truncateForFeishuCard(state.answerMarkdown || '（无输出内容）'),
  });

  if (state.verificationCommands && state.verificationCommands.length > 0) {
    const cmdPreview = state.verificationCommands
      .slice(-4)
      .map((c) => `\`${c}\``)
      .join(' · ');
    elements.push({
      tag: 'note',
      elements: [
        {
          tag: 'plain_text',
          content: `本地沙箱已执行 ${state.verificationCommands.length} 项命令：${cmdPreview}`,
        },
      ],
    });
  }

  elements.push({ tag: 'hr' });

  const actions: InteractiveCardActionItem[] = [];
  if (state.escalated) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: `📨 已转交 ${state.ownerName} 本人确认` },
      type: 'default',
      value: { action: 'noop_already_escalated' },
    });
  } else {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: `🙋 转给 ${state.ownerName} 确认` },
      type: 'primary',
      value: {
        action: 'escalate_to_owner',
        sessionId: state.sessionId,
        taskId: state.taskId,
      },
    });
  }

  if (state.prNumber && state.prUrl) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '🔄 增量复查最新 Push' },
      type: 'default',
      value: {
        action: 'recheck_pr',
        sessionId: state.sessionId,
      },
    });
  }

  actions.push({
    tag: 'button',
    text: { tag: 'plain_text', content: '🆕 开启新话题' },
    type: 'default',
    value: {
      action: 'reset_session',
      sessionId: state.sessionId,
    },
  });

  elements.push({
    tag: 'action',
    actions,
  });

  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: `可直接继续发消息多轮追问；若刚推送了新提交，直接说“改好了再看下”或点击「增量复查最新 Push」。`,
      },
    ],
  });

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: `✅ ${state.botName} · 回复完成` },
      template: 'green',
    },
    elements,
  };
}

export function buildPausedNoticeCard(params: {
  botName: string;
  ownerName: string;
  reason?: string | null;
  sessionId: string;
  guestMessage: string;
}): InteractiveCard {
  const reasonLine = params.reason ? `\n- **暂停说明**：${params.reason}` : '';
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: `⏸ ${params.botName} · 当前暂停自动接单` },
      template: 'orange',
    },
    elements: [
      {
        tag: 'markdown',
        content: `${params.ownerName} 当前临时暂停了本机分身的自动验证与问答队列。${reasonLine}\n\n如事项紧急，可点击下方按钮将你刚才的消息直接转成简报发给 ${params.ownerName} 本人。`,
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: `📨 直接转交 ${params.ownerName} 本人` },
            type: 'primary',
            value: {
              action: 'escalate_paused_message',
              sessionId: params.sessionId,
              guestMessage: params.guestMessage.slice(0, 1500),
            },
          },
        ],
      },
    ],
  };
}

const RISK_HEADER_MAP: Record<
  OwnerBriefPayload['riskLevel'],
  { badge: string; template: 'red' | 'orange' | 'yellow' | 'turquoise' }
> = {
  blocker: { badge: '🛑 红线阻塞 (Blocker)', template: 'red' },
  high: { badge: '🟠 高风险 (High)', template: 'orange' },
  medium: { badge: '🟡 需拍板 (Medium)', template: 'yellow' },
  low: { badge: '🟢 低风险 (Low)', template: 'turquoise' },
};

export function buildOwnerBriefCard(params: {
  escalation: EscalationRecord;
}): InteractiveCard {
  const { escalation } = params;
  const { brief } = escalation;
  const riskMeta = RISK_HEADER_MAP[brief.riskLevel] ?? RISK_HEADER_MAP.medium;
  const guestDisplay = escalation.guestName || escalation.guestOpenId;
  const targetLine =
    escalation.repo && escalation.prNumber && escalation.prUrl
      ? `[${escalation.repo}#${escalation.prNumber}](${escalation.prUrl})${escalation.prTitle ? ` · ${escalation.prTitle}` : ''}`
      : escalation.repo
        ? `\`${escalation.repo}\` · 技术咨询`
        : '自由技术咨询';

  const actions: InteractiveCardActionItem[] = [];
  if (escalation.prUrl) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '🔗 查看 GitHub PR' },
      type: 'primary',
      url: escalation.prUrl,
    });
  }

  if (escalation.status === 'pending') {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '🧠 沉淀结论到 Brain' },
      type: 'default',
      value: {
        action: 'precipitate_brain',
        escalationId: escalation.id,
        source: 'brief',
      },
    });
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '✅ 标记已处理' },
      type: 'default',
      value: {
        action: 'dismiss_escalation',
        escalationId: escalation.id,
      },
    });
  }

  const statusBanner =
    escalation.status === 'replied'
      ? `\n\n---\n✅ **你已回复拍板**：${escalation.ownerReplyText || ''}`
      : escalation.status === 'dismissed'
        ? `\n\n---\n✅ **已标记为处理完毕**`
        : escalation.status === 'merged_or_closed'
          ? `\n\n---\n✅ **对应 PR 已合并或关闭，自动结单**`
          : '';

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: `📋 30s 终态简报 · ${brief.headline}` },
      template: escalation.status === 'pending' ? riskMeta.template : 'green',
    },
    elements: [
      {
        tag: 'markdown',
        content: [
          `- **发起人**：${guestDisplay}  |  **风险评估**：${riskMeta.badge}`,
          `- **关联对象**：${targetLine}`,
          `- **分身结论**：${brief.conclusion}`,
          `- **本地验证**：${brief.verification}`,
          `- **待你拍板**：${brief.decisionNeeded}${statusBanner}`,
        ].join('\n'),
      },
      ...(actions.length > 0
        ? [
            { tag: 'hr' as const },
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
            content:
              '💡 直接在飞书里「引用回复」本张卡片，你的回复会自动转发给发起同事并注入分身会话上下文。',
          },
        ],
      },
    ],
  };
}

export function buildOwnerReplyForwardedToGuestCard(params: {
  ownerName: string;
  replyText: string;
  prUrl?: string | null;
  repo?: string | null;
  prNumber?: number | null;
}): InteractiveCard {
  const refBadge =
    params.repo && params.prNumber && params.prUrl
      ? `关联 PR：[${params.repo}#${params.prNumber}](${params.prUrl})\n\n`
      : '';
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: `👤 ${params.ownerName} 本人确认回复` },
      template: 'indigo',
    },
    elements: [
      {
        tag: 'markdown',
        content: `${refBadge}${params.replyText}`,
      },
      {
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: '该拍板意见已同步写入当前分身会话上下文，你可以继续在此直接追问或提交修改后增量复查。',
          },
        ],
      },
    ],
  };
}

export function buildOwnerReplyAckCard(params: {
  escalationId: string;
  guestName: string;
  ownerReplyText: string;
}): InteractiveCard {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: `✅ 已同步回流给 ${params.guestName}` },
      template: 'green',
    },
    elements: [
      {
        tag: 'markdown',
        content: `你的回复已发回给 **${params.guestName}** 并同步至该会话上下文：\n> ${params.ownerReplyText.replace(/\r?\n/g, '\n> ')}\n\n是否将这条判断提炼沉淀进 \`~/.peer-bot/brain/*.md\`？`,
      },
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '✨ 自动归类沉淀' },
            type: 'primary',
            value: {
              action: 'precipitate_brain',
              escalationId: params.escalationId,
              source: 'owner_reply',
            },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '🚫 红线 (REDLINES)' },
            type: 'default',
            value: {
              action: 'precipitate_brain',
              escalationId: params.escalationId,
              source: 'owner_reply',
              targetFile: 'REDLINES.md',
            },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '📐 偏好 (PREFS)' },
            type: 'default',
            value: {
              action: 'precipitate_brain',
              escalationId: params.escalationId,
              source: 'owner_reply',
              targetFile: 'PREFS.md',
            },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '🪤 踩坑 (LESSONS)' },
            type: 'default',
            value: {
              action: 'precipitate_brain',
              escalationId: params.escalationId,
              source: 'owner_reply',
              targetFile: 'LESSONS.md',
            },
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
        title: { tag: 'plain_text', content: `↩️ 已撤销 Brain 写入 (${params.targetFile})` },
        template: 'grey',
      },
      elements: [
        {
          tag: 'markdown',
          content: `已通过本地 Git 回滚以下条目：\n${params.entryMarkdown}`,
        },
      ],
    };
  }

  if (params.duplicated) {
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        title: { tag: 'plain_text', content: `ℹ️ Brain 中已存在相同规则 (${params.targetFile})` },
        template: 'wathet',
      },
      elements: [
        {
          tag: 'markdown',
          content: `无需重复写入：\n${params.entryMarkdown}`,
        },
      ],
    };
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: `🧠 已沉淀至 brain/${params.targetFile}` },
      template: 'purple',
    },
    elements: [
      {
        tag: 'markdown',
        content: `已写入并生成本地 Git 版本记录（${params.commitSha ? `\`${params.commitSha.slice(0, 7)}\`` : 'clean'}）：\n\n${params.entryMarkdown}`,
      },
      ...(params.commitSha
        ? [
            {
              tag: 'action' as const,
              actions: [
                {
                  tag: 'button' as const,
                  text: { tag: 'plain_text' as const, content: '↩️ 撤销本次沉淀' },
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
      ? `- **关联 PR（已校验仍处于 OPEN 状态）**：[${escalation.repo}#${escalation.prNumber}](${escalation.prUrl})\n`
      : '';

  const actions: InteractiveCardActionItem[] = [];
  if (escalation.prUrl) {
    actions.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '🔗 打开 PR' },
      type: 'primary',
      url: escalation.prUrl,
    });
  }
  actions.push({
    tag: 'button',
    text: { tag: 'plain_text', content: '✅ 已线下处理（停止提醒）' },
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
        content: `⏰ 温和提醒 · ${guestDisplay} 等待确认已 ${waitingHoursText}`,
      },
      template: 'indigo',
    },
    elements: [
      {
        tag: 'markdown',
        content: `${prLine}- **事项摘要**：${escalation.brief.headline}\n- **待拍板点**：${escalation.brief.decisionNeeded}`,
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
            content: '💡 直接「引用回复」本张提醒卡（或原简报卡）即可一键回流给发起人，消除对方催合顾虑。',
          },
        ],
      },
    ],
  };
}
