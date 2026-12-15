---
"@uncutsql/core": major
---

The semantic model carries two more facts (ADR 0059).

- Breaking: `SemanticDatabaseSchema` gains a required `dialect`, the name of the dialect whose semantics its facts describe. A resolver sets it; a hand-built schema needs it.
- `SemanticForeignKey` gains `name`, the constraint's name when the SQL declares one.
