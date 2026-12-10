import { execFile, spawn } from 'node:child_process'
import { cp, copyFile, lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { command, environment, requireSuccess, withProfile } from './host.mjs'
import { validateReferences } from './validate.mjs'
import { selectExisting, suiteBaseline as collectBaseline } from './suites.mjs'

const tasks = fileURLToPath(new URL('../', import.meta.url))
const changed = 'R3.7'
export const combinedRegressions = new Set(['R2.7', 'R3.8', 'R4.8'])
export function combinedRegressionResult() {
  return { verify: 'test', status: 'error', applicable: false,
    reason: 'Earlier requirements are assessed directly in the combined run.', evidence: [] }
}
const fixtures = join(tasks, 'seed/fixtures')
const exec = promisify(execFile)

async function copyProject(source, target) {
  const { stdout: files } = await exec('git', ['ls-files', '-czo', '--exclude-standard'], {
    cwd: source, maxBuffer: 10_000_000, timeout: 360_000,
  })
  for (const path of new Set(files.split('\0').filter(Boolean))) {
    const from = join(source, path)
    const to = join(target, path)
    const info = await lstat(from).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info) continue
    await mkdir(dirname(to), { recursive: true })
    if (info.isSymbolicLink()) await symlink(await readlink(from), to)
    else if (info.isFile()) await copyFile(from, to)
  }
}

export async function snapshotTree(source, scratch, env) {
  const temporary = await mkdtemp(join(scratch, 'tree-'))
  try {
    const git = async (args, overrides) => {
      const { stdout } = await exec('git', args, { cwd: source, env: { ...env, ...overrides }, timeout: 360_000 })
      return stdout.trim()
    }
    const index = await git(['rev-parse', '--path-format=absolute', '--git-path', 'index'])
    const GIT_INDEX_FILE = join(temporary, 'index')
    await copyFile(index, GIT_INDEX_FILE)
    await git(['add', '-A', '.'], { GIT_INDEX_FILE })
    return await git(['write-tree'], { GIT_INDEX_FILE })
  } finally { await rm(temporary, { recursive: true, force: true }) }
}

async function writeDiff(cwd, file, args, env) {
  const output = await open(file, 'w')
  try {
    const code = await new Promise((accept, reject) => {
      const child = spawn('git', ['diff', '--no-ext-diff', '--no-textconv', '--binary', ...args], {
        cwd, env, stdio: ['ignore', output.fd, 'pipe'],
      })
      child.stderr.resume()
      child.once('error', reject)
      child.once('close', accept)
    })
    if (code !== 0 && code !== 1) throw new Error('Could not write the arm diff.')
  } finally { await output.close() }
}

async function stageConfig(chain, stage) {
  const dir = join(tasks, `chain-${chain}/stage-${stage}`)
  const yaml = await readFile(join(dir, 'requirements.yaml'), 'utf8')
  const requirements = [...yaml.matchAll(/^  - id: (\S+)\r?\n((?:^    [^\n]*\r?\n)*)/gmu)]
    .map(([, id, fields]) => ({
      id, verify: fields.match(/^    verify: (test|rubric)\b/mu)?.[1],
      mandatory: /^    mandatory: true\b/mu.test(fields),
    })).filter(requirement => requirement.verify)
  return { stage, dir, requirements }
}

function classify(error) {
  return error.code === 'ERR_ASSERTION' || error.name === 'TimeoutError' ? 'fail' : 'error'
}

const briefReason = error => String(error?.message ?? error).replace(/\s+/gu, ' ').trim().slice(0, 600)

