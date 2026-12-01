# ADR 0015 — DuckDB semantic resolution and the general list/struct/map vocabulary

**Accepted (DIA-14-13, 2026-12-01).** This ADR is the second follow-up ADR of [ADR 0013](adr-0013-duckdb-schema-subset.md) Decision 9. It records the decisions that DuckDB semantic resolution and the code generation of nested types need before implementation starts: the general `list`, `struct` and `map` domains, the DuckDB type mapping and column facts, the TypeScript application contract, the mapper and the two generators, PostgreSQL arrays, native probes, the DuckDB codegen demo and the implementation slices. It is the DuckDB counterpart of [ADR 0005](adr-0005-postgresql-semantic-resolution.md) and [ADR 0011](adr-0011-mysql-semantic-resolution.md). The [multi-dialect roadmap](roadmaps/dialects.md#dia-14--duckdb) tracks implementation status. The decisions are based on the source at `54554f3`, on ADRs 0005, 0011, 0013 and [0014](adr-0014-duckdb-migrations-and-driver.md), and on native experiments. Paths are relative to the repository root.

## Context

- **The semantic vocabulary** (`libs/core/src/semantic.ts`). `SemanticValueDomain` is a numeric domain (`decimal`, `integer`, `real`) with optional inclusive decimal-string bounds and a precision, or one of the flat kinds `binary`, `boolean`, `date`, `json`, `opaque`, `text`, `time`, `timestamp` (`:16-38`). No domain contains another. `SemanticColumnType` separates `declared`, `enforcement` and `possibleValues` (`:40-47`), and read nullability is a column fact, `readNullable` (`:74`).
- **The mapper's input decoder** repeats the domain union as an Effect schema (`libs/typescript/src/mapper.ts:20-45`).
- **The mapper.** In `conventional` mode it maps the `declared` domain, and otherwise `possibleValues` (`libs/typescript/src/value-mapping.ts:59-72`). It maps each distinct kind once, in sorted order, through `profile.valueType(identity, operation, kind)` or the built-in default, which covers only `real` and `text` (`:48-57`, `:92-106`). A kind without a representation gives `typescript-unsupported-domain` (`:107-112`). A column override wins over every kind (`:83-86`).
- **The profile.** `types.byKind` is a struct with one optional entry per kind, checked by `satisfies Record<SemanticKind, …>` (`libs/typescript/src/profile.ts:41-53`). A value option is an atom (`"bigint"`, `"boolean"`, `"number"`, `"string"`, `"Date"`, `"Uint8Array"`, an external reference or a literal) or a union of atoms (`:102-115`). `integer` and `binary` have defaults (`:162-167`). `valueType` looks up the column override first, then the kind policy (`:344-346`).
- **The TypeScript application contract** (`libs/typescript/src/schema.ts`). Its version is 1 (`:8-11`). Its atoms are `brand`, `binary`, `date`, `external`, `literal`, `named` and `primitive` (`:19-31`), and a value is an atom, `null` or a flat union of them (`:39-47`). There is no array or object type. The decoder repeats the atoms (`libs/typescript/src/decode-schema.ts:15-30`) and accepts only version 1 (`:61-64`). Both generators declare `versions: [typeScriptApplicationContract.version]` (`libs/typescript/src/file-generator.ts:19-22`), and core refuses a contract version that the generator does not list (`libs/core/src/codegen-validation.ts:106-111`).
- **Brands** apply to single-column primary keys and to the foreign-key columns that reference them (`libs/typescript/src/brand-mapping.ts:129-133`). A brand's `base` is any non-null value type (`schema.ts:20-25`).
- **The Kysely generator.** `renderValue` switches over every contract kind (`libs/generator-kysely/src/value-types.ts:211-238`). `collectImports` walks brands and unions (`:81-99`), and the alias allocator reserves `Date` and `Uint8Array` (`:148`). `insertDomain` and `sameValue` switch over the kinds too (`libs/generator-kysely/src/column-types.ts:17-50`, `:53-80`). Table properties are quoted string names (`apps/demo/tests/codegen-mysql.test.ts:43-50`).
- **The Effect generator.** `render` switches over every kind and fails on `external` with `effect-opaque-type` (`libs/generator-effect/src/effect-module.ts:217-256`). Object keys are computed string keys (`:73-77`).
- **The existing resolvers produce no nested domain.** SQLite's affinity rules produce only `integer`, `real`, `text` and `binary` domains (`libs/sqlite/src/semantic-column-type.ts:15-25`, `:100-135`). MySQL's table is total over its type names (`libs/mysql/src/semantic/column-type.ts:198`). PostgreSQL's is total over its base names (`libs/postgresql/src/semantic/column-type.ts:70-97`) and maps every array to `opaque` with `postgresql.type.opaque` (`:103-104`, `:143-151`).
- **The DuckDB model** (ADR 0013, DIA-14-2 to DIA-14-11).
  - `dataType` is `DuckdbDataType` (`libs/duckdb/src/model/data-type.ts:23-31`): 21 primitive names (`libs/duckdb/src/codecs/type-name.ts:13-37`), `decimal` with `precision` and `scale`, `enum` with `values`, `list` with `element`, `array` with `element` and `length`, `struct` with ordered `fields`, `map` with `key` and `value`, and `union` with ordered `members`. A field or member is `{ key, name, type }`, where `key` is the ASCII-folded `name`. `fromDataType` validates a JSON-restored value (`data-type.ts:115-171`).
  - Nested elements carry no nullability: DuckDB has no `NOT NULL` inside nested types (ADR 0013 Decision 5).
  - Column constraints are `NotNull`, `Default` (`expression`) and `Generated` (`expression`, `storage: "VIRTUAL"`). Table constraints are `PrimaryKey`, `Unique`, `Check` and `ForeignKey` (`columns`, `referencedColumns`, `schema`, `table`), with no names (`libs/duckdb/src/model/constraints.ts:10-16`, `:71-77`, `:105-115`). Primary-key columns carry `NotNull` (`libs/duckdb/src/model/tables.ts:58-60`).
  - The parser refuses any other attribute on a generated column (`libs/duckdb/src/codecs/create-table/column-attributes.ts:282-292`). It does not refuse a table-level key that names one.
  - `toDatabaseSchema` resolves a foreign key in its table's schema, fills in the target's primary key when no columns are referenced, and checks the referenced columns against the target's keys **as a set** (`tables.ts:216-271`, `sameSet` at `:52`, `:255`).
  - Identities are always `{ name, schema }`, with `main` for unqualified objects (ADR 0013 Decision 6). Expressions use `_tag`, with `ListConstructor`, `StructConstructor`, `MapConstructor`, `TypedLiteral`, `KeywordFunction` (`CURRENT_DATE`, `CURRENT_TIME`, `CURRENT_TIMESTAMP`, `LOCALTIME`, `LOCALTIMESTAMP`) and `FunctionCall` with a folded name (`libs/duckdb/src/codecs/expression/types.ts:17-121`, `constraints.ts:40-44`).
- **Packaging state.** `libs/duckdb` has no `dialect` record. ADR 0014 Decision 6 creates `libs/duckdb/src/dialect.ts` in its slice 4, without `resolveSemanticSchema`, and adds the demo dependencies in its slice 8. `scripts/check-codegen-boundaries.ts` limits `duckdb` to `codec`, `conformance` and `core`, and the mapper and generators to `core` and `typescript` (`:12-24`).

### Facts this ADR relies on

**Probed** on 2026-12-01 against DuckDB `v2.0.1` through `@duckdb/node-api` `2.0.1-r.1` (macOS arm64, Node 24). The experiments ran on `:memory:` instances opened with the harness options of `libs/duckdb/tests/native/engine.ts:61-64`, from scratch scripts that were not committed. Values were read with `getRowObjectsJS()`, and numbers also as `VARCHAR`. Slices 4 to 6 turn them into the probes P33–P44 (Decision 11). Quoted text is the engine's message.

1. **Bounds** (P33). `HUGEINT` holds −2^127 to 2^127 − 1 and refuses 2^127. `UHUGEINT` holds 0 to 2^128 − 1, and `UBIGINT` 0 to 2^64 − 1. `DECIMAL(5, 2)` stores `999.994` as `999.99` and refuses `1000`. `DOUBLE` and `FLOAT` store `nan` and `inf`.
2. **Temporal values** (P34). `TIME` accepts `24:00:00`. `DATE` and `TIMESTAMP` accept `infinity` and `-infinity`.
3. **Nested values** (P35). A `NULL` list element, array element, struct field and map value are stored and read back as `null`. A `NULL` map key fails ("Map keys can not be NULL."), and so does a repeated key ("Map keys must be unique."). An `INTEGER[2]` value of three items fails ("Cannot cast list with length 3 to array with length 2"). A struct literal with a missing field stores that field as `NULL`, an extra field is dropped, and field names match case-insensitively: `{'ab': 1}` into `STRUCT(Ab INTEGER)` reads back as `{ Ab: 1 }`. Map keys may be structs or lists.
4. **`ENUM`** (P36). A non-member fails ("Could not convert string 'c' to ENUM('a', 'b')").
5. **Nullability and omission** (P37). Omitting a `NOT NULL` column without a default fails ("NOT NULL constraint failed: t.a"), and omitting a nullable one stores `NULL`. An explicit `NULL` into a nullable column with a default stores `NULL`. Updating a primary-key column to `NULL` fails. `INSERT … DEFAULT VALUES` applies the defaults.
6. **Defaults are checked at insert, not at `CREATE TABLE`** (P38). `TINYINT DEFAULT 300`, `INTEGER DEFAULT 'abc'`, `DATE DEFAULT '2020-02-30'` and `ENUM('x') DEFAULT 'y'` create, and the insert that omits the column fails with a conversion error. `INTEGER DEFAULT 1.5` stores 2. `INTEGER[] DEFAULT []`, `STRUCT(x INTEGER, y VARCHAR) DEFAULT {'x': 1, 'y': NULL}`, `MAP(VARCHAR, INTEGER) DEFAULT MAP {}` and `INTEGER[2] DEFAULT [1, NULL]` store their values, and `INTEGER[2] DEFAULT [1, 2, 3]` fails at insert.
7. **Function defaults** (P39). `current_timestamp` on `TIMESTAMP`, `now()` on `TIMESTAMPTZ`, `current_date` on `DATE`, `current_time` on `TIME`, and `uuid()` and `gen_random_uuid()` on `UUID` store non-`NULL` values on omission. `uuid()` on `VARCHAR` stores a 36-character string.
8. **Generated columns** (P40). An explicit value, `NULL` or `DEFAULT` on insert fails ("Cannot insert into a generated column"), and so does an update ("Cant update column "g" because it is a generated column!"). `NOT NULL`, `UNIQUE`, `PRIMARY KEY` and `REFERENCES` on a generated column, and a table-level primary key over one, fail with "Constraints on generated columns are not supported yet", and a `DEFAULT` with "Not allowed to set default on a generated column". A generated column's `is_nullable` is true, and it reads `NULL` when its expression is `NULL`. A result outside the declared type fails at insert ("Incorrect value for generated column …"). A unique index on a generated column is accepted.
9. **Keys** (P41). `UNIQUE` admits several `NULL`s. A unique index is enforced ("Duplicate key "a: 1" violates unique constraint."). A primary key on `INTEGER[]` fails ("Invalid type for index key"), as P10 found for nested types.
10. **Foreign keys** (P42).
    - A reference to a `UNIQUE` constraint and a self-reference succeed, and a nullable foreign-key column stores `NULL`.
    - A permuted reference to a composite primary key fails ("does not have a primary key or unique constraint on the columns b,a"), although `toDatabaseSchema` accepts it (Context).
    - A reference to a column with only a unique index fails, as do a reference to a view ("cannot reference a VIEW with a FOREIGN KEY") and an implicit reference to a table without a primary key.
    - `INTEGER` referencing `BIGINT` fails ("incompatible types between column "id" ("BIGINT") and column "p" ("INTEGER")").
11. **Name resolution** (P43). `current_schema()` is `main` and `search_path` is empty. An unqualified name does not find a table of another schema ("Table with name x does not exist!").
12. **Client representations** (P44, `node_modules/@duckdb/node-api/lib/JSDuckDBValueConverter.js:7-51`). `getRowObjectsJS()` returns:
    - lists and arrays as JS arrays, structs as objects keyed by the declared field names, and maps as arrays of `{ key, value }` entries in insertion order (`DuckDBValueConverters.js:222-270`);
    - unions as `{ tag, value }`, and intervals as `{ months, days, micros }` with `micros` a `bigint`;
    - `TINYINT` to `INTEGER`, `UTINYINT` to `UINTEGER`, `FLOAT`, `DOUBLE` and `DECIMAL` as `number`, so a decimal loses digits beyond a double;
    - `BIGINT`, `UBIGINT`, `HUGEINT` and `UHUGEINT` as `bigint`, and `TIME` as a `bigint` of microseconds;
    - `DATE`, `TIMESTAMP` and `TIMESTAMPTZ` as `Date`, with an infinite `DATE` failing ("DATE value out of range for JS Date");
    - `VARCHAR`, `UUID` and `ENUM` as `string`, `BLOB` as `Uint8Array`, and `BOOLEAN` as `boolean`.

## Decision 1 — The general nested domains

`SemanticValueDomain` gains three members, once, for every dialect:

```ts
/** A nested value: its non-null domain and whether it may be NULL. */
export interface SemanticElement {
  readonly domain: SemanticValueDomain;
  /** False only when the dialect proves that the element is never NULL. */
  readonly nullable: boolean;
}

/** A struct field. Names are unique within a struct, compared exactly. */
export interface SemanticStructField extends SemanticElement {
  /** Original field name, as the database returns it. */
  readonly name: string;
}

export type SemanticValueDomain =
  | /* the numeric domain, unchanged */
  | /* the flat kinds, unchanged */
  | {
      readonly element: SemanticElement;
      readonly kind: "list";
      /** Exact number of elements, when the type fixes it. A positive integer. */
      readonly length?: number;
    }
  | { readonly fields: readonly SemanticStructField[]; readonly kind: "struct" }
  | { readonly key: SemanticValueDomain; readonly kind: "map"; readonly value: SemanticElement };
```

- **`list`** is an ordered sequence. `length` states a fixed size: DuckDB `T[n]` has it, `T[]` has none.
- **`struct`** is a record whose fields are always present, in declaration order. A NULL field is present with the value NULL (fact 3). The order is the type's, and `name` is the spelling the database returns (fact 12). The vocabulary has no folded key, because folding is a dialect rule. A struct has at least one field.
- **`map`** is a dictionary with unique keys. Its key is a non-null domain, not an element, because a map key is never NULL (fact 3).
- **Element nullability is a plain boolean,** not a `SemanticFact`. Nested facts sit inside a column's `declared` and `possibleValues` facts, which already carry the uncertainty. A resolver that cannot prove an element non-null writes `true`, which is always sound. Every DuckDB element is nullable.
- **Element domains are single domains.** No dialect has an advisory nested type, so an element has no `declared`/`possibleValues` split. A dialect that needs one extends the vocabulary again.
- **Equality.** Two nested domains are equal when they are structurally equal, field order included.

`mapper.ts`'s input decoder gains the three members recursively through `Schema.suspend`. It refuses an empty `fields`, a repeated field name and a `length` that is not a positive integer, with the existing `invalid-input` error.

**Why existing dialects are unaffected.** The members are additive, and only producers can emit them. The SQLite, MySQL and PostgreSQL resolvers keep their tables, which contain no nested domain (Context). PostgreSQL arrays stay `opaque` (Decision 8).

## Decision 2 — DuckDB type mapping

The mapping is a total function over `DuckdbDataType`. Primitive names go through a table checked by `satisfies Record<PrimitiveTypeName, …>`, so a name added to the type codec fails to compile until it is mapped. Every DuckDB type is strict: an inserted value is cast to the column type or fails (facts 1, 3, 4, 6). Every column therefore gets `declared: known(d)`, `enforcement: known("enforced")` and `possibleValues: known([d])`.

| `dataType`                    | Domain                                                                                                           |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `tinyint` / `utinyint`        | `integer`, `-128`…`127` / `0`…`255`, `{ digits: 8, radix: 2 }`                                                   |
| `smallint` / `usmallint`      | `integer`, `-32768`…`32767` / `0`…`65535`, `{ digits: 16, radix: 2 }`                                            |
| `integer` / `uinteger`        | `integer`, `-2147483648`…`2147483647` / `0`…`4294967295`, `{ digits: 32, radix: 2 }`                             |
| `bigint` / `ubigint`          | `integer`, `-9223372036854775808`…`9223372036854775807` / `0`…`18446744073709551615`, `{ digits: 64, radix: 2 }` |
| `hugeint` / `uhugeint`        | `integer`, −2^127…2^127 − 1 / `0`…2^128 − 1 as exact decimal strings, `{ digits: 128, radix: 2 }`                |
| `decimal` (`p`, `s`)          | `decimal`, `{ digits: p, radix: 10, scale: s }`, bounds `∓(10^(p−s) − 10^−s)`, as MySQL's                        |
| `float` / `double`            | `real`, `{ digits: 24, radix: 2 }` / `{ digits: 53, radix: 2 }`                                                  |
| `boolean`                     | `boolean`                                                                                                        |
| `varchar`, `uuid`, `enum`     | `text`                                                                                                           |
| `blob`                        | `binary`                                                                                                         |
| `date`                        | `date`                                                                                                           |
| `time`                        | `time`                                                                                                           |
| `timestamp`, `timestamptz`    | `timestamp`                                                                                                      |
| `interval`                    | `opaque`, reason "DuckDB INTERVAL values combine months, days and microseconds"                                  |
| `union`                       | `opaque`, reason "DuckDB UNION values hold one tagged member"                                                    |
| `list` (`element`)            | `list`, `element: { domain: map(element), nullable: true }`                                                      |
| `array` (`element`, `length`) | `list` as above, with `length`                                                                                   |
| `struct` (`fields`)           | `struct`, one field per model field: `name` is the field's `name`, `nullable: true`                              |
| `map` (`key`, `value`)        | `map`, `key: map(key)`, `value: { domain: map(value), nullable: true }`                                          |

Notes on the choices:

- **The 128-bit and unsigned integers** need no new kind. Bounds are exact decimal strings (ADR 0011 Decision 1). The representation is the profile's choice: `@duckdb/node-api` returns `bigint` for the 64- and 128-bit types and `number` for the others (fact 12). `docs/codegen.md` says so, as it does for MySQL.
- **`decimal`** has bounds because DuckDB rounds to the scale and refuses values out of range (fact 1). `float` and `double` keep precision only, as in the other dialects, and admit NaN and infinities, as PostgreSQL's do.
- **`uuid` and `enum` are `text`,** as in PostgreSQL and MySQL. The client returns both as strings (fact 12). `enum` members are a text refinement, which stays the follow-up candidate of ADR 0011.
- **`time` is the `time` kind.** A DuckDB `TIME` is a time of day from `00:00:00` to `24:00:00` (fact 2), as PostgreSQL's is. MySQL's `TIME` is a duration, and that is why ADR 0011 mapped it to `opaque`.
- **`timestamptz` and `timestamp` are both `timestamp`,** and infinities stay in the domain, as in ADR 0005.
- **`interval` and `union` are `opaque`.** The vocabulary has no duration kind and no tagged union. A tagged union is a new kind of data, and it needs its own vocabulary change, which ADR 0013 Decision 9 deferred.
- **Nested types recurse.** `INTEGER[3][]` is a `list` of `list` of `integer` with `length: 3` inside. An `enum` element is `text`. A `union` or `interval` element is `opaque` at its path.

**Diagnostics.**

- **`duckdb.type.opaque`**, a **warning**, once per column whose domain contains `opaque`, top-level or nested. Paths use Decision 6's notation. Examples: "Column type INTERVAL has no semantic domain: DuckDB INTERVAL values combine months, days and microseconds. Configure a qualified column type override in the mapper profile." and "Column type STRUCT(a INTEGER, u UNION(n INTEGER, s VARCHAR)) has no semantic domain at .u: DuckDB UNION values hold one tagged member. Configure …". Several paths are listed in path order. The type text is `formatDataType` (`data-type.ts:177-180`).
- **`duckdb.type.invalid`**, an **error**, for a `dataType` that `fromDataType` refuses, one that does not survive `toDataType(fromDataType(value))`, or `null`. The three facts are `unknown`, as for `postgresql.type.invalid`.

The resolver is a pure function of the model. It reads types only from `dataType` and never re-parses SQL text.

## Decision 3 — Column facts

ADR 0005 Decision 2 and ADR 0011 Decision 2 hold, with DuckDB's attributes. The **insert-time rule** governs defaults: a default is usable only when the resolver proves, from the model alone, that omitting the column stores a permitted non-NULL value. DuckDB checks defaults only at insert (fact 6), so a table that creates can still hold an unusable default.

1. **Nullability.** `readNullable` is `known(false)` with a `NotNull` constraint and `known(true)` otherwise. Primary-key columns already carry `NotNull`. `UNIQUE` does not imply NOT NULL (fact 9). A generated column is nullable, because the server refuses `NOT NULL` on it and reads `NULL` from a `NULL` expression (fact 8).
2. **Default kind.** `none` without a `Default`, `null` for a `NullLiteral` expression, otherwise `expression`. A malformed `Default` gives `unknown`. A generated column has `none`.
3. **Usable defaults.** A non-NULL default is usable when its expression is one of the following:
   - **A literal that fits the column.** A numeral is a `NumericLiteral`, or a `UnaryExpression` `-`/`+` over one. A `TypedLiteral` counts as its string when its type is the column's.

     | Column                     | Usable literal                                                                                                                                                             |
     | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
     | integer types              | an integral numeral within the column's bounds                                                                                                                             |
     | `decimal`                  | a numeral that fits `(p, s)` after rounding (MySQL's decimal fit)                                                                                                          |
     | `float`, `double`          | a numeral that is 0 or in the normal finite range                                                                                                                          |
     | `boolean`                  | `TRUE`, `FALSE`                                                                                                                                                            |
     | `varchar`                  | a `StringLiteral`                                                                                                                                                          |
     | `blob`                     | a `StringLiteral` of ASCII characters without `\`, which the cast would read as an escape                                                                                  |
     | `uuid`                     | a `StringLiteral` of 32 hexadecimal digits in the 8-4-4-4-12 form                                                                                                          |
     | `enum`                     | a `StringLiteral` equal, code point for code point, to one of `values`                                                                                                     |
     | `date`                     | `YYYY-MM-DD`, a valid calendar date from 0001-01-01 to 9999-12-31                                                                                                          |
     | `time`                     | `hh:mm:ss[.f…]` from `00:00:00` to `23:59:59.999999`, at most six fraction digits                                                                                          |
     | `timestamp`, `timestamptz` | a valid `date` and `time` as above, separated by one space, without a zone offset                                                                                          |
     | `interval`, `union`        | none                                                                                                                                                                       |
     | `list`                     | a `ListConstructor` whose items are each `NULL` or usable for the element type, `[]` included                                                                              |
     | `array` (`length` n)       | a `ListConstructor` of exactly n items, each `NULL` or usable for the element type                                                                                         |
     | `struct`                   | a `StructConstructor` whose keys name distinct fields under ASCII folding, each value `NULL` or usable for its field. Missing fields store `NULL` (fact 3)                 |
     | `map`                      | a `MapConstructor`, `MAP {}` included, whose keys are usable non-NULL literals for the key type and pairwise distinct, with each value `NULL` or usable for the value type |

     Map keys are distinct when they are different strings, or different numerals as exact decimals. A map key of another type makes the default not usable, which is sound. An `INTEGER DEFAULT 1.5` stores 2 (fact 6), but a non-integral numeral is not usable, which is also sound.

   - **A function from a closed list**, unqualified and without arguments:

     | Column            | `KeywordFunction`                     | `FunctionCall`                 |
     | ----------------- | ------------------------------------- | ------------------------------ |
     | `date`            | `CURRENT_DATE`                        | none                           |
     | `time`            | `CURRENT_TIME`, `LOCALTIME`           | none                           |
     | `timestamp`       | `CURRENT_TIMESTAMP`, `LOCALTIMESTAMP` | `now`, `get_current_timestamp` |
     | `timestamptz`     | `CURRENT_TIMESTAMP`                   | `now`, `get_current_timestamp` |
     | `uuid`, `varchar` | none                                  | `uuid`, `gen_random_uuid`      |

     These never return NULL, and their results cast to the column type (fact 7). Function names are already folded in the model (`constraints.ts:40-44`). P39 checks each pair. A pair that fails is removed from the list before slice 5 lands.

   Any other expression is not usable, casts included.

4. **Write policies.** DuckDB has no identity columns (P13), and sequences are out of the subset, so `identityGeneration` is always `known("none")`.

   | Column                          | insert `allowed` / `omission` / `explicitNull`               | update `allowed` / `explicitNull` |
   | ------------------------------- | ------------------------------------------------------------ | --------------------------------- |
   | `GENERATED ALWAYS AS … VIRTUAL` | `false` / `allowed` / `rejected`                             | `false` / `rejected`              |
   | any other column                | `true` / see below / `rejected` if NOT NULL, else `accepted` | `true` / same as insert           |

   Omission follows ADR 0005: `allowed` for a nullable column, whatever its default. For a NOT NULL column it is `allowed` with a usable default and `required` with default `none` or `null`. Any other default gives `conditional("Omission depends on the default expression evaluating to a permitted non-NULL value.")`, and an `unknown` default gives `unknown`. An explicit NULL into a nullable column stores NULL even when it has a default (fact 5), so `accepted` holds.

5. **Computed.** `known(null)` without `Generated`, otherwise `known({ storage: known("virtual") })`.
6. **Inconsistent declarations.** A generated column with a `NotNull` or `Default` exists only in a hand-written model (Context, fact 8). It gets `unknown` for `computed`, `default` and its write policies, and an **error** `duckdb.column.conflicting-generation`, worded as PostgreSQL's. `Check` constraints stay unmodeled.

## Decision 4 — Keys, foreign keys, relations and views

**Keys,** in model order:

- `primary` for the `PrimaryKey` constraint;
- `unique` for each `Unique` constraint;
- `unique` for each unique `DatabaseIndex` whose terms are all plain columns. A unique index is enforced (fact 9), including on a generated column (fact 8).

An index with an expression term gives no key, nor does a non-unique index. A key that names an undeclared column is dropped, as in the other resolvers.

**Keys the server refuses.** A key over a nested-type column (`list`, `array`, `struct`, `map`, `union`) and a `PrimaryKey` or `Unique` constraint over a generated column cannot be created (facts 8, 9, P10), but the model accepts them. Each is dropped with an **error** `duckdb.key.unsupported-column` on the column: "Column `main`.`t`.`tags` of type VARCHAR[] cannot be part of a DuckDB key or index. Remove it from the key." This also keeps brands off nested values.

**Foreign keys.** Each `ForeignKey` resolves against `{ name: table, schema }`, and its schema is always the child's (P9). The rules follow fact 10:

- The referenced columns, **in order**, must equal the columns of the target's `PrimaryKey` or of one of its `Unique` constraints. A permutation, a unique index alone and a view are not eligible.
- The arity must match, and each local column must be declared once.
- Each local column's `dataType` must equal its referenced column's under `schemaValueEqual`. DuckDB refuses `INTEGER` referencing `BIGINT`, and the brand of a referenced key needs one base type. P42 records whether the server accepts any pair of distinct types. If it does, the rule stays as it is, because it is sound.
- A generated local column is refused by the server (fact 8). It gives `duckdb.key.unsupported-column`, and the foreign key is dropped.

Problems give an `unresolved` target with the intended identity and an **error**. The codes are `duckdb.foreign-key.invalid-declaration`, `.missing-target`, `.ineligible-target`, `.arity-mismatch`, `.type-mismatch` and `.ambiguous-target`. Messages follow PostgreSQL's, with targets printed as `"schema"."table"`. `toDatabaseSchema` accepts a permuted list (Context), so `.ineligible-target` is the first report a user gets for it. Aligning `toDatabaseSchema` is a follow-up candidate (Consequences).

**Relations outside `main`.** The mapper keys relations by their unqualified name (`value-mapping.ts:200`), and DuckDB resolves an unqualified name only in `main` (fact 11). Each resolved relation whose schema is not `main` gets a **warning** `duckdb.relation.search-path`: "Generated code addresses "analytics"."events" by its unqualified name "events", which DuckDB resolves only in schema main. Keep relations used by generated code in main." This mirrors `postgresql.relation.search-path` (`libs/postgresql/src/semantic/schema.ts:37`).

**Views** are `unsupported` with `columnNames` from the model and a **warning** `duckdb.view.unsupported`, worded as MySQL's (`libs/mysql/src/semantic/schema.ts:53`). ADR 0005 Decision 4's reasons hold.

## Decision 5 — The TypeScript application contract gains `array` and `object`

`TypeScriptNonNullValueAtom` (`schema.ts:19-31`) gains two composite atoms:

```ts
export interface TypeScriptObjectProperty {
  /** Property key, unique within the object. Order is significant for rendering. */
  readonly name: string;
  readonly value: TypeScriptValueType;
}

type TypeScriptNonNullValueAtom =
  | /* the existing atoms */
  | { readonly element: TypeScriptValueType; readonly kind: "array" }
  | { readonly kind: "object"; readonly properties: readonly TypeScriptObjectProperty[] };
```

- **Elements and properties are full value types,** so they carry their own `null` atom, and unions stay flat at each level.
- **Every property is required.** A struct always returns every field (fact 3).
- **No `length` in the contract.** A fixed-length list renders as an array: a tuple of 1,536 floats is not a useful type, and the generators need no tuple form. The `length` fact stays in the semantic schema for consumers that want it.
- **No `map` atom.** ADR 0013 Decision 9 listed a map among the composite types. This ADR does not add one, because the only DuckDB client in the repository returns a map as an array of `{ key, value }` entries (fact 12), which `array` and `object` already express (Decision 6). A `Map` representation can be added later as a profile choice with a `map` atom, and it would need no vocabulary change.
- **Version 2.** Adding atoms breaks a consumer that switches over every kind, so `typeScriptApplicationContract.version` becomes `2`. The decoder accepts versions 1 and 2, since every version-1 document is a valid version-2 document. `makeTypeScriptFileGenerator` declares `versions: [1, 2]`. The mapper always emits version 2. The breaking change goes in `libs/typescript/DEVELOPMENT.md`. The generated files contain no version, so no output changes.
- **Decoder.** `decode-schema.ts` adds both atoms recursively through the existing `Schema.suspend`. It refuses a repeated property name with `invalid-input`, because Kysely would print an invalid type and Effect would keep only the last key.
- Brands need no change. A brand's base may be composite in a hand-written schema, and the resolvers never key a nested column (Decision 4).

## Decision 6 — Mapper changes

**Profile.** `types.byKind` gains `list`, `struct` and `map`, with the existing `ValueSettings`, because `satisfies Record<SemanticKind, …>` requires an entry for every kind. A `byKind` entry or a column override for a composite kind replaces the whole composite with the configured atom or union, for example an external type. Value options gain no composite syntax.

**Value mapping.** `mapNonNullMembers` keeps its order: a column override first, then the distinct kinds in sorted order. For a flat kind nothing changes. For a composite kind it maps each domain of that kind with `mapDomain` and deduplicates the results with `Equal.equals`:

- A `byKind` entry for the composite kind wins.
- Otherwise the built-in default applies:
  - `list` becomes `{ kind: "array", element: mapElement(element, path + "[]") }`;
  - `struct` becomes `{ kind: "object", properties }`, one property per field in field order, with `name` the field's name and `value` its `mapElement` at `path + "." + field`;
  - `map` becomes an array of entry objects: `{ kind: "array", element: { kind: "object", properties: [{ name: "key", value: K }, { name: "value", value: V }] } }`, where K maps the key domain with no null atom at `path + "{key}"`, and V is `mapElement(value, path + "{value}")`. This is `@duckdb/node-api`'s representation (fact 12).
- `mapElement` maps the element's domain through the same function, then adds the `null` atom when `nullable` is true.
- Flat kinds inside a composite use `profile.valueType(identity, operation, kind) ?? defaultValue(kind)`, as at the top level. The column override has already been ruled out for that operation, so the call reaches the kind policy. Per-operation `byKind` settings therefore apply at every depth.

**Paths.** A path is relative to the column value: `[]` is a list element, `.name` a struct field, written as a JSON string when it is not an ASCII identifier, and `{key}` and `{value}` are map parts. Examples: `.address.since`, `[]`, `{value}[]`.

**Diagnostics.** A nested kind without a representation is reported with the existing `typescript-unsupported-domain` code, with `kind at path` in the domain list, for example "No TypeScript representation for the select domains date at .address.since. Configure a semantic-kind or qualified column type override for this operation." When every unsupported kind is top-level, the message is byte-identical to today's.

**Unchanged.** `mappingDomains`, the fact reads, the write policies, brand mapping, propertyName and relation handling. A flat-domain column takes exactly today's code path.

## Decision 7 — Rendering in the generators

| Contract value                | Kysely (`libs/generator-kysely`)                          | Effect (`libs/generator-effect`)                       |
| ----------------------------- | --------------------------------------------------------- | ------------------------------------------------------ |
| `array` of `E`                | `readonly E[]`, with `E` parenthesized when it is a union | `Schema.Array(E)`                                      |
| `object` with properties `p…` | `{ readonly "p": T; … }` on one line, properties in order | `Schema.Struct({ ["p"]: T, … })`, keys through `entry` |

- **Readonly in both.** `Schema.Array` and `Schema.Struct` have readonly types, and Kysely accepts readonly values on insert and update. The two outputs therefore describe the same values.
- **Kysely** uses `factory.createTypeOperatorNode(ReadonlyKeyword, factory.createArrayTypeNode(E))`, so the array syntax needs no reserved global name and alias allocation is unchanged. Property names are always string literals, as table properties are. A nested type literal gets `EmitFlags.SingleLine`, so each column stays on one line. `collectImports` recurses into elements and properties. `sameValue` compares arrays by element and objects by property names and values in order. `insertDomain` classifies both as `required`, which its default branch already does.
- **Effect** recurses through `render`. An `external` atom inside a composite fails with the existing `effect-opaque-type`.
- **Unchanged output.** Both renderers gain cases in exhaustive switches and no new import, helper or reserved name, so a schema without composites renders byte for byte as before.

## Decision 8 — PostgreSQL arrays stay `opaque` for now

PostgreSQL arrays do not move to `list` in DIA-14. PostgreSQL "does not enforce the declared number of dimensions" (manual, `arrays.html`): an `integer[]` column stores `'{{1,2},{3,4}}'` and arrays with lower bounds other than 1. A `list` of `integer` would be false for such values. A sound mapping needs a declared `list` with `advisory` enforcement and possible values that admit any depth, and a probe of node-postgres's parsing. That is a PostgreSQL resolver change, recorded as an amendment of ADR 0005 Decision 1 in a separate task, and it needs no further vocabulary change. Until then the PostgreSQL outputs are untouched.

## Decision 9 — Packaging and the `dialect` record

The resolver lives in `libs/duckdb/src/semantic/`, with the layout of PostgreSQL and MySQL:

- `column-type.ts`: Decision 2 and `resolveColumnType(dataType)`;
- `columns.ts`: `resolveTableColumns(table, keys)`, Decision 3;
- `keys.ts`: `resolveTableKeys(schema)`, Decision 4;
- `schema.ts`: `resolveSemanticSchema(schema: DatabaseSchema): Effect.Effect<SemanticSchemaResolution>`, with the relation and view warnings.

It imports `@uncutsql/core`, `effect` and the package's own `model/` modules, which keeps it inside `duckdb: ["codec", "conformance", "core"]`. `src/index.ts` exports `resolveSemanticSchema`.

The CLI reaches a resolver only through the loaded `dialect` record. ADR 0014 slice 4 creates it. The wiring slice (Decision 12, slice 7) adds `resolveSemanticSchema` and narrows the member to required, as PostgreSQL's record does. If ADR 0014 slice 4 has not landed, slice 7 returns `rescope`, because a loadable record that cannot lower is forbidden (invariant 10).

## Decision 10 — The DuckDB codegen demo and the unchanged outputs

**Location.** `apps/demo/examples/codegen-duckdb/` mirrors the MySQL example: `uncutsql.config.json` (dialect `@uncutsql/duckdb`, one `application` mapper, generators `db` and `effect`), `schema/accounts.uncut.sql`, `schema/orders.uncut.sql`, `generated/database.ts`, `generated/models.ts`, `queries.ts` and `effect-sql.ts`.

**Schema.** Every relation is in `main`:

```sql
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  public_id UUID NOT NULL DEFAULT uuid() UNIQUE,
  email VARCHAR NOT NULL UNIQUE,
  display_name VARCHAR GENERATED ALWAYS AS (lower(email)) VIRTUAL,
  plan ENUM('free', 'pro') NOT NULL DEFAULT 'free',
  tags VARCHAR[] NOT NULL DEFAULT [],
  address STRUCT(street VARCHAR, city VARCHAR, zip VARCHAR),
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES accounts (id),
  reviewer_id INTEGER REFERENCES accounts (id),
  total DECIMAL(12, 2) NOT NULL,
  placed_on DATE NOT NULL DEFAULT CURRENT_DATE,
  quantities MAP(VARCHAR, INTEGER) NOT NULL DEFAULT MAP {},
  location DOUBLE[2],
  note VARCHAR
);

CREATE VIEW order_totals AS SELECT customer_id, total FROM orders;
```

It exercises a list, a fixed-length list, a struct and a map, nullable and not, the `uuid()`, `CURRENT_TIMESTAMP`, `CURRENT_DATE`, `ENUM` and nested-constructor defaults, a generated column, branded keys and foreign keys, and an unsupported view. `BIGINT`, the 128-bit integers, `TIME`, `INTERVAL`, `UNION` and other schemas stay out, because they need overrides or produce warnings. The resolver tests cover them.

**Profile.** `types.byKind` maps `date` and `timestamp` to `"Date"` and `decimal` to `"number"`, which are `@duckdb/node-api`'s representations (fact 12). Integers keep the default `number`, which matches `INTEGER`.

**Expected outputs.** `generated/database.ts` is equivalent to the following, shown through the repository formatter. The generator quotes every property name and prints each nested type literal on one line:

```ts
export interface AccountsTable {
  address: Generated<{
    readonly street: string | null;
    readonly city: string | null;
    readonly zip: string | null;
  } | null>;
  created_at: Generated<Date>;
  display_name: GeneratedAlways<string | null>;
  email: string;
  id: AccountsId;
  plan: Generated<string>;
  public_id: Generated<string>;
  tags: Generated<readonly (string | null)[]>;
}

export interface OrdersTable {
  customer_id: AccountsId;
  id: OrdersId;
  location: Generated<readonly (number | null)[] | null>;
  note: Generated<string | null>;
  placed_on: Generated<Date>;
  quantities: Generated<readonly { readonly key: string; readonly value: number | null }[]>;
  reviewer_id: Generated<AccountsId | null>;
  total: number;
}
```

The brands' canonical ids come from `{ name, schema: "main" }`. `generated/models.ts` uses `Schema.Array(Schema.Union([Schema.String, Schema.Null]))` for `tags` and a `Schema.Struct` with `["key"]` and `["value"]` for the entries of `quantities`. `display_name` uses `Schema.optionalKey(Schema.Never)` on insert and update. The exact bytes are whatever the generators emit. The demo slice checks them in after review against this outline.

**Test.** `apps/demo/tests/codegen-duckdb.test.ts` follows `codegen-mysql.test.ts`:

- `codegen --check` exits 0;
- regeneration reports `duckdb.view.unsupported` for `order_totals` and matches the checked-in files byte for byte;
- `queries.ts` and `effect-sql.ts` compile with `tsc --strict`;
- a native round trip, skipped under `UNCUTSQL_DUCKDB=off`: run the schema files on a fresh instance through `withInstance` from `@uncutsql/duckdb/native-testing`, insert one row per table that fills every column, read it with `getRowObjectsJS()` and decode it with the select schema of the generated model class. This proves the default representations against the client.

**Documentation.** `docs/codegen.md` gains a `## DuckDB` section after `## MySQL`. It covers the profile above, the `bigint` integer types (`runtime: "bigint"` or column overrides), `TIME` as microseconds, decimals as doubles, maps as entry arrays, column overrides for `INTERVAL` and `UNION`, the search-path warning and a link to the example. `libs/typescript/README.md` documents the composite defaults and the new `byKind` keys.

**Proofs that existing outputs stay unchanged.** Invariant 9's exception allows exactly one change to the mapper and generators, for the new vocabulary. The demo slice records:

1. `git diff --stat <ADR 0015 commit>..HEAD -- libs/sqlite libs/mysql libs/mariadb libs/postgresql` is empty: no existing resolver changes.
2. `git diff --stat <ADR 0015 commit>..HEAD -- apps/demo/examples/codegen/generated apps/demo/examples/codegen-postgresql/generated apps/demo/examples/codegen-mysql/generated` is empty, and the three demo tests pass with `codegen --check`.
3. In the existing mapper and generator suites, the only edited expectations are contract-version assertions (1 → 2). Every expected TypeScript text is unchanged.
4. `node scripts/check-codegen-boundaries.ts` passes, with unchanged entries.
5. A case-insensitive search for `duckdb`, `hugeint`, `uhugeint` and `node-api` in `libs/core/src`, `libs/typescript/src`, `libs/generator-kysely/src` and `libs/generator-effect/src` finds nothing. The mapper and generators learn the vocabulary, not the dialect.

The reasoning behind proofs 1 to 3: the new code paths are reached only through `list`, `struct` or `map` domains, or `array` and `object` atoms. No existing resolver produces them (Context, Decision 8), and the flat path keeps its order, messages and allocation.

## Decision 11 — Native probes

The probes run through the `libs/duckdb` native harness, one instance per check, in a new `tests/native/semantic.ts` called from `tests/native.test.ts`. Numbers are read back as `VARCHAR`. Each probe asserts the observations of the facts:

| Probe | Assertion                                                                                                                                          | Fact | Decision |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | -------- |
| P33   | Each integer type's minimum and maximum store and read back exactly, and one beyond fails. Decimal rounding and range, `nan` and `inf` in reals    | 1    | 2        |
| P34   | `TIME '24:00:00'`, infinite `DATE` and `TIMESTAMP`                                                                                                 | 2    | 2        |
| P35   | NULL elements, fields and map values; NULL and repeated map keys fail; array length; missing, extra and case-folded struct fields; nested map keys | 3    | 1, 2, 3  |
| P36   | `ENUM` refuses a non-member, and the probe records whether a case variant of a member is accepted (the exact-member rule is sound either way)      | 4    | 3        |
| P37   | Omission with and without `NOT NULL`, explicit NULL with a default, a primary key updated to NULL, `is_nullable` per column                        | 5    | 3        |
| P38   | Each unusable counterpart of the literal table creates and fails at insert. Each usable row of that table stores its value on omission             | 6    | 3        |
| P39   | Each pair of the function list stores a non-NULL value on omission                                                                                 | 7    | 3        |
| P40   | Generated columns: insert and update refusals, refused constraints and `DEFAULT`, NULL results, `is_nullable`, a unique index                      | 8    | 3, 4     |
| P41   | Several NULLs under `UNIQUE`, unique-index enforcement, refused nested-type keys                                                                   | 9    | 4        |
| P42   | Foreign-key eligibility: unique constraint, permutation, unique index, view, implicit target, type pairs, self-reference, NULL                     | 10   | 4        |
| P43   | `current_schema()`, `search_path` and unqualified resolution                                                                                       | 11   | 4        |
| P44   | `getRowObjectsJS()` representation of every type in Decision 2                                                                                     | 12   | 6, 10    |

If a probe contradicts a claim, the slice that owns it returns `rescope` with the observation. Changing a mapping or rule then needs a revision note in this ADR.

## Decision 12 — Implementation slices

Each slice fits one session and ends with `pnpm check` green. It updates the DIA-14 progress in `docs/roadmaps/dialects.md` and adds a subsection to a new "DIA-14: DuckDB semantic resolution" section of `docs/dialects-poc.md`. Slices 4 to 8 also update the `libs/duckdb/DEVELOPMENT.md` checklist and record the `libs/duckdb` type-check instantiation count. Slices 1 to 3 record the instantiation counts of the packages they change.

1. **Vocabulary and mapper input.**
   - Files: `libs/core/src/semantic.ts` (Decision 1), `libs/typescript/src/mapper.ts` (decoder), `libs/typescript/src/profile.ts` (`byKind` keys), `libs/typescript/README.md` (the keys).
   - Tests: decoding of nested domains and its refusals. A composite domain without a `byKind` entry gives `typescript-unsupported-domain` until slice 3. Existing suites pass unchanged.
2. **Contract and rendering.**
   - Files: `libs/typescript/src/schema.ts`, `decode-schema.ts` and `file-generator.ts` (Decision 5), `libs/generator-kysely/src/value-types.ts` and `column-types.ts`, `libs/generator-effect/src/effect-module.ts` (Decision 7), and `libs/typescript/DEVELOPMENT.md` (breaking change).
   - Tests: decoding of composites, refusal of repeated property names, version 1 and 2 inputs. Each generator gets hand-written application schemas with nested arrays and objects, unions inside elements, external atoms inside composites (`effect-opaque-type`), `Generated`/`ColumnType` choices through `sameValue`, and property names that need quoting. Its `tsc --strict` compile tests also cover these schemas.
3. **Mapper value mapping.**
   - Files: `libs/typescript/src/value-mapping.ts` (Decision 6), `libs/typescript/README.md`.
   - Tests: defaults for `list`, fixed-length `list`, `struct` and `map` at several depths. Per-operation `byKind` entries apply inside composites. A composite `byKind` entry and a column override each replace the whole value. Nested unsupported kinds report their paths, and top-level messages stay byte-identical. An end-to-end test runs mapper and generators on a hand-written semantic schema.
4. **DuckDB column types.**
   - Files: `libs/duckdb/src/semantic/column-type.ts`.
   - Tests: `tests/semantic-column-type.test.ts`, table-driven over every primitive name, decimals including `(38, 0)` and `(38, 38)`, nested types to depth three, `duckdb.type.opaque` with paths, and `duckdb.type.invalid`. `tests/types.typecheck.ts` checks that the table is total. Probes P33–P36 and P44.
5. **DuckDB column facts.**
   - Files: `libs/duckdb/src/semantic/columns.ts`.
   - Tests: `tests/semantic-columns.test.ts`, from SQL through `toDatabaseSchema`: nullability, default kinds, each row of both default tables with a non-fitting counterpart (nested constructors included), the policies table and `duckdb.column.conflicting-generation` on a hand-written model. Probes P37–P40.
6. **Keys, foreign keys, relations, views and the resolver.**
   - Files: `libs/duckdb/src/semantic/keys.ts` and `schema.ts`, `src/index.ts`, `tests/package.test.ts`.
   - Tests: `tests/semantic-schema.test.ts` covers keys from constraints and unique indexes, `duckdb.key.unsupported-column`, every `duckdb.foreign-key.*` code (permutation and type mismatch included), `duckdb.relation.search-path` and `duckdb.view.unsupported`. Resolution must be stable under JSON restoration of the model. Probes P41–P43.
7. **Dialect wiring.** Depends on ADR 0014 slice 4 (Decision 9).
   - Files: `libs/duckdb/src/dialect.ts`, `tests/package.test.ts`, `libs/cli/tests/codegen.test.ts`.
   - Tests: the record has `resolveSemanticSchema`. A CLI test loads `libs/duckdb/src/index.ts` by path, as the PostgreSQL test does, reaches the generators with a nested column, and fails with `duckdb.foreign-key.ineligible-target` on a permuted reference to a composite primary key. The model refuses a missing target before the resolver (UnknownTable / ReferencedColumnsNotKey), so `.missing-target` is covered by the package's semantic-schema tests on hand-built models.
8. **Demo, documentation and closure.** Depends on slices 3 and 7.
   - Files: `apps/demo/examples/codegen-duckdb/`, `apps/demo/tests/codegen-duckdb.test.ts`, `apps/demo/package.json` and `pnpm-lock.yaml` (`@uncutsql/duckdb` as a dev dependency, if ADR 0014 slice 8 has not added it), `docs/codegen.md`, `docs/roadmaps/dialects.md`.
   - Checks: the demo test, the five proofs of Decision 10 and the full `pnpm check`. The second DIA-14 checkbox is ticked here. The first also needs ADR 0014's slices.

Slices 1 to 3 do not depend on DuckDB, and slice 4 needs only slice 1. If slice 5 does not fit one session, it returns `rescope`, and the nested-constructor rows split from the scalar rows.

## Rejected alternatives

- **DuckDB-specific kinds** (`duckdb:struct`) or a dialect switch in the mapper. Invariant 9 forbids both (ADR 0013 Rejected alternatives).
- **Element nullability as a `SemanticFact`.** No dialect has an unknown or conditional element nullability, and the mapper would need error paths for a fact it can default soundly to `true`.
- **A `declared`/`possibleValues` split per element.** No dialect has advisory nested types. It would double the shape for no consumer.
- **Struct fields with a folded `key`.** Folding is a dialect rule. The vocabulary carries the name the client returns.
- **A tuple type for fixed-length lists.** It is unusable at embedding sizes, and neither client nor generator needs it.
- **A `map` contract atom rendered as `ReadonlyMap`** now. No client in the repository returns a `Map`, so the type would be false at run time. **`Record<string, V>`** is false for non-string keys and loses order.
- **UNION as a tagged-object default** (`{ tag, value }`). A tagged union is a new kind of data. It needs its own vocabulary change, which ADR 0013 Decision 9 chose not to make here.
- **Mutable arrays in Kysely** (`T[]`). Effect's schemas are readonly, and the two outputs should describe the same values.
- **Keeping contract version 1.** New atoms break exhaustive consumers silently. A version makes the break explicit, and generators can still accept version 1 inputs.
- **Moving PostgreSQL arrays now.** Their dimensions are not enforced (Decision 8), and the change belongs to the PostgreSQL resolver, not to this vocabulary.
- **Composite syntax in profile value options.** A column override that needs a composite type can name an external type. No demo or test needs more.
- **Choosing `number` or `bigint` per integer column from its bounds.** It is a mapper feature for every dialect, and it changes existing outputs. It stays a follow-up candidate.

## Consequences

- **One explicit vocabulary extension.** Core gains `list`, `struct` and `map`, the contract gains `array` and `object` at version 2, and both generators render them. A further dialect with nested types needs no mapper or generator change.
- **Existing outputs stay unchanged.** SQLite, MySQL, MariaDB and PostgreSQL produce no nested domain, and the flat path is untouched. Decision 10's proofs check this.
- **Third-party consumers** of the TypeScript contract must accept version 2 and handle `array` and `object`.
- **The DuckDB model accepts a permuted foreign-key reference** (`tables.ts:255`) that the server refuses (fact 10). The resolver reports it. Aligning `toDatabaseSchema` with the server needs an ADR 0013 revision note and is a follow-up candidate, as are model diagnostics for keys over generated or nested-type columns.
- **Representations follow `@duckdb/node-api`'s `getRowObjectsJS()`.** A client with other conversions configures `byKind` entries or column overrides. The demo's native round trip detects a change in the pinned client.
- **Follow-up candidates, outside DIA-14:**
  - PostgreSQL arrays as advisory `list` (Decision 8);
  - a tagged-union kind for DuckDB `UNION`;
  - a duration kind shared by `INTERVAL`, PostgreSQL `interval` and MySQL `TIME`;
  - an allowed-values text refinement for `ENUM`;
  - a `Map` representation choice;
  - bound-based integer representations.
