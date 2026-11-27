# Raya Chief 真实 PI 会话 · 验收报告

- 验收日期：2026-11-27
- 范围：把与 Chief 的对话从本地占位改为真实 PI 会话；不实现派发、汇报、归档
- 仓库：`C:\Users\zhouhanlin\Desktop\Raya`
- 应用版本：0.1.0（窗口标题 **Raya**）
- Runtime 版本：`0.2.0-chief-session`
- Runtime 协议版本：2
- 模型（沿用本机默认）：`opencode-go/deepseek-v4.1-flash`

## 1. 结论

本轮完成。Chief 的对话已经运行在现有 Electron `utilityProcess`（`src/runtime`）内的 PI 官方 SDK `createAgentSession()` 会话中，不再是本地占位回显：

- 在界面输入中文后，收到模型的真实流式回复；
- 同一会话的第二轮能复述并引用第一轮的提问，证明上下文连续；
- 支持取消生成、开始新对话、应用关闭时释放会话；
- 主进程仍拉起 `utilityProcess`，启动健康检查与手动复查均通过；
- 出错或空回复会在对话区给出简体中文提示，不静默失败。

两轮验收对话的完整原文见 [`transcript.md`](./transcript.md)；界面截图见 [`01-chief-first-reply.png`](./01-chief-first-reply.png) 与 [`02-chief-second-turn.png`](./02-chief-second-turn.png)。

### 完成标准对照

| 标准 | 结果 | 证据 |
| --- | --- | --- |
| `npm run dev` 启动 Raya，窗口标题仍为 Raya | 通过 | [`01-chief-first-reply.png`](./01-chief-first-reply.png) 含 Windows 标题栏；`window-info.txt` |
| 输入中文收到模型真实回复 | 通过 | [`transcript.md`](./transcript.md) 第 1 轮；`dev-run.log` 中 `prompt finished textLength=181` |
| 同一会话第二轮能接上上下文 | 通过 | [`transcript.md`](./transcript.md) 第 2 轮；[`02-chief-second-turn.png`](./02-chief-second-turn.png) |
| 主进程仍拉起 utilityProcess，健康检查可用 | 通过 | `dev-run.log`：runtime PID 17304；启动 3 ms、手动复查 1 ms，`checkCount=2`；[`05-runtime-health.png`](./05-runtime-health.png) |
| 取消 / 新对话 / 关闭会话 | 通过 | [`03-generating.png`](./03-generating.png)、[`04-cancelled.png`](./04-cancelled.png)；`health-check.log` 中关闭序列 |
| `_accept/chief-session/` 内有截图、transcript、报告 | 通过 | 本目录 |

## 2. 运行环境

| 项 | 值 |
| --- | --- |
| OS | Windows（1920x1080 桌面会话） |
| 宿主 Node.js | v24.3.0 |
| Electron | 45.5.0（内置 Node v24.22.3） |
| electron-vite / Vite | 4.0.1 / 7.3.8 |
| React / React DOM | 19.3.1 / 19.3.1 |
| TypeScript | 5.9.3 |
| PI SDK | `@earendil-works/pi-coding-agent` 1.6.1（本轮新增到 dependencies） |

## 3. 实现方式

### 3.1 会话建在哪一层

会话完全建在 **`utilityProcess` 的 runtime 进程**里，不在 renderer，也不在主进程：

```text
renderer (React)
  │  window.raya.chief.send / cancel / newConversation / onEvent
  ▼
preload (contextBridge)
  │  IPC invoke / event
  ▼
main (Electron)
  │  RuntimeSupervisor：命令转发、状态缓存、超时与优雅关闭
  ▼
utilityProcess (src/runtime)
  │  ChiefSessionService
  ▼
SdkSessionBackend
  │  PI SDK createAgentSession() / session.prompt() / abort() / dispose()
  ▼
本机 PI 默认 provider / 模型 / 认证
```

