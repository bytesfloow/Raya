---
name: raya-toolkit-development
description: 在 Raya 中创建自定义 CLI 工具包的规范。需要新增、修改或排查 Raya 工具包时使用。
---

# Raya 自定义工具包开发

一个工具包一个目录：`{工具包目录}/{appId}/`，目录里放工具包清单 `app.json` 与入口文件。

- `appId`：2–64 位小写字母、数字或短横线，必须与目录名一致。
- `command`：全局唯一，不能占用 `raya` 或 `raya-*`。
- 工具包清单 `app.json` 必填：`id`、`name`、`command`、`description`、`runtime`（`node` / `python` / `exe`）、`entry`、`version`。
- 可选 `usage`：一句话用法，会进入系统提示词。
- 写好后用 shell 自测（例如 `my_app --help`），确认可用再告诉用户。

## 最小示例

```json
{
  "id": "my-app",
  "name": "My Toolkit",
  "command": "my_app",
  "description": "一句话说明用途",
  "runtime": "node",
  "entry": "index.js",
  "version": "1"
}
```
