import type { AgentEngineName, PeerBotConfig } from '../config.js';
import { AgyRunner } from './agy-runner.js';
import { CodexRunner } from './codex-runner.js';
import type { AgentRunner } from './types.js';

export function createAgentRunner(
  config: PeerBotConfig,
  engine: AgentEngineName = config.agent.defaultEngine
): AgentRunner {
  if (engine === 'agy') {
    return new AgyRunner(config);
  }
  return new CodexRunner(config);
}
