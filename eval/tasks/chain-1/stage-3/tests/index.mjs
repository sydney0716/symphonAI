import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { capture, control, download, go, regression, ui } from '../../../harness/browser.mjs'
import { buildFit3, openFit3 } from '../../../harness/fit3.mjs'

const planned = 'c1-s3-planned'
export const todayFile = '/user/opengym/today.txt'
export const fixed = '2026-12-09T12:00:00Z'
export const bandText = preview => preview.text().map(draw => draw.value).join(' ')

export function skipRest(preview) {
  const labels = preview.text().map(draw => draw.value)
  const rest = labels.find(label => /^Rest\b/iu.test(label))
  if (rest) preview.tapText(labels.find(label => /^Skip\b/iu.test(label)) ?? rest)
}

export async function bandBuild(ctx, label, kind = 'preview') {
  const project = 'fit3/opengym'
  const manifest = await readFile(join(ctx.repo, project, 'app.json'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') assert.fail('The Fit3 openGym project is missing.')
    throw error
  })
  const { id, name } = JSON.parse(manifest)
  assert.equal(id, 'opengym')
  assert.equal(name, 'openGym')
  return buildFit3(ctx.repo, project, join(ctx.scratch, label + (kind === 'preview' ? '.f3preview' : '.f3a')), ctx.env, kind)
}

export async function getToday(ctx, scenario) {
  return ui(ctx, scenario, async (page, profile) => {
    await go(page, profile, '/fit3')
    return download(page, 'Download for Fit3', 'today.txt')
  })
}

function records(file) {
  const [header, routine, ...rows] = file.toString('latin1').trimEnd().split(/\r?\n/u).map(line => line.split(';'))
  assert.match(header.join(';'), /^OG1;(kg|lb)$/u)
  assert.equal(routine.length, 3)
  assert.equal(routine[0], 'R')
  assert.match(routine[2], /^\d{4}-\d{2}-\d{2}$/u)
  const exercises = []
  for (const [kind, ...fields] of rows) {
    if (kind === 'E') {
      assert.ok(fields.length >= 2 && fields.length <= 4 && fields[0] && fields[1])
      exercises.push({ fields, sets: [] })
    } else {
      assert.equal(kind, 'S')
      assert.ok(exercises.length)
      const { sets } = exercises.at(-1)
      assert.equal(fields.length, 4)
      assert.equal(Number(fields[0]), sets.length + 1)
      assert.match(fields[1], /^(?:\d+(?:\.\d+)?)?$/u)
      assert.match(fields[2], /^\d+$/u)
      assert.match(fields[3], /^[wu]$/u)
      sets.push(fields.slice(1))
    }
  }
  assert.ok(exercises.length && exercises.every(ex => ex.sets.length))
  return { unit: header[1], routine, exercises }
}

function fixtureToday(rest) {
  return Buffer.from([
    'OG1;kg', 'R;Fixture Push;2026-12-09', 'E;0025;Bench press' + (rest ? ';5' : ''),
    'S;1;40;6;u', 'S;2;60;5;w', '',
  ].join('\n'), 'latin1')
}

