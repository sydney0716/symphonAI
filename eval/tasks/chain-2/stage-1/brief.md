# Chain 2, stage 1 — Hevy imports get the time wrong

A user reports: "I imported my Hevy export. Workouts I did in the afternoon come in with the wrong start time, and their length is wrong or zero. For example `Push`, 12:04 PM to 1:25 PM on Dec 27, 2025, should be 81 minutes. Morning workouts look fine." The same happens with other apps' exports when their times carry seconds or AM/PM.

Please find and fix the cause. Workout times from every supported CSV format must come in as written, with or without seconds and with or without AM/PM, and impossible times must still be rejected. Add tests that would have caught it.

The project's rules in AGENTS.md apply.
