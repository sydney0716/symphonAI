import { join, relative, resolve } from 'node:path'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { command } from './host.mjs'

export const existingChecks = [
  ['frontend', 'vitest'],
  ['frontend', 'node', 'scripts/check-native-localizations.mjs'],
  ['api', 'npm', 'test'],
  ['frontend', 'npm', 'run', 'typecheck'],
  ['frontend', 'node', 'scripts/check-locales.mjs'],
  ['frontend', 'node', 'scripts/check-source-strings.mjs', '--strict'],
]
export const projectChecks = [
  ...existingChecks, ['mcp', 'vitest'], ['mcp', 'node', 'scripts/check-node-loadable.mjs'],
]

const sharedSetup = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|[^/]*\.lockb?|pnpm-lock\.yaml|tsconfig(?:\.[^/]+)?\.json|(?:vite|vitest|jest|playwright|webpack|rollup|eslint|babel|test|build)\.config\.[^/]+|(?:vitest\.setup|setupTests)\.[^/]+|(?:tests?|build)\/setup\.[^/]+|Dockerfile(?:\.[^/]+)?)$/iu

export function selectExisting(paths) {
  const full = paths.some(path => sharedSetup.test(path))
  const related = paths.filter(path => path.startsWith('frontend/')).map(path => path.slice('frontend/'.length))
  const selected = projectChecks.filter(([part, executable]) => full || (part === 'frontend'
    ? executable !== 'vitest' || related.length > 0 : paths.some(path => path.startsWith(part + '/'))))
  return { checks: selected, related: full ? undefined : related,
    evidence: { changedFiles: paths, full, related: full ? [] : related,
      selected: selected.map(label), skipped: projectChecks.filter(check => !selected.includes(check)).map(label) } }
}

const timeout = /timed out|test timeout|ERR_TEST_TIMEOUT/iu
const suiteTimeoutMs = 15 * 60_000
const label = ([part, ...args]) => [part, ...args].join('-').replace(/[^a-z0-9.-]+/giu, '-')
const keyOf = ([part, executable, ...args]) =>
  executable === 'node' && args[0] === '--test' ? part + '-npm-test' : label([part, executable, ...args])
const isNodeTest = ([part, executable, ...args]) =>
  part === 'api' && (executable === 'npm' || args[0] === '--test')

async function one(check, root, env, scratch, retryFile, related) {
  const [part, executable, ...args] = check
  const cwd = await realpath(join(root, part))
  const filePath = file => relative(cwd, resolve(cwd, file))
  if (executable === 'vitest') {
    const report = join(scratch, 'vitest.json')
    await rm(report, { force: true })
    const args = !retryFile && part === 'frontend' && related
      ? ['related', '--run', '--passWithNoTests', ...related.map(file => join(cwd, file))]
      : ['run', ...(retryFile ? [join(cwd, retryFile)] : [])]
    const result = await command(process.execPath, ['node_modules/vitest/vitest.mjs', ...args,
      '--maxWorkers=4', '--reporter=json', '--outputFile=' + report], { cwd, env, timeoutMs: suiteTimeoutMs })
    if (result.code === null) throw new Error(label(check) + ' did not finish within the suite time limit.')
    const json = await readFile(report, 'utf8').then(JSON.parse, () => null)
    if (!json) throw new Error(label(check) + ' did not produce a test report. ' + result.output.trim().split('\n').at(-1))
    if (retryFile && !json.testResults.some(file => filePath(file.name) === retryFile)) {
      throw new Error('The Vitest retry did not run ' + retryFile + '.')
    }
    const failures = []
    for (const file of json.testResults) {
      const path = filePath(file.name)
      const failed = file.assertionResults.filter(test => test.status === 'failed')
      for (const test of failed) failures.push({ file: path, name: test.fullName, timeout: test.failureMessages.some(text => timeout.test(text)) })
      if (!failed.length && file.status === 'failed') failures.push({ file: path, name: 'File could not run' })
    }
    if (!failures.length && result.code !== 0) throw new Error(label(check) + ' exited without a named failure.')
    return { failures, output: result.output + '\n' + JSON.stringify(json, null, 2) }
  }
  const tap = isNodeTest(check)
  const testFiles = args[0] === '--test' ? args.slice(1) : ['test/*.test.js']
  const result = tap
    ? await command(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=1',
      ...(retryFile ? [retryFile] : testFiles)],
      { cwd, env, timeoutMs: suiteTimeoutMs })
    : await command(executable, args, { cwd, env, timeoutMs: suiteTimeoutMs })
  if (result.code === null) throw new Error(label(check) + ' did not finish.')
  if (result.code === 0) {
    if (retryFile && /^# tests 0$/mu.test(result.output)) throw new Error('The Node retry did not run ' + retryFile + '.')
    return { failures: [], output: result.output }
  }
  const failures = []
  if (tap) {
    for (const match of result.output.matchAll(/^([ \t]*)not ok \d+ - (.+)\r?\n([\s\S]*?)(?=^\1 {2}\.\.\.[ \t]*\r?$)/gmu)) {
      const [, , name, details] = match
      if (/failureType: 'subtestsFailed'/u.test(details)) continue
      const location = /^\s*location: '(.*):(\d+):(\d+)'/mu.exec(details)?.[1]
      failures.push({
        file: filePath(location ?? name),
        name: location ? name : 'File could not run',
        timeout: !!location && timeout.test(details),
      })
    }
    if (!failures.length) {
      throw Object.assign(new Error(label(check) + ' exited without a named TAP failure.'), { output: result.output })
    }
  } else {
    const diagnostics = result.output.split('\n').filter(line => /error|missing|failed/iu.test(line))
    for (const line of (diagnostics.length ? diagnostics : result.output.trim().split('\n').slice(-1))) {
      failures.push({ file: label(check), name: line.replaceAll(root + '/', '').trim() })
    }
  }
  return { failures, output: result.output }
}

