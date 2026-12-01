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
