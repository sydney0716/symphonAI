import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { command, environment, requireSuccess } from './host.mjs'

const stillPasses = new Set([
  'R1.8', 'R2.7', 'R3.8', 'R4.8', 'C2R2.5', 'C2R3.6', 'C2R4.3',
])
const bugStageChecks = new Set(['C2R1.3', 'C2R4.2'])

function options(args) {
  const result = {}
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    if (flag in result) throw new Error('Duplicate validation option: ' + flag)
    if (flag === '--dry-run') result[flag] = true
    else if (['--chain', '--out', '--snapshot'].includes(flag) && args[index + 1] && !args[index + 1].startsWith('--')) {
      result[flag] = args[++index]
    } else throw new Error('Invalid validation option: ' + flag)
  }
  return result
}

export async function validateReferences(args, { run, stageConfig, tasks }) {
  const parsed = options(args)
  const chain = Number(parsed['--chain'])
  if (![1, 2].includes(chain)) throw new Error('Usage: run.mjs --validate --chain <1|2> [--dry-run] [--out <dir>] [--snapshot <dir>]')
  const baseline = await realpath(parsed['--snapshot'] ?? join(tasks, `repo/snapshots/chain-${chain}`))
  const out = resolve(parsed['--out'] ?? join(tasks, `../results/validate-chain-${chain}`))
  const rel = relative(baseline, out)
  if (!rel || !(rel === '..' || rel.startsWith('..' + sep))) throw new Error('Choose an output directory outside the starting snapshot.')
  const dry = parsed['--dry-run'] === true
  const stages = []
  for (let number = 1; number <= 4; number++) {
    const stage = await stageConfig(chain, number)
    stage.patch = join(stage.dir, 'reference/reference.patch')
    stages.push(stage)
  }
  if (!dry) await mkdir(out, { recursive: true })
  const scratch = await mkdtemp(join(tmpdir(), 'opengym-reference-'))
  const source = join(scratch, 'reference')
  const env = environment(scratch, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' })
  const git = async (cwd, ...args) => requireSuccess(await command('git', args, { cwd, env }), 'git ' + args[0])
  const summary = { chain, stages: [], passed: true }
  const encountered = new Map()
  const suiteCache = {}
  let blocked
  try {
    if (dry) console.log('Copy the Chain ' + chain + ' starting snapshot.')
    await git(scratch, 'clone', '--quiet', '--no-hardlinks', '--', baseline, source)
    for (const stage of stages) {
      const report = { stage: stage.stage, before: {}, after: {} }
      summary.stages.push(report)
      for (const req of stage.requirements) if (req.verify === 'test') encountered.set(req.id, stage.stage)
      const verify = async (when, failure) => {
        if (dry) {
          console.log('Stage ' + stage.stage + ': run stage and earlier tests ' + when + ' the reference.')
          return
        }
        let results
        let error = failure
        if (!error) {
          try {
            results = await run({
              chain, stage: stage.stage, source, baseline, out: join(out, `stage-${stage.stage}`, when),
              metadata: { changeSent: true }, suiteCache,
            })
          } catch (cause) { error = cause.message }
        }
        for (const [id, introduced] of encountered) {
          const beforeOwnStage = when === 'before' && introduced === stage.stage
          const expected = beforeOwnStage && bugStageChecks.has(id) ? 'pass or fail'
            : beforeOwnStage && !stillPasses.has(id) ? 'fail' : 'pass'
          const result = results?.[id] ?? { status: 'error', reason: error ?? 'No result was returned.' }
          report[when][id] = {
            expected, observed: result.status, reason: result.reason,
            matches: expected === 'pass or fail' ? ['pass', 'fail'].includes(result.status) : result.status === expected,
          }
          if (!report[when][id].matches) summary.passed = false
        }
      }
      await verify('before', blocked)
      if (!blocked) {
        try {
          await access(stage.patch)
          if (dry) console.log('Stage ' + stage.stage + ': apply ' + relative(tasks, stage.patch) + '.')
          await git(source, 'apply', '--index', stage.patch)
        } catch (error) {
          if (dry) throw error
          blocked = 'Reference patch could not be applied at stage ' + stage.stage + '. ' + error.message
        }
      }
      await verify('after', blocked)
    }
    if (dry) console.log('Write validation.json with before and after results for each test requirement.')
  } finally {
    if (!dry) await writeFile(join(out, 'validation.json'), JSON.stringify(summary, null, 2) + '\n')
    await rm(scratch, { recursive: true, force: true })
  }
  return summary.passed
}