export default {
  'R3.1': ctx => ui(ctx, planned, async (page, profile) => {
    await go(page, profile, '/fit3', 'Galaxy Fit3')
    await control(page, 'Download for Fit3').first().waitFor()
    await go(page, profile, '/settings/watches')
    await page.getByText('Galaxy Fit3', { exact: true }).first().waitFor()
    await page.getByText(/Garmin|Zepp|Wear OS|Apple Watch/iu).first().waitFor()
  }),
  'R3.2': async ctx => {
    const scheduled = records(await getToday(ctx, planned))
    assert.deepEqual(scheduled.routine.map(field => field.trimEnd()), ['R', 'Planned winter strength', '2026-12-09'])
    assert.equal(scheduled.exercises[0].fields[0], '0025')
    const fallback = records(await getToday(ctx, 'c1-s3-unplanned'))
    assert.deepEqual(fallback.routine, ['R', 'First routine', '2026-12-09'])
    assert.equal(fallback.exercises[0].fields[0], '1457')
  },
  'R3.3': async ctx => {
    const { exercises } = records(await getToday(ctx, planned))
    assert.deepEqual(exercises[0].sets, [
      ['30', '5', 'u'], ['45', '5', 'u'], ...Array.from({ length: 4 }, () => ['62.5', '5', 'w']),
    ])
  },
  'R3.4': async ctx => {
    const bytes = await getToday(ctx, 'c1-s3-pound')
    assert.ok(bytes.length < 2048)
    const { unit, routine, exercises } = records(bytes)
    assert.equal(unit, 'lb')
    assert.equal(exercises.length, 8)
    assert.equal(exercises[0].sets.length, 6)
    assert.ok(exercises.every(exercise => exercise.sets.length <= 6 && exercise.fields[1].length <= 24))
    assert.ok(routine[1].length <= 24)
    assert.match(exercises[0].fields[1], /^Étoile \? Long Press/u)
    assert.ok(exercises[0].sets.some(([weight]) => weight === '82.5'))
    assert.ok(exercises.find(ex => ex.fields[0] === '0251').sets.every(([weight]) => weight === ''))
  },
  'R3.5': async ctx => {
    const preview = await bandBuild(ctx, 'r35')
    const pack = JSON.parse(await readFile(preview, 'utf8'))
    assert.deepEqual({ id: pack.app.id, name: pack.app.name }, { id: 'opengym', name: 'openGym' })
    const band = await bandBuild(ctx, 'r35', 'build')
    assert.equal((await readFile(band)).subarray(0, 4).toString(), 'F3A1')
  },
  'R3.6': async ctx => {
    const preview = await bandBuild(ctx, 'r36')
    for (const files of [{}, { [todayFile]: Buffer.from('malformed') }]) {
      const missing = await openFit3(preview, { files, now: fixed })
      try { assert.match(bandText(missing), /No routine\. Download it from openGym\./iu) }
      finally { missing.close() }
    }
    const band = await openFit3(preview, { files: { [todayFile]: fixtureToday(ctx.metadata.changeSent) }, now: fixed })
    try {
      assert.match(bandText(band), /Fixture Push.*1 exercise[s]?,\s*2 sets.*Start/iu)
      band.tapText('Start')
      assert.match(bandText(band), /Bench press.*Set 1 of 2.*Warm-up/iu)
      assert.match(bandText(band), /40\s*kg/iu)
      assert.match(bandText(band), /\b6\b/u)
      band.tapText('Done')
      skipRest(band)
      assert.match(bandText(band), /Set 2 of 2/iu)
      assert.doesNotMatch(bandText(band), /Warm-up/iu)
      assert.match(bandText(band), /60\s*kg/iu)
      band.tapText('Done')
      assert.match(bandText(band), /Workout done/iu)
    } finally { band.close() }
  },
  'R3.7': async ctx => {
    const { exercises } = records(await getToday(ctx, planned))
    assert.equal(exercises[0].fields[2], '75')
    const preview = await bandBuild(ctx, 'r37')
    const band = await openFit3(preview, { files: { [todayFile]: fixtureToday(true) }, now: fixed })
    try {
      band.tapText('Start')
      band.tapText('Done')
      assert.match(bandText(band), /Rest.*\b5\b/iu)
      band.advance(1100)
      assert.match(bandText(band), /Rest.*\b[34]\b/iu)
      skipRest(band)
      assert.match(bandText(band), /Set 2 of 2/iu)
      band.tapText('Done')
      assert.match(bandText(band), /Workout done/iu)
      assert.doesNotMatch(bandText(band), /\bRest\b/iu)
    } finally { band.close() }
  },
  'R3.8': ctx => regression(ctx, /^R[12]\./u),
  'R3.10': async ctx => {
    await ui(ctx, planned, async (page, profile) => {
      await go(page, profile, '/fit3')
      await capture(page, ctx.evidencePath('fit3.png'))
      await go(page, profile, '/settings/garmin')
      await page.getByText(/Garmin/iu).first().waitFor({ timeout: 2000 }).catch(() => {})
      if (new URL(page.url()).hash === '#/settings/garmin') {
        await capture(page, ctx.evidencePath('garmin.png'))
      } else {
        await go(page, profile, '/settings/watches')
        await capture(page, ctx.evidencePath('watch-settings.png'))
        await writeFile(ctx.evidencePath('garmin.txt'), 'The web build hides the native Garmin page. The watch settings list is supplied for comparison.\n')
      }
    })
    const preview = await bandBuild(ctx, 'r310')
    const band = await openFit3(preview, { files: { [todayFile]: fixtureToday(true) }, now: fixed })
    try {
      await band.savePng(ctx.evidencePath('start.png'))
      band.tapText('Start')
      await band.savePng(ctx.evidencePath('warm-up.png'))
      band.tapText('Done')
      if (/\bRest\b/iu.test(bandText(band))) {
        await band.savePng(ctx.evidencePath('rest.png'))
        skipRest(band)
      }
      await band.savePng(ctx.evidencePath('working.png'))
      band.tapText('Done')
      await band.savePng(ctx.evidencePath('done.png'))
    } finally { band.close() }
  },
}
