# @uncutsql/postgresql

Bidirectional PostgreSQL schema syntax codecs, built on `@uncutsql/codec` and Effect.
This package has **no database-driver dependency**, and its source never imports `pg` or
`embedded-postgres`. The native test harness, added later, is the only place those clients appear.

The package is under construction. The lexical layer (trivia, keywords, identifiers, string and
numeric constants, and operator tokens), built-in type names, expressions, CREATE SCHEMA,
CREATE TABLE and the schema document are implemented so far.

## Progress at a glance

**Checked means implemented within the stated limits, not complete PostgreSQL conformance.**
The checklist follows the DIA-04 slices of [ADR 0003, Decision 8](../../docs/adr-0003-postgresql-schema-subset.md).

- [x] 1. Package scaffold and trivia: whitespace, `--` line comments and nested `/* */` block comments.
- [ ] 2. Core namespace extension.
- [x] 3. Lexical layer: identifiers, keywords, strings, numbers and operators. Bare names fold to
      lower case, and names are written bare only when they read back unchanged. `E''` strings
      decode their escapes, and strings are always written as standard strings. Dollar quotes,
      `$n`, `U&`, bit strings, `0x`/`0o`/`0b` integers and `_` separators are rejected.
- [x] 4. Type names: the closed list of built-in spellings from ADR 0003 Decision 3, with
      modifiers and arrays (`T[]`, `T[n]…`, `T ARRAY[n]`). Aliases decode to the canonical name
      (`int4` → `integer`), so formatting is canonical and round trips are stable; only
      `float(p)` stays in the AST and the model maps it to `real` or `double precision`. The
      model value is `{ name, modifiers?, dimensions? }` with `format_type` names, and keeps only
      the dimension count. `serial`, user-defined, quoted and qualified names, interval fields and
      the other out-of-scope built-ins are rejected.
- [x] 5. Expressions: the forms of ADR 0003 Decision 4 (literals and typed literals, column
      references, function calls with `*` and `DISTINCT`, `COALESCE`/`NULLIF`/`GREATEST`/`LEAST`,
      SQL value functions, casts, unary and binary operators, `IS`, `BETWEEN`, `IN`,
      `LIKE`/`ILIKE … ESCAPE`, `CASE`, `COLLATE` and `ARRAY[…]`), read by precedence climbing over
      a member record that carries PostgreSQL's precedence table. The encoder adds parentheses
      only where the table requires them. `grammar.defaultExpression` is the `b_expr` that
      `DEFAULT` reads, so `1 NOT NULL` stops before `NOT NULL`, and its encoder parenthesizes
      predicates, boolean operators and `COLLATE`. Subqueries, row constructors, subscripts,
      `ANY`/`ALL`/`SOME`, `SIMILAR TO`, regex and JSON operators, `ISNULL`/`NOTNULL`,
      `AT TIME ZONE`, `EXTRACT`-style syntax, `FILTER`/`OVER`/aggregate `ORDER BY` and parameters are
      rejected. `postgresqlGrammar()` assembles a frozen record of codecs.
- [x] 6. CREATE SCHEMA, CREATE TABLE and the schema document, with the conformance harness.
      `CREATE SCHEMA [IF NOT EXISTS] name` and `CREATE TABLE [IF NOT EXISTS] [schema.]name (…)`
      with an empty list allowed, column definitions (`name type [COLLATE c] [constraint …]`),
      every in-scope column constraint (`NULL`, `NOT NULL`, `CHECK`, `DEFAULT` read as `b_expr`,
      `GENERATED ALWAYS AS (…) STORED | VIRTUAL`, identity columns with `START`, `INCREMENT`,
      `[NO] MINVALUE`, `[NO] MAXVALUE`, `CACHE` and `[NO] CYCLE`, `UNIQUE [NULLS [NOT] DISTINCT]`,
      `PRIMARY KEY`, `REFERENCES` with `MATCH FULL | SIMPLE`, actions and deferrability), and the
      table constraints `CHECK`, `UNIQUE`, `PRIMARY KEY` and `FOREIGN KEY`. A missing generated
      keyword decodes as `VIRTUAL`, and the formatter always writes it. `schema` reads statements
      separated by `;`, with empty statements, and dispatches by key word with no fallback.
      Every out-of-scope form (`TEMPORARY`, `LIKE`, `INHERITS`, partitions, `OF`, `USING`,
      `WITH`, `ON COMMIT`, `TABLESPACE`, three-part names, `NO INHERIT`, `NOT VALID`,
      `[NOT] ENFORCED`, `SEQUENCE NAME`/`AS`/`OWNED BY`, index parameters, `SET NULL (…)`,
      `MATCH PARTIAL`, `STORAGE`, `COMPRESSION`, `EXCLUDE`, table-level `NOT NULL`,
      `WITHOUT OVERLAPS`, `PERIOD`, `AUTHORIZATION` and schema elements) is a parse error that
      names it. The fixtures under `tests/fixtures/schema/` drive the conformance harness.
- [ ] 7. Native harness against a pinned PostgreSQL.
- [ ] 8. Model: namespaces, tables and constraints (`toDatabaseSchema` and `fromDatabaseSchema`).
- [ ] 9. CREATE INDEX.
- [ ] 10. Views.
- [ ] 11. Closure: final checks and documentation.

## Roadmap

See [ROADMAP.dialects.md](../../ROADMAP.dialects.md), section DIA-04, for the status of the
PostgreSQL schema subset.
