import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig, type PeerBotConfig } from '../src/config.js';
import { ensureDir, resolveBinary } from '../src/utils/paths.js';

const SERVICE_LABEL = 'com.peer-bot.daemon';

function getPlistPath(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
}

function getGuiDomain(): string {
  const uid = process.getuid
    ? process.getuid()
    : Number(execFileSync('/usr/bin/id', ['-u'], { encoding: 'utf8' }).trim());
  return `gui/${uid}`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Prefers a stable symlink (e.g. `/opt/homebrew/bin/node`) over a version-pinned Cellar path
 * so routine `brew upgrade node` does not break the LaunchAgent plist.
 */
function resolveStableNodePath(): string {
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return process.execPath;
}

/**
 * Copies the compiled `dist/`, `templates/`, and production dependencies into a standalone
 * `~/.peer-bot/runtime/` directory so the LaunchAgent never depends on any git workspace.
 */
function syncStandaloneRuntime(config: PeerBotConfig): string {
  const sourceRoot = config.paths.projectRoot;
  const sourceDist = path.join(sourceRoot, 'dist');
  const sourceEntry = path.join(sourceDist, 'src', 'index.js');
  if (!fs.existsSync(sourceEntry)) {
    throw new Error(`未找到编译产物 ${sourceEntry}，请先执行 pnpm build。`);
  }

  const runtimeDir = ensureDir(config.paths.runtimeDir, 0o700);
  const targetDist = path.join(runtimeDir, 'dist');
  const targetTemplates = path.join(runtimeDir, 'templates');

  // Replace dist/ and templates/ cleanly
  fs.rmSync(targetDist, { recursive: true, force: true });
  fs.cpSync(sourceDist, targetDist, { recursive: true });

  const sourceTemplates = path.join(sourceRoot, 'templates');
  if (fs.existsSync(sourceTemplates)) {
    fs.rmSync(targetTemplates, { recursive: true, force: true });
    fs.cpSync(sourceTemplates, targetTemplates, { recursive: true });
  }

  // Copy package manifest & lockfile
  const pkgSrc = path.join(sourceRoot, 'package.json');
  const lockSrc = path.join(sourceRoot, 'pnpm-lock.yaml');
  const pkgDst = path.join(runtimeDir, 'package.json');
  const lockDst = path.join(runtimeDir, 'pnpm-lock.yaml');

  const prevLock = fs.existsSync(lockDst) ? fs.readFileSync(lockDst, 'utf8') : null;
  const nextLock = fs.existsSync(lockSrc) ? fs.readFileSync(lockSrc, 'utf8') : null;

  fs.copyFileSync(pkgSrc, pkgDst);
  if (fs.existsSync(lockSrc)) {
    fs.copyFileSync(lockSrc, lockDst);
  }

  // Migrate workspace .env into ~/.peer-bot/.env if present and not yet migrated
  const workspaceEnv = path.join(sourceRoot, '.env');
  const standaloneEnv = path.join(config.paths.dataDir, '.env');
  if (fs.existsSync(workspaceEnv) && !fs.existsSync(standaloneEnv)) {
    fs.copyFileSync(workspaceEnv, standaloneEnv);
    fs.chmodSync(standaloneEnv, 0o600);
  }

  // Install/update production node_modules in ~/.peer-bot/runtime when missing or lockfile changed
  const targetNodeModules = path.join(runtimeDir, 'node_modules');
  const needsProdInstall = !fs.existsSync(targetNodeModules) || prevLock !== nextLock;
  if (needsProdInstall) {
    const pnpmBin = resolveBinary(undefined, 'pnpm');
    if (pnpmBin) {
      execFileSync(
        pnpmBin,
        ['install', '--prod', '--frozen-lockfile', '--ignore-scripts'],
        {
          cwd: runtimeDir,
          stdio: 'inherit',
        }
      );
    } else {
      throw new Error('未找到 pnpm，无法在独立运行目录安装生产依赖。');
    }
  }

  return runtimeDir;
}

function buildPlistXml(config: PeerBotConfig, runtimeDir: string): {
  plistXml: string;
  stdoutLog: string;
  stderrLog: string;
  entryJs: string;
} {
  ensureDir(config.paths.logsDir, 0o700);

  const entryJs = path.join(runtimeDir, 'dist', 'src', 'index.js');
  if (!fs.existsSync(entryJs)) {
    throw new Error(`独立运行目录缺少入口文件 ${entryJs}`);
  }

  const nodePath = resolveStableNodePath();
  const stdoutLog = path.join(config.paths.logsDir, 'launchd.out.log');
  const stderrLog = path.join(config.paths.logsDir, 'launchd.err.log');
  const realHome = os.homedir();
  const servicePath = [
    path.join(realHome, '.local', 'bin'),
    path.join(realHome, 'Library', 'pnpm', 'bin'),
    path.dirname(nodePath),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].join(':');

  const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(SERVICE_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodePath)}</string>
    <string>--no-warnings=ExperimentalWarning</string>
    <string>${escapeXml(entryJs)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(runtimeDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${escapeXml(realHome)}</string>
    <key>PATH</key>
    <string>${escapeXml(servicePath)}</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrLog)}</string>
</dict>
</plist>
`;

  return { plistXml, stdoutLog, stderrLog, entryJs };
}

function waitUntilServiceUnloaded(serviceTarget: string, maxWaitMs = 4000): void {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      execFileSync('/bin/launchctl', ['print', serviceTarget], { stdio: 'ignore' });
      // Still loaded; brief synchronous wait before re-checking
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    } catch {
      return;
    }
  }
}

function installOrDeployService(config: PeerBotConfig, plistPath: string, domain: string, serviceTarget: string): void {
  const runtimeDir = syncStandaloneRuntime(config);
  const { plistXml, stdoutLog, stderrLog, entryJs } = buildPlistXml(config, runtimeDir);
  ensureDir(path.dirname(plistPath));
  fs.writeFileSync(plistPath, plistXml, 'utf8');

  try {
    execFileSync('/bin/launchctl', ['bootout', serviceTarget], { stdio: 'ignore' });
    waitUntilServiceUnloaded(serviceTarget);
  } catch {
    // not currently loaded
  }

  let bootstrapped = false;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      execFileSync('/bin/launchctl', ['bootstrap', domain, plistPath], { stdio: 'inherit' });
      bootstrapped = true;
      break;
    } catch (err) {
      lastErr = err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
    }
  }
  if (!bootstrapped) {
    throw lastErr;
  }
  execFileSync('/bin/launchctl', ['kickstart', '-k', serviceTarget], { stdio: 'inherit' });
  console.log(`✅ 已独立部署并启动 macOS 常驻服务: ${SERVICE_LABEL}`);
  console.log(`  - 独立运行目录: ${runtimeDir}（不依赖任何 git workspace）`);
  console.log(`  - 入口文件: ${entryJs}`);
  console.log(`  - Plist: ${plistPath}`);
  console.log(`  - 标准日志: ${stdoutLog}`);
  console.log(`  - 错误日志: ${stderrLog}`);
}

function main(): void {
  const action = process.argv[2] || 'status';
  const plistPath = getPlistPath();
  const domain = getGuiDomain();
  const serviceTarget = `${domain}/${SERVICE_LABEL}`;

  if (action === 'install' || action === 'deploy') {
    const config = loadConfig();
    installOrDeployService(config, plistPath, domain, serviceTarget);
    return;
  }

  if (action === 'restart') {
    const config = loadConfig();
    const runtimeDir = syncStandaloneRuntime(config);
    const { plistXml } = buildPlistXml(config, runtimeDir);
    const currentPlist = fs.existsSync(plistPath) ? fs.readFileSync(plistPath, 'utf8') : '';
    if (currentPlist !== plistXml) {
      installOrDeployService(config, plistPath, domain, serviceTarget);
      return;
    }
    execFileSync('/bin/launchctl', ['kickstart', '-k', serviceTarget], { stdio: 'inherit' });
    console.log(`🔄 已同步独立运行目录 (${runtimeDir}) 并重启常驻服务: ${SERVICE_LABEL}`);
    return;
  }

  if (action === 'stop') {
    try {
      execFileSync('/bin/launchctl', ['bootout', serviceTarget], { stdio: 'inherit' });
      console.log(`⏹ 已停止常驻服务: ${SERVICE_LABEL}`);
    } catch {
      console.log(`ℹ️ 服务当前未在运行: ${SERVICE_LABEL}`);
    }
    return;
  }

  if (action === 'status') {
    const config = loadConfig();
    try {
      const out = execFileSync('/bin/launchctl', ['print', serviceTarget], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stateMatch = /state = ([^\n]+)/.exec(out);
      const pidMatch = /pid = (\d+)/.exec(out);
      const cwdMatch = /working directory = ([^\n]+)/.exec(out);
      console.log(
        `🟢 服务 ${SERVICE_LABEL}: state=${stateMatch?.[1]?.trim() ?? 'loaded'}, pid=${pidMatch?.[1] ?? 'N/A'}, cwd=${cwdMatch?.[1]?.trim() ?? config.paths.runtimeDir}`
      );
    } catch {
      console.log(`⚪️ 服务 ${SERVICE_LABEL}: 未加载`);
    }

    const logFile = path.join(config.paths.logsDir, 'peer-bot.log');
    if (fs.existsSync(logFile)) {
      const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-12);
      console.log(`\n最近运行日志 (${logFile}):\n${lines.join('\n')}`);
    }
    return;
  }

  throw new Error(`未知操作: ${action}（可选: install | deploy | restart | stop | status）`);
}

main();
