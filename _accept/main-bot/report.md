# Raya Main bot 与真实组织模型 · 验收报告

- 验收日期：2026-11-27
- 范围：补上系统级 Main bot；组织 / bot / 派发关系的真实数据模型与 SQLite 持久化；所有写操作经用户确认后生效
- 仓库：`C:\Users\zhouhanlin\Desktop\Raya`
- 应用版本：0.2.0（窗口标题 **Raya**）
- Runtime 版本：`0.3.0-main-bot`
- Runtime 协议版本：3
- 模型（沿用本机 PI 默认）：`opencode-go/deepseek-v4.1-flash`
- 本轮未实现：组织内任务派发、汇报、归档；模型提供商配置；主题皮肤；应用数据清理；bot 跨组织移动 / 复制

## 1. 结论

本轮完成。Main bot 是一个**不属于任何组织**的系统级角色，拥有独立的真实 PI 会话；组织与 bot 已写入本地 `node:sqlite`，不是内存占位。Main bot 的创建、修改、删除工具不会直接改库：工具调用后进入待确认状态，界面弹出确认面板，用户确认后才由 runtime 写入 SQLite，拒绝则不改变数据并把结果返回给模型。

默认「最小组织」保留，组织 Chief 仍使用真实的 PI 会话；新建「内容工作室」后可以切换组织，并与该组织的 Chief 真实对话。Main bot 会话与各组织 Chief 会话都运行在现有 Electron `utilityProcess`（`src/runtime`）内，仍通过官方 SDK `createAgentSession()` 创建。

### 完成标准对照

| 标准 | 结果 | 证据 |
| --- | --- | --- |
| `npm run dev` 启动，窗口标题仍为 Raya | 通过 | [`11-final-restart.png`](./11-final-restart.png)、[`13-main-bot-final-build.png`](./13-main-bot-final-build.png)、`window-info.txt`、`dev-run.log` |
| 有明确 Main bot 入口，能真实 PI 对话 | 通过 | [`01-main-bot-chat.png`](./01-main-bot-chat.png)、[`13-main-bot-final-build.png`](./13-main-bot-final-build.png)；`transcript.md` 第 1、4、7 节 |
| 通过对话创建 bot，确认后出现，重启后仍在；拒绝不创建 | 通过 | [`02-confirm-create-bot.png`](./02-confirm-create-bot.png)、[`03-bot-created-list.png`](./03-bot-created-list.png)、[`05-rejected-no-change.png`](./05-rejected-no-change.png)、[`09-persistence-restart.png`](./09-persistence-restart.png)、[`11-final-restart.png`](./11-final-restart.png) |
| 通过对话创建组织并指定 Chief，确认后可切换 | 通过 | [`04-confirm-create-org.png`](./04-confirm-create-org.png)、[`06-org-created-list.png`](./06-org-created-list.png)、[`07-new-org-chief.png`](./07-new-org-chief.png) |
| 默认「最小组织」仍在，Chief 仍能真实对话 | 通过 | [`08-default-chief.png`](./08-default-chief.png)、[`10-default-chief-final.png`](./10-default-chief-final.png)、[`12-default-chief-after-restart.png`](./12-default-chief-after-restart.png) |
| `_accept/main-bot/` 有截图、transcript、report | 通过 | 本目录 |

## 2. 运行环境

| 项 | 值 |
| --- | --- |
| OS | Windows（1920x1080 桌面会话） |
| 宿主 Node.js | v24.3.0 |
| Electron | 45.5.0（内置 Node v24.22.3） |
| electron-vite / Vite | 4.0.1 / 7.3.8 |
| React / React DOM | 19.3.1 / 19.3.1 |
| TypeScript | 5.9.3 |
| PI SDK | `@earendil-works/pi-coding-agent` 1.6.1 |
| SQLite | Electron / Node 自带 `node:sqlite`（`DatabaseSync`），无原生模块编译 |

最终重启后的运行时信息：

- 窗口进程：electron.exe PID 9896，窗口标题 `Raya`
- runtime `utilityProcess` PID：1832
- ping/pong：1 ms，checkCount=1
- 数据库：`C:\Users\zhouhanlin\AppData\Roaming\Raya\raya.db`
- 工作目录根：`C:\Users\zhouhanlin\AppData\Roaming\Raya\workspaces`

