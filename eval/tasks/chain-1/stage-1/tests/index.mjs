import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { capture, go, text, ui } from '../../../harness/browser.mjs'
import { checkExisting, existingChecks } from '../../../harness/suites.mjs'
import { eventually } from '../../../harness/host.mjs'

const scenario = 'c1-s1-goals'
const bench = 'Barbell Bench Press'
const squat = 'Barbell Full Squat'
const row = 'Barbell Bent Over Row'

async function enter(page, { exercise, w, r, by }) {
  if (exercise) {
    const select = page.getByRole('combobox', { name: /^exercise\b/iu }).and(page.locator('select')).first()
    const picker = page.getByRole('button', { name: /^(choose|pick|select)\b.*\b(exercise|lift)\b/iu }).first()
    await select.or(picker).first().waitFor()
    if (await select.count()) {
      const options = await select.locator('option').allTextContents()
      const label = options.find(value => value.toLowerCase() === exercise.toLowerCase())
      assert.ok(label, 'The goal exercise is missing from the picker: ' + exercise)
      await select.selectOption({ label })
    } else {
      await picker.click()
      const search = page.getByRole('searchbox').or(page.getByPlaceholder(/search/iu)).first()
      if (await search.isVisible()) await search.fill(exercise)
      await page.getByRole('button', { name: new RegExp(exercise, 'iu') }).first().click()
    }
  }
  await page.getByLabel(/^(target )?weight\b/iu).first().fill(String(w))
  await page.getByLabel(/^(target )?reps\b/iu).first().fill(String(r))
  if (by) await page.getByLabel(/^(by|target date|date|goal date|reach by)\b/iu).first().fill(by)
  await page.getByRole('button', { name: /^save( goal)?$|^add goal$/iu }).last().click()
}

async function add(page, goal) {
  await page.getByRole('button', { name: /^add( a)? goal$|^new goal$/iu }).first().click()
  await enter(page, goal)
}

function goalRow(page, exercise, control) {
  return page.locator('article, li, section, div').filter({ has: text(page, exercise) })
    .filter({ has: page.getByRole('button', { name: control }) }).last()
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
    await text(page, /^Best:\s*none yet$/iu).waitFor()
  }),
  'R1.3': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/goals', 'Goals')
    await text(page, 'Reached on 2026-12-01').waitFor()
    assert.equal(await page.getByText(/Reached on (2026-11-19|2026-11-23|2026-12-06)/u).count(), 0)
  }),
  'R1.4': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/goals', 'Goals')
    await goalRow(page, /^barbell full squat$/iu, /edit|remove/iu).getByText('Overdue', { exact: true }).waitFor()
  }),
  'R1.5': async ctx => {
    await ui(ctx, scenario, async (page, profile) => {
      await go(page, profile, '/home')
      const card = page.locator('section, article, div')
        .filter({ has: page.getByRole('link', { name: /goals/iu }) })
        .filter({ hasText: /dumbbell bent over row/iu }).last()
      const contents = (await card.innerText()).toLowerCase()
      const order = [squat, row, 'Dumbbell Bent Over Row'].map(name => contents.indexOf(name.toLowerCase()))
      assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], 'Expected the three nearest unreached goals in date order.')
      assert.doesNotMatch(contents, /cable seated row|barbell bench press/u)
      const link = card.getByRole('link', { name: 'Goals', exact: true })
      const releaseNotes = page.getByRole('button', { name: 'Nice!', exact: true })
      if (await releaseNotes.isVisible()) await releaseNotes.click()
      await link.click()
      await page.waitForURL(url => url.pathname === '/goals' || url.hash === '#/goals')
    })
    await ui(ctx, 'c1-s2-empty', async (page, profile) => {
      await go(page, profile, '/home')
      await text(page, /Hi Evaluation Fixture/iu).waitFor()
      assert.equal(await page.getByRole('heading', { name: 'Goals', exact: true }).count(), 0)
    })
  },
  'R1.6': ctx => ui(ctx, 'c1-s2-empty', async (page, profile) => {
    await go(page, profile, '/goals', 'Goals')
    await add(page, { exercise: bench, w: 112.5, r: 4 })
    const { id } = await matching(profile, { ex: '0025', w: 112.5, r: 4 })
    await goalRow(page, new RegExp('^' + bench + '$', 'iu'), /edit/iu).getByRole('button', { name: /edit/iu }).first().click()
    await enter(page, { w: 117.5, r: 3 })
    await matching(profile, { id, w: 117.5, r: 3 })
    page.once('dialog', dialog => dialog.accept())
    await goalRow(page, new RegExp('^' + bench + '$', 'iu'), /remove|delete/iu)
      .getByRole('button', { name: /remove|delete/iu }).first().click()
    const confirm = page.getByRole('dialog').getByRole('button', { name: /remove|delete/iu })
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
    await goalRow(first, new RegExp('^' + bench + '$', 'iu'), /remove|delete/iu)
      .getByRole('button', { name: /remove|delete/iu }).first().click()
    const confirm = first.getByRole('dialog').getByRole('button', { name: /remove|delete/iu })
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
}
