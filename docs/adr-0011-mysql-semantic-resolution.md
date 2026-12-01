# ADR 0011 — MySQL semantic resolution and the MySQL codegen demo

**Accepted (DIA-10-13, 2026-11-30).** This ADR records the design decisions that MySQL semantic resolution and code generation need before implementation starts. It is the MySQL counterpart of [ADR 0005](adr-0005-postgresql-semantic-resolution.md), as [ADR 0009](adr-0009-mysql-schema-subset.md) Consequences requires. The [multi-dialect roadmap](roadmaps/dialects.md#dia-10--mysql) tracks implementation status. The decisions are based on the source at `b674267`, on ADRs 0005, 0009 and [0010](adr-0010-mysql-migrations-and-driver.md), and on the MySQL 8.4 Reference Manual, cited by page file name as in ADR 0009. Paths are relative to the repository root.

**Amended (DIA-10-20-a, 2026-11-30).** Probe 10 showed that the pinned server stores every `AUTO_INCREMENT` column NOT NULL, which contradicted Decision 2's nullability and policy rules. Those rules, Decision 7's probes and the server facts now follow the server. See Server behavior and Consequences.

## Context

- **The semantic vocabulary** (`libs/core/src/semantic.ts`). `SemanticFact<T>` is `known`, `unknown` or `conditional` (`:10-13`). `SemanticValueDomain` is a numeric domain (`decimal`, `integer`, `real`) with optional inclusive decimal-string bounds and a precision, or one of `binary`, `boolean`, `date`, `json`, `opaque`, `text`, `time`, `timestamp` (`:16-38`). `SemanticColumnType` separates `declared`, `enforcement` (`advisory`, `enforced`, `unconstrained`) and `possibleValues` (`:40-47`). Write policies have `allowed` and `explicitNull` (`accepted`, `generates-value`, `rejected`), and insert adds `omission` (`:49-59`). A column has `computed`, `default`, `identityGeneration`, `insert`, `readNullable`, `type` and `update` (`:61-77`). Keys, foreign-key targets, relations and diagnostics follow at `:79-148`.
- **The existing resolvers.** PostgreSQL's resolver is a total table over its type names (`libs/postgresql/src/semantic/column-type.ts:70-97`) with `postgresql.type.invalid` and `postgresql.type.opaque` (`:126-159`). Its column module proves usable defaults statically: numeric fit (`libs/postgresql/src/semantic/columns.ts:96-132`), literal and function forms (`:135-211`), ordinary policies (`:262-278`) and conflicting generation (`:351-367`). Its key module derives keys from constraints and eligible unique indexes (`libs/postgresql/src/semantic/keys.ts:54-67`, `:114-118`). `resolveSemanticSchema` adds the search-path warning and unsupported views (`libs/postgresql/src/semantic/schema.ts:22-71`). SQLite's resolver marks views unsupported (`libs/sqlite/src/semantic-schema.ts:16`, `:52`) and already uses `generates-value` for explicit NULL into a rowid alias (`libs/sqlite/src/semantic-columns.ts:130`, `:145`).
- **The mapper.** In `conventional` mode it maps the `declared` domain, and otherwise, or when `declared` is null, `possibleValues` (`libs/typescript/src/value-mapping.ts:59-72`). Only `real` and `text` have a built-in representation (`:48-57`), plus `integer` and `binary` from the profile defaults (`libs/typescript/src/profile.ts:166`). Every other kind needs a `types.byKind` entry (`:41-53`) or a column override, otherwise `typescript-unsupported-domain` stops generation (`value-mapping.ts:107-112`). A non-`known` fact that a mapping reads is an error (`:36-46`). Explicit NULL `accepted` makes the write type nullable (`:165-171`). Views are omitted with a warning (`:196-209`), and `propertyName` is the unqualified relation `name` (`:200`).
- **The CLI and the generators.** `codegen` fails with `missing-semantic-resolver` when the loaded dialect lacks `resolveSemanticSchema` (`libs/cli/src/codegen.ts:114-118`), then runs `toDatabaseSchema(ast, "after")` and the resolver (`:156-159`). The first `error` diagnostic stops generation (`:64`). PostgreSQL's record narrows the member to required (`libs/postgresql/src/dialect.ts:23-39`), as SQLite's does (`libs/sqlite/src/dialect.ts:17`). The CLI's PostgreSQL codegen test loads the dialect from source because the CLI depends on no dialect (`libs/cli/tests/codegen.test.ts:499-521`).
- **The MySQL model** (ADR 0009, DIA-10-4 to DIA-10-10).
  - `dataType` is a closed union over 29 canonical names (`libs/mysql/src/codecs/type-name.ts:11-41`, `libs/mysql/src/model/data-type.ts:21-29`). Integers carry `unsigned: true` when declared, `decimal` its filled-in `precision` and `scale`, `time`/`datetime`/`timestamp` their `fsp`, and `char`/`varchar`/`binary`/`varbinary` their `length`. `enum`/`set` carry `values`, and string types an optional resolved `charset`/`collation` (`data-type.ts:48-97`). `boolean` is its own name, stored by MySQL as `tinyint(1)` (ADR 0009 Decision 4).
  - Display widths, `ZEROFILL`, `SERIAL`, `bit` and the spatial types are parse errors (`type-name.ts:153-197`), so they never reach the model.
  - An invalid type is reported by `toDatabaseSchema` and stored as `null` (`libs/mysql/src/model/tables.ts:73-76`, `:115-117`). A string column inherits its table's resolved charset, and nothing when none is known (`:116`, ADR 0009 Decision 5).
  - Column constraints are `Generated` (`expression`, `storage`), `NotNull`, `Default`, `OnUpdate` (`now`), `AutoIncrement` and `Check` (`libs/mysql/src/model/constraints.ts:39`, `:45-73`). A `Default` is `{ literal }`, `{ now: fsp }` or `{ expression }` (`:55-63`). Its literal is a `BooleanLiteral`, `NullLiteral`, signed `NumericLiteral` or `StringLiteral` (`libs/mysql/src/codecs/create-table/types.ts:20-57`).
  - Primary-key columns always carry `NotNull` in the model (`tables.ts:184-204`). `toDatabaseSchema` reports a second `AUTO_INCREMENT` and one that does not start a key (`:205-228`).
  - The primary key is a table `PrimaryKey` with `parts` of `{ column, length?, order? }` or `{ expression, order? }` (`constraints.ts:80-93`). Every other key is a `DatabaseIndex` with `where: null` (`:122-132`), and an unnamed `UNIQUE` carries its server-derived name (`libs/mysql/src/model/indexes.ts:27-44`). The implicit foreign-key index is not modeled (ADR 0009 Decision 4).
  - A `ForeignKey` has `columns`, the required `referencedColumns`, both folded, and `table`. It has `database` when qualified or when its child is in a declared database, and none for the connection's database (`constraints.ts:104-119`).
  - Identities are `{ name }` or `{ name, schema: database }`, never with a catalog (`libs/mysql/src/model/identity.ts:16-17`). A view model is `{ columns?, identity, name, query }` (`libs/mysql/src/model/views.ts:35-40`).
  - Expressions use `_tag`: literals and `TypedLiteral` (`libs/mysql/src/codecs/expression/types.ts:16-43`), `FunctionCall` with the name as spelled (`:54-63`), `KeywordFunction` with an optional `fsp` (`:65-95`), `CastExpression` and `UnaryExpression` (`:98-109`).
- **Packaging state.** ADR 0010 Decision 6 creates `libs/mysql/src/dialect.ts` in its slice 4, without `resolveSemanticSchema`. At `b674267` neither the file nor the driver exists. `apps/demo` does not depend on `@uncutsql/mysql`.
- **Boundaries.** `scripts/check-codegen-boundaries.ts:15` limits `mysql` to `codec`, `conformance` (test-only) and `core`. The mapper and generators depend on `core` and `typescript` only (`:12-13`, `:20`). A case-insensitive search for `mysql`, `mariadb`, `auto_increment`, `tinyint`, `mediumint`, `unsigned` and `utf8mb` in `libs/typescript/src`, `libs/generator-kysely/src` and `libs/generator-effect/src` finds nothing at `b674267`.

### Server behavior this ADR relies on

These facts are based on the manual. Decision 7's probes confirm them on the pinned server before the slice that depends on them lands.

- Facts hold under the asserted `sql_mode` of ADR 0009 Decision 1, which includes `STRICT_TRANS_TABLES`, `NO_ZERO_IN_DATE` and `NO_ZERO_DATE`. They also assume the 8.4 defaults `explicit_defaults_for_timestamp = ON` and `restrict_fk_on_non_standard_key = ON` (`server-system-variables.html`). Under strict mode an out-of-range or invalid value is an error, not a clipped value (`sql-mode.html`). The migration driver sets the session mode (ADR 0010 Decision 7). Applications must connect with the same mode, which `docs/codegen.md` states.
- `BOOLEAN` is `TINYINT(1)` and stores any `TINYINT` value (`numeric-type-syntax.html`).
- `TIME` ranges from `-838:59:59` to `838:59:59`, because it also represents elapsed time (`time.html`).
- `YEAR` holds 1901 to 2155 and `0000` (`year.html`).
- `TIMESTAMP` holds 1970-01-01 00:00:01 to 2038-01-19 03:14:07 UTC (`datetime.html`).
- `DECIMAL`, `FLOAT` and `DOUBLE` store no NaN or infinity.
- Omitting a `NOT NULL` column that has no `DEFAULT` fails in strict mode (`data-type-defaults.html`).
- An explicit value or NULL for a generated column fails. Only `DEFAULT` is accepted (`create-table-generated-columns.html`).
- NULL inserted into an `AUTO_INCREMENT` column generates the next value (`example-auto-increment.html`).
- An `AUTO_INCREMENT` or generated column cannot have a `DEFAULT`.
- An `AUTO_INCREMENT` column is stored NOT NULL whatever its declaration: `IS_NULLABLE` is `NO` and `SHOW CREATE TABLE` prints `NOT NULL`. Probe 10 observed this on 8.4.13.1. Updating it to NULL fails, while inserting NULL generates a value.
- A `CURRENT_TIMESTAMP` default needs the column's `fsp` (`timestamp-initialization.html`).
- The referenced columns of a foreign key must be the leading columns of a parent index, in the same order. Under `restrict_fk_on_non_standard_key` that index must be the primary key or a unique key over exactly those columns, without prefix parts (`create-table-foreign-keys.html`).

## Decision 1 — Type mapping

The mapping is a total table over `TypeNameKey` (`satisfies Record<TypeNameKey, …>`), so a type added to the closed list fails to compile until it is mapped. Unless stated otherwise, a column gets `declared: known(d)`, `enforcement: known("enforced")` and `possibleValues: known([d])`. Under strict mode a stored value always belongs to the declared type.

| `dataType` (parameters)                    | Domain                                                                                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tinyint`                                  | `integer`, `-128` to `127`, `{ digits: 8, radix: 2 }`                                                                                             |
| `tinyint` `unsigned`                       | `integer`, `0` to `255`, `{ digits: 8, radix: 2 }`                                                                                                |
| `smallint`                                 | `integer`, `-32768` to `32767`, `{ digits: 16, radix: 2 }`                                                                                        |
| `smallint` `unsigned`                      | `integer`, `0` to `65535`, `{ digits: 16, radix: 2 }`                                                                                             |
| `mediumint`                                | `integer`, `-8388608` to `8388607`, `{ digits: 24, radix: 2 }`                                                                                    |
| `mediumint` `unsigned`                     | `integer`, `0` to `16777215`, `{ digits: 24, radix: 2 }`                                                                                          |
| `int`                                      | `integer`, `-2147483648` to `2147483647`, `{ digits: 32, radix: 2 }` (as PostgreSQL's `integer`)                                                  |
| `int` `unsigned`                           | `integer`, `0` to `4294967295`, `{ digits: 32, radix: 2 }`                                                                                        |
| `bigint`                                   | `integer`, `-9223372036854775808` to `9223372036854775807`, `{ digits: 64, radix: 2 }` (as SQLite and PostgreSQL)                                 |
| `bigint` `unsigned`                        | `integer`, `0` to `18446744073709551615`, `{ digits: 64, radix: 2 }`                                                                              |
| `boolean`                                  | declared `boolean`, enforcement `advisory`, possible values the signed `tinyint` domain                                                           |
| `decimal` (`p`, `s`)                       | `decimal`, `{ digits: p, radix: 10, scale: s }`, bounds `∓(10^(p−s) − 10^−s)` as exact decimal strings, for example `-999.99`/`999.99` for (5, 2) |
| `float`                                    | `real`, `{ digits: 24, radix: 2 }`                                                                                                                |
| `double`                                   | `real`, `{ digits: 53, radix: 2 }`                                                                                                                |
| `year`                                     | `integer`, `0` to `2155`, no precision                                                                                                            |
| `date`                                     | `date`                                                                                                                                            |
| `datetime`, `timestamp` (any `fsp`)        | `timestamp`                                                                                                                                       |
| `time` (any `fsp`)                         | `opaque`, with `mysql.type.opaque`                                                                                                                |
| `char`, `varchar`, the four text types     | `text`                                                                                                                                            |
| `enum`, `set`                              | `text`                                                                                                                                            |
| `binary`, `varbinary`, the four blob types | `binary`                                                                                                                                          |
| `json`                                     | `json`                                                                                                                                            |

Notes on the choices:

- **Unsigned ranges need no new vocabulary.** Bounds are exact decimal strings, so `bigint unsigned` states its maximum, 2^64 − 1, exactly. Mapping it beyond the safe integer range is a representation choice that the mapper already makes for SQLite's and PostgreSQL's 64-bit integers: `runtime: "bigint"` or a column override. The resolver emits no diagnostic, as those resolvers do not. `docs/codegen.md` states that `mysql2` returns `BIGINT` as an imprecise number unless `supportBigNumbers` is set.
- **`boolean` is advisory.** MySQL stores 5 in a `BOOLEAN` column, so the column's possible values are `tinyint`'s. The vocabulary already separates the declared expectation from enforcement (`semantic.ts:40-47`), as SQLite's affinity does. `conventional` mapping therefore uses the `boolean` kind, and `conservative` mapping uses `integer` (`value-mapping.ts:59-72`). A `boolean` kind with `enforced` would be false. Plain `integer` would discard the declared intent that the profile can map.
- **`decimal` has bounds.** MySQL decimals store no NaN or infinity, and strict mode rejects values that round out of range. So the finite range of `(p, s)` is exact, unlike PostgreSQL's `numeric` (ADR 0005 Decision 1). `float` and `double` keep precision only, like PostgreSQL and SQLite reals. Their extreme values have no short exact decimal form, and no consumer reads real bounds.
- **`year` is an integer.** `mysql2` returns it as a number. The domain's bounds are `0` to `2155`, because `0000` is a valid value and inclusive bounds may cover the gap between 1 and 1900. There is no year kind, and none is needed.
- **`time` is `opaque`.** A `TIME` value may be negative or exceed 24 hours, so it is a duration as often as a time of day. ADR 0005 mapped PostgreSQL's `interval` to `opaque` because the vocabulary has no duration kind, and the same reason applies. The resolver emits one **warning** per column: `mysql.type.opaque`, "Column type TIME(3) has no semantic domain: MySQL TIME values range from -838:59:59 to 838:59:59. Configure a qualified column type override in the mapper profile." It is a warning because an override makes the column mappable. Without one, the mapper's `typescript-unsupported-domain` stops generation.
- **`datetime` and `timestamp` are both `timestamp`**, and `fsp` is dropped. ADR 0005 dropped time zones and temporal precisions for the same reason: no consumer distinguishes them, and the mapper maps by kind. Zero dates are outside the domain because the asserted `sql_mode` rejects them. A session without `NO_ZERO_DATE` could store them, which is the sql-mode assumption of Context.
- **Text.** Lengths, charsets, collations and `CHAR` padding are refinements of `text`, as in ADR 0005.
- **`enum` and `set` are `text`.** `mysql2` returns both as strings, and a `set` value is a comma-separated string of members. The members are a refinement of text. The TypeScript contract already has literal atoms (`libs/typescript/src/schema.ts:29`), and they would be the consumer of a general "allowed values" text refinement. That refinement changes the mapper's decoder and value mapping, though, and invariant 9 asks DIA-10 to add a dialect without changing them. It is therefore a follow-up candidate (Consequences), not part of this ADR.
- **`binary`.** All binary and blob types map to `binary`. `mysql2` returns a `Buffer`, a `Uint8Array` subclass, which matches the mapper's default `binary` representation.
- **Out of the subset.** `bit`, the spatial types and `SERIAL` are parse errors (`type-name.ts:153-181`), so the resolver needs no mapping for them. Adding one to `typeNames` fails the table's `satisfies` until it is mapped.
- **Invalid types.** A `dataType` that `fromDataType` refuses, or that does not survive `toDataType(fromDataType(value))`, and `null` from a JSON-restored model, give `declared`, `enforcement` and `possibleValues` all `unknown`. They also give an **error** `mysql.type.invalid` with the column subject, as `postgresql.type.invalid` does. The CLI path never reaches it, because `toDatabaseSchema` fails first.

The resolver is a pure function of the model. It never re-parses SQL text, and it reads type names only from `dataType`.

## Decision 2 — Column facts

ADR 0005 Decision 2 holds, as amended by DIA-06-7, with MySQL's attributes. The governing rule is the **insert-time rule**: a default is usable only when the resolver proves, from the model alone, that omitting the column at insert stores a permitted non-NULL value. The resolver never assumes that the server validated the default when it created the table. MySQL rejects many invalid literal defaults at `CREATE TABLE`, but the resolver runs on documents that were never executed, and expression defaults are evaluated at each insert. A default the resolver cannot prove is not usable, which is always sound.

For each column:

1. **Nullability.** `readNullable` is `known(false)` when the column has a `NotNull` or an `AutoIncrement` constraint, and `known(true)` otherwise. Primary-key columns already carry `NotNull` in the model (`tables.ts:184-204`), so no key lookup is needed. `UNIQUE` does not imply NOT NULL. `AUTO_INCREMENT` does, because the server stores the column NOT NULL (probe 10). Generated columns follow the same rule. A `TIMESTAMP` column is nullable unless declared `NOT NULL`, because `explicit_defaults_for_timestamp` is `ON`.
2. **Default kind.** `none` without a `Default`. `null` for `{ literal: NullLiteral }` or `{ expression }` whose expression is a `NullLiteral`. Otherwise `expression`, including `{ now }`. A `Default` with none of `literal`, `now` or `expression` as a valid value gives `unknown`. An `AUTO_INCREMENT` or generated column has default `none`.
3. **Usable defaults.** A non-NULL default is usable when one of these holds:
   - **Literal fit.** `{ literal }` or `{ expression }` is a literal that fits the column under the table below. A numeral is a `NumericLiteral`, a `UnaryExpression` `-`/`+` over one in an expression default, or, for numeric columns, a `StringLiteral` whose text is `-?\d+(\.\d+)?`. That last form covers `DEFAULT '0'`, which `SHOW CREATE TABLE` prints for numeric defaults. `TRUE` and `FALSE` are the numerals 1 and 0 for numeric columns.

     | Column                                                     | Usable literal                                                                                                                                                                                                                                               |
     | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
     | integer types, `boolean`                                   | an integral numeral within the column's possible `integer` bounds (unsigned and `boolean` included), as PostgreSQL's integer fit (`columns.ts:102-112`)                                                                                                      |
     | `decimal`                                                  | a numeral that fits `(p, s)` after rounding (PostgreSQL's decimal fit, `columns.ts:113-123`)                                                                                                                                                                 |
     | `float`, `double`                                          | a numeral that is 0 or within the normal finite range (`columns.ts:124-128`)                                                                                                                                                                                 |
     | `year`                                                     | an integral numeral from 1901 to 2155                                                                                                                                                                                                                        |
     | `char`, `varchar`                                          | a `StringLiteral` of at most `length` code points whose every code point the column's charset represents: any for `utf8mb4`, U+0000–U+FFFF for `utf8mb3`, and U+0000–U+007F for `latin1`, `ascii` or an unknown (inherited from the target database) charset |
     | text types (expression defaults only)                      | a `StringLiteral` under the same charset rule whose UTF-8 length is at most 255 (`tinytext`), 65,535 (`text`), 16,777,215 (`mediumtext`) or 4,294,967,295 (`longtext`) bytes. UTF-8 bytes bound the stored size in every subset charset                      |
     | `binary`, `varbinary`, blob types (blobs: expression only) | an ASCII `StringLiteral` of at most `length` (or the blob type's capacity) bytes                                                                                                                                                                             |
     | `enum`                                                     | a `StringLiteral` equal, code point for code point, to one of `values`                                                                                                                                                                                       |
     | `set`                                                      | a `StringLiteral` that is empty or whose comma-separated items each equal one of `values`                                                                                                                                                                    |
     | `date`                                                     | a `StringLiteral` `YYYY-MM-DD` that is a valid calendar date from 1000-01-01 to 9999-12-31                                                                                                                                                                   |
     | `datetime`                                                 | a `StringLiteral` `YYYY-MM-DD hh:mm:ss[.f…]` with a valid date as above, a time from 00:00:00 to 23:59:59, and at most `fsp` fraction digits, so no rounding occurs                                                                                          |
     | `timestamp`                                                | as `datetime`, restricted to 1970-01-02 00:00:00 to 2038-01-18 23:59:59, which stays in range under every session time zone                                                                                                                                  |
     | `time`                                                     | a `StringLiteral` `[-]h:mm:ss[.f…]` with 1 to 3 hour digits, an absolute value at most 838:59:59 and at most `fsp` fraction digits                                                                                                                           |
     | `json`                                                     | no literal                                                                                                                                                                                                                                                   |

     MySQL compares `enum` and `set` members under the column collation and accepts member indexes. The rule only accepts exact members, so a case variant or an index is not usable. That is sound.

   - **`{ now: fsp }`** on a `datetime` or `timestamp` column whose `fsp` equals the default's. MySQL rejects other columns and other precisions. The `timestamp` range ends in 2038, which the codegen documentation states.
   - **An expression default from a closed list**, unqualified and without arguments, with the function name compared case-insensitively. MySQL function names are case-insensitive, and the AST keeps the spelling (`expression/types.ts:61-62`).

     | Column                               | `KeywordFunction`                                                               | `FunctionCall`              |
     | ------------------------------------ | ------------------------------------------------------------------------------- | --------------------------- |
     | `date`                               | `CURRENT_DATE`, `UTC_DATE`                                                      | `curdate`                   |
     | `datetime`, `timestamp`              | `CURRENT_TIMESTAMP`, `LOCALTIMESTAMP`, `LOCALTIME`, `UTC_TIMESTAMP` (any `fsp`) | `now`, `sysdate`            |
     | `time`                               | `CURRENT_TIME`, `UTC_TIME` (any `fsp`)                                          | `curtime`                   |
     | `char`, `varchar` with `length` ≥ 36 | none                                                                            | `uuid`                      |
     | `json`                               | none                                                                            | `json_array`, `json_object` |

     These never return NULL, and their results belong to the column type. An expression default's fractional seconds are rounded to the column's `fsp`, which keeps a valid value. The lists are closed constants in the column module, as PostgreSQL's are (`columns.ts:25-40`).

   Any other expression, including a `CastExpression` and a `TypedLiteral`, is not usable.

4. **Write policies.**

   | Column                                        | `identityGeneration` | insert `allowed` / `omission` / `explicitNull`               | update `allowed` / `explicitNull` |
   | --------------------------------------------- | -------------------- | ------------------------------------------------------------ | --------------------------------- |
   | `AUTO_INCREMENT`                              | `by-default`         | `true` / `allowed` / `generates-value`                       | `true` / `rejected`               |
   | `GENERATED ALWAYS AS (…) VIRTUAL` or `STORED` | `none`               | `false` / `allowed` / `rejected`                             | `false` / `rejected`              |
   | any other column                              | `none`               | `true` / see below / `rejected` if NOT NULL, else `accepted` | `true` / same as insert           |
   - **`AUTO_INCREMENT` is `by-default`.** An explicit value is stored, and omission or NULL generates the next value. The column is always NOT NULL, so an update to NULL is rejected. `generates-value` is the vocabulary's existing term for that, which SQLite already emits (`semantic-columns.ts:130`). The mapper writes the non-null type for it. An explicit `0` also generates a value unless `NO_AUTO_VALUE_ON_ZERO` is set, which the vocabulary cannot express and does not need to: `0` is still a valid written value.
   - **Generated columns.** An insert accepts only the `DEFAULT` keyword, and the contract describes ordinary values, so writes are not allowed.
   - **`ON UPDATE now`** changes no policy. It refreshes the column when an update leaves it unset, and an explicit value still wins. The vocabulary has no "refreshed on update" fact, and the mapper needs none, since the column stays writable and keeps its insert omission rule. A follow-up can add such a fact when a consumer needs it.
   - **Omission for other columns** is ADR 0005's: `allowed` when the column is nullable, whatever its default; for a NOT NULL column, `allowed` with a usable default, `required` with default `none` or `null`, and `conditional("Omission depends on the default expression evaluating to a permitted non-NULL value.")` with any other default. An `unknown` default gives `unknown` omission.

5. **Computed.** `known(null)` without `Generated`, otherwise `known({ storage })` with `known("stored")` for `STORED`, `known("virtual")` for `VIRTUAL` and `unknown` for anything else.
6. **Inconsistent declarations.** A column that combines two of `AutoIncrement`, `Generated` and `Default` gets `unknown` for `computed`, `default`, `identityGeneration` and its write policies. MySQL rejects every such pair, but a JSON-restored model can hold one. It also gets an **error** `mysql.column.conflicting-generation`, worded as PostgreSQL's. `Check` constraints stay unmodeled, as in the other dialects.

## Decision 3 — Keys and foreign keys across databases

**Identities.** Relation identities are the model's own: `{ name }` for the connection's database and `{ name, schema }` for a declared database (`identity.ts:16-17`). The resolver never defaults or rewrites them. It never folds a name either, since the model has already folded column keys, `referencedColumns` included (`constraints.ts:112-114`). Table names compare exactly, because `toDatabaseSchema` already reports case-only mismatches (ADR 0009 Decision 3).

**Keys,** in model order:

- `primary` for the table `PrimaryKey`, with the `column` of each part.
- `unique` for each `DatabaseIndex` with `unique: true` whose every term is a `{ column, length?, order? }` part.

A prefix part still gives a key on its full column, because unique prefixes imply unique values. `DESC` does not affect uniqueness. A functional part (`{ expression }`) gives no key, nor does a non-unique index. A key that names an undeclared column is dropped, as in SQLite and PostgreSQL. Nullable unique keys are keys, as in the other resolvers.

**Foreign keys.** Each `ForeignKey` resolves against the target identity `{ name: table }`, plus `schema: database` when the model has `database`. A target in another declared database therefore resolves like any other, and the resolved target carries its `schema`. MySQL always lists referenced columns (ADR 0009 Decision 4), so there is no implicit primary-key target. The rules follow MySQL 8.4 under `restrict_fk_on_non_standard_key`:

- The referenced columns, **in order**, must equal the columns of the parent's primary key or of a unique key from an index without prefix parts. A permuted list, a non-unique index, a prefix index or a functional index is not eligible. `target.columns` is the declared list, paired by position with the local columns.
- The arity must match, and each local column must be declared exactly once.

Problems give an `unresolved` target with the intended identity and an **error**. The codes are `mysql.foreign-key.invalid-declaration`, `.missing-target`, `.ineligible-target` (also used when the target is a view), `.arity-mismatch` and `.ambiguous-target` (two relations with one identity, possible only in a hand-written model). Messages and subjects follow PostgreSQL's (ADR 0005 Decision 3), with the target printed in backticks as `` `db`.`table` `` or `` `table` ``.

**The implicit foreign-key index is a model fact only.** InnoDB's implicit index (ADR 0010 fact 5) is not in the model (ADR 0009 Decision 4), is never unique, and so would give no key even if it were. The resolver derives nothing from it and from the optional `index` name of a `ForeignKey`. Referential actions do not affect column facts either, as in PostgreSQL.

**Relations outside the connection's database.** As in ADR 0005, the mapper keys relations by their unqualified `name` (`value-mapping.ts:200`). MySQL resolves an unqualified name in the connection's default database. The resolver therefore emits one **warning** per resolved relation that has a `schema`: `mysql.relation.default-database`, "Generated code addresses `billing`.`invoices` by its unqualified name `invoices`, which MySQL resolves in the connection's default database. Connect with `billing` as the default database, or keep relations used by generated code unqualified." Unqualified relations get no warning. Two relations with one name in different databases still collide in the generators (`kysely-duplicate-table-key`, `effect-duplicate-table`), as in PostgreSQL. Qualified query-builder keys remain the general follow-up of ADR 0005.

## Decision 4 — Views are `unsupported`

Every view becomes `{ identity, kind: "view", name, status: "unsupported", columnNames? }`, with `columnNames` from the model's `columns` when present. It also gets a **warning** `mysql.view.unsupported`, "View `` `order_totals` `` will be omitted by consumers that require resolved relations. Use a table declaration for resolved column facts." This mirrors SQLite and PostgreSQL (`libs/sqlite/src/semantic-schema.ts:52`, `libs/postgresql/src/semantic/schema.ts:55-69`). ADR 0005 Decision 4's reasons hold unchanged. View columns would need result-type inference over the expression and query subset, and the mapper omits even resolved views (`value-mapping.ts:196-209`).

## Decision 5 — Packaging and how the CLI reaches the resolver

**Files.** The resolver lives in `libs/mysql/src/semantic/`, with PostgreSQL's layout:

- `column-type.ts`: Decision 1's table and `resolveColumnType(dataType)`;
- `columns.ts`: `resolveTableColumns(table, keys)`, Decision 2;
- `keys.ts`: `resolveTableKeys(schema)`, Decision 3;
- `schema.ts`: `resolveSemanticSchema(schema: DatabaseSchema): Effect.Effect<SemanticSchemaResolution>`, with views and the per-relation warning.

It imports `@uncutsql/core` types, `effect` and the package's own `model/` modules (with the AST types they expose), which keeps it inside `mysql: ["codec", "conformance", "core"]`. `src/index.ts` exports `resolveSemanticSchema` from `.`. No entry point is added.

**The `dialect` record.** The CLI reaches a resolver only through the loaded record (`codegen.ts:114-118`). ADR 0010 Decision 6 creates `libs/mysql/src/dialect.ts` in its slice 4, once lowering is complete, and leaves `resolveSemanticSchema` to this ADR. So:

- slices 1 to 3 of Decision 8 need only the model of DIA-10-8 to DIA-10-10 and can land before any ADR 0010 slice;
- slice 4 adds the member `resolveSemanticSchema` to the exported `dialect` and narrows its type to required, as PostgreSQL's record does (`libs/postgresql/src/dialect.ts:23-27`). It **depends on ADR 0010 slice 4.** If that slice has not landed, slice 4 returns `rescope` without creating `dialect.ts`, because a loadable record that cannot lower is forbidden (invariant 10, ADR 0009 Rejected alternatives);
- slice 5, the demo, depends on slice 4. The CLI still depends on no dialect: the demo config names `@uncutsql/mysql`, and the CLI loads it like any plugin.

## Decision 6 — The MySQL codegen demo

**Location.** `apps/demo/examples/codegen-mysql/` mirrors the PostgreSQL example, which stays unchanged:

```text
apps/demo/examples/codegen-mysql/
  uncutsql.config.json      # dialect "@uncutsql/mysql", one "application" mapper, generators "db" (Kysely) and "effect"
  schema/accounts.uncut.sql
  schema/orders.uncut.sql
  generated/database.ts     # checked-in Kysely output
  generated/models.ts       # checked-in Effect SQL output
  queries.ts                # type-only Kysely usage, compiled by the test
  effect-sql.ts             # Effect SQL model usage, compiled by the test
```

**Schema.** Every relation is unqualified, so it lives in the connection's database and the generated keys are correct at run time (Decision 3):

```sql
CREATE TABLE accounts (
  id int UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  public_id char(36) NOT NULL DEFAULT (uuid()) UNIQUE,
  email varchar(320) NOT NULL UNIQUE,
  display_name varchar(320) GENERATED ALWAYS AS (lower(email)) STORED,
  active boolean NOT NULL DEFAULT TRUE,
  plan enum('free', 'pro') NOT NULL DEFAULT 'free',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE orders (
  id int UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id int UNSIGNED NOT NULL,
  reviewer_id int UNSIGNED,
  total decimal(12, 2) NOT NULL,
  placed_on date NOT NULL DEFAULT (CURRENT_DATE),
  note text,
  PRIMARY KEY (id),
  CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES accounts (id),
  FOREIGN KEY (reviewer_id) REFERENCES accounts (id)
);

CREATE VIEW order_totals AS SELECT customer_id, total FROM orders;
```

The schema exercises `AUTO_INCREMENT` with `generates-value`, an unsigned key, a stored generated column, and the literal, `now`, expression-function and `enum` defaults. It also covers `ON UPDATE` without a policy change, the advisory `boolean`, a named and an unnamed foreign key, a nullable foreign key and an unsupported view. `bigint`, `time`, `json`, `set` and cross-database relations stay out of the demo, because their representations need overrides or they produce warnings. The resolver tests cover them.

**Profile.** The mapper options add configuration only. They map `types.byKind` `boolean` → `"number"`, `date` and `timestamp` → `"Date"`, and `decimal` → `"string"`. These are `mysql2`'s default representations: `TINYINT(1)` is read as a number, and `DECIMAL` as a string. A driver configured to cast `TINYINT(1)` would use `"boolean"`, which the documentation states.

**Expected outputs.** `generated/database.ts` is equivalent to:

```ts
export interface AccountsTable {
  active: Generated<number>;
  created_at: Generated<Date>;
  display_name: GeneratedAlways<string | null>;
  email: string;
  id: Generated<AccountsId>;
  plan: Generated<string>;
  public_id: Generated<string>;
  updated_at: Generated<Date>;
}

export interface OrdersTable {
  customer_id: AccountsId;
  id: Generated<OrdersId>;
  note: Generated<string | null>;
  placed_on: Generated<Date>;
  reviewer_id: Generated<AccountsId | null>;
  total: string;
}

export interface DB {
  accounts: AccountsTable;
  orders: OrdersTable;
}
```

`AccountsId` and `OrdersId` are `Brand<number, …>` whose canonical ids come from the unqualified identities `{ name }`. `generated/models.ts` has `Accounts` and `Orders` `Model.Class`es:

- `display_name` uses `Schema.optionalKey(Schema.Never)` for insert and update;
- both `id`s are `Schema.optionalKey` of their brand on insert;
- `created_at`, `updated_at` and `placed_on` use `Schema.Date`;
- `active` uses `Schema.Number`, and `total` uses `Schema.String`.

The exact bytes are whatever the unchanged generators emit. The demo slice checks them in after review against this outline, and `codegen --check` keeps them current. `order_totals` is reported as omitted.

**Test.** `apps/demo/tests/codegen-mysql.test.ts` follows `apps/demo/tests/codegen-postgresql.test.ts`:

- copy the example and run `codegen --check`, which exits 0;
- regenerate, and assert the `mysql.view.unsupported` warning for `` `order_totals` `` and byte equality with the checked-in files;
- compile `queries.ts` and `effect-sql.ts` with `tsc --strict`.

The demo needs no server. Decision 7's probes prove the facts the outputs rest on.

**Documentation.** `docs/codegen.md` gains a `## MySQL` section after `## PostgreSQL`, of the same length. It covers:

- the profile entries above, and `"boolean"` for drivers that cast `TINYINT(1)`;
- the asserted `sql_mode` and `explicit_defaults_for_timestamp` that the facts assume;
- `bigint` and `bigint unsigned` with `mysql2` (`supportBigNumbers`, or `runtime: "bigint"`, or a column override);
- column overrides for `time` and `json`;
- the `mysql.relation.default-database` warning;
- the `TIMESTAMP` 2038 limit on `now` defaults;
- a link to the example.

**Proofs of invariant 9.** The demo slice records:

1. `git diff --stat <DIA-10-13 commit>..HEAD -- libs/core/src/semantic.ts libs/typescript libs/generator-kysely libs/generator-effect` is empty.
2. `node scripts/check-codegen-boundaries.ts` passes (part of `pnpm check:lint`). The `mysql` entry is unchanged, and the mapper and generators keep their dependencies.
3. The Context term search, case-insensitive, still finds no `mysql`, `mariadb`, `auto_increment`, `tinyint`, `mediumint`, `unsigned` or `utf8mb` in `libs/typescript/src`, `libs/generator-kysely/src` or `libs/generator-effect/src`.
4. The SQLite and PostgreSQL demo outputs are byte-identical: `git diff --stat <DIA-10-13 commit>..HEAD -- apps/demo/examples/codegen/generated apps/demo/examples/codegen-postgresql/generated` is empty, and both demo tests pass with `codegen --check`. The mapper and generator suites pass unchanged.

## Decision 7 — Native probes

The probes run through the `libs/mysql` native harness (ADR 0009 Decision 7): `tests/native.test.ts`, one server per process, a fresh database per check, with the cases in a new `tests/native/semantic.ts`. Values are read back as `CAST(… AS CHAR)` so that the client's number conversion cannot hide a value. Each probe pins one claim of Decisions 1 to 3:

1. **Settings.** `@@sql_mode`, `@@explicit_defaults_for_timestamp` and `@@restrict_fk_on_non_standard_key` have the asserted values.
2. **Integer bounds.** For each integer type, signed and unsigned, the minimum and maximum insert and read back exactly (2^64 − 1 for `bigint unsigned`), and one beyond each bound fails.
3. **`boolean`.** `COLUMN_TYPE` is `tinyint(1)`. Inserting 5, −128 and 127 succeeds and reads back, and 128 fails.
4. **`decimal`.** For `decimal(5, 2)`, `999.99` and `-999.99` succeed, while `1000` and `999.995` fail. `float` and `double` refuse a value beyond their range.
5. **Temporal domains.** `TIME` accepts `838:59:59` and `-01:00:00`. `YEAR` accepts 0, 1901 and 2155 and refuses 1900. `'0000-00-00'` fails for `date`, `datetime` and `timestamp`.
6. **Usable literals.** For each row of Decision 2's literal table, a fitting literal, the column omitted on insert, stores that value. A non-fitting counterpart fails, at `CREATE TABLE` or at insert; the probe records which, and the rule does not depend on it. The counterparts are `tinyint DEFAULT 300`, `varchar(3) DEFAULT 'abcd'`, `enum('a') DEFAULT 'b'`, a non-ASCII default on an `ascii` column and an invalid date. `int DEFAULT '0'` is usable.
7. **`now` and expression defaults.** `datetime(3) DEFAULT CURRENT_TIMESTAMP` (precision mismatch) fails. Omission stores a value for each function of Decision 2's expression list on its column type.
8. **Omission without a default.** On a NOT NULL column it fails. On a nullable column it stores NULL, and on a `TIMESTAMP` column without `NOT NULL` too.
9. **`AUTO_INCREMENT`.** Omission and explicit NULL generate values, on a NOT NULL primary key and on a `UNIQUE` column declared without NOT NULL. The probe also checks that `IS_NULLABLE` is `NO` for the latter. An explicit value is stored, and an update to a value succeeds.
10. **`AUTO_INCREMENT` updates to NULL.** An update to NULL fails on both columns.
11. **Generated columns.** For `VIRTUAL` and `STORED`, an explicit value and an explicit NULL fail on insert, and an update fails.
12. **`ON UPDATE`.** An update that sets the column explicitly stores that value, and one that does not refreshes it.
13. **Conflicting declarations.** `AUTO_INCREMENT` with `DEFAULT`, and a generated column with `DEFAULT`, fail at `CREATE TABLE`, through the harness client with raw SQL, since the parser may reject them first.
14. **Foreign-key eligibility.** A permuted reference to a composite primary key, a reference to a non-unique index, to a prefix unique index and to a view each fail. References to a unique key, and across two databases, succeed.

If a probe contradicts a claim, the slice that owns it returns `rescope` with the observation. Changing a mapping or rule then needs an amendment to this ADR.

## Decision 8 — Implementation slices

Each slice fits one session and ends with `pnpm check` green. It updates the DIA-10 progress in `docs/roadmaps/dialects.md`, the checklist in `libs/mysql/README.md`, and a subsection of a new "DIA-10: MySQL semantic resolution" section in `docs/dialects-poc.md`, with the `libs/mysql` type-check instantiation count. Paths are relative to `libs/mysql` unless stated otherwise. No slice changes `libs/core`, `libs/typescript`, the generators, `libs/sqlite` or `libs/postgresql`.

1. **Column types.**
   - Files: `src/semantic/column-type.ts`.
   - Tests: `tests/semantic-column-type.test.ts`, table-driven over every `TypeNameKey` with and without `unsigned`, decimal bounds for several `(p, s)` including `(65, 30)`, every `fsp`, `time` with `mysql.type.opaque`, and invalid or `null` values with `mysql.type.invalid`. `tests/types.typecheck.ts` checks that the table is total over `TypeNameKey`. Native probes 1 to 5 go in `tests/native.test.ts` and `tests/native/semantic.ts`.
   - Docs: README checklist, `docs/dialects-poc.md`.
2. **Column facts.**
   - Files: `src/semantic/columns.ts`.
   - Tests: `tests/semantic-columns.test.ts`, built from SQL through `toDatabaseSchema`. It covers nullability (NOT NULL, primary key, `AUTO_INCREMENT` without NOT NULL, which resolves `readNullable` to `known(false)`, `TIMESTAMP`), every default kind, each row of both usable-default tables with a non-fitting counterpart (including `'0'` numerals, charset limits, `enum`/`set` case variants and `fsp` mismatch), the policies table, `ON UPDATE`, and `mysql.column.conflicting-generation` on a hand-written model. Native probes 6 to 13.
   - Docs: README, `docs/dialects-poc.md`.
3. **Keys, foreign keys, views and the resolver.**
   - Files: `src/semantic/keys.ts`, `src/semantic/schema.ts`, `src/index.ts`.
   - Tests: `tests/semantic-schema.test.ts`. Keys come from the primary key, from unique indexes with prefix and `DESC` parts, and not from functional or non-unique indexes. Foreign keys cover the same-order rule against permuted lists, prefix and non-unique targets as ineligible, views as targets, cross-database targets with their resolved `schema`, the connection's database, and every `mysql.foreign-key.*` code. The test also covers `mysql.relation.default-database` for a qualified relation and its absence for unqualified ones, and `mysql.view.unsupported` with `columnNames`. Resolution of every valid fixture is stable under JSON restoration of the model. `tests/package.test.ts` asserts the `resolveSemanticSchema` export. Native probe 14.
   - Docs: README, `docs/dialects-poc.md`.
4. **Dialect wiring.** Depends on ADR 0010 slice 4 (Decision 5).
   - Files: `src/dialect.ts` (add the member and narrow its type), `tests/package.test.ts`, and `libs/cli/tests/codegen.test.ts`.
   - Tests: the record has `resolveSemanticSchema`. A CLI test loads `libs/mysql/src/index.ts` by path, as the PostgreSQL test does (`libs/cli/tests/codegen.test.ts:499-521`), reaches the mapper, and fails with `mysql.foreign-key.missing-target` on a missing target.
   - Docs: README, `docs/dialects-poc.md`.
5. **Demo, documentation and closure.** Depends on slice 4.
   - Files: `apps/demo/examples/codegen-mysql/` (Decision 6); `apps/demo/package.json` (`@uncutsql/mysql` as a dev dependency, if ADR 0010 slice 9 has not added it) and `pnpm-lock.yaml`; `apps/demo/tests/codegen-mysql.test.ts`; `docs/codegen.md` (the MySQL section); `docs/roadmaps/dialects.md`.
   - Checks: the demo test, the four proofs of Decision 6, and the full `pnpm check`. The first DIA-10 checkbox is ticked only if ADR 0010's slices are also done.

If slice 2 does not fit, it returns `rescope`, and the usable-default tables split from the nullability, policies and conflicts.

## Rejected alternatives

- **`boolean` as an enforced `boolean` domain.** MySQL stores any `TINYINT` in it, so the fact would be false. **`boolean` as plain `integer`** loses the declared intent that `conventional` profiles map.
- **`time` as the `time` kind.** It would claim a time of day for values that can be negative or exceed 24 hours. A consumer that maps `time` to a time-of-day type would then fail at run time.
- **New `enum`, `unsigned`, `year` or duration kinds now.** Unsigned ranges and years fit integer bounds. An allowed-values refinement would change the mapper's decoder, profile and value mapping. That is invariant 9's "explicit extension", and it needs its own task and ADR. No generated type in this milestone requires it.
- **A `bigint unsigned` warning.** The SQLite and PostgreSQL 64-bit domains already exceed the safe integer range without one. The representation is the profile's choice, and the documentation covers it.
- **Trusting `CREATE TABLE` validation for literal defaults.** The resolver runs on unexecuted documents, and DIA-06-7 showed that such assumptions need proof. The static rule is sound whether MySQL validates at creation or at insert.
- **Accepting permuted or non-unique foreign-key targets,** which InnoDB historically allowed. 8.4 refuses them by default, and generation would succeed for a schema that cannot migrate.
- **Keys from the implicit foreign-key index.** It is non-unique and not in the model.
- **Marking qualified relations `unsupported`.** That discards true facts and cross-database brands, as ADR 0005 argued for namespaces.
- **A MySQL profile preset or a dialect switch in the mapper.** It is forbidden by invariant 9. The demo states its representations in configuration.
- **A `dialect` record in a resolver slice before ADR 0010 slice 4.** It would be loadable but unable to lower (invariant 10).

## Consequences

- **No change to core, the mapper or the generators.** MySQL satisfies the existing vocabulary: unsigned ranges and decimal bounds as exact strings, `boolean` as `advisory`, `AUTO_INCREMENT` as `by-default` with `generates-value`, and `time` as `opaque`. The semantic vocabulary does not change.
- **`AUTO_INCREMENT` without NOT NULL.** `toDatabaseSchema` still adds no `NotNull` to such a column, so the model differs from the catalog there. The resolver derives the fact instead. Changing the model, the canonical form or the migrations is outside ADR 0011 and needs an amendment to ADR 0009 or 0010.
- **Facts assume the asserted server settings.** An application session with another `sql_mode` can store values the facts exclude, such as zero dates or clipped numbers. The codegen documentation states the assumption.
- **Follow-up candidates, outside DIA-10:**
  - an allowed-values text refinement for `enum`/`set`, whose consumer is the mapper's literal atoms;
  - a duration kind shared by MySQL `TIME` and PostgreSQL `interval`;
  - an "on update" column fact, when a consumer needs it;
  - ADR 0005's qualified query-builder keys, which would also remove `mysql.relation.default-database`.
- **DIA-08.** The numeric fit, the policies table and the resolver layout now exist in two dialects, with different literal and function rules. They are candidates to compare for extraction. Nothing is shared by this ADR.
- **DIA-11 (MariaDB).** The resolver names no server flavor. MariaDB's `BOOLEAN`, `TIME`, `JSON` (an alias of `LONGTEXT`) and sequence behavior are for its own ADR to compare.
