#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, cp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { armEnvironment, cliCommand, cliTurn, signIn } from './cli.mjs'
import { fail, here, json, line, lines, now, optional, options, profileYAML, readJSON, repository, stop, subprocess, tasks, yaml } from './common.mjs'

const cap = 3 * 60 * 60_000
const recoveryCap = 2 * 60 * 60_000
const retryDelay = failures => Math.min(600_000, 15_000 * 2 ** Math.min(failures, 6))
const arms = ['claude-code', 'codex', 'symphonai-mixed', 'symphonai-deepseek']
const terminal = ['finished', 'timed out', 'blocked']
const drive = join(repository, 'tools/drive')
function harnessCLI() {
  const path = process.env.SYMPHONAI_DRIVE_CLI ?? (process.platform === 'darwin'
    ? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' : undefined)
  if (!path || !isAbsolute(path)) throw new Error('Set SYMPHONAI_DRIVE_CLI to the absolute path of the pinned Harness CLI.')
  return path
}
const results = resolve(process.env.SYMPHONAI_EVAL_RESULTS ?? join(repository, 'eval/results/runs'))
const base = resolve(process.env.SYMPHONAI_EVAL_HOME ?? join(homedir(), '.symphonai-eval/chains'))
const expand = path => path.startsWith('~/') ? join(homedir(), path.slice(2)) : resolve(path)

async function runCommand(program, args, context, message) {
  const { code } = await subprocess(program, args, context).done
  if (code !== 0) throw new Error(message)
}

async function control(file, action, text) {
  const { socketPath } = await readJSON(file)
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    socket.setTimeout(5_000, () => socket.destroy(new Error('The evaluation host stopped responding.')))
    socket.setEncoding('utf8')
    socket.once('error', reject)
    socket.once('connect', () => socket.write(JSON.stringify({ action, text }) + '\n'))
    let data = ''
    socket.on('data', chunk => { data += chunk })
    socket.once('end', () => {
      try {
        const result = JSON.parse(data)
        if (result.error) reject(new Error(result.error))
        else resolve(result)
      } catch { reject(new Error('The evaluation host returned no action result.')) }
    })
  })
}

