你是在为桌面应用「Raya」搭建第一个可运行的项目骨架。工作目录就是当前项目根目录：C:\Users\zhouhanlin\Desktop\Raya

请先阅读技术决策文档，再动手：
C:\Users\zhouhanlin\Desktop\多角色智能体协作桌面应用-技术决策记录.md

本轮只做骨架，不要实现完整的多 Agent 编排，也不要接入 PI SDK。目标是：在本机用开发模式真正跑起来一个名为 Raya 的 Electron 窗口，并留下可复查的验收证据。

## 技术约束（必须遵守）
- 桌面技术栈：Electron + React + TypeScript。推荐用 electron-vite 这类成熟脚手架，但最终必须是 TypeScript + React。
- 目录按四层划分，不要把 PI 或业务逻辑写进界面层：
  - 界面层：src/renderer（React）。只通过 IPC 和后台通信，不直接调用 Node 原生能力去跑 agent。
  - 主进程：src/main。窗口、应用生命周期，拉起并看管 utilityProcess。
  - 运行时与编排：src/runtime，运行在 Electron utilityProcess 中。本轮只做进程拉起和健康检查（例如 ping/pong），用注释标出以后放会话管理、编排和自定义工具的位置。
  - 持久化层：src/persistence。本轮只放模块边界和空实现/占位（例如打开或创建本地 SQLite 的接口骨架）。不要在这一轮死磕原生模块编译；如果 better-sqlite3 在 Electron 里不好装，先留接口和说明，改用后续再接的方案，不要因此卡住窗口跑不起来。
- 应用显示名和窗口标题用 Raya；npm 包名用 raya。
- 需要有清晰的开发启动方式（例如 npm install 后 npm run dev），并在 README.md 里写明如何安装和启动。
- 代码、注释、提交说明可用中文或英文，但用户可见文案用简体中文。
- 不要改动用户本机的 PI 模型配置，不要去改其它目录里的项目。

## 本轮界面最低要求
做一个固定最小组织的空壳界面（数据可以是写死的占位，不必接真实会话）：
- 能看到四个角色：Chief、架构师、开发、审查
- 有一个和 Chief 对话的主区域（输入框可以先只做本地占位，不必真正发到模型）
- 能看出这是 Raya，而不是脚手架默认的 Hello World 模板页

## 完成标准
1. 在本机开发模式成功启动 Electron，窗口标题为 Raya，界面符合上面的最低要求。
2. 启动时主进程会拉起 utilityProcess，并且能完成至少一次健康检查（把方法和结果写进验收说明）。
3. README 写清启动命令。
4. 在项目内创建目录 `_accept/skeleton/`，放入本轮验收证据，至少包括：
   - 正在运行的应用窗口截图（必须能看清窗口标题和界面内容，不要只截终端）
   - 如有角色列表或对话主区域，再补 1–2 张关键界面截图
   - `report.md`：说明你做了什么、目录结构、如何启动、utilityProcess 健康检查结果、已知限制、下一步建议
5. 不要在报告里只写「已完成」而不给截图。没有窗口截图就视为未完成。

完成后不要开始下一阶段（不要接入 PI、不要做派发/汇报/归档）。把结果写在 `_accept/skeleton/report.md`。
