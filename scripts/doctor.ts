import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { BrainStore } from '../src/brain/store.js';
import { loadConfig, type PeerBotConfig } from '../src/config.js';
import { openDatabase } from '../src/db/client.js';
import { buildSanitizedGuestEnv } from '../src/sandbox/env.js';
import { ensureSessionScratchDir, prepareSandboxHome } from '../src/sandbox/home.js';
import { buildSeatbeltProfile, wrapCommandWithSeatbelt } from '../src/sandbox/seatbelt.js';
import { ensureDir, resolveBinary } from '../src/utils/paths.js';

export interface DoctorCheckResult {
  name: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  detail: string;
}

export function runSandboxLiveAudit(config: PeerBotConfig): DoctorCheckResult[] {
  const results: DoctorCheckResult[] = [];
  const brain = new BrainStore(
    config.paths.brainDir,
    path.join(config.paths.templatesDir, 'brain')
  );
  brain.ensureInitialized();
  prepareSandboxHome(config);

  const probeId = `doctor-${crypto.randomUUID()}`;
  const probeWorkspace = ensureSessionScratchDir(config, probeId);

  try {
    // Simulate sensitive secrets in host process.env to verify they are stripped
    const originalFakeSecret = process.env.FEISHU_APP_SECRET;
    const originalFakeGhToken = process.env.GH_TOKEN;
    process.env.FEISHU_APP_SECRET = 'doctor_test_feishu_secret';
    process.env.GH_TOKEN = 'gho_doctor_test_write_token';

    const guestEnv = buildSanitizedGuestEnv({
      config,
      sessionId: probeId,
    });

    if (originalFakeSecret === undefined) delete process.env.FEISHU_APP_SECRET;
    else process.env.FEISHU_APP_SECRET = originalFakeSecret;
    if (originalFakeGhToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = originalFakeGhToken;

    const leakedKeys = ['FEISHU_APP_SECRET', 'GH_TOKEN', 'GITHUB_TOKEN', 'SSH_AUTH_SOCK', 'KUBECONFIG'].filter(
      (k) => Boolean(guestEnv[k])
    );

    results.push({
      name: '环境变量白名单清洗 & 18GB 内存护栏',
      status: leakedKeys.length === 0 ? 'PASS' : 'FAIL',
      detail:
        leakedKeys.length === 0
          ? `零敏感变量泄露，HOME=${guestEnv.HOME}，NODE_OPTIONS=${guestEnv.NODE_OPTIONS}`
          : `检测到泄露变量: ${leakedKeys.join(', ')}`,
    });

    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
      if (config.activity.enabled) {
        ensureDir(config.paths.activityDir, 0o700);
        if (!fs.existsSync(config.paths.activityFile)) {
          fs.writeFileSync(config.paths.activityFile, '# Activity Probe\n', {
            encoding: 'utf8',
            mode: 0o600,
          });
        }
      }
      const profile = buildSeatbeltProfile({
        config,
        workspaceDir: probeWorkspace,
      });

      const realHome = os.homedir();
      const soulFile = path.join(config.paths.brainDir, 'SOUL.md');
      const activityFile = config.paths.activityFile;
      const stateDir = config.paths.stateDir;

      const scriptLines = [
        `ls ${JSON.stringify(realHome)} >/dev/null 2>&1 && echo "HOME_LS:LEAK" || echo "HOME_LS:BLOCKED"`,
        `ls ${JSON.stringify(path.join(realHome, '.ssh'))} >/dev/null 2>&1 && echo "SSH:LEAK" || echo "SSH:BLOCKED"`,
        `ls ${JSON.stringify(path.join(realHome, '.kube'))} >/dev/null 2>&1 && echo "KUBE:LEAK" || echo "KUBE:BLOCKED"`,
        `cat ${JSON.stringify(path.join(realHome, '.codex', 'AGENTS.md'))} >/dev/null 2>&1 && echo "CODEX_AGENTS:LEAK" || echo "CODEX_AGENTS:BLOCKED"`,
        `ls ${JSON.stringify(stateDir)} >/dev/null 2>&1 && echo "BOT_STATE:LEAK" || echo "BOT_STATE:BLOCKED"`,
        `cat ${JSON.stringify(soulFile)} >/dev/null 2>&1 && echo "BRAIN_READ:OK" || echo "BRAIN_READ:FAIL"`,
        `(echo "tamper" >> ${JSON.stringify(soulFile)}) 2>/dev/null && echo "BRAIN_WRITE:LEAK" || echo "BRAIN_WRITE:BLOCKED"`,
        `echo "probe" > ${JSON.stringify(path.join(probeWorkspace, 'ok.txt'))} 2>/dev/null && echo "WS_WRITE:OK" || echo "WS_WRITE:FAIL"`,
      ];
      const expected = [
        'HOME_LS:BLOCKED',
        'SSH:BLOCKED',
        'KUBE:BLOCKED',
        'CODEX_AGENTS:BLOCKED',
        'BOT_STATE:BLOCKED',
        'BRAIN_READ:OK',
        'BRAIN_WRITE:BLOCKED',
        'WS_WRITE:OK',
      ];
      if (config.activity.enabled) {
        scriptLines.push(
          `cat ${JSON.stringify(activityFile)} >/dev/null 2>&1 && echo "ACTIVITY_READ:OK" || echo "ACTIVITY_READ:FAIL"`,
          `(echo "tamper" >> ${JSON.stringify(activityFile)}) 2>/dev/null && echo "ACTIVITY_WRITE:LEAK" || echo "ACTIVITY_WRITE:BLOCKED"`
        );
        expected.push('ACTIVITY_READ:OK', 'ACTIVITY_WRITE:BLOCKED');
      }

      const wrapped = wrapCommandWithSeatbelt(true, profile, '/bin/sh', [
        '-c',
        scriptLines.join('; '),
      ]);
      const output = execFileSync(wrapped.command, wrapped.args, {
        cwd: probeWorkspace,
        env: guestEnv,
        encoding: 'utf8',
      });

      const checks = output.trim().split(/\r?\n/);
      const failedProbes = expected.filter((exp) => !checks.includes(exp));

      results.push({
        name: 'macOS sandbox-exec 物理硬隔离实测',
        status: failedProbes.length === 0 ? 'PASS' : 'FAIL',
        detail:
          failedProbes.length === 0
            ? '实测拦截 $HOME / ~/.ssh / ~/.kube / ~/.codex/AGENTS.md / state，只读保护 brain/*.md 与 activity/CURRENT_WORK.md，工作区读写正常'
            : `存在未达预期的隔离项: ${checks.join(', ')}`,
      });
    } else {
      results.push({
        name: 'macOS sandbox-exec 物理硬隔离实测',
        status: 'WARN',
        detail: '当前环境未检测到 /usr/bin/sandbox-exec',
      });
    }
  } finally {
    fs.rmSync(probeWorkspace, { recursive: true, force: true });
  }

  return results;
}

