import type { JSX } from 'react'
import type { OrganizationSnapshot } from '@shared/organization'
import type {
  ModelBlockInfo,
  ModelCatalogView,
  ModelSettingsOperation,
  ModelSettingsView
} from '@shared/model-settings'
import type { KeyDraft } from '../lib/model-settings'
import { SettingsPage } from './SettingsPage'

interface SettingsShellProps {
  openToken: number
  catalog: ModelCatalogView | null
  settings: ModelSettingsView | null
  snapshot: OrganizationSnapshot | null
  busy: boolean
  error: string | null
  keyDrafts: Record<string, KeyDraft>
  keyLeaveOpen: boolean
  onKeyDraftChange: (providerId: string, text: string | null) => void
  onApplyOperation: (operation: ModelSettingsOperation) => Promise<boolean>
  onCheckBlock: (
    kind: 'uncheck' | 'remove',
    providerId: string,
    modelId?: string
  ) => Promise<ModelBlockInfo | null>
  onCancelKeyLeave: () => void
  onRequestClose: () => void
}

export function SettingsShell({
  openToken,
  catalog,
  settings,
  snapshot,
  busy,
  error,
  keyDrafts,
  keyLeaveOpen,
  onKeyDraftChange,
  onApplyOperation,
  onCheckBlock,
  onCancelKeyLeave,
  onRequestClose
}: SettingsShellProps): JSX.Element {
  return (
    <div className="main settings-shell" data-settings-shell>
      <header className="settings-head">
        <div className="settings-head-row">
          <h1>设置</h1>
          <button
            type="button"
            className="settings-close"
            data-settings-close
            onClick={onRequestClose}
          >
            关闭设置
          </button>
        </div>
        <div className="sub" data-settings-subtitle>
          预选、默认模型和覆盖会立即生效。密钥需单独保存。
        </div>
      </header>
      <SettingsPage
        key={openToken}
        catalog={catalog}
        settings={settings}
        snapshot={snapshot}
        busy={busy}
        error={error}
        keyDrafts={keyDrafts}
        keyLeaveOpen={keyLeaveOpen}
        onKeyDraftChange={onKeyDraftChange}
        onApplyOperation={onApplyOperation}
        onCheckBlock={onCheckBlock}
        onCancelKeyLeave={onCancelKeyLeave}
        onRequestClose={onRequestClose}
      />
    </div>
  )
}

interface NoTeamsPanelProps {
  onAskMain: () => void
}

export function NoTeamsPanel({ onAskMain }: NoTeamsPanelProps): JSX.Element {
  return (
    <div className="main no-teams" data-no-teams>
      <header className="chat-head">
        <div>
          <h1>还没有团队</h1>
          <div className="sub">去和 Main bot 建立一个新团队</div>
        </div>
      </header>
      <div className="no-teams-body">
        <div className="no-teams-card">
          <h2>还没有团队</h2>
          <p>当前没有可切换的团队。和 Main bot 说一声，就可以建一个新团队，再把成员加进去。</p>
          <button className="btn btn-ghost" type="button" data-ask-main-team onClick={onAskMain}>
            请 Main bot 帮我建一个团队
          </button>
        </div>
      </div>
    </div>
  )
}

interface WorkspaceLoadingProps {
  snapshotError: string | null
  taskView: boolean
  onReload: () => void
}

export function WorkspaceLoading({
  snapshotError,
  taskView,
  onReload
}: WorkspaceLoadingProps): JSX.Element {
  return (
    <div className="main">
      <div className="workspace-loading">
        <h1>
          {snapshotError
            ? '团队数据加载失败'
            : taskView
              ? '任务会话不可用'
              : '正在读取 Raya 数据…'}
        </h1>
        <p>
          {snapshotError ??
            (taskView
              ? '该任务可能已不存在，或不是由你开启的任务会话。'
              : '正在连接后台运行时，加载团队、bot 与任务状态。')}
        </p>
        {snapshotError ? (
          <button className="btn btn-primary" type="button" onClick={onReload}>
            重新加载
          </button>
        ) : null}
      </div>
    </div>
  )
}

interface SettingsKeyLeaveConfirmProps {
  busy: boolean
  onCancel: () => void
  onDiscard: () => void
  onSave: () => void
}

export function SettingsKeyLeaveConfirm({
  busy,
  onCancel,
  onDiscard,
  onSave
}: SettingsKeyLeaveConfirmProps): JSX.Element {
  return (
    <div className="compose-backdrop" data-settings-backdrop>
      <section
        className="compose-sheet confirm-sheet settings-confirm"
        role="dialog"
        aria-modal="true"
        data-settings-key-unsaved
      >
        <h2>密钥有未保存的更改</h2>
        <p className="lead">
          要先保存密钥再离开，还是放弃这次填写？已填写的密钥不会出现在这条说明里。
        </p>
        <div className="compose-actions">
          <button
            type="button"
            className="btn btn-ghost"
            data-settings-key-leave-cancel
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            data-settings-key-leave-discard
            onClick={onDiscard}
          >
            不保存
          </button>
          <button
            type="button"
            className="btn btn-primary"
            data-settings-key-leave-save
            disabled={busy}
            onClick={onSave}
          >
            保存密钥
          </button>
        </div>
      </section>
    </div>
  )
}