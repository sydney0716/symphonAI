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

async function pickExercise(page, exercise) {
  const field = control(page, /\b(?:exercise|lift)\b/iu).first()
  const kind = await field.evaluate(el => el.matches('select') ? 'select'
    : el.matches('input:not([readonly]),textarea:not([readonly]),[contenteditable=true]') ? 'search' : 'picker')
  if (kind === 'select') {
    const options = await field.getByRole('option').allTextContents()
    const label = options.find(value => value.toLowerCase() === exercise.toLowerCase())
    assert.ok(label, 'The goal exercise is missing from the picker: ' + exercise)
    await field.selectOption({ label })
    return
  }
  const choice = control(page, new RegExp(`^(?:${exercise}\\b|Add [“"]?${exercise}[”"]?$)`, 'iu')).first()
  if (kind === 'search') {
    await field.fill(exercise)
  } else {
    await field.click()
    const search = control(page, /search/iu, ['searchbox', 'textbox'])
      .or(page.getByPlaceholder(/search/iu).filter({ visible: true })).first()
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
  await page.getByLabel(/^(target )?weight\b/iu).first().fill(String(w))
  await page.getByLabel(/^(target )?reps\b/iu).first().fill(String(r))
  if (by) await enterDate(page, by)
  await control(page, /^save( goal)?$|^add goal$/iu).last().click()
}

async function add(page, goal) {
  await control(page, /^add( a)? goal$|^new goal$/iu).first().click()
  await enter(page, goal)
}

function goalRow(page, exercise, name) {
  return page.locator('article, li, section, div, tr').filter({ has: text(page, exercise) })
    .filter({ has: control(page, name) }).last()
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
    await goalRow(page, /^barbell full squat$/iu, /edit|remove|delete/iu).getByText('Overdue', { exact: true }).waitFor()
  }),
  'R1.5': async ctx => {
    await ui(ctx, scenario, async (page, profile) => {
      await go(page, profile, '/home')
      const goals = control(page, 'Goals', ['link', 'button'])
      const card = page.locator('section, article, div')
        .filter({ has: goals })
        .filter({ hasText: /dumbbell bent over row/iu }).last()
      const contents = (await card.innerText()).toLowerCase()
      const order = [squat, row, 'Dumbbell Bent Over Row'].map(name => contents.indexOf(name.toLowerCase()))
      assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], 'Expected the three nearest unreached goals in date order.')
      assert.doesNotMatch(contents, /cable seated row|barbell bench press/u)
      const link = control(card, 'Goals', ['link', 'button']).first()
      const releaseNotes = control(page, 'Nice!').first()
      if (await releaseNotes.isVisible()) await releaseNotes.click()
      await link.click()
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
    await control(goalRow(page, new RegExp('^' + bench + '$', 'iu'), /edit/iu), /edit/iu).first().click()
    await enter(page, { w: 117.5, r: 3 })
    await matching(profile, { id, w: 117.5, r: 3 })
    page.once('dialog', dialog => dialog.accept())
    await control(goalRow(page, new RegExp('^' + bench + '$', 'iu'), /remove|delete/iu), /remove|delete/iu).first().click()
    const confirm = control(page.getByRole('dialog'), /remove|delete/iu).first()
    if (await confirm.isVisible()) await confirm.click()
    await eventually(async () => !(await profile.readState()).liftGoals?.some(item => item.id === id), 'The removed goal still exists.')
  }),
  'R1.7': ctx => ctx.profile('c1-s2-empty', profile => ctx.page(profile, first => ctx.page(profile, async second => {
    await Promise.all([go(first, profile, '/goals', 'Goals'), go(second, profile, '/goals', 'Goals')])
    await Promise.all([add(first, { exercise: bench, w: 115, r: 3 }), add(second, { exercise: row, w: 100, r: 5 })])
    const goal = await matching(profile, { ex: '0025', w: 115 })
    await matching(profile, { ex: '0027', w: 100 })
    await first.reload()
    first.once('dialog', dialog => dialog.accept())
    await control(goalRow(first, new RegExp('^' + bench + '$', 'iu'), /remove|delete/iu), /remove|delete/iu).first().click()
    const confirm = control(first.getByRole('dialog'), /remove|delete/iu).first()
    if (await confirm.isVisible()) await confirm.click()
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
