/**
 * 思考段落库回归：messageColumns → rowToMessage 一圈之后，reasoning 段必须还在。
 *
 * 运行：
 *   npx esbuild scripts/verify-message-parts.ts --bundle --platform=node --format=esm \\
 *     --outfile=tmp/verify-message-parts/verify-message-parts.mjs
 *   node tmp/verify-message-parts/verify-message-parts.mjs
 */
import type { ChatMessage } from '../src/shared/chat.ts'
import { messageColumns, rowToMessage } from '../src/persistence/message-rows.ts'

const checks: Array<{ name: string; ok: boolean; detail: string }> = []
function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

const message: ChatMessage = {
  id: 'assistant-1',
  role: 'assistant',
  text: '正文结论',
  status: 'complete',
  createdAt: new Date().toISOString(),
  parts: [
    { id: 'part-reasoning', kind: 'reasoning', status: 'complete', text: '先读这三个输入文件，再逐项核对 AC11。' },
    { id: 'part-tool', kind: 'tool', status: 'complete', tool: { id: 'tool-1', name: 'read_file', label: '读取文件', status: 'complete', summary: 'docs/PRD.md' } },
    { id: 'part-text', kind: 'text', status: 'complete', text: '正文结论' }
  ]
}

const columns = messageColumns(message)
const restored = rowToMessage({
  id: message.id,
  role: message.role,
  text: columns.text,
  status: columns.status,
  tools_json: columns.toolsJson,
  parts_json: columns.partsJson,
  created_at: message.createdAt
})

const reasoning = restored.parts?.find((part) => part.kind === 'reasoning')
const tool = restored.parts?.find((part) => part.kind === 'tool')
const text = restored.parts?.find((part) => part.kind === 'text')

record(
  'reasoning-survives-persistence',
  reasoning?.kind === 'reasoning' && reasoning.text.includes('AC11'),
  `text=${reasoning?.kind === 'reasoning' ? reasoning.text : '(missing)'}`
)
record(
  'part-order-is-kept',
  restored.parts?.map((part) => part.kind).join('>') === 'reasoning>tool>text',
  `order=${restored.parts?.map((part) => part.kind).join('>') ?? '(none)'}`
)
record(
  'tool-part-is-kept',
  tool?.kind === 'tool' && tool.tool.name === 'read_file',
  `tool=${tool?.kind === 'tool' ? tool.tool.name : '(missing)'}`
)
record(
  'text-part-is-kept',
  text?.kind === 'text' && text.text === '正文结论',
  `text=${text?.kind === 'text' ? text.text : '(missing)'}`
)

const failed = checks.filter((check) => !check.ok)
console.log(`\\n${checks.length - failed.length}/${checks.length} passed`)
if (failed.length > 0) process.exitCode = 1
