import { useEffect, useMemo, useState, type JSX } from 'react'
import type {
  BotRecord,
  OrganizationView,
  ProposalPayload,
  TaskView
} from '@shared/organization'

export type UnarchivedBreakdown = {
  total: number
  working: number
  reported: number
  failed: number
}

export type ManagementRequest =
  | { kind: 'move_member'; bot: BotRecord }
  | { kind: 'copy_member'; bot: BotRecord }
  | { kind: 'delete_member'; bot: BotRecord }
  | {
      kind: 'blocked'
      bot: BotRecord
      action: '移动' | '删除'
      unarchived: UnarchivedBreakdown
    }
  | { kind: 'copy_organization'; organization: OrganizationView }
  | { kind: 'delete_organization'; organization: OrganizationView }

interface ManagementModalsProps {
  request: ManagementRequest
  organizations: OrganizationView[]
  tasks: TaskView[]
  busy: boolean
  error: string | null
  onCancel: () => void
  onConfirm: (payload: ProposalPayload, confirmText?: string) => void
}

function unarchivedDetail(breakdown: UnarchivedBreakdown): string {
  const parts: string[] = []
  if (breakdown.working) parts.push(`${breakdown.working} 项进行中`)
  if (breakdown.reported) parts.push(`${breakdown.reported} 项已汇报未归档`)
  if (breakdown.failed) parts.push(`${breakdown.failed} 项失败未归档`)
  return parts.length > 0 ? `（${parts.join('，')}）` : ''
}

