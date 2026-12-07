import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

export const SAFETY_CAP = 20000
const count = (length: number) => length.toLocaleString('en-US')
const itemName = (field: string) => {
  const start = Math.max(field.lastIndexOf('.'), field.lastIndexOf(' ')) + 1
  const names: Record<string,string> = { checks: 'check', acceptance_criteria: 'criterion', references: 'reference',
    assumptions: 'assumption', drafts: 'draft', findings: 'finding', spec_ids: 'spec id', after: 'dependency' }
  return field.slice(0, start) + (names[field.slice(start)] ?? field.slice(start))
}

function fieldName(path: readonly PropertyKey[]) {
  return path.reduce<string>((field, part) => typeof part === 'number' ? `${itemName(field)} ${part + 1}`.trim()
    : [field, String(part)].filter(Boolean).join(' '), '') || 'input'
}

function expected(issue: z.core.$ZodIssue, field: string) {
  switch (issue.code) {
    case 'invalid_type': return 'expected ' + issue.expected
    case 'invalid_value': return 'use ' + issue.values.map(String).join(' or ')
    case 'too_small':
    case 'too_big': {
      const lower = issue.code === 'too_small'
      const bound = lower ? issue.minimum : issue.maximum
      if (lower && issue.origin === 'string' && bound === 1) return 'enter text'
      const unit = issue.origin === 'string' ? ' characters' : issue.origin === 'array' ? (bound === 1 ? ' item' : ' items') : ''
      const comparison = issue.inclusive === false ? (lower ? 'more than ' : 'less than ') : (lower ? 'at least ' : 'at most ')
      return comparison + count(Number(bound)) + unit
    }
    case 'invalid_format':
      if (field === 'title') return 'use a single line'
      if (field === 'id') return 'use an id such as M1 or project:M1'
      return 'use the expected format'
    case 'custom': return issue.message
    default: return 'check the fields for this action'
  }
}

const problemLine = (field: string, problem: string) =>
  `${field}: ${problem.replace(/\s+/gu, ' ').replace(/[.!?]+$/u, '')}.`

export function readableToolInput(tool: ToolDefinition, root: string[] = []): ToolDefinition {
  return { ...tool, async execute(args, exec) {
    try { return await tool.execute(args, exec) }
    catch (error) {
      if (error instanceof z.ZodError) {
        throw new Error(error.issues.flatMap(issue => {
          const path = [...root, ...issue.path]
          const field = fieldName(path)
          if (issue.code === 'unrecognized_keys') return issue.keys.map(key => problemLine(fieldName([...path, key]), 'field is not accepted'))
          return problemLine(field, expected(issue, field))
        }).join('\n'))
      }
      if (error instanceof Error && error.name === 'ToolArgsError' && 'violations' in error && Array.isArray(error.violations)) {
        error.message = error.violations.map((violation: string) => {
          const match = /^(missing required property )?"([^"]+)"\s*(.*)$/u.exec(violation)
          if (!match) return problemLine('input', 'check the tool arguments')
          const [, required, key, detail] = match
          const path = key.replace(/\[(\d+)\]/gu, '.$1').split('.').map(part => /^\d+$/u.test(part) ? Number(part) : part)
          const problem = required ? 'required'
            : detail.startsWith('must be one of [') ? 'use ' + (JSON.parse(detail.slice('must be one of '.length)) as unknown[]).join(' or ')
            : detail.includes('oneOf branch') ? 'use text or null'
            : detail.startsWith('is not a declared property') ? 'field is not accepted'
            : detail.replace(/^must be (?:an? )?/u, 'expected ')
          return problemLine(fieldName(path), problem)
        }).join('\n')
      }
      throw error
    }
  } }
}

/** Collect every over-cap field/list, including nested drafts and result evidence. */
export function validateSizes(raw: unknown, _report = false, prefix = ''): void {
  const problems: string[] = []
  const visit = (value: unknown, path: string) => {
    if (typeof value === 'string') {
      if (value.length > SAFETY_CAP) problems.push(`${path} ${count(value.length)} of ${count(SAFETY_CAP)} characters`)
    } else if (Array.isArray(value)) {
      if (value.every(item => typeof item === 'string')) {
        const length = value.join('\n').length
        if (length > SAFETY_CAP) problems.push(`${path} list ${count(length)} of ${count(SAFETY_CAP)} characters`)
      }
      value.forEach((item, index) => visit(item, `${itemName(path)} ${index + 1}`))
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) visit(item, path ? `${path}.${key}` : key)
    }
  }
  visit(raw, prefix.replace(/\.$/, ''))
  if (problems.length) throw new Error(`Too long: ${problems.map((problem, index) => `${index + 1}. ${problem}`).join('; ')}. Shorten these and call again.`)
}

/** One display line, cut only at whitespace; the stored source remains untouched. */
export function shorten(value: string, limit = 160): string {
  const line = value.replace(/\s+/gu, ' ').trim()
  if (line.length <= limit) return line
  const head = line.slice(0, Math.max(0, limit - 1))
  const end = /\s/u.test(line[head.length] ?? '') ? head.length : head.lastIndexOf(' ')
  return (end < 0 ? '' : head.slice(0, end)).trimEnd() + '…'
}
