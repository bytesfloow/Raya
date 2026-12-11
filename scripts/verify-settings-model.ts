/**
 * 模型设置的数据层验证：自己造隔离库，不连真实库、不调用任何模型 API。
 * - 空库建立当前结构，user_version 等于 SCHEMA_VERSION
 * - model_settings 直接执行后设置写入 app_state、密钥写入加密文件
 * - 聊天消息 / 数据库文件 / 密钥文件里都不出现密钥明文
 *
 * 运行：
 *   npx esbuild scripts/verify-settings-model.ts --bundle --platform=node --format=esm \
 *     --outfile=C:/tmp/raya-verify/verify-settings-model.mjs
 *   node C:/tmp/raya-verify/verify-settings-model.mjs [outJsonPath]
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createOrganizationRepository, SCHEMA_VERSION } from '../src/persistence/index.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import {
  MODEL_SETTINGS_STATE_KEY,
  OverlayCredentialStore,
  type ModelSettingsService
} from '../src/runtime/settings/model-settings.ts'
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from '@earendil-works/pi-ai'
import type { ModelSettingsOperation } from '../src/shared/model-settings.ts'

const KEY_MARKER = 'TEMP-KEY-FOR-EVIDENCE-ONLY'
const KEY_FILE_NAME = 'raya-model-keys.json'

/** 数据层替身：不做任何 provider / 网络调用，只按生产的落盘形状写设置与加密密钥。 */
class FixtureModelSettings {
  private readonly keys: Record<string, string> = {}
  private defaultRef = { providerId: 'deepseek', modelId: 'deepseek-v4-pro' }
  private readonly overrides: Record<string, { providerId: string; modelId: string }> = {}

  constructor(
    private readonly repo: ReturnType<typeof createOrganizationRepository>,
    private readonly keyFilePath: string
  ) {}

  async applyOperations(operations: ModelSettingsOperation[]): Promise<string> {
    for (const op of operations) {
      if ((op.kind === 'bind_provider' || op.kind === 'save_key') && op.apiKey) {
        this.keys[op.providerId] = Buffer.from(`raya-encrypted:${op.apiKey}`).toString('base64')
      }
      if (op.kind === 'set_default') {
        this.defaultRef = { providerId: op.providerId, modelId: op.modelId }
      }
      if (op.kind === 'set_override') {
        if (op.ref) this.overrides[op.botId] = { ...op.ref }
        else delete this.overrides[op.botId]
      }
    }
    await writeFile(this.keyFilePath, JSON.stringify({ version: 1, keys: this.keys }), 'utf8')
    this.repo.setAppStateValue(
      MODEL_SETTINGS_STATE_KEY,
      JSON.stringify({
        defaultProviderId: this.defaultRef.providerId,
        defaultModelId: this.defaultRef.modelId,
        overrides: this.overrides,
        updatedAt: new Date().toISOString(),
        boundProviders: [{ providerId: 'deepseek', preselected: ['deepseek-v4-pro'] }]
      })
    )
    return `已设置默认模型：${this.defaultRef.providerId} / ${this.defaultRef.modelId}。`
  }
}

const OUT_PATH = process.argv[2]

/**
 * 回归：OverlayCredentialStore 必须遵守 PI CredentialStore 契约——
 * modify 的 fn 返回 undefined 表示「不变」，而不是删除 / 屏蔽。
 * 本次 bug：OAuth 刷新路径对非 oauth 凭证返回 undefined，Raya 却把它写成 null，
 * 之后 read 永远返回 undefined → “No API key found for "opencode-go"”。
 */
const RAYA_OVERLAY_KEY = 'SK-OVERLAY-REGRESSION-9F3A'
const PI_BASE_KEY = 'SK-PI-AUTHJSON-FALLBACK-71C2'

class FakePiCredentialStore implements CredentialStore {
  private readonly entries = new Map<string, Credential>()

  constructor(seed: Record<string, Credential>) {
    for (const [providerId, credential] of Object.entries(seed)) {
      this.entries.set(providerId, credential)
    }
  }

  async read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
    return this.entries.get(providerId)
  }

  async list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    return Array.from(this.entries, ([providerId, credential]) => ({ providerId, type: credential.type }))
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>
  ): Promise<Credential | undefined> {
    const current = this.entries.get(providerId)
    const next = await fn(current)
    if (next === undefined) return current
    this.entries.set(providerId, next)
    return next
  }

  async delete(providerId: string): Promise<void> {
    this.entries.delete(providerId)
  }
}

const overlayProvider = 'opencode-go'
const overlayBase = new FakePiCredentialStore({
  [overlayProvider]: { type: 'api_key', key: PI_BASE_KEY }
})
const overlay = new OverlayCredentialStore(
  overlayBase,
  (providerId) => (providerId === overlayProvider ? RAYA_OVERLAY_KEY : null),
  () => [overlayProvider]
)

const overlayFirstRead = await overlay.read(overlayProvider)
// PI 的 OAuth 刷新路径：当前凭证不是 oauth 时返回 undefined（保持原样）。
const overlayAfterNoopModifyReturn = await overlay.modify(overlayProvider, async () => undefined)
const overlayAfterNoopModifyRead = await overlay.read(overlayProvider)
const overlayAfterNoopModifyList = await overlay.list()
await overlay.delete(overlayProvider)
const overlayAfterDeleteRead = await overlay.read(overlayProvider)
const overlayAfterDeleteList = await overlay.list()

