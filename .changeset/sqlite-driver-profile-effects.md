---
"@uncutsql/sqlite-driver": major
---

The `SqliteProfile` hooks `connector`, `checkEngine` and `runScriptBody` return an `Effect` failing with `SqliteExecutionError` instead of throwing. A profile refuses an engine by failing the `checkEngine` Effect.