/** 成员 / 团队管理的纸面确认框。所有操作最终都通过 ProposalService 生效。 */
export function ManagementModals({
  request,
  organizations,
  tasks,
  busy,
  error,
  onCancel,
  onConfirm
}: ManagementModalsProps): JSX.Element {
  const isMemberRequest =
    request.kind === 'move_member' ||
    request.kind === 'copy_member' ||
    request.kind === 'delete_member'
  const bot = isMemberRequest ? request.bot : null
  const currentOrgId = bot?.organizationId ?? null

  const candidates = useMemo(
    // 成员只能去业务团队：系统团队编制固定，只通过「系统」入口服务用户。
    () => organizations.filter((org) => !org.isSystem && org.id !== currentOrgId),
    [organizations, currentOrgId]
  )
  const [targetOrgId, setTargetOrgId] = useState('')
  const [newName, setNewName] = useState('')
  // 删除团队不可恢复：要求原样输入团队名才放开「删除」。
  const [phrase, setPhrase] = useState('')

  // 只在打开新弹窗时预填一次。快照刷新会让 candidates 每次都是新数组引用，
  // 若跟着它重置，用户正在输入的名称会被持续覆盖。
  useEffect(() => {
    if (request.kind === 'move_member' || request.kind === 'copy_member') {
      setTargetOrgId(candidates[0]?.id ?? '')
    }
    if (request.kind === 'copy_member') setNewName(`${request.bot.name}（副本）`)
    if (request.kind === 'copy_organization') {
      setNewName(`${request.organization.name}（副本）`)
    }
    setPhrase('')
  }, [request])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onCancel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [busy, onCancel])

  const confirm = (): void => {
    if (busy) return
    if (request.kind === 'move_member') {
      if (!targetOrgId) return
      onConfirm({
        kind: 'move_member',
        input: { botId: request.bot.id, toOrganizationId: targetOrgId }
      })
      return
    }
    if (request.kind === 'copy_member') {
      if (!targetOrgId || !newName.trim()) return
      onConfirm({
        kind: 'copy_member',
        input: {
          botId: request.bot.id,
          toOrganizationId: targetOrgId,
          name: newName.trim()
        }
      })
      return
    }
    if (request.kind === 'delete_member') {
      onConfirm({ kind: 'delete_member', input: { botId: request.bot.id } })
      return
    }
    if (request.kind === 'copy_organization') {
      if (!newName.trim()) return
      onConfirm({
        kind: 'copy_organization',
        input: { organizationId: request.organization.id, name: newName.trim() }
      })
      return
    }
    if (request.kind === 'delete_organization') {
      onConfirm(
        {
          kind: 'delete_organization',
          input: { organizationId: request.organization.id }
        },
        phrase
      )
    }
  }

  const targetOrg = candidates.find((org) => org.id === targetOrgId) ?? null
  // 同名冲突只看「用户这次输入的新名称」在目标团队里是否已存在，不看来源成员名。
  const typedName = newName.trim()
  const conflictingName =
    request.kind === 'copy_member' &&
    typedName.length > 0 &&
    Boolean(targetOrg?.bots.some((item) => item.name === typedName))
      ? typedName
      : null

  const orgTasks = (orgId: string): TaskView[] =>
    tasks.filter((task) => task.organizationId === orgId)
  const deleteOrgTasks =
    request.kind === 'delete_organization' ? orgTasks(request.organization.id) : []
  const memberNames =
    request.kind === 'delete_organization'
      ? request.organization.bots.map((bot) => bot.name).join('、')
      : ''

  // 复制成员 / 复制团队都必须填名称：空名时主按钮置灰并给出可读提示，不再静默无反应。
  const nameRequired =
    request.kind === 'copy_member' || request.kind === 'copy_organization'
  const nameMissing = nameRequired && typedName.length === 0

  // 移动 / 复制成员必须有一个目标团队：只剩一个团队时 candidates 为空，
  // 此时 select 置灰、主按钮置灰，并明说「先建一个团队」，不再点了没反应。
  const targetRequired = request.kind === 'move_member' || request.kind === 'copy_member'
  const targetMissing = targetRequired && candidates.length === 0

  const blocked = request.kind === 'blocked'
  const danger =
    request.kind === 'delete_member' || request.kind === 'delete_organization'
  const deleteOrgUnarchived =
    request.kind === 'delete_organization'
      ? deleteOrgTasks.filter((task) => task.status !== 'archived').length
      : 0
  const phraseMissing =
    request.kind === 'delete_organization' &&
    phrase.trim() !== request.organization.name
  const confirmLabel =
    request.kind === 'move_member'
      ? '移动'
      : request.kind === 'copy_member' || request.kind === 'copy_organization'
        ? '复制'
        : '删除'

  return (
    <div
      className="compose-backdrop"
      data-mgmt-backdrop
      // 点遮罩空白处等于「取消」；点弹窗内部（事件目标是 section 及其子节点）不关闭。
      onClick={(event) => {
        if (event.target !== event.currentTarget) return
        if (busy) return
        onCancel()
      }}
    >
      <section
        className="compose-sheet confirm-sheet mgmt-sheet"
        role="dialog"
        aria-modal="true"
        data-mgmt-modal
        data-mgmt-kind={request.kind}
      >
        {request.kind === 'move_member' ? (
          <>
            <h2>将「{request.bot.name}」移到其他团队？</h2>
            <p className="lead">历史归档留在原团队，目标团队只会多一名成员。</p>
            <label className="compose-field">
              <span>目标团队</span>
              <select
                data-mgmt-target
                value={targetOrgId}
                disabled={targetMissing}
                onChange={(event) => setTargetOrgId(event.target.value)}
              >
                {candidates.length === 0 ? (
                  <option value="">还没有其他团队</option>
                ) : (
                  candidates.map((org) => (
                    <option key={org.id} value={org.id}>
                      {org.name}
                    </option>
                  ))
                )}
              </select>
            </label>
            {targetMissing ? (
              <p className="mgmt-warning" data-mgmt-no-target>
                还没有其他团队，先建一个团队再移动成员。
              </p>
            ) : null}
          </>
        ) : null}

        {request.kind === 'copy_member' ? (
          <>
            <h2>将「{request.bot.name}」复制到其他团队？</h2>
            <p className="lead">会在目标团队生成一名新成员，不带走任务。</p>
            <label className="compose-field">
              <span>目标团队</span>
              <select
                data-mgmt-target
                value={targetOrgId}
                disabled={targetMissing}
                onChange={(event) => setTargetOrgId(event.target.value)}
              >
                {candidates.length === 0 ? (
                  <option value="">还没有其他团队</option>
                ) : (
                  candidates.map((org) => (
                    <option key={org.id} value={org.id}>
                      {org.name}
                    </option>
                  ))
                )}
              </select>
            </label>
            {targetMissing ? (
              <p className="mgmt-warning" data-mgmt-no-target>
                还没有其他团队，先建一个团队再复制成员。
              </p>
            ) : null}
            {conflictingName ? (
              <p className="mgmt-warning" data-mgmt-duplicate>
                「{targetOrg?.name}」里已有同名成员「{conflictingName}」，可以改名后再复制。
              </p>
            ) : null}
            <label className="compose-field">
              <span>新成员名称</span>
              <input
                data-mgmt-name
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
              />
            </label>
          </>
        ) : null}

        {request.kind === 'delete_member' ? (
          <>
            <h2>删除成员「{request.bot.name}」？</h2>
            <p className="lead">删除后无法恢复。历史归档会保留，名册里不再出现该成员。</p>
          </>
        ) : null}

        {blocked ? (
          <>
            <h2>
              现在不能{request.action}「{request.bot.name}」
            </h2>
            <p className="lead" data-mgmt-blocked-reason>
              还有 {request.unarchived.total} 项未归档任务
              {unarchivedDetail(request.unarchived)}。请先处理或归档这些任务，再
              {request.action}这位成员。
            </p>
          </>
        ) : null}

        {request.kind === 'copy_organization' ? (
          <>
            <h2>复制「{request.organization.name}」？</h2>
            <p className="lead">
              会新建一个团队，并把 Chief 和全部成员复制成一套新班子。对话、任务和工作区不会带走。
            </p>
            <label className="compose-field">
              <span>新团队名称</span>
              <input
                data-mgmt-name
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
              />
            </label>
          </>
        ) : null}

        {request.kind === 'delete_organization' ? (
          <>
            <h2>删除「{request.organization.name}」？</h2>
            <p className="lead">删除后无法恢复。将去掉：</p>
            <ul className="mgmt-list" data-mgmt-delete-list>
              <li>成员：{memberNames}</li>
              <li>{deleteOrgTasks.length} 项任务、归档和磁盘上的工作区文件</li>
            </ul>
            {deleteOrgUnarchived > 0 ? (
              <p className="mgmt-warning" data-mgmt-unarchived>
                其中还有 {deleteOrgUnarchived} 项未归档任务会被一并删除。
              </p>
            ) : null}
            <p className="mgmt-note">若还想留下某个成员，请先移动或复制出去。</p>
            <label className="compose-field">
              <span>请原样输入「{request.organization.name}」后再删除</span>
              <input
                data-mgmt-phrase
                value={phrase}
                placeholder={request.organization.name}
                disabled={busy}
                onChange={(event) => setPhrase(event.target.value)}
              />
            </label>
          </>
        ) : null}

        {nameMissing ? (
          <p className="mgmt-warning" data-mgmt-name-empty>
            名称不能为空，填写后才能{confirmLabel}。
          </p>
        ) : null}
        {error ? <div className="compose-error" data-mgmt-error>{error}</div> : null}
        <div className="compose-actions">
          {blocked ? (
            <button
              className="btn btn-primary"
              type="button"
              data-mgmt-know
              onClick={onCancel}
            >
              知道了
            </button>
          ) : (
            <>
              <button
                className="btn btn-ghost"
                type="button"
                data-mgmt-cancel
                onClick={onCancel}
                disabled={busy}
              >
                取消
              </button>
              <button
                className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
                type="button"
                data-mgmt-confirm
                onClick={confirm}
                disabled={busy || nameMissing || targetMissing || phraseMissing}
              >
                {busy ? '处理中…' : confirmLabel}
              </button>
            </>
          )}
        </div>
      </section>
    </div>
  )
}
