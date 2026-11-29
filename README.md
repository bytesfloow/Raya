# Raya

Raya 是一个多角色智能体协作桌面应用。当前阶段在真实的团队 / bot 模型上打通了**仅 Chief 可派发、汇报与归档**：

- 用户主要与当前团队的 **Chief** 对话，把工作送入团队；Chief 始终只保留一个用户会话窗口。
- 团队内只有 Chief 可以向其他成员派发任务，且可以派给团队内任何人。其他成员都是 worker，不能再互相派发。角色名称只表示分工。
- 每个任务形成派发者与执行者的一对一会话。执行者只向直接派发者汇报，不会自动传给更上游，也不会自动进入 Chief 窗口。
- 用户也可以直接向 worker 新开任务会话；用户直接派发只能新建，不能追加到已有任务会话，任务也不会自动出现在 Chief 窗口。
- 派发者收到汇报后系统显示归档提醒，但归档由该任务的派发者决定：Chief 派的由 Chief 归档，用户直接派的由用户归档。归档正文是 Markdown 文件，SQLite 只保存索引。
- 所有任务消息、任务状态、汇报事件与归档索引都持久化，应用重启后仍在。

## 环境要求

- Windows 10/11（本轮验证环境）
- Node.js >= 22.19（验证使用 v24.3.0；Electron 45 内置 Node v24.22.3）
- npm >= 10

如果网络较慢导致 Electron 二进制未随 `npm install` 下载完成：

```powershell
node node_modules/electron/install.js
```

## 安装与启动

```powershell
cd C:\Users\zhl\Desktop\Raya
npm install
npm run dev
```

窗口标题为 **Raya**。开发模式默认使用 `http://localhost:5173`；端口被占用时 electron-vite 会自动顺延。验收时可带远程调试端口：

```powershell
npm run dev -- --remoteDebuggingPort 9222
```

## 目录与进程模型

```text
renderer (React)
  │ window.raya.chat.* / org.* / tasks.*
  ▼
preload (contextBridge)
  ▼
main (Electron) + RuntimeSupervisor
  │ 命令转发、健康检查、状态缓存
  ▼
utilityProcess (src/runtime)
  ├─ ConversationManager
  │   ├─ main / chief:<orgId> / task:<taskId>
  │   └─ SessionBackend -> createAgentSession()
  ├─ TaskStoreService（任务、消息、事件、归档）
  ├─ ProposalService（Main bot 的结构变更确认）
  └─ SqliteOrganizationRepository（node:sqlite）
  ▼
%USERPROFILE%\.pi\agent\ 已有认证 / 默认模型配置
```

