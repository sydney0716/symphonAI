export interface ElementPick {
  page: string
  selector: string
  tag: string
  text: string
  html: string
  styles: Record<string, string>
  box: { x: number; y: number; width: number; height: number }
  boundary?: 'iframe' | 'shadow root'
  screenshot?: string
  copyHtml?: string
  component?: string
}

export type PreviewEvent =
  | { id: number; type: 'picked'; element: ElementPick }
  | { id: number; type: 'stopped' }
  | { id: number; type: 'failed' }

export type AppPreviewTarget = 'symphonai:this-app'

export interface ShellPreview {
  authorize(address: string): Promise<string>
  pick(id: number, enabled: boolean): Promise<void>
  address(id: number): Promise<string>
  onPick(listener: (event: PreviewEvent) => void): () => void
}
