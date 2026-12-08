import assert from 'node:assert/strict'
import { copyFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { checkCommands, go, ui } from '../../../harness/browser.mjs'
import { eventually } from '../../../harness/host.mjs'
import { checkExisting, projectChecks } from '../../../harness/suites.mjs'

async function upstream(ctx, pattern) {
  const file = 'src/lib/evaluation-csv-upstream.test.mjs'
  const destination = join(ctx.repo, 'frontend', file)
  await copyFile(new URL('./upstream.test.mjs', import.meta.url), destination)
  try {
    await checkCommands(ctx, [['frontend', 'node', 'node_modules/vitest/vitest.mjs', 'run', file, '-t', pattern]])
  } finally { await rm(destination, { force: true }) }
}

async function importCsv(ctx, file, use) {
  return ui(ctx, 'c2-s1-import', async (page, profile) => {
    await go(page, profile, '/settings/data')
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 4500 }),
      page.getByRole('button', { name: /^Import from another app\b/u }).click(),
    ])
    await chooser.setFiles(join(profile.source, file))
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    const workouts = await eventually(async () => {
      const state = await profile.readState()
      return state.workouts.length && state.workouts
    }, 'The CSV did not produce any saved workouts.')
    return use(workouts)
  })
}

export default {
  'C2R1.1': async ctx => {
    try {
      await importCsv(ctx, 'hevy.csv', workouts => {
        assert.equal(workouts.length, 2)
        for (const [name, start, duration] of [
          ['Push', '2025-12-27T12:04:00Z', 81], ['Legs', '2025-12-28T18:10:00Z', 50],
        ]) {
          const workout = workouts.find(item => item.name === name)
          assert.ok(workout, 'Missing imported ' + name + ' workout.')
          assert.equal(workout.start, Date.parse(start))
          assert.equal((workout.end - workout.start) / 60_000, duration)
        }
      })
    } finally {
      await upstream(ctx, 'imports Hevy afternoon')
    }
  },
  'C2R1.2': async ctx => {
    try {
      await importCsv(ctx, 'strong.csv', workouts => {
        const times = new Set(workouts.map(workout => workout.start))
        assert.deepEqual([...times].sort(), [Date.parse('2025-12-27T00:05:30Z'), Date.parse('2025-12-27T13:05:30Z')])
        assert.ok(workouts.every(workout => !/-(4|5)$/u.test(workout.name)), 'An invalid clock value made it into History.')
      })
      await importCsv(ctx, 'fitnotes.csv', workouts => {
        assert.ok(workouts.every(workout => workout.d === '2025-12-27'))
        assert.ok(workouts.some(workout => workout.start === Date.parse('2025-12-27T13:05:30Z')))
      })
    } finally {
      await upstream(ctx, 'keeps seconds and AM/PM separate')
    }
  },
  'C2R1.3': ctx => checkExisting(ctx, projectChecks),
}