所有 bot 的 PI 会话只在 Electron `utilityProcess`（`src/runtime`）内，通过官方 SDK `createAgentSession()` 创建；renderer 与主进程不接触 PI SDK。认证、默认 provider / 模型 / 思考等级沿用本机 PI 配置，不传 `model` / `thinking`，不修改 `%USERPROFILE%\.pi\agent\` 下的文件，不在仓库中保存 API key。

## 数据位置

```text
%APPDATA%\Raya\raya.db                         SQLite（团队、bot、任务、消息、事件、归档索引）
%APPDATA%\Raya\workspaces\main-bot             Main bot 工作目录
%APPDATA%\Raya\workspaces\orgs\<orgId>\chief   团队 Chief 工作目录
%APPDATA%\Raya\workspaces\orgs\<orgId>\tasks\<taskId>      任务会话独立工作目录
%APPDATA%\Raya\workspaces\orgs\<orgId>\task-sessions\      任务会话 PI JSONL
%APPDATA%\Raya\workspaces\orgs\<orgId>\archives\<taskId>.md 归档正文
```

## 数据模型

```text
organizations / bots / dispatch_edges       团队与角色（dispatch_edges 表仍保留，启动时清空且不再写入）
tasks                                       任务索引（派发者、执行者、父子任务、状态、会话、JSONL、归档）
task_messages                               任务会话消息（SQLite）
task_events                                 派发 / 汇报 / 归档事件，用于折进派发者窗口
archives                                    归档索引（正文路径、摘要、归档人），正文在 Markdown 文件
```

关键约束：

- 每个团队有且仅有一个 Chief；一个 bot 同一时间最多属于一个团队。
- Main bot 不属于任何团队；团队之间不能互相派发。
- 只有团队 Chief 可向本团队任意其他成员派发；worker 不能互派。已有数据库中的派发边会在启动时自动清除（`user_version=3`）。
- 任务会话是派发者与执行者的一对一通道；bot 开启的任务会话不向界面广播，用户不能进入或插话。
- 用户直接派发只能新开会话；`appendToTaskId` 会被拒绝。
- 归档由任务派发者执行，正文写 Markdown，SQLite 只存索引。

## 工具暴露

不启用 `tool_search`，也不再启用 codemode。每个会话常驻在 `tools` 数组里的只有六个工具：

- 电脑操作：`read_file`、`write_file`、`edit_file`、`find_files`、`read_image`；
- 受约束执行器：`run_raya_cli`。

业务能力按「应用」提供。官方 `raya` 是内置系统应用，使用层级子命令（例如 `raya bot create`、`raya team update`、`raya task dispatch`、`raya model set`）。应用按 bot 注册，不按同类角色自动共享；系统提示词只注入当前 bot 已开通应用的短目录（名字、一句话用途、如何看帮助），完整用法由模型按需执行 `raya -h` / 子命令 `-h` 查询。

角色裁剪在 CLI 执行时完成：Main bot 可用团队、bot、模型设置与应用注册；Chief 可用派发、任务查看、归档和只读任务工作区；普通成员只能查看自己执行的任务，并在 bot 派发的任务中向直接派发者汇报。CLI 只包同一套 `ProposalService` / `ConversationManager` / `TaskStoreService`，不是第二套写入路径。

## 确认与归档

- Main bot 的团队 / bot 结构变更仍需用户在确认面板确认后才写库；任务派发、汇报、归档属于任务链路，不走确认面板。
- 执行者汇报后，派发者窗口显示「可考虑归档」提醒；这只是提示，不阻塞继续追问、继续派发或收工。
- 归档后可在 Inspector 的「归档索引」或任务行「查看归档」打开 Markdown 正文。

## 可用脚本

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 开发模式启动 Electron + Vite |
| `npm run typecheck` | 检查主进程 / runtime / renderer 的 TypeScript |
| `npm run build` | 类型检查并构建到 `out/` |
| `npm run start` | 以构建产物启动 Electron |

验收辅助：

```powershell
npm run dev -- --remoteDebuggingPort 9222
node scripts/main-bot-cdp.mjs state
node scripts/main-bot-cdp.mjs send "把一项工作派给架构师"
node scripts/main-bot-cdp.mjs wait 180
node scripts/main-bot-cdp.mjs start-task "架构师" "任务说明" "任务标题"
node scripts/main-bot-cdp.mjs task task-xxxx
node scripts/main-bot-cdp.mjs archive-task task-xxxx
node scripts/main-bot-cdp.mjs view-archive archive-xxxx
node scripts/main-bot-cdp.mjs eval "(async()=>{ ... })()"
```

截图使用 `scripts/capture-window.ps1`（Win32 `PrintWindow`，包含 Windows 标题栏）。

## 验收证据

上一轮（组织内派发 / 汇报 / 归档）证据在 [`_accept/dispatch-report-archive/`](_accept/dispatch-report-archive/)。本轮（单位更名为团队、仅 Chief 可派发）证据在 [`_accept/team-chief-dispatch/`](_accept/team-chief-dispatch/)。

## 已知限制

- Main bot 与 Chief 的对话历史仍使用内存 `SessionManager`，重启后清空；任务会话使用独立 JSONL，可恢复上下文。任务状态与归档索引始终在 SQLite。
- 任务执行者有工作区文件读写、编辑、搜索和读图片工具，但没有开放 shell；业务命令统一走 `run_raya_cli`。
- 自定义应用的创建 / 注册界面和 Main bot 完整流程尚未开放；数据表、按 bot 注册、确认卡片路径和执行拒绝逻辑已经预留。
- 归档正文在归档时生成快照；归档后若继续追问，新的消息不会自动追加到已生成的 Markdown。
- 界面以纯文本显示模型回复，未渲染 Markdown。
- 未实现 bot 跨团队移动 / 复制、模型提供商配置、主题皮肤、应用数据清理。
- runtime 异常退出后不会自动重启；需要重启应用。
