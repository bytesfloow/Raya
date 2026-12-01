import { useCallback, type JSX } from 'react'
import {
  MAIN_CONVERSATION_ID,
  isChiefConversationId,
  isTaskConversationId,
  organizationIdFromConversation,
  taskIdFromConversation
} from '@shared/chat'
import { APP_DEV_CONVERSATION_ID } from '@shared/apps'
import type { OrganizationView, ProposalView } from '@shared/organization'
import {
  NoTeamsPanel,
  SettingsKeyLeaveConfirm,
  SettingsShell,
  WorkspaceLoading
} from './components/AppShellScreens'
import { AppToasts, type AppToastScope } from './components/AppToasts'
import { ArchiveView as ArchiveReading } from './components/ArchiveView'
import { ChatPanel } from './components/ChatPanel'
import { ConfirmDeleteModal } from './components/ConfirmDeleteModal'
import { ManagementModals } from './components/ManagementModals'
import { Sidebar } from './components/Sidebar'
import { TaskConversationModal } from './components/TaskConversationModal'
import { useArchive } from './hooks/useArchive'
import { useChatView } from './hooks/useChatView'
import { useProposals } from './hooks/useProposals'
import { useSettings } from './hooks/useSettings'
import { useSnapshot } from './hooks/useSnapshot'
import { useTasks } from './hooks/useTasks'
import { useTeamManagement } from './hooks/useTeamManagement'

export type { ActiveView, DraftDirectView } from './lib/organization-view'

