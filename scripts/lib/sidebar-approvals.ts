/**
 * 侧栏「没有任何审批入口」的静态守卫，给提案相关 verify 脚本共用。
 *
 * 用户明确要求：审批卡只出现在发起它的会话窗口里，左侧边栏不得出现
 * 「待确认变更 N / 去处理」这类全局索引入口，也不要再挂待确认计数红点。
 * 卡片本身的可见性由 ChatPanel 按 conversationId 过滤（proposalsForConversation）。
 *
 * 只读源码文本，不启动界面；真正的 DOM 断言由真实界面验收补充。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const RENDERER_DIR = join(process.cwd(), 'src', 'renderer', 'src')

/** 侧栏源码 / 样式里一旦出现这些标记，就说明审批入口又长回来了。 */
const FORBIDDEN_MARKERS = [
  '待确认变更',
  '待确认的变更',
  '去处理',
  'pending-panel',
  'pending-dot',
  'pending-count',
  'pendingProposals',
  'PendingProposalsPanel',
  'ProposalView',
  'proposalBusy',
  'proposalErrors',
  'canOpenProposal',
  'openProposal',
  'onConfirmProposal',
  'onRejectProposal'
]

export interface SidebarApprovalScan {
  ok: boolean
  /** 实际扫过的文件，失败时用来定位。 */
  scanned: string[]
  /** 命中的禁用标记；空数组表示侧栏干净。 */
  found: string[]
  /** App.tsx 传给 Sidebar 的 props 文本，供人复核。 */
  sidebarProps: string
}

async function readSource(relativePath: string): Promise<string> {
  return readFile(join(RENDERER_DIR, relativePath), 'utf8')
}

export async function scanSidebarForApprovalEntries(): Promise<SidebarApprovalScan> {
  const scanned = ['components/Sidebar.tsx', 'styles.css', 'App.tsx']
  const [sidebar, styles, app] = await Promise.all([
    readSource('components/Sidebar.tsx'),
    readSource('styles.css'),
    readSource('App.tsx')
  ])

  const found: string[] = []
  for (const marker of FORBIDDEN_MARKERS) {
    if (sidebar.includes(marker) || styles.includes(marker)) found.push(marker)
  }

  // App.tsx 里 <Sidebar ... /> 的 props 不能再带任何提案相关字段。
  const start = app.indexOf('<Sidebar')
  const end = start >= 0 ? app.indexOf('/>', start) : -1
  const sidebarProps = start >= 0 && end > start ? app.slice(start, end) : ''
  for (const marker of FORBIDDEN_MARKERS) {
    if (sidebarProps.includes(marker)) found.push(`<Sidebar ${marker}>`)
  }

  return { ok: found.length === 0, scanned, found, sidebarProps }
}

/**
 * 卡片可见性：ChatPanel 必须用共享的 proposalsForConversation 过滤，
 * 保证「窗口切到哪条会话，就只看到哪条会话的卡」。
 */
export async function sidebarKeepsCardsInTheirConversation(): Promise<{
  ok: boolean
  detail: string
}> {
  const chatPanel = await readSource('components/ChatPanel.tsx')
  const filter = await readSource('lib/timeline-order.ts')
  const usesFilter = chatPanel.includes('proposalsForConversation(proposals, conversationId)')
  const definesFilter =
    filter.includes('export function proposalsForConversation') &&
    filter.includes('proposal.conversationId === conversationId')
  return {
    ok: usesFilter && definesFilter,
    detail: `chatPanelUsesFilter=${usesFilter} filterIsPerConversation=${definesFilter}`
  }
}