- `src/runtime/index.ts`：runtime 入口；负责 `runtime-ready`、ping/pong、Chief 命令路由。
- `src/runtime/chief/service.ts`：Chief 会话状态机；懒创建、单并发发送、流式增量、取消、新对话、关闭、中文错误收口。
- `src/runtime/chief/sdk-backend.ts`：PI SDK 实现；唯一直接引用 SDK 的文件。
- `src/runtime/chief/backend.ts`：统一会话接口 `SessionBackend`（创建）/ `AgentSessionHandle`（发送、取消、关闭），上层不依赖 SDK 类型。
- `src/main/runtime-supervisor.ts`：utilityProcess 看管、健康检查、Chief 命令转发、状态缓存、关闭握手。
- `src/renderer/src/components/ChatPanel.tsx`：只通过 `window.raya.chief` 订阅状态和发送消息。

统一接口定义如下，未来换 `pi --mode rpc` 时只需新增一个实现：

```ts
interface SessionBackend {
  create(options: SessionCreateOptions): Promise<AgentSessionHandle>
}

interface AgentSessionHandle {
  readonly id: string
  readonly modelLabel: string | null
  send(text: string): Promise<string | undefined>
  cancel(): Promise<void>
  close(): Promise<void>
}
```

### 3.2 如何复用本机 PI 认证

`SdkSessionBackend.create()` 调用 SDK 时故意**不传**以下选项：

- `model`
- `thinkingLevel`
- `modelRuntime`
- `settingsManager`

因此 `createAgentSession()` 使用本机默认 `ModelRuntime`，读取：

- `%USERPROFILE%\.pi\agent\auth.json`
- `%USERPROFILE%\.pi\agent\models.json`
- `%USERPROFILE%\.pi\agent\settings.json`

本轮实际解析到本机默认设置：provider `opencode-go`、模型 `deepseek-v4.1-flash`、思考等级 `max`。界面只读取 `session.model` 做展示，不参与模型选择。

没有修改任何 PI 配置文件，没有把 API key 写入仓库；`auth.json` 只被 SDK 读取。若认证失效，`describeChiefError()` 会把错误映射成中文提示，引导先运行 `pi` 登录。

### 3.3 Chief 角色提示词与工具范围

- `src/runtime/chief/prompt.ts` 定义了 Chief 的系统提示词：Raya 总指挥、面向用户、先澄清需求、先给结论；明确本阶段没有工具，不能声称已经派发任务或调动其他角色。
- 使用 `DefaultResourceLoader` 的 `systemPromptOverride` 替换系统提示词，并设置 `noExtensions`、`noSkills`、`noPromptTemplates`、`noThemes`、`noContextFiles`，避免把仓库的 `AGENTS.md`、用户扩展等无关资源带进 Chief 会话。
- `noTools: 'all'`：本阶段 Chief 不启用任何工具，不能读写文件或执行命令。
- `SessionManager.inMemory()`：本轮不做会话落盘；应用退出或新对话后历史不保留。

### 3.4 流式输出与状态

- 后端订阅 `session.subscribe()`，把 `message_update` 的 `text_delta` 转成 `chief-delta` 事件，经 runtime → main → renderer 推送。
- 每轮开始、结束、取消、报错时发送完整 `chief-state` 快照；最终快照会校正流式增量。
- 最终文本只取本次 `prompt()` 期间产生的 assistant `message_end`，避免拿上一轮文本兜底。
- 界面状态包括：`Chief 建立会话中 / 已就绪 / 发送中 / 生成中 / 取消中 / 已取消 / 出错 / 已关闭`；生成中显示“正在生成…”和“停止生成”按钮。

### 3.5 错误处理

`src/runtime/chief/errors.ts` 把错误映射为可读的简体中文，覆盖：

- 认证失败 / 凭证不可用（提示先运行 `pi` 登录）；
- 429 限流；
- 网络失败 / 超时 / 代理问题；
- 上下文超限；
- 找不到默认模型；
- 其他未知错误（保留截断后的原始信息）。

模型返回空回复（例如只产生思考内容、没有最终文字）时，不会被当作成功：该轮标记为「生成失败」，并在对话区追加中文说明，提示重试或把问题描述得更具体。

### 3.6 取消、新对话与关闭