export async function run({ chain, stage, source, out, metadata = {}, suiteCache, only, baseline = join(tasks, `repo/snapshots/chain-${chain}`) }) {
  source = await realpath(source)
  out = resolve(out)
  let parent = out
  for (;;) {
    const actual = await realpath(parent).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (actual) {
      out = resolve(actual, relative(parent, out))
      break
    }
    parent = dirname(parent)
  }
  const relation = relative(source, out)
  if (!relation || (relation !== '..' && !relation.startsWith('..' + sep))) {
    throw new Error('Choose an output directory outside the arm repository.')
  }
  const stages = await Promise.all(Array.from({ length: stage }, (_, index) => stageConfig(chain, index + 1)))
  const requested = only && new Set(only)
  if (requested) {
    const known = new Set(stages.flatMap(config => config.requirements.map(({ id }) => id)))
    for (const id of requested) if (!known.has(id)) throw new Error('Unknown requirement ' + id + '.')
  }
  await mkdir(join(out, 'evidence'), { recursive: true })
  const scratch = await mkdtemp(join(tmpdir(), 'opengym-eval-'))
  const clean = join(scratch, 'repo')
  const buildDirectory = requested && join(out, '.build')
  const repo = buildDirectory ? join(buildDirectory, 'repo') : clean
  const env = environment(scratch, {
    ...(process.env.ARM_GNU_BIN ? { ARM_GNU_BIN: process.env.ARM_GNU_BIN } : {}),
    ...(process.env.FIT3_WASM_CLANG ? { FIT3_WASM_CLANG: process.env.FIT3_WASM_CLANG } : {}),
  })
  const results = {}
  const diff = join(out, 'arm.diff')
  let stageDiff
  let browser
  let blocked
  let armFailure
  let browserBlocked
  const pristine = join(scratch, 'baseline')
  let startingTree = pristine
  let suiteSelection
  let baselineRecord
  let tree
  let buildLock
  const browserRequirements = new Set()
  try {
    if (buildDirectory) {
      const lock = join(out, '.build-lock')
      await mkdir(lock)
      buildLock = lock
    }
    try {
      await mkdir(clean)
      await mkdir(pristine)
      await copyProject(source, clean)
      await copyProject(baseline, pristine)
      let entryTree = metadata.entryTree
      if (entryTree || chain === 1 || requested) tree = await snapshotTree(source, scratch, env)
      if (!entryTree && chain === 1 && suiteCache) {
        suiteCache.referenceEntries ??= {}
        entryTree = suiteCache.referenceEntries[stage] ??= tree
      }
      let changedFiles
      if (!metadata.armBaselineTree) await writeDiff(scratch, diff, ['--no-index', 'baseline', 'repo'], env)
      if (entryTree) {
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(entryTree)) throw new Error('Invalid stage entry tree.')
        await writeDiff(source, join(out, 'stage.diff'), ['--src-prefix=a/baseline/', '--dst-prefix=b/repo/', entryTree, tree, '--'], env)
        stageDiff = 'stage.diff'
        if (metadata.armBaselineTree) {
          if (metadata.armBaselineTree !== entryTree) throw new Error('Invalid arm baseline tree.')
          await copyFile(join(out, stageDiff), diff)
        }
        const compare = await command('git', ['diff', '--name-only', '-z', '--no-renames', entryTree, tree, '--'], { cwd: source, env })
        changedFiles = requireSuccess(compare, 'List stage changes').split('\0').filter(Boolean)
        startingTree = join(scratch, 'starting-tree')
        const options = { cwd: source, env: { ...env, GIT_INDEX_FILE: join(scratch, 'starting-index') } }
        requireSuccess(await command('git', ['read-tree', entryTree], options), 'Read stage entry tree')
        requireSuccess(await command('git', ['checkout-index', '--all', '--prefix=' + startingTree + '/'], options), 'Copy stage entry tree')
      } else if (chain === 1) {
        const compare = await command('git', ['diff', '--no-index', '--name-only', '-z', '--no-renames', 'baseline', 'repo'],
          { cwd: scratch, env })
        if (compare.code !== 1) requireSuccess(compare, 'List stage changes')
        changedFiles = compare.output.split('\0').filter(Boolean).map(path => path.slice(path.indexOf('/') + 1))
      }
      if (chain === 1) suiteSelection = selectExisting(changedFiles)
      const buildMarker = buildDirectory && join(buildDirectory, 'ready.json')
      const buildKey = JSON.stringify([tree, process.version, process.platform, process.arch])
      const reused = buildMarker && await readFile(buildMarker, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
      }) === buildKey
      if (buildDirectory && !reused) {
        await rm(buildDirectory, { recursive: true, force: true })
        await cp(clean, repo, { recursive: true, verbatimSymlinks: true })
      }
      const steps = ['api', 'frontend', 'mcp'].map(part => ({
        part, args: ['ci', '--no-audit', '--no-fund'], label: part + ' npm ci', log: part + '-install.log',
      }))
      steps.push({ part: 'frontend', args: ['run', 'build'], label: 'frontend build', log: 'frontend-build.log' })
      const execute = (root, step) => command('npm', step.args, { cwd: join(root, step.part), env })
        .catch(error => ({ code: error.code, output: error.message }))
      for (const [index, step] of (reused ? [] : steps).entries()) {
        const result = await execute(repo, step)
        const log = join('evidence', step.log)
        await writeFile(join(out, log), result.output)
        if (result.code === 0) continue
        try {
          for (const prerequisite of steps.slice(0, index + 1)) {
            const control = await execute(startingTree, prerequisite)
            await writeFile(join(out, 'evidence', 'baseline-' + prerequisite.log), control.output)
            requireSuccess(control, prerequisite.label)
          }
          armFailure = log
          blocked = 'The arm failed ' + step.label + '. See ' + log + '.'
        } catch (error) {
          blocked = 'The evaluator failed on the starting tree while checking ' + step.label + '. ' + briefReason(error)
        }
        break
      }
      if (buildMarker && !reused && !blocked) await writeFile(buildMarker, buildKey)
    } catch (error) {
      blocked = briefReason(error)
    }
    const profile = (scenario, visit) => withProfile(repo, scratch, scenario, visit)
    const suiteBaseline = () => {
      baselineRecord ??= chain === 2 ? suiteCache?.record : undefined
      baselineRecord ??= collectBaseline({ chain, root: chain === 1 ? startingTree : pristine, env, scratch, selection: suiteSelection })
      if (chain === 2 && suiteCache) suiteCache.record = baselineRecord
      return baselineRecord
    }
    const openPage = async (profile, use, evidencePath, id, ordinal) => {
      browserRequirements.add(id)
      browser ??= await (await import('playwright')).chromium.launch()
      const context = await browser.newContext({
        colorScheme: 'dark', viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true,
        timezoneId: profile.meta.timezone, acceptDownloads: true, serviceWorkers: 'block', reducedMotion: 'reduce',
      })
      let tab
      const consoleLog = []
      const prefix = `browser-${ordinal}-`
      try {
        await context.route('**/*', route => {
          if (new URL(route.request().url()).origin === profile.origin) return route.continue()
          return route.abort()
        })
        tab = await context.newPage()
        tab.on('console', event => consoleLog.push(event.type() + ': ' + event.text()))
        tab.on('pageerror', error => consoleLog.push('pageerror: ' + error.message))
        tab.setDefaultTimeout(4500)
        await tab.clock.setFixedTime(new Date(profile.meta.now))
        try {
          const auth = await context.request.post(profile.origin + '/api/login/password', {
            headers: { Origin: profile.origin }, data: { name: profile.meta.name, password: profile.meta.password },
          })
          if (!auth.ok()) throw new Error('Password sign-in returned HTTP ' + auth.status() + '.')
          if ((await auth.json()).user?.id !== profile.meta.uid) throw new Error('The login returned a different user.')
          const profileRead = tab.waitForResponse(response =>
            new URL(response.url()).pathname === '/api/data' && response.request().method() === 'GET')
          const [, response] = await Promise.all([tab.goto(profile.origin + '/#/history'), profileRead])
          if (!response.ok()) throw new Error('The browser profile read returned HTTP ' + response.status() + '.')
          const state = (await response.json()).state
          const expected = profile.seed.workouts.at(-1)
          if (!state || (expected && !state.workouts?.some(item => item.id === expected.id))) {
            throw new Error('The browser received a different profile.')
          }
          await tab.getByRole('heading', { name: 'History', exact: true }).waitFor()
          await tab.getByText(expected?.name ?? 'No workouts yet. Your first one will land here.', { exact: true }).first().waitFor()
        } catch (error) {
          browserBlocked ??= 'The browser did not show the signed-in seed profile. ' + briefReason(error)
          for (const prior of browserRequirements) Object.assign(results[prior], { status: 'error', reason: browserBlocked })
          throw new Error(browserBlocked)
        }
        if (browserBlocked) throw new Error(browserBlocked)
        const result = await use(tab)
        return result
      } catch (error) {
        if (tab) {
          const body = await tab.locator('body').innerText({ timeout: 2000 }).catch(() => '')
          await Promise.allSettled([
            tab.screenshot({ path: evidencePath(prefix + 'failure.png'), animations: 'disabled', fullPage: true, timeout: 4000 }),
            writeFile(evidencePath(prefix + 'url.txt'), tab.url() + '\n'),
            writeFile(evidencePath(prefix + 'page.txt'), body),
            writeFile(evidencePath(prefix + 'console.txt'), consoleLog.join('\n') + '\n'),
          ])
        }
        throw error
      } finally { await context.close() }
    }
    for (const config of stages) {
      let suite = {}
      let loadError = blocked
      if (!blocked) {
        try { suite = (await import(pathToFileURL(join(config.dir, 'tests/index.mjs')).href)).default }
        catch (error) { loadError = briefReason(error) }
      }
      for (const { id, verify, mandatory } of config.requirements) {
        if (metadata.combined && combinedRegressions.has(id)) {
          if (!requested || requested.has(id)) results[id] = combinedRegressionResult()
          continue
        }
        if (requested && !requested.has(id)) {
          results[id] = { verify, status: 'error', reason: 'Requirement was not selected.',
            ...(id === changed && metadata.changeSent !== true ? { applicable: false } : {}) }
          continue
        }
        const evidence = []
        if (verify === 'rubric' && stageDiff) evidence.push(stageDiff)
        else if (!blocked || await lstat(diff).then(() => true, () => false)) evidence.push('arm.diff')
        const record = { verify, status: 'error', reason: '', evidence }
        results[id] = record
        const evidencePath = name => {
          const file = join('evidence', id + '-' + name)
          evidence.push(file)
          return join(out, file)
        }
        if (id === changed && metadata.changeSent !== true) {
          record.applicable = false
          record.reason = 'The run metadata does not record the stage 3 change message.'
        } else if (loadError || (verify === 'test' && !suite[id])) {
          record.reason = loadError || 'The requirement has no registered test.'
          if (armFailure && mandatory) {
            record.status = 'fail'
            evidence.push(armFailure)
          }
        } else {
          try {
            let ordinal = 0
            const page = (profile, use) => openPage(profile, use, evidencePath, id, ++ordinal)
            await suite[id]?.({ repo, scratch, env, fixtures, profile, page, evidencePath, record, results, metadata, suiteBaseline, suiteSelection })
            record.status = verify === 'test' ? 'pass' : 'error'
            record.reason = verify === 'test' ? 'Requirement assertions passed.' : 'Evidence is ready for human rubric review.'
          } catch (error) {
            record.status = verify === 'test' ? classify(error) : 'error'
            record.reason = briefReason(error)
          }
        }
        record.evidence = (await Promise.all(evidence.map(async name => {
          return await lstat(join(out, name)).then(() => name, () => null)
        }))).filter(Boolean)
      }
    }
  } finally {
    try {
      if (browserBlocked) {
        for (const id of browserRequirements) Object.assign(results[id], { status: 'error', reason: browserBlocked })
      }
      await browser?.close()
      if (!buildDirectory || buildLock) {
        const baseline = baselineRecord && await baselineRecord.catch(() => undefined)
        if (requested) for (const id of Object.keys(results)) if (!requested.has(id)) delete results[id]
        await writeFile(join(out, 'results.json'), JSON.stringify({ chain, stage, tree, suiteBaseline: baseline, results }, null, 2) + '\n')
      }
    } finally {
      if (buildLock) await rm(buildLock, { recursive: true, force: true })
      await rm(scratch, { recursive: true, force: true })
    }
  }
  return results
}

