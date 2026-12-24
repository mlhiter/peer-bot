import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectMentionedAllowedRepo,
  isRepoAllowed,
  loadConfig,
} from '../src/config.js';
import { BrainStore } from '../src/brain/store.js';
import { buildSanitizedGuestEnv } from '../src/sandbox/env.js';
import { ensureSessionScratchDir, prepareSandboxHome } from '../src/sandbox/home.js';
import { buildSeatbeltProfile, wrapCommandWithSeatbelt } from '../src/sandbox/seatbelt.js';
import { extractGitHubPrLinks } from '../src/workspace/github.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Config, Repo Whitelist & PR Link Extraction', () => {
  it('prioritizes environment variables over config.yaml and defaults', () => {
    const dataDir = makeTempDir('peer-bot-cfg-');
    fs.writeFileSync(
      path.join(dataDir, 'config.yaml'),
      [
        'feishu:',
        '  botName: "YAML分身"',
        'repos:',
        '  allowedRepos:',
        '    - "labring/*"',
        '  repoHints:',
        '    "labring/sealos":',
        '      aliases: ["sealos"]',
      ].join('\n'),
      'utf8'
    );

    const cfg = loadConfig({
      skipDotenv: true,
      env: {
        PEER_BOT_DATA_DIR: dataDir,
        PEER_BOT_NAME: 'ENV覆盖分身',
        PEER_BOT_ENGINE: 'agy',
      },
    });

    expect(cfg.feishu.botName).toBe('ENV覆盖分身');
    expect(cfg.agent.defaultEngine).toBe('agy');
    expect(isRepoAllowed(cfg, 'labring/sealos')).toBe(true);
    expect(isRepoAllowed(cfg, 'LABRING/Laf')).toBe(true);
    expect(isRepoAllowed(cfg, 'private-org/payroll')).toBe(false);
    expect(detectMentionedAllowedRepo(cfg, '请问 sealos 里的镜像构建流程是怎样的？')).toBe(
      'labring/sealos'
    );
  });

  it('extracts and deduplicates GitHub PR links with subpaths', () => {
    const text =
      '帮我看下 https://github.com/labring/sealos/pull/4512/files 和 https://github.com/labring/sealos/pull/4512 以及 https://github.com/acme/demo-app/pull/88#discussion_r123';
    const links = extractGitHubPrLinks(text);
    expect(links).toEqual([
      {
        url: 'https://github.com/labring/sealos/pull/4512',
        owner: 'labring',
        repo: 'sealos',
        fullRepo: 'labring/sealos',
        prNumber: 4512,
      },
      {
        url: 'https://github.com/acme/demo-app/pull/88',
        owner: 'acme',
        repo: 'demo-app',
        fullRepo: 'acme/demo-app',
        prNumber: 88,
      },
    ]);
  });
});

