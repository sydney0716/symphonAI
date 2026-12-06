export function completedCompaction(event: { type: string; data: object }): boolean {
  return event.type === 'compaction/end' && !('error' in event.data)
}
