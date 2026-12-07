# Stage 2 — Goal suggestions

Lift goals work. The next thing people ask is "what should my goal be?" Please suggest a realistic next goal for the lifts someone is actually training, and let them take it with one tap.

What I need:

- **Which lifts get a suggestion:** weight-and-reps exercises trained in at least 2 workouts in the last 28 days that have no unreached goal. Assisted exercises get none, as they have no one-rep max.
- **The suggestion:** take the working set from those 28 days with the highest estimated one-rep max, using the profile's chosen formula (`lib/onerm.js`). The suggested goal is that set's reps, at that set's weight plus one step, reached by 42 days from today. The step is the one the weight buttons use for that exercise when no routine sets its own. Weights are in the profile's unit and land on that step's grid.
- **Goals page:** a `Suggested` section above the goals, showing at most 5 suggestions, the lifts trained in the most workouts first and then by name. Each reads `Bench Press: 102.5 kg × 5 by 2027-01-18` with an `Add` button. Add creates the goal exactly as shown, and the suggestion disappears because the lift now has a goal. No section when there's nothing to suggest.
- Suggestions are worked out when the page opens. Nothing new is stored.

As before, the logic goes in `frontend/src/lib` with a unit test beside it, new text goes into every language pack, and everything that passed before keeps passing.
