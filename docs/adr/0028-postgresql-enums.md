# ADR 0028 — PostgreSQL enums and the allowed-values refinement in the semantic contract

**Accepted (PGA-04-1, 2026-12-02).** This ADR decides how PGA-04 adds PostgreSQL enum types: the syntax subset and its rejections, the core and dialect model, references and the language service, migrations including value removal, reordering and the `ADD VALUE` transaction restriction, introspection and drift, an allowed-values refinement of the semantic contract shared with MySQL and DuckDB, the demo and the implementation slices. Statements marked P*n* come from the native probes on PostgreSQL 18.7 recorded in [Native probes](#native-probes). Others are hypotheses that the slice implementing them confirms natively.

## Context

- **Scope today.** [ADR 0003](0003-postgresql-schema-subset.md) leaves out "user-defined types, domains, enums, ranges, … and schema-qualified or quoted type names" (`docs/adr/0003-postgresql-schema-subset.md:140`).
- **PostgreSQL type names.**
  - The type-name codec accepts a closed list of built-in spellings and the types of the extension catalog. A qualified name is accepted only for a catalog type, and a quoted name is rejected: "built-in type name (quoted type names are not supported)" (`libs/postgresql/src/codecs/type-name.ts:510-551`).
  - The model value is `{ name, modifiers?, dimensions? }` for a built-in type and `{ name, schema, modifiers?, dimensions? }` for an extension type ([ADR 0026](0026-postgresql-extensions.md) Decision 3, `libs/postgresql/src/model/data-type.ts:17-35`). `fromDataType` accepts a `schema` only for a catalog type name (`data-type.ts:166-211`), so a JSON value cannot name any other type.
  - The semantic resolver maps arrays and extension types to `opaque` (`libs/postgresql/src/semantic/column-type.ts:109-112`). `resolveColumnType` receives only the column's `dataType` (`libs/postgresql/src/semantic/columns.ts:392`).
  - `enum_ops` is in the operator-class table for `btree` and `hash` with input type `anyenum` (`libs/postgresql/src/model/operator-classes.ts:106`, `:170`). [ADR 0020](0020-postgresql-index-methods-and-materialized-views.md) keeps it rejected by name until PGA-04 (`0020…:62`, `:141`).
- **Core.**
  - `DatabaseSchema` has tables, views, triggers, sequences, functions, namespaces, extensions and `externals` (tables, functions, extensions) (`libs/core/src/model.ts:134-160`). `decodeDatabaseSchema` refuses any other field (`libs/core/src/decode.ts:221-234`).
  - Sequences show the pattern of a kind: `DuplicateSequence` in `validateDatabase` (`libs/core/src/diff.ts:259-285`), `diffSequences` pairing renames by owner (`diff.ts:631-702`), and the `CreateSequence`, `DropSequence`, `AlterSequence` and `RenameSequence` procedures with their reversal (`libs/core/src/migration.ts:44-48`, `:99-108`, `:172-180`).
  - The decision file asks a question for each removed table and column, with the added ones as rename candidates (`libs/core/src/decisions.ts:15-26`, `:48-88`). Trigger and sequence diffs run after the reviewer's renames (`decisions.ts:367-372`).
  - The language service has no symbol kind or unresolved-name context for types (`libs/core/src/language-service.ts:7-15`, `:53-61`).
- **Inline enums in other dialects**, modeled as text with values only in the dialect model:
  - MySQL: `{ name: "enum" | "set", values }` (`libs/mysql/src/model/data-type.ts:29`), resolved as `text` (`libs/mysql/src/semantic/column-type.ts:178`, `:187`). A default literal is usable when it is a member (`libs/mysql/src/semantic/columns.ts:310-315`);
  - DuckDB: `{ name: "enum", values }` (`libs/duckdb/src/model/data-type.ts:26`), resolved as `text` (`libs/duckdb/src/semantic/column-type.ts:113-114`), with the same default rule (`libs/duckdb/src/semantic/columns.ts:233-234`). Named `CREATE TYPE … AS ENUM` is out of the DuckDB subset (`docs/adr/0013-duckdb-schema-subset.md:48`, `:274`).
- **Semantic contract and code generation.**
  - `SemanticValueDomain` has no value set. `text` is a bare kind (`libs/core/src/semantic.ts:32-72`).
  - The TypeScript mapper decodes the contract strictly (`libs/typescript/src/mapper.ts:31-63`) and maps `text` to `string`, unless a column override or `types.byKind.text` applies (`libs/typescript/src/value-mapping.ts:49-58`, `:101-157`; `libs/typescript/src/profile.ts:41-56`, `:86-92`).
  - The application contract (version 2, `libs/typescript/src/schema.ts:10`) already has string `literal` atoms and unions (`schema.ts:37`), which Kysely and Effect SQL print (`libs/generator-kysely/src/value-types.ts:257-258`, `libs/generator-effect/src/effect-module.ts:236-240`).
  - [ADR 0011](0011-mysql-semantic-resolution.md) rejected new `enum` kinds and lists "an allowed-values text refinement for `enum`/`set`, whose consumer is the mapper's literal atoms" as a follow-up (`0011…:354`, `:369`). [ADR 0015](0015-duckdb-semantic-resolution.md) says the same for DuckDB `ENUM` (`0015…:124`, `:457`).
- **Driver.**
  - Introspection lists every non-composite, non-array type of the managed scope that no extension owns, and refuses the first one by name as `type` or `domain` (`libs/postgresql-driver/src/inspect.ts:338-350`, `:1101-1111`). A database with history therefore has no enum type in its managed scope.
  - Column types come from `format_type` (`libs/postgresql-driver/src/catalog.ts:20-40`; `inspect.ts:489-503`).
  - `laterEntries` decodes `extensions` and `triggers` as empty in older history rows (`libs/postgresql-driver/src/history.ts:63-67`, `:164-167`).
  - `isNonempty` counts tables, views and extensions (`libs/postgresql-driver/src/index.ts:71-72`).
  - The script protocol allows no `TYPE` statement (`libs/postgresql-driver/src/script.ts:174-215`).
- **Corpus** (`rg` over `apps/postgresql-corpus/corpus`; [report](../postgresql-corpus-report.md)). `CREATE TYPE … AS ENUM` blocks 5 schemas with 75 occurrences (overall rank 3; ddl rank 4: 4 schemas, 74; pg_dump: `pagila`, 1). Quoted type names block 3 schemas (49), user-defined types 2 (35) and `ALTER TYPE` 2 (2). Forms used:
  - **Entries:**
    - `hatchet`: 64 enums, unquoted, with defaults (`DEFAULT 'QUEUED'`), arrays (`types v1_payload_type[]`), casts (`::v1_concurrency_strategy`, `END::v1_readable_status_olap`) and a `CHECK (kind <> 'DAG' OR …)` comparing an enum column with literals;
    - `dittofeed` (Drizzle): 16, all quoted, 4 qualified (`CREATE TYPE "public"."DBBroadcastStatusV2" AS ENUM('Draft', …)`, no space before the list), 11 inside `DO $$ … IF NOT EXISTS (SELECT 1 FROM pg_type …)` blocks. Quoted enum columns with defaults (`"status" "JourneyStatus" DEFAULT 'NotStarted' NOT NULL`), two indexes with `enum_ops` (also counted by ADR 0020), and `ALTER TYPE "public"."WorkspaceStatus" ADD VALUE 'Paused'` in a later migration;
    - `hoppscotch` (Prisma): 4 quoted (`CREATE TYPE "ReqType" AS ENUM ('REST', 'GQL')`) and `ALTER TYPE "TeamMemberRole" RENAME TO "TeamAccessRole"` in a later migration;
    - `pagila` (pg_dump): `CREATE TYPE public.mpaa_rating AS ENUM (…)` with one label per line, `ALTER TYPE public.mpaa_rating OWNER TO postgres` (an environment form), and `rating public.mpaa_rating DEFAULT 'G'::public.mpaa_rating`;
    - `atuin-server`: `create type event_type as enum ('create', 'delete')`, in lower case.
  - No `RENAME VALUE`, `BEFORE`/`AFTER`, `DROP TYPE`, empty enum or enum in a function signature. `hatchet` has one `CREATE TYPE … AS RANGE` (report rank 52), and `CREATE DOMAIN` blocks one schema (2).

## Decision 1 — Syntax

**Accepted subset.**

```
CREATE TYPE [schema.]name AS ENUM ( [ 'label' [, …] ] )
ALTER TYPE [schema.]name ADD VALUE 'label' [ { BEFORE | AFTER } 'label' ]
DECLARE EXTERNAL TYPE schema.name AS ENUM ( [ 'label' [, …] ] )

type name:  built-in or catalog spelling (unchanged)
          | [schema.]name [ [] | [n] | ARRAY | ARRAY[n] ] …   -- a user type, quoted or not
```

- **Names.** The type name is an identifier like a relation name: unquoted names fold, quoted names keep their case and may be reserved words (P9: `"select"`, `"My App"."Mixed Type"`). `NameTooLong` applies (P1: PostgreSQL truncates to 63 bytes with a notice). An unqualified name means `public`, as for relations.
- **Labels** are string constants. They are case-sensitive and spaces count (P1: `' a '`, `'A'` and `'a'` coexist). The empty label is valid (P1). A label longer than 63 bytes is invalid (P1: "invalid enum label"), and a repeated label too (P1, P3). An empty list is valid (P1), and such a column only holds `NULL`.
- **User type names in type positions.** After the built-in spellings and the catalog's types, the type-name codec accepts any other `[schema.]name`, quoted or not, followed by array dimensions. This applies to column types, casts (`'a'::status`, `CAST('a' AS status)`, `'{a,b}'::status[]`, `ARRAY[]::status[]`), and the argument and result types of `CREATE FUNCTION` and `DECLARE EXTERNAL FUNCTION`. The codec is context-free: `toDatabaseSchema` resolves the name (Decision 3). The codec rejects two forms:
  - **Modifiers**, at parse time: "user type names take no modifiers" (P1: `status(3)` "type modifier is not allowed").
  - **Built-in types outside the subset**, such as `inet`, `money` or `tsvector`. They keep their rejection by name ("type inet is not supported yet"), so they never read as user types. The list is closed and generated from the `pg_catalog` types of PostgreSQL 18.7, and a native test asserts it, as for `builtin-functions.ts`.

  A `type 'literal'` typed literal with a user type stays a syntax error. Casts are the supported spelling.

- **Out-of-line `ADD VALUE` folds into the declared type**, following [ADR 0019](0019-postgresql-adoption-priorities.md) Decision 3:
  - the statement must follow its `CREATE TYPE` in document order (`UndeclaredType` with "… is declared later" otherwise);
  - `toDatabaseSchema` inserts the label where PostgreSQL would: at the end, or before or after the named label (P3);
  - the formatter keeps the statement where it is. Extract writes only the inline list, in sort order.

  This accepts Drizzle and hand-written histories such as `dittofeed`'s.

- **Rejected forms that PostgreSQL also rejects**, as invalid SQL: a repeated label, including one that `ADD VALUE` repeats; a label longer than 63 bytes; `BEFORE` or `AFTER` an unknown label (P3: "… is not an existing enum label"); `CREATE TYPE IF NOT EXISTS` (P1: syntax error); `ALTER TYPE … DROP VALUE` (P3: "dropping an enum value is not implemented").
- **Rejected by name, as scope limits ("… is not supported yet"):**
  - `DROP TYPE`. It is a migration operation, like `DROP FUNCTION` and `DROP TRIGGER`: "DROP TYPE is not supported yet: a schema file declares the end state; remove the CREATE TYPE instead". The syntax slice adds it to the dispatch's `DROP` error (`libs/postgresql/src/codecs/schema.ts:268-279`);
  - `ALTER TYPE … RENAME VALUE`, `RENAME TO` and `SET SCHEMA`: "a schema file declares the end state; rename it in CREATE TYPE, and answer the migration's rename question" (Decision 4). The `hoppscotch` rename is such a history;
  - `ALTER TYPE … ADD VALUE IF NOT EXISTS`: a schema file declares each label once;
  - `ALTER TYPE … OWNER TO`, with the other ownership forms;
  - the other `CREATE TYPE` forms, each by name: composite `AS (…)`, `AS RANGE`, base types `( INPUT = … )` and shell types `CREATE TYPE name`. `CREATE DOMAIN` keeps its rejection. Ranges and domains are PGA-15 candidates.
- **Canonical output.** `fromDatabaseSchema` writes `CREATE TYPE schema.name AS ENUM ('a', 'b');` with qualified names and labels in sort order. Enum types come after `CREATE SCHEMA` and `CREATE EXTENSION` and before sequences, functions and tables, ordered by key. Enum types depend on nothing but their namespace, so this order always resolves.

## Decision 2 — Core model

```ts
export interface DatabaseEnum {
  readonly identity: TableIdentity;
  readonly name: string;
  /** Labels in sort order, unique, compared exactly (case and spaces count). May be empty. */
  readonly values: readonly string[];
}

export interface DatabaseExternals {
  // …
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly enums?: readonly DatabaseEnum[];
}

export interface DatabaseSchema {
  // …
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly enums?: readonly DatabaseEnum[];
}
```

- **A dedicated kind.** Enums get their own kind, not a general `types` kind with an opaque definition. Core needs the labels to ask value-rename questions (below). A domain or composite kind would have another shape and another diff, and would be added like sequences and functions were. Core still never parses PostgreSQL: an ordered list of distinct labels is not a syntax.
- **Key** `tableKey(identity)`. PostgreSQL types share a namespace with relation row types (P1: `CREATE TYPE status_tbl` fails when table `status_tbl` exists; a sequence name does not collide). That check is the dialect's (Decision 3).
- **Decoding** is strict: `values` is an array of distinct strings. Existing models, snapshots and locks decode unchanged, and the lock keeps `formatVersion: 2`. A CLI older than this change rejects a lock that holds enums.
- **Validation** (`validateDatabase`): `DuplicateEnum` by key, managed or external; `DuplicateEnumValue`; `UndeclaredNamespace` for a managed enum. External enums get ADR 0024's checks, including `ExternalInManagedNamespace`. Core does not read column types, which are dialect values, so a column's reference to an enum is checked by the dialect.
- **Diff.** Enums are paired by key:
  - `EnumAdded` and `EnumRemoved`;
  - `EnumRenamed { before, after, values }` from a rename decision;
  - `EnumChanged { before, after, values }` when the labels differ.

  `values` lists the value renames that the decisions accepted, as `{ before, after }` label pairs. Core does not judge removals or order: the dialect's lowering does (Decision 4). External enums never produce changes.

- **Decision file.** `MigrationDecision` becomes a union. Today's table and column decisions keep their shape. A new member asks about enums:

  ```ts
  { candidates, enum: TableIdentity, id, question, resolution, value?: string }
  ```

  - A removed enum is asked about when the same namespace has added enums: "Drop type public.status, or rename it to an added type?" The candidates are the added names, and the actions are `drop` and `rename`. Without candidates there is no question, because a type holds no data. Its columns are dropped or retyped, and those changes have their own questions and warnings.
  - A removed label of an enum that is kept or renamed is asked about when that enum has added labels: "Rename value 'a' of public.status to an added value?" The actions are `rename` and `drop`. `drop`, or a removal without candidates, reaches lowering as a removal, which PostgreSQL refuses (Decision 4).
  - Value questions on a renamed enum are nested questions, as column questions on a renamed table are. They appear after `--merge-decisions`.

  The format keeps `version: 1`: files without enum decisions are unchanged, and an older CLI refuses a file that has one. This is a recorded breaking change in `libs/core/DEVELOPMENT.md` and `libs/cli/README.md`.

- **Procedures:** `CreateEnum`, `DropEnum`, `RenameEnum` and `AlterEnum { before, after, values }`. The down plan swaps `CreateEnum` and `DropEnum`, and swaps `before` and `after` and each value pair of `RenameEnum` and `AlterEnum`.
- **Other dialects.** SQLite, MySQL and DuckDB refuse by name a model with managed or external enums in `fromDatabaseSchema`, `canonicalDatabaseSchema` and lowering, as for sequences, functions and extensions (for example `libs/mysql/src/database.ts:458-459`). Their inline enums stay column data types.

## Decision 3 — Dialect model, references, diagnostics and language service

- **Column reference.** A column, cast, signature or external-column type that names an enum has the model value `{ kind: "enum", schema, name, dimensions? }`. `schema` is the resolved namespace, and the value has no modifiers. The `kind` tag lets `fromDataType`, encoding and the semantic resolver tell an enum reference from a catalog type without the model. Built-in and extension values do not change. `dataTypeLabel` writes `public.status[]`.
- **Resolution.** A user type name resolves, in this order, against the enums declared earlier in document order, then the external enums. An unqualified name resolves in `public`. A name the catalog provides keeps resolving to the extension type, and an enum that has the same key as a catalog type available in its schema is `DuplicateType`.
- **Diagnostics**, each located at the offending name or label:
  - `UndeclaredType`: an unknown type name, with "… is declared later" and with a case hint when a quoted name differs only in case (P9: `ST` folds to `st`, `"ST"` does not exist);
  - `DuplicateType`: a second `CREATE TYPE` with the same key, or an enum named like a table, view or materialized view of its schema (P1: row types). PostgreSQL also creates an array type `_name`. A collision there is a hypothesis for the model slice: PostgreSQL may choose another array name;
  - `ShadowedTypeName`: an unqualified enum whose folded name is a `pg_catalog` type name, such as `text`. PostgreSQL accepts it (P1), but an unqualified `text` column still means `pg_catalog.text` (P1: `format_type` writes `text` under `search_path = pg_catalog`). The schema would read one way and run another;
  - `DuplicateEnumValue` and `InvalidEnumValue` (more than 63 bytes);
  - `UnknownEnumValue`: a string literal that resolves to an enum without being one of its labels. PostgreSQL refuses it when the object is created (P7, P8: "invalid input value for enum st"). The positions checked are:
    - a column default;
    - a cast to the enum or its array (`'a'::status`; element-wise for `'{a,b}'::status[]` and `ARRAY['a'::status]`);
    - the other operand of `=`, `<>`, `<`, `<=`, `>`, `>=`, `IN (…)` and `= ANY (ARRAY[…])` when one side is a column of enum type. This applies in `CHECK` constraints, index predicates and expressions, view queries and trigger `WHEN` conditions;
    - a `BEFORE` or `AFTER` label.

    Other positions are not typed by the dialect. Comparing two different enums, or an enum with `text` (P8: "operator does not exist"), fails when the migration runs, atomically. Function bodies stay opaque (invariant 5).

  - `ExternalInManagedNamespace` and the ADR 0024 rules for `DECLARE EXTERNAL TYPE`.
- **`enum_ops`** is accepted for `btree` and `hash` terms whose type is an enum. Other methods are refused with PostgreSQL's reason (P8: `gin` "does not exist for access method"), as are columns of other types (P8: "does not accept data type text"). It is the default class of both methods (P8: `opcdefault`, and `pg_get_indexdef` omits it), so ADR 0020's normalization drops it from the model.
- **External enums.** `DECLARE EXTERNAL TYPE schema.name AS ENUM (…)` declares an enum that another tool owns, such as a type in an auth provider's schema, with its labels. The labels are needed to check literals (above) and to give the semantic contract its values (Decision 6). It is always qualified and lives in an unmanaged schema (ADR 0024 Decision 2 and invariant 3). Migrations never create, alter or drop it. A managed column, cast or function may use it. An undeclared type in an unmanaged schema is `UndeclaredType`, with ADR 0024's hint "declare objects that another tool owns with DECLARE EXTERNAL".
- **Language service (invariant 8).**
  - Core gains the symbol kind `type` and the unresolved-name context `type`.
  - `CREATE TYPE` and `DECLARE EXTERNAL TYPE` declare the key `["pg_type", schema, name]`, with kind `type`, a `nameKey` and the namespace as `scope`, so the name is renamable. Completion in type positions belongs to the editor autocomplete roadmap.
  - References: column types, cast targets, argument and result types, `ALTER TYPE` targets and external column types. Each is a reference with the name as `selection`. An unresolved user type name is a `SchemaNameUse` with the context `type`, and rename refuses it.
  - Renaming a type rewrites every reference, quoted when needed (`"Role"`). The diff then sees a removed and an added enum, and the decision file offers the rename (Decision 2).
  - Outline: a top-level `type` symbol with the detail `enum`, before the relations, as in the canonical order.
  - Labels are data, not names. They are neither declarations nor references, and renaming a label is a text edit followed by a value-rename decision.

## Decision 4 — Migrations

**Statements.**

- `CREATE TYPE schema.name AS ENUM (…)`, `DROP TYPE schema.name` (never `IF EXISTS` or `CASCADE`), `ALTER TYPE schema.name RENAME TO new`, `ALTER TYPE schema.name RENAME VALUE 'a' TO 'b'`, and `ALTER TYPE schema.name ADD VALUE 'x' [BEFORE 'y']`. `IF NOT EXISTS` is never written.
- **Positions.** `AlterEnum` first maps the before labels through the value renames. It then adds the missing labels in after order. Each one is written `BEFORE` the next after-order label that already exists by then, or appended without a position when none follows. PostgreSQL accepts a position relative to a value added earlier in the same transaction (P2), and gives the planned order (P3: `enumsortorder` 0, 1, 1.25, 1.5, 2, 3; `ORDER BY` follows it, not OID order).

**Phases.** ADR 0004 Decision 2, as amended by ADRs 0022, 0023, 0026 and 0027, gains two phases:

1. **Phase 2d (new): enum types**, after phase 2c (drop triggers) and before phase 3, in this order:
   1. `RENAME TO` for renamed enums;
   2. `RENAME VALUE`;
   3. `CREATE TYPE` for added enums, by key;
   4. `ADD VALUE`.

   Renames come first so that an added enum or label can take a freed name. Every later phase can then use the after enums, since enums depend only on namespaces (phase 2). These statements take only an `ExclusiveLock` on the type, and no table lock (P2, P10).

2. **Phase 9c (new): drop removed enums**, after phase 9b (drop removed functions) and before phase 10. By then every dependent that PostgreSQL records (P5: columns, defaults, `CHECK` constraints and function signatures, all `deptype 'n'`) is gone:
   - views (phase 3), indexes (phase 4) and constraints (phases 5 and 6);
   - tables (phase 7);
   - functions (phases 7c and 9b);
   - columns dropped or retyped (phases 6a and 9).

   Triggers whose `WHEN` casts to the enum were dropped in phase 2c.

**Renames are carried, not rebuilt.**

- PostgreSQL carries a type rename into column types and function signatures (P4: `format_type` follows `RENAME TO` and `SET SCHEMA`).
- It carries a value rename into defaults, `CHECK` constraints, index predicates and view queries (P4: each deparses with the new label).
- So the dialect's `applyRenames` maps enum references and the literals that Decision 3 resolves through the migration's enum and value renames. An object equal modulo those renames is unchanged: no `SET DEFAULT`, no rebuilt view, index or constraint.
- Core pairs functions by `functionKey`, which includes the signature. So the dialect's lowering pairs a removed and an added function whose keys are equal modulo enum renames. It treats them as one function, kept or replaced in place, and never drops and recreates them.

**Value removal and reordering are refused, with a way forward.** PostgreSQL cannot drop a label (P3). The two refusals are `UnsupportedEnumValueRemoval` (a removed label, or a `drop` answer) and `UnsupportedEnumValueOrder` (kept labels in another relative order). Their message gives the way forward: "PostgreSQL cannot remove or reorder the values of public.status. Declare the wanted values under a new type name: the migration creates it, converts the columns through text (rows holding a removed value make it fail), and drops public.status. A later migration can rename the new type back." That path is explicit, and its cost shows in the migration's warnings (below). Rewriting under the same name automatically was rejected (see [Rejected alternatives](#rejected-alternatives)).

**Retyping a column to or from an enum** (`ColumnChanged` with `dataType`) is accepted when the array dimension count is unchanged:

- **Enum to another enum, or text-like to an enum** (`text`, `character varying`, `character`): `ALTER COLUMN c TYPE e2 USING c::text::e2`, or `USING c::text[]::e2[]` for arrays. There is no cast between enums or from text without `USING` (P6). A `TypeConversion` warning says that rows whose value is not a label of `e2` make the migration fail, and that the table and its indexes are rewritten under an `ACCESS EXCLUSIVE` lock (P6: file nodes change; locks on the table, its indexes and its primary key). Dependents are handled as follows:
  - **default:** dropped in phase 6a and set again in phase 9 (P6: "default for column cannot be cast automatically");
  - **`CHECK` constraints, index predicates and index expressions that read the column:** dropped in phases 4 and 6 and recreated in phases 11 and 12. PostgreSQL re-parses them against the new type and fails: "operator does not exist: st2 <> st" (P6);
  - **views:** they already rebuild through phase 3 (P6: "used by a view or rule");
  - **triggers:** they already rebuild through phase 2c (ADR 0027 rule 3).
- **Enum to text-like:** `ALTER COLUMN c TYPE text` without `USING`, through the automatic I/O conversion to string types (P6, including `varchar(5)`). Narrowing gets the existing `TypeConversion` warning. Whether a default `'a'::st` converts without being dropped is a hypothesis that the retyping slice confirms; it drops and sets the default again otherwise.
- **Any other pair involving an enum:** `UnsupportedTypeChange`, as today.

**The `ADD VALUE` transaction restriction (invariant 4).** A label added by `ADD VALUE` cannot be used before the transaction commits. PostgreSQL refuses the following with "unsafe use of new value … New enum values must be committed before they can be used" (P2):

- a cast of it, and inserting it;
- a default that uses it;
- a `CHECK` constraint, a partial index or a view that uses it;
- a `LANGUAGE sql` function whose body uses it.

Existing labels stay usable in the same transaction, a renamed label is usable at once (P4), and labels of a type created in the same transaction are usable (P2). The plan therefore refuses, rather than splitting:

- **`NewEnumValueUsed`**: an expression that the migration writes, in a new or rebuilt object, has a literal that Decision 3 resolves to a label added by `ADD VALUE` in the same migration. The message is "value 'archived' added to public.status cannot be used in the same migration (default of public.ticket.status): PostgreSQL requires the new value to be committed first. Generate and apply a migration that adds the value, then a second one that uses it". Retyping a column to an enum that gains labels in the same migration is refused the same way, because rows may hold the new label.
- **Not detected:** a use inside a `LANGUAGE sql` function body, which is opaque (invariant 5). The apply fails atomically with PostgreSQL's hint. The README documents the same two-migration remedy.

Splitting one migration into two transactions would break "one migration, one transaction". Non-transactional steps and their partial-failure rules belong to PGA-10, which may revisit this.

**Transactions.** `CREATE TYPE`, `ADD VALUE`, `RENAME VALUE`, `RENAME TO` and `DROP TYPE` all run in a transaction block on PostgreSQL 18 and roll back (P2, P10). No opt-in is needed.

**Down migrations** use the same rules on the reversed models:

- the down plan of an added label is a removal, so it is unavailable, with the refusal as its reason (the CLI writes `-- uncutsql-down unavailable: …`, `libs/cli/src/workflow.ts:101-105`);
- created, dropped and renamed enums, and renamed labels, reverse normally.

**Script format.** The driver accepts the leading keywords `CREATE TYPE`, `ALTER TYPE` and `DROP TYPE`. `ALTER TYPE` is accepted as a whole, as `ALTER TABLE` is. A hand-written `ALTER TYPE … OWNER TO` then appears as drift or as a later refusal, not as a filtered keyword. This contract change is recorded under the migration script format and breaking changes of `libs/postgresql/DEVELOPMENT.md`.

## Decision 5 — Driver: introspection, comparison and drift

- **Rows read.** Enum types (`typtype = 'e'`) in managed namespaces that no extension owns. Labels come from `pg_enum` ordered by `enumsortorder`, which is fractional after `BEFORE`/`AFTER` and differs from OID order (P3). Empty enums need an outer join. The `types` refusal query (`inspect.ts:338-350`) excludes enums. Domains, base, range and multirange types and collations keep their refusals.
- **Column, signature and default types.** The driver reads a column's type from `atttypid`, and an array's element from `pg_type.typelem`. An enum becomes `{ kind: "enum", schema, name, dimensions }` from `pg_type` and `pg_namespace`, without parsing `format_type`, which quotes and qualifies (P1, P9: `public."Role"`, `"My App"."Mixed Type"` under `search_path = pg_catalog`). Function signatures do the same. Defaults and `CHECK` text keep their existing reduction (ADR 0004, "Live introspection", item 1), since `pg_get_expr` adds casts (P7: `'a'::public.st`, `'{a,b}'::public.st[]`).
- **Refused by name** (invariant 2): an enum type owned by an extension ("type public.x is owned by extension y"; no catalog extension provides one, as a hypothesis the driver slice checks).
- **Enums outside the managed scope.** A managed column of an enum in an unmanaged schema reads as a reference to it. The canonical comparison matches it with the declared external enum.
- **Canonical form.** `canonicalDatabaseSchema` includes enums sorted by key, with labels compared exactly, in order.
- **Fingerprint.** A new `enums` entry has one row per managed enum: schema, name and labels in sort order. It holds no OIDs and no `enumsortorder` values, so equal orders compare equal. Column types in the `columns` entry already show a type rename.
- **History rows.** `laterEntries` gains `enums`, and a row without the entry decodes it as empty. Before PGA-04, introspection refused every enum in the managed scope, so older rows report no drift. A driver older than this change still refuses enums at introspection. The fingerprint format change is recorded under breaking changes in `libs/postgresql-driver/DEVELOPMENT.md`.
- **`isNonempty`** also counts enums: a database whose `public` schema holds only an enum type is not empty.
- **Apply-time check.** ADR 0024 Decision 5 gains external enums: a type with the declared schema and name exists, is an enum, and has exactly the declared labels in sort order. A label added by the type's owner fails the check until the declaration is updated, because generated code and literal checks rely on the list.
- **Drift** detects a label added, renamed or reordered by hand, and a type created, renamed or dropped outside UncutSQL.
- **Invariant 7.** Extract (PGA-11) writes enums through `fromDatabaseSchema`, with labels in `enumsortorder` order. Folding `ADD VALUE` gives that order (Decision 1), so a schema written with `BEFORE`/`AFTER` and its extract model the same labels.

## Decision 6 — Semantic contract and code generation

**The refinement.** The `text` domain gains an optional closed value set:

```ts
export type SemanticValueDomain =
  | { readonly kind: "decimal" | "integer" | "real"; … }
  | { readonly kind: "binary" | "boolean" | "date" | "json" | "opaque" | "time" | "timestamp" }
  | {
      readonly kind: "text";
      /**
       * The only non-null values the type allows, in the type's order: unique, compared exactly,
       * possibly empty. Absent: any text.
       */
      readonly values?: readonly string[];
    }
  | …;
```

- **A refinement of `text`, not a new kind.** An enum value is text to every client. Consumers that ignore `values` stay correct, and a nested domain (`list`, `struct`, `map`) carries it without change. ADR 0011 rejected a new `enum` kind for that reason.
- **Equality** stays structural, as for every domain: two text domains are equal when both lack `values`, or both have the same labels in the same order. Equivalent PostgreSQL, MySQL and DuckDB enums therefore have equal domains.
- **Consumers (invariant 6).** Each fills `declared` and `possibleValues` with the refined domain:
  - **PostgreSQL** managed and external enums, with `enforcement: "enforced"`. PostgreSQL arrays stay `opaque` (`column-type.ts:109-112`), so `status[]` gets no values until arrays become lists (ADR 0015 follow-up). That limit is documented;
  - **MySQL `enum`**, under ADR 0011's asserted server settings (strict `sql_mode`). In other modes MySQL stores `''` for an invalid value, which the contract already excludes by assumption. Whether the model holds the labels MySQL returns (MySQL strips trailing spaces) is a hypothesis that the MySQL change confirms natively;
  - **DuckDB `ENUM`**, also nested, for example in a `list`.

  MySQL `set` stays plain `text`: its values are comma-joined subsets, not members. A set domain would be a new kind.

- **Resolvers.**
  - PostgreSQL: `resolveColumnType` receives the model's managed and external enums, since an enum reference does not carry its labels.
  - PostgreSQL usable defaults (`columns.ts:185-240`): a string literal, or a cast of one to the column's enum, is usable on an enum column. Decision 3 guarantees that it is a label.
  - MySQL and DuckDB already check membership (`mysql/…/columns.ts:310-311`, `duckdb/…/columns.ts:233-234`).
- **Mapper.**
  - The decoder accepts `values` on `text`.
  - A `text` domain with `values` maps to a union of string `literal` atoms in the type's order, deduplicated with the other domains. With no labels and no NULL, it is `typescript-empty-domain`, as today.
  - Precedence: a column override first, then the literal union, then `types.byKind.text` and the default `string`. The literal union comes before the kind policy because it is strictly more precise, and existing `byKind.text` profiles usually meant free text.
  - A new profile option `types.allowedValues: "literals" | "kind"` (default `"literals"`) lets a project keep the previous output: `"kind"` ignores `values` and applies the kind policy.
  - The mapper reads only `values`, never a dialect (invariant 6).
- **Generators.** Kysely prints `"free" | "pro"` and Effect SQL prints the literal schema it already prints for `literal` atoms. Neither generator changes, and the application contract stays at version 2. The semantic slice verifies the printed output.
- **Compatibility.** Existing profiles decode unchanged. Generated types of MySQL and DuckDB enum columns change from `string` to literal unions, which can break application code that writes arbitrary strings. This is recorded as a breaking change in `docs/codegen.md` and the TypeScript package's `DEVELOPMENT.md`, with `allowedValues: "kind"` as the opt-out.

## Decision 7 — Demo and closure

- **Schema.** `apps/demo/examples/codegen-postgresql/schema/accounts.uncut.sql` gains `CREATE TYPE account_plan AS ENUM ('free', 'pro')` and `plan account_plan NOT NULL DEFAULT 'free'`, the PostgreSQL twin of the MySQL and DuckDB demos' `plan enum('free', 'pro')` (`apps/demo/examples/codegen-mysql/schema/accounts.uncut.sql:7`). The checked-in outputs of all three dialects then type `plan` as `"free" | "pro"`, and `apps/demo/tests/codegen-*.test.ts` assert that the three are identical.
- **Native acceptance test** in `apps/demo/tests/postgresql.test.ts`, through the CLI:
  1. Generate and apply the schema, and insert an account with plan `'pro'`.
  2. Generate from a copy that adds `'team'` and makes it the default. Generation fails with `NewEnumValueUsed`, naming the default.
  3. Generate from a copy that only adds `'team'` after `'pro'` and `'trial'` before `'free'`. The script has two `ADD VALUE` statements and no table statement. Apply it, then insert `'team'` in a later transaction. `ORDER BY plan` gives `trial, free, pro, team`.
  4. Generate and apply the copy from step 2, now that the value is committed.
  5. Remove `'trial'`. Generation fails with `UnsupportedEnumValueRemoval` and its way forward.
  6. Add a label by hand, then run `apply`. It reports drift in `enums`.
- **Corpus acceptance** is recorded per ADR 0019 Decision 4. `CREATE TYPE … AS ENUM`, quoted type names and the `ALTER TYPE … ADD VALUE` form should leave the blocking list. `dittofeed`'s `DO` blocks and `pagila`'s other forms keep those schemas blocked, so the rate may stay at 1 of 15.

## Decision 8 — Implementation slices

Each slice is one session with green validation. A slice that changes what the PostgreSQL parser accepts regenerates the [corpus report](../postgresql-corpus-report.md), which `pnpm check` verifies.

| Slice     | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Tests                                                                                                                                                                                                                                                                                                                                                                  | Documentation                                                                                                                                                                  | Depends on                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| PGA-04-2  | Core (Decision 2): `DatabaseEnum`, `enums` and `externals.enums`, strict decoding, `DuplicateEnum`, `DuplicateEnumValue`, namespace checks, diff (`EnumAdded`, `EnumRemoved`, `EnumRenamed`, `EnumChanged` with value renames), procedures and their reversal, enum and value questions in the decision file, symbol kind and name context `type`. Named refusals in SQLite, MySQL and DuckDB. PostgreSQL refuses enums by name until PGA-04-4. `libs/core/src/model.ts`, `decode.ts`, `diff.ts`, `migration.ts`, `decisions.ts`, `language-service.ts`, `index.ts`; `libs/{sqlite,mysql,duckdb}/src/database.ts` and lowering | Core unit tests: decoding, validation, diff pairing, renames by decision, nested value questions after a type rename, down reversal, an older decision file. Refusal tests in the three dialects. Existing suites pass unchanged                                                                                                                                       | `libs/core/DEVELOPMENT.md` (model, decision format, breaking changes), `libs/cli/README.md` (enum questions)                                                                   | —                                       |
| PGA-04-3  | Syntax (Decision 1, without the model): user type names in the type-name codec (quoted, qualified, arrays, no modifiers) with the closed list of out-of-subset built-in names; `CREATE TYPE … AS ENUM`, `ALTER TYPE … ADD VALUE` and `DECLARE EXTERNAL TYPE` members; fixed-point formatting; named rejections (`DROP TYPE`, other `ALTER TYPE` actions, `IF NOT EXISTS`, other `CREATE TYPE` forms). `toDatabaseSchema` refuses enums by name until PGA-04-4. `libs/postgresql/src/codecs/type-name.ts`, new `create-type.ts`, `declare-external.ts`, `schema.ts`                                                             | Codec tests for each form and the corpus spellings (Drizzle's qualified quoted names without a space before the list, Prisma's quoted names, pg_dump's one label per line, lower case, `E''` and doubled quotes); casts and array casts in expressions; each rejection with its message and location. A native test asserting the built-in name list against `pg_type` | `libs/postgresql/DEVELOPMENT.md` (syntax, rejections); corpus report                                                                                                           | —                                       |
| PGA-04-4  | Model and references (Decision 3): `toDatabaseSchema` enums, `ADD VALUE` folding, `{ kind: "enum" }` references in columns, casts, signatures and externals, `public` resolution; `fromDataType`/`toDataType`/`dataTypeLabel`; diagnostics (`UndeclaredType`, `DuplicateType`, `ShadowedTypeName`, `DuplicateEnumValue`, `InvalidEnumValue`, `UnknownEnumValue` in each position); external enums; `enum_ops`; `fromDatabaseSchema` canonical output and order                                                                                                                                                                 | Model unit tests per diagnostic and position, folding positions (P3), external enums, `enum_ops` normalization. A native test that the canonical output of the conformance fixtures, applied, gives the same labels in `enumsortorder` and the same `format_type`                                                                                                      | `libs/postgresql/README.md` (enums accepted, limits), `DEVELOPMENT.md`; [adoption record](../postgresql-adoption.md) with the corpus rate; corpus report                       | PGA-04-2, PGA-04-3                      |
| PGA-04-5  | Language service (Decision 3): type declarations, outline, references in type positions, `type` unresolved names, rename through quoted and qualified references                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `libs/postgresql/tests/language-service*.test.ts`: definition, references, outline, rename and unresolved cases                                                                                                                                                                                                                                                        | `libs/postgresql/DEVELOPMENT.md` (language service)                                                                                                                            | PGA-04-4                                |
| PGA-04-6  | Migrations of enum objects (Decision 4): phases 2d and 9c, `ADD VALUE` positions, `RENAME VALUE` and `RENAME TO` from decisions, `UnsupportedEnumValueRemoval`, `UnsupportedEnumValueOrder`, `NewEnumValueUsed`, `applyRenames` with enum and value renames, function pairing modulo renames, down plans, `canonicalDatabaseSchema` enums; driver script keywords. `libs/postgresql/src/migration/*.ts`, `libs/postgresql-driver/src/script.ts`                                                                                                                                                                                | Plan and lowering tests per rule. Native pairs: add values with `BEFORE`/`AFTER` then insert in a later transaction; add and use in one migration (refused); rename a value used by a default, a `CHECK`, a partial index and a view (no rebuild); rename a type used by a function signature; drop a type after its last column; rollback on failure                  | `libs/postgresql/DEVELOPMENT.md` (phases, script format, breaking changes), `README.md` (enum migrations, the two-migration rule)                                              | PGA-04-4                                |
| PGA-04-7  | Retyping through enums (Decision 4): `USING c::text::e2` and arrays, `DROP`/`SET DEFAULT` around it, rebuilt `CHECK` constraints, index predicates and expressions, enum to text without `USING`, warnings, refusal of retyping to an enum that gains labels in the migration                                                                                                                                                                                                                                                                                                                                                  | Native pairs: enum to enum with a default, a `CHECK`, a partial index and a view; text to enum; enum to text and `varchar(n)`; a row that fails the conversion rolls back; the way forward of a removal end to end (new type, retype, drop, later rename back)                                                                                                         | `libs/postgresql/DEVELOPMENT.md`, `README.md` (retyping, locks and rewrite)                                                                                                    | PGA-04-6                                |
| PGA-04-8  | Driver (Decision 5): enum introspection by `enumsortorder`, type references from `atttypid`, extension-owned refusal, `enums` fingerprint entry, `laterEntries`, `isNonempty`, external enum apply-time check. `libs/postgresql-driver/src/inspect.ts`, `catalog.ts`, `history.ts`, `index.ts`, `externals.ts`                                                                                                                                                                                                                                                                                                                 | Native round trips (quoted, qualified, empty, `BEFORE`/`AFTER` orders, arrays, signatures); drift on added, renamed and reordered labels and on a renamed type; an old history row without the entry and no drift; external enum check passing and failing                                                                                                             | `libs/postgresql-driver/README.md` (enums introspected, external enums), `DEVELOPMENT.md` (fingerprint, breaking changes)                                                      | PGA-04-6                                |
| PGA-04-9  | Semantic contract (Decision 6): `values` on `text` in `libs/core/src/semantic.ts`; MySQL `enum` and DuckDB `ENUM` resolvers; mapper decoding, literal unions, `types.allowedValues`; generator output checks; regenerated MySQL and DuckDB demo outputs                                                                                                                                                                                                                                                                                                                                                                        | Mapper unit tests (order, deduplication, empty set, precedence, `allowedValues: "kind"`, nested lists); MySQL and DuckDB resolver tests; Kysely and Effect output tests; demo codegen tests                                                                                                                                                                            | `docs/codegen.md` (literal unions, breaking change, opt-out), `libs/typescript/README.md`, `DEVELOPMENT.md`; ADR 0011 and 0015 follow-ups marked done in their package records | —                                       |
| PGA-04-10 | PostgreSQL semantic resolution (Decision 6): enum domains for managed and external enums, usable enum defaults, arrays still opaque                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Resolver tests; a test that a PostgreSQL enum and an equivalent MySQL `enum` resolve to equal domains                                                                                                                                                                                                                                                                  | `libs/postgresql/DEVELOPMENT.md` (semantic resolution)                                                                                                                         | PGA-04-4, PGA-04-9                      |
| PGA-04-11 | Demo and closure (Decision 7): demo schema, regenerated outputs, the native acceptance test; corpus acceptance per [ADR 0019](0019-postgresql-adoption-priorities.md) Decision 4                                                                                                                                                                                                                                                                                                                                                                                                                                               | `apps/demo/tests/postgresql.test.ts` acceptance; `apps/demo/tests/codegen-*.test.ts` identical `plan` unions                                                                                                                                                                                                                                                           | `apps/demo/README.md` (the enum pattern); `docs/postgresql-adoption.md` milestone record; roadmap ticks                                                                        | PGA-04-5, PGA-04-7, PGA-04-8, PGA-04-10 |

PGA-04-2, PGA-04-3 and PGA-04-9 can run in parallel. After PGA-04-4, so can PGA-04-5, PGA-04-6 and PGA-04-10. Extract (PGA-11), comments on types (PGA-09), and ranges and domains (PGA-15 candidates) are not planned here.

## Native probes

PostgreSQL 18.7 (`aarch64-apple-darwin`) was probed through the native harness that the driver tests use (`libs/postgresql/tests/native/server.ts`, embedded `embedded-postgres` 18.7). Each probe ran in a fresh database created from `template0`, as superuser. The probe script is not part of the repository. Its catalog queries read `pg_type`, `pg_enum`, `pg_attribute`, `pg_attrdef`, `pg_constraint`, `pg_depend`, `pg_opclass`, `pg_locks` and `pg_relation_filenode`.

| #   | Probe                                     | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Create forms, names and labels            | Accepted: unquoted, quoted (`"Role"`), qualified and quoted (`"app"."Kind"`), empty `()`, the empty label `''`, a 63-byte label, `' a '`, `'A'` and `'a'` in one type, a type named like a sequence, a type named `text` in `public`. A 70-character name is truncated to 63 with a notice. Errors: `('a', 'a')` violates `pg_enum_typid_label_index`; a 64-byte label "invalid enum label"; a type named like a table "type … already exists"; `CREATE TYPE IF NOT EXISTS` syntax error; `status(3)` "type modifier is not allowed for type". Every enum has an array type `_name`. `format_type` writes `status`, `"Role"`, `app."Kind"`, `status[]` (also for `status[][]`, with `attndims` 2) and `empty`; under `search_path = pg_catalog`, `public.status` and `public."Role"`, while a `text` column stays `text`. Inserting `'B'` into `status` and `'a'` into the empty enum: "invalid input value for enum".                          |
| P2  | `ADD VALUE` and its use                   | `ADD VALUE` runs inside a transaction block and takes only an `ExclusiveLock` on the type, with no table lock. In the same transaction, existing labels insert and compare normally, but `'c'::status`, inserting `'c'`, `SET DEFAULT 'c'`, `CHECK (s <> 'c')`, a view and a partial index on `'c'`, and a `LANGUAGE sql` function returning `'c'::status` each fail: "unsafe use of new value "c" of enum type status", hint "New enum values must be committed before they can be used". A `plpgsql` body using it is accepted. A failure under a savepoint keeps the added value. After `COMMIT`, the next transaction inserts `'c'` and sets it as default. `ROLLBACK` removes an added value. A type created in the same transaction accepts `ADD VALUE` and immediate use (`'b'::fresh`, `DEFAULT 'b'`). `ADD VALUE 'e' AFTER 'd'`, where `'d'` was added in the same transaction, is accepted.                                           |
| P3  | `BEFORE`, `AFTER`, `enumsortorder`        | From `('a', 'c')`: `'b' BEFORE 'c'`, `'a2' AFTER 'a'`, `'z'`, `'0' BEFORE 'a'` give `enumsortorder` 0, 1, 1.25, 1.5, 2, 3. OID order is `a, c, b, a2, z, 0`, and `enum_range` and `ORDER BY` follow the sort order. Errors: adding `'a'` again "already exists" (`IF NOT EXISTS` gives a notice); `BEFORE 'missing'` "is not an existing enum label"; `DROP VALUE` "dropping an enum value is not implemented".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| P4  | `RENAME VALUE`, `RENAME TO`, `SET SCHEMA` | A renamed label is usable at once in the same transaction (cast, insert, `SET DEFAULT`). Stored rows read the new label. The default, `CHECK`, view and partial index deparse with it (`'a2'::st`, `CHECK ((s <> 'b'::st))`, `WHERE (s = 'a2'::st)`). Renaming to an existing label "already exists"; an unknown label "is not an existing enum label". After `RENAME TO st_renamed` the column's `format_type` is `st_renamed` and the array type `_st_renamed`. After `SET SCHEMA app` it is `app.st_renamed`. `RENAME VALUE` rolls back.                                                                                                                                                                                                                                                                                                                                                                                                     |
| P5  | Dependents                                | `DROP TYPE` fails ("other objects depend on it") while a column, a function argument, or a default casting to it exists. `pg_depend` records `deptype 'n'` from the column's relation, the default (`pg_attrdef`), a `CHECK` casting to it (`pg_constraint`) and the function (`pg_proc`). Dropping the column and then the type in one transaction succeeds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| P6  | Retyping through a new type               | With 1000 rows: `ALTER COLUMN s TYPE st2` "cannot be cast automatically" (hint `USING s::st2`). `USING s::text::st2` with a default: "default for column cannot be cast automatically". After `DROP DEFAULT`, it succeeds. It holds `AccessExclusiveLock` on the table, its index and its primary key, and changes the table's and index's file nodes (a rewrite). Then `SET DEFAULT 'd'` and an array `USING arr::text[]::st2[]` succeed in the same transaction. Text to enum needs `USING tx::st2`. Enum to `text` and to `varchar(5)` succeed without `USING`. A row whose value is missing from the target fails: "invalid input value for enum small". A `CHECK (s <> 'c')` and a partial index `WHERE s = 'a'` make the retype fail: "operator does not exist: st2 <> st". A view: "cannot alter type of a column used by a view or rule". An index on `(s::text)` is refused: "functions in index expression must be marked IMMUTABLE". |
| P7  | Casts and defaults deparsed               | `pg_get_expr` writes `'a'::st` for `'a'`, `'b'::st` and `CAST('a' AS st)`; `'OWNER'::"Role"`; `'it''s'::app."Kind"`; `'{a,b}'::st[]`; `ARRAY['a'::st]`; `ARRAY[]::st[]`; `('a'::st)::text`; `('a'::character varying)::st`. `CHECK (s IN ('a', 'b'))` becomes `s = ANY (ARRAY['a'::st, 'b'::st])`. A view writes `'b'::st` and `(s)::text`. Under `search_path = pg_catalog` every public type is qualified (`'a'::public.st`). Errors: a default, a `CHECK` literal or a case variant outside the labels "invalid input value for enum st"; `DEFAULT 'a'::text` "is of type st but default expression is of type text".                                                                                                                                                                                                                                                                                                                        |
| P8  | `enum_ops` and operators                  | `USING btree (s enum_ops)` and `USING hash (s enum_ops)` are accepted, and `pg_get_indexdef` omits the class, which is the default of both methods (`opcintype` `anyenum`). Errors: `enum_ops` on a `text` column "does not accept data type text"; with `gin` "does not exist for access method". Comparing two enum types, or an enum with `text`, "operator does not exist". `s = 'a'` resolves the literal to the enum, and `IN ('a', 'zz')` fails on `'zz'`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| P9  | Quoted and qualified names                | `format_type` gives `st`, `"Role"`, `app.kind`, `"My App"."Mixed Type"`, `"select"`, `st[]`, `app.kind[]`. Under `search_path = pg_catalog`, public types are qualified (`public."select"`). Function signatures deparse the same way (`x public.st, y app.kind[]`, result `public."Role"`). An unquoted `ST` resolves to `st`; `"ST"` and `role` (for `"Role"`) do not exist.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| P10 | Transactions and locks                    | `CREATE TYPE`, `ADD VALUE`, `RENAME VALUE` and `RENAME TO` in one transaction hold only object locks on types and no table lock, and `ROLLBACK` restores everything. `DROP TABLE` then `DROP TYPE` in one transaction removes the type and its array type.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

## Rejected alternatives

- **A general `types` kind with an opaque definition.** Core could not ask value-rename questions, and every future type kind would share one diff.
- **Enum references with the extension-type shape `{ name, schema }`.** `fromDataType`, the encoder and the resolver could then not tell an enum from a catalog type without the whole model.
- **Rewriting under the same name to remove or reorder labels.** The steps would be: create a temporary type, convert every dependent column, drop the old type, rename the new one, and rebuild defaults, constraints, indexes and views. That is a hidden full-table rewrite under `ACCESS EXCLUSIVE` locks (P6), and it fails on data. The explicit path through a new type name shows the same cost in warnings, and the user chooses it.
- **Splitting a migration in two transactions when it adds and uses a value.** That breaks invariant 4's "one migration, one transaction" before PGA-10 defines partial failure and resumption.
- **Inferring value renames by position.** No candidate is chosen automatically in the decision file, and a wrong guess silently relabels data.
- **A new `enum` semantic kind.** Every consumer and profile would need a case for it. A refinement of `text` stays correct for consumers that ignore it (ADR 0011).
- **MySQL `set` as allowed values.** A `set` column holds comma-joined subsets, not single members.
- **Folding `RENAME VALUE` and `RENAME TO` in schema files.** They describe history, not an end state. Renames come from the decision file.
- **Accepting a shadowing type name such as `public.text`.** The file would declare a type that unqualified references never reach (P1).

## Consequences

- PostgreSQL schema files gain `CREATE TYPE … AS ENUM`, out-of-line `ALTER TYPE … ADD VALUE`, `DECLARE EXTERNAL TYPE`, and quoted and qualified user type names in columns, casts, arrays and function signatures. `enum_ops` is accepted. `DROP TYPE`, the other `ALTER TYPE` actions, and composite, range, base and shell types stay rejected by name.
- Core gains `enums`, `externals.enums`, four enum procedures, enum questions in the decision file, and the symbol kind and name context `type`. Locks and decision files with enums cannot be read by older CLIs. SQLite, MySQL and DuckDB refuse enum models by name.
- Migrations create, rename and extend enums in phase 2d and drop them in phase 9c. Renames carry through dependents without rebuilds. Labels cannot be removed or reordered in place: the way forward is a new type and a converting retype, which rewrites tables. A migration that adds a value cannot use it, so adding then using takes two migrations.
- The script format gains three leading keywords, and the fingerprint an `enums` entry. Both are recorded breaking changes, and older history rows report no drift.
- The semantic contract gains `values` on `text`, filled by PostgreSQL enums, MySQL `enum` and DuckDB `ENUM`. Generated types for those columns become literal unions, a breaking change with the opt-out `allowedValues: "kind"`.
- New diagnostics:
  - core: `DuplicateEnum` and `DuplicateEnumValue`;
  - PostgreSQL dialect: `UndeclaredType`, `DuplicateType`, `ShadowedTypeName`, `InvalidEnumValue`, `UnknownEnumValue`, `UnsupportedEnumValueRemoval`, `UnsupportedEnumValueOrder` and `NewEnumValueUsed`;
  - driver: the refusal of extension-owned enums and the external enum check.
- Limits:
  - PostgreSQL arrays of enums stay `opaque` in the semantic contract;
  - the dialect does not type general expressions, so comparing different enums fails only when the migration runs;
  - a new label used in a `LANGUAGE sql` body is caught by PostgreSQL, not by planning;
  - MySQL `set` keeps plain `text`.
