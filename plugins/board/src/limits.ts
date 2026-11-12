/** Live-input limits only. Saved schemas deliberately retain their old limits. */
export function validateSizes(raw: unknown, report = false, prefix = ''): void {
  if (!raw || typeof raw !== 'object') return
  const value = raw as Record<string, unknown>
  const limits: Record<string, number> = { goal: 800, context: 2000, contract: 2000, shared: 3000, answer: 4000, ...(report ? { summary: 600 } : {}) }
  for (const [field, limit] of Object.entries(limits)) if (typeof value[field] === 'string' && value[field].length > limit) throw new Error(`${prefix}${field}: limit ${limit} characters.`)
  for (const field of ['acceptance_criteria', 'checks']) if (Array.isArray(value[field])) for (const [index, item] of value[field].entries()) if (typeof item === 'string' && item.length > 300) throw new Error(`${prefix}${field}[${index + 1}]: limit 300 characters.`)
  if (Array.isArray(value.drafts)) value.drafts.forEach((draft, index) => validateSizes(draft, false, `${prefix}drafts[${index + 1}].`))
}
