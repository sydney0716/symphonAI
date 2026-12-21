export function Skeleton({ width = '100%', height }: { width?: string; height?: number }) {
  return <span className="symphonai-skeleton" aria-hidden="true" style={{ inlineSize: width, blockSize: height }}/>
}

export function SkeletonRows({ count, widths }: { count: number; widths: readonly string[] }) {
  return <tbody aria-hidden="true">
    {Array.from({ length: count }, (_, row) => <tr key={row}>{widths.map((width, column) =>
      <td key={column}><Skeleton width={width}/></td>)}</tr>)}
  </tbody>
}

export function LoadingStatus({ active, children }: { active: boolean; children: string }) {
  return <span className="symphonai-loading-status" role="status">{active ? children : null}</span>
}