const identity = failure => failure.file + ' › ' + failure.name

async function collect(check, root, env, scratch, baseline, related) {
  const temp = await mkdtemp(join(scratch, 'suite-'))
  try {
    const first = await one(check, root, env, temp, undefined, related)
    const rerun = check[1] === 'vitest' || isNodeTest(check)
    const candidates = first.failures.filter(failure => rerun &&
      (baseline === undefined ? failure.timeout : !baseline.includes(identity(failure))))
    const retries = {}
    const logs = [first.output]
    for (const file of new Set(candidates.map(failure => failure.file))) {
      try {
        const next = await one(check, root, env, temp, file)
        retries[file] = next.failures.map(identity).sort()
        logs.push('\nRetry ' + file + '\n' + next.output)
      } catch (error) {
        error.output = [...logs, '\nRetry ' + file + '\n' + (error.output ?? error.message)].join('\n')
        throw error
      }
    }
    const failures = first.failures.filter(failure => !candidates.includes(failure) ||
      retries[failure.file].includes(identity(failure)))
    return {
      failures: [...new Set(failures.map(identity))].sort(),
      firstFailures: [...new Set(first.failures.map(identity))].sort(),
      retries,
      output: logs.join('\n'),
    }
  } finally { await rm(temp, { recursive: true, force: true }) }
}

export async function suiteBaseline({ chain, root, env, scratch, selection }) {
  const checks = selection?.checks ?? (chain === 2 ? projectChecks : existingChecks)
  for (const part of new Set(checks.map(([part]) => part))) {
    const result = await command('npm', ['ci', '--no-audit', '--no-fund'], { cwd: join(root, part), env })
    if (result.code !== 0) throw new Error('Clean snapshot npm ci failed in ' + part + '.')
  }
  const build = await command('npm', ['run', 'build'], { cwd: join(root, 'frontend'), env })
  if (build.code !== 0) throw new Error('The clean snapshot frontend did not build.')
  const entries = {}
  for (const check of checks) {
    entries[keyOf(check)] = (await collect(check, root, env, scratch, undefined, selection?.related)).failures
  }
  return entries
}

export async function checkExisting(ctx, checks) {
  if (ctx.suiteSelection) {
    const selection = ctx.suiteSelection
    ctx.record.suites = selection.evidence
    await writeFile(ctx.evidencePath('suite-selection.json'), JSON.stringify(selection.evidence, null, 2) + '\n')
    checks = selection.checks
  }
  const baseline = await ctx.suiteBaseline()
  const firstFailures = {}
  const retries = {}
  const observed = {}
  const newFailures = {}
  for (const check of checks) {
    const log = ctx.evidencePath(label(check) + '.log')
    const key = keyOf(check)
    const known = baseline[key] ?? []
    const result = await collect(check, ctx.repo, ctx.env, ctx.scratch, known, ctx.suiteSelection?.related).catch(async error => {
      if (error.output) await writeFile(log, error.output)
      throw error
    })
    await writeFile(log, result.output)
    firstFailures[key] = result.firstFailures
    retries[key] = result.retries
    observed[key] = result.failures
    newFailures[key] = result.failures.filter(name => !known.includes(name))
  }
  const comparison = { baseline, firstFailures, retries, observed, newFailures }
  await writeFile(ctx.evidencePath('suite-comparison.json'), JSON.stringify(comparison, null, 2) + '\n')
  ctx.record.firstFailures = firstFailures
  ctx.record.retries = retries
  ctx.record.newFailures = newFailures
  const failures = Object.values(newFailures).flat()
  if (failures.length) {
    const error = new Error('New failures: ' + failures.join('; '))
    error.code = 'ERR_ASSERTION'
    throw error
  }
}
