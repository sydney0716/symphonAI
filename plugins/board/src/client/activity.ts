import { useSyncExternalStore } from 'react'
import type { ChatSnapshot, ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client'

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

export function asksPerson(text: string): boolean {
  // Fail open for question punctuation and common requests, including questions
  // without punctuation. This is deliberately conservative, not an LLM classifier.
  return /[?？؟]|\b(?:please|could you|can you|would you|should I|do you|which|what would|let me know|tell me|choose|confirm|clarify|provide|select|decide|approve|waiting for (?:you|your)|need your|I (?:need|require) (?:you|your|a|the))\b|(?:알려|선택|확인|결정|답변|승인|응답|입력).{0,40}(?:주세요|주실|할까요|해야|필요|부탁)|인가요|할까요|어떻게|어느|무엇|해도 될|请选择|请确认|请提供|请问|是否|如何|怎么|能否/i.test(text)
}
function record(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {} }
export function toolName(node: ChatConversationViewNode): string | undefined {
  if (node.kind !== 'tool-call') return undefined
  const root = record(record(node.data).root)
  const name = root.name ?? record(root.call).name
  return typeof name === 'string' ? name : undefined
}
export interface TurnActivity { turn: number; human: boolean; agentStarted: boolean; question: boolean }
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
/** Recomputed from the loaded transcript and current live state, never saved. */
export function hiddenTurns(turns: readonly TurnActivity[], running: boolean, show: boolean): number[] {
  if (show) return []
  const final = new Set<number>()
  let last: number | undefined
  for (const turn of turns) {
    if (turn.human) { if (last !== undefined) final.add(last); last = undefined }
    else if (turn.agentStarted) last = turn.turn
  }
  if (last !== undefined) final.add(last)
  return turns.filter(turn => turn.agentStarted && !turn.question && (running || !final.has(turn.turn))).map(turn => turn.turn)
}
export function cssString(value: string): string { return '"' + Array.from(value, char => '\\' + char.codePointAt(0)!.toString(16) + ' ').join('') + '"' }
export function activityCss(session: string, hidden: readonly number[], agentCalls: readonly string[], latest?: number): string {
  const flow = `[data-conversation-content][data-conversation-session=${cssString(session)}] [data-slot="conversation.chat.flow"]`
  const selectors = [...hidden.map(turn => `${flow} [data-chat-turn="${turn}"]`), ...agentCalls.map(key => `${flow} [data-chat-node-key=${cssString(key)}]`)]
  if (latest !== undefined && hidden.includes(latest)) selectors.push(`${flow} [data-chat-running]`)
  return selectors.length ? `${selectors.join(',')}{display:none!important}` : ''
}
