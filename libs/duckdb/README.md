# @uncutsql/duckdb

The DuckDB dialect for [UncutSQL](../../README.md). It is under construction: it reads no schema
yet, and the migrations for DuckDB are not written. It targets **DuckDB 2.0.1** (the 2.0 LTS).

> [!NOTE]
> This package is not published on npm yet. Until it is, build it from the
> [repository](../../CONTRIBUTING.md).

## Planned scope

The first release is planned to read and write this subset of a DuckDB schema:

- **`CREATE SCHEMA`** and **`CREATE TABLE`**, with the column types of DuckDB, including the
  nested types `STRUCT`, `LIST`, `ARRAY` and `MAP`;
- enforced constraints: `NOT NULL`, `DEFAULT`, `CHECK`, `PRIMARY KEY`, `UNIQUE` and
  `FOREIGN KEY`;
- **`CREATE INDEX`** and **`CREATE VIEW`**.

**Not supported yet**, and rejected with a message naming the form when the package reads
schemas: sequences, `CREATE TYPE` (including `ENUM` and `UNION` types), macros, triggers,
procedures and temporary objects. Comments are not kept, and a DuckDB `#` is not a comment.

## Lexical rules

- **Names keep their spelling.** `MyTable` stays `MyTable`; nothing is folded to lower case.
  `"My Tab"` and `` `My Tab` `` are the same name. Names with non-ASCII characters or `$` must
  be quoted, and an empty quoted name is an error.
- **Writing names.** A name is written bare when it is ASCII letters, digits and `_` (not
  starting with a digit) and is not a DuckDB keyword that would need quoting. Otherwise it is
  written in double quotes. Backticks are never written.
- **Not supported yet**, each rejected with a message naming it: `E'…'` escape strings,
  dollar-quoted strings, `B'…'` and `X'…'` literals, adjacent string literals (DuckDB joins them
  across a line break), digit separators (`1_000`), `0x…` and `0b…` integers, `$1` parameters,
  and the operators `**` `^` `!` `~` `!~` `~~` `!~~` `~~*` `^@` `@` `&` `|` `#` `<<` `>>` `&&`
  `<@` `@>` `->` `->>` `:=` `=>` `?`. A backslash in `'…'` is an ordinary character.
