import { useCallback, useState } from 'react'
import type { OrganizationSnapshot, ProposalView } from '@shared/organization'
import { humanizeIpcError } from '../lib/ipc-error'

interface ProposalsOptions {
  setSnapshot: (next: OrganizationSnapshot) => void
}

export interface ProposalsState {
  proposalBusy: boolean
  /** 按 proposalId 隔离的错误：新卡片不会带上上一张卡的错误。 */
  proposalErrors: Record<string, string>
  clearProposalErrors: () => void
  confirmProposal: (proposal: ProposalView) => Promise<void>
  rejectProposal: (proposal: ProposalView) => Promise<void>
}

/** 提案卡片的确认 / 拒绝，以及卡片上的忙碌与错误提示。 */
export function useProposals({ setSnapshot }: ProposalsOptions): ProposalsState {
  const [proposalBusy, setProposalBusy] = useState(false)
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

  const putError = useCallback((proposalId: string, message: string): void => {
    setProposalErrors((current) => ({ ...current, [proposalId]: message }))
  }, [])

  const confirmProposal = useCallback(
    async (proposal: ProposalView): Promise<void> => {
      setProposalBusy(true)
      dropError(proposal.id)
      try {
        const next = await window.raya.org.confirmProposal(proposal.id)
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
        setProposalBusy(false)
      }
    },
    [dropError, putError, setSnapshot]
  )

  const rejectProposal = useCallback(
    async (proposal: ProposalView): Promise<void> => {
      setProposalBusy(true)
      dropError(proposal.id)
      try {
        const next = await window.raya.org.rejectProposal(proposal.id)
        setSnapshot(next)
      } catch (error) {
        putError(proposal.id, humanizeIpcError(error))
      } finally {
        setProposalBusy(false)
      }
    },
    [dropError, putError, setSnapshot]
  )

  return {
    proposalBusy,
    proposalErrors,
    clearProposalErrors,
    confirmProposal,
    rejectProposal
  }
}