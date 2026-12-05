/**
 * 设置页「技能」：内置 / 用户技能列表、详情、上传、可见范围与删除。
 *
 * 技能内容由文件系统维护：Raya 内只读预览；用户技能的「编辑」= 打开所在目录。
 * 可见范围只把技能名称、简介与路径写进系统提示词，不构成文件访问隔离。
 */
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import type { OrganizationSnapshot } from '@shared/organization'
import type {
  SkillDetail,
  SkillListResult,
  SkillSummary,
  SkillUploadPreview
} from '@shared/skills'
import { formatStamp } from '../lib/format'
import { humanizeIpcError } from '../lib/ipc-error'
import { MarkdownBody } from '../lib/markdown'

interface SkillsSettingsProps {
  snapshot: OrganizationSnapshot | null
}

interface VisibilityBot {
  id: string
  name: string
  initials: string
  isChief: boolean
}

interface VisibilityGroup {
  key: string
  label: string
  bots: VisibilityBot[]
}

interface OverwriteState {
  sourceDir: string
  preview: SkillUploadPreview
}

function api() {
  return window.raya?.skills ?? null
}

function errorText(error: unknown): string {
  return humanizeIpcError(error) || '操作失败。'
}

function canSetVisibility(skill: SkillSummary): boolean {
  return skill.status === 'ok' && !skill.manualOnly
}

/** 已失效的技能仍允许打开可见范围面板，以便清空历史授权。 */
function canEditVisibility(skill: SkillSummary): boolean {
  return canSetVisibility(skill) || skill.visibleBotIds.length > 0
}

function statusBadge(skill: SkillSummary): { text: string; className: string } {
  if (skill.status === 'invalid') return { text: '无效', className: 'is-off' }
  if (skill.status === 'conflict') return { text: '重名冲突', className: 'is-off' }
  if (skill.manualOnly) return { text: '仅手动', className: 'is-warn' }
  return { text: '正常', className: 'is-on' }
}

