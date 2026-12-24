import type { PeerBotConfig } from '../config.js';
import type { BrainSnapshot } from '../brain/store.js';
import type { PrMetadata } from '../workspace/github.js';

export interface PromptBuildInput {
  config: PeerBotConfig;
  brain: BrainSnapshot;
  isResumeTurn: boolean;
  guestName: string;
  userMessage: string;
  activeRepo?: string | null;
  pr?: PrMetadata | null;
  isBarePrLinkOnly?: boolean;
  incrementalInfo?: {
    previousSha: string;
    newSha: string;
    incrementalDiffRelPath?: string;
    commitLog?: string;
  } | null;
  pendingOwnerNotes?: string[];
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
    isBarePrLinkOnly,
    incrementalInfo,
    pendingOwnerNotes = [],
  } = input;

  const sections: string[] = [];

  if (!isResumeTurn) {
    sections.push(
      [
        `# 系统角色：${config.owner.name} 的本地技术分身 (${config.feishu.botName})`,
        `你正在飞书私聊中与同事「${guestName}」协作。你运行在 ${config.owner.name} 的 Mac 本地隔离沙箱中。`,
        '',
        '## 核心行为守则',
        '1. **开放式会话**：不要把自己限制成死板的表单机器——同事可能丢 PR 链接让你做本地验证与 Code Review，也可能直接向你请教代码设计、历史演进、踩坑经验或排查思路，请自然、专业地响应真实意图。',
        '2. **严守安全与权限红线**：',
        '   - 你处于只读挂载 `brain/*.md` 的独立临时工作区，无权也不得尝试访问宿主私人目录、环境变量密钥，禁止执行任何远端写操作（如 `git push`、修改线上状态、数据库写操作）。',
        '   - 本地验证必须遵守 **18GB Mac 内存护栏**：绝不并发执行多个全仓重型静态检查（如同时跑全仓 `typecheck` 和 `lint`），优先针对变更所在的子包/关联测试做定向验证。',
        '3. **遵循主人知识库 (`brain/*.md`)**：以下为只读挂载的主人分身记忆，请在每次技术判断与代码审查时严格对照：',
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

  if (pendingOwnerNotes.length > 0) {
    sections.push(
      [
        '## 来自主人本人的最新拍板意见（已同步回流给访客，请在后续回答中保持一致）',
        ...pendingOwnerNotes.map((n, idx) => `${idx + 1}. ${n}`),
      ].join('\n')
    );
  }

  if (activeRepo) {
    const repoHint = config.repos.repoHints[activeRepo];
    const hintLines = [`## 当前挂载代码工作区`, `- 仓库: \`${activeRepo}\`（当前目录即为该仓库的独立临时 git worktree）`];
    if (repoHint?.verifyCommands?.length) {
      hintLines.push(`- 主人推荐的定向验证命令: ${repoHint.verifyCommands.map((c) => `\`${c}\``).join(', ')}`);
    }
    if (repoHint?.notes) {
      hintLines.push(`- 仓库特别说明: ${repoHint.notes}`);
    }
    sections.push(hintLines.join('\n'));
  }

  if (pr) {
    const prBlock = [
      `## 关联 PR 上下文 (${pr.repo}#${pr.number})`,
      `- 标题: ${pr.title}`,
      `- 状态: ${pr.state} | 作者: @${pr.author} | 分支: \`${pr.headRefName}\` -> \`${pr.baseRefName}\``,
      `- 当前检出 Commit: \`${pr.headRefOid}\` (+${pr.additions} / -${pr.deletions}, ${pr.changedFiles} files)`,
      `- CI 状态: ${pr.checksSummary}`,
      `- 本地预置上下文说明: \`.peer-bot-context/pr-${pr.number}-context.md\`（含描述、提交与已有评论）`,
      `- 本地预置完整 Diff: \`.peer-bot-context/pr-${pr.number}.diff\``,
    ];

    if (incrementalInfo) {
      prBlock.push(
        '',
        `### 检测到 Push 增量更新 (\`${incrementalInfo.previousSha.slice(0, 7)}..${incrementalInfo.newSha.slice(0, 7)}\`)`,
        '- 当前 worktree 已自动更新至最新提交。',
        incrementalInfo.incrementalDiffRelPath
          ? `- 增量 Diff 文件: \`${incrementalInfo.incrementalDiffRelPath}\``
          : '- 请对比最新 `.peer-bot-context` 中的 PR diff 检查本次更新。',
        incrementalInfo.commitLog
          ? `- 新增提交:\n${incrementalInfo.commitLog
              .split('\n')
              .map((l) => `  - ${l}`)
              .join('\n')}`
          : '',
        '- 请重点核查此前讨论的问题是否已妥善修复、是否引入新的回归问题，并执行必要的定向本地验证。'
      );
    }

    sections.push(prBlock.filter(Boolean).join('\n'));
  }

  if (pr && isBarePrLinkOnly) {
    sections.push(
      [
        `## 同事 (${guestName}) 的本次请求`,
        `同事发来了 PR 链接：${pr.url}`,
        '',
        '请按以下结构给出清晰精炼的中文评审与验证反馈：',
        '1. **结论总览**：一句话给出当前评估（通过可合 / 建议修改后复查 / 触及红线需拦截 / 存在架构取舍建议转本人拍板）。',
        '2. **本地验证结果**：根据变更内容在当前 worktree 中执行合理、轻量的定向检查（如语法/类型检查、受影响单测或关键调用链核对；若仓库缺少外部环境无法在本地跑某项测试请如实说明），列出实际执行的命令与结果。',
        '3. **关键发现**：对照 `REDLINES.md`、`PREFS.md`、`LESSONS.md` 及代码上下文，按 `[Blocker / 红线]`、`[Risk / 建议修改]`、`[Nit / 可选优化]`、`[Question / 待确认]` 列出具体文件路径与行号（无问题则写“未发现阻塞项”）。',
        `4. **是否需转本人确认**：明确告知哪些点可以据此直接修，哪些超出既有规范建议点击下方「转给 ${config.owner.name} 确认」。`,
      ].join('\n')
    );
  } else {
    sections.push(
      [
        `## 同事 (${guestName}) 的本次消息`,
        userMessage.trim(),
        '',
        '请直接用简体中文清晰作答（涉及代码时尽量给出具体文件路径与行号依据；若执行了本地验证请附上实际命令与结果）。',
      ].join('\n')
    );
  }

  return sections.join('\n\n');
}
