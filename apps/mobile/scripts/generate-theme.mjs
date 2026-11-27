import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const harness = '@deepseek-ai/dsh-client-ui-theme'
const { version } = require(harness + '/package.json')
const css = async file => readFile(require.resolve(harness + '/src/styles/' + file + '.css'), 'utf8')
const [base, palette, typography] = await Promise.all(['base', 'design-platform', 'gradient-shadow-text'].map(css))
const tokens = text => Object.fromEntries([...text.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value.trim()]))
const light = Object.assign({}, ...[...palette.matchAll(/^body \{([^}]+)\}/gm)].map(([, block]) => tokens(block)))
const dark = Object.assign({}, light, ...[...palette.matchAll(/^body\[data-ds-dark-theme\] \{([^}]+)\}/gm)].map(([, block]) => tokens(block)))
const metrics = tokens(base + '\n' + typography)
function resolve(source, key) {
  const value = source[key]
  if (!value) throw new Error('Missing Harness token ' + key)
  const reference = /^var\((--[\w-]+)\)$/.exec(value)
  return reference ? resolve(source, reference[1]) : value
}
const colorKeys = {
  background: 'alias-bg-layer-1', surface: 'alias-bg-layer-2', raised: 'alias-bg-layer-3',
  text: 'alias-label-primary', offline: 'alias-label-secondary', border: 'alias-border-l3',
  sidebar: 'specific-sidebar-fill', selected: 'specific-sidebar-nav-item-active',
  link: 'alias-link', warning: 'alias-state-warn-label', button: 'alias-button-primary-fill',
  buttonText: 'alias-label-primary-foreground', backdrop: 'alias-border-l4',
}
const colors = source => Object.fromEntries(Object.entries(colorKeys).map(([key, token]) => [key, resolve(source, '--dsw-' + token)]))
const px = token => {
  const value = resolve(metrics, '--dsw-' + token)
  if (!/^\d+px$/.test(value)) throw new Error('Expected a pixel token: ' + token)
  return Number.parseInt(value, 10)
}
// Harness has no standalone spacing scale. Use the same 4/8/12/16/20 rhythm as its surface tokens.
const spacing = Object.fromEntries(['xs', 'sm', 'md', 'lg', 'xl'].map(key => [key, px('radius-' + key)]))
const type = Object.fromEntries(Object.entries({ small: 'xs-13', body: 'base-16' }).map(([key, token]) =>
  [key, { fontSize: px('font-' + token + '-font-size'), lineHeight: px('font-' + token + '-line-height') }]))
const webFonts = { text: resolve(metrics, '--dsh-font-family-text-default').replace(/\s+/g, ' '),
  code: resolve(metrics, '--dsh-font-family-code-default').replace(/\s+/g, ' ') }
await writeFile(new URL('../src/theme.generated.ts', import.meta.url),
  `// Generated from ${harness}@${version}. Run pnpm --filter @symphonai/mobile theme.\nexport const themeTokens = ${JSON.stringify({ light: colors(light), dark: colors(dark), spacing, type, webFonts }, null, 2)} as const\n`)
