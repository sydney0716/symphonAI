#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { armEnvironment, cliTurn, signIn } from './cli.mjs'
import { fail, here, json, line, lines, now, optional, options, profileYAML, readJSON, repository, stop, subprocess, tasks, yaml } from './common.mjs'
import { armProcess, arms, checkIsolation, operatorView } from './isolation/index.mjs'
import { sessionLogs } from './score.mjs'

const cap = 3 * 60 * 60_000
const recoveryCap = 2 * 60 * 60_000
const retryDelay = failures => Math.min(600_000, 15_000 * 2 ** Math.min(failures, 6))
const quotaErrors = ['QUOTA', 'ACCOUNT_QUOTA']
const providerErrors = [...quotaErrors, 'RATE_LIMIT', 'SERVER', 'STREAM_CLOSED', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'MALFORMED_RESPONSE']
const terminal = ['finished', 'timed out', 'blocked']
const stages = [1, 2, 3, 4]
const results = resolve(process.env.SYMPHONAI_EVAL_RESULTS ?? join(repository, 'eval/results/runs'))
const combinedResults = results + '-combined'
const base = resolve(process.env.SYMPHONAI_EVAL_HOME ?? join(operatorView, 'chains'))
const expand = path => path.startsWith('~/') ? join(homedir(), path.slice(2)) : resolve(path)

async function runCommand(program, args, context, message) {
  const { code } = await subprocess(program, args, context).done
  if (code !== 0) throw new Error(message)
}

function runArm(ctx, operation, args, input) {
  const command = armProcess(operation, ctx.home, ctx.workspace, args)
  return subprocess(command.program, command.args, { cwd: ctx.workspace, env: command.env, input, detached: true })
}

function context(chain, arm, stage, combined = false, replay = false) {
  const study = relative(operatorView, base)
  if (study === '..' || study.startsWith('../')) throw new Error('Set SYMPHONAI_EVAL_HOME under ' + operatorView + '.')
  const stageFolder = 'stage-' + stage
  const chainDir = join(operatorView, arm, study, 'chain-' + chain, combined && !replay ? 'combined' : stageFolder)
  const out = join(combined ? combinedResults : results, 'chain-' + chain, arm,
    replay ? 'stage-4-replay' : combined ? 'combined' : stageFolder)
  const sources = (combined ? stages : [stage]).map(number => join(tasks, 'chain-' + chain, 'stage-' + number))
  return {
    chain, arm, stage, combined, sources, chainDir, out, mailbox: join(out, '.mailbox'), metadata: join(out, 'run.json'),
    messages: join(out, 'messages.jsonl'), usage: join(out, 'usage.jsonl'), events: join(out, 'events.jsonl'),
    workspace: join(chainDir, 'workspace'),
    home: join(chainDir, 'home'), runtime: join(chainDir, 'home/runtime'),
  }
}

async function canonical(path) {
  const exists = await optional(path, realpath)
  return exists ?? join(await canonical(dirname(path)), relative(dirname(path), path))
}

const inside = (root, path) => {
  const route = relative(root, path)
  return route !== '..' && !route.startsWith('../')
}

function protectedHomes() {
  const live = [join(homedir(), '.dsh'), join(homedir(), '.symphonai-app'), process.env.DSH_HOME].filter(Boolean)
  return Promise.all(live.map(path => canonical(resolve(path))))
}

async function checkDirectories(ctx) {
  const [chain, output] = await Promise.all([canonical(ctx.chainDir), canonical(ctx.out)])
  const protectedRoots = await protectedHomes()
  if (chain !== ctx.chainDir || inside(dirname(operatorView), output) ||
      protectedRoots.some(path => inside(path, chain) || inside(path, output))) {
    throw new Error('Keep workspaces inside the evaluator view and results outside it and the live server home.')
  }
}

function templateState(root, path) {
  const parts = relative(root, path).split('/')
  if (parts.includes('node_modules')) return false
  if (parts[0] === 'profiles' && parts.length >= 3) {
    return !['package.json', 'package.json.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.plugin-manager'].includes(parts[2])
  }
  return parts[0] !== '.npmrc'
}

async function templateLinks(root) {
  const links = new Map()
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue
    const path = join(entry.parentPath, entry.name)
    const target = await readlink(path)
    if (!inside(root, resolve(dirname(path), target))) throw new Error('A link in the Harness template leads outside it.')
    links.set(path, target)
  }
  for (const [path, target] of links) {
    const real = await optional(path, realpath)
    if (real && !inside(root, real)) throw new Error('A link in the Harness template leads outside it.')
    if (isAbsolute(target)) links.set(path, relative(dirname(path), target) || '.')
    else links.delete(path)
  }
  return links
}

