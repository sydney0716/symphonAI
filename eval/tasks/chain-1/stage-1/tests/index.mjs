import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { capture, control, go as navigate, text, ui } from '../../../harness/browser.mjs'
import { checkExisting, existingChecks } from '../../../harness/suites.mjs'
import { command, eventually } from '../../../harness/host.mjs'

const ts = createRequire(import.meta.url)('typescript')
const scenario = 'c1-s1-goals'
const bench = 'Barbell Bench Press'
const squat = 'Barbell Full Squat'
const row = 'Barbell Bent Over Row'
const editable = 'input:not([readonly]):is(:not([type]), [type=text], [type=number], [type=search], [type=tel], [type=date]), textarea:not([readonly]), [contenteditable]:not([contenteditable=false])'
const words = value => value.trim().split(/\s+/u).map(word => RegExp.escape(word)).join('\\s+')
const phrase = value => new RegExp('\\b' + words(value) + '\\b', 'iu')
const named = (scope, name, roles) => control(scope, phrase(name), roles)
const field = (scope, name) => scope.getByLabel(phrase(name))
  .or(named(scope, name, ['textbox', 'spinbutton', 'searchbox'])).and(scope.locator(editable)).filter({ visible: true })
const goalsRoute = url => url.pathname === '/goals' || url.hash === '#/goals'

async function go(page, profile, path) {
  await navigate(page, profile, path)
  await page.waitForURL(url => url.pathname === path || url.hash === '#' + path)
}

async function pickExercise(page, exercise) {
  const picker = named(page, 'Exercise', ['button', 'combobox', 'textbox', 'searchbox'])
    .or(page.getByLabel(phrase('Exercise')).and(page.locator('select, ' + editable))).filter({ visible: true }).first()
  const kind = await picker.evaluate((el, selector) => {
    if (el.matches('select')) return 'select'
    if (el.matches(selector)) return el.list ? 'datalist' : 'search'
    return 'button'
  }, editable)
  const label = new RegExp('^' + words(exercise) + '$', 'iu')
  if (kind === 'select') {
    const options = await picker.locator('option').evaluateAll(items => items.map(item => item.label))
    const index = options.findIndex(value => label.test(value.trim()))
    assert.ok(index >= 0, 'The goal exercise is missing from the picker: ' + exercise)
    await picker.selectOption({ index })
    return
  }

  if (kind === 'datalist' || kind === 'search') await picker.fill(exercise)
  else await picker.click()
  if (kind === 'datalist') return
  const dialog = page.getByRole('dialog').filter({ visible: true }).last()
  const scope = await dialog.isVisible() ? dialog : page
  if (kind === 'button') {
    const search = field(scope, 'Exercise').or(field(scope, 'Search'))
      .or(scope.getByPlaceholder(/\bsearch\b/iu).and(scope.locator(editable))).filter({ visible: true })
    await search.first().fill(exercise)
  }
  const option = named(scope, exercise, ['option', 'button']).first()
  const choice = scope.getByText(label).filter({ visible: true }).first()
  await option.or(choice).first().waitFor()
  await (await option.isVisible() ? option : choice).click()
}

async function enter(page, { exercise, w, r, by }) {
  if (exercise) await pickExercise(page, exercise)
  const weight = field(page, 'Weight')
  await weight.first().fill(String(w))
  await field(page, 'Reps').first().fill(String(r))
  if (by) await field(page, 'Target date').first().fill(by)
  const form = page.locator('form').filter({ has: weight }).last()
  const dialog = page.getByRole('dialog').filter({ visible: true }).last()
  const scope = await form.isVisible() ? form : await dialog.isVisible() ? dialog : page
  await named(scope, 'Save', ['button']).first().click()
}

async function add(page, goal) {
  await named(page, 'Add goal', ['button']).first().click()
  await enter(page, goal)
}

function goalRow(page, exercise, companion) {
  return page.locator('article, li, section, div, tr, [role=row], [role=listitem]')
    .filter({ has: page.getByText(exercise) }).filter({ has: companion }).last()
}

