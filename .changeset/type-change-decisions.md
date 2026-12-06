---
"@uncutsql/core": major
"@uncutsql/cli": major
---

Review conversion loss and conversion failure separately when generating a migration that changes a column type. Allow conversion loss or guard against it, and choose whether failed conversions abort the migration or use a validated fallback literal.

**Breaking.** Pass `dialect.typeChange` as the last argument to `prepareMigrationDecisions`, `mergeMigrationDecisions` and `resolveMigrationDecisions` to get type-change questions. Omitting it skips those questions, and dialect lowering refuses retypes that need answers. `MigrationDecision` now includes `TypeChangeDecision`. Narrow it with `"kind" in decision`. Refresh older decision files that lack required type-change answers with `--merge-decisions`. Older CLIs refuse files containing type-change decisions.

A type-change answer is carried by `--merge-decisions` only while the column's source and target types stay the same. The CLI refuses a number in a decision file or fallback prompt that JavaScript cannot represent exactly, such as `0.10000000000000001` or `9007199254740993`.
