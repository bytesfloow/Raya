import { useCallback, useState } from 'react'
import type { OrganizationSnapshot, ProposalView } from '@shared/organization'
import { humanizeIpcError } from '../lib/ipc-error'

interface ProposalsOptions {
  setSnapshot: (next: OrganizationSnapshot) => void
}

export interface ProposalsState {
  /** 按 proposalId 隔离：只禁用被点的那张卡，不联动其他卡。 */
  proposalBusy: Record<string, boolean>
  /** 按 proposalId 隔离的错误：新卡片不会带上上一张卡的错误。 */
  proposalErrors: Record<string, string>
  clearProposalErrors: () => void
  confirmProposal: (proposal: ProposalView, confirmText?: string) => Promise<void>
  rejectProposal: (proposal: ProposalView) => Promise<void>
}

/** 提案卡片的确认 / 拒绝，以及卡片上的忙碌与错误提示。 */
export function useProposals({ setSnapshot }: ProposalsOptions): ProposalsState {
  const [proposalBusy, setProposalBusy] = useState<Record<string, boolean>>({})
  const [proposalErrors, setProposalErrors] = useState<Record<string, string>>({})

  const clearProposalErrors = useCallback((): void => {
    setProposalErrors({})
  }, [])

  const dropError = useCallback((proposalId: string): void => {
    setProposalErrors((current) => {
      if (!(proposalId in current)) return current
      const next = { ...current }
      delete next[proposalId]
      return next
    })
  }, [])

  const setBusy = useCallback((proposalId: string, value: boolean): void => {
    setProposalBusy((current) => {
      if (value) return { ...current, [proposalId]: true }
      if (!(proposalId in current)) return current
      const next = { ...current }
      delete next[proposalId]
      return next
    })
  }, [])

  const putError = useCallback((proposalId: string, message: string): void => {
    setProposalErrors((current) => ({ ...current, [proposalId]: message }))
  }, [])

  const confirmProposal = useCallback(
    async (proposal: ProposalView, confirmText?: string): Promise<void> => {
      setBusy(proposal.id, true)
      dropError(proposal.id)
      try {
        const next = await window.raya.org.confirmProposal(proposal.id, confirmText)
        setSnapshot(next)
      } catch (error) {
        putError(proposal.id, humanizeIpcError(error))
        try {
          const next = await window.raya.org.getSnapshot()
          setSnapshot(next)
        } catch {
          // 保持当前快照，错误已经在卡片中展示。
        }
      } finally {
        setBusy(proposal.id, false)
      }
    },
    [dropError, putError, setBusy, setSnapshot]
  )

  const rejectProposal = useCallback(
    async (proposal: ProposalView): Promise<void> => {
      setBusy(proposal.id, true)
      dropError(proposal.id)
      try {
        const next = await window.raya.org.rejectProposal(proposal.id)
        setSnapshot(next)
      } catch (error) {
        putError(proposal.id, humanizeIpcError(error))
      } finally {
        setBusy(proposal.id, false)
      }
    },
    [dropError, putError, setBusy, setSnapshot]
  )

  return {
    proposalBusy,
    proposalErrors,
    clearProposalErrors,
    confirmProposal,
    rejectProposal
  }
}