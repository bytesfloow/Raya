# Raya 桌面骨架 · 验收报告

- 验收日期：2026-11-27
- 范围：第一阶段可运行桌面骨架（不接入 PI SDK，不做派发 / 汇报 / 归档）
- 仓库：`C:\Users\zhouhanlin\Desktop\Raya`
- npm 包名：`raya`
- 应用显示名 / 窗口标题：**Raya**

## 1. 结论

本轮完成。开发模式下 Electron 窗口已在 Windows 本机真实启动，窗口标题为 **Raya**；界面包含固定最小组织的四个角色（Chief、架构师、开发、审查）、与 Chief 的对话主区域，以及后台运行时状态面板。主进程成功拉起 `utilityProcess`，启动健康检查与一次手动复查均通过（ping/pong，1 ms）。

### 完成标准对照

| 标准 | 结果 | 证据 |
| --- | --- | --- |
| 开发模式启动 Electron，窗口标题为 Raya | 通过 | `01-raya-window.png`、`window-info.txt` |
| 启动时拉起 utilityProcess 并完成健康检查 | 通过 | `health-check.log`、`04-runtime-health.png` |
| README 写清启动命令 | 通过 | 根目录 `README.md` |
| 四角色、Chief 对话主区域、Raya 品牌可辨识 | 通过 | `02-role-list.png`、`03-chief-conversation.png` |
| `_accept/skeleton/` 内有截图与报告 | 通过 | 本目录 |

## 2. 运行环境与工具链

| 项 | 值 |
| --- | --- |
| OS | Windows（1920x1080 桌面会话） |
| Node.js | v24.3.0 |
| npm | 11.4.2 |
| Electron | 45.5.0 |
| electron-vite | 4.0.1 |
| Vite | 7.3.8 |
| React / React DOM | 19.3.1 |
| TypeScript | 5.9.3 |
| 应用版本 | 0.1.0 |

开发模式由 `electron-vite dev` 同时启动 Vite renderer dev server 与 Electron。

## 3. 本轮做了什么

### 3.1 工程与启动

- 使用 Electron + React + TypeScript，采用 electron-vite 4。
- `package.json`：`name: "raya"`、`productName: "Raya"`、窗口标题固定为 `Raya`。
- 提供了开发、类型检查、构建、预览脚本。
- 加入了基础安全配置：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，并通过 preload + contextBridge 暴露受控 API。
- renderer 只通过 IPC 调用后台能力，不直接访问 Node / Electron。

### 3.2 四层目录边界

```text
src/
├─ renderer/   React 界面层：品牌、四角色席位、Chief 对话、运行状态
├─ main/       主进程：窗口、生命周期、utilityProcess 看管与 IPC
├─ runtime/    utilityProcess 内：握手、ping/pong；已标注会话/编排/自定义工具的挂载点
└─ persistence/ 持久化层：PersistenceStore 边界 + SQLite 占位实现（不落盘）
```

`src/shared` 存放跨层共享的 IPC DTO、runtime 消息协议和固定组织占位数据；`src/preload` 是界面层的唯一桥接面。

### 3.3 界面

- **品牌**：侧栏 Raya 标记、标题、多角色协作工作台说明、预览标识。
- **组织**：固定最小组织，四个席位全部可见：
  - Chief（总指挥，当前对话中）
  - 架构师（方案设计）
  - 开发（工程实现）
  - 审查（质量审查）
- **Chief 主区域**：欢迎消息、组织角色标签、系统提示、本地输入框、建议提问、发送按钮。
- **运行概览**：运行时连接状态、PID、往返延迟、检查次数、检查方式、手动复查按钮。
- **验收清单**：窗口、四角色、运行时 ping/pong、PI 接入（下一阶段）四项状态。
- 输入框为本地占位：发送后只在当前窗口追加本地提示，不调用任何模型，也不会落盘。

界面文案以简体中文为主；Raya、Chief 以及 PID、ping/pong、SQLite 等技术标识保留英文。

### 3.4 后台运行时与健康检查

