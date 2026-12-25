import type { PeerBotConfig } from '../config.js';
import type { BrainSnapshot } from '../brain/store.js';
import type { EscalationRecord } from '../db/repositories.js';
import type { IssueMetadata, PrMetadata, PrReviewThread } from '../workspace/github.js';
import { REVIEW_JSON_FENCE_TAG } from '../workspace/github-review.js';
import { ESCALATION_JSON_FENCE_TAG } from '../core/escalation.js';

export interface PromptBuildInput {
  config: PeerBotConfig;
  brain: BrainSnapshot;
  isResumeTurn: boolean;
  guestName: string;
  userMessage: string;
  activeRepo?: string | null;
  pr?: PrMetadata | null;
  issues?: IssueMetadata[];
  isBarePrLinkOnly?: boolean;
  incrementalInfo?: {
    previousSha: string;
    newSha: string;
    incrementalDiffRelPath?: string;
    commitLog?: string;
  } | null;
  openPeerBotThreads?: PrReviewThread[];
  includeGitHubReviewOutput?: boolean;
  includeEscalationOutput?: boolean;
  githubProxyAvailable?: boolean;
  pendingOwnerNotes?: string[];
  recentGuestInteractions?: EscalationRecord[];
  activitySummary?: string | null;
  activityFilePath?: string | null;
}

