import { writeFile } from 'node:fs/promises'
import { darkColors } from '../mobile/scripts/generate-theme.mjs'

const palette = darkColors({
  badge: 'alias-interactive-bg-active',
  text: 'alias-label-primary',
  secondaryText: 'alias-label-secondary',
  warning: 'alias-state-warn-label',
  error: 'alias-state-error-primary',
  success: 'alias-state-success-primary',
  done: 'alias-state-done-primary',
})

const colors = Object.entries(palette).map(([name, value]) => {
  const channels = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/.exec(value)
  if (!channels) throw new Error('Expected a Harness RGB token for ' + name)
  const [, red, green, blue, opacity = '1'] = channels
  return `    static let ${name} = Color(red: ${red}.0 / 255, green: ${green}.0 / 255, blue: ${blue}.0 / 255, opacity: ${opacity})`
})

await writeFile(process.argv[2], `// Generated from Harness's dark theme.\nimport SwiftUI\n\nenum NotchColors {\n${colors.join('\n')}\n}\n`)
