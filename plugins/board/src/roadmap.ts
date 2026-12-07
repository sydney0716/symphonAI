import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readableToolInput } from './limits.js'
import { z } from 'zod'
import { validateSessionId } from './store.js'
import { readSavedWork, roadmapWork, workspaceLeaders, type RoadmapWork } from './read-work.js'
import { setupCommandSchema, type BoardSnapshot, type PhaseLink } from './work.js'
import type {} from './index.js'

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const title = z.string().regex(/^[^\r\n\u2028\u2029]+$/u).trim().min(1).max(80)
const gives = z.string().trim().min(1).max(500)
const check = z.string().trim().min(1).max(500)
const reason = z.string().trim().min(1).max(300)
const note = z.string().max(2000)
const position = z.number().int().min(1).max(100)
const metadata = {
  created_at: z.number(), updated_at: z.number(),
  done: z.object({ time: z.number(), note: note.optional() }).optional(),
  blocked: z.object({ reason }).optional(),
}
const runSchema = z.object({
  session: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u),
  started_at: z.number(),
  abandoned: z.boolean().optional(),
  plan_entry: z.uuid().optional(),
})
const phaseSchema = z.object({
  key: id, title, gives: z.string().max(20000), check: z.string().max(20000), ...metadata,
  runs: z.array(runSchema).optional(),
})
const common = { project: z.string(), next: id }
const roadmapSchema = z.object({
  version: z.literal(2), ...common, setup: setupCommandSchema.optional(), phases: z.array(phaseSchema).max(100),
}).refine(data => new Set(data.phases.map(phase => phase.key)).size === data.phases.length &&
  data.phases.every(phase => phase.key < data.next))
const legacySchema = z.object({
  version: z.literal(1), ...common,
  goals: z.array(z.object({
    id: z.string().regex(/^G[1-9]\d*$/u),
    title: z.string().min(1).max(120).regex(/^[^\r\n\u2028\u2029]+$/u),
    description: z.string().max(2000).optional(), ...metadata,
    tries: z.array(runSchema).optional(),
  })).max(100),
})
const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }),
  z.object({ action: z.literal('setup'), setup: setupCommandSchema.nullable() }),
  z.object({ action: z.literal('add'), title, gives, check, position: position.optional() }),
  z.object({ action: z.literal('update'), phase: id, title: title.optional(), gives: gives.optional(), check: check.optional(), done: z.boolean().optional(), done_note: note.optional(), blocked: reason.nullable().optional() }),
  z.object({ action: z.literal('move'), phase: id, position }),
  z.object({ action: z.literal('remove'), phase: id }),
  z.object({ action: z.literal('start'), phase: id }),
])
type Action = z.infer<typeof actionSchema>
type Roadmap = z.infer<typeof roadmapSchema>
type Phase = z.infer<typeof phaseSchema>
type State = 'Planned' | 'Blocked' | 'Done' | 'Planning' | 'Question' | 'Problem' | 'Running' | 'Ready to merge'
type Progress = { state: State; note?: string; phaseRun?: { id: string; branch: string } }
export type RoadmapView = { project: string; setup?: string; phases: (Phase & Progress & { position: number })[] }
export type RoadmapWorkView = RoadmapView & { work: Record<number, RoadmapWork[]>; other: RoadmapWork[]; skipped: number }

function currentWork(phase: Phase, snapshot?: BoardSnapshot) {
  const run = phase.runs?.at(-1)
  if (run?.abandoned) return {}
  const entries = snapshot?.agents.flatMap(agent => agent.entries) ?? []
  const plans = entries.filter(entry => entry.plan && entry.phase?.key === phase.key &&
    (run?.plan_entry ? entry.id === run.plan_entry : !run || entry.created_at === undefined || entry.created_at >= run.started_at))
  const plan = plans.at(-1)?.plan
  const phaseRun = snapshot?.phaseRuns?.findLast(phaseRun => phaseRun.phase?.key === phase.key &&
    (plans.some(entry => entry.plan_id === phaseRun.plan_id) ||
      !entries.some(entry => entry.plan_id === phaseRun.plan_id) && (phase.runs?.filter(attempt => attempt.session === run?.session).length ?? 0) <= 1))
  return { plan, phaseRun }
}

