# ADR 0031 — PostgreSQL extract: scope, executor contract, omissions, file layout, external declarations and corpus round trip

**Accepted (PGA-11-1, 2026-12-02).** This ADR decides how PGA-11 implements `uncutsql extract` for PostgreSQL. It covers where the scope comes from, the executor contract, how unrepresentable objects are listed and accepted, ignored and unmanaged objects, the file layout, canonical text, constraint placement, external declarations, the invariant-7 check on the corpus, CLI messages, the native test plan and the implementation slices. Statements marked P*n* come from the native probes on PostgreSQL 18.7 recorded in [Native probes](#native-probes). Statements marked H*n* are hypotheses that the slice named with them confirms natively.

## Context

- **Contract.** `MigrationExecutor.extract?(target)` returns `{ name, sql }[]`, "schema-only SQL grouped by owning relation, in declaration order" (`libs/core/src/executor.ts:51-54`). It has no scope and no diagnostics.
- **CLI.** `uncutsql extract <database> [schema-path]` (`libs/cli/src/commands/database.ts:125-163`) writes the parts to stdout (`-`, joined with `\n`), to one file, or to a directory with one file per part. `writeExtractedSchema` (`libs/cli/src/extract.ts`) names a file `partFilename(name)`: the lowercased name when it matches `[a-zA-Z0-9_-]{1,120}` and is not a reserved device name, otherwise `~` and the SHA-256 of the name. It refuses to overwrite an existing schema and removes the files it created on failure. The success message tells the user to generate the first migration and run `adopt`.
- **Other implementers.** SQLite returns the stored `sqlite_schema` text grouped case-insensitively by `tbl_name` (`libs/sqlite-driver/src/index.ts:400-422`). libSQL wraps it (`libs/libsql-driver/src/index.ts:46`), and D1 does the same over its transport (`libs/d1-driver/src/executor.ts:585-600`). None of them can leave anything out.
- **PostgreSQL today.** The driver does not export `extract` (`libs/postgresql-driver/DEVELOPMENT.md`, "Unsupported operations"). [ADR 0004](0004-postgresql-migrations-and-driver.md) (`0004…:343`) gave the reason: the canonical model has no expressions, and deparsed text was outside the subset. Since then, PGA-08 made the subset read `pg_get_viewdef` output (`libs/postgresql/tests/create-view.test.ts:122-131`), and PGA-03-1 and PGA-03-2 accept out-of-line constraints and defaults.
- **Introspection** (`libs/postgresql-driver/src/inspect.ts`):
  - `inspectDatabase(session, scope)` reads the managed namespaces into the canonical model. In that model, defaults, `CHECK` expressions, index expressions and predicates, function argument defaults and trigger `WHEN` conditions are presence only, and view queries are `null` (`libs/postgresql/src/migration/canonical.ts:755-780`).
  - It throws on the first refusal, "Unsupported live schema object <kind> <schema.name>", through `unsupported` (`inspect.ts:553-556`), `refuseUnsupported` (`:1252-1319`), `refuseComment` (`:569`) and `refuseInvalidIndexes` (`:1477-1486`). Policies and rules are read (`:350-377`) and refused (`:1277-1285`), and so is `relrowsecurity OR relforcerowsecurity` (`:360`, `:1296-1299`).
  - Owners, ACLs, `reloptions`, column statistics targets and storage, replica identity and tablespaces are not read. (Amended 2026-12-14: since the [PostgreSQL tables roadmap](../roadmaps/postgresql-tables.md), table-column `STORAGE`, `COMPRESSION` and statistics targets are read and modelled, [ADR 0056](0056-postgresql-tables.md).)
- **Canonical writer.** `fromDatabaseSchema` (`libs/postgresql/src/database.ts:1591-1777`) writes, in order: the `public` comment, `CREATE SCHEMA` with comments, extensions, enums, external declarations, standalone sequences, functions (ordered by argument-default calls), tables (each followed by its comments, its serial sequences' comments, and its indexes with their comments), `ALTER SEQUENCE … OWNED BY`, views with comments, and triggers with comments. It refuses any model that does not read back as itself. It writes foreign keys inline, in model order (P9).
- **Scope** ([ADR 0024](0024-postgresql-managed-scope-and-external-objects.md) Decision 1): `managedSchemas` in `uncutsql.config.json`, which must include `public` and is refused for dialects without `supportsManagedSchemas` (`libs/cli/src/schema-input.ts:29`). Decision 4 sketches `inspectExternalReferences(session, scope)` for PGA-11 and leaves a CLI flag open.
- **Invariant 7** ([ADR 0019](0019-postgresql-adoption-priorities.md) Decision 3): extract writes constraints inline, except where PGA-11 finds that an inline form cannot be created in file order (hypothesis: foreign-key cycles). Per-feature notes: `serial` only for an exact expansion (ADR 0022), extensions with their version (ADR 0026), triggers with `WHEN` parsed from `pg_get_triggerdef` (ADR 0027), enum labels in `enumsortorder` order (ADR 0028), no default comments (ADR 0029), never `CONCURRENTLY` (ADR 0030).
- **Corpus.** `pnpm corpus:postgresql --native` loads each entry into a fresh database and records only whether it loads (`apps/postgresql-corpus/src/native.ts`). Three of the five `pg_dump` entries load on 18.7. `pagila` and `supabase-postgres` need extensions the server lacks ([report](../postgresql-corpus-report.md)). In the `pg_dump` entries, row-level security appears as 12 `CREATE POLICY` and 11 `ENABLE ROW LEVEL SECURITY` in one schema.

## Decision 1 — Scope

- **Source.** The managed scope is the `managedSchemas` list of the configuration when it is set. Otherwise it is `public` alone: extract has no schema files whose `CREATE SCHEMA` statements could widen the default. After extraction, the files create exactly the extracted schemas, so `generate` sees the same scope under either setting (ADR 0024 Decision 1).
- **No CLI flag.** The scope that `generate`, `apply` and code generation check is in the configuration. A flag would let extract write a scope that the next `generate` contradicts (`UnmanagedSchema`, `ManagedSchemaNotCreated`).
- **Missing schema.** If a listed schema does not exist, extract fails before writing anything: "Schema app is in managedSchemas but the database has no such schema; create it or remove it from managedSchemas". `--allow-omissions` does not override this: it is a configuration error, not an omission.
- **Unmanaged schemas are named, not extracted.** The result lists the other user namespaces, without `pg_*`, `information_schema` and extension-owned namespaces. The CLI prints "Not extracted (not in managedSchemas): auth, storage" after the success message. This is not a diagnostic (invariant 3) and does not change the exit status.
- **Dialects without managed schemas.** The CLI refuses `managedSchemas` for extract with the message `generate` uses. It loads the configured dialect to check `supportsManagedSchemas`.

## Decision 2 — Executor contract

`libs/core/src/executor.ts` changes as follows:

```ts
export interface ExtractOptions {
  /** ADR 0024 managed schemas. Set only when configured and the dialect supports them. */
  readonly managedSchemas?: readonly string[];
}
export interface ExtractedPart {
  /** The owning object, as written in messages. */
  readonly name: string;
  /** Directory segments, then the file stem, relative to the destination. Absent means `[name]`. */
  readonly path?: readonly string[];
  readonly sql: string;
}
export interface ExtractOmission {
  readonly category: "dependent" | "unmanaged" | "unsupported";
  /** For example "partitioned table", "policy", "column type ltree". */
  readonly kind: string;
  /** Qualified catalog name: schema.object, then the sub-object (column, constraint, index, trigger, policy). */
  readonly name: string;
  /** For `dependent`, the omitted object it depends on; otherwise an optional reason. */
  readonly detail?: string;
}
export interface ExtractResult {
  readonly omitted: readonly ExtractOmission[];
  /** In load order: concatenated in this order, and sorted by path, the parts give the same order. */
  readonly parts: readonly ExtractedPart[];
  /** Informational lines printed after success (Decision 1). */
  readonly notes?: readonly string[];
}
// MigrationExecutor
readonly extract?: (target: string, options?: ExtractOptions) => Effect.Effect<ExtractResult, E, R>;
```

- **Driver role.** The executor always returns everything it found: parts without the omitted objects, and the omissions. The CLI decides whether to write (Decision 3). A driver never reads a CLI option about omissions.
- **SQLite, libSQL and D1.** They ignore `options`, return `{ omitted: [], parts }` with the parts they return today and no `path`, and so their output is byte-identical. Their tests change only the result's shape.
- **CLI.** It passes `{ managedSchemas }` only when the configuration sets the key. It maps a part without `path` through `partFilename(name)`, as today. With `path`, each segment goes through the same stem rule, and the file is `segments/…/stem.uncut.sql` under the destination directory (Decision 5).
- **Breaking change** for code that implements or calls `extract`, recorded in `libs/core/DEVELOPMENT.md`. No published driver outside this repository implements it.

## Decision 3 — Unrepresentable objects

- **Collecting instead of throwing.** `inspect.ts` gains `inspectForExtract(session, scope)`, which runs the same queries and checks as `inspectDatabase`, in the same order. Each refusal is a `Refusal` value with `kind`, `name` and the optional suffix that today's message carries, built as today by `unsupported`, `refuseComment` and `refuseInvalidIndexes`.
  - `inspectDatabase` keeps throwing the first refusal with its current message. Its messages and the model it returns do not change, so apply and drift see exactly what they see today.
  - `inspectForExtract` builds each **unit** under a catch that records the refusal and drops the unit. It continues with the next unit and returns `{ model, refusals }`.
- **Units.** A unit is the smallest object written by its own statement:
  - a table, view, materialized view, sequence, function, enum or extension;
  - an index, a trigger or a comment.

  A refusal of a column, a constraint or a default drops its whole table. A table is written whole or not at all, because a table without one of its columns or constraints would describe a different table. An invalid index (ADR 0030 Decision 6) or an unrepresentable comment (ADR 0029) drops only itself.

- **Attributes the model lacks** are reported as `unsupported`, and the object is written without them: non-default `reloptions` on tables and indexes (`fillfactor`), column statistics targets and storage (amended 2026-12-14: only those of index and materialized-view columns for statistics targets, of materialized-view columns for storage; table columns are modelled, ADR 0056), a non-default replica identity, a tablespace, a clustered index and the names of `NOT NULL` constraints that are not the default. `inspectForExtract` reads them. `inspectDatabase` does not, so apply and drift do not change. They change only physical behavior or a constraint's name, and omitting the attribute keeps every other fact of the object true.
- **Dependents.** After the refusals, the driver omits every managed unit that depends on an omitted unit, transitively, through `pg_depend` rows with `deptype` `n` or `a` (P3, P4, P8). Examples: a foreign key to an omitted table drops its table; a view reading an omitted table or view; a function or column using a refused domain. Each one is `dependent`, with `detail` naming what it depends on. A function body records no dependency (P4) and is opaque (invariant 5), so it never makes its function dependent.
- **Format.** One line per omission, in the order of `category` (`unsupported`, `unmanaged`, `dependent`), then name in code-point order:

  ```
  unsupported partitioned table public.events
  unsupported column type ltree public.paths.path
  unsupported storage parameter fillfactor public.orders
  unmanaged row-level security public.accounts (enabled, forced)
  unmanaged policy public.accounts.owner_only
  dependent table public.event_tags (depends on partitioned table public.events)
  ```

  `kind` and `name` are those of today's refusal message, so "Unsupported live schema object partitioned table public.events" becomes `unsupported partitioned table public.events`.

- **Exit status and opt-in.** With any omission, `extract` writes nothing, prints "Cannot extract 6 objects:", the lines, and "Run again with --allow-omissions to write the schema without them.", and exits with status 1 (an `InputError`). With `--allow-omissions`, it writes the parts, prints "Omitted 6 objects:" and the lines on stderr, then the success message, and exits with status 0. Stdout (`-`) follows the same rule, and the diagnostics never go to stdout.
- **Nothing is written without the opt-in.** `writeExtractedSchema` refuses to overwrite an existing schema, so a partial write would block the run with the flag.

## Decision 4 — Ignored and unmanaged objects

- **Ignored silently:** roles, grants (`relacl`, `proacl`, `nspacl`, `typacl`, column ACLs, `pg_default_acl`) and ownership. They are not read, as today (invariant 3, roadmap "Out of scope").
- **Reported as `unmanaged`, until PGA-15:**
  - row-level security: `relrowsecurity` and `relforcerowsecurity` are independent flags (P6: `FORCE` alone sets only `relforcerowsecurity`), so the line names which are set, `(enabled)`, `(forced)` or `(enabled, forced)`;
  - policies (`pg_policy`), which exist with row-level security disabled too (P6);
  - rules (`pg_rewrite` other than `_RETURN`).
- **The table is still written.** Unmanaged objects stay in the database and are not in the files. They need `--allow-omissions` like any omission: apply and drift still refuse them (`inspect.ts:1277-1299`), so a run that exited with 0 would produce files that no later command accepts against this database.

## Decision 5 — Output layout

Parts, in load order:

| Path                                  | Content, in `fromDatabaseSchema` order                                                                                                                                                                   |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0-schemas`                           | the `public` comment, then `CREATE SCHEMA` and its comment                                                                                                                                               |
| `1-extensions`                        | `CREATE EXTENSION` and comments                                                                                                                                                                          |
| `2-types`                             | `CREATE TYPE … AS ENUM` and comments                                                                                                                                                                     |
| `3-externals`                         | `DECLARE EXTERNAL …` (Decision 8)                                                                                                                                                                        |
| `4-sequences`                         | standalone sequences and comments                                                                                                                                                                        |
| `5-functions`                         | functions and comments                                                                                                                                                                                   |
| `6-tables/<schema>/<table>`           | the table, its comments (columns, constraints), its serial sequences' comments, its indexes with their comments, `ALTER SEQUENCE … OWNED BY` for the sequences it owns, its triggers with their comments |
| `7-partition-indexes/<schema>/<root>` | the `late` and `only` indexes of a partitioned table with their comments, then the `ALTER INDEX … ATTACH PARTITION` statements that follow them (amended 2026-12-16 by ADR 0062 Decision 5.2)            |
| `8-views`                             | views and materialized views with their comments, then triggers on views with their comments (was `7-views`, amended 2026-12-16 by ADR 0062 Decision 5.2)                                                |
| `9-late-functions`                    | functions whose `RETURN` body reads a relation, with their comments (amended 2026-12-16 by ADR 0062 Decision 5.2)                                                                                        |

- **Names.** `name` is the path without the digit prefix (`schemas`, `public.users`).
- **Empty parts are omitted.** A database whose managed scope is an uncommented, empty `public` has no parts, and the CLI writes "Extracted empty schema", as today.
- **Load order.** Parts load in dependency order, with path order as the tie-break (amended 2026-12-16 by ADR 0062 Decisions 2 and 5.3, replacing the ADR 0056 Decision 4.8 amendment of this sentence). `schemaParts` orders the parts with `orderSchemaDocuments` and the dialect's `schemaDependencies`, and a directory reader gives the same order. `toDatabaseSchema` resolves functions, sequences, enums, extensions and schemas against earlier statements, so a part loads after the parts that declare what it needs: a table after its parents, a partition index after its partitions. The digit prefixes still put each category before its users when nothing else orders them. Inside `6-tables`, the order of files does not matter for foreign keys (ADR 0024 Decision 3). `5-functions`, `8-views` and `9-late-functions` stay single files, so `fromDatabaseSchema`'s order between functions (argument defaults) and between views holds.
- **File names.** Each segment goes through `partFilename`'s stem rule: the lowercased name when portable, otherwise `~` and the SHA-256 of the exact name. Within one directory, segments whose stems are equal once lowercased (`Users` and `users`, or schemas `App` and `app`) are all written as hashes of their exact names. The rule depends only on the set of names, never on their order. Stems contain no `.`, so `6-tables/public/users.uncut.sql` cannot clash with a category file.
- **Single file and stdout.** The parts are joined with `\n`, as today. The result is a formatting fixed point (P9).
- **SQLite grouping.** As in SQLite, a table's file holds its indexes and triggers. PostgreSQL adds comments, and moves every other kind into its category file, because those kinds are not owned by one table.

## Decision 6 — Canonical text

- **Definitions.** In the same transaction, after `SET LOCAL search_path = pg_catalog`, the driver reads the deparsed text of each expression that the canonical model reduces to presence:
  - defaults and generated expressions (`pg_get_expr(adbin, adrelid)`);
  - `CHECK` constraints (`pg_get_constraintdef`);
  - indexes (`pg_get_indexdef`, as a whole statement);
  - views and materialized views (`pg_get_viewdef`);
  - function argument defaults (`pg_get_expr(proargdefaults, 0)`);
  - triggers (`pg_get_triggerdef`, as a whole statement).

  Under `pg_catalog`, every user object is written schema-qualified (ADR 0024 P6: `public.a3` is qualified only under `pg_catalog`), which `fromDatabaseSchema` requires for `FROM` items.

- **Parsing is the dialect's.** `@uncutsql/postgresql` exports `restoreDefinitions(model, definitions)`. It parses each text with the codec that the subset uses at that position and puts the resulting value into the model. It returns the model and one refusal per text that the subset rejects: `unsupported view definition public.v (FILTER is not supported)`. The driver adds those refusals to the omissions before computing dependents. H1: the deparsed text of every form that the subset accepts parses back (PGA-11-4 checks this on every valid fixture).
- **Writing is the dialect's.** `@uncutsql/postgresql` exports `schemaParts(model)`. It calls `fromDatabaseSchema`, assigns each statement to its part (Decision 5) and encodes each part with the dialect's `format`. The driver returns the result unchanged. Each part is formatter output, so formatting an extracted file changes nothing. H2: the canonical model with restored definitions is accepted by `fromDatabaseSchema`. Today it accepts the canonical model without expressions (`libs/postgresql-driver/DEVELOPMENT.md`, "Extensions").
- **Self-check on every run.** Before returning, the driver parses the parts joined with `\n` in `parts` order, which is the order a directory reader gives them (amended 2026-12-16 by ADR 0062 Decision 5.4), and applies `toDatabaseSchema` and `canonicalDatabaseSchema`. The result must equal `inspectForExtract`'s model without the omitted units, plus the definitions as presence. A difference is a defect: extract fails with "Extracted schema does not read back as the database: <entries>", whatever the flags.
- **Snapshot.** All reads run in one `BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY` transaction, under the session settings of migration transactions, without the migration lock, like `checkpoint`. H3: `pg_get_*def` reads the latest catalog, not the transaction snapshot. A concurrent DDL change can therefore make the self-check fail, and the user runs extract again.

## Decision 7 — Constraint placement

- **Rule: every constraint is written inline**, foreign keys included, whatever the order of tables, with self-references and cycles. This is what `fromDatabaseSchema` writes today (P9). No `ALTER TABLE … ADD CONSTRAINT` is written.
- **Why.**
  - PostgreSQL cannot run an inline forward reference or a cycle in file order ("relation "b" does not exist"). An inline self-reference works, and a cycle works with the second foreign key out of line (P2).
  - Schema files are declarations, never scripts: `toDatabaseSchema` resolves foreign keys in any order (P9), and migrations create tables without foreign keys and add them in phase 11, so "creation order between tables never matters" (ADR 0004 Decision 2). Only the native fixture runner executes schema text, and it runs hand-written fixtures, not extracted files.
  - The catalog does not record the placement: an inline and an out-of-line foreign key give identical `pg_constraint` rows (P2). Any rule is therefore a choice of spelling, and invariant 7 holds with either (ADR 0019).
  - A rule based on file order would tie the spelling to the file names, which depend on collision hashing (Decision 5), and would put a foreign key in a file other than its table's.
- ADR 0019's exception is therefore not needed. This ADR closes that hypothesis.

## Decision 8 — External declarations

`inspectExternalReferences(session, scope, omitted)` (new `libs/postgresql-driver/src/references.ts`) returns `{ externals: DatabaseExternals, omitted: ExtractOmission[] }` for the managed units that `inspectForExtract` kept. An object is **external** when it is outside the scope: in an unmanaged user namespace, or in `pg_catalog` or `information_schema` for relations (a view over `pg_catalog.pg_class` needs `DECLARE EXTERNAL TABLE pg_catalog.pg_class (…)`, as the PostgreSQL README states). Built-in functions and types are never declared. They are written as follows, through `fromDatabaseSchema`, ordered by key:

- **Tables.** `DECLARE EXTERNAL TABLE s.t (c type [NOT NULL], …, PRIMARY KEY (…), UNIQUE (…))`.
  - Referenced by: the target (`confrelid`) of a managed foreign key, or a `pg_depend` row from a managed view's `pg_rewrite` (P3).
  - Columns: the union of the foreign keys' `confkey` and the views' `refobjsubid > 0` columns, in `attnum` order. A view reads every column it names, in `WHERE` too, and `*` reads all (P3). A `refobjsubid = 0` dependency (`count(*)`, P3) adds the table without columns. Each column has `format_type(atttypid, atttypmod)`, or the enum or extension type form, and `NOT NULL` when `attnotnull`.
  - Keys: for each foreign key, the key behind its `conindid` (P5). It is `PRIMARY KEY` when the index is the primary key, and `UNIQUE` otherwise, including a unique index without a constraint (P5). Columns are in index order, and duplicates are removed. This is what the apply-time check compares (ADR 0024 Decision 5).
  - `relkind` must be `r` or `p`. A view, materialized view or foreign table is `unsupported external view auth.active` (P3: `public.av` reads `auth.active`), and its managed dependents are `dependent`.
- **Functions.** `DECLARE EXTERNAL FUNCTION s.f(type, …) RETURNS [SETOF] type [IMMUTABLE | STABLE]`.
  - Referenced by: `pg_depend` rows (`deptype 'n'`) on `pg_proc` from a managed default or generated expression (`pg_attrdef`), `CHECK` (`pg_constraint`), index (`pg_class`), view (`pg_rewrite`), trigger (`pg_trigger`) or function argument default (P4; H4 for argument defaults).
  - Signature: `pg_get_function_identity_arguments` types, `pg_get_function_result` and `proretset`. Volatility is written from `provolatile` unless it is volatile.
  - Unsupported, with their dependents: a `prokind` other than `f`, `OUT`, `INOUT` or `VARIADIC` arguments, argument defaults (`pronargdefaults > 0`, since a call to an external function must pass every argument), and types outside the external type list (ADR 0024 Decision 2).
- **Enums.** `DECLARE EXTERNAL TYPE s.t AS ENUM ('label', …)`, with labels in `enumsortorder` order. Referenced by a `pg_depend` row on `pg_type` from a managed column, function signature or expression (P4). An array type is mapped to its element type. Another external type (domain, composite, range) is `unsupported external type` with its dependents.
- **Extensions.** `DECLARE EXTERNAL EXTENSION name SCHEMA s`, without `VERSION`, for an extension installed in an unmanaged schema, when a managed object depends on one of its members (`pg_depend` `deptype 'e'`): a type or an operator class (P7), a function, or an access method. The version is left out so that an upgrade by the other tool does not fail apply's check (ADR 0026 Decision 7). An extension outside the dialect's catalog is `unsupported external extension`, with its dependents.
- **Not declared:** objects that only function bodies use (P4: no dependency), sequences in unmanaged schemas (`nextval('auth.s')` is `unsupported external sequence`, with its dependents) and anything in a managed namespace.

ADR 0024 Decision 4 named the function with a `(session, scope)` signature. The `omitted` argument and the returned omissions are additions.

## Decision 9 — Invariant 7 on the corpus

`pnpm corpus:postgresql --native` gains an extract stage. It runs for every entry that loads natively (`valid`), in the database where the entry was just loaded:

1. **Scope.** Every user namespace of the loaded database, unless the manifest entry sets an optional `managedSchemas` list. That list exists for platform dumps such as `supabase-postgres`, whose `auth` and `storage` schemas would otherwise be managed.
2. **Extract** with the driver's `extract`, which collects omissions without the CLI.
3. **Round trip.** Concatenate the parts, then parse, `toDatabaseSchema`, `canonicalDatabaseSchema`. When there are no omissions, the result must equal `inspectDatabase(session, scope)`: the apply path, independent of `inspectForExtract`.
4. **Fixed point.** `format(parse(part))` equals each part.
5. **Completeness.** Every relation, function, type, constraint, index, trigger, policy and rule of the scope is either in the extracted model or named by an omission, directly or through its unit.
6. **Replay.** For the expressions that the canonical model compares only as presence: generate the first migration from the extracted files, apply it with the driver to a second fresh database, and compare `catalogFingerprint` of both databases. Entries with omissions skip this step.

**Recording.** The manifest gains an `extract` field per entry, written like `native`: `{ status, server, detail? }` with `status` one of:

- `round-trips`: steps 3 to 6 hold;
- `omissions`: steps 4 and 5 hold, and `detail` gives the count per category and the first three lines;
- `fails`: `detail` names the failed step and its first difference.

The report's Schemas table gains an Extract column, and the Summary gains, per kind, the count of entries that round-trip and the count with complete omissions. `pnpm check` keeps verifying the report from the manifest without a server.

**Acceptance (roadmap).** Every `pg_dump` entry that loads natively is `round-trips` or `omissions`, and none is `fails`. `ddl` entries also run, which ADR 0019 anticipated for migration histories. They are recorded but not counted for the acceptance.

## Decision 10 — CLI messages and documentation

- **Success message.** When the driver has `adopt`, it stays as today. Otherwise: "Extracted schema to schema/. This driver cannot adopt an existing database yet: generate migrations from this schema and apply them to a new database; applying them to this database is not supported." The choice depends on `driver.adopt === undefined`, so the CLI has no PostgreSQL text, and PGA-12 changes nothing in the CLI.
- **Usage.** `uncutsql extract <database> [schema-path] [--allow-omissions]`. The flag has no effect when nothing is omitted, so SQLite accepts it.
- **Documentation per package:**
  - `libs/core/DEVELOPMENT.md`: the contract and the breaking change;
  - `libs/cli/README.md`: extract for PostgreSQL, the layout, `--allow-omissions`, the omission lines and exit status, scope from `managedSchemas`, and the removal of "SQLite only";
  - `libs/cli/DEVELOPMENT.md`: path segments and collision hashing;
  - `libs/postgresql-driver/README.md`: what is extracted, ignored and reported, and the limits;
  - `libs/postgresql-driver/DEVELOPMENT.md`: "Unsupported operations" reduced to `adopt` and `compact`, a new "Extract" section (units, dependents, definitions, self-check, attributes), and `inspectExternalReferences`;
  - `libs/postgresql/DEVELOPMENT.md`: `restoreDefinitions` and `schemaParts`;
  - `apps/postgresql-corpus/DEVELOPMENT.md`: the extract stage and the manifest field.

## Decision 11 — Native test plan

Driver native suite (`libs/postgresql-driver/tests/`, embedded PostgreSQL 18.7):

1. **Empty.** An empty `public` gives no parts. A comment on `public` gives `0-schemas` only.
2. **Every supported kind.** Schemas, a managed extension, enums, a standalone sequence with `OWNED BY`, functions whose argument defaults call each other, tables with defaults, generated, identity and serial columns, `CHECK`, a foreign-key cycle and a self-reference, indexes (expression, predicate, `INCLUDE`, method, operator class), triggers with `WHEN`, views and materialized views with column comments, and comments on every kind. Checks: exact paths and order; the self-check; the fixed point; the corpus replay step on this database.
3. **Omissions.**
   - A partitioned table, referenced by a foreign key of another table and read by a view: one `unsupported`, two `dependent`.
   - A domain column, a user operator, an invalid index (only the index omitted), and an unrepresentable comment.
   - A view whose deparsed text the subset rejects, and a view reading it.
   - `fillfactor` on a table: written without it, `unsupported storage parameter`.
4. **Unmanaged.** `ENABLE`, `FORCE` and both, a policy on a table without row-level security, and a rule. The tables are written, and the lines name the flags.
5. **Ignored.** Owners, grants, column grants and default privileges produce no lines, and the parts are byte-identical to the same database without them.
6. **Externals.** An `auth` schema with `users` (primary key, a unique index without a constraint, a composite unique key referenced in another column order), `uid()`, `role` enum, `citext` and `pg_trgm` in `extensions`, a view with `count(*)`, a trigger calling `auth.trg()`, and a view over `auth.active`. Checks: the exact `3-externals` text; the unsupported external view and its dependent; then a first `apply` of a migration generated from the files passes the external check.
7. **Scope.** A missing listed schema fails with the Decision 1 message. Objects in unmanaged schemas are not extracted, and the notes name those schemas.
8. **Apply unchanged.** A database from test 3 is refused by `apply` with today's first message.
9. **Names.** Tables `Users` and `users`, and schemas `App` and `app`, give hashed segments, the same in every run.

CLI tests without a server, with a fake driver: the exit status and messages with and without `--allow-omissions`, nothing written without the flag, stdout, the success message with and without `adopt`, collision hashing, the `managedSchemas` refusal for SQLite, and unchanged SQLite, libSQL and D1 extract output.

## Decision 12 — Implementation slices

Each slice is one session with green validation. PGA-12 (`adopt`) and PGA-13 (`compact`) are not planned here.

| Slice    | Owner                         | Scope and files                                                                                                                                                                                                                                                                                                                                                                           | Tests and docs                                                                                                                                                                                                                                                                        | Depends on                             |
| -------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| PGA-11-2 | Core / CLI / SQLite drivers   | Contract (Decision 2): `libs/core/src/executor.ts`; SQLite, libSQL and D1 return `ExtractResult`. CLI (Decisions 1, 3, 5, 10): `--allow-omissions`, omission lines and exit status, nothing written on omissions, `managedSchemas` passing and refusal, `notes`, `path` segments and collision hashing in `libs/cli/src/extract.ts`, the success message by `adopt`                       | CLI tests of Decision 11 with a fake driver; existing SQLite, libSQL and D1 extract tests with the new shape. `libs/core/DEVELOPMENT.md` (breaking change), `libs/cli/README.md`, `DEVELOPMENT.md`                                                                                    | —                                      |
| PGA-11-3 | `@uncutsql/postgresql-driver` | Collecting introspection (Decisions 3 and 4): `Refusal` values, `inspectForExtract` with units, the extract-only attribute reads, unmanaged row-level security, policies and rules, the `pg_depend` dependent closure, in `src/inspect.ts` and a new `src/omissions.ts`. Not exported through `extract` yet                                                                               | Unit tests of the closure and ordering. Native tests 3 (without the view-definition case), 4, 5 and 8. `DEVELOPMENT.md` (units, categories)                                                                                                                                           | —                                      |
| PGA-11-4 | `@uncutsql/postgresql`        | Definitions and parts (Decisions 5 and 6): `restoreDefinitions` and `schemaParts`, exported from `src/index.ts`, in a new `src/extract.ts`                                                                                                                                                                                                                                                | Pure tests per definition kind and per part (layout, order, comments, serial, `OWNED BY`, triggers on views). Native: every valid fixture is loaded, its definitions are read under `pg_catalog`, restored and written, and the model equals the fixture's (H1, H2). `DEVELOPMENT.md` | —                                      |
| PGA-11-5 | `@uncutsql/postgresql-driver` | External references (Decision 8): `src/references.ts`, tables, functions, enums, extensions and the unsupported externals                                                                                                                                                                                                                                                                 | Native test 6 without the apply step, and H4. `DEVELOPMENT.md`                                                                                                                                                                                                                        | —                                      |
| PGA-11-6 | `@uncutsql/postgresql-driver` | The `extract` operation (Decisions 1, 6): scope and missing schema, the read-only transaction, definitions under `pg_catalog`, the assembly of slices 3 to 5, dependents of refused definitions, notes, the self-check; exported from `src/index.ts`                                                                                                                                      | Native tests 1, 2, 3 (view definition), 6 (apply step), 7 and 9. `README.md`, `DEVELOPMENT.md` ("Unsupported operations", "Extract")                                                                                                                                                  | PGA-11-2, PGA-11-3, PGA-11-4, PGA-11-5 |
| PGA-11-7 | Corpus                        | Decision 9: the extract stage in `apps/postgresql-corpus/src/native.ts`, the `managedSchemas` and `extract` manifest fields in `manifest.ts`, the column and summary in `render.ts`, completeness and replay                                                                                                                                                                              | Pure tests of the manifest and renderer; a native fixture per status. The regenerated report and `--native` run. `apps/postgresql-corpus/DEVELOPMENT.md`; corpus record in `docs/postgresql-adoption.md`                                                                              | PGA-11-6                               |
| PGA-11-8 | Closure                       | Through the CLI in `apps/demo/tests/postgresql.test.ts`: extract a database with tables, a view, an external `auth` schema and a policy; the run fails without the flag and writes nothing; with the flag it writes the layout; `generate` from the files and `apply` to a new database; `format` changes no file. Roadmap ticks and the milestone record with the corpus acceptance rate | The acceptance test. `docs/postgresql-adoption.md`, roadmap                                                                                                                                                                                                                           | PGA-11-7                               |

**Parallelism.** PGA-11-2 to PGA-11-5 are independent. PGA-11-3 and PGA-11-5 both touch `@uncutsql/postgresql-driver`, but in different files, apart from small changes to `src/inspect.ts` in PGA-11-5. PGA-11-6 to PGA-11-8 are sequential.

## Native probes

PostgreSQL 18.7 was probed through the repository's embedded harness (`startEmbedded` in `libs/postgresql/tests/native/server.ts`), with one fresh database per probe, as superuser. P9 runs the dialect without a server. The probe scripts are not part of the repository.

| #   | Probe                                     | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Version                                   | `server_version` 18.7                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| P2  | Foreign key placement                     | `CREATE TABLE n (id int PRIMARY KEY, parent int REFERENCES n (id))` succeeds. A forward reference inline fails with "relation "b" does not exist" (`42P01`), and so does an inline cycle in one script. The cycle succeeds with the second foreign key added by `ALTER TABLE … ADD CONSTRAINT`. An inline foreign key and an out-of-line one to the same table have identical `pg_get_constraintdef`, `conislocal`, `coninhcount`, `convalidated` and `condeferrable` |
| P3  | View dependencies on an unmanaged schema  | `pg_rewrite` rows of managed views depend (`deptype 'n'`) on `auth.users` per column: `SELECT id, email … WHERE n > 0` on columns 1, 2 and 3; `SELECT *` on all four; `SELECT count(*)` on the table with `refobjsubid` 0. A view over the view `auth.active` depends on its column 1 (`relkind v`). A view calling `auth.uid()` depends on the `pg_proc` row                                                                                                         |
| P4  | Function and type dependencies            | `deptype 'n'` rows on `auth` objects: a column of type `auth.role` (`pg_class`, column), a `CHECK` calling `auth.ok(text)` (`pg_constraint`), a default and a generated column (`pg_attrdef`), an index expression (`pg_class`), a trigger (`pg_trigger`) and a function signature using the enum (`pg_proc`). A `plpgsql` body calling `auth.uid()` records no dependency                                                                                            |
| P5  | Foreign keys to an unmanaged table        | `conindid` names the key each foreign key uses: `users_pkey` (primary key) for `REFERENCES auth.users`, the unique index `users_code` without a constraint for `(code)`, and `users_a_b_key` (unique constraint on `(a, b)`) for `(y, x) REFERENCES (b, a)`. Each foreign key has a `pg_depend` row on that index                                                                                                                                                     |
| P6  | Row-level security, policies and rules    | `ENABLE` sets `relrowsecurity`. `ENABLE` then `FORCE` sets both flags. `FORCE` alone sets only `relforcerowsecurity`. `CREATE POLICY` on a table without row-level security leaves a `pg_policy` row with both flags false, and `DISABLE ROW LEVEL SECURITY` keeps policies. A policy depends on its table (`a`) and on the columns its expression reads (`n`). `CREATE RULE … DO INSTEAD NOTHING` adds a `pg_rewrite` row other than `_RETURN`                       |
| P7  | Extension in an unmanaged schema          | With `citext` and `pg_trgm` in `extensions`, a managed column of type `extensions.citext` depends on the type, and a managed index with `extensions.gin_trgm_ops` on the operator class. Both members have a `deptype 'e'` row on their extension                                                                                                                                                                                                                     |
| P8  | Dependents of a refused object            | With a domain `public.pos`: the column `parent.q` and the function `f(pos)` depend on the domain; the foreign key `child_parent_id_fkey` depends on the column `parent.id` (`n`); the view `pv` depends on that column through its `_RETURN` rule (`n`); the table's own constraints depend on it automatically (`a`)                                                                                                                                                 |
| P9  | Writer and formatter (dialect, no server) | `toDatabaseSchema` maps `CREATE TABLE app.y (… REFERENCES app.x (id))` before `app.x` with a reference back, without a diagnostic. `fromDatabaseSchema` writes both foreign keys inline, in model order. Each statement formatted alone and joined with `\n` gives a text that `format(parse(…))` leaves unchanged. Joined without a separator, it does not                                                                                                           |

Hypotheses left for the slices:

- **H1** (PGA-11-4): the deparsed text of every form that the subset accepts parses back.
- **H2** (PGA-11-4): `fromDatabaseSchema` accepts the canonical model with restored definitions.
- **H3** (PGA-11-6): `pg_get_*def` functions read the latest catalog, not the transaction snapshot.
- **H4** (PGA-11-5): a function argument default that calls a function records a `deptype 'n'` row on it.

## Rejected alternatives

- **A `--schema` flag or extracting every user schema by default** (Decision 1). A flag diverges from the scope `generate` checks. Extracting everything would pull in other tools' schemas, such as Supabase's `auth` and `storage`, against invariant 3.
- **Keeping the executor signature and failing on the first refusal.** That gives neither the complete list nor an opt-in.
- **A separate executor member for diagnostics** (`inspectExtract` and then `extract`). Two round trips on two snapshots can disagree, and every driver would gain a member.
- **Passing `allowOmissions` to the driver.** Whether to accept omissions is the user's decision at the CLI. The driver reports facts.
- **Writing files on omission without the flag.** `writeExtractedSchema` refuses to overwrite a schema, so the run with the flag would then fail.
- **Omitting only the refused column or constraint.** The written table would claim to be complete. Attributes that change only physical behavior are the exception (Decision 3).
- **Exit 0 for unmanaged row-level security**, with a warning. Apply and drift refuse it, so no later command would accept the files against that database.
- **One file per object of every kind**, or SQLite's flat layout. Load order between functions and between views would then depend on file names. Flat names would need schema and table joined in one stem, which can collide.
- **Numbering every file in load order.** Stable for one run only: adding a table renumbers the files after it.
- **Out-of-line foreign keys for cycles or forward references** (Decision 7). Schema files are not executed in file order. The rule would depend on file names and move a table's constraint out of its file.
- **Building text in the driver from `pg_get_*def` output, as `pg_dump` does.** The text would not be canonical, and invariant 7 would rely on a second writer.
- **Reading definitions under `search_path = public`.** User relations in `public` would come out unqualified, which `fromDatabaseSchema` refuses in `FROM` (ADR 0024 P6).
- **Declaring an external extension with its `VERSION`.** An upgrade by the tool that owns it would fail apply's check.

## Consequences

- PostgreSQL gains `extract`. It writes the managed scope as canonical files in a fixed layout: one file per table with its indexes, triggers and comments, and one file per category for the rest. Every part is `fromDatabaseSchema` output, and each run checks that the files read back as the database.
- Objects that cannot be written are listed with category, kind and qualified name. Their dependents are listed too. Extract exits with status 1 and writes nothing unless `--allow-omissions` is given. Row-level security, policies and rules are reported as unmanaged. Roles, grants and ownership are ignored.
- Externals are declared from catalog dependencies: foreign-key targets with their keys, view columns, functions, enums and extensions in unmanaged schemas.
- `MigrationExecutor.extract` takes options and returns omissions. This is a breaking change of core's contract, and SQLite, libSQL and D1 output does not change.
- The corpus records, per entry, whether extraction round-trips, gives complete omissions, or fails.
- Limits:
  - apply and adopt still refuse databases with row-level security, policies or rules until PGA-15, so extracting them needs the flag and leads only to a new database;
  - storage parameters and other physical attributes are omitted, with a line each;
  - `CONCURRENTLY` is never written (ADR 0030);
  - definitions read during concurrent DDL can fail the self-check (H3);
  - `adopt` (PGA-12) is still needed to manage the extracted database itself.
