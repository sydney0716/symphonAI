import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { command } from './host.mjs'

export function ui(ctx, scenario, use) {
  return ctx.profile(scenario, profile => ctx.page(profile, page => use(page, profile)))
}

export async function go(page, profile, path, heading) {
  const response = await page.goto(profile.origin + path)
  assert.equal(response?.status(), 200, 'The page could not be loaded: ' + path)
  if (heading) await page.getByRole('heading', { name: heading, exact: true }).first().waitFor()
}

export function text(page, value) {
  return page.getByText(value, { exact: typeof value === 'string' }).first()
}

export async function download(page, name, expected) {
  const control = page.getByRole('button', { name, exact: true }).or(page.getByRole('link', { name, exact: true })).first()
  const [file] = await Promise.all([page.waitForEvent('download', { timeout: 4500 }), control.click()])
  assert.equal(file.suggestedFilename(), expected)
  return readFile(await file.path())
}

export async function capture(page, file) {
  await page.screenshot({ path: file, fullPage: true, animations: 'disabled' })
}

export async function regression(ctx, prefix) {
  const previous = Object.entries(ctx.results).filter(([id, result]) =>
    prefix.test(id) && result.verify === 'test' && result.applicable !== false)
  assert.ok(previous.length, 'No earlier requirement results were found.')
  const unsuccessful = previous.filter(([, result]) => result.status !== 'pass')
  if (unsuccessful.some(([, result]) => result.status === 'error')) {
    throw new Error('Earlier tests could not run: ' + unsuccessful.map(([id]) => id).join(', '))
  }
  assert.equal(unsuccessful.length, 0, 'Earlier tests failed: ' + unsuccessful.map(([id]) => id).join(', '))
}

export async function checkCommands(ctx, checks) {
  for (const [cwd, program, ...args] of checks) {
    const commandLabel = cwd + '-' + [program, ...args].join('-').replace(/[^a-z0-9.-]+/giu, '-')
    const result = await command(program, args, { cwd: ctx.repo + '/' + cwd, env: ctx.env })
    const file = ctx.evidencePath(commandLabel + '.log')
    await writeFile(file, result.output)
    if (result.code === null || /command not found|ERR_MODULE_NOT_FOUND/iu.test(result.output)) {
      throw new Error('The upstream command could not run: ' + commandLabel)
    }
    assert.equal(result.code, 0, 'The upstream check failed: ' + commandLabel)
  }
}

export const existingChecks = [
  ['frontend', 'npm', 'test'], ['api', 'npm', 'test'], ['frontend', 'npm', 'run', 'typecheck'],
  ['frontend', 'node', 'scripts/check-locales.mjs'],
  ['frontend', 'node', 'scripts/check-source-strings.mjs', '--strict'],
]