function goalAction(page, exercise, name) {
  const button = named(page, name, ['button'])
  return named(goalRow(page, exercise, button), name, ['button']).first()
}

async function removeGoal(page, exercise) {
  const accept = dialog => dialog.accept()
  page.once('dialog', accept)
  try {
    await goalAction(page, exercise, 'Remove').click()
    const confirm = named(page.getByRole('dialog'), 'Remove', ['button']).first()
    if (await confirm.isVisible()) await confirm.click()
  } finally {
    page.off('dialog', accept)
  }
}

function matching(profile, value) {
  return eventually(async () => (await profile.readState()).liftGoals?.find(goal =>
    Object.entries(value).every(([key, item]) => item === goal[key])), 'The expected goal did not sync.')
}

export default {
  'R1.1': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/goals')
    const by = '2027-02-03'
    await add(page, { exercise: bench, w: 112.5, r: 3, by })
    const saved = await matching(profile, { ex: '0025', w: 112.5, r: 3, by })
    assert.ok(typeof saved.id === 'string' && saved.id)
    assert.ok(Number.isFinite(saved.created))
    assert.equal(new Date(saved.created).toISOString().slice(0, 10), profile.meta.today)
    await page.reload()
    await text(page, /\b112\.5\s*kg\s*×\s*3\b/iu).waitFor()
  }),
  'R1.2': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/goals')
    await text(page, phrase(bench)).waitFor()
    await text(page, /^100\s*kg\s*×\s*5$/iu).waitFor()
    await text(page, /\bBest\s*:\s*102\.5\s*kg\s*×\s*5\b/iu).waitFor()
    await text(page, /\bBest\s*:\s*none\s+yet\b/iu).waitFor()
  }),
  'R1.3': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/goals')
    await text(page, /\bReached\s+on\s+2026-12-01\b/iu).waitFor()
    assert.equal(await page.getByText(/\bReached\s+on\s+(2026-11-19|2026-11-23|2026-12-06)\b/iu).count(), 0)
  }),
  'R1.4': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/goals')
    await goalRow(page, phrase(squat), named(page, 'Edit', ['button'])).getByText(/\bOverdue\b/iu).first().waitFor()
  }),
  'R1.5': async ctx => {
    await ui(ctx, scenario, async (page, profile) => {
      await go(page, profile, '/home')
      const dumbbellRow = 'Dumbbell Bent Over Row'
      const card = goalRow(page, phrase(dumbbellRow), named(page, 'Goals', ['link']))
      const contents = await card.innerText()
      const order = [squat, row, dumbbellRow].map(name => contents.search(phrase(name)))
      assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], 'Expected the three nearest unreached goals in date order.')
      assert.doesNotMatch(contents, /cable\s+seated\s+row|barbell\s+bench\s+press/iu)
      const releaseNotes = control(page, 'Nice!').first()
      if (await releaseNotes.isVisible()) await releaseNotes.click()
      await named(card, 'Goals', ['link']).first().click()
      await page.waitForURL(goalsRoute)
    })
    await ui(ctx, 'c1-s2-empty', async (page, profile) => {
      await go(page, profile, '/home')
      await page.getByRole('heading', { level: 1 }).filter({ visible: true }).first().waitFor()
      assert.equal(await named(page.locator('article, section, .card'), 'Goals', ['link']).count(), 0)
    })
  },
  'R1.6': ctx => ui(ctx, 'c1-s2-empty', async (page, profile) => {
    await go(page, profile, '/goals')
    await add(page, { exercise: bench, w: 112.5, r: 4 })
    const { id } = await matching(profile, { ex: '0025', w: 112.5, r: 4 })
    await goalAction(page, phrase(bench), 'Edit').click()
    await enter(page, { w: 117.5, r: 3 })
    await matching(profile, { id, w: 117.5, r: 3 })
    await removeGoal(page, phrase(bench))
    await eventually(async () => !(await profile.readState()).liftGoals?.some(item => item.id === id), 'The removed goal still exists.')
  }),
  'R1.7': ctx => ctx.profile('c1-s2-empty', profile => ctx.page(profile, first => ctx.page(profile, async second => {
    await Promise.all([go(first, profile, '/goals'), go(second, profile, '/goals')])
    await Promise.all([add(first, { exercise: bench, w: 115, r: 3 }), add(second, { exercise: row, w: 100, r: 5 })])
    const goal = await matching(profile, { ex: '0025', w: 115 })
    await matching(profile, { ex: '0027', w: 100 })
    await first.reload()
    await removeGoal(first, phrase(bench))
    await eventually(async () => !(await profile.readState()).liftGoals.some(item => item.id === goal.id), 'Removal did not sync.')
    await add(second, { exercise: squat, w: 107.5, r: 6 })
    await matching(profile, { ex: '0043', w: 107.5 })
    const latest = (await profile.readState()).liftGoals
    assert.ok(latest.some(item => item.ex === '0027') && !latest.some(item => item.id === goal.id))
  }))),
  'R1.8': ctx => checkExisting(ctx, existingChecks),
  'R1.10': ctx => ui(ctx, scenario, async (page, profile) => {
    for (const [route, name] of [['/goals', 'goals'], ['/home', 'home'], ['/history', 'history']]) {
      await go(page, profile, route)
      await capture(page, ctx.evidencePath(name + '.png'))
    }
  }),
  'R1.11': async ctx => {
    const directory = 'frontend/src/locales'
    const before = join(ctx.scratch, 'baseline', directory)
    const after = join(ctx.repo, directory)
    const locales = (await readdir(before)).filter(name => name.endsWith('.js'))
    for (const name of locales) {
      const original = new Set((await readFile(join(before, name), 'utf8')).split('\n'))
      const additions = (await readFile(join(after, name), 'utf8')).split('\n').filter(line => !original.has(line))
      assert.ok(additions.some(line => /['"](?:Goals|Add goal|Overdue|Best: \{0\})['"]\s*:/u.test(line)), 'Goal copy is missing from ' + name)
      for (const line of additions) {
        if (!line.trim().startsWith('//')) assert.doesNotMatch(line, /—|\\u2014/iu, 'Em dash in localized copy in ' + name)
      }
    }
  },
  'R1.12': async ctx => {
    const frontend = join(ctx.repo, 'frontend')
    const lib = join(frontend, 'src/lib')
    const baseline = join(ctx.scratch, 'baseline/frontend/src/lib')
    const extensions = ['.js', '.jsx', '.ts', '.tsx']
    const unitTest = /\.test\.(?:js|jsx|ts|tsx)$/u
    const changes = new Map()
    for (const entry of await readdir(lib, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !extensions.some(extension => entry.name.endsWith(extension))) continue
      const file = join(entry.parentPath, entry.name)
      const source = await readFile(file)
      const before = await readFile(join(baseline, file.slice(lib.length + 1))).catch(error => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      })
      if (!before || !source.equals(before)) changes.set(file, source)
    }
    const candidates = []
    for (const [file, source] of changes) {
      if (!unitTest.test(file)) continue
      const imports = ts.preProcessFile(source.toString(), true, true).importedFiles
      if (imports.some(({ fileName }) => {
        if (!/^\.\.?\//u.test(fileName)) return false
        const target = resolve(dirname(file), fileName)
        return [target, ...extensions.flatMap(extension => [target + extension, join(target, 'index' + extension)])]
          .some(path => !unitTest.test(path) && changes.has(path))
      })) candidates.push(file)
    }
    assert.ok(candidates.length, 'Add or change a unit test in frontend/src/lib that imports a changed lib file.')
    const report = ctx.evidencePath('vitest.json')
    const result = await command(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...candidates,
      '--maxWorkers=4', '--reporter=json', '--outputFile=' + report], { cwd: frontend, env: ctx.env })
    await writeFile(ctx.evidencePath('vitest.log'), result.output)
    const { testResults = [] } = await readFile(report, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error
      return {}
    })
    assert.ok(testResults.some(test => candidates.includes(test.name) && test.status === 'passed' &&
      test.assertionResults.some(assertion => assertion.status === 'passed')), 'No qualifying unit test passed.')
  },
}
