# `peer-bot` — 运行在 Mac 本地的开放式个人技术分身飞书 Bot

`peer-bot` 是一个运行在开发者各自 Mac 本机、通过飞书开放平台 **WebSocket 长连接**接入（无需云服务器与公网域名）的个人技术分身。

它把以往低效的「同事发飞书 → 等你看到 → 手动把链接喂给本地 Agent → 复制粘贴回复 → 尴尬催合」链路，变成**同事直接私聊你的分身完成真实本地验证、多轮代码探讨与 30 秒拍板闭环**。

---

## 核心特性

1. **开放式会话（拒绝死板单一流水线）**
   - 同事在飞书私聊里既可以直接丢 GitHub PR 链接触发**独立 `git worktree` 本地验证 + Code Review**，也可以在同一会话中自由询问代码设计、历史背景与踩坑经验。
   - 底层复用本机 `codex` / `agy`（Antigravity CLI）的会话续聊能力；当同事修改代码 Push 新提交后，直接说“改好了再看下”或点击卡片 **「🔄 增量复查最新 Push」**，自动提取 `old_sha..new_sha` 增量 diff 在原会话续聊复查。
2. **一 Bot 两视角（按 `sender_open_id` 严格分流）**
   - **访客模式**：多轮私聊续聊、1Hz 节流实时更新执行进度卡片、完成后一键 **「🙋 转给本人确认」**。
   - **主人模式**：
     - 接收 **30 秒看完的终态简报卡**（含风险分级、核心结论、实际本地验证命令与待拍板点）；
     - 直接在飞书中 **「引用回复」** 简报卡（或提醒卡），拍板意见自动回流给发起同事并同步写入分身上下文；
     - 卡片按钮 **一键将可复用判断沉淀进 `brain/*.md`**（底层自动本地 Git 提交，支持卡片一键 `git revert` 撤销）；
     - 支持 `/pause [原因]`、`/resume`、`/status`、`/learn <规则>` 控制本机接单；
     - 内置**超时温和提醒**：工作日活跃时段自动巡检待拍板简报，**提醒前先调 `gh pr view` 实时校验，自动静默跳过已合并（`MERGED`）或已关闭（`CLOSED`）的 PR**，替发起同事消除催合负担。
3. **四层隐私硬隔离 + 18GB Mac 资源护栏**
   - **宿主与沙箱凭据分离**：宿主代为执行 `gh` PR 查询与 `git fetch`，访客沙箱子进程**零 `GH_TOKEN` / `FEISHU_APP_SECRET` / `SSH_AUTH_SOCK` / `KUBECONFIG` 注入**，从根源杜绝远端写操作。
   - **工作区物理隔离**：访客任务仅在 `~/.peer-bot/workspaces/<repo>/<session-id>` 独立临时 `git worktree` 中执行，绝不触碰主人正在开发的任何工作目录。
   - **独立 `sandbox-home` + 禁用共享 Daemon**：强制附加 `codex --no-daemon` / `agy --no-server --disable-slash-commands`，防止子进程通过本机后台 Daemon 逃逸沙箱，彻底隔离主人的个人聊天历史与全局配置。
   - **macOS `sandbox-exec` (Seatbelt) 围栏**：默认封锁整个 `/Users/<owner>`（含 `~/.ssh`、`~/.kube`、`~/.npmrc` 等），仅只读挂载 `~/.peer-bot/brain/*.md` 与必要工具链二进制，仅读写开放当前会话 `worktree` 与 `sandbox-home`。
   - **资源护栏**：全局串行队列（`concurrency = 1`）+ 总超时/空闲看门狗 + 进程组级强杀回收 + 子进程内存/并发线程限制（`NODE_OPTIONS`、`DSH_GATE_CONCURRENCY=1`、`DSH_OXLINT_THREADS=2`）。
4. **冷启动脚本（`pnpm brain:bootstrap`）**
   - 自动通过 GitHub GraphQL 拉取主人历史发表的 PR Review 评论，过滤低信息量短评后语义聚类生成初版 `~/.peer-bot/brain/{SOUL,REDLINES,PREFS,LESSONS}.md`。

---

## 快速开始

### 1. 安装依赖与初始化本机目录
```bash
pnpm install
pnpm onboard
```
`pnpm onboard`（或 `pnpm run init`）会自动创建 `~/.peer-bot/`（含本地 Git 版本化的 `brain/`、隔离 `sandbox-home/`、`config.yaml`）并在项目根目录生成 `.env`。

### 2. 一键创建并绑定飞书个人分身机器人（无需公网域名）

直接使用内置的一键注册命令，飞书会自动预置机器人能力、所需消息权限、`im.message.receive_v1` 长连接事件与 `card.action.trigger` 卡片回传回调，并将凭证与本人 `open_id` 自动写入 `.env`：

```bash
pnpm feishu:register
```
按终端输出的链接在已登录飞书的浏览器或手机飞书点击确认即可完成创建与发布。

> 如需手动在 [飞书开放平台](https://open.feishu.cn/app) 自建企业应用，开通 `im:message`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:message:send_as_bot`、`contact:user.base:readonly`，启动 `pnpm dev` 后将「事件配置（`im.message.receive_v1`）」与「回调配置（`card.action.trigger`）」均切换为**使用长连接接收**并发布版本即可。

### 3. 运行本机健康与沙箱硬隔离自检
```bash
pnpm healthcheck
```

### 4. （推荐）冷启动生成初版个人 `brain/*.md`
```bash
# 先预览聚类结果（不覆盖现有 ~/.peer-bot/brain）
pnpm brain:bootstrap --repos owner/repo1,owner/repo2 --limit 80 --dry-run

# 确认满意后正式写入 ~/.peer-bot/brain 并生成本地 Git 提交
pnpm brain:bootstrap --limit 60
```

### 5. 启动或安装为 macOS 常驻后台服务 (`launchd`)
```bash
# 安装并启动 macOS LaunchAgent 常驻服务（开机/重启自动拉起，日志位于 ~/.peer-bot/logs/）
pnpm service:install

# 查看常驻服务状态与最新运行日志
pnpm service:status

# 代码变更后重新编译并平滑重启服务 / 停止服务
pnpm service:restart
pnpm service:stop

# 或前台开发调试模式运行
pnpm dev
```

---

## 常用飞书私聊指令

### 访客私聊指令
- 直接发 **GitHub PR 链接**（可附带具体关注点）：自动拉取独立 `git worktree` 进行审查与本地验证
- 直接发 **技术/代码问题**：开放式多轮对话（提及白名单仓库时自动挂载只读代码上下文）
- `/new`：开启全新话题上下文
- `/help`：查看使用说明

### 主人私聊指令
- **直接引用回复简报卡 / 提醒卡**：自动将你的拍板意见回流给发起同事，并弹出「一键沉淀到 Brain」按钮
- `/pause [原因]`：暂停本机分身自动接单
- `/resume`：恢复本机分身自动接单
- `/status`：查看当前队列、沙箱、待拍板单据与白名单仓库状态
- `/learn <规则或踩坑经验>`：随时将一条经验提炼写入 `~/.peer-bot/brain/*.md`

---

## 配置参考

所有环境变量与 YAML 配置项的完整用途、默认值及覆盖优先级均记录在：
- [.env.template](./.env.template)
- [config.example.yaml](./config.example.yaml)
