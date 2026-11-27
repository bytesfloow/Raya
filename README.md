# Raya

Raya 是一个多角色智能体协作桌面应用。当前处于**第三阶段：Main bot 与真实组织 / bot 模型**：应用内默认存在系统级 **Main bot**，组织与 bot 已写入本地 SQLite；Main bot 的创建、修改、删除操作全部需要用户在确认面板确认后才会生效。

> 本轮不实现组织内的任务派发、汇报与归档；组织数据已不再是前端占位。Main bot 与组织 Chief 是两个不同角色。

## 当前能力

- **Main bot**：系统级角色，不属于任何组织。可以与真实 PI 会话对话，查看组织 / bot / 派发关系，并提议创建、修改、删除 bot 与组织。
- **组织 Chief**：每个组织有且仅有一个 Chief；用户日常主要与当前组织的 Chief 对话。默认「最小组织」保留 Chief、架构师、开发、审查，并新增「数据管家」等测试数据时不影响默认编制。
- **多组织**：可以同时存在多个组织；侧边栏展示组织列表、当前组织、当前组织的 bot 列表，点击组织即可切换当前组织并进入其 Chief 会话。
- **真实持久化**：组织、bot、派发关系存入 `node:sqlite`（Electron 自带 Node），默认组织首次启动时种子化；应用重启后数据仍在。
- **确认后生效**：Main bot 的写工具不会直接改库；工具调用后界面弹出确认面板，用户确认才写入，拒绝则不修改任何数据，并把结果返回给模型。
- **会话隔离**：Main bot 与每个组织的 Chief 各有一个独立 PI 会话、独立工作目录；Chief 配置或组织成员变化后对应 Chief 会话会重置。
- 流式输出、同一会话多轮上下文、取消生成、新对话、中文错误提示仍然可用。
- 健康检查仍通过主进程 ping/pong 验证 `utilityProcess` 运行时。

## 环境要求

- Windows 10/11（本轮验证环境）
- Node.js >= 22.19（验证使用 v24.3.0；Electron 45 内置 Node v24.22.3）
- npm >= 10

## 安装与启动

```powershell
cd C:\Users\zhouhanlin\Desktop\Raya
npm install
npm run dev
```

`npm run dev` 会由 electron-vite 启动 Vite 开发服务器和 Electron 窗口，窗口标题为 **Raya**。

默认数据库路径：

```text
%APPDATA%\Raya\raya.db
```

各会话工作目录：

```text
%APPDATA%\Raya\workspaces\main-bot
%APPDATA%\Raya\workspaces\orgs\<organizationId>\chief
```

PI 的认证、默认 provider / 模型 / 思考等级沿用本机 PI 配置：

- 读取 `%USERPROFILE%\.pi\agent\auth.json`、`models.json`、`settings.json`
- 不传 `model` / `thinkingLevel` / `modelRuntime` / `settingsManager`
- 不修改任何 PI 配置文件，不在仓库中保存 API key

当前本机默认 provider 为 `opencode-go`，默认模型为 `deepseek-v4.1-flash`。如果认证失效，界面会提示先运行 `pi` 登录。

如果网络较慢导致 Electron 二进制未随 `npm install` 下载完成，可以单独补装：

```powershell
node node_modules/electron/install.js
```

## 可用脚本

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 开发模式启动 Electron + Vite（本轮验收使用） |
| `npm run typecheck` | 检查主进程 / runtime / renderer 的 TypeScript |
| `npm run build` | 类型检查并构建到 `out/` |
| `npm run start` | 以构建产物启动 Electron（electron-vite preview） |

验收辅助脚本（需要带远程调试端口启动）：

```powershell
npm run dev -- --remoteDebuggingPort 9222
node scripts/main-bot-cdp.mjs state
node scripts/main-bot-cdp.mjs main
node scripts/main-bot-cdp.mjs send "列出当前组织和 bot"
node scripts/main-bot-cdp.mjs wait-proposal 120
node scripts/main-bot-cdp.mjs confirm
node scripts/main-bot-cdp.mjs org "内容工作室"
node scripts/main-bot-cdp.mjs dump _accept/main-bot/transcript.raw.main.json
```

## 数据模型

```text
organizations
  id, name, description, is_default, created_at, updated_at

bots
  id, name, initials, title, responsibilities,
  organization_id (nullable), is_chief, is_main, created_at, updated_at

dispatch_edges
  id, organization_id, from_bot_id, to_bot_id, created_at
```

关键约束：

- `bots(organization_id) WHERE is_chief = 1` 唯一索引保证每个组织最多一个 Chief；创建组织时应用层要求必须指定 Chief。
- `bots` 的 `organization_id` 是单列，保证一个 bot 同一时间最多属于一个组织。
- Main bot 的 `is_main = 1`，`organization_id IS NULL` 且 `is_chief = 0`，由 CHECK 约束保证不属于任何组织。
- `dispatch_edges` 带触发器，保证两端 bot 都属于该边所在组织，组织之间不能互相派发。
- 默认组织与四个角色在数据库为空时种子化；应用重启后不会重复插入。

## 确认流程

```text
Main bot PI 会话
  │ 调用 raya_propose_* 自定义工具
  ▼
ProposalService（runtime）
  │ 生成待确认 Proposal，推送到界面
  ▼
界面确认面板
  │ 用户点击「确认生效」/「拒绝」
  ▼
runtime 调用 SQLite 仓库层写入 / 不写入
  │
  └─ 把 applied / rejected / failed 结果返回给 Main bot 工具调用
```

