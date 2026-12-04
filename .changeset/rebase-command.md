---
"@uncutsql/cli": minor
---

New `uncutsql rebase --onto <directory>` moves a branch's migrations on top of another chain when both generated the same numbers. Statements that no longer apply are answered with rebase decisions (`skip`, `retarget`, `regenerate`), interactively or in a decision file (`@uncutsql/cli/schemas/rebase.schema.json`). The API exports `rebaseGenerated`.