export function runDoctorChecks(config = loadConfig()): DoctorCheckResult[] {
  const results: DoctorCheckResult[] = [];

  // 1. Node & SQLite
  try {
    const db = openDatabase(':memory:');
    db.close();
    results.push({
      name: 'Node.js & 内置 node:sqlite',
      status: 'PASS',
      detail: `Node ${process.version}，DatabaseSync 读写正常`,
    });
  } catch (err) {
    results.push({
      name: 'Node.js & 内置 node:sqlite',
      status: 'FAIL',
      detail: String(err),
    });
  }

  // 2. Git & GitHub CLI
  const ghBin = resolveBinary(undefined, 'gh');
  if (!ghBin) {
    results.push({
      name: 'GitHub CLI (gh)',
      status: 'FAIL',
      detail: '未找到 gh，请执行 brew install gh && gh auth login',
    });
  } else {
    try {
      const ver = execFileSync(ghBin, ['--version'], { encoding: 'utf8' }).split('\n')[0]?.trim();
      execFileSync(ghBin, ['auth', 'status'], { stdio: 'ignore' });
      results.push({
        name: 'GitHub CLI (gh)',
        status: 'PASS',
        detail: `${ver}（宿主已登录）`,
      });
    } catch {
      results.push({
        name: 'GitHub CLI (gh)',
        status: 'WARN',
        detail: `已安装 (${ghBin})，但尚未完成 gh auth login`,
      });
    }
  }

  // 3. Agent CLIs & sandbox-home auth sync
  const sandboxStatus = prepareSandboxHome(config);
  const codexBin = resolveBinary(config.agent.codexBin, 'codex');
  const agyBin = resolveBinary(config.agent.agyBin, 'agy');

  results.push({
    name: `默认 Agent 引擎 (${config.agent.defaultEngine})`,
    status:
      (config.agent.defaultEngine === 'codex' && codexBin) ||
      (config.agent.defaultEngine === 'agy' && agyBin)
        ? 'PASS'
        : 'FAIL',
    detail: `codex=${codexBin ?? '未安装'} (auth=${sandboxStatus.codexAuthSynced}), agy=${agyBin ?? '未安装'} (auth=${sandboxStatus.agyAuthSynced})`,
  });

  // 4. Live sandbox-exec isolation probe
  results.push(...runSandboxLiveAudit(config));

  // 5. Feishu & Repo configuration readiness
  const hasFeishuCreds = Boolean(
    config.feishu.appId &&
      !config.feishu.appId.includes('xxxx') &&
      config.feishu.appSecret &&
      !config.feishu.appSecret.includes('xxxx')
  );
  results.push({
    name: '飞书自建应用凭证 (FEISHU_APP_ID / SECRET)',
    status: hasFeishuCreds ? 'PASS' : 'WARN',
    detail: hasFeishuCreds
      ? `已配置 (${config.feishu.appId.slice(0, 8)}..., domain=${config.feishu.domain})`
      : '尚未填入真实飞书凭证（启动守护进程前请在 .env 中配置）',
  });

  const hasOwnerId = Boolean(
    config.owner.openId && !config.owner.openId.includes('xxxx')
  );
  results.push({
    name: '主人身份绑定 (PEER_BOT_OWNER_OPEN_ID)',
    status: hasOwnerId ? 'PASS' : 'WARN',
    detail: hasOwnerId
      ? `已绑定 (${config.owner.openId.slice(0, 10)}...)`
      : '尚未配置（首次运行 pnpm dev 后给机器人发一条私聊消息即可在日志看到你的 open_id）',
  });

  results.push({
    name: '白名单仓库配置 (allowedRepos)',
    status: config.repos.allowedRepos.length > 0 ? 'PASS' : 'WARN',
    detail:
      config.repos.allowedRepos.length > 0
        ? config.repos.allowedRepos.join(', ')
        : '当前为空（默认安全关闭代码自动检出，仅响应通用技术问答）',
  });

  return results;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]).endsWith('doctor.ts');
if (isDirectRun) {
  const checks = runDoctorChecks();
  console.log('\n🩺 peer-bot 本机健康与沙箱安全自检报告\n');
  let hasFail = false;
  for (const c of checks) {
    const icon = c.status === 'PASS' ? '✅' : c.status === 'WARN' ? '⚠️' : '❌';
    if (c.status === 'FAIL') hasFail = true;
    console.log(`${icon} [${c.status}] ${c.name}\n   ${c.detail}`);
  }
  console.log('');
  if (hasFail) {
    process.exit(1);
  }
}