- **取消**：`ChiefSessionService.cancel()` 调用 `session.abort()`，等待会话回到空闲；状态变为 `已取消`，已生成的部分文本保留。
- **新对话**：`chief-new` 先 `dispose()` 当前 `AgentSession`，清空消息，再创建新会话；用 `epoch` 防止创建中的旧会话覆盖新会话。
- **应用关闭**：主进程 `before-quit` 先发 `chief-close` 给 runtime；runtime 执行 `session.dispose()` 后回 `chief-closed`；主进程再终止 utilityProcess。日志实测为：

```text
[raya:main] graceful shutdown: closing Chief session
[raya:chief] session closed
[raya:runtime] chief close acknowledged
[raya:main] stopping utilityProcess
[raya:main] utilityProcess exited code=0 stopping=true
```

### 3.7 健康检查

- 主进程仍在 `app.whenReady` 后 `utilityProcess.fork(out/main/runtime.js)`。
- 为避免 PI SDK 首次加载阻塞启动健康检查，runtime 改为在**第一次 ping/pong 之后**再预热 Chief 会话。
- 启动检查：`latencyMs=3`、`checkCount=1`、runtime PID 17304。
- 手动复查：`latencyMs=1`、`checkCount=2`，界面见 [`05-runtime-health.png`](./05-runtime-health.png)。

## 4. 如何启动与验收

```powershell
cd C:\Users\zhouhanlin\Desktop\Raya
npm install
npm run dev
```

窗口标题为 **Raya**。在 Chief 输入框输入中文即可收到真实回复；生成中可点“停止生成”，头部“新对话”会释放旧会话并创建新会话。

可选验收脚本（通过 Electron 远程调试端口操作界面）：

```powershell
npm run dev -- --remoteDebuggingPort 9222
node scripts/chief-session-cdp.mjs state
node scripts/chief-session-cdp.mjs send "你好 Chief"
node scripts/chief-session-cdp.mjs wait 180
node scripts/chief-session-cdp.mjs dump _accept/chief-session/transcript.raw.json
node scripts/chief-session-cdp.mjs cancel
node scripts/chief-session-cdp.mjs new
```

截图脚本仍使用 `scripts/capture-window.ps1`（Win32 `PrintWindow` + 置顶窗口）。窗口在后台时 PrintWindow 可能抓到旧帧，验收时先由脚本置顶并等待重绘；最终截图均为置顶后的结果。

## 5. 实测记录

### 5.1 两轮真实对话

第 1 轮用户输入：

```text
你好 Chief，请用两三句话介绍一下你自己，并说明 Raya 是做什么的。
```

Chief 回复：见 [`transcript.md`](./transcript.md) 第 1 轮；`dev-run.log` 记录 `prompt finished textLength=181`。

第 2 轮用户输入：

```text
那我们这个会话现在进行到哪一步了？请用一句话总结，并说明你还记得我上一条问的是什么。
```

Chief 在回复中复述了第 1 轮的提问，证明同一 `AgentSession` 的上下文连续；日志记录 `textLength=95`。

### 5.2 生成中与取消

另开一个新会话，发送：

```text
请详细写一份 Raya 的完整产品白皮书，至少 1000 字，分章节展开。
```

- [`03-generating.png`](./03-generating.png)：显示 `Chief 生成中`、消息区“正在生成…”、按钮“停止生成”。
- 点击“停止生成”后，[`04-cancelled.png`](./04-cancelled.png)：显示 `Chief 已取消`、消息气泡“已取消”。本次取消发生在首个文本增量之前，因此没有保留部分正文；取消能力本身已验证。

取消测试不属于两轮验收 transcript；两轮验收对话在取消测试之前已经导出。

### 5.3 关闭与会话释放

通过窗口关闭触发 `before-quit`，日志确认 `session closed`、`chief close acknowledged`、utilityProcess `exit code=0`。完整摘录见 [`health-check.log`](./health-check.log)。

## 6. 证据文件

