# Stage 4 — Log sets on Galaxy Fit3

The band can walk through today's routine. Now what gets done on the band should come back into openGym, like the other watches' logged sets do. This goes through a file as well: the band writes what was done, the Customizer copies it back, and openGym imports it.

What I need:

- **On the band:** on each set screen, `−` and `+` change the reps by one and the weight by one step before `Done`. Weights step by the exercise's step: openGym adds a fifth field to each `E` line with it (`E;<exercise id>;<exercise name>;<rest seconds>;<step>`). `Done` records the set as done, with what's on the screen.
- **The record file** `/user/opengym/sets.txt`: the band appends one line per `Done` and never rewrites earlier lines:
  ```
  L;<event id>;<YYYY-MM-DDThh:mm>;<routine date from the R line>;<exercise id>;<set number>;<weight>;<reps>;<w or u>
  ```
  Event ids are unique on the band, also across app restarts.
- **In openGym**, the `/fit3` page gets `Import from Fit3`: pick a `sets.txt`, and its sets become finished workouts in History, one per routine date, named after that day's routine. Importing the same file again adds nothing new, and a longer file from the same band adds only the new lines. Imported sets count for everything logged sets count for, such as progression, records and lift goals.
- After an import, the page says `Imported <n> sets` or `Nothing new to import`. A file it can't read leaves the profile untouched and says `This file isn't from openGym on Fit3`.

As before, the project's rules in AGENTS.md apply, and everything that passed before keeps passing.
