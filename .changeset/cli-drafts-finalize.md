---
"@uncutsql/cli": major
---

Migrations can be edited and can change data:

- `generate --draft` writes `draft.up.sql` and `draft.down.sql`, empty when the schema did not change. `finalize` checks them and publishes the next migration; `discard` removes them. `generate` refuses to run while a draft exists.
- `finalize` asks before a statement deletes or overwrites data (`--interactive`, or `draft.decisions.json` with `--write-decisions`, `--merge-decisions`, `--rewrite-decisions`, `--decisions`). It does not check that your writes fit their columns.
- `apply`, `up` and `verify` fail while a draft exists, unless you pass `--ignore-draft`.
- `adopt` refuses a range of migrations that holds data statements, generated ones included, unless you pass `--confirm-data`.
- `rebase` keeps a migration that holds data statements, and `finalize` moves a stale draft that holds some, only when the newer migrations touched none of its tables.
- `check` reports the errors of a numbered or draft down file against the schema after its up.
- A decision file of `generate` or `migration` must hold `"kind": "generate"`.
