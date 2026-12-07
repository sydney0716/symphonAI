// openGym f05e02575, frontend/src/lib/import-csv.test.js (AGPL-3.0-or-later).
import { describe, expect, it } from 'vitest'
import { parseWhen, parseWorkoutCSV } from './import-csv.js'

describe('Upstream CSV timestamp regression', () => {
  it.each(['2025-12-27', '27 Dec 2025,', 'Dec 27, 2025,', '27/12/2025,'])('keeps seconds and AM/PM separate for %s', date => {
    expect(parseWhen(`${date} 1:05:30 PM`)).toEqual({ d: '2025-12-27', t: 13 * 3600000 + 5 * 60000 + 30 * 1000 })
    expect(parseWhen(`${date} 12:05:30 AM`)).toEqual({ d: '2025-12-27', t: 5 * 60000 + 30 * 1000 })
    expect(parseWhen(`${date} 13:05:30`)).toEqual({ d: '2025-12-27', t: 13 * 3600000 + 5 * 60000 + 30 * 1000 })
    expect(parseWhen(`${date} 11:59:99 PM`)).toBeNull()
    expect(parseWhen(`${date} 23:59:99`)).toBeNull()
  })

  it('imports Hevy afternoon workouts with their full duration', () => {
    const csv = [
      'title,start_time,end_time,description,exercise_title,superset_id,exercise_notes,set_index,set_type,weight_kg,reps,distance_km,duration_seconds,rpe',
      '"Push","Dec 27, 2025, 12:04 PM","Dec 27, 2025, 1:25 PM","","Chest Press (Machine)",,"",0,"normal",20,12,,,',
      '"Legs","Dec 28, 2025, 6:10 PM","Dec 28, 2025, 7:00 PM","","Leg Press (Machine)",,"",0,"normal",60,10,,,',
    ].join('\n')
    const parsed = parseWorkoutCSV(csv, { unit: 'kg' })
    expect(parsed.skipped).toBe(0)
    expect(parsed.workouts).toHaveLength(2)
    const [push, legs] = parsed.workouts
    expect(push.start).toBe(new Date(2025, 11, 27, 12, 4).getTime())
    expect((push.end - push.start) / 60000).toBe(81)
    expect(legs.start).toBe(new Date(2025, 11, 28, 18, 10).getTime())
    expect((legs.end - legs.start) / 60000).toBe(50)
  })
})
