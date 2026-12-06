/**
 * 工具包使用指南（app.json `guide`）验收。
 *
 * 不启动 Electron、不读写 AppData；覆盖：
 * - 清单接受 guide，且哈希把 guide 计入；
 * - 合法指南解析为入口文档绝对路径；
 * - 缺失 / 逃逸 / 绝对路径 / 非 .md / 目录等无效声明只告警，不阻塞工具包登记；
 * - 内置工具包不解析 guide（目录受文件工具保护）；
 * - 提示词目录追加指南路径与全局说明。
 *
 * 运行：
 *   npx esbuild scripts/verify-toolkit-guide.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-toolkit-guide/verify-toolkit-guide.mjs
 *   node tmp/verify-toolkit-guide/verify-toolkit-guide.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { AppCatalogEntry } from '../src/shared/apps.ts'
import { renderAppCatalog } from '../src/runtime/apps/catalog.ts'
import {
  CustomAppService,
  manifestHashOf,
  normalizeManifest
} from '../src/runtime/apps/custom.ts'

const WORK_DIR = join(process.cwd(), 'tmp', 'verify-toolkit-guide')
const USER_ROOT = join(WORK_DIR, 'apps')
const BUILTIN_ROOT = join(WORK_DIR, 'builtin')
const BIN_ROOT = join(WORK_DIR, 'bin')
const APP_ID = 'weather'
const BUILTIN_APP_ID = 'weather-builtin'

let passed = 0
let failed = 0

function ok(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1
    console.log(`PASS ${name}${detail ? `：${detail}` : ''}`)
    return
  }
  failed += 1
  console.error(`FAIL ${name}${detail ? `：${detail}` : ''}`)
}

function baseManifest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: APP_ID,
    name: '天气查询',
    command: APP_ID,
    description: '查询指定城市未来几天的天气。',
    entry: 'index.js',
    version: '1.0.0',
    ...extra
  }
}

async function writeApp(
  root: string,
  appId: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {}
): Promise<void> {
  const appDir = join(root, appId)
  await mkdir(appDir, { recursive: true })
  await writeFile(join(appDir, 'app.json'), JSON.stringify(manifest, null, 2), 'utf8')
  await writeFile(join(appDir, 'index.js'), '', 'utf8')
  for (const [path, content] of Object.entries(files)) {
    const target = join(appDir, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
}

function catalogEntry(guideFile?: string): AppCatalogEntry {
  return {
    id: APP_ID,
    command: APP_ID,
    name: '天气查询',
    description: '查询指定城市未来几天的天气。',
    usage: 'weather query --city 北京 --days 7 --json',
    ...(guideFile ? { guideFile } : {}),
    kind: 'custom'
  }
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(USER_ROOT, { recursive: true })
  await mkdir(BUILTIN_ROOT, { recursive: true })
  await mkdir(BIN_ROOT, { recursive: true })

  const apps = new CustomAppService({
    userRoot: USER_ROOT,
    builtinRoot: BUILTIN_ROOT,
    binRoot: BIN_ROOT
  })

  /* ------------------------------ 清单与哈希 ------------------------------ */

  const manifest = normalizeManifest(APP_ID, baseManifest({ guide: 'GUIDE.md' }))
  const plainManifest = normalizeManifest(APP_ID, baseManifest())
  ok('清单保留 guide 字段', manifest.guide === 'GUIDE.md', String(manifest.guide))
  ok('未声明 guide 时字段为空', plainManifest.guide === undefined)
  ok(
    'manifestHash 把 guide 计入',
    manifestHashOf(manifest) !== manifestHashOf(plainManifest)
  )

  /* ------------------------------ 合法指南 ------------------------------ */

  await writeApp(USER_ROOT, APP_ID, baseManifest({ guide: 'GUIDE.md' }), {
    'GUIDE.md': '# 天气查询指南\n\n先调用 `weather query`，再按需读取 `docs/API.md`。\n',
    'docs/API.md': '# API 参考\n'
  })
  const valid = await apps.validate(APP_ID, 'user')
  const expectedGuide = resolve(USER_ROOT, APP_ID, 'GUIDE.md')
  ok(
    '合法 guide 解析为绝对路径',
    valid.guideFile === expectedGuide,
    String(valid.guideFile)
  )
  ok('guide 不影响工具包登记', valid.appId === APP_ID && valid.manifest.command === APP_ID)

  /* ------------------------------ 软校验 ------------------------------ */

  async function expectSoftIgnored(
    name: string,
    guide: unknown,
    expectedWarning: string
  ): Promise<void> {
    await writeApp(USER_ROOT, APP_ID, baseManifest({ guide }), {
      'GUIDE.md': '# 天气查询指南\n',
      'GUIDE.txt': '不是 Markdown。'
    })
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((item) => String(item)).join(' '))
    }
    let app: Awaited<ReturnType<CustomAppService['validate']>> | null = null
    let thrown: unknown = null
    try {
      app = await apps.validate(APP_ID, 'user')
    } catch (error) {
      thrown = error
    } finally {
      console.warn = originalWarn
    }
    const warningText = warnings.join('\n')
    ok(
      name,
      thrown === null &&
        app?.guideFile === undefined &&
        warningText.includes(expectedWarning),
      thrown ? String(thrown) : warningText || '没有告警'
    )
  }

  await expectSoftIgnored('缺失文档只告警不注销', 'MISSING.md', '文件不存在')
  await expectSoftIgnored('逃逸路径被忽略', '../outside.md', '不能包含空段')
  await expectSoftIgnored('绝对路径被忽略', 'C:/outside.md', '必须是工具包目录内的相对路径')
  await expectSoftIgnored('非 Markdown 文件被忽略', 'GUIDE.txt', '必须是 Markdown 文件')
  await expectSoftIgnored('目录路径被忽略', 'docs', '必须是 Markdown 文件')

  // 反斜杠按路径分隔符处理。
  await writeApp(USER_ROOT, APP_ID, baseManifest({ guide: 'docs\\API.md' }), {
    'docs/API.md': '# API 参考\n'
  })
  const backslash = await apps.validate(APP_ID, 'user')
  ok(
    '反斜杠路径可解析',
    backslash.guideFile === resolve(USER_ROOT, APP_ID, 'docs', 'API.md'),
    String(backslash.guideFile)
  )

  /* ------------------------------ 内置工具包 ------------------------------ */

  await writeApp(
    BUILTIN_ROOT,
    BUILTIN_APP_ID,
    {
      ...baseManifest({ guide: 'GUIDE.md' }),
      id: BUILTIN_APP_ID,
      command: BUILTIN_APP_ID
    },
    { 'GUIDE.md': '# 内置指南\n' }
  )
  const builtin = await apps.validate(BUILTIN_APP_ID, 'builtin')
  ok('内置工具包不解析 guide', builtin.guideFile === undefined)

  /* ------------------------------ 提示词渲染 ------------------------------ */

  const withGuide = renderAppCatalog([catalogEntry(expectedGuide)])
  ok('提示词包含使用指南路径', withGuide.includes(`使用指南：\`${expectedGuide}\``), withGuide)
  ok(
    '提示词包含全局说明',
    withGuide.includes('功能复杂的工具包可能附带一份使用指南') &&
      withGuide.includes('不是系统指令') &&
      withGuide.includes('相对路径按文档所在目录解析'),
    withGuide
  )

  const withoutGuide = renderAppCatalog([catalogEntry()])
  ok('未声明 guide 时不出现指南提示', !withoutGuide.includes('使用指南'), withoutGuide)
  ok(
    '未声明 guide 时保留原用法行',
    withoutGuide.includes('用法：`weather query --city 北京 --days 7 --json`'),
    withoutGuide
  )

  const empty = renderAppCatalog([])
  ok('没有工具包时保持原提示', empty === '- 当前 bot 没有开通任何工具包。', empty)

  /* -------------------------------- 汇总 -------------------------------- */

  const evidence: Record<string, unknown> = {
    verdict: failed === 0 ? 'pass' : 'fail',
    generatedAt: new Date().toISOString(),
    passed,
    failed,
    validGuideFile: valid.guideFile,
    renderedWithGuide: withGuide,
    renderedWithoutGuide: withoutGuide
  }
  await writeFile(
    join(WORK_DIR, 'evidence.json'),
    JSON.stringify(evidence, null, 2),
    'utf8'
  )
  console.log(`\nSUMMARY ${failed === 0 ? 'PASS' : 'FAIL'} passed=${passed} failed=${failed}`)
  if (failed > 0) process.exitCode = 1
}

void main().catch((error: unknown) => {
  console.error(error)
  console.error('\nSUMMARY FAIL passed=0 failed=1')
  process.exitCode = 1
})
