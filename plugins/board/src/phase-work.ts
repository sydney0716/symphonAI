import { createWorkspaces } from './workspaces.js'
import { createRecovery } from './recovery.js'
import { createDecisions, createPhaseCheckAgent, runPhaseSetup } from './decisions.js'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { git, serial, repository, branchName, uniquePath, exclude, prepare, exists } from './git.js'
import type { WorkStore } from './store.js'
import { isPhaseSpec, phaseRunFor, type Entry, type PhaseRun } from './work.js'
import type {} from './index.js'
import { phaseName, resolvePhase } from './roadmap.js'
import { reviewPending } from './reviews.js'
interface Directory {
  ensure(agent: Agent, signal?: AbortSignal): Promise<string>
  set(agent: Agent, path: string, signal?: AbortSignal): Promise<string>
}
export function createPhaseRuns(ctx: Context, store: WorkStore) {
  const workspaces = createWorkspaces(ctx),
    decisions = createDecisions(ctx, store),
    recovery = createRecovery(ctx, store)
  const directory = () => ctx.get('workingDirectory') as Directory
  const update = async (root: string, id: string, change: (phaseRun: PhaseRun) => PhaseRun) =>
    store.transact(root, current => ({
      data: { ...current, phaseRuns: current.phaseRuns?.map(phaseRun => (phaseRun.id === id ? change(phaseRun) : phaseRun)) },
      result: undefined,
    }))
  const entryUpdate = async (root: string, id: string, change: (entry: Entry) => Entry) =>
    store.mutate(root, agents => ({
      agents: agents.map(agent => ({ ...agent, entries: agent.entries.map(entry => (entry.id === id ? change(entry) : entry)) })),
      result: undefined,
    }))
  const preview = async (leader: Agent, entry: Entry) => {
    const info = await repository(await directory().ensure(leader))
    if (!info)
      return { detail: 'Builds directly in your project folder, since it has no git commit yet.', info: undefined, branch: undefined }
    const branch = await branchName(info.repo, entry.plan!.summary)
    if (
      entry.plan!.drafts.length +
        ((await store.read(leader.id)).queue ?? []).filter(item => item.state === 'queued' || item.state === 'held').length >
      16
    )
      throw new Error('Plan exceeds the 16-item queue capacity; split the plan before approval.')
    return { detail: `Runs on a new branch ${branch} from your last commit. Uncommitted changes are not included.`, info, branch }
  }
  const starting = new Map<string, Promise<string>>()
  const startPlan = async (leader: Agent, planEntry: Entry) => {
    const stopped = () => ctx.symphonaiBoard.stops.isHeld(leader.id)
    const link = planEntry.phase
    const name = await phaseName(link, 'Approved work')
    const waiting = () => `${name} approved; waiting for resume.`
    if (stopped()) return waiting()
    const snapshot = await store.read(leader.id)
    let phaseRun = snapshot.phaseRuns?.find(run => run.plan_id === planEntry.plan_id)
    if (!phaseRun) {
      const latest = snapshot.agents.flatMap(agent => agent.entries).findLast(entry =>
        entry.phase?.key === link?.key && entry.phase?.project === link?.project && entry.plan?.decision?.state === 'approved')
      const phase = link && await resolvePhase(link).catch(() => undefined)
      if (!phase || latest?.id !== planEntry.id || phase.runs?.at(-1)?.session !== leader.id)
        return `${name} is no longer the current plan.`
    }
    if (phaseRun && !phaseRun.creation_pending && phaseRun.initial_queued !== false)
      return `${name} is ${phaseRun.state} on branch ${phaseRun.branch}.`
    const assessment = phaseRun ? { info: { repo: phaseRun.repo, base: phaseRun.base } } : await preview(leader, planEntry)
    if (!assessment.info) return `${name} approved: no git commit; send the approved drafts in the project folder.`
    const checked = async (cwd: string, ...args: string[]) => {
      if (stopped()) throw new Error('Work is stopped.')
      return git(cwd, ...args)
    }
    try {
      await serial(assessment.info.repo, async () => {
        if (stopped()) return
        if (!phaseRun) {
          const id = `phase-${planEntry.plan_id}`,
            branch = await branchName(assessment.info!.repo, planEntry.plan!.summary),
            path = await uniquePath(assessment.info!.repo, id),
            original_batch = planEntry.batch_id ?? `initial:${leader.id}`
          phaseRun = {
            id,
            phase: planEntry.phase,
            plan_id: planEntry.plan_id!,
            repo: assessment.info!.repo,
            base: assessment.info!.base,
            branch,
            integration_path: path,
            batch_id: `${original_batch}/${id}`,
            original_batch,
            state: 'running',
            creation_pending: true,
            initial_queued: false,
          }
          await store.transact(leader.id, current => ({
            data: {
              ...current,
              phaseRuns: [
                ...(current.phaseRuns ?? []).filter(run => !link || run.phase?.key !== link.key || run.phase.project !== link.project),
                stopped() ? { ...phaseRun!, state: 'paused' as const, paused_from: 'running' as const } : phaseRun!,
              ],
            },
            result: undefined,
          }))
        }
        if (phaseRun.creation_pending) {
          if (stopped()) return
          await exclude(phaseRun.repo)
          try {
            await checked(phaseRun.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/' + phaseRun.branch)
          } catch (error) {
            if (stopped()) throw error
            await checked(phaseRun.repo, 'branch', phaseRun.branch, phaseRun.base)
          }
          if (!(await exists(phaseRun.integration_path))) await checked(phaseRun.repo, 'worktree', 'add', phaseRun.integration_path, phaseRun.branch)
          if (stopped()) return
          const warnings = await prepare(phaseRun.repo, phaseRun.integration_path, planEntry.plan!.setup === undefined)
          await update(leader.id, phaseRun.id, value => ({ ...value, creation_pending: false, warnings }))
        }
      })
      if (stopped() || !phaseRun) return waiting()
      const latest = (await store.read(leader.id)).agents.flatMap(owner => owner.entries).find(entry => entry.id === planEntry.id)!
      await ctx.symphonaiBoard.queue.enqueuePlan(
        leader,
        latest.plan!.drafts.flatMap((draft, index) =>
          draft.sent_as ? [] : [{ draft: `${planEntry.plan_id}.${index + 1}`, follows: 'new' }],
        ),
        { batch_id: phaseRun.batch_id, original_batch: phaseRun.original_batch, stopSensitive: true },
      )
      await update(leader.id, phaseRun.id, value => ({ ...value, initial_queued: true }))
    } catch {
      if (stopped()) return waiting()
      if (!phaseRun) throw new Error('Could not start the phase.')
      await update(leader.id, phaseRun.id, value => ({
        ...value,
        state: 'needs_attention',
        reason: 'Could not prepare the phase or queue all drafts.',
      }))
      return `${name} could not prepare its branch or queue all drafts. Tell the person what broke in one or two lines.`
    }
    return `${name} is running on branch ${phaseRun.branch}: ${planEntry.plan!.drafts.length} specs queued.`
  }
  const start = (leader: Agent, entry: Entry) => {
    const key = `${leader.id}:${entry.id}`,
      prior = starting.get(key)
    if (prior) return prior
    const pending = ctx.symphonaiBoard.stops.track(leader.id, () => startPlan(leader, entry)).finally(() => starting.delete(key))
    starting.set(key, pending)
    return pending
  }
  const beforeDelivery = async (root: string, child: string, entry: Entry, parent: Entry | undefined, signal: AbortSignal):
    Promise<{ workspace?: string; setupFailure?: string }> => {
    if (ctx.symphonaiBoard.stops.isHeld(root)) throw new Error('Work is stopped.')
    if (!isPhaseSpec(entry)) {
      const leader = ctx.agents.get(root as Agent['id'])
      if (!leader) return {}
      const project = await directory().ensure(leader),
        cwd = entry.spec?.cwd ?? parent?.spec?.cwd
      let path = cwd ? resolve(project, cwd) : project
      if (!cwd && entry.follows && ctx.agents.get(child as Agent['id']))
        try {
          path = await directory().ensure(ctx.agents.get(child as Agent['id'])!)
        } catch {}
      workspaces.set(child, path)
      return { workspace: path }
    }
    const snapshot = await store.read(root)
    const phaseRun = phaseRunFor(snapshot, entry)
    if (!phaseRun) throw new Error('Phase work is unavailable.')
    if (entry.review) {
      workspaces.set(child, phaseRun.integration_path)
      await entryUpdate(root, entry.id, value => ({ ...value, worktree: phaseRun.integration_path }))
      return { workspace: phaseRun.integration_path }
    }
    if (!entry.spec) return {}
    const plan = snapshot.agents.flatMap(agent => agent.entries).find(value => value.plan_id === phaseRun.plan_id)?.plan
    const direct = plan?.drafts.length === 1 &&
      (!parent?.worktree || parent.worktree === phaseRun.integration_path || parent.worktree_removed)
    const setup = plan?.setup
    let path = direct ? phaseRun.integration_path : parent?.worktree,
      branch = direct ? undefined : parent?.work_branch,
      setupResult = setup && path === parent?.worktree ? parent?.setup_result : undefined
    await serial(phaseRun.repo, async () => {
      if (direct) {
        if (!(await exists(phaseRun.integration_path))) throw new Error('Phase worktree is missing.')
      } else if (!path || !(await exists(path))) {
        path = path && !(await exists(path)) ? path : await uniquePath(phaseRun.repo, entry.spec_id!)
        branch = branch ?? `${phaseRun.branch}--${entry.spec_id}`
        try {
          await git(phaseRun.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/' + branch)
        } catch {
          await git(phaseRun.repo, 'branch', branch, phaseRun.branch)
        }
        await git(phaseRun.repo, 'worktree', 'add', path, branch)
        setupResult = undefined
      }
      if (!direct) {
        const warnings = await prepare(phaseRun.repo, path!, setup === undefined)
        if (warnings.length) await update(root, phaseRun.id, value => ({ ...value, warnings: [...(value.warnings ?? []), ...warnings] }))
      }
      await entryUpdate(root, entry.id, value => ({
        ...value,
        worktree: path,
        work_branch: branch,
        worktree_removed: false,
        integration: 'pending',
        setup_result: setupResult,
      }))
      if (!direct && entry.resolving && !(await exists(await git(path!, 'rev-parse', '--git-path', 'rebase-merge'))))
        try {
          await git(path!, 'rebase', phaseRun.branch)
        } catch (error) {
          if (!(await git(path!, 'diff', '--name-only', '--diff-filter=U'))) throw error
        }
    })
    if (setup && !setupResult) {
      signal.throwIfAborted()
      const handle = await createPhaseCheckAgent(ctx, root as Agent['id'], path!, signal).catch(() => undefined)
      let failure: string | undefined = 'Setup could not start.'
      if (handle) {
        try {
          failure = await runPhaseSetup(ctx, handle.agent, setup, path!, signal)
        } finally { await handle.dispose() }
      }
      signal.throwIfAborted()
      setupResult = { failure }
      await entryUpdate(root, entry.id, value => ({ ...value, setup_result: setupResult }))
    }
    workspaces.set(child, path!)
    return { workspace: path, setupFailure: setupResult?.failure }
  }
  const complete = async (root: string, id: string) => {
    if (ctx.symphonaiBoard.stops.isHeld(root)) return
    const snapshot = await store.read(root),
      entry = snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.id === id),
      phaseRun = phaseRunFor(snapshot, entry)
    if (!entry?.spec || !entry.worktree || !phaseRun || entry.report?.outcome !== 'completed' || entry.integration === 'done') return
    const checkedGit = async (cwd: string, ...args: string[]) => {
      if (ctx.symphonaiBoard.stops.isHeld(root)) throw new Error('Work is stopped.')
      return git(cwd, ...args)
    }
    await serial(phaseRun.repo, async () => {
      if (ctx.symphonaiBoard.stops.isHeld(root)) return
      const message = `${entry.spec_id}: ${entry.spec!.description.replace(/\s+/g, ' ')}`
      const direct = entry.worktree === phaseRun.integration_path
      let tip: string
      try {
        if (direct) {
          await entryUpdate(root, entry.id, value => ({ ...value, integrating: true }))
          await checkedGit(phaseRun.integration_path, 'add', '-A')
          if (await checkedGit(phaseRun.integration_path, 'diff', '--cached', '--name-only'))
            await checkedGit(phaseRun.integration_path, 'commit', '-m', message)
          const history = await checkedGit(phaseRun.integration_path, 'log', `${phaseRun.base}..HEAD`, '--format=%H%x09%s')
          const commit = history.split('\n').find(line => line.slice(line.indexOf('\t') + 1) === message)?.split('\t')[0]
          await entryUpdate(root, entry.id, value => ({ ...value, commit, integration: 'done', integrating: false }))
          return
        }
        tip = await checkedGit(phaseRun.repo, 'rev-parse', phaseRun.branch)
        await checkedGit(entry.worktree!, 'add', '-A')
        if (await exists(await checkedGit(entry.worktree!, 'rev-parse', '--git-path', 'rebase-merge'))) {
          await checkedGit(
            entry.worktree!,
            '-c',
            'core.editor=true',
            'rebase',
            (await checkedGit(entry.worktree!, 'diff', '--cached', '--name-only')) ? '--continue' : '--skip',
          )
        }
        if (await checkedGit(entry.worktree!, 'diff', '--cached', '--name-only')) {
          await checkedGit(entry.worktree!, 'commit', '-m', message)
        }
        const staged = await checkedGit(phaseRun.integration_path, 'diff', '--cached', '--name-only'),
          conflicts = await checkedGit(phaseRun.integration_path, 'diff', '--name-only', '--diff-filter=U'),
          priorHistory = await checkedGit(phaseRun.integration_path, 'log', `${phaseRun.base}..HEAD`, '--format=%s')
        if (entry.integrating && conflicts) throw new Error('Interrupted integration has conflicts.')
        await entryUpdate(root, entry.id, value => ({ ...value, integrating: true }))
        if (!entry.integrating || (!staged && !priorHistory.split('\n').includes(message)))
          await checkedGit(phaseRun.integration_path, 'merge', '--squash', entry.work_branch!)
        let commit: string | undefined
        // Recover a commit already saved by git if the metadata write was interrupted.
        const history = await checkedGit(phaseRun.integration_path, 'log', `${phaseRun.base}..HEAD`, '--format=%H%x09%s')
        commit = history
          .split('\n')
          .find(line => line.slice(line.indexOf('\t') + 1) === message)
          ?.split('\t')[0]
        if (await checkedGit(phaseRun.integration_path, 'diff', '--cached', '--name-only')) {
          await checkedGit(phaseRun.integration_path, 'commit', '-m', message)
          commit = await checkedGit(phaseRun.integration_path, 'rev-parse', 'HEAD')
        }
        const next = await checkedGit(phaseRun.repo, 'rev-parse', phaseRun.branch)
        await checkedGit(entry.worktree!, 'reset', '--hard', next)
        await entryUpdate(root, entry.id, value => ({ ...value, commit, integration: 'done', integrating: false }))
        if (phaseRun.state === 'needs_attention' && entry.follows === phaseRun.conflict_spec)
          await update(root, phaseRun.id, value => ({
            ...value,
            state: 'running',
            reason: undefined,
            conflict_spec: undefined,
            conflict_files: undefined,
          }))
      } catch (error) {
        if (ctx.symphonaiBoard.stops.isHeld(root)) return
        if (direct) {
          await update(root, phaseRun.id, value => ({
            ...value,
            state: 'needs_attention',
            reason: `${entry.spec_id} could not commit in the phase worktree; inspect that worktree and its repository configuration.`,
          }))
          return
        }
        const files = [
          ...new Set(
            (
              (await checkedGit(phaseRun.integration_path, 'diff', '--name-only', '--diff-filter=U')) +
              '\n' +
              (await checkedGit(entry.worktree!, 'diff', '--name-only', '--diff-filter=U'))
            )
              .split('\n')
              .filter(Boolean),
          ),
        ]
        await checkedGit(phaseRun.integration_path, 'reset', '--hard', tip!)
        if (!files.length) {
          await update(root, phaseRun.id, value => ({
            ...value,
            state: 'needs_attention',
            reason: `${entry.spec_id} could not integrate; inspect its retained worktree and repository configuration.`,
            conflict_spec: entry.spec_id,
          }))
          return
        }
        await entryUpdate(root, entry.id, value => ({ ...value, integration: 'conflict', integrating: false }))
        await update(root, phaseRun.id, value => ({
          ...value,
          state: 'needs_attention',
          reason: `${entry.spec_id} conflicts with the phase branch in ${files.join(', ')}.`,
          conflict_spec: entry.spec_id,
          conflict_files: files,
        }))
      }
    })
    const updated = (await store.read(root)).phaseRuns?.find(value => value.id === phaseRun.id)
    return updated?.state === 'needs_attention' && !updated.conflict_files?.length ? `${await phaseName(phaseRun.phase, phaseRun.branch)} needs attention: ${updated.reason}` : undefined
  }
  const cleanupWork = async (root: string) => {
    if (ctx.symphonaiBoard.stops.isHeld(root)) return
    const snapshot = await store.read(root)
    for (const phaseRun of snapshot.phaseRuns ?? []) {
      if (
        phaseRun.state !== 'running' ||
        reviewPending(snapshot, phaseRun.batch_id, ctx.symphonaiBoard.roles.settings().reviewer.limit) ||
        snapshot.agents.some(
          agent => agent.entries.some(entry => entry.batch_id === phaseRun.batch_id) && ctx.agents.get(agent.id as Agent['id'])?.status === 'running',
        )
      )
        continue
      const paths = new Set<string>()
      for (const agent of snapshot.agents)
        for (const entry of agent.entries) {
          if (
            entry.batch_id !== phaseRun.batch_id ||
            !entry.worktree ||
            entry.worktree === phaseRun.integration_path ||
            entry.worktree_removed ||
            paths.has(entry.worktree)
          )
            continue
          paths.add(entry.worktree)
          const family = snapshot.agents.flatMap(agent => agent.entries).filter(value => value.worktree === entry.worktree),
            last = family.at(-1)!
          if (
            last.integration !== 'done' ||
            snapshot.queue?.some(
              item =>
                item.state === 'queued' &&
                item.entry.batch_id === phaseRun.batch_id &&
                (item.args.follows === last.spec_id || item.target_agent === agent.id),
            )
          )
            continue
          await serial(phaseRun.repo, async () => {
            if (ctx.symphonaiBoard.stops.isHeld(root)) return
            if ((await exists(entry.worktree!)) && !ctx.symphonaiBoard.stops.isHeld(root))
              await git(phaseRun.repo, 'worktree', 'remove', '--force', entry.worktree!)
            if (entry.work_branch && !ctx.symphonaiBoard.stops.isHeld(root))
              try {
                await git(phaseRun.repo, 'branch', '-D', entry.work_branch)
              } catch {}
            if (ctx.symphonaiBoard.stops.isHeld(root) && (await exists(entry.worktree!))) return
            await store.mutate(root, agents => ({
              agents: agents.map(agent => ({
                ...agent,
                entries: agent.entries.map(value => (value.worktree === entry.worktree ? { ...value, worktree_removed: true } : value)),
              })),
              result: undefined,
            }))
          })
        }
    }
  }
  const cleanup = (root: string) => ctx.symphonaiBoard.stops.track(root, () => cleanupWork(root))
  const timers = new Map<string, ReturnType<typeof setTimeout>>(),
    busy = new Set<string>(),
    dirty = new Set<string>()
  const schedule = (root: string) => {
    if (busy.has(root)) {
      dirty.add(root)
      return
    }
    if (timers.has(root)) return
    timers.set(
      root,
      setTimeout(() => {
        timers.delete(root)
        busy.add(root)
        void (recovery.isRecovering(root) ? Promise.resolve() : cleanup(root).then(() => decisions.evaluate(root)))
          .catch(() => ctx.logger.warn('PhaseRun worktree cleanup could not complete.'))
          .finally(() => {
            busy.delete(root)
            if (dirty.delete(root)) schedule(root)
            ctx.emit('symphonai/work-settled', root)
          })
      }, 0),
    )
  }
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'running' && agent.session.header.parentSession) schedule(agent.session.header.parentSession)
  })
  ctx.on('agent/created', async ({ agent }) => {
    const root = agent.session.header.parentSession
    if (root) {
      const entry = (await store.read(root)).agents.find(value => value.id === agent.id)?.entries.at(-1)
      if (entry?.worktree) {
        workspaces.set(agent.id, entry.worktree)
        await directory().set(agent, entry.worktree)
      }
    }
    return undefined
  })
  ctx.effect(() => () => {
    for (const timer of timers.values()) clearTimeout(timer)
  })
  return { workspaces, recovery, decisions, preview, start, beforeDelivery, complete, cleanup, schedule, directory,
    isPending: (root: string) => timers.has(root) || busy.has(root) || recovery.isRecovering(root),
  }
}
