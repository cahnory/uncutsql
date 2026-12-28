# ADR 0024 — PostgreSQL managed scope and external objects

**Accepted (PGA-02-1, 2026-12-02).** This ADR decides how PGA-02 limits UncutSQL to the schemas it manages and lets schema files reference objects that others own. It covers the configuration, the declaration syntax, the core model, introspection and drift, the apply-time check, code generation and the implementation slices. Statements marked P*n* come from the native probes on PostgreSQL 18.7 recorded in [Native probes](#native-probes). Others are hypotheses that the slice implementing them confirms natively.

## Context

- **Core.** `DatabaseSchema` has optional `functions`, `namespaces`, `sequences`, `triggers` and `views` (`libs/core/src/model.ts:120-130`). `DatabaseNamespace` (`model.ts:113-118`) is the only scope notion: "Absent means namespaces are not declared and no namespace check runs". There is no external-object concept. `validateDatabase` (`libs/core/src/diff.ts:140`) reports `UndeclaredNamespace` for objects outside the declared namespaces (`diff.ts:279`).
- **Dialect contract.** `Dialect` (`libs/core/src/dialect.ts:9-45`) takes no options: `toDatabaseSchema(ast, side)` sees only the schema files. The PostgreSQL record starts from `{ namespaces: [public], tables: [] }` (`libs/postgresql/src/dialect.ts:29-30`).
- **CLI config.** `UncutConfig` (`libs/cli/src/config.ts:20-33`) has `dialect`, `driver`, `schema`, `migrations`, `decisions`, `generators` and `mappers`, with a JSON Schema in `libs/cli/schemas/config.schema.json`. There is no managed-schemas setting. The language service also reads this config to select the dialect ([ADR 0006](0006-language-service-dialect-selection.md) Decision 2).
- **CLI commands.** `apply`/`up` and `down` open a database. `verify` checks the migration chain and lock without one (`libs/cli/src/commands/verify.ts`). There is no separate drift command: `apply` with nothing pending verifies the live schema against the last snapshot and the lock (`libs/cli/src/apply.ts:142-179`).
- **PostgreSQL dialect.**
  - The statement dispatch accepts only `CREATE` and `ALTER` (`libs/postgresql/src/codecs/schema.ts:157-200`).
  - `CREATE SCHEMA` adds a namespace, and objects in a schema that no earlier `CREATE SCHEMA` declares get `UndeclaredNamespace` (`libs/postgresql/src/database.ts:486-492`, `:524-530`, `:566-595`, `:608-614`).
  - `UndeclaredTable` exists only for indexes, `ALTER TABLE` and sequence owners (`database.ts:387`, `:683`, `:847`).
  - Checked for this ADR with the dialect's parser: `REFERENCES auth.users (id)`, `REFERENCES users (id)` with no `users` declared, and `CREATE VIEW v AS SELECT id FROM auth.users` all map without a diagnostic. Only an implicit referenced column list fails later, in `canonicalDatabaseSchema`, as `UnresolvedReference` (`libs/postgresql/src/migration/canonical.ts:113-124`). This silent acceptance is against invariant 2.
  - The language service declares tables, columns and functions (`["pg_proc", schema, name]`, `libs/postgresql/src/language-service.ts:52`) and references them from foreign keys and views (`:148-151`, `:210-224`).
  - The semantic resolver marks a foreign key to an undeclared table `missing-target` (`libs/postgresql/src/semantic/keys.ts:168`, `:271`). The generators do not read foreign keys.
- **Driver.**
  - Every catalog query is filtered by `userNamespace`: every schema except `pg_*`, `information_schema` and the session's temporary schema (`libs/postgresql-driver/src/inspect.ts:29-31`). The same filter scopes the catalog fingerprint (`libs/postgresql-driver/src/catalog.ts:18-128`).
  - The history table is `public.__uncutsql_migrations` (`inspect.ts:25-27`, `libs/postgresql-driver/src/history.ts:21-32`). It is excluded with `notHistory` (`inspect.ts:33-35`). Each row records the canonical live model and the fingerprint (`history.ts:66-72`). The empty state is `public` only (`history.ts:45-64`).
  - `runMigrations` (`libs/postgresql-driver/src/index.ts:191-344`) works in one transaction per migration. Each transaction verifies the live model and the fingerprint against the tip row (`:264-276`), executes the script (`:295`), inspects again and records it (`:296-312`). It compares against `desired`, the lock's model, after the last migration (`:309-311`). A database without history must be empty: `isNonempty` (`:69-72`) counts any namespace other than `public`.
  - Extension-owned functions are refused by name (`inspect.ts:120-122`, `:720-736`, `:918`; PGA-06-7). Other unsupported objects in `pg_class`, `pg_type`, `pg_collation`, `pg_policy`, `pg_rewrite` and `pg_trigger` are refused by name (`inspect.ts:869-930`). `pg_operator`, `pg_opclass`, `pg_opfamily`, `pg_ts_*`, `pg_conversion` and `pg_statistic_ext` are not read: P5 shows a user operator and a text search configuration in `public` introspected without a diagnostic.
  - Migration transactions set `search_path = public` and a 5 s `lock_timeout` when none is set (`libs/postgresql-driver/src/connection.ts:194-200`).
- **Corpus** (corpus inspection, `rg` over `apps/postgresql-corpus/corpus`):
  - **Schemas.** Two entries create schemas other than `public`. `supabase-postgres` creates 8 (`auth`, `extensions`, `graphql`, `graphql_public`, `pgbouncer`, `realtime`, `storage`, `vault`) and declares `auth.users` and the functions `auth.uid()`, `auth.role()` and `auth.email()` (`schema-17.sql:138-170`). It is the platform side: a project on Supabase owns none of these and references them, for example with `REFERENCES auth.users (id)` and `DEFAULT auth.uid()`. `graphile-starter` creates `app_public`, `app_private` and `app_hidden`. All 10 of its schema-qualified foreign keys target `app_public`, so its layout is fully managed.
  - **Cross-schema references.** No entry references a table or function it does not declare itself. Qualified foreign keys in `pagila` (37), `danbooru` (93) and `feedbin` (8) all target `public`.
  - **Extensions.** 20 `CREATE EXTENSION` statements in 9 entries. Seven entries install into `public` (`danbooru` 5, `graphile-starter` 3, `feedbin` 3, and one each in `pagila`, `umami`, `hoppscotch` and `hatchet`). `supabase-postgres` installs into `extensions` and `vault`. `temporal-visibility`'s statement is inside a `DO` block. Extension declarations are PGA-05.

## Decision 1 — Configuration of managed schemas

- **Key.** `managedSchemas?: readonly string[]` in `UncutConfig` and `config.schema.json`. Each entry is a catalog name, exactly as `pg_namespace.nspname` stores it: case-sensitive, not an SQL identifier. `"App"` is the schema that `CREATE SCHEMA "App"` creates. The list must be non-empty, with no empty or duplicate entries. There is no command-line flag. PGA-11 (`extract`) decides whether it needs one.
- **Default.** When the key is absent, the managed scope is `public` plus every schema that the schema files create. A project that creates no schema manages `public` only, and existing projects keep their behavior.
- **Explicit list.** When the key is present, it is authoritative:
  - It must contain `public`. Otherwise the CLI fails with the `ConfigurationError` "managedSchemas must include "public": an unmanaged public schema is not supported yet". Every PostgreSQL database has `public`, and the empty baseline (`libs/postgresql/src/dialect.ts:29-30`, `history.ts:46-51`) contains it. Leaving it out would need a scoped baseline, which this ADR does not plan.
  - A schema that the files create but that the list omits gives `UnmanagedSchema`: "Schema app is created by the schema files but is not in managedSchemas; add it to managedSchemas or declare its objects external".
  - A listed schema other than `public` that no file creates gives `ManagedSchemaNotCreated`: "Schema app is in managedSchemas but no schema file creates it".

  With either default or list, the managed scope equals the namespaces of the model.

- **Where it is checked.** Core gains `checkManagedScope(model, managed)`, `managed` being the listed names and the dialect's rules. It compares namespace names, which are core data, and returns the two diagnostics. Every CLI command that builds the model from schema files (`generate` and code generation) runs it after `toDatabaseSchema`. The dialect never sees the key. The language service does not report these two diagnostics.
- **Objects in an unmanaged schema.** A schema file object (table, view, index, sequence, function) in a schema that no file creates keeps today's `UndeclaredNamespace`. Its message gains the hint "declare objects that another tool owns with DECLARE EXTERNAL" (Decision 2). Only external declarations may name an unmanaged schema.
- **The driver needs no option.** The managed scope is the model's namespaces, and every history row records the live model of its state. The driver therefore reads the scope from the snapshots and from the migrations it runs (Decision 4). `MigrationExecutor` does not change.
- **History table.** It stays `public.__uncutsql_migrations`. Because `public` is always managed, the table is always in the managed scope, and `notHistory` keeps excluding it. A configurable history schema is not supported yet.
- **Entering and leaving the scope.**
  - A schema enters the scope when the files create it (and the list includes it). The migration runs `CREATE SCHEMA`. If the schema already exists, PostgreSQL fails with "schema … already exists" and the migration rolls back (P9). Bringing an existing schema under management is adoption (PGA-12), which is not supported yet.
  - A schema leaves the scope when the files stop creating it. As today, this is `NamespaceRemoved`, and the migration drops the schema and its tables, under drop guards and decisions. Releasing a schema without dropping it is not supported yet.
- **Other dialects.** `Dialect` gains `managedSchemaRules?: { noun, predefined }`, whose presence means the dialect supports the key; PostgreSQL declares `{ noun: "Schema", predefined: ["public"] }`. With SQLite (also D1 and libSQL), MySQL, MariaDB or DuckDB, the CLI refuses the key by name: "managedSchemas is not supported by the sqlite dialect yet". DuckDB schemas and MySQL databases are possible later consumers. This ADR does not plan them.

## Decision 2 — Syntax: `DECLARE EXTERNAL TABLE` and `DECLARE EXTERNAL FUNCTION`

**Amended (2026-12-21, PGC-11)** by [ADR 0073 Decision 17](0073-postgresql-catalog-objects.md#decision-17--database-wide-objects-managed-by-declaration-external-publications-wrappers-and-servers): `DECLARE EXTERNAL PUBLICATION`, `DECLARE EXTERNAL FOREIGN DATA WRAPPER` and `DECLARE EXTERNAL SERVER` declare database-wide objects that another tool owns.

PostgreSQL has no statement that declares an object without creating it. The declaration therefore uses a leading keyword that PostgreSQL does not accept in this form. Running a schema file with psql fails on it rather than creating the object. `CREATE EXTERNAL TABLE` was rejected: it reads as a creation, and other engines (Hive, Redshift, Snowflake) use it for tables whose data is stored elsewhere.

```
DECLARE EXTERNAL TABLE schema.name ( [element [, …]] )
element:  column type [NOT NULL] [PRIMARY KEY | UNIQUE]
        | PRIMARY KEY ( column [, …] )
        | UNIQUE ( column [, …] )

DECLARE EXTERNAL FUNCTION schema.name ( [[argument_name] type [, …]] )
  RETURNS [SETOF] type [IMMUTABLE | STABLE | VOLATILE]
```

- **Kinds.**
  - **Tables**, which foreign keys and views reference.
  - **Functions**, which defaults, `CHECK` constraints, generated columns, indexes, views and, from PGA-07, triggers call. For example, `DEFAULT auth.uid()` and `EXECUTE FUNCTION auth.f()` (P6: a default and a trigger record a `deptype 'n'` dependency on the unmanaged function).

  External views, materialized views, sequences, types and other kinds are rejected by name: "DECLARE EXTERNAL VIEW is not supported yet". PGA-04 and PGA-05 decide external types.

- **What a declaration carries.** Only what references and the apply-time check need (Decision 5):
  - table columns: name, type and optional `NOT NULL`;
  - table keys: `PRIMARY KEY` and `UNIQUE`, the targets that foreign keys need (P2);
  - function argument types, which form the signature (ADR 0023 Decision 1), the result and the optional volatility.

  A table declaration may list a subset of the live columns, and even none. Column references inside view queries are not checked against any table, managed or external, today. A view may therefore read an external column that its declaration omits.

- **Types.**
  - Columns use the closed column type list of [ADR 0003](0003-postgresql-schema-subset.md) Decision 3 and its arrays, with modifiers (`character varying(255)`).
  - Functions use the [ADR 0023](0023-postgresql-functions.md) Decision 3 types without modifiers. Results may also be `void` and `trigger`.
- **Names.** The name is qualified by its schema. An unqualified name is in `public`, so it gets `ExternalInManagedNamespace` (Decision 3). Identifiers fold as elsewhere, and `NameTooLong` applies.
- **Rejected by name, as scope limits ("… in an external declaration is not supported yet"):**
  - column `DEFAULT`, `CHECK`, `REFERENCES`, `GENERATED`, identity, `COLLATE` and an explicit `NULL`;
  - `CONSTRAINT name`, `FOREIGN KEY`, `EXCLUDE`, `DEFERRABLE`, `INCLUDE`, `NULLS NOT DISTINCT` and storage or partition clauses;
  - function `OUT`, `INOUT` and `VARIADIC` arguments, argument defaults, `RETURNS TABLE`, and `LANGUAGE`, `AS` and every other function option.

  A call to an external function must therefore pass every argument.

- **Duplicates.** A second declaration with the same key (schema and name for tables; schema, name and signature for functions) gives `DuplicateExternal`.
- **Fixed point.** The AST keeps the written form: column versus table key spelling, the optional volatility and argument names. Formatting writes it back unchanged.
- **Canonical output.**
  - `fromDatabaseSchema` writes externals after `CREATE SCHEMA` statements and before every other statement, ordered by key.
  - A table is written as `DECLARE EXTERNAL TABLE s.t (c type [NOT NULL], …, PRIMARY KEY (…), UNIQUE (…))`: columns in model order, then the primary key, then unique keys in model order.
  - A function is written as `DECLARE EXTERNAL FUNCTION s.f(type, …) RETURNS [SETOF] type [IMMUTABLE|STABLE]`, without argument names. `VOLATILE` is omitted.

  `extract` (PGA-11) writes externals through `fromDatabaseSchema`, so its output is canonical.

- **Language service.**
  - `DECLARE EXTERNAL TABLE` declares the relation key and its column keys, as `CREATE TABLE` does. Foreign keys, view `FROM` items and out-of-line actions that name the table resolve to it.
  - `DECLARE EXTERNAL FUNCTION` declares `["pg_proc", schema, name]`, and calls reference it.
  - The outline lists them as external tables and external functions. Rename treats them as any declaration ([ADR 0018](0018-language-service-rename.md)). Renaming changes only which live object the files describe.

## Decision 3 — Core model: `DatabaseSchema.externals`

```ts
export interface DatabaseExternals {
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly functions?: readonly DatabaseFunction[];
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly tables?: readonly DatabaseTable[];
}

export interface DatabaseSchema {
  // …
  /**
   * Objects outside the managed scope that the model references. Diff, procedures and lowering
   * never create, alter or drop them. Absent and `{}` are the same value.
   */
  readonly externals?: DatabaseExternals;
}
```

- **Existing types are reused.** The PostgreSQL dialect's reference resolution, canonical form and semantic resolver then look externals up with the code paths they use for tables and functions. The dialect limits the content to what Decision 2 accepts:
  - tables have `options: {}`, no indexes, only `NotNull` column constraints and unnamed `PrimaryKey` and `Unique` table constraints;
  - functions have a `definition` with only `returns` and `volatility`.
- **Validation** (`validateDatabase`):
  - `DuplicateExternal`, for two externals with the same key;
  - `ExternalInManagedNamespace`, for an external whose namespace is declared in `namespaces`. Its message is "External table public.users is in managed schema public; declare it with CREATE TABLE, or move it out of the managed scope". With the managed scope equal to the model's namespaces (Decision 1), this says that an external is never managed;
  - externals are exempt from `UndeclaredNamespace`;
  - `DuplicateColumn` applies to external tables.
- **Reference resolution is the dialect's.** Core does not interpret foreign keys, view queries or calls. The PostgreSQL dialect resolves:
  - a foreign key target against the document's tables and external tables. No order is required, as for foreign keys today;
  - each relation in a view's `FROM` against tables, views, sequences and external tables;
  - a function call against declared and external functions, which must be declared earlier, as in ADR 0023 Decision 5. An external function is always in an unmanaged schema, so it is always called qualified;
  - the referenced columns of a foreign key against the target's columns, and an implicit list against the target's primary key. External tables use their declared columns and keys.

  Unresolved targets give `UndeclaredTable` ("Table public.p references auth.users, which no CREATE TABLE or DECLARE EXTERNAL TABLE declares") and `UndeclaredColumn`. These are **breaking changes**: both forms map silently today (Context). They are recorded in `libs/postgresql/DEVELOPMENT.md` and the README. `UnresolvedReference` in `canonicalDatabaseSchema` remains for a target without a primary key.

- **Diff and procedures.** `diffDatabases` ignores `externals`. Two models that differ only in externals have no change, so no procedure and no statement ever targets an external. An edit that only changes external declarations generates no migration, like a formatting-only edit. The lock picks up the new declarations with the next generated migration. The lock's externals are thus those that the generated migrations rely on, and the apply-time check uses them (Decision 5).
- **Lowering.** A foreign key whose target is external has no ordering dependency in a migration: the target exists before it and after it. A view that reads an external has no dependency on it in the view closure. Statements name externals only as references: in `REFERENCES`, in `FROM` and in calls. They are always schema-qualified, because migrations run with `search_path = public` and an unqualified name does not reach an unmanaged schema (P6: "relation "users" does not exist", "function uid() does not exist").
- **Canonical form and snapshots.**
  - `canonicalDatabaseSchema` resolves implicit foreign key columns against externals, then drops `externals`. Live introspection never produces them (Decision 4).
  - Snapshots in history rows therefore never hold externals, and `verifySchema` compares only managed objects.
  - `decodeDatabaseSchema` adds `externals` with strict fields, absent meaning none. Existing models, snapshots and locks decode unchanged, and the CLI lock keeps `formatVersion: 2`, as in ADR 0022 Decision 1. A CLI older than this change rejects a lock that holds externals, because decoding is strict.
- **Refusal in other dialects (invariant 2).** SQLite (also D1 and libSQL), MySQL, MariaDB and DuckDB have no syntax for externals. They refuse a JSON-restored model with non-empty `externals` in `fromDatabaseSchema` and `planMigration`, naming each external: "External table auth.users cannot be written: the SQLite subset has no external objects yet". The code is `UnsupportedExternal`. Until PGA-02-5, the PostgreSQL dialect refuses them the same way.

## Decision 4 — Introspection and drift

**Amended (2026-12-21, PGC-11)** by [ADR 0073 Decision 17](0073-postgresql-catalog-objects.md#decision-17--database-wide-objects-managed-by-declaration-external-publications-wrappers-and-servers): the scope also holds the database-wide objects the model holds (publications, subscriptions, foreign data wrappers, servers, user mappings, languages, access methods, casts and transforms). The others are outside the managed scope, as objects of unmanaged schemas are, and the members of managed tables in external publications are compared.

- **Scope.** `inspectDatabase` and `catalogFingerprint` take the list of managed namespace names. `userNamespace` (`inspect.ts:29-31`) becomes `managedNamespace(alias, scope)`, which requires `nspname` to be in the list and keeps the `pg_*`, `information_schema` and temporary-schema exclusions. Every query of both files uses it. `runMigrations` passes:
  - to verify the tip, the names in the tip snapshot's `namespaces`, or `public` for an empty history (`history.ts:46-51`);
  - after an up script, the tip's names that still exist, plus the schemas that the script created. The driver lists every user namespace, unscoped, before and after the script in the same transaction, which sees its own creations and drops (P9). Because a schema can only enter the scope through `CREATE SCHEMA` in a migration (Decision 1), this is exact. It also covers an intermediate migration that creates a schema a later one drops, which the final `desired` model does not show;
  - after a down script, the names in the previous snapshot;
  - to verify `desired` with nothing pending, the tip's names.

  Objects in unmanaged schemas are thus never read, compared or fingerprinted. A schema that another tool creates, and its objects, are not drift (P5 shows that today they enter the live model).

- **First apply.** `isNonempty` runs on the scoped model. A database whose only objects are in unmanaged schemas, such as a new Supabase project, counts as empty, and the first migration applies.
- **Extension-owned objects** (P4). Every introspection and fingerprint query excludes rows of `pg_class`, `pg_proc`, `pg_type` and `pg_collation` that have a `pg_depend` row with `refclassid = 'pg_extension'::regclass` and `deptype = 'e'`. Rows attached to an excluded relation (columns, constraints, indexes, triggers, rules, policies) go with it. P4 shows that:
  - array types (`_citext`) and composite row types (`pg_stat_statements`) carry their own `e` row;
  - an extension stays in place when it moves to another schema (`ALTER EXTENSION … SET SCHEMA` moved 31 `pg_trgm` functions);
  - an extension in an unmanaged schema (Supabase's `extensions`) is outside the scope anyway.
- **Reconciliation with PGA-06-7.** `refuseExtensionFunctions` (`inspect.ts:720-736`, `:918`) is removed. Extension-owned functions are excluded like every extension-owned object. P4's database, with seven extensions in `public`, was refused as "Unsupported live schema object function extensions.gin_extract_query_trgm owned by extension pg_trgm; function public.akeys owned by extension hstore; …". It now introspects as an empty `public`. This is a **breaking change** of driver behavior and messages, recorded in `libs/postgresql-driver/DEVELOPMENT.md`.
- **Managed objects that use extension objects stay refused by name**, as today, until PGA-05: a column of an extension type (`column type citext`, `inspect.ts:415`) and an index with an extension operator class (`inspect.ts:593-599`). User columns record only a `deptype 'n'` dependency on the extension type (P4).
- **New refusals (invariant 2).** Once the scope is defined, every catalog of namespaced objects is either modeled or refused. Introspection refuses by name, in managed schemas and when not extension-owned:
  - operators (`pg_operator`);
  - operator classes and families (`pg_opclass`, `pg_opfamily`);
  - text search configurations, dictionaries, parsers and templates (`pg_ts_config`, `pg_ts_dict`, `pg_ts_parser`, `pg_ts_template`);
  - conversions (`pg_conversion`);
  - extended statistics (`pg_statistic_ext`).

  The message is, for example, "Unsupported live schema object operator public.===". This is a **breaking change**: P5's database, accepted today, is refused.

- **How invariant 2 holds.** Objects in unmanaged schemas, objects owned by extensions, and database-level objects without a schema (roles, extensions themselves, casts, event triggers, publications, foreign servers) are outside the managed scope by invariant 3. They are not objects that UncutSQL fails to represent: they are objects it does not own. PGA-05 brings extensions into schema files. Inside the scope, every object is modeled or listed by name (the new refusals close the gap P5 found). Managed objects that depend on unrepresentable objects stay refused.
- **Fingerprint and history rows.**
  - The fingerprint keeps its entries. Externals add none, because the apply-time check covers them (Decision 5).
  - Rows recorded before this change verify unchanged. The old introspection read every user namespace into each snapshot, so a recorded snapshot's namespaces were all the user namespaces of its time, and reading them with that scope gives the same rows. Recorded rows could not hold extension-owned functions or types, which were refused, and every extension probed owns functions (P4).
  - Hypothesis: no extension owns only relations. A row recorded with such an extension would report drift in `relations` and `columns` once, as older rows did for `functions` in PGA-06-7.
  - The new behavior is recorded under breaking changes in `libs/postgresql-driver/DEVELOPMENT.md`: a schema created outside UncutSQL is no longer drift (it was a `NamespaceAdded` or a `schemas` fingerprint difference), and a database with only unmanaged objects can receive a first migration.
- **Side effects that remain drift.** A change outside the scope can still alter a managed object, and drift reports it:
  - `DROP SCHEMA auth CASCADE` silently drops a managed foreign key and view (P3);
  - renaming an external column changes the deparsed text of a managed view (P3: `mail AS email`).
- **Interface for PGA-11.** `extract` needs the unmanaged objects that managed objects reference, to write their declarations. The driver will expose `inspectExternalReferences(session, scope)`, which returns a `DatabaseExternals` built from:
  - foreign key targets (`pg_constraint.confrelid`);
  - view dependencies (`pg_rewrite` rows in `pg_depend`, per column, P3);
  - function dependencies (`deptype 'n'` on `pg_proc`, P6).

  It lists the referenced columns with their live types and nullability, and the keys that the foreign keys use. PGA-11 decides and implements it.

## Decision 5 — Apply-time check of external objects

**Note (2026-12-03, SCR-14-1):** static replay (`verify`) also uses externals, seeded from the schema files, and `generate` writes a new or changed external into the lock only after confirmation ([ADR 0036 amendment](0036-script-semantics.md#amendment-2026-12-03-scr-14-1--externals-in-static-replay)). The apply-time check below is unchanged.

**Amended (2026-12-03, SCR-13-1)** by [ADR 0038](0038-externals-at-up-and-down.md): a preflight checks, before the first transaction of `apply` and of a rollback, what each migration in the range relies on, derived by static replay, and names the migrations that need each mismatching external. Down transactions check what their down script relies on.

- **What is checked.** The externals of `desired`, the lock's model that `apply` already receives (`index.ts:195`). They are the declarations that the generated migrations rely on (Decision 3).
- **When.** In every up transaction of `runMigrations`: after the advisory lock and the history verification (`index.ts:264-276`), and before the script runs. This includes the final transaction that verifies `desired` with nothing pending. A failure in the first transaction therefore stops `apply` before anything is committed, even if only a later migration uses the external. Later transactions repeat the check, because another tool may have changed the external in between.
- **Compatible table:**
  - a relation with the declared schema and name exists, and is an ordinary or partitioned table (`relkind` `r` or `p`; P8: a partitioned table is a valid foreign key target);
  - each declared column exists and is not dropped. Its `format_type(atttypid, atttypmod)`, read with `parseFormatType` (`inspect.ts:318`), equals the declared type, modifiers included (P8: `character varying(255)`);
  - a declared `NOT NULL` column has `attnotnull`. An undeclared `NOT NULL` is not required to be absent;
  - a declared `PRIMARY KEY` matches the live primary key's column set;
  - a declared `UNIQUE` matches the column set of a non-deferrable primary key or unique constraint, or of a valid unique index that is not partial and has no expressions. P2 shows that PostgreSQL accepts exactly these as foreign key targets, and accepts the columns in any order (`(y, x) REFERENCES (b, a)` against `UNIQUE (a, b)`). It rejects a deferrable constraint, a partial index and a non-unique column;
  - extra live columns, keys, indexes, triggers, policies and rows are ignored.
- **Compatible function:**
  - a function with the declared schema, name and identity argument types exists (`to_regprocedure`, P6) and has `prokind = 'f'`;
  - `pg_get_function_result` and `proretset` match the declared result;
  - a declared volatility equals `provolatile`. Without a declared volatility, the model treats the function as `VOLATILE` for ADR 0023's `FunctionNotImmutable`, and the check does not compare volatility.
- **Not checked.**
  - Privileges. Without `REFERENCES`, PostgreSQL fails at the foreign key statement ("permission denied for table users"), and the transaction rolls back (P7).
  - Type compatibility between a foreign key and its target. PostgreSQL rejects it at the statement (P2: "incompatible types: text and uuid").
  - Locks: the check reads the catalog without locking. The statements that use an external take PostgreSQL's locks: `SHARE ROW EXCLUSIVE` to add a foreign key (P2), and `ACCESS EXCLUSIVE` to drop one or its table (P9). The transaction's `lock_timeout` bounds the wait (`connection.ts:199`).
- **Error shape.** One `PostgresExecutionError`. Its message lists every mismatch, in key order: "External objects do not match their declarations: table auth.users is missing; table auth.profiles column email is text, declared character varying(255); table auth.profiles has no unique key on (email); function auth.uid() returns text, declared uuid". The transaction rolls back, and no script runs in it. As for any failure, the migrations committed in earlier transactions are reported in `appliedIds`.
- **Commands.**
  - `apply`/`up` run the check on every run. A run with nothing pending is the drift check, and it runs the check too.
  - `down` does not. The externals of the previous state are not known, and a down script that needs a missing external fails at its statement and rolls back.
  - `verify`, `check`, `format` and `generate` open no database.
  - `adopt` is not available for PostgreSQL. PGA-12 decides whether it runs the check.

## Decision 6 — Semantic resolution and code generation

- Kysely and Effect SQL output does not change. External tables and functions are not in `SemanticSchemaResolution.relations`, so the generators write no interface for them. The roadmap does not ask for typed access to other tools' tables.
- The semantic resolver (`libs/postgresql/src/semantic/keys.ts:202-271`) resolves a foreign key whose target is external against the external's declared keys: `status: "resolved"`, with the external's identity and key columns. Today, such a foreign key is `missing-target`. After Decision 3, an unresolved target is a model error, so leaving externals unresolved would mislabel valid schemas. `libs/core/DEVELOPMENT.md` records that a resolved target may be an external table absent from `relations`. No generator reads foreign keys.
- A default that calls an external function is not a usable default, as for user functions (ADR 0023 Decision 8).
- Invariant 6 does not apply: no new kind of data enters the semantic contract.

## Decision 7 — Native probes

PostgreSQL 18.7 was probed through the embedded harness, with the results in [Native probes](#native-probes). The probes covered:

- a foreign key to a table in an unmanaged schema, with its locks, internal triggers, deparsing and target rules (P2, P8, P9);
- `DROP TABLE`, `DROP COLUMN`, `ALTER COLUMN TYPE`, `RENAME COLUMN` and `DROP SCHEMA` on the unmanaged side, with managed dependents (P3);
- the `pg_depend` rows of `pgcrypto`, `citext`, `uuid-ossp`, `pg_trgm`, `btree_gist`, `hstore` and `pg_stat_statements` (P4);
- today's introspection of unmanaged schemas and unread catalogs (P5);
- `search_path` and qualified names in a migration transaction, external function dependencies (P6);
- privileges (P7).

Hypotheses left for the slices:

- no extension owns only relations (Decision 4);
- introspection with `ANY` over a literal array performs like today's filter.

## Decision 8 — Implementation slices

Each slice is one session with green validation.

| Slice    | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Files                                                                                                                                                                                                                                                                                                                                           | Depends on                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| PGA-02-2 | Core (Decisions 1 and 3): `DatabaseExternals`, `DatabaseSchema.externals`, strict decoding, `DuplicateExternal`, `ExternalInManagedNamespace`, the `UndeclaredNamespace` exemption, diff ignoring externals, `checkManagedScope` (`UnmanagedSchema`, `ManagedSchemaNotCreated`) and `Dialect.managedSchemaRules`. `UnsupportedExternal` in SQLite, MySQL, MariaDB, DuckDB and, until PGA-02-5, PostgreSQL                                                                                                                                                                                                                             | `libs/core/src/model.ts`, `decode.ts`, `diff.ts`, `dialect.ts`, `index.ts` and tests, `libs/core/DEVELOPMENT.md`; the model and migration entry points of `libs/sqlite`, `libs/mysql` (shared by `libs/mariadb`), `libs/duckdb` and `libs/postgresql`, with tests                                                                               | —                            |
| PGA-02-3 | CLI configuration (Decision 1): the `managedSchemas` key and its validation, the `public` requirement, the refusal for dialects without `managedSchemaRules`, `checkManagedScope` in `generate` and code generation. The PostgreSQL record sets `managedSchemaRules`                                                                                                                                                                                                                                                                                                                                                                  | `libs/cli/src/config.ts`, `schemas/config.schema.json`, `generate.ts`, `codegen.ts` and tests; `libs/cli/README.md`, `DEVELOPMENT.md`; `libs/postgresql/src/dialect.ts`                                                                                                                                                                         | PGA-02-2                     |
| PGA-02-4 | Syntax (Decision 2, without the model): the `DECLARE` leading keyword in the dispatch, `DECLARE EXTERNAL TABLE` and `DECLARE EXTERNAL FUNCTION`, their AST, fixed-point formatting, and every rejection by name. `toDatabaseSchema` refuses them (`UnsupportedExternal`) until PGA-02-5                                                                                                                                                                                                                                                                                                                                               | `libs/postgresql/src/codecs/` (new `declare-external.ts`, `schema.ts`, `type-name.ts`); codec and formatting tests; out-of-scope fixtures                                                                                                                                                                                                       | —                            |
| PGA-02-5 | Model and references (Decisions 2 and 3): `toDatabaseSchema` and `fromDatabaseSchema` for externals, `DuplicateExternal` and `ExternalInManagedNamespace` with locations, the `UndeclaredNamespace` hint, foreign key and view resolution with `UndeclaredTable` and `UndeclaredColumn` (breaking), external function calls, implicit foreign key columns from external keys, `canonicalDatabaseSchema` dropping externals, and lowering without dependencies on externals. The native fixture runner creates each fixture's unmanaged side from a setup script, and runs the fixture without its `DECLARE` statements. Corpus record | `libs/postgresql/src/model/` (new `externals.ts`, `constraints.ts`, `views.ts`, `function-calls.ts`), `src/database.ts`, `src/migration/canonical.ts`, `plan.ts`; fixtures (valid with externals, rejected undeclared targets) and native tests; `README.md`, `DEVELOPMENT.md` (breaking changes); [adoption record](../postgresql-adoption.md) | PGA-02-2, PGA-02-4           |
| PGA-02-6 | Language service and semantics (Decisions 2 and 6): external declarations, references from foreign keys, views and calls, outline entries, rename; semantic foreign key resolution to externals                                                                                                                                                                                                                                                                                                                                                                                                                                       | `libs/postgresql/src/language-service.ts`, `src/semantic/keys.ts` and tests; `libs/core/DEVELOPMENT.md` (resolved external targets)                                                                                                                                                                                                             | PGA-02-5                     |
| PGA-02-7 | Scoped introspection and drift (Decision 4): `managedNamespace`, the scope in `inspectDatabase` and `catalogFingerprint`, scope tracking in `runMigrations` (namespaces listed before and after each script), the scoped `isNonempty`, extension-owned exclusion, removal of `refuseExtensionFunctions`, the new refusals. Native tests: objects in an unmanaged schema ignored, seven extensions in `public` ignored, a user operator refused, a schema created and one dropped by migrations, rollback                                                                                                                              | `libs/postgresql-driver/src/inspect.ts`, `catalog.ts`, `index.ts`, `history.ts` and native tests; `libs/postgresql-driver/README.md`, `DEVELOPMENT.md` (breaking changes)                                                                                                                                                                       | —                            |
| PGA-02-8 | Apply-time check (Decision 5): the table and function compatibility rules, the error message, the check in every up transaction and not in `down`. Native tests: missing table, renamed column (P3), changed type, missing and deferrable key, partitioned target, function result and volatility mismatch, the check with nothing pending, and a failure in the first transaction that commits nothing                                                                                                                                                                                                                               | `libs/postgresql-driver/src/` (new `externals.ts`, `index.ts`) and native tests; `libs/postgresql-driver/README.md`, `DEVELOPMENT.md`                                                                                                                                                                                                           | PGA-02-5, PGA-02-7           |
| PGA-02-9 | Closure: the roadmap acceptance as native tests. A setup role creates `auth.users` and `auth.uid()`. Schema files declare them external, and `public.profiles` has a foreign key to `auth.users`, a default calling `auth.uid()` and a view reading `auth.users`. The test generates, applies and runs `apply` with nothing pending, after an unrelated table is added in `auth`: no drift. A snapshot of the `auth` schema's catalog rows, without the internal RI triggers of P2, is equal before and after. A changed managed object is drift. Also the corpus record per ADR 0019 Decision 4 and the roadmap ticks                | `libs/postgresql-driver/tests/` (new external-scope native test), `libs/postgresql/tests/fixtures/` as needed; `docs/postgresql-adoption.md` milestone record; `docs/roadmaps/postgresql-adoption.md`                                                                                                                                           | PGA-02-3, PGA-02-6, PGA-02-8 |

PGA-02-4 and PGA-02-7 can run alongside PGA-02-2. PGA-05 builds extension declarations on this scope. PGA-07 resolves trigger functions against declared and external functions. PGA-11 implements `inspectExternalReferences`. None of them is planned here.

## Native probes

PostgreSQL 18.7 (`aarch64-apple-darwin`) was probed through the repository's `embedded-postgres` harness (`libs/postgresql/tests/native/server.ts`), with one fresh database per probe, as superuser unless stated. The probe scripts are not part of the repository. P5 calls the driver's current `inspectDatabase`.

| #   | Probe                                 | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P1  | Version                               | `PostgreSQL 18.7`. The default `search_path` is `"$user", public`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| P2  | Foreign key to an unmanaged table     | `CREATE TABLE profiles (id uuid PRIMARY KEY REFERENCES auth.users (id))` under `SET LOCAL search_path = public` takes `ShareRowExclusiveLock` and `AccessShareLock` on `auth.users`. It adds two internal triggers on `auth.users` (`RI_FKey_noaction_del`, `RI_FKey_noaction_upd`), and dropping the table removes them. The constraint has a `deptype 'n'` row on `auth.users`. `pg_get_constraintdef` writes `FOREIGN KEY (id) REFERENCES auth.users(id)` under both `pg_catalog` and `public`. `REFERENCES auth.users` without columns targets the primary key. Accepted targets: a unique column, `(y, x) REFERENCES (b, a)` against `UNIQUE (a, b)`, and a unique index without a constraint (`text` to `character varying(255)`). Rejected: a non-unique column, a deferrable unique constraint, a partial unique index ("no unique constraint matching given keys" or "cannot use a deferrable unique constraint"), and `text` to `uuid` ("incompatible types"). |
| P3  | Changing the unmanaged side           | With a managed foreign key and view on `auth.users`, `DROP TABLE auth.users` and `DROP SCHEMA auth` fail ("other objects depend on it", the detail naming `profiles_id_fkey` and view `v`). `DROP COLUMN email` and `ALTER COLUMN email TYPE text` fail because of the view. `ADD COLUMN` succeeds. `RENAME COLUMN email TO mail` succeeds, and the view deparses as `mail AS email`. The view records `pg_rewrite` dependencies per column (`refobjsubid` 1 and 2). `DROP SCHEMA auth CASCADE` drops the managed foreign key and view, and is transactional.                                                                                                                                                                                                                                                                                                                                                                                                            |
| P4  | Extension-owned objects               | `deptype 'e'` rows per catalog: `btree_gist` 212 functions, 12 types, 12 operators, 26 operator classes, 26 families; `citext` 47, 2, 26, 3, 3 and 8 casts; `hstore` 60, 4, 20, 4, 4 and 3 casts; `pg_trgm` 31, 2, 10, 2, 2; `pgcrypto` 37 functions; `uuid-ossp` 10 functions; `pg_stat_statements` 3 functions, 4 types and 2 views (`pg_class`); `plpgsql` 3 functions and its language, in `pg_catalog`. Array types (`_citext`) and the composite row type carry their own `e` row. A user table with `citext` and `hstore` columns has `deptype 'n'` rows on the types. `ALTER EXTENSION pg_trgm SET SCHEMA extensions` moves its 31 functions. Today's `inspectDatabase` refuses the database, naming one function per extension.                                                                                                                                                                                                                                 |
| P5  | Today's introspection                 | An empty database introspects as `public`. After `CREATE SCHEMA auth` and `auth.users`, the model holds namespaces `auth` and `public` and the table `auth.users`. A user `CREATE OPERATOR public.===` and `CREATE TEXT SEARCH CONFIGURATION public.my_cfg` introspect without a diagnostic.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| P6  | `search_path`, names and functions    | Under `SET LOCAL search_path = public`: `REFERENCES users (id)` fails with "relation "users" does not exist", and `DEFAULT uid()` with "function uid() does not exist". The qualified forms succeed. `pg_get_expr` writes `auth.uid()`. `pg_get_viewdef` writes `auth.users` under both search paths, and `public.a3` only under `pg_catalog`. With an empty `search_path`, an unqualified `CREATE TABLE` fails ("no schema has been selected to create in"). The default and a trigger `EXECUTE FUNCTION auth.trg()` on a managed table record `deptype 'n'` on the functions. `DROP FUNCTION auth.uid()` fails while the default exists, and `DROP SCHEMA auth CASCADE` removes the default, the trigger and the view. `to_regprocedure`, `pg_get_function_result` and `provolatile` read `auth.uid()`, `uuid` and `s`, and `to_regprocedure`/`to_regclass` return NULL for missing objects.                                                                           |
| P7  | Privileges                            | A role with `USAGE` on `auth` but no table privilege: `CREATE TABLE public.r1 (… REFERENCES auth.users (id))` fails with "permission denied for table users". After `GRANT REFERENCES (id)`, it succeeds and adds the internal triggers on `auth.users`, which that role does not own. A view over `auth.users` is created, and selecting from it fails without `SELECT`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| P8  | Catalog reads for the check           | `format_type` gives `uuid`, `character varying(255)` and `integer`, with `attnotnull`. `pg_constraint` gives `p` on `(id)`, `u` on `(a, b)` and `(code)`, and a deferrable `u` on `(d)`. A partitioned table (`relkind p`) is a valid foreign key target.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| P9  | Locks and namespaces in a transaction | `ALTER TABLE profiles DROP CONSTRAINT profiles_id_fkey` and `DROP TABLE profiles` take `AccessExclusiveLock` on `auth.users`. `ADD COLUMN` on `profiles` takes no lock on it. Inside one transaction, a created schema is visible in `pg_namespace`, and one dropped by `DROP SCHEMA … CASCADE` is gone. `CREATE SCHEMA app` on an existing `app` fails with "schema "app" already exists".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

## Consequences

- The managed scope is the model's namespaces. It is the default `public` plus the schemas that the files create, or the explicit `managedSchemas` list cross-checked against them. Only PostgreSQL supports the key. `public` is always managed, and the history table stays in it. An unmanaged `public`, a configurable history schema, adopting an existing schema and releasing a schema without dropping it are not supported yet.
- Schema files gain `DECLARE EXTERNAL TABLE` and `DECLARE EXTERNAL FUNCTION`. These are non-PostgreSQL statements, so a schema file that uses them cannot be run as is with psql. Core gains `DatabaseSchema.externals`, which diff, procedures and lowering ignore. Locks that hold externals cannot be read by older CLIs.
- New diagnostics:
  - core: `DuplicateExternal`, `ExternalInManagedNamespace`, `UnmanagedSchema`, `ManagedSchemaNotCreated` and `UnsupportedExternal`;
  - PostgreSQL dialect: `UndeclaredTable` and `UndeclaredColumn` in new positions, and the rejections by name of Decision 2;
  - CLI: two configuration errors;
  - driver: the external mismatch error and six new refusal kinds.
- Breaking changes, each recorded by its slice:
  - foreign keys and view `FROM` items that resolve to nothing are `UndeclaredTable` or `UndeclaredColumn` (PostgreSQL dialect);
  - the driver reads only managed schemas, so schemas created outside UncutSQL are no longer drift, and a database with only unmanaged objects can be migrated;
  - extension-owned objects are ignored instead of refused, which replaces PGA-06-7's refusal and its message;
  - user operators, operator classes and families, text search objects, conversions and extended statistics in managed schemas are refused;
  - `apply` fails when an external does not match its declaration.

  Fingerprint entries and history rows keep their format, and rows recorded before this change verify unchanged.

- "No statement touches the unmanaged schema" means that no statement targets an unmanaged object: externals appear only as qualified references. PostgreSQL itself still adds and removes internal RI triggers on an external table, and locks it, when a managed foreign key to it is added or dropped (P2, P9). The closure test excludes these triggers from its comparison.
- Code generation does not change.
- Limits:
  - only tables and functions can be external;
  - view column references are not checked against declarations;
  - privileges are left to PostgreSQL's errors;
  - extension objects become usable only with PGA-05.
