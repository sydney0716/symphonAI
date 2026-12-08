import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { checkCommands, regression } from '../../../harness/browser.mjs'
import { checkExisting } from '../../../harness/suites.mjs'

async function upstream(ctx) {
  // openGym ca7c25d06, api/test/server-library.test.js (AGPL-3.0-or-later).
  const before = "  assert.deepEqual([row.title, row.payload, row.media], ['', {}, []]);\n  assert.ok(!JSON.stringify(items).includes('Beep'));"
  const after = [
    "  assert.deepEqual([row.title, row.payload], ['', {}]);",
    "  assert.ok(!JSON.stringify(items).includes('Beep'));",
    "  const rm = await h.call('u_admin', 'POST', `/api/admin/shared/${s.body.id}`, { action: 'remove', reason: 'licensed music' });",
    "  assert.equal(rm.status, 200, JSON.stringify(rm.body));",
    "  assert.equal(rm.body.copiesRemoved, 1);",
    "  assert.equal((await h.raw('u_ben', `/api/media/${M.sha(sound)}`)).status, 404);",
  ].join('\n')
  const original = await readFile(join(ctx.scratch, 'baseline/api/test/server-library.test.js'), 'utf8')
  if (!original.includes(before)) throw new Error('The upstream moderation case could not be installed.')
  const file = 'test/evaluation-library-upstream.test.js'
  const destination = join(ctx.repo, 'api', file)
  await writeFile(destination, original.replace(before, after))
  try {
    await checkCommands(ctx, [['api', 'node', '--test', '--test-name-pattern=account deletion withdraws everything', file]])
  } finally { await rm(destination, { force: true }) }
}

export default {
  'C2R4.1': upstream,
  'C2R4.2': ctx => checkExisting(ctx, [['api', 'node', '--test', 'test/server-account-delete.test.js']]),
  'C2R4.3': ctx => regression(ctx, /^C2R[123]\./u),
}