## 3. 数据模型

实现位置：`src/persistence/index.ts`，类型定义在 `src/shared/organization.ts`。

```text
organizations
  id TEXT PK
  name TEXT
  description TEXT
  is_default INTEGER      -- 默认组织；部分唯一索引保证最多一个
  created_at, updated_at

bots
  id TEXT PK
  name TEXT
  initials TEXT
  title TEXT
  responsibilities TEXT
  organization_id TEXT NULL REFERENCES organizations(id) ON DELETE SET NULL
  is_chief INTEGER        -- 组织 Chief
  is_main INTEGER         -- 系统级 Main bot
  created_at, updated_at

dispatch_edges
  id TEXT PK
  organization_id TEXT REFERENCES organizations(id) ON DELETE CASCADE
  from_bot_id TEXT REFERENCES bots(id) ON DELETE CASCADE
  to_bot_id TEXT REFERENCES bots(id) ON DELETE CASCADE
  created_at
  UNIQUE(organization_id, from_bot_id, to_bot_id)
  CHECK(from_bot_id <> to_bot_id)
```

约束与实现方式：

- **一个 bot 同一时间只属于一个组织**：`bots.organization_id` 是单列，天然只能指向一个组织。
- **每个组织有且仅有一个 Chief**：部分唯一索引 `ux_bots_one_chief_per_org ON bots(organization_id) WHERE is_chief = 1` 保证最多一个；创建组织时应用层要求必须指定 Chief，从而保证至少一个。
- **Main bot 不属于任何组织**：`CHECK (is_main = 0 OR (organization_id IS NULL AND is_chief = 0))`；`ux_bots_single_main` 保证只有一个 Main bot。
- **组织之间不能互相派发**：`dispatch_edges` 的插入 / 更新触发器校验两端 bot 的 `organization_id` 必须等于边的 `organization_id`；仓库层也会拒绝跨组织引用。
- **默认组织只有一个**：`ux_organizations_single_default` 部分唯一索引。
- **成员移出 / 删除**：移出普通成员会先删除其相关派发关系；删除 bot 通过外键级联删除派发关系；Chief 不能直接删除或移出，必须先更换 Chief。
- **数据库迁移**：`PRAGMA user_version = 1`，当前只有初始 schema；新库首次打开时建表。

组织 / bot 的提示词不写入 SQLite：Chief 的系统提示词由 runtime 根据组织、Chief 的职位与职责、成员清单、派发关系动态拼装（`src/runtime/chat/prompts.ts`）。Main bot 的系统提示词固定在 `src/runtime/main-bot/prompt.ts`。

## 4. Main bot 会话在哪一层

会话完全建在 **`utilityProcess` 的 runtime 进程**里，不在 renderer，也不在主进程：

```text
renderer (React)
  │ window.raya.chat.* / window.raya.org.*
  ▼
preload (contextBridge)
  │ IPC invoke / event
  ▼
main (Electron)
  │ RuntimeSupervisor：命令转发、状态缓存、超时、优雅关闭
  ▼
utilityProcess (src/runtime)
  │ ConversationManager
  │ ├─ main  -> ConversationService -> SdkSessionBackend -> createAgentSession()
  │ └─ chief:<orgId> -> ConversationService -> SdkSessionBackend -> createAgentSession()
  │
  ├─ ProposalService（待确认变更）
  └─ SqliteOrganizationRepository（node:sqlite）
  ▼
%USERPROFILE%\.pi\agent\ 已有认证 / 默认模型配置
```

- `src/runtime/index.ts`：runtime 入口；打开 SQLite、装配会话管理器与变更服务、路由 IPC。
- `src/runtime/chat/manager.ts`：按 `main` / `chief:<orgId>` 管理多个会话服务，处理组织变化后的 Chief 会话重置，并防止并发创建重复服务。
- `src/runtime/chat/service.ts`：单个会话的状态机；懒创建、串行发送、流式增量、取消、新对话、配置变更重置、关闭。
- `src/runtime/chat/sdk-backend.ts`：唯一直接引用 PI SDK 的地方；动态 import SDK，调用 `createAgentSession()`。
- `src/runtime/chat/backend.ts`：统一会话接口 `SessionBackend` / `AgentSessionHandle`，未来可新增 `RpcSessionBackend`。
- `src/main/runtime-supervisor.ts`：只转发命令、缓存会话 / 组织快照、管理超时与关闭；主进程不接触 PI SDK。
- `src/renderer/src/components/ChatPanel.tsx`：只通过 `window.raya.chat` 订阅状态、发送消息；不直接访问 Node / Electron。

