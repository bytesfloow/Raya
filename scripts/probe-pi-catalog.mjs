// 临时只读探查：列出本机 PI SDK 支持的提供商与模型（不修改任何 PI 配置）。
const sdk = await import('@earendil-works/pi-coding-agent')
const runtime = await sdk.ModelRuntime.create({
  authPath: sdk.getAuthPath?.() ?? undefined,
  modelsPath: sdk.getModelsPath?.() ?? undefined,
  allowModelNetwork: false,
  refreshOnCreate: false
})
const providers = runtime.getProviders()
const result = providers.map((p) => ({
  id: p.id,
  name: p.name,
  chatModels: runtime.getModels(p.id).map((m) => m.id),
  auth: runtime.getProviderAuthStatus(p.id)
}))
console.log(JSON.stringify(result, null, 2))
process.exit(0)