function unfinishedPhaseRun(phaseRun: NonNullable<ReturnType<typeof currentWork>['phaseRun']>) {
  if (phaseRun.state === 'discarded' || phaseRun.state === 'cancelled') return false
  if (phaseRun.state === 'kept') return Boolean(phaseRun.question_id || (!phaseRun.merged && !phaseRun.left))
  return true
}

export function phaseProgress(phase: Phase, snapshot?: BoardSnapshot): Progress {
  const { plan, phaseRun } = currentWork(phase, snapshot)
  const location = phaseRun && { id: phaseRun.id, branch: phaseRun.branch }
  if (phase.done) return { state: 'Done', note: phase.done.note, phaseRun: location }
  if (phase.blocked) return { state: 'Blocked', note: phase.blocked.reason, phaseRun: location }
  if (phaseRun) {
    if (phaseRun.state === 'discarded' || phaseRun.state === 'cancelled') {
      const discarded = phaseRun.state === 'discarded' || phaseRun.decision === 'Discard'
      return { state: 'Planned', note: discarded ? 'Last try discarded' : 'Last try cancelled', phaseRun: location }
    }
    if (phaseRun.merged || phaseRun.left) return { state: 'Done', note: phaseRun.merged ? 'Merged into ' + phaseRun.merged.into : 'On branch ' + phaseRun.branch, phaseRun: location }
    if (phaseRun.state === 'kept') return { state: 'Ready to merge', phaseRun: location }
    if (phaseRun.state === 'needs_attention') return { state: 'Problem', phaseRun: location }
    return { state: phaseRun.question_id || phaseRun.state === 'awaiting_decision' ? 'Question' : 'Running', phaseRun: location }
  }
  if (!phase.runs?.length) return { state: 'Planned' }
  if (phase.runs.at(-1)?.abandoned) return { state: 'Planned', note: 'Planning was not finished' }
  return { state: !plan || plan.decision?.state === 'revise' ? 'Planning' : !plan.decision ? 'Question' : plan.decision.state === 'approved' ? 'Running' : 'Planned' }
}

const projectId = (path: string) => createHash('sha256').update(path).digest('hex').slice(0,32)

function roadmapFile(project: string) {
  if (!/^[a-f0-9]{32}$/u.test(project)) throw new Error('Invalid roadmap project key.')
  return join(dshHomePath('symphonai','roadmaps'),project + '.json')
}

async function linkedRoadmap(project: string) {
  const data = await load(roadmapFile(project))
  if (projectId(data.project) !== project) throw new Error('The roadmap could not be loaded.')
  return data
}

export async function resolvePhase(link: NonNullable<BoardSnapshot['phase']>) {
  const data = await linkedRoadmap(link.project)
  const index = data.phases.findIndex(item => item.key === link.key)
  const phase = data.phases[index]
  return phase && { ...phase, position: index + 1 }
}

export async function phaseName(link: PhaseLink | undefined, fallback: string) {
  const phase = link && await resolvePhase(link).catch(() => undefined)
  return phase ? `Phase ${phase.position}` : fallback
}

export const phaseTargetParameters = {
  phase: { type: 'string', description: 'Phase N as shown in Roadmap.' },
  branch: { type: 'string', description: 'Branch name for Other work.' },
} as const

export async function selectPhaseRun(snapshot: BoardSnapshot, { phase, branch }: { phase?: string; branch?: string }) {
  const target = phase ?? branch
  if (!target || (phase && branch)) throw new Error('Give either Phase N or a branch name for Other work.')
  const candidates = snapshot.phaseRuns ?? []
  const names = await Promise.all(candidates.map(run => phaseName(run.phase, run.branch)))
  const index = names.lastIndexOf(target)
  const run = candidates[index]
  if (!run) throw new Error(`No phase work named ${target} in this conversation.`)
  if ((names[index] === run.branch) !== Boolean(branch)) throw new Error('Use phase for Phase N or branch for Other work.')
  return { run, name: target }
}