会话约定：

| conversationId | 角色 | 系统提示词 | 工具 | 工作目录 |
| --- | --- | --- | --- | --- |
| `main` | Main bot | `MAIN_BOT_SYSTEM_PROMPT` | 6 个组织管理工具 | `workspaces/main-bot` |
| `chief:<orgId>` | 该组织 Chief | 动态拼装 | 无（`noTools: 'all'`） | `workspaces/orgs/<orgId>/chief` |

Main bot 和 Chief 是**两个不同的 bot / 会话**：Main bot 不在任何组织的成员列表中，也不使用 Chief 的提示词。每个组织的 Chief 会话独立创建、独立取消、独立关闭；默认组织的 Chief 能力没有替换。

### 4.1 认证与模型

`SdkSessionBackend.create()` 仍故意不传：

- `model`
- `thinkingLevel`
- `modelRuntime`
- `settingsManager`

因此使用本机默认 `ModelRuntime`，读取 `%USERPROFILE%\.pi\agent\auth.json`、`models.json`、`settings.json`。没有修改 PI 配置，也没有把 API key 写入仓库。

### 4.2 Main bot 工具

由 runtime 注册为 PI SDK 自定义工具（`src/runtime/main-bot/tools.ts`），不走 MCP：

1. `raya_get_state`：读取组织、当前组织、各组织 Chief / 成员 / 派发关系、未分配 bot。
2. `raya_propose_create_bot`
3. `raya_propose_update_bot`
4. `raya_propose_delete_bot`
5. `raya_propose_create_organization`（可指定已有未分配 bot 或新建 bot 作为 Chief，支持新建成员与派发关系）
6. `raya_propose_update_organization`（改名称 / 说明 / Chief / 增删成员 / 增删派发关系）

## 5. 确认流程如何实现

核心位置：`src/runtime/organization/proposals.ts`。

```text
Main bot 调用 raya_propose_*
  ▼
ProposalService.propose(payload)
  ├─ buildPreview：校验并生成中文确认内容（标题、变更前后、警告）
  ├─ 写入内存 pending 列表
  ├─ 通过 org-snapshot 推送到界面
  └─ 返回一个尚未 resolve 的 Promise（工具调用保持挂起）
  ▼
界面 ProposalModal 显示确认面板
  ├─ 用户点「确认生效」→ IPC org-confirm-proposal
  │    ├─ ProposalService.confirm()
  │    ├─ 调用 SqliteOrganizationRepository 写入
  │    ├─ 成功：Proposal.status = applied；失败：failed（事务回滚）
  │    └─ resolve 工具 Promise，把 applied / failed 结果返回给模型
  └─ 用户点「拒绝」→ IPC org-reject-proposal
       ├─ Proposal.status = rejected
       ├─ 不调用仓库层，数据不变
       └─ resolve 工具 Promise，把 rejected 结果返回给模型
```

细节：

- **工具不会静默改库**：所有写工具只创建 Proposal；真正写库只发生在 `ProposalService.confirm()`。
- **一次只允许一个待确认变更**：避免模型并行发起多个写操作造成确认顺序混乱。
- **失败回滚**：仓库层用 `BEGIN IMMEDIATE / COMMIT / ROLLBACK` 事务；校验或 SQLite 约束失败时，数据回滚，界面显示失败原因，Main bot 收到 `status="failed"`。
- **取消生成 / 关闭应用**：`ConversationService.cancel()` 会调用 `ProposalService.cancelAll()`；工具 Promise 以 `cancelled` 收口，不会在后台挂起。应用退出时 runtime 先取消待确认变更、释放所有会话、关闭 SQLite，再回 `runtime-closed`。
- **拒绝是有效决策**：工具结果 `status="rejected"` 不标记为工具错误；提示词要求 Main bot 如实告诉用户数据未变，不要声称成功。
- **确认面板内容**：标题、变更类型、变更前后对比、警告、明确提示「只有确认后才写入 SQLite；拒绝不会修改任何数据」。截图见 [`02-confirm-create-bot.png`](./02-confirm-create-bot.png) 与 [`04-confirm-create-org.png`](./04-confirm-create-org.png)。

