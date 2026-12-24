import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { PeerBotConfig } from '../config.js';
import type { OwnerBriefPayload } from '../db/repositories.js';
import type { BrainFileName } from '../brain/store.js';
import { buildSanitizedGuestEnv } from '../sandbox/env.js';
import { ensureSessionScratchDir, prepareSandboxHome } from '../sandbox/home.js';
import { buildSeatbeltProfile, wrapCommandWithSeatbelt } from '../sandbox/seatbelt.js';
import { resolveBinary } from '../utils/paths.js';
import { runStreamingSubprocess } from './process-runner.js';
import { logger } from '../utils/logger.js';

export interface DistilledBrainRule {
  targetFile: Extract<BrainFileName, 'REDLINES.md' | 'PREFS.md' | 'LESSONS.md'>;
  title: string;
  detail: string;
}

export interface AutoBrainRuleDecision {
  shouldSave: boolean;
  rule?: DistilledBrainRule;
}

const TRIVIAL_OWNER_REPLY_REGEX =
  /^(ok|okay|lgtm|好|好的|行|可以|收到|了解|知道了|没问题|先合吧|合吧|合了|已看|已处理|已合|我去合|我看下|稍等|同意|通过|pass|ship it)[！!。.~～，,\s]*$/i;

const REUSABLE_RULE_SIGNAL_REGEX =
  /(严禁|禁止|绝对不能|红线|一票否决|必须|不要在|不能直接|以后都|统一用|统一走|原则上|默认都|建议以后|踩坑|教训|之前遇到过|会导致|OOM|死锁|事故|回滚|兼容性|不要引入)/i;

export function buildFallbackAutoBrainDecision(params: {
  ownerDecisionText: string;
}): AutoBrainRuleDecision {
  const cleaned = params.ownerDecisionText.trim();
  if (cleaned.length < 10 || TRIVIAL_OWNER_REPLY_REGEX.test(cleaned)) {
    return { shouldSave: false };
  }
  if (!REUSABLE_RULE_SIGNAL_REGEX.test(cleaned)) {
    return { shouldSave: false };
  }
  return {
    shouldSave: true,
    rule: buildFallbackBrainRule({ ownerDecisionText: cleaned }),
  };
}

export function buildFallbackOwnerBrief(params: {
  topicLabel: string;
  question: string;
  answer: string;
  verificationSummary?: string | null;
}): OwnerBriefPayload {
  const lower = params.answer.toLowerCase();
  let riskLevel: OwnerBriefPayload['riskLevel'] = 'low';
  if (params.answer.includes('[Blocker') || params.answer.includes('红线')) {
    riskLevel = 'blocker';
  } else if (params.answer.includes('[Risk') || lower.includes('high risk') || params.answer.includes('高风险')) {
    riskLevel = 'high';
  } else if (params.answer.includes('建议修改') || params.answer.includes('待确认') || params.answer.includes('[Question')) {
    riskLevel = 'medium';
  }

  const cleanLines = params.answer
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').trim())
    .filter((l) => l.length > 0 && !l.startsWith('```'));

  const conclusion = cleanLines.slice(0, 3).join(' ').slice(0, 220) || '已完成初步分析，请审阅。';
  const verification = params.verificationSummary?.trim() || '未执行本地命令（纯静态审阅/问答）';
  const decisionNeeded =
    params.question.trim().slice(0, 140) || '访客请求本人最终拍板确认（直接引用回复本卡片即可回流给对方）';

  return {
    headline: params.topicLabel.slice(0, 80),
    riskLevel,
    conclusion,
    verification,
    decisionNeeded,
  };
}

export function buildFallbackBrainRule(params: {
  ownerDecisionText: string;
  preferredTarget?: DistilledBrainRule['targetFile'];
}): DistilledBrainRule {
  const text = params.ownerDecisionText.trim().replace(/\s+/g, ' ');
  let targetFile: DistilledBrainRule['targetFile'] = params.preferredTarget ?? 'PREFS.md';

  if (!params.preferredTarget) {
    if (/(严禁|禁止|绝对不能|红线|一票否决|必须同步|绝不)/.test(text)) {
      targetFile = 'REDLINES.md';
    } else if (/(踩坑|故障|教训|之前遇到过|会导致|OOM|死锁|事故)/.test(text)) {
      targetFile = 'LESSONS.md';
    } else {
      targetFile = 'PREFS.md';
    }
  }

  const firstClause = text.split(/[。！？；.!?;]/)[0]?.trim() || text;
  const title = firstClause.length > 36 ? `${firstClause.slice(0, 36)}...` : firstClause;
  return {
    targetFile,
    title: title || '本人拍板经验',
    detail: text,
  };
}

