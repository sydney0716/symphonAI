import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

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
export const darkColors = keys => colors(dark, keys)

const colorKeys = {
  background: 'alias-bg-base', surface: 'alias-bg-layer-2', raised: 'alias-bg-layer-3',
  text: 'alias-label-primary', offline: 'alias-label-secondary', border: 'alias-border-l3',
  sidebar: 'alias-bg-layer-1', selected: 'alias-interactive-bg-active', disabled: 'alias-label-tertiary',
  link: 'alias-link', warning: 'alias-state-warn-label', success: 'alias-state-success-primary', problem: 'alias-state-error-primary', button: 'alias-button-primary-fill',
  buttonText: 'alias-label-primary-foreground', backdrop: 'alias-bg-mask-drop', skeleton: 'alias-bg-skeleton',
}
const colors = (source, keys) => Object.fromEntries(Object.entries(keys).map(([key, token]) => [key, resolve(source, '--dsw-' + token)]))
const px = token => {
  const value = resolve(metrics, '--dsw-' + token)
  if (!/^\d+px$/.test(value)) throw new Error('Expected a pixel token: ' + token)
  return Number.parseInt(value, 10)
}
const spacing = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 }
const radius = Object.fromEntries(['sm', 'md', 'lg'].map(key => [key, px('radius-' + key)]))
const type = Object.fromEntries(Object.entries({ small: 'xs-13', body: 'base-16' }).map(([key, token]) =>
  [key, { fontSize: px('font-' + token + '-font-size'), lineHeight: px('font-' + token + '-line-height') }]))
const webFonts = { text: resolve(metrics, '--dsh-font-family-text-default').replace(/\s+/g, ' '),
  code: resolve(metrics, '--dsh-font-family-code-default').replace(/\s+/g, ' ') }
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const theme = { light: colors(light, colorKeys), dark: darkColors(colorKeys), spacing, radius, type, webFonts }
  await writeFile(new URL('../src/theme.generated.ts', import.meta.url),
    `// Generated from ${harness}@${version}. Run pnpm --filter @symphonai/mobile theme.\nexport const themeTokens = ${JSON.stringify(theme, null, 2)} as const\n`)
}
