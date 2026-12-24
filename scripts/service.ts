import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { ensureDir } from '../src/utils/paths.js';

const SERVICE_LABEL = 'com.peer-bot.daemon';

function getPlistPath(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
}

function getGuiDomain(): string {
  const uid = process.getuid ? process.getuid() : Number(execFileSync('/usr/bin/id', ['-u'], { encoding: 'utf8' }).trim());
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

function buildPlistXml(): { plistXml: string; stdoutLog: string; stderrLog: string } {
  const config = loadConfig();
  ensureDir(config.paths.logsDir, 0o700);

  const entryJs = path.join(config.paths.projectRoot, 'dist', 'src', 'index.js');
  if (!fs.existsSync(entryJs)) {
    throw new Error(`未找到编译产物 ${entryJs}，请先执行 pnpm build。`);
  }

  const stdoutLog = path.join(config.paths.logsDir, 'launchd.out.log');
  const stderrLog = path.join(config.paths.logsDir, 'launchd.err.log');
  const realHome = os.homedir();
  const servicePath = [
    path.join(realHome, '.local', 'bin'),
    path.join(realHome, 'Library', 'pnpm', 'bin'),
    path.dirname(process.execPath),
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
    <string>${escapeXml(process.execPath)}</string>
    <string>--no-warnings=ExperimentalWarning</string>
    <string>${escapeXml(entryJs)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(config.paths.projectRoot)}</string>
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

  return { plistXml, stdoutLog, stderrLog };
}

function main(): void {
  const action = process.argv[2] || 'status';
  const plistPath = getPlistPath();
  const domain = getGuiDomain();
  const serviceTarget = `${domain}/${SERVICE_LABEL}`;

  if (action === 'install') {
    const { plistXml, stdoutLog, stderrLog } = buildPlistXml();
    ensureDir(path.dirname(plistPath));
    fs.writeFileSync(plistPath, plistXml, 'utf8');

    try {
      execFileSync('/bin/launchctl', ['bootout', serviceTarget], { stdio: 'ignore' });
    } catch {
      // not currently loaded
    }

    execFileSync('/bin/launchctl', ['bootstrap', domain, plistPath], { stdio: 'inherit' });
    execFileSync('/bin/launchctl', ['kickstart', '-k', serviceTarget], { stdio: 'inherit' });
    console.log(`✅ 已安装并启动 macOS 常驻服务: ${SERVICE_LABEL}`);
    console.log(`  - Plist: ${plistPath}`);
    console.log(`  - 标准日志: ${stdoutLog}`);
    console.log(`  - 错误日志: ${stderrLog}`);
    return;
  }

  if (action === 'restart') {
    execFileSync('/bin/launchctl', ['kickstart', '-k', serviceTarget], { stdio: 'inherit' });
    console.log(`🔄 已重启常驻服务: ${SERVICE_LABEL}`);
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
      console.log(
        `🟢 服务 ${SERVICE_LABEL}: state=${stateMatch?.[1]?.trim() ?? 'loaded'}, pid=${pidMatch?.[1] ?? 'N/A'}`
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

  throw new Error(`未知操作: ${action}（可选: install | restart | stop | status）`);
}

main();
