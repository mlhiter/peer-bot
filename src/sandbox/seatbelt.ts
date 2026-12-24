import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PeerBotConfig } from '../config.js';
import { resolveBinary, safeRealpath } from '../utils/paths.js';

export interface SeatbeltProfileInput {
  config: PeerBotConfig;
  workspaceDir: string;
  bareRepoDir?: string | null;
  gitWorktreeAdminDir?: string | null;
  additionalReadOnlyPaths?: string[];
  additionalReadWritePaths?: string[];
}

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function collectAncestorDirs(targetPath: string, stopAt = '/'): string[] {
  const ancestors: string[] = [];
  let current = path.dirname(path.resolve(targetPath));
  while (current && current !== stopAt && current !== path.dirname(current)) {
    ancestors.push(current);
    current = path.dirname(current);
  }
  return ancestors;
}

/**
 * Discovers read-only binary installation directories located inside $HOME
 * (e.g., ~/.codex/packages when ~/.local/bin/codex is a symlink, ~/Library/pnpm/global, etc.)
 * without exposing any adjacent private config/session folders.
 */
export function discoverHomeToolchainReadOnlyPaths(config: PeerBotConfig): string[] {
  const realHome = safeRealpath(os.homedir());
  const candidates = new Set<string>();

  const staticHomeToolchainDirs = [
    path.join(realHome, '.local', 'bin'),
    path.join(realHome, '.local', 'share'),
    path.join(realHome, '.codex', 'packages'),
    path.join(realHome, '.gemini', 'antigravity-cli', 'bin'),
    path.join(realHome, '.gemini', 'antigravity-cli', 'builtin'),
    path.join(realHome, 'Library', 'pnpm', 'bin'),
    path.join(realHome, 'Library', 'pnpm', 'global'),
    path.join(realHome, 'Library', 'pnpm', 'nodejs'),
    path.join(realHome, '.nvm', 'versions'),
    path.join(realHome, '.pyenv', 'shims'),
    path.join(realHome, '.pyenv', 'versions'),
    path.join(realHome, '.bun', 'bin'),
    path.join(realHome, '.cargo', 'bin'),
    path.join(realHome, '.rustup', 'toolchains'),
  ];

  for (const dir of staticHomeToolchainDirs) {
    if (fs.existsSync(dir)) {
      candidates.add(safeRealpath(dir));
    }
  }

  // Follow binary symlinks for codex & agy to make sure their Mach-O / release bundle dirs are readable
  const codexBin = resolveBinary(config.agent.codexBin, 'codex');
  if (codexBin) {
    candidates.add(path.dirname(codexBin));
    const realCodex = safeRealpath(codexBin);
    // e.g. ~/.codex/packages/standalone/releases/<ver>/bin/codex -> allow release root
    const releaseRoot = path.resolve(path.dirname(realCodex), '..');
    if (releaseRoot.startsWith(realHome) && releaseRoot !== realHome && !releaseRoot.endsWith('/.codex')) {
      candidates.add(releaseRoot);
    } else {
      candidates.add(path.dirname(realCodex));
    }
  }

  const agyBin = resolveBinary(config.agent.agyBin, 'agy');
  if (agyBin) {
    candidates.add(path.dirname(agyBin));
    candidates.add(path.dirname(safeRealpath(agyBin)));
  }

  for (const extra of config.sandbox.extraReadOnlyPaths) {
    if (fs.existsSync(extra)) {
      candidates.add(safeRealpath(extra));
    }
  }

  // Never accidentally allow the entire realHome, ~/.ssh, ~/.kube, ~/.codex root, or ~/.gemini root
  const forbiddenExactRoots = new Set([
    realHome,
    path.join(realHome, '.ssh'),
    path.join(realHome, '.kube'),
    path.join(realHome, '.aws'),
    path.join(realHome, '.codex'),
    path.join(realHome, '.gemini'),
    path.join(realHome, '.gemini', 'antigravity-cli'),
    path.join(realHome, '.claude'),
    path.join(realHome, '.config'),
  ]);

  return [...candidates].filter((p) => !forbiddenExactRoots.has(p));
}

