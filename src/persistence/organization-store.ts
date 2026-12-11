import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  BotRecord,
  CopyMemberInput,
  CopyOrganizationInput,
  CreateBotInput,
  CreateOrganizationInput,
  CustomPromptChapter,
  DeleteBotInput,
  DeleteMemberInput,
  DeleteOrganizationInput,
  MoveMemberInput,
  OrganizationView,
  PromptChapterRevision,
  PromptChapterRevisionAction,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../shared/organization'
import { initialsForName, nowIso, optionalText, requireText, transaction } from './db'
import { rowToBot, rowToOrganization } from './rows'
import type { BotRow, OrganizationRow } from './rows'


/** 把创建入参里的自定义章节 / 旧 systemPrompt 归一成章节列表。 */
export function chaptersFromCreateInput(input: {
  customChapters?: Array<{ title: string; body: string }>
  systemPrompt?: string
}): CustomPromptChapter[] {
  const chapters: CustomPromptChapter[] = []
  const seenTitles = new Set<string>()
  for (const item of input.customChapters ?? []) {
    const title = (item.title ?? '').trim()
    const body = (item.body ?? '').trim()
    if (!title) throw new Error('自定义章节标题不能为空。')
    if (title === '职责') {
      throw new Error('「职责」是默认章节，请写入 responsibilities，不要作为自定义章节标题。')
    }
    if (seenTitles.has(title)) throw new Error(`自定义章节标题重复：「${title}」。`)
    seenTitles.add(title)
    chapters.push({ id: `chapter-${randomUUID()}`, title, body })
  }
  const legacy = (input.systemPrompt ?? '').trim()
  if (legacy) {
    if (seenTitles.has('补充说明')) {
      // 已有同名章节时把旧字段追加进去。
      const existing = chapters.find((item) => item.title === '补充说明')
      if (existing && !existing.body.includes(legacy)) {
        existing.body = existing.body ? `${existing.body}\n\n${legacy}` : legacy
      }
    } else {
      chapters.push({ id: `chapter-${randomUUID()}`, title: '补充说明', body: legacy })
    }
  }
  return chapters
}

function serializeChapters(chapters: CustomPromptChapter[]): string {
  return JSON.stringify(chapters)
}

export interface SnapshotBots {
  mainBot: BotRecord
  unassignedBots: BotRecord[]
}

/** 未关闭会话计数由 facade 从 session-store 注入，避免两个 store 互相 import。 */
export type OpenSessionCounter = (botId: string) => number

export function getBot(db: DatabaseSync, botId: string): BotRecord | null {
  const row = db.prepare('SELECT * FROM bots WHERE id = ?').get(botId) as BotRow | undefined
  return row ? rowToBot(row) : null
}

export function requireBot(db: DatabaseSync, botId: string): BotRecord {
  const bot = getBot(db, botId)
  if (!bot) throw new Error('指定的 bot 不存在。')
  return bot
}

export function listBotsForOrganization(db: DatabaseSync, organizationId: string): BotRecord[] {
  const rows = db
    .prepare('SELECT * FROM bots WHERE organization_id = ? ORDER BY is_chief DESC, created_at ASC')
    .all(organizationId) as unknown as BotRow[]
  return rows.map(rowToBot)
}

export function getOrganization(db: DatabaseSync, organizationId: string): OrganizationView | null {
  const row = db.prepare('SELECT * FROM organizations WHERE id = ?').get(organizationId) as
    | OrganizationRow
    | undefined
  if (!row) return null
  return {
    ...rowToOrganization(row),
    bots: listBotsForOrganization(db, row.id)
  }
}

export function requireOrganization(db: DatabaseSync, organizationId: string): OrganizationView {
  const organization = getOrganization(db, organizationId)
  if (!organization) throw new Error('指定的团队不存在。')
  return organization
}

export function listOrganizations(db: DatabaseSync): OrganizationView[] {
  const rows = db
    .prepare('SELECT * FROM organizations ORDER BY is_default DESC, created_at ASC')
    .all() as unknown as OrganizationRow[]
  return rows.map((row) => ({
    ...rowToOrganization(row),
    bots: listBotsForOrganization(db, row.id)
  }))
}

export function organizationExists(db: DatabaseSync, organizationId: string): boolean {
  const row = db.prepare('SELECT 1 AS found FROM organizations WHERE id = ?').get(organizationId) as
    | { found: number }
    | undefined
  return Boolean(row)
}

