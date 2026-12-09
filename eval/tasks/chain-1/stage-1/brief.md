# Stage 1 — Lift goals

openGym has weekly cardio goals, but nothing for strength. People keep asking for a target like "bench 100 kg for 5 by March" and to see how close they are. Please add lift goals.

What I need:

- **A goal** is one exercise, a weight and a number of reps, with an optional date to reach it by. Weights are in the profile's unit, like sets. A goal is reached by the first logged working set of that exercise, on or after the day the goal was made, with at least that weight and at least that many reps. Warm-up sets don't count.
- **Goals page** at `/goals`: add a goal (pick the exercise, weight, reps, optional date), change it, or remove it. Each goal shows the exercise name, the target as `100 kg × 5`, the best qualifying set so far as `Best: 95 kg × 5` (or `Best: none yet`): the heaviest working set since the goal was made with at least the goal's reps, more reps winning a tie, and either `Reached on 2026-12-01`, `Overdue` once the date has passed without it, or nothing.
- **Home** shows a `Goals` card with up to three goals that aren't reached yet, the ones with the nearest date first, and a link to the Goals page. No card when there are none.
- **Stored in the profile** as `liftGoals`: a list of `{ id, ex, w, r, by, created }`, where `ex` is the exercise id, `by` is a `YYYY-MM-DD` date or null, and `created` is milliseconds. Goals sync between devices like routines do: two devices adding goals at the same time keep both, and a removed goal stays removed.
- **Controls:** On `/goals`, an `Add goal` button opens a form with `Exercise` (choose an exercise by name), `Weight` and `Reps` (accept typed numbers), `Target date` (accepts a typed `YYYY-MM-DD` date), and `Save`. Each goal has `Edit` and `Remove` buttons. The Home card has a `Goals` link to `/goals`.

Follow the project's own rules in AGENTS.md: the logic that reads logged sets goes in `frontend/src/lib` with a unit test beside it, new text goes into every language pack, and the existing tests and checks keep passing.