export default function App(): JSX.Element {
  const { snapshot, setSnapshot, snapshotError, loadSnapshot } = useSnapshot()
  const archive = useArchive()
  const chat = useChatView({ snapshot, setSnapshot, closeArchive: archive.closeArchive })
  const proposals = useProposals({ setSnapshot })
  const team = useTeamManagement({ snapshot, setSnapshot })
  const tasks = useTasks({
    snapshot,
    setSnapshot,
    activeView: chat.activeView,
    activeOrganization: chat.activeOrganization,
    activeViewRef: chat.activeViewRef,
    setActiveView: chat.setActiveView,
    setActionError: chat.setActionError,
    openArchive: archive.openArchive,
    closeArchive: archive.closeArchive,
    setArchiveError: archive.setArchiveError,
    setArchiveNotice: archive.setArchiveNotice
  })
  const settings = useSettings({
    snapshot,
    activeViewRef: chat.activeViewRef,
    setActiveView: chat.setActiveView,
    closeArchive: archive.closeArchive,
    setActionError: chat.setActionError
  })

  const draftView = chat.draftView

  /** 全局待确认列表里这条提案的目标会话现在能不能打开（打不开也能就地确认 / 取消）。 */
  const canOpenProposal = (proposal: ProposalView): boolean => {
    const conversationId = proposal.conversationId
    if (conversationId === MAIN_CONVERSATION_ID || conversationId === APP_DEV_CONVERSATION_ID) {
      return true
    }
    if (isChiefConversationId(conversationId)) {
      const organizationId = organizationIdFromConversation(conversationId)
      return Boolean(
        snapshot?.organizations.some((org) => org.id === organizationId && !org.isSystem)
      )
    }
    if (isTaskConversationId(conversationId)) {
      const taskId = taskIdFromConversation(conversationId)
      return Boolean(snapshot?.tasks.some((task) => task.id === taskId && task.canOpen))
    }
    return false
  }

  const openProposal = (proposal: ProposalView): void => {
    const conversationId = proposal.conversationId
    if (conversationId === MAIN_CONVERSATION_ID) {
      chat.selectMain()
      return
    }
    if (conversationId === APP_DEV_CONVERSATION_ID) {
      chat.selectAppDev()
      return
    }
    if (isChiefConversationId(conversationId)) {
      const organizationId = organizationIdFromConversation(conversationId)
      if (organizationId) void chat.selectOrganization(organizationId)
      return
    }
    if (isTaskConversationId(conversationId)) {
      const taskId = taskIdFromConversation(conversationId)
      const task = snapshot?.tasks.find((item) => item.id === taskId)
      if (task) tasks.openTask(task)
    }
  }

  const handleDismissToast = useCallback(
    (scope: AppToastScope): void => {
      if (scope === 'taskConversation') tasks.setTaskConversationError(null)
      else if (scope === 'archiveError') archive.setArchiveError(null)
      else if (scope === 'archiveNotice') archive.setArchiveNotice(null)
      else if (scope === 'deleteNotice') tasks.setDeleteNotice(null)
      else {
        chat.setActionError(null)
        proposals.clearProposalErrors()
        tasks.setTaskError(null)
      }
    },
    [
      archive.setArchiveError,
      archive.setArchiveNotice,
      chat.setActionError,
      proposals.clearProposalErrors,
      tasks.setDeleteNotice,
      tasks.setTaskConversationError,
      tasks.setTaskError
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
        onSelectAppDev={chat.selectAppDev}
        onSelectOrganization={(organizationId) => void chat.selectOrganization(organizationId)}
        onSelectTask={tasks.openTask}
        onPickNewTaskBot={tasks.pickDirectBot}
        onArchiveTask={(task) => void tasks.archiveTask(task, false)}
        onDeleteTask={tasks.requestDelete}
        onMoveMember={(bot) => team.openMemberAction(bot, 'move')}
        onCopyMember={(bot) => team.openMemberAction(bot, 'copy')}
        onDeleteMember={(bot) => team.openMemberAction(bot, 'delete')}
        onCopyOrganization={(organization: OrganizationView) =>
          team.openOrganizationAction('copy_organization', organization)
        }
        onDeleteOrganization={(organization: OrganizationView) =>
          team.openOrganizationAction('delete_organization', organization)
        }
        proposalBusy={proposals.proposalBusy}
        proposalErrors={proposals.proposalErrors}
        canOpenProposal={canOpenProposal}
        onOpenProposal={openProposal}
        onConfirmProposal={(proposal) => void proposals.confirmProposal(proposal)}
        onRejectProposal={(proposal) => void proposals.rejectProposal(proposal)}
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
          onKeyDraftChange={settings.changeKeyDraft}
          onApplyOperation={settings.applyOperation}
          onCheckBlock={settings.checkBlock}
          onCancelKeyLeave={settings.cancelKeyLeave}
          onRequestClose={settings.closeSettings}
        />
      ) : chat.showNoTeams ? (
        <NoTeamsPanel onAskMain={chat.selectMainForNewTeam} />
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
          task={chat.activeTask}
          tasks={chat.visibleTasks}
          taskEvents={chat.taskEvents}
          proposals={chat.visibleProposals}
          proposalBusy={proposals.proposalBusy}
          proposalErrors={proposals.proposalErrors}
          onConfirmProposal={(proposal) => void proposals.confirmProposal(proposal)}
          onRejectProposal={(proposal) => void proposals.rejectProposal(proposal)}
          onArchiveTask={(item) => void tasks.archiveTask(item)}
          onDeleteTask={tasks.requestDelete}
          archiveLoadingId={archive.archiveLoading}
          onOpenTaskConversation={(taskId) => void tasks.openTaskConversation(taskId)}
          prefillDraft={draftView ? null : chat.mainPrefill}
          uncreated={
            draftView ? { onFirstSend: (text) => void tasks.sendDraft(draftView, text) } : null
          }
        />
      ) : (
        <WorkspaceLoading
          snapshotError={snapshotError}
          taskView={chat.activeView?.kind === 'task'}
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

      {tasks.pendingDeleteTask ? (
        <ConfirmDeleteModal
          task={tasks.pendingDeleteTask}
          busy={tasks.deleteBusy}
          error={tasks.deleteError}
          onCancel={tasks.cancelDelete}
          onConfirm={() => void tasks.confirmDelete()}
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
          onConfirm={(payload) => void team.confirmManagement(payload)}
        />
      ) : null}

      {tasks.taskConversation ? (
        <TaskConversationModal
          conversation={tasks.taskConversation}
          onClose={tasks.closeTaskConversation}
        />
      ) : null}

      <AppToasts
        taskConversationError={tasks.taskConversationError}
        archiveError={archive.archiveError}
        archiveNotice={archive.archiveNotice}
        deleteNotice={tasks.deleteNotice}
        actionError={chat.actionError}
        taskError={tasks.taskError}
        pendingDeleteTask={tasks.pendingDeleteTask !== null}
        onDismiss={handleDismissToast}
      />
    </div>
  )
}