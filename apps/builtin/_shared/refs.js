/**
 * 团队 / bot 的引用解析：按 id 或名称，大小写不敏感。
 * 提案接口里多数字段要求稳定 id（团队、bot），所以 CLI 先解析再提交。
 */
function collectBots(snapshot) {
  return [
    snapshot.mainBot,
    snapshot.appDevBot,
    ...(snapshot.unassignedBots || []),
    ...snapshot.organizations.flatMap((organization) => organization.bots)
  ].filter(Boolean)
}

function matches(item, ref) {
  const text = String(ref || '').trim().toLowerCase()
  if (!text) return false
  return item.id.toLowerCase() === text || String(item.name || '').toLowerCase() === text
}

function resolveTeam(snapshot, ref) {
  const found = snapshot.organizations.find((organization) => matches(organization, ref))
  if (found) return found
  if (String(ref || '').trim().toLowerCase() === 'default') {
    // 「默认团队」（is_default）已不再种、也不会再被写 1：default 只表示当前团队。
    // 回落顺序严格按 current → 第一个业务团队，绝不看历史 isDefault 标记。
    const teams = snapshot.organizations.filter((organization) => !organization.isSystem)
    const fallback =
      teams.find((organization) => organization.id === snapshot.currentOrganizationId) || teams[0]
    if (fallback) return fallback
    throw new Error('还没有任何团队，default 指向不到团队：请先建一个团队再引用 default。')
  }
  const names = snapshot.organizations.map((organization) => organization.name).join('、') || '（还没有团队）'
  throw new Error(`找不到团队「${ref}」。现有团队：${names}。`)
}

function resolveBot(snapshot, ref) {
  const text = String(ref || '').trim().toLowerCase()
  const all = collectBots(snapshot)
  // id 唯一，优先按 id 命中；名字只在团队内唯一，跨团队可能重名。
  const byId = all.find((bot) => String(bot.id || '').toLowerCase() === text)
  if (byId) return byId
  const byName = all.filter((bot) => String(bot.name || '').toLowerCase() === text)
  if (byName.length > 1) {
    const candidates = byName
      .map((bot) => `${bot.name}（${teamLabel(snapshot, bot)}，id=${bot.id}）`)
      .join('、')
    throw new Error(
      `有多个同名 bot「${ref}」：${candidates}。为避免操作错对象，请改用 id 指定。`
    )
  }
  if (byName.length === 1) return byName[0]
  const names = all.map((bot) => bot.name).join('、')
  throw new Error(`找不到 bot「${ref}」。现有 bot：${names}。`)
}

/** 团队归属：未分配、系统 bot、所在团队名。 */
function teamLabel(snapshot, bot) {
  if (bot.isMain) return '系统管家'
  if (!bot.organizationId) return '未分配'
  const organization = snapshot.organizations.find((item) => item.id === bot.organizationId)
  return organization ? organization.name : bot.organizationId
}

module.exports = { collectBots, resolveTeam, resolveBot, teamLabel }