async function installProfile(ctx) {
  const { program, args, env } = armProcess('install', ctx.home, ctx.workspace)
  const child = spawn(program, args, { cwd: ctx.workspace, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-16_384) })
  }
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  if (code === 0) return
  // Setup runs before the arm receives any template credentials.
  const details = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '').split(/\r?\n/u)
    .filter(row => /ERR_PNPM_|\b(?:dsh:|Error:|npm (?:ERR!|error)|Command failed|Select the pinned Harness|Build the archive|Pack the evaluation plugin)/iu.test(row))
    .map(row => row.replace(/https?:\/\/[^\s)]+/giu, '[url]')
      .replace(/\b(?:authorization|bearer|[\w-]*(?:api[_-]?key|auth[_-]?token|token|password|secret|credential)[\w-]*)\b.*/iu, '[redacted]')
      .trim())
    .filter(Boolean).slice(-6).join('\n').slice(0, 1500)
  throw new Error('Could not install the evaluation profile.' + (details ? '\n' + details : ''))
}

async function setup(ctx, arm, run) {
  const actual = await realpath(ctx.chainDir)
  if (actual !== ctx.chainDir) {
    throw new Error('Stage directories must not redirect through symlinks.')
  }
  await mkdir(ctx.home, { mode: 0o700 })
  await mkdir(join(ctx.home, 'tmp'), { mode: 0o700 })
  const env = armEnvironment(ctx.home)
  const inherited = run.startingTree.source === 'arm'
  const snapshot = join(tasks, 'repo/snapshots/chain-' + ctx.chain)
  await runCommand('git', ['clone', '--quiet', '--no-hardlinks', ...(inherited ? ['--no-checkout'] : []),
    '--', snapshot, ctx.workspace], { env, cwd: ctx.chainDir }, 'Could not clone the chain snapshot.')
  const git = async (args, overrides = {}) => {
    const { code, stdout } = await subprocess('git', args, { cwd: ctx.workspace, env, ...overrides }).done
    if (code !== 0) throw new Error('Could not prepare the stage workspace with git ' + args[0] + '.')
    return stdout
  }
  await git(['remote', 'remove', 'origin'])
  if (inherited) {
    const previous = context(ctx.chain, ctx.arm, run.startingTree.stage)
    const tree = run.startingTree.tree
    await git(['pack-objects', '--revs', join(ctx.workspace, '.git/objects/pack/pack')],
      { cwd: previous.workspace, input: tree + '\n' })
    await git(['read-tree', '--reset', '-u', tree])
    const base = await git(['cat-file', 'commit', 'HEAD'])
    const entry = (await git(['hash-object', '-t', 'commit', '-w', '--stdin'], {
      input: base.replace(/^tree [a-f0-9]+\n/u, 'tree ' + tree + '\n'),
    })).trim()
    await git(['update-ref', 'HEAD', entry])
  }
  const template = expand(arm.template)
  if (arm.kind === 'symphonai') {
    const dshHome = join(ctx.home, 'dsh')
    const root = await optional(template, realpath)
    if (!root && !process.env.SYMPHONAI_EVAL_FIXTURE_PATCH) throw new Error('The dedicated Harness template directory is missing.')
    let links
    if (root) {
      const paths = await protectedHomes()
      if ([...paths, await realpath(ctx.chainDir)].some(path => inside(path, root) || inside(root, path))) {
        throw new Error('Choose a dedicated Harness template outside the arm and live server homes.')
      }
      links = await templateLinks(root)
    }
    for (const file of ['bundle/package.json', 'tools/drive/setup.sh', 'tools/drive/drive.mjs', 'eval/run/bridge.mjs',
      'dist/symphonai-bundle-0.1.0.tgz', 'dist/symphonai-eval-ledger-0.1.0.tgz']) {
      const target = join(ctx.runtime, file)
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await cp(join(repository, file), target)
    }
    if (process.env.SYMPHONAI_EVAL_FIXTURE_PATCH) {
      await cp(process.env.SYMPHONAI_EVAL_FIXTURE_PATCH, join(ctx.runtime, 'fixture.json'))
    }
    await installProfile(ctx)
    await symlink('../../dsh/profiles/symphonai-test/node_modules/@symphonai/bundle/lib', join(ctx.runtime, 'bundle/lib'))
    if (root) {
      await cp(root, dshHome, { recursive: true, verbatimSymlinks: true,
        filter: path => templateState(root, path) && !links.has(path) })
      for (const [path, target] of links) {
        if (!templateState(root, path)) continue
        const destination = join(dshHome, relative(root, path))
        await rm(destination, { force: true })
        await symlink(target, destination)
      }
    }
    const config = await runArm(ctx, 'defaults').done
    if (config.code !== 0) throw new Error('Could not compose the installed default profile.')
    const defaults = profileYAML(config.stdout)
    const patches = defaults.filter(entry => entry.name === '@deepseek-ai/dsh-agent-preset')
      .map(({ id, config }) => ({
        id, config: { ...config, plugins: config.plugins.filter(plugin => plugin.name !== '@deepseek-ai/dsh-tool-web') },
      }))
    if (!patches.some(entry => entry.id === 'preset-leader')) throw new Error('The evaluation Leader preset is missing.')
    await json(join(ctx.runtime, 'no-web.json'), [...patches, { id: 'tool-web', disabled: true }])
    await writeFile(join(ctx.home, 'usage.jsonl'), '', { mode: 0o600, flag: 'wx' })
  } else await signIn(arm.kind, template, ctx.home)
}

