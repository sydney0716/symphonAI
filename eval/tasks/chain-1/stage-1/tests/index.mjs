import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { capture, control, go, text, ui } from '../../../harness/browser.mjs'
import { checkExisting, existingChecks } from '../../../harness/suites.mjs'
import { command, eventually } from '../../../harness/host.mjs'

const ts = createRequire(import.meta.url)('typescript')
const scenario = 'c1-s1-goals'
const bench = 'Barbell Bench Press'
const squat = 'Barbell Full Squat'
const row = 'Barbell Bent Over Row'
const editable = 'input:not([readonly]):is(:not([type]), [type=text], [type=number], [type=search], [type=tel]), textarea:not([readonly]), [contenteditable]:not([contenteditable=false])'

async function pickExercise(page, exercise) {
  const name = /\b(?:exercise|lift)\b/iu
  const field = control(page, name).or(page.getByLabel(name).and(page.locator('select, ' + editable))
    .filter({ visible: true })).first()
  const kind = await field.evaluate(el => el.matches('select') ? 'select'
    : el.matches(editable) ? 'search' : 'picker', editable)
  if (kind === 'select') {
    const options = await field.getByRole('option').allTextContents()
    const label = options.find(value => value.toLowerCase() === exercise.toLowerCase())
    assert.ok(label, 'The goal exercise is missing from the picker: ' + exercise)
    await field.selectOption({ label })
    return
  }
  if (kind === 'search') await field.fill(exercise)
  else await field.click()
  const dialog = page.getByRole('dialog').filter({ visible: true }).last()
  const scope = await dialog.isVisible() ? dialog : page
  const choice = scope.getByText(new RegExp(`^${exercise}$`, 'iu')).filter({ visible: true })
    .or(control(scope, new RegExp(`^(?:${exercise}\\b|Add [“"]?${exercise}[”"]?$)`, 'iu'))).first()
  if (kind === 'picker') {
    const search = control(scope, /search/iu, ['searchbox', 'textbox'])
      .or(scope.getByPlaceholder(/search/iu)).and(scope.locator(editable)).filter({ visible: true }).first()
    await search.or(choice).first().waitFor()
    if (await search.isVisible()) await search.fill(exercise)
  }
  await choice.click()
}

async function enterDate(page, by) {
  const name = /^(?:by|target date|date|goal date|reach by|pick a day)\b/iu
  const input = page.getByLabel(name).and(page.locator('input[type=date]')).filter({ visible: true })
  const field = control(page, name)
  await input.or(field).first().waitFor()
  if (await input.count()) {
    await input.first().fill(by)
    return
  }
  if (await field.first().evaluate(el => el.matches('input:not([readonly]),textarea:not([readonly])'))) {
    await field.first().fill(by)
    return
  }
  await field.first().click()
  const monthPicker = control(page, /, Pick a month$/iu).first()
  await monthPicker.click()
  const year = Number(by.slice(0, 4))
  const yearGroup = page.getByRole('group', { name: /^\d{4}$/u }).filter({ visible: true }).first()
  const currentYear = Number(await yearGroup.getAttribute('aria-label'))
  for (let count = 0; count < Math.abs(year - currentYear); count++) {
    await control(page, year > currentYear ? 'Next year' : 'Previous year').first().click()
  }
  const date = new Date(by + 'T12:00:00Z')
  const month = date.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
  await control(yearGroup, month).first().click()
  const day = date.toLocaleDateString('en-GB', {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  })
  await control(page.getByRole('group', { name: month, exact: true }), day).first().click()
}

async function enter(page, { exercise, w, r, by }) {
  if (exercise) await pickExercise(page, exercise)
  for (const [name, value] of [[/^(target )?weight\b/iu, w], [/^(target )?reps\b/iu, r]]) {
    await page.getByLabel(name).or(control(page, name, ['textbox', 'spinbutton']))
      .and(page.locator(editable)).filter({ visible: true }).first().fill(String(value))
  }
  if (by) await enterDate(page, by)
  await control(page, /^save( goal)?$|^add goal$/iu).last().click()
}

async function add(page, goal) {
  await control(page, /^add( a)? goal$|^new goal$/iu).first().click()
  await enter(page, goal)
}

function goalRow(page, exercise, companion) {
  return page.locator('article, li, section, div, tr, button, [role=row], [role=listitem]')
    .filter({ has: page.getByText(exercise) }).filter({ has: companion }).last()
}

async function editGoal(page, exercise) {
  const name = /\bedit\b/iu
  const edit = control(goalRow(page, exercise, control(page, name)), name).first()
  await edit.or(text(page, exercise)).first().waitFor()
  if (await edit.isVisible()) await edit.click()
  else await text(page, exercise).click()
}

async function removeGoal(page, exercise) {
  const name = /\b(?:remove|delete)\b/iu
  const remove = control(goalRow(page, exercise, control(page, name)), name).first()
  await remove.or(text(page, exercise)).first().waitFor()
  if (!await remove.isVisible()) await editGoal(page, exercise)
  const dialog = page.getByRole('dialog').filter({ visible: true }).last()
  const action = await remove.isVisible() ? remove : control(await dialog.isVisible() ? dialog : page, name).first()
  const editor = await action.evaluateHandle(el => el.closest('dialog, [role=dialog]'))
  const accept = dialog => dialog.accept()
  page.once('dialog', accept)
  try {
    await action.click()
    const confirm = control(dialog, name).first()
    if (await confirm.isVisible() && await confirm.evaluate((el, editor) => el.closest('dialog, [role=dialog]') !== editor, editor)) {
      await confirm.click()
    }
  } finally {
    page.off('dialog', accept)
    await editor.dispose()
  }
}

