import fs from 'node:fs';
import path from 'node:path';
import * as Lark from '@larksuiteoapi/node-sdk';
import { loadConfig } from '../src/config.js';
import { ensureDir } from '../src/utils/paths.js';

function upsertEnvVar(envContent: string, key: string, value: string): string {
  const lineRegex = new RegExp(`^${key}=.*$`, 'm');
  const newLine = `${key}=${value}`;
  if (lineRegex.test(envContent)) {
    return envContent.replace(lineRegex, newLine);
  }
  return `${envContent.trimEnd()}\n${newLine}\n`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let urlFile: string | undefined;
  let botNameOverride: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url-file' && argv[i + 1]) {
      urlFile = path.resolve(argv[++i]!);
    } else if (arg === '--name' && argv[i + 1]) {
      botNameOverride = argv[++i]!.trim();
    }
  }

  const config = loadConfig();
  const ownerLabel =
    config.owner.name && config.owner.name !== '主人' ? config.owner.name : '{user}';
  const presetName =
    botNameOverride ||
    (config.feishu.botName && config.feishu.botName !== '技术分身'
      ? config.feishu.botName
      : `${ownerLabel}的技术分身`);

  console.log(`🚀 正在向飞书开放平台申请一键创建个人智能体分身应用 (${presetName})...`);

  const result = await Lark.registerApp({
    source: 'peer-bot',
    createOnly: true,
    appPreset: {
      name: presetName,
      desc: '运行在 Mac 本地的个人技术分身：支持 PR 隔离本地验证、多轮代码探讨与拍板回流',
    },
    addons: {
      scopes: {
        tenant: [
          'im:message',
          'im:message.p2p_msg:readonly',
          'im:message.group_at_msg:readonly',
          'im:message:send_as_bot',
          'contact:user.base:readonly',
        ],
      },
      events: {
        items: {
          tenant: ['im.message.receive_v1'],
        },
      },
      callbacks: {
        items: ['card.action.trigger'],
      },
    },
    onQRCodeReady: ({ url, expireIn }) => {
      if (urlFile) {
        ensureDir(path.dirname(urlFile));
        fs.writeFileSync(urlFile, url, 'utf8');
      }
      console.log(`\n👉 请在已登录飞书的浏览器或手机飞书中打开以下链接确认创建（有效期 ${expireIn}s）：\n`);
      console.log(url);
      console.log('');
    },
  });

  ensureDir(config.paths.dataDir, 0o700);
  const envPath = path.join(config.paths.dataDir, '.env');
  const templatePath = path.join(config.paths.projectRoot, '.env.template');
  let envText = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, 'utf8')
    : fs.existsSync(templatePath)
      ? fs.readFileSync(templatePath, 'utf8')
      : '';

  envText = upsertEnvVar(envText, 'FEISHU_APP_ID', result.client_id);
  envText = upsertEnvVar(envText, 'FEISHU_APP_SECRET', result.client_secret);
  if (result.user_info?.tenant_brand === 'lark' || result.user_info?.tenant_brand === 'feishu') {
    envText = upsertEnvVar(envText, 'FEISHU_DOMAIN', result.user_info.tenant_brand);
  }
  if (result.user_info?.open_id) {
    envText = upsertEnvVar(envText, 'PEER_BOT_OWNER_OPEN_ID', result.user_info.open_id);
  }

  fs.writeFileSync(envPath, envText, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(envPath, 0o600);

  // Never print client_secret to stdout!
  console.log(`✅ 飞书应用创建并绑定成功！`);
  console.log(`  - App ID: ${result.client_id}`);
  if (result.user_info?.open_id) {
    console.log(`  - 主人 Open ID: ${result.user_info.open_id}`);
  }
  console.log(`  - 凭证已安全写入: ${envPath} (mode 0600)`);
}

main().catch((err) => {
  console.error('❌ 飞书应用注册失败:', err);
  process.exit(1);
});