- 工具在等待用户确认期间保持挂起；用户取消生成或关闭应用时，待确认变更会以「已取消」收口，不会静默落库。
- 确认失败会保留原数据，并在「最近变更」中显示失败原因。
- 一次只允许一个待确认变更，避免模型并行发起多个写操作。

## 目录结构

```text
Raya/
├─ electron.vite.config.ts     # main / preload / renderer 构建配置；runtime 作为 main 的第二入口
├─ package.json                # name: raya, productName: Raya
├─ src/
│  ├─ main/                    # 主进程：窗口、生命周期、拉起并看管 utilityProcess
│  │  ├─ index.ts
│  │  └─ runtime-supervisor.ts # 握手、ping/pong、chat/org 命令转发与状态缓存
│  ├─ preload/                 # contextBridge：renderer 唯一可用的后台入口
│  ├─ renderer/                # React 界面层（不直接访问 Node / Electron）
│  │  └─ src/
│  │     ├─ App.tsx
│  │     ├─ components/        # Sidebar / ChatPanel / Inspector / ProposalModal
│  │     └─ styles.css
│  ├─ runtime/                 # utilityProcess 内的运行时
│  │  ├─ index.ts              # 握手、消息路由、SQLite / 会话 / 变更服务装配
│  │  ├─ chat/                 # 统一会话接口、SDK 后端、多会话管理、提示词
│  │  ├─ main-bot/             # Main bot 系统提示词与自定义工具
│  │  └─ organization/         # 待确认变更服务
│  ├─ persistence/             # node:sqlite 仓库、迁移、默认组织种子化
│  └─ shared/                  # 跨层 DTO、IPC 协议
├─ scripts/
│  ├─ capture-window.ps1       # Windows 窗口截图辅助脚本
│  └─ main-bot-cdp.mjs         # 本轮验收：CDP 操作 Main bot / 组织 / 确认面板
└─ _accept/
   ├─ skeleton/                # 第一阶段验收证据
   ├─ chief-session/           # 第二阶段验收证据
   └─ main-bot/                # 本轮验收证据与报告
```

## 进程模型与会话边界

1. 主进程 `app.whenReady` 后，通过 `utilityProcess.fork(out/main/runtime.js)` 拉起后台运行时，并把 `RAYA_DB_PATH` / `RAYA_WORKSPACE_DIR` 传给它。
2. runtime 打开 SQLite、种子化默认组织，发送 `runtime-ready`；主进程进行 ping/pong 健康检查。
3. Main bot 与组织 Chief 的 `createAgentSession()` 都只在 runtime 内调用；主进程和 renderer 不接触 PI SDK。
4. renderer 只能通过 preload 暴露的 `window.raya.chat.*` / `window.raya.org.*` 调用 IPC。
5. 会话 key 为 `main` 或 `chief:<organizationId>`；每个会话独立管理消息、流式增量、取消和关闭。
6. 应用退出时主进程先请求 runtime 取消待确认变更、释放所有会话并关闭 SQLite，再终止 utilityProcess。

## 本轮验收结果

- 开发模式成功启动 Electron 窗口，标题为 **Raya**。
- Main bot 真实 PI 对话可用；创建 bot、创建组织、修改组织、修改 / 删除 bot 均通过确认面板后生效。
- 拒绝创建 bot 后数据未变化，Main bot 收到拒绝结果。
- 默认「最小组织」及其 Chief 会话仍然可用；新建「内容工作室」后可切换并与其 Chief 对话。
- 重启应用后两个组织与新建 bot 仍在。
- 截图、原始对话和详细说明：[`_accept/main-bot/report.md`](_accept/main-bot/report.md)。

## 已知限制

- 会话历史使用内存 `SessionManager`，应用重启或开始新对话后不保留；组织 / bot 数据会持久化。
- 未实现任务派发、汇报与归档。
- 不能配置模型提供商、主题皮肤或清理应用数据。
- 不支持 bot 跨组织移动或复制；只支持未分配 bot 纳入组织、普通成员移出组织。
- 不能通过 Main bot 删除组织；本轮没有组织删除入口。
- 待确认变更只存在 runtime 内存；应用崩溃或重启后不会恢复，也不会自动落库。
- 依赖关系校验只覆盖派发关系两端属于同一组织、成员移出时清理关联边；完整依赖图校验留待后续。
- Main bot 的 6 个自定义工具当前使用 `direct` 暴露。工具数量继续增长时应按技术决策迁移到 codemode / deferred，以保持会话 `tools` 数组稳定。
- Chief 当前不启用任何工具（`noTools: 'all'`），不能读写文件或执行命令。
- 未配置安装包构建（electron-builder 等）。
- runtime 异常退出后不会自动重启；本轮只上报中文错误状态。
- 界面以纯文本显示模型回复，未渲染 Markdown（`**`、列表符号会原样显示）。

## 下一步建议

1. 为 Main bot / Chief 会话增加持久化（SQLite 或 PI 会话文件），支持重启后恢复历史。
2. 新增 `pi --mode rpc` 的 `SessionBackend` 实现，验证统一会话接口的切换成本。
3. 实现组织内任务派发、汇报回流和归档的最小闭环，并补全依赖校验。
4. 为 Main bot 工具迁移 codemode / deferred 暴露，并为 Chief 注册派发 / 汇报 / 归档工具。
5. 增加组织删除、bot 跨组织移动 / 复制与完整依赖校验。
6. 增加运行时异常重启、会话恢复与打包配置。