export async function runStructuredAgentJson<T>(params: {
  config: PeerBotConfig;
  schema: Record<string, unknown>;
  prompt: string;
  timeoutMs?: number;
}): Promise<T | null> {
  const engine = params.config.agent.defaultEngine;
  prepareSandboxHome(params.config);
  const scratchId = `struct-${crypto.randomUUID()}`;
  const scratchDir = ensureSessionScratchDir(params.config, scratchId);
  const schemaPath = path.join(scratchDir, 'schema.json');
  const outputPath = path.join(scratchDir, 'output.json');

  const isExternallySandboxed =
    params.config.sandbox.enabled &&
    process.platform === 'darwin' &&
    fs.existsSync('/usr/bin/sandbox-exec');

  try {
    fs.writeFileSync(schemaPath, JSON.stringify(params.schema, null, 2), 'utf8');

    if (engine === 'agy') {
      const agyBin = resolveBinary(params.config.agent.agyBin, 'agy');
      if (!agyBin) return null;

      const env = buildSanitizedGuestEnv({
        config: params.config,
        sessionId: scratchId,
        extraBinDirs: [path.dirname(agyBin)],
      });

      const rawArgs = [
        '--no-server',
        '--disable-slash-commands',
        '--dangerously-skip-permissions',
        ...(isExternallySandboxed ? [] : ['--sandbox']),
        '--json-schema',
        schemaPath,
        '--output-format',
        'json',
      ];
      if (params.config.agent.model) {
        rawArgs.push('--model', params.config.agent.model);
      }
      rawArgs.push('-p', params.prompt);

      const profile = buildSeatbeltProfile({
        config: params.config,
        workspaceDir: scratchDir,
      });
      const wrapped = wrapCommandWithSeatbelt(
        params.config.sandbox.enabled,
        profile,
        agyBin,
        rawArgs
      );

      const res = await runStreamingSubprocess({
        command: wrapped.command,
        args: wrapped.args,
        cwd: scratchDir,
        env,
        totalTimeoutMs: params.timeoutMs ?? 60_000,
        idleTimeoutMs: params.timeoutMs ?? 60_000,
      });

      if (res.exitCode === 0 && res.stdoutFull.trim()) {
        const jsonLine = res.stdoutFull
          .trim()
          .split(/\r?\n/)
          .reverse()
          .find((l) => l.trim().startsWith('{'));
        if (jsonLine) {
          const parsed = JSON.parse(jsonLine) as { structured_output?: T };
          if (parsed && parsed.structured_output) {
            return parsed.structured_output;
          }
        }
      }
      return null;
    }

    // Optional Codex fallback only when PEER_BOT_ENGINE=codex
    const codexBin = resolveBinary(params.config.agent.codexBin, 'codex');
    if (!codexBin) return null;

    const env = buildSanitizedGuestEnv({
      config: params.config,
      sessionId: scratchId,
      extraBinDirs: [path.dirname(codexBin)],
    });

    const rawArgs = [
      '--no-daemon',
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      ...(isExternallySandboxed
        ? ['--dangerously-bypass-approvals-and-sandbox']
        : ['-s', 'read-only']),
      '--output-schema',
      schemaPath,
      '-o',
      outputPath,
      '-',
    ];
    if (params.config.agent.model) {
      rawArgs.splice(2, 0, '-m', params.config.agent.model);
    }

    const profile = buildSeatbeltProfile({
      config: params.config,
      workspaceDir: scratchDir,
    });
    const wrapped = wrapCommandWithSeatbelt(
      params.config.sandbox.enabled,
      profile,
      codexBin,
      rawArgs
    );

    const res = await runStreamingSubprocess({
      command: wrapped.command,
      args: wrapped.args,
      cwd: scratchDir,
      env,
      stdinText: params.prompt,
      totalTimeoutMs: params.timeoutMs ?? 45_000,
      idleTimeoutMs: params.timeoutMs ?? 45_000,
    });

    if (res.exitCode === 0 && fs.existsSync(outputPath)) {
      const text = fs.readFileSync(outputPath, 'utf8').trim();
      return JSON.parse(text) as T;
    }
    return null;
  } catch (err) {
    logger.warn('Structured LLM helper fallback triggered', err);
    return null;
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

export async function generateOwnerBrief(params: {
  config: PeerBotConfig;
  topicLabel: string;
  guestName: string;
  question: string;
  answer: string;
  verificationSummary?: string | null;
}): Promise<OwnerBriefPayload> {
  const fallback = buildFallbackOwnerBrief(params);

  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['headline', 'riskLevel', 'conclusion', 'verification', 'decisionNeeded'],
    properties: {
      headline: { type: 'string' },
      riskLevel: { type: 'string', enum: ['low', 'medium', 'high', 'blocker'] },
      conclusion: { type: 'string' },
      verification: { type: 'string' },
      decisionNeeded: { type: 'string' },
    },
  };

  const prompt = [
    '请将以下分身与同事的技术沟通结果提炼为一张「主人 30 秒看完的终态简报 JSON」。',
    '要求极度精炼、直击要害（每个字段不超过 120 字，使用简体中文，不要编造未执行的验证命令）：',
    `- 议题/PR: ${params.topicLabel}`,
    `- 发起同事: ${params.guestName}`,
    `- 同事诉求: ${params.question.slice(0, 800)}`,
    `- 实际本地命令执行记录: ${params.verificationSummary || '无（纯静态分析或问答）'}`,
    `- 分身完整回复:\n${params.answer.slice(0, 3500)}`,
  ].join('\n');

  const structured = await runStructuredAgentJson<OwnerBriefPayload>({
    config: params.config,
    schema,
    prompt,
    timeoutMs: 55_000,
  });

  return structured ?? fallback;
}

export async function distillBrainRule(params: {
  config: PeerBotConfig;
  ownerDecisionText: string;
  contextSummary?: string;
  preferredTarget?: DistilledBrainRule['targetFile'];
}): Promise<DistilledBrainRule> {
  const fallback = buildFallbackBrainRule(params);

  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['targetFile', 'title', 'detail'],
    properties: {
      targetFile: {
        type: 'string',
        enum: params.preferredTarget
          ? [params.preferredTarget]
          : ['REDLINES.md', 'PREFS.md', 'LESSONS.md'],
      },
      title: { type: 'string' },
      detail: { type: 'string' },
    },
  };

  const prompt = [
    '主人在飞书拍板了一条技术判断，请将其提炼为可长期复用的 `brain/*.md` 知识条目（去除一次性口语寒暄，保留具体工程约束与原因）。',
    '- 分类标准：',
    '  - `REDLINES.md`：绝对禁止事项、安全/数据/部署一票否决红线',
    '  - `PREFS.md`：代码品味、架构取舍偏好、Review 关注重点',
    '  - `LESSONS.md`：具体线上/本地踩坑经验与隐性约束',
    params.preferredTarget ? `- 主人已指定写入目标文件: ${params.preferredTarget}` : '',
    params.contextSummary ? `- 背景上下文: ${params.contextSummary.slice(0, 600)}` : '',
    `- 主人原话: ${params.ownerDecisionText}`,
  ]
    .filter(Boolean)
    .join('\n');

  const structured = await runStructuredAgentJson<DistilledBrainRule>({
    config: params.config,
    schema,
    prompt,
    timeoutMs: 50_000,
  });

  return structured ?? fallback;
}