- 主进程在 `app.whenReady` 后通过 `utilityProcess.fork(out/main/runtime.js)` 拉起 runtime。
- runtime 启动后发送 `runtime-ready`，包含协议版本、PID、启动时间、存储驱动状态。
- 主进程收到 ready 后发送 `ping`，runtime 回复 `pong`，主进程计算往返延迟并通过 IPC 推送状态到界面。
- 设定了 6 秒 ready 超时和 4 秒 pong 超时；异常会显示在右侧面板。
- 右侧“重新执行健康检查”按钮可重复触发，本轮实际点击过一次。
- `src/runtime/index.ts` 中用 `TODO` 标出了未来放会话管理、编排、自定义工具的位置。
- `src/persistence/index.ts` 中提供 `PersistenceStore` / `DeferredSqlitePersistence`，只返回 `deferred` 状态，不引入 better-sqlite3 等原生模块，不阻塞窗口启动。

### 3.5 健康检查结果

- 启动检查：**PASS**（15:03:54），`status=ready`、`latencyMs=1`、`checkCount=1`、`protocolVersion=1`、runtime PID `12284`。
- 主窗口进程：PID 18160，窗口标题 `Raya`（`window-info.txt`）。
- 手动复查：**PASS**（15:05:46），`status=ready`、`latencyMs=1`、`checkCount=2`。
- runtime 进程树证据：PID 12284 为 Electron `--type=utility --utility-sub-type=node.mojom.NodeService` 进程（见 `window-info.txt`）。
- 存储驱动：`deferred-sqlite/deferred`，符合本轮“只留接口”的约定。

原始日志：

```text
[raya:main] forking utilityProcess entry=C:\Users\zhouhanlin\Desktop\Raya\out\main\runtime.js
[raya:main] utilityProcess spawned pid=12284
[raya:runtime] boot pid=12284 version=0.1.0-skeleton storage=deferred
[raya:main] runtime-ready pid=12284 version=0.1.0-skeleton storage=deferred-sqlite/deferred
[raya:main] -> ping requestId=47a03231-abeb-45c2-975f-a3353d4974bd
[raya:main] runtime health OK {"method":"utilityProcess ping/pong","status":"ready","pid":12284,"latencyMs":1,"checkCount":1,"runtimeVersion":"0.1.0-skeleton","protocolVersion":1,"uptimeMs":2,"checkedAt":"2026-11-27T07:03:54.260Z"}
[raya:main] window shown title="Raya"
```

完整原文见 [`health-check.log`](./health-check.log) 与 [`dev-run.log`](./dev-run.log)。

## 4. 验收截图

### 4.1 运行中的应用窗口（含窗口标题 Raya）

![Raya 完整窗口](./01-raya-window.png)

说明：截图包含 Windows 标题栏，标题为 `Raya`；窗口 1440x900。右侧可见“运行时已连接”、PID 12284、往返延迟 1 ms。本图拍摄于启动健康检查完成后（通过次数 1）；输入框中的“介绍一下这个组织”只是点击建议后填入的本地占位文本，尚未发送。

### 4.2 四角色席位

![四角色席位](./02-role-list.png)

说明：同一窗口左侧栏的裁切，可见 Chief、架构师、开发、审查四个角色及其职责、座位状态。

### 4.3 与 Chief 的对话主区域

![Chief 对话主区域](./03-chief-conversation.png)

说明：包含 Chief 欢迎消息、角色标签、本地占位提示、建议提问、输入框和发送按钮；右上角运行状态为“运行时已连接”。输入框中的建议提问仅填入本地草稿，不调用模型。

### 4.4 运行时健康检查面板（手动复查后）

![运行时健康检查面板](./04-runtime-health.png)

说明：点击“重新执行健康检查”后，右侧面板显示通过次数 **2**、PID 12284、往返延迟 1 ms、“运行时已连接”。

## 5. 如何启动

```powershell
cd C:\Users\zhouhanlin\Desktop\Raya
npm install
npm run dev
```

窗口出现后标题为 **Raya**。如需重新验证：

```powershell
# 类型检查
npm run typecheck

# 生产构建
npm run build

# 用构建产物启动（可选）
npm run start
```

本轮实测 `npm run typecheck` 与 `npm run build` 均通过，完整输出见 [`checks.log`](./checks.log)。

## 6. 关键文件

