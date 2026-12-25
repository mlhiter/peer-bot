import type { AgentEngineName } from '../config.js';
import type { GitHubProxyConnectionInfo } from '../workspace/github-ro-proxy.js';

export type AgentProgressPhase = 'preparing' | 'thinking' | 'tool' | 'streaming';

export interface AgentProgressEvent {
  phase: AgentProgressPhase;
  detail?: string;
  partialText?: string;
}

export interface AgentTurnInput {
  sessionId: string;
  engineSessionId?: string | null;
  cwd: string;
  bareRepoDir?: string | null;
  gitWorktreeAdminDir?: string | null;
  githubProxy?: GitHubProxyConnectionInfo | null;
  prompt: string;
  signal?: AbortSignal;
  onProgress?: (event: AgentProgressEvent) => void;
}

export interface AgentTurnResult {
  engine: AgentEngineName;
  engineSessionId: string | null;
  answer: string;
  executedCommands: string[];
  durationMs: number;
}

export interface AgentRunner {
  readonly engine: AgentEngineName;
  runTurn(input: AgentTurnInput): Promise<AgentTurnResult>;
}
