# @uncutsql/duckdb

> [!CAUTION]
> **Experimental.** DuckDB support is a proof of concept, not actively developed.
> UncutSQL focuses on SQLite and PostgreSQL; this package exists to check that the
> architecture holds beyond them. Its coverage is partial, it can lag behind or break between
> releases, and gaps are not prioritized. Do not rely on it for production databases. See
> [Experimental dialects](../../README.md#experimental-dialects).
>
> The CLI loads it only once your configuration accepts it with `"experimentalDialect": "duckdb"`. See
> [Experimental plugins](../../README.md#experimental-plugins).

The DuckDB dialect for [UncutSQL](../../README.md). It reads your DuckDB schema files, writes
the migrations that take a database from one schema to the next and resolves schemas for
TypeScript code generation ([codegen](../../docs/codegen.md)). It targets **DuckDB 2.0.1** (the
2.0 LTS).

To apply those migrations, also install [@uncutsql/duckdb-driver](../duckdb-driver/README.md);
`npx uncutsql init` offers both packages.

## Scope

It reads and writes this subset of a DuckDB schema:

- **`CREATE SCHEMA`** and **`CREATE TABLE`**, with the column types of DuckDB, including the
  nested types `STRUCT`, `LIST`, `ARRAY` and `MAP`;
- enforced constraints: `NOT NULL`, `DEFAULT`, `CHECK`, `PRIMARY KEY`, `UNIQUE` and
  `FOREIGN KEY`;
- **`CREATE INDEX`** and **`CREATE VIEW`**;
- **`ALTER TABLE`**, **`DROP SCHEMA`**, **`DROP TABLE`**, **`DROP VIEW`**, **`DROP INDEX`**,
  `BEGIN` and `COMMIT`;
- the statements of a table rebuild and of a drop guard: `CREATE TEMPORARY TABLE … AS SELECT`,
  `INSERT … SELECT` and `SELECT error(…)`. So every generated migration can be read as a schema
  file.

**Not supported yet**, and rejected with a message naming the form when the package reads
schemas: sequences, `CREATE TYPE` (named types), macros, triggers, procedures and other
temporary objects. Comments are not kept, and a DuckDB `#` is not a comment.

## Schema documents

The `schema` codec (and `duckdbGrammar().schema`) reads and writes a schema document: statements
separated by `;`, with empty statements and an optional final `;`. `statement`, `createSchema`,
`createTable`, `createIndex` and `createView` read one statement (`statement` reads any of the
statements below), and `query` reads the query of a view.

```ts
import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import { schema } from "@uncutsql/duckdb";
import { trivia } from "@uncutsql/duckdb/tokens";

const codec = document(schema, trivia);
const statements = Effect.runSync(codec.decode("CREATE TABLE t (id INTEGER PRIMARY KEY)"));
Effect.runSync(codec.encode(statements)); // "CREATE TABLE t (\n  id INTEGER PRIMARY KEY\n);"
```

- **`CREATE SCHEMA [IF NOT EXISTS] name`.**
- **`CREATE TABLE [IF NOT EXISTS] [schema.]name (…)`** with column definitions and table
  constraints in any order.
- **Columns:** `name type`, followed by any of `NOT NULL`, `NULL`, `DEFAULT expr`, `CHECK (expr)`,
  `UNIQUE`, `PRIMARY KEY`, `REFERENCES [schema.]table [(column)]` and
  `[GENERATED ALWAYS] AS (expr) [VIRTUAL]`. The type is required and can be any of the column
  types below. A generated column takes no other attribute, and a column takes one `DEFAULT` and
  one `PRIMARY KEY`, as in DuckDB.
- **Table constraints:** `PRIMARY KEY (…)`, `UNIQUE (…)`, `CHECK (expr)` and
  `FOREIGN KEY (…) REFERENCES [schema.]table [(…)]`.
- **`CREATE [UNIQUE] INDEX name ON [schema.]table (term, …)`**, where a term is a column name or
  an expression in parentheses: `CREATE INDEX i ON t (a, (lower(b)), (p.x))`. The index is in
  its table's schema, and its name is not qualified.
- **`CREATE VIEW [schema.]name [(column, …)] AS query`.** The column list may be shorter than the
  query's columns, never longer. The query is:
  - `SELECT [ALL | DISTINCT]` with result columns `*`, `table.*` and `expr [[AS] alias]`;
  - `FROM [schema.]table [[AS] alias]`, with `[INNER] JOIN` and `LEFT`, `RIGHT` or `FULL`
    `[OUTER] JOIN`, each with `ON expr` or `USING (column, …)`, and `CROSS JOIN`;
  - `WHERE`, `GROUP BY` and `HAVING`;
  - `UNION`, `INTERSECT` and `EXCEPT`, each with an optional `ALL`; `INTERSECT` binds tighter;
  - `ORDER BY expr [ASC | DESC] [NULLS FIRST | NULLS LAST]` and `LIMIT n [OFFSET m]`, with
    integer constants.
- **`DROP SCHEMA name`**, **`DROP TABLE [schema.]name`**, **`DROP VIEW [schema.]name`** and
  **`DROP INDEX [schema.]name`**, each with an optional `RESTRICT`.
- **`ALTER TABLE [schema.]name`** with one action: `RENAME TO name`, `ADD COLUMN` with a column
  definition, `ADD PRIMARY KEY (…)`, `ADD UNIQUE (…)`, `DROP COLUMN c`, `RENAME COLUMN c TO d`
  or `ALTER COLUMN c` followed by `SET DEFAULT expr`, `DROP DEFAULT`, `SET NOT NULL`,
  `DROP NOT NULL` or `SET DATA TYPE type`.
- **`BEGIN`** and **`COMMIT`**, each with an optional `TRANSACTION` or `WORK`. They change
  nothing in the schema.
- **`CREATE {TEMPORARY | TEMP} TABLE name AS SELECT item, … FROM [schema.]table`**.
- **`INSERT INTO [schema.]table (column, …) SELECT item, … FROM [schema.]table`**.
- **`SELECT error('message') FROM [schema.]table [WHERE column IS NOT NULL] LIMIT 1`**.

An `item` is a column (`c` or `table.c`) or a cast of one, without alias. `INSERT` and
`SELECT error(…)` are checked (the tables and columns they name, and the number of values) and
change nothing: no row is read or written.

Formatting writes one statement per line, each followed by `;`, and one column or constraint per
line. Keywords are in upper case, and comments are not kept. Constraints stay where they were
written. A generated column is always written `GENERATED ALWAYS AS (…) VIRTUAL`. A `DEFAULT`
expression is put in parentheses unless DuckDB reads it bare (`DEFAULT (NOT TRUE)`).

**Not supported yet**, each rejected with a message naming it:

- `CONSTRAINT name` (DuckDB does not keep the name);
- `ON DELETE` and `ON UPDATE` (DuckDB foreign keys take no referential action);
- `COLLATE`, `USING COMPRESSION`, a generated column without a type, and `STORED` (which DuckDB
  refuses too);
- `DEFERRABLE` and `INITIALLY DEFERRED`, which DuckDB refuses too;
- `OR REPLACE`, `TEMP`/`TEMPORARY` tables other than `… AS SELECT`, other `CREATE TABLE … AS`, names with three parts or a
  qualified schema name, `AUTHORIZATION`, and a trailing comma after the last column;
- on `CREATE INDEX`: `IF NOT EXISTS`, `USING`, `WITH (…)`, `ASC`, `DESC`, `NULLS FIRST`/`LAST`,
  and expression terms without parentheses, such as `lower(b)` (write `(lower(b))`); `WHERE` and
  `COLLATE`, which DuckDB refuses too;
- on `CREATE VIEW`: `OR REPLACE`, `TEMP`/`TEMPORARY`, `SECURE` and `IF NOT EXISTS`;
- in a view's query: a `SELECT` without `FROM` and FROM-first queries, `DISTINCT ON`,
  `GROUP BY ALL`, `ORDER BY ALL`, `UNION BY NAME`, `* EXCLUDE`/`REPLACE`/`RENAME`, `COLUMNS(…)`,
  `QUALIFY`, `WINDOW`, `WITH`, `VALUES`, `TABLE name`, subqueries and derived tables, table
  functions and file paths in `FROM`, `PIVOT`/`UNPIVOT`, `ASOF`, `POSITIONAL`, `SEMI`, `ANTI`,
  `NATURAL` and `LATERAL` joins, a comma-separated `FROM` list (write `CROSS JOIN`), parenthesized
  joins and query operands, column aliases after a table alias, samples, `OFFSET` without `LIMIT`,
  and `LIMIT ALL`, percentages or expressions;
- on `DROP`: `IF EXISTS` and `CASCADE`; `BEGIN … READ ONLY` and `READ WRITE`;
- on `ALTER TABLE`: `IF EXISTS`, `ADD COLUMN IF NOT EXISTS`, `DROP COLUMN` with `IF EXISTS`,
  `CASCADE` or `RESTRICT`, struct field actions (`ADD COLUMN s.f`), `TYPE` (write
  `SET DATA TYPE`), `USING`, leaving out `COLUMN`, and every other action;
- other forms of `INSERT` and `SELECT`, such as `VALUES`, expressions, aliases, `WHERE` or joins
  in a copy;
- every other statement, including `CREATE SEQUENCE`, `ALTER VIEW`, `UPDATE`, `DELETE` and
  `ROLLBACK`: the error ends with "is not supported yet".

DuckDB refuses a foreign key to a table in another schema; the parser does not check it, and the
model reports it. DuckDB also refuses a `STRUCT`, `LIST`, `ARRAY`, `MAP` or `UNION` column as a
primary-key, unique or index key, and an index expression that names no column. The parser and
the model accept these, and DuckDB reports them when the statement runs. An expression over such
a column, such as `(p.x)` or `(len(tags))`, is a valid index term.

## Schema model

`toDatabaseSchema(statements)` maps a parsed document to the UncutSQL schema model, and
`fromDatabaseSchema(model)` writes a model back as statements.

- **Order.** Statements apply in the order written, several files in the order they are combined.
  A statement that fails changes nothing, and the error gives the index of the statement (and of
  its file) in each diagnostic.
- **Drops.** A dropped object must exist and be of the kind named. `DROP TABLE` also removes the
  table's indexes, and is refused while a foreign key of another table references it.
  `DROP SCHEMA` needs an empty schema, and `main` cannot be dropped. As in DuckDB, dropping what
  a view reads is not refused: the view stays, and a later view cannot read it while it is
  broken.
- **Alterations.** `ALTER TABLE` needs a table, existing columns and free new names, and is
  refused where DuckDB refuses it. Rows are not checked.
  - A table with an index, or referenced by a foreign key of another table, takes only
    `SET DEFAULT`, `DROP DEFAULT` and `ADD COLUMN` without `NOT NULL` or `UNIQUE`. After
    `DROP INDEX` inside a transaction, adding a key, and dropping or retyping some columns, stay
    refused until `COMMIT`.
  - `ADD COLUMN` takes no `PRIMARY KEY`, `CHECK`, `REFERENCES` or generation.
  - `DROP COLUMN` is refused for a column in a key or foreign key, before such a column, read by
    a generated column or by a `CHECK` that reads other columns, and for the last stored column.
    A `CHECK` that reads only the dropped column goes with it.
  - `SET DATA TYPE` is refused for a generated column and for a column in a key, foreign key,
    `CHECK` or generation, and when a struct keeps none of its fields. `RENAME COLUMN` is
    refused for foreign-key columns, and otherwise renames the column in constraints and
    generations.
  - A generated column takes no `SET DEFAULT`, `DROP DEFAULT`, `SET NOT NULL` or key, and a
    primary-key column no `DROP NOT NULL`.
  - Views do not follow a rename. A view cannot be renamed with `ALTER TABLE`.
- **Temporary tables** exist until their `DROP TABLE` and are never in the model. An unqualified
  name finds a temporary table first. Copying a view or the same column twice, and `ALTER TABLE`
  or `CREATE INDEX` on a temporary table, are not supported yet.
- **Schemas.** The model always holds `main`, the schema of unqualified names. `CREATE SCHEMA`
  of `main`, `temp`, `system`, `pg_catalog` or `information_schema` is an error. A table must
  follow the `CREATE SCHEMA` of its schema.
- **Names.** DuckDB compares names ignoring ASCII case, and so does the model: `Orders` and
  `orders` are the same table, and a reference spelled with another case finds the declaration.
  The model keeps the declared spelling. Two schemas, two tables of one schema, or two columns of
  one table whose names differ only by case are an error.
- **Constraints.** A column-level `CHECK`, `UNIQUE`, `PRIMARY KEY` or `REFERENCES` means the same
  as its table-level form. Primary-key columns are `NOT NULL`, and declaring one `NULL` is an
  error. A table has at most one primary key.
- **Foreign keys** must reference a table of the same schema declared earlier (or the table
  itself), and columns that are exactly its primary key or one of its unique keys. Without
  referenced columns, the target's primary key is meant, and a target without one is an error.
- **Indexes.** `CREATE INDEX` adds an index to its table, which must be declared earlier, with
  the columns it names. Index names are unique per schema, ignoring case, and may repeat a table
  name. A `UNIQUE` constraint is a constraint, not an index. `(a)` and `a` are the same term.
- **Views.** A view shares the name space of the tables of its schema, ignoring case, and must
  follow the tables and views it reads. An unqualified table in a view is looked up in the
  view's schema, then in `main`, as DuckDB does. Two queries that differ only in the case of
  table, column, alias or function names are the same view, except where the spelling names a
  view column: an alias, the column list, and an expression column without alias, which DuckDB
  names after its text (`a + 1` gives the column `(a + 1)`).
- **Sequences.** A `nextval(…)` or `currval(…)` call is an error: sequences are not supported
  yet.
- **Types.** Aliases and the `DECIMAL` defaults give the same model as the canonical spelling
  (`NUMERIC` is `DECIMAL(18,3)`). The order of struct fields and union members is part of the
  type.
- **Writing.** `fromDatabaseSchema` writes no `CREATE SCHEMA` for `main`, qualifies every table
  and foreign-key target with its schema, writes types in canonical upper case, and writes
  every key and check as a table constraint, then the indexes, then the views, each after the
  views it reads. Expressions are written with names in lower case.
  It refuses a model it cannot write as given with an error naming the value.

**Nested values and keys.** DuckDB backs primary keys, unique constraints and foreign keys with
ART indexes, and runs an `UPDATE` of a nested value (`STRUCT`, `LIST`, `MAP`, …) as a delete plus
an insert. On a table with such a key, an update that changes no key value can still fail with a
constraint error.

## Migrations

`dialect.lowerMigration` and `dialect.encodeMigration` write the script that moves a database
from one schema to another.

- **All or nothing.** A script is one transaction, `BEGIN;` to `COMMIT;`. If any statement
  fails, nothing is applied.
- **In place.** Adding a column at the end (with at most `DEFAULT` and `NOT NULL`), dropping or
  renaming a column, changing a column's type (nested types included), its default or
  `NOT NULL`, adding a primary key or unique key to a table without indexes, changing indexes and
  renaming a table are `ALTER TABLE` statements, which DuckDB runs in place.
- **Rebuilds.** Any other table change, such as a new or dropped `CHECK` or foreign key, a
  reordered column or a changed generated column, rebuilds the table: its rows are copied to a
  temporary table, the table is dropped and created again under its final name, and the rows
  are copied back. Every table whose foreign key references a rebuilt table is rebuilt too, and
  so is a table that references one whose change foreign keys block. A rebuild rewrites every
  row and every index of the table, so it costs time and memory in proportion to the table.
  A rebuilt table whose rows reference rows of the same table fails the migration, since DuckDB
  checks those references against earlier statements only.
- **Warnings.** The script starts with one `-- WARNING:` line per risk: data loss for a dropped
  table or column, a rebuild and its reasons, a type conversion, and rows that may fail a new
  `NOT NULL`, key, `CHECK` or foreign key, or a type change.
- **Drop guards.** A table or column removed with `drop_if_empty` is checked first: if the table
  has a row, or the column a non-`NULL` value, the migration stops with
  `drop_if_empty: <schema>.<table>[.<column>] contains data`, and nothing is applied. The check
  holds only while no other connection writes to the database during the migration.
- **Refused changes** fail before any SQL is written, with a message naming the object and what
  to do: triggers, schema options, a schema renamed or altered, a table renamed into another
  schema (DuckDB cannot move a table; answer drop instead), a foreign-key or view cycle, a
  view over a missing relation, a foreign key to a dropped table, a struct change that keeps no
  field, and names starting with `__uncutsql_`.
- **No data statements.** Data statements in migrations are not supported yet: `finalize`
  refuses a draft that holds one, `generate --draft` needs a schema change, and `generate`
  refuses a `migrate` answer.

## Column types

The `typeName` codec (and `duckdbGrammar().typeName`) reads these types and writes them in the
canonical upper-case spelling, which is the spelling DuckDB reports in
`duckdb_columns().data_type`:

| Written as                                                                  | Also accepted                                                        |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `BOOLEAN`                                                                   | `BOOL`, `LOGICAL`                                                    |
| `TINYINT`, `SMALLINT`, `INTEGER`, `BIGINT`, `HUGEINT`                       | `INT1`; `INT2`, `SHORT`; `INT`, `INT4`, `SIGNED`; `INT8`, `LONG`     |
| `UTINYINT`, `USMALLINT`, `UINTEGER`, `UBIGINT`, `UHUGEINT`                  |                                                                      |
| `FLOAT`, `DOUBLE`                                                           | `FLOAT4`, `REAL`; `FLOAT8`                                           |
| `DECIMAL(p,s)`                                                              | `NUMERIC`; `DECIMAL` is `DECIMAL(18,3)` and `DECIMAL(p)` is `(p,0)`  |
| `VARCHAR`                                                                   | `CHAR`, `BPCHAR`, `TEXT`, `STRING`                                   |
| `BLOB`                                                                      | `BYTEA`, `BINARY`, `VARBINARY`                                       |
| `DATE`, `TIME`, `TIMESTAMP`, `TIMESTAMP WITH TIME ZONE`, `INTERVAL`, `UUID` | `DATETIME` → `TIMESTAMP`; `TIMESTAMPTZ` → `TIMESTAMP WITH TIME ZONE` |
| `T[]` (list) and `T[n]` (array, 1 ≤ n ≤ 100000)                             |                                                                      |
| `STRUCT(name T, …)`, `MAP(K, V)`, `UNION(tag T, …)`, `ENUM('a', …)`         |                                                                      |

- Nested types nest to any depth. Suffixes apply left to right: `INTEGER[3][]` is a list of
  `INTEGER[3]`.
- Struct field and union tag names keep their spelling. They are written in double quotes when
  they are DuckDB keywords or not plain ASCII words, as DuckDB does. Two names that differ only by
  case are an error, as in DuckDB.
- `ENUM` values are kept in order and must be distinct. Code generation types them as
  [literal unions](../../docs/codegen.md#enum-columns).

**Rejected**, each with a message naming the form:

- `VARCHAR(n)` and its aliases with a length: DuckDB ignores the length, so use
  `CHECK (length(column) <= n)`;
- `LIST(T)` and `ARRAY(T)`: write `T[]`;
- `DECIMAL(p,)`, the empty `STRUCT()`, and parameters on other types, such as `TIMESTAMP(3)`;
- `DOUBLE PRECISION`, `CHAR VARYING` and `TIMESTAMP WITHOUT TIME ZONE`, with the spelling to use
  instead;
- quoted and schema-qualified type names, and names DuckDB does not define (`unknown type`).

**Not supported yet:** `TUPLE`, `VARIANT`, `BIT`/`BITSTRING`, `BIGNUM`, `TIME WITH TIME ZONE`
(`TIMETZ`), `TIMESTAMP_S`/`_MS`/`_NS`, `JSON`, `GEOMETRY` and named types from `CREATE TYPE`.

## Expressions

The `expression` codec (and `duckdbGrammar().expression`) reads the expressions that defaults,
`CHECK`, generated columns and index terms use, and that views will use:

- literals: numbers, `'…'`, `TRUE`, `FALSE`, `NULL`, and `DATE`, `TIME`, `TIMESTAMP` and
  `TIMESTAMPTZ '…'`;
- nested values: `[e, …]`, `{'key': e, …}` (keys are string literals, distinct ignoring case)
  and `MAP {k: v, …}`;
- names as dotted paths (`col`, `t.col`, `t.col.field`) and subscripts `e[i]`;
- calls `f(…)`, `count(*)`, `f(DISTINCT …)`, and `CURRENT_DATE`, `CURRENT_TIME`,
  `CURRENT_TIMESTAMP`, `LOCALTIME` and `LOCALTIMESTAMP`;
- `CAST(e AS type)` and `e::type`, over the column types above;
- the operators `-` `+` (unary), `*` `/` `//` `%`, `+` `-`, `||`, `=` `==` `<>` `!=` `<` `<=`
  `>` `>=`, `NOT`, `AND` and `OR`;
- `IS [NOT] NULL`, `IS [NOT] DISTINCT FROM`, `[NOT] IN (…)`, `[NOT] LIKE`/`ILIKE … [ESCAPE …]`,
  `[NOT] BETWEEN … AND …`, simple and searched `CASE`, and parentheses.

Formatting writes keywords in upper case, `=` for `==` and `<>` for `!=`, and parentheses only
where DuckDB's precedence needs them. DuckDB refuses `a = b = c`, `a LIKE b LIKE c` and
`a IS DISTINCT FROM b IS DISTINCT FROM c`, and so does the codec, asking for parentheses. It also
asks for them in `a IS NULL = b`, which DuckDB reads as `(a IS NULL) = b`.

**Not supported yet**, each rejected with a message naming it: subqueries and `EXISTS`,
`TRY_CAST`, slices `e[a:b]`, method calls (`x.len()`) and field access after a call or subscript
(write `['field']`), lambdas and list comprehensions, named arguments (`:=`), `row(…)` and
tuples, `ARRAY[…]`, `COLLATE`, `INTERVAL` literals, `SIMILAR TO`, `GLOB`, `ISNULL`/`NOTNULL`,
`IS TRUE`/`IS FALSE`, `COLUMNS(…)`, `*` modifiers, window functions, `FILTER`, an empty `{}` and
struct keys that are not string literals.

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
