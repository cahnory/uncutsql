# @uncutsql/query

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
