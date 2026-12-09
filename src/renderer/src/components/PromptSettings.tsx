/**
 * 设置页「角色模板」：结构化岗位提示词的管理入口。
 *
 * 用户只在这里维护可复用的模板，并为成员选择模板、写少量补充指令。
 * 平台与角色规则仍在代码里，不会被这里的模板覆盖。
 */
import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { OrganizationSnapshot } from '@shared/organization'
import type { PromptProfileRecord, PromptProfileRole } from '@shared/prompts'
import { humanizeIpcError } from '../lib/ipc-error'

interface PromptSettingsProps {
  snapshot: OrganizationSnapshot | null
}

type EditingId = string | 'new'

interface ProfileDraft {
  name: string
  description: string
  appliesTo: PromptProfileRole
  responsibilities: string
}

const EMPTY_DRAFT: ProfileDraft = {
  name: '',
  description: '',
  appliesTo: 'any',
  responsibilities: ''
}

const APPLIES_LABEL: Record<PromptProfileRole, string> = {
  any: 'Chief 与成员',
  chief: '仅 Chief',
  worker: '仅成员'
}

function api() {
  return window.raya?.org ?? null
}

function errorText(error: unknown): string {
  return humanizeIpcError(error) || '操作失败。'
}

function toDraft(profile: PromptProfileRecord): ProfileDraft {
  return {
    name: profile.name,
    description: profile.description || profile.mission,
    appliesTo: profile.appliesTo,
    responsibilities: profile.responsibilities.join('\n')
  }
}

