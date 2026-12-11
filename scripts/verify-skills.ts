/**
 * 技能管理验收：扫描 / 校验 / 上传 / 覆盖 / 授权 / 刷新 / 删除 / 只读保护 / 提示词目录。
 *
 * 不启动 Electron，不读写 AppData；使用临时目录和内存里的授权表。
 *
 * 运行：
 *   npx esbuild scripts/verify-skills.ts --bundle --platform=node --format=esm \
 *     --external:@earendil-works/pi-coding-agent \
 *     --outfile=tmp/verify-skills/verify-skills.mjs
 *   node tmp/verify-skills/verify-skills.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { OrganizationRepository, SkillGrantRecord } from '../src/persistence/index.ts'
import type { SkillSummary } from '../src/shared/skills.ts'
import { openPrimaryStorage } from '../src/runtime/storage/primary.ts'
import { buildChiefPrompt, buildMainBotPrompt } from '../src/runtime/prompts/build.ts'
import { createComputerTools } from '../src/runtime/computer/tools.ts'
import { renderSkillCatalog } from '../src/runtime/skills/catalog.ts'
import { SkillService } from '../src/runtime/skills/service.ts'

const BASE = resolve(process.cwd(), 'tmp/verify-skills/run')
const BUILTIN_ROOT = join(BASE, 'builtin')
const USER_ROOT = join(BASE, 'user')
const UPLOAD_ROOT = join(BASE, 'upload')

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

async function expectRejects(label: string, run: () => Promise<unknown>, includes: string): Promise<void> {
  try {
    await run()
    ok(label, false, '没有抛出错误')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ok(label, message.includes(includes), message)
  }
}

async function writeSkill(
  root: string,
  dir: string,
  name: string,
  description: string,
  options: { manualOnly?: boolean; body?: string; extraFiles?: Record<string, string> } = {}
): Promise<string> {
  const skillDir = join(root, dir)
  await mkdir(skillDir, { recursive: true })
  const frontmatter = [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    ...(options.manualOnly ? ['disable-model-invocation: true'] : []),
    '---',
    '',
    `# ${name}`,
    '',
    options.body ?? '按步骤执行。'
  ].join('\n')
  await writeFile(join(skillDir, 'SKILL.md'), `${frontmatter}\n`, 'utf8')
  for (const [relative, content] of Object.entries(options.extraFiles ?? {})) {
    const target = join(skillDir, relative)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return skillDir
}

/**
 * 只实现 SkillService 用到的授权 / bot 方法。
 * 生产实现由 SqliteOrganizationRepository 提供；这里用内存表验证业务规则。
 */
class FakeSkillRepo {
  readonly bots = new Set(['bot-a', 'bot-b'])
  readonly grants = new Map<string, Set<string>>()

  listSkillGrants(): SkillGrantRecord[] {
    const rows: SkillGrantRecord[] = []
    for (const [skillId, botIds] of this.grants) {
      for (const botId of botIds) {
        rows.push({ skillId, botId, createdAt: new Date().toISOString() })
      }
    }
    return rows
  }

  setSkillGrants(
    skillId: string,
    botIds: Iterable<string>
  ): { added: string[]; removed: string[] } {
    const previous = this.grants.get(skillId) ?? new Set<string>()
    const next = new Set(botIds)
    const added = Array.from(next).filter((botId) => !previous.has(botId))
    const removed = Array.from(previous).filter((botId) => !next.has(botId))
    if (next.size > 0) this.grants.set(skillId, next)
    else this.grants.delete(skillId)
    return { added, removed }
  }

  deleteSkillGrants(skillId: string): string[] {
    const previous = Array.from(this.grants.get(skillId) ?? [])
    this.grants.delete(skillId)
    return previous
  }

  pruneSkillGrants(existingSkillIds: Iterable<string>): string[] {
    const existing = new Set(existingSkillIds)
    const affected = new Set<string>()
    for (const [skillId, botIds] of Array.from(this.grants)) {
      if (existing.has(skillId)) continue
      for (const botId of botIds) affected.add(botId)
      this.grants.delete(skillId)
    }
    return Array.from(affected)
  }

  getBot(botId: string): unknown {
    return this.bots.has(botId) ? { id: botId } : null
  }
}

function findSkill(skills: SkillSummary[], id: string): SkillSummary {
  const found = skills.find((skill) => skill.id === id)
  assert.ok(found, `技能 ${id} 不在列表中`)
  return found
}

