import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { checkCommands, regression } from '../../../harness/browser.mjs'
import { withMcp } from '../../../harness/mcp.mjs'

const scenario = 'c2-s3-progress'
const exercise = '0025'
const timeout = () => AbortSignal.timeout(5000)
const get = (profile, ex, token = profile.meta.token) => fetch(
  profile.api + '/api/token/progress?ex=' + encodeURIComponent(ex),
  { headers: { Authorization: 'Bearer ' + token }, signal: timeout() },
)
const brzycki = (w, r) => w * 36 / (37 - r)
const checkEstimate = (value, expected) => {
  assert.equal(typeof value, 'number')
  assert.ok(Math.abs(value - expected) <= 0.05 + Number.EPSILON, `Expected estimate ${expected}, got ${value}.`)
}

async function progress(profile) {
  const response = await get(profile, exercise)
  assert.equal(response.status, 200)
  return response.json()
}

async function restrictedToken(profile) {
  const headers = { Origin: profile.origin, 'Content-Type': 'application/json' }
  const login = await fetch(profile.api + '/api/login/password', {
    method: 'POST', headers, signal: timeout(),
    body: JSON.stringify({ name: profile.meta.name, password: profile.meta.password }),
  })
  if (!login.ok) throw new Error('Seed sign-in failed (' + login.status + ').')
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
  const response = await fetch(profile.api + '/api/tokens', {
    method: 'POST', headers: { ...headers, Cookie: cookie }, signal: timeout(),
    body: JSON.stringify({ name: 'Plans only', scopes: { plans: 'view' }, days: 0 }),
  })
  if (!response.ok) throw new Error('Could not mint a plans-only fixture token (' + response.status + ').')
  return (await response.json()).token
}

export default {
  'C2R3.1': ctx => ctx.profile(scenario, async profile => {
    const result = await progress(profile)
    assert.equal(result.ex, exercise)
    assert.match(result.name, /^barbell bench press$/iu)
    assert.equal(result.unit, 'kg')
    assert.deepEqual({ w: result.best?.w, r: result.best?.r, date: result.best?.date }, { w: 70, r: 12, date: '2026-12-06' })
    checkEstimate(result.best.e1rm, brzycki(70, 12))
    assert.ok(Array.isArray(result.weeks))
    const empty = await get(profile, '0027')
    assert.equal(empty.status, 200)
    assert.equal((await empty.json()).best, null)
  }),
  'C2R3.2': ctx => ctx.profile(scenario, async profile => {
    const { weeks } = await progress(profile)
    const expected = new Map([
      ['2026-09-20', brzycki(75, 4)], ['2026-10-11', brzycki(82.5, 5)],
      ['2026-11-01', brzycki(90, 4)], ['2026-11-29', 100], ['2026-12-06', brzycki(70, 12)],
    ])
    assert.equal(weeks.length, 12)
    for (const [index, week] of weeks.entries()) {
      const day = new Date(Date.parse('2026-09-20') + index * 7 * 86400_000).toISOString().slice(0, 10)
      assert.equal(week.week, day)
      if (expected.has(day)) checkEstimate(week.e1rm, expected.get(day))
      else assert.equal(week.e1rm, null)
    }
  }),
  'C2R3.3': ctx => ctx.profile(scenario, async profile => {
    assert.equal((await get(profile, exercise, await restrictedToken(profile))).status, 403)
    assert.equal((await get(profile, 'unknown-evaluation-exercise')).status, 404)
  }),
  'C2R3.4': async ctx => {
    const spec = await readFile(join(ctx.repo, 'api/openapi.yaml'), 'utf8')
    assert.match(spec, /^ {2}\/api\/token\/progress:\s*\r?\n {4}get:/mu)
    await checkCommands(ctx, [['api', 'node', '--test', 'test/openapi-routes.test.js', 'test/routes.test.js']])
  },
  'C2R3.5': ctx => ctx.profile(scenario, async profile => {
    const expected = await progress(profile)
    await withMcp(ctx.repo, { ...profile.env, OPENGYM_DATA: profile.env.DATA_DIR, OPENGYM_UID: profile.meta.uid }, async request => {
      const list = await request('tools/list', {})
      assert.ok(list.tools.some(tool => tool.name === 'get_exercise_progress'))
      for (const value of [exercise, expected.name]) {
        const result = await request('tools/call', { name: 'get_exercise_progress', arguments: { exercise: value } })
        assert.equal(Boolean(result.isError), false)
        const actual = result.structuredContent ?? JSON.parse(result.content.find(item => item.type === 'text').text)
        for (const key of ['ex', 'name', 'unit', 'best', 'weeks']) assert.deepEqual(actual[key], expected[key])
      }
    })
  }),
  'C2R3.6': ctx => regression(ctx, /^C2R[12]\./u),
}
