import type { WebContents } from 'electron'
import type { ElementPick } from './preview-contract.js'

const styleNames = ['color', 'background-color', 'font-size', 'font-weight', 'margin', 'padding', 'display', 'width', 'height']
type Facts = Pick<ElementPick, 'selector' | 'tag' | 'text' | 'box'> & { margin: string; padding: string }
type Remote = { objectId?: string; value?: unknown }

// Runs against the selected DOM object in a dedicated CDP world. It does not
// register listeners, edit the page, or consume guest-supplied JavaScript.
function readElement(this: Element): Facts {
  const document = this.ownerDocument
  const view = document.defaultView!
  const escape = view.CSS.escape
  const unique = (selector: string, element: Element) => {
    const matches = document.querySelectorAll(selector)
    return matches.length === 1 && matches[0] === element
  }
  const stable = (element: Element) => {
    const id = element.id && '#' + escape(element.id)
    if (id && unique(id, element)) return id
    for (const { name, value } of element.attributes) {
      if (!name.startsWith('data-') || value.length > 120) continue
      const selector = `[${escape(name)}="${escape(value)}"]`
      if (unique(selector, element)) return selector
    }
  }
  let selector = stable(this)
  if (!selector) {
    const path: string[] = []
    for (let element: Element | null = this; element; element = element.parentElement) {
      const anchor = stable(element)
      const tag = escape(element.localName)
      if (anchor) { selector = [anchor, ...path].join(' > '); break }
      const siblings = [...(element.parentElement?.children ?? [])].filter(other => other.localName === element!.localName)
      path.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(element) + 1})` : tag)
      const candidate = path.join(' > ')
      if (unique(candidate, this)) { selector = candidate; break }
    }
  }
  if (!selector) throw new Error('The element has no unique selector.')
  const rect = this.getBoundingClientRect()
  const style = view.getComputedStyle(this)
  return {
    margin: style.margin, padding: style.padding,
    selector, tag: this.localName,
    text: ((this as HTMLElement).innerText ?? this.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
    box: { x: rect.x + view.scrollX, y: rect.y + view.scrollY, width: rect.width, height: rect.height },
  }
}

function cutHtml(html: string) {
  if (html.length <= 500) return html
  let end = 0
  for (const match of html.slice(0, 500).matchAll(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g)) end = match.index + match[0].length
  return html.slice(0, end)
}

export async function recordPick(contents: WebContents, backendNodeId: number, point?: { x: number; y: number }): Promise<ElementPick> {
  const debug = contents.debugger
  const page = contents.getURL()
  await debug.sendCommand('Overlay.setInspectMode', { mode: 'none', highlightConfig: {} })
  await debug.sendCommand('Overlay.hideHighlight')
  const tree = await debug.sendCommand('Page.getFrameTree') as { frameTree: { frame: { id: string } } }
  const world = await debug.sendCommand('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'symphonai-element-preview' }) as { executionContextId: number }
  const resolve = async (id: number) => (await debug.sendCommand('DOM.resolveNode', { backendNodeId: id, executionContextId: world.executionContextId, objectGroup: 'preview-pick' }) as { object: Remote }).object
  try {
    // A top-document hit test identifies the frame host without traversing
    // its document. The ordinary Overlay event supplies IDs for other nodes.
    let boundary: ElementPick['boundary']
    let object: Remote | undefined
    if (point) {
      const hit = await debug.sendCommand('Runtime.evaluate', {
        expression: `(() => {
          const element = document.elementFromPoint(${point.x}, ${point.y});
          return element?.matches('iframe, frame') ? element : null;
        })()`,
        contextId: world.executionContextId, objectGroup: 'preview-pick',
      }) as { result: Remote & { subtype?: string } }
      if (hit.result.objectId && hit.result.subtype !== 'null') {
        object = hit.result
        boundary = 'iframe'
      }
    }
    object ??= await resolve(backendNodeId)
    if (!object.objectId) throw new Error('The selected element is unavailable.')
    const host = await debug.sendCommand('Runtime.callFunctionOn', {
      objectId: object.objectId, objectGroup: 'preview-pick',
      functionDeclaration: `function () {
        let current = this.nodeType === Node.ELEMENT_NODE ? this : this.parentElement;
        let host = null;
        while (current?.getRootNode() instanceof ShadowRoot) {
          current = host = current.getRootNode().host;
        }
        return host;
      }`,
    }) as { result: Remote & { subtype?: string } }
    if (host.result.objectId && host.result.subtype !== 'null') {
      object = host.result
      boundary = 'shadow root'
    }
    const node = await debug.sendCommand('DOM.requestNode', { objectId: object.objectId }) as { nodeId: number }
    const { node: described } = await debug.sendCommand('DOM.describeNode', { nodeId: node.nodeId, depth: 1 }) as {
      node: { nodeType: number; shadowRoots?: unknown[] }
    }
    if (described.nodeType !== 1) throw new Error('The selection is not an element.')
    if (!boundary && described.shadowRoots?.length) boundary = 'shadow root'
    const [facts, outer, css] = await Promise.all([
      debug.sendCommand('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: readElement.toString(), returnByValue: true }) as Promise<{ result: { value?: Facts } }>,
      debug.sendCommand('DOM.getOuterHTML', { nodeId: node.nodeId }) as Promise<{ outerHTML: string }>,
      debug.sendCommand('CSS.getComputedStyleForNode', { nodeId: node.nodeId }) as Promise<{ computedStyle: { name: string; value: string }[] }>,
    ])
    const value = facts.result.value
    if (!value || !Object.values(value.box).every(Number.isFinite)) throw new Error('The selected element has no layout box.')
    if (!boundary && (value.tag === 'iframe' || value.tag === 'frame')) boundary = 'iframe'
    const { margin, padding, ...element } = value
    const shorthands = { margin, padding }
    const styles = Object.fromEntries(styleNames.flatMap(name => {
      const propertyValue = css.computedStyle.find(item => item.name === name)?.value
        ?? (name === 'margin' || name === 'padding' ? shorthands[name] : undefined)
      return propertyValue === undefined ? [] : [[name, propertyValue]]
    }))
    const { x, y, width, height } = element.box
    const left = Math.max(0, Math.floor(x)), top = Math.max(0, Math.floor(y))
    const w = Math.ceil(x + width) - left, h = Math.ceil(y + height) - top
    let screenshot: string | undefined
    if (w > 0 && h > 0) {
      const { data } = await debug.sendCommand('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: true, fromSurface: true,
        clip: { x: left, y: top, width: w, height: h, scale: Math.min(1, 2048 / Math.max(w, h)) },
      }) as { data: string }
      screenshot = data ? 'data:image/png;base64,' + data : undefined
    }
    return { ...element, page, boundary, styles, screenshot, html: cutHtml(outer.outerHTML) }
  } finally {
    if (debug.isAttached()) await debug.sendCommand('Runtime.releaseObjectGroup', { objectGroup: 'preview-pick' }).catch(() => {})
  }
}
