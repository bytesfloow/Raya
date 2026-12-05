/**
 * 自定义工具包 manifest `parameters` 声明与 argv 契约验收。
 *
 * 不启动 Electron、不读 AppData：只调用 normalizeManifest /
 * buildArgsFromParameters / manifestHashOf 这几个纯函数。
 *
 * 运行：
 *   npx esbuild scripts/verify-custom-app-parameters.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-custom-app-parameters/verify-custom-app-parameters.mjs
 *   node tmp/verify-custom-app-parameters/verify-custom-app-parameters.mjs
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CUSTOM_APP_MAX_PARAMETERS } from '../src/shared/apps.ts'
import {
  CustomAppError,
  buildArgsFromParameters,
  manifestHashOf,
  normalizeManifest
} from '../src/runtime/apps/custom.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-custom-app-parameters')
const APP_ID = 'weather-cli'

interface Check {
  name: string
  ok: boolean
  detail: string
}

const checks: Check[] = []
const evidence: Record<string, unknown> = {}
function record(name: string, ok: boolean, detail: string, extra?: unknown): void {
  checks.push({ name, ok, detail })
  if (extra !== undefined) evidence[name] = extra
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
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

function property(
  type: string,
  description: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { type, description, ...extra }
}

const validParameters = {
  properties: {
    city: property('string', '城市名，例如上海。', { default: '上海' }),
    days: property('number', '预报天数，1–7。', { default: 3 }),
    tags: property('array', '附加标签，可重复。', { items: { type: 'string' } }),
    verbose: property('boolean', '是否返回详细字段。', { default: false }),
    unit: property('string', '温度单位。', { enum: ['c', 'f'], default: 'c' })
  },
  required: ['city']
}

/** 断言某个非法清单被拒，且错误码是 manifest_invalid。 */
function expectRejected(name: string, raw: unknown, expectedFragment: string): void {
  try {
    normalizeManifest(APP_ID, raw)
    record(name, false, '预期被拒，但通过了校验')
  } catch (error) {
    const ok =
      error instanceof CustomAppError &&
      error.code === 'manifest_invalid' &&
      error.message.includes(expectedFragment)
    record(
      name,
      ok,
      error instanceof Error ? error.message : String(error),
      error instanceof CustomAppError ? { code: error.code, message: error.message } : undefined
    )
  }
}

function expectArgs(
  name: string,
  manifest: ReturnType<typeof normalizeManifest>,
  input: Record<string, unknown>,
  expected: string[]
): void {
  let actual: string[]
  try {
    actual = buildArgsFromParameters(manifest, input)
  } catch (error) {
    record(name, false, `意外抛错：${error instanceof Error ? error.message : String(error)}`)
    return
  }
  record(
    name,
    JSON.stringify(actual) === JSON.stringify(expected),
    `input=${JSON.stringify(input)} → ${JSON.stringify(actual)}`,
    { input, expected, actual }
  )
}

function expectArgsRejected(
  name: string,
  manifest: ReturnType<typeof normalizeManifest>,
  input: Record<string, unknown>,
  expectedFragment: string
): void {
  try {
    const actual = buildArgsFromParameters(manifest, input)
    record(name, false, `预期抛错，但返回了 ${JSON.stringify(actual)}`)
  } catch (error) {
    const ok =
      error instanceof CustomAppError &&
      error.code === 'parameter_invalid' &&
      error.message.includes(expectedFragment)
    record(name, ok, error instanceof Error ? error.message : String(error))
  }
}