function toList(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function appliesToRole(profile: PromptProfileRecord, role: 'chief' | 'worker'): boolean {
  return profile.appliesTo === 'any' || profile.appliesTo === role
}

function draftPreview(draft: ProfileDraft): string {
  const lines: string[] = []
  lines.push(`模板：${draft.name || '未命名'}`)
  if (draft.description) lines.push(`简介：${draft.description}`)
  const responsibilities = toList(draft.responsibilities)
  if (responsibilities.length) {
    lines.push('职责：', ...responsibilities.map((item) => `- ${item}`))
  }
  return lines.join('\n')
}

export function PromptSettings({ snapshot }: PromptSettingsProps): JSX.Element {
  const profiles = snapshot?.promptProfiles ?? []
  const [editingId, setEditingId] = useState<EditingId | null>(null)
  const [draft, setDraft] = useState<ProfileDraft>(EMPTY_DRAFT)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [deleteArmedId, setDeleteArmedId] = useState<string | null>(null)
  const initialized = useRef(false)

  const [botId, setBotId] = useState('')
  const [botProfileId, setBotProfileId] = useState('')
  const [botCustom, setBotCustom] = useState('')
  const loadedBotId = useRef<string | null>(null)

  const bots = useMemo(() => {
    if (!snapshot) return []
    return [
      ...snapshot.organizations
        .filter((organization) => !organization.isSystem)
        .flatMap((organization) =>
          organization.bots.map((bot) => ({ bot, teamName: organization.name }))
        ),
      ...snapshot.unassignedBots.map((bot) => ({ bot, teamName: '未分配' }))
    ]
  }, [snapshot])

  const selectedBot = useMemo(
    () => bots.find((item) => item.bot.id === botId) ?? null,
    [botId, bots]
  )

  useEffect(() => {
    if (!snapshot || initialized.current) return
    initialized.current = true
    const first = snapshot.promptProfiles[0]
    if (first) {
      setEditingId(first.id)
      setDraft(toDraft(first))
    } else {
      setEditingId('new')
      setDraft(EMPTY_DRAFT)
    }
  }, [snapshot])

  useEffect(() => {
    if (bots.length === 0) {
      setBotId('')
      return
    }
    if (!bots.some((item) => item.bot.id === botId)) setBotId(bots[0].bot.id)
  }, [botId, bots])

  useEffect(() => {
    if (!selectedBot) {
      loadedBotId.current = null
      setBotProfileId('')
      setBotCustom('')
      return
    }
    if (loadedBotId.current === selectedBot.bot.id) return
    loadedBotId.current = selectedBot.bot.id
    setBotProfileId(selectedBot.bot.promptProfileId ?? '')
    setBotCustom(selectedBot.bot.systemPrompt)
  }, [selectedBot])

  useEffect(() => {
    if (!botProfileId) return
    if (profiles.some((profile) => profile.id === botProfileId)) return
    setBotProfileId('')
  }, [botProfileId, profiles])

  const applicableProfiles = useMemo(() => {
    if (!selectedBot) return profiles
    return profiles.filter((profile) =>
      appliesToRole(profile, selectedBot.bot.isChief ? 'chief' : 'worker')
    )
  }, [profiles, selectedBot])

  const currentBotProfile = useMemo(
    () => profiles.find((profile) => profile.id === botProfileId) ?? null,
    [botProfileId, profiles]
  )
  const currentProfileIncompatible =
    currentBotProfile !== null &&
    selectedBot !== null &&
    !appliesToRole(currentBotProfile, selectedBot.bot.isChief ? 'chief' : 'worker')
  const botProfileOptions =
    currentProfileIncompatible && currentBotProfile
      ? [...applicableProfiles, currentBotProfile]
      : applicableProfiles

  const loadProfile = (profile: PromptProfileRecord): void => {
    setEditingId(profile.id)
    setDraft(toDraft(profile))
    setDeleteArmedId(null)
    setNotice(null)
    setError(null)
  }

  const startNew = (): void => {
    setEditingId('new')
    setDraft(EMPTY_DRAFT)
    setDeleteArmedId(null)
    setNotice(null)
    setError(null)
  }

  const saveProfile = async (): Promise<void> => {
    const bridge = api()
    if (!bridge || editingId === null || busy) return
    if (!draft.name.trim()) {
      setError('模板名称不能为空。')
      return
    }
    if (!draft.description.trim() && toList(draft.responsibilities).length === 0) {
      setError('至少填写简介或职责。')
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const input = {
        name: draft.name.trim(),
        description: draft.description.trim(),
        appliesTo: draft.appliesTo,
        responsibilities: toList(draft.responsibilities)
      }
      const next =
        editingId === 'new'
          ? await bridge.apply({ kind: 'create_prompt_profile', input })
          : await bridge.apply({
              kind: 'update_prompt_profile',
              input: { profileId: editingId, ...input }
            })
      const saved =
        editingId === 'new'
          ? next.promptProfiles.find((profile) => profile.name === input.name) ?? null
          : next.promptProfiles.find((profile) => profile.id === editingId) ?? null
      if (saved) {
        setEditingId(saved.id)
        setDraft(toDraft(saved))
      }
      setNotice(
        editingId === 'new' ? `已创建角色模板「${input.name}」。` : `已保存角色模板「${input.name}」。`
      )
    } catch (saveError) {
      setError(`保存角色模板失败：${errorText(saveError)}`)
    } finally {
      setBusy(false)
    }
  }

  const removeProfile = async (profile: PromptProfileRecord): Promise<void> => {
    const bridge = api()
    if (!bridge || busy) return
    setBusy(true)
    setDeleteArmedId(null)
    setError(null)
    setNotice(null)
    try {
      const next = await bridge.apply({
        kind: 'delete_prompt_profile',
        input: { profileId: profile.id }
      })
      const first = next.promptProfiles[0]
      if (first) {
        setEditingId(first.id)
        setDraft(toDraft(first))
      } else {
        setEditingId('new')
        setDraft(EMPTY_DRAFT)
      }
      setNotice(`已删除角色模板「${profile.name}」。`)
    } catch (deleteError) {
      setError(`删除角色模板失败：${errorText(deleteError)}`)
    } finally {
      setBusy(false)
    }
  }

  const saveBot = async (): Promise<void> => {
    const bridge = api()
    if (!bridge || !selectedBot || busy) return
    const bot = selectedBot.bot
    const nextProfileId = botProfileId || null
    const nextCustom = botCustom.trim()
    if (nextProfileId === bot.promptProfileId && nextCustom === bot.systemPrompt) {
      setNotice('没有需要保存的改动。')
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await bridge.apply({
        kind: 'update_bot',
        input: {
          botId: bot.id,
          promptProfileId: nextProfileId,
          systemPrompt: nextCustom
        }
      })
      setNotice(`已更新「${bot.name}」的模板与补充指令，相关会话会重建。`)
    } catch (saveError) {
      setError(`保存成员模板失败：${errorText(saveError)}`)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 5000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const editingProfile =
    editingId && editingId !== 'new'
      ? profiles.find((profile) => profile.id === editingId) ?? null
      : null

  return (
    <section className="settings-view prompt-settings" data-settings-view="prompts">
      <div className="settings-inner prompt-inner">
        <h2>角色模板</h2>
        <p className="settings-lead">
          模板只描述岗位：简介和职责。成员选用后，这两项会进入它的角色提示词；
          其他行为和工具使用由模型自己判断。
        </p>

        {error ? (
          <p className="settings-error" role="status" data-prompts-error>
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="settings-hint" role="status" data-prompts-notice>
            {notice}
          </p>
        ) : null}

        <div className="prompt-layout">
          <aside className="prompt-list" aria-label="角色模板列表">
            <button
              type="button"
              className={`btn btn-ghost prompt-new${editingId === 'new' ? ' active' : ''}`}
              data-prompt-new
              disabled={busy}
              onClick={startNew}
            >
              + 新建模板
            </button>
            {profiles.length === 0 ? (
              <p className="settings-hint" data-prompts-empty>
                还没有角色模板。先新建一个，或在系统管家对话里让它创建。
              </p>
            ) : null}
            {profiles.map((profile) => (
              <button
                key={profile.id}
                type="button"
                className={`prompt-card${editingId === profile.id ? ' active' : ''}`}
                data-prompt-card={profile.id}
                onClick={() => loadProfile(profile)}
              >
                <span className="prompt-card-name">{profile.name}</span>
                <span className="vault-badge">{APPLIES_LABEL[profile.appliesTo]}</span>
                {profile.description || profile.mission ? (
                  <span className="prompt-card-desc">{profile.description || profile.mission}</span>
                ) : null}
                <span className="vault-meta">
                  {bots.filter((item) => item.bot.promptProfileId === profile.id).length} 名成员使用
                </span>
              </button>
            ))}
          </aside>

          <div className="prompt-editor">
            <div className="prompt-editor-head">
              <h3>{editingId === 'new' ? '新建模板' : `编辑「${editingProfile?.name ?? draft.name}」`}</h3>
              {editingProfile ? (
                <button
                  type="button"
                  className={`btn ${deleteArmedId === editingProfile.id ? 'btn-danger' : 'btn-ghost'}`}
                  data-prompt-delete={editingProfile.id}
                  data-prompt-delete-armed={deleteArmedId === editingProfile.id ? 'true' : 'false'}
                  disabled={busy}
                  onClick={() => {
                    if (deleteArmedId === editingProfile.id) {
                      void removeProfile(editingProfile)
                    } else {
                      setDeleteArmedId(editingProfile.id)
                    }
                  }}
                >
                  {deleteArmedId === editingProfile.id ? '再次点击确认删除' : '删除模板'}
                </button>
              ) : null}
            </div>

            <div className="prompt-form-grid">
              <label className="set-field">
                <span>名称</span>
                <input
                  data-prompt-name
                  value={draft.name}
                  placeholder="例如：数据分析师"
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
              </label>
              <label className="set-field">
                <span>适用角色</span>
                <select
                  data-prompt-applies
                  value={draft.appliesTo}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      appliesTo: event.target.value as PromptProfileRole
                    })
                  }
                >
                  <option value="any">Chief 与成员</option>
                  <option value="chief">仅 Chief</option>
                  <option value="worker">仅成员</option>
                </select>
              </label>
            </div>

            <label className="set-field">
              <span>简介</span>
              <input
                data-prompt-description
                value={draft.description}
                placeholder="这个岗位适合做什么"
                onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              />
            </label>

            <label className="set-field">
              <span>职责（每行一条）</span>
              <textarea
                data-prompt-responsibilities
                rows={5}
                value={draft.responsibilities}
                placeholder={'负责数据清洗与校验\n输出分析结论与图表'}
                onChange={(event) => setDraft({ ...draft, responsibilities: event.target.value })}
              />
            </label>

            <div className="prompt-editor-actions">
              <button
                type="button"
                className="btn btn-primary"
                data-prompt-save
                disabled={busy}
                onClick={() => void saveProfile()}
              >
                {busy ? '保存中…' : editingId === 'new' ? '创建模板' : '保存模板'}
              </button>
            </div>

            <div className="prompt-preview-block">
              <h4>模板预览</h4>
              <p className="settings-hint">
                这里只预览模板本身；最终提示词还会包含团队、成员和技能信息。
              </p>
              <pre className="prompt-preview" data-prompt-preview>
                {draftPreview(draft)}
              </pre>
            </div>
          </div>
        </div>

        <div className="prompt-bot-section">
          <h3>给成员分配模板</h3>
          <p className="settings-hint">
            选择成员后可以更换模板，并写少量补充指令。补充指令会追加在模板之后，不能覆盖平台规则。
          </p>

          {bots.length === 0 ? (
            <p className="settings-hint" data-prompts-no-bots>
              还没有可配置的成员。可以先在系统管家对话里创建团队和成员。
            </p>
          ) : (
            <>
              <div className="prompt-form-grid">
                <label className="set-field">
                  <span>成员</span>
                  <select
                    data-prompt-bot
                    value={botId}
                    onChange={(event) => {
                      setBotId(event.target.value)
                      setNotice(null)
                      setError(null)
                    }}
                  >
                    {bots.map(({ bot, teamName }) => (
                      <option key={bot.id} value={bot.id}>
                        {teamName} / {bot.name}
                        {bot.isChief ? '（Chief）' : ''}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="set-field">
                  <span>角色模板</span>
                  <select
                    data-prompt-bot-profile
                    value={botProfileId}
                    onChange={(event) => setBotProfileId(event.target.value)}
                  >
                    <option value="">不使用模板</option>
                    {botProfileOptions.map((profile) => (
                      <option key={profile.id} value={profile.id}>
                        {profile.name}
                        {currentProfileIncompatible && profile.id === currentBotProfile?.id
                          ? '（不适用当前角色）'
                          : ''}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {currentProfileIncompatible ? (
                <p className="mgmt-warning" data-prompt-bot-profile-incompatible>
                  当前模板不适用于这个成员的角色，请更换模板或清除后再保存。
                </p>
              ) : null}

              <label className="set-field">
                <span>补充指令（建议 2000 字以内）</span>
                <textarea
                  data-prompt-bot-custom
                  rows={5}
                  value={botCustom}
                  placeholder="只写模板没有覆盖的临时要求，例如：这次报告只输出表格。"
                  onChange={(event) => setBotCustom(event.target.value)}
                />
              </label>

              {selectedBot ? (
                <p className="settings-hint" data-prompt-bot-hint>
                  当前成员：{selectedBot.teamName} / {selectedBot.bot.name}
                  {selectedBot.bot.isChief ? '（Chief）' : ''}。
                  {selectedBot.bot.systemPrompt.length > 2000
                    ? ` 现有补充指令 ${selectedBot.bot.systemPrompt.length} 字，建议拆分或压缩。`
                    : ''}
                </p>
              ) : null}

              <div className="prompt-editor-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  data-prompt-bot-save
                  disabled={busy || !selectedBot}
                  onClick={() => void saveBot()}
                >
                  {busy ? '保存中…' : '保存成员配置'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  )
}