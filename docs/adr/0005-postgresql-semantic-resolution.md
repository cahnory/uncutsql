# ADR 0005 — PostgreSQL semantic resolution and the PostgreSQL codegen demo

**Accepted (DIA-06-1, 2026-11-30).** This ADR records the design decisions that DIA-06 needs before implementation starts. The [multi-dialect roadmap](../roadmaps/dialects.md#dia-06--postgresql-semantic-resolution-and-code-generation) tracks implementation status. The decisions are based on the source at `03a5404`, [ADR 0001](0001-schema-code-generation.md), [ADR 0003](0003-postgresql-schema-subset.md), [ADR 0004](0004-postgresql-migrations-and-driver.md) and the [integration-boundary audit](../dialects-audit.md#4-the-semantic-contract-consumed-by-codegen). Paths are relative to the repository root. PostgreSQL behavior refers to the PostgreSQL 18 documentation ("Data Types", `CREATE TABLE` on `DEFAULT`, `GENERATED … AS IDENTITY` and generated columns, "Constraints — Foreign Keys") and to the pinned 18.7 server.

## Context

- **The semantic vocabulary.** `SemanticFact<T>` is `known`, `unknown` or `conditional` with a reason (`libs/core/src/semantic.ts:10-13`). `SemanticValueDomain` is a numeric domain (`decimal`, `integer`, `real`) with optional inclusive decimal-string bounds and a precision of radix 2 or 10 with an optional scale, or one of `binary`, `boolean`, `date`, `json`, `opaque`, `text`, `time`, `timestamp` (`:16-38`). `SemanticColumnType` has `declared`, `enforcement` and `possibleValues` (`:40-47`). A column has `computed` with its storage, `default`, `identityGeneration` (`always`, `by-default`, `none`), `insert` (`allowed`, `explicitNull`, `omission`), `update` and `readNullable` (`:49-77`). Keys are `primary` or `unique` (`:79-83`). A foreign-key target is `resolved` with a `TableIdentity` and column keys, or `unresolved` with the intended identity (`:85-104`). A relation is `resolved` with columns and keys, or `unresolved`/`unsupported` with optional column names (`:113-124`). Diagnostic codes belong to their producer (`:135-142`), and a resolution is `{ diagnostics, schema }` (`:145-148`).
- **The SQLite resolver.** `resolveSemanticSchema` (`libs/sqlite/src/semantic-schema.ts:16-66`) composes key resolution and column resolution per table (`:20-25`), emits `sqlite.strict.invalid-type` (`:26-38`) and marks every view `unsupported` with a `sqlite.view.unsupported` warning (`:50-64`). `resolveColumnType` applies affinity and `STRICT` (`libs/sqlite/src/semantic-column-type.ts:63-135`). Its 64-bit integer domain carries both bounds and `{ digits: 64, radix: 2 }`, and its real domain `{ digits: 53, radix: 2 }` (`:14-23`). `resolveTableColumns` derives nullability from `NOT NULL` and key rules (`libs/sqlite/src/semantic-columns.ts:160-177`), classifies defaults as `none`, `null` or `expression` with a "usable" flag for defaults that provably yield a permitted non-NULL value (`:23-90`), and derives write policies (`:106-153`). A NOT NULL column whose default is not provably usable gets a `conditional` omission (`:122-127`). `resolveTableKeys` resolves keys, then foreign-key targets against the primary key or an eligible key in declared order, and emits `sqlite.foreign-key.*` errors (`libs/sqlite/src/semantic-keys.ts:172-242`, `:245-345`).
- **The mapper.** `@uncutsql/typescript` re-decodes the semantic schema with its own `Schema` (`libs/typescript/src/mapper.ts:20-112`), so its domain kind list is closed (`:33-44`). Only `resolved` tables are mapped. A resolved view is still reported as `unsupported` (`libs/typescript/src/value-mapping.ts:196-209`). Any non-`known` fact that a mapping reads is an error (`:36-46`). By default only `real` → `number` and `text` → `string` have a representation (`:48-57`), plus `integer` → `number` or `bigint` and `binary` → `Uint8Array` from the profile defaults (`libs/typescript/src/profile.ts:162-167`, `:335-339`). Every other kind requires a `types.byKind` entry (`:41-53`) or a column override, otherwise `typescript-unsupported-domain` fails the mapping (`value-mapping.ts:107-112`). Brands follow keys and single-column foreign keys, and an unresolved brand target is an error (`libs/typescript/src/brand-mapping.ts:132-160`). `propertyName` is the relation `name`, without its qualification (`value-mapping.ts:200`).
- **The generators.** Kysely rejects a table key that contains `.` or `as`, and duplicate keys (`libs/generator-kysely/src/database-module.ts:36-49`). Effect SQL rejects duplicate table properties (`libs/generator-effect/src/effect-module.ts:286-292`). It renders `primitive`, `binary` and `date` values to runtime schemas and refuses `external` values without one (`:220-252`). Neither generator reads semantic kinds. They consume the mapper's application contract only.
- **The CLI.** `codegen` loads the configured dialect, fails with `missing-semantic-resolver` when `resolveSemanticSchema` is absent (`libs/cli/src/codegen.ts:113-118`), then runs `toDatabaseSchema(ast, "after")` and `resolveSemanticSchema` (`:153-160`). An `error` diagnostic from the resolver stops generation, and warnings are printed (`:59-73`, `:162`). `loadDialect` requires `parse`, `format`, `toDatabaseSchema`, `lowerMigration` and `encodeMigration` (`libs/cli/src/plugins.ts:56-62`). SQLite's exported `dialect` type narrows `resolveSemanticSchema` to required (`libs/sqlite/src/dialect.ts:17`).
- **The PostgreSQL model.** A column's `dataType` is `{ name, modifiers?, dimensions? }` with `format_type` names (`libs/postgresql/src/model/data-type.ts:7`, `:15-19`) over the closed list of ADR 0003 Decision 3 (`libs/postgresql/src/codecs/type-name.ts:20-42`). `float(p)` is normalized to `real` or `double precision` (`data-type.ts:37-44`), `numeric(p)` to `[p, 0]` (`:45-55`), bare `character` to `[1]` (`:56-66`), and temporal precisions are kept (`:67-78`). An out-of-range modifier makes `toDatabaseSchema` report `InvalidDataType` and store `null` (`libs/postgresql/src/database.ts:82-102`). Table options are always empty (`:104`). Column constraints are `Collate`, `Null`, `NotNull`, `PrimaryKey`, `Check`, `Default` (`expression`), `Generated` (`expression`, `storage`), `Identity` (`generation`, sequence options), `Unique` and `References` (`libs/postgresql/src/model/constraints.ts:98-136`). Table constraints are `Check`, `PrimaryKey`, `Unique` and `ForeignKey` with column lists (`:139-167`). A referenced table always carries its schema (`:38-48`). `Generated.storage` is `STORED` or `VIRTUAL` (`libs/postgresql/src/codecs/create-table/types.ts:59`). Identities have no catalog, and an unqualified name resolves to `public` (`libs/postgresql/src/model/identity.ts:13`, `:22-25`). Index models hold `terms` with an `expression`, an optional `collation`, a `unique` flag and `where` (`libs/postgresql/src/model/indexes.ts:21-41`). View models hold the query AST with qualified FROM references and optional column names (`libs/postgresql/src/model/views.ts:37-42`). Expression ASTs use `_tag`: `NumericLiteral`, `StringLiteral`, `BooleanLiteral`, `NullLiteral`, `TypedLiteral` (`libs/postgresql/src/codecs/expression/types.ts:16-38`), `FunctionCall` (`:53`), `SqlValueFunction` (`:90`) and `CastExpression` (`:96`).
- **Packaging state.** ADR 0003 assigns the `dialect` record to DIA-05 (`docs/adr/0003-postgresql-schema-subset.md:33`), and ADR 0004 adds it in slice DIA-05-5 (`docs/adr/0004-postgresql-migrations-and-driver.md:423-426`). At `03a5404` no `libs/postgresql/src/dialect.ts` exists, and the DIA-05 checklist is unticked. `apps/demo` depends on `@uncutsql/sqlite` only, and its codegen example and test are SQLite-specific (`apps/demo/examples/codegen/uncutsql.config.json:3`, `apps/demo/tests/codegen.test.ts:21-23`).
- **Conformance checks.** `scripts/check-codegen-boundaries.ts:8-16` limits `typescript` to `core`, the generators to `core` and `typescript` (plus `kysely`), and `postgresql` to `codec` and `core`. It runs in `pnpm check:lint` (`package.json:17`). The audit adds a term search that finds no dialect vocabulary in `libs/typescript/src` or the generators ([audit Integration §4](../dialects-audit.md#4-the-semantic-contract-consumed-by-codegen)).

## Decision 1 — Type mapping

PostgreSQL types are strict: a stored value always belongs to the column type. Every resolved column therefore has `enforcement: known("enforced")` and `possibleValues: known([d])`, where `d` is the `declared` domain. `conventional` and `conservative` mapping agree. The mapping is a total table over `DataTypeName` (`satisfies Record<DataTypeName, …>`), so a type added to the closed list fails to compile until it is mapped.

| `dataType.name` (modifiers)                                               | Domain                                                                                                                            |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `smallint`                                                                | `integer`, `minimum: "-32768"`, `maximum: "32767"`, `precision: { digits: 16, radix: 2 }`                                         |
| `integer`                                                                 | `integer`, `minimum: "-2147483648"`, `maximum: "2147483647"`, `precision: { digits: 32, radix: 2 }`                               |
| `bigint`                                                                  | `integer`, `minimum: "-9223372036854775808"`, `maximum: "9223372036854775807"`, `precision: { digits: 64, radix: 2 }` (as SQLite) |
| `numeric` (none)                                                          | `decimal`, no precision and no bounds                                                                                             |
| `numeric` (`[p, s]`)                                                      | `decimal`, `precision: { digits: p, radix: 10, scale: s }`, no bounds                                                             |
| `real`                                                                    | `real`, `precision: { digits: 24, radix: 2 }`                                                                                     |
| `double precision`                                                        | `real`, `precision: { digits: 53, radix: 2 }`                                                                                     |
| `text`, `character varying` (`[n]` or none), `character` (`[n]`)          | `text`                                                                                                                            |
| `uuid`                                                                    | `text`                                                                                                                            |
| `boolean`                                                                 | `boolean`                                                                                                                         |
| `bytea`                                                                   | `binary`                                                                                                                          |
| `date`                                                                    | `date`                                                                                                                            |
| `time without time zone`, `time with time zone` (`[p]` or none)           | `time`                                                                                                                            |
| `timestamp without time zone`, `timestamp with time zone` (`[p]` or none) | `timestamp`                                                                                                                       |
| `json`, `jsonb`                                                           | `json`                                                                                                                            |
| `interval` (`[p]` or none)                                                | `opaque`, with `postgresql.type.opaque`                                                                                           |
| any name with `dimensions`                                                | `opaque`, with `postgresql.type.opaque`                                                                                           |

Notes on the choices:

- **Numeric bounds.** Integer bounds are exact. `numeric` gets no `minimum`/`maximum` even with a precision: a constrained `numeric(p,s)` still stores `NaN`, and an unconstrained `numeric` also stores `±Infinity`. Inclusive decimal bounds would exclude values that the column holds. The precision and scale still state the finite range, (10^p − 1)·10^−s in absolute value. `real` and `double precision` likewise carry only their binary precision, because they store `NaN` and `±Infinity`. `float(p)` needs no rule, because the model has already normalized it.
- **Text.** Lengths and blank padding are refinements of `text`, as SQLite drops `VARCHAR(n)` lengths. Reads of `character(n)` return padded strings, which are still text. The vocabulary has no string refinement, and adding one is not needed to map any column.
- **`uuid` is `text`, not a new kind.** Every `uuid` value crosses the client boundary in its canonical text form, the input function accepts the usual string spellings, and a `text` mapping is sound for reads. It is a refinement of text in the same sense as `varchar(n)`. A dedicated `uuid` kind would change the mapper's decoder and `byKind` profile (`mapper.ts:33-44`, `profile.ts:41-53`) without changing any generated type, since the only TypeScript representation is `string`. A general string-refinement extension (length, format) would cover `varchar(n)`, `character(n)` and `uuid` together and can be proposed when a consumer needs it.
- **Time zones.** `timestamp` and `timestamptz` both map to `timestamp`, and `time`/`timetz` to `time`. The vocabulary has no zone attribute, and no consumer distinguishes them: the mapper maps by kind (`value-mapping.ts:94-106`). Temporal precision modifiers are dropped for the same reason. A zone attribute would be an additive general field, decided when a consumer needs it.
- **`interval` and arrays are `opaque`.** The vocabulary has no duration kind, and an array domain (`{ kind: "array", element, dimensions }`) would need an array kind in the TypeScript application contract and in both generators' renderers. That is a change to the mapper and generators, which DIA-06 forbids (roadmap invariant 9 and DIA-06 item 3), and it is larger than this milestone. `opaque` is the vocabulary's documented value for an unclassified type (`semantic.ts:41`). The resolver emits one **warning** per such column: `postgresql.type.opaque`, with the column subject and a message that names the formatted type (for example `integer[]` or `interval(3)`) and the remedy: "Configure a qualified column type override in the mapper profile." It is a warning because a configured override makes the column mappable. Without one, the mapper's own `typescript-unsupported-domain` error stops generation.
- **Invalid types.** A `dataType` that `fromDataType` refuses (`data-type.ts:94-125`), or `null` from a JSON-restored model, gives `declared`, `enforcement` and `possibleValues` all `unknown`, and an **error** `postgresql.type.invalid` with the column subject. The CLI path never reaches it, because `toDatabaseSchema` fails first on `InvalidDataType`.

The resolver is a pure function of the model. It never re-parses SQL text and never imports a codec. It reads names only from `DataType`.

## Decision 2 — Column facts

For each column:

1. **Nullability.** `readNullable` is `known(false)` when the column has a `NotNull` constraint, is an identity column, or belongs to the primary key (a column `PrimaryKey` or a table `PrimaryKey` that lists it). PostgreSQL adds an implied NOT NULL in the last two cases. A `Null` constraint has no effect. `UNIQUE` implies nothing. Otherwise `readNullable` is `known(true)`. A generated column follows the same rule.
2. **Default kind.** `none` without a `Default` constraint, `null` when its expression is a `NullLiteral` or a `CastExpression` of a `NullLiteral`, otherwise `expression`. An identity or generated column has default `none`, as a SQLite rowid alias has (`semantic-columns.ts:195`). A `Default` whose `expression` is not a record with a `_tag` gives `unknown`.
3. **Usable defaults.** A default is usable, meaning omission provably stores a permitted non-NULL value, when its expression is:
   - a literal that PostgreSQL converts to the column type when it accepts the `CREATE TABLE`, so a schema that executes has a valid default. Type modifiers (lengths, precisions) are applied at insert time, so:
     - a bare `StringLiteral` is usable for an unmodified column, or for a `character` or `character varying` column without array dimensions when its code-point length is at most the first modifier;
     - a bare `BooleanLiteral` is usable only for a `boolean` column;
     - a `CastExpression` whose target equals the column's `dataType`, with a `BooleanLiteral`, `StringLiteral` or `TypedLiteral` operand, is usable when the column has no modifiers, or when it is a character type without array dimensions, because an explicit cast to a character type truncates;
     - a `TypedLiteral` whose type equals the column's `dataType` is usable under the same modifier condition as a cast.

     The native probes of DIA-06-3 established this rule.

   - a `NumericLiteral`, optionally under unary `-` or `+`, whose value lies within the bounds of an `integer` column domain, or, for a `decimal` or `real` column, fits its precision or range. Integer narrowing and numeric precision checks happen at insert time, so an out-of-range literal is not usable.
   - a `SqlValueFunction` (`CURRENT_DATE`, `CURRENT_TIME`, `CURRENT_TIMESTAMP`, `LOCALTIME`, `LOCALTIMESTAMP`), or an unqualified `FunctionCall` without arguments to `now`, `clock_timestamp`, `statement_timestamp`, `transaction_timestamp` or `gen_random_uuid`. These never return NULL. The function name list is a closed constant in the column module.
     Any other expression is not usable. The native tests of DIA-06-3 confirm the "accepted at CREATE TABLE" and "narrowed at insert" claims.
4. **Write policies.** The policies reuse SQLite's shape (`semantic-columns.ts:106-153`) and cover the cases PostgreSQL adds:

   | Column                                        | `identityGeneration` | insert `allowed` / `omission` / `explicitNull`               | update `allowed` / `explicitNull` |
   | --------------------------------------------- | -------------------- | ------------------------------------------------------------ | --------------------------------- |
   | `GENERATED ALWAYS AS IDENTITY`                | `always`             | `false` / `allowed` / `rejected`                             | `false` / `rejected`              |
   | `GENERATED BY DEFAULT AS IDENTITY`            | `by-default`         | `true` / `allowed` / `rejected`                              | `true` / `rejected`               |
   | `GENERATED ALWAYS AS (…) STORED` or `VIRTUAL` | `none`               | `false` / `allowed` / `rejected`                             | `false` / `rejected`              |
   | any other column                              | `none`               | `true` / see below / `rejected` if NOT NULL, else `accepted` | `true` / same as insert           |

   An explicit value into an `ALWAYS` identity needs `OVERRIDING SYSTEM VALUE`, and an update can only set it to `DEFAULT`. The contract describes ordinary statements, so both writes are not allowed. An explicit NULL into a `BY DEFAULT` identity is a NOT NULL violation, not a generated value. PostgreSQL has no `ON CONFLICT REPLACE`, so `generates-value` never occurs. Identity sequence bounds (`minValue`, `maxValue`) do not narrow the domain, since explicit values bypass the sequence.

   Omission for other columns: `allowed` when the column is nullable, whatever its default. PostgreSQL has already coerced the default to the column type, and the contract does not model `CHECK` constraints for SQLite either. For a NOT NULL column it is `allowed` with a usable default, `required` with default `none` or `null`, and `conditional("Omission depends on the default expression evaluating to a non-NULL value.")` with any other default. An `unknown` default gives `unknown` omission.

5. **Computed.** `known(null)` without `Generated`, otherwise `known({ storage: known("stored") })` or `known("virtual")` from `storage`. Another storage value gives `known({ storage: unknown })`.
6. **Inconsistent declarations.** A column that combines two of `Identity`, `Generated` and `Default`, which PostgreSQL rejects but a JSON-restored model can hold, gets `unknown` for `computed`, `default`, `identityGeneration` and its write policies. It also gets an **error** `postgresql.column.conflicting-generation`.

## Decision 3 — Keys and foreign keys across namespaces

**Identities.** Relation identities are the model's own: `{ schema, name }` without catalog (`identity.ts:22-25`). The resolver never defaults or rewrites them. Column keys are the model's folded names, compared exactly, so the resolver needs no identifier folding.

**Keys.** In declaration order:

- `primary` for a column `PrimaryKey` or a table `PrimaryKey`, with its columns.
- `unique` for a column `Unique` or a table `Unique`, with or without `NULLS NOT DISTINCT`.
- `unique` for a `unique` index with `where: null` whose every term is a one-part `ColumnReference` without `collation`. Expression terms, partial indexes and terms with an explicit collation give no key.

Deferrable constraints are keys too: every committed state satisfies them, and keys only feed brand identity. A key that names an undeclared column is dropped, as in SQLite.

**Foreign keys.** `References` (local column, optional `column`) and `ForeignKey` (`columns`, optional `referencedColumns`) are resolved against a target identity `{ schema, name: table }`. The model always supplies the schema (`constraints.ts:38-48`), so a target in another namespace resolves like any other target, and the resolved `SemanticForeignKeyTarget.table` carries that schema. The rules follow PostgreSQL:

- Without referenced columns, the target is the parent's primary key, in key order. With no primary key, the target is `ineligible-target`.
- With referenced columns, the set of names must equal the column set of a parent primary key, a **non-deferrable** unique constraint, or a non-partial unique index without expressions or collations. Any order is accepted, and `target.columns` keeps the declared order, paired by position with the local columns. A deferrable key is not eligible.
- The arity must match. Each local column must be declared exactly once.

Problems give an `unresolved` target with the intended identity and an **error**: `postgresql.foreign-key.invalid-declaration`, `.missing-target`, `.ineligible-target` (also used when the target is a view), `.arity-mismatch` and `.ambiguous-target` (two relations with the same identity, possible only in a hand-written model). The message format and subjects (child relation, intended target relation) are SQLite's (`semantic-keys.ts:282-297`), with the target printed as `"schema"."table"`.

**Qualified relations reach the consumers through `identity`.** A resolved relation's `name` is its unqualified SQL name, as the vocabulary defines (`semantic.ts:109-110`) and as SQLite does. Column identities, keys, foreign-key targets and brands all carry the full `TableIdentity`, so cross-namespace brands work unchanged. The mapper, however, uses the unqualified `name` as the query-builder key (`value-mapping.ts:200`). The key works at run time only if the relation's namespace is on the session's `search_path`, and two relations with the same name in different namespaces collide (`kysely-duplicate-table-key`, `effect-duplicate-table`). The resolver therefore emits one **warning** per resolved relation outside `public`: `postgresql.relation.search-path`, "Generated code addresses `"billing"."invoices"` by its unqualified name `invoices`. Put `billing` on the connection's search_path, or keep relations used by generated code in `public`." Qualified query-builder keys are a general change to the TypeScript application contract (a key derived from the identity, which Kysely would accept as `"schema.table"`). That change is outside DIA-06, so it is recorded under Consequences.

## Decision 4 — Views are `unsupported`

Every view becomes `{ identity, kind: "view", name, status: "unsupported", columnNames? }`, with `columnNames` from the model's column list when it has one. Each view also gets a **warning** `postgresql.view.unsupported` with the relation subject: "View `"public"."order_totals"` will be omitted by consumers that require resolved relations. Use a table declaration for resolved column facts." This mirrors SQLite (`semantic-schema.ts:50-64`).

Resolving view columns would need result-type inference over the whole expression and query subset: operator and function result types, `CASE`/`COALESCE` unification, join nullability and compound queries. That is a type checker, not a fact lookup. It would also produce nothing today, because the mapper reports even a resolved view as unsupported (`value-mapping.ts:196-209`). Mapping views is a general mapper feature that belongs with a future roadmap item for every dialect.

## Decision 5 — Packaging and how the CLI reaches the resolver

**Files.** The resolver lives in `libs/postgresql/src/semantic/`:

- `column-type.ts`: the Decision 1 table and `resolveColumnType(dataType)`.
- `columns.ts`: `resolveTableColumns(table, keys)`, Decision 2.
- `keys.ts`: `resolveTableKeys(schema)`, Decision 3.
- `schema.ts`: `resolveSemanticSchema(schema: DatabaseSchema): Effect.Effect<SemanticSchemaResolution>`, the SQLite signature (`semantic-schema.ts:16-18`), together with views and the per-relation warnings.

It imports only `@uncutsql/core` types, `effect` and the dialect's own `model/` modules, which keeps it inside the existing `postgresql: ["codec", "core"]` boundary. `src/index.ts` exports `resolveSemanticSchema` from `.`, as SQLite does. No new entry point is added.

**Dependency on DIA-05.** The CLI reaches a resolver only through the loaded `dialect` record (`codegen.ts:113-118`), and `loadDialect` requires lowering (`plugins.ts:56-62`). ADR 0003 forbids a dialect record whose lowering always fails (`docs/adr/0003…:33`). DIA-06 therefore creates **no** `dialect` record:

- DIA-06-2 to DIA-06-4 (Decision 7) depend only on the DIA-04 model and can land before DIA-05.
- DIA-06-5 adds the member `resolveSemanticSchema` to the `dialect` record of `libs/postgresql/src/dialect.ts`, and narrows its type to required as SQLite does (`libs/sqlite/src/dialect.ts:17`). It **depends on DIA-05-5**, the slice that creates that record. If DIA-05-5 has not landed when DIA-06-5 starts, DIA-06-5 returns `rescope` without creating `dialect.ts`.
- DIA-06-6 (demo) depends on DIA-06-5. The CLI keeps depending on no dialect: the demo config names `@uncutsql/postgresql`, and the CLI loads it like any plugin.

## Decision 6 — The PostgreSQL codegen demo

**Location.** `apps/demo/examples/codegen-postgresql/` mirrors the SQLite example, which stays unchanged:

```text
apps/demo/examples/codegen-postgresql/
  uncutsql.config.json      # dialect "@uncutsql/postgresql", one "application" mapper, generators "db" (Kysely) and "effect"
  schema/accounts.uncut.sql
  schema/orders.uncut.sql
  generated/database.ts     # checked-in Kysely output
  generated/models.ts       # checked-in Effect SQL output
  queries.ts                # type-only Kysely usage, compiled by the test
  effect-sql.ts             # Effect SQL model usage, compiled by the test
```

**Schema.** Everything is in `public`, so the generated unqualified keys are correct at run time (Decision 3):

```sql
CREATE TABLE accounts (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  email varchar(320) NOT NULL UNIQUE,
  display_name text GENERATED ALWAYS AS (lower(email)) STORED,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE orders (
  id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES accounts (id),
  reviewer_id integer REFERENCES accounts,
  total numeric(12, 2) NOT NULL,
  placed_on date NOT NULL DEFAULT CURRENT_DATE,
  note text
);

CREATE VIEW order_totals AS SELECT customer_id, total FROM orders;
```

It exercises both identity generations, a stored generated column, the usable default forms, implied primary-key NOT NULL, an explicit and an implicit (primary-key) foreign-key target, and an unsupported view. Integer keys use `integer` rather than `bigint`, because node-postgres returns `int8` as a string and the demo keeps the default `number` profile. `json`, arrays and `interval` stay out of the demo because their representations need column overrides. The resolver tests cover them.

**Profile.** The mapper options add only configuration, no code: `types.byKind` maps `boolean` → `"boolean"`, `date` and `timestamp` → `"Date"`, and `decimal` → `"string"`. These are node-postgres's default representations.

**Expected outputs.** `generated/database.ts` is equivalent to:

```ts
export interface AccountsTable {
  active: Generated<boolean>;
  created_at: Generated<Date>;
  display_name: GeneratedAlways<string | null>;
  email: string;
  id: GeneratedAlways<AccountsId>;
  public_id: Generated<string>;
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

`AccountsId` and `OrdersId` are `Brand<number, …>` whose canonical ids come from `{ schema: "public", name }` identities. `generated/models.ts` has `Accounts` and `Orders` `Model.Class`es. `id` of `accounts` and `display_name` use `Schema.optionalKey(Schema.Never)` for insert and update, `orders.id` is `Schema.optionalKey(OrdersId)` on insert, `created_at`/`placed_on` use `Schema.Date`, `active` uses `Schema.Boolean` and `total` uses `Schema.String`. The exact bytes are whatever the unchanged generators emit. DIA-06-6 checks them in after review against this outline, and `codegen --check` keeps them current. `order_totals` is reported as omitted.

**Test.** `apps/demo/tests/codegen-postgresql.test.ts` follows `apps/demo/tests/codegen.test.ts:27-70`: copy the example, run `codegen`, assert the `order_totals` omission warning, assert that the checked-in `generated/` files match (`codegen --check` exits 0), and compile `queries.ts` and `effect-sql.ts` with `tsc --strict`. The DIA-06-3 native tests already prove the column facts the outputs rest on. The demo itself needs no server.

**Proof that the mapper and generators did not change.** The DIA-06 closure (DIA-06-6) records:

1. `git diff --stat <DIA-06-1 commit>..HEAD -- libs/core/src/semantic.ts libs/typescript libs/generator-kysely libs/generator-effect` is empty.
2. `node scripts/check-codegen-boundaries.ts` passes (part of `pnpm check:lint`). `postgresql` still depends on `codec` and `core` only, and the mapper and generators still have their old dependencies.
3. The audit's term search, extended with PostgreSQL terms, finds no match for `postgres`, `pg_`, `search_path`, `uuid`, `jsonb` or `timestamptz` (case-insensitive) in `libs/typescript/src`, `libs/generator-kysely/src` or `libs/generator-effect/src`.
4. The existing mapper and generator test suites pass unchanged, and the SQLite demo's checked-in outputs are byte-identical.

## Decision 7 — Implementation slices

Each slice fits one session, updates the DIA-06 roadmap status and ends with `pnpm check` green. Paths are relative to `libs/postgresql` unless stated otherwise.

1. **DIA-06-2 — Column types.**
   - Files: `src/semantic/column-type.ts`.
   - Tests: `tests/semantic-column-type.test.ts`, table-driven over every `DataTypeName` with and without modifiers, `float(p)` inputs through `toDataType`, one- and two-dimensional arrays, `interval(p)`, and invalid or `null` values. `tests/types.typecheck.ts` gains a check that the mapping table is total over `DataTypeName`.
2. **DIA-06-3 — Column facts.**
   - Files: `src/semantic/columns.ts`.
   - Tests: `tests/semantic-columns.test.ts`, built from SQL through `toDatabaseSchema`. It covers nullability (NOT NULL, column and table primary keys, identity, `Null`), every default kind and each usable form with its out-of-range counterpart, both identity generations, `STORED` and `VIRTUAL`, the policies table of Decision 2, and `postgresql.column.conflicting-generation` on a hand-written model. `tests/native.test.ts` gains probes on the pinned server: an explicit insert and an update of an `ALWAYS` identity fail, explicit NULL into a `BY DEFAULT` identity fails, writes to generated columns fail, omission with each usable default succeeds, an out-of-range `smallint` default fails at insert time, and an invalid string-literal default fails at `CREATE TABLE`.
3. **DIA-06-4 — Keys, foreign keys, views and the resolver.**
   - Files: `src/semantic/keys.ts`, `src/semantic/schema.ts`, `src/index.ts`.
   - Tests: `tests/semantic-schema.test.ts`. Keys come from column and table constraints and from eligible and ineligible unique indexes. Foreign keys cover the implicit primary-key target, permuted referenced columns, cross-namespace targets with their resolved identity, deferrable and partial-index targets as ineligible, views as targets, every `postgresql.foreign-key.*` code, `postgresql.relation.search-path` for a relation outside `public`, `postgresql.view.unsupported` with `columnNames`, and `postgresql.type.opaque`. A resolution of every valid fixture is stable under JSON restoration of the model. `tests/package.test.ts` asserts the `resolveSemanticSchema` export.
4. **DIA-06-5 — Dialect wiring.** Depends on DIA-05-5 (Decision 5).
   - Files: `src/dialect.ts` (add the member and narrow its type), `tests/package.test.ts`.
   - Tests: the `dialect` record has `resolveSemanticSchema`. Running `codegen` from `libs/cli` tests with a temporary PostgreSQL config, as the CLI's SQLite codegen tests do, reaches the mapper, and an error diagnostic (a missing foreign-key target) fails with the `postgresql.foreign-key.missing-target` code.
5. **DIA-06-6 — Demo, documentation and closure.**
   - Files: `apps/demo/examples/codegen-postgresql/` (Decision 6), `apps/demo/package.json` (`@uncutsql/postgresql`, if DIA-05-9 has not added it), `pnpm-lock.yaml`, `apps/demo/tests/codegen-postgresql.test.ts`, `docs/codegen.md` (a short PostgreSQL section: the profile entries and the search-path note), `docs/roadmaps/dialects.md` (DIA-06 ticks and Outcome).
   - Checks: the demo test, the four conformance proofs of Decision 6, and the full `pnpm check`.

If DIA-06-4 does not fit, it returns `rescope`, and foreign keys split from keys and views.

## Rejected alternatives

- **New `uuid`, `interval` or `array` kinds now.** `uuid` maps soundly to `text` (Decision 1). An `interval` kind would still have no default TypeScript representation, so it would leave the user with the same override as `opaque`. Arrays need a contract and generator change. All three would edit the mapper's decoder and profile, and arrays the generators too, with no generated type gained in DIA-06.
- **`opaque` without a diagnostic.** The mapper error would point at the TypeScript stage only. The warning explains at the source, once per column, which PostgreSQL type caused it.
- **Bounds on `numeric(p,s)`, `real` and `double precision`.** They would exclude the `NaN` and infinity values the columns can hold.
- **Marking relations outside `public` as `unsupported`.** It discards true facts, and cross-namespace foreign keys would lose their resolved targets and brands. The limitation is in the consumer's key, so the resolver warns and keeps the facts.
- **Qualifying `name` (`"billing.invoices"`).** It breaks the vocabulary's "original SQL relation name", and Kysely rejects the dot (`database-module.ts:36-41`).
- **Resolved views.** See Decision 4.
- **A `dialect` record in DIA-06 before DIA-05-5.** It would be loadable but unable to lower, which ADR 0003 forbids (Decision 5).
- **A dialect-specific mapper profile or generator option** (for example "PostgreSQL defaults" for `byKind`). That is a dialect switch in the mapper, which invariant 9 forbids. The demo config states its representations explicitly instead.

## Consequences

- **No change to core, the mapper or the generators.** PostgreSQL satisfies the existing vocabulary. `interval`, arrays and the zone distinction are expressed as `opaque` or dropped, and need column overrides or are invisible to consumers.
- **Follow-up candidates, outside DIA-06:** qualified query-builder keys derived from relation identities; an array domain together with array support in the TypeScript application contract; a string refinement (length, format) shared by `varchar(n)` and `uuid`; a time-zone attribute on temporal domains; view mapping for every dialect.
- **DIA-07/DIA-08.** Nothing here is shared with SQLite. The "usable default" and write-policy tables are candidates to compare when DIA-08 looks for extraction, and no capability flag is introduced.
