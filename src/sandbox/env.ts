import os from 'node:os';
import path from 'node:path';
import type { PeerBotConfig } from '../config.js';
import type { GitHubProxyConnectionInfo } from '../workspace/github-ro-proxy.js';
import { ensureDir } from '../utils/paths.js';

export interface SandboxEnvOptions {
  config: PeerBotConfig;
  sessionId: string;
  extraBinDirs?: string[];
  githubProxy?: GitHubProxyConnectionInfo | null;
}

/**
 * Constructs a strict whitelist environment for guest Agent subprocesses.
 * Never inherits arbitrary secrets (FEISHU_APP_SECRET, GH_TOKEN, SSH_AUTH_SOCK, KUBECONFIG, NPM_TOKEN, etc.)
 * from the host process, and enforces 18 GB Mac memory guardrails.
 */
export function buildSanitizedGuestEnv(opts: SandboxEnvOptions): Record<string, string> {
  const { config, sessionId, extraBinDirs = [] } = opts;
  const { sandboxHomeDir, cacheDir } = config.paths;

  const sessionTmpDir = ensureDir(path.join(sandboxHomeDir, 'tmp', sessionId));
  const xdgConfigHome = ensureDir(path.join(sandboxHomeDir, '.config'));
  const xdgStateHome = ensureDir(path.join(sandboxHomeDir, '.local', 'state'));
  const xdgCacheHome = ensureDir(path.join(cacheDir, 'xdg-cache'));
  const pnpmStoreDir = ensureDir(path.join(cacheDir, 'pnpm-store'));
  const npmCacheDir = ensureDir(path.join(cacheDir, 'npm-cache'));

  const realHome = os.homedir();
  const pathEntries = [
    path.join(sandboxHomeDir, 'bin'),
    ...extraBinDirs,
    path.join(realHome, '.local', 'bin'),
    path.join(realHome, 'Library', 'pnpm', 'bin'),
    path.join(realHome, 'Library', 'pnpm'),
    path.join(realHome, '.bun', 'bin'),
    path.join(realHome, '.cargo', 'bin'),
    path.join(realHome, '.pyenv', 'shims'),
    path.dirname(process.execPath),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const dedupedPath = [...new Set(pathEntries.filter(Boolean))].join(path.delimiter);

  const env: Record<string, string> = {
    PATH: dedupedPath,
    HOME: sandboxHomeDir,
    CODEX_HOME: path.join(sandboxHomeDir, '.codex'),
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_STATE_HOME: xdgStateHome,
    XDG_CACHE_HOME: xdgCacheHome,
    TMPDIR: sessionTmpDir,
    PNPM_STORE_DIR: pnpmStoreDir,
    npm_config_cache: npmCacheDir,
    npm_config_userconfig: path.join(sandboxHomeDir, '.npmrc'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(sandboxHomeDir, '.gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    CI: 'true',
    TERM: 'dumb',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    // 18 GB Mac local memory guardrails
    NODE_OPTIONS: `--max-old-space-size=${config.sandbox.maxOldSpaceSizeMb}`,
    DSH_GATE_CONCURRENCY: '1',
    DSH_OXLINT_THREADS: '2',
    RAYON_NUM_THREADS: '2',
    UV_THREADPOOL_SIZE: '4',
  };

  if (opts.githubProxy?.url && opts.githubProxy?.token) {
    env.PEER_BOT_GH_PROXY_URL = opts.githubProxy.url;
    env.PEER_BOT_GH_PROXY_TOKEN = opts.githubProxy.token;
  }

  // Optional proxy or custom LLM endpoint passthrough (never GitHub/Feishu/Cloud tokens)
  const safePassthroughKeys = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'all_proxy',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'GEMINI_API_KEY',
  ];

  for (const key of safePassthroughKeys) {
    const val = process.env[key];
    if (val && val.trim()) {
      env[key] = val.trim();
    }
  }

  return env;
}