export async function planningPhase(ctx: Context, session: string) {
  const snapshot = await ctx.symphonaiBoard.store.read(session)
  if (!snapshot.phase) return undefined
  const current = await resolvePhase(snapshot.phase).catch(() => undefined)
  if (!current || current.runs?.at(-1)?.session !== session || phaseProgress(current,snapshot).state !== 'Planning') return undefined
  return { ...snapshot.phase, title: current.title, gives: current.gives }
}

export async function phaseFinishNotice(_ctx: Context, _session: string, branch: string, link: NonNullable<BoardSnapshot['phase']>) {
  const data = await linkedRoadmap(link.project)
  const index = data.phases.findIndex(phase => phase.key === link.key)
  if (index < 0) return ''
  const phase = data.phases[index]
  const next = data.phases[index + 1]
  const ending = next ? `The next phase is Phase ${index + 2} (${next.title}). Do not start it until the person says so.` : 'This was the last phase on the roadmap.'
  const checkText = phase.check ? `, and to run its check: ${phase.check}` : ''
  const origin = phase.runs?.some(run => run.plan_entry) ? ' This phase was added from the approved plan.' : ''
  return ` This was Phase ${index + 1} (${phase.title}).${origin} Tell the person it is finished on ${branch}, to merge it${checkText}. ${ending}`
}

async function projectFor(ctx: Context, session: string) {
  const record = await ctx.sessionQuery.readSession(validateSessionId(session) as Agent['id'])
  if (!record.session.cwd) throw new Error('This conversation has no project folder.')
  const path = await realpath(record.session.cwd)
  return { path, id: projectId(path) }
}

const tails = new Map<string, Promise<unknown>>()
async function serial<T>(key: string, run: () => Promise<T>) {
  const job = (tails.get(key) ?? Promise.resolve()).catch(() => {}).then(run)
  tails.set(key,job)
  try { return await job }
  finally { if (tails.get(key) === job) tails.delete(key) }
}