## 6. 如何种子化默认组织

实现位置：`SqliteOrganizationRepository.seedIfNeeded()`。

首次打开数据库时：

1. 如果不存在 `is_main = 1` 的 bot，插入 Main bot：
   - name `Main bot`，initials `MB`，title `系统管理`
   - `organization_id = NULL`、`is_chief = 0`、`is_main = 1`
2. 如果 `organizations` 为空，在事务内插入默认组织：
   - id `org-minimal`，name `最小组织`，description `Chief 统筹，专业角色各守一席。`，`is_default = 1`
   - 四个 bot：`bot-minimal-chief`（Chief / CH / 总指挥）、`bot-minimal-architect`（架构师 / AR / 方案设计）、`bot-minimal-developer`（开发 / DV / 工程实现）、`bot-minimal-reviewer`（审查 / RV / 质量审查）
   - 默认派发关系：架构师 → 开发、开发 → 审查
   - `app_state.current_organization_id = org-minimal`
3. 如果组织已存在，不重复插入；应用重启后默认组织仍在。

种子化只在数据库为空时执行，不会覆盖用户后来创建的组织、bot 或修改。默认组织保留固定 id；其 Chief 仍是 `bot-minimal-chief`，没有被 Main bot 替换。

## 7. 如何启动与验收

```powershell
cd C:\Users\zhouhanlin\Desktop\Raya
npm install
npm run dev
```

窗口标题为 **Raya**。启动后默认进入当前组织（默认是「最小组织」）的 Chief 会话；左侧「系统入口」中的 **Main bot** 卡片可切换到 Main bot 的独立会话。

可选：带远程调试端口启动，使用验收脚本操作界面：

```powershell
npm run dev -- --remoteDebuggingPort 9222
node scripts/main-bot-cdp.mjs state
node scripts/main-bot-cdp.mjs main
node scripts/main-bot-cdp.mjs send "请列出当前所有组织，以及每个组织的 Chief 和成员。"
node scripts/main-bot-cdp.mjs wait 180
node scripts/main-bot-cdp.mjs send "请创建一个新的 bot..."
node scripts/main-bot-cdp.mjs wait-proposal 120
node scripts/main-bot-cdp.mjs confirm
node scripts/main-bot-cdp.mjs reject
node scripts/main-bot-cdp.mjs org "内容工作室"
node scripts/main-bot-cdp.mjs dump _accept/main-bot/transcript.raw.main.json
```

截图使用 `scripts/capture-window.ps1`（Win32 `PrintWindow` + 置顶窗口），包含 Windows 标题栏。

## 8. 实测记录

### 8.1 Main bot 真实会话

第 1 轮用户输入：

```text
你好 Main bot，请用两三句话介绍你自己，并说明你和组织 Chief 的区别。
```

Main bot 回复见 [`transcript.md`](./transcript.md) 第 1.1 节；`dev-run.log` 记录 `[raya:chat] assistant conversation=main textLength=184`。

第 2 轮在同一会话内要求创建 bot「数据管家」，Main bot 调用 `raya_propose_create_bot`，工具挂起并推送确认面板。用户点击确认后，日志依次出现：

```text
[raya:org] proposal pending ... kind=create_bot title=创建 Bot：数据管家
[raya:org] proposal applied ... 已创建 bot「数据管家」（数据治理），所属组织：最小组织。
[raya:main-bot] proposal result kind=create_bot status=applied
[raya:chat] tool end name=raya_propose_create_bot isError=false
```

模型随后回复创建完成，bot 出现在左侧列表。

### 8.2 拒绝确认

要求创建「临时测试」，确认面板出现后点击「拒绝」。日志记录：

```text
[raya:org] proposal rejected ... kind=create_bot
[raya:main-bot] proposal result kind=create_bot status=rejected
```

列表中没有「临时测试」，Main bot 回复「变更没有生效」。

### 8.3 创建组织并切换

