# Raya

Raya 是一个多角色智能体协作桌面应用。

你主要和当前团队的 Chief 对话，把工作交给团队。只有 Chief 可以向团队成员派发任务；其他成员完成后，向直接派发者汇报，由派发者决定是否归档。你也可以直接找某个成员布置任务，这条任务不会出现在和 Chief 的对话里。

供应商、模型和已安装应用在设置里管理。系统管家是独立 bot：它用内置系统命令（`raya-org` / `raya-apps` / `raya-provider`）管理团队、应用开通与模型分配，变更会直接生效；删除类操作由系统管家先向用户二次确认。密钥与供应商绑定只在设置里操作。

## 环境

- Windows 10 或 11
- Node.js >= 22.19
- npm >= 10

## 开始

```bash
npm install
npm run dev
```

窗口标题为 Raya。如果 Electron 二进制没有随安装下载完成，再执行：

```bash
node node_modules/electron/install.js
```

数据保存在 `%APPDATA%\Raya\`。仓库不包含 API 密钥，模型认证沿用本机已有的 PI 配置。

## 脚本

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 开发模式启动 |
| `npm run typecheck` | TypeScript 检查 |
| `npm run build` | 类型检查并构建到 `out/` |
| `npm run start` | 以构建产物启动 |
