/** 重新生成 B 组夹具证据（Node 直接捕获 stdout，避免 PowerShell 编码问题）。 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const dir = join(root, 'tmp', 'providers-models')
const fixtures = `${dir}/isolated`
const cdp = (command, ...args) =>
  execFileSync(process.execPath, ['scripts/providers-models-cdp.mjs', command, ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024
  })
const save = (name, text) => writeFileSync(`${dir}/${name}`, text, 'utf8')
const settle = () => new Promise((resolve) => setTimeout(resolve, 800))

// 确认当前在 Main bot 对话；夹具写入后会直接执行
console.log(cdp('eval', "(() => ({main: !!document.querySelector('.nav-main.active')}))()").trim())

save('state-b1-action.json', cdp('fixture', `@${fixtures}/fixture-bind-zai.json`))
await settle()
save('state-b1-applied.json', cdp('snapshot'))

save('state-b2-action.json', cdp('fixture', `@${fixtures}/fixture-preselect-google.json`))
await settle()

save('state-b3-action.json', cdp('fixture', `@${fixtures}/fixture-default-override.json`))
await settle()
save('state-b3-applied.json', cdp('settings'))

save('state-b4-save-key-action.json', cdp('fixture', `@${fixtures}/fixture-save-key-zai.json`))
await settle()
save('state-b4-clear-key-action.json', cdp('fixture', `@${fixtures}/fixture-clear-key-zai.json`))
await settle()
save('state-b4-save-key-action2.json', cdp('fixture', `@${fixtures}/fixture-save-key-zai.json`))
await settle()

save('state-b5-remove-action.json', cdp('fixture', `@${fixtures}/fixture-remove-zai.json`))
await settle()

// 恢复默认与覆盖（与 UI 同一条生效路径）
cdp('apply', `@${fixtures}/op-restore-default.json`)
cdp('apply', `@${fixtures}/op-clear-dev-override.json`)
save('settings-final-raw.json', cdp('settings'))
save('snapshot-final-raw.json', cdp('snapshot'))
console.log('regenerated')
