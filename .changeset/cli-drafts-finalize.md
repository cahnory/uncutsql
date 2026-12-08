---
"@uncutsql/cli": major
---

Migrations can be edited and can change data:

- `generate --draft` writes `draft.up.sql` and `draft.down.sql`, empty when the schema did not change. `finalize` checks them and publishes the next migration; `discard` removes them. `generate` refuses to run while a draft exists.
- Answering `migrate` to a removed table or column, a retyped column or a removed enum label makes `generate` write the draft pair laid out as expand, fill and contract. You write the fill, which carries the data: the old object is renamed to `__uncutsql_old_<name>` when the new schema reuses its name. The down mirrors the answer, with its decisions line pre-filled. In PostgreSQL, a retyped column keeps its position by re-creating the table's tail, a full rewrite under an exclusive lock.
- `finalize` checks that carried data is read into a surviving column, not that its values are right; it does not check that your writes fit their columns.
- `finalize` asks before a statement deletes or overwrites data (`--interactive`, or `draft.decisions.json` with `--write-decisions`, `--merge-decisions`, `--rewrite-decisions`, `--decisions`). It does not check that your writes fit their columns.
- `apply`, `up` and `verify` fail while a draft exists, unless you pass `--ignore-draft`.
- `adopt` refuses a range of migrations that holds data statements, generated ones included, unless you pass `--confirm-data`.
- `rebase` keeps a migration that holds data statements, and `finalize` moves a stale draft that holds some, only when the newer migrations touched none of its tables.
- `check` reports the errors of a numbered or draft down file against the schema after its up.
- A decision file of `generate` or `migration` must hold `"kind": "generate"`.
