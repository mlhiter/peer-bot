<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/logo/peer-bot-logo-horizontal-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/logo/peer-bot-logo-horizontal.svg" />
    <img src="./assets/logo/peer-bot-logo-horizontal.svg" alt="peer-bot" width="360" />
  </picture>
</p>

# `peer-bot` — 运行在 Mac 本地的开放式个人技术分身飞书 Bot

`peer-bot` 是一个运行在开发者各自 Mac 本机、通过飞书开放平台 **WebSocket 长连接**接入（无需云服务器与公网域名）的个人技术分身。

它把以往低效的「同事发飞书 → 等你看到 → 手动把链接喂给本地 Agent → 复制粘贴回复 → 尴尬催合」链路，变成**同事直接私聊你的分身完成真实本地验证、多轮代码探讨与 30 秒拍板闭环**。

---

## 核心特性

1. **纯同事聊天体验（零按钮、零 Agent 腔）**
   - 同事在飞书私聊里直接丢 GitHub PR 链接或问代码问题，收到后仅贴轻量表情回应，分析完以**普通飞书聊天气泡**简洁直给结论（无工单大卡片、无操作按钮、不暴露“会话/沙箱/Brain”等内部概念）。
   - **GitHub PR Inline Review 自动同步与 Auto-Resolve**：宿主机在 Review 完成后自动通过 GitHub PR Review API 发布可 Resolve 的行级 Inline Review Comments（发现红线阻塞项时提交 `REQUEST_CHANGES`，本人 PR 自动降级为 `COMMENT`；超出 diff hunk 的说明自动并入总评，避免 422 失败）。
   - 上下文全自动管理：丢新 PR 链接或长时间闲置聊新话题自动切换干净上下文；当同事修改代码 Push 新提交后，直接说“改好了再看下”，自动提取 `old_sha..new_sha` 增量 diff 复查，并自动回复 + 调用 GraphQL `resolveReviewThread` 关闭已修复的分身旧 thread。
2. **自主上升 + 派活审批 + 全流程感知（按 `sender_open_id` 严格分流）**
   - **访客模式**：像真人同事一样自然对话。支持直接解析 GitHub PR 和 Issue 链接（含同消息多 `#编号`）；遇到同事追问 Issue/PR 进展或某 PR 改动时，分身通过宿主机**白名单只读 GitHub 代理 (`peer-gh`)** + 增强工作快照（含 CI/Review、近期已合并 PR、名下 Issues）直接查清客观事实作答，不甩锅给主人；遇到同事“派活 / 要求 assign 并开工”时，先只读摸底代码与依赖，再向主人发出 **「📥 任务派单」审批卡片**。
   - **主人模式**：
     - **全流程单卡感知（`ownerNotify.mode=live`）**：同事发来消息即推送紧凑状态卡（`⏳ 处理中`），完成后**原地更新同一条卡片**为 `✅ 已回复`（不催办）/ `📥 任务派单` / `📌 需拍板` / `❌ 处理失败`（报错与超时强制实时告警，绝不静默吞错）；
     - **一键认领 Issue**：点击「📥 任务派单」卡片按钮后，由宿主机执行 `gh issue edit --add-assignee` 并自然通知发起同事；
     - 直接在飞书中 **「引用回复」** 任意卡片（回执/派单/上升/异常告警），意见自动转告给发起同事并同步写入上下文；本人私聊提问时自动带入最近同事对话上下文；
     - **后台静默沉淀 `brain/*.md`**：引用回复后自动过滤一次性口语（如“LGTM / 先合吧”），仅将可复用工程规则静默提炼写入 `brain/*.md` 并本地 Git 提交；
     - 支持 `/pause [原因]`、`/resume`、`/status`、`/recent [条数]`、`/activity`、`/note <说明>`、`/learn <规则>`；
     - 内置**超时温和提醒**：工作日活跃时段自动巡检待拍板/待认领事项（跳过 FYI、实时回执与异常记录），**提醒前先调 `gh pr view` 实时校验，自动静默跳过已合并（`MERGED`）或已关闭（`CLOSED`）的 PR**。
