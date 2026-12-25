import path from 'node:path';
import type { PeerBotConfig } from '../config.js';
import { buildSanitizedGuestEnv } from '../sandbox/env.js';
import { prepareSandboxHome } from '../sandbox/home.js';
import { buildSeatbeltProfile, wrapCommandWithSeatbelt } from '../sandbox/seatbelt.js';
import { logger } from '../utils/logger.js';
import { resolveBinary } from '../utils/paths.js';
import { runStreamingSubprocess } from './process-runner.js';
import type { AgentRunner, AgentTurnInput, AgentTurnResult } from './types.js';

function summarizeCommand(cmd: string): string {
  const oneLine = cmd.replace(/\s+/g, ' ').trim();
  return oneLine.length > 72 ? `${oneLine.slice(0, 69)}...` : oneLine;
}

export class CodexRunner implements AgentRunner {
  readonly engine = 'codex' as const;

  constructor(private readonly config: PeerBotConfig) {}

  async runTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
    return this.executeInternal(input, true);
  }

  private async executeInternal(
    input: AgentTurnInput,
    allowResumeFallback: boolean
  ): Promise<AgentTurnResult> {
    const startTime = Date.now();
    const codexBin = resolveBinary(this.config.agent.codexBin, 'codex');
    if (!codexBin) {
      throw new Error('未找到本机 `codex` CLI 可执行文件，请检查安装或配置 PEER_BOT_CODEX_BIN。');
    }

    prepareSandboxHome(this.config);
    const env = buildSanitizedGuestEnv({
      config: this.config,
      sessionId: input.sessionId,
      extraBinDirs: [path.dirname(codexBin)],
      githubProxy: input.githubProxy,
    });

    const isExternallySandboxed =
      this.config.sandbox.enabled &&
      process.platform === 'darwin' &&
      resolveBinary(undefined, 'sandbox-exec') !== null;

    const rawArgs: string[] = ['--no-daemon', 'exec'];
    if (input.engineSessionId) {
      rawArgs.push('resume', input.engineSessionId);
    }
    if (this.config.agent.model) {
      rawArgs.push('-m', this.config.agent.model);
    }
    if (isExternallySandboxed) {
      // Outer macOS sandbox-exec already enforces our strict Seatbelt profile on the entire
      // process tree; disable Codex's inner nested sandbox_init so tool calls don't fail on nested Seatbelt.
      rawArgs.push('--dangerously-bypass-approvals-and-sandbox');
    } else if (!input.engineSessionId) {
      rawArgs.push('-s', 'workspace-write');
    }
    rawArgs.push('--skip-git-repo-check', '--json', '-');

    const profile = buildSeatbeltProfile({
      config: this.config,
      workspaceDir: input.cwd,
      bareRepoDir: input.bareRepoDir,
      gitWorktreeAdminDir: input.gitWorktreeAdminDir,
    });
    const wrapped = wrapCommandWithSeatbelt(
      this.config.sandbox.enabled,
      profile,
      codexBin,
      rawArgs
    );

    let capturedSessionId: string | null = input.engineSessionId ?? null;
    const messageBlocks: string[] = [];
    const executedCommands: string[] = [];
    const errorMessages: string[] = [];

    input.onProgress?.({
      phase: 'thinking',
      detail: input.engineSessionId ? '正在唤醒已有会话上下文...' : '正在启动隔离分身会话...',
    });

    const procResult = await runStreamingSubprocess({
      command: wrapped.command,
      args: wrapped.args,
      cwd: input.cwd,
      env,
      stdinText: input.prompt,
      totalTimeoutMs: this.config.agent.taskTimeoutMs,
      idleTimeoutMs: this.config.agent.idleTimeoutMs,
      signal: input.signal,
      onStdoutLine: (line) => {
        if (!line.startsWith('{')) return;
        try {
          const evt = JSON.parse(line) as Record<string, any>;
          if (evt.type === 'thread.started' && typeof evt.thread_id === 'string') {
            capturedSessionId = evt.thread_id;
            input.onProgress?.({ phase: 'thinking', detail: '会话已就绪，正在分析问题...' });
            return;
          }

          if (evt.type === 'item.started' && evt.item) {
            const item = evt.item as Record<string, any>;
            if (item.type === 'command_execution' && typeof item.command === 'string') {
              input.onProgress?.({
                phase: 'tool',
                detail: `执行命令: \`${summarizeCommand(item.command)}\``,
              });
            } else if (item.type === 'reasoning') {
              input.onProgress?.({
                phase: 'thinking',
                detail: '正在结合代码与 Brain 规则推理...',
              });
            }
            return;
          }

          if (evt.type === 'item.completed' && evt.item) {
            const item = evt.item as Record<string, any>;
            if (item.type === 'command_execution' && typeof item.command === 'string') {
              const code = item.exit_code ?? 0;
              const summary = `${summarizeCommand(item.command)} (exit ${code})`;
              executedCommands.push(summary);
              input.onProgress?.({
                phase: 'tool',
                detail: `${code === 0 ? '✓' : '✗'} \`${summary}\``,
              });
            } else if (item.type === 'agent_message' && typeof item.text === 'string') {
              const text = item.text.trim();
              if (text) {
                messageBlocks.push(text);
                input.onProgress?.({
                  phase: 'streaming',
                  partialText: messageBlocks.join('\n\n'),
                  detail: '正在输出结论...',
                });
              }
            }
            return;
          }

          if (evt.type === 'error' && evt.message) {
            errorMessages.push(String(evt.message));
          } else if (evt.type === 'turn.failed' && evt.error?.message) {
            errorMessages.push(String(evt.error.message));
          }
        } catch {
          // non-JSON diagnostic line; ignore
        }
      },
    });

    if (procResult.aborted) {
      throw new Error('任务已被取消。');
    }

    if (procResult.timedOut === 'total') {
      throw new Error(
        `任务执行超过最大时长限制（${Math.round(this.config.agent.taskTimeoutMs / 1000)}s），已自动终止并回收沙箱进程。`
      );
    }
    if (procResult.timedOut === 'idle') {
      throw new Error(
        `任务连续 ${Math.round(this.config.agent.idleTimeoutMs / 1000)}s 无响应输出，已自动终止并回收沙箱进程。`
      );
    }

    const finalAnswer = messageBlocks.join('\n\n').trim();

    // If resuming a previous session failed before producing any answer, retry once cleanly as a fresh session
    if (!finalAnswer && input.engineSessionId && allowResumeFallback && procResult.exitCode !== 0) {
      logger.warn(
        `Codex resume session ${input.engineSessionId} failed (code=${procResult.exitCode}), falling back to fresh session`
      );
      return this.executeInternal({ ...input, engineSessionId: null }, false);
    }

    if (!finalAnswer) {
      const reason =
        errorMessages.join('; ') ||
        procResult.stderrFull.trim().slice(-600) ||
        `codex 退出码 ${procResult.exitCode}`;
      throw new Error(`分身执行未生成有效回复：${reason}`);
    }

    return {
      engine: 'codex',
      engineSessionId: capturedSessionId,
      answer: finalAnswer,
      executedCommands,
      durationMs: Date.now() - startTime,
    };
  }
}
