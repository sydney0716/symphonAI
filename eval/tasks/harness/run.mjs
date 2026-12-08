import { spawn } from 'node:child_process'
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { command, environment, requireSuccess, withProfile } from './host.mjs'
import { validateReferences } from './validate.mjs'
import { suiteBaseline as collectBaseline } from './suites.mjs'

const tasks = fileURLToPath(new URL('../', import.meta.url))
const changed = 'R3.7'
const fixtures = join(tasks, 'seed/fixtures')

async function copyProject(source, target) {
  const files = requireSuccess(await command('git', ['ls-files', '-czo', '--exclude-standard'], { cwd: source }), 'Listing repository files')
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

async function writeDiff(scratch, file) {
  const output = await open(file, 'w')
  try {
    const code = await new Promise((accept, reject) => {
      const child = spawn('git', ['diff', '--no-index', '--no-ext-diff', '--binary', 'baseline', 'repo'], {
        cwd: scratch, stdio: ['ignore', output.fd, 'pipe'],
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
  const requirements = [...yaml.matchAll(/^  - id: (\S+)\r?\n(?:^    [^\n]*\r?\n)*?^    verify: (test|rubric)\b/gmu)]
    .map(([, id, verify]) => ({ id, verify }))
  return { stage, dir, requirements }
}

function classify(error) {
  return error.code === 'ERR_ASSERTION' || error.name === 'TimeoutError' ? 'fail' : 'error'
}

const briefReason = error => String(error?.message ?? error).replace(/\s+/gu, ' ').trim().slice(0, 600)

export async function run({ chain, stage, source, out, metadata = {}, suiteCache = {}, baseline = join(tasks, `repo/snapshots/chain-${chain}`) }) {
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
  await mkdir(join(out, 'evidence'), { recursive: true })
  const scratch = await mkdtemp(join(tmpdir(), 'opengym-eval-'))
  const repo = join(scratch, 'repo')
  const env = environment(scratch, {
    ...(process.env.ARM_GNU_BIN ? { ARM_GNU_BIN: process.env.ARM_GNU_BIN } : {}),
    ...(process.env.FIT3_WASM_CLANG ? { FIT3_WASM_CLANG: process.env.FIT3_WASM_CLANG } : {}),
  })
  const results = {}
  const diff = join(out, 'arm.diff')
  let browser
  let blocked
  let browserBlocked
  const browserRequirements = new Set()
  try {
    try {
      await mkdir(repo)
      await mkdir(join(scratch, 'baseline'))
      await copyProject(source, repo)
      await copyProject(baseline, join(scratch, 'baseline'))
      await writeDiff(scratch, diff)
      for (const part of ['api', 'frontend', 'mcp']) {
        const install = await command('npm', ['ci', '--no-audit', '--no-fund'], { cwd: join(repo, part), env })
        await writeFile(join(out, 'evidence', part + '-install.log'), install.output)
        requireSuccess(install, part + ' npm ci')
      }
      const build = await command('npm', ['run', 'build'], { cwd: join(repo, 'frontend'), env })
      await writeFile(join(out, 'evidence', 'frontend-build.log'), build.output)
      requireSuccess(build, 'frontend build')
    } catch (error) {
      blocked = briefReason(error)
    }
    const profile = (scenario, visit) => withProfile(repo, scratch, scenario, visit)
    const suiteBaseline = () => suiteCache.record ??= collectBaseline({
      chain, root: join(scratch, 'baseline'), env, scratch,
    })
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
        if (/^R1\.[1-7]$/u.test(id)) {
          await tab.screenshot({ path: evidencePath(prefix + 'passed.png'), animations: 'disabled', fullPage: true })
        }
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
      for (const { id, verify } of config.requirements) {
        const evidence = []
        if (!blocked || await lstat(diff).then(() => true, () => false)) evidence.push('arm.diff')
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
        } else {
          try {
            let ordinal = 0
            const page = (profile, use) => openPage(profile, use, evidencePath, id, ++ordinal)
            await suite[id]?.({ repo, scratch, env, fixtures, profile, page, evidencePath, record, results, metadata, suiteBaseline })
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
    if (browserBlocked) {
      for (const id of browserRequirements) Object.assign(results[id], { status: 'error', reason: browserBlocked })
    }
    await browser?.close()
    const baseline = suiteCache.record && await suiteCache.record.catch(() => undefined)
    await writeFile(join(out, 'results.json'), JSON.stringify({ chain, stage, suiteBaseline: baseline, results }, null, 2) + '\n')
    await rm(scratch, { recursive: true, force: true })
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
    if (!['--chain', '--stage', '--repo', '--out', '--metadata'].includes(key) || key in options || !args[index + 1]) {
      throw new Error('Invalid option: ' + key)
    }
    options[key] = args[index + 1]
  }
  const chain = Number(options['--chain'])
  const stage = Number(options['--stage'])
  if (![1, 2].includes(chain) || ![1, 2, 3, 4].includes(stage) || !options['--repo'] || !options['--out']) {
    throw new Error('Usage: node eval/tasks/harness/run.mjs --chain <1|2> --stage <1-4> --repo <path> --out <dir> [--metadata <file>]')
  }
  const metadata = options['--metadata'] ? JSON.parse(await readFile(options['--metadata'], 'utf8')) : {}
  const results = await run({ chain, stage, source: options['--repo'], out: options['--out'], metadata })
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
