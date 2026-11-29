# @uncutsql/postgresql

Bidirectional PostgreSQL schema syntax codecs, built on `@uncutsql/codec` and Effect.
This package has **no database-driver dependency**, and its source never imports `pg` or
`embedded-postgres`. The native test harness, added later, is the only place those clients appear.

The package is under construction. Only the lexical layer is implemented so far: trivia,
keywords, identifiers, string and numeric constants, and operator tokens.

## Progress at a glance

**Checked means implemented within the stated limits, not complete PostgreSQL conformance.**
The checklist follows the DIA-04 slices of [ADR 0003, Decision 8](../../docs/adr-0003-postgresql-schema-subset.md).

- [x] 1. Package scaffold and trivia: whitespace, `--` line comments and nested `/* */` block comments.
- [ ] 2. Core namespace extension.
- [x] 3. Lexical layer: identifiers, keywords, strings, numbers and operators. Bare names fold to
      lower case, and names are written bare only when they read back unchanged. `E''` strings
      decode their escapes, and strings are always written as standard strings. Dollar quotes,
      `$n`, `U&`, bit strings, `0x`/`0o`/`0b` integers and `_` separators are rejected.
- [ ] 4. Type names.
- [ ] 5. Expressions.
- [ ] 6. CREATE SCHEMA, CREATE TABLE and the schema document, with the conformance harness.
- [ ] 7. Native harness against a pinned PostgreSQL.
- [ ] 8. Model: namespaces, tables and constraints (`toDatabaseSchema` and `fromDatabaseSchema`).
- [ ] 9. CREATE INDEX.
- [ ] 10. Views.
- [ ] 11. Closure: final checks and documentation.

## Roadmap

See [ROADMAP.dialects.md](../../ROADMAP.dialects.md), section DIA-04, for the status of the
PostgreSQL schema subset.