async function load(file: string, project?: string): Promise<Roadmap> {
  try {
    const raw = JSON.parse(await readFile(file,'utf8'))
    const legacy = raw?.version === 1 ? legacySchema.parse(raw) : undefined
    const data = roadmapSchema.parse(legacy ? {
      version: 2, project: legacy.project, next: legacy.next,
      phases: legacy.goals.map(({ id, title, description, tries, ...rest }) => ({
        ...rest, key: Number(id.slice(1)), title: title.slice(0,80), gives: description?.slice(0,500) ?? '', check: '', runs: tries,
      })),
    } : { ...raw, phases: Array.isArray(raw?.phases) ? raw.phases.map((phase: Phase & {id?: number}) => ({ ...phase, key:phase.key ?? phase.id })) : raw?.phases })
    if (project !== undefined && data.project !== project) throw new Error('Project mismatch.')
    return data
  } catch (error) {
    if (project !== undefined && (error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 2, project, next: 1, phases: [] }
    throw new Error('The roadmap could not be loaded.')
  }
}

function edit(data: Roadmap, action: Exclude<Action, {action:'start'}>, now: number) {
  if (action.action === 'list') return
  if (action.action === 'setup') {
    data.setup = action.setup ?? undefined
    return
  }
  if (action.action === 'add') {
    if (data.next >= Number.MAX_SAFE_INTEGER) throw new Error('The roadmap has no remaining phase IDs.')
    if (data.phases.length >= 100) throw new Error('A roadmap can have at most 100 phases.')
    data.phases.splice((action.position ?? data.phases.length + 1) - 1, 0, {
      key: data.next++, title: action.title, gives: action.gives, check: action.check, created_at: now, updated_at: now,
    })
    return
  }
  const index = action.phase - 1
  if (!data.phases[index]) throw new Error(`No Phase ${action.phase} in this project's roadmap.`)
  const phase = data.phases[index]
  if (action.action === 'remove') {
    data.phases.splice(index,1)
    return
  }
  phase.updated_at = now
  if (action.action === 'move') {
    data.phases.splice(index,1)
    data.phases.splice(action.position - 1,0,phase)
    return
  }
  if (action.title !== undefined) phase.title = action.title
  if (action.gives !== undefined) phase.gives = action.gives
  if (action.check !== undefined) phase.check = action.check
  if (action.done === false) delete phase.done
  if (action.done === true) phase.done = { time: now, note: action.done_note }
  if (action.done === undefined && action.done_note !== undefined && phase.done) phase.done.note = action.done_note
  if (action.blocked === null) delete phase.blocked
  if (typeof action.blocked === 'string') phase.blocked = { reason: action.blocked }
}

async function saveRoadmap(file: string, data: Roadmap) {
  const valid = roadmapSchema.parse(data)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = file + '.' + randomUUID()
  try {
    await writeFile(temporary, JSON.stringify(valid) + '\n', { flag: 'wx', mode: 0o600, flush: true })
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function projectSetup(ctx: Context, session: string) {
  const project = await projectFor(ctx, session)
  return (await load(roadmapFile(project.id), project.path)).setup
}

export async function phaseFromPlan(ctx: Context, session: string, entryId: string, plan: {
  summary: string; outcome: string; verification: string
}) {
  const project = await projectFor(ctx, session)
  const file = roadmapFile(project.id)
  return serial(file, async () => {
    const data = await load(file, project.path)
    let phase = data.phases.find(phase => phase.runs?.some(run => run.session === session && run.plan_entry === entryId))
    if (!phase) {
      const now = Date.now()
      edit(data, {
        action: 'add', title: plan.summary.replace(/\s+/gu, ' ').slice(0, 80).trimEnd(),
        gives: plan.outcome, check: plan.verification,
      }, now)
      phase = data.phases.at(-1)!
      phase.runs = [{ session, started_at: now, plan_entry: entryId }]
      await saveRoadmap(file, data)
    }
    return { project: project.id, key: phase.key, title: phase.title, gives: phase.gives }
  })
}

type PlanMode = { set(agent: Agent, active: boolean): unknown }

export async function roadmap(ctx: Context, session: string, action: Action, leader?: Agent, read?: (id: string) => Promise<BoardSnapshot | undefined>): Promise<RoadmapView> {
  const project = await projectFor(ctx,session)
  const directory = dshHomePath('symphonai','roadmaps')
  const file = join(directory,project.id + '.json')
  return serial(file, async () => {
    const data = await load(file,project.path)
    const now = Date.now()
    const store = ctx.symphonaiBoard.store
    const snapshotFor = async (phase: Phase) => {
      const last = phase.runs?.at(-1)
      return last && !last.abandoned ? (read ? read(last.session) : store.read(last.session)) : undefined
    }
    const progressFor = async (phase: Phase) => phaseProgress(phase, await snapshotFor(phase))
    if (action.action === 'remove') {
      const phase = data.phases[action.phase - 1]
      if (phase) {
        const { phaseRun } = currentWork(phase, await snapshotFor(phase))
        if (phaseRun && unfinishedPhaseRun(phaseRun) && !(phase.done && phaseRun.state === 'kept' && !phaseRun.question_id)) throw new Error(`Phase ${action.phase} has work in progress on ${phaseRun.branch}. Stop or finish it first.`)
      }
    }
    let mode: PlanMode | undefined
    if (action.action === 'start') {
      const phase = data.phases[action.phase - 1]
      if (!phase) throw new Error(`No Phase ${action.phase} in this project's roadmap.`)
      const abandoned: Phase[] = []
      for (const other of data.phases) {
        const snapshot = await snapshotFor(other)
        const progress = phaseProgress(other, snapshot)
        const { plan, phaseRun } = currentWork(other, snapshot)
        const unfinished = !other.done && (phaseRun ? unfinishedPhaseRun(phaseRun) : Boolean(plan && (!plan.decision || plan.decision.state === 'approved')))
        if (other === phase && (unfinished || progress.state === 'Done' || progress.state === 'Blocked')) {
          throw new Error(`Phase ${action.phase} is ${progress.state}.`)
        }
        if (other !== phase && unfinished) {
          const state = phaseProgress({ ...other, done: undefined, blocked: undefined }, snapshot).state
          throw new Error(`Phase ${data.phases.indexOf(other) + 1} is not finished: ${state}. Finish it first.`)
        }
        if (progress.state === 'Planning' && !unfinished) abandoned.push(other)
      }
      if (!leader || leader.id !== session) throw new Error('Only the Leader starts a phase.')
      mode = ctx.agentPresets.serviceFor(leader, 'planMode' as keyof Context & string) as PlanMode | undefined
      if (!mode) throw new Error('Plan mode is unavailable.')
      await store.transact(session,current => {
        if (current.phaseRuns?.some(phaseRun => ['running','checking','paused'].includes(phaseRun.state))) throw new Error('This conversation already has a running phase.')
        return { data: { ...current, phase: {project:project.id,key:phase.key,title:phase.title,gives:phase.gives} }, result: undefined }
      })
      for (const item of abandoned) {
        item.runs!.at(-1)!.abandoned = true
        item.updated_at = now
      }
      phase.runs = [...phase.runs ?? [], {session,started_at:now}]
      phase.updated_at = now
    } else {
      edit(data, action, now)
    }
    let dirty = action.action !== 'list'
    const phases = await Promise.all(data.phases.map(async (phase, index) => {
      const progress = await progressFor(phase)
      if (!phase.done && progress.state === 'Done') {
        phase.done = { time: now, note: progress.note }
        phase.updated_at = now
        dirty = true
      }
      return { ...phase, ...progress, position: index + 1 }
    }))
    if (dirty) await saveRoadmap(file, data)
    if (mode && leader) mode.set(leader,true)
    return {project:project.path,setup:data.setup,phases}
  })
}

async function roadmapWithWork(ctx: Context, session: Agent['id']): Promise<RoadmapWorkView> {
  const snapshots = new Map<string, Promise<BoardSnapshot | undefined>>()
  const skipped = new Set<string>()
  const read = (id: string) => {
    let snapshot = snapshots.get(id)
    if (!snapshot) {
      snapshot = readSavedWork(ctx, id).then(value => {
        if (value === 'unreadable') {
          skipped.add(id)
          return undefined
        }
        return value
      })
      snapshots.set(id, snapshot)
    }
    return snapshot
  }
  const [view, leaders] = await Promise.all([
    roadmap(ctx, session, { action: 'list' }, undefined, read),
    workspaceLeaders(ctx, session),
  ])
  const members = new Set<string>(leaders)
  const runs = new Map(view.phases.map(phase => [phase.key, new Map((phase.runs ?? []).map(run => [run.session, run.started_at]))]))
  const project = projectId(view.project)
  const sessions = new Set([...members, ...view.phases.flatMap(phase => phase.runs?.map(run => run.session) ?? [])])
  const work: RoadmapWorkView['work'] = {}
  const other: RoadmapWork[] = []
  for (const [id, snapshot] of await Promise.all([...sessions].map(async id => [id, await read(id)] as const))) {
    if (!snapshot) continue
    if (members.has(id)) {
      for (const run of snapshot.phaseRuns ?? []) {
        if (run.phase?.project === project && runs.has(run.phase.key)) continue
        const plan = snapshot.agents.flatMap(agent => agent.entries).find(entry => entry.plan_id === run.plan_id)
        other.push({ session: id, id: run.id, title: plan?.plan?.summary ?? run.branch, kind: 'phase',
          state: run.state === 'kept' ? 'completed' : run.state === 'cancelled' || run.state === 'discarded' ? 'idle' : 'running',
          date: plan?.created_at })
      }
    }
    for (const { row, phases } of roadmapWork(ctx, id, snapshot)) {
      if (!phases.length && row.kind === 'spec' && members.has(id)) other.push(row)
      for (const key of new Set(phases.filter(link => link.project === project).map(link => link.key))) {
        const started = runs.get(key)?.get(id)
        if (started !== undefined) (work[key] ??= []).push({ ...row, date: row.date ?? started })
      }
    }
  }
  for (const rows of Object.values(work)) rows.sort((a, b) => (a.date ?? 0) - (b.date ?? 0))
  other.sort((a, b) => (b.date ?? 0) - (a.date ?? 0))
  return { ...view, work, other, skipped: skipped.size }
}

const messageOf = (error: unknown) => error instanceof z.ZodError ? 'Invalid roadmap fields.' : error instanceof Error ? error.message : 'The roadmap could not be loaded.'
export function roadmapHandler(ctx: Context, reject: (request: IncomingMessage) => number | undefined) {
  return async (request: IncomingMessage,response: ServerResponse) => {
    const send = (status:number,body:unknown) => {
      response.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'})
      response.end(JSON.stringify(body))
    }
    const fail = (status:number,message:string) => send(status,{ok:false,message})
    const rejection = reject(request)
    if (rejection !== undefined) return fail(rejection,'Access refused.')
    try {
      if (request.method !== 'GET') {
        response.setHeader('Allow','GET')
        return fail(405,'Use GET.')
      }
      const session = new URL(request.url ?? '/', 'http://localhost').searchParams.get('session')
      if (!session) return fail(400,'A conversation is required.')
      return send(200,await roadmapWithWork(ctx,validateSessionId(session) as Agent['id']))
    } catch (error) {
      return fail(400,messageOf(error))
    }
  }
}

export const name = 'symphonai-roadmap'
export const inject = ['tools','agentPresets','sessionQuery','symphonaiBoard']
export function apply(ctx: Context) {
  ctx.tools.register(readableToolInput(defineTool({
    name:'roadmap',
    description:"Read or change this project's roadmap of phases. Change it only after the person agrees. Start a phase only when the person asks. Phase numbers are positions and change when phases are moved or removed.",
    parameters:{
      action:{type:'string',enum:['list','add','update','move','remove','start','setup']},
      setup:{oneOf:[{type:'string'},{type:'null'}],description:'With action setup, save one setup command for this project or use null to clear it. Change it only when the person asks.'},
      phase:{type:'integer'},title:{type:'string'},gives:{type:'string'},check:{type:'string'},position:{type:'integer'},
      done:{type:'boolean'},done_note:{type:'string'},
      blocked:{oneOf:[{type:'string'},{type:'null'}],description:'Block with a reason, or use null to unblock.'},
    },
    output:{schema:{type:'json'},render:(_args,value)=>[{type:'text',text:String(value)}]},
    async execute(args,exec) {
      if (!exec.agent || ctx.agentPresets.composedPreset(exec.agent.ctx) !== 'leader') throw new Error('Only the Leader uses the roadmap tool.')
      const action = actionSchema.parse({ ...args,action:args.action ?? 'list' })
      try {
        const view = await roadmap(ctx,exec.agent.id,action,exec.agent)
        const setup = view.setup ? `Saved project setup: ${view.setup}` : 'No saved project setup.'
        if (action.action === 'setup') return setup
        if (action.action === 'start') {
          const phase = view.phases[action.phase - 1]
          return `Phase ${phase.position} started in plan mode. Plan it now: read the code, ask the person the big choices, then call propose_plan with this phase's specs only. The phase gives: ${phase.gives}. Its check: ${phase.check}. ${setup}`
        }
        const phases = view.phases.map(phase => `Phase ${phase.position} · ${phase.state} · ${phase.title}\n  Gives: ${phase.gives}\n  Check: ${phase.check}`)
        return (action.action === 'list' ? [setup, ...phases] : phases).join('\n\n')
      } catch (error) {
        const guidance = args.action === 'start' ? ' Tell the person why; do not start this work another way.' : ''
        throw new Error(messageOf(error) + guidance)
      }
    },
  })))
}