function matching(profile, value) {
  return eventually(async () => (await profile.readState()).liftGoals?.find(goal =>
    Object.entries(value).every(([key, item]) => item === goal[key])), 'The expected goal did not sync.')
}

export default {
  'R1.1': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/goals', 'Goals')
    const by = '2027-02-03'
    await add(page, { exercise: bench, w: 112.5, r: 3, by })
    const saved = await matching(profile, { ex: '0025', w: 112.5, r: 3, by })
    assert.ok(typeof saved.id === 'string' && saved.id)
    assert.ok(Number.isFinite(saved.created))
    assert.equal(new Date(saved.created).toISOString().slice(0, 10), profile.meta.today)
    await page.reload()
    await text(page, /112\.5\s*kg\s*×\s*3/u).waitFor()
  }),
  'R1.2': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/goals', 'Goals')
    await text(page, /^barbell bench press$/iu).waitFor()
    await text(page, /^100\s*kg\s*×\s*5$/u).waitFor()
    await text(page, /Best:\s*102\.5\s*kg\s*×\s*5/u).waitFor()
    await text(page, 'Best: none yet').waitFor()
  }),
  'R1.3': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/goals', 'Goals')
    await text(page, 'Reached on 2026-12-01').waitFor()
    assert.equal(await page.getByText(/Reached on (2026-11-19|2026-11-23|2026-12-06)/u).count(), 0)
  }),
  'R1.4': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/goals', 'Goals')
    await goalRow(page, /^barbell full squat$/iu, page.getByText(/^Best:/u)).getByText('Overdue', { exact: true }).waitFor()
  }),
  'R1.5': async ctx => {
    await ui(ctx, scenario, async (page, profile) => {
      await go(page, profile, '/home')
      const heading = page.getByRole('heading', { name: 'Goals', exact: true })
      const card = goalRow(page, /^dumbbell bent over row$/iu, heading)
      const contents = (await card.innerText()).toLowerCase()
      const order = [squat, row, 'Dumbbell Bent Over Row'].map(name => contents.indexOf(name.toLowerCase()))
      assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], 'Expected the three nearest unreached goals in date order.')
      assert.doesNotMatch(contents, /cable seated row|barbell bench press/u)
      const link = card.locator('a[href="/goals"], a[href="#/goals"], a[href="/#/goals"]').filter({ visible: true }).first()
      const goalControl = control(card, /\bgoals?\b/iu, ['link', 'button']).first()
      const releaseNotes = control(page, 'Nice!').first()
      if (await releaseNotes.isVisible()) await releaseNotes.click()
      const destination = await link.isVisible() ? link : await goalControl.isVisible() ? goalControl
        : card.getByRole('link').or(card.getByRole('button')).filter({ visible: true }).first()
      await destination.click()
      await page.waitForURL(url => url.pathname === '/goals' || url.hash === '#/goals')
    })
    await ui(ctx, 'c1-s2-empty', async (page, profile) => {
      await go(page, profile, '/home')
      await text(page, /Hi Evaluation Fixture/iu).waitFor()
      assert.equal(await page.getByRole('heading', { name: 'Goals', exact: true }).count(), 0)
      assert.equal(await control(page.locator('article, section, .card'), 'Goals', ['link', 'button']).count(), 0)
    })
  },
  'R1.6': ctx => ui(ctx, 'c1-s2-empty', async (page, profile) => {
    await go(page, profile, '/goals', 'Goals')
    await add(page, { exercise: bench, w: 112.5, r: 4 })
    const { id } = await matching(profile, { ex: '0025', w: 112.5, r: 4 })
    await editGoal(page, /^barbell bench press$/iu)
    await enter(page, { w: 117.5, r: 3 })
    await matching(profile, { id, w: 117.5, r: 3 })
    await removeGoal(page, /^barbell bench press$/iu)
    await eventually(async () => !(await profile.readState()).liftGoals?.some(item => item.id === id), 'The removed goal still exists.')
  }),
  'R1.7': ctx => ctx.profile('c1-s2-empty', profile => ctx.page(profile, first => ctx.page(profile, async second => {
    await Promise.all([go(first, profile, '/goals', 'Goals'), go(second, profile, '/goals', 'Goals')])
    await Promise.all([add(first, { exercise: bench, w: 115, r: 3 }), add(second, { exercise: row, w: 100, r: 5 })])
    const goal = await matching(profile, { ex: '0025', w: 115 })
    await matching(profile, { ex: '0027', w: 100 })
    await first.reload()
    await removeGoal(first, /^barbell bench press$/iu)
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
    await ui(ctx, scenario, async (page, profile) => {
      await go(page, profile, '/goals', 'Goals')
      assert.doesNotMatch(await page.locator('main').or(page.locator('body')).last().innerText(), /—/u)
    })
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
    const changes = new Map()
    for (const entry of await readdir(lib, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const file = join(entry.parentPath, entry.name)
      const source = await readFile(file)
      const before = await readFile(join(baseline, file.slice(lib.length + 1))).catch(error => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      })
      if (!before || !source.equals(before)) changes.set(file, source)
    }
    const candidates = []
    for (const [file, source] of changes) {
      if (!file.endsWith('.test.js')) continue
      const imports = ts.preProcessFile(source.toString(), true, true).importedFiles
      if (imports.some(({ fileName }) => {
        if (!/^\.\.?\//u.test(fileName)) return false
        const target = resolve(dirname(file), fileName)
        return [target, target + '.js', join(target, 'index.js')]
          .some(path => path !== file && !path.endsWith('.test.js') && changes.has(path))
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
