# Hidden test seeds

Run `node eval/tasks/seed/generate.mjs` from the repository root to regenerate `fixtures/` using the fixed seed. Pass `--out <dir>` to generate elsewhere. Each scenario's `metadata.json` contains its clock and synthetic sign-in details. Pass its `data/` folder as openGym's `DATA_DIR` and set `PASSWORD_LOGIN=1` to enable password sign-in. Use a working copy, since the API writes data during sign-in and when reading with a token. The tokens have Change access to Workouts and Plans.

Every scenario uses **2026-12-09, 12:00 UTC**.

| Scenario | Requirements | Data |
| --- | --- | --- |
| `c1-s1-goals` | R1.1–R1.7 | Reached goal, earlier working set, heavier warm-up, overdue goal, and four unreached goals with different dates |
| `c1-s2-kg` | R2.1–R2.6 | Brzycki formula, six eligible lifts, and the once-trained, assisted, already-goaled and date-window exclusions |
| `c1-s2-lb` | R2.2–R2.5 | Same suggestion cases in pounds |
| `c1-s2-own-step` | R2.3–R2.5 | Profile weight step of 1.25 kg |
| `c1-s2-empty` | R1.5, R2.4, R2.6 | Profile without workouts or goals |
| `c1-s3-planned` | R3.1–R3.7, R4.1–R4.7 | Wednesday's long routine, prior workouts and warm-ups, bodyweight work, OG1 file, and three set log variants |
| `c1-s3-unplanned` | R3.2, R4.4 | Unscheduled day with a different first routine |
| `c1-s3-pound` | R3.3, R3.4, R4.1 | Half-pound weights, a long exercise name with a non-Latin-1 character, and bodyweight work |
| `c2-s1-import` | C2R1.1, C2R1.2 | Empty profile, afternoon Hevy sessions, and Strong and FitNotes files covering upstream date shapes |
| `c2-s3-progress` | C2R3.1–C2R3.5 | Sunday week start, Brzycki formula, a heavier warm-up, empty weeks, and a set outside the twelve-week window |

The profiles contain only invented training data and publicly known fixture credentials.
