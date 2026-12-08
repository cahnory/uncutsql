---
"@uncutsql/postgresql": minor
---

`toDataFlow` lowers each statement to a data flow, and `carryStatements` puts your data statements into a regenerated migration, which is then split into expand and contract around them. The `LOCK TABLE` that `generate` writes before a guard is recognized as plumbing, not as a statement of yours.