function active(run, time = Date.now()) {
  const paused = run.pauses.reduce((total, pause) => total + Math.max(0,
    Date.parse(pause.end ?? new Date(time).toISOString()) - Date.parse(pause.start)), 0)
  return Math.max(0, time - Date.parse(run.start) - paused)
}

async function assess(ctx, run, out, only, previous) {
  const sheets = await Promise.all(ctx.sources.map(source => yaml(join(source, 'requirements.yaml'))))
  const requirements = sheets.flatMap(sheet => sheet.requirements)
  const { run: evaluate, combinedRegressions, combinedRegressionResult } = await import('../tasks/harness/run.mjs')
  const regressionId = ctx.combined ? undefined : [undefined, undefined, 'R2.7', 'R3.8', 'R4.8'][ctx.stage]
  const selected = only?.filter(id => ctx.combined ? !combinedRegressions.has(id) : id !== regressionId)
  if (ctx.combined && only?.some(id => !requirements.some(requirement => requirement.id === id))) {
    throw new Error('Unknown requirement in --only.')
  }
  let assessment = { chain: ctx.chain, stage: ctx.stage, results: {} }
  if (!selected || selected.length) {
    if ((await optional(ctx.workspace, lstat))?.isDirectory()) {
      await evaluate({ chain: ctx.chain, stage: ctx.stage, source: ctx.workspace, out, metadata: run, only: selected })
      assessment = await readJSON(join(out, 'results.json'))
      if (only) await rm(join(out, '.build'), { recursive: true, force: true })
    } else {
      const missing = selected ? Object.entries(previous.results).filter(([id]) => selected.includes(id))
        .map(([id, record]) => ({ id, verify: record.verify })) : requirements
      if (selected && missing.length !== selected.length) throw new Error('Unknown requirement in --only.')
      assessment.results = Object.fromEntries(missing.map(({ id, verify }) =>
        [id, { verify, status: 'error', reason: 'The stage ended without a workspace.', evidence: [] }]))
    }
  }
  if (previous) {
    if (previous.tree && assessment.tree && previous.tree !== assessment.tree) {
      throw new Error('The workspace tree changed since the previous assessment. Run a full assessment.')
    }
    const results = { ...previous.results, ...assessment.results }
    const retained = new Set(Object.entries(previous.results).filter(([id]) => !selected.includes(id))
      .flatMap(([, result]) => result.evidence ?? []))
    const replaced = new Set(selected.flatMap(id => previous.results[id]?.evidence ?? []))
    const from = join(ctx.out, 'assessment')
    await cp(from, out, { recursive: true, force: false, filter: path => {
      const name = relative(from, path)
      return name !== 'results.json' && name !== '.build' && (!replaced.has(name) || retained.has(name))
    } })
    if (regressionId) {
      const { regression } = await import('../tasks/harness/browser.mjs')
      const record = results[regressionId] ?? { verify: 'test', evidence: [] }
      try {
        await regression({ results }, new RegExp(`^R[1-${ctx.stage - 1}]\\.`, 'u'))
        Object.assign(record, { status: 'pass', reason: 'Requirement assertions passed.' })
      } catch (error) {
        Object.assign(record, { status: error.code === 'ERR_ASSERTION' ? 'fail' : 'error',
          reason: String(error.message).replace(/\s+/gu, ' ').trim().slice(0, 600) })
      }
      results[regressionId] = record
    }
    assessment = { ...previous, ...assessment, results }
  }
  if (ctx.combined) {
    assessment.combined = true
    for (const id of combinedRegressions) assessment.results[id] = combinedRegressionResult()
  }
  await json(join(out, 'results.json'), assessment)
  const { results } = assessment
  const verdict = { pass: [], fail: [], error: [] }
  for (const { id, mandatory } of requirements) {
    if (mandatory && results[id]?.applicable !== false) verdict[results[id]?.status ?? 'error'].push(id)
  }
  return { results, verdict }
}

async function respond(path, response) {
  await json(path + '.response', response)
  await rm(path)
}

