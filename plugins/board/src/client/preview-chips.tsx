import type { Context } from '@deepseek-ai/cordis'
import type { UserTextNodeProps, UserTextRule } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { HoverCard, UserTextRun } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ElementPick } from '../../../../apps/shell/src/preview-contract.js'

export type PreviewNote = { element: ElementPick; text: string }
type NoteData = { selector: string; page: string; text: string; html: string; styles: string }

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface UserTextDataMap { 'symphonai-preview-note': NoteData }
}

const attributes: Record<string, string> = { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;', '\r': '&#13;', '\n': '&#10;' }
const attribute = (value: string) => value.replace(/[&"<>\r\n]/g, char => attributes[char])
const attributeValues = Object.fromEntries(Object.entries(attributes).map(([char, entity]) => [entity, char]))
const decodeAttribute = (value: string) => value.replace(/&(?:amp|quot|lt|gt|#13|#10);/g, entity => attributeValues[entity])
const htmlLabel = '\n\nHTML: '
const styleLabel = '\nStyle: '

// Escape the block delimiters while keeping the rest of the note literal.
const escapeBody = (value: string) => value
  .replace(/&(?=amp;|lt;\/?preview-note|#72;TML:|#13;|#10;)/g, '&amp;')
  .replaceAll('</preview-note>', '&lt;/preview-note&gt;')
  .replace(/<\/?preview-note(?=[\s>])/g, match => '&lt;' + match.slice(1))
const decodeBody = (value: string) => value.replace(/&lt;\/preview-note&gt;|&(?:amp;|lt;(?=\/?preview-note)|#72;(?=TML:)|#13;|#10;)/g,
  entity => entity === '&lt;/preview-note&gt;' ? '</preview-note>' : entity === '&#72;' ? 'H' : attributeValues[entity])

export function previewNote(address: string, { element, text }: PreviewNote): NoteData {
  const page = new URL(element.page)
  return {
    selector: element.selector,
    page: page.origin === new URL(address).origin ? page.pathname + page.search + page.hash : page.href,
    text, html: element.html,
    styles: Object.entries(element.styles).map(([name, value]) => `${name}: ${value}`).join('; '),
  }
}

export function previewNoteText(address: string, notes: readonly PreviewNote[]) {
  const blocks = notes.map(note => {
    const { selector, page, text, html, styles } = previewNote(address, note)
    const outer = escapeBody(html).replaceAll(htmlLabel, '\n\n&#72;TML: ')
    const style = escapeBody(styles).replace(/[\r\n]/g, char => attributes[char])
    return `<preview-note element="${attribute(selector)}" page="${attribute(page)}">\n${escapeBody(text)}${htmlLabel}${outer}${styleLabel}${style}\n</preview-note>`
  })
  return [`Notes from the preview of ${address}:`, ...blocks].join('\n\n')
}


function hideCredentials(value: string) {
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[hidden]')
    .replace(/\b(?:data|blob):(?:image|application)\/[^"'<> \t\r\n]+/giu, '[hidden]')
    .replace(/\b(?:authorization|proxy-authorization|set-cookie|cookie)\s*:\s*[^\r\n<>]+/giu, field =>
      field.slice(0, field.indexOf(':') + 1) + ' [hidden]')
    .replace(/(["']?)([\w-]*(?:token|secret|password|passwd|credential|session[-_]?id|(?:(?:api|access|private)[-_]?key)|cookie|authorization)[\w-]*|key|auth|value)\1(\s*(?:=|:)\s*)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s&;,<>"'\]}]+)/giu,
      (_match, quote: string, name: string, separator: string) => quote + name + quote + separator + '"[hidden]"')
    .replace(/\bBearer\s+[^\s"'<>;,]+/giu, 'Bearer [hidden]')
    .replace(/\b(?:sk[-_](?:proj[-_]|ant[-_])?|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[A-Za-z0-9_-]{8,}/gu, '[hidden]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu, '[hidden]')
    .replace(/[A-Za-z0-9+/_=-]{32,}/gu, chunk =>
      /[a-z]/u.test(chunk) && /[A-Z]/u.test(chunk) && /\d/u.test(chunk) || /^[0-9a-f]{32,}$/iu.test(chunk) ? '[hidden]' : chunk)
}

function safeLine(value: string) {
  return hideCredentials(value.replace(/[\r\n\u2028\u2029]+/gu, ' ')).replace(/!\[/gu, '\\![')
}

function copyPage(address: string) {
  const url = URL.parse(address)
  if (!url) return safeLine(address)
  url.username = ''
  url.password = ''
  return safeLine(url.href)
}

// Choose delimiters longer than any literal backtick run in the picked content.
function fence(value: string, minimum: number) {
  return String.fromCharCode(96).repeat(Math.max(minimum, ...Array.from(value.matchAll(/\x60+/gu), match => match[0].length + 1)))
}

function cleanCopyHtml(html: string) {
  // The picker supplies serialized HTML. Consume quoted attributes and
  // comments intact so text resembling a tag or attribute stays untouched.
  const tokens = /<!--[\s\S]*?(?:-->|$)|(<(style|script)(?=[\s>])(?:[^"'<>]|"[^"]*"|'[^']*')*>)[\s\S]*?(<\/\2\s*>|$)|<[a-z](?:[^"'<>]|"[^"]*"|'[^']*')*>/giu
  return html.replace(tokens, (token, opening?: string, name?: string, closing?: string) => {
    if (token.startsWith('<!--')) return token
    const tag = opening ?? token
    const shortened = tag.replace(/"[^"]*"|'[^']*'|\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/giu,
      (attribute, doubleQuoted?: string, singleQuoted?: string) => {
        const value = doubleQuoted ?? singleQuoted
        if (value === undefined || Array.from(value).length <= 100) return attribute
        const safe = hideCredentials(value).replaceAll(doubleQuoted === undefined ? "'" : '"',
          doubleQuoted === undefined ? '&#39;' : '&quot;')
        const characters = Array.from(safe)
        const excerpt = characters.length > 100 ? characters.slice(0, 99).join('') + '…' : safe
        return attribute.slice(0, -value.length - 1) + excerpt + attribute.slice(-1)
      })
    return opening ? shortened + (closing || '</' + name + '>') : shortened
  })
}

export function previewCopyText(address: string, notes: readonly PreviewNote[]) {
  const blocks = notes.map(({ text, element }) => {
    const selector = safeLine(element.selector)
    const inline = fence(selector, 1)
    const padding = selector.startsWith(String.fromCharCode(96)) || selector.endsWith(String.fromCharCode(96)) ? ' ' : ''
    const html = Array.from(hideCredentials(cleanCopyHtml(element.copyHtml ?? element.html))).slice(0, 1500).join('')
    const code = fence(html, 3)
    return [
      '### ' + safeLine(text),
      '- Page: ' + copyPage(element.page),
      '- Element: ' + inline + padding + selector + padding + inline,
      '- Text: ' + Array.from(safeLine(element.text)).slice(0, 200).join(''),
      ...(element.component ? ['- Component: ' + safeLine(element.component)] : []),
      code + 'html', html, code,
    ].join('\n')
  })
  return ['Notes from SymphonAI Preview of ' + copyPage(address), ...blocks].join('\n\n')
}

const openingTag = /^<preview-note element="((?:[^&"<>\r\n]|&(?:amp|quot|lt|gt|#13|#10);)+)" page="((?:[^&"<>\r\n]|&(?:amp|quot|lt|gt|#13|#10);)+)">\n$/
const endTag = '</preview-note>'
const rule: UserTextRule<'symphonai-preview-note'> = {
  id: 'symphonai-preview-note', order: -20,
  match(text, from) {
    const tags = /^<preview-note\b[^\r\n]*\n|^<\/preview-note>(?=\n|$)/gm
    tags.lastIndex = from
    let opening: RegExpExecArray | null = null
    for (const tag of text.matchAll(tags)) {
      if (tag[0] !== endTag) { opening = tag; continue }
      const start = opening?.index
      const attrs = opening && openingTag.exec(opening[0])
      opening = null
      if (start === undefined || !attrs || text[tag.index - 1] !== '\n') continue
      const body = text.slice(start + attrs[0].length, tag.index - 1)
      const html = body.lastIndexOf(htmlLabel)
      const style = body.lastIndexOf(styleLabel)
      if (html < 1 || style < html + htmlLabel.length || !body.slice(0, html).trim() || body.slice(style + styleLabel.length).includes('\n')) continue
      return { id: 'symphonai-preview-note', start, end: tag.index + endTag.length, data: {
        selector: decodeAttribute(attrs[1]), page: decodeAttribute(attrs[2]), text: decodeBody(body.slice(0, html)),
        html: decodeBody(body.slice(html + htmlLabel.length, style)), styles: decodeBody(body.slice(style + styleLabel.length)),
      } }
    }
  },
}

export function PreviewChip({ selector, page, html, styles }: NoteData) {
  return <HoverCard inline grouped anchor={<span tabIndex={0} data-preview-note-chip=""
    style={{ display: 'inline-block', maxWidth: '100%', border: '1px solid currentColor', borderRadius: '999px',
      paddingInline: '0.45em', fontSize: '0.9em', verticalAlign: 'baseline', overflowWrap: 'anywhere' }}>
    ◎ {selector} · {page}
  </span>} content={<pre data-preview-note-details="" style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
    {`HTML: ${html}\nStyle: ${styles}`}
  </pre>}/>
}

function SentPreviewNote({ node }: UserTextNodeProps<'symphonai-preview-note'>) {
  return <><PreviewChip {...node.data}/><UserTextRun text={'\n' + node.data.text}/></>
}

export function registerPreviewChips(ctx: Context) {
  ctx.uiConversation.userText.register(rule)
  ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
    name: 'conversation.user.text.node', key: rule.id,
  }, SentPreviewNote))
}
