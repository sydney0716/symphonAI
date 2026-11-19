import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { validateSessionId } from './store.js'
import type { BoardSnapshot } from './work.js'
import type {} from './index.js'

const id = z.string().regex(/^G[1-9]\d*$/u)
const title = z.string().regex(/^[^\r\n\u2028\u2029]+$/u).trim().min(1).max(120)
const description = z.string().max(2000)
const reason = z.string().trim().min(1).max(300)
const note = z.string().max(2000)
const position = z.number().int().min(1).max(100)
const goalSchema = z.object({
  id, title, description: description.optional(), created_at: z.number(), updated_at: z.number(),
  done: z.object({ time: z.number(), note: note.optional() }).optional(),
  blocked: z.object({ reason }).optional(),
  tries: z.array(z.object({ session: z.string(), started_at: z.number() })).optional(),
})
const roadmapSchema = z.object({
  version: z.literal(1), project: z.string(), next: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  goals: z.array(goalSchema).max(100),
}).refine(data => new Set(data.goals.map(goal => goal.id)).size === data.goals.length &&
  data.goals.every(goal => Number(goal.id.slice(1)) < data.next))
const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }),
  z.object({ action: z.literal('add'), title, description: description.optional(), position: position.optional() }),
  z.object({ action: z.literal('update'), id, title: title.optional(), description: description.optional(), done: z.boolean().optional(), done_note: note.optional(), blocked: reason.nullable().optional() }),
  z.object({ action: z.literal('move'), id, position }),
  z.object({ action: z.literal('remove'), id }),
  z.object({ action: z.literal('start'), id, target: z.string() }),
])
type Action = z.infer<typeof actionSchema>
type Roadmap = z.infer<typeof roadmapSchema>
type Goal = z.infer<typeof goalSchema>
type State = 'Planned' | 'Blocked' | 'Done' | 'Planning' | 'Needs you' | 'Running'
type Progress = { state: State; note?: string; loop?: { id: string; branch: string } }
export type RoadmapView = { project: string; goals: (Goal & Progress)[] }

export function goalProgress(goal: Goal, snapshot?: BoardSnapshot): Progress {
  const loop = snapshot?.loops?.findLast(loop => loop.goal?.id === goal.id)
  const plan = snapshot?.agents.flatMap(agent => agent.entries).findLast(entry => entry.plan && entry.goal?.id === goal.id)?.plan
  const location = loop && { id: loop.id, branch: loop.branch }
  if (goal.done) return { state: 'Done', note: goal.done.note, loop: location }
  if (goal.blocked) return { state: 'Blocked', note: goal.blocked.reason, loop: location }
  if (loop) {
    if (loop.state === 'discarded' || loop.state === 'cancelled') {
      const discarded = loop.state === 'discarded' || loop.decision === 'Discard'
      return { state: 'Planned', note: discarded ? 'Last try discarded' : 'Last try cancelled', loop: location }
    }
    if (loop.merged || loop.left) return { state: 'Done', note: loop.merged ? 'Merged into ' + loop.merged.into : 'On branch ' + loop.branch, loop: location }
    const needs = loop.question_id || ['awaiting_decision', 'needs_attention', 'kept'].includes(loop.state)
    return { state: needs ? 'Needs you' : 'Running', loop: location }
  }
  if (!goal.tries?.length) return { state: 'Planned' }
  return { state: !plan || plan.decision?.state === 'revise' ? 'Planning' : !plan.decision ? 'Needs you' : plan.decision.state === 'approved' ? 'Running' : 'Planned' }
}

async function projectFor(ctx: Context, session: string) {
  const record = await ctx.sessionQuery.readSession(validateSessionId(session) as Agent['id'])
  if (!record.session.cwd) throw new Error('This conversation has no project folder.')
  const path = await realpath(record.session.cwd)
  return { path, id: createHash('sha256').update(path).digest('hex').slice(0,32), child: record.session.origin === 'subagent', started: record.events?.some(event => event.type === 'user/message' || event.type === 'turn/start') }
}

const tails = new Map<string, Promise<unknown>>()
async function serial<T>(key: string, run: () => Promise<T>) {
  const job = (tails.get(key) ?? Promise.resolve()).catch(() => {}).then(run)
  tails.set(key,job)
  try { return await job }
  finally { if (tails.get(key) === job) tails.delete(key) }
}

async function load(file: string, project: string): Promise<Roadmap> {
  try {
    const data = roadmapSchema.parse(JSON.parse(await readFile(file,'utf8')))
    if (data.project !== project) throw new Error('Project mismatch.')
    return data
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, project, next: 1, goals: [] }
    throw new Error('The roadmap could not be loaded.')
  }
}

function edit(data: Roadmap, action: Exclude<Action, {action:'start'}>, now: number) {
  if (action.action === 'list') return
  if (action.action === 'add') {
    if (data.next >= Number.MAX_SAFE_INTEGER) throw new Error('The roadmap has no remaining goal IDs.')
    if (data.goals.length >= 100) throw new Error('A roadmap can have at most 100 goals.')
    data.goals.splice((action.position ?? data.goals.length + 1) - 1, 0, {
      id: 'G' + data.next++, title: action.title, description: action.description, created_at: now, updated_at: now,
    })
    return
  }
  const index = data.goals.findIndex(goal => goal.id === action.id)
  if (index < 0) throw new Error(`No goal ${action.id} in this project's roadmap.`)
  const goal = data.goals[index]
  if (action.action === 'remove') {
    data.goals.splice(index,1)
    return
  }
  goal.updated_at = now
  if (action.action === 'move') {
    data.goals.splice(index,1)
    data.goals.splice(action.position - 1,0,goal)
    return
  }
  if (action.title !== undefined) goal.title = action.title
  if (action.description !== undefined) goal.description = action.description
  if (action.done === false) delete goal.done
  if (action.done === true) goal.done = { time: now, note: action.done_note }
  if (action.done === undefined && action.done_note !== undefined && goal.done) goal.done.note = action.done_note
  if (action.blocked === null) delete goal.blocked
  if (typeof action.blocked === 'string') goal.blocked = { reason: action.blocked }
}