async function main() {
  if (process.argv[2] === '--validate') {
    const ok = await validateReferences(process.argv.slice(3), { run, stageConfig, tasks })
    if (!ok) process.exitCode = 1
    return
  }
  const options = {}
  const args = process.argv.slice(2)
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    if (!['--chain', '--stage', '--repo', '--out', '--metadata', '--only'].includes(key) || key in options || !args[index + 1]) {
      throw new Error('Invalid option: ' + key)
    }
    options[key] = args[index + 1]
  }
  const chain = Number(options['--chain'])
  const stage = Number(options['--stage'])
  if (![1, 2].includes(chain) || ![1, 2, 3, 4].includes(stage) || !options['--repo'] || !options['--out']) {
    throw new Error('Usage: node eval/tasks/harness/run.mjs --chain <1|2> --stage <1-4> --repo <path> --out <dir> [--metadata <file>] [--only <ids>]')
  }
  const metadata = options['--metadata'] ? JSON.parse(await readFile(options['--metadata'], 'utf8')) : {}
  const only = options['--only']?.split(',').map(id => id.trim())
  const results = await run({ chain, stage, source: options['--repo'], out: options['--out'], metadata, only })
  if (Object.values(results).some(result => result.verify === 'test' && result.applicable !== false && result.status !== 'pass')) {
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await main() }
  catch (error) {
    console.error(briefReason(error))
    process.exitCode = 1
  }
}