async function main(): Promise<void> {
  await mkdir(OUTPUT_DIR, { recursive: true })

  /* ------------------------------- 合法清单 ------------------------------- */

  const manifest = normalizeManifest(
    APP_ID,
    baseManifest({ parameters: validParameters })
  )
  const normalized = manifest.parameters
  record(
    'valid-manifest-accepted',
    normalized !== undefined &&
      Object.keys(normalized.properties).join(',') === 'city,days,tags,verbose,unit' &&
      JSON.stringify(normalized.required) === '["city"]' &&
      normalized.properties.city.default === '上海' &&
      normalized.properties.unit.enum !== undefined &&
      normalized.properties.tags.items?.type === 'string',
    `properties=${Object.keys(normalized?.properties ?? {}).join(',')} required=${JSON.stringify(
      normalized?.required
    )}`,
    { manifest }
  )

  const parameterless = normalizeManifest(APP_ID, baseManifest())
  record(
    'manifest-without-parameters-still-valid',
    parameterless.parameters === undefined && parameterless.command === APP_ID,
    `parameters=${String(parameterless.parameters)}`,
    { manifest: parameterless }
  )

  const hashWithParameters = manifestHashOf(manifest)
  const hashWithout = manifestHashOf(parameterless)
  record(
    'manifest-hash-covers-parameters',
    hashWithParameters !== hashWithout &&
      manifestHashOf(normalizeManifest(APP_ID, baseManifest({ parameters: validParameters }))) ===
        hashWithParameters,
    `with=${hashWithParameters.slice(0, 12)} without=${hashWithout.slice(0, 12)}`,
    { hashWithParameters, hashWithout }
  )

  /* ------------------------------ argv 契约 ------------------------------ */

  expectArgs(
    'argv-declaration-order-and-array-repeat',
    manifest,
    {
      verbose: true,
      city: '上海',
      tags: ['a', 'b'],
      days: 3,
      unit: 'f'
    },
    ['--city', '上海', '--days', '3', '--tags', 'a', '--tags', 'b', '--verbose', '--unit', 'f']
  )
  expectArgs('argv-boolean-false-omitted', manifest, { verbose: false, city: '北京' }, [
    '--city',
    '北京'
  ])
  expectArgs('argv-omitted-keys-skipped', manifest, { days: 1 }, ['--days', '1'])
  expectArgs('argv-empty-input', manifest, {}, [])
  expectArgs('argv-array-empty-sends-nothing', manifest, { tags: [] }, [])
  expectArgs('argv-number-serialized', manifest, { days: 0.5 }, ['--days', '0.5'])

  /* ------------------------------ 非法用例 ------------------------------ */

  const tooMany: Record<string, unknown> = {}
  for (let index = 0; index < CUSTOM_APP_MAX_PARAMETERS + 1; index += 1) {
    tooMany[`p${index}`] = property('string', '占位参数。')
  }
  expectRejected(
    'reject-too-many-parameters',
    baseManifest({ parameters: { properties: tooMany } }),
    `最多声明 ${CUSTOM_APP_MAX_PARAMETERS} 个参数`
  )
  expectRejected(
    'reject-empty-properties',
    baseManifest({ parameters: { properties: {} } }),
    '至少要声明 1 个参数'
  )
  expectRejected(
    'reject-dashed-parameter-name',
    baseManifest({
      parameters: { properties: { 'dry-run': property('boolean', '是否演练。') } }
    }),
    '参数名「dry-run」不合法'
  )
  expectRejected(
    'reject-digit-first-parameter-name',
    baseManifest({ parameters: { properties: { '2fast': property('string', '数字开头。') } } }),
    '参数名「2fast」不合法'
  )
  expectRejected(
    'reject-missing-description',
    baseManifest({
      parameters: { properties: { city: { type: 'string' } } }
    }),
    '参数「city」缺少 description'
  )
  expectRejected(
    'reject-too-long-description',
    baseManifest({
      parameters: { properties: { city: property('string', '城'.repeat(101)) } }
    }),
    'description 过长'
  )
  expectRejected(
    'reject-enum-on-number',
    baseManifest({
      parameters: { properties: { days: property('number', '天数。', { enum: ['1', '2'] }) } }
    }),
    'enum 只能用于 string 类型'
  )
  expectRejected(
    'reject-array-without-items',
    baseManifest({ parameters: { properties: { tags: property('array', '标签。') } } }),
    '必须声明 items'
  )
  expectRejected(
    'reject-items-on-string',
    baseManifest({
      parameters: {
        properties: { city: property('string', '城市。', { items: { type: 'string' } }) }
      }
    }),
    'items 只能用于 array 类型'
  )
  expectRejected(
    'reject-required-unknown-key',
    baseManifest({
      parameters: { properties: { city: property('string', '城市。') }, required: ['days'] }
    }),
    'required 里的「days」没有在 properties 中声明'
  )
  expectRejected(
    'reject-unknown-top-level-key',
    baseManifest({
      parameters: {
        properties: { city: property('string', '城市。') },
        $ref: '#/definitions/city'
      }
    }),
    '不接受字段「$ref」'
  )
  expectRejected(
    'reject-unknown-property-field',
    baseManifest({
      parameters: {
        properties: { city: property('string', '城市。', { pattern: '^[a-z]+$' }) }
      }
    }),
    '不支持字段「pattern」'
  )
  expectRejected(
    'reject-default-type-mismatch',
    baseManifest({
      parameters: { properties: { days: property('number', '天数。', { default: '3' }) } }
    }),
    'default 必须是 number 类型'
  )
  expectRejected(
    'reject-default-outside-enum',
    baseManifest({
      parameters: {
        properties: {
          unit: property('string', '单位。', { enum: ['c', 'f'], default: 'k' })
        }
      }
    }),
    '不在 enum 允许的取值里'
  )
  expectRejected(
    'reject-duplicate-enum',
    baseManifest({
      parameters: {
        properties: { unit: property('string', '单位。', { enum: ['c', 'c'] }) }
      }
    }),
    'enum 有重复值'
  )

  /* --------------------------- argv 非法输入 --------------------------- */

  expectArgsRejected('argv-reject-unknown-key', manifest, { country: 'cn' }, '没有在工具包清单里声明')
  expectArgsRejected('argv-reject-string-for-number', manifest, { days: '3' }, '期望 number')
  expectArgsRejected('argv-reject-number-for-boolean', manifest, { verbose: 1 }, '期望 boolean')
  expectArgsRejected('argv-reject-string-for-array', manifest, { tags: 'a' }, '期望 string 数组')
  expectArgsRejected('argv-reject-non-string-array-item', manifest, { tags: ['a', 2] }, '元素实际是 number')

  const parameterlessArgs = (() => {
    try {
      buildArgsFromParameters(parameterless, { city: '上海' })
      return 'NO-THROW'
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  })()
  record(
    'argv-requires-declared-parameters',
    parameterlessArgs.includes('没有声明 parameters'),
    parameterlessArgs
  )

  /* -------------------------------- 汇总 -------------------------------- */

  const failed = checks.filter((check) => !check.ok)
  const argsTable = [
    { input: { verbose: true, city: '上海', tags: ['a', 'b'], days: 3, unit: 'f' } },
    { input: { verbose: false, city: '北京' } },
    { input: { days: 1 } },
    { input: {} },
    { input: { tags: [] } },
    { input: { days: 0.5 } }
  ].map((row) => ({
    input: row.input,
    argv: (() => {
      try {
        return buildArgsFromParameters(manifest, row.input)
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    })()
  }))

  await writeFile(
    join(OUTPUT_DIR, 'evidence.json'),
    JSON.stringify(
      {
        verdict: failed.length === 0 ? 'pass' : 'fail',
        generatedAt: new Date().toISOString(),
        checks,
        argvTable: argsTable,
        manifestSample: manifest,
        note: '纯函数验收，不读写 AppData，也不启动 Electron。'
      },
      null,
      2
    ),
    'utf8'
  )

  console.log('\nargv 对照表：')
  for (const row of argsTable) {
    console.log(`  ${JSON.stringify(row.input)} → ${JSON.stringify(row.argv)}`)
  }
  console.log(`\nSUMMARY total=${checks.length} passed=${checks.length - failed.length} failed=${failed.length}`)
  if (failed.length > 0) process.exitCode = 1
}

void main().catch((error: unknown) => {
  console.error(error)
  evidence.fatal = error instanceof Error ? error.stack ?? error.message : String(error)
  process.exitCode = 1
})