export async function roadmap(ctx: Context, session: string, action: Action): Promise<RoadmapView> {
  const project = await projectFor(ctx,session)
  const directory = dshHomePath('symphonai','roadmaps')
  const file = join(directory,project.id + '.json')
  return serial(file, async () => {
    const data = await load(file,project.path)
    const now = Date.now()
    if (action.action === 'start') {
      const goal = data.goals.find(goal => goal.id === action.id)
      if (!goal) throw new Error(`No goal ${action.id} in this project's roadmap.`)
      const last = goal.tries?.at(-1)
      const progress = goalProgress(goal,last ? await ctx.symphonaiBoard.store.read(last.session) : undefined)
      if (progress.state !== 'Planned' && !(progress.state === 'Blocked' && !last)) throw new Error('This goal already has work.')
      const target = await projectFor(ctx,action.target)
      if (action.target === session || target.id !== project.id || target.child || target.started) throw new Error('Choose a new conversation in this project.')
      await ctx.symphonaiBoard.store.transact(action.target,current => {
        if ((current.goal && (current.goal.project !== project.id || current.goal.id !== goal.id)) || current.agents.length || current.loops?.length) throw new Error('This conversation already has work.')
        return { data: { ...current, goal: {project:project.id,id:goal.id,title:goal.title} }, result: undefined }
      })
      goal.tries = [...goal.tries ?? [], {session:action.target,started_at:now}]
      goal.updated_at = now
    } else {
      edit(data, action, now)
    }
    let dirty = action.action !== 'list'
    const goals = await Promise.all(data.goals.map(async goal => {
      const last = goal.tries?.at(-1)
      const progress = goalProgress(goal,last ? await ctx.symphonaiBoard.store.read(last.session) : undefined)
      if (!goal.done && progress.state === 'Done') {
        goal.done = { time: now, note: progress.note }
        goal.updated_at = now
        dirty = true
      }
      return { ...goal, ...progress }
    }))
    if (dirty) {
      const valid = roadmapSchema.parse(data)
      await mkdir(directory,{recursive:true,mode:0o700})
      const temporary = file + '.' + randomUUID()
      try {
        await writeFile(temporary,JSON.stringify(valid) + '\n',{flag:'wx',mode:0o600,flush:true})
        await rename(temporary,file)
      } finally {
        await rm(temporary,{force:true})
      }
    }
    return {project:project.path,goals}
  })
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
      if (request.method === 'GET') {
        const session = new URL(request.url ?? '/', 'http://localhost').searchParams.get('session')
        if (!session) return fail(405,'GET requires a conversation query.')
        return send(200,await roadmap(ctx,session,{action:'list'}))
      }
      if (request.method !== 'POST') return fail(405,'Use GET or POST.')
      if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return fail(415,'Use application/json.')
      const limit = 16 * 1024
      if (Number(request.headers['content-length']) > limit) {
        request.resume()
        return fail(413,'Roadmap body is too large.')
      }
      const chunks:Buffer[] = []
      let size = 0
      for await (const chunk of request.iterator({destroyOnReturn:false})) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        size += bytes.length
        if (size > limit) {
          request.resume()
          return fail(413,'Roadmap body is too large.')
        }
        chunks.push(bytes)
      }
      const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const {session} = z.object({session:z.string()}).parse(raw)
      const action = actionSchema.parse(raw)
      if (action.action === 'list') return fail(400,'Use GET to list goals.')
      return send(200,await roadmap(ctx,session,action))
    } catch (error) {
      return fail(400,messageOf(error))
    }
  }
}

export const name = 'symphonai-roadmap'
export const inject = ['tools','agentPresets','sessionQuery','symphonaiBoard']
export function apply(ctx: Context) {
  ctx.tools.register(defineTool({
    name:'roadmap',
    description:"Read or change this project's roadmap of goals. Change it only when the person asks.",
    parameters:{
      action:{type:'string',enum:['list','add','update','move','remove']},
      id:{type:'string'},title:{type:'string'},description:{type:'string'},position:{type:'integer'},
      done:{type:'boolean'},done_note:{type:'string'},
      blocked:{oneOf:[{type:'string'},{type:'null'}],description:'Block with a reason, or use null to unblock.'},
    },
    output:{schema:{type:'json'},render:(_args,value)=>[{type:'text',text:String(value)}]},
    async execute(args,exec) {
      if (!exec.agent || ctx.agentPresets.composedPreset(exec.agent.ctx) !== 'leader') throw new Error('Only the Leader uses the roadmap tool.')
      try {
        const action = actionSchema.parse({ ...args,action:args.action ?? 'list' })
        if (action.action === 'start') throw new Error('Start goals from the Roadmap tab.')
        const view = await roadmap(ctx,exec.agent.id,action)
        return view.goals.map(goal => [goal.id,goal.state,goal.title].join(' · ')).join('\n')
      } catch (error) {
        throw new Error(messageOf(error))
      }
    },
  }))
}
