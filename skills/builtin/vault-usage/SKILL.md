---
name: vault-usage
description: 在 Raya 中使用保险库密钥的规范。需要调用外部服务、读取 API Key 或密码时使用。
---

# 保险库密钥引用

1. 先调用 `read_vault` 查看你有权使用的条目；它只返回名称与用途，不要猜名称。
2. 在 shell 中用 `$env:RAYA_VAULT_<名称>` 引用，放在双引号里；也可以直接写 `{{vault:<名称>}}`。
3. 不要把密钥值 echo 到输出、写入文件或贴进回复。
4. 缺少条目或没有授权时，请用户到「设置 → 保险库」添加并给对应成员授权。

## 示例

```powershell
curl -H "Authorization: Bearer $env:RAYA_VAULT_EXAMPLE_API_KEY" https://api.example.com
```