function context(chain, arm, stage) {
  const chainDir = join(base, 'chain-' + chain, arm)
  const out = join(results, 'chain-' + chain, arm, 'stage-' + stage)
  return {
    chain, arm, stage, chainDir, out, mailbox: join(out, '.mailbox'), metadata: join(out, 'run.json'),
    messages: join(out, 'messages.jsonl'), usage: join(out, 'usage.jsonl'),
    source: join(tasks, 'chain-' + chain, 'stage-' + stage), workspace: join(chainDir, 'workspace'),
    home: join(chainDir, 'home'), driveState: join(chainDir, 'driver-' + stage),
    webPatch: join(chainDir, 'no-web.json'),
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

async function checkDirectories(ctx) {
  const [chain, output] = await Promise.all([canonical(ctx.chainDir), canonical(ctx.out)])
  const live = [join(homedir(), '.dsh'), join(homedir(), '.symphonai-app'), process.env.DSH_HOME].filter(Boolean)
  const protectedRoots = await Promise.all(live.map(path => canonical(resolve(path))))
  if (inside(repository, chain) || protectedRoots.some(path => inside(path, chain) || inside(path, output))) {
    throw new Error('Choose dedicated evaluation directories outside the live server home and keep the workspace outside this repository.')
  }
}

async function setup(ctx, arm) {
  const root = await realpath(base)
  const actual = await realpath(ctx.chainDir)
  if (actual !== join(root, 'chain-' + ctx.chain, ctx.arm)) throw new Error('Chain directories must not redirect through symlinks.')
  await mkdir(ctx.home, { mode: 0o700 })
  const env = armEnvironment(ctx.home)
  await runCommand('git', ['clone', '--quiet', '--no-hardlinks', '--', join(tasks, 'repo/snapshots/chain-' + ctx.chain), ctx.workspace],
    { env, cwd: ctx.chainDir }, 'Could not clone the chain snapshot.')
  await runCommand('git', ['remote', 'remove', 'origin'], { env, cwd: ctx.workspace }, 'Could not remove the snapshot remote.')
  const template = expand(arm.template)
  if (arm.kind === 'symphonai') {
    const harness = harnessCLI()
    if (!process.env.SYMPHONAI_EVAL_FIXTURE_PATCH) {
      if (await realpath(template) !== template) throw new Error('Choose the actual dedicated Harness template directory.')
      const entries = await readdir(template, { recursive: true, withFileTypes: true })
      if (entries.some(entry => entry.isSymbolicLink())) throw new Error('Use a standalone Harness template without links to other homes.')
      await cp(template, join(ctx.home, 'dsh'), { recursive: true, errorOnExist: true, force: false })
    }
    await runCommand(join(drive, 'setup.sh'), ['--eval', '--dsh-home', join(ctx.home, 'dsh')], {
      env: { ...env, SYMPHONAI_DRIVE_CLI: harness }, cwd: ctx.workspace,
    }, 'Could not install the evaluation profile.')
    const config = await subprocess(harness, ['--profile', 'symphonai-test', '--dump-default-config'], {
      cwd: ctx.workspace, env: { ...env, DSH_HOME: join(ctx.home, 'dsh') },
    }).done
    if (config.code !== 0) throw new Error('Could not compose the installed default profile.')
    const defaults = profileYAML(config.stdout)
    const patches = defaults.filter(entry => entry.name === '@deepseek-ai/dsh-agent-preset')
      .map(({ id, config }) => ({
        id, config: { ...config, plugins: config.plugins.filter(plugin => plugin.name !== '@deepseek-ai/dsh-tool-web') },
      }))
    if (!patches.some(entry => entry.id === 'preset-leader')) throw new Error('The evaluation Leader preset is missing.')
    await json(ctx.webPatch, [...patches, { id: 'tool-web', disabled: true }])
  } else await signIn(arm.kind, template, ctx.home)
}

function active(run, time = Date.now()) {
  const paused = run.pauses.reduce((total, pause) => total + Math.max(0,
    Date.parse(pause.end ?? new Date(time).toISOString()) - Date.parse(pause.start)), 0)
  return Math.max(0, time - Date.parse(run.start) - paused)
}

async function worker(ctx, arm) {
  const run = await readJSON(ctx.metadata)
  let host, cli, turn, socket, recovery
  let launches = 0
  const save = async () => {
    run.activeMs = Math.min(cap, active(run, run.end ? Date.parse(run.end) : Date.now()))
    await json(ctx.metadata, run)
  }
  const sendRecord = (kind, text, requirementIds) => line(ctx.messages, { time: now(), direction: 'user', kind, text, requirementIds })
  const armRecord = text => line(ctx.messages, { time: now(), direction: 'arm', text })
  const finish = async (status, reason) => {
    run.status = status
    run.end = now()
    run.capReached = status === 'timed out'
    if (reason) run.reason = reason
    const pause = run.pauses.at(-1)
    if (pause && !pause.end) pause.end = run.end
    await save()
  }
  const observe = async (action = 'poll', text) => {
    const result = await control(socket, action, text)
    if (run.session && result.sessionId !== run.session) throw new Error('The evaluation host returned a different conversation.')
    for (const message of result.messages) await line(ctx.messages, message)
    run.leak ||= result.leak
    run.session = result.sessionId
    run.status = result.status
    return result
  }
  const send = async (kind, text, requirementIds) => {
    await sendRecord(kind, text, requirementIds)
    run.status = 'running'
    if (arm.kind === 'symphonai') {
      try { await observe('send', text) }
      catch (error) { await hostFailure(error) }
    }
    else {
      turn = cliTurn(arm, ctx.home, ctx.workspace, text, run.session, {
        onChild: value => { cli = value },
        usageOutput: row => line(ctx.usage, row),
        textOutput: armRecord, protectedPath: repository,
      })
      turn.catch(() => {})
    }
  }
  const launchHost = async () => {
    const state = ctx.driveState + '-' + ++launches
    socket = join(state, 'state.json')
    const env = {
      ...armEnvironment(ctx.home), SYMPHONAI_DRIVE_CLI: harnessCLI(), SYMPHONAI_DRIVE_STATE: state,
      EVAL_PROTECTED_PATH: repository, EVAL_RESUME_SESSION: run.session,
    }
    const args = [join(drive, 'drive.mjs'), 'serve', '--cwd', ctx.workspace, '--dsh-home', join(ctx.home, 'dsh'),
      '--usage-ledger', ctx.usage, '--config-patch', ctx.webPatch, '--driver-plugin', join(here, 'bridge.mjs')]
    if (process.env.SYMPHONAI_EVAL_FIXTURE_PATCH) args.push('--fixture-patch', process.env.SYMPHONAI_EVAL_FIXTURE_PATCH)
    host = subprocess(process.execPath, args, { cwd: ctx.workspace, env, detached: true })
    const deadline = Math.min(Date.now() + 50_000, recovery?.deadline ?? Infinity)
    while (!await optional(socket)) {
      const exited = await Promise.race([host.done.then(() => true, () => true), sleep(100, false)])
      if (exited || Date.now() >= deadline) {
        stop(host.child, 'SIGKILL')
        throw new Error('The isolated evaluation host did not start.')
      }
    }
    return observe()
  }

  const pauseForRecovery = (kind, cause) => {
    if (!recovery) {
      const pause = { cause, start: now(), attempts: 0 }
      run.pauses.push(pause)
      recovery = { kind, pause, needsPrompt: run.status !== 'idle', deadline: Date.parse(pause.start) + recoveryCap }
    } else if (cause !== recovery.pause.cause) recovery.pause.lastCause = cause
    recovery.pause.retryAt = new Date(Math.min(Date.now() + retryDelay(recovery.pause.attempts), recovery.deadline)).toISOString()
    run.status = 'paused'
  }
  const hostFailure = async error => {
    const exited = await Promise.race([host.done.then(() => true, () => true), sleep(300, false)])
    if (!run.session || !exited) throw error
    pauseForRecovery('host', 'SymphonAI host exited')
    await save()
  }

  try {
    if (ctx.stage === 1) await setup(ctx, arm)
    if (arm.kind === 'symphonai') await launchHost()

    await send('brief', await readFile(join(ctx.source, 'brief.md'), 'utf8'))
    await save()
    while (!terminal.includes(run.status)) {
      if (active(run) >= cap) {
        await finish('timed out')
        break
      }
      if (recovery && Date.now() >= recovery.deadline) {
        await finish('blocked', 'Recovery exceeded two hours: ' + (recovery.pause.lastCause ?? recovery.pause.cause) + '.')
        break
      }
      if (turn) {
        const result = await Promise.race([turn, sleep(100)])
        if (result) {
          turn = undefined
          run.session = result.session ?? run.session
          run.leak ||= result.leak
          if (result.ownCost !== undefined) run.reportedCostUSD = (run.reportedCostUSD ?? 0) + result.ownCost
          if (result.transient && run.session) {
            pauseForRecovery('cli', result.transient)
            await save()
            continue
          }
          if (recovery) {
            recovery.pause.end = recovery.attemptStarted ?? now()
            recovery = undefined
          }
          if (result.limit && result.limit.resetAt && run.session) {
            run.pauses.push({ ...result.limit, start: now() })
            run.status = 'paused'
          } else if (result.limit || result.blocked) {
            if (result.limit) run.pauses.push({ ...result.limit, start: now() })
            await finish('blocked', result.limit ? 'The CLI did not provide a resumable limit reset.'
              : result.transient ? 'The CLI reported a ' + result.transient + ' before providing a session.' : 'The CLI turn failed.')
          } else run.status = 'idle'
          await save()
        }
      } else if (run.status === 'paused') {
        const pause = run.pauses.at(-1)
        if (recovery && Date.now() >= Date.parse(pause.retryAt)) {
          pause.attempts++
          recovery.attemptStarted = now()
          if (recovery.kind === 'cli') {
            await send('network-resume', 'Continue')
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
          await send('limit-resume', 'Continue')
          await save()
        }
      } else if (arm.kind === 'symphonai') {
        const previous = run.status
        try {
          const state = await observe()
          if (state.keep) {
            const result = await observe('keep')
            if (result.keptPhase) await sendRecord('keep', 'Keep')
          }
        } catch (error) {
          await hostFailure(error)
        }
        if (previous !== run.status || run.leak) await save()
      }
      if (terminal.includes(run.status)) break
      for (const request of (await readdir(ctx.mailbox)).filter(file => file.endsWith('.request')).sort()) {
        const path = join(ctx.mailbox, request)
        const { action, kind, text, requirementIds } = await readJSON(path)
        let error
        try {
          if (action === 'finish') {
            await finish(run.status === 'idle' ? 'finished' : 'blocked',
              run.status === 'idle' ? undefined : 'The stage ended with unfinished work.')
          } else {
            if (!['idle', 'question'].includes(run.status)) throw new Error('The stage is not ready for another message.')
            if (kind === 'correct' && run.correctSent) throw new Error('The corrective message was already sent.')
            if (kind === 'change' && run.changeSent) throw new Error('The change message was already sent.')
            await send(kind, text, requirementIds)
            if (kind === 'correct') {
              run.correctSent = true
              run.correctedRequirements = requirementIds
            }
            if (kind === 'change') run.changeSent = true
            await save()
          }
        } catch (cause) { error = cause.message }
        await json(path + '.response', { error })
        await rm(path)
        if (terminal.includes(run.status)) break
      }
      await sleep(150)
    }
  } catch (error) {
    await finish('blocked', error.message)
  } finally {
    stop(cli)
    stop(host?.child)
    await Promise.race([Promise.allSettled([turn, host?.done]), sleep(3_000)])
    stop(cli, 'SIGKILL')
    stop(host?.child, 'SIGKILL')
  }
}

async function request(ctx, payload) {
  const path = join(ctx.mailbox, Date.now() + '-' + randomUUID() + '.request')
  await json(path, payload)
  for (let i = 0; i < 120; i++) {
    const response = await optional(path + '.response')
    if (response) {
      await rm(path + '.response')
      if (response.error) throw new Error(response.error)
      return
    }
    if (terminal.includes((await readJSON(ctx.metadata)).status) && payload.action !== 'finish') break
    await sleep(100)
  }
  throw new Error('The stage worker did not accept the action.')
}

async function main() {
  const [action, ...args] = process.argv.slice(2)
  const flags = options(args, ['--chain', '--arm', '--stage', '--topic', '--assessment'], ['--decide'])
  const chain = Number(flags['--chain'])
  const arm = flags['--arm']
  if (![1, 2].includes(chain) || !arms.includes(arm)) throw new Error('Specify --chain 1 or 2 and an arm from arms.yaml.')
  const armConfig = (await yaml(process.env.SYMPHONAI_EVAL_ARMS ?? join(here, 'arms.yaml')))[arm]
  const currentPath = join(context(chain, arm, 1).chainDir, 'chain.json')
  const current = await optional(currentPath)
  const stage = action === 'start' ? Number(flags['--stage']) : current?.stage
  if (![1, 2, 3, 4].includes(stage)) throw new Error('Choose a stage from 1 to 4, or start the chain first.')
  const ctx = context(chain, arm, stage)
  if (action === 'worker') {
    await worker(ctx, armConfig)
    return
  }
  if (action === 'start') {
    if (stage !== (current?.stage ?? 0) + 1) throw new Error('Start the next stage in order.')
    if (current) {
      const previous = await readJSON(context(chain, arm, current.stage).metadata)
      if (!terminal.includes(previous.status)) throw new Error('Finish the current stage first.')
      if (previous.pauses.some(pause => pause.cause === 'weekly limit' && (!pause.resetAt || Date.now() < Date.parse(pause.resetAt)))) {
        throw new Error('The weekly limit has not reset.')
      }
    }
    await checkDirectories(ctx)
    if (armConfig.kind === 'symphonai') {
      const executable = harnessCLI()
      await access(executable, constants.X_OK).catch(() => {
        throw new Error('Check SYMPHONAI_DRIVE_CLI: the pinned Harness CLI is not executable at ' + executable)
      })
    } else cliCommand(armConfig, ctx.home)
    await mkdir(ctx.chainDir, { recursive: true, mode: 0o700 })
    await mkdir(dirname(ctx.out), { recursive: true, mode: 0o700 })
    await mkdir(ctx.out, { mode: 0o700 })
    await mkdir(ctx.mailbox, { mode: 0o700 })
    for (const file of [ctx.messages, ctx.usage]) await writeFile(file, '', { mode: 0o600, flag: 'wx' })
    await json(ctx.metadata, { chain, arm, stage, start: now(), end: null, activeMs: 0,
      capReached: false, changeSent: false, pauses: [], status: 'starting', leak: false, workspace: ctx.workspace })
    await json(currentPath, { stage })
    const child = spawn(process.execPath, [join(here, 'driver.mjs'), 'worker', '--chain', String(chain), '--arm', arm], {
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
    if (!terminal.includes((await readJSON(ctx.metadata)).status)) await request(ctx, { action })
    console.log((await readJSON(ctx.metadata)).status)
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
  } else if (action === 'change' && stage === 3) {
    kind = 'change'
    const change = await optional(join(ctx.source, 'change.md'), file => readFile(file, 'utf8'))
    text = change?.split(/\r?\n/u).filter(row => /^>(?: |$)/u.test(row)).map(row => row.replace(/^> ?/u, '')).join('\n')
    if (!text) throw new Error('This stage has no change message.')
  } else if (action === 'correct' && flags['--assessment']) {
    const assessment = await readJSON(resolve(flags['--assessment']))
    const { requirements } = await yaml(join(ctx.source, 'requirements.yaml'))
    const failed = requirements.filter(item => item.mandatory && assessment.results?.[item.id]?.status === 'fail')
    if (assessment.chain !== chain || assessment.stage !== stage || !failed.length) throw new Error('Provide assessment results with a failed mandatory requirement in this stage.')
    kind = 'correct'
    requirementIds = failed.map(item => item.id)
    text = ['Please address the following requirements.', ...failed.map(item => item.text)].join('\n')
  } else throw new Error('Use start, answer, change, correct, wait or finish.')
  await request(ctx, { action: 'send', kind, text, requirementIds })
}

main().catch(fail)
