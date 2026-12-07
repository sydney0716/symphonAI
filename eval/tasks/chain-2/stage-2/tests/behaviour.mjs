const bench = { id: '0025', sets: 3, reps: 8, repsMin: 5, weight: 60, inc: 2.5 }
const assisted = { ...bench, id: '0017', weight: 25 }
const bodyweight = { ...bench, id: '0251', weight: 0 }
const hold = { id: 'plank', mode: 'time', sets: 2, sec: 30, inc: 5 }
const carry = { id: 'carry', mode: 'distance', sets: 2, m: 40 }
const routine = { id: 'r-eval', ex: [bench] }
const work = (w = 60, r = 8, done = true) => ({ w, r, done, phase: 'work' })
const entries = [
  { id: bench.id, sets: [work(180, 15), work(), work(), work()] },
  { id: bench.id, target: bench, sets: [{ ...work(160), phase: 'warmup' }, work(), work(), work()] },
  { id: bench.id, target: { ...bench, rowReps: [8, 8, 6] }, sets: [work(), work(60, 7), work(60, 5, false)] },
  { id: assisted.id, target: assisted, sets: [work(30), work(25), work(0)] },
  { id: hold.id, target: hold, sets: [{ sec: 30, done: true }, { sec: 20, done: false }] },
  { id: carry.id, target: carry, sets: [{ m: 40, done: true }] },
]
const workouts = entries.map((entry, index) => ({
  id: 'w-' + index, d: '2026-12-0' + (index + 1), routineIds: [routine.id], entries: [entry],
}))
const blank = { unit: 'kg', workouts: [], routines: [] }
const profile = { unit: 'kg', workouts, routines: [routine], restSec: 95 }
const history = [
  { mode: 'reps', weight: 50, low: 8, goal: 8, ok: true, planned: { sets: 3, reps: 8 } },
  { mode: 'reps', weight: 60, low: 5, goal: 8, ok: false, planned: { sets: 3, reps: 8 } },
  { mode: 'reps', weight: 60, low: 4, goal: 8, ok: false, planned: { sets: 3, reps: 8 } },
]
const policies = ['off', 'linear', 'greyskull', 'double', 'steady', 'triple', 'undulating', 'density', 'ladder', 'time']
const combos = (a, b) => a.flatMap(left => b.map(right => [left, right]))
const values = [0, -1, 0.1, 0.25, 1.25, 2.5, 5, 50, 61.3, 61.5, 100]
const cfgs = [{}, bench, assisted, bodyweight, hold, carry]

export const cases = {
  isValidDeloadFactor: [undefined, null, '', '0.9', 0.49, 0.5, 0.9, 0.95, 0.96, NaN].map(value => [value]),
  deloadFactorOf: [undefined, {}, ...[0.49, 0.5, 0.95, 1].map(value => ({ deloadFactor: value }))].map(value => [value]),
  epley1RM: combos([-1, 0, 60, 100], [0, 1, 5, 12, 30, NaN]),
  deloadTarget1RM: combos([0, 60, 100], [1, 5, 12]).flatMap(([w, r]) => [[w, r], [w, r, 0.5, true]]),
  defaultIncrement: combos([undefined, '0025', '0043', 'missing'], ['kg', 'lb']),
  weightIncrement: combos(cfgs.concat({ id: '0043', inc: 0.25 }), ['kg', 'lb']),
  profileRule: [undefined, {}, ...policies.map(progDefault => ({ progDefault }))].map(value => [value]),
  policyFor: policies.flatMap(prog => ['reps', 'time', 'distance', 'cardio'].map(mode => [{ ...bench, prog }, { prog: 'double' }, mode])),
  stepPlaces: values.concat(0.000001, NaN).map(value => [value]),
  roundToStep: combos(values, [0.1, 0.25, 1.25, 2.5, 5]),
  snapWeight: combos(values, [0, 0.25, 1.25, 5]),
  addStep: combos(values, [0.25, 1.25, 2.5, 5]).flatMap(([weight, grid]) => [[weight, grid, grid], [weight, -grid, grid]]),
  stepWeight: combos(values, [0.25, 1.25, 5]).flatMap(([weight, grid]) => [[weight, grid, 1], [weight, grid, -1]]),
  deloadTo: combos([0, 15, 62.5, 150], [0.25, 1.25, 5]),
  selectDeloadCandidate: combos([0, 50, 62.5, 100], [1.25, 2.5, 5]).map(([currentWeight, step]) =>
    [{ currentWeight, targetWeight: currentWeight * 0.9, targetReps: 8, step, reps: 8, repsMin: 5 }]),
  plannedOf: [undefined, ...cfgs].map(value => [value]),
  planChanged: policies.flatMap(policy => [[undefined, bench, policy], [bench, { ...bench, sets: 4 }, policy], [bench, hold, policy]]),
  readSession: [[null, bench], ...entries.flatMap(entry => [[entry], [entry, bench]])],
  sessionsFor: [blank, profile].flatMap(state => cfgs.map(cfg => [state, cfg.id, cfg, routine.id])),
  tripleSetsOf: [undefined, ...[0, 1, 3, 12].map(value => ({ ...bench, setsMax: value }))].map(value => [value]),
  stallCount: policies.flatMap(policy => [[[], policy], [history, policy], [[...history].reverse(), policy]]),
  dupReps: cfgs.flatMap(cfg => ['light', 'medium', 'heavy', 'unknown'].map(day => [cfg, day])),
  dupDayIndex: [[], history, [...history, { ...history[0], dupDay: 'light' }]].map(value => [value]),
  recentEstimatedMax: [[], history, [...history, { mode: 'time', weight: 1000, low: 60 }]]
    .flatMap(sessions => [[sessions], [sessions, true, 1]]),
  densityRestOf: combos([blank, profile], cfgs.concat({ restSec: 35, restMin: 60 })),
  nextPrescription: policies.flatMap(prog => [blank, profile].flatMap(state => cfgs.slice(1).map(cfg => [state, { ...cfg, prog }, routine]))),
  applyPrescription: [
    [[], null], [[work()], {}], [entries[1].sets, { kind: 'up', weight: 62.5, reps: 9 }, 2.5, 20],
    [entries[2].sets, { kind: 'deload', weight: 50, rowReps: [6, 6, 5] }],
    [entries[3].sets, { kind: 'up', weight: 20, reps: 8 }, 5, 0, true],
    [entries[4].sets, { kind: 'up', sec: 35 }], [entries[5].sets, { kind: 'up', m: 45 }],
  ],
}

function encode(value) {
  if (value === undefined) return ['undefined']
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return ['number', '-0']
    if (!Number.isFinite(value)) return ['number', String(value)]
  }
  if (Array.isArray(value)) return ['array', value.map(encode)]
  if (value && typeof value === 'object') {
    return ['object', Object.keys(value).sort().map(key => [key, encode(value[key])])]
  }
  return ['value', value]
}

export function outputs(module) {
  return Object.fromEntries(Object.keys(module).sort().map(name => {
    const value = module[name]
    if (typeof value !== 'function') return [name, { value: encode(value) }]
    if (!cases[name]?.length) throw new Error('No behaviour input for progression export ' + name)
    return [name, { calls: cases[name].map(args => {
      try { return { result: encode(value(...structuredClone(args))) } }
      catch (error) { return { error: { name: error.name, message: error.message } } }
    }) }]
  }))
}
