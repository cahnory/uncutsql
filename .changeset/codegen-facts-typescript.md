---
"@uncutsql/typescript": major
---

Application contract version 4 carries facts of the database beside the representations the mapper decides (ADR 0059).

- Breaking: version 4 replaces version 3. `TypeScriptApplicationSchema` gains `dialect`; a mapped table gains `keys` (primary first) and `foreignKeys` (resolved ones, with their constraint names), columns by `propertyName`; a column gains `database.declared`, its declared domain. The mapper passes them through unchanged: the type of a column stays its `select`, `insert` and `update`.
- `makeTypeScriptFileGenerator` and `decodeTypeScriptApplicationSchema` accept version 4.
