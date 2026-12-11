---
"@uncutsql/core": minor
---

Statements that parse but that replay does not apply now have diagnostic codes: `NotModelledYet` (the model does not handle the statement yet; its message ends with "not supported yet"), `OpaqueStatement` (a statement run code or rewriting the schema in a way no check can see) and `UnmatchedTransaction` (a `COMMIT`, `ROLLBACK`, `RELEASE` or `ROLLBACK TO` with no matching start, or a `BEGIN` inside a transaction). They are located at their statement like other replay diagnostics.