要求创建「内容工作室」，指定新建 Chief「内容总监」、成员「撰稿人」、派发关系「内容总监 → 撰稿人」。确认后：

- 组织与新 bot 同时写入 SQLite；
- 当前组织切换为「内容工作室」；
- 左侧组织列表出现两个组织；
- 点击「内容工作室」进入其 Chief 会话，Chief 回复：

```text
我是「内容工作室」的 Chief，担任内容总监，负责内容策略制定、审稿与收尾。
```

### 8.4 修改组织 / 修改 bot / 删除 bot

在同一套模型中额外验证：

- 修改组织：说明更新、Chief 由「内容总监」换成「撰稿人」、新增反向派发关系；确认后新 Chief 能真实对话。
- 修改 bot：更新「数据管家」的职责说明；确认后生效。
- 创建临时 bot「临时执行」，再删除；确认后列表恢复，关联派发关系一并清理。
- 成员调整：把「内容总监」移出「内容工作室」成为未分配 bot，再重新加入并恢复两条派发关系；两次确认均生效，最终结构与调整前一致。
- 所有操作均通过确认面板；`proposals.raw.json` 与 `transcript.md` 保留原文。

### 8.5 重启持久化

关闭窗口触发 `before-quit`，日志确认：runtime 取消变更、关闭所有会话、关闭 SQLite、utilityProcess 退出 code=0。重新启动后：

- 组织：最小组织、内容工作室仍在；
- 最小组织 bot：Chief、架构师、开发、审查、数据管家仍在；
- 内容工作室 Chief 仍是「撰稿人」；
- 当前组织恢复为上次选择的「最小组织」；
- 默认 Chief 重新建立会话后仍能真实对话。

直接查询 SQLite（[`db-check.txt`](./db-check.txt)）确认：`main_bot_org_null = 1`、每个组织的 Chief 数均为 1、`cross_org_edges = 0`、`main_bot_count = 1`、`default_org_count = 1`。

## 9. 证据文件

| 文件 | 说明 |
| --- | --- |
| [`01-main-bot-chat.png`](./01-main-bot-chat.png) | Main bot 真实对话，窗口标题 Raya |
| [`02-confirm-create-bot.png`](./02-confirm-create-bot.png) | 创建 bot「数据管家」的确认面板 |
| [`03-bot-created-list.png`](./03-bot-created-list.png) | 确认后 bot 出现在最小组织列表 |
| [`04-confirm-create-org.png`](./04-confirm-create-org.png) | 创建组织「内容工作室」的确认面板（含 Chief、成员、派发关系） |
| [`05-rejected-no-change.png`](./05-rejected-no-change.png) | 拒绝创建「临时测试」后，列表未变化 |
| [`06-org-created-list.png`](./06-org-created-list.png) | 确认后组织列表出现两个组织，当前组织为内容工作室 |
| [`07-new-org-chief.png`](./07-new-org-chief.png) | 切换到内容工作室，与其 Chief 真实对话 |
| [`08-default-chief.png`](./08-default-chief.png) | 默认最小组织 Chief 仍能真实对话 |
| [`09-persistence-restart.png`](./09-persistence-restart.png) | 重启后两个组织与数据管家仍在 |
| [`10-default-chief-final.png`](./10-default-chief-final.png) | 默认 Chief 最终会话，能看到 5 个 bot |
| [`11-final-restart.png`](./11-final-restart.png) | 最终构建重启后的组织 / bot 列表 |
| [`12-default-chief-after-restart.png`](./12-default-chief-after-restart.png) | 最终重启后默认 Chief 仍能对话 |
| [`13-main-bot-final-build.png`](./13-main-bot-final-build.png) | 最终构建 Main bot 读取真实组织数据 |
| [`transcript.md`](./transcript.md) | 关键对话原文（用户原话 + 模型回复，未改写），含确认 / 拒绝结果 |
| [`transcript.raw.json`](./transcript.raw.json) | 多个会话的机器可读原文 |
| [`proposals.raw.json`](./proposals.raw.json) | 各确认面板的机器可读内容 |
| [`db-check.txt`](./db-check.txt) | 直接查询 SQLite 的组织 / bot / 派发关系与约束校验结果 |
| [`dev-run.log`](./dev-run.log) | 五次 `npm run dev` 日志合并（对话、工具、确认、重启、关闭、成员调整） |
| [`checks.log`](./checks.log) | 最终 `npm run typecheck` / `npm run build` 输出 |
| [`window-info.txt`](./window-info.txt) | 窗口标题、PID、runtime 版本、数据库路径、最终组织数据 |
| [`report.md`](./report.md) | 本报告 |