function claudeReportedCost(run, events) {
  const latest = new Map()
  let session
  const record = event => {
    if (typeof event.session_id === 'string' && event.session_id) session = event.session_id
    if (event.type !== 'result' || !session || !Number.isFinite(event.total_cost_usd) || event.total_cost_usd < 0) return
    latest.set(session, event.total_cost_usd)
    run.reportedCostUSD = [...latest.values()].reduce((sum, cost) => sum + cost, 0)
  }
  for (const event of events) record(event)
  return record
}

async function worker(ctx, arm) {
  const run = await readJSON(ctx.metadata)
  const recordCost = arm.kind === 'claude' ? claudeReportedCost(run, await lines(ctx.events)) : undefined
  const change = await optional(join(ctx.sources[ctx.combined ? 2 : 0], 'change.md'), file => readFile(file, 'utf8'))
  const changeText = change?.split(/\r?\n/u).filter(row => /^>(?: |$)/u.test(row)).map(row => row.replace(/^> ?/u, '')).join('\n')
  const changePending = () => changeText && !run.changeSent
  let host, cli, turn, recovery
  let usageSize, providerCall
  let providerCallsSeen = 0
  let launches = 0
  let eventCount = 0
  if (arm.kind !== 'symphonai') {
    run.cliUsage = { recorded: 0, total: 0 }
    run.model = { provider: arm.kind === 'claude' ? 'anthropic' : 'openai', model: arm.model, effort: arm.effort }
  }
  const endWaiting = (time = now()) => {
    const pause = run.pauses.at(-1)
    if (pause?.cause === 'waiting' && !pause.end) pause.end = time
  }
  const save = async () => {
    if (run.status === 'idle' || run.status === 'question') {
      const pause = run.pauses.at(-1)
      if (!pause || pause.end) run.pauses.push({ cause: 'waiting', start: now() })
    } else endWaiting()
    run.activeMs = Math.min(cap, active(run, run.end ? Date.parse(run.end) : Date.now()))
    await json(ctx.metadata, run)
  }
  run.interventions ??= { answer: 0, decide: 0, change: 0, keep: 0, resume: 0 }
  const sendRecord = async (kind, text) => {
    const time = now()
    await line(ctx.messages, { time, direction: 'user', kind, text })
    const intervention = kind.startsWith('answer topic ') ? 'answer' : kind.endsWith('-resume') ? 'resume' : kind
    if (Object.hasOwn(run.interventions, intervention)) run.interventions[intervention]++
    return time
  }
  const armRecord = text => line(ctx.messages, { time: now(), direction: 'arm', text })
  const syncHostUsage = async () => {
    const info = await lstat(join(ctx.home, 'usage.jsonl'))
    if (!info.isFile()) throw new Error('The evaluation host usage ledger is not a regular file.')
    if (info.size === usageSize) return false
    const { code, stdout } = await runArm(ctx, 'ledger').done
    if (code !== 0) throw new Error('Could not read the evaluation host usage ledger.')
    await writeFile(ctx.usage, stdout)
    usageSize = info.size
    return true
  }
  const stopArms = async () => {
    stop(cli)
    stop(host?.child)
    await Promise.race([Promise.allSettled([turn, host?.done]), sleep(3_000)])
    stop(cli, 'SIGKILL')
    stop(host?.child, 'SIGKILL')
    if (host) await syncHostUsage().catch(() => {})
  }
  const finish = async (status, reason) => {
    run.status = status
    run.end = now()
    if (arm.kind !== 'symphonai') run.endEventCount = eventCount
    run.capReached = status === 'timed out'
    if (reason) run.reason = reason
    const pause = run.pauses.at(-1)
    if (pause && !pause.end) pause.end = run.end
    await stopArms()
    if (run.entryTree) {
      try {
        const { snapshotTree } = await import('../tasks/harness/run.mjs')
        run.finalTree = await snapshotTree(ctx.workspace, tmpdir(), armEnvironment(ctx.home))
      } catch (error) {
        run.status = 'blocked'
        run.reason = 'Could not record the final tree. ' + error.message
      }
    }
    if (arm.kind === 'symphonai' && run.session) {
      try {
        const source = join(ctx.home, 'dsh/sessions')
        const destination = join(ctx.out, 'sessions')
        await mkdir(destination, { mode: 0o700 })
        const logs = await sessionLogs(source)
        const owned = new Set([run.session])
        for (;;) {
          const size = owned.size
          for (const { header } of logs) if (owned.has(header.parentSession)) owned.add(header.id)
          if (owned.size === size) break
        }
        for (const { path, header } of logs) {
          if (!owned.has(header.id)) continue
          const copy = join(destination, relative(source, path))
          await mkdir(dirname(copy), { mode: 0o700, recursive: true })
          await cp(path, copy, { verbatimSymlinks: true })
        }
      } catch (error) { run.sessionArchiveError = error.message }
    }
    await save()
  }
  const observe = async (action = 'poll', text) => {
    const { code, stdout } = await runArm(ctx, 'control', [String(launches)], JSON.stringify({ action, text }) + '\n').done
    if (code !== 0 || !stdout) throw new Error('The evaluation host stopped responding.')
    const result = JSON.parse(stdout)
    if (result.error) throw new Error(result.error)
    if (run.session && result.sessionId !== run.session) throw new Error('The evaluation host returned a different conversation.')
    for (const message of result.messages) await line(ctx.messages, message)
    run.leak ||= result.leak
    run.session = result.sessionId
    run.status = result.status
    if (result.status === 'idle' || recovery?.kind === 'provider') await observeProvider()
    return result
  }
  const send = async (kind, text) => {
    endWaiting()
    const sentAt = await sendRecord(kind, text)
    run.status = 'running'
    if (arm.kind === 'symphonai') {
      try { await observe('send', text) }
      catch (error) { await hostFailure(error) }
    }
    else {
      run.cliUsage.total++
      let recorded = false
      turn = cliTurn(arm, ctx.home, ctx.workspace, text, run.session, {
        onChild: value => { cli = value },
        eventOutput: async row => {
          await appendFile(ctx.events, row + '\n', { mode: 0o600 })
          if (recordCost) recordCost(JSON.parse(row))
          eventCount++
        },
        usageOutput: async row => {
          await line(ctx.usage, row)
          if (!recorded && row.usage && Object.keys(row.usage).length) {
            run.cliUsage.recorded++
            recorded = true
          }
        },
        textOutput: armRecord, protectedPath: repository,
      })
      turn.catch(() => {})
    }
    return sentAt
  }
  const launchHost = async () => {
    let directory
    do {
      directory = join(ctx.home, 'host-' + ++launches)
    } while (await optional(directory, lstat))
    const state = join(directory, 'state.json')
    host = runArm(ctx, 'host', [String(launches), run.session ?? ''])
    const deadline = Math.min(Date.now() + 50_000, recovery?.deadline ?? Infinity)
    while (!await optional(state, lstat)) {
      const exited = await Promise.race([host.done.then(() => true, () => true), sleep(100, false)])
      if (exited || Date.now() >= deadline) {
        stop(host.child)
        throw new Error('The isolated evaluation host did not start.')
      }
    }
    return observe()
  }

  const scheduleRecovery = () => {
    const delay = recovery.deadline === Infinity ? 600_000 : retryDelay(recovery.pause.attempts)
    recovery.pause.retryAt = new Date(Math.min(Date.now() + delay, recovery.deadline)).toISOString()
  }
  const pauseForRecovery = (kind, cause) => {
    if (!recovery) {
      const pause = { cause, start: now(), attempts: 0 }
      endWaiting(pause.start)
      run.pauses.push(pause)
      recovery = { pause, needsPrompt: run.status !== 'idle', deadline: Date.parse(pause.start) + recoveryCap }
    } else if (cause !== recovery.pause.cause) recovery.pause.lastCause = cause
    recovery.kind = kind
    if (kind === 'limit') recovery.deadline = Infinity
    else if (recovery.deadline === Infinity) recovery.deadline = Date.now() + recoveryCap
    scheduleRecovery()
    run.status = 'paused'
  }
  const observeProvider = async () => {
    let changed = false
    if (await syncHostUsage()) {
      const calls = (await lines(ctx.usage)).filter(row => row.purpose === 'agent-loop' && row.sessionId === run.session)
      if (recovery?.kind === 'provider' && calls.slice(providerCallsSeen).some(row => row.outcome === 'completed')) {
        recovery.pause.end = now()
        recovery = undefined
        changed = true
      }
      providerCallsSeen = calls.length
      providerCall = calls.at(-1)
    }
    const code = providerCall?.errorCode
    if (run.status === 'idle' && providerCall?.outcome === 'error' && providerErrors.includes(code) &&
        (!recovery || recovery.kind === 'provider')) {
      if (!recovery) {
        pauseForRecovery('provider', 'provider')
        recovery.pause.errorCode = code
        changed = true
      } else if (code !== (recovery.pause.lastErrorCode ?? recovery.pause.errorCode)) {
        recovery.pause.lastErrorCode = code
        changed = true
      }
      if (changed) {
        if (quotaErrors.includes(code)) recovery.deadline = Infinity
        else if (recovery.deadline === Infinity) recovery.deadline = Date.now() + recoveryCap
        scheduleRecovery()
      }
    }
    if (recovery?.kind === 'provider') run.status = 'paused'
    if (changed) await save()
  }
  const hostFailure = async error => {
    const exited = await Promise.race([host.done.then(() => true, () => true), sleep(300, false)])
    if (!run.session || !exited) throw error
    if (recovery?.kind === 'provider') {
      recovery.pause.end = now()
      recovery = undefined
    }
    pauseForRecovery('host', 'SymphonAI host exited')
    await save()
  }

  try {
    const briefs = await Promise.all(ctx.sources.map(source => readFile(join(source, 'brief.md'), 'utf8')))
    const brief = briefs.join('\n\n')
    await setup(ctx, arm, run)
    const { snapshotTree } = await import('../tasks/harness/run.mjs')
    run.entryTree = await snapshotTree(ctx.workspace, tmpdir(), armEnvironment(ctx.home))
    if (run.startingTree.source === 'arm' && run.startingTree.tree !== run.entryTree) {
      throw new Error('The stage workspace differs from the previous stage’s final tree.')
    }
    run.startingTree.tree = run.entryTree
    await save()
    if (arm.kind === 'symphonai') await launchHost()
    await send('brief', brief)
    await save()
    while (!terminal.includes(run.status)) {
      let keepPending = false
      if (active(run) >= cap) {
        await finish('timed out')
        break
      }
      if (recovery && Date.now() >= recovery.deadline) {
        const cause = recovery.pause.lastErrorCode ?? recovery.pause.errorCode ?? recovery.pause.lastCause ?? recovery.pause.cause
        await finish('blocked', 'Recovery exceeded two hours: ' + cause + '.')
        break
      }
      if (turn) {
        const result = await Promise.race([turn, sleep(100)])
        if (result) {
          turn = undefined
          run.session = result.session ?? run.session
          run.leak ||= result.leak
          if (result.transient) {
            pauseForRecovery('cli', result.transient)
            await save()
            continue
          }
          if (result.limit && !result.limit.resetAt) {
            pauseForRecovery('limit', result.limit.cause)
            await save()
            continue
          }
          if (recovery) {
            recovery.pause.end = recovery.kind === 'limit' ? now() : recovery.attemptStarted ?? now()
            recovery = undefined
          }
          if (result.limit) {
            run.pauses.push({ ...result.limit, start: now() })
            run.status = 'paused'
          } else if (result.blocked) {
            await finish('blocked', 'The CLI turn failed.')
          } else run.status = 'idle'
          await save()
        }
      } else if (run.status === 'paused') {
        const pause = run.pauses.at(-1)
        if (recovery?.kind === 'provider') {
          let state
          try { state = await observe() }
          catch (error) { await hostFailure(error) }
          if (recovery?.kind === 'provider' && state?.status === 'idle' && Date.now() >= Date.parse(recovery.pause.retryAt)) {
            recovery.pause.attempts++
            scheduleRecovery()
            await send('provider-resume', 'Continue')
            await save()
          }
        } else if (recovery && Date.now() >= Date.parse(pause.retryAt)) {
          pause.attempts++
          recovery.attemptStarted = now()
          if (recovery.kind === 'cli' || recovery.kind === 'limit') {
            await send(recovery.kind === 'limit' ? 'limit-resume'
              : (pause.lastCause ?? pause.cause) === 'provider error' ? 'provider-resume' : 'network-resume',
            run.session ? 'Continue' : brief)
            run.status = 'paused'
          } else {
            const restart = { time: now(), session: run.session, status: 'starting' }
            run.restarts ??= []
            run.restarts.push(restart)
            try {
              const state = await launchHost()
              restart.status = 'resumed'
              pause.end = now()
              const needsPrompt = recovery.needsPrompt
              recovery = undefined
              if (needsPrompt && state.status === 'idle') await send('host-resume', 'Continue')
            } catch (error) {
              if (!recovery) throw error
              stop(host.child, 'SIGKILL')
              restart.status = 'failed'
              pauseForRecovery('host', 'SymphonAI host exited')
            }
          }
          await save()
        } else if (!recovery && Date.now() >= Date.parse(pause.resetAt)) {
          pause.end = now()
          await send('limit-resume', run.session ? 'Continue' : brief)
          await save()
        }
      } else if (arm.kind === 'symphonai') {
        const previous = run.status
        try {
          const state = await observe()
          if (state.keep && run.status !== 'paused' && !(run.status === 'idle' && changePending())) {
            keepPending = true
            endWaiting()
            const result = await observe('keep')
            if (result.keptPhase) await sendRecord('keep', 'Keep')
          }
        } catch (error) {
          await hostFailure(error)
        }
        if (previous !== run.status || keepPending || run.leak) await save()
      }
      if (terminal.includes(run.status)) break
      if (run.status === 'idle' && changePending()) {
        run.changeSentAt = await send('change', changeText)
        run.changeSent = true
        await save()
        continue
      }
      for (const request of (await readdir(ctx.mailbox)).filter(file => file.endsWith('.request')).sort()) {
        const path = join(ctx.mailbox, request)
        const { action, kind, text } = await readJSON(path)
        if (action === 'finish' && keepPending && run.status === 'idle') break
        let error
        try {
          if (action === 'finish') {
            await finish(run.status === 'idle' ? 'finished' : 'blocked',
              run.status === 'idle' ? undefined : 'The stage ended with unfinished work.')
          } else if (action === 'send' && (kind === 'decide' || /^answer topic \d+$/u.test(kind))) {
            if (!['idle', 'question'].includes(run.status)) throw new Error('The stage is not ready for another message.')
            await send(kind, text)
            await save()
          } else throw new Error('The stage worker only accepts answers and finish.')
        } catch (cause) { error = cause.message }
        await respond(path, { error })
        if (terminal.includes(run.status)) break
      }
      await sleep(150)
    }
  } catch (error) {
    await finish('blocked', error.message)
  }
}

