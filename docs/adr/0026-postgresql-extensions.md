# ADR 0026 — PostgreSQL extensions and extension-provided types, functions, index methods and operator classes

**Accepted (PGA-05-1, 2026-12-02).** This ADR decides how PGA-05 lets schema files declare PostgreSQL extensions and use the types, functions, index access methods and operator classes they provide. It covers the syntax, the core model and the managed scope, name resolution, code generation, migrations, introspection and drift, the apply-time availability check, the language service, the native test environment and the implementation slices. Statements marked P*n* come from the native probes on PostgreSQL 18.7 recorded in [Native probes](#native-probes). Others are hypotheses that the slice implementing them confirms natively.

## Context

- **Core.** `DatabaseSchema` has `externals`, `functions`, `namespaces`, `sequences`, `tables`, `triggers` and `views`, and `DatabaseExternals` holds only `tables` and `functions` (`libs/core/src/model.ts:120-142`). A column's `dataType` is a dialect-owned `SchemaValue` (`model.ts:24`). `validateDatabase` (`libs/core/src/diff.ts:147`) reports `DuplicateExternal` and `ExternalInManagedNamespace` (`diff.ts:284-320`). There is no extension concept.
- **PostgreSQL dialect.**
  - `CREATE EXTENSION` is neither a statement member nor a named rejection (`libs/postgresql/src/codecs/create-function.ts:692-696`), so the dispatch fails with the generic list of supported statements (`libs/postgresql/src/codecs/schema.ts:243-261`).
  - Type names come from a closed built-in list. Quoted and schema-qualified type names are rejected (`libs/postgresql/src/codecs/type-name.ts:418-431`), so `citext`, `public.hstore` and `vector(20)` fail at parse time. `tsvector` is a built-in type outside ADR 0003's subset (`type-name.ts:130-174`), not an extension type, so PGA-05 does not cover it.
  - Index access methods are the six built-in ones. `hnsw`, `ivfflat` and `bloom` are rejected by name (`libs/postgresql/src/codecs/create-index.ts:104-108`; [ADR 0020](0020-postgresql-index-methods-and-materialized-views.md) Decision 2). Operator classes come from a closed `pg_catalog` table checked natively (`libs/postgresql/src/model/operator-classes.ts:10-16`). A class outside it, or qualified by a schema other than `pg_catalog`, is rejected by name (`create-index.ts:288-313`). Default classes come only from that table (`operator-classes.ts:238-248`).
  - An unqualified call to a name that is neither built-in nor declared, such as `uuid_generate_v4()`, is `UndeclaredFunction`. A built-in name also declared in `public` is `AmbiguousFunctionCall` (`libs/postgresql/src/model/function-calls.ts:176-228`; [ADR 0023](0023-postgresql-functions.md) Decision 5). ADR 0023 Decision 3 refuses extension types in function signatures.
  - The language service has no extension declaration. External declarations use the `table` and `function` kinds with an `external …` detail (`libs/postgresql/src/language-service.ts:41-44`). Core symbol kinds are `column`, `function`, `index`, `namespace`, `table`, `trigger` and `view`. A declaration is renamable only when it has a `nameKey` (`libs/core/src/language-service.ts:7-14`, `:36`).
  - Migration scripts never write `IF NOT EXISTS` or `CASCADE` (`libs/postgresql/src/migration/encode.ts:20`).
- **Semantics and code generation.** Arrays and unclassified types resolve to the `opaque` domain (`libs/postgresql/src/semantic/column-type.ts:64`, `:104`), with the warning `postgresql.type.opaque`. The warning tells users to configure a qualified column type override in the mapper profile (`column-type.ts:140-152`). The TypeScript mapper profile has per-kind settings and per-column overrides selected by table and column (`libs/typescript/src/profile.ts:40-72`). It has no setting keyed by type name.
- **Driver.**
  - Introspection and the fingerprint exclude extension-owned rows of `pg_class`, `pg_proc`, `pg_type` and `pg_collation` (`libs/postgresql-driver/src/inspect.ts:41-59`; ADR 0024 Decision 4). `pg_extension` is not read.
  - A managed column whose `format_type` the dialect cannot parse is refused (`column type citext`, `inspect.ts:486-491`). So is an index whose method is not built-in, or whose operator class is outside `pg_catalog` (`inspect.ts:612-623`, `:666-673`).
  - The fingerprint has no extension entry (`libs/postgresql-driver/src/catalog.ts:103`, `:160`). History rows written before an entry existed decode it as empty and report drift in it (`laterEntries`, `libs/postgresql-driver/src/history.ts:66-67`).
  - A database without history must be empty (`isNonempty`, `libs/postgresql-driver/src/index.ts:71-72`, `:282-286`). Every up transaction checks the lock's externals before its script (`index.ts:294-297`, `libs/postgresql-driver/src/externals.ts:150-166`).
  - Migrations run with `search_path = public` (`libs/postgresql-driver/src/connection.ts:195`). The script protocol does not allow `CREATE`, `ALTER` or `DROP EXTENSION` (`libs/postgresql-driver/DEVELOPMENT.md:198-205`).
- **Earlier deferrals to PGA-05.**
  - ADR 0020 rejects extension access methods and operator classes by name.
  - ADR 0023 leaves `uuid_generate_v4()` as `UndeclaredFunction` and refuses extension types in functions.
  - ADR 0024 Decision 4 keeps extension-typed columns and extension operator classes refused in introspection, and excludes extension-owned objects with `pg_depend` `deptype 'e'`.
- **Corpus** (corpus inspection, `rg` over `apps/postgresql-corpus/corpus`):
  - **Declarations.** 20 `CREATE EXTENSION` statements in 9 entries. The [corpus report](../postgresql-corpus-report.md) counts 19 occurrences in 8 schemas, because `temporal-visibility`'s statement is inside a `DO` block. The entries are `danbooru` (5: `btree_gin`, `fuzzystrmatch`, `pg_trgm`, `pgcrypto`, `pgstattuple`), `supabase-postgres` (4), `graphile-starter` (3: `citext`, `pgcrypto`, `uuid-ossp`), `feedbin` (3: `hstore`, `pg_stat_statements`, `uuid-ossp`), and one each in `pagila` (`vector`), `hatchet` (`btree_gist`), `hoppscotch` (`pg_trgm`), `umami` (`pgcrypto`) and `temporal-visibility` (`btree_gin`). 16 statements write `IF NOT EXISTS … WITH SCHEMA`. None writes `VERSION` or `CASCADE`.
  - **Unmanaged schemas.** `supabase-postgres` installs `pg_stat_statements`, `pgcrypto` and `uuid-ossp` into `extensions`, and `supabase_vault` into `vault`. A Supabase project owns neither schema and only references their objects.
  - **Objects used.**
    - `citext`: 44 occurrences in `graphile-starter`, in columns and function signatures.
    - `pg_trgm`: `public.gin_trgm_ops` in 17 `danbooru` indexes, and `gin_trgm_ops` in 2 `hoppscotch` indexes.
    - `pgvector`: in `pagila`, the `public.vector(20)` column and `USING hnsw (embedding public.vector_cosine_ops)`.
    - `hstore`: `public.hstore` in 2 `feedbin` columns.
    - `uuid-ossp`: `DEFAULT public.uuid_generate_v4()` in `feedbin`.
    - `pgcrypto`: `crypt`, `gen_salt` and `gen_random_bytes` in `graphile-starter` function bodies.
    - `btree_gist`: only through `EXCLUDE USING GIST` in `hatchet`. `EXCLUDE` stays a scope limit.
  - The report ranks `CREATE EXTENSION` second (8 schemas, 19 occurrences), `operator class public.gin_trgm_ops` 34th and `index access method hnsw` 61st. `pagila` and `supabase-postgres` stay unverified on 18.7 because `vector` and `supabase_vault` are not available on the server.

## Decision 1 — Syntax: `CREATE EXTENSION`

```
CREATE EXTENSION [IF NOT EXISTS] name [WITH] [SCHEMA schema] [VERSION version]
```

- **Name.** An identifier that folds as elsewhere. Names that are not plain identifiers are quoted (`"uuid-ossp"`). It is never schema-qualified, because PostgreSQL extension names are unique per database.
- **Clauses:**
  - `IF NOT EXISTS` is accepted and kept in the AST, as for `CREATE SCHEMA` and `CREATE TABLE`. It has no meaning in the model, and migrations never write it (Decision 5);
  - `WITH` is accepted and kept: pg_dump writes it, as do 16 of the 20 corpus statements;
  - `SCHEMA schema` is an unqualified identifier. Without it, the extension is in `public`, the schema PostgreSQL picks under the migrations' `search_path = public` (P3);
  - `VERSION version` is a string literal or an identifier, as PostgreSQL accepts. The written spelling is kept. The model stores the text.

  `SCHEMA` and `VERSION` may come in either order, each at most once. A repeated clause gets the rejection "conflicting or redundant options", as in PostgreSQL.

- **Rejected by name**, as "… is not supported yet":
  - `CASCADE`. It installs required extensions that the files do not declare, and those would then be undeclared live objects. The message names the way forward: "CASCADE is not supported yet: declare each required extension with its own CREATE EXTENSION". Required extensions are checked by `ExtensionRequirementMissing` (Decision 3);
  - `FROM old_version`, which PostgreSQL 13 and later reject too.
- **Fixed point.** The AST keeps the written clauses, their order, `WITH`, `IF NOT EXISTS`, the name's quoting and the version spelling. Formatting writes them back, with keywords in the canonical case.
- **Canonical output.** `fromDatabaseSchema` writes `CREATE EXTENSION name SCHEMA schema [VERSION 'version']`. It names the schema explicitly, uses a string literal for the version and quotes the name only when needed. Extensions are written after `CREATE SCHEMA` statements and before external declarations, ordered by requirement, then by name. `extract` (PGA-11) writes them through `fromDatabaseSchema`.
- **Position.** An extension must be declared before the first statement that uses one of its objects, as a function must be (ADR 0023 Decision 5). A schema file then also runs in order with psql. A use before the declaration gets the `Undeclared…` diagnostic of Decision 3, with "… is declared later".
- **`plpgsql`.** `CREATE EXTENSION plpgsql` is rejected with `BuiltinExtension`: "Extension plpgsql is installed in every database; remove the declaration". It lives in `pg_catalog`, which is never managed.

## Decision 2 — Core model: `DatabaseSchema.extensions` and external extensions

```ts
export interface DatabaseExtension {
  /** The name as the database stores it. Unique in a model. */
  readonly name: string;
  /** The namespace that holds the extension's objects; absent in dialects without namespaces. */
  readonly schema?: string;
  /** The pinned version. Absent: the server's default version at creation, never compared. */
  readonly version?: string;
}

export interface DatabaseExternals {
  // …
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly extensions?: readonly DatabaseExtension[];
}

export interface DatabaseSchema {
  // …
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly extensions?: readonly DatabaseExtension[];
}
```

- **Managed scope (ADR 0024).** A managed extension's schema must be a managed namespace. Otherwise the model gets `UndeclaredNamespace`, with the hint "declare an extension that another tool installs with DECLARE EXTERNAL EXTENSION". Creating an extension creates its objects in that schema, so creating one in an unmanaged schema would break invariant 3.
- **External extensions.** An extension installed by someone else in an unmanaged schema, such as Supabase's `extensions` schema, is declared as:

  ```
  DECLARE EXTERNAL EXTENSION name [WITH] SCHEMA schema [VERSION version]
  ```

  `SCHEMA` is required. The declaration makes the extension's objects available, qualified by that schema (Decision 3). As for every external, diff, procedures and lowering ignore it, the canonical form drops it, and the apply-time check verifies it (Decision 7). `ExternalInManagedNamespace` applies: "External extension citext is in managed schema public; declare it with CREATE EXTENSION". Canonical output writes it with the other externals, before tables and functions.

- **Validation** (`validateDatabase`):
  - `DuplicateExtension`, for two extensions with the same name, or an extension that is both managed and external;
  - `DuplicateExternal`, for two external extensions with the same name;
  - the namespace rules above.
- **Diff.** `diffDatabases` compares extensions by name:
  - `ExtensionAdded` and `ExtensionRemoved`;
  - `ExtensionVersionChanged`, when the new model pins a version and the old one pinned another version or none. Unpinning a version is no change;
  - `ExtensionSchemaChanged`, which the PostgreSQL dialect refuses (Decision 5).
- **Snapshots and locks.** `decodeDatabaseSchema` adds `extensions` and `externals.extensions` with strict fields, absent meaning none. Existing models, snapshots and locks decode unchanged, and the lock keeps `formatVersion: 2`. A CLI older than this change rejects a lock that holds extensions.
- **Other dialects (invariant 2).** SQLite (also D1 and libSQL), MySQL, MariaDB and DuckDB refuse a JSON-restored model with non-empty `extensions` or `externals.extensions`. They do so in `fromDatabaseSchema` and in planning, naming each extension: "Extension citext cannot be written: the SQLite subset has no extensions yet". The code is `UnsupportedExtension`. Until PGA-05-4, the PostgreSQL dialect refuses them the same way. DuckDB's `INSTALL`/`LOAD` is a possible later consumer. This ADR does not plan it.

## Decision 3 — What a declared extension makes available

**A closed catalog in the dialect.** The PostgreSQL dialect ships a per-extension catalog. A declared extension, managed or external, makes exactly its catalog entries available. Three options were weighed:

- **User declarations only** (`DECLARE EXTERNAL TYPE` and more). This would need new syntax for types, type modifiers, access methods and operator classes, including default classes. Mistakes would surface only at apply time.
- **A closed catalog.** No user burden, and it is checked natively against the server, as the operator class table is today. It is closed, though.
- **Both.** That combines the cost of both, before any demand for an extension outside the catalog.

The catalog is chosen. User declarations of extension objects are not planned.

- **Initial catalog.** The corpus extensions that a PostgreSQL 18.7 server can provide: `btree_gin`, `btree_gist`, `citext`, `fuzzystrmatch`, `hstore`, `pg_stat_statements`, `pg_trgm`, `pgcrypto`, `pgstattuple`, `uuid-ossp`, and `vector` (pgvector). Each entry lists:
  - **types**: name, accepted type modifiers, and whether arrays are allowed;
  - **functions**: name, argument types, result and volatility, for functions callable from SQL. Support functions with `internal` arguments or results, and type input and output functions, are left out;
  - **index access methods**: for example `hnsw` and `ivfflat` from `vector`;
  - **operator classes**: method, name, input type and default flag. For example, `btree_gist`'s `gist_int4_ops` is the default `gist` class for `integer` (P8);
  - **required extensions** (`requires` in `pg_available_extension_versions`) and **trust** (`trusted`, P1).

  The contrib entries are generated from the extension's `deptype 'e'` members on PostgreSQL 18.7, at the server's default version (P1). The native suite compares each one with the server, as `builtin-functions.ts` and `operator-classes.ts` are checked today. The `vector` entry is written from pgvector's documentation and the corpus. It is a hypothesis until a server with pgvector checks it (Decision 9). Entries are not versioned: a pinned older version may lack an object (hypothesis, not checked).

- **Unknown extension.** A name outside the catalog gets the model diagnostic `UnknownExtension`, located at the name: "Extension postgis is not supported yet; supported extensions: btree_gin, btree_gist, …". The file still parses and formats. `supabase_vault` and PostGIS are in this case. Nothing it would provide is accepted (invariant 2).
- **Required extensions.** If a declared extension requires another one that is not declared, the result is `ExtensionRequirementMissing`: "Extension earthdistance requires extension cube; declare it with CREATE EXTENSION cube". No initial entry requires another (P1). The rule exists for later entries.
- **Types.**
  - The type-name codec accepts catalog type names, unqualified or qualified by one schema, with the modifiers the catalog allows. Every other non-built-in name is rejected as today. A wrong modifier is a parse error in today's form: "citext without type modifiers", or "vector with one positive integer modifier".
  - The model resolves the name against the declared extensions. Unqualified, the type resolves only to an extension in `public`. Migrations run with `search_path = public`, and `format_type` qualifies a type of another schema (P3, P7). Qualified, the qualifier must equal the extension's schema.
  - Failures are `UndeclaredType`. Examples: "Type citext is provided by extension citext, which no CREATE EXTENSION or DECLARE EXTERNAL EXTENSION declares", and "Type citext: extension citext is in schema extensions; write extensions.citext".
  - The model's data type gains `schema`: `{ name: "citext", schema: "public", modifiers?, dimensions? }`. A built-in type has no schema. Written text qualifies the name unless the schema is `public`, as `format_type` does under the migrations' `search_path`.
  - Extension types are accepted in every type position: columns, arrays (`citext[]`, P2), casts, `CREATE FUNCTION` arguments and results (lifting ADR 0023's refusal), and external declarations.
- **Type modifiers.** The catalog gives the rule for each type:
  - `citext` and `hstore` take none;
  - `vector`, `halfvec` and `sparsevec` take one positive integer, the dimension count. Its bounds come from pgvector's documentation (hypothesis).

  The modifier is part of the data type, so `vector(1536)` and `vector(768)` differ, and changing it is a column type change. The pg_dump form `public.vector(20)` is a hypothesis for `format_type` until it is probed.

- **Functions.**
  - Calls resolve against catalog functions with the arity rules of ADR 0023 Decision 5. Unqualified calls resolve to extensions in `public`. Qualified calls resolve when the schema matches (`extensions.uuid_generate_v4()`).
  - Catalog volatility drives `FunctionNotImmutable`.
  - An extension function with a built-in name, such as `pgcrypto`'s `gen_random_uuid()` or `citext`'s `replace` and `regexp_match` (P7), is not "declared in `public`" for `AmbiguousFunctionCall`. PostgreSQL searches `pg_catalog` first, so `gen_random_uuid()` stays the built-in call. Which overload a `citext` argument selects does not matter to the model, because ordering is by phase (Decision 5).
  - An undeclared extension function keeps `UndeclaredFunction`, with the hint "uuid_generate_v4 is provided by extension uuid-ossp; declare it with CREATE EXTENSION "uuid-ossp"".
- **Index access methods.**
  - The parser accepts the built-in methods and the catalog's methods. Any other method keeps its rejection by name ("index access method rum is not supported yet").
  - In the model, a catalog method needs its extension to be declared, or `UndeclaredIndexMethod` is reported: "USING hnsw requires extension vector; declare it with CREATE EXTENSION vector". Access methods have no schema.
- **Operator classes.**
  - The parser accepts catalog classes, unqualified or qualified by one schema. The model applies the type rules: the extension must be declared, the qualifier must match, and an unqualified class needs the extension in `public` (P8: `gin_trgm_ops` is written unqualified under `search_path = public`). It also requires the class's method to be the index's method, as `isOperatorClassOf` does for built-in classes. Failures are `UndeclaredOperatorClass`.
  - Default classes from declared extensions join the built-in defaults: `USING gist (id)` on an `integer` column is valid with `btree_gist` (P8). A default class is not stored, as today.
  - Class parameters (`gist_trgm_ops(siglen = 32)`) stay rejected by name.
- **Operators.** Expressions do not check operators against types, as today for built-in operators. Extension operator spellings that the expression grammar does not parse (for example pgvector's `<=>`) stay rejected by name. PGA-08's grammar decides them.

## Decision 4 — Semantic contract and code generation

- **Columns.** A column of an extension type resolves to the `opaque` domain with the warning `postgresql.type.opaque`, whose message names the qualified type ("Column type public.citext has no semantic domain …"). Users map it with the existing per-column override of the mapper profile. Arrays of extension types are `opaque`, as all arrays are today. Kysely and Effect SQL output follow the existing `opaque` path.
- **No new contract data (invariant 6).** The type's name stays in the model's data type, not in `SemanticSchemaResolution`. A mapping keyed by type name ("every `citext` column is a string") would need the name in the contract. Under invariant 6, that is a general-purpose extension with at least two consumers, for example MySQL spatial types or DuckDB extension types. This ADR does not plan it. The mapper and generators contain no PostgreSQL switch.
- A default that calls an extension function (`uuid_generate_v4()`) is a usable database default for insert omission, as for built-in volatile functions (ADR 0023 Decision 8).
- Foreign keys between extension-typed columns resolve as any other.

## Decision 5 — Migrations

- **Statements.**
  - `CREATE EXTENSION name SCHEMA schema [VERSION 'version']`. The schema is always explicit, and `IF NOT EXISTS` and `CASCADE` are never written;
  - `DROP EXTENSION name`, never with `CASCADE`;
  - `ALTER EXTENSION name UPDATE TO 'version'`.

  The driver's script protocol allows these three forms (Decision 6).

- **Transactions (invariant 4).** P2 confirms that `CREATE EXTENSION` and `DROP EXTENSION` roll back with the transaction, and P4 confirms it for `ALTER EXTENSION … UPDATE TO`. No opt-in is needed. Hypothesis: no catalog extension's install or update script runs a non-transactional command.
- **Ordering by phase.**
  - `CREATE EXTENSION` and `ALTER EXTENSION … UPDATE` run right after `CREATE SCHEMA`, before every other statement.
  - `DROP EXTENSION` runs after every other drop and before `DROP SCHEMA`.
  - Between extensions, creation follows requirements, then names, and drops run in reverse.

  Dependents of extension objects (columns, defaults, indexes, constraints; P7, P8) are thus created after their extension and dropped before it. No per-object dependency is tracked. PostgreSQL refuses `DROP EXTENSION` while a dependent exists (P7, P8), and `DROP SCHEMA` while an extension is in it (P3). A wrong order therefore fails and rolls back. It never cascades.

- **Version.**
  - `ExtensionVersionChanged` generates `ALTER EXTENSION name UPDATE TO 'v'`. Its down migration is not available, with the reason "extension citext cannot be downgraded from 1.8 to 1.6". Contrib extensions ship no downgrade path (P4).
  - Pinning a version on an unpinned extension also generates `UPDATE TO`. Hypothesis: PostgreSQL accepts it as a no-op when that version is already installed.
  - A down migration that recreates a dropped, unpinned extension creates the server's current default version.
- **Schema.** `ExtensionSchemaChanged` is refused when planning with `UnsupportedExtensionChange`: "Extension citext moves from schema public to extensions: moving an extension is not supported yet". `ALTER EXTENSION … SET SCHEMA` works on relocatable extensions (P7). It also changes how every dependent deparses (`ext.citext`, `ext.uuid_generate_v4()`), which this milestone does not plan.
- **Objects owned by an extension are never altered or dropped.** They are not in the model: the catalog is dialect data, not `DatabaseSchema` content. Statements name them only as references: types, calls, methods and classes. External extensions are never created, updated or dropped. Removing an extension that something still uses cannot reach planning, because the use is then `Undeclared…` (Decision 3).
- **Removal decisions.** `ExtensionRemoved` drops without a data decision: no catalog extension has configuration tables (`extconfig`; P2 for `citext`, hypothesis for the others, checked by the catalog slice). A later catalog entry with configuration tables would need a removal decision.

## Decision 6 — Introspection, fingerprint and drift

- **Extensions.** `inspectDatabase` reads `pg_extension` rows whose `extnamespace` is in the managed scope, as `{ name, schema, version }` sorted by name. The version is always present in a live model. `plpgsql` (in `pg_catalog`) and extensions in unmanaged schemas are outside the scope and not read. Extension-owned objects stay excluded (ADR 0024 Decision 4).
- **Extension types.** A managed column, a function argument or a function result whose type is owned by a catalog extension is read from `pg_type`'s namespace and name, with modifiers from `format_type`. The extension may be in a managed or an unmanaged schema. This replaces the refusal `column type citext`. Types owned by an extension outside the catalog, and user types (PGA-04), stay refused by name. The driver uses the catalog that the dialect exports, as it uses `isOperatorClassOf` today.
- **Indexes.**
  - An index whose method belongs to a catalog extension is read like a built-in one.
  - A term's operator class is accepted when the class is owned by a catalog extension and its namespace is that extension's schema. It is stored when it is not the default (P8: `pg_get_indexdef` omits `btree_gist`'s default `gist_int4_ops`).
  - Class parameters stay refused.
- **Invariant 7.** Extract writes `VERSION` from the live model. Parse and `toDatabaseSchema` then give the introspected model. Extension types are written with the qualification rule of Decision 3.
- **Version and drift.**
  - Tip verification compares the live model with the snapshot, version included. An `ALTER EXTENSION … UPDATE` run outside UncutSQL is drift.
  - The final comparison with `desired` (`verifyDesired`) ignores the live version of an extension that `desired` does not pin.
- **Fingerprint.**
  - A new `extensions` entry lists name, schema and version for managed-schema extensions.
  - Extension members are not fingerprinted. Hypothesis: `ALTER EXTENSION … DROP` and `ADD` of a member outside UncutSQL are not detected.
- **History rows.**
  - `laterEntries` gains `extensions`. Rows recorded before this change decode with it empty, and their snapshots have no extensions.
  - Until this change, no managed object could use an extension object: such columns and indexes were refused. An extension in a managed schema was therefore installed by hand and unused. Such a database reports drift in `extensions` once. The remedy is to drop the extension, or to move it to an unmanaged schema and declare it external.
  - This is a **breaking change**, recorded in `libs/postgresql-driver/DEVELOPMENT.md`.
- **First apply.** `isNonempty` also counts extensions in managed schemas. A database whose `public` already holds an extension is not empty, and bringing it under management is adoption (PGA-12). Generated migrations never write `IF NOT EXISTS`, so `CREATE EXTENSION` on an installed extension fails with "extension "citext" already exists" and rolls back (P2). `IF NOT EXISTS` would also silently keep an extension installed in another schema (P2). Hypothesis: managed services (Supabase, Neon, RDS) install nothing but `plpgsql` in `public` of a new database.
- **Script protocol.** The allowed body statements gain `CREATE EXTENSION`, `ALTER EXTENSION` and `DROP EXTENSION`.

## Decision 7 — Apply-time availability check

- **When.** In every up transaction, including one with nothing pending: after the advisory lock and the history verification, and before the ADR 0024 external check and the script. `down` does not run it. A failure in the first transaction stops `apply` before anything is committed.
- **What is checked**, for each extension of `desired.extensions` (the lock's model) against `pg_extension`, `pg_available_extension_versions` and `pg_extension_update_paths`:
  - not installed: a row with that name exists in `pg_available_extension_versions`, with the pinned version if there is one;
  - installed in another schema: reported, because `CREATE EXTENSION` would fail;
  - installed with another version than the pinned one: an update path exists (P4);
  - privileges, when the extension must be created: if it is not `trusted`, the current role must be a superuser; if it is trusted, the role needs `CREATE` on the database (P5).

  Extensions that only intermediate migrations create are not checked. Their statement fails with PostgreSQL's error (P5: "extension "vector" is not available") and rolls back.

- **Error.** One `PostgresExecutionError` that lists every problem in name order: "Extensions are not available on the server: vector is not available (pg_available_extensions has no vector); citext version 9.9 is not available (available: 1.4, 1.5, 1.6, 1.7, 1.8); citext cannot be updated from 1.8 to 1.6 (no update path); pg_stat_statements needs a superuser: it is not trusted and role app is not a superuser". The transaction rolls back, and no script runs in it.
- **External extensions.** The ADR 0024 external check also verifies `desired.externals.extensions`: the extension exists, is in the declared schema, and has the declared version if one is pinned. Its mismatches join the existing message: "extension pgcrypto is missing; extension uuid-ossp is in schema public, declared extensions; extension citext is version 1.6, declared 1.8".

## Decision 8 — Language service

- `CREATE EXTENSION` and `DECLARE EXTERNAL EXTENSION` declare the key `["pg_extension", name]`. The declaration has no `nameKey`, so it is not renamable: the server fixes extension names. It has no completion `kind`, because no completion context expects an extension name.
- Core's `SchemaSymbolKind` gains `extension`. The outline lists managed extensions, and external ones with the detail `external extension`. The VS Code extension maps the kind to a package symbol. This is a language service contract change, not semantic contract data, so invariant 6 does not apply.
- Extension type names, calls to extension functions, extension index access methods and extension operator classes reference the extension's key. Definition goes to the `CREATE EXTENSION` statement, and references list the uses. An unresolved one carries the `Undeclared…` diagnostic of Decision 3.
- Invariant 8: `CREATE EXTENSION` names no table or column. Statements that use extension objects already report their tables and columns, and keep doing so.
- Completion of extension names and of extension type names is not planned.

## Decision 9 — Native test environment

- **What the embedded server provides** (P1): PostgreSQL 18.7 with 62 contrib extensions. These include every catalog extension except `vector`, which is not available (P9). PostGIS and `supabase_vault` are also missing.
- **Contrib extensions are required.** On the embedded server, a catalog contrib extension that is missing from `pg_available_extensions` fails the run, as a packaging regression. It is not skipped.
- **Optional extensions skip with a reason.** A test that needs `vector`, or any extension the embedded build lacks, checks `pg_available_extensions` first. Without it, the test is skipped with the reason "extension vector is not available on this server". `UNCUTSQL_POSTGRES_URL` can point the suite at a server that has pgvector, for example the pgvector container image, to run those tests. The catalog check of the `vector` entry follows the same rule. `libs/postgresql-driver/DEVELOPMENT.md` documents this.
- **Milestone acceptance.**
  - On every server: a schema with a `citext` column and a GIN index with `gin_trgm_ops` is generated and applied natively. It is checked with nothing pending, then torn down.
  - Wherever `vector` is available: a `vector(3)` column and an HNSW index with `vector_cosine_ops`.

  The milestone record states which parts ran.

## Decision 10 — Implementation slices

Each slice is one session with green validation.

| Slice     | Scope                                                                                                                                                                                                                                                                                                                                                                                               | Files                                                                                                                                                                                                             | Depends on                   |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| PGA-05-2  | Core (Decision 2): `DatabaseExtension`, `DatabaseSchema.extensions`, `DatabaseExternals.extensions`, strict decoding, `DuplicateExtension`, `DuplicateExternal` and namespace rules for extensions, diff (`ExtensionAdded`, `ExtensionRemoved`, `ExtensionVersionChanged`, `ExtensionSchemaChanged`). `UnsupportedExtension` in SQLite, MySQL, MariaDB, DuckDB and, until PGA-05-4, PostgreSQL      | `libs/core/src/model.ts`, `decode.ts`, `diff.ts`, `index.ts` and tests, `libs/core/DEVELOPMENT.md`; model and migration entry points of `libs/sqlite`, `libs/mysql`, `libs/duckdb`, `libs/postgresql`, with tests | —                            |
| PGA-05-3  | Catalog (Decision 3): per-extension types with modifier rules, functions, access methods, operator classes with defaults, requirements and trust, for the 11 initial extensions; the generation query recorded; native test comparing each contrib entry with the server and skipping `vector` when absent. No behavior change                                                                      | `libs/postgresql/src/model/extensions/` (new), `src/index.ts` (exports), native catalog test, `libs/postgresql/DEVELOPMENT.md`                                                                                    | —                            |
| PGA-05-4  | Syntax and model of declarations (Decisions 1–3): `CREATE EXTENSION` and `DECLARE EXTERNAL EXTENSION` codecs, dispatch, fixed point, rejections (`CASCADE`, `FROM`, repeated clauses), `toDatabaseSchema` and `fromDatabaseSchema`, `UnknownExtension`, `BuiltinExtension`, `ExtensionRequirementMissing`, `UndeclaredNamespace` hint, `ExternalInManagedNamespace`, canonical order. Corpus record | `libs/postgresql/src/codecs/` (new `create-extension.ts`, `declare-external.ts`, `schema.ts`), `src/model/` (new `extensions.ts`), `src/database.ts`; codec, formatting and model tests; README, DEVELOPMENT.md   | PGA-05-2, PGA-05-3           |
| PGA-05-5  | Extension types (Decision 3): type-name codec for catalog types (qualified, modifiers, arrays, casts), resolution and `UndeclaredType`, data type `schema`, canonical form, types in `CREATE FUNCTION` signatures and external declarations, semantic `opaque` with the qualified name (Decision 4). Corpus record                                                                                  | `libs/postgresql/src/codecs/type-name.ts`, `src/model/data-type.ts`, `extensions.ts`, `functions.ts`, `src/semantic/column-type.ts`, `src/migration/canonical.ts`; tests; README                                  | PGA-05-4                     |
| PGA-05-6  | Extension functions (Decision 3): call resolution against declared extensions, qualification, volatility, no `AmbiguousFunctionCall` for extension overloads of built-in names, `UndeclaredFunction` hint                                                                                                                                                                                           | `libs/postgresql/src/model/function-calls.ts`, `extensions.ts`; tests; README                                                                                                                                     | PGA-05-4                     |
| PGA-05-7  | Index methods and operator classes (Decision 3): parser accepts catalog methods and classes, `UndeclaredIndexMethod`, `UndeclaredOperatorClass`, extension default classes, canonical form. Corpus record                                                                                                                                                                                           | `libs/postgresql/src/codecs/create-index.ts`, `src/model/operator-classes.ts`, `indexes.ts`, `extensions.ts`; tests; README                                                                                       | PGA-05-5                     |
| PGA-05-8  | Migrations (Decision 5): `CREATE`, `DROP` and `ALTER EXTENSION … UPDATE TO` statements, phase ordering, irreversible down for updates, `UnsupportedExtensionChange`; plan and lowering tests                                                                                                                                                                                                        | `libs/postgresql/src/migration/` (`plan.ts`, `lower.ts`, `encode.ts`); tests; DEVELOPMENT.md                                                                                                                      | PGA-05-4                     |
| PGA-05-9  | Introspection (Decision 6): `pg_extension` in the scoped model, extension types in columns and function signatures, extension methods and operator classes in indexes; native tests for `citext`, `hstore`, `uuid_generate_v4()` defaults, `pg_trgm` GIN, `btree_gist` default class and an external extension in an unmanaged schema; invariant 7 round trip                                       | `libs/postgresql-driver/src/inspect.ts` and native tests; `libs/postgresql-driver/README.md`, `DEVELOPMENT.md`                                                                                                    | PGA-05-5, PGA-05-6, PGA-05-7 |
| PGA-05-10 | Drift and execution (Decision 6): `extensions` fingerprint entry, `laterEntries` and an old-row native test (breaking), `isNonempty`, the script protocol forms, `verifyDesired` version rule; native apply tests that create, update and drop extensions, plus rollback                                                                                                                            | `libs/postgresql-driver/src/catalog.ts`, `history.ts`, `index.ts`, `script.ts` and tests; `DEVELOPMENT.md` (breaking changes)                                                                                     | PGA-05-8, PGA-05-9           |
| PGA-05-11 | Apply-time check (Decision 7): availability, schema, update path and privilege checks with their message; external extension checks in the external error. Native tests: `vector` where unavailable, version `9.9`, a missing update path, an untrusted extension under a non-superuser role, an extension in another schema, nothing pending                                                       | `libs/postgresql-driver/src/` (new `extensions.ts`, `externals.ts`, `index.ts`) and native tests; README, DEVELOPMENT.md                                                                                          | PGA-05-10                    |
| PGA-05-12 | Language service (Decision 8): `extension` symbol kind in core, extension declarations, outline, references from types, calls, methods and classes, no rename; VS Code kind mapping                                                                                                                                                                                                                 | `libs/core/src/language-service.ts`, `libs/postgresql/src/language-service.ts`, `apps/vscode` kind mapping, and tests                                                                                             | PGA-05-5, PGA-05-6, PGA-05-7 |
| PGA-05-13 | Closure: the acceptance of Decision 9 as a native test (`citext` and `pg_trgm` GIN always, `vector` and HNSW where available), the corpus record with the acceptance rate, README and roadmap ticks                                                                                                                                                                                                 | `libs/postgresql-driver/tests/` (new extensions native test); `docs/postgresql-adoption.md` milestone record; `docs/roadmaps/postgresql-adoption.md`                                                              | PGA-05-11, PGA-05-12         |

PGA-05-2 and PGA-05-3 can run in parallel. So can PGA-05-5, -6 and -8 after PGA-05-4. Extract (PGA-11) writes extensions and external extensions through `fromDatabaseSchema`, and adoption (PGA-12) decides how an installed extension comes under management. Neither is planned here.

## Native probes

PostgreSQL 18.7 (`aarch64-apple-darwin`) was probed through the native harness that the driver tests use (`libs/postgresql/tests/native/server.ts`, embedded `embedded-postgres` 18.7). Each probe ran in a fresh database created from `template0`, as superuser unless stated. The probe script is not part of the repository.

| #   | Probe                                        | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Available extensions                         | 62 in `pg_available_extensions`, including `btree_gin` 1.3, `btree_gist` 1.8, `citext` 1.8, `cube` 1.5, `earthdistance` 1.2, `fuzzystrmatch` 1.2, `hstore` 1.8, `pg_stat_statements` 1.12, `pg_trgm` 1.6, `pgcrypto` 1.4, `pgstattuple` 1.5 and `uuid-ossp` 1.1 (default versions). Not available: `vector`, `postgis`, `supabase_vault`. All are relocatable, with no fixed schema. Trusted: `btree_gin`, `btree_gist`, `citext`, `cube`, `fuzzystrmatch`, `hstore`, `pg_trgm`, `pgcrypto`, `uuid-ossp`. Not trusted: `bloom`, `earthdistance`, `pg_stat_statements`, `pgstattuple`. Only `earthdistance` requires another extension (`cube`). A new database holds only `plpgsql` 1.0, in `pg_catalog`. `pg_am` has only the six built-in index methods. |
| P2  | Transactions, existing extensions            | Under `SET LOCAL search_path = public`, `CREATE EXTENSION citext` installs 1.8 in `public` with `extconfig` NULL. A column reads as `citext` and `citext[]`. After `ROLLBACK`, the extension and `to_regtype('citext')` are gone. `DROP EXTENSION` rolled back leaves it installed. A second `CREATE EXTENSION citext` fails with "extension "citext" already exists" (42710). `CREATE EXTENSION IF NOT EXISTS citext SCHEMA other` succeeds silently and leaves it in `public`.                                                                                                                                                                                                                                                                           |
| P3  | Schema clause                                | Without `SCHEMA`, under `search_path = public`, the extension goes to `public`. `SCHEMA missing` fails with "schema "missing" does not exist". With an empty `search_path`, it fails with "no schema has been selected to create in". With `hstore` in `app`, a `public` column reads as `app.hstore` under both `public` and `pg_catalog` search paths. The extension has a `deptype 'n'` row on its namespace. `DROP SCHEMA app` fails because "extension hstore depends on schema app".                                                                                                                                                                                                                                                                 |
| P4  | Versions                                     | `citext` installs at 1.4 through 1.8, with update paths only upward (no downgrade path). `VERSION '9.9'` fails with "extension "citext" has no installation script nor update path for version "9.9"". `ALTER EXTENSION citext UPDATE TO '1.6'` rolls back with the transaction. `UPDATE TO '1.4'` from 1.8 fails with "has no update path from version "1.8" to version "1.4"".                                                                                                                                                                                                                                                                                                                                                                           |
| P5  | Unavailable extensions, privileges           | `CREATE EXTENSION nosuch` and `CREATE EXTENSION vector` fail with "extension "…" is not available" (0A000), hinting "The extension must first be installed on the system where PostgreSQL is running". A non-superuser role with `CREATE` on the database creates `citext` and `pgcrypto` (trusted) and owns them. For `pg_stat_statements`, it gets "permission denied to create extension "pg_stat_statements"", hinting "Must be superuser to create this extension".                                                                                                                                                                                                                                                                                   |
| P6  | Required extensions                          | `CREATE EXTENSION earthdistance` fails with "required extension "cube" is not installed", hinting `CASCADE`. With `CASCADE`, `cube` is installed in the same schema, and `earthdistance` has a `deptype 'n'` row on `cube`. `DROP EXTENSION cube` then fails.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| P7  | Dependents of extension objects              | `email citext` and `DEFAULT uuid_generate_v4()` record `deptype 'n'` rows on the type and the function. The default deparses as `uuid_generate_v4()`. `DROP EXTENSION citext` fails with "column email of table t depends on type citext", and `DROP EXTENSION "uuid-ossp"` with "default value for column id of table t depends on function uuid_generate_v4()". After `ALTER EXTENSION … SET SCHEMA ext`, under `search_path = public`, they read as `ext.citext` and `ext.uuid_generate_v4()`. `citext` overloads 15 `pg_catalog` function names (`regexp_match`, `replace`, `split_part`, `strpos`, `translate`, `max`, `min`, …). `pgcrypto` 1.4 adds `public.gen_random_uuid()` next to `pg_catalog.gen_random_uuid()`.                              |
| P8  | Extension index methods and operator classes | `USING gin (title gin_trgm_ops)` and `USING gist (title public.gist_trgm_ops(siglen = 32))` deparse as `gin_trgm_ops` and `gist_trgm_ops (siglen='32')` under `search_path = public`, and with `public.` under `pg_catalog`. With `btree_gist`, `USING gist (id)` on `integer` uses the default class `public.gist_int4_ops`, and `pg_get_indexdef` omits it. With `btree_gin`, `USING gin (id, title gin_trgm_ops)` uses `public.int4_ops` for `id`. `EXCLUDE USING gist (id WITH =, r WITH &&)` works with `btree_gist`. Indexes record `deptype 'n'` on the class. `DROP EXTENSION btree_gist` fails, naming the index and the constraint.                                                                                                              |
| P9  | pgvector                                     | Not available on the embedded server: `CREATE EXTENSION vector` fails as in P5, and `vector(1536)` as "type "vector" does not exist". `format_type` of `vector(n)`, `hnsw` and the `vector_*_ops` classes are not probed (hypotheses).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## Consequences

- Schema files gain `CREATE EXTENSION` and `DECLARE EXTERNAL EXTENSION`. Core gains `DatabaseSchema.extensions` and `DatabaseExternals.extensions`, which other dialects refuse by name. Locks that hold extensions cannot be read by older CLIs.
- Types, functions, index access methods and operator classes become usable from 11 extensions, listed in a closed catalog that is checked natively where the server has them. Other extensions, user declarations of extension objects, operator class parameters, moving an extension to another schema and type-keyed mappings are not supported yet.
- New diagnostics:
  - core: `DuplicateExtension` and `UnsupportedExtension`;
  - PostgreSQL dialect: `UnknownExtension`, `BuiltinExtension`, `ExtensionRequirementMissing`, `UndeclaredType`, `UndeclaredIndexMethod`, `UndeclaredOperatorClass`, `UnsupportedExtensionChange` and the `CASCADE`/`FROM` rejections;
  - driver: the availability error and external extension mismatches.
- Breaking changes, each recorded by its slice:
  - a hand-installed extension in a managed schema is drift for rows recorded before PGA-05, and makes a database without history nonempty;
  - extension-typed columns and extension operator classes are introspected instead of refused.
- Extension columns generate `opaque` types unless a per-column override maps them. The semantic contract does not change.
- Updating an extension version is a one-way migration. Creating an extension needs the privileges of P5, which the apply check reports before any script runs.
- The `vector` half of the acceptance runs only on a server with pgvector. The embedded server does not provide it, so its tests skip with a reason there.