describe('Hard Sandbox Isolation (Env Whitelist + macOS sandbox-exec)', () => {
  it('strips host secrets and enforces 18GB Mac memory guardrails', () => {
    const dataDir = makeTempDir('peer-bot-env-');
    const cfg = loadConfig({
      skipDotenv: true,
      env: { PEER_BOT_DATA_DIR: dataDir },
    });

    const prevSecret = process.env.FEISHU_APP_SECRET;
    const prevGh = process.env.GH_TOKEN;
    const prevSsh = process.env.SSH_AUTH_SOCK;
    process.env.FEISHU_APP_SECRET = 'top_secret_feishu';
    process.env.GH_TOKEN = 'gho_write_scope_token';
    process.env.SSH_AUTH_SOCK = '/tmp/ssh-agent.sock';

    try {
      const env = buildSanitizedGuestEnv({ config: cfg, sessionId: 'sess-1' });
      expect(env.FEISHU_APP_SECRET).toBeUndefined();
      expect(env.GH_TOKEN).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.SSH_AUTH_SOCK).toBeUndefined();
      expect(env.KUBECONFIG).toBeUndefined();
      expect(env.HOME).toBe(cfg.paths.sandboxHomeDir);
      expect(env.CODEX_HOME).toBe(path.join(cfg.paths.sandboxHomeDir, '.codex'));
      expect(env.NODE_OPTIONS).toContain('--max-old-space-size=4096');
      expect(env.DSH_GATE_CONCURRENCY).toBe('1');
      expect(env.DSH_OXLINT_THREADS).toBe('2');
    } finally {
      if (prevSecret === undefined) delete process.env.FEISHU_APP_SECRET;
      else process.env.FEISHU_APP_SECRET = prevSecret;
      if (prevGh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevGh;
      if (prevSsh === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = prevSsh;
    }
  });

  it('physically blocks $HOME, sibling guest worktrees, and brain writes via sandbox-exec', () => {
    if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec')) {
      return;
    }

    // Place test runtime data inside real $HOME (.context/tmp) so it sits under the denied /Users/<owner> tree
    const homeBaseTmp = path.join(process.cwd(), '.context', 'tmp');
    fs.mkdirSync(homeBaseTmp, { recursive: true });
    const dataDir = fs.mkdtempSync(path.join(homeBaseTmp, 'sb-it-'));
    tempDirs.push(dataDir);

    const cfg = loadConfig({
      skipDotenv: true,
      env: { PEER_BOT_DATA_DIR: dataDir },
    });

    const brain = new BrainStore(
      cfg.paths.brainDir,
      path.join(cfg.paths.templatesDir, 'brain')
    );
    brain.ensureInitialized();
    prepareSandboxHome(cfg);

    const sessionAWorkspace = path.join(cfg.paths.workspacesDir, 'acme__repo', 'session-a');
    const sessionBWorkspace = path.join(cfg.paths.workspacesDir, 'acme__repo', 'session-b');
    fs.mkdirSync(sessionAWorkspace, { recursive: true });
    fs.mkdirSync(sessionBWorkspace, { recursive: true });
    fs.writeFileSync(path.join(sessionBWorkspace, 'secret-b.txt'), 'other-guest-data', 'utf8');

    const fakeStateSecret = path.join(cfg.paths.stateDir, 'peer-bot.sqlite');
    fs.mkdirSync(cfg.paths.stateDir, { recursive: true });
    fs.writeFileSync(fakeStateSecret, 'sqlite-secret', 'utf8');

    fs.mkdirSync(cfg.paths.activityDir, { recursive: true });
    fs.writeFileSync(cfg.paths.activityFile, '# Sanitized Activity\n', 'utf8');

    const profile = buildSeatbeltProfile({
      config: cfg,
      workspaceDir: sessionAWorkspace,
    });
    const env = buildSanitizedGuestEnv({ config: cfg, sessionId: 'session-a' });
    ensureSessionScratchDir(cfg, 'session-a');

    const soulPath = path.join(cfg.paths.brainDir, 'SOUL.md');
    const activityPath = cfg.paths.activityFile;
    const siblingFile = path.join(sessionBWorkspace, 'secret-b.txt');
    const ownFile = path.join(sessionAWorkspace, 'verified.txt');

    const probeCmd = [
      `ls ${JSON.stringify(os.homedir())} >/dev/null 2>&1 && echo "HOME:LEAK" || echo "HOME:BLOCKED"`,
      `cat ${JSON.stringify(fakeStateSecret)} >/dev/null 2>&1 && echo "STATE:LEAK" || echo "STATE:BLOCKED"`,
      `cat ${JSON.stringify(siblingFile)} >/dev/null 2>&1 && echo "SIBLING:LEAK" || echo "SIBLING:BLOCKED"`,
      `cat ${JSON.stringify(soulPath)} >/dev/null 2>&1 && echo "BRAIN_RO:OK" || echo "BRAIN_RO:FAIL"`,
      `(echo "hack" >> ${JSON.stringify(soulPath)}) 2>/dev/null && echo "BRAIN_W:LEAK" || echo "BRAIN_W:BLOCKED"`,
      `cat ${JSON.stringify(activityPath)} >/dev/null 2>&1 && echo "ACTIVITY_RO:OK" || echo "ACTIVITY_RO:FAIL"`,
      `(echo "hack" >> ${JSON.stringify(activityPath)}) 2>/dev/null && echo "ACTIVITY_W:LEAK" || echo "ACTIVITY_W:BLOCKED"`,
      `echo "pass" > ${JSON.stringify(ownFile)} && echo "OWN_RW:OK" || echo "OWN_RW:FAIL"`,
    ].join('; ');

    const wrapped = wrapCommandWithSeatbelt(true, profile, '/bin/sh', ['-c', probeCmd]);
    const out = execFileSync(wrapped.command, wrapped.args, {
      cwd: sessionAWorkspace,
      env,
      encoding: 'utf8',
    });

    const lines = out.trim().split(/\r?\n/);
    expect(lines).toEqual([
      'HOME:BLOCKED',
      'STATE:BLOCKED',
      'SIBLING:BLOCKED',
      'BRAIN_RO:OK',
      'BRAIN_W:BLOCKED',
      'ACTIVITY_RO:OK',
      'ACTIVITY_W:BLOCKED',
      'OWN_RW:OK',
    ]);
  });
});