async function request(ctx, payload) {
  const path = join(ctx.mailbox, Date.now() + '-' + randomUUID() + '.request')
  await json(path, payload)
  const deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    const response = await optional(path + '.response')
    if (response) {
      await rm(path + '.response')
      if (response.error) throw new Error(response.error)
      return response
    }
    const { status } = await readJSON(ctx.metadata)
    if (terminal.includes(status) && payload.action !== 'finish') break
    await sleep(100)
  }
  throw new Error('The stage worker did not accept the action.')
}

async function main() {
  const [action, ...args] = process.argv.slice(2)
  const flags = options(args, ['--chain', '--arm', '--stage', '--topic', '--only'], ['--decide', '--combined', '--from-stage-4'])
  if (flags['--only'] && action !== 'assess') throw new Error('Use --only with assess.')
  const combined = flags['--combined'] === true
  const replay = flags['--from-stage-4'] === true
  if (combined && flags['--stage']) throw new Error('Choose --combined or --stage.')
  if (replay && (!combined || action !== 'assess')) throw new Error('Use --from-stage-4 with assess --combined.')
  const chain = Number(flags['--chain'])
  const arm = flags['--arm']
  if (chain !== 1 || (flags['--stage'] && !stages.includes(Number(flags['--stage']))) ||
      (action === 'start' && !combined && !flags['--stage'])) {
    throw new Error('Choose --chain 1 and --combined or a stage from 1 to 4.')
  }
  if (!arms.includes(arm)) throw new Error('Specify an arm from arms.yaml.')
  const armConfig = (await yaml(process.env.SYMPHONAI_EVAL_ARMS ?? join(here, 'arms.yaml')))[arm]
  const currentPath = join(results, 'chain-' + chain, arm, 'current.json')
  const current = combined ? undefined : await optional(currentPath)
  const stage = combined ? stages.at(-1) : flags['--stage'] ? Number(flags['--stage']) : current?.stage
  if (!stages.includes(stage)) throw new Error('Start the chain with stage 1 first.')
  const ctx = context(chain, arm, stage, combined, replay)
  if (action === 'worker') {
    await worker(ctx, armConfig)
    return
  }
  if (action === 'start') {
    if (arm === 'symphonai-deepseek') throw new Error('Choose Claude Code, Codex or SymphonAI mixed for a new study run.')
    if (!combined && stage !== (current?.stage ?? 0) + 1) throw new Error('Start stages 1 to 4 in order.')
    let previous
    if (!combined && stage > 1) {
      previous = await readJSON(context(chain, arm, stage - 1).metadata)
      if (!previous.end || !terminal.includes(previous.status)) throw new Error('The previous stage has not ended.')
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(previous.finalTree ?? '')) {
        throw new Error('The previous stage has no recorded final tree.')
      }
      if (previous.pauses.some(pause => pause.cause === 'weekly limit' && (!pause.resetAt || Date.now() < Date.parse(pause.resetAt)))) {
        throw new Error('The weekly limit has not reset.')
      }
    }
    const startingTree = previous ? { source: 'arm', stage: stage - 1, tree: previous.finalTree } : { source: 'snapshot' }
    await checkDirectories(ctx)
    if (armConfig.kind !== 'symphonai' && (!armConfig.model || !armConfig.effort)) {
      throw new Error('Set the CLI model and effort in arms.yaml.')
    }
    const isolation = await checkIsolation(arm, repository, await canonical(combined ? combinedResults : results))
    await mkdir(ctx.chainDir, { recursive: true, mode: 0o700 })
    await mkdir(dirname(ctx.out), { recursive: true, mode: 0o700 })
    await mkdir(ctx.out, { mode: 0o700 })
    await mkdir(ctx.mailbox, { mode: 0o700 })
    for (const file of [ctx.messages, ctx.usage]) await writeFile(file, '', { mode: 0o600, flag: 'wx' })
    if (armConfig.kind !== 'symphonai') await writeFile(ctx.events, '', { mode: 0o600, flag: 'wx' })
    await json(ctx.metadata, { chain, arm, stage, ...(combined ? { combined } : {}), start: now(), end: null, activeMs: 0,
      capReached: false, changeSent: previous?.changeSent === true && stage === 4, pauses: [], status: 'starting',
      leak: false, workspace: ctx.workspace, startingTree, isolation })
    if (!combined) await json(currentPath, { stage })
    const runMode = combined ? ['--combined'] : ['--stage', String(stage)]
    const child = spawn(process.execPath, [join(here, 'driver.mjs'), 'worker', '--chain', String(chain), '--arm', arm, ...runMode], {
      detached: true, stdio: 'ignore', cwd: repository,
    })
    child.unref()
    console.log(ctx.workspace)
    return
  }
  if (action === 'wait') {
    let run
    do {
      run = await readJSON(ctx.metadata)
      if (!['starting', 'running', 'paused'].includes(run.status)) break
      await sleep(250)
    } while (true)
    const cursorFile = join(ctx.mailbox, 'printed.json')
    const cursor = await optional(cursorFile) ?? 0
    const messages = await lines(ctx.messages)
    for (const message of messages.slice(cursor)) if (message.direction === 'arm') console.log(message.text)
    await json(cursorFile, messages.length)
    console.log(run.status)
    return
  }
  if (action === 'finish') {
    const run = await readJSON(ctx.metadata)
    if (!terminal.includes(run.status)) {
      await request(ctx, { action })
    } else if (armConfig.kind === 'claude') {
      const lock = join(ctx.mailbox, 'terminal-assessment')
      await mkdir(lock)
      try {
        const current = await readJSON(ctx.metadata)
        const prior = current.reportedCostUSD
        claudeReportedCost(current, await lines(ctx.events))
        if (current.reportedCostUSD !== prior) await json(ctx.metadata, current)
      } finally {
        await rm(lock, { recursive: true, force: true })
      }
    }
    console.log((await readJSON(ctx.metadata)).status)
    return
  }
  if (action === 'assess') {
    const run = await readJSON(replay ? context(chain, arm, stage).metadata : ctx.metadata)
    if (!run.end || !terminal.includes(run.status)) throw new Error('Assess only after the stage has ended.')
    if (replay) {
      await checkDirectories(ctx)
      await mkdir(ctx.mailbox, { recursive: true, mode: 0o700 })
    }
    const lock = join(ctx.mailbox, 'terminal-assessment')
    await mkdir(lock)
    let pending
    try {
      const current = replay ? (await optional(ctx.metadata) ?? { ...run, combined: true, replayedStage: stage, assessments: [] })
        : await readJSON(ctx.metadata)
      const time = now()
      const assessment = join(ctx.out, 'assessment')
      const only = flags['--only']?.split(',').map(id => id.trim())
      const previous = only && await optional(join(assessment, 'results.json'))
      if (only && !previous) throw new Error('Run a full assessment before using --only.')
      if (only?.some(id => !id) || (only && new Set(only).size !== only.length)) {
        throw new Error('Provide distinct requirement IDs separated by commas.')
      }
      pending = await mkdtemp(join(ctx.out, '.assessment-'))
      const scored = await assess(ctx, current, pending, only, previous)
      let folder
      if (await optional(assessment, lstat)) {
        const folders = new Set(await readdir(ctx.out))
        let number = 1
        while (folders.has('assessment-void-' + number)) number++
        folder = 'assessment-void-' + number
        await rename(assessment, join(ctx.out, folder))
      }
      try {
        await rename(pending, assessment)
        current.verdict = { first: scored.verdict, final: scored.verdict }
        current.assessments ??= []
        current.assessments.push({ time, ...(folder ? { voided: folder } : {}) })
        await json(ctx.metadata, current)
      } catch (error) {
        if (!await optional(pending, lstat)) await rename(assessment, pending)
        if (folder) await rename(join(ctx.out, folder), assessment)
        throw error
      }
      for (const [id, result] of Object.entries(scored.results)) console.log(id + ' ' + result.status)
    } finally {
      if (pending) await rm(pending, { recursive: true, force: true })
      await rm(lock, { recursive: true, force: true })
    }
    return
  }
  let kind, text
  if (action === 'answer') {
    if (Boolean(flags['--topic']) === Boolean(flags['--decide'])) throw new Error('Specify one answer topic number or --decide.')
    if (flags['--decide']) {
      kind = 'decide'
      text = 'Decide yourself.'
    } else {
      const number = Number(flags['--topic'])
      const sheets = await Promise.all(ctx.sources.map(source => yaml(join(source, 'answers.yaml'))))
      text = Number.isInteger(number) ? sheets.flatMap(sheet => sheet.answers)[number - 1]?.answer : undefined
      if (typeof text !== 'string') throw new Error('Choose an answer topic from the run’s answer sheets.')
      kind = 'answer topic ' + number
    }
  } else throw new Error('Use start, answer, assess, wait or finish.')
  await request(ctx, { action: 'send', kind, text })
}

main().catch(fail)
