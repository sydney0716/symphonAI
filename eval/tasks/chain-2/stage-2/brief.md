# Chain 2, stage 2 — progression.js to TypeScript

openGym is moving to TypeScript one file at a time (docs/dev/TYPESCRIPT.md). Next on its list is the shared core the server also uses. Please convert `frontend/src/lib/progression.js` to `frontend/src/lib/progression.ts`, following that guide exactly: strict, no `any`, unknown data narrowed, real file extensions in imports, only erasable syntax, and the types it needs added to `types/model.ts`.

Behaviour must not change. If converting turns up a bug, don't fix it in this change; tell me about it instead.
