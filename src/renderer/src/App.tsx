import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { AppInfo, RuntimeHealth } from '@shared/ipc'
import type { OrganizationSnapshot, ProposalView } from '@shared/organization'
import { chiefConversationId } from '@shared/chat'
import { ChatPanel } from './components/ChatPanel'
import { Inspector } from './components/Inspector'
import { ProposalModal } from './components/ProposalModal'
import { Sidebar } from './components/Sidebar'

const INITIAL_HEALTH: RuntimeHealth = {
  status: 'starting',
  pid: null,
  latencyMs: null,
  lastCheckedAt: null,
  checkCount: 0,
  detail: '界面正在等待主进程上报后台状态',
  runtimeStartedAt: null
}

export type ActiveView =
  | { kind: 'main' }
  | { kind: 'chief'; organizationId: string }

function humanizeIpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
}

export default function App(): JSX.Element {
  const [health, setHealth] = useState<RuntimeHealth>(INITIAL_HEALTH)
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null)
  const [snapshot, setSnapshot] = useState<OrganizationSnapshot | null>(null)
  const [activeView, setActiveView] = useState<ActiveView | null>(null)
  const [snapshotError, setSnapshotError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [proposalBusy, setProposalBusy] = useState(false)
  const [proposalError, setProposalError] = useState<string | null>(null)
  const retryRef = useRef<number | null>(null)
  const activeViewRef = useRef<ActiveView | null>(null)

  activeViewRef.current = activeView

  const loadSnapshot = useCallback(async (): Promise<void> => {
    const api = window.raya
    if (!api?.org) {
      setSnapshotError('未检测到 preload 桥接，界面无法读取组织数据。')
      return
    }
    try {
      const next = await api.org.getSnapshot()
      setSnapshot(next)
      setSnapshotError(null)
    } catch (error) {
      const message = `读取组织数据失败：${humanizeIpcError(error)}`
      setSnapshotError(message)
      if (retryRef.current === null) {
        retryRef.current = window.setTimeout(() => {
          retryRef.current = null
          void loadSnapshot()
        }, 1_200)
      }
    }
  }, [])

  useEffect(() => {
    let active = true
    const api = window.raya

    if (!api) {
      setHealth({
        ...INITIAL_HEALTH,
        status: 'error',
        detail: '未检测到 preload 桥接，界面无法访问后台运行时'
      })
      setSnapshotError('未检测到 preload 桥接，界面无法读取组织数据。')
      return
    }

    void api.runtime
      .getHealth()
      .then((next) => {
        if (active) setHealth(next)
      })
      .catch((error: unknown) => {
        if (active) {
          setHealth({
            ...INITIAL_HEALTH,
            status: 'error',
            detail: `读取运行时状态失败：${humanizeIpcError(error)}`
          })
        }
      })

    void api.app
      .getInfo()
      .then((info) => {
        if (active) setAppInfo(info)
      })
      .catch(() => {
        // 应用信息只用于页脚展示，失败不影响主流程。
      })

    const unsubscribeHealth = api.runtime.onHealthChanged((next) => {
      if (active) setHealth(next)
    })
    const unsubscribeOrg = api.org.onSnapshot((next) => {
      if (!active) return
      setSnapshot(next)
      setSnapshotError(null)
    })

    void loadSnapshot()

    return () => {
      active = false
      unsubscribeHealth()
      unsubscribeOrg()
      if (retryRef.current !== null) {
        window.clearTimeout(retryRef.current)
        retryRef.current = null
      }
    }
  }, [loadSnapshot])

  // 运行时就绪后补拉一次快照，避免界面启动早于 runtime。
  useEffect(() => {
    if (health.status === 'ready' && !snapshot) {
      void loadSnapshot()
    }
  }, [health.status, snapshot, loadSnapshot])

  // 首次拿到组织数据时进入当前组织的 Chief；之后不强行改用户的选择。
  useEffect(() => {
    if (!snapshot) return
    const current = activeViewRef.current
    if (!current) {
      if (snapshot.currentOrganizationId) {
        setActiveView({ kind: 'chief', organizationId: snapshot.currentOrganizationId })
      } else {
        setActiveView({ kind: 'main' })
      }
      return
    }
    if (
      current.kind === 'chief' &&
      !snapshot.organizations.some((org) => org.id === current.organizationId)
    ) {
      if (snapshot.currentOrganizationId) {
        setActiveView({ kind: 'chief', organizationId: snapshot.currentOrganizationId })
      } else {
        setActiveView({ kind: 'main' })
      }
    }
  }, [snapshot])

  const handleCheckHealth = useCallback(async (): Promise<void> => {
    try {
      const next = await window.raya.runtime.checkHealth()
      setHealth(next)
    } catch (error) {
      setHealth((current) => ({
        ...current,
        status: 'error',
        detail: `健康检查调用失败：${humanizeIpcError(error)}`
      }))
    }
  }, [])

  const handleSelectMain = useCallback((): void => {
    setActionError(null)
    setActiveView({ kind: 'main' })
  }, [])

  const handleSelectOrganization = useCallback(async (organizationId: string): Promise<void> => {
    setActionError(null)
    setActiveView({ kind: 'chief', organizationId })
    try {
      const next = await window.raya.org.setCurrentOrganization(organizationId)
      setSnapshot(next)
    } catch (error) {
      setActionError(`切换组织失败：${humanizeIpcError(error)}`)
    }
  }, [])

  const handleConfirmProposal = useCallback(async (proposal: ProposalView): Promise<void> => {
    setProposalBusy(true)
    setProposalError(null)
    try {
      const next = await window.raya.org.confirmProposal(proposal.id)
      setSnapshot(next)
    } catch (error) {
      setProposalError(humanizeIpcError(error))
      try {
        const next = await window.raya.org.getSnapshot()
        setSnapshot(next)
      } catch {
        // 保持当前快照，错误已经在面板中展示。
      }
    } finally {
      setProposalBusy(false)
    }
  }, [])

  const handleRejectProposal = useCallback(async (proposal: ProposalView): Promise<void> => {
    setProposalBusy(true)
    setProposalError(null)
    try {
      const next = await window.raya.org.rejectProposal(proposal.id)
      setSnapshot(next)
    } catch (error) {
      setProposalError(humanizeIpcError(error))
    } finally {
      setProposalBusy(false)
    }
  }, [])

  const pendingProposal = snapshot?.pendingProposals[0] ?? null
  const currentOrganization = useMemo(() => {
    if (!snapshot?.currentOrganizationId) return null
    return (
      snapshot.organizations.find((org) => org.id === snapshot.currentOrganizationId) ?? null
    )
  }, [snapshot])

  const activeOrganization = useMemo(() => {
    if (!snapshot || activeView?.kind !== 'chief') return currentOrganization
    return (
      snapshot.organizations.find((org) => org.id === activeView.organizationId) ?? null
    )
  }, [snapshot, activeView, currentOrganization])

  const activeChief = activeOrganization?.bots.find((bot) => bot.isChief) ?? null
  const conversationId =
    activeView?.kind === 'main'
      ? 'main'
      : activeView?.kind === 'chief'
        ? chiefConversationId(activeView.organizationId)
        : null

  const showWorkspace =
    snapshot &&
    activeView &&
    conversationId &&
    (activeView.kind === 'main' || (activeOrganization && activeChief))

  return (
    <div className="app-shell">
      <Sidebar
        snapshot={snapshot}
        activeView={activeView}
        onSelectMain={handleSelectMain}
        onSelectOrganization={(organizationId) => void handleSelectOrganization(organizationId)}
        pendingCount={snapshot?.pendingProposals.length ?? 0}
        version={appInfo?.version ?? '0.1.0'}
      />

      {showWorkspace ? (
        <ChatPanel
          key={conversationId}
          conversationId={conversationId}
          kind={activeView.kind}
          subjectName={activeView.kind === 'main' ? snapshot.mainBot.name : activeChief!.name}
          subjectTitle={
            activeView.kind === 'main' ? snapshot.mainBot.title : activeChief!.title
          }
          subjectInitials={
            activeView.kind === 'main' ? snapshot.mainBot.initials : activeChief!.initials
          }
          organizationId={
            activeView.kind === 'chief' ? activeView.organizationId : null
          }
          organizationName={
            activeView.kind === 'chief' ? (activeOrganization?.name ?? '未知组织') : null
          }
          pendingProposalCount={snapshot.pendingProposals.length}
          health={health}
        />
      ) : (
        <main className="workspace" data-chat-phase="idle">
          <div className="workspace-loading">
            <div className="chief-orb" aria-hidden="true">
              R
            </div>
            <h1>{snapshotError ? '组织数据加载失败' : '正在读取 Raya 数据…'}</h1>
            <p>
              {snapshotError ??
                '正在连接后台运行时，加载组织、bot 与 Main bot 会话状态。'}
            </p>
            {snapshotError ? (
              <button className="check-button" type="button" onClick={() => void loadSnapshot()}>
                重新加载
              </button>
            ) : null}
          </div>
        </main>
      )}

      <Inspector
        health={health}
        appInfo={appInfo}
        snapshot={snapshot}
        onCheckHealth={handleCheckHealth}
      />

      {snapshot && pendingProposal ? (
        <ProposalModal
          proposal={pendingProposal}
          pendingCount={snapshot.pendingProposals.length}
          busy={proposalBusy}
          error={proposalError ?? actionError}
          onConfirm={() => void handleConfirmProposal(pendingProposal)}
          onReject={() => void handleRejectProposal(pendingProposal)}
        />
      ) : null}

      {(actionError || proposalError) && !pendingProposal ? (
        <div className="app-toast is-error" role="status">
          {proposalError ?? actionError}
          <button
            type="button"
            onClick={() => {
              setActionError(null)
              setProposalError(null)
            }}
          >
            关闭
          </button>
        </div>
      ) : null}
    </div>
  )
}