/** 第一个业务团队；没有业务团队时返回 null（系统团队不可切换，不能当回退）。 */
export function firstBusinessOrganizationId(db: DatabaseSync): string | null {
  const row = db
    .prepare(
      'SELECT id FROM organizations WHERE is_system = 0 ORDER BY is_default DESC, created_at ASC LIMIT 1'
    )
    .get() as { id: string } | undefined
  return row ? row.id : null
}

export function listBotIds(db: DatabaseSync): string[] {
  const rows = db.prepare('SELECT id FROM bots').all() as unknown as Array<{ id: string }>
  return rows.map((row) => row.id)
}

/** Main / 未入团队的 bot；当前团队与 revision 由 facade 补齐。 */
export function readSnapshotBots(db: DatabaseSync): SnapshotBots {
  const mainRow = db.prepare('SELECT * FROM bots WHERE is_main = 1 LIMIT 1').get() as
    | BotRow
    | undefined
  if (!mainRow) throw new Error('Main bot 记录缺失，数据库可能不完整。')
  const unassignedRows = db
    .prepare(
      'SELECT * FROM bots WHERE organization_id IS NULL AND is_main = 0 ORDER BY created_at ASC'
    )
    .all() as unknown as BotRow[]

  return {
    mainBot: rowToBot(mainRow),
    unassignedBots: unassignedRows.map(rowToBot)
  }
}

function insertBot(
  db: DatabaseSync,
  input: {
    id: string
    name: string
    initials?: string
    title: string
    responsibilities: string
    customChapters?: CustomPromptChapter[]
    organizationId: string | null
    isChief: boolean
    now: string
  }
): void {
  // 新插入的 bot 都是普通成员：不属于系统管家，也不带任何内置身份。
  db.prepare(
    `INSERT INTO bots
      (id, name, initials, title, responsibilities, system_prompt, custom_chapters,
       organization_id, is_chief, is_main, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, 0, ?, ?)`
  ).run(
    input.id,
    input.name,
    input.initials ?? initialsForName(input.name),
    input.title,
    input.responsibilities,
    serializeChapters(input.customChapters ?? []),
    input.organizationId,
    input.isChief ? 1 : 0,
    input.now,
    input.now
  )
}

/** 系统管家是内置 bot：不可删、不可移、不可复制，也没有团队可以脱离。 */
function ensureNotSystemBuiltin(bot: BotRecord, action: string): void {
  if (bot.isMain) {
    throw new Error(`「${bot.name}」是系统管家，不属于任何团队，不能${action}。`)
  }
}

function ensureNotSystemTeam(organization: { name: string; isSystem: boolean }, action: string): void {
  if (organization.isSystem) {
    throw new Error(`「${organization.name}」是系统团队，不能${action}。`)
  }
}

function ensureUniqueBotName(
  db: DatabaseSync,
  name: string,
  organizationId: string | null,
  excludeBotId: string | null
): void {
  if (!organizationId) return
  const row = db
    .prepare(
      `SELECT id FROM bots
       WHERE organization_id = ? AND name = ? AND (? IS NULL OR id <> ?)
       LIMIT 1`
    )
    .get(organizationId, name, excludeBotId, excludeBotId) as { id: string } | undefined
  if (row) throw new Error(`团队内已存在同名 bot：「${name}」。`)
}

function ensureUniqueOrganizationName(
  db: DatabaseSync,
  name: string,
  excludeId?: string
): void {
  const row = db
    .prepare(
      `SELECT id FROM organizations
       WHERE name = ? AND (? IS NULL OR id <> ?)
       LIMIT 1`
    )
    .get(name, excludeId ?? null, excludeId ?? null) as { id: string } | undefined
  if (row) throw new Error(`已存在同名团队：「${name}」。`)
}

/** 未关闭的会话阻止移动与删除成员，避免会话变成没有主人的孤儿。 */
function ensureNoOpenSessions(pending: number, action: string): void {
  if (pending > 0) {
    throw new Error(
      `现在不能${action}这位成员：还有 ${pending} 条未关闭的会话，请先关闭这些会话。`
    )
  }
}

export function createBotRecord(
  db: DatabaseSync,
  input: CreateBotInput,
  resolveCurrentOrganizationId: () => string | null
): BotRecord {
  const name = requireText(input.name, 'bot 名称', 40)
  const title = optionalText(input.title, '简介', 80) || '成员'
  const responsibilities = requireText(input.responsibilities, '职责说明', 1200)
  const customChapters = chaptersFromCreateInput(input)

  let organizationId: string | null
  if (input.organizationId === undefined) {
    organizationId = resolveCurrentOrganizationId()
    if (!organizationId) throw new Error('当前没有可用团队，请先创建或选择一个团队。')
  } else {
    organizationId = input.organizationId
  }
  if (organizationId) {
    const organization = requireOrganization(db, organizationId)
    ensureNotSystemTeam(organization, '接收新创建的普通成员')
  }
  ensureUniqueBotName(db, name, organizationId, null)

  const id = `bot-${randomUUID()}`
  insertBot(db, {
    id,
    name,
    title,
    responsibilities,
    customChapters,
    organizationId,
    isChief: false,
    now: nowIso()
  })
  return requireBot(db, id)
}

