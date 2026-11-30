import { createWorkspaces } from './workspaces.js'
import { createRecovery } from './recovery.js'
import { createDecisions } from './decisions.js'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { git, serial, repository, branchName, uniquePath, exclude, prepare, exists } from './git.js'
import type { WorkStore } from './store.js'
import type { BoardSnapshot, Entry, Loop } from './work.js'
import type {} from './index.js'
interface Directory {
  ensure(agent: Agent, signal?: AbortSignal): Promise<string>
  set(agent: Agent, path: string, signal?: AbortSignal): Promise<string>
}
export function reviewPending(snapshot: BoardSnapshot, batch: string): boolean {
  if (snapshot.queue?.some(item => item.state === 'queued' && item.entry.batch_id === batch)) return true
  const entries = snapshot.agents.flatMap(agent => agent.entries).filter(entry => entry.batch_id === batch),
    reviews = entries.filter(entry => entry.review),
    last = reviews.sort((a, b) => a.review!.round - b.review!.round).at(-1)
  if (last && !last.error && !last.stop_reason && last.findings === undefined) return true
  const fresh = entries.filter(entry => entry.spec && entry.report && !last?.review?.spec_ids.includes(entry.spec_id!))
  return (
    reviews.length < 2 &&
    (fresh.filter(entry => entry.report!.changed_files.some(path => !/\.(md|txt|rst)$/i.test(path))).length >= 2 ||
      (!!last?.findings?.some(item => item.severity === 'must_fix') &&
        fresh.some(entry => entry.follows && last.review!.spec_ids.includes(entry.follows))))
  )
}
export function createLoops(ctx: Context, store: WorkStore) {
  const workspaces = createWorkspaces(ctx),
    decisions = createDecisions(ctx, store),
    recovery = createRecovery(ctx, store)
  const directory = () => ctx.get('workingDirectory') as Directory
  const update = async (root: string, id: string, change: (loop: Loop) => Loop) =>
    store.transact(root, current => ({
      data: { ...current, loops: current.loops?.map(loop => (loop.id === id ? change(loop) : loop)) },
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
    const stopped = () => ctx.symphonaiBoard.stops.isHeld(leader.id),
      waiting = () => `${planEntry.plan_id} approved; waiting for resume.`
    if (stopped()) return waiting()
    let loop = (await store.read(leader.id)).loops?.find(loop => loop.plan_id === planEntry.plan_id)
    if (loop && !loop.creation_pending && loop.initial_queued !== false)
      return `${loop.id} ${loop.state} ${loop.plan_id} on ${loop.branch}.`
    const assessment = loop ? { info: { repo: loop.repo, base: loop.base } } : await preview(leader, planEntry)
    if (!assessment.info) return `${planEntry.plan_id} approved: no git commit; send the approved drafts in the project folder.`
    const checked = async (cwd: string, ...args: string[]) => {
      if (stopped()) throw new Error('Work is stopped.')
      return git(cwd, ...args)
    }
    try {
      await serial(assessment.info.repo, async () => {
        if (stopped()) return
        if (!loop) {
          const snapshot = await store.read(leader.id),
            id = `L${1 + Math.max(0, ...(snapshot.loops ?? []).map(loop => Number(loop.id.slice(1))))}`,
            branch = await branchName(assessment.info!.repo, planEntry.plan!.summary),
            path = await uniquePath(assessment.info!.repo, id),
            original_batch = planEntry.batch_id ?? `initial:${leader.id}`
          loop = {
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
              loops: [
                ...(current.loops ?? []),
                stopped() ? { ...loop!, state: 'paused' as const, paused_from: 'running' as const } : loop!,
              ],
            },
            result: undefined,
          }))
        }
        if (loop.creation_pending) {
          if (stopped()) return
          await exclude(loop.repo)
          try {
            await checked(loop.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/' + loop.branch)
          } catch (error) {
            if (stopped()) throw error
            await checked(loop.repo, 'branch', loop.branch, loop.base)
          }
          if (!(await exists(loop.integration_path))) await checked(loop.repo, 'worktree', 'add', loop.integration_path, loop.branch)
          if (stopped()) return
          const warnings = await prepare(loop.repo, loop.integration_path)
          await update(leader.id, loop.id, value => ({ ...value, creation_pending: false, warnings }))
        }
      })
      if (stopped() || !loop) return waiting()
      const latest = (await store.read(leader.id)).agents.flatMap(owner => owner.entries).find(entry => entry.id === planEntry.id)!
      await ctx.symphonaiBoard.queue.enqueuePlan(
        leader,
        latest.plan!.drafts.flatMap((draft, index) =>
          draft.sent_as ? [] : [{ draft: `${planEntry.plan_id}.${index + 1}`, follows: 'new' }],
        ),
        { loop_id: loop.id, batch_id: loop.batch_id, original_batch: loop.original_batch, stopSensitive: true },
      )
      await update(leader.id, loop.id, value => ({ ...value, initial_queued: true }))
    } catch {
      if (stopped()) return waiting()
      if (!loop) throw new Error('Could not start the loop.')
      await update(leader.id, loop.id, value => ({
        ...value,
        state: 'needs_attention',
        reason: 'Could not prepare the loop or queue all drafts.',
      }))
      return `${loop.id} could not prepare the loop or queue all drafts. Tell the person what broke in one or two lines.`
    }
    return `${loop.id} running ${planEntry.plan_id} on ${loop.branch}: ${planEntry.plan!.drafts.length} specs queued.`
  }
  const start = (leader: Agent, entry: Entry) => {
    const key = `${leader.id}:${entry.id}`,
      prior = starting.get(key)
    if (prior) return prior
    const pending = ctx.symphonaiBoard.stops.track(leader.id, () => startPlan(leader, entry)).finally(() => starting.delete(key))
    starting.set(key, pending)
    return pending
  }
  const beforeDelivery = async (root: string, child: string, entry: Entry, parent?: Entry): Promise<string | undefined> => {
    if (ctx.symphonaiBoard.stops.isHeld(root)) throw new Error('Work is stopped.')
    if (!entry.loop_id) {
      const leader = ctx.agents.get(root as Agent['id'])
      if (!leader) return undefined
      const project = await directory().ensure(leader),
        cwd = entry.spec?.cwd ?? parent?.spec?.cwd
      let path = cwd ? resolve(project, cwd) : project
      if (!cwd && entry.follows && ctx.agents.get(child as Agent['id']))
        try {
          path = await directory().ensure(ctx.agents.get(child as Agent['id'])!)
        } catch {}
      workspaces.set(child, path)
      return path
    }
    const loop = (await store.read(root)).loops?.find(loop => loop.id === entry.loop_id)
    if (!loop) throw new Error('Loop is unavailable.')
    if (entry.review) {
      workspaces.set(child, loop.integration_path)
      await entryUpdate(root, entry.id, value => ({ ...value, worktree: loop.integration_path }))
      return loop.integration_path
    }
    if (!entry.spec) return undefined
    let path = parent?.worktree,
      branch = parent?.work_branch
    await serial(loop.repo, async () => {
      if (!path || !(await exists(path))) {
        path = path && !(await exists(path)) ? path : await uniquePath(loop.repo, entry.spec_id!)
        branch = branch ?? `${loop.branch}--${entry.spec_id}`
        try {
          await git(loop.repo, 'show-ref', '--verify', '--quiet', 'refs/heads/' + branch)
        } catch {
          await git(loop.repo, 'branch', branch, loop.branch)
        }
        await git(loop.repo, 'worktree', 'add', path, branch)
      }
      const warnings = await prepare(loop.repo, path!)
      if (warnings.length) await update(root, loop.id, value => ({ ...value, warnings: [...(value.warnings ?? []), ...warnings] }))
      await entryUpdate(root, entry.id, value => ({
        ...value,
        worktree: path,
        work_branch: branch,
        worktree_removed: false,
        integration: 'pending',
      }))
      if (entry.resolving && !(await exists(await git(path!, 'rev-parse', '--git-path', 'rebase-merge'))))
        try {
          await git(path!, 'rebase', loop.branch)
        } catch (error) {
          if (!(await git(path!, 'diff', '--name-only', '--diff-filter=U'))) throw error
        }
    })
    workspaces.set(child, path!)
    return path
  }
  const complete = async (root: string, id: string) => {
    if (ctx.symphonaiBoard.stops.isHeld(root)) return
    const snapshot = await store.read(root),
      entry = snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.id === id),
      loop = snapshot.loops?.find(loop => loop.id === entry?.loop_id)
    if (!entry?.spec || !entry.worktree || !loop || entry.report?.outcome !== 'completed' || entry.integration === 'done') return
    const checkedGit = async (cwd: string, ...args: string[]) => {
      if (ctx.symphonaiBoard.stops.isHeld(root)) throw new Error('Work is stopped.')
      return git(cwd, ...args)
    }
    await serial(loop.repo, async () => {
      if (ctx.symphonaiBoard.stops.isHeld(root)) return
      const message = `${entry.spec_id}: ${entry.spec!.description.replace(/\s+/g, ' ')}`
      let tip: string
      try {
        tip = await checkedGit(loop.repo, 'rev-parse', loop.branch)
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
        const staged = await checkedGit(loop.integration_path, 'diff', '--cached', '--name-only'),
          conflicts = await checkedGit(loop.integration_path, 'diff', '--name-only', '--diff-filter=U'),
          priorHistory = await checkedGit(loop.integration_path, 'log', `${loop.base}..HEAD`, '--format=%s')
        if (entry.integrating && conflicts) throw new Error('Interrupted integration has conflicts.')
        await entryUpdate(root, entry.id, value => ({ ...value, integrating: true }))
        if (!entry.integrating || (!staged && !priorHistory.split('\n').includes(message)))
          await checkedGit(loop.integration_path, 'merge', '--squash', entry.work_branch!)
        let commit: string | undefined
        // Recover a commit already saved by git if the metadata write was interrupted.
        const history = await checkedGit(loop.integration_path, 'log', `${loop.base}..HEAD`, '--format=%H%x09%s')
        commit = history
          .split('\n')
          .find(line => line.slice(line.indexOf('\t') + 1) === message)
          ?.split('\t')[0]
        if (await checkedGit(loop.integration_path, 'diff', '--cached', '--name-only')) {
          await checkedGit(loop.integration_path, 'commit', '-m', message)
          commit = await checkedGit(loop.integration_path, 'rev-parse', 'HEAD')
        }
        const next = await checkedGit(loop.repo, 'rev-parse', loop.branch)
        await checkedGit(entry.worktree!, 'reset', '--hard', next)
        await entryUpdate(root, entry.id, value => ({ ...value, commit, integration: 'done', integrating: false }))
        if (loop.state === 'needs_attention' && entry.follows === loop.conflict_spec)
          await update(root, loop.id, value => ({
            ...value,
            state: 'running',
            reason: undefined,
            conflict_spec: undefined,
            conflict_files: undefined,
          }))
      } catch (error) {
        if (ctx.symphonaiBoard.stops.isHeld(root)) return
        const files = [
          ...new Set(
            (
              (await checkedGit(loop.integration_path, 'diff', '--name-only', '--diff-filter=U')) +
              '\n' +
              (await checkedGit(entry.worktree!, 'diff', '--name-only', '--diff-filter=U'))
            )
              .split('\n')
              .filter(Boolean),
          ),
        ]
        await checkedGit(loop.integration_path, 'reset', '--hard', tip!)
        if (!files.length) {
          await update(root, loop.id, value => ({
            ...value,
            state: 'needs_attention',
            reason: `${entry.spec_id} could not integrate; inspect its retained worktree and repository configuration.`,
            conflict_spec: entry.spec_id,
          }))
          return
        }
        await entryUpdate(root, entry.id, value => ({ ...value, integration: 'conflict', integrating: false }))
        await update(root, loop.id, value => ({
          ...value,
          state: 'needs_attention',
          reason: `${entry.spec_id} conflicts with the loop branch in ${files.join(', ')}.`,
          conflict_spec: entry.spec_id,
          conflict_files: files,
        }))
      }
    })
    const updated = (await store.read(root)).loops?.find(value => value.id === loop.id)
    return updated?.state === 'needs_attention' && !updated.conflict_files?.length ? `${loop.id} needs attention: ${updated.reason}` : undefined
  }
  const cleanupWork = async (root: string) => {
    if (ctx.symphonaiBoard.stops.isHeld(root)) return
    const snapshot = await store.read(root)
    for (const loop of snapshot.loops ?? []) {
      if (
        loop.state !== 'running' ||
        reviewPending(snapshot, loop.batch_id) ||
        snapshot.agents.some(
          agent => agent.entries.some(entry => entry.loop_id === loop.id) && ctx.agents.get(agent.id as Agent['id'])?.status === 'running',
        )
      )
        continue
      const paths = new Set<string>()
      for (const agent of snapshot.agents)
        for (const entry of agent.entries) {
          if (
            entry.loop_id !== loop.id ||
            !entry.worktree ||
            entry.worktree === loop.integration_path ||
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
                item.entry.loop_id === loop.id &&
                (item.args.follows === last.spec_id || item.target_agent === agent.id),
            )
          )
            continue
          await serial(loop.repo, async () => {
            if (ctx.symphonaiBoard.stops.isHeld(root)) return
            if ((await exists(entry.worktree!)) && !ctx.symphonaiBoard.stops.isHeld(root))
              await git(loop.repo, 'worktree', 'remove', '--force', entry.worktree!)
            if (entry.work_branch && !ctx.symphonaiBoard.stops.isHeld(root))
              try {
                await git(loop.repo, 'branch', '-D', entry.work_branch)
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
          .catch(() => ctx.logger.warn('Loop worktree cleanup could not complete.'))
          .finally(() => {
            busy.delete(root)
            if (dirty.delete(root)) schedule(root)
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
  return { workspaces, recovery, decisions, preview, start, beforeDelivery, complete, cleanup, schedule, directory }
}