> 说明：`01`–`10` 在版本号从 0.1.0 提升到 0.2.0 之前捕获，页脚显示 0.1.0；`11`–`13` 为最终 0.2.0 构建重启后捕获。功能代码与数据模型一致，最终构建已通过 `npm run build`。

## 10. 已知限制

1. **会话历史不持久化**：Main bot 与 Chief 使用 `SessionManager.inMemory()`；应用重启或点「新对话」后对话历史丢失。组织、bot、派发关系已持久化。
2. **Main bot 工具使用 direct 暴露**：当前固定 6 个自定义工具，直接进入 `tools` 数组。工具数量继续增长时，应按技术决策迁移到 codemode / deferred，以保持会话工具数组稳定；本轮没有引入 codemode 以降低验收风险。
3. **没有任务链路**：未实现组织内派发、汇报、归档；Chief 与 Main bot 提示词明确说明本阶段不开放这些能力，不允许模型声称已派活或收到汇报。
4. **不支持跨组织移动 / 复制**：只支持未分配 bot 纳入组织、普通成员移出组织；跨组织移动会返回中文错误。
5. **不能删除组织**：本轮没有组织删除入口，避免误删默认组织；只实现 bot 删除。
6. **依赖校验不完整**：只校验派发关系两端属于同一组织、成员移出 / 删除时清理关联边；没有完整的移动 / 复制依赖图校验。
7. **只有 Chief 与 Main bot 有会话**：架构师、开发、审查、数据管家等普通成员没有独立执行会话；直接与执行 bot 对话的能力未实现。
8. **不接受用户确认前不写库**：这是产品要求；因此 Main bot 的回复在确认期间可能停留较久，属于预期。
9. **SQLite 打开失败时使用内存兜底**：runtime 会在界面显示存储错误，重启后数据丢失；正常本机路径验证为文件库。
10. **runtime 不自动重启**：异常退出后界面显示中文错误，需要重启应用。
11. **界面纯文本**：未渲染 Markdown，模型回复中的 `**`、`-`、表格会原样显示；本轮按要求没有改 UI 视觉风格。
12. **待确认变更不持久化**：Proposal 列表只在 runtime 内存中；应用崩溃或重启后不会恢复，也不会自动落库。
13. **版本号差异**：部分早期证据截图页脚为 0.1.0，最终构建为 0.2.0（见第 9 节说明）。

## 11. 下一步建议

1. **会话持久化**：把 Main bot / Chief 的 PI 会话文件或消息历史写入 SQLite，重启后恢复；区分组织与角色。
2. **统一后端切换**：新增 `RpcSessionBackend`，用 `pi --mode rpc` 验证同一 `SessionBackend` 接口；为每个 bot 提供独立工作目录与权限边界。
3. **派发 / 汇报 / 归档**：按需求第 6–9 节实现组织内任务会话、派发边约束、Chief 汇总和归档 Markdown。
4. **工具暴露优化**：将 Main bot 工具迁移到 codemode / deferred，并将 Chief 的派发 / 汇报工具纳入同一工具注册体系。
5. **组织生命周期**：增加组织删除、bot 跨组织移动 / 复制与完整依赖校验；删除组织前处理未完成任务与 Chief 继任。
6. **可靠性与打包**：runtime 异常自动重启与会话恢复、定时健康检查、Windows 安装包构建、基于截图 / CDP 的端到端冒烟测试。

## 12. 边界声明

- 未实现组织内任务派发、汇报、归档。
- 未实现模型提供商配置、主题皮肤、应用数据清理。
- 未实现 bot 跨组织移动 / 复制与完整依赖校验。
- 未修改本机 PI 模型配置、认证文件或其它目录中的项目。
- 未把 API key 写入仓库。
- 未改 UI 视觉风格；只在现有布局中加入 Main bot 入口、组织 / bot 列表、确认面板与存储状态。
