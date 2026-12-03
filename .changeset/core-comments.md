---
"@uncutsql/core": major
---

Comments are part of the schema model. Tables, columns, views, indexes, constraints, sequences, functions, enums, namespaces, triggers and extensions have an optional `comment`, and views have `columnComments`. `diffComments`, the `CommentChanged` diff and the `SetComment` migration procedure cover comment changes, and validation reports `ExternalComment` for a comment on an external object. Relations and columns of the semantic schema carry `comment`.

The language service reports a new `comment` name context. Code that switches exhaustively over `DatabaseDiff` changes, `MigrationProcedure` or `SchemaNameContext` must handle the new variants. A lock file that holds comments is rejected by a CLI older than this release, so upgrade the CLI with this package.