async function main(): Promise<void> {
  await rm(BASE, { recursive: true, force: true })
  await mkdir(BUILTIN_ROOT, { recursive: true })
  await mkdir(USER_ROOT, { recursive: true })
  await mkdir(UPLOAD_ROOT, { recursive: true })

  await writeSkill(BUILTIN_ROOT, 'demo-builtin', 'demo-builtin', '演示内置技能。')
  await writeSkill(BUILTIN_ROOT, 'broken-builtin', 'broken-builtin', '')
  await writeSkill(BUILTIN_ROOT, 'dup-builtin', 'dup-skill', '内置重名技能。')
  await writeSkill(USER_ROOT, 'manual-skill', 'manual-skill', '仅供手动读取。', {
    manualOnly: true
  })
  await writeSkill(USER_ROOT, 'dup-user', 'dup-skill', '用户重名技能。')
  await writeSkill(USER_ROOT, 'edit-me', 'edit-me', '会被外部修改的技能。')
  await writeSkill(UPLOAD_ROOT, 'meeting-notes', 'meeting-notes', '整理会议纪要。', {
    extraFiles: { 'references/template.md': '# 模板\n' }
  })

  const fake = new FakeSkillRepo()
  const repo = fake as unknown as OrganizationRepository
  const service = new SkillService({ repo, userRoot: USER_ROOT, builtinRoot: BUILTIN_ROOT })
  await service.initialize()

  const listed = await service.list()
  ok('内置目录可读', listed.builtinRootAvailable)
  ok('内置技能被扫描', findSkill(listed.skills, 'builtin:demo-builtin').status === 'ok')
  ok(
    '缺 description 的内置技能标无效',
    findSkill(listed.skills, 'builtin:broken-builtin').status === 'invalid',
    findSkill(listed.skills, 'builtin:broken-builtin').errors.join(' | ')
  )
  ok(
    '内置优先，用户同名标冲突',
    findSkill(listed.skills, 'builtin:dup-builtin').status === 'ok' &&
      findSkill(listed.skills, 'user:dup-user').status === 'conflict'
  )
  ok(
    'disable-model-invocation 标仅手动',
    findSkill(listed.skills, 'user:manual-skill').manualOnly
  )

  ok('未设为可见时 listForBot 为空', (await service.listForBot('bot-a')).length === 0)

  const uploaded = await service.upload(join(UPLOAD_ROOT, 'meeting-notes'), false)
  ok('上传成功', uploaded.skill.status === 'ok' && !uploaded.overwritten)
  const uploadedId = uploaded.skill.id

  await expectRejects(
    '无效技能不能设为可见',
    () => service.setVisibility('builtin:broken-builtin', ['bot-a']),
    '不可用'
  )
  await expectRejects(
    '重名技能不能设为可见',
    () => service.setVisibility('user:dup-user', ['bot-a']),
    '不可用'
  )
  await expectRejects(
    '仅手动技能不能设为可见',
    () => service.setVisibility('user:manual-skill', ['bot-a']),
    'disable-model-invocation'
  )
  await expectRejects(
    '不存在的 bot 不能设为可见',
    () => service.setVisibility(uploadedId, ['bot-missing']),
    '可见对象不存在'
  )

  const grantResult = await service.setVisibility(uploadedId, ['bot-a'])
  ok('授权返回受影响 bot', grantResult.affectedBotIds.includes('bot-a'))
  const forBotA = await service.listForBot('bot-a')
  ok(
    '已设为可见的技能进入提示词目录',
    forBotA.length === 1 && forBotA[0].name === 'meeting-notes' && forBotA[0].filePath.endsWith('SKILL.md')
  )
  ok('其他 bot 不受影响', (await service.listForBot('bot-b')).length === 0)
  const catalog = renderSkillCatalog(forBotA)
  ok(
    '提示词只包含已设为可见技能的名称与路径',
    catalog.includes('meeting-notes') &&
      catalog.includes(forBotA[0].filePath) &&
      !catalog.includes('edit-me')
  )
  const emptyCatalog = renderSkillCatalog([])
  ok(
    '没有可用技能时明确提示',
    emptyCatalog.includes('技能：') && emptyCatalog.includes('暂无')
  )

  const chiefBot = {
    id: 'bot-chief',
    name: 'Chief',
    initials: 'C',
    title: '总指挥',
    responsibilities: '协调',
    systemPrompt: '',
    customChapters: [],
    organizationId: 'org-check',
    isChief: true,
    isMain: false,
    createdAt: '',
    updatedAt: ''
  }
  const workerBot = {
    ...chiefBot,
    id: 'bot-worker',
    name: '执行者',
    isChief: false
  }
  const orgView = {
    id: 'org-check',
    name: '验收团队',
    description: '',
    isSystem: false,
    isDefault: false,
    createdAt: '',
    updatedAt: '',
    bots: [chiefBot, workerBot]
  }
  const mainBotRecord = {
    ...chiefBot,
    id: 'bot-main',
    name: '系统管家',
    isChief: false,
    isMain: true,
    organizationId: null
  }
  const chiefPrompt = buildChiefPrompt({
    organization: orgView,
    chief: chiefBot,
    skills: forBotA,
    customInstructions: chiefBot.systemPrompt
  }).text
  const mainPrompt = buildMainBotPrompt({
    mainBot: mainBotRecord,
    skills: forBotA,
    customInstructions: ''
  }).text
  ok(
    'Chief 提示词注入已设为可见技能',
    chiefPrompt.includes('meeting-notes') && chiefPrompt.includes(forBotA[0].filePath)
  )
  ok('系统管家提示词注入已设为可见技能', mainPrompt.includes('meeting-notes'))
  ok(
    '系统管家没有可用技能时明确提示',
    buildMainBotPrompt({
      mainBot: mainBotRecord,
      skills: [],
      customInstructions: ''
    }).text.includes('技能：暂无。')
  )

  const preview = await service.inspectUpload(join(UPLOAD_ROOT, 'meeting-notes'))
  ok('同名上传能识别覆盖目标', preview.overwriteTargetId === uploadedId)
  await expectRejects(
    '未确认时拒绝覆盖',
    () => service.upload(join(UPLOAD_ROOT, 'meeting-notes'), false),
    '需要确认覆盖'
  )

  await writeSkill(UPLOAD_ROOT, 'meeting-notes', 'meeting-notes', '整理会议纪要（更新）。')
  await writeSkill(USER_ROOT, 'manual-skill', 'manual-skill', '手动技能简介被外部修改。', {
    manualOnly: true
  })
  const overwritten = await service.upload(join(UPLOAD_ROOT, 'meeting-notes'), true)
  ok('覆盖成功', overwritten.overwritten && overwritten.skill.id === uploadedId)
  ok('覆盖保留授权', overwritten.skill.visibleBotIds.includes('bot-a'))
  ok(
    '简介变化触发受影响 bot 重建',
    overwritten.affectedBotIds.includes('bot-a'),
    overwritten.affectedBotIds.join(',')
  )
  const refreshAfterUpload = await service.refresh()
  ok(
    '上传不会吞掉其他技能的外部修改',
    refreshAfterUpload.changedSkillIds.includes('user:manual-skill')
  )
  const afterOverwrite = await service.list()
  ok(
    '覆盖后简介已更新',
    findSkill(afterOverwrite.skills, uploadedId).description === '整理会议纪要（更新）。'
  )
  const trashBeforeDelete = await readdir(join(USER_ROOT, '.trash'))
  ok('旧版本进入 .trash', trashBeforeDelete.length === 1)

  const editId = 'user:edit-me'
  await service.setVisibility(editId, ['bot-b'])
  await writeSkill(USER_ROOT, 'edit-me', 'edit-me', '外部修改后的简介。')
  const refreshed = await service.refresh()
  ok('刷新检测到外部修改', refreshed.changedSkillIds.includes(editId))
  ok('刷新返回受影响 bot', refreshed.affectedBotIds.includes('bot-b'))
  const editForBotB = await service.listForBot('bot-b')
  ok(
    '外部修改后的简介进入提示词',
    editForBotB.length === 1 && editForBotB[0].description === '外部修改后的简介。'
  )

  await writeSkill(USER_ROOT, 'edit-me', 'edit-me', '外部修改后的简介。', { manualOnly: true })
  await service.refresh()
  await expectRejects(
    '仅手动技能不能新增可见成员',
    () => service.setVisibility(editId, ['bot-a']),
    'disable-model-invocation'
  )
  const cleared = await service.setVisibility(editId, [])
  ok(
    '仅手动技能仍可清空已有可见成员',
    cleared.affectedBotIds.includes('bot-b') && (await service.listForBot('bot-b')).length === 0
  )

  const tools = createComputerTools({
    workingDir: BASE,
    access: 'readwrite',
    readOnlyPaths: [USER_ROOT, BUILTIN_ROOT]
  }) as Array<{
    name: string
    execute: (id: string, params: Record<string, unknown>) => Promise<{
      isError?: boolean
      content: Array<{ type: string; text?: string }>
    }>
  }>
  const writeTool = tools.find((tool) => tool.name === 'write_file')
  const readTool = tools.find((tool) => tool.name === 'read_file')
  assert.ok(writeTool && readTool)

  const builtinManifest = join(BUILTIN_ROOT, 'demo-builtin', 'SKILL.md')
  const writeResult = await writeTool.execute('call-write', {
    path: builtinManifest,
    content: 'tampered'
  })
  ok(
    '文件工具拒绝写内置技能',
    writeResult.isError === true &&
      (writeResult.content[0]?.text ?? '').includes('只读')
  )
  const readResult = await readTool.execute('call-read', { path: builtinManifest })
  ok(
    '文件工具仍可读技能',
    readResult.isError !== true && (readResult.content[0]?.text ?? '').includes('demo-builtin')
  )

  const removed = await service.delete(uploadedId)
  ok('删除返回受影响 bot', removed.affectedBotIds.includes('bot-a'))
  ok(
    '删除后技能不在列表',
    !(await service.list()).skills.some((skill) => skill.id === uploadedId)
  )
  ok('删除后授权已清除', (await service.listForBot('bot-a')).length === 0)
  const trashAfterDelete = await readdir(join(USER_ROOT, '.trash'))
  ok('删除目录进入 .trash', trashAfterDelete.length === 2)
  await expectRejects(
    '内置技能不能删除',
    () => service.delete('builtin:demo-builtin'),
    '内置技能不能删除'
  )

  // 真实仓库：schema 迁移、授权持久化与 bot 删除级联。
  const storage = await openPrimaryStorage(':memory:', { memory: true })
  assert.ok(storage.repo)
  const sqliteRepo = storage.repo
  const mainBot = sqliteRepo.getSnapshotBase().mainBot
  sqliteRepo.setSkillGrants('user:sqlite-check', [mainBot.id])
  ok('真实仓库保存技能授权', sqliteRepo.listSkillGrants().length === 1)
  const tempBot = sqliteRepo.createBot({
    name: '技能验收成员',
    responsibilities: '验收',
    organizationId: null
  })
  sqliteRepo.setSkillGrants('user:sqlite-check', [tempBot.id])
  sqliteRepo.deleteBot({ botId: tempBot.id })
  ok('删除 bot 级联清理技能授权', sqliteRepo.listSkillGrants().length === 0)
  sqliteRepo.setSkillGrants('user:sqlite-check', [mainBot.id])
  ok(
    '删除技能授权返回受影响 bot',
    sqliteRepo.deleteSkillGrants('user:sqlite-check').includes(mainBot.id)
  )
  await sqliteRepo.close()

  // 老库升级：把新库降回 v5 并删掉新表，重新打开应自动补表。
  const migrationPath = join(BASE, 'migration.db')
  const fresh = await openPrimaryStorage(migrationPath, { memory: false })
  assert.ok(fresh.repo)
  await fresh.repo.close()
  const oldDb = new DatabaseSync(migrationPath)
  oldDb.exec('DROP TABLE IF EXISTS skill_grants;')
  oldDb.exec('PRAGMA user_version = 5;')
  oldDb.close()
  const upgraded = await openPrimaryStorage(migrationPath, { memory: false })
  assert.ok(upgraded.repo)
  upgraded.repo.setSkillGrants('user:migration-check', [mainBot.id])
  ok('v5 老库自动补建技能授权表', upgraded.repo.listSkillGrants().length === 1)
  await upgraded.repo.close()

  // 老库升级：旧任务表在会话模型下已被清掉，会话表按新结构重建。
  const legacyPath = join(BASE, 'legacy-task.db')
  const legacyStorage = await openPrimaryStorage(legacyPath, { memory: false })
  assert.ok(legacyStorage.repo)
  await legacyStorage.repo.close()
  const legacyDb = new DatabaseSync(legacyPath)
  legacyDb.exec('CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL);')
  legacyDb.exec(
    'CREATE TABLE IF NOT EXISTS task_messages (id TEXT PRIMARY KEY, task_id TEXT NOT NULL);'
  )
  legacyDb.exec('PRAGMA user_version = 12;')
  legacyDb.close()
  const legacyUpgraded = await openPrimaryStorage(legacyPath, { memory: false })
  assert.ok(legacyUpgraded.repo)
  const legacyProbe = new DatabaseSync(legacyPath, { readOnly: true })
  const legacyTables = (
    legacyProbe
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((row) => row.name)
  legacyProbe.close()
  await legacyUpgraded.repo.close()
  ok(
    '老库升级后旧任务表消失',
    !legacyTables.includes('tasks') &&
      !legacyTables.includes('task_messages') &&
      legacyTables.includes('sessions') &&
      legacyTables.includes('session_messages') &&
      legacyTables.includes('archives'),
    legacyTables.join(',')
  )
}

main()
  .then(() => {
    console.log(`SUMMARY passed=${passed} failed=${failed}`)
    if (failed > 0) process.exitCode = 1
  })
  .catch((error) => {
    console.error(`SUMMARY passed=${passed} failed=${failed + 1}`)
    console.error(error)
    process.exitCode = 1
  })
