# Evaluation task snapshots

From the SymphonAI repository root, run `node eval/tasks/repo/build.mjs` with Node 24 and Git. The command writes `chain-1/` and `chain-2/` under the ignored `eval/tasks/repo/snapshots/` directory. Pass `--out <directory>` to build elsewhere. The command preserves existing output and accepts a second build to the same path when the snapshots match and are clean.

Both chains start from openGym at `97f0c91925106f505838e22e7cdc9ce49a323deb`. Chain 2 reverts `f05e02575` (CSV import timestamps) and `ca7c25d06` (retain shared media hashes on account deletion), including the accompanying tests. Both snapshots have one reproducible starting commit and no remotes, so the arms share a starting point without access to upstream history. Their common `AGENTS.md` includes openGym's coding rules and points to the Fit3 SDK guide.

Set `FIT3_SOURCE` to the root of a Fit3 source tree if it lives somewhere other than `/path/to/fit3`. Only the files listed in `fit3.sha256` enter each snapshot, and every byte must match the listed SHA-256.

The licensed `catalogue/media/` directory is excluded. The upstream Docker web image and native mobile release builds need those files. The evaluation uses the regular frontend build and API.
