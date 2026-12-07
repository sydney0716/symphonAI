# Chain 2 — maintenance work on openGym

Starts fresh from the same openGym snapshot as chain 1, in its own clean repo. Two of its stages are real bugs: their upstream fixes are reverted in the snapshot, and each fix's own test becomes the hidden test.

| Stage | Kind | Source |
|---|---|---|
| 1 | Bug fix, frontend import logic | Upstream fix f05e02575 (Phaiz, 2026-11-17, from #1121), reverted |
| 2 | Refactor, TypeScript migration | openGym's own plan, docs/dev/TYPESCRIPT.md, "the shared core" |
| 3 | Feature across lib, API and MCP | Gap: no exercise-progress route or MCP tool |
| 4 | Bug fix, server | Upstream fix ca7c25d06 (Duarte Santos, 2026-11-10), reverted |

Both bug fixes were written by people, without an AI co-author line, and both revert cleanly onto the pinned commit.