| 文件 | 作用 |
| --- | --- |
| `src/main/index.ts` | 创建 Raya 窗口、注册 IPC、启动 supervisor |
| `src/main/runtime-supervisor.ts` | 拉起 utilityProcess、ready 握手、ping/pong、状态广播 |
| `src/runtime/index.ts` | runtime 入口；回复 ping；标注后续会话/编排/工具位置 |
| `src/preload/index.ts` | contextBridge 暴露 `window.raya` |
| `src/shared/ipc.ts` | 界面与主进程的 DTO / 频道定义 |
| `src/shared/runtime-protocol.ts` | 主进程与 runtime 的消息协议 |
| `src/shared/roles.ts` | 写死的四角色占位数据 |
| `src/persistence/index.ts` | 持久化边界与 SQLite 占位 |
| `src/renderer/src/App.tsx` | 界面状态装配与健康状态订阅 |
| `src/renderer/src/components/*` | 侧栏、对话、运行概览 |
| `scripts/capture-window.ps1` | Windows 窗口截图脚本（置顶、抓取、裁切） |

## 7. 证据文件清单

| 文件 | 说明 |
| --- | --- |
| `01-raya-window.png` | 完整运行窗口，含标题栏 |
| `02-role-list.png` | 四角色席位裁切 |
| `03-chief-conversation.png` | Chief 对话主区域裁切 |
| `04-runtime-health.png` | 健康检查结果面板（通过次数 2） |
| `health-check.log` | 健康检查方法、原始日志、结果 |
| `dev-run.log` | 本轮 `npm run dev` 的完整启动日志 |
| `window-info.txt` | 窗口标题、主进程 PID、子进程命令行（含 utilityProcess） |
| `checks.log` | 最终版本 `npm run typecheck` / `npm run build` 输出 |
| `report.md` | 本报告 |

截图方式：使用 PowerShell + Win32 `GetWindowRect` / `SetWindowPos` 定位并临时置顶 Raya 窗口，优先调用 `PrintWindow`（`PW_RENDERFULLCONTENT`）抓取完整窗口（含标题栏），失败时回退 `CopyFromScreen`；再从完整截图中裁出侧栏、对话区与运行面板。截图脚本保留在 `scripts/capture-window.ps1`，可复查。

## 8. 已知限制

1. **未接入 PI**：没有任何 PI SDK / `pi --mode rpc` 调用，对话不会发送给模型。
2. **未实现编排**：没有会话管理、派发、汇报、归档、任务状态机，只有固定占位数据。
3. **本地对话占位**：输入只在 renderer 内存中回显，刷新或重启后丢失，不落库。
4. **持久化未落地**：`DeferredSqlitePersistence` 只返回 deferred 状态；没有打开或创建 SQLite 文件。
5. **runtime 不自动重启**：异常退出后仅更新为错误状态，需要重启应用；本轮未做重连策略。
6. **未做打包**：只验证开发模式和 `electron-vite build`，没有 electron-builder / 安装包。
7. **网络环境注意**：如果 `npm install` 期间 Electron 二进制下载未完成，可执行 `node node_modules/electron/install.js` 补装（README 已写明）。
8. 角色状态、消息时间、验收清单等均为展示用占位，不反映真实持久化状态。

## 9. 下一步建议

1. **接入 PI SDK**：先在 `src/runtime` 内实现单会话的创建、发送、取消、关闭；把 SDK 细节封装在 runtime 的会话接口层。
2. **接通 Chief 对话**：把 renderer 的本地占位替换为 IPC -> runtime -> PI 会话的真实链路，并加入流式/非流式状态。
3. **建立编排骨架**：组织、派发、汇报回流、任务状态；同时把 `src/runtime/index.ts` 中的 TODO 落到具体模块。
4. **持久化选型**：优先评估 Electron 内置 `node:sqlite`；若使用 `better-sqlite3`，需要配 `@electron/rebuild` 并固定 Electron ABI。
5. **可靠性**：runtime 退出后的自动重启/退避重连、健康检查定时化、应用退出时的优雅终止。
6. **打包与回归**：增加 Windows 安装包构建和基于截图的端到端冒烟测试。

## 10. 边界声明

- 未修改本机 PI 模型配置。
- 未修改项目根目录以外的任何项目。
- 本轮只交付桌面骨架，未开始 PI 接入、派发 / 汇报 / 归档等后续阶段。
