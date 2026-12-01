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
schemas: sequences, `CREATE TYPE` (named types), macros, triggers, procedures and temporary
objects. Comments are not kept, and a DuckDB `#` is not a comment.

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
- `ENUM` values are kept in order and must be distinct.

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
`CHECK`, generated columns, index terms and views will use:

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
