# @uncutsql/mysql

Bidirectional MySQL schema syntax codecs, built on `@uncutsql/codec` and Effect.

**Scope.** The schema subset of MySQL 8.4 LTS, as decided in
[ADR 0009](../../docs/adr-0009-mysql-schema-subset.md). This package has no database-driver
dependency. The `dialect` record is not exported yet: it is added with the lowering ADR, because the
CLI would otherwise load a dialect that cannot produce a migration.

The package is under construction. So far it provides the trivia codec, with the lexical layer
of [ADR 0009, Decision 3](../../docs/adr-0009-mysql-schema-subset.md) to follow.

## Progress at a glance

**Checked means implemented within the stated limits, not complete MySQL conformance.**
The checklist follows the DIA-10 slices of [ADR 0009](../../docs/adr-0009-mysql-schema-subset.md).

- [x] 1. DIA-10-2, package scaffold and trivia: whitespace, `#` and `--` line comments and
      non-nesting `/* */` block comments. `/*!…*/` version comments and `/*+…*/` optimizer hints
      are committed errors.
- [ ] 2. DIA-10-3, lexical layer: identifiers, keywords, strings, numbers and operators.
- [ ] 3. DIA-10-4, type names and the charset table.
- [ ] 4. DIA-10-5, expressions and the first assembly.
- [ ] 5. DIA-10-6, CREATE DATABASE, CREATE TABLE and the schema document, with grammar conformance.
- [ ] 6. DIA-10-7, native harness against a pinned MySQL 8.4 server.
- [ ] 7. DIA-10-8, model: databases, tables, constraints and charsets.
- [ ] 8. DIA-10-9, indexes.
- [ ] 9. DIA-10-10, views.
- [ ] 10. DIA-10-11, closure of the schema subset.
