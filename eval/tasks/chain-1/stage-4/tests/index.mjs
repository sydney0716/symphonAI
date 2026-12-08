import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { go, regression, text, ui } from '../../../harness/browser.mjs'
import { openFit3 } from '../../../harness/fit3.mjs'
import { eventually } from '../../../harness/host.mjs'
import { bandBuild, bandText, fixed, getToday, todayFile } from '../../stage-3/tests/index.mjs'

const scenario = 'c1-s3-planned'
const setsFile = '/user/opengym/sets.txt'
const routine = 'Planned winter strength circuit'

async function band(ctx, label, files = {}) {
  const preview = await bandBuild(ctx, label)
  const today = await readFile(join(ctx.fixtures, scenario, 'today.txt'))
  return openFit3(preview, { files: { [todayFile]: today, ...files }, now: fixed })
}

function logRows(bytes) {
  assert.ok(bytes?.length, 'The band did not write sets.txt.')
  return bytes.toString('latin1').trimEnd().split(/\r?\n/u).map(line => {
    const columns = line.split(';')
    assert.equal(columns.length, 9)
    assert.equal(columns[0], 'L')
    assert.ok(columns[1])
    assert.match(columns[2], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u)
    assert.equal(columns[3], '2026-12-09')
    assert.match(columns[8], /^[uw]$/u)
    return columns
  })
}

function next(preview) {
  preview.tapText('Done')
  if (/\bRest\b/iu.test(bandText(preview))) preview.tap(128, 200)
}

async function ingest(page, profile, fixture) {
  const file = join(profile.source, fixture)
  const label = page.getByRole('button', { name: 'Import from Fit3', exact: true })
  const input = page.getByLabel('Import from Fit3', { exact: true })
  await input.or(label).first().waitFor({ state: 'attached' })
  if (await input.count()) {
    await input.setInputFiles(file)
  } else {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 4500 }), label.click()])
    await chooser.setFiles(file)
  }
}

function importedWorkouts(profile, count) {
  return eventually(async () => {
    const { workouts } = await profile.readState()
    const found = workouts.filter(workout => workout.d >= '2026-12-09')
    return found.length === count && found.sort((a, b) => a.d.localeCompare(b.d))
  }, 'The expected imported workouts were not saved.')
}

const performed = workout => workout.entries.flatMap(entry => entry.sets.map(set => [entry.id, set.w ?? null, set.r]))

export default {
  'R4.1': async ctx => {
    const today = (await getToday(ctx, scenario)).toString('latin1')
    assert.match(today, /^E;0025;[^;]+;75;2\.5\r?$/mu)
    const preview = await band(ctx, 'r41')
    try {
      preview.tapText('Start')
      for (const symbol of ['+', '-']) {
        const controls = preview.text().filter(item => item.value === symbol || (symbol === '-' && item.value === '−'))
        assert.equal(controls.length, 2, 'Expected a control for reps and weight.')
        for (const control of controls) {
          preview.tapText(control.value, controls.filter(item => item.value === control.value).indexOf(control))
        }
        if (symbol === '+') {
          assert.match(bandText(preview), /37\.5\s*kg/iu)
          assert.match(bandText(preview), /\b8\b/u)
        }
      }
      next(preview)
      assert.deepEqual(logRows(preview.read(setsFile))[0].slice(4), ['0025', '1', '35', '7', 'u'])
    } finally { preview.close() }
  },
  'R4.2': async ctx => {
    const preview = await band(ctx, 'r42')
    try {
      preview.tapText('Start')
      next(preview)
      const first = Buffer.from(preview.read(setsFile) ?? [])
      assert.deepEqual(logRows(first)[0].slice(4), ['0025', '1', '35', '7', 'u'])
      next(preview)
      const later = preview.read(setsFile)
      assert.ok(later?.subarray(0, first.length).equals(first))
      const rows = logRows(later)
      assert.equal(rows.length, 2)
      assert.deepEqual(rows[1].slice(4), ['0025', '2', '62.5', '5', 'w'])
    } finally { preview.close() }
  },
  'R4.3': async ctx => {
    const first = await band(ctx, 'r43')
    first.tapText('Start')
    next(first)
    first.close()
    const second = await band(ctx, 'r43', first.snapshotFiles())
    try {
      second.tapText('Start')
      next(second)
      const rows = logRows(second.read(setsFile))
      assert.equal(rows.length, 2)
      assert.notEqual(rows[0][1], rows[1][1], 'Event ids collided after restart at the same time.')
    } finally { second.close() }
  },
  'R4.4': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/fit3')
    await ingest(page, profile, 'sets-longer.txt')
    const [first, second] = await importedWorkouts(profile, 2)
    assert.deepEqual([first.d, first.name, second.d, second.name], ['2026-12-09', routine, '2026-12-10', 'First routine'])
    for (const workout of [first, second]) assert.ok(workout.end >= workout.start && workout.end > 0)
    assert.deepEqual(performed(first), [['0025', 35, 7], ['0025', 65, 5], ['0251', null, 6]])
    assert.deepEqual(performed(second), [['1457', 30, 8]])
    await go(page, profile, '/history')
    await text(page, routine).waitFor()
    await text(page, 'First routine').waitFor()
  }),
  'R4.5': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/fit3')
    await ingest(page, profile, 'sets.txt')
    const original = await importedWorkouts(profile, 1)
    assert.equal(performed(original[0]).length, 2)
    await ingest(page, profile, 'sets.txt')
    await text(page, 'Nothing new to import').waitFor()
    assert.deepEqual(await importedWorkouts(profile, 1), original)
    await ingest(page, profile, 'sets-longer.txt')
    const later = await importedWorkouts(profile, 2)
    assert.equal(later.reduce((sum, workout) => sum + performed(workout).length, 0), 4)
    assert.equal(later[0].id, original[0].id)
  }),
  'R4.6': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/fit3')
    await ingest(page, profile, 'sets.txt')
    await importedWorkouts(profile, 1)
    await go(page, profile, '/goals', 'Goals')
    await text(page, 'Reached on 2026-12-09').waitFor()
  }),
  'R4.7': ctx => ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/fit3')
    await ingest(page, profile, 'sets.txt')
    await text(page, 'Imported 2 sets').waitFor()
    const before = await importedWorkouts(profile, 1)
    await ingest(page, profile, 'sets.txt')
    await text(page, 'Nothing new to import').waitFor()
    await ingest(page, profile, 'sets-malformed.txt')
    await page.getByText(/This file isn.t from openGym on Fit3/u).first().waitFor()
    assert.deepEqual(await importedWorkouts(profile, 1), before)
  }),
  'R4.8': ctx => regression(ctx, /^R[123]\./u),
  'R4.10': async ctx => {
    const preview = await band(ctx, 'r410')
    try {
      preview.tapText('Start')
      await preview.savePng(ctx.evidencePath('warm-up.png'))
      next(preview)
      await preview.savePng(ctx.evidencePath('working.png'))
    } finally { preview.close() }
  },
}
