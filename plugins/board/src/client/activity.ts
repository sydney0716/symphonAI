import { useSyncExternalStore } from 'react'
import type { ChatSnapshot, ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import { asksPerson, type TurnActivity } from '../mobile/protocol.js'
export { hiddenTurns } from '../mobile/protocol.js'

const choices = new Map<string, boolean>()
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export function useActivity(session: string): [boolean, () => void] {
  return [useSyncExternalStore(subscribe, () => choices.get(session) ?? false, () => false), () => {
    choices.set(session, !(choices.get(session) ?? false))
    for (const listener of listeners) listener()
  }]
}
export function resetActivity(): void { choices.clear(); for (const listener of listeners) listener() }

function record(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {} }
export function toolName(node: ChatConversationViewNode): string | undefined {
  if (node.kind !== 'tool-call') return undefined
  const root = record(record(node.data).root)
  const name = root.name ?? record(root.call).name
  return typeof name === 'string' ? name : undefined
}
export function readActivity(chat: ChatSnapshot): TurnActivity[] {
  return chat.timeline.turnOrder.map(turn => {
    const nodes = chat.locations.getTurn(turn).flatMap(key => { const node = chat.nodes.get(key); return node ? [node] : [] })
    let human = false, agentStarted = false, question = false
    for (const node of nodes) {
      const data = record(node.data), source = record(data.source)
      if (node.kind === 'question-reply') { human = true; question = true }
      if ((node.kind === 'user' || node.kind === 'steering') && source.kind === 'user') human = true
      if (source.kind === 'symphonai-review' || source.kind === 'symphonai-queue') agentStarted = true
      if (node.kind === 'turn-trigger' && (source.kind === 'agent-message' || source.kind === 'subagent-settled')) agentStarted = true
      if (toolName(node) === 'ask_user_question' || toolName(node) === 'request_approval') question = true
      if (node.kind === 'assistant-step') {
        const blocks = Array.isArray(data.blocks) ? data.blocks.map(record) : []
        if (blocks.some(block => block.kind === 'tool-call' && (block.name === 'ask_user_question' || block.name === 'request_approval'))) question = true
        if (asksPerson(blocks.filter(block => block.kind === 'text').map(block => block.text).join('\n'))) question = true
      }
    }
    return { turn, human, agentStarted: agentStarted && !human, question }
  })
}
