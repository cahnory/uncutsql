---
"@uncutsql/query": minor
---

`SelectOf`, `WhereOf`, `ValuesOf` and `SetOf` type a fragment written apart from its definition (`const fields = { ... } as const satisfies SelectOf<typeof db, "users">`): columns, relations, paths, the kinds of operands, nodes and the columns a write takes are checked where the fragment is written, and the definition that uses it checks it again completely. `SourceValuesOf` types the `values` of a create with `from`. A source is checked against its table; the paths of the node that reads it are left to the definition. `TableName<typeof db>` gives the tables. See "Fragments" in the grammar.