3. **四层隐私硬隔离 + 18GB Mac 资源护栏**
   - **宿主与沙箱凭据分离**：宿主机代为执行 `gh` PR 查询、白名单仓库 Inline Review 同步与 `git fetch`，访客沙箱子进程**零 `GH_TOKEN` / `FEISHU_APP_SECRET` / `SSH_AUTH_SOCK` / `KUBECONFIG` 注入**，Agent 本身绝无直接操作远端凭据的能力。
   - **工作区物理隔离**：访客任务仅在 `~/.peer-bot/workspaces/<repo>/<session-id>` 独立临时 `git worktree` 中执行，绝不触碰主人正在开发的任何工作目录。
   - **独立 `sandbox-home` + 禁用共享 Daemon**：强制附加 `codex --no-daemon` / `agy --no-server --disable-slash-commands`，防止子进程通过本机后台 Daemon 逃逸沙箱，彻底隔离主人的个人聊天历史与全局配置。
   - **macOS `sandbox-exec` (Seatbelt) 围栏**：默认封锁整个 `/Users/<owner>`（含 `~/.ssh`、`~/.kube`、`~/.npmrc` 等），仅只读挂载 `~/.peer-bot/brain/*.md`、脱敏工作摘要 `~/.peer-bot/activity/CURRENT_WORK.md` 与必要工具链二进制，仅读写开放当前会话 `worktree` 与 `sandbox-home`。
   - **脱敏在忙状态摘要（可选，默认仅暴露白名单仓库）**：宿主定期只读聚合本机 AGY / Codex / Claude 活跃任务标题、开发分支及名下 Open PR，剥离路径/密钥/对话内容与非白名单私有项目后生成只读快照，让同事可直接问“你现在在忙什么 / Agent 在跑什么”而绝不触碰私人工作区。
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
按终端输出的链接在已登录飞书的浏览器或手机飞书点击确认即可完成创建与发布。如需设置飞书机器人头像，可直接上传 [assets/logo/peer-bot-avatar.png](./assets/logo/peer-bot-avatar.png)（完整 Logo 套件与配色规范见 [assets/logo/BRAND.md](./assets/logo/BRAND.md)）。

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

### 5. 独立部署为 macOS 常驻后台服务 (`launchd`)
```bash
# 编译并独立部署到 ~/.peer-bot/runtime/（不依赖任何 git workspace，删掉/归档当前目录服务仍照常运行）
pnpm service:install

# 查看常驻服务状态与最新运行日志
pnpm service:status

# 代码变更后重新编译、同步独立运行目录并平滑重启服务 / 停止服务
pnpm service:restart
pnpm service:stop

# 或前台开发调试模式运行
pnpm dev
```

---

## 常用飞书私聊指令

### 访客私聊
- 直接发 **GitHub PR 链接**或**技术/代码问题**即可像正常同事一样聊天；Push 新提交后直接说“改好了再看下”自动增量复查；需要本人确认时直接说“帮我跟 XXX 说一声”或由分身自主上升同步。

### 主人私聊指令
- **直接引用回复上升/知会/提醒消息**：意见自动以自然口吻转告给发起同事，并后台自动判断是否沉淀至 `brain/*.md`
- `/pause [原因]`：暂停本机自动接单（暂停期间同事消息自动转交给你）
- `/resume`：恢复本机自动接单
- `/status`：查看队列、感知模式、只读代理、自主上升策略、待拍板/待认领事项与白名单仓库状态
- `/recent [条数]`：查看最近同事交互记录、处理状态与报错摘要
- `/activity`：立即刷新并预览同事可见的脱敏工作摘要原文
- `/note <状态说明>`：设置置顶的在忙状态说明（清空发 `/note clear`）
- `/learn <规则或踩坑经验>`：手动将一条经验提炼写入 `~/.peer-bot/brain/*.md`

---

## 配置参考

所有环境变量与 YAML 配置项的完整用途、默认值及覆盖优先级均记录在：
- [.env.template](./.env.template)
- [config.example.yaml](./config.example.yaml)
