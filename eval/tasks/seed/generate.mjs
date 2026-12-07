import { createHash, scryptSync } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--out' || !args[1])) {
  throw new Error('Usage: node eval/tasks/seed/generate.mjs [--out <directory>]')
}
const out = args.length ? resolve(args[1]) : join(here, 'fixtures')
const today = '2026-12-09'
const timezone = 'UTC'
const uid = 'u_eval_fixture'
const name = 'Evaluation Fixture'
const password = 'only-for-the-evaluation-fixtures'
const hash = value => createHash('sha256').update(value)
const seed = label => hash('symphonai-eval-fixtures-v1:' + label).digest()
const start = (day, hour = '12:00') => Date.parse(`${day}T${hour}:00Z`)
const dateBefore = days => new Date(start(today) - days * 86400000).toISOString().slice(0, 10)

function write(file, content, mode = 0o644) {
  const target = join(out, file)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content, { mode })
}

function json(file, value) {
  write(file, JSON.stringify(value, null, 2) + '\n')
}

function profile(id, overrides) {
  const salt = seed(id + ':password').subarray(0, 16)
  const key = scryptSync(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 48 * 1024 * 1024 })
  const created = new Date(start(today) - 365 * 86400000).toISOString()
  const pw = {
    h: `$scrypt$v=1$ln=15,r=8,p=1$${salt.toString('base64')}$${key.toString('base64')}`,
    set: created,
  }
  const token = 'ogt_' + seed(id + ':token').toString('base64url')
  const scopes = { workouts: 'apply', plans: 'apply', bodyweight: 'off', measurements: 'off', notes: 'off' }
  const state = {
    _rev: 1, unit: 'kg', weekStart: 1, lang: 'en', theme: 'dark', workouts: [], routines: [],
    week: {}, dayPlan: {}, customEx: [], ...overrides,
  }
  json(join(id, 'metadata.json'), { today, timezone, now: today + 'T12:00:00Z', uid, name, password, token })
  json(join(id, 'data/db.json'), {
    users: [{ id: uid, name, created, pw }],
    creds: [], subs: [], invites: [],
    apiTokens: [{
      id: 't_evaluation', userId: uid, sv: 0, h: hash('opengym-token:' + token).digest('hex'),
      hint: token.slice(4, 10), name: 'Evaluation fixture', scopes, created: Date.parse(created), exp: null, used: null,
    }],
  })
  json(join(id, `data/state-${uid}.json`), state)
  write(join(id, 'data/secret'), seed(id + ':secret').toString('hex'), 0o600)
}

const set = (w, r, phase = 'work') => ({ w, r, phase, done: true })
const entry = (id, ...sets) => ({ id, sets })
function workout(id, d, entries, routineId) {
  return {
    id, d, name: 'Fixture ' + id, start: start(d), end: start(d, '13:00'),
    routineIds: routineId ? [routineId] : [], entries,
  }
}
const goal = (id, ex, w, r, by, created = '2026-11-21') => ({ id, ex, w, r, by, created: start(created) })

profile('c1-s1-goals', {
  workouts: [
    workout('before-goal', '2026-11-19', [entry('0025', set(120, 6))]),
    workout('warm-up-only', '2026-11-23', [entry('0025', set(140, 6, 'warmup'), set(95, 5))]),
    workout('first-reached', '2026-12-01', [entry('0025', set(100, 5), set(102.5, 3)), entry('0043', set(85, 5))]),
    workout('later-reached', '2026-12-06', [entry('0025', set(102.5, 5))]),
  ],
  liftGoals: [
    goal('later', '0861', 80, 5, '2027-01-01'),
    goal('reached', '0025', 100, 5, '2026-12-17'),
    goal('third', '0293', 65, 6, '2026-12-20'),
    goal('overdue', '0043', 100, 5, '2026-12-05'),
    goal('second', '0027', 85, 8, '2026-12-13'),
  ],
})

for (const [id, unit, wstep] of [
  ['c1-s2-kg', 'kg'], ['c1-s2-lb', 'lb'], ['c1-s2-own-step', 'kg', { kg: 1.25 }],
]) {
  const weight = kg => unit === 'lb' ? Math.round(kg * 4.40924524) / 2 : kg
  const qualifying = ['0025', '0027', '0043', '0062', '0196', '0293']
  const workouts = Array.from({ length: 7 }, (_, index) => {
    const entries = qualifying.slice(0, 7 - index).map((exercise, rank) => {
      if (exercise === '0025') {
        if (index === 0) return entry(exercise, set(weight(150), 12, 'warmup'), set(weight(100), 1))
        return entry(exercise, set(weight(index === 1 ? 70 : 67.5), 12))
      }
      return entry(exercise, set(weight(55 - 2.5 * rank + index * 0.5), 6 + rank))
    })
    if (index === 0) entries.push(entry('1457', set(weight(40), 6)))
    if (index <= 2) entries.push(entry('0015', set(weight(45), 8)), entry('0861', set(weight(55), 10)))
    return workout('suggestion-' + index, dateBefore(2 + index * 3), entries)
  })
  workouts.push(workout('outside-window', dateBefore(35), [
    entry('0025', set(weight(130), 5)), entry('1457', set(weight(42.5), 6)),
  ]))
  profile(id, {
    unit, oneRmFormula: 'brzycki', ...(wstep ? { wstep } : {}),
    workouts: workouts.reverse(),
    liftGoals: [goal('already-has-goal', '0861', weight(100), 5, null)],
  })
}
profile('c1-s2-empty', {})

