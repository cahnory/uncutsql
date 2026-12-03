---
"@uncutsql/core": major
---

Triggers can be scoped to their target. `DatabaseTrigger.scope` (`"target"`) makes a trigger's identity its target table or view and its name, read through `triggerKey`. Validation reports `UnknownTriggerTarget` when a trigger names no table or view of the model, and `ExternalTriggerTarget` when it names an external one. `diffDatabases` pairs triggers by `triggerKey`, so a trigger that follows a renamed table is not dropped and created.

A CLI older than this release rejects a lock whose triggers carry `scope`, so upgrade the CLI with this package.
