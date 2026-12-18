---
"@uncutsql/generator-query": minor
---

The generated schema module exports the fragment types of `@uncutsql/query` bound to its schema: `SelectOf<"users">`, `WhereOf`, `ValuesOf`, `SourceValuesOf`, `SetOf`, `RowOfSelect`, `RowOfTable`, `ParamsOfSelect`, `ParamsOfWhere`, `ParamsOfValues`, `ParamsOfSet` and `TableName`, without `typeof db`. It imports `@uncutsql/query`'s types as `Query`.
