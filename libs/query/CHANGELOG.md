# @uncutsql/query

## 0.4.0

### Minor Changes

- 6bc2cde: SQLite virtual tables of known modules are typed as tables, read-only modules as read-only ones; the generators take application contract version 5. A query may name a hidden column such as `rowid` or `rank`, which is in no whole row (`GraphColumn.hidden`). Output for schemas without virtual tables is unchanged.

## 0.3.0

### Minor Changes

- 23b4a3d: What a fragment written apart gives and takes, without a definition that reads it: `RowOfSelect<typeof db, "users", typeof fields>` gives the row of a `select`, `RowOfTable<typeof db, "users">` a row with all the table's columns, and `ParamsOfSelect`, `ParamsOfWhere`, `ParamsOfValues` and `ParamsOfSet` the params of a fragment, the same as the definition that reads it would have. See "Fragments" in the grammar.

## 0.2.1

### Patch Changes

- 59bcb8d: The published type declarations compile again: three types read a renamed type of the bundle instead of their own (`ColumnTs`, the params of a nested create, and paths through a relation, which were typed against any relation instead of the one walked).

## 0.2.0

### Minor Changes

- 98c4690: A node's `from` takes a node: derived sources. An aggregate of aggregates, a correlated source (`..` reads the row around it) and a source of a source are read in one statement on SQLite and PostgreSQL. A derived row keeps the keys and relations of its table that it copies unchanged (a plain path to a column, renamed or not): a `where` that fixes a copied key gives one row or `null`, `offset` and `after` work, and the `one` and `many` relations stay reachable; any other is unknown on the row. A source's fields are values: a field that gives a set is refused, and so are `lock` and `onMissing` on a source.

  A create takes `from`: one row for each row of a source, in one `INSERT ... SELECT`, at the root and under a `many` relation of one parent row (a link table from a list of tags). `onConflict` takes `set: "nothing"` and needs a source with a key, so the row written does not depend on the database. The params in the `orderBy` of a node are now part of `ParamsOf`.

- 945f898: `SelectOf`, `WhereOf`, `ValuesOf` and `SetOf` type a fragment written apart from its definition (`const fields = { ... } as const satisfies SelectOf<typeof db, "users">`): columns, relations, paths, the kinds of operands, nodes and the columns a write takes are checked where the fragment is written, and the definition that uses it checks it again completely. `SourceValuesOf` types the `values` of a create with `from`. A source is checked against its table; the paths of the node that reads it are left to the definition. `TableName<typeof db>` gives the tables. See "Fragments" in the grammar.

## 0.1.2

### Patch Changes

- ff724ca: `connect` through a link table is refused. When the foreign key it would write is in a key of the related rows (`article_tags(article_id, tag_id)`), connecting took existing links from the row they belonged to instead of adding new ones. Create the links instead, with `onConflict: { on: [...], set: "nothing" }` to keep those already there. The reads and writes docs gain a many-to-many section.
- b747dbf: The params of a list of rows whose rows do not share their keys (one row with `tag_id`, another with `tag: { create }`) are all typed: the types kept only those of the keys every row has.

## 0.1.1

### Patch Changes

- c81cb5b: Definitions with deeply nested nodes no longer fail as "Type instantiation is excessively deep": the params of a query were typed through a recursion that TypeScript refused past about fifteen nested nodes, and now pass at about thirty. The types also cost the editor a little less.

## 0.1.0

### Minor Changes

- b62d539: First release. Typed queries and mutations over the graph of your SQL schema, for SQLite and PostgreSQL: definitions checked by the types and at runtime with the same messages, nested reads compiled to one statement, writes through relations, transactions and locks, an Effect and a Promise API.