function fit3Profile(unit, planned) {
  const lb = unit === 'lb'
  const lift = lb ? 'c_fit3_press' : '0025'
  const priorWeight = lb ? 107.5 : 60
  const routine = {
    id: 'r-fit3-planned',
    name: 'Planned winter strength circuit',
    ex: [
      { id: lift, sets: 8, reps: 5, weight: lb ? 97.5 : 50, inc: 2.5, warmupSets: 2, prog: 'linear', restSec: 75 },
      { id: '0251', sets: 2, reps: 6 },
      ...['0027', '0043', '0062', '0101', '0196', '0293', '0861'].map(id => ({ id, sets: 2, reps: 6, weight: 30 })),
    ],
  }
  const fallback = {
    id: 'r-fit3-first', name: 'First routine', ex: [{ id: '1457', sets: 3, reps: 8, weight: 30 }, { id: '0251', sets: 2, reps: 6 }],
  }
  return {
    unit, restSec: 90, ...(lb ? { wstep: { lb: 2.5 } } : {}),
    routines: [fallback, routine], week: planned ? { 3: [routine.id] } : {},
    customEx: lb ? [{ id: lift, n: 'Étoile 肩 Long Press for the Band', bp: 'shoulders', eq: 'barbell', custom: true }] : [],
    workouts: [workout('fit3-prior', '2026-12-05', [
      entry(lift, set(priorWeight / 2, 7, 'warmup'), ...Array.from({ length: 8 }, () => set(priorWeight, 5))),
    ], routine.id)],
    liftGoals: [goal('fit3-log-goal', lift, lb ? 110 : 65, 5, null)],
  }
}
profile('c1-s3-planned', fit3Profile('kg', true))
profile('c1-s3-unplanned', fit3Profile('kg', false))
profile('c1-s3-pound', fit3Profile('lb', true))
profile('c2-s1-import', {})
profile('c2-s3-progress', {
  oneRmFormula: 'brzycki', weekStart: 0,
  workouts: [
    workout('outside-12-weeks', '2026-09-19', [entry('0025', set(65, 3))]),
    workout('first-week', '2026-09-20', [entry('0025', set(75, 4))]),
    workout('october', '2026-10-16', [entry('0025', set(82.5, 5))]),
    workout('november', '2026-11-07', [entry('0025', set(90, 4), set(160, 12, 'warmup'))]),
    workout('before-sunday', '2026-12-05', [entry('0025', set(100, 1))]),
    workout('current-sunday', '2026-12-06', [entry('0025', set(70, 12))]),
  ],
})

const lines = (file, rows) => write(file, rows.join('\n') + '\n')
const csv = (file, rows) => lines(join('c2-s1-import', file), rows.map(row => row.map(value => {
  const field = String(value)
  return /[",\r\n]/u.test(field) ? '"' + field.replaceAll('"', '""') + '"' : field
}).join(',')))
csv('hevy.csv', [
  'title,start_time,end_time,description,exercise_title,superset_id,exercise_notes,set_index,set_type,weight_kg,reps,distance_km,duration_seconds,rpe'.split(','),
  ['Push', 'Dec 27, 2025, 12:04 PM', 'Dec 27, 2025, 1:25 PM', '', 'Chest Press (Machine)', '', '', 0, 'normal', 20, 12, '', '', ''],
  ['Legs', 'Dec 28, 2025, 6:10 PM', 'Dec 28, 2025, 7:00 PM', '', 'Leg Press (Machine)', '', '', 0, 'normal', 60, 10, '', '', ''],
])
const timeCases = ['2025-12-27', '27 Dec 2025,', 'Dec 27, 2025,', '27/12/2025,']
const clocks = ['1:05:30 PM', '12:05:30 AM', '13:05:30', '11:59:99 PM', '23:59:99']
csv('strong.csv', [
  ['Date', 'Workout Name', 'Duration', 'Exercise Name', 'Set Order', 'Weight', 'Reps', 'Distance', 'Seconds', 'Notes', 'Workout Notes', 'RPE'],
  ...timeCases.flatMap((date, index) => clocks.map((clock, row) =>
    [date + ' ' + clock, `Fixture ${index + 1}-${row + 1}`, '50m', 'Bench Press (Barbell)', 1, 20, 12, '', '', '', '', ''])),
])
csv('fitnotes.csv', [
  ['Date', 'Exercise', 'Category', 'Weight', 'Weight Unit', 'Reps', 'Distance', 'Distance Unit', 'Time', 'Comment'],
  ...timeCases.map((date, index) => [date + ' ' + clocks[index % 3], 'Barbell Bench Press', 'Chest', 25, 'kg', 6, '', '', '', '']),
])
lines('c1-s3-planned/today.txt', [
  'OG1;kg', 'R;Planned winter strength;2026-12-09',
  'E;0025;Barbell bench press;75;2.5', 'S;1;35;7;u', 'S;2;62.5;5;w', 'S;3;62.5;5;w',
  'E;0251;Chest dip;90;2.5', 'S;1;;6;w',
])
const firstSets = [
  'L;fit3-001;2026-12-09T12:01;2026-12-09;0025;1;35;7;u',
  'L;fit3-002;2026-12-09T12:03;2026-12-09;0025;2;65;5;w',
]
lines('c1-s3-planned/sets.txt', firstSets)
lines('c1-s3-planned/sets-longer.txt', [
  ...firstSets,
  'L;fit3-003;2026-12-09T12:04;2026-12-09;0251;1;;6;w',
  'L;fit3-004;2026-12-10T12:02;2026-12-10;1457;1;30;8;w',
])
lines('c1-s3-planned/sets-malformed.txt', ['L;truncated;not-a-date;2026-12-09;0025'])