export function updateBotRecord(db: DatabaseSync, input: UpdateBotInput): BotRecord {
  const current = requireBot(db, input.botId)
  ensureNotSystemBuiltin(current, '通过团队管理工具修改')

  const nextName = input.name === undefined ? current.name : requireText(input.name, 'bot 名称', 40)
  const nextTitle =
    input.title === undefined ? current.title : optionalText(input.title, '简介', 80) || '成员'
  const nextResponsibilities =
    input.responsibilities === undefined
      ? current.responsibilities
      : requireText(input.responsibilities, '职责说明', 1200)
  const nextChapters =
    input.customChapters === undefined ? current.customChapters : input.customChapters

  let nextOrganizationId = current.organizationId
  if (input.organizationId !== undefined && input.organizationId !== current.organizationId) {
    if (current.isChief) {
      throw new Error('Chief 不能直接更换所属团队，请先通过「修改团队」调整 Chief。')
    }
    if (input.organizationId === null) {
      nextOrganizationId = null
    } else {
      if (current.organizationId !== null) {
        throw new Error(
          `「${current.name}」已属于其他团队。本阶段不支持跨团队移动 bot，请先在原团队中移除。`
        )
      }
      requireOrganization(db, input.organizationId)
      nextOrganizationId = input.organizationId
    }
  }

  if (
    nextName === current.name &&
    nextTitle === current.title &&
    nextResponsibilities === current.responsibilities &&
    serializeChapters(nextChapters) === serializeChapters(current.customChapters) &&
    nextOrganizationId === current.organizationId
  ) {
    throw new Error('没有检测到需要修改的内容。')
  }

  ensureUniqueBotName(db, nextName, nextOrganizationId, current.id)
  db.prepare(
    `UPDATE bots
     SET name = ?, initials = ?, title = ?, responsibilities = ?, system_prompt = '',
         custom_chapters = ?, organization_id = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    nextName,
    initialsForName(nextName),
    nextTitle,
    nextResponsibilities,
    serializeChapters(nextChapters),
    nextOrganizationId,
    nowIso(),
    current.id
  )

  return requireBot(db, current.id)
}

export function deleteBotRecord(
  db: DatabaseSync,
  input: DeleteBotInput,
  countOpenSessions: OpenSessionCounter
): void {
  const bot = requireBot(db, input.botId)
  ensureNotSystemBuiltin(bot, '删除')
  if (bot.isChief) {
    throw new Error(
      `「${bot.name}」是所属团队的 Chief，不能直接删除。请先修改该团队的 Chief，再删除这个 bot。`
    )
  }
  // 与 UI 删除成员同一套守卫：有未关闭会话时拒绝，避免会话变成 member_bot_id 为空的孤儿。
  ensureNoOpenSessions(countOpenSessions(bot.id), '删除')

  db.prepare('DELETE FROM bots WHERE id = ?').run(bot.id)
}

export function createOrganizationRecord(
  db: DatabaseSync,
  input: CreateOrganizationInput
): OrganizationView {
  const name = requireText(input.name, '团队名称', 60)
  const description = optionalText(input.description, '团队说明', 800)
  ensureUniqueOrganizationName(db, name)

  const hasExistingChief = Boolean(input.existingChiefBotId)
  const hasNewChief = Boolean(input.newChief)
  if (hasExistingChief === hasNewChief) {
    throw new Error('创建团队时必须且只能指定一种 Chief：已有 bot 或新建 bot。')
  }

  const newMembers = (input.newMembers ?? []).map((draft) => ({
    name: requireText(draft.name, '成员名称', 40),
    title: optionalText(draft.title, '成员简介', 80) || '成员',
    responsibilities: requireText(draft.responsibilities, '成员职责说明', 1200),
    customChapters: chaptersFromCreateInput(draft)
  }))
  const existingMemberIds = Array.from(new Set(input.existingMemberBotIds ?? []))

  const organizationId = `org-${randomUUID()}`
  const now = nowIso()

  db.prepare(
    `INSERT INTO organizations (id, name, description, is_default, is_system, created_at, updated_at)
     VALUES (?, ?, ?, 0, 0, ?, ?)`
  ).run(organizationId, name, description, now, now)

  let chiefId: string
  let chiefName: string

  if (input.existingChiefBotId) {
    const chief = requireBot(db, input.existingChiefBotId)
    ensureNotSystemBuiltin(chief, '作为团队 Chief')
    if (chief.organizationId !== null) {
      throw new Error(
        `「${chief.name}」已属于其他团队。本阶段不支持跨团队移动 bot，请先把它从原团队移除。`
      )
    }
    db.prepare(
      'UPDATE bots SET organization_id = ?, is_chief = 1, updated_at = ? WHERE id = ?'
    ).run(organizationId, now, chief.id)
    chiefId = chief.id
    chiefName = chief.name
  } else {
    const draft = input.newChief!
    chiefName = requireText(draft.name, 'Chief 名称', 40)
    const chiefTitle = optionalText(draft.title, 'Chief 简介', 80) || '总指挥'
    const responsibilities = requireText(draft.responsibilities, 'Chief 职责说明', 1200)
    const customChapters = chaptersFromCreateInput(draft)
    chiefId = `bot-${randomUUID()}`
    insertBot(db, {
      id: chiefId,
      name: chiefName,
      title: chiefTitle,
      responsibilities,
      customChapters,
      organizationId,
      isChief: true,
      now
    })
  }

  const memberNames = new Set<string>([chiefName])
  for (const draft of newMembers) {
    if (memberNames.has(draft.name)) {
      throw new Error(`团队内 bot 名称重复：「${draft.name}」。`)
    }
    memberNames.add(draft.name)
    insertBot(db, {
      id: `bot-${randomUUID()}`,
      name: draft.name,
      title: draft.title,
      responsibilities: draft.responsibilities,
      customChapters: draft.customChapters,
      organizationId,
      isChief: false,
      now
    })
  }

  for (const memberId of existingMemberIds) {
    if (memberId === chiefId) continue
    const member = requireBot(db, memberId)
    ensureNotSystemBuiltin(member, '作为团队成员')
    if (member.organizationId !== null) {
      throw new Error(
        `「${member.name}」已属于其他团队。本阶段不支持跨团队移动 bot，请先把它从原团队移除。`
      )
    }
    if (memberNames.has(member.name)) {
      throw new Error(`团队内 bot 名称重复：「${member.name}」。`)
    }
    memberNames.add(member.name)
    db.prepare('UPDATE bots SET organization_id = ?, is_chief = 0, updated_at = ? WHERE id = ?').run(
      organizationId,
      now,
      member.id
    )
  }

  return requireOrganization(db, organizationId)
}

export function updateOrganizationRecord(
  db: DatabaseSync,
  input: UpdateOrganizationInput
): OrganizationView {
  const organization = requireOrganization(db, input.organizationId)
  const orgBots = listBotsForOrganization(db, organization.id)
  if (orgBots.length === 0) throw new Error('团队内没有 bot，数据不完整。')
  const byId = new Map(orgBots.map((bot) => [bot.id, bot]))
  const currentChief = orgBots.find((bot) => bot.isChief)
  if (!currentChief) throw new Error('团队缺少 Chief，数据不完整。')

  const nextName =
    input.name === undefined ? organization.name : requireText(input.name, '团队名称', 60)
  const nextDescription =
    input.description === undefined
      ? organization.description
      : optionalText(input.description, '团队说明', 800)
  if (nextName !== organization.name) ensureUniqueOrganizationName(db, nextName, organization.id)

  const addMemberIds = Array.from(new Set(input.addMemberBotIds ?? []))
  const removeMemberIds = Array.from(new Set(input.removeMemberBotIds ?? []))

  let nextChief = currentChief
  if (input.chiefBotId !== undefined && input.chiefBotId !== currentChief.id) {
    if (organization.isSystem) {
      throw new Error(`「${organization.name}」的内置 Chief 不能更换。`)
    }
    const candidate = byId.get(input.chiefBotId)
    if (!candidate) {
      const outsider = getBot(db, input.chiefBotId)
      if (outsider) ensureNotSystemBuiltin(outsider, '作为团队 Chief')
      throw new Error('新的 Chief 必须是当前团队的成员。')
    }
    ensureNotSystemBuiltin(candidate, '作为团队 Chief')
    nextChief = candidate
  }

  if (organization.isSystem && (input.addMemberBotIds?.length ?? 0) > 0) {
    throw new Error(`「${organization.name}」是系统团队，成员固定，不能新增成员。`)
  }

  const addMembers = addMemberIds.map((id) => {
    const bot = requireBot(db, id)
    ensureNotSystemBuiltin(bot, '加入团队')
    if (bot.organizationId !== null) {
      throw new Error(`「${bot.name}」已属于其他团队，本阶段不支持从其他团队移入。`)
    }
    if (bot.isChief) throw new Error(`「${bot.name}」已经是其他团队的 Chief。`)
    return bot
  })

  const removeMembers = removeMemberIds.map((id) => {
    const bot = byId.get(id)
    if (!bot) throw new Error('要移出团队的 bot 不属于这个团队。')
    if (bot.id === nextChief.id) throw new Error('不能把 Chief 移出团队，请先更换 Chief。')
    ensureNotSystemBuiltin(bot, '移出团队')
    return bot
  })

  if (
    nextName === organization.name &&
    nextDescription === organization.description &&
    nextChief.id === currentChief.id &&
    addMembers.length === 0 &&
    removeMembers.length === 0
  ) {
    throw new Error('没有检测到需要修改的内容。')
  }

  // 校验成员名称：团队内保持唯一。
  const removedForNames = new Set(removeMembers.map((bot) => bot.id))
  const finalNames = new Set<string>()
  for (const bot of orgBots) {
    if (removedForNames.has(bot.id)) continue
    if (finalNames.has(bot.name)) {
      throw new Error(`团队内 bot 名称重复：「${bot.name}」。`)
    }
    finalNames.add(bot.name)
  }
  for (const bot of addMembers) {
    if (finalNames.has(bot.name)) {
      throw new Error(`团队内 bot 名称重复：「${bot.name}」。`)
    }
    finalNames.add(bot.name)
  }

  const now = nowIso()
  if (nextChief.id !== currentChief.id) {
    db.prepare(
      'UPDATE bots SET is_chief = 0, updated_at = ? WHERE id = ? AND organization_id = ?'
    ).run(now, currentChief.id, organization.id)
    db.prepare(
      'UPDATE bots SET is_chief = 1, updated_at = ? WHERE id = ? AND organization_id = ?'
    ).run(now, nextChief.id, organization.id)
  }

  for (const member of addMembers) {
    db.prepare('UPDATE bots SET organization_id = ?, is_chief = 0, updated_at = ? WHERE id = ?').run(
      organization.id,
      now,
      member.id
    )
  }

  for (const member of removeMembers) {
    db.prepare('UPDATE bots SET organization_id = NULL, is_chief = 0, updated_at = ? WHERE id = ?').run(
      now,
      member.id
    )
  }

  db.prepare('UPDATE organizations SET name = ?, description = ?, updated_at = ? WHERE id = ?').run(
    nextName,
    nextDescription,
    now,
    organization.id
  )

  return requireOrganization(db, organization.id)
}

export function moveMemberRecord(
  db: DatabaseSync,
  input: MoveMemberInput,
  countOpenSessions: OpenSessionCounter
): BotRecord {
  const bot = requireBot(db, input.botId)
  ensureNotSystemBuiltin(bot, '移动')
  if (bot.isChief) throw new Error(`「${bot.name}」是 Chief，不能单独移动；请复制或删除整个团队。`)
  const from = bot.organizationId
  if (!from) throw new Error(`「${bot.name}」还没有所属团队，不能移动。`)
  if (from === input.toOrganizationId) throw new Error('目标团队不能是当前团队。')
  const target = requireOrganization(db, input.toOrganizationId)
  ensureNotSystemTeam(target, '作为成员移动的目标团队')
  ensureNoOpenSessions(countOpenSessions(bot.id), '移动')
  ensureUniqueBotName(db, bot.name, target.id, bot.id)
  db.prepare('UPDATE bots SET organization_id = ?, updated_at = ? WHERE id = ?').run(
    target.id,
    nowIso(),
    bot.id
  )
  return requireBot(db, bot.id)
}

export function copyMemberRecord(db: DatabaseSync, input: CopyMemberInput): BotRecord {
  const source = requireBot(db, input.botId)
  ensureNotSystemBuiltin(source, '复制')
  if (source.isChief) {
    throw new Error(`「${source.name}」是 Chief，不能复制成第二个 Chief；请复制整个团队。`)
  }
  if (!source.organizationId) throw new Error(`「${source.name}」还没有所属团队，不能复制。`)
  const target = requireOrganization(db, input.toOrganizationId)
  ensureNotSystemTeam(target, '作为成员复制的目标团队')
  const name = requireText(input.name, '新成员名称', 40)
  ensureUniqueBotName(db, name, target.id, null)
  const id = `bot-${randomUUID()}`
  insertBot(db, {
    id,
    name,
    title: source.title,
    responsibilities: source.responsibilities,
    customChapters: source.customChapters.map((chapter) => ({
      ...chapter,
      id: `chapter-${randomUUID()}`
    })),
    organizationId: target.id,
    isChief: false,
    now: nowIso()
  })
  return requireBot(db, id)
}

export function deleteMemberRecord(
  db: DatabaseSync,
  input: DeleteMemberInput,
  countOpenSessions: OpenSessionCounter
): void {
  const bot = requireBot(db, input.botId)
  ensureNotSystemBuiltin(bot, '删除')
  if (bot.isChief) throw new Error(`「${bot.name}」是 Chief，不能单独删除；请删除整个团队。`)
  ensureNoOpenSessions(countOpenSessions(bot.id), '删除')
  db.prepare('DELETE FROM bots WHERE id = ?').run(bot.id)
}

export function copyOrganizationRecord(
  db: DatabaseSync,
  input: CopyOrganizationInput
): OrganizationView {
  const source = requireOrganization(db, input.organizationId)
  ensureNotSystemTeam(source, '复制')
  const name = requireText(input.name, '团队名称', 60)
  ensureUniqueOrganizationName(db, name)
  const chief = source.bots.find((bot) => bot.isChief)
  if (!chief) throw new Error('源团队缺少 Chief，数据不完整。')
  const members = source.bots.filter((bot) => !bot.isChief)
  const organizationId = `org-${randomUUID()}`
  const now = nowIso()

  db.prepare(
    `INSERT INTO organizations (id, name, description, is_default, is_system, created_at, updated_at)
     VALUES (?, ?, ?, 0, 0, ?, ?)`
  ).run(organizationId, name, source.description, now, now)
  const clones = [chief, ...members]
  for (const bot of clones) {
    insertBot(db, {
      id: `bot-${randomUUID()}`,
      name: bot.name,
      initials: bot.initials,
      title: bot.title,
      responsibilities: bot.responsibilities,
      customChapters: bot.customChapters.map((chapter) => ({
        ...chapter,
        id: `chapter-${randomUUID()}`
      })),
      organizationId,
      isChief: bot.isChief,
      now
    })
  }
  return requireOrganization(db, organizationId)
}

export function deleteOrganizationRecord(db: DatabaseSync, input: DeleteOrganizationInput): void {
  const organization = requireOrganization(db, input.organizationId)
  ensureNotSystemTeam(organization, '删除')
  transaction(db, () => {
    // 顺序很关键：sessions.chief_bot_id / member_bot_id 是 ON DELETE SET NULL，
    // 先删 bot 会留下没有主人的会话。所以先按团队清掉事件、归档、会话与对话索引。
    db.prepare('DELETE FROM session_events WHERE organization_id = ?').run(organization.id)
    db.prepare('DELETE FROM archives WHERE organization_id = ?').run(organization.id)
    db.prepare('DELETE FROM sessions WHERE organization_id = ?').run(organization.id)
    db.prepare('DELETE FROM conversations WHERE organization_id = ?').run(organization.id)
    db.prepare('DELETE FROM bots WHERE organization_id = ?').run(organization.id)
    db.prepare('DELETE FROM organizations WHERE id = ?').run(organization.id)
  })
}

/* --------------------------- 提示词章节（幕僚长维护） --------------------------- */

const BUILTIN_CHAPTER_TITLES = new Set([
  'Raya 介绍',
  '角色定位',
  '团队介绍',
  '技能目录',
  '团队组织规则'
])

export function isBuiltinChapterTitle(title: string): boolean {
  return BUILTIN_CHAPTER_TITLES.has(title.trim())
}

function insertChapterRevision(
  db: DatabaseSync,
  input: {
    botId: string
    organizationId: string | null
    actorBotId: string | null
    actorName: string
    chapterId: string
    chapterTitle: string
    action: PromptChapterRevisionAction
    beforeBody: string | null
    afterBody: string | null
  }
): void {
  db.prepare(
    `INSERT INTO prompt_chapter_revisions
      (id, bot_id, organization_id, actor_bot_id, actor_name, chapter_id, chapter_title,
       action, before_body, after_body, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    `rev-${randomUUID()}`,
    input.botId,
    input.organizationId,
    input.actorBotId,
    input.actorName,
    input.chapterId,
    input.chapterTitle,
    input.action,
    input.beforeBody,
    input.afterBody,
    nowIso()
  )
}

export interface PromptChapterActor {
  botId: string
  name: string
}

export interface EditablePromptChapterView {
  id: string
  title: string
  body: string
  kind: 'responsibilities' | 'custom'
  editable: true
}

export interface BuiltinPromptChapterView {
  id: string
  title: string
  kind: 'builtin'
  editable: false
}

export type PromptChapterView = EditablePromptChapterView | BuiltinPromptChapterView

/** 列出某 bot 当前可编辑章节 + 标注内置章节（只读）。 */
export function listPromptChapterViews(
  bot: BotRecord,
  role: 'system' | 'chief' | 'worker'
): PromptChapterView[] {
  const builtin: BuiltinPromptChapterView[] = []
  if (role === 'system' || role === 'chief') {
    builtin.push({ id: 'builtin:raya-intro', title: 'Raya 介绍', kind: 'builtin', editable: false })
  }
  builtin.push({ id: 'builtin:role', title: '角色定位', kind: 'builtin', editable: false })
  if (role === 'chief') {
    builtin.push({ id: 'builtin:team', title: '团队介绍', kind: 'builtin', editable: false })
  }
  builtin.push({ id: 'builtin:skills', title: '技能目录', kind: 'builtin', editable: false })
  if (role === 'chief') {
    builtin.push({
      id: 'builtin:organization-rules',
      title: '团队组织规则',
      kind: 'builtin',
      editable: false
    })
  }

  const editable: EditablePromptChapterView[] = [
    {
      id: 'responsibilities',
      title: '职责',
      body: bot.responsibilities,
      kind: 'responsibilities',
      editable: true
    },
    ...bot.customChapters.map((chapter) => ({
      id: chapter.id,
      title: chapter.title,
      body: chapter.body,
      kind: 'custom' as const,
      editable: true as const
    }))
  ]
  return [...builtin, ...editable]
}

function writeBotChapters(
  db: DatabaseSync,
  botId: string,
  responsibilities: string,
  chapters: CustomPromptChapter[]
): BotRecord {
  db.prepare(
    `UPDATE bots
     SET responsibilities = ?, system_prompt = '', custom_chapters = ?, updated_at = ?
     WHERE id = ?`
  ).run(responsibilities, serializeChapters(chapters), nowIso(), botId)
  return requireBot(db, botId)
}

export function updateResponsibilitiesChapter(
  db: DatabaseSync,
  botId: string,
  body: string,
  actor: PromptChapterActor
): BotRecord {
  const bot = requireBot(db, botId)
  const next = body.trim()
  if (next === bot.responsibilities) throw new Error('职责内容没有变化。')
  insertChapterRevision(db, {
    botId: bot.id,
    organizationId: bot.organizationId,
    actorBotId: actor.botId,
    actorName: actor.name,
    chapterId: 'responsibilities',
    chapterTitle: '职责',
    action: 'update',
    beforeBody: bot.responsibilities,
    afterBody: next
  })
  return writeBotChapters(db, bot.id, next, bot.customChapters)
}

export function addCustomPromptChapter(
  db: DatabaseSync,
  botId: string,
  input: { title: string; body: string },
  actor: PromptChapterActor
): { bot: BotRecord; chapter: CustomPromptChapter } {
  const bot = requireBot(db, botId)
  const title = requireText(input.title, '章节标题', 80)
  if (title === '职责' || isBuiltinChapterTitle(title)) {
    throw new Error(`不能添加与内置或默认章节同名的章节：「${title}」。`)
  }
  if (bot.customChapters.some((chapter) => chapter.title === title)) {
    throw new Error(`已存在同名自定义章节：「${title}」。`)
  }
  const chapter: CustomPromptChapter = {
    id: `chapter-${randomUUID()}`,
    title,
    body: optionalText(input.body, '章节正文', 8000)
  }
  insertChapterRevision(db, {
    botId: bot.id,
    organizationId: bot.organizationId,
    actorBotId: actor.botId,
    actorName: actor.name,
    chapterId: chapter.id,
    chapterTitle: chapter.title,
    action: 'add',
    beforeBody: null,
    afterBody: chapter.body
  })
  const botNext = writeBotChapters(db, bot.id, bot.responsibilities, [
    ...bot.customChapters,
    chapter
  ])
  return { bot: botNext, chapter }
}

export function updateCustomPromptChapter(
  db: DatabaseSync,
  botId: string,
  input: { chapterIdOrTitle: string; title?: string; body?: string },
  actor: PromptChapterActor
): { bot: BotRecord; chapter: CustomPromptChapter } {
  const bot = requireBot(db, botId)
  const ref = input.chapterIdOrTitle.trim()
  if (ref === '职责' || ref === 'responsibilities') {
    if (input.title !== undefined && input.title.trim() && input.title.trim() !== '职责') {
      throw new Error('默认章节「职责」不能改名。')
    }
    if (input.body === undefined) throw new Error('更新职责时必须提供 body。')
    const botNext = updateResponsibilitiesChapter(db, botId, input.body, actor)
    return {
      bot: botNext,
      chapter: {
        id: 'responsibilities',
        title: '职责',
        body: botNext.responsibilities
      }
    }
  }
  if (isBuiltinChapterTitle(ref) || ref.startsWith('builtin:')) {
    throw new Error('内置章节不能修改。')
  }
  const index = bot.customChapters.findIndex(
    (chapter) => chapter.id === ref || chapter.title === ref
  )
  if (index === -1) throw new Error(`找不到自定义章节「${ref}」。`)
  const current = bot.customChapters[index]
  const nextTitle =
    input.title === undefined ? current.title : requireText(input.title, '章节标题', 80)
  if (nextTitle !== current.title) {
    if (nextTitle === '职责' || isBuiltinChapterTitle(nextTitle)) {
      throw new Error(`不能改名为内置或默认章节：「${nextTitle}」。`)
    }
    if (bot.customChapters.some((chapter, i) => i !== index && chapter.title === nextTitle)) {
      throw new Error(`已存在同名自定义章节：「${nextTitle}」。`)
    }
  }
  const nextBody =
    input.body === undefined ? current.body : optionalText(input.body, '章节正文', 8000)
  if (nextTitle === current.title && nextBody === current.body) {
    throw new Error('章节内容没有变化。')
  }
  const chapter: CustomPromptChapter = { id: current.id, title: nextTitle, body: nextBody }
  const chapters = bot.customChapters.slice()
  chapters[index] = chapter
  insertChapterRevision(db, {
    botId: bot.id,
    organizationId: bot.organizationId,
    actorBotId: actor.botId,
    actorName: actor.name,
    chapterId: chapter.id,
    chapterTitle: chapter.title,
    action: 'update',
    beforeBody: current.body,
    afterBody: chapter.body
  })
  return { bot: writeBotChapters(db, bot.id, bot.responsibilities, chapters), chapter }
}

export function deleteCustomPromptChapter(
  db: DatabaseSync,
  botId: string,
  chapterIdOrTitle: string,
  actor: PromptChapterActor
): BotRecord {
  const bot = requireBot(db, botId)
  const ref = chapterIdOrTitle.trim()
  if (ref === '职责' || ref === 'responsibilities') {
    if (!bot.responsibilities.trim()) throw new Error('职责已经是空的。')
    insertChapterRevision(db, {
      botId: bot.id,
      organizationId: bot.organizationId,
      actorBotId: actor.botId,
      actorName: actor.name,
      chapterId: 'responsibilities',
      chapterTitle: '职责',
      action: 'delete',
      beforeBody: bot.responsibilities,
      afterBody: null
    })
    return writeBotChapters(db, bot.id, '', bot.customChapters)
  }
  if (isBuiltinChapterTitle(ref) || ref.startsWith('builtin:')) {
    throw new Error('内置章节不能删除。')
  }
  const index = bot.customChapters.findIndex(
    (chapter) => chapter.id === ref || chapter.title === ref
  )
  if (index === -1) throw new Error(`找不到自定义章节「${ref}」。`)
  const current = bot.customChapters[index]
  insertChapterRevision(db, {
    botId: bot.id,
    organizationId: bot.organizationId,
    actorBotId: actor.botId,
    actorName: actor.name,
    chapterId: current.id,
    chapterTitle: current.title,
    action: 'delete',
    beforeBody: current.body,
    afterBody: null
  })
  const chapters = bot.customChapters.filter((_, i) => i !== index)
  return writeBotChapters(db, bot.id, bot.responsibilities, chapters)
}

export function listPromptChapterRevisions(
  db: DatabaseSync,
  botId: string,
  limit = 50
): PromptChapterRevision[] {
  requireBot(db, botId)
  const rows = db
    .prepare(
      `SELECT * FROM prompt_chapter_revisions
       WHERE bot_id = ?
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(botId, Math.max(1, Math.min(limit, 200))) as Array<{
    id: string
    bot_id: string
    organization_id: string | null
    actor_bot_id: string | null
    actor_name: string
    chapter_id: string
    chapter_title: string
    action: PromptChapterRevisionAction
    before_body: string | null
    after_body: string | null
    created_at: string
  }>
  return rows.map((row) => ({
    id: row.id,
    botId: row.bot_id,
    organizationId: row.organization_id,
    actorBotId: row.actor_bot_id,
    actorName: row.actor_name,
    chapterId: row.chapter_id,
    chapterTitle: row.chapter_title,
    action: row.action,
    beforeBody: row.before_body,
    afterBody: row.after_body,
    createdAt: row.created_at
  }))
}