| 文件 | 说明 |
| --- | --- |
| [`01-chief-first-reply.png`](./01-chief-first-reply.png) | 完整运行窗口（含标题栏 Raya）与第 1 轮真实回复 |
| [`02-chief-second-turn.png`](./02-chief-second-turn.png) | 同一会话第 2 轮，Chief 引用上一轮内容 |
| [`03-generating.png`](./03-generating.png) | 「生成中」状态与“停止生成”按钮 |
| [`04-cancelled.png`](./04-cancelled.png) | 取消后的「已取消」状态 |
| [`05-runtime-health.png`](./05-runtime-health.png) | 手动健康检查：1 ms、通过次数 2、runtime PID 17304 |
| [`transcript.md`](./transcript.md) | 用户原话与 Chief 完整回复原文（未改写） |
| [`transcript.raw.json`](./transcript.raw.json) | 界面导出的机器可读对话快照 |
| [`dev-run.log`](./dev-run.log) | 本轮 `npm run dev` 完整日志（含会话、流式、取消、关闭） |
| [`health-check.log`](./health-check.log) | 健康检查与会话关闭日志摘录 |
| [`window-info.txt`](./window-info.txt) | 窗口标题、PID、runtime 版本、会话 ID |
| [`checks.log`](./checks.log) | 最终 `npm run typecheck` / `npm run build` 输出 |
| [`report.md`](./report.md) | 本报告 |

## 7. 已知限制

1. **会话不持久化**：使用 `SessionManager.inMemory()`，应用重启或“新对话”后历史丢失；没有写入 PI 会话文件或 SQLite。
2. **只接入 Chief**：没有向架构师 / 开发 / 审查派发、汇报、归档；组织数据仍是占位。
3. **没有工具**：Chief 不能读写文件、执行命令，因此不会产生真实工程变更。
4. **首次加载延迟**：依赖刚安装后的第一次 Electron 运行中，PI SDK 首次加载曾观察到约 27 秒（疑似 Windows Defender 扫描新安装文件）；之后稳定在约 1.3 秒。已把会话预热放在首次健康检查之后，因此启动健康检查不受影响，但第一次进入 Chief 会话仍可能等待“建立会话中”。
5. **取消可能无正文**：如果在首个文本增量前取消，界面只会显示“已取消”，没有部分回复；这是预期行为。
6. **空回复会报错**：模型只返回思考内容时，界面显示「生成失败」和中文说明，不会伪装成成功。
7. **不渲染 Markdown**：模型回复以纯文本显示，`**`、`-`、表格等 Markdown 语法会原样出现；本轮按约束没有改 UI 视觉风格。
8. **runtime 不自动重启**：异常退出后界面显示中文错误，需要重启应用。
9. **macOS 窗口关闭未单独处理**：Windows 上关闭窗口会退出应用并释放会话；macOS 关闭窗口不退出应用，当前未在窗口关闭时单独关闭 Chief 会话（需等应用退出或点“新对话”）。
10. **单会话**：只有一个 Chief 会话；未来多角色需要每个角色独立的会话管理与权限边界。

## 8. 下一步建议

1. **持久化**：用 SQLite 或 PI 会话文件保存 Chief 历史，应用重启后恢复；同时保存消息状态与错误。
2. **RPC 后端**：新增 `RpcSessionBackend` 实现同一 `SessionBackend` 接口，验证从 SDK 切换到 `pi --mode rpc` 的路径。
3. **派发链路**：实现组织、任务状态机、Chief → 架构师 / 开发 / 审查的派发与汇报回流。
4. **归档**：把执行者汇报落成 Markdown，并在界面提供归档查看。
5. **工具与权限**：按技术决策为 Chief 注册派发 / 汇报 / 归档工具，采用 codemode 暴露，并实现角色级工具白名单。
6. **可靠性**：runtime 异常重启与退避、健康检查定时化、取消/关闭的更多边界测试。
7. **打包与回归**：增加 Windows 安装包构建和基于截图的端到端冒烟测试。

## 9. 边界声明

- 未实现向架构师 / 开发 / 审查的派发、汇报或归档。
- 未改 UI 视觉风格；只在现有布局中加入会话状态、停止生成、新对话和错误提示。
- 未修改本机 PI 模型配置、认证文件或其它目录中的项目。
- 未把 API key 写入仓库；仓库中新增的仅是 PI SDK 依赖与代码。
- 未升级或更换与本轮无关的依赖。