/**
 * Silently evaluates whether an owner's reply contains a general, reusable engineering
 * rule/preference/lesson worth persisting to `brain/*.md`.
 * One-off approvals ("LGTM", "先合吧", "我下午看") return `{ shouldSave: false }`.
 */
export async function maybeDistillBrainRule(params: {
  config: PeerBotConfig;
  ownerDecisionText: string;
  contextSummary?: string;
}): Promise<AutoBrainRuleDecision> {
  const cleaned = params.ownerDecisionText.trim();
  if (cleaned.length < 8 || TRIVIAL_OWNER_REPLY_REGEX.test(cleaned)) {
    return { shouldSave: false };
  }

  const fallback = buildFallbackAutoBrainDecision({
    ownerDecisionText: cleaned,
  });

  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['shouldSave', 'targetFile', 'title', 'detail'],
    properties: {
      shouldSave: { type: 'boolean' },
      targetFile: {
        type: 'string',
        enum: ['REDLINES.md', 'PREFS.md', 'LESSONS.md'],
      },
      title: { type: 'string' },
      detail: { type: 'string' },
    },
  };

  const prompt = [
    '判断主人的这条回复是否包含「值得长期沉淀到 `brain/*.md` 的通用工程规则、代码偏好或踩坑经验」。',
    '严格宁缺毋滥：',
    '- 如果只是一次性拍板、寒暄、日程说明或针对单个 PR 的临时放行（例如“LGTM”“先合吧”“我晚点看”“这个需求先按产品说的做”），必须将 `shouldSave` 设为 `false`；',
    '- 只有当其中包含可复用到未来 PR / 架构判断的明确原则、红线或踩坑教训时，才将 `shouldSave` 设为 `true`，并提炼去口语化的 `title` 与 `detail`。',
    '- 分类：`REDLINES.md`（绝对禁止/红线）、`PREFS.md`（工程品味/架构偏好）、`LESSONS.md`（历史踩坑/隐性约束）。',
    params.contextSummary ? `- 背景上下文: ${params.contextSummary.slice(0, 600)}` : '',
    `- 主人原话: ${cleaned}`,
  ]
    .filter(Boolean)
    .join('\n');

  const structured = await runStructuredAgentJson<{
    shouldSave: boolean;
    targetFile: DistilledBrainRule['targetFile'];
    title: string;
    detail: string;
  }>({
    config: params.config,
    schema,
    prompt,
    timeoutMs: 45_000,
  });

  if (!structured) {
    return fallback;
  }
  if (!structured.shouldSave || !structured.title.trim() || !structured.detail.trim()) {
    return { shouldSave: false };
  }
  return {
    shouldSave: true,
    rule: {
      targetFile: structured.targetFile,
      title: structured.title.trim(),
      detail: structured.detail.trim(),
    },
  };
}
