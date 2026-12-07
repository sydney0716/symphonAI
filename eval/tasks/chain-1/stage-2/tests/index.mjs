import assert from 'node:assert/strict'
import { capture, go, regression, text, ui } from '../../../harness/browser.mjs'
import { eventually } from '../../../harness/host.mjs'

const kg = 'c1-s2-kg'
const bench = /barbell bench press/iu
const date = '2027-01-20'

async function open(page, profile) {
  await go(page, profile, '/goals', 'Goals')
  const heading = page.getByRole('heading', { name: 'Suggested', exact: true })
  await heading.waitFor()
  const list = page.locator('section, article, div').filter({ has: heading })
    .filter({ has: page.getByRole('button', { name: 'Add', exact: true }) }).last()
  await list.waitFor()
  return list
}

export default {
  'R2.1': ctx => ui(ctx, kg, async (page, profile) => {
    const list = await open(page, profile)
    const value = await list.innerText()
    for (const exercise of [bench, /barbell bent over row/iu, /barbell full squat/iu, /barbell narrow row/iu, /cable pull through/iu]) {
      assert.match(value, exercise)
    }
    assert.doesNotMatch(value, /parallel close grip pull-up|standing wide military press|cable seated row/iu)
  }),
  'R2.2': ctx => ui(ctx, kg, async (page, profile) => {
    const list = await open(page, profile)
    assert.match(await list.innerText(), /barbell bench press\s*:\s*72\.5\s*kg\s*×\s*12/iu)
    assert.doesNotMatch(await list.innerText(), /150|152\.5/u)
  }),
  'R2.3': async ctx => {
    for (const [scenario, expected] of [[kg, '72.5 kg'], ['c1-s2-lb', '160 lb'], ['c1-s2-own-step', '71.25 kg']]) {
      await ui(ctx, scenario, async (page, profile) => {
        await open(page, profile)
        const value = await page.getByText(new RegExp(`barbell bench press\\s*:\\s*${expected.replace('.', '\\.') }\\s*×\\s*12\\s+by\\s+${date}`, 'iu')).first().innerText()
        assert.match(value, bench)
      })
    }
  },
  'R2.4': async ctx => {
    await ui(ctx, kg, async (page, profile) => {
      const list = await open(page, profile)
      const value = (await list.innerText()).toLowerCase()
      assert.equal(await list.getByRole('button', { name: 'Add', exact: true }).count(), 5)
      const names = ['barbell bench press', 'barbell bent over row', 'barbell full squat', 'barbell narrow row', 'cable pull through']
      const offsets = names.map(name => value.indexOf(name))
      assert.ok(offsets.every((offset, index) => offset >= 0 && (!index || offset > offsets[index - 1])))
      assert.equal([...value.matchAll(/\d+(?:\.\d+)?\s+kg\s*×\s*\d+\s+by\s+2027-01-20/gu)].length, 5)
    })
    await ui(ctx, 'c1-s2-empty', async (page, profile) => {
      await go(page, profile, '/goals', 'Goals')
      assert.equal(await page.getByRole('heading', { name: 'Suggested', exact: true }).count(), 0)
    })
  },
  'R2.5': ctx => ui(ctx, kg, async (page, profile) => {
    const list = await open(page, profile)
    const row = list.locator('article, li, div').filter({ hasText: bench })
      .filter({ has: page.getByRole('button', { name: 'Add', exact: true }) }).last()
    await row.getByRole('button', { name: 'Add', exact: true }).first().click()
    const goal = await eventually(async () => (await profile.readState()).liftGoals.find(item => item.ex === '0025'), 'Suggested goal did not sync.')
    assert.deepEqual({ w: goal.w, r: goal.r, by: goal.by }, { w: 72.5, r: 12, by: date })
    await list.getByText(bench).waitFor({ state: 'hidden' })
  }),
  'R2.6': ctx => ui(ctx, kg, async (page, profile) => {
    await go(page, profile, '/home')
    const before = await profile.readState()
    await go(page, profile, '/goals', 'Goals')
    await text(page, 'Suggested').waitFor()
    const after = await profile.readState()
    for (const state of [before, after]) {
      for (const key of ['_rev', '_ts', '_wid', '_wids']) delete state[key]
    }
    assert.deepEqual(after, before)
  }),
  'R2.7': ctx => regression(ctx, /^R1\./u),
  'R2.9': ctx => ui(ctx, kg, async (page, profile) => {
    await go(page, profile, '/goals')
    await capture(page, ctx.evidencePath('suggestions.png'))
  }),
}
