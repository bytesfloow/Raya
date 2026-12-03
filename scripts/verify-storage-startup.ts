/**
 * BUG-STAB-2 回归：raya.db 坏了 / 只读时必须如实报错，不能偷偷切内存库。
 *
 * 检查点：
 * - 空库（没有 raya.db）：ready，只种系统管家 bot-main，团队数为 0、当前团队为 null；
 * - 空库建第一个团队后，当前团队自动指向它（空指针自愈，不需要用户额外切换）；
 * - 垃圾字节 / 过小文件：error，repo 为 null，提示里有原因 + 数据库路径 + 不删库的恢复建议；
 * - 原文件字节不变，也没有生成 -wal / -shm（不在损坏文件上写入）；
 * - 只读文件：error，同样不写入；
 * - 显式内存模式（:memory: / 测试开关）：仍然可用，且说明是内存模式；
 * - 运行时入口里不再有内存库兜底分支。
 *
 * 不启动 Electron、不读 AppData：
 *   npx esbuild scripts/verify-storage-startup.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-storage-startup/verify-storage-startup.mjs
 *   node tmp/verify-storage-startup/verify-storage-startup.mjs
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { MAIN_BOT_ID } from '../src/persistence/db.ts'
import { describeStorageFailure, openPrimaryStorage } from '../src/runtime/storage/primary.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-storage-startup')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')

interface Check {
  name: string
  ok: boolean
  detail: string
}

const checks: Check[] = []
function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

function fileHash(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function sidecarFiles(path: string): string[] {
  return [`${path}-wal`, `${path}-shm`].filter((candidate) => existsSync(candidate))
}

async function main(): Promise<void> {
  rmSync(WORK_DIR, { recursive: true, force: true })
  mkdirSync(WORK_DIR, { recursive: true })

  /* --------------- 1. 全新空库：只有系统管家，没有团队 --------------- */
  const goodPath = join(WORK_DIR, 'good', 'raya.db')
  mkdirSync(join(WORK_DIR, 'good'), { recursive: true })
  const good = await openPrimaryStorage(goodPath, { memory: false })
  const goodTeams = good.repo?.listOrganizations().map((team) => team.name) ?? []
  const goodSnapshot = good.repo?.getSnapshotBase() ?? null
  record(
    'empty-database-opens-ready-with-zero-teams',
    good.status === 'ready' &&
      good.repo !== null &&
      existsSync(goodPath) &&
      goodTeams.length === 0,
    `status=${good.status} teams=${goodTeams.join(',') || '(none)'} message=${good.message}`
  )

  // 直接读表确认「只种 bot-main」：这是移除默认团队 seed 后最核心的启动形态。
  const botsProbe = new DatabaseSync(goodPath)
  const seededBotIds = (botsProbe.prepare('SELECT id FROM bots ORDER BY id').all() as Array<{
    id: string
  }>).map((row) => row.id)
  const seededOrgCount = Number(
    (botsProbe.prepare('SELECT COUNT(*) AS n FROM organizations').get() as { n: number }).n
  )
  botsProbe.close()
  record(
    'empty-database-seeds-only-main-bot',
    seededBotIds.length === 1 &&
      seededBotIds[0] === MAIN_BOT_ID &&
      seededOrgCount === 0 &&
      goodSnapshot?.mainBot.id === MAIN_BOT_ID &&
      goodSnapshot.mainBot.isMain === true &&
      goodSnapshot.mainBot.organizationId === null &&
      goodSnapshot.unassignedBots.length === 0,
    `bots=${seededBotIds.join(',') || '(none)'} organizations=${seededOrgCount} ` +
      `main.isMain=${String(goodSnapshot?.mainBot.isMain)} unassigned=${goodSnapshot?.unassignedBots.length ?? -1}`
  )
  record(
    'empty-database-current-team-is-null-without-error',
    good.repo?.getCurrentOrganizationId() === null &&
      goodSnapshot?.currentOrganizationId === null,
    `currentOrganizationId=${String(good.repo?.getCurrentOrganizationId())} ` +
      `snapshot=${String(goodSnapshot?.currentOrganizationId)}`
  )

  // 空指针自愈：建第一个团队后，「当前团队」必须自动指向它，用户不用再切换一次。
  const firstTeam = good.repo?.createOrganization({
    name: '空库自愈探针团队',
    description: '回归：空库建第一个团队后当前团队自动指向它',
    newChief: { name: '自愈首席', responsibilities: '验证空指针自愈' },
    newMembers: [{ name: '自愈成员', responsibilities: '验证空指针自愈' }]
  })
  const afterCreate = good.repo?.getSnapshotBase() ?? null
  record(
    'first-team-becomes-current-automatically',
    firstTeam !== undefined &&
      afterCreate !== null &&
      afterCreate.organizations.length === 1 &&
      afterCreate.organizations[0].isSystem === false &&
      afterCreate.currentOrganizationId === firstTeam.id &&
      good.repo?.getCurrentOrganizationId() === firstTeam.id,
    `created=${firstTeam?.id ?? '(none)'} current=${String(afterCreate?.currentOrganizationId)} ` +
      `orgs=${afterCreate?.organizations.length ?? -1} bots=${firstTeam?.bots.length ?? -1}`
  )

  await good.repo?.close()
  const goodHash = fileHash(goodPath)

  /* ------------------- 2. 垃圾字节（4KB 随机内容） ------------------- */
  const garbagePath = join(WORK_DIR, 'garbage', 'raya.db')
  mkdirSync(join(WORK_DIR, 'garbage'), { recursive: true })
  const garbage = Buffer.alloc(4096)
  for (let index = 0; index < garbage.length; index += 1) garbage[index] = (index * 37) % 256
  writeFileSync(garbagePath, garbage)
  const garbageHashBefore = fileHash(garbagePath)
  const corrupted = await openPrimaryStorage(garbagePath, { memory: false })
  const corruptedDetail = corrupted.message
  record(
    'garbage-file-reported-as-error',
    corrupted.status === 'error' && corrupted.repo === null,
    `status=${corrupted.status} repo=${corrupted.repo === null ? 'null' : 'open'}`
  )
  record(
    'garbage-message-has-reason-path-and-recovery',
    corruptedDetail.includes(garbagePath) &&
      corruptedDetail.includes('数据库打不开') &&
      corruptedDetail.includes('备份') &&
      corruptedDetail.includes('不会写入或覆盖'),
    corruptedDetail.replace(/\n/g, ' | ')
  )
  record(
    'garbage-file-is-not-modified',
    fileHash(garbagePath) === garbageHashBefore && sidecarFiles(garbagePath).length === 0,
    `hashSame=${fileHash(garbagePath) === garbageHashBefore} sidecars=${sidecarFiles(garbagePath).join(',') || 'none'}`
  )

  /* ------------------- 3. 过小的半截文件 ------------------- */
  const tinyPath = join(WORK_DIR, 'tiny', 'raya.db')
  mkdirSync(join(WORK_DIR, 'tiny'), { recursive: true })
  writeFileSync(tinyPath, Buffer.from('not a database at all'))
  const tiny = await openPrimaryStorage(tinyPath, { memory: false })
  record(
    'tiny-file-reported-as-error',
    tiny.status === 'error' && tiny.message.includes(tinyPath),
    `status=${tiny.status} message=${tiny.message.replace(/\n/g, ' | ')}`
  )

  /* ------------------- 4. 只读文件 ------------------- */
  const readonlyPath = join(WORK_DIR, 'readonly', 'raya.db')
  mkdirSync(join(WORK_DIR, 'readonly'), { recursive: true })
  writeFileSync(readonlyPath, readFileSync(goodPath))
  const readonlyHashBefore = fileHash(readonlyPath)
  let readonlyRestore: string | null = null
  try {
    chmodSync(readonlyPath, 0o444)
    const readOnly = await openPrimaryStorage(readonlyPath, { memory: false })
    readonlyRestore = readOnly.message
    record(
      'readonly-database-reported-as-error',
      readOnly.status === 'error' &&
        readOnly.repo === null &&
        readOnly.message.includes(readonlyPath) &&
        readOnly.message.includes('备份'),
      `status=${readOnly.status} message=${readOnly.message.replace(/\n/g, ' | ')}`
    )
    record(
      'readonly-file-is-not-modified',
      fileHash(readonlyPath) === readonlyHashBefore && sidecarFiles(readonlyPath).length === 0,
      `hashSame=${fileHash(readonlyPath) === readonlyHashBefore} sidecars=${sidecarFiles(readonlyPath).join(',') || 'none'}`
    )
  } finally {
    chmodSync(readonlyPath, 0o666)
  }

  /* ------------------- 5. 显式内存模式 ------------------- */
  const memory = await openPrimaryStorage(':memory:', { memory: true })
  record(
    'explicit-memory-mode-still-works',
    memory.status === 'ready' &&
      memory.repo !== null &&
      memory.message.includes('显式内存模式') &&
      // 内存库同样是空库：只种系统管家，不种默认团队。
      (memory.repo?.listOrganizations().length ?? -1) === 0,
    `status=${memory.status} teams=${memory.repo?.listOrganizations().length ?? -1} message=${memory.message}`
  )
  await memory.repo?.close()

  /* ------------------- 6. 说明文案不泄漏“静默降级” ------------------- */
  const description = describeStorageFailure('C:\\data\\raya.db', 'file is not a database')
  record(
    'failure-description-is-actionable',
    description.includes('C:\\data\\raya.db') &&
      description.includes('file is not a database') &&
      description.includes('备份') &&
      description.includes('不会改用临时内存库'),
    description.replace(/\n/g, ' | ')
  )

  /* ------------------- 7. 运行时入口不再有内存库兜底 ------------------- */
  const runtimeSource = readFileSync(join(process.cwd(), 'src', 'runtime', 'index.ts'), 'utf8')
  record(
    'runtime-has-no-memory-fallback',
    runtimeSource.includes('openPrimaryStorage') &&
      !runtimeSource.includes("createOrganizationRepository(':memory:')") &&
      !runtimeSource.includes('使用内存库兜底'),
    `importsOpenPrimary=${runtimeSource.includes('openPrimaryStorage')} ` +
      `mentionsMemoryRepo=${runtimeSource.includes("createOrganizationRepository(':memory:')")}`
  )

  /* ------------------- 8. 恢复正常文件后可启动 ------------------- */
  const recovered = createOrganizationRepository(goodPath)
  const recoveredHealth = await recovered.open()
  const recoveredTeams = recovered.listOrganizations()
  record(
    'restored-file-starts-again',
    recoveredHealth.status === 'ready' &&
      recoveredTeams.length === 1 &&
      recoveredTeams[0].name === '空库自愈探针团队' &&
      recovered.getCurrentOrganizationId() === recoveredTeams[0].id,
    `status=${recoveredHealth.status} teams=${recoveredTeams.map((team) => team.name).join(',') || '(none)'} ` +
      `current=${String(recovered.getCurrentOrganizationId())}`
  )
  await recovered.close()

  const passed = checks.filter((check) => check.ok).length
  const failed = checks.length - passed
  writeFileSync(
    join(OUTPUT_DIR, 'verification.json'),
    JSON.stringify(
      {
        checks,
        corruptedDetail,
        readonlyDetail: readonlyRestore,
        goodHash,
        goodHashAfter: fileHash(goodPath)
      },
      null,
      2
    ),
    'utf8'
  )
  console.log(`\nSUMMARY total=${checks.length} passed=${passed} failed=${failed}`)
  if (failed > 0) process.exitCode = 1
}

await main()