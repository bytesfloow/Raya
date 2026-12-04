import { useCallback, type JSX } from 'react'
import type { OrganizationView } from '@shared/organization'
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
import { TaskConversationModal } from './components/TaskConversationModal'
import { useArchive } from './hooks/useArchive'
import { useChatView } from './hooks/useChatView'
import { useGeneralSettings } from './hooks/useGeneralSettings'
import { useProposals } from './hooks/useProposals'
import { useSettings } from './hooks/useSettings'
import { useSnapshot } from './hooks/useSnapshot'
import { useTasks } from './hooks/useTasks'
import { useTeamManagement } from './hooks/useTeamManagement'

export type { ActiveView } from './lib/organization-view'

export default function App(): JSX.Element {
  const { snapshot, setSnapshot, snapshotError, loadSnapshot } = useSnapshot()
  const archive = useArchive()
  const chat = useChatView({ snapshot, setSnapshot, closeArchive: archive.closeArchive })
  const proposals = useProposals({ setSnapshot })
  const team = useTeamManagement({ snapshot, setSnapshot })
  const tasks = useTasks({
    activeView: chat.activeView,
    activeOrganization: chat.activeOrganization
  })
  const settings = useSettings({
    snapshot,
    activeViewRef: chat.activeViewRef,
    setActiveView: chat.setActiveView,
    closeArchive: archive.closeArchive,
    setActionError: chat.setActionError
  })
  const general = useGeneralSettings()

  const handleDismissToast = useCallback(
    (scope: AppToastScope): void => {
      if (scope === 'taskConversation') tasks.setTaskConversationError(null)
      else if (scope === 'archiveError') archive.setArchiveError(null)
      else if (scope === 'archiveNotice') archive.setArchiveNotice(null)
      else chat.setActionError(null)
    },
    [
      archive.setArchiveError,
      archive.setArchiveNotice,
      chat.setActionError,
      tasks.setTaskConversationError
    ]
  )

  return (
    <div
      className="app-shell"
      data-task-conversation-loading={tasks.taskConversationLoading ? 'true' : 'false'}
    >
      <Sidebar
        snapshot={snapshot}
        activeView={chat.activeView}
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
          chiefBotId={chat.subject.chiefBotId}
          tasks={chat.visibleTasks}
          taskEvents={chat.taskEvents}
          proposals={chat.visibleProposals}
          proposalBusy={proposals.proposalBusy}
          proposalErrors={proposals.proposalErrors}
          onConfirmProposal={(proposal, confirmText) =>
            void proposals.confirmProposal(proposal, confirmText)
          }
          onRejectProposal={(proposal) => void proposals.rejectProposal(proposal)}
          onOpenTaskConversation={(taskId) => void tasks.openTaskConversation(taskId)}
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
          tasks={snapshot.tasks}
          busy={team.managementBusy}
          error={team.managementError}
          onCancel={team.cancelManagement}
          onConfirm={(payload, confirmText) => void team.confirmManagement(payload, confirmText)}
        />
      ) : null}

      {tasks.taskConversation ? (
        <TaskConversationModal
          conversation={tasks.taskConversation}
          debugMode={general.debugMode}
          onClose={tasks.closeTaskConversation}
        />
      ) : null}

      <AppToasts
        taskConversationError={tasks.taskConversationError}
        archiveError={archive.archiveError}
        archiveNotice={archive.archiveNotice}
        actionError={chat.actionError}
        onDismiss={handleDismissToast}
      />
    </div>
  )
}
