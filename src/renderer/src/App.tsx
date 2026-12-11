import { useCallback, type JSX } from 'react'
import type { OrganizationView, SessionView } from '@shared/organization'
import {
  SettingsKeyLeaveConfirm,
  SettingsShell,
  WorkspaceLoading
} from './components/AppShellScreens'
import { AppToasts, type AppToastScope } from './components/AppToasts'
import { ArchiveView as ArchiveReading } from './components/ArchiveView'
import { ChatPanel } from './components/ChatPanel'
import { ManagementModals } from './components/ManagementModals'
import { Sidebar } from './components/Sidebar'
import { SessionConversationModal } from './components/SessionConversationModal'
import { useArchive } from './hooks/useArchive'
import { useChatView } from './hooks/useChatView'
import { useGeneralSettings } from './hooks/useGeneralSettings'
import { usePendingVaultRequests } from './hooks/usePendingVaultRequests'
import { useSettings } from './hooks/useSettings'
import { useSnapshot } from './hooks/useSnapshot'
import { useSessions } from './hooks/useSessions'
import { useTeamManagement } from './hooks/useTeamManagement'

export type { ActiveView } from './lib/organization-view'

export default function App(): JSX.Element {
  const { snapshot, setSnapshot, snapshotError, loadSnapshot } = useSnapshot()
  const archive = useArchive()
  const chat = useChatView({ snapshot, setSnapshot, closeArchive: archive.closeArchive })
  const team = useTeamManagement({ snapshot, setSnapshot })
  const sessions = useSessions({
    activeView: chat.activeView,
    setSnapshot
  })
  const settings = useSettings({
    snapshot,
    activeViewRef: chat.activeViewRef,
    setActiveView: chat.setActiveView,
    closeArchive: archive.closeArchive,
    setActionError: chat.setActionError
  })
  const general = useGeneralSettings()
  const pendingVaultConversations = usePendingVaultRequests()

  const handleDismissToast = useCallback(
    (scope: AppToastScope): void => {
      if (scope === 'sessionConversation') sessions.setSessionConversationError(null)
      else if (scope === 'archiveError') archive.setArchiveError(null)
      else if (scope === 'archiveNotice') archive.setArchiveNotice(null)
      else chat.setActionError(null)
    },
    [
      archive.setArchiveError,
      archive.setArchiveNotice,
      chat.setActionError,
      sessions.setSessionConversationError
    ]
  )

  return (
    <div
      className="app-shell"
      data-session-conversation-loading={
        sessions.sessionConversationLoading ? 'true' : 'false'
      }
    >
      <Sidebar
        snapshot={snapshot}
        activeView={chat.activeView}
        pendingVaultConversations={pendingVaultConversations}
        onSelectMain={chat.selectMain}
        onSelectOrganization={(organizationId) => void chat.selectOrganization(organizationId)}
        onMoveMember={(bot) => team.openMemberAction(bot, 'move')}
        onCopyMember={(bot) => team.openMemberAction(bot, 'copy')}
        onDeleteMember={(bot) => team.openMemberAction(bot, 'delete')}
        onCopyOrganization={(organization: OrganizationView) =>
          team.openOrganizationAction('copy_organization', organization)
        }
        onDeleteOrganization={(organization: OrganizationView) =>
          team.openOrganizationAction('delete_organization', organization)
        }
        onOpenSession={(session: SessionView) =>
          void sessions.openSessionConversation(session.organizationId, session.id)
        }
        onCloseSession={(session: SessionView) =>
          void sessions.closeSession(session.organizationId, session.id)
        }
        closingSessionId={sessions.closingSessionId}
        onOpenArchive={(session: SessionView) => {
          if (!session.archiveId) return
          void archive.openArchive(session.archiveId, '会话归档')
        }}
        settingsOpen={settings.settingsOpen}
        onOpenSettings={settings.openSettings}
      />

      {settings.settingsOpen ? (
        <SettingsShell
          openToken={settings.settingsOpenToken}
          catalog={settings.settingsCatalog}
          settings={settings.settingsSettings}
          snapshot={snapshot}
          busy={settings.settingsBusy}
          error={settings.settingsError}
          keyDrafts={settings.keyDrafts}
          keyLeaveOpen={settings.keyLeaveOpen}
          general={general.general}
          generalBusy={general.busy}
          generalError={general.error}
          onSetDebugMode={general.setDebugMode}
          onSetWorkingDirectory={general.setWorkingDirectory}
          onKeyDraftChange={settings.changeKeyDraft}
          onApplyOperation={settings.applyOperation}
          onCheckBlock={settings.checkBlock}
          onCancelKeyLeave={settings.cancelKeyLeave}
          onRequestClose={settings.closeSettings}
        />
      ) : archive.archiveDetail ? (
        <div className="main">
          <ArchiveReading
            detail={archive.archiveDetail}
            kicker={archive.archiveKicker}
            onBack={archive.closeArchive}
          />
        </div>
      ) : chat.showWorkspace && chat.subject ? (
        <ChatPanel
          key={chat.conversationId}
          conversationId={chat.conversationId!}
          kind={chat.chatKind}
          subjectName={chat.subject.name}
          subjectTitle={chat.subject.title}
          subjectInitials={chat.subject.initials}
          organizationId={chat.subject.organizationId}
          organizationName={chat.subject.organizationName}
          sessions={chat.visibleSessions}
          sessionEvents={chat.sessionEvents}
          onOpenSessionConversation={(sessionId) => {
            const organizationId = chat.subject?.organizationId
            if (!organizationId) return
            void sessions.openSessionConversation(organizationId, sessionId)
          }}
          debugMode={general.debugMode}
          prefillDraft={chat.mainPrefill}
          onPrefillConsumed={chat.clearMainPrefill}
        />
      ) : (
        <WorkspaceLoading
          snapshotError={snapshotError}
          onReload={() => void loadSnapshot()}
        />
      )}

      {settings.keyLeaveOpen && settings.settingsOpen ? (
        <SettingsKeyLeaveConfirm
          busy={settings.settingsBusy}
          onCancel={settings.cancelKeyLeave}
          onDiscard={settings.leaveDiscard}
          onSave={() => void settings.leaveSave()}
        />
      ) : null}

      {team.management && snapshot ? (
        <ManagementModals
          request={team.management}
          organizations={snapshot.organizations}
          sessions={snapshot.sessions}
          busy={team.managementBusy}
          error={team.managementError}
          onCancel={team.cancelManagement}
          onApply={(action) => void team.applyManagement(action)}
        />
      ) : null}

      {sessions.sessionConversation ? (
        <SessionConversationModal
          conversation={sessions.sessionConversation}
          debugMode={general.debugMode}
          onClose={sessions.closeSessionConversation}
        />
      ) : null}

      <AppToasts
        sessionConversationError={sessions.sessionConversationError}
        archiveError={archive.archiveError}
        archiveNotice={archive.archiveNotice}
        actionError={chat.actionError}
        onDismiss={handleDismissToast}
      />
    </div>
  )
}
