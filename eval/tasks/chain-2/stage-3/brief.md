# Chain 2, stage 3 — Exercise progress for assistants and scripts

People use openGym's MCP server and scoped API tokens to let assistants and scripts read their training. Neither can answer "how is my bench press going?" today. Please add exercise progress to both.

What I need:

- **API:** `GET /api/token/progress?ex=<exercise id>` for a token that can see Workouts. It answers:
  ```json
  { "ex": "<id>", "name": "<exercise name>", "unit": "kg",
    "best": { "w": 100, "r": 5, "date": "2026-11-20", "e1rm": 116.7 },
    "weeks": [ { "week": "2026-09-07", "e1rm": 110.0 }, … ] }
  ```
  `best` is the working set with the highest estimated one-rep max, using the profile's formula, or null. `weeks` covers the last 12 weeks including the current one, each starting on the profile's week start, and gives that week's best estimate, or null for a week without the exercise. A token without Workouts gets 403; an unknown exercise gets 404. The route is documented in `openapi.yaml`.
- **MCP:** a read tool `get_exercise_progress` with an `exercise` argument (id or name, matched like the other tools), giving the same data in the other tools' style.
- The estimate and the week logic exist once, in `frontend/src/lib`, shared by the API and MCP the way other shared files are.

The project's rules in AGENTS.md apply, including the route list test and the node-loadable check.
