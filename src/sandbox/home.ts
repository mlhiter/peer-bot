import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PeerBotConfig } from '../config.js';
import { ensureDir } from '../utils/paths.js';
import { renderPeerGhCliScript } from '../workspace/github-ro-proxy.js';

function syncAuthFileIfPresent(srcPath: string, destPath: string): boolean {
  if (!fs.existsSync(srcPath)) return false;
  ensureDir(path.dirname(destPath), 0o700);

  const srcStat = fs.statSync(srcPath);
  const destExists = fs.existsSync(destPath);
  if (!destExists || fs.statSync(destPath).mtimeMs < srcStat.mtimeMs) {
    fs.copyFileSync(srcPath, destPath);
    fs.chmodSync(destPath, 0o600);
  }
  return true;
}

export interface SandboxHomeStatus {
  sandboxHomeDir: string;
  codexAuthSynced: boolean;
  agyAuthSynced: boolean;
}

/**
 * Provisions an isolated `~/.peer-bot/sandbox-home` directory with ONLY minimal
 * CLI authentication files and sanitized, zero-MCP, zero-hook configurations.
 * Never copies owner's AGENTS.md, GEMINI.md, chat history, skills, memories, or SSH/Kube credentials.
 */
export function prepareSandboxHome(config: PeerBotConfig): SandboxHomeStatus {
  const { sandboxHomeDir, cacheDir } = config.paths;
  const realHome = os.homedir();

  ensureDir(sandboxHomeDir, 0o700);
  ensureDir(cacheDir, 0o700);
  ensureDir(path.join(sandboxHomeDir, 'tmp'), 0o700);
  ensureDir(path.join(sandboxHomeDir, 'scratch'), 0o700);
  const sandboxBinDir = ensureDir(path.join(sandboxHomeDir, 'bin'), 0o700);

  // Install read-only GitHub query proxy CLI (`peer-gh`) into sandbox PATH
  const peerGhPath = path.join(sandboxBinDir, 'peer-gh');
  fs.writeFileSync(peerGhPath, renderPeerGhCliScript(), { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(peerGhPath, 0o755);

  // Clean .npmrc (blocks fallback to real ~/.npmrc token)
  const npmrcPath = path.join(sandboxHomeDir, '.npmrc');
  fs.writeFileSync(npmrcPath, 'audit=false\nfund=false\nupdate-notifier=false\n', {
    encoding: 'utf8',
    mode: 0o600,
  });

  // Clean .gitconfig (no credential helpers, safe.directory enabled for detached worktrees)
  const gitconfigPath = path.join(sandboxHomeDir, '.gitconfig');
  fs.writeFileSync(
    gitconfigPath,
    ['[user]', '\tname = peer-bot-sandbox', '\temail = sandbox@peer-bot.local', '[safe]', '\tdirectory = *', ''].join(
      '\n'
    ),
    { encoding: 'utf8', mode: 0o600 }
  );

  // 1. Codex isolated CODEX_HOME
  const sandboxCodexDir = ensureDir(path.join(sandboxHomeDir, '.codex'), 0o700);
  const codexAuthSynced = syncAuthFileIfPresent(
    path.join(realHome, '.codex', 'auth.json'),
    path.join(sandboxCodexDir, 'auth.json')
  );

  const codexConfigLines = [
    '# Auto-generated clean config for peer-bot guest sandbox',
    'approval_policy = "never"',
    'sandbox_mode = "workspace-write"',
  ];
  if (config.agent.model && config.agent.defaultEngine === 'codex') {
    codexConfigLines.push(`model = ${JSON.stringify(config.agent.model)}`);
  }
  fs.writeFileSync(
    path.join(sandboxCodexDir, 'config.toml'),
    `${codexConfigLines.join('\n')}\n`,
    { encoding: 'utf8', mode: 0o600 }
  );

  // 2. AGY isolated ~/.gemini/antigravity-cli
  const sandboxGeminiDir = ensureDir(path.join(sandboxHomeDir, '.gemini'), 0o700);
  const sandboxAgyDir = ensureDir(path.join(sandboxGeminiDir, 'antigravity-cli'), 0o700);
  const agyAuthSynced = syncAuthFileIfPresent(
    path.join(realHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    path.join(sandboxAgyDir, 'antigravity-oauth-token')
  );

  fs.writeFileSync(path.join(sandboxGeminiDir, 'settings.json'), '{}\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.writeFileSync(path.join(sandboxAgyDir, 'settings.json'), '{}\n', {
    encoding: 'utf8',
    mode: 0o600,
  });

  return {
    sandboxHomeDir,
    codexAuthSynced,
    agyAuthSynced,
  };
}

export function ensureSessionScratchDir(config: PeerBotConfig, sessionId: string): string {
  return ensureDir(path.join(config.paths.sandboxHomeDir, 'scratch', sessionId), 0o700);
}
