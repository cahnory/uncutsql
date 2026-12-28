---
"@uncutsql/typescript": major
---

**Breaking:** Application contract version 5 types virtual tables.

Breaking: version 5 replaces version 4. A relation's `kind` may be `virtualTable`, and a mapped table may carry `hiddenColumns` (`TypeScriptHiddenColumn`), which are in no row, insert or update type. Read-only modules are reported by the new `isReadOnlyRelation`.