function sourceLabel(skill: SkillSummary): string {
  return skill.source === 'builtin' ? '内置' : '我的'
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function SkillsSettings({ snapshot }: SkillsSettingsProps): JSX.Element {
  const [view, setView] = useState<SkillListResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const [detail, setDetail] = useState<SkillDetail | null>(null)
  const [detailBusy, setDetailBusy] = useState(false)

  const [visibility, setVisibility] = useState<SkillSummary | null>(null)
  const [visibleDraft, setVisibleDraft] = useState<Set<string>>(new Set())
  const [visibilityBusy, setVisibilityBusy] = useState(false)
  const [visibilityError, setVisibilityError] = useState<string | null>(null)

  const [deleteTarget, setDeleteTarget] = useState<SkillSummary | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const [overwrite, setOverwrite] = useState<OverwriteState | null>(null)
  const [uploadBusy, setUploadBusy] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    const bridge = api()
    if (!bridge) {
      setError('未检测到技能桥接，无法读取技能。')
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      setView(await bridge.list())
    } catch (loadError) {
      setError(`读取技能失败：${errorText(loadError)}`)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // 设置页有自己的 Esc 关闭逻辑；技能页的确认框与详情先截住 Esc。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.repeat) return
      if (deleteTarget) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!deleteBusy) setDeleteTarget(null)
        return
      }
      if (overwrite) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!uploadBusy) setOverwrite(null)
        return
      }
      if (visibility) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!visibilityBusy) setVisibility(null)
        return
      }
      if (detail) {
        event.preventDefault()
        event.stopImmediatePropagation()
        setDetail(null)
      }
    }
    // 用 capture 先于设置页的 Esc 关闭逻辑执行，避免确认框打开时把整个设置关掉。
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [deleteTarget, deleteBusy, overwrite, uploadBusy, visibility, visibilityBusy, detail])

  const groups = useMemo<VisibilityGroup[]>(() => {
    const list: VisibilityGroup[] = []
    if (snapshot?.mainBot) {
      list.push({
        key: 'system',
        label: '系统',
        bots: [
          {
            id: snapshot.mainBot.id,
            name: snapshot.mainBot.name,
            initials: snapshot.mainBot.initials,
            isChief: false
          }
        ]
      })
    }
    if (snapshot?.unassignedBots?.length) {
      list.push({
        key: 'unassigned',
        label: '未分配',
        bots: snapshot.unassignedBots.map((bot) => ({
          id: bot.id,
          name: bot.name,
          initials: bot.initials,
          isChief: bot.isChief
        }))
      })
    }
    for (const organization of snapshot?.organizations ?? []) {
      if (organization.isSystem) continue
      list.push({
        key: organization.id,
        label: organization.name,
        bots: organization.bots.map((bot) => ({
          id: bot.id,
          name: bot.name,
          initials: bot.initials,
          isChief: bot.isChief
        }))
      })
    }
    return list
  }, [snapshot])

  const openDetail = async (skill: SkillSummary): Promise<void> => {
    const bridge = api()
    if (!bridge) return
    setDetailBusy(true)
    setError(null)
    try {
      setDetail(await bridge.detail(skill.id))
    } catch (detailError) {
      setError(`读取技能详情失败：${errorText(detailError)}`)
    } finally {
      setDetailBusy(false)
    }
  }

  const refreshDetail = async (skillId: string): Promise<void> => {
    const bridge = api()
    if (!bridge) return
    setDetail(await bridge.detail(skillId))
  }

  const refresh = async (): Promise<void> => {
    const bridge = api()
    if (!bridge) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await bridge.refresh()
      setView({ skills: result.skills, builtinRootAvailable: result.builtinRootAvailable })
      setNotice(
        result.changedSkillIds.length > 0
          ? `已刷新 ${result.changedSkillIds.length} 个技能，受影响会话已重建。`
          : '没有检测到技能变化。'
      )
      if (detail) {
        await refreshDetail(detail.id).catch(() => {
          setDetail(null)
        })
      }
    } catch (refreshError) {
      setError(`刷新技能失败：${errorText(refreshError)}`)
    } finally {
      setBusy(false)
    }
  }

  const doUpload = async (sourceDir: string, overwriteExisting: boolean): Promise<void> => {
    const bridge = api()
    if (!bridge) return
    setUploadBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await bridge.upload(sourceDir, overwriteExisting)
      setOverwrite(null)
      await load()
      const base = result.overwritten
        ? `已覆盖技能「${result.skill.name}」，旧版本已移入 .trash。`
        : `已导入技能「${result.skill.name}」。`
      setNotice(
        result.skill.status === 'ok'
          ? base
          : `${base}技能格式有问题，已在列表中标记；修正后点「刷新技能」。`
      )
    } catch (uploadError) {
      setError(`导入技能失败：${errorText(uploadError)}`)
    } finally {
      setUploadBusy(false)
    }
  }

  const startUpload = async (): Promise<void> => {
    const bridge = api()
    if (!bridge) return
    let sourceDir: string | null = null
    try {
      sourceDir = await bridge.pickUpload()
    } catch (pickError) {
      setError(`选择技能目录失败：${errorText(pickError)}`)
      return
    }
    if (!sourceDir) return

    setUploadBusy(true)
    setError(null)
    setNotice(null)
    try {
      const preview = await bridge.inspectUpload(sourceDir)
      if (preview.overwriteTargetId) {
        setOverwrite({ sourceDir, preview })
        return
      }
      await doUpload(sourceDir, false)
    } catch (inspectError) {
      setError(`检查技能目录失败：${errorText(inspectError)}`)
    } finally {
      setUploadBusy(false)
    }
  }

  const openVisibility = (skill: SkillSummary): void => {
    setVisibility(skill)
    setVisibleDraft(new Set(skill.visibleBotIds))
    setVisibilityError(null)
    setError(null)
    setNotice(null)
  }

  const toggleVisible = (botId: string): void => {
    setVisibleDraft((current) => {
      const next = new Set(current)
      if (next.has(botId)) next.delete(botId)
      else next.add(botId)
      return next
    })
  }

  const toggleGroup = (group: VisibilityGroup): void => {
    setVisibleDraft((current) => {
      const next = new Set(current)
      const allChecked = group.bots.every((bot) => next.has(bot.id))
      for (const bot of group.bots) {
        if (allChecked) next.delete(bot.id)
        else next.add(bot.id)
      }
      return next
    })
  }

  const saveVisibility = async (): Promise<void> => {
    if (!visibility) return
    const bridge = api()
    if (!bridge) return
    setVisibilityBusy(true)
    setVisibilityError(null)
    try {
      const result = await bridge.setVisibility(visibility.id, Array.from(visibleDraft))
      setView({ skills: result.skills, builtinRootAvailable: result.builtinRootAvailable })
      setDetail((current) =>
        current && current.id === visibility.id
          ? { ...current, visibleBotIds: Array.from(visibleDraft) }
          : current
      )
      setNotice(`已更新「${visibility.name}」的可见范围，受影响会话已重建。`)
      setVisibility(null)
    } catch (saveError) {
      setVisibilityError(`保存可见范围失败：${errorText(saveError)}`)
    } finally {
      setVisibilityBusy(false)
    }
  }

  const confirmDelete = async (): Promise<void> => {
    if (!deleteTarget) return
    const bridge = api()
    if (!bridge) return
    setDeleteBusy(true)
    setDeleteError(null)
    try {
      const result = await bridge.remove(deleteTarget.id)
      setView({ skills: result.skills, builtinRootAvailable: result.builtinRootAvailable })
      setDetail((current) => (current && current.id === deleteTarget.id ? null : current))
      setNotice(`已删除「${deleteTarget.name}」，目录已移入 .trash，可见范围已清除。`)
      setDeleteTarget(null)
    } catch (deleteFailure) {
      setDeleteError(`删除失败：${errorText(deleteFailure)}`)
    } finally {
      setDeleteBusy(false)
    }
  }

  const openDirectory = async (skill: SkillSummary): Promise<void> => {
    const bridge = api()
    if (!bridge) return
    try {
      await bridge.openDirectory(skill.id)
    } catch (openError) {
      setError(`打开技能目录失败：${errorText(openError)}`)
    }
  }

  const renderSkillRow = (skill: SkillSummary): JSX.Element => {
    const badge = statusBadge(skill)
    return (
      <div className="vault-row skill-row" key={skill.id} data-skill-row={skill.id}>
        <div className="vault-row-main">
          <div className="vault-name-line">
            <span className="vault-name" data-skill-name>
              {skill.name}
            </span>
            <span className={`vault-badge ${badge.className}`} data-skill-status={skill.status}>
              {badge.text}
            </span>
            <span className="vault-badge skill-source-badge" data-skill-source={skill.source}>
              {sourceLabel(skill)}
            </span>
            {skill.visibleBotIds.length > 0 ? (
              <span className="vault-badge" data-skill-visible-count>
                {skill.visibleBotIds.length} 人可见
              </span>
            ) : null}
          </div>
          <div className="vault-desc">{skill.description || '（没有简介）'}</div>
          {skill.errors.length > 0 ? (
            <div className="skill-errors" title={skill.errors.join('\n')}>
              {skill.errors.slice(0, 2).map((message) => (
                <div key={message}>{message}</div>
              ))}
            </div>
          ) : null}
          <div className="vault-meta">
            {skill.updatedAt ? <span>更新于 {formatStamp(skill.updatedAt)}</span> : null}
          </div>
        </div>
        <div className="vault-actions">
          <button
            type="button"
            className="btn btn-ghost"
            data-skill-view={skill.id}
            disabled={detailBusy}
            onClick={() => void openDetail(skill)}
          >
            查看
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            data-skill-visibility={skill.id}
            disabled={!canEditVisibility(skill)}
            title={canEditVisibility(skill) ? undefined : '当前技能不可设为可见'}
            onClick={() => openVisibility(skill)}
          >
            可见范围
          </button>
          {skill.source === 'user' ? (
            <>
              <button
                type="button"
                className="btn btn-ghost"
                data-skill-open={skill.id}
                onClick={() => void openDirectory(skill)}
              >
                打开目录
              </button>
              <button
                type="button"
                className="btn btn-text-danger"
                data-skill-delete={skill.id}
                onClick={() => {
                  setDeleteError(null)
                  setDeleteTarget(skill)
                }}
              >
                删除
              </button>
            </>
          ) : null}
        </div>
      </div>
    )
  }

  const renderList = (): JSX.Element => {
    const skills = view?.skills ?? []
    const builtinSkills = skills.filter((skill) => skill.source === 'builtin')
    const userSkills = skills.filter((skill) => skill.source === 'user')
    return (
      <div className="settings-inner vault-inner">
        <h2 className="vault-title">技能</h2>
        <p className="settings-lead">
          技能是带 <code>SKILL.md</code> 的指令包。上传后会复制到系统管理的目录；需要修改时点「打开目录」在外部编辑器里改，再回来刷新。
        </p>
        <p className="settings-hint">
          可见范围只会把技能名称、简介和路径写进对应 bot 的系统提示词，不构成文件访问隔离。技能正文会进入智能体上下文，请只导入可信来源。
        </p>

        <div className="vault-toolbar">
          <span className="vault-count">共 {skills.length} 个技能</span>
          <div className="skill-toolbar-actions">
            <button
              type="button"
              className="btn btn-ghost"
              data-skills-refresh
              disabled={busy || uploadBusy}
              onClick={() => void refresh()}
            >
              {busy ? '刷新中…' : '刷新技能'}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-skills-upload
              disabled={uploadBusy}
              onClick={() => void startUpload()}
            >
              {uploadBusy ? '导入中…' : '上传技能'}
            </button>
          </div>
        </div>

        {error ? (
          <p className="settings-error" role="status" data-skills-error>
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="settings-hint" role="status" data-skills-notice>
            {notice}
          </p>
        ) : null}
        {view && !view.builtinRootAvailable ? (
          <p className="settings-hint" data-skills-builtin-missing>
            内置技能目录不可用；这只影响内置技能的展示，用户技能不受影响。
          </p>
        ) : null}

        {loading ? <p className="settings-hint">正在读取技能…</p> : null}

        {!loading && skills.length === 0 ? (
          <div className="vault-empty" data-skills-empty>
            <h3>还没有技能</h3>
            <p className="settings-lead">
              上传一个根目录包含 <code>SKILL.md</code> 的文件夹即可开始。
            </p>
            <button
              type="button"
              className="btn btn-primary"
              data-skills-empty-upload
              disabled={uploadBusy}
              onClick={() => void startUpload()}
            >
              上传技能
            </button>
          </div>
        ) : null}

        {builtinSkills.length > 0 ? (
          <div className="skill-group" data-skill-group="builtin">
            <h3 className="skill-group-title">内置技能</h3>
            <div className="vault-list">{builtinSkills.map(renderSkillRow)}</div>
          </div>
        ) : null}

        {userSkills.length > 0 ? (
          <div className="skill-group" data-skill-group="user">
            <h3 className="skill-group-title">我的技能</h3>
            <div className="vault-list">{userSkills.map(renderSkillRow)}</div>
          </div>
        ) : null}
      </div>
    )
  }

  const renderDetail = (): JSX.Element => {
    if (!detail) return <></>
    const badge = statusBadge(detail)
    return (
      <div className="settings-inner vault-inner">
        <div className="skill-detail-head">
          <button type="button" className="btn btn-ghost" onClick={() => setDetail(null)}>
            返回列表
          </button>
          <div className="skill-detail-title">
            <h2 className="vault-title">{detail.name}</h2>
            <div className="vault-name-line">
              <span className={`vault-badge ${badge.className}`}>{badge.text}</span>
              <span className="vault-badge skill-source-badge">{sourceLabel(detail)}</span>
              {detail.visibleBotIds.length > 0 ? (
                <span className="vault-badge">{detail.visibleBotIds.length} 人可见</span>
              ) : null}
            </div>
          </div>
          <div className="vault-actions">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={!canEditVisibility(detail)}
              title={canEditVisibility(detail) ? undefined : '当前技能不可设为可见'}
              onClick={() => openVisibility(detail)}
            >
              可见范围
            </button>
            {detail.source === 'user' ? (
              <>
                <button
                  type="button"
                  className="btn btn-ghost"
                  data-skill-detail-open
                  onClick={() => void openDirectory(detail)}
                >
                  打开目录
                </button>
                <button
                  type="button"
                  className="btn btn-text-danger"
                  data-skill-detail-delete
                  onClick={() => {
                    setDeleteError(null)
                    setDeleteTarget(detail)
                  }}
                >
                  删除
                </button>
              </>
            ) : null}
          </div>
        </div>

        <p className="settings-lead">{detail.description || '（没有简介）'}</p>

        {detail.errors.length > 0 ? (
          <div className="skill-errors" data-skill-detail-errors>
            {detail.errors.map((message) => (
              <div key={message}>{message}</div>
            ))}
          </div>
        ) : null}
        {detail.manualOnly ? (
          <p className="settings-hint">
            该技能声明了 <code>disable-model-invocation</code>，按规范不会自动注入系统提示词。
          </p>
        ) : null}

        <div className="skill-detail-grid">
          <div className="skill-detail-main">
            <h3 className="skill-section-title">SKILL.md</h3>
            <div className="skill-preview" data-skill-preview>
              {detail.content ? (
                <MarkdownBody text={detail.content} />
              ) : (
                <p className="settings-hint">无法读取 SKILL.md 内容。</p>
              )}
            </div>
          </div>
          <aside className="skill-detail-side">
            <h3 className="skill-section-title">文件（{detail.files.length}）</h3>
            <ul className="skill-files" data-skill-files>
              {detail.files.map((file) => (
                <li key={file.path}>
                  <span className="skill-file-path">{file.path}</span>
                  <span className="skill-file-size">{formatBytes(file.bytes)}</span>
                </li>
              ))}
            </ul>
          </aside>
        </div>
      </div>
    )
  }

  return (
    <section className="settings-view" data-settings-view="skills">
      {detail ? renderDetail() : renderList()}

      {overwrite ? (
        <div className="compose-backdrop" data-settings-backdrop>
          <section
            className="compose-sheet confirm-sheet settings-confirm"
            role="dialog"
            aria-modal="true"
            data-skill-overwrite-confirm
          >
            <h2>覆盖同名技能「{overwrite.preview.name}」？</h2>
            <p className="lead">
              已有同名用户技能。覆盖后旧目录会移入 .trash，原有可见范围保留；受影响会话会重建。
            </p>
            {overwrite.preview.errors.length > 0 ? (
              <div className="skill-errors">
                {overwrite.preview.errors.map((message) => (
                  <div key={message}>{message}</div>
                ))}
              </div>
            ) : null}
            <div className="compose-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={uploadBusy}
                onClick={() => setOverwrite(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-skill-overwrite-ok
                disabled={uploadBusy}
                onClick={() => void doUpload(overwrite.sourceDir, true)}
              >
                覆盖
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {visibility ? (
        <div className="compose-backdrop" data-settings-backdrop>
          <section
            className="compose-sheet confirm-sheet settings-confirm skill-visibility-sheet"
            role="dialog"
            aria-modal="true"
            data-skill-visibility-modal
          >
            <h2>设置「{visibility.name}」的可见范围</h2>
            <p className="lead">
              勾选后，技能名称、简介和路径会出现在对应 bot 的系统提示词里。未勾选的 bot 不会自动看到它，但拿到路径后仍可读取。
            </p>
            {visibilityError ? (
              <p className="settings-error" role="status" data-skill-visibility-error>
                {visibilityError}
              </p>
            ) : null}
            {!canSetVisibility(visibility) ? (
              <p className="settings-hint" data-skill-visibility-locked>
                该技能当前不可自动加入系统提示词；你只能取消已有可见成员，不能新增。
              </p>
            ) : null}
            <div className="skill-visibility-groups">
              {groups.length === 0 ? (
                <p className="settings-hint">还没有可设为可见的成员。</p>
              ) : null}
              {groups.map((group) => {
                const allChecked =
                  group.bots.length > 0 &&
                  group.bots.every((bot) => visibleDraft.has(bot.id))
                return (
                  <div className="skill-visibility-group" key={group.key}>
                    <div className="skill-visibility-head">
                      <span>{group.label}</span>
                      <button
                        type="button"
                        className="btn btn-ghost"
                        data-skill-visibility-group={group.key}
                        disabled={!canSetVisibility(visibility) && !allChecked}
                        onClick={() => toggleGroup(group)}
                      >
                        {allChecked ? '取消本组' : '全选本组'}
                      </button>
                    </div>
                    <div className="skill-visibility-members">
                      {group.bots.map((bot) => (
                        <label className="check-row" key={bot.id}>
                          <input
                            type="checkbox"
                            data-skill-visibility-bot={bot.id}
                            checked={visibleDraft.has(bot.id)}
                            disabled={!canSetVisibility(visibility) && !visibleDraft.has(bot.id)}
                            onChange={() => toggleVisible(bot.id)}
                          />
                          <span>
                            {bot.isChief ? 'Chief · ' : ''}
                            {bot.name}
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>
            <div className="compose-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={visibilityBusy}
                onClick={() => setVisibility(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-skill-visibility-save
                disabled={visibilityBusy}
                onClick={() => void saveVisibility()}
              >
                {visibilityBusy ? '保存中…' : '保存可见范围'}
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {deleteTarget ? (
        <div className="compose-backdrop" data-settings-backdrop>
          <section
            className="compose-sheet confirm-sheet settings-confirm"
            role="dialog"
            aria-modal="true"
            data-skill-delete-confirm
          >
            <h2>删除「{deleteTarget.name}」？</h2>
            <p className="lead">
              技能目录会移入 .trash，当前可见范围会清除，受影响会话会重建。设置页不提供恢复入口，需要时请手动从 .trash 移回。
            </p>
            {deleteTarget.visibleBotIds.length > 0 ? (
              <p className="settings-hint">
                当前对 {deleteTarget.visibleBotIds.length} 个 bot 可见，删除后它们将不再在提示词里看到这个技能。
              </p>
            ) : null}
            {deleteError ? (
              <p className="settings-error" role="status" data-skill-delete-error>
                {deleteError}
              </p>
            ) : null}
            <div className="compose-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={deleteBusy}
                onClick={() => setDeleteTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-skill-delete-ok
                disabled={deleteBusy}
                onClick={() => void confirmDelete()}
              >
                {deleteBusy ? '删除中…' : '删除'}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </section>
  )
}
