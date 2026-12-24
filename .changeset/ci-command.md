---
"@uncutsql/cli": minor
---

New `uncutsql ci` command: runs `check`, `verify`, `drift` (schema changes without a migration), `codegen` and `rebase` checks and prints one report as text, markdown or JSON. With `--base <revision>` it lists the migrations the branch adds and their risks (removed tables and columns, type changes that may lose data or fail, data statements written by hand), classified with the decisions each migration recorded. `--fail-on` sets when it exits with 1. See [docs/ci.md](https://github.com/cahnory/uncutsql/blob/main/docs/ci.md).