/**
 * Generates a macOS `sandbox-exec` SBPL profile that physically denies reading or writing
 * the owner's `$HOME` directory (`~/.ssh`, `~/.kube`, `~/.codex`, `~/.npmrc`, `~/Desktop`,
 * `~/conductor`, `~/.peer-bot/state`, etc.), while explicitly whitelisting:
 * - Read-only: `~/.peer-bot/brain`, bare git object cache, and required toolchain binary paths
 * - Read-write: session worktree, worktree git index dir, `~/.peer-bot/sandbox-home`, `~/.peer-bot/cache`
 */
export function buildSeatbeltProfile(input: SeatbeltProfileInput): string {
  const realHome = safeRealpath(os.homedir());
  const rawHome = path.resolve(os.homedir());
  const homeRoots = [...new Set([realHome, rawHome])];

  const readOnlySubpaths = new Set<string>([
    safeRealpath(input.config.paths.brainDir),
    ...discoverHomeToolchainReadOnlyPaths(input.config),
    ...(input.additionalReadOnlyPaths ?? []).map(safeRealpath),
  ]);

  if (input.config.activity.enabled && fs.existsSync(input.config.paths.activityDir)) {
    readOnlySubpaths.add(safeRealpath(input.config.paths.activityDir));
  }

  if (input.bareRepoDir && fs.existsSync(input.bareRepoDir)) {
    readOnlySubpaths.add(safeRealpath(input.bareRepoDir));
  }

  const readWriteSubpaths = new Set<string>([
    safeRealpath(input.config.paths.sandboxHomeDir),
    safeRealpath(input.config.paths.cacheDir),
    safeRealpath(input.workspaceDir),
    ...(input.additionalReadWritePaths ?? []).map(safeRealpath),
  ]);

  if (input.gitWorktreeAdminDir && fs.existsSync(input.gitWorktreeAdminDir)) {
    readWriteSubpaths.add(safeRealpath(input.gitWorktreeAdminDir));
  }

  // Collect ancestor directories so getcwd() / realpath() can stat() path components
  // without permitting directory listing (file-read-data) on /Users/<owner>.
  const metadataLiterals = new Set<string>(['/Users', ...homeRoots]);
  for (const p of [...readOnlySubpaths, ...readWriteSubpaths]) {
    for (const anc of collectAncestorDirs(p)) {
      metadataLiterals.add(anc);
    }
  }

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    ';; Hard-block owner home directory by default',
  ];

  for (const h of homeRoots) {
    lines.push(`(deny file-read* file-write* (subpath "${escapeSbplString(h)}"))`);
  }

  lines.push(';; Allow stat() on ancestor path literals for getcwd/realpath traversal');
  lines.push('(allow file-read-metadata');
  for (const lit of [...metadataLiterals].sort()) {
    lines.push(`  (literal "${escapeSbplString(lit)}")`);
  }
  lines.push(')');

  lines.push(';; Read-only whitelisted paths (brain/*.md, bare repo objects, CLI binaries)');
  lines.push('(allow file-read*');
  for (const ro of [...readOnlySubpaths].sort()) {
    lines.push(`  (subpath "${escapeSbplString(ro)}")`);
  }
  lines.push(')');

  lines.push(';; Read-write whitelisted paths (isolated session worktree, sandbox-home, cache)');
  lines.push('(allow file-read* file-write*');
  for (const rw of [...readWriteSubpaths].sort()) {
    lines.push(`  (subpath "${escapeSbplString(rw)}")`);
  }
  lines.push(')');

  return `${lines.join('\n')}\n`;
}

export function wrapCommandWithSeatbelt(
  enabled: boolean,
  profile: string,
  command: string,
  args: string[]
): { command: string; args: string[] } {
  if (!enabled || process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec')) {
    return { command, args };
  }
  return {
    command: '/usr/bin/sandbox-exec',
    args: ['-p', profile, command, ...args],
  };
}
