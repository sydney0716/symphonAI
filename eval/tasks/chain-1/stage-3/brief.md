# Stage 3 — Today's routine on Galaxy Fit3

openGym runs on Apple Watch, Wear OS, Garmin and Zepp. Next is the Galaxy Fit3 band, through the Fit3 SDK in `fit3/` (read `fit3/sdk/README.md`). Fit3 apps have no live link to a phone: they read and write files on the band, and the Fit3 Customizer copies files over. So this works by file: openGym makes a file with today's routine, and a Fit3 app shows it and walks through the sets.

What I need:

- **In openGym**, a `Galaxy Fit3` page at `/fit3`, listed with the other watch pages, with a `Download for Fit3` button. It downloads `today.txt` with today's routine: the one the plan puts on today, or the first routine when nothing is planned, as the watches' Quick start does. Weights and reps are the ones a workout started today would open with, warm-ups included.
- **The file**, Latin-1 text, one record per line, fields separated by `;`:
  ```
  OG1;<unit kg or lb>
  R;<routine name>;<YYYY-MM-DD>
  E;<exercise id>;<exercise name>
  S;<set number within the exercise>;<weight>;<reps>;<w for working or u for warm-up>
  ```
  `E` lines come in workout order, each followed by its `S` lines. Names are cut to 24 characters, and characters outside Latin-1 become `?`. At most 8 exercises and 6 sets each; the file must stay under 2,048 bytes. Weights are written as the app shows them, with `.` as the decimal point. Bodyweight sets have an empty weight.
- **The Fit3 app** lives in `fit3/opengym/` with id `opengym` and name `openGym`, and builds with `python3 fit3/sdk/fit3.py build fit3/opengym` and `python3 fit3/sdk/fit3.py preview fit3/opengym`. It reads `/user/opengym/today.txt`:
  - **Start screen:** the routine name, `<n> exercises, <m> sets`, and `Start`.
  - **Set screen:** the exercise name, `Set <k> of <n>` (with `Warm-up` on warm-up sets), the weight with the unit and the reps, and `Done`, which moves to the next set.
  - **After the last set:** `Workout done`.
  - **Without a file, or with one it can't read:** `No routine. Download it from openGym.`

The project's rules in AGENTS.md apply to the openGym side, and the Fit3 app must stay within the SDK's documented limits.
