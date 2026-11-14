export const SAFETY_CAP = 20000
const count = (length: number) => length.toLocaleString('en-US')
const itemName = (field: string) => {
  const start = field.lastIndexOf('.') + 1
  const names: Record<string,string> = { checks: 'check', acceptance_criteria: 'criterion', references: 'reference', assumptions: 'assumption' }
  return field.slice(0, start) + (names[field.slice(start)] ?? field.slice(start))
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