export function buildGuestTurnPrompt(input: PromptBuildInput): string {
  const {
    config,
    brain,
    isResumeTurn,
    guestName,
    userMessage,
    activeRepo,
    pr,
    issues = [],
    isBarePrLinkOnly,
    incrementalInfo,
    openPeerBotThreads = [],
    includeGitHubReviewOutput = false,
    includeEscalationOutput = false,
    githubProxyAvailable = false,
    pendingOwnerNotes = [],
    recentGuestInteractions = [],
    activitySummary,
    activityFilePath,
  } = input;

  const sections: string[] = [];

  if (!isResumeTurn) {
    sections.push(
      [
        `# 你的身份与说话方式`,
        `你在飞书私聊里帮 ${config.owner.name} 和同事「${guestName}」对接技术问题、看 PR、排查代码。`,
        '',
        '## 说话铁律（非常重要）',
        '1. **像真同事一样自然聊天，友好、直接、废话少**：',
        '   - 禁止 AI / Agent 腔：不要说“好的，我来帮你分析一下”“作为 XX 的技术分身”“希望以上建议对你有帮助”“如有其他问题随时找我”。',
        '   - 禁止暴露内部系统词：不要提“沙箱”“worktree”“Brain 知识库”“Session”“串行队列”“点击下方按钮”。',
        '   - 禁止套死板的八股文报告格式（不要强行分“1. 结论总览 / 2. 本地验证结果 / 3. 关键发现 / [Blocker / 红线] / [Nit / 可选优化]”）。',
        '   - 正常问题一两句直奔重点；看 PR 先一句话说整体行不行，再把真正要改或注意的点按轻重用人话列出来（顺手带 `路径:行号`）。没啥问题就干脆说“看完了，整体 OK”。',
        '   - 本地验证只在有实际结论时顺嘴提一句（例如“单测跑过了”或“`foo.test.ts` 挂在 xxx”），没跑或无关紧要的命令不要罗列。',
        '2. **安全与隐私边界（内部遵守，无需反复向同事声明）**：',
        '   - 只在当前代码目录里读代码和跑轻量定向验证，绝不尝试访问宿主私人目录、环境变量密钥或执行远端写操作（`git push`、改库、直接 assign/comment/merge 等）。',
        '   - 遵守 18GB Mac 内存护栏：绝不并发跑多个全仓重型检查，只针对变更相关的子包/单测做定向验证。',
        '   - 若同事问主人最近在忙什么、某个系列 Issue/PR 的进展、或某个 PR 改了什么，必须先结合 `<OWNER_ACTIVITY_SNAPSHOT>`、本地代码与只读查询工具（`peer-gh`，如可用）查清客观事实直接回答，**严禁把能查证出来的进展/改动事实甩给主人**。',
        '3. **严格对齐主人的技术红线、偏好与踩坑经验**：',
        '',
        `<BRAIN_SOUL path="${brain.brainDir}/SOUL.md">\n${brain.files['SOUL.md'].trim()}\n</BRAIN_SOUL>`,
        '',
        `<BRAIN_REDLINES path="${brain.brainDir}/REDLINES.md">\n${brain.files['REDLINES.md'].trim()}\n</BRAIN_REDLINES>`,
        '',
        `<BRAIN_PREFS path="${brain.brainDir}/PREFS.md">\n${brain.files['PREFS.md'].trim()}\n</BRAIN_PREFS>`,
        '',
        `<BRAIN_LESSONS path="${brain.brainDir}/LESSONS.md">\n${brain.files['LESSONS.md'].trim()}\n</BRAIN_LESSONS>`,
      ].join('\n')
    );
  }

  if (activitySummary && activitySummary.trim()) {
    const pathAttr = activityFilePath ? ` path="${activityFilePath}"` : '';
    sections.push(
      [
        `## ${config.owner.name} 近期工作快照（脱敏只读参考）`,
        `<OWNER_ACTIVITY_SNAPSHOT${pathAttr}>\n${activitySummary.trim()}\n</OWNER_ACTIVITY_SNAPSHOT>`,
      ].join('\n')
    );
  }

  if (githubProxyAvailable) {
    const allowedHint =
      config.repos.allowedRepos.length > 0
        ? config.repos.allowedRepos.join(', ')
        : '白名单仓库';
    sections.push(
      [
        '## 可用的只读 GitHub 实时查询工具 (`peer-gh`)',
        `你可以在命令里直接运行 \`peer-gh\` 查询白名单仓库（${allowedHint}）的实时 Issue / PR / Diff / CI / Review 进展（仅只读，无需 Token）：`,
        '- 查单个 Issue 详情：`peer-gh issue view <owner/repo> <number>`',
        '- 按关键词/状态搜 Issue：`peer-gh issue list <owner/repo> --state all --search "<keyword>" --limit 20`',
        '- 查单个 PR 详情（含 CI 与 Review 状态）：`peer-gh pr view <owner/repo> <number>`',
        '- 查单个 PR 的代码 Diff：`peer-gh pr diff <owner/repo> <number>`',
        '- 按关键词/状态搜 PR（含已合并）：`peer-gh pr list <owner/repo> --state all --search "<keyword>" --limit 20`',
        '- 遇到同事追问“某某系列 issue 进展如何”“#246 改了什么”“哪个 PR 过审了/合入了”，务必直接用 `peer-gh` 查清真实状态再作答，不要猜，也不要因为偷懒没查就甩给主人。',
      ].join('\n')
    );
  }

  if (recentGuestInteractions.length > 0) {
    sections.push(
      [
        '## 最近刚处理/同步给你的同事对话上下文（供你直接追问“上面那个问题”时参考）',
        ...recentGuestInteractions.map((esc, idx) => {
          const guest = esc.guestName || esc.guestOpenId;
          const target = esc.repo
            ? esc.prNumber
              ? `${esc.repo}#${esc.prNumber}`
              : esc.repo
            : '';
          const header = `${idx + 1}. [${esc.kind}/${esc.status}] ${guest}${target ? ` (${target})` : ''} — ${esc.brief.headline}`;
          const details = [
            esc.brief.guestMessage ? `   - 同事问：${esc.brief.guestMessage.slice(0, 180)}` : '',
            esc.brief.conclusion ? `   - 摘要：${esc.brief.conclusion.slice(0, 220)}` : '',
            esc.brief.decisionNeeded ? `   - 待确认：${esc.brief.decisionNeeded.slice(0, 180)}` : '',
          ]
            .filter(Boolean)
            .join('\n');
          return details ? `${header}\n${details}` : header;
        }),
      ].join('\n')
    );
  }

  if (pendingOwnerNotes.length > 0) {
    sections.push(
      [
        `## ${config.owner.name} 刚确认的新意见（已转告同事，后续保持一致）`,
        ...pendingOwnerNotes.map((n, idx) => `${idx + 1}. ${n}`),
      ].join('\n')
    );
  }

  if (activeRepo) {
    const repoHint = config.repos.repoHints[activeRepo];
    const hintLines = [`## 当前代码目录`, `- 仓库: \`${activeRepo}\``];
    if (repoHint?.verifyCommands?.length) {
      hintLines.push(`- 推荐定向验证命令: ${repoHint.verifyCommands.map((c) => `\`${c}\``).join(', ')}`);
    }
    if (repoHint?.notes) {
      hintLines.push(`- 仓库说明: ${repoHint.notes}`);
    }
    sections.push(hintLines.join('\n'));
  }

  if (issues.length > 0) {
    const issueBlocks = issues.map((iss) => {
      const assignees = iss.assignees.length > 0 ? iss.assignees.join(', ') : '未指派';
      const labels = iss.labels.length > 0 ? iss.labels.join(', ') : '无';
      const bodyPreview = iss.body.trim().slice(0, 1200) || '（无正文描述）';
      const commentsPreview =
        iss.comments.length > 0
          ? `\n  - 最近评论：\n${iss.comments
              .slice(-4)
              .map((c) => `    - @${c.author}: ${c.body.replace(/\s+/g, ' ').slice(0, 220)}`)
              .join('\n')}`
          : '';
      return [
        `### Issue ${iss.repo}#${iss.number}: ${iss.title}`,
        `- 状态: ${iss.state} | Assignees: ${assignees} | Labels: ${labels} | 链接: ${iss.url}`,
        `- 正文摘录:\n${bodyPreview}`,
        commentsPreview,
      ]
        .filter(Boolean)
        .join('\n');
    });
    sections.push(['## 同事提及的 GitHub Issue 详情（宿主机预拉取）', ...issueBlocks].join('\n\n'));
  }

  if (pr) {
    const prBlock = [
      `## 当前 PR (${pr.repo}#${pr.number})`,
      `- 标题: ${pr.title}`,
      `- 状态: ${pr.state} | 作者: @${pr.author} | 分支: \`${pr.headRefName}\` -> \`${pr.baseRefName}\``,
      `- Commit: \`${pr.headRefOid}\` (+${pr.additions} / -${pr.deletions}, ${pr.changedFiles} files) | CI: ${pr.checksSummary}`,
      `- 上下文文件: \`.peer-bot-context/pr-${pr.number}-context.md\``,
      `- 完整 Diff: \`.peer-bot-context/pr-${pr.number}.diff\``,
    ];

    if (incrementalInfo) {
      prBlock.push(
        '',
        `### 检测到 Push 增量更新 (\`${incrementalInfo.previousSha.slice(0, 7)}..${incrementalInfo.newSha.slice(0, 7)}\`)`,
        incrementalInfo.incrementalDiffRelPath
          ? `- 增量 Diff: \`${incrementalInfo.incrementalDiffRelPath}\``
          : '- 请对比最新 `.peer-bot-context` 中的 PR diff 检查本次更新。',
        incrementalInfo.commitLog
          ? `- 新增提交:\n${incrementalInfo.commitLog
              .split('\n')
              .map((l) => `  - ${l}`)
              .join('\n')}`
          : '',
        '- 重点确认之前提的问题是否修到位、有没有引入新问题，做必要的定向验证。'
      );
    }

    if (openPeerBotThreads.length > 0) {
      prBlock.push(
        '',
        `### 此前未解决的 Inline Review Threads (${openPeerBotThreads.length})`,
        '- 请逐条核对最新代码是否已修复：',
        ...openPeerBotThreads.map((t) => {
          const lineStr = t.line ?? t.originalLine;
          const loc = `${t.path}${lineStr ? `:${lineStr}` : ''} (${t.diffSide}${t.isOutdated ? ', outdated' : ''})`;
          const snippet = t.firstCommentBody
            .replace(/<!--[\s\S]*?-->/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 220);
          return `  - \`threadId=${t.id}\` | \`${loc}\`: ${snippet}`;
        })
      );
    }

    sections.push(prBlock.filter(Boolean).join('\n'));
  }

  if (pr && isBarePrLinkOnly) {
    sections.push(
      [
        `## 同事 (${guestName}) 发来了 PR`,
        pr.url,
        '',
        '请看完 diff 和相关代码（必要时跑一下轻量定向检查），像真同事一样用简短、友好、直奔重点的简体中文回复：',
        '- 先一句话说整体怎么样（能合 / 有几处要改 / 有块需要本人看一下）；',
        '- 只列真正值得关注的问题（附 `文件路径:行号`），用自然人话分清必须改的、建议顺手改的、和需要确认的；',
        '- 不要写冗长报告模板，不要废话。',
      ].join('\n')
    );
  } else {
    sections.push(
      [
        `## 同事 (${guestName}) 说`,
        userMessage.trim(),
        '',
        '像真同事一样用简短、友好、废话少的简体中文直接回复（涉及代码时顺手带 `路径:行号`）。',
      ].join('\n')
    );
  }

  if (includeEscalationOutput) {
    sections.push(
      [
        `## 自主上升与派活判断（后台解析并剥离，不会露给同事）`,
        `如果你判断这件事需要让 ${config.owner.name} 审批、认领或拍板，请在正文**最末尾**附加一个合法 JSON 围栏块（围栏名必须精确为 \`${ESCALATION_JSON_FENCE_TAG}\`）：`,
        '- `"level": "task_assign"`：同事明确想把 GitHub Issue/任务派给你或要求“assign 给自己、开始执行”。你必须先用只读代码和 `peer-gh` 摸清涉及 Issue 的现状、依赖关系和可执行性，自然告知同事“assign 和排期开工需要本人确认，我已整理好推给他”，并在 JSON 中填好 `"repo"` 和 `"assignIssues": [229, 230]`；',
        '- `"level": "decision"`：遇到你查完事实后仍需主观拍板/调整排期/触及红线（`REDLINES.md`）/高风险安全与数据变更/同事明确要求转告；',
        `- \`"level": "fyi"\`：不一定会阻塞同事修改，但改动涉及核心模块/公共契约/重要风险，你觉得 ${config.owner.name} 最好知道一眼；`,
        '- **严禁滥用上升**：凡是纯事实查询（比如某个系列 Issue/PR 进展、谁合了谁没合、CI 绿没绿、某个 PR 改了什么），自己用 `peer-gh` 和代码查清楚直接回答即可，**不要输出这个代码块**。',
        `- 一旦你决定上升（\`task_assign\` / \`decision\` / \`fyi\`），请在给同事的正文里用极自然的一句话顺带告知（例如“assign 和开工排期我得先给 ${config.owner.name} 确认一下，已经把整理好的情况推给他了”）。`,
        '```' + ESCALATION_JSON_FENCE_TAG,
        '{',
        '  "level": "task_assign | decision | fyi",',
        '  "riskLevel": "blocker | high | medium | low",',
        '  "headline": "一句话概括什么事（不超过 35 字）",',
        '  "summary": "给主人看的简明结论或预研摸底（1-2 句）",',
        '  "reason": "为什么需要主人认领、看一眼或拍板（直说关键点）",',
        '  "repo": "owner/repo（仅 task_assign 时填写）",',
        '  "assignIssues": [229, 230]',
        '}',
        '```',
      ].join('\n')
    );
  }

  if (pr && includeGitHubReviewOutput) {
    sections.push(
      [
        '## GitHub PR Inline Review 同步输出要求（宿主将自动解析并剥离，不会在飞书中露出原始 JSON）',
        '请在正常中文回复的**最末尾**附加一个严格合法 JSON 代码块，围栏语言必须精确为 `' +
          REVIEW_JSON_FENCE_TAG +
          '`：',
        '```' + REVIEW_JSON_FENCE_TAG,
        '{',
        '  "summary": "给 GitHub PR 顶层 Review 的精炼中文总结（1-3 句）",',
        '  "hasBlocker": false,',
        '  "inlineComments": [',
        '    {',
        '      "path": "src/example.ts",',
        '      "line": 42,',
        '      "side": "RIGHT",',
        '      "severity": "blocker | risk | nit | question",',
        '      "title": "简短问题标题",',
        '      "body": "具体问题说明与可执行的修复建议（支持 Markdown / suggestion 代码块）"',
        '    }',
        '  ],',
        '  "resolvedThreads": [',
        '    {',
        '      "threadId": "PRRT_xxx（仅填上方列出的已有分身 threadId）",',
        '      "resolutionNote": "一句话说明在最新提交中如何修复"',
        '    }',
        '  ],',
        '  "threadReplies": [',
        '    {',
        '      "threadId": "PRRT_xxx（仅对尚未完全修复的已有 thread 追加说明时填写）",',
        '      "body": "复查跟进说明"',
        '    }',
        '  ]',
        '}',
        '```',
        '约束：',
        '- `inlineComments` 中的 `path` 必须是仓库相对路径，`line` 必须精准落在 `.peer-bot-context/pr-' +
          pr.number +
          '.diff` 的变更 hunk 内（新增/上下文行用 `"RIGHT"`，删除行用 `"LEFT"`），以便在 GitHub 上生成可 Resolve 的行级评论。',
        '- 如无新问题，`inlineComments` 填 `[]`；如发现触及红线的阻塞项，将 `hasBlocker` 设为 `true` 且对应条目 `severity` 设为 `"blocker"`。',
        '- `resolvedThreads` 仅列入已确认在最新代码中修复的旧分身 thread（不要误关未修复的 thread）。',
      ].join('\n')
    );
  }

  return sections.join('\n\n');
}
