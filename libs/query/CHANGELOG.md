# @uncutsql/query

## 0.1.1

### Patch Changes

- c81cb5b: Definitions with deeply nested nodes no longer fail as "Type instantiation is excessively deep": the params of a query were typed through a recursion that TypeScript refused past about fifteen nested nodes, and now pass at about thirty. The types also cost the editor a little less.

## 0.1.0

### Minor Changes

- b62d539: First release. Typed queries and mutations over the graph of your SQL schema, for SQLite and PostgreSQL: definitions checked by the types and at runtime with the same messages, nested reads compiled to one statement, writes through relations, transactions and locks, an Effect and a Promise API.
