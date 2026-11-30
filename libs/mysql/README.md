# @uncutsql/mysql

Bidirectional MySQL schema syntax codecs, built on `@uncutsql/codec` and Effect.

**Scope.** The schema subset of MySQL 8.4 LTS, as decided in
[ADR 0009](../../docs/adr-0009-mysql-schema-subset.md). This package has no database-driver
dependency. The `dialect` record is not exported yet: it is added with the lowering ADR, because the
CLI would otherwise load a dialect that cannot produce a migration.

The package is under construction. So far it provides the trivia codec and the lexical layer of
[ADR 0009, Decision 3](../../docs/adr-0009-mysql-schema-subset.md) in `@uncutsql/mysql/tokens`.
Names keep their source spelling and are written bare only when plain ASCII and not a MySQL 8.4
keyword. The keyword list is checked against the server's `INFORMATION_SCHEMA.KEYWORDS` from
DIA-10-7 on.

## Progress at a glance

**Checked means implemented within the stated limits, not complete MySQL conformance.**
The checklist follows the DIA-10 slices of [ADR 0009](../../docs/adr-0009-mysql-schema-subset.md).

- [x] 1. DIA-10-2, package scaffold and trivia: whitespace, `#` and `--` line comments and
      non-nesting `/* */` block comments. `/*!…*/` version comments and `/*+…*/` optimizer hints
      are committed errors.
- [x] 2. DIA-10-3, lexical layer: bare and backtick names, MySQL 8.4 keywords, `'…'` strings with
      the default `sql_mode` escapes, numbers and the subset's operators. `"…"`, introducers,
      hexadecimal and bit literals, variables, adjacent strings, digit- and `$`-leading names,
      non-BMP names and the operators outside the subset are committed errors.
- [x] 3. DIA-10-4, type names and the charset table: the closed type list with its accepted
      spellings, one canonical spelling, model values with defaults and ranges, and the
      `utf8mb4`/`utf8mb3`/`latin1`/`ascii` collation table with canonicalization. Deprecated and
      out-of-scope types and attributes are named committed errors; `CHARACTER SET binary`,
      unknown charsets, mismatched collations and a charset on a non-string type are diagnostics.
- [x] 4. DIA-10-5, expressions and the first assembly: the expression subset over the manual's
      precedence levels, `CAST` with its own cast-type list, and `mysqlGrammar()`. The root entry
      point exports `grammar`, `expression` and the AST types. Subqueries, row constructors,
      `INTERVAL`, the special-syntax functions, `MATCH`, `REGEXP`, `SOUNDS LIKE`, `MEMBER OF`, the
      `BINARY` operator, JSON operators, window functions, variables and parameters are named
      committed errors. Where MySQL's grammar groups level-11/12 operators differently from its
      table (`a = b IN (1)`, `a BETWEEN 1 AND 2 = b`, `a LIKE b + c`), parentheses are required.
- [x] 5. DIA-10-6, CREATE DATABASE, CREATE TABLE and the schema document, with grammar
      conformance: column attributes (the three `DEFAULT` forms, `ON UPDATE`, `AUTO_INCREMENT`,
      `CHECK`, keys, generated columns), `PRIMARY KEY`, `UNIQUE`, named `INDEX`/`KEY`,
      `FOREIGN KEY` and `CHECK` elements with prefix and functional key parts, and the `ENGINE`
      (InnoDB only), charset and collation options. The root entry point exports
      `createDatabase`, `createTable` and `schema`. Inline `REFERENCES`, unnamed indexes and every
      other out-of-scope form of ADR 0009 Decision 4 are named committed errors.
- [ ] 6. DIA-10-7, native harness against a pinned MySQL 8.4 server.
- [ ] 7. DIA-10-8, model: databases, tables, constraints and charsets.
- [ ] 8. DIA-10-9, indexes.
- [ ] 9. DIA-10-10, views.
- [ ] 10. DIA-10-11, closure of the schema subset.