const workDir = await mkdtemp(join(tmpdir(), 'raya-settings-model-'))
const dbPath = join(workDir, 'raya.db')
const keyFilePath = join(workDir, KEY_FILE_NAME)

const repo = createOrganizationRepository(dbPath)
await repo.open()

// 空库不再种团队 / bot：脚本自己建团队 + 成员，模型覆盖用真实存在的 bot id。
const probeTeam = repo.createOrganization({
  name: '模型设置探针团队',
  description: '回归：模型设置覆盖落在真实 bot 上',
  newChief: { name: '设置首席', responsibilities: '统筹团队工作' },
  newMembers: [{ name: '设置审查员', title: '审查', responsibilities: '审查变更' }]
})
const probeBot = probeTeam.bots.find((bot) => !bot.isChief)
if (!probeBot) throw new Error('探针成员没有建出来：模型覆盖拿不到真实 bot id。')
const probeBotId = probeBot.id

const fake = new FixtureModelSettings(repo, keyFilePath)
const actions = new SystemActionService(
  repo,
  () => undefined,
  () => undefined,
  fake as unknown as ModelSettingsService
)

const operations: ModelSettingsOperation[] = [
  {
    kind: 'bind_provider',
    providerId: 'deepseek',
    apiKey: KEY_MARKER,
    preselected: ['deepseek-v4-pro']
  },
  { kind: 'set_default', providerId: 'deepseek', modelId: 'deepseek-v4-pro' },
  {
    kind: 'set_override',
    botId: probeBotId,
    ref: { providerId: 'deepseek', modelId: 'deepseek-v4-pro' }
  }
]

repo.upsertConversation({ id: 'main', kind: 'main', organizationId: null })
repo.upsertConversationMessage('main', {
  id: 'msg-settings-1',
  role: 'user',
  text: '把默认模型换成 deepseek-v4-pro，并给审查设置覆盖。',
  status: 'complete',
  createdAt: new Date().toISOString()
})

const outcome = await actions.execute({ kind: 'model_settings', input: { operations } })
// 覆盖目标必须是库里真实存在的 bot：关库前把这一次读出来。
const overrideTargetExists = repo.getBot(probeBotId)?.name === '设置审查员'

await repo.close()

const probe = new DatabaseSync(dbPath, { readOnly: true })
const version = (probe.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
const appState = probe
  .prepare('SELECT value FROM app_state WHERE key = ?')
  .get(MODEL_SETTINGS_STATE_KEY) as { value: string } | undefined
const messages = [
  ...probe.prepare('SELECT text FROM conversation_messages').all(),
  ...probe.prepare('SELECT text FROM session_messages').all()
].map((row) => (row as { text: string }).text)
probe.close()

const settings = appState ? JSON.parse(appState.value) : null
const keyRaw = await readFile(keyFilePath, 'utf8').catch(() => '')
const dbBytes = (
  await Promise.all(
    [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].map((path) => readFile(path).catch(() => Buffer.alloc(0)))
  )
).reduce((acc, chunk) => Buffer.concat([acc, chunk]), Buffer.alloc(0))
const allText = `${dbBytes.toString('latin1')}\n${keyRaw}`

const checks = {
  schemaVersion: version === SCHEMA_VERSION,
  settingsPersisted: Boolean(
    settings && settings.defaultProviderId === 'deepseek' && settings.defaultModelId === 'deepseek-v4-pro'
  ),
  overridePersisted: Boolean(settings?.overrides?.[probeBotId]),
  overrideTargetIsARealBot: overrideTargetExists,
  actionReturnedApplied: outcome.status === 'applied',
  keyNotInResult: !outcome.message.includes(KEY_MARKER),
  keyNotInChatMessages: messages.every((text) => !text.includes(KEY_MARKER)),
  keyNotInKeyFilePlaintext: !keyRaw.includes(KEY_MARKER),
  keyFileHasEncryptedValue: keyRaw.includes('"version":1') && (keyRaw.match(/[A-Za-z0-9+/=]{20,}/)?.length ?? 0) > 0,
  noPlaintextMarkerAnywhere: !allText.includes(KEY_MARKER),
  // --- 凭证 overlay 回归（不需要真实密钥 / Electron）---
  overlayReadReturnsRayaKey:
    overlayFirstRead?.type === 'api_key' && overlayFirstRead.key === RAYA_OVERLAY_KEY,
  overlayModifyUndefinedKeepsCredential:
    overlayAfterNoopModifyReturn?.type === 'api_key' &&
    overlayAfterNoopModifyReturn.key === RAYA_OVERLAY_KEY &&
    overlayAfterNoopModifyRead?.type === 'api_key' &&
    overlayAfterNoopModifyRead.key === RAYA_OVERLAY_KEY &&
    overlayAfterNoopModifyList.some((item) => item.providerId === overlayProvider),
  overlayDeleteBlocksFallback:
    overlayAfterDeleteRead === undefined &&
    !overlayAfterDeleteList.some((item) => item.providerId === overlayProvider)
}

const result = {
  dbPath,
  keyFilePath,
  checks,
  settings,
  messageCount: messages.length,
  passed: Object.values(checks).every(Boolean)
}

const outPath = OUT_PATH ?? join(workDir, 'verification.json')
await writeFile(outPath, JSON.stringify(result, null, 2), 'utf8')
console.log(JSON.stringify(result, null, 2))
if (!result.passed) process.exitCode = 1