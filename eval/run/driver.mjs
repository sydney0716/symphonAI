#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, cp, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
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
const results = resolve(process.env.SYMPHONAI_EVAL_RESULTS ?? join(repository, 'eval/results/runs'))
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

function context(chain, arm, stage) {
  const study = relative(operatorView, base)
  if (study === '..' || study.startsWith('../')) throw new Error('Set SYMPHONAI_EVAL_HOME under ' + operatorView + '.')
  const chainDir = join(operatorView, arm, study, 'chain-' + chain, 'stage-' + stage)
  const out = join(results, 'chain-' + chain, arm, 'stage-' + stage)
  return {
    chain, arm, stage, chainDir, out, mailbox: join(out, '.mailbox'), metadata: join(out, 'run.json'),
    messages: join(out, 'messages.jsonl'), usage: join(out, 'usage.jsonl'), events: join(out, 'events.jsonl'),
    source: join(tasks, 'chain-' + chain, 'stage-' + stage), workspace: join(chainDir, 'workspace'),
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

async function setup(ctx, arm) {
  const actual = await realpath(ctx.chainDir)
  if (actual !== ctx.chainDir) {
    throw new Error('Stage directories must not redirect through symlinks.')
  }
  await mkdir(ctx.home, { mode: 0o700 })
  await mkdir(join(ctx.home, 'tmp'), { mode: 0o700 })
  const env = armEnvironment(ctx.home)
  await runCommand('git', ['clone', '--quiet', '--no-hardlinks', '--', join(tasks, 'repo/snapshots/chain-' + ctx.chain), ctx.workspace],
    { env, cwd: ctx.chainDir }, 'Could not clone the chain snapshot.')
  await runCommand('git', ['remote', 'remove', 'origin'], { env, cwd: ctx.workspace }, 'Could not remove the snapshot remote.')
  if (ctx.stage === 3) {
    const git = async (args, overrides = {}) => {
      const { code, stdout } = await subprocess('git', args, { cwd: ctx.workspace, env, ...overrides }).done
      if (code !== 0) throw new Error('Could not prepare the Fit3 snapshot with git ' + args[0] + '.')
      return stdout
    }
    const snapshot = await git(['cat-file', 'commit', 'HEAD'])
    for (const stage of [1, 2]) {
      await git(['apply', '--index', join(context(ctx.chain, ctx.arm, stage).source, 'reference/reference.patch')])
    }
    const tree = (await git(['write-tree'])).trim()
    const commit = (await git(['hash-object', '-t', 'commit', '-w', '--stdin'], {
      input: snapshot.replace(/^tree [a-f0-9]+\n/u, 'tree ' + tree + '\n'),
    })).trim()
    await git(['update-ref', 'HEAD', commit])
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

const assessmentDir = (ctx, run) => join(ctx.out, run.correctSent ? 'assessment-2' : 'assessment')

async function assess(ctx, run) {
  const { requirements } = await yaml(join(ctx.source, 'requirements.yaml'))
  const { run: evaluate } = await import('../tasks/harness/run.mjs')
  const results = await evaluate({
    chain: ctx.chain, stage: ctx.stage, source: ctx.workspace, out: assessmentDir(ctx, run), metadata: run,
  })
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

async function worker(ctx, arm, resumeIdle) {
  const run = await readJSON(ctx.metadata)
  if (resumeIdle && (arm.kind === 'symphonai' || run.status !== 'idle' || run.end || run.correctSent || !run.firstAssessment)) {
    throw new Error('Resume only an idle CLI stage with an assessment and no correction or end.')
  }
  const change = await optional(join(ctx.source, 'change.md'), file => readFile(file, 'utf8'))
  const changeText = change?.split(/\r?\n/u).filter(row => /^>(?: |$)/u.test(row)).map(row => row.replace(/^> ?/u, '')).join('\n')
  const changePending = () => changeText && !run.changeSent
  let host, cli, turn, recovery, assessment
  let usageSize, providerCall
  let providerCallsSeen = 0
  let launches = 0
  let eventCount = resumeIdle ? (await lines(ctx.events)).length : 0
  if (arm.kind !== 'symphonai' && !resumeIdle) {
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
  run.interventions ??= { answer: 0, decide: 0, change: 0, correct: 0, keep: 0, resume: 0 }
  run.assessmentRedos ??= []
  const sendRecord = async (kind, text, requirementIds) => {
    const time = now()
    await line(ctx.messages, { time, direction: 'user', kind, text, requirementIds })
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
    run.capReached = status === 'timed out'
    if (reason) run.reason = reason
    const pause = run.pauses.at(-1)
    if (pause && !pause.end) pause.end = run.end
    await stopArms()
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
  const send = async (kind, text, requirementIds) => {
    endWaiting()
    const sentAt = await sendRecord(kind, text, requirementIds)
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
    const state = join(ctx.home, 'host-' + ++launches, 'state.json')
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
    const brief = await readFile(join(ctx.source, 'brief.md'), 'utf8')
    if (!resumeIdle) {
      await setup(ctx, arm)
      const { snapshotTree } = await import('../tasks/harness/run.mjs')
      run.entryTree = await snapshotTree(ctx.workspace, tmpdir(), armEnvironment(ctx.home))
      if (ctx.stage === 3) run.armBaselineTree = run.entryTree
      await save()
      if (arm.kind === 'symphonai') await launchHost()

      await send('brief', brief)
    }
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
      if (assessment) {
        const response = await Promise.race([assessment.done, sleep(100)])
        if (response) {
          if (response.error && assessment.archived) {
            await rm(assessmentDir(ctx, run), { recursive: true, force: true })
            await rename(assessment.archived, assessmentDir(ctx, run))
            delete run.assessmentRedos.at(-1).folder
          }
          run.pauses.at(-1).end = now()
          run.status = 'idle'
          if (response.verdict) {
            run.verdict = { first: assessment.redo ? response.verdict : run.verdict?.first ?? response.verdict, final: response.verdict }
          }
          await save()
          await respond(assessment.path, response)
          assessment = undefined
        }
      } else if (turn) {
        const result = await Promise.race([turn, sleep(100)])
        if (result) {
          turn = undefined
          run.session = result.session ?? run.session
          run.leak ||= result.leak
          if (result.ownCost !== undefined) run.reportedCostUSD = (run.reportedCostUSD ?? 0) + result.ownCost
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
        if (path === assessment?.path) continue
        const { action, kind, text, requirementIds, redo } = await readJSON(path)
        if (action === 'assess' && keepPending && run.status === 'idle') break
        let error
        try {
          if (assessment) throw new Error('The stage assessment is still running.')
          if (action === 'assess') {
            if (run.status !== 'idle') throw new Error('The stage must be open and idle to assess it.')
            const pause = { cause: 'assessment', start: now() }
            const current = assessmentDir(ctx, run)
            let archived
            if (redo) {
              if (run.correctSent || run.end || !run.firstAssessment) {
                throw new Error('Redo requires an open stage with a prior assessment and no corrective message.')
              }
              const folders = new Set(await readdir(ctx.out))
              if (!(await optional(current, lstat))?.isDirectory()) throw new Error('There is no current assessment to redo.')
              let number = 1
              while (folders.has('assessment-void-' + number)) number++
              const folder = 'assessment-void-' + number
              archived = join(ctx.out, folder)
              await rename(current, archived)
              run.assessmentRedos.push({ time: pause.start, folder })
            } else run.firstAssessment ??= { time: pause.start, ...(arm.kind === 'symphonai' ? {} : { eventCount }) }
            endWaiting(pause.start)
            const metadata = structuredClone(run)
            run.pauses.push(pause)
            run.status = 'assessing'
            await save()
            const done = assess(ctx, metadata).catch(cause => ({ error: cause.message }))
            assessment = { path, done, redo, archived }
            continue
          } else if (action === 'finish') {
            await finish(run.status === 'idle' ? 'finished' : 'blocked',
              run.status === 'idle' ? undefined : 'The stage ended with unfinished work.')
          } else {
            if (!['idle', 'question'].includes(run.status)) throw new Error('The stage is not ready for another message.')
            if (kind === 'correct' && run.status !== 'idle') throw new Error('The stage must be open and idle to correct it.')
            if (kind === 'correct' && run.correctSent) throw new Error('The corrective message was already sent.')
            await send(kind, text, requirementIds)
            if (kind === 'correct') {
              run.correctSent = true
              run.correctedRequirements = requirementIds
            }
            await save()
          }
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
  let deadline = Date.now() + 12_000
  while (Date.now() < deadline) {
    const response = await optional(path + '.response')
    if (response) {
      await rm(path + '.response')
      if (response.error) throw new Error(response.error)
      return response
    }
    const { status } = await readJSON(ctx.metadata)
    if (terminal.includes(status) && payload.action !== 'finish') break
    if (payload.action === 'assess' && status === 'assessing') deadline = Date.now() + 12_000
    await sleep(100)
  }
  throw new Error('The stage worker did not accept the action.')
}

async function main() {
  const [action, ...args] = process.argv.slice(2)
  const flags = options(args, ['--chain', '--arm', '--stage', '--topic', '--assessment'], ['--decide', '--redo', '--resume-idle'])
  if (flags['--redo'] && action !== 'assess') throw new Error('Use --redo only with assess.')
  if (flags['--resume-idle'] && action !== 'worker') throw new Error('Use --resume-idle only to restart an idle CLI worker.')
  const chain = Number(flags['--chain'])
  const arm = flags['--arm']
  if (chain !== 1 || (flags['--stage'] && ![1, 3].includes(Number(flags['--stage']))) ||
      (action === 'start' && !flags['--stage'])) {
    throw new Error('Choose one of the two study stages: --chain 1 --stage 1 (Lift goals) or --chain 1 --stage 3 (Fit3).')
  }
  if (!arms.includes(arm)) throw new Error('Specify an arm from arms.yaml.')
  const armConfig = (await yaml(process.env.SYMPHONAI_EVAL_ARMS ?? join(here, 'arms.yaml')))[arm]
  const currentPath = join(results, 'chain-' + chain, arm, 'current.json')
  const current = await optional(currentPath)
  const stage = flags['--stage'] ? Number(flags['--stage']) : current?.stage
  if (![1, 3].includes(stage)) throw new Error('Start Lift goals (stage 1) or Fit3 (stage 3) first.')
  const ctx = context(chain, arm, stage)
  if (action === 'worker') {
    await worker(ctx, armConfig, flags['--resume-idle'])
    return
  }
  if (action === 'start') {
    if ([1, 3].includes(current?.stage) && current.stage !== stage) {
      const previous = await readJSON(context(chain, arm, current.stage).metadata)
      if (previous.pauses.some(pause => pause.cause === 'weekly limit' && (!pause.resetAt || Date.now() < Date.parse(pause.resetAt)))) {
        throw new Error('The weekly limit has not reset.')
      }
    }
    await checkDirectories(ctx)
    if (armConfig.kind !== 'symphonai' && (!armConfig.model || !armConfig.effort)) {
      throw new Error('Set the CLI model and effort in arms.yaml.')
    }
    const isolation = await checkIsolation(arm, repository, await canonical(results))
    await mkdir(ctx.chainDir, { recursive: true, mode: 0o700 })
    await mkdir(dirname(ctx.out), { recursive: true, mode: 0o700 })
    await mkdir(ctx.out, { mode: 0o700 })
    await mkdir(ctx.mailbox, { mode: 0o700 })
    for (const file of [ctx.messages, ctx.usage]) await writeFile(file, '', { mode: 0o600, flag: 'wx' })
    if (armConfig.kind !== 'symphonai') await writeFile(ctx.events, '', { mode: 0o600, flag: 'wx' })
    await json(ctx.metadata, { chain, arm, stage, start: now(), end: null, activeMs: 0,
      capReached: false, changeSent: false, pauses: [], status: 'starting', leak: false, workspace: ctx.workspace,
      isolation })
    await json(currentPath, { stage })
    const child = spawn(process.execPath, [join(here, 'driver.mjs'), 'worker', '--chain', String(chain), '--arm', arm, '--stage', String(stage)], {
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
      if (!['starting', 'running', 'paused', 'assessing'].includes(run.status)) break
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
    if (!terminal.includes((await readJSON(ctx.metadata)).status)) await request(ctx, { action })
    console.log((await readJSON(ctx.metadata)).status)
    return
  }
  if (action === 'assess') {
    const run = await readJSON(ctx.metadata)
    let scored
    if (flags['--redo']) {
      if (run.status !== 'idle' || run.end || run.correctSent || !run.firstAssessment) {
        throw new Error('Redo requires an idle, open stage with a prior assessment and no corrective message.')
      }
      if (!run.assessmentRedos) throw new Error('Restart the idle CLI worker with --resume-idle before redoing assessment.')
      scored = await request(ctx, { action, redo: true })
    } else if (run.status === 'idle') scored = await request(ctx, { action })
    else if (['timed out', 'blocked'].includes(run.status)) {
      const lock = join(ctx.mailbox, 'terminal-assessment')
      await mkdir(lock)
      try {
        const current = await readJSON(ctx.metadata)
        if (current.verdict || await optional(join(assessmentDir(ctx, current), 'results.json'))) {
          throw new Error('The ended stage already has an assessment.')
        }
        current.firstAssessment ??= { time: now(), eventCount: (await lines(ctx.events)).length }
        scored = await assess(ctx, current)
        current.verdict = { first: scored.verdict, final: scored.verdict }
        await json(ctx.metadata, current)
      } finally { await rm(lock, { recursive: true, force: true }) }
    } else throw new Error('Assess an idle stage or an unassessed stage that timed out or was blocked.')
    for (const [id, result] of Object.entries(scored.results)) console.log(id + ' ' + result.status)
    return
  }
  let kind, text, requirementIds
  if (action === 'answer') {
    if (Boolean(flags['--topic']) === Boolean(flags['--decide'])) throw new Error('Specify one answer topic number or --decide.')
    if (flags['--decide']) {
      kind = 'decide'
      text = 'Decide yourself.'
    } else {
      const number = Number(flags['--topic'])
      const sheet = await yaml(join(ctx.source, 'answers.yaml'))
      text = Number.isInteger(number) ? sheet.answers[number - 1]?.answer : undefined
      if (typeof text !== 'string') throw new Error('Choose an answer topic from the stage sheet.')
      kind = 'answer topic ' + number
    }
  } else if (action === 'correct') {
    const run = await readJSON(ctx.metadata)
    if (run.status !== 'idle') throw new Error('The stage must be open and idle to correct it.')
    if (run.correctSent) throw new Error('The corrective message was already sent.')
    const file = flags['--assessment'] ? resolve(flags['--assessment']) : join(assessmentDir(ctx, run), 'results.json')
    const assessment = await optional(file)
    const { requirements } = await yaml(join(ctx.source, 'requirements.yaml'))
    const failed = requirements.filter(item => item.mandatory && assessment?.results?.[item.id]?.status === 'fail')
    if (assessment?.chain !== chain || assessment.stage !== stage || !failed.length) throw new Error('Provide assessment results with a failed mandatory requirement in this stage.')
    const earlier = new Map()
    for (let previous = 1; previous < stage; previous++) {
      const { requirements } = await yaml(join(context(chain, arm, previous).source, 'requirements.yaml'))
      for (const item of requirements) earlier.set(item.id, item)
    }
    const correction = new Map(failed.map(item => [item.id, item]))
    const suiteFailures = new Set()
    for (const id of correction.keys()) {
      const { reason, newFailures } = assessment.results[id]
      const named = reason?.match(/^Earlier tests failed: ((?:C2)?R\d+\.\d+(?:, (?:C2)?R\d+\.\d+)*)/u)?.[1]
      for (const prior of named?.split(', ') ?? []) {
        if (earlier.has(prior) && assessment.results[prior]?.status === 'fail') correction.set(prior, earlier.get(prior))
      }
      for (const name of Object.values(newFailures ?? {}).flat()) suiteFailures.add(name)
    }
    kind = 'correct'
    requirementIds = [...correction.keys()]
    text = ['Please address the following requirements.', ...[...correction.values()].map(item => item.text), ...suiteFailures].join('\n')
  } else throw new Error('Use start, answer, assess, correct, wait or finish.')
  await request(ctx, { action: 'send', kind, text, requirementIds })
}

main().catch(fail)
