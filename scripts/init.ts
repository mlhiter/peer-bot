import fs from 'node:fs';
import path from 'node:path';
import { BrainStore } from '../src/brain/store.js';
import { loadConfig } from '../src/config.js';
import { prepareSandboxHome } from '../src/sandbox/home.js';
import { ensureDir } from '../src/utils/paths.js';

function main(): void {
  const config = loadConfig();

  ensureDir(config.paths.dataDir, 0o700);
  ensureDir(config.paths.activityDir, 0o700);
  ensureDir(config.paths.stateDir, 0o700);
  ensureDir(config.paths.reposDir, 0o700);
  ensureDir(config.paths.workspacesDir, 0o700);
  ensureDir(config.paths.logsDir, 0o700);

  const brain = new BrainStore(
    config.paths.brainDir,
    path.join(config.paths.templatesDir, 'brain')
  );
  brain.ensureInitialized();

  const sandboxStatus = prepareSandboxHome(config);

  if (!fs.existsSync(config.paths.configFile)) {
    const exampleYaml = path.join(config.paths.projectRoot, 'config.example.yaml');
    if (fs.existsSync(exampleYaml)) {
      fs.copyFileSync(exampleYaml, config.paths.configFile);
    }
  }

  const localEnvPath = path.join(config.paths.projectRoot, '.env');
  const envTemplatePath = path.join(config.paths.projectRoot, '.env.template');
  let createdEnv = false;
  if (!fs.existsSync(localEnvPath) && fs.existsSync(envTemplatePath)) {
    fs.copyFileSync(envTemplatePath, localEnvPath);
    createdEnv = true;
  }

  console.log('✅ peer-bot 本地目录与沙箱环境初始化完成！');
  console.log(`  - 运行期目录: ${config.paths.dataDir}`);
  console.log(`  - Brain 知识库 (Git 版本化): ${config.paths.brainDir}`);
  console.log(`  - 配置文件: ${config.paths.configFile}`);
  console.log(
    `  - 沙箱伪 HOME: ${sandboxStatus.sandboxHomeDir} (codexAuth=${sandboxStatus.codexAuthSynced}, agyAuth=${sandboxStatus.agyAuthSynced})`
  );
  if (createdEnv) {
    console.log(`  - 已从 .env.template 生成本地 .env，请填入 FEISHU_APP_ID / FEISHU_APP_SECRET`);
  }
  console.log('\n下一步建议：');
  console.log('  1. 编辑 .env 与 ~/.peer-bot/config.yaml（配置飞书凭证与 allowedRepos 白名单）');
  console.log('  2. 运行 `pnpm doctor` 验证沙箱硬隔离与工具链状态');
  console.log('  3. 可选运行 `pnpm brain:bootstrap --dry-run` 从历史 PR Review 生成初版 Brain');
  console.log('  4. 运行 `pnpm dev` 建立飞书 WebSocket 长连接');
}

main();
