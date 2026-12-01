import { useCallback, useState } from 'react'
import type { OrganizationSnapshot, ProposalView } from '@shared/organization'
import { humanizeIpcError } from '../lib/ipc-error'

interface ProposalsOptions {
  setSnapshot: (next: OrganizationSnapshot) => void
}

export interface ProposalsState {
  proposalBusy: boolean
  proposalError: string | null
  setProposalError: (message: string | null) => void
  confirmProposal: (proposal: ProposalView) => Promise<void>
  rejectProposal: (proposal: ProposalView) => Promise<void>
}

/** 提案卡片的确认 / 拒绝，以及卡片上的忙碌与错误提示。 */
export function useProposals({ setSnapshot }: ProposalsOptions): ProposalsState {
  const [proposalBusy, setProposalBusy] = useState(false)
  const [proposalError, setProposalError] = useState<string | null>(null)

  const confirmProposal = useCallback(
    async (proposal: ProposalView): Promise<void> => {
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
          // 保持当前快照，错误已经在卡片中展示。
        }
      } finally {
        setProposalBusy(false)
      }
    },
    [setSnapshot]
  )

  const rejectProposal = useCallback(
    async (proposal: ProposalView): Promise<void> => {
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
    },
    [setSnapshot]
  )

  return { proposalBusy, proposalError, setProposalError, confirmProposal, rejectProposal }
}