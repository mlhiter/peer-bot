import fs from 'node:fs';
import path from 'node:path';
import type { PeerBotConfig } from '../config.js';
import { buildSanitizedGuestEnv } from '../sandbox/env.js';
import { prepareSandboxHome } from '../sandbox/home.js';
import { buildSeatbeltProfile, wrapCommandWithSeatbelt } from '../sandbox/seatbelt.js';
import { logger } from '../utils/logger.js';
import { resolveBinary } from '../utils/paths.js';
import { runStreamingSubprocess } from './process-runner.js';
import type { AgentRunner, AgentTurnInput, AgentTurnResult } from './types.js';

export class AgyRunner implements AgentRunner {
  readonly engine = 'agy' as const;

  constructor(private readonly config: PeerBotConfig) {}

  async runTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
    return this.executeInternal(input, true);
  }

  private async executeInternal(
    input: AgentTurnInput,
    allowResumeFallback: boolean
  ): Promise<AgentTurnResult> {
    const startTime = Date.now();
    const agyBin = resolveBinary(this.config.agent.agyBin, 'agy');
    if (!agyBin) {
      throw new Error('未找到本机 `agy` CLI 可执行文件，请检查安装或配置 PEER_BOT_AGY_BIN。');
    }

    prepareSandboxHome(this.config);
    const env = buildSanitizedGuestEnv({
      config: this.config,
      sessionId: input.sessionId,
      extraBinDirs: [path.dirname(agyBin)],
      githubProxy: input.githubProxy,
    });

    const isExternallySandboxed =
      this.config.sandbox.enabled &&
      process.platform === 'darwin' &&
      resolveBinary(undefined, 'sandbox-exec') !== null;

    const rawArgs: string[] = [
      '--no-server',
      '--disable-slash-commands',
      '--dangerously-skip-permissions',
      ...(isExternallySandboxed ? [] : ['--sandbox']),
      '--add-dir',
      this.config.paths.brainDir,
      ...(this.config.activity.enabled && fs.existsSync(this.config.paths.activityDir)
        ? ['--add-dir', this.config.paths.activityDir]
        : []),
      '--output-format',
      'stream-json',
    ];

    if (input.engineSessionId) {
      rawArgs.push('-r', input.engineSessionId);
    }
    if (this.config.agent.model) {
      rawArgs.push('--model', this.config.agent.model);
    }
    // Note: in agy CLI, -p takes the prompt string directly as its value
    rawArgs.push('-p', input.prompt);

    const profile = buildSeatbeltProfile({
      config: this.config,
      workspaceDir: input.cwd,
      bareRepoDir: input.bareRepoDir,
      gitWorktreeAdminDir: input.gitWorktreeAdminDir,
    });
    const wrapped = wrapCommandWithSeatbelt(
      this.config.sandbox.enabled,
      profile,
      agyBin,
      rawArgs
    );

    let capturedSessionId: string | null = input.engineSessionId ?? null;
    let streamedText = '';
    let finalResultText = '';
    const executedCommands: string[] = [];

    input.onProgress?.({
      phase: 'thinking',
      detail: input.engineSessionId ? '正在唤醒 AGY 会话...' : '正在启动隔离 AGY 会话...',
    });

    const procResult = await runStreamingSubprocess({
      command: wrapped.command,
      args: wrapped.args,
      cwd: input.cwd,
      env,
      totalTimeoutMs: this.config.agent.taskTimeoutMs,
      idleTimeoutMs: this.config.agent.idleTimeoutMs,
      signal: input.signal,
      onStdoutLine: (line) => {
        if (!line.startsWith('{')) return;
        try {
          const evt = JSON.parse(line) as Record<string, any>;
          if (evt.event === 'init' && typeof evt.conversation_id === 'string') {
            capturedSessionId = evt.conversation_id;
            return;
          }

          if (evt.event === 'step_update' && evt.step_update) {
            const step = evt.step_update as Record<string, any>;
            if (typeof step.conversation_id === 'string') {
              capturedSessionId = step.conversation_id;
            }
            const stepType = String(step.step_type ?? '');
            if (stepType === 'agent_response') {
              if (typeof step.text_delta === 'string' && step.text_delta) {
                streamedText += step.text_delta;
                input.onProgress?.({
                  phase: 'streaming',
                  partialText: streamedText.trim(),
                  detail: '正在输出回复...',
                });
              }
            } else if (stepType && stepType !== 'user_input') {
              const toolLabel = String(step.tool_name || step.name || stepType);
              if ((stepType === 'run_command' || toolLabel === 'run_command') && step.state === 'DONE') {
                const rawCmd =
                  step.command ??
                  step.command_line ??
                  step.commandLine ??
                  step.input?.CommandLine ??
                  step.input?.command ??
                  '';
                const cleanedCmd = String(rawCmd).replace(/\s+/g, ' ').trim();
                if (cleanedCmd && cleanedCmd !== 'run_command') {
                  executedCommands.push(
                    cleanedCmd.length > 96 ? `${cleanedCmd.slice(0, 93)}...` : cleanedCmd
                  );
                }
              }
              input.onProgress?.({
                phase: 'tool',
                detail: `执行工具步骤: \`${toolLabel}\``,
              });
            }
            return;
          }

          if (evt.event === 'result' && evt.result) {
            const res = evt.result as Record<string, any>;
            if (typeof res.conversation_id === 'string') {
              capturedSessionId = res.conversation_id;
            }
            if (typeof res.response === 'string' && res.response.trim()) {
              finalResultText = res.response.trim();
            }
          }
        } catch {
          // ignore non-json line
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

    const answer = (finalResultText || streamedText).trim();
    if (!answer && input.engineSessionId && allowResumeFallback && procResult.exitCode !== 0) {
      logger.warn(
        `AGY resume conversation ${input.engineSessionId} failed, falling back to fresh conversation`
      );
      return this.executeInternal({ ...input, engineSessionId: null }, false);
    }

    if (!answer) {
      throw new Error(
        `AGY 执行未生成有效回复：${procResult.stderrFull.trim().slice(-600) || `exit ${procResult.exitCode}`}`
      );
    }

    return {
      engine: 'agy',
      engineSessionId: capturedSessionId,
      answer,
      executedCommands,
      durationMs: Date.now() - startTime,
    };
  }
}
