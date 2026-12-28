# PostgreSQL adoption records

Detailed records for the [PostgreSQL adoption roadmap](roadmaps/postgresql-adoption.md).

## PGA-01-1 — Corpus harness

The harness lives in [apps/postgresql-corpus](../apps/postgresql-corpus/DEVELOPMENT.md) (method, manifest fields, license policy, form keys). `pnpm corpus:postgresql` writes [the corpus report](postgresql-corpus-report.md); `--check` fails when it is stale, and the package tests run that check.

- Corpus: empty (`corpus/manifest.json` has no entries). Acceptance rate: n/a until entries are added.
- Native PostgreSQL loading: added by [PGA-01-2](#pga-01-2--native-validity-check).

## PGA-01-2 — Native validity check

`pnpm corpus:postgresql --native` loads each entry into a fresh database on the pinned PostgreSQL 18.7 server (or `UNCUTSQL_POSTGRES_URL`) and records `valid`, `invalid` or `unverified` in the manifest `native` field; see [native mode](../apps/postgresql-corpus/DEVELOPMENT.md#native-mode). `pnpm test` reads only the recorded field.

- Native probe results: none yet (the corpus is empty).

## PGA-01-3 — DDL corpus entries

Ten `ddl` entries from permissive upstream projects: five hand-written applications, two Prisma and three Drizzle migration histories. Sources and gaps (no Django or TypeORM entry) are listed in [corpus sources](../apps/postgresql-corpus/DEVELOPMENT.md#corpus-sources); per-entry results in the [corpus report](postgresql-corpus-report.md).

- Acceptance: 1 of 10 `ddl` schemas accepted unchanged (10.0%, `vercel-ai-chatbot`).
- Native probe on PostgreSQL 18.7: 9 `valid`; `harbor` `invalid` because a migration alters golang-migrate's own `schema_migrations` table, which no migration creates.
- Harness fix: data statements, `DO` blocks and transaction control are keyed by their first keyword, and `ALTER COLUMN … TYPE` without the type name, so table, CTE and type names no longer split one form into many keys.

## PGA-01-4 — pg_dump corpus entries and ranked report

Five schema-only `pg_dump` entries, each one file copied byte-for-byte at a pinned revision: two Rails `db/structure.sql` (`danbooru`, `feedbin`), a graphile-migrate dump (`graphile-starter`), the Pagila sample schema (`pagila`) and the Supabase PostgreSQL 17 image dump (`supabase-postgres`). Versions come from the `Dumped from database version` line; Rails strips it, so the two Rails entries are `unspecified`. Sources and gaps are in [corpus sources](../apps/postgresql-corpus/DEVELOPMENT.md#corpus-sources); the ranked tables (ddl, pg_dump, overall, environment forms apart) are in the [corpus report](postgresql-corpus-report.md).

- Acceptance: 0 of 5 `pg_dump` schemas, 1 of 15 overall (6.7%); `ddl` unchanged at 1 of 10.
- Most blocking `pg_dump` forms: `USING method` on every index (5 schemas, 576 occurrences), `ALTER TABLE … ADD CONSTRAINT` (5), `COMMENT ON` (5), `CREATE EXTENSION` (5), `CREATE SEQUENCE` (4). Every dump also has `SET` and `set_config` environment forms.
- Native probe on PostgreSQL 18.7: `danbooru`, `feedbin`, `graphile-starter` `valid`; `pagila` (`vector`) and `supabase-postgres` (`supabase_vault` and other Supabase extensions) `unverified`, since the server lacks those extensions.
- Harness fix: the dialect's plural `(… are not supported)` messages now give form keys (`schema-qualified names`, `quoted type names`, `user-defined types`); they were keyed `CREATE TABLE`. The generic `(other statements are not supported)` still falls back to the leading keywords. psql `\restrict` lines, `SET`, `set_config` and `ALTER TABLE ONLY` needed no change.

## PGA-01-5 — Adoption priorities ADR

[ADR 0019](adr/0019-postgresql-adoption-priorities.md) orders PGA-02 to PGA-10 by the report's blocking forms (PGA-08, 03, 06, 02, 05, 07, 04, 09, 10), names PGA-08's first forms (index access methods, then operator classes), accepts out-of-line constraints, `SET DEFAULT` and `OWNED BY` declarations in schema files (PGA-03), and fixes how milestones record acceptance.

- Corpus acceptance (baseline): ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%). History: [corpus acceptance history](../apps/postgresql-corpus/DEVELOPMENT.md#corpus-acceptance-history).

## PGA-08-1 — Index and materialized view model ADR

[ADR 0020](adr/0020-postgresql-index-methods-and-materialized-views.md) adds optional namespaced `options` maps to `DatabaseIndex` and `DatabaseView`, with no lock version change. Other dialects refuse unknown keys by name. In the model, `USING btree` and default operator classes are normalized away. The other five built-in methods (`postgresql:method`) and `INCLUDE` (`postgresql:include`) become index options, and built-in operator classes stay in the term. A materialized view is a view with `postgresql:materialized`. It has no model value for `WITH [NO] DATA`, and indexes on it are out.

- Slices: PGA-08-2, -3, -4, -7, -9 and -10 (files listed in Decision 7). Later planning must add two MySQL/MariaDB second-consumer slices (`mysql:using`, view characteristics) before PGA-08 closes. Indexes on materialized views are an optional third.
- No coverage change: corpus acceptance stays at the PGA-01 baseline.

## PGA-08-2 — Core index field

`DatabaseIndex` gains the optional `options` map of ADR 0020 Decision 2. `decodeDatabaseSchema` validates it with `properties()`, `IndexChanged` compares `options ?? {}`, and `validateDatabase` and the lock `formatVersion` (2) are unchanged. A SQLite model JSON written before the field decodes and diffs unchanged (`libs/core/tests/diff.test.ts`).

- Refusals: SQLite `indexesFromDatabaseSchema`, MySQL/MariaDB and DuckDB `indexSyntax`, and PostgreSQL `indexSyntax` (every key, until PGA-08-3) refuse a non-empty map with `Index <name> of <table> has option <key>, which <dialect> cannot write`. `fromDatabaseSchema`, `planMigration` and PostgreSQL's canonical form all reach these writers; each dialect's `tests/index-options.test.ts` covers both paths. The round-trip checks of MySQL, DuckDB and PostgreSQL `fromDatabaseSchema` treat `options: {}` as absent.
- No coverage change: PostgreSQL parsing is unchanged, so corpus acceptance stays at the PGA-01 baseline.

## PGA-08-3 — Index access methods

`CREATE INDEX … USING method` parses for the six built-in methods. A non-btree method is the `postgresql:method` index option. `USING btree` and no `USING` give the same model, and the driver introspects `pg_am.amname` the same way. Other methods (`hnsw`, quoted `"GIN"`) fail with `(index access method <name> is not supported)`. See [ADR 0020](adr/0020-postgresql-index-methods-and-materialized-views.md) and the [maintainer note](../libs/postgresql/DEVELOPMENT.md).

Native probes on PostgreSQL 18.7 (`libs/postgresql/tests/native.test.ts`):

- `pg_am` with `amtype = 'i'` holds exactly `brin`, `btree`, `gin`, `gist`, `hash` and `spgist`.
- `pg_get_indexdef` writes `USING btree` for an index created without `USING`.
- `USING GIN` folds to `gin`. `USING "GIN"`, `USING hnsw` (no such method without the extension) and `USING heap` (a table method) are rejected.
- `pg_indexam_has_property` capabilities:

  | Method | `can_unique` | `can_multi_col` | `can_order` | `can_include` |
  | ------ | ------------ | --------------- | ----------- | ------------- |
  | btree  | yes          | yes             | yes         | yes           |
  | hash   | no           | no              | no          | no            |
  | gin    | no           | yes             | no          | no            |
  | gist   | no           | yes             | no          | yes           |
  | spgist | no           | no              | no          | yes           |
  | brin   | no           | yes             | no          | no            |

  This corrects ADR 0020's hypothesis: `spgist`, not only `hash`, is single-column. An explicit `ASC` is refused too (`brin (a ASC)`), so the `UnsupportedIndexMethodOption` diagnostic reads the written ordering, not the model.

Corpus (`pnpm corpus:postgresql`):

- `USING method` before: rank 1, 10 schemas, 605 occurrences. After: gone. The 557 `btree`, 74 `gin` and 3 `gist` uses parse.
- Newly exposed forms (overall table): `operator class` (5 schemas, 46), `regconfig` (1, 21, `to_tsvector('…'::regconfig, …)` in gin terms), `index access method hnsw` (1, 1), `ANY, ALL and SOME` (1, 3), `bit` (1, 1), and `CREATE INDEX` (1, 2: `WITH (fastupdate=off)` and a `::bpchar` cast, which the classifier keys by keyword). `INCLUDE` grows to 2 schemas and 4 occurrences, `operator ->` to 2 and 3. `model: UndeclaredTable` grows from 5 schemas (252) to 9 (366), because pg_dump indexes now parse and then reference tables that earlier rejected statements left undeclared.
- Acceptance: unchanged at 1 of 15 (ddl 1 of 10, pg_dump 0 of 5). Every schema that used `USING` is still blocked by other forms.

## PGA-08-4 — Operator classes

Index terms accept a built-in operator class after `COLLATE`, optionally qualified by `pg_catalog`. The model omits a class PostgreSQL would pick anyway, and the driver reads the class from `pg_index.indclass` only when `pg_get_indexdef` writes it. Extension classes, other schemas and parameters fail with `(operator class <name> is not supported)` or `(an operator class with parameters is not supported)`. See [ADR 0020](adr/0020-postgresql-index-methods-and-materialized-views.md) Decision 3 and the [maintainer note](../libs/postgresql/DEVELOPMENT.md).

Native probes on PostgreSQL 18.7 (`libs/postgresql/tests/native.test.ts`):

- `pg_opclass` has 177 classes for the six built-in methods, all in `pg_catalog` (brin 72, btree 44, gin 4, gist 9, hash 41, spgist 7). The dialect's table equals it.
- Column rule confirmed: for every supported type (and arrays) under every method, `pg_get_indexdef` omits exactly the class PostgreSQL picks without one. `character varying` picks the `text` class; arrays pick `array_ops`; `json` has no btree or hash default.
- Expression rule refuted as stated: a default class is not only accepted on types where it is also the default. `bpchar_ops` (btree, hash) and `bpchar_minmax_ops` (brin) are accepted on `text` and `character varying` expressions, and `oid_ops` and `oid_minmax_ops` on `integer` ones, and are then written. These form `ambiguousDefaults`, kept on expression terms. Every other default class is omitted on an expression of any supported type, as on a column. Outside the supported types, `pg_cast` shows more sources (for example `oid` → `int4_ops`, ranges, enums, records); such an expression shows as drift.
- `pg_catalog.text_pattern_ops` is written unqualified. `public.text_ops`, `text_ops` under `gin`, `text_ops` on a `uuid` column and `text_pattern_ops(siglen = 8)` are refused. BRIN `*_bloom_ops` and `*_minmax_multi_ops` take parameters, which stay out of scope.
- `enum_ops` is a built-in `pg_catalog` class (`anyenum`), not a user one as ADR 0020 assumed. It parses; the enum column it indexes stays blocked by PGA-04.

Corpus (`pnpm corpus:postgresql`):

- `operator class` before: overall rank 10, 5 schemas, 46 occurrences. After: `uuid_ops`, `text_ops`, `jsonb_path_ops`, `text_pattern_ops` and `timestamp_ops` parse. Still blocking: `operator class public.gin_trgm_ops` (pg_dump, 1 schema, 17) and `operator class gin_trgm_ops` (DDL, 1 schema, 2), both from the `pg_trgm` extension (PGA-05). `vector_cosine_ops` stays behind `index access method hnsw`.
- Rejected statements fall by 27 (danbooru 7, dittofeed 8, hatchet 1, temporal-visibility 11). `model: UndeclaredTable` grows from 9 schemas (366) to 10 (384), as indexes now parse and reference tables left undeclared.
- Acceptance: unchanged at 1 of 15 (ddl 1 of 10, pg_dump 0 of 5).

## PGA-08-5 — Parenthesized joins and compound operands

View queries accept `( join )` as a FROM item at any depth and parenthesized compound operands, with or without their own `ORDER BY`/`LIMIT`/`OFFSET`. Parentheses that restate left association or set-operator precedence keep no AST node, so `pg_get_viewdef` output (`FROM ((a JOIN b ON ((…))) JOIN c ON ((…)))`) and the plain text give the same model; the encoder writes parentheses only for a right-nested join, a compound against precedence, or an operand with its own clauses. A whole parenthesized query merges its clauses with the outer ones, each at most once, as PostgreSQL does. Derived tables, `LATERAL`, table functions and an alias on a parenthesized join stay rejected by name. See the [maintainer note](../libs/postgresql/DEVELOPMENT.md) (item 10a, which also records the AST change).

Native checks on PostgreSQL 18.7: `valid/views-parenthesized.sql` is accepted and its formatted form gives equal `pg_get_viewdef` snapshots; `invalid/view-duplicate-limit.sql` and `invalid/view-parenthesized-table.sql` are rejected by both.

Corpus (`pnpm corpus:postgresql`):

- `parenthesized join` (pg_dump, 1 schema, 6) and `parenthesized compound operand` (1 schema, 2) are gone. Rejected statements fall by 7 (pagila 6, danbooru 1). One pagila view now stops at `ANY, ALL and SOME` (3 → 4 occurrences).
- Acceptance: unchanged at 1 of 15 (ddl 1 of 10, pg_dump 0 of 5).

## PGA-08-6 — Subqueries

Expressions read scalar subqueries `(query)`, `[NOT] EXISTS (query)`, `ARRAY(query)` and `expr [NOT] IN (query)`, correlated or not, at any depth. The subquery members read the grammar's query through one `lazy` reference tied in `postgresqlGrammar()`; the grammar test still finds no codec built and no operand requested during round trips. View models qualify FROM tables inside subqueries, and `viewReferences` finds them, so view drops and creates follow tables read only in subqueries. CHECK, DEFAULT, generated columns and index expressions and predicates reject subqueries with a committed parse error `(PostgreSQL does not allow subqueries in <position>)` at the query. `ANY`/`ALL`/`SOME`, derived tables and `LATERAL` keep their messages inside subqueries. See the [maintainer note](../libs/postgresql/DEVELOPMENT.md) (item 10b, with the AST and rule changes).

Native checks on PostgreSQL 18.7: `valid/views-subqueries.sql` (pg_get_viewdef layout and plain text) is accepted, and its formatted form gives equal `pg_get_viewdef` snapshots. The corpus migrations from and to an empty database pass for it. The `invalid/subquery-{check,table-check,default,generated,index-expression,index-predicate}.sql` fixtures are rejected by PostgreSQL and by the parser. The `migrations/subquery-views` pair changes a column type of a table read only in a `NOT IN` subquery: it drops and recreates that view and the view reading it from a scalar subquery, and the rows survive.

Corpus (`pnpm corpus:postgresql`):

- `subquery` (pg_dump, 1 schema, 1) is gone; that statement now stops at aggregate `FILTER` (1 schema, 1). Rejected statement counts are unchanged.
- Acceptance: unchanged at 1 of 15 (ddl 1 of 10, pg_dump 0 of 5).

## PGA-08-7 — INCLUDE

`CREATE INDEX … INCLUDE (column, …)` is accepted with plain columns, stored in written order as `postgresql:include` in the index options map, renamed with its columns, and introspected from `pg_index.indkey` after `indnkeyatts`. A change of the list drops and creates the index. See [ADR 0020](adr/0020-postgresql-index-methods-and-materialized-views.md) Decision 4 and the [maintainer note](../libs/postgresql/DEVELOPMENT.md) (item 9c).

Native probes on PostgreSQL 18.7 (`libs/postgresql/tests/native.test.ts`, `libs/postgresql-driver/tests/native.test.ts`):

- `pg_indexam_has_property(…, 'can_include')` is true for btree, gist and spgist and false for brin, gin and hash, confirming the ADR hypothesis. PostgreSQL rejects `INCLUDE` on the other three with `does not support included columns`, which the model reports first.
- `valid/index-include.sql` (btree, partial, gist on an expression, spgist, a quoted column) is accepted, and its formatted form and its JSON-restored model give equal catalogs.
- The `migrations/index-include` pair renames an included column (the index is kept) and extends another index's list (drop and create); up, data and down pass.
- Driver drift: live and declared models are equal, including order; a reordered, shortened or removed list is `IndexChanged`. `INCLUDE` followed by `WITH (…)` is still refused by name.

Corpus (`pnpm corpus:postgresql`):

- `INCLUDE` (ddl 1 schema, 3; pg_dump 1 schema, 1) is gone and no new form replaces it: rejected statements fall from 351 to 348 (hatchet) and 193 to 192 (feedbin).
- Acceptance: unchanged at 1 of 15 (ddl 1 of 10, pg_dump 0 of 5).

## PGA-08-8 — JSON operators -> and ->>

`->` and `->>` are binary operators at PostgreSQL's other-operator level, with `||`, left associative, wherever an expression is read: index terms, CHECK, DEFAULT and view queries. The other JSON and jsonb operators (`@>`, `?`, `#>`, `#>>`, `<@`, `?|`, `?&`) stay rejected with their current message, as ADR 0019 Decision 2 requires until the report shows them blocking. See the [maintainer note](../libs/postgresql/DEVELOPMENT.md) (item 10c).

Corpus (`pnpm corpus:postgresql`, [report](postgresql-corpus-report.md)):

- `operator ->` and `operator ->>` are gone from the blocking forms. Behind them, `tsvector` (ddl 1 schema, 1 occurrence) is newly exposed.
- Acceptance: unchanged at 1 of 15 (ddl 1 of 10, pg_dump 0 of 5).

Native: `valid/json-operators.sql` (a CHECK with `->>` and an expression index on `((payload ->> 'kind'))`) passes the native oracle and the formatting fidelity tests.

## PGA-08-9 — Materialized views: syntax and model

`CREATE MATERIALIZED VIEW [IF NOT EXISTS] name [(columns)] AS query [WITH [NO] DATA]` parses, formats and models as a `DatabaseView` with `options: { "postgresql:materialized": true }` (ADR 0020 Decision 6). Core's `DatabaseView` gains the optional `options` map; SQLite, MySQL, MariaDB and DuckDB refuse any view option by name. `USING`, `WITH (…)`, `TABLESPACE` and indexes on materialized views stay rejected by name. PostgreSQL lowering and canonicalization refuse materialized views until PGA-08-10. See the [maintainer note](../libs/postgresql/DEVELOPMENT.md) (item 10d).

Corpus (`pnpm corpus:postgresql`, [report](postgresql-corpus-report.md)):

- `MATERIALIZED VIEW` is gone from the blocking forms. `pagila`'s `CREATE UNIQUE INDEX rental_category ON public.rental_by_category …` now reports the refusal of an index on a materialized view instead of `UndeclaredTable`, as the ADR expects.
- Acceptance: unchanged at 1 of 15 (ddl 1 of 10, pg_dump 0 of 5).

Native (PostgreSQL 18.7): `valid/views-materialized.sql` (`WITH NO DATA`, `WITH DATA`, `IF NOT EXISTS`, column lists, plain and materialized views reading each other) passes the native oracle and the formatting fidelity test. A catalog snapshot test tells a materialized view from a plain one and compares its `pg_get_viewdef`. The `USING heap`, `WITH (fillfactor = 70)` and `TABLESPACE pg_default` out-of-scope fixtures are accepted by PostgreSQL; `WITH CHECK OPTION` on a materialized view and `CREATE VIEW IF NOT EXISTS` are rejected by it. The native migration corpus and the driver's live-model tests skip the fixture until PGA-08-10.

## PGA-08-10 — Materialized views: migrations and drift

Migrations create (`WITH DATA`, by omitting the clause), drop and recreate materialized views in the view dependency graph, with a `MaterializedViewComputed` warning on each create (ADR 0020 Decision 6). A query change or a switch between plain and materialized is a drop and a create; readers of a recreated view, or of a changed table, are dropped first and created after it. The driver introspects relkind `m` as a view with `postgresql:materialized`, refuses an index on one by name, and accepts the `CREATE MATERIALIZED VIEW` and `DROP MATERIALIZED VIEW` leading keywords (a script format break, recorded in the [package DEVELOPMENT.md](../libs/postgresql/DEVELOPMENT.md#migration-script-format)). `REFRESH` stays the user's job.

Corpus (`pnpm corpus:postgresql`): the report is unchanged; acceptance stays at 1 of 15. `pagila` stays blocked by its index on a materialized view.

Native (PostgreSQL 18.7):

- `valid/views-materialized.sql` now runs in the native migration corpus (empty → schema → empty), the driver executor conformance, and the live canonical model and fingerprint tests.
- Pair case `migrations/materialized-views`: a query change with a dependent plain view, a dropped materialized view, a plain view turned materialized and a new one apply in one transaction over seeded rows; `check.sql` reads the populated views; the down script restores the original catalog.
- Driver drift: after apply, the live model equals the declared one and a second apply finds no drift. Recreating the view with another query is reported by the catalog fingerprint (`views`); replacing it with a plain view is structural drift.

## PGA-08-11-a — MySQL index types and view characteristics ADR

[ADR 0021](adr/0021-mysql-index-types-and-view-characteristics.md) supplies the second consumers that ADR 0020 requires, using native probes on MySQL 8.4.13 and MariaDB 12.3.4 (results in the ADR).

- Indexes: `USING BTREE` is accepted with no model value. MySQL rejects `USING HASH` because InnoDB drops it (note 3502). MariaDB keeps it and models it as `mysql:using: "HASH"`, introspected from `STATISTICS.INDEX_TYPE`. It is refused on a primary key and with `DESC`, and a change drops and recreates the index.
- Views: `SQL SECURITY INVOKER` becomes `mysql:sqlSecurity`, and `WITH [CASCADED | LOCAL] CHECK OPTION` becomes `mysql:checkOption`. Defaults are omitted, and both are introspected from `information_schema.VIEWS`. A change drops and recreates the view. `ALGORITHM` and `DEFINER` stay rejected. This supersedes ADR 0009's "server-derived and not modeled" for `SQL SECURITY`.
- Slices: index types and view characteristics, which are independent of each other. PGA-08 can close once both are done.
- No coverage change: corpus acceptance stays at 1 of 15.

## PGA-08-11-b — MySQL and MariaDB index types

The index slice of [ADR 0021](adr/0021-mysql-index-types-and-view-characteristics.md) (Decisions 1 to 3). It makes MariaDB the second consumer of `DatabaseIndex.options`.

- Syntax: `USING BTREE | HASH` before or after the key parts of `PRIMARY KEY`, `UNIQUE`, `INDEX`/`KEY` and `CREATE INDEX`. It is kept in the AST (`using: { type, position }`) and formats back where it was written. A second `USING`, `USING RTREE`, a quoted type and `PRIMARY KEY … USING HASH` are refused by name. MySQL also refuses `USING HASH` with `USING HASH (InnoDB in MySQL builds a BTREE index and does not keep the type)`.
- Model: `BTREE` has no value. On MariaDB, `HASH` is `mysql:using: "HASH"`, written back after the key parts. MySQL's writer keeps the PGA-08-2 refusal. `DESC` in a key stored as HASH is `UnsupportedIndexOrder`. A HASH index does not cover a foreign key.
- Migration: a type change is a drop and add in the table's `ALTER TABLE`. A rename-only change stays `RENAME INDEX`, which keeps the type.
- Driver: `STATISTICS.INDEX_TYPE` `HASH` is `mysql:using` on MariaDB. A HASH primary key is refused by name.
- Native tests on MySQL 8.4.13 and MariaDB 12.3.4: the `index-types.sql` fixtures of both packages are introspected without drift and migrate through the executor. A MariaDB migration sequence (add HASH, rename, unrelated `ADD COLUMN`, remove HASH) shows no drift after each step.

Probes (MariaDB 12.3.4, `INDEX_TYPE` of a `UNIQUE` key declared without `USING`). They confirm the long-unique hypothesis of ADR 0021 Decision 2, with a limit of 3072 bytes inclusive:

| Key                                                 | Type         |
| --------------------------------------------------- | ------------ |
| `varchar(768)` utf8mb4 / `varchar(769)`             | BTREE / HASH |
| `varchar(1024)` utf8mb3 / `varchar(1025)`           | BTREE / HASH |
| `varchar(3072)` latin1 / `varchar(3073)`            | BTREE / HASH |
| `varbinary(3072)` / `varbinary(3073)`               | BTREE / HASH |
| `(int, varchar(767))` / `(int, varchar(768))`       | BTREE / HASH |
| `(bigint, varchar(766))` / `(bigint, varchar(767))` | BTREE / HASH |
| `text` prefix 768 / prefix 769 (utf8mb4)            | BTREE / HASH |
| `blob`, `tinytext` without prefix                   | HASH         |
| four `char(255)` + `char(3)` / `char(4)` utf8mb4    | BTREE / HASH |

Narrowing of ADR 0021 Decision 2: on MariaDB, a written short `UNIQUE … USING HASH` (on `int`, or (`int`, `int`)) becomes a BTREE at the next `ALTER TABLE` of its table. This was probed with `ADD COLUMN`, `ADD INDEX`, `RENAME INDEX`, `COMMENT`, `ENGINE=InnoDB` and `ALTER COLUMN … SET DEFAULT`. CREATE INDEX does it too, so in a single CREATE TABLE plus CREATE INDEX file, the earlier short HASH key is already BTREE. Non-unique HASH keys and server-chosen HASH keys keep their type. `toDatabaseSchema` therefore reports `UnsupportedIndexType` for a `UNIQUE … USING HASH` that the long-unique rule does not imply. The byte count needs declared charsets, so a `varchar` key without one is refused. ADR 0021 has a revision note.

Not covered: a non-unique key longer than 3072 bytes is cut to a prefix by MariaDB (note 1071, observed on `KEY k (varchar(1000)) USING HASH`, which reads back as `(a(768))`). This applies to BTREE keys too, and is outside this slice.

Corpus acceptance stays at 1 of 15: no PostgreSQL form changes.

## PGA-08-11-c — MySQL and MariaDB view characteristics

The view slice of [ADR 0021](adr/0021-mysql-index-types-and-view-characteristics.md) (Decisions 4 and 5). It makes MySQL and MariaDB the second consumer of `DatabaseView.options`. With PGA-08-11-b, ADR 0020's second-consumer requirement is met.

- Syntax: `CREATE SQL SECURITY {DEFINER | INVOKER} VIEW` and `… WITH [CASCADED | LOCAL] CHECK OPTION`, kept in the AST as written (`security`, `checkOption: { level? }`) and formatted to a fixed point. `OR REPLACE`, `ALGORITHM` and `DEFINER` stay refused by name.
- Model: `mysql:sqlSecurity: "INVOKER"` and `mysql:checkOption: "CASCADED" | "LOCAL"`, defaults omitted. `fromDatabaseSchema` writes `SQL SECURITY INVOKER` and always the level. Other keys (for example `postgresql:materialized`) and other values are refused by name. MariaDB uses the shared code.
- Migration: a characteristics-only change is a `ReplaceView`: `DROP VIEW` of the view and its readers, then `CREATE VIEW` in dependency order (pair case `view-characteristics`).
- Driver: `information_schema.VIEWS.SECURITY_TYPE` and `CHECK_OPTION`, read by a new `views` inspection statement. The migration script check accepts `CREATE SQL SECURITY … VIEW`.
- Native tests on MySQL 8.4.13 and MariaDB 12.3.4: the `view-characteristics.sql` fixture parses, formats and restores to equal catalogs (the snapshot now compares `SECURITY_TYPE` and `CHECK_OPTION`), and the live model equals the parsed one on both drivers. The migration pair case runs on both servers. A driver sequence (plain, `INVOKER` + `LOCAL`, `DEFINER` + bare check option) shows no drift after each step, and an out-of-band `ALTER VIEW` that resets the characteristics is reported as drift.

Corpus acceptance stays at 1 of 15: no PostgreSQL form changes.

## PGA-08-11-d — ANY, SOME and ALL comparisons

`expr op ANY | SOME | ALL (…)` with `=`, `<>` (and `!=`), `<`, `<=`, `>` and `>=`.

- AST: `QuantifiedComparison` (`expression`, `operator`, `quantifier`, `array`: any expression) and `QuantifiedSubquery` (`query` instead of `array`). The quantifier is kept as written: `SOME` is not normalized to `ANY`, so formatting is a fixed point (PostgreSQL itself prints `ANY`). The model stores expressions as source text, so the model is unchanged and has no `SOME`/`ANY` question; index predicates still compare by presence.
- `(` followed by `SELECT`, `VALUES`, `WITH` or `TABLE` reads a query, otherwise an array expression (`ANY ((SELECT …))` is an array expression holding a scalar subquery). The form binds at the comparison level and ends with a token, so it may be followed by another operator; the encoder parenthesizes a quantified left operand (`(a = ANY (b)) = c`).
- `QuantifiedSubquery` is a subquery node: accepted in view queries, rejected in CHECK, DEFAULT, generated columns and index expressions and predicates, naming the position.
- Still rejected by name: `ANY`, `ALL` and `SOME` after other operators (`LIKE`, `ILIKE`, `+`, regular expressions) and without an operator.
- Native: an index predicate `status = ANY (ARRAY[20, 30])` and views using `= ANY (ARRAY[…])`, `= SOME (SELECT …)` and `<> ALL (SELECT …)` apply on PostgreSQL and show no drift (`libs/postgresql-driver/tests/native.test.ts`).

Corpus acceptance stays at 1 of 15 (6.7%): danbooru no longer reports `ANY, ALL and SOME` (the form left both rankings) but is blocked by other forms.

## PGA-08-11-e — View WITH queries

`WITH name [(column [, …])] AS (query) [, …]` before a view query (`CREATE VIEW`, `CREATE MATERIALIZED VIEW`).

- AST: `Query.with` is a list of `CommonTableExpression` (`name`, `columns?`, `query`). The structure is kept as written, so formatting is a fixed point.
- Subqueries in view expressions and parenthesized operands accept a `WITH` prefix too, as PostgreSQL does (same query codec). A `WITH` before a parenthesized query that has its own `WITH` is rejected, as in PostgreSQL.
- Scope: a CTE sees the CTEs before it, not itself; the query holding the `WITH` (and its subqueries) sees them all. A schema-less `FROM` reference to a CTE name stays unqualified in the model and is not a view dependency, so a CTE shadows a table of that name; a schema-qualified reference is always the table. Tables read in CTE bodies are dependencies.
- Rejected by name: `WITH RECURSIVE`, `MATERIALIZED` and `NOT MATERIALIZED`, `SEARCH`, `CYCLE`, data-modifying bodies (`INSERT`, `UPDATE`, `DELETE`, `MERGE`), duplicate CTE names, and a column list longer than the CTE's known columns (fewer names rename the first columns, as in PostgreSQL).
- The report's `WITH` row (harbor, hoppscotch, umami) counts top-level `WITH … UPDATE | DELETE` statements. They are data operations, out of scope, and still rejected.
- Native: views and a materialized view with CTEs apply with no drift, and a migration that changes a CTE query drops and recreates the view (`libs/postgresql-driver/tests/native.test.ts`). The live diff does not compare view queries; the fingerprint does.

Corpus acceptance stays at 1 of 15 (6.7%); `docs/postgresql-corpus-report.md` is unchanged.

## PGA-08-12 — Regular expression and JSON containment operators

`~`, `~*`, `!~`, `!~*`, `@>`, `?` and `#>` are binary operators at the other-operator level, with `||`, `->` and `->>`: left associative, kept opaque in the model, accepted wherever an expression is read (CHECK, DEFAULT, index terms, view queries). `#>>`, `<@`, `?|`, `?&`, `@?`, `@@`, `#-` and a prefix `~` stay rejected with `operator X is not supported`. The lexer already scanned `?` as an operator character with maximal munch, so only `binaryPrecedence` changed.

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

The report did not change: no corpus schema was blocked by these operators.

Native: `valid/regex-operators.sql` (CHECK, DEFAULT, expression indexes and a view using each operator) passes the native oracle and the formatting and model fidelity tests. The migration pair `operator-changes` changes `~` to `~*` in a CHECK and `@>` to `?` in a view, and applies and reverts on PostgreSQL.

## PGA-08 — Expression, index and view coverage (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Blockers left in the [report](postgresql-corpus-report.md):

- `operator class gin_trgm_ops` (ddl, 1 schema, 2 occurrences) and `operator class public.gin_trgm_ops` (pg_dump, 1 schema, 17): extension operator classes, owner PGA-05 ([ADR 0020](adr/0020-postgresql-index-methods-and-materialized-views.md) Decision 3).
- `index access method hnsw` (pg_dump, 1 schema, 1): extension access method, owner PGA-05 (ADR 0020 Decision 2).
- `CREATE INDEX` (pg_dump, 1 schema, 2): includes storage parameters such as `WITH (fastupdate=off)` in danbooru, excluded by ADR 0020 Decision 5.
- The refusal of an index on a materialized view (pg_dump, 1 schema, 1): index on a materialized view, left rejected by ADR 0020 Decision 7.

The report's `WITH` row (ddl, 3 schemas, 11 occurrences) counts top-level `WITH … UPDATE | DELETE` statements in harbor, hoppscotch and umami. They are data operations, out of scope.

The regular expression operators and the JSON operators `@>`, `?` and `#>`, which were not in the report, are accepted by [PGA-08-12](#pga-08-12--regular-expression-and-json-containment-operators).

Covered by the slice records above: `ANY`, `SOME` and `ALL` (PGA-08-11-d), view `WITH` (PGA-08-11-e), subqueries, parenthesized joins, `->` and `->>`, access methods, built-in operator classes, `INCLUDE`, materialized views, and the MySQL and MariaDB consumers of the index and view maps (PGA-08-11-b and -c).

## PGA-03-1 — Out-of-line constraints

`ALTER TABLE [ONLY] [schema.]table ADD [CONSTRAINT name] table_constraint` ([ADR 0019](adr/0019-postgresql-adoption-priorities.md) Decision 3), with the table constraints `CREATE TABLE` accepts (`PRIMARY KEY`, `UNIQUE`, `FOREIGN KEY`, `CHECK`).

- Syntax: `AlterTable { only?, schema?, table, action: { _tag: "AddConstraint", constraint } }`, kept as written (`ONLY`, qualification, `CONSTRAINT` name), so formatting is a fixed point. Statement dispatch reads `ALTER TABLE` next to `CREATE <key>` (`ALTER_TABLE` member); any other `ALTER` still gets the generic `(other statements are not supported)` message.
- Rejected by name, as committed errors: `ADD COLUMN` and implicit columns, `ADD EXCLUDE`, every other action (`DROP …`, `RENAME …`, `ALTER COLUMN …`, `SET …`, `ATTACH PARTITION`, `ENABLE ROW LEVEL SECURITY`, `OWNER TO`), `IF EXISTS`, `table *`, a second action, `USING INDEX` and `NOT VALID`. A rejected action is named with the key the corpus classifier gives it (`ALTER TABLE … ALTER COLUMN … SET DEFAULT`), so the report keys of the still-rejected forms did not change; `IF EXISTS` and `*` are named only before an otherwise accepted action.
- Model: `toDatabaseSchema` appends the constraint, in document order, to the target table's constraints, so the model equals the inline form written last in the element list. `fromDatabaseSchema` still writes inline constraints; migrations, diff and driver are unchanged.
- Diagnostics: `UndeclaredTable` (no earlier `CREATE TABLE`), `AlterTableTargetNotTable` (a view or an index), `DuplicateConstraintName` (name already on the table, from a table or column constraint or an earlier `ALTER TABLE`; never an override) and `NameTooLong`. Foreign-key cycles between two tables map, since only the out-of-line form can write them.
- Native probe (PostgreSQL 18.7): `ALTER TABLE ONLY t ADD …` and `ALTER TABLE t ADD …` give equal catalog snapshots on a plain table for primary key, unique, check and foreign key, confirming the ADR 0019 hypothesis (`libs/postgresql/tests/native.test.ts`). The fixture `alter-table-constraints.sql` passes the acceptance oracle, formatting fidelity and model fidelity.
- Language service: the `REFERENCES` target table and columns of an out-of-line foreign key are references; `ALTER TABLE` is not in the Outline.

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

`ALTER TABLE … ADD CONSTRAINT` (10 schemas, 420 occurrences) and `ALTER TABLE … ADD UNIQUE` (1, 2) left the report, but no schema becomes accepted. Newly exposed blocking forms:

- `model: UndeclaredTable` (ddl 6 schemas, 277 → 348 occurrences; pg_dump 4, 109 → 187): the `ALTER TABLE` now parses, but its table's `CREATE TABLE` is rejected for another reason (`serial`, enums, `CREATE TYPE`, …).
- `model: DuplicateConstraintName` (ddl, 1 schema, 1): hoppscotch drops a constraint with a rejected `DROP CONSTRAINT` and adds it again.

Still blocking, owned by the rest of PGA-03: `ALTER TABLE … ALTER COLUMN … SET DEFAULT` (ddl 1 schema, 42; pg_dump 3, 99) and `ALTER SEQUENCE … OWNED BY` (pg_dump 3, 99).

## PGA-03-2 — Out-of-line defaults

`ALTER TABLE [ONLY] [schema.]table ALTER [COLUMN] column SET DEFAULT expression` ([ADR 0019](adr/0019-postgresql-adoption-priorities.md) Decision 3).

- Syntax: action `SetDefault { column, expression, columnKeyword? }`, kept as written (the `COLUMN` word, `ONLY`), so formatting is a fixed point. The expression is the full `a_expr`, not the `b_expr` of an inline `DEFAULT`; subqueries are rejected as `DEFAULT expressions`. Every other `ALTER COLUMN` action stays rejected with the same corpus keys.
- Model: `toDatabaseSchema` appends a `Default` constraint to the column, in document order, so the model equals the inline form. Diagnostics: `UndeclaredTable`, `AlterTableTargetNotTable`, `UndeclaredColumn`, `DuplicateDefault` (a second default is never an override) and `InvalidColumnDefault` (identity or generated column; PostgreSQL rejects both, confirmed by the `rejected/invalid/alter-default-*.sql` fixtures). `fromDatabaseSchema` writes the inline form and parenthesizes an `a_expr`-only default.
- Fixture `valid/alter-table-defaults.sql` passes the acceptance oracle and the formatting and model fidelity checks. The two invalid fixtures parse and are rejected by the model, so conformance accepts either rejection.

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

`ALTER TABLE … ALTER COLUMN … SET DEFAULT` left the report. The `nextval('s'::regclass)` defaults it carried now block as `regclass` (pg_dump 4 schemas, 167 occurrences) and `model: UndeclaredTable` grows (ddl 348 → 364). `ALTER SEQUENCE … OWNED BY` remains.

## PGA-03-3 — Sequences model ADR

[ADR 0022](adr/0022-postgresql-sequences-and-serial.md) decides how PGA-03 adds sequences. Its native probes on PostgreSQL 18.7 are recorded in the ADR.

- Core: optional `DatabaseSchema.sequences` with a dialect-normalized `definition` (type, start, increment, bounds, cache, cycle, defaults omitted) and a typed `owner`. Diff changes: added, removed, changed and renamed. A rename is detected only through the owner. SQLite, MySQL, MariaDB and DuckDB refuse sequences by name. DuckDB and MariaDB are named as possible second consumers, not planned.
- Syntax: `CREATE SEQUENCE [IF NOT EXISTS]` with its options and `OWNED BY`. `TEMP`, `UNLOGGED`, `SEQUENCE NAME` and `RESTART` stay rejected. In `ALTER SEQUENCE`, only `OWNED BY table.column` is accepted, folded in document order through a dispatch next to `ALTER TABLE`.
- `serial` types expand to the pg_dump model: an owned `<table>_<column>_seq` sequence, `NOT NULL` and a `nextval` default. The spelling is kept only in the AST. A derived-name collision is a diagnostic, not a counter.
- `nextval('name')` and `nextval('name'::regclass)` give one model value, and `regclass` is accepted only there. Two forms accepted today become diagnostics (breaking): an undeclared sequence (`UndeclaredSequence`), and `currval`, `setval` or `lastval` in schema expressions.
- Migrations: four new phases. `serial`↔identity switches lower in one migration and warn that numbering restarts. Dropping a sequence warns about the lost value. Three new script keywords.
- Driver: sequences from `pg_sequence`, owners from `pg_depend` `deptype 'a'` (identity `'i'` stays in identity columns), and `nextval` defaults from the `pg_attrdef` dependency.
- Codegen: a `nextval` default is a usable default, so `serial` columns are optional on insert in Kysely and Effect SQL.
- Slices: PGA-03-4 core, -5 syntax and model, -6 `OWNED BY` folding, -7 migrations, -8 driver and drift, -9 semantic and codegen.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-03-4 — Core sequences

[ADR 0022](adr/0022-postgresql-sequences-and-serial.md) Decision 1: `DatabaseSchema.sequences`, `DuplicateSequence`, `UndeclaredNamespace` and `UndeclaredSequenceOwner`, the four sequence changes and procedures. Maintainer notes are in [`libs/core/DEVELOPMENT.md`](../libs/core/DEVELOPMENT.md#sequences).

- Table and column renames exist only after `resolveMigrationDecisions`, so `diffDatabases` compares owners without them and `resolveMigrationDecisions` recomputes the sequence changes with the decided renames.
- Refusals: SQLite, MySQL, MariaDB and DuckDB refuse sequences by name in `fromDatabaseSchema` and in lowering (`UnsupportedSequence`). PostgreSQL does the same until PGA-03-5-a (model) and PGA-03-7 (lowering).

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-03-5-a — CREATE SEQUENCE and nextval defaults

[ADR 0022](adr/0022-postgresql-sequences-and-serial.md) Decision 2 without `ALTER SEQUENCE`, and Decision 4. Maintainer notes are in [`libs/postgresql/DEVELOPMENT.md`](../libs/postgresql/DEVELOPMENT.md) (item 9b).

- `CREATE SEQUENCE` parses, formats as a fixed point and maps to `DatabaseSequence`. Its parameters equal identity parameters through one shared normalization (`canonicalSequenceValues`).
- `nextval('s')`, `'s'::regclass` and `CAST('s' AS regclass)` give one `NextValue` default. `regclass` is accepted only as the cast of a string literal.
- Breaking: an undeclared sequence in `nextval`, and `currval`, `lastval` and `setval`, become diagnostics (README and `DEVELOPMENT.md` of the package).
- `fromDatabaseSchema` writes unowned sequences and `nextval` defaults. An owned sequence is refused by name until `ALTER SEQUENCE … OWNED BY` (PGA-03-6), which is also where `DuplicateSequenceOwner` becomes reachable: a `CREATE SEQUENCE` has one `OWNED BY` and PostgreSQL allows several sequences on one column.
- Valid fixtures with sequences are excluded from the native migration tests until PGA-03-7 lowers sequences. The catalog snapshot compares sequences and their owners; a native test checks that the P6 `nextval` spellings give equal catalogs.
- Native probes: the new fixtures were accepted or rejected by PostgreSQL 18.7 as classified (valid, `rejected/invalid`, `rejected/out-of-scope`).

Corpus acceptance stays 1 of 15 (6.7%); `pnpm corpus:postgresql` refreshed [the report](postgresql-corpus-report.md). `CREATE SEQUENCE` is no longer a blocking form of the DDL corpus and `regclass` no longer blocks any pg_dump schema; `ALTER SEQUENCE … OWNED BY` (PGA-03-6) and `serial` (PGA-03-5-b) still do.

## PGA-03-5-b — serial types

[ADR 0022](adr/0022-postgresql-sequences-and-serial.md) Decision 3. Maintainer notes: [`libs/postgresql/DEVELOPMENT.md`](../libs/postgresql/DEVELOPMENT.md) (item 9c).

- `smallserial`/`serial2`, `serial`/`serial4` and `bigserial`/`serial8` parse as a `CREATE TABLE` column type and format as written. Elsewhere they are rejected by name.
- The model is the pg_dump form: integer type, `NOT NULL`, `NextValue` default and an owned sequence `<table>_<column>_seq` named with the shared `makeObjectName`. `id serial PRIMARY KEY` equals the explicit `CREATE SEQUENCE … OWNED BY` plus `SET DEFAULT nextval(…)` form.
- Diagnostics: `InvalidSerialColumn` (with `DEFAULT`, `NULL`, identity, generated, or a later `SET DEFAULT`) and `SerialSequenceNameCollision`.
- `fromDatabaseSchema` writes the spelling for an exact expansion and round-trips it.
- Native (PostgreSQL 18.7): the derived name, `NOT NULL` and the catalog match the explicit form for the P1a, P1b and P1e cases.
- `DuplicateSequenceOwner` does not exist yet; PGA-03-6 must treat a serial-expanded owner as already set.

Corpus acceptance stays 1 of 15 (6.7%); [the report](postgresql-corpus-report.md) is refreshed. `serial` and `bigserial` no longer block any schema (they were forms 9 and 17), and `model: UndeclaredTable` drops from 6 to 4 schemas, so the next blockers are `ALTER TABLE … ADD COLUMN`, `CREATE FUNCTION` and `ALTER SEQUENCE`.

## PGA-03-6 — ALTER SEQUENCE OWNED BY

[ADR 0022](adr/0022-postgresql-sequences-and-serial.md) Decision 2, the `ALTER SEQUENCE` half. Maintainer notes: [`libs/postgresql/DEVELOPMENT.md`](../libs/postgresql/DEVELOPMENT.md) (item 9d).

- `ALTER SEQUENCE [schema.]name OWNED BY [schema.]table.column` parses, formats as a fixed point and folds into the sequence's `owner` in document order, so the model equals `CREATE SEQUENCE … OWNED BY`. The other actions are rejected under the corpus keys: `RESTART`, `RENAME TO`, `SET SCHEMA`, `OWNER TO`, any option, `IF EXISTS`, `OWNED BY NONE` and `multiple ALTER SEQUENCE options`. pg_dump's `ALTER TABLE seq OWNER TO` keeps its rejection.
- Diagnostics: `UndeclaredSequence`, `UndeclaredTable`, `UndeclaredColumn`, `SequenceOwnerNotTable`, `SequenceOwnerSchema` and `DuplicateSequenceOwner` (from `CREATE SEQUENCE … OWNED BY`, an earlier `ALTER SEQUENCE` or a serial expansion; never an override). `CREATE SEQUENCE … OWNED BY` shares the owner checks.
- pg_dump's spelling of a serial column (P10: `NOT NULL` table, `CREATE SEQUENCE … AS integer START WITH 1 INCREMENT BY 1 NO MINVALUE NO MAXVALUE CACHE 1`, `ALTER SEQUENCE … OWNED BY`, `ALTER TABLE ONLY … SET DEFAULT nextval(…)`) gives the model of `id serial PRIMARY KEY`, and `fromDatabaseSchema` writes it back as `serial`.
- `fromDatabaseSchema` writes a non-serial owned sequence as `CREATE SEQUENCE` before the tables and `ALTER SEQUENCE … OWNED BY` after all tables. No owned-sequence refusal remains.
- Language service: the owner table and column are references; `ALTER SEQUENCE` is not outlined.
- Fixtures: `valid/alter-sequence.sql`, `rejected/invalid/alter-sequence-undeclared.sql` and `-owner-schema.sql`, `rejected/out-of-scope/alter-sequence-restart.sql`, `-owned-by-none.sql` and `-duplicate-owner.sql`. The native suite on PostgreSQL 18.7 accepts the valid and out-of-scope ones, rejects the invalid ones, and the valid one passes the formatting fidelity check.

Corpus acceptance stays 1 of 15 (6.7%): ddl 1 of 10, pg_dump 0 of 5; `pnpm corpus:postgresql` refreshed [the report](postgresql-corpus-report.md). `ALTER SEQUENCE … OWNED BY` left the pg_dump blockers (3 schemas, 99 occurrences) and `model: UndeclaredTable` grows (pg_dump 126 → 136). The DDL form `ALTER SEQUENCE` is now keyed `ALTER SEQUENCE … AS`. The next pg_dump blockers are `COMMENT ON`, `CREATE EXTENSION`, `model: UndeclaredTable` and `CREATE FUNCTION`.

## PGA-03-7 — Sequence migrations

[ADR 0022](adr/0022-postgresql-sequences-and-serial.md) Decision 5. Maintainer notes: [`libs/postgresql/DEVELOPMENT.md`](../libs/postgresql/DEVELOPMENT.md) (item 9e and the script format's breaking changes).

- Lowering adds phases 6a (`DROP DEFAULT` of defaults reading a removed sequence, `OWNED BY NONE`, `DROP IDENTITY` moved from phase 9), 7b (`DROP SEQUENCE … RESTRICT`), sequence renames in phase 8, 8b (`CREATE SEQUENCE` without owner, one `ALTER SEQUENCE` of changed parameters) and 11b (`OWNED BY`). A sequence owned by a dropped table or column gets no `DROP SEQUENCE`. `RESTART` is never written.
- `serial` → `bigserial` writes `ALTER SEQUENCE … AS BIGINT` and `ALTER COLUMN … TYPE BIGINT`; a type change resets a bound at the old type's limit, as PostgreSQL does, so no `NO MAXVALUE` is needed.
- Warnings: `SequenceDataLoss`, `SequenceRestarted` (both switches, naming the column, and a move to another schema) and `SequenceStartChanged`. `ImplicitSequenceNameCollision` counts model sequences (P4c). `SequenceOwnerSchema` and `SequenceOwnerNotTable` refuse JSON-restored owners; `UnsupportedSequence` is gone.
- `canonicalDatabaseSchema` includes sequences. The driver does not introspect them yet, so verifying a live database against a model with sequences reports drift until the driver slice.
- The driver script format accepts `CREATE SEQUENCE`, `ALTER SEQUENCE` and `DROP SEQUENCE`.

Native results (PostgreSQL 18.7):

- Pair cases `sequence-changes` (P3, P4d, P7b, P8: rename with retype, parameter change, dropped and released owners, created owned sequence) and `sequence-switches` (P4a, P4b, P4e, P4f: both switches in one transaction with `START` above existing rows; `a_id_seq` reused, no `a_id_seq1`) reach the fresh catalog, keep data, and the down migration restores the original catalog.
- Both switches with default options restart numbering at 1 (P4b, P4e).
- Invariant 4 holds: a script with `ALTER SEQUENCE … AS INTEGER START WITH 50 INCREMENT BY 5 MAXVALUE 1000 CACHE 3 CYCLE` ended by `ROLLBACK` leaves the catalog and the next value unchanged.
- P7b correction: besides `START`, PostgreSQL checks the current value against new bounds. `ALTER SEQUENCE s MINVALUE 3 START WITH 3` on a fresh sequence fails with `RESTART value (1) cannot be less than MINVALUE (3)`; it succeeds when the current value is within the bounds. Such a migration fails and rolls back; lowering does not warn about it.
- The four valid corpus fixtures with sequences (`sequences`, `nextval-defaults`, `serial`, `alter-sequence`) now migrate from and to an empty database.

Corpus acceptance stays 1 of 15 (6.7%): lowering does not change what parses and models.

## PGA-03-8 — Sequence introspection and drift

[ADR 0022](adr/0022-postgresql-sequences-and-serial.md) Decision 6. Maintainer notes: [`libs/postgresql-driver/DEVELOPMENT.md`](../libs/postgresql-driver/DEVELOPMENT.md#sequences-adr-0022-decision-6).

- Introspection returns non-identity sequences with normalized definitions and owners; `nextval` defaults are identified through the `pg_attrdef` dependency and match the text exactly. Other sequence reads, view-column owners and unlogged sequences are refused by name.
- The catalog fingerprint gains a `sequences` entry; older history rows report drift in `sequences` once.
- Native tests (PostgreSQL 18.7): the serial, explicit and `pg_dump` spellings give one model equal to `toDatabaseSchema`; schema-qualified and mixed-case names; a changed parameter, a changed owner, an added and a removed sequence give `SequenceChanged`, `SequenceAdded` or `SequenceRemoved` and a different fingerprint; `nextval` calls do not change the fingerprint. The four fixtures with sequences now match their live introspection.
- A view-column owner cannot be created by PostgreSQL commands; the test writes the `pg_depend` row as a superuser.

Corpus acceptance stays 1 of 15 (6.7%): no parsing or modeling change.

## PGA-03-9 — nextval defaults in code generation

[ADR 0022](adr/0022-postgresql-sequences-and-serial.md) Decision 7. Maintainer notes: [`libs/postgresql/DEVELOPMENT.md`](../libs/postgresql/DEVELOPMENT.md) (ADR 0005 amendment).

- `NextValue` is a usable default in `semantic/columns.ts`. A NOT NULL column with it (every `serial` column) has insert omission `allowed`, default `expression`, `identityGeneration: none`, and allows inserts and updates. An explicit NULL is still rejected. A nullable column with it is omittable and accepts NULL.
- Sequence bounds do not narrow the column domain. The mapper, the generators and the semantic contract are unchanged.
- Tests: `semantic-columns.test.ts` (`serial`, `smallserial`, `bigserial`, explicit `nextval` on NOT NULL and nullable columns, bounded sequences) and `apps/demo/tests/codegen-postgresql.test.ts`. The demo schema `tickets.uncut.sql` adds a `serial` and an explicit `nextval` column; Kysely writes `Generated<…>` and Effect SQL `Schema.optionalKey` for both.

Corpus acceptance stays 1 of 15 (6.7%): no parsing or modeling change.

## PGA-03 — Sequences and serial types (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Acceptance: the native driver tests (PGA-03-8), the migration tests (PGA-03-7) and the Kysely and Effect SQL `serial` optional-on-insert checks (PGA-03-9) pass: `@uncutsql/postgresql-driver` 162 tests, `@uncutsql/postgresql` 915, `@uncutsql/demo` 74.

Blockers left in the [report](postgresql-corpus-report.md) that sequences had hidden or that PGA-03 leaves open:

- `ALTER SEQUENCE … AS` (ddl, 1 schema, 5 occurrences) and `ALTER TABLE … ALTER COLUMN … DROP DEFAULT` (ddl, 1 schema, 3): migration operations. Schema files reject sequence options ([ADR 0022](adr/0022-postgresql-sequences-and-serial.md) Decision 2). No milestone owns them; PGA-11 decides how migration histories are handled.
- `ALTER TABLE … ADD COLUMN` (ddl, 5 schemas, 110): migration operation, no milestone ([ADR 0019](adr/0019-postgresql-adoption-priorities.md) Decision 1).
- `CREATE FUNCTION` (ddl 5 schemas, pg_dump 4): PGA-06.
- `COMMENT ON` (pg_dump, 5 schemas): PGA-09.
- `CREATE EXTENSION`, `operator class public.gin_trgm_ops` and `index access method hnsw` (pg_dump): PGA-05.
- `CREATE TRIGGER` (pg_dump, 2 schemas): PGA-07.
- `CREATE TYPE … AS ENUM` (pg_dump, 1 schema): PGA-04.
- `ALTER TABLE … ATTACH PARTITION`, `CREATE POLICY` and `ALTER TABLE … ENABLE ROW LEVEL SECURITY` (pg_dump): PGA-15 candidates.

Slice records: [PGA-03-1](#pga-03-1--out-of-line-constraints), [PGA-03-2](#pga-03-2--out-of-line-defaults), [PGA-03-3](#pga-03-3--sequences-model-adr), [PGA-03-4](#pga-03-4--core-sequences), [PGA-03-5-a](#pga-03-5-a--create-sequence-and-nextval-defaults), [PGA-03-5-b](#pga-03-5-b--serial-types), [PGA-03-6](#pga-03-6--alter-sequence-owned-by), [PGA-03-7](#pga-03-7--sequence-migrations), [PGA-03-8](#pga-03-8--sequence-introspection-and-drift), [PGA-03-9](#pga-03-9--nextval-defaults-in-code-generation).

## PGA-06-1 — Functions model ADR

[ADR 0023](adr/0023-postgresql-functions.md) decides how PGA-06 adds functions. Its native probes on PostgreSQL 18.7 are recorded in the ADR.

- Core: optional `DatabaseSchema.functions`, keyed by schema, name and signature (input argument types), so overloads are distinct. The dialect-normalized `definition` holds language, arguments, result, attributes, `search_path` and body, with defaults omitted. Diff changes: added, removed and changed, with no renames. SQLite, MySQL, MariaDB and DuckDB refuse functions by name. MySQL, MariaDB and DuckDB macros are named as possible second consumers, not planned.
- Lexer: dollar-quoted strings with PostgreSQL's tag rules, accepted only as function bodies. The AST keeps the quoting and the tag, so formatting is a fixed point.
- Syntax: `CREATE [OR REPLACE] FUNCTION` in `sql` and `plpgsql` with `IN`/`OUT`/`INOUT` arguments, defaults, `RETURNS` type, `SETOF` or `TABLE`, volatility, strictness, security, `PARALLEL`, `COST`, `ROWS` and `SET search_path`. Other languages, `VARIADIC`, polymorphic, row and user types, `LEAKPROOF`, `WINDOW`, other `SET`s and SQL-standard bodies are rejected as not yet supported. A second declaration is `DuplicateFunction`, unless it is an identical `OR REPLACE`. `DROP FUNCTION` and `ALTER FUNCTION … OWNER TO` stay rejected.
- Bodies are the string constant's value verbatim, equal to `prosrc`. They are never folded, analyzed or rewritten.
- Calls in defaults, `CHECK` constraints, generated columns, indexes, views and argument defaults resolve against a native-checked list of built-in names and earlier declarations, and are qualified in the model. New diagnostics: `UndeclaredFunction` (breaking), `AmbiguousFunctionCall`, `FunctionNotImmutable`, `UserFunctionInVirtualColumn`, `TriggerFunctionCall` and `SetReturningFunctionCall`.
- Migrations: `CREATE OR REPLACE` when the result, input names and defaults allow it, otherwise drop and create through new phases 7c, 8c and 9b. Indexes, `CHECK` constraints and stored generated columns that depend on a changed function are rebuilt, because PostgreSQL leaves them stale. Everything runs in one transaction. Three new script keywords, and `check_function_bodies` is off in migration transactions.
- Driver: functions from `pg_proc`. Aggregates, procedures, window functions, other languages and extension-owned functions are refused by name. The fingerprint gains a `functions` entry.
- Codegen: no change. User-function defaults stay non-usable.
- Slices: PGA-06-2 core, -3 lexer and syntax, -4 model, -5 references, -6 migrations, -7 driver and drift, -8 closure.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-06-2 — Core functions

- Core: `DatabaseFunction`, `functionKey`, `functionLabel` and optional `DatabaseSchema.functions` ([ADR 0023](adr/0023-postgresql-functions.md) Decision 1), strict decoding, `DuplicateFunction` and `UndeclaredNamespace`, `FunctionAdded`, `FunctionRemoved` and `FunctionChanged` without renames, and the procedures `CreateFunction`, `DropFunction` and `ReplaceFunction`, down-migrated by swapping. Details in `libs/core/DEVELOPMENT.md`.
- Refusal: SQLite, MySQL, MariaDB, DuckDB and, until PGA-06-4 and PGA-06-6, PostgreSQL refuse a model with functions in `fromDatabaseSchema` and in lowering (`UnsupportedFunction`), naming `schema.name(signature)`. Fixtures `unsupported-function` in mysql, duckdb and postgresql.
- Unchanged: existing models, snapshots and locks decode and diff as before.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-06-3 — Dollar quotes and CREATE FUNCTION syntax

- Lexer: `$tag$…$tag$` as `functionBodyValue`, accepted only after `AS` in `CREATE FUNCTION`. Elsewhere the rejection reads "dollar-quoted strings outside function bodies are not supported yet".
- Syntax: `createFunction` and `CreateFunction` for the whole Decision 3 subset, with the written form kept. Repeated options and `RETURNS trigger` with `sql` are parse errors named `ConflictingFunctionOptions` and `InvalidFunctionResult`. Each excluded form is rejected by name.
- Model: `toDatabaseSchema` reports `UnsupportedFunction` until PGA-06-4. Fixtures: `rejected/out-of-scope/function-*.sql` and `dollar-quote-outside-function.sql`.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-06-4 — Functions model

- Model: `toDatabaseSchema` and `fromDatabaseSchema` map `CREATE [OR REPLACE] FUNCTION` to `DatabaseFunction` ([ADR 0023](adr/0023-postgresql-functions.md) Decisions 1, 3 and 4), with defaults omitted, derived results, normalized `search_path` and decoded bodies. Output follows pg_dump's clause order, with the first of `$$`, `$function$`, `$function1$`, … that the body cannot close early. The outline lists functions. Details in `libs/postgresql/DEVELOPMENT.md` item 14.
- Type modifiers: native test on PostgreSQL 18.7 confirms the hypothesis of Decision 1. `varchar(10)`, `numeric(8, 2)`, `integer[3][]`, `char(4)` and `timestamp(3)` in arguments and results are stored as `character varying`, `numeric`, `integer[]`, `character` and `timestamp without time zone`. The same signature written with and without modifiers collides. The model keeps no modifiers and one array dimension.
- Native: functions are in the catalog snapshot (signature, arguments with defaults, result, language, attributes, `proconfig`, `prosrc`). The two valid fixtures `functions.sql` and `functions-plpgsql.sql` pass the acceptance, formatting and JSON-restored model checks, and their signatures, results and bodies match `pg_proc`. They are left out of the native migration tests and of the shared schema corpus until PGA-06-6.
- Not done here: call resolution in defaults (PGA-06-5) and lowering (PGA-06-6). Ordering by argument-default calls matches names without resolving them.

Corpus acceptance stays 1 of 15 (6.7%), as before. `UnsupportedFunction` no longer blocks 5 schemas. The next blockers are `ALTER TABLE … ADD COLUMN` (5 schemas), `model: UndeclaredTable` (4), `DO`, `CREATE TYPE … AS ENUM`, `UPDATE` and `CREATE TRIGGER` (4 each). `model: DuplicateFunction` blocks 2 schemas: their `CREATE OR REPLACE` copies differ, which is a replacement history that belongs to migrations. See [the corpus report](postgresql-corpus-report.md).

## PGA-06-5 — Function references

- Resolution ([ADR 0023](adr/0023-postgresql-functions.md) Decision 5): `src/model/function-calls.ts` resolves `FunctionCall` nodes in defaults, `CHECK` constraints, generated columns, index expressions and predicates, views and argument defaults. A call to a declared function is qualified in the model; built-in calls (`src/model/builtin-functions.ts`, 2,788 names) are unchanged. Breaking: unknown and undeclared calls are `UndeclaredFunction`. Details and the breaking-change record are in `libs/postgresql/DEVELOPMENT.md`.
- Native: the built-in list equals `SELECT DISTINCT proname FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace` (a test in `native.test.ts`). Probes on PostgreSQL 18.7 confirm the hypothesis for set-returning functions: `SETOF` and `RETURNS TABLE` functions are rejected in a default, a `CHECK`, a generated column, an index expression, an index predicate and an argument default ("set-returning functions are not allowed in …"). A trigger function in a `CHECK` is accepted at creation. A trigger function as a default is rejected (type `trigger`). `lower('A')` with a declared `public.lower(integer[])` is accepted. A virtual generated column calling an immutable user function, and a volatile function in a stored generated column, an index expression or an index predicate, are rejected.
- Fixtures: `valid/function-calls.sql` has calls in every position. `rejected/invalid/function-*.sql` (12 files) are rejected by PostgreSQL and by the model. `rejected/out-of-scope/function-ambiguous-builtin.sql` and `function-trigger-check.sql` are accepted by PostgreSQL and refused by the model (`AmbiguousFunctionCall`, `TriggerFunctionCall`).
- `functionDependents(model)` maps a function key to its dependents (kinds: view, materialized view, index, check constraint, column default, generated column, function argument default). A call with several candidates depends on all of them. PGA-06-6 lowering uses it; triggers join it in PGA-07.
- Language service: each `CREATE FUNCTION` declares `["pg_proc", schema, name]` and each call to a declared name is a reference to it. The parser adds a `FunctionName` source node to calls.

Corpus acceptance stays 1 of 15 (6.7%). Two schemas now report `model: UndeclaredFunction` (3 calls) and one reports `model: AmbiguousFunctionCall` (4 calls); they were already blocked by other forms. See [the corpus report](postgresql-corpus-report.md).

## PGA-06-6 — Function migrations

- Lowering ([ADR 0023](adr/0023-postgresql-functions.md) Decision 6): `ReplaceFunction` is `CREATE OR REPLACE FUNCTION` when the result, the input argument names and the input defaults allow it, otherwise a drop and a create. In-place changes other than `cost`, `rows` or `parallel` alone rebuild the dependent indexes and `CHECK` constraints and recompute stored generated columns. Phases 3, 4, 6, 6a, 7c, 8c, 9, 9b, 11 and 12 follow Decision 6. Warnings `FunctionDependentsRebuilt` and `FunctionRecreated`. Details, phase rules and breaking changes are in `libs/postgresql/DEVELOPMENT.md` item 15.
- Driver: the script accepts `CREATE FUNCTION`, `CREATE OR REPLACE FUNCTION` and `DROP FUNCTION`, and each migration transaction sets `check_function_bodies = off`.
- Native probes on PostgreSQL 18.7:
  - `ALTER COLUMN … SET EXPRESSION AS (NULL::type)` releases a stored generated column's dependency, so `DROP FUNCTION … RESTRICT` succeeds after it. This was checked for `integer` and `varchar(10)` with rows. The Decision 6 hypothesis holds.
  - On a `NOT NULL` column with rows, the release fails ("column "g" of relation "t" contains null values"). Lowering therefore drops the explicit `NOT NULL` in phase 6a and restores it, with its declared name, in phase 9 after `SET EXPRESSION AS (expr)`. A generated column in a primary key cannot drop `NOT NULL`, so such a migration still fails at apply.
  - Renaming one of two `TABLE` columns fails with "cannot change return type of existing function". The Decision 6 hypothesis holds.
  - `TABLE (a integer)` can be replaced in place by `SETOF integer`.
  - Naming a previously unnamed input argument is accepted in place, and removing a name is refused. Lowering treats any name change as a drop and create.
  - `DROP FUNCTION g, f` succeeds in either order when `g`'s argument default calls `f`.
- Native tests: pair cases `function-replace` (P16: index and stored values rebuilt after a body change on 200 rows, cost-only change, added and removed functions) and `function-recreate` (P9: `bigint` result, view, index, `CHECK`, default, `NOT NULL` stored generated column, an argument-default caller and a removed column). Each applies in one transaction, and its down migration restores the catalog. Eleven P7 and P14 cases each show that the lowering choice applies, and that each drop and create fails as `CREATE OR REPLACE`. An `sql` body reads a table that the same migration creates later (P10). The valid fixtures with functions now migrate both ways.

There is no coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-06-7 — Function introspection and drift

[ADR 0023](adr/0023-postgresql-functions.md) Decision 7. Maintainer notes, refusal messages and the breaking change: [`libs/postgresql-driver/DEVELOPMENT.md`](../libs/postgresql-driver/DEVELOPMENT.md#functions-adr-0023-decision-7).

- Introspection models `sql` and `plpgsql` functions, refuses the other forms and extension-owned functions by name, and the catalog fingerprint gains a `functions` entry. Applied history accepts rows without that entry, so they report drift in `functions`.
- Beyond the ADR list, `SUPPORT`, `TRANSFORM` and argument defaults reading a sequence are refused, so that none is silently dropped.
- Native tests (PostgreSQL 18.7): every accepted option and body quoting, overloads and every column type introspect to the canonical `toDatabaseSchema` model; all valid fixtures match; body-only, volatility and `search_path` changes give `FunctionChanged`, additions and removals `FunctionAdded` and `FunctionRemoved`, each with a different fingerprint; an argument default value changes the fingerprint only. `pgcrypto` and `citext` are available on the embedded server and refused.
- A body change on an applied database is reported by the structural check (`Database schema differs (applied)`), before the fingerprint.
- Open limit: `COST` and `ROWS` are `real` in the catalog, so a value with more digits than `real` keeps (`123456789`) does not round-trip. The dialect's canonical model would have to round it.

There is no coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-06-8 — Closure

Native results (PostgreSQL 18.7) for the roadmap acceptance, with `k(integer)` changed from `$1 * 2` to `$1 * 3` under `CHECK (k(a) < 100)` and an index on `k(a)` (P8):

- Pair case `function-body-change` (rows 1 to 33): the one-transaction migration reaches the fresh catalog, an index scan answers with the new body, the `CHECK` is validated and rejects 34, and the down migration restores the original catalog.
- Violating variant (rows 1 to 40, `tests/native/migrations.ts`): re-adding the `CHECK` fails, and after the rollback the catalog is unchanged and the index answers with the old body.

No defect was found. There is no coverage change.

## PGA-06 — Functions (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Acceptance: the native migration cases (PGA-06-8) pass. `@uncutsql/postgresql` 1071 tests, `@uncutsql/postgresql-driver` 198.

Function blockers left in the [corpus](postgresql-corpus-report.md):

- Row and user types in function signatures (`CREATE FUNCTION`, `hatchet`, 9 statements): PGA-04 for user types; row types also need a later decision on function-to-table dependencies ([ADR 0023](adr/0023-postgresql-functions.md) Decision 3).
- Schema-qualified type names in function signatures (`graphile-starter` 14, `pagila` 1): table row types as above; the extension type `public.citext` is PGA-05.
- `anyarray` and `anyelement` (`hatchet`, 2 statements): no milestone, PGA-15 candidate.
- `RETURNS event_trigger` (`supabase-postgres`, 6 statements) and `CREATE EVENT TRIGGER`: no milestone, PGA-15 candidate.
- `CREATE TRIGGER` (ddl 4 schemas, pg_dump 2): PGA-07.
- `model: UndeclaredFunction`: `uuid_generate_v4` from an extension (`feedbin`) is PGA-05; `group_concat` (`pagila`) is an aggregate, and `CREATE AGGREGATE` has no milestone (PGA-15 candidate).
- `model: AmbiguousFunctionCall` (`danbooru`, 4 calls to `lower`): intended; the schema must qualify the call (ADR 0023 Decision 5).
- `model: DuplicateFunction` (`atuin-server`, `hoppscotch`) and `DROP FUNCTION`: migration history operations; PGA-11 decides how histories are handled.

The other blockers of the report keep the owners of the [PGA-03 milestone record](#pga-03--sequences-and-serial-types-milestone).

Slice records: [PGA-06-1](#pga-06-1--functions-model-adr), [PGA-06-2](#pga-06-2--core-functions), [PGA-06-3](#pga-06-3--dollar-quotes-and-create-function-syntax), [PGA-06-4](#pga-06-4--functions-model), [PGA-06-5](#pga-06-5--function-references), [PGA-06-6](#pga-06-6--function-migrations), [PGA-06-7](#pga-06-7--function-introspection-and-drift), [PGA-06-8](#pga-06-8--closure).

## PGA-02-1 — Managed scope ADR

[ADR 0024](adr/0024-postgresql-managed-scope-and-external-objects.md) decides how PGA-02 limits UncutSQL to its managed schemas and lets schema files reference other tools' objects. Its native probes on PostgreSQL 18.7 are recorded in the ADR.

- Configuration: an optional CLI key, `managedSchemas`. Without it, the scope is `public` plus the schemas the files create. With it, the list is authoritative and must include `public`; the files are checked against it (`UnmanagedSchema`, `ManagedSchemaNotCreated`). Only PostgreSQL supports it, and the other dialects refuse it by name. The scope equals the model's namespaces, so the driver reads it from snapshots and needs no option. The history table stays in `public`.
- Syntax: `DECLARE EXTERNAL TABLE` (columns, types, `NOT NULL`, `PRIMARY KEY`, `UNIQUE`) and `DECLARE EXTERNAL FUNCTION` (argument types, result, volatility). Every other clause or kind is rejected as not supported yet.
- Core: optional `DatabaseSchema.externals` with `tables` and `functions`. Diff, procedures and lowering ignore it, and the canonical form drops it. New diagnostics: `DuplicateExternal` and `ExternalInManagedNamespace`. The other dialects refuse it with `UnsupportedExternal`.
- References: foreign keys, view `FROM` items and calls resolve against declared and external objects. Breaking: a foreign key or view target that resolves to nothing, mapped silently today, becomes `UndeclaredTable` or `UndeclaredColumn`.
- Driver: introspection and the fingerprint read only the snapshot's namespaces plus those a migration creates. They exclude extension-owned objects (`deptype 'e'`), which replaces PGA-06-7's refusal of extension functions. Operators, operator classes and families, text search objects, conversions and extended statistics in managed schemas are newly refused. A database with only unmanaged objects counts as empty. History rows keep their format and verify unchanged.
- Apply check: every up transaction, including one with nothing pending, checks the lock's externals before running the script. Tables must have the declared columns with exact types, `NOT NULL` and keys; functions must have the declared signature, result and volatility. All mismatches are reported in one error. `down` and `verify` do not run the check.
- Codegen: no output change. Foreign keys to externals resolve semantically.
- Slices: PGA-02-2 core, -3 CLI config, -4 syntax, -5 model and references, -6 language service and semantics, -7 scoped introspection, -8 apply check, -9 closure.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-02-2 — Core externals and managed scope

- Core: `DatabaseSchema.externals`, its strict decoding, `DuplicateExternal`, `ExternalInManagedNamespace`, `externalObjects`, `checkManagedScope` and `Dialect.supportsManagedSchemas` ([core notes](../libs/core/DEVELOPMENT.md#externals-and-managed-scope)). No dialect sets the flag and no command calls the check yet (PGA-02-3).
- SQLite (also D1 and libSQL), MySQL, MariaDB, DuckDB and PostgreSQL refuse non-empty externals in `fromDatabaseSchema` and in lowering of either model (`UnsupportedExternal`).

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-02-3 — Managed schemas configuration

- CLI: `managedSchemas` in `UncutConfig` and `config.schema.json`; every command that loads a dialect refuses it without `supportsManagedSchemas`, which the PostgreSQL record now sets.
- `generate`, `diff <schema>` and `codegen` report `UnmanagedSchema` and `ManagedSchemaNotCreated` ([CLI notes](../libs/cli/DEVELOPMENT.md#managed-schemas)).

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-02-4 — DECLARE EXTERNAL syntax

- PostgreSQL parses and formats `DECLARE EXTERNAL TABLE` and `DECLARE EXTERNAL FUNCTION` (ADR 0024 Decision 2) and rejects the excluded clauses and kinds by name ([notes](../libs/postgresql/DEVELOPMENT.md#external-declarations)).
- `toDatabaseSchema` refuses each declaration with `UnsupportedExternal` until PGA-02-5.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-02-5-a — External objects in the model

- PostgreSQL maps declarations to `DatabaseSchema.externals` and back, resolves calls and implicit foreign key columns against them, drops them from the canonical model and lowers without targeting them ([notes](../libs/postgresql/DEVELOPMENT.md#progress-at-a-glance), item 16). Foreign key and view target checks are PGA-02-5-b.
- Native (PostgreSQL 18.7): the `valid-external/external-objects` fixture, over its setup script and without its `DECLARE` statements, passes acceptance, formatting, JSON-restored model, derived-name and migration checks, from and to the unmanaged side alone.
- The fixture is outside `valid/` because the shared corpus and the driver tests run those files as plain PostgreSQL.

Corpus acceptance (`pnpm corpus:postgresql`, report unchanged): 1 of 15 (6.7%).

## PGA-02-5-b — Undeclared reference targets

- `toDatabaseSchema` refuses unresolved foreign key targets, referenced columns and view relations ([breaking changes](../libs/postgresql/DEVELOPMENT.md#migration-script-format)).
- Rejected fixtures: `rejected/invalid/references-undeclared-table`, `references-undeclared-column` and `view-undeclared-relation`.
- Open: a lock that already holds an unresolved reference cannot be migrated from, because ADR 0024 defines no upgrade. Views that read a sequence are modelled but refused by lowering.
- Corpus: `model: UndeclaredTable` rises from 424 to 538 occurrences (DDL 288 to 316, pg_dump 136 to 222), 103 from foreign keys and 11 from views; none names a relation that the parsed statements declare, and no `model: UndeclaredColumn` comes from foreign keys. Schemas blocked are unchanged.

Corpus acceptance (`pnpm corpus:postgresql`): 1 of 15 (6.7%).

## PGA-02-6 — Language service and semantics

- External declarations are declared, outlined and referenced; foreign keys to external tables resolve and generated Kysely and Effect SQL code does not change ([notes](../libs/postgresql/DEVELOPMENT.md#progress-at-a-glance), item 17).
- ADR 0024 Decision 2 expects view `FROM` items to reference tables, which they did not for any table. They now do, for managed tables too. Rename of a table that a view reads is still refused (ADR 0018).
- ADR 0024 Decision 6 says no generator reads foreign keys, but the TypeScript mapper's branding does: it now skips a resolved target outside `relations` instead of failing with `typescript-unresolved-brand-target`.
- Core has no external symbol kind, so the Outline distinguishes externals by `detail`.
- Open: the VS Code hover counts view reads under "foreign key references" (as it already counts calls and sequence owners). Calls resolve to a function declared in the same file only, as for `CREATE FUNCTION`.

## PGA-02-7 — Scoped introspection and drift

- The driver reads only managed namespaces, ignores extension-owned objects and refuses the unmodeled catalogs by name ([notes and breaking changes](../libs/postgresql-driver/DEVELOPMENT.md#managed-scope-adr-0024-decision-4)).
- Native (PostgreSQL 18.7): `pgcrypto`, `citext`, `uuid-ossp`, `pg_trgm`, `btree_gist`, `hstore` and `pg_stat_statements` in `public` introspect as an empty `public`, with the empty fingerprint.
- ADR 0024 hypothesis confirmed: on 1000 tables (5000 columns), a column query took a median 3.42 ms of execution with `ANY` over a literal array and 3.43 ms with the old filter (60 runs each).

## PGA-02-8 — Apply-time external check

- Every up transaction of the driver checks the lock's externals before its script ([rules and breaking change](../libs/postgresql-driver/DEVELOPMENT.md#external-objects-adr-0024-decision-5)).
- Native (PostgreSQL 18.7): refusals, accepted targets (partitioned table, unique index), failures in the first, a later and a nothing-pending transaction, and `down` without the check.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-02-9 — Closure

Native results (PostgreSQL 18.7, `libs/postgresql-driver/tests/external-scope.native.test.ts`), with `auth.users` and `auth.uid()` created outside UncutSQL and declared external, and `public.profiles` and a view referencing them:

- The generated migrations (creation, then an added column) and their down scripts apply. No statement targets `auth`.
- The catalog rows of `auth` are equal before and after, apart from the two internal RI triggers that the foreign key adds to `auth.users` and its rollback removes (ADR 0024, P2). The comparison also omits `pg_class.relhastriggers` and the size statistics.
- After another table is added in `auth`, `apply` with nothing pending passes both drift verification and the external check.
- A column added to `public.profiles` outside the migrations is drift.

No defect was found. There is no coverage change.

## PGA-02 — Managed scope and external objects (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Acceptance: the native closure test (PGA-02-9) passes. `@uncutsql/postgresql` 1116 tests, `@uncutsql/postgresql-driver` 224.

PGA-02 has no report form of its own. Scope-related blockers left in the [corpus](postgresql-corpus-report.md):

- `model: UndeclaredTable` (8 schemas, 538 occurrences): none names a relation that the parsed statements declare ([PGA-02-5-b](#pga-02-5-b--undeclared-reference-targets)). It clears as the forms that reject the declaring statements are covered.
- `CREATE EXTENSION` (8 schemas), extension operator classes and the `hnsw` access method: PGA-05.
- `GRANT`, `REVOKE` and `OWNER TO` (environment forms): PGA-11 ignores them.
- `CREATE TRIGGER`, including triggers that call external functions: PGA-07.

The other blockers keep the owners of the [PGA-03](#pga-03--sequences-and-serial-types-milestone) and [PGA-06](#pga-06--functions-milestone) milestone records.

Slice records: [PGA-02-1](#pga-02-1--managed-scope-adr), [PGA-02-2](#pga-02-2--core-externals-and-managed-scope), [PGA-02-3](#pga-02-3--managed-schemas-configuration), [PGA-02-4](#pga-02-4--declare-external-syntax), [PGA-02-5-a](#pga-02-5-a--external-objects-in-the-model), [PGA-02-5-b](#pga-02-5-b--undeclared-reference-targets), [PGA-02-6](#pga-02-6--language-service-and-semantics), [PGA-02-7](#pga-02-7--scoped-introspection-and-drift), [PGA-02-8](#pga-02-8--apply-time-external-check), [PGA-02-9](#pga-02-9--closure).

## PGA-05-1 — Extensions model ADR

[ADR 0026](adr/0026-postgresql-extensions.md) decides how PGA-05 declares PostgreSQL extensions and makes their objects usable. Its native probes on PostgreSQL 18.7 are recorded in the ADR.

- Syntax: `CREATE EXTENSION [IF NOT EXISTS] name [WITH] [SCHEMA s] [VERSION v]`, kept as written. Without `SCHEMA`, the extension is in `public`. `CASCADE` and `FROM` are rejected by name, and `plpgsql` is never declared. `DECLARE EXTERNAL EXTENSION name SCHEMA s [VERSION v]` declares an extension that another tool installs in an unmanaged schema, such as Supabase's `extensions`.
- Core: optional `DatabaseSchema.extensions` and `DatabaseExternals.extensions`, each extension being `{ name, schema?, version? }`, with `DuplicateExtension` and the managed-scope rules of ADR 0024. Diff reports added, removed, version and schema changes. The other dialects refuse extensions with `UnsupportedExtension`.
- Availability: a closed per-extension catalog in the dialect lists types (with modifier rules, such as `vector(n)`), functions, index access methods, operator classes (with defaults, such as `btree_gist`'s `gist_int4_ops`) and requirements for 11 extensions: `btree_gin`, `btree_gist`, `citext`, `fuzzystrmatch`, `hstore`, `pg_stat_statements`, `pg_trgm`, `pgcrypto`, `pgstattuple`, `uuid-ossp` and `vector`. A declared extension makes its entries available. Unqualified names resolve only to extensions in `public`, and qualified names must match the extension's schema. An unknown extension is `UnknownExtension`, and uses of undeclared extensions are `Undeclared…` diagnostics.
- Codegen: extension types are `opaque` unless a per-column override maps them. No new contract data.
- Migrations: `CREATE`, `DROP` and `ALTER EXTENSION … UPDATE TO` are transactional (probed), and run by phase: creates right after schemas, drops right before schema drops. A version update has no down migration. A schema change is refused. Extension-owned objects and external extensions are never touched.
- Driver: introspection reads `pg_extension` in managed schemas, plus extension-typed columns and extension methods and classes, which are no longer refused. A new `extensions` fingerprint entry is added. Breaking: a hand-installed extension in a managed schema is drift for older rows, and makes a database without history nonempty.
- Apply check: before the external check, every up transaction checks that each extension is available, at the pinned version, in the right schema, with an update path and the needed privileges. All problems are reported in one error.
- Language service: an `extension` symbol kind. Extension types, calls, methods and classes reference the declaration. Extensions are not renamable.
- Native tests: the embedded server provides every contrib extension of the catalog, and a missing one fails the run. `vector` is not available there, so its tests skip with a reason, and run against a server with pgvector through `UNCUTSQL_POSTGRES_URL`.
- Slices: PGA-05-2 core, -3 catalog, -4 declarations, -5 types, -6 functions, -7 index methods and classes, -8 migrations, -9 introspection, -10 drift and execution, -11 apply check, -12 language service, -13 closure.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-05-2 — Core extensions

[ADR 0026](adr/0026-postgresql-extensions.md#decision-2--core-model-databaseschemaextensions-and-external-extensions) Decision 2 is in core; details in [core DEVELOPMENT](../libs/core/DEVELOPMENT.md#extensions).

- Core: `DatabaseExtension`, `DatabaseSchema.extensions` and `DatabaseExternals.extensions` with strict decoding, validation codes, four diff kinds and the procedures `CreateExtension`, `DropExtension`, `UpdateExtension` (no down migration) and `MoveExtension`.
- SQLite, MySQL, MariaDB, DuckDB and, until PGA-05-4, PostgreSQL refuse both fields with `UnsupportedExtension`. Lowering messages end with "; remove the extension".
- MariaDB is named through the new optional `ModelProfile.subsetName` of `@uncutsql/mysql`.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-05-3 — Extension catalog

The closed catalog of [ADR 0026](adr/0026-postgresql-extensions.md#decision-3--what-a-declared-extension-makes-available) Decision 3 is dialect data, not used yet; details and the generation query in [PostgreSQL DEVELOPMENT](../libs/postgresql/DEVELOPMENT.md#extension-catalog).

- Verified natively on PostgreSQL 18.7 for the ten contrib extensions, at their default versions: types and arrays, functions with arguments, results, defaults and volatility, operator classes with defaults, access methods (none), `requires` (none) and `trusted` (false only for `pg_stat_statements` and `pgstattuple`). `extconfig` is NULL for all ten.
- Not verified: the `vector` entry, including `extconfig`. The embedded server has no pgvector, so its check was skipped.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-05-4 — Extension declarations

`CREATE EXTENSION` and `DECLARE EXTERNAL EXTENSION` of [ADR 0026](adr/0026-postgresql-extensions.md) Decisions 1 to 3 parse, format and model; details in [PostgreSQL DEVELOPMENT](../libs/postgresql/DEVELOPMENT.md#extension-catalog). Extension objects are not usable yet, and migrations refuse extensions with `UnsupportedExtension` until PGA-05-8.

- Native, PostgreSQL 18.7: `valid-external/extensions.sql` gives equal catalogs as written, formatted and rewritten from its JSON-restored model, with contrib extensions only. The server rejects a repeated `SCHEMA` and `FROM` (`rejected/invalid`) and accepts `CASCADE` (`rejected/out-of-scope`).
- Corpus ([report](postgresql-corpus-report.md)): `CREATE EXTENSION` no longer blocks any schema (before: 8 schemas, 19 occurrences). The one new form is `model: UnknownExtension` (pg_dump, 1 schema, 1 occurrence: `supabase_vault`).

Corpus acceptance stays 1 of 15 (6.7%): ddl 1 of 10, pg_dump 0 of 5.

## PGA-05-5 — Extension types

The catalog's types are accepted in every type position, resolved against the declared extensions and mapped to `opaque`, as [ADR 0026](adr/0026-postgresql-extensions.md) Decision 3 (types) and Decision 4 decide. Details are in [PostgreSQL DEVELOPMENT](../libs/postgresql/DEVELOPMENT.md#extension-types). Breaking changes: `TypeName` and `DataType` are now unions.

- Native, PostgreSQL 18.7, with `citext` and `hstore`: the `valid-external/extension-types.sql` fixture (public types, `citext[]`, casts and a function) and `extension-types-external.sql` (an external `citext` in schema `extensions`) are accepted. Each gives equal catalogs as written, formatted and rewritten from its JSON-restored model. Their function signatures and results match `pg_proc`. The full native suite passes, with 1 test skipped (pgvector).
- Not verified natively: `public.vector(20)` (the server has no pgvector) and every migration that changes an extension-typed column. Lowering refuses models with extensions until PGA-05-8, so only the cast rules and the `ALTER COLUMN TYPE` text are tested.
- Changes between an extension type and another type are refused with `UnsupportedTypeChange`, because the catalog has no casts. Only a modifier change of one extension type (`vector(1536)` to `vector(768)`) is lowered, with a `TypeConversion` warning.
- Corpus ([report](postgresql-corpus-report.md)): in pg_dump, `schema-qualified names` went from 3 schemas and 25 occurrences to 2 schemas and 15 occurrences (`public.hstore`, `public.citext`, `public.vector(20)` are read). Rejected statements: feedbin 19 → 17, graphile-starter 214 → 209 and pagila 202 → 201. In pg_dump, `CREATE TABLE` went from 1 schema and 1 occurrence to 2 schemas and 3 occurrences. These tables now get past their `public.citext` columns and stop at `OPERATOR(public.~)` in a CHECK (PGA-08 grammar).
- Open: driver introspection still maps only built-in `format_type` names, so a live column of an extension type is not represented yet.

Corpus acceptance stays 1 of 15 (6.7%): ddl 1 of 10, pg_dump 0 of 5.

## PGA-05-6 — Extension functions

Calls resolve against the catalog functions of declared extensions, as [ADR 0026](adr/0026-postgresql-extensions.md) Decision 3 (functions) decides. Details are in [PostgreSQL DEVELOPMENT](../libs/postgresql/DEVELOPMENT.md#extension-functions).

- Usable defaults (Decision 4) are a closed list of zero-argument calls: the `uuid-ossp` generators and constants, and `gen_random_uuid`. Other extension calls keep conditional omission, because they are not proven non-null.
- Native, PostgreSQL 18.7: the `valid-external/extension-functions.sql` fixture (`feedbin`'s `DEFAULT public.uuid_generate_v4()`, `uuid-ossp` and `pgcrypto` calls in defaults, a CHECK and an index) and `extension-functions-external.sql` (an external `uuid-ossp` in schema `extensions`) pass the native suite, with 1 test skipped (pgvector). Omitting such a default on a live insert is not probed.
- Corpus ([report](postgresql-corpus-report.md)): `model: UndeclaredFunction` went from 2 schemas and 3 occurrences to 1 schema and 2 occurrences. `feedbin`'s `public.uuid_generate_v4()` resolves; the rest are `pagila`'s calls to the aggregate `public.group_concat`.

Corpus acceptance stays 1 of 15 (6.7%): ddl 1 of 10, pg_dump 0 of 5.

## PGA-05-7 — Extension index methods and operator classes

Indexes accept the catalog access methods and operator classes, checked against the declared extensions, as [ADR 0026](adr/0026-postgresql-extensions.md) Decision 3 decides. Details are in [PostgreSQL DEVELOPMENT](../libs/postgresql/DEVELOPMENT.md#extension-index-methods-and-operator-classes), including the breaking changes.

- A column index relying on the default class of an undeclared extension (`USING gist (id)` on `integer`) is now `UndeclaredOperatorClass`. A type with no default anywhere is still left to the server.
- Native, PostgreSQL 18.7: the `valid-external/extension-indexes.sql` fixture (`btree_gin`, `btree_gist`, `pg_trgm`) and `extension-indexes-external.sql` (external extensions in schema `extensions`) pass. The probe of default classes (`btree_gin`, `btree_gist`, `citext`, `hstore`) found two facts the ADR does not state: `citext` columns take the `text` defaults of `btree_gin` and `btree_gist`, and PostgreSQL writes `bpchar_ops`, `oid_ops`, `text_ops`, `varchar_ops` (`gin`) and `gist_bpchar_ops`, `gist_oid_ops` (`gist`) on some other types, so they are kept on expression terms.
- Not verified: `hnsw`, `ivfflat` and the `vector` classes (the server has no pgvector). Their `UNIQUE`, multicolumn, ordering and `INCLUDE` support is not checked.
- Open: with the built-in `brin` classes, PostgreSQL picks a default for a `citext` column that the model does not know, so a written one would be kept.
- Corpus ([report](postgresql-corpus-report.md)): `operator class public.gin_trgm_ops` (pg_dump, 1 schema, 17 occurrences), `operator class gin_trgm_ops` (ddl, 1 and 2) and `index access method hnsw` (pg_dump, 1 and 1) are gone. Rejected statements: `danbooru` 71 → 54, `hoppscotch` 57 → 55 and `pagila` 201 → 200. `model: UndeclaredTable` in pg_dump went from 191 to 194 occurrences.

Corpus acceptance stays 1 of 15 (6.7%): ddl 1 of 10, pg_dump 0 of 5.

## PGA-05-8 — Extension migrations

Planning creates, updates and drops managed extensions as [ADR 0026](adr/0026-postgresql-extensions.md#decision-5--migrations) Decision 5 decides, and refuses a schema change with `UnsupportedExtensionChange`. Phases and breaking changes are in [PostgreSQL DEVELOPMENT](../libs/postgresql/DEVELOPMENT.md#extension-catalog).

- Not run natively: the driver refuses the three statements until PGA-05-10. The ADR's hypothesis that pinning the installed version is accepted as a no-op is unverified.
- A managed extension redeclared with `DECLARE EXTERNAL EXTENSION` is a removal in core's diff, so the migration drops it. ADR 0026 does not cover this handover.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-05-9 — Extension introspection

The driver introspects managed extensions, extension types and extension index methods and operator classes as [ADR 0026](adr/0026-postgresql-extensions.md#decision-6--introspection-fingerprint-and-drift) Decision 6 decides. Details and the breaking changes are in [driver DEVELOPMENT](../libs/postgresql-driver/DEVELOPMENT.md#extensions-adr-0026-decision-6).

- Native, PostgreSQL 18.7: `citext` and `hstore` columns, arrays and function signatures, a `uuid_generate_v4()` default, a `pg_trgm` GIN index, the omitted `btree_gist` default class, and external `citext` and `pg_trgm` in schema `extensions`, whose generated migration also applies. `format_type` writes `citext` and `citext[]` for `public`, `extensions.citext` and `extensions.citext[]` otherwise, under `search_path = public`.
- Rejected variant: reading type names from `format_type`, whose qualification follows the session's `search_path`.
- Invariant 7: the introspected model is written back and read unchanged for extensions, extension-typed columns and functions. With defaults or indexes, `fromDatabaseSchema` cannot write the live model, which holds no expressions; the test pins the live extensions on the declared model instead. The literal round trip for them depends on extraction (PGA-11).
- Not verified: the `vector(n)` spelling and `hnsw` (the test skips: extension vector is not available on this server).
- Until PGA-05-10, a database with an extension in a managed schema cannot be applied to: it differs from the snapshot, and the script protocol refuses `CREATE EXTENSION`.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-05-10 — Extension drift and execution

The driver fingerprints extensions, counts them as a nonempty database and applies `CREATE`, `ALTER` and `DROP EXTENSION` as [ADR 0026](adr/0026-postgresql-extensions.md#decision-6--introspection-fingerprint-and-drift) Decision 6 decides. Details and the breaking changes are in [driver DEVELOPMENT](../libs/postgresql-driver/DEVELOPMENT.md#extensions-adr-0026-decision-6).

- Native, PostgreSQL 18.7: `citext` created at 1.6 and updated to 1.8; `pg_trgm` created with a GIN index, dropped and recreated by the down migration; a failing later statement leaves no extension; `DROP EXTENSION citext` with a dependent column in an unmanaged schema fails and keeps both; an `ALTER EXTENSION … UPDATE` outside UncutSQL is drift; pinning the installed version of an unpinned extension applies (a hypothesis of ADR 0026 Decision 5).
- With the CLI verifier, extension drift is reported as a schema difference before the fingerprint is compared; the `extensions` fingerprint entry was checked with a verifier that accepts every model.
- Not verified: `vector` (not available on the test server), and `ALTER EXTENSION … ADD` or `DROP` of a member.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-05-11 — Apply-time extension check

`apply` checks the availability, schema, update path and creation privilege of managed extensions, and the presence, schema and version of external ones, as [ADR 0026](adr/0026-postgresql-extensions.md#decision-7--apply-time-availability-check) Decision 7 decides. Details and the breaking changes are in [driver DEVELOPMENT](../libs/postgresql-driver/DEVELOPMENT.md#extension-availability-adr-0026-decision-7).

- Native, PostgreSQL 18.7: `vector` unavailable; `citext` version 9.9; no update path from 1.8 to 1.4 with nothing pending, while `down` still runs; `pg_trgm` installed in another schema; a non-superuser role without `CREATE` on the database (`citext`) and with it (`pg_stat_statements`); external extensions missing, in another schema and at another version.
- The external mismatches list tables, functions, then extensions in name order; the ADR's example sentence does not fix an order.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-05-12 — Extension language service

The language service declares, outlines and navigates to extensions as [ADR 0026](adr/0026-postgresql-extensions.md#decision-8--language-service) Decision 8 decides; core `SchemaSymbolKind` gains `extension`, which VS Code shows as a package. The rules and limits are in [PostgreSQL DEVELOPMENT](../libs/postgresql/DEVELOPMENT.md#language-service).

- A use of an undeclared extension object is a reference without a definition. Its `Undeclared…` diagnostic stays a `toDatabaseSchema` diagnostic: an `analyze` diagnostic would suspend project checks, and one document cannot see the other files.
- Rejected: references only for extensions declared in the same document, which would break definition across files.
- Not verified in a VS Code host: the symbol kind mapping is checked by types only.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-05-13 — Closure

Native results (PostgreSQL 18.7, `libs/postgresql-driver/tests/native.test.ts`, the "extensions acceptance" tests):

- Ran: `citext` and `pg_trgm`, with a `citext` column and a `gin_trgm_ops` GIN index on a `text` column. The generated migration applies, `apply` with nothing pending passes drift verification and the extension check, and the down migration removes the table and both extensions (after its rows are deleted: the drop guard refuses a table with data).
- Skipped: `vector(3)` with an `hnsw` `vector_cosine_ops` index (extension vector is not available on this server). It has never run; point `UNCUTSQL_POSTGRES_URL` at a server with pgvector to run it and the other `vector` tests.

No defect was found. The corpus report is regenerated without changes.

## PGA-05 — Extensions and extension-provided types (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Acceptance: the native closure test (PGA-05-13) passes for `citext` and `pg_trgm`; the `vector` part is unverified. `@uncutsql/postgresql` 1245 tests passed and 1 skipped, `@uncutsql/postgresql-driver` 242 passed and 2 skipped (all skips need pgvector).

Extension-related blockers left in the [corpus](postgresql-corpus-report.md) and open items:

- `model: UnknownExtension` (pg_dump, 1 schema, 1: `supabase_vault`): outside the catalog; no milestone, PGA-15 candidate.
- Extension operators, such as `OPERATOR(public.~)` on `citext` in `graphile-starter` checks (in the pg_dump `CREATE TABLE` row): not parsed ([ADR 0026](adr/0026-postgresql-extensions.md#decision-3--what-a-declared-extension-makes-available) Decision 3 left them to PGA-08, which closed without them); no milestone, PGA-15 candidate.
- `schema-qualified names` (pg_dump, 2 schemas, 15): the rows traced are table row types (`graphile-starter`, `pagila`) and `pagila`'s enum and domain types, not extension types. Row types have no milestone; enums are PGA-04, domains PGA-15.
- `model: UndeclaredFunction` (`pagila`, 2): the aggregate `public.group_concat`, not an extension function; PGA-15 candidate.
- `pagila` and `supabase-postgres` stay unverified natively: the embedded server lacks `vector` and `supabase_vault`.
- `vector` catalog entry, introspection, `hnsw` and `ivfflat`: unverified until a run against a server with pgvector; no milestone.
- Not supported yet, no milestone: moving an extension to another schema, `CASCADE`, extensions outside the catalog, and type changes between an extension type and another type.
- A written default `brin` class on a `citext` column is kept ([PGA-05-7](#pga-05-7--extension-index-methods-and-operator-classes)): no milestone.
- A managed extension redeclared as external is dropped by the migration ([PGA-05-8](#pga-05-8--extension-migrations)): not covered by ADR 0026, no milestone.
- The literal extract-parse round trip with defaults and indexes: PGA-11.

The other blockers keep the owners of the [PGA-02](#pga-02--managed-scope-and-external-objects-milestone), [PGA-03](#pga-03--sequences-and-serial-types-milestone), [PGA-06](#pga-06--functions-milestone) and [PGA-08](#pga-08--expression-index-and-view-coverage-milestone) milestone records.

Slice records: [PGA-05-1](#pga-05-1--extensions-model-adr), [PGA-05-2](#pga-05-2--core-extensions), [PGA-05-3](#pga-05-3--extension-catalog), [PGA-05-4](#pga-05-4--extension-declarations), [PGA-05-5](#pga-05-5--extension-types), [PGA-05-6](#pga-05-6--extension-functions), [PGA-05-7](#pga-05-7--extension-index-methods-and-operator-classes), [PGA-05-8](#pga-05-8--extension-migrations), [PGA-05-9](#pga-05-9--extension-introspection), [PGA-05-10](#pga-05-10--extension-drift-and-execution), [PGA-05-11](#pga-05-11--apply-time-extension-check), [PGA-05-12](#pga-05-12--extension-language-service), [PGA-05-13](#pga-05-13--closure).

## PGA-07-1 — Triggers model ADR

[ADR 0027](adr/0027-postgresql-triggers.md) decides how PGA-07 adds PostgreSQL triggers. Its native probes on PostgreSQL 18.7 are recorded in the ADR.

- Syntax: `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER` with `BEFORE | AFTER | INSTEAD OF`, `INSERT | UPDATE [OF cols] | DELETE | TRUNCATE` joined with `OR`, `REFERENCING OLD | NEW TABLE`, `FOR [EACH] ROW | STATEMENT`, `WHEN` with `OLD.`/`NEW.` columns, constraint-trigger deferral, and `EXECUTE FUNCTION | PROCEDURE f(args)`, kept as written. Rejected by name: `DROP TRIGGER` in schema files, `ALTER TRIGGER`, `ALTER TABLE … ENABLE | DISABLE TRIGGER`, `CONSTRAINT TRIGGER … FROM`, whole-row `OLD`/`NEW` in `WHEN`. Event triggers stay out.
- Core: `DatabaseTrigger.scope: "target"` and `triggerKey`, so PostgreSQL trigger names are unique per relation while SQLite keeps per-namespace names. New diagnostics `UnknownTriggerTarget` and `ExternalTriggerTarget`. The diff pairs triggers through table renames.
- Model: normalized `timing`, `events`, `columns`, `level`, `when`, `oldTable`/`newTable`, `function`, `arguments` and `constraint` keys. PostgreSQL's creation rules become `InvalidTrigger`. A function that does not return `trigger` is `InvalidTriggerFunction`. Triggers on views are accepted. Triggers on materialized views and on external tables are refused.
- References: trigger functions resolve to declared, external or three built-in functions. Triggers and their `WHEN` calls join `functionDependents`. The relation, `UPDATE OF` and `OLD.`/`NEW.` columns and the functions are language-service references. Bodies stay opaque.
- Migrations: new phase 2c drops triggers and phase 12a creates them. This covers changed and removed triggers, and those blocking a column retype or drop, a function recreation or a view rebuild. `CREATE OR REPLACE TRIGGER` is never generated. In-place function changes and table rewrites keep triggers. Everything stays in one transaction. The script protocol gains `CREATE TRIGGER`, `CREATE CONSTRAINT TRIGGER` and `DROP TRIGGER`.
- Driver: `pg_trigger` introspection in the managed scope. Disabled, replica, always-enabled, `FROM`, partition and extension-function triggers are refused by name. A new `triggers` fingerprint entry is added, and older history rows decode it as empty without drift. `isNonempty` is unchanged. A body changed by hand is already drift in `functions`.
- Codegen: no change. Demo: the `updated_at` trigger on the PostgreSQL demo's `tickets`, with a native test through a table rewrite, a body change and drift.
- Slices: PGA-07-2 core, -3 syntax, -4 model and references, -5 language service, -6 migrations, -7 driver and drift, -8 demo and closure.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-07-2 — Core triggers

Core part of [ADR 0027](adr/0027-postgresql-triggers.md) Decision 2; the contract is in [`libs/core/DEVELOPMENT.md`](../libs/core/DEVELOPMENT.md#triggers). PostgreSQL still refuses triggers.

- Without `scope` (SQLite), a changed target is still `TriggerChanged`. A trigger whose only change is a renamed target is now paired as unchanged.
- A trigger that follows a renamed table takes the key from a same-named trigger on a dropped view that had the new name; the latter is `TriggerRemoved`.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-07-3 — Trigger syntax

Syntax part of [ADR 0027](adr/0027-postgresql-triggers.md) Decision 1; the accepted forms and rejections are in [`libs/postgresql/DEVELOPMENT.md`](../libs/postgresql/DEVELOPMENT.md) (item 18). `toDatabaseSchema` refuses every trigger (`UnsupportedTrigger`) until PGA-07-4.

- Confirmed hypothesis: the expression grammar has no whole-row reference. `OLD.*` and `NEW.*` do not parse as expressions, and bare `OLD` and `NEW` parse as column references; both are rejected by name.
- Two forms outside Decision 1's accepted subset are also rejected by name: `INITIALLY` written before `[NOT] DEFERRABLE`, and an argument with an exponent. Neither was probed on PostgreSQL.
- PostgreSQL 18.7 accepts the six `rejected/out-of-scope/trigger-*.sql` fixtures (native acceptance oracle).
- [Corpus report](postgresql-corpus-report.md): the `CREATE TRIGGER` parse form became `model: UnsupportedTrigger`, with the same schema and occurrence counts (4 schemas and 47 occurrences in ddl, 2 and 31 in pg_dump).

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-07-4 — Trigger model and references

Model part of [ADR 0027](adr/0027-postgresql-triggers.md) Decisions 2 and 3; the contract is in [`libs/postgresql/DEVELOPMENT.md`](../libs/postgresql/DEVELOPMENT.md#triggers). Migrations and the driver still refuse triggers.

Native results on PostgreSQL 18.7:

- Confirmed hypotheses: `NEW TABLE` needs `INSERT` or `UPDATE`; views cannot have transition tables; a trigger with a `DELETE` event cannot reference `NEW` in `WHEN`; set-returning calls and aggregates are refused in `WHEN`. No extension of the catalog provides a trigger function.
- Rules added to Decision 2: a `BEFORE` trigger's `WHEN` cannot reference a `NEW` generated column; `OLD TABLE` and `NEW TABLE` names must differ; `WHEN` references only `OLD.c` and `NEW.c`.
- Only a function without input parameters can be executed: `f(a int DEFAULT 1)` is "function f() does not exist".
- The model is stricter than creation in PostgreSQL, which creates a trigger executing `unique_key_recheck` or an `RI_FKey_*` function, and one calling a trigger function in `WHEN`.
- `pg_get_triggerdef` (search_path = `pg_catalog`) equals the canonical statement for every trigger of `fixtures/schema/valid-triggers/` without `WHEN`. With `WHEN` it parenthesizes each operator, so the test formats it with the codec first; the fixtures avoid conditions where PostgreSQL adds casts (`varchar` comparisons, `random() < 2`), which never compare equal.
- A built-in function whose name `public` declares is written `pg_catalog.f`, while `pg_get_triggerdef` writes `f`. PGA-07-7 introspection must resolve it as built-in.
- Every case of `fixtures/trigger-cases.ts` not marked `postgresAccepts` is refused by PostgreSQL.

[Corpus report](postgresql-corpus-report.md): `model: UnsupportedTrigger` (6 schemas, 78 statements) is gone. `model: UndeclaredTable` rises from 316 to 334 occurrences in ddl and 194 to 208 in pg_dump (same schema counts), and `model: DuplicateTrigger` appears once in ddl. Corpus acceptance stays 1 of 15 (6.7%).

## PGA-07-5 — Trigger language service

Language service part of [ADR 0027](adr/0027-postgresql-triggers.md) Decision 6; the contract is in [`libs/postgresql/DEVELOPMENT.md`](../libs/postgresql/DEVELOPMENT.md#language-service).

- The Outline stays in document order; in canonical files triggers follow the relations.
- Bare and quoted word arguments of the executed function are unresolved names (invariant 8): `tsvector_update_trigger` takes column names. Transition table names and string arguments are not reported.
- Limit of the decided `scope` (the relation's key, which columns also use): VS Code refuses to rename a trigger to a column name of its relation, or a column to a trigger name, though PostgreSQL allows both. A separate scope key for triggers would lift it.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-07-6 — Trigger migrations

Migration part of [ADR 0027](adr/0027-postgresql-triggers.md) Decision 4; the phases and script format are in [`libs/postgresql/DEVELOPMENT.md`](../libs/postgresql/DEVELOPMENT.md#triggers).

- Native (PostgreSQL 18.7): the `valid-triggers` schemas migrate from and to an empty database with a fresh build's catalog, which now includes `pg_get_triggerdef`. Pair tests cover retypes under `UPDATE OF` and `WHEN`, a recreated `WHEN` function with a replaced trigger function, an `INSTEAD OF` trigger through a view rebuild, a table drop, a changed constraint trigger, a trigger kept through a `bigint` → `numeric(20,0)` rewrite, and rollback of a failed migration.
- A trigger of a dropped table whose name and definition a new view of that name declares (a statement trigger) is dropped and created, although core reports no change.
- The driver cannot apply these scripts yet: its introspection refuses live triggers until PGA-07-7.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-07-7 — Trigger introspection and drift

Driver part of [ADR 0027](adr/0027-postgresql-triggers.md) Decision 5; the refusals and the `triggers` fingerprint entry are in [`libs/postgresql-driver/DEVELOPMENT.md`](../libs/postgresql-driver/DEVELOPMENT.md#triggers-adr-0027-decision-5).

- Native (PostgreSQL 18.7): the `valid-triggers` schemas, including a trigger calling an external function, are generated, applied, introspected as their canonical model and rolled back, with unmanaged schemas unchanged.
- A changed `WHEN` condition is reported by the fingerprint only; an added, dropped or re-argumented trigger also by the model comparison. A disabled trigger fails introspection by name.
- The `moddatetime` refusal runs against the real extension on the embedded server. `trigger on partition` has no native test: the partition is refused as a relation first.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-07-8 — Closure

The PostgreSQL codegen demo gains the `updated_at` trigger of [ADR 0027](adr/0027-postgresql-triggers.md) Decision 8; code generation is unchanged apart from the new column.

Native results (PostgreSQL 18.7, through the CLI, `apps/demo/tests/postgresql.test.ts`):

- The demo schema applies, and an update in a later transaction advances `updated_at`.
- Changing `reference bigint` to `numeric(20, 0)` and the body to `clock_timestamp()` gives a script with `CREATE OR REPLACE FUNCTION` and no `DROP TRIGGER`. It applies in one transaction, `tickets` gets a new file node, and an update runs the new body.
- A body replaced by hand makes `apply` fail with a schema difference (`FunctionChanged`, `set_updated_at`). The model comparison runs before the fingerprint, so the `functions` entry is not named.
- A disabled trigger makes `apply` fail with `Unsupported live schema object disabled trigger public.tickets.tickets_set_updated_at`.

No defect was found. The corpus report is regenerated without changes.

## PGA-07 — Triggers (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Acceptance: the native demo test (PGA-07-8) passes. `@uncutsql/postgresql` 1411 tests passed and 1 skipped, `@uncutsql/postgresql-driver` 252 passed and 2 skipped.

No `CREATE TRIGGER` statement is rejected at parse. Trigger-related blockers left in the [corpus](postgresql-corpus-report.md) and open items:

- `model: UndeclaredTable` includes triggers whose table is rejected: they follow the table's blockers. For example, `pagila`'s `tsvector_update_trigger` is on `film`, which needs `tsvector` (no milestone), a domain (PGA-15) and an enum (PGA-04).
- `DROP TRIGGER` (`atuin-server` 1, `harbor` 5) and `model: DuplicateTrigger` (`atuin-server` 1, a later `CREATE OR REPLACE TRIGGER`): migration history operations; PGA-11 decides how histories are handled.
- `CREATE EVENT TRIGGER` (`supabase-postgres`, 6) and its `RETURNS event_trigger` functions: no milestone, PGA-15 candidate.
- Not supported yet, no milestone: whole-row `OLD` and `NEW` in `WHEN`, `ALTER TRIGGER`, `ENABLE | DISABLE TRIGGER`, `CONSTRAINT TRIGGER … FROM` and triggers on materialized views ([ADR 0027](adr/0027-postgresql-triggers.md) Decisions 1 and 2).
- The VS Code rename limit between trigger and column names ([PGA-07-5](#pga-07-5--trigger-language-service)): no milestone.
- The model comparison checks only that a `WHEN` condition is present; a changed one is detected by the fingerprint ([PGA-07-7](#pga-07-7--trigger-introspection-and-drift)).
- The extract-parse round trip of triggers: PGA-11.

The other blockers keep the owners of the [PGA-02](#pga-02--managed-scope-and-external-objects-milestone), [PGA-03](#pga-03--sequences-and-serial-types-milestone), [PGA-05](#pga-05--extensions-and-extension-provided-types-milestone), [PGA-06](#pga-06--functions-milestone) and [PGA-08](#pga-08--expression-index-and-view-coverage-milestone) milestone records.

Slice records: [PGA-07-1](#pga-07-1--triggers-model-adr), [PGA-07-2](#pga-07-2--core-triggers), [PGA-07-3](#pga-07-3--trigger-syntax), [PGA-07-4](#pga-07-4--trigger-model-and-references), [PGA-07-5](#pga-07-5--trigger-language-service), [PGA-07-6](#pga-07-6--trigger-migrations), [PGA-07-7](#pga-07-7--trigger-introspection-and-drift), [PGA-07-8](#pga-07-8--closure).

## PGA-04-1 — Enums model ADR

[ADR 0028](adr/0028-postgresql-enums.md) decides how PGA-04 adds PostgreSQL enum types and the allowed-values refinement. Its native probes on PostgreSQL 18.7 are recorded in the ADR.

- Syntax: `CREATE TYPE [schema.]name AS ENUM (…)`, including quoted names and an empty list. Out-of-line `ALTER TYPE … ADD VALUE [BEFORE | AFTER]` folds into the declared type. `DECLARE EXTERNAL TYPE … AS ENUM` declares an enum that another tool owns. User type names, quoted or qualified, are accepted in column types, arrays, casts and function signatures. Built-in types outside the subset keep their rejection by name. `enum_ops` is accepted for `btree` and `hash`. Rejected by name: `DROP TYPE`, `RENAME VALUE`, `RENAME TO` and `SET SCHEMA` in schema files, `ADD VALUE IF NOT EXISTS`, and composite, range, base and shell types. Domains stay out.
- Core: a dedicated `enums` kind (and `externals.enums`) with ordered, distinct labels; `DuplicateEnum` and `DuplicateEnumValue`; diff and procedures for added, removed, renamed and changed enums. The decision file asks enum and value rename questions. SQLite, MySQL and DuckDB refuse enum models by name. Columns refer to an enum as `{ kind: "enum", schema, name, dimensions? }`.
- References and diagnostics: `UndeclaredType`, `DuplicateType` (including table row types), `ShadowedTypeName`, `InvalidEnumValue`, and `UnknownEnumValue` for defaults, casts, comparisons and `BEFORE`/`AFTER` labels. The language service gains the `type` symbol kind, references in type positions, outline and rename. Labels are data, not names.
- Migrations: new phase 2d renames, creates and extends enums, and new phase 9c drops them. Renames carry through dependents without rebuilds. Value removal and reordering are refused, with a way forward through a new type and a converting retype (`USING c::text::e2`, which rewrites the table under `ACCESS EXCLUSIVE`). A plan that adds a value and uses it in the same migration is refused (`NewEnumValueUsed`), so adding and then using a value takes two migrations. The down plan of an added value is unavailable. The script protocol gains `CREATE TYPE`, `ALTER TYPE` and `DROP TYPE`.
- Driver: `pg_type`/`pg_enum` introspection ordered by `enumsortorder`, and type references read from `atttypid`. Extension-owned enums are refused. A new `enums` fingerprint entry is added, and older history rows decode it as empty. `isNonempty` counts enums. External enums are checked at apply time.
- Semantic contract: `text` gains an optional ordered `values` set, filled by PostgreSQL enums, MySQL `enum` and DuckDB `ENUM`. MySQL `set` stays plain text. The mapper writes TypeScript literal unions, with `types.allowedValues: "kind"` as the opt-out. Kysely and Effect SQL already print literal unions. PostgreSQL arrays of enums stay opaque.
- Demo: `plan account_plan` on the PostgreSQL demo's `accounts`, typed `"free" | "pro"` like the MySQL and DuckDB twins. A native test adds values, uses them in a later migration, and checks the refusals and drift.
- Slices: PGA-04-2 core, -3 syntax, -4 model and references, -5 language service, -6 enum migrations, -7 retyping through enums, -8 driver, -9 semantic contract with MySQL and DuckDB, -10 PostgreSQL semantic resolution, -11 demo and closure.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-04-2-a — Core enums

Core part of [ADR 0028](adr/0028-postgresql-enums.md) Decision 2, without the decision file (PGA-04-2-b). Contract and breaking changes: [core DEVELOPMENT.md](../libs/core/DEVELOPMENT.md#enums).

- Core: `DatabaseEnum`, `enums` and `externals.enums`, strict decoding, validation, `diffEnums`, the four procedures and their reversal, and the language service `type` kind and context. Enum renames reach `diffEnums` only as an argument until PGA-04-2-b.
- `checkManagedScope` needed no change: it checks namespaces, and a managed enum's namespace must be declared.
- SQLite, MySQL, MariaDB, DuckDB and PostgreSQL refuse enum models (`UnsupportedEnum`). Lowering reports it as a diagnostic code; `fromDatabaseSchema` and `canonicalDatabaseSchema` prefix their `EncodeError` message with it. SQLite has no `canonicalDatabaseSchema`, and MySQL's, which is synchronous, throws.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-04-2-b — Enum decisions

Decision-file part of [ADR 0028](adr/0028-postgresql-enums.md) Decision 2. Format and breaking changes: [core DEVELOPMENT.md](../libs/core/DEVELOPMENT.md#migration-decisions).

Choices beyond the ADR:

- `drop_if_empty` is refused on enum decisions, in core, the prompt and the JSON schema.
- The decisions JSON schema also gained the `enums` snapshot field. It still lacks other snapshot fields, `namespaces` and `externals` among them, so editors flag decision files that hold those. This predates enums.
- No dialect produces enum models yet, so the CLI tests use a fixture dialect over core models.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-04-3 — Enum syntax

Syntax of [ADR 0028](adr/0028-postgresql-enums.md) Decision 1, without the model: `toDatabaseSchema` refuses enum statements and user type names (`UnsupportedEnum`) and checks the rest of the document with `text` in their place. Accepted and rejected forms: [PostgreSQL DEVELOPMENT.md](../libs/postgresql/DEVELOPMENT.md), item 20.

Choices beyond the ADR:

- A quoted spelling of a supported built-in, serial or extension type (`"int4"`, `"citext"`, `"serial"`) stays rejected: PostgreSQL reads it as that type, so it cannot be a user type.
- The corpus classifier keys the new "type X is not supported yet" message by `X`, and the quoted spellings as `quoted built-in type names`.

Corpus ([report](postgresql-corpus-report.md)): acceptance stays 1 of 15 (6.7%).

| Form (overall)           | Before (schemas / occurrences) | After   |
| ------------------------ | ------------------------------ | ------- |
| `CREATE TYPE … AS ENUM`  | 5 / 75                         | gone    |
| `quoted type names`      | 3 / 49                         | gone    |
| `user-defined types`     | 2 / 35                         | gone    |
| `schema-qualified names` | 2 / 15                         | gone    |
| `ALTER TYPE`             | 2 / 2                          | 1 / 1   |
| `model: UnsupportedEnum` | —                              | 6 / 185 |
| `model: UndeclaredTable` | 7 / 542                        | 5 / 323 |

Rejected statements fall for atuin-server (17 to 15), dittofeed (115 to 98), graphile-starter (194 to 181), hatchet (182 to 65), hoppscotch (53 to 41) and pagila (184 to 182). The report also gains `EXCLUDE` and `model: UnboundSequenceReference` and counts more `PARTITION BY`.

## PGA-04-9 — Allowed values in the semantic contract

[ADR 0028](adr/0028-postgresql-enums.md) Decision 6 for core, MySQL, DuckDB and the TypeScript mapper. Output change and opt-out: [code generation guide](codegen.md#enum-columns). Generators and the application contract (version 2) are unchanged. Core has no semantic decoder or equality function, so its tests cover structural equality, and the mapper tests cover decoding.

Native probe, MySQL 8.4.13.1, embedded server:

- The labels did not match the model: MySQL deletes trailing U+0020 from `enum` and `set` members, under `utf8mb4_0900_ai_ci`, `utf8mb4_bin` and `utf8mb4_0900_bin` alike. Leading spaces, tabs, newlines, NUL and U+3000 are kept. `toDataType` now deletes trailing spaces, and `native.test.ts` checks that stored members equal the model labels.
- The server refuses members that are equal once trimmed. The model still accepts repeated members, so the resolver deduplicates them.
- A member outside the Basic Multilingual Plane is returned intact by queries but as `?` by `INFORMATION_SCHEMA.COLUMNS.COLUMN_TYPE` and `SHOW CREATE TABLE`. The model is right; introspection is not, and this task does not change it ([known limit](../libs/mysql/DEVELOPMENT.md#known-limits)).

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-04-4-a — Enum model

Model and canonical output of [ADR 0028](adr/0028-postgresql-enums.md) Decisions 1 and 3: [PostgreSQL DEVELOPMENT.md](../libs/postgresql/DEVELOPMENT.md#enums). Migrations and canonicalization still refuse enums.

Choices beyond the ADR:

- External enums resolve in any order, like external tables.
- `ALTER TYPE … ADD VALUE` on an external enum is `UndeclaredType`; `BEFORE` or `AFTER` an unknown label is `UnknownEnumValue`.

Native probe, PostgreSQL 18.7: the array-type collision is not real. An enum `s` and a type, table or view `_s` coexist in either creation order; the array type of `s` takes another name. No diagnostic. The canonical output of the `valid-enums` fixtures gives the same labels in `enumsortorder` and the same `format_type` as the source.

Corpus ([report](postgresql-corpus-report.md)): acceptance stays 1 of 15 (6.7%). `model: UnsupportedEnum` (6 schemas / 185) is gone and `model: UndeclaredType` appears (4 / 31): enums that dittofeed creates inside `DO` blocks, and table row types used as types (graphile-starter, hatchet, pagila). `model: UndeclaredTable` stays 5 / 323.

## PGA-04-4-b — Enum literals and `enum_ops`

Literal checks and `enum_ops` of [ADR 0028](adr/0028-postgresql-enums.md) Decision 3: [PostgreSQL DEVELOPMENT.md](../libs/postgresql/DEVELOPMENT.md#enums).

Choices beyond the ADR:

- A default or cast on an enum array also checks the elements of an array literal. `SOME` counts as `ANY`.
- `enum_ops` with `gin` is refused by `methodViolations` only for what no extension provides: with `btree_gin` it is that extension's class. Without it, the message now gives PostgreSQL's "does not exist for access method gin" and names the extension.
- Expression index terms are not typed, so `enum_ops` on one is accepted and dropped as a default class.

Native probe, PostgreSQL 18.7 (`native.test.ts`): PostgreSQL refuses the unknown labels at the tested positions with "invalid input value for enum", and `enum_ops` on `text` with "does not accept data type text". `e = ANY (ARRAY['a'])` fails even with a known label ("operator does not exist: s = text"), because the uncast array is `text[]`. The dialect still accepts it, like other comparisons that fail at run time.

Corpus ([report](postgresql-corpus-report.md)): acceptance stays 1 of 15 (6.7%) and the regenerated report is unchanged. dittofeed's `enum_ops` indexes are inside `DO` blocks, which are still rejected.

## PGA-04-5 — Enum language service

Language service of [ADR 0028](adr/0028-postgresql-enums.md) Decision 3: [PostgreSQL DEVELOPMENT.md](../libs/postgresql/DEVELOPMENT.md#language-service).

Choices beyond the ADR:

- A type name is a reference only when its own document declares the type, in any order; otherwise it is an unresolved name. In a project of several files, a type used outside its declaring file therefore has no definition there and cannot be renamed. Resolving across documents needs references without a local declaration, which would leave no unresolved type name.
- An external enum is outlined with the detail `external enum in <schema>`, as other externals are.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-04-6-a — Enum migrations

Enum object migrations of [ADR 0028](adr/0028-postgresql-enums.md) Decision 4: [PostgreSQL DEVELOPMENT.md](../libs/postgresql/DEVELOPMENT.md#enums).

- Until PGA-04-6-b, a planned type rename is refused when a column uses the type, so the native test of a type rename on a table column plans from the types alone and applies the script to a table that uses one.
- Until PGA-04-8, `@uncutsql/postgresql-driver` accepts the statements but cannot apply them: its introspection after the migration refuses enum types. The native tests run at the dialect level.
- The `valid-enums` fixtures joined the native migration corpus, and the native catalog snapshot now compares enum labels.

Native results, PostgreSQL 18.7: labels added with `BEFORE` and `AFTER` in the schema sort in the declared order and are insertable after the commit; a type rename and a value rename keep a column's rows; a type is dropped after its last column in one migration; a migration that fails after `RENAME VALUE`, `CREATE TYPE` and `ADD VALUE` restores the catalog.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-04-6-b — Carried enum renames and new values

The rest of [ADR 0028](adr/0028-postgresql-enums.md) Decision 4 except retyping: [PostgreSQL DEVELOPMENT.md](../libs/postgresql/DEVELOPMENT.md#enums).

- `NewEnumValueUsed` also covers function argument defaults and generation expressions, which the migration writes like the objects the ADR lists.
- A function that has other changes `CREATE OR REPLACE` cannot make is still dropped and created, under the new type name.

Native results, PostgreSQL 18.7:

- A value rename, and separately a type rename, of an enum used by a column, an enum array, a default, a `CHECK`, a partial index, a view, a trigger `WHEN` and a function signature with an argument default each give a script with the one `ALTER TYPE` statement; the catalog then equals a fresh build.
- In the transaction that adds a value, PostgreSQL fails with "unsafe use of new value" on a default, a `CHECK`, a partial index, an index expression, a view, a trigger `WHEN` and a function argument default that use it.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-04-7 — Retyping through enums

The retyping rules of [ADR 0028](adr/0028-postgresql-enums.md) Decision 4: [PostgreSQL DEVELOPMENT.md](../libs/postgresql/DEVELOPMENT.md#enums).

- The ADR's open hypothesis is false: enum to text keeps the default `'a'::s` without error, and its dependency on `s` blocks `DROP TYPE`. The default is dropped and set again.
- Enum to text also fails on a `CHECK` or partial index that reads the column ("operator does not exist: text <> s"), so they are rebuilt in both directions.
- A generated column is refused: PostgreSQL rejects `USING` on it, and text does not cast to an enum without it. Enum to text on a generated column is refused too, rather than leaving casts to the old type in its expression (not probed).

Native results, PostgreSQL 18.7: enum to enum (with a default, an array default, a `CHECK`, a partial index and a view), `text`, `varchar(5)` and `char(1)` to enum, and enum to `text` and `varchar(5)` (with and without dropping the type) each give the catalog of a fresh build and keep the rows. A row that is not a label fails with "invalid input value for enum" and rolls back. A value is removed through a new type and a later rename back, each step equal to a fresh build.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-04-8 — Enum introspection and drift

[ADR 0028](adr/0028-postgresql-enums.md) Decision 5 in the driver: [driver DEVELOPMENT.md](../libs/postgresql-driver/DEVELOPMENT.md#enums-adr-0028-decision-5).

- No catalog extension provides an enum: with the 10 of 11 available on the embedded server installed, `pg_depend` lists no extension-owned enum. `vector` is not available there and was not checked.
- Range types stay refused, but the message names their constructor function (`function public.span in language internal`), which is read before types. This predates the change.

Native results, PostgreSQL 18.7, through the driver: the `valid-enums` fixtures (quoted, qualified, empty, `BEFORE`/`AFTER`-ordered, array, signature and external enums) migrate up, verify and roll back; labels added by `BEFORE` and `AFTER` give the model and fingerprint of the inline list. A label added, renamed or reordered by hand and a type created or dropped by hand differ in `enums`; a type renamed by hand differs in `columns` and `enums`. A history row without the entry reports no drift, a database holding only an enum is nonempty, and external enums that are missing, not an enum, or have an extra or reordered label are refused.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-04-10 — Enum semantic resolution

PostgreSQL part of [ADR 0028](adr/0028-postgresql-enums.md) Decision 6: [PostgreSQL DEVELOPMENT.md](../libs/postgresql/DEVELOPMENT.md#enums).

- Enum string defaults were already usable; boolean defaults on enum columns, which PostgreSQL cannot convert, no longer are (not probed natively).
- The PostgreSQL and MySQL domain comparison is in `apps/demo/tests/enum-domains.test.ts`: dialect packages cannot depend on each other.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-04-11 — Closure

The PostgreSQL codegen demo gains `account_plan` ([ADR 0028](adr/0028-postgresql-enums.md) Decision 7); `plan` is generated identically for the PostgreSQL, MySQL and DuckDB demos. No PostgreSQL migrations or lock are checked in, so only the generated code changed.

Native results (PostgreSQL 18.7, through the CLI, `apps/demo/tests/postgresql.test.ts`):

- The demo schema applies and accepts an account with plan `'pro'`.
- Adding `'team'` as the new default is refused: "value 'team' added to public.account_plan cannot be used in the same migration (default of public.accounts.plan)".
- Adding `'trial'` before `'free'` and `'team'` after `'pro'` gives two `ADD VALUE` statements and no table statement. After the apply, `ORDER BY plan` gives `trial, free, pro, team`.
- `'team'` becomes the default in the next migration. This step keeps `'trial'`: the ADR's step-2 copy, taken literally, would remove it.
- Removing `'trial'` is refused with the way forward through a new type.
- A label added by hand makes `apply` fail with `Database schema differs from the last applied snapshot: EnumChanged {"name":"account_plan","schema":"public"}`. The model comparison runs before the fingerprint, so the `enums` entry is not named.

No defect was found in enum support. The CLI prints migration diagnostics without their code (`NewEnumValueUsed`, `UnsupportedEnumValueRemoval`), for every code and dialect, so the native test matches the messages.

The corpus report is regenerated without changes: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

## PGA-04 — Enums (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Acceptance: the native demo test (PGA-04-11) passes, and the PostgreSQL and MySQL enums resolve to equal domains (`apps/demo/tests/enum-domains.test.ts`). `@uncutsql/postgresql` 1527 tests passed and 1 skipped, `@uncutsql/postgresql-driver` 271 passed and 2 skipped.

`CREATE TYPE … AS ENUM`, quoted type names and `ALTER TYPE … ADD VALUE` are no longer rejected. Enum-related blockers left in the [corpus](postgresql-corpus-report.md) and open items:

- `model: UndeclaredType` (4 schemas, 31): enums that `dittofeed` creates inside `DO` blocks, and table row types used as types (`graphile-starter`, `hatchet`, `pagila`). Row types have no milestone.
- `ALTER TYPE … RENAME TO` (`hoppscotch`, 1): a migration history operation; PGA-11 decides how histories are handled.
- `CREATE TYPE … AS RANGE` (1): PGA-15 candidate. `ALTER TYPE … OWNER TO` (`pagila`, 1) is an environment form.
- Not supported, no milestone: the other forms rejected by [ADR 0028](adr/0028-postgresql-enums.md) Decision 1, composite, base and shell types (composite types are a PGA-15 candidate), retyping generated columns to or from an enum ([PGA-04-7](#pga-04-7--retyping-through-enums)), and literal union types for enum arrays.
- Language service: a type used outside its declaring file cannot be navigated to or renamed ([PGA-04-5](#pga-04-5--enum-language-service)): no milestone.
- Outside PostgreSQL, no milestone: MySQL introspection of `enum` members outside the Basic Multilingual Plane ([PGA-04-9](#pga-04-9--allowed-values-in-the-semantic-contract)), the decisions JSON schema's missing snapshot fields ([PGA-04-2-b](#pga-04-2-b--enum-decisions)) and the missing diagnostic codes in CLI output (PGA-04-11).
- The extract-parse round trip of enums: PGA-11.

The other blockers keep the owners of the [PGA-02](#pga-02--managed-scope-and-external-objects-milestone), [PGA-03](#pga-03--sequences-and-serial-types-milestone), [PGA-05](#pga-05--extensions-and-extension-provided-types-milestone), [PGA-06](#pga-06--functions-milestone), [PGA-07](#pga-07--triggers-milestone) and [PGA-08](#pga-08--expression-index-and-view-coverage-milestone) milestone records.

Slice records: [PGA-04-1](#pga-04-1--enums-model-adr), [PGA-04-2-a](#pga-04-2-a--core-enums), [PGA-04-2-b](#pga-04-2-b--enum-decisions), [PGA-04-3](#pga-04-3--enum-syntax), [PGA-04-4-a](#pga-04-4-a--enum-model), [PGA-04-4-b](#pga-04-4-b--enum-literals-and-enum_ops), [PGA-04-5](#pga-04-5--enum-language-service), [PGA-04-6-a](#pga-04-6-a--enum-migrations), [PGA-04-6-b](#pga-04-6-b--carried-enum-renames-and-new-values), [PGA-04-7](#pga-04-7--retyping-through-enums), [PGA-04-8](#pga-04-8--enum-introspection-and-drift), [PGA-04-9](#pga-04-9--allowed-values-in-the-semantic-contract), [PGA-04-10](#pga-04-10--enum-semantic-resolution), [PGA-04-11](#pga-04-11--closure).

## PGA-09-1 — Comments model ADR

[ADR 0029](adr/0029-postgresql-comments.md) decides how PGA-09 adds `COMMENT ON` and passes table and column comments to code generation. Its native probes on PostgreSQL 18.7 are recorded in the ADR. pg_dump 18 was not available, so pg_dump's forms come from the corpus.

- Corpus: the 64 occurrences are 24 `FUNCTION` (with argument names, as pg_dump writes them), 16 `EXTENSION` (the extensions' own comments), 13 `COLUMN` and 11 `TABLE`.
- Syntax: `COMMENT ON` for schemas, tables, columns (of tables, views and materialized views), views, materialized views, sequences, indexes, constraints (including unnamed ones, by derived name), triggers, enum types, functions and extensions, with `'…'`, `E'…'` and dollar-quoted text. The statement folds into its declared object. A repeat is `DuplicateComment`. Comments on external and extension-owned objects are refused. Comments equal to `public`'s or an extension's default fold to no comment. Rejected by name: `IS NULL`, `IS ''`, functions without parentheses, procedures, routines, aggregates, shared objects, other kinds, and `NOT NULL` constraints, constraint indexes and identity sequences. The language service reports targets as references, occurrences or `comment` unresolved names.
- Core: a general `comment` field on eleven kinds, plus view `columnComments`. Equalities ignore comments, and a changed comment is a `CommentChanged` diff and one `SetComment` procedure. SQLite, D1, libSQL, MySQL, MariaDB and DuckDB refuse comment models by name. MySQL and DuckDB comment syntax stays rejected.
- Migrations: new phase 12c writes the comments of created objects and of every object dropped and recreated (columns, constraints, indexes, views, functions, triggers, sequences), and `IS '…'` or `IS NULL` for changed comments. Retypes, `OR REPLACE` and renames keep comments in PostgreSQL. The script protocol gains `COMMENT ON`.
- Driver: `pg_description` of the managed scope, excluding extension-owned and external objects. `pg_shdescription` is not read. Default comments are normalized. Comments the model cannot hold are refused by name. A new `comments` fingerprint entry is added, and older rows decode it as empty, so comments set by hand show as drift.
- Semantic contract: `comment` on relations and columns, filled by PostgreSQL. It meets invariant 6 through two consumers, the Kysely and Effect SQL generators. The mapper adds it to tables and columns with a `comments: false` opt-out. One helper writes JSDoc, escaping `*/` and normalizing line endings.
- Demo: table and `plan` column comments on the PostgreSQL demo. A native test checks a one-statement comment migration, removal, drift and the generated comments.
- Slices: PGA-09-2 core, -3 syntax, -4 model, -5 language service, -6 migrations, -7 driver, -8 semantic contract and generators, -9 PostgreSQL semantic resolution, -10 demo and closure.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-09-2 — Core comments

Core has the `comment` field, view `columnComments`, `ExternalComment`, `CommentChanged` and `SetComment` of [ADR 0029](adr/0029-postgresql-comments.md) Decision 2 ([core notes](../libs/core/DEVELOPMENT.md#comments)). SQLite (D1, libSQL), MySQL (MariaDB), DuckDB and PostgreSQL refuse comments by name (`UnsupportedComment`). PGA-09-4-a lifts the PostgreSQL model refusal and PGA-09-6-a the lowering one.

- Functions have no renames in core: a function under another name or signature is a removal and an addition, and its comment travels with the create.
- For PGA-09-6: a table constraint whose properties change with a column rename has no `CommentChanged`, although PostgreSQL keeps the constraint and its comment. Equal column constraints on two columns have equal comment targets.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-09-3 — Comment syntax

`COMMENT ON` parses and formats as [ADR 0029](adr/0029-postgresql-comments.md) Decision 1 describes ([syntax and rejections](../libs/postgresql/DEVELOPMENT.md#comments)). `toDatabaseSchema` refuses it as `UnsupportedComment` until PGA-09-4.

- Corpus: all 64 occurrences parse. In the [report](postgresql-corpus-report.md), the `COMMENT ON` form becomes `model: UnsupportedComment` (5 schemas, 64).
- Rejected variants beyond the ADR's list: `OUT` and `IN OUT` signature arguments, `CONSTRAINT … ON DOMAIN` and a database-qualified column.
- For PGA-09-5: signature types are already reported as type references; no other target name is reported.
- No native probes.

Corpus acceptance stays 1 of 15 (6.7%).

## PGA-09-4-a — Comment model

`COMMENT ON` folds into the model and canonical output writes it back ([model notes](../libs/postgresql/DEVELOPMENT.md#model)). Default comments are PGA-09-4-b; migration lowering refuses comments until PGA-09-6-a.

- Corpus: `model: UnsupportedComment` (5 schemas, 64) is gone. 13 comments are now reported as undeclared because their object's declaration is itself rejected: 9 `UndeclaredTable` (graphile-starter) and 4 `UndeclaredFunction` (supabase-postgres, functions returning `event_trigger`).
- Rejected variants beyond the ADR's list (`InvalidCommentTarget`): a constraint trigger named as `CONSTRAINT`, and a derived name that several constraints of a table share.
- No native probes.

Corpus acceptance stays 1 of 15 (6.7%).

## PGA-09-4-b — Default comments

`COMMENT ON` with the default comment of `public` or of an extension folds to no comment, and canonical output writes none ([model notes](../libs/postgresql/DEVELOPMENT.md#model)). Each catalog entry holds its extension's default comment.

- Native, PostgreSQL 18.7: the ten contrib comments equal `pg_available_extensions.comment`. `vector` is unavailable there, so its comment (from pgvector's control file) is unverified.
- Native: applying the canonical output of commented schemas (every target kind, quoted names, multi-line and CRLF text, default comments) gives the model's comments through `obj_description` and `col_description`.
- Corpus: the regenerated [report](postgresql-corpus-report.md) is unchanged, with no `COMMENT ON` blocker left.

Corpus acceptance stays 1 of 15 (6.7%).

## PGA-09-5 — Comment language service

The language service reports `COMMENT ON` target names, so navigation and rename reach them ([language service notes](../libs/postgresql/DEVELOPMENT.md#language-service)). Core has the `comment` name context, and the VS Code rename refusal names it.

- ADR 0029 reports view columns as occurrences "as in `CREATE VIEW` column lists", but those lists are `view` unresolved names. Comment targets follow the ADR's category: occurrences.
- Functions and view columns stay non-renamable: their comment targets are rename sites of a key that has no `nameKey` or no declaration.
- No native probes.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-09-6-a — Comment migrations

Migrations write comments in phase 12c for created objects and `SetComment`, including `IS NULL` and the default text of `public` and extensions, and the driver script accepts `COMMENT ON` ([phase notes](../libs/postgresql/DEVELOPMENT.md#comment-migrations)).

- Native, PostgreSQL 18.7: migrating from an empty database to the commented fixtures gives the model's `pg_description`; a changed, removed and default-restoring comment is one statement each; a failing migration rolls the comment back.
- Remaining (PGA-09-6-b): comments of recreated objects. Until then an unchanged comment is lost when its object is dropped and created.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-09-6-b — Comments of recreated objects

Phase 12c writes the after comment of every object the plan drops and creates ([phase notes](../libs/postgresql/DEVELOPMENT.md#comment-migrations)).

- Fixed a PGA-09-6-a defect: `applyRenames` dropped constraint comments, so every commented constraint of a surviving table was written again.
- Lowering never drops and re-adds a kept column, and emits no `CREATE OR REPLACE VIEW`, `SET SCHEMA` or `REINDEX` (a schema move is a drop and a create), so those paths of ADR 0029 Decision 3 have no tests of their own.
- Native, PostgreSQL 18.7: a retyped column and its unique constraint keep their comments without a statement; a rebuilt view and view column, a recreated function and trigger, a re-added CHECK and a recreated index have the after model's `pg_description`.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-09-7 — Comment introspection and drift

The PostgreSQL driver introspects comments, folds default ones away, refuses those the model cannot hold and fingerprints them in a new `comments` entry ([driver notes and breaking changes](../libs/postgresql-driver/DEVELOPMENT.md#comments-adr-0029-decision-4)).

- Native, PostgreSQL 18.7: the live models of the commented fixtures equal the declared ones; comments added, changed and removed by hand are drift, also against a history row without the entry.
- Beyond ADR 0029 Decision 4's list, a comment on the `pg_constraint` row of a constraint trigger is refused too, as the dialect rejects that target.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-09-8 — Comments in the semantic contract and generators

Relations and columns of the semantic contract carry `comment`. The mapper copies it to mapped tables and columns unless `comments: false`, and `addJsDocComment` renders it in the Kysely and Effect SQL outputs ([ADR 0029](adr/0029-postgresql-comments.md) Decision 5; [user documentation](codegen.md#documentation-comments), [contract notes](../libs/typescript/DEVELOPMENT.md#mapped-schemas)). No resolver fills the field until PGA-09-9. Output for schemas without comments is unchanged.

- The Decision 5 hypothesis holds: editors surface a field's comment through `Model.Class`'s inferred types ([finding](../libs/generator-effect/DEVELOPMENT.md)).
- `@uncutsql/typescript` now depends on `typescript` at runtime, and the codegen boundary check allows generators to import `addJsDocComment`.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-09-9 — Comment semantic resolution

Table, view and materialized view comments resolve into `SemanticRelationIdentity.comment`, and column comments into `SemanticColumn.comment`, unchanged and without a dialect tag ([model notes](../libs/postgresql/DEVELOPMENT.md#semantic-resolution)).

- Limit: view `columnComments` are not passed through. Views resolve as `unsupported` with no `SemanticColumn`s, and generators omit them, so nothing would read the field. They wait for resolved view columns ([ADR 0029 amendment, Decision 5](../docs/adr/0029-postgresql-comments.md#decision-5--semantic-contract-and-code-generation)). The contract is unchanged.
- Tests: uncommented schemas keep their existing resolutions; commented tables, views, materialized views and columns are asserted in `semantic-schema.test.ts` and `semantic-columns.test.ts`.

## PGA-09-10 — Closure

The PostgreSQL codegen demo comments `accounts` and `accounts.plan` ([ADR 0029](adr/0029-postgresql-comments.md) Decision 6), and its checked-in outputs carry both. The MySQL and DuckDB demos are unchanged.

Native results (PostgreSQL 18.7, through the CLI, `apps/demo/tests/postgresql.test.ts`):

- The demo schema applies, and `col_description` returns the `plan` comment.
- A changed `plan` comment gives a migration whose only statement between `BEGIN` and `COMMIT` is `COMMENT ON COLUMN public.accounts.plan IS '…'`; it applies.
- Removing the table comment gives `COMMENT ON TABLE public.accounts IS NULL`.
- A comment set by hand makes `apply` fail with `Database schema differs from the last applied snapshot: CommentChanged …`, naming the column. The model comparison runs before the fingerprint, so the `comments` entry that ADR 0029 expects is not named.
- Kysely and Effect SQL code generated from the changed schema carries the new comment on `plan`.

No defect was found in comment behaviour. Two stale statements are removed: the `@uncutsql/postgresql` README still said recreated objects lose their comments, and the core notes still said PostgreSQL refuses comments.

The corpus report is regenerated without changes: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

## PGA-09 — Comments (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Acceptance: the native demo test (PGA-09-10) passes: a changed comment is a one-statement migration, and generated Kysely and Effect SQL code carries column comments. `@uncutsql/postgresql` 1598 tests passed and 1 skipped, `@uncutsql/postgresql-driver` 286 passed and 2 skipped.

`COMMENT ON` is no longer a blocking form in the [corpus](postgresql-corpus-report.md). Comment-related blockers and open items:

- 13 corpus comments are reported as undeclared because their object's declaration is rejected: 9 `UndeclaredTable` (`graphile-starter`) and 4 `UndeclaredFunction` (`supabase-postgres`, functions returning `event_trigger`) ([PGA-09-4-a](#pga-09-4-a--comment-model)).
- MySQL, MariaDB and DuckDB comments: not planned. These dialects and the SQLite family refuse comment models.
- View column comments do not reach the semantic contract until views resolve their columns ([PGA-09-9](#pga-09-9--comment-semantic-resolution)): no milestone.
- Language service: functions and view columns cannot be renamed from comment targets ([PGA-09-5](#pga-09-5--comment-language-service)): no milestone.
- The forms rejected by [ADR 0029](adr/0029-postgresql-comments.md) Decision 1: no milestone.
- The extract-parse round trip of comments: PGA-11.

The other blockers keep the owners of the [PGA-02](#pga-02--managed-scope-and-external-objects-milestone), [PGA-03](#pga-03--sequences-and-serial-types-milestone), [PGA-04](#pga-04--enums-milestone), [PGA-05](#pga-05--extensions-and-extension-provided-types-milestone), [PGA-06](#pga-06--functions-milestone), [PGA-07](#pga-07--triggers-milestone) and [PGA-08](#pga-08--expression-index-and-view-coverage-milestone) milestone records.

Slice records: [PGA-09-1](#pga-09-1--comments-model-adr), [PGA-09-2](#pga-09-2--core-comments), [PGA-09-3](#pga-09-3--comment-syntax), [PGA-09-4-a](#pga-09-4-a--comment-model), [PGA-09-4-b](#pga-09-4-b--default-comments), [PGA-09-5](#pga-09-5--comment-language-service), [PGA-09-6-a](#pga-09-6-a--comment-migrations), [PGA-09-6-b](#pga-09-6-b--comments-of-recreated-objects), [PGA-09-7](#pga-09-7--comment-introspection-and-drift), [PGA-09-8](#pga-09-8--comments-in-the-semantic-contract-and-generators), [PGA-09-9](#pga-09-9--comment-semantic-resolution), [PGA-09-10](#pga-09-10--closure).

## PGA-10-1 — Non-transactional steps ADR

[ADR 0030](adr/0030-postgresql-non-transactional-steps.md) decides how PGA-10 adds concurrent index creation and removal to PostgreSQL migrations. Its native probes on PostgreSQL 18.7 are recorded in the ADR.

- Corpus: 2 occurrences, both `CREATE INDEX CONCURRENTLY IF NOT EXISTS` in `hatchet`.
- Opt-in: per index, written `CREATE [UNIQUE] INDEX CONCURRENTLY` in schema files and modeled as `postgresql:concurrently: true` in index options. Core, the lock format and the CLI do not change. A per-migration flag, configuration or decision was rejected. Migrations without the opt-in are byte-identical and stay one transaction.
- Lowering: concurrent drops, then builds with their comments, run after `COMMIT`. A step that depends on the transaction stays in it, with a warning, and silently only when its table is created by the migration. A change of the opt-in alone encodes to an empty envelope. `NewEnumValueUsed` no longer applies to indexes built after `COMMIT`. Splitting other enum uses is still rejected.
- Driver:
  - the script protocol accepts only `CREATE [UNIQUE] INDEX CONCURRENTLY`, single-name `DROP INDEX CONCURRENTLY` and `COMMENT ON INDEX` after `COMMIT`. They run as single queries with session-level settings and the target's `lock_timeout`;
  - every run takes the migration lock as a session-level advisory lock, polled with `pg_try_advisory_lock` outside a transaction. A session waiting on the lock deadlocks with a build;
  - a new `__uncutsql_progress` table records the state at commit and the completed steps. The history table and fingerprint are unchanged;
  - a failed build's invalid index is dropped at once, or on the next apply, which resumes at the failed step, as in the MySQL implicit-commit design;
  - other invalid indexes are refused by name.
- Slices: PGA-10-2 syntax and model, -3 lowering and encoding, -4 driver protocol, locking and invalid indexes, -5 execution, progress and resumption, -6 closure.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-10-2 — Concurrent index syntax and model

Schema files accept `CREATE [UNIQUE] INDEX CONCURRENTLY`, modeled as `postgresql:concurrently: true` ([ADR 0030](adr/0030-postgresql-non-transactional-steps.md) Decisions 1 and 2). Migrations refuse the opt-in until PGA-10-3 (`UnsupportedConcurrentIndex`).

- Corpus acceptance stays 1 of 15 (6.7%). `CONCURRENTLY` leaves the blocking forms, and `hatchet` goes from 65 to 63 blocking occurrences; its other blockers remain.
- Native: `valid-concurrent/index-concurrently.sql` (the former rejected fixture, now on its own table) passes the PostgreSQL 18.7 fixture checks with each concurrent statement run alone. It is outside `valid/`, whose files are also migrated.

## PGA-10-3 — Concurrent steps in lowering and encoding

Migrations create and drop opted-in indexes with `CONCURRENTLY` after `COMMIT` ([ADR 0030](adr/0030-postgresql-non-transactional-steps.md) Decisions 1 and 3). The rules, fallbacks and script format are in the [package development notes](../libs/postgresql/DEVELOPMENT.md#concurrent-index-steps). The driver refuses scripts with steps until PGA-10-4 and PGA-10-5.

- Added to the ADR's fallbacks, each a case where the migration could not apply: a drop whose index uses an access method or operator class of a dropped extension, and a drop of a unique index that an added foreign key could pick.
- A creation kept for a foreign key is placed before the foreign keys of phase 11; in phase 12 it would come too late.
- The unique warning reads "between its drop in the transaction and its concurrent build" when the drop did not become a step.
- Open: a new unique index without a step that a new foreign key needs is still created after the foreign key (phase 12), as before this slice.
- Not run natively: the PostgreSQL behavior behind the two added fallbacks and the placement before phase 11. PGA-10-5's native tests can confirm them.
- Corpus acceptance stays 1 of 15 (6.7%).

## PGA-10-4 — Driver protocol, locking and invalid indexes

The PostgreSQL driver validates steps after `COMMIT`, takes the migration lock as a polled session lock and refuses invalid indexes by name ([ADR 0030](adr/0030-postgresql-non-transactional-steps.md) Decisions 4 and 6). The contract is in the [driver development notes](../libs/postgresql-driver/DEVELOPMENT.md#locking-adr-0030-decision-4-amended-by-adr-0039). Scripts with steps are still refused at execution until PGA-10-5.

- Beyond the ADR's list, `DROP INDEX CONCURRENTLY … RESTRICT` is refused after `COMMIT`.
- Native (PostgreSQL 18.7): the lock deadline under a held session lock and under a held `pg_advisory_xact_lock`, and the refusal of an index left by a build interrupted with `lock_timeout`.
- Corpus acceptance stays 1 of 15 (6.7%).

## PGA-10-5 — Concurrent step execution and resumption

The PostgreSQL driver executes steps after `COMMIT`, records progress in `public."__uncutsql_progress"`, cleans up the invalid index of a failed build and resumes on the next run ([ADR 0030](adr/0030-postgresql-non-transactional-steps.md) Decision 5). The contract is in the [driver development notes](../libs/postgresql-driver/DEVELOPMENT.md#steps-and-progress-adr-0030-decision-5).

Native results (PostgreSQL 18.7, embedded, `libs/postgresql-driver/tests/native.test.ts`, the ADR's Decision 8 numbering; each test starts from a table with rows, and scripts come from `@uncutsql/postgresql` lowering):

| #   | Test                                                                                                | Result                                                                                                     |
| --- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 1   | A failing migration without steps                                                                   | Nothing applied, no progress table                                                                         |
| 2   | Build while a session holds a write transaction; a third session inserts during the wait            | Insert succeeds; index valid; history row; progress table empty; desired model verified                    |
| 3   | Build with `lock_timeout = 1s` behind a write transaction                                           | Fails with the Decision 5 message; cleanup times out ("remains"); `steps_done` 0; next apply drops, builds |
| 4   | `pg_cancel_backend` during the build                                                                | "canceling statement due to user request"; same as 3                                                       |
| 5   | Second of two builds times out; it is run by hand                                                   | Next apply records it without running it (same index OID)                                                  |
| 6   | Unique build over duplicates                                                                        | Invalid index dropped at once ("was dropped"); apply completes once duplicates are removed                 |
| 7   | Hand-made invalid index with a progress row (without one: PGA-10-4)                                 | Refused by name                                                                                            |
| 8   | `DROP INDEX CONCURRENTLY` with `lock_timeout = 1s` behind a read transaction                        | Fails, leaves the index invalid; next apply drops it                                                       |
| 9   | `down` with a step; partial down then `apply`; partial up then `down`                               | Down drops concurrently; both refused with the ADR messages; each completes in its own direction           |
| 10  | Second apply (`lock_timeout = 500ms`) during a build                                                | Fails on its deadline; the build keeps waiting and completes valid                                         |
| 11  | Index on a table the migration creates; unique index a new foreign key needs; toggle-only migration | No steps (FK warning written); toggle applies its empty envelope; no progress table                        |
| 12  | Partial concurrent index on an enum label added by the same migration                               | Built after `COMMIT`, valid                                                                                |

- The ten new tests take about 16 s together, mostly lock timeouts.
- `down` receives only the last applied file, so its refusal of a partly applied up counts steps: "Migration 2 is partly applied (its transaction and 0 of 1 statements after COMMIT); run apply to complete it before rolling back".
- A comment step counts as already applied only when its literal is a standard string; another form runs again.
- The two fallbacks PGA-10-3 added are still not run natively.
- Corpus acceptance stays 1 of 15 (6.7%).

## PGA-10-6 — Closure

Native results (PostgreSQL 18.7, through the CLI, `apps/demo/tests/postgresql.test.ts`), on a table with rows that repeat a value:

- A migration without the opt-in that adds a column and a unique index over the duplicates fails with "could not create unique index": neither the column nor the index exists, the history is unchanged and there is no progress table.
- Adding `CREATE INDEX CONCURRENTLY t_code_idx ON t (code)` generates the fixed comment line, an empty transaction and the build after `COMMIT`.
- With `options=-c lock_timeout=1s` on the target and another session holding an open write transaction on `t`, `apply` fails, and the CLI prints "Migration 2 stopped at statement 3 of 3 (…): canceling statement due to lock timeout. Its transaction (statements 1–2) is committed. The invalid index public.t_code_idx remains; the next apply drops it. Run apply again to resume at statement 3." The index is invalid, the history ends at migration 1 and the progress row has `steps_done` 0.
- After the other session commits, `apply` prints `Applied 000002.sql.`: the index is valid, the migration is recorded and the progress table is empty. A further `apply` prints `Database is up to date.`

No defect was found. The CLI and the demo schema are unchanged.

The corpus report is regenerated without changes: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

## PGA-10 — Non-transactional steps (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Acceptance: native tests interrupt a concurrent build and resume it, in the driver (PGA-10-5) and through the CLI (PGA-10-6), and migrations without the opt-in stay transactional. `@uncutsql/postgresql` 1624 tests passed and 1 skipped, `@uncutsql/postgresql-driver` 315 passed and 2 skipped.

`CONCURRENTLY` is no longer a blocking form in the [corpus](postgresql-corpus-report.md). Remaining blockers and open items:

- `extract` never writes `CONCURRENTLY`, because the catalog does not record it ([ADR 0030](adr/0030-postgresql-non-transactional-steps.md)): PGA-11.
- The two fallbacks added by [PGA-10-3](#pga-10-3--concurrent-steps-in-lowering-and-encoding) (a dropped extension's access method or operator class, a unique index an added foreign key could pick) and the placement before the added foreign keys are not run natively: no milestone.
- A new unique index without a step that a new foreign key needs is created after the foreign key ([PGA-10-3](#pga-10-3--concurrent-steps-in-lowering-and-encoding)): no milestone.
- A partly applied migration cannot be abandoned ([PGA-10-5](#pga-10-5--concurrent-step-execution-and-resumption)): no milestone.
- A per-migration opt-in ([PGA-10-1](#pga-10-1--non-transactional-steps-adr)) and other non-transactional statements: not planned.
- `hatchet` is still rejected, with 63 blocking occurrences of other forms ([PGA-10-2](#pga-10-2--concurrent-index-syntax-and-model)).

The other blockers keep the owners of the [PGA-02](#pga-02--managed-scope-and-external-objects-milestone), [PGA-03](#pga-03--sequences-and-serial-types-milestone), [PGA-04](#pga-04--enums-milestone), [PGA-05](#pga-05--extensions-and-extension-provided-types-milestone), [PGA-06](#pga-06--functions-milestone), [PGA-07](#pga-07--triggers-milestone), [PGA-08](#pga-08--expression-index-and-view-coverage-milestone) and [PGA-09](#pga-09--comments-milestone) milestone records.

Slice records: [PGA-10-1](#pga-10-1--non-transactional-steps-adr), [PGA-10-2](#pga-10-2--concurrent-index-syntax-and-model), [PGA-10-3](#pga-10-3--concurrent-steps-in-lowering-and-encoding), [PGA-10-4](#pga-10-4--driver-protocol-locking-and-invalid-indexes), [PGA-10-5](#pga-10-5--concurrent-step-execution-and-resumption), [PGA-10-6](#pga-10-6--closure).

## PGA-11-1 — Extract ADR

[ADR 0031](adr/0031-postgresql-extract.md) decides how PGA-11 implements `extract` for PostgreSQL. Its native probes on PostgreSQL 18.7 are recorded in the ADR. Four hypotheses (H1–H4) are left to the slices that rely on them.

- Scope: `managedSchemas`, or `public` alone. No CLI flag. A listed schema that does not exist fails the run. Unmanaged user schemas are named in a note.
- Contract: `extract(target, { managedSchemas? })` returns `{ parts, omitted, notes? }`, and a part may carry `path` segments. This is a breaking change of core's contract. SQLite, libSQL and D1 output is unchanged.
- Omissions:
  - introspection gains `inspectForExtract`, which collects every refusal per unit (a table is dropped whole; an index, trigger or comment alone). `inspectDatabase`, and therefore apply and drift, are unchanged;
  - dependents are omitted through `pg_depend`;
  - physical attributes such as `fillfactor` are reported, and the object is written without them;
  - each omission is one line: category (`unsupported`, `unmanaged`, `dependent`), kind and qualified name;
  - without `--allow-omissions`, extract exits with status 1 and writes nothing.
- Roles, grants and ownership are ignored. Row-level security flags, policies and rules are `unmanaged`, and need the flag.
- Layout: `0-schemas`, `1-extensions`, `2-types`, `3-externals`, `4-sequences`, `5-functions`, `6-tables/<schema>/<table>` (with indexes, triggers and comments), `7-partition-indexes/<schema>/<root>`, `8-views` and `9-late-functions`. Names that collide once lowercased are hashed.
- Canonical text:
  - definitions are read with `pg_get_*def` under `search_path = pg_catalog` and parsed by the dialect (`restoreDefinitions`);
  - parts are `fromDatabaseSchema` output split by `schemaParts`;
  - every run checks that the files read back as the database.
- Constraints: always inline, cycles included. PostgreSQL cannot run an inline cycle in file order, but schema files are never executed, and the catalog does not record placement. ADR 0019's exception is not needed.
- Externals: tables from foreign-key targets (with the key behind `conindid`) and view column dependencies; functions, enums and extensions from `pg_depend`. Unmanaged views and sequences are reported as unsupported.
- Corpus: `--native` gains an extract stage (round trip against `inspectDatabase`, fixed point, completeness, replay into a second database) and an `extract` manifest field shown in the report.
- Slices: PGA-11-2 core and CLI contract, -3 collecting introspection, -4 definitions and parts, -5 external references, -6 the driver's `extract`, -7 corpus stage, -8 closure. Slices 2 to 5 can run in parallel.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-11-2 — Extract contract and CLI

[ADR 0031](adr/0031-postgresql-extract.md) Decisions 2 and 10, and the CLI side of 1, 3 and 5.

- Core has the new `extract` signature and types ([breaking change](../libs/core/DEVELOPMENT.md#extract)) and `formatExtractOmissions`.
- SQLite, libSQL and D1 return `{ omitted: [], parts }` with unchanged SQL.
- CLI: `--allow-omissions`, omission lines, `managedSchemas`, nested `path` parts with collision hashing, notes (on stderr when the destination is `-`), and a success message chosen by `driver.adopt`.
- Directory and file stems are checked for collisions separately, since `a/` and `a.uncut.sql` do not clash.
- Tested with a fake driver in `libs/cli/tests/extract.test.ts`. PostgreSQL `extract` is PGA-11-6.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-11-3 — Collecting introspection

[ADR 0031](adr/0031-postgresql-extract.md) Decisions 3 and 4, in `libs/postgresql-driver` ([units and categories](../libs/postgresql-driver/DEVELOPMENT.md#collecting-introspection-adr-0031-decisions-3-and-4)). Not exported through `extract` yet.

- `inspectForExtract` and `omitDependents` are separate, so PGA-11-4 to -6 can add refusals (with a unit address) before dependents are computed.
- `inspectDatabase` keeps its messages and model; its queries gained columns only.
- Collecting, the relation checks skip the indexes of constraints, which belong to their table: a partitioned table with a primary key is one omission.
- Indexes and triggers of an omitted table are listed as dependents, as are the sequences it owns.
- Native tests (PostgreSQL 18.7, `tests/extract.native.test.ts`): ADR tests 3 (without the view definition), 4, 5 and 8, dropped sequences and functions, and the attribute reads.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-11-4 — Definitions and parts

[ADR 0031](adr/0031-postgresql-extract.md) Decisions 5 and 6, dialect side: `restoreDefinitions` and `schemaParts` in `libs/postgresql` ([contract](../libs/postgresql/DEVELOPMENT.md#extract-definitions-and-parts)).

Native check on PostgreSQL 18.7 (`libs/postgresql/tests/native/extract.ts`): the 41 fixtures of `valid`, `valid-external`, `valid-concurrent`, `valid-triggers` and `valid-enums` and the two commented schemas are loaded, their definitions read under `pg_catalog`, restored and written. Each part and each concatenation (part order and path order) is a formatting fixed point that reads back to the fixture's canonical model, and the loaded parts give the original catalog snapshot. The input model is the fixture's canonical model with its externals, not live introspection (PGA-11-6).

**H1** holds on those schemas after one fix: PostgreSQL deparses `LIKE` and `ILIKE` as `~~`, `~~*`, `!~~` and `!~~*`, which expressions now accept as binary operators. They are not rewritten to `LIKE`, whose precedence is lower.

Exception, found by probing forms outside the fixtures and not fixed: a literal compared with or defaulting a `char(n)` column is deparsed as `'a'::bpchar`, and the subset requires a length on `bpchar`. Without one the type is unbounded, unlike `character`, so accepting it needs a new type in expression casts. Extract refuses the definition: `unsupported check constraint public.t.k (Expected bpchar length (n) …)`.

**H2** holds: `fromDatabaseSchema` accepted every restored model.

Differences between an extracted schema and its source database, outside H1 and H2:

- The model holds no `NOT NULL` constraint names, so a user-named one is recreated under PostgreSQL's default name. The native check leaves those names out of the comparison.
- `IN` on a `varchar` column is deparsed with a cast of the whole array, which PostgreSQL stores as per-element casts when it reads it back. The meaning is the same, and the canonical model is equal.

For PGA-11-6:

- A refusal drops its object from the returned model, not the object's dependents. Each definition can carry the unit address, which its refusal repeats.
- Texts of absent objects are ignored, so `restoreDefinitions` can run again on the model without dependents.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-11-5 — External references

[ADR 0031](adr/0031-postgresql-extract.md) Decision 8: `inspectExternalReferences` in `libs/postgresql-driver` ([contract](../libs/postgresql-driver/DEVELOPMENT.md#external-references-adr-0031-decision-8)). Not called by `extract` yet.

**H4** holds on PostgreSQL 18.7: a function argument default that calls a function records a `deptype 'n'` row on it.

Native tests (`tests/references.native.test.ts`): ADR test 6 without the apply step, the unsupported forms, omitted referrers and H4.

Findings and differences from the ADR:

- Pinned relations (OID below 12000, such as `pg_catalog.pg_class`) record no `pg_depend` row. The columns a view reads from them come from the `RTEPERMISSIONINFO` entries of its `pg_rewrite.ev_action` tree.
- A column default reading an unmanaged sequence is already refused by the inspection as `default reading a sequence`. `unsupported external sequence` covers the other sites, such as views.
- A column of an external table whose type is outside the column type list, and is not itself a refused type or extension, is `unsupported external column type <type> s.t.c`. Only the units that use the column depend on it.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-11-6 — Extract operation

[ADR 0031](adr/0031-postgresql-extract.md) Decisions 1 and 6, driver side: `extract` in `libs/postgresql-driver` ([steps](../libs/postgresql-driver/DEVELOPMENT.md#extract-adr-0031)).

Native tests on PostgreSQL 18.7: ADR tests 1, 2 (self-check, formatting fixed point, replay of the first migration with an equal catalog fingerprint, identical second extraction), 3 (view and check definitions with their dependents), 6 (apply step), 7 and 9.

**H3** holds: in a repeatable-read transaction, `pg_get_indexdef` shows a column renamed by another session while `pg_attribute` still shows the old name. The self-check compares definitions as presence, so it does not catch a concurrently changed expression.

Fixed along the way: the apply-time external check refused a correctly declared column or function type of an extension installed outside `public` (`is extensions.citext, declared citext`).

No coverage change: corpus acceptance stays 1 of 15 (6.7%). The corpus extract stage is PGA-11-7.

## PGA-11-7 — Corpus extract stage

[ADR 0031](adr/0031-postgresql-extract.md) Decision 9 in `apps/postgresql-corpus` ([method](../apps/postgresql-corpus/DEVELOPMENT.md#extract-stage)). Run on embedded PostgreSQL 18.7; the manifest holds the first three omission lines of each entry, and the counts are also in the [report](postgresql-corpus-report.md).

| Entry                 | Kind    | Extract                                               |
| --------------------- | ------- | ----------------------------------------------------- |
| `danbooru`            | pg_dump | omissions: 36 unsupported, 363 dependent              |
| `feedbin`             | pg_dump | omissions: 1 unsupported                              |
| `graphile-starter`    | pg_dump | omissions: 15 unsupported, 23 unmanaged, 30 dependent |
| `pagila`              | pg_dump | not run: extension `vector` unavailable               |
| `supabase-postgres`   | pg_dump | not run: extension `supabase_vault` unavailable       |
| `atuin-server`        | ddl     | round-trips                                           |
| `dittofeed`           | ddl     | round-trips                                           |
| `hoppscotch`          | ddl     | round-trips                                           |
| `nextjs-saas-starter` | ddl     | round-trips                                           |
| `temporal`            | ddl     | round-trips                                           |
| `vercel-ai-chatbot`   | ddl     | round-trips                                           |
| `hatchet`             | ddl     | omissions: 181 unsupported, 5 dependent               |
| `temporal-visibility` | ddl     | omissions: 1 unsupported, 76 dependent                |
| `umami`               | ddl     | omissions: 5 unsupported                              |
| `harbor`              | ddl     | not run: does not load                                |

The acceptance holds: the three `pg_dump` entries that load are `omissions` with complete omissions, and none is `fails`. No `pg_dump` entry round-trips yet.

A `NOT NULL` constraint name that is not the default, which the model does not hold ([PGA-11-4](#pga-11-4--definitions-and-parts)), is reported as an omission (PGA-11-review-1): five in `umami`, kept through renames (for example `event_data_event_data_type_not_null`), and one in `hatchet` (`v1_sandbox_provider_id_not_null1`).

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-11-8 — Closure

Native results (PostgreSQL 18.7, through the CLI, `apps/demo/tests/postgresql.test.ts`), on a database with a commented `public` schema, two tables, an index, a view, a foreign key to `auth.users` in an unmanaged schema and a policy:

- `extract` without `--allow-omissions` exits with status 1, prints `Cannot extract …` with `unmanaged policy public.notes.notes_read`, and writes nothing.
- With the flag it writes `0-schemas`, `3-externals`, `6-tables/public/notes`, `6-tables/public/projects` and `8-views`, prints the omission on stderr and the success message for a driver without `adopt`.
- `format` returns each file's text.
- `generate` from the files, then `apply` to a new database holding only the external `auth` objects, succeeds.

No defect was found. The corpus report is up to date (`pnpm corpus:postgresql --check`).

## PGA-11 — Extract (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%). Extract on the [corpus](postgresql-corpus-report.md): ddl 6 round-trip and 3 extract with complete omissions; pg_dump 0 round-trip and 3 extract with complete omissions.

Acceptance: the `pg_dump` entries that load produce complete omissions and none fails ([PGA-11-7](#pga-11-7--corpus-extract-stage)); no `pg_dump` entry uses only supported forms. Six `ddl` entries round-trip. Through the CLI, extracted files rebuild a new database ([PGA-11-8](#pga-11-8--closure)).

Open items:

- An extracted schema cannot be applied to its source database: `adopt` is PGA-12.
- `compact`: PGA-13.
- Row-level security, policies and rules are `unmanaged` omissions: PGA-15 decides.
- Physical attributes (`fillfactor`, column statistics and storage, replica identity, tablespace, clustering) are reported and left out: no milestone.
- H3: `pg_get_*def` reads the latest catalog, and the self-check does not catch an expression changed concurrently ([PGA-11-6](#pga-11-6--extract-operation)): no milestone.
- `NOT NULL` constraint names that are not the default are reported and not kept: no milestone.
- Literals deparsed as `::bpchar` are refused ([PGA-11-4](#pga-11-4--definitions-and-parts)): no milestone.
- `pagila` and `supabase-postgres` are not checked: the server lacks their extensions.

Slice records: [PGA-11-1](#pga-11-1--extract-adr), [PGA-11-2](#pga-11-2--extract-contract-and-cli), [PGA-11-3](#pga-11-3--collecting-introspection), [PGA-11-4](#pga-11-4--definitions-and-parts), [PGA-11-5](#pga-11-5--external-references), [PGA-11-6](#pga-11-6--extract-operation), [PGA-11-7](#pga-11-7--corpus-extract-stage), [PGA-11-8](#pga-11-8--closure).

## PGA-12-1 — Adopt ADR

[ADR 0032](adr/0032-postgresql-adopt.md) decides how PGA-12 implements `adopt` for PostgreSQL. Its twelve native probes on PostgreSQL 18.7 are recorded in the ADR. Four hypotheses (H1–H4) are left to the slices that rely on them.

- Replay environment:
  - one transaction, always rolled back, on a replay database;
  - by default, a temporary database on the target's server, named after a hash of the target's name. It is created from `template0` with the target's locale and dropped with `FORCE`, and it needs `CREATEDB`;
  - `--replay-database <url>` supplies an empty database instead;
  - `compact` (PGA-13) has no target, so it requires that flag.
- Contract: `adopt` and `compact` gain an optional `ReplayOptions` (`externals`, `replayDatabase`). This is not breaking. The CLI passes the lock's externals for every N.
- Replay:
  - IDs, checksums and baselines are checked by core's `migrationRun`;
  - stand-ins are created for the declared externals;
  - steps run in the transaction without `CONCURRENTLY`, with the same catalog result;
  - the scope is derived as in apply, so `managedSchemas` is not needed;
  - a snapshot (model and fingerprint) is taken after each migration.
- Comparison, under the migration lock in a `READ COMMITTED` transaction:
  - existing history or progress tables are refused;
  - every unsupported object, invalid index, row-level security flag, policy and rule is listed at once;
  - externals are checked with `checkExternals`;
  - the fingerprint is compared exactly, then the model.
- Differences: driver-side lines `missing`, `unexpected` or `changed <kind> <name>: <attribute> <live> instead of <expected>`. Apply's drift message switches to them too.
- History: rows 1 to N−1 hold the replayed snapshots with the replay server's version; row N holds the live state. Everything is written in the comparison's transaction, and no progress table is created.
- The apply refusal points to `adopt`.
- Slices: PGA-12-2 core and CLI options, -3 object-level differences, -4 replay, -5 `adopt`, -6 closure through the CLI.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-13-1 — Compact ADR

[ADR 0033](adr/0033-postgresql-compact.md) decides how PGA-13 implements `compact` for PostgreSQL. It uses ADR 0032's replay on `--replay-database` unchanged. Its six native probes on PostgreSQL 18.7 are recorded in the ADR. Two hypotheses (H1, H2) are left to the slices.

- Baseline: in the replay transaction, `extractSchema` reads the tip. The baseline is the first migration from an empty schema to that model, as `generate` writes it, behind `-- uncutsql-down unavailable: Compacted baseline.`. Any omission fails compaction.
  - Extension versions are written only where the migrations pinned them.
  - Indexes are never built `CONCURRENTLY`.
  - Externals are not created.
- Data:
  - the script protocol refuses `INSERT`, `COPY` and `SELECT`, so migrations write no rows and the baseline writes none;
  - rows that a function called by DDL inserts are reproduced by the same statement and compared;
  - sequence positions, which `START` changes leave behind, are written as `RESTART WITH`;
  - a sequence advanced by `nextval` fails compaction.
- Restore check: the baseline is replayed in a second rolled-back transaction on the same replay database. Its model, fingerprint, row digests, sequence positions and materialized-view population must equal the tip's.
- History: no CLI or core change. A root baseline already applies through the driver as row N with migration N's checksum, and the next migration continues from it (P6).
- Breaking change: PostgreSQL `compact` works instead of "Driver does not support compaction", and requires `--replay-database`.
- Slices: PGA-13-2 rendering on a session, -3 the `compact` operation with the restore check, -4 closure through the CLI.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-12-2 — Replay options contract and CLI

[ADR 0032](adr/0032-postgresql-adopt.md) Decision 1, "Contract" and "CLI".

- Core exports `ReplayOptions` (`externals`, `replayDatabase`); `MigrationExecutor.adopt` and `compact` take it as an optional last parameter. Not breaking: no driver changed.
- `uncutsql adopt` and `uncutsql compact` accept `--replay-database <url>`. Both pass the lock's externals for every N. Absent values are omitted from the options.
- `libs/cli/tests/replay.test.ts` checks what a fake driver receives below and at the last migration, with and without the flag.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-12-3 — Object-level differences

[ADR 0032](adr/0032-postgresql-adopt.md) Decision 4. `describeDifferences` (`libs/postgresql-driver/src/differences.ts`) replaces the entry names in the drift message of `apply` and `down` ([breaking change](../libs/postgresql-driver/DEVELOPMENT.md#object-differences-adr-0032-decision-4)).

- **H2 confirmed on fixture pairs** (PostgreSQL 18.7): on the 20 migration cases of `libs/postgresql/tests/fixtures/migrations` and four pairs for comments, enum labels, a trigger and an extension, every model object that differs between the two databases has a line naming it (or one of its indexes). `operator-changes` differs in the fingerprint only. This samples the model; it is not a proof for every attribute, and the model check still runs.
- Beyond the ADR: an absent `functions` or `sequences` entry in an old history row, with no such object, has no object to name, so the message says `unrecorded catalog entry <entry>`. The server version sentence starts its own line.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-12-4-a — Replay environment and replay

[ADR 0032](adr/0032-postgresql-adopt.md) Decisions 1 and 2 without stand-ins (PGA-12-4-b). `withReplayDatabase` and `replay` (`libs/postgresql-driver/src/replay.ts`, [notes](../libs/postgresql-driver/DEVELOPMENT.md#replay-adr-0032-decisions-1-and-2)) are not exported yet.

- **Decision 8 tests 1 and 2** (`tests/replay.native.test.ts`, PostgreSQL 18.7): replayed snapshots equal apply's history rows on a four-migration prefix and on a root-baseline prefix; the temporary and supplied database cases pass. A temporary database copies an `icu` target's locale.
- **H1 not tested, a documented limit:** only PostgreSQL 18.7 is available, so equal fingerprints across 18 minor versions are unverified.
- The emptiness test of a supplied database follows `isNonempty`, so functions or sequences alone in `public` are not refused. Such leftovers enter the replayed snapshots.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-12-4-b — Stand-ins

[ADR 0032](adr/0032-postgresql-adopt.md) Decision 2, "Stand-ins first" ([notes and limits](../libs/postgresql-driver/DEVELOPMENT.md#replay-adr-0032-decisions-1-and-2)).

- **H3 confirmed on the tested forms** (`tests/replay.native.test.ts`, PostgreSQL 18.7): replayed snapshots over stand-ins equal apply's history rows over real objects with extra columns, defaults, rows and PL/pgSQL bodies. Forms: foreign keys to a primary key, a unique key and a composite key; views; column defaults, `CHECK`, an index expression, a function argument default, a `SETOF` function in a select list and a trigger calling external functions; external enum columns; `citext` columns, `pg_trgm` functions and `gin_trgm_ops` and `gist_trgm_ops` indexes, both extensions in schema `extensions`. Extension operators were not tested.
- Beyond the ADR: the stand-in of a `trigger` function is PL/pgSQL, and external extensions are ordered by their requirements.
- An undeclared relation, function, type or schema fails with the declaration hint.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-12-5 — Adopt

[ADR 0032](adr/0032-postgresql-adopt.md) Decisions 3, 5 and 6: `executor.adopt` of the PostgreSQL driver ([notes and breaking changes](../libs/postgresql-driver/DEVELOPMENT.md#adopt-adr-0032-decisions-3-5-and-6)).

- **Decision 8 tests 4 to 7 pass** (`tests/adopt.native.test.ts`, PostgreSQL 18.7): a plain database adopted at migration 2 of 3 gets the history rows apply writes, then applies and rolls back; the refusals, the difference lines (with `citext` 1.4 against 1.8) and an externals mismatch leave no history table.
- `libs/cli/README.md` still says PostgreSQL cannot adopt; PGA-12-6 updates it.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-12-6 — Closure

Native results (PostgreSQL 18.7, through the CLI, `apps/demo/tests/postgresql.test.ts`), on a database created by plain SQL with two tables holding rows, an index, a view, an enum and a foreign key to `auth.users`, with `managedSchemas` set to `public`:

- `extract` prints the adopt success message and declares `auth.users` as external; migration 1 is generated from the files.
- `adopt` of a copy without the index is refused with `Database differs from migration 1:` and `missing index public.notes_project_idx`, and creates no history table.
- `adopt <url> 1` prints `Initialized database history through migration 1.`; `apply` reports nothing pending.
- A column added to an extracted file gives migration 2, which applies and keeps the rows; `apply` then reports nothing pending.

No defect was found. **H4 not tested, a documented limit:** no managed service was probed, so the [CLI README](../libs/cli/README.md#postgresql) names `--replay-database` as the remedy where the role lacks `CREATEDB`.

No coverage change: corpus acceptance stays 1 of 15 (6.7%), not re-measured.

## PGA-12 — Adopt (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Acceptance: through the CLI, a database created outside UncutSQL is adopted and a new migration is applied to it ([PGA-12-6](#pga-12-6--closure)).

Open items:

- `compact`: PGA-13.
- H1: equal fingerprints across PostgreSQL 18 minor versions are unverified ([PGA-12-4-a](#pga-12-4-a--replay-environment-and-replay)): no milestone.
- H3: extension operators over stand-ins were not tested ([PGA-12-4-b](#pga-12-4-b--stand-ins)): no milestone.
- H4: whether managed services grant `CREATEDB` is unverified: no milestone.
- Concurrent DDL by other tools during adopt is not detected, as during apply: no milestone.
- Row-level security, policies and rules are refused: PGA-15 decides.

Slice records: [PGA-12-1](#pga-12-1--adopt-adr), [PGA-12-2](#pga-12-2--replay-options-contract-and-cli), [PGA-12-3](#pga-12-3--object-level-differences), [PGA-12-4-a](#pga-12-4-a--replay-environment-and-replay), [PGA-12-4-b](#pga-12-4-b--stand-ins), [PGA-12-5](#pga-12-5--adopt), [PGA-12-6](#pga-12-6--closure).

## PGA-13-2 — Baseline rendering

[ADR 0033](adr/0033-postgresql-compact.md) Decisions 1 and 2: `renderBaseline` and `readData` (`libs/postgresql-driver/src/compact.ts`, [notes](../libs/postgresql-driver/DEVELOPMENT.md#compact-adr-0033)), exported through `compact` by [PGA-13-3](#pga-13-3--compact-and-restore-check).

- **Decision 7 tests 1 and 2 pass** (`tests/compact.native.test.ts`, PostgreSQL 18.7): applied to a new database, the baseline of a P5-style prefix, with a renamed identity table, two pinned extensions and a concurrent index, gives the same model, fingerprint and data. An omitted rule and an advanced sequence fail with their lines.
- **H1 confirmed on that prefix:** inside the uncommitted replay transaction, `renderBaseline` returns the same text as on the committed database.
- A hand-written table rename that keeps the old `NOT NULL` constraint name of an identity column is an extract omission, so such a prefix cannot be compacted. The test prefix renames the constraint.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-13-3 — Compact and restore check

[ADR 0033](adr/0033-postgresql-compact.md) Decisions 3 to 5: the PostgreSQL driver exports `compact` ([notes](../libs/postgresql-driver/DEVELOPMENT.md#compact-adr-0033)).

- **Decision 7 tests 3 to 5 pass** (`tests/compact.native.test.ts`, `tests/compact.test.ts`, PostgreSQL 18.7): databases built from the migrations and from the baseline continue at 3 and 4 and roll back 4 to row 3, a second compaction replays the first baseline, externals replay over stand-ins, and the row of a materialized view's side effect is reproduced. A row holding `clock_timestamp()` fails the check.
- **H2 confirmed:** a prefix with a renamed table (its derived constraint names renamed, as generated migrations do), a renamed column, a dropped column, an enum value added before an existing one and a column type changed from `integer` to `bigint` restores without difference.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-13-4 — Closure

Native results (PostgreSQL 18.7, through the CLI, `apps/demo/tests/postgresql.test.ts`), on three generated migrations applied to database A, with an identity column, an added column, an index and a view:

- `compact 2 --yes --replay-database <url>` with an empty replay database writes `baseline-000002.sql` and the lock.
- `apply` creates database B from the baseline and migration 3, with history rows 2 and 3; `apply` on A reports nothing pending.
- `extract` of A and of B writes identical files.
- On B, `down` rolls back migration 3, then is refused with `Cannot roll back past compacted baseline 2.`

No defect was found. The [CLI README](../libs/cli/README.md#compact-old-migrations) no longer limits `compact` to SQLite. The corpus report is up to date (`pnpm corpus:postgresql --check`).

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-13 — Compact (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Acceptance: through the CLI, a database created from the baseline and one created from the original migrations extract to identical files ([PGA-13-4](#pga-13-4--closure)); native driver tests compare their model and fingerprint ([PGA-13-2](#pga-13-2--baseline-rendering), [PGA-13-3](#pga-13-3--compact-and-restore-check)).

Open items:

- A hand-written table rename that keeps the old `NOT NULL` constraint name of an identity column is an extract omission, so such a prefix cannot be compacted ([PGA-13-2](#pga-13-2--baseline-rendering)): no milestone.
- Migrations that advance a sequence with `nextval`, or whose rows the baseline cannot reproduce, cannot be compacted: no milestone.
- Row-level security, policies and rules are extract omissions, which fail compaction: PGA-15 decides.

Slice records: [PGA-13-1](#pga-13-1--compact-adr), [PGA-13-2](#pga-13-2--baseline-rendering), [PGA-13-3](#pga-13-3--compact-and-restore-check), [PGA-13-4](#pga-13-4--closure).

## PGA-14-1 — End-to-end adoption ADR

[ADR 0034](adr/0034-postgresql-end-to-end-adoption.md) chooses the application for PGA-14 and plans the demo and the CLI guide changes. Its eight native probes on PostgreSQL 18.7 are recorded in the ADR. Two hypotheses (H1, H2) are left to PGA-14-2.

Probe of the CLI sequence per candidate, on a database that also holds a Supabase-style `auth.users`, with `managedSchemas: ["public"]`. The sequence is extract, generate, `adopt <url> 1`, apply, a column referencing `auth.users`, generate, apply, codegen (Kysely and Effect SQL), and `compact 2`:

| Candidate           | Tables | Foreign keys | Indexes | Enums | Result                                                                    |
| ------------------- | ------ | ------------ | ------- | ----- | ------------------------------------------------------------------------- |
| atuin-server        | 5      | 0            | 4       | 1     | passes; codegen needs a `timestamp` mapping                               |
| dittofeed           | 31     | 45           | 32      | 16    | passes, codegen included with the `timestamp` and `json` mappings         |
| hoppscotch          | 23     | 22           | 24      | 4     | passes, codegen included with the `timestamp` and `json` mappings; chosen |
| nextjs-saas-starter | 5      | 6            | 0       | 0     | passes; codegen needs a `timestamp` mapping                               |
| temporal            | 37     | 0            | 5       | 0     | passes; codegen needs a `timestamp` mapping                               |
| vercel-ai-chatbot   | 7      | 8            | 0       | 0     | passes; codegen needs a `timestamp` mapping                               |

- Application: Hoppscotch (MIT). It has 22 Prisma migrations, the `pg_trgm` extension, a trigger function, 2 triggers and GIN indexes. Dittofeed is larger but has no extension, function or trigger.
- Database: the upstream files are copied into `apps/demo/examples/postgresql-adoption/upstream/` with their license and loaded as plain files. The demo does not depend on the corpus package.
- External schema: `auth.sql` creates a stand-in `auth.users` before loading. The first extract writes nothing for it. The demo's own change declares it as external and adds a `"authUserId"` foreign key to `public."User"`, appended after the last column.
- Assertions: extract with no omission, migration 1, adopt at 1, up to date, migration 2 applied with rows kept, extract equal to the committed schema, `codegen --check`, and compact onto a new database. The schema files, migrations, lock and generated code are committed and compared byte for byte.
- CLI guide: the audit lists the SQLite-only install example, the extract row, the roll-back example and the "With SQLite" opening of "Start from an existing database". A PostgreSQL walkthrough with external schemas goes at the end of that section.
- Findings: neither generator accepts a structured JSON type, so the demo maps `json` to `string`; a new PostgreSQL column must be appended, which no README states yet.
- Slices: PGA-14-2 the demo, its native and codegen tests and the demo README; PGA-14-3 the CLI guide, the corpus re-check and closure.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-14-2 — End-to-end adoption demo

Native results (PostgreSQL 18.7, through the CLI, `apps/demo/tests/postgresql-adoption.test.ts`), on the database built by `auth.sql` and Hoppscotch's 22 Prisma migrations, with `managedSchemas` set to `public`, in [`apps/demo/examples/postgresql-adoption`](../apps/demo/examples/postgresql-adoption):

- `extract` writes no `3-externals.uncut.sql`, nothing on stderr and no omission; stdout names `auth` as not extracted. Migration 1 matches the committed file.
- `adopt <url> 1` prints `Initialized database history through migration 1.`; `apply` reports the database up to date.
- Declaring `auth.users` and appending `"authUserId"` with its foreign key gives migration 2, which applies and keeps the row with a NULL column. History is `[1, 2]`.
- A second `extract` equals the committed `schema/`, and `codegen --check` passes on the committed `generated/`, which also compiles with `tsc --strict` without a database.
- `compact 2` writes a baseline that applies to a database holding only `auth`, and extracts to the same files.
- The `auth` relations and columns are unchanged.

**H1 confirmed on one machine** (macOS, embedded PostgreSQL): the schema files, migrations, lock and generated code are byte-identical across runs. Other platforms are checked only where CI runs the test. **H2 confirmed:** the native test takes about 10 seconds.

The configuration is strict JSON, so the note that the `json` mapping assumes a driver returning JSON as text is in the demo README. No defect was found and no dependency was added.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-14-3 — Closure

The [CLI guide](../libs/cli/README.md#start-from-an-existing-database) applies the [ADR 0034](adr/0034-postgresql-end-to-end-adoption.md) audit and adds a [PostgreSQL walkthrough](../libs/cli/README.md#walkthrough-adopt-a-postgresql-application) with `managedSchemas`, an external `auth.users` and code generation. As for earlier README-only CLI changes, no changeset is added.

The demo test of [PGA-14-2](#pga-14-2--end-to-end-adoption-demo) passes (PostgreSQL 18.7). The corpus report, regenerated with `pnpm corpus:postgresql --native`, is unchanged and passes `--check`.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-14 — End-to-end adoption (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%).

Acceptance: `pnpm check`, which CI runs, includes the native test that runs the CLI sequence and compact on Hoppscotch ([PGA-14-2](#pga-14-2--end-to-end-adoption-demo)); the [CLI guide](../libs/cli/README.md#walkthrough-adopt-a-postgresql-application) documents the workflow ([PGA-14-3](#pga-14-3--closure)).

Open items:

- H1: byte-identical outputs are confirmed on macOS only; other platforms are checked where CI runs the test. The committed outputs assume PostgreSQL 18.7 and `pg_trgm` 1.6: no milestone.
- F1: neither generator accepts a structured JSON type, so the demo and the guide map `json` to `string`: no milestone.
- Row-level security, policies and rules are extract omissions: PGA-15 decides.

Slice records: [PGA-14-1](#pga-14-1--end-to-end-adoption-adr), [PGA-14-2](#pga-14-2--end-to-end-adoption-demo), [PGA-14-3](#pga-14-3--closure).

## PGA-15-1 — Next coverage wave ADR

The corpus report, regenerated with `pnpm corpus:postgresql --native` (PostgreSQL 18.7), is unchanged and passes `--check`. [ADR 0035](adr/0035-postgresql-next-coverage-wave.md) ranks its blocking forms; no native probe was run, and six hypotheses (H1–H6) are left to the milestones.

- Migration-history statements (`ADD COLUMN`, `DROP …`, `DO`, row statements, …) stay out of schema files. Model diagnostics are traced to their root forms.
- No form choice can raise the unchanged rate: every rejected `ddl` entry has migration statements, `DO`, `INSERT` or storage parameters, and every `pg_dump` entry has `SET`. Later milestones also record the extract columns.
- Proposed wave, in order: built-in types `tsvector`, `regconfig`, `inet` and `bit` (3 schemas); table row types (3); partitioned tables (2); row-level security and policies (1); `OPERATOR(schema.op)` (1). No roadmap milestone is added.
- Row-level security and policies become managed objects in that wave. Rules stay unmanaged and refused. Roles and ownership stay out of scope; grants are deferred.
- Domains, range types, `EXCLUDE`, event triggers, aggregates, `CREATE OPERATOR`, `UNLOGGED`, polymorphic pseudo-types, `FILTER`, materialized-view indexes, `supabase_vault` and publications keep their rejections, with no milestone.

No coverage change: corpus acceptance stays 1 of 15 (6.7%).

## PGA-15 — Next coverage wave (milestone)

Corpus acceptance: ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%). Extract: ddl 6 round-trip and 3 with complete omissions; pg_dump 0 and 3.

Acceptance: [ADR 0035](adr/0035-postgresql-next-coverage-wave.md) records the next forms, ranked from the regenerated [corpus report](postgresql-corpus-report.md) ([PGA-15-1](#pga-15-1--next-coverage-wave-adr)).

Open items:

- The five proposed milestones of ADR 0035 Decision 2 are not in the roadmap yet: a maintainer adds them.
- Deferred forms (ADR 0035 Decision 5): domains and composite types, range types and `EXCLUDE`, event triggers, aggregates, `CREATE OPERATOR`, `UNLOGGED`, `anyarray` and `anyelement`, `FILTER`, materialized-view indexes, `supabase_vault`, publications, rules, grants, physical attributes and `::bpchar` without a length: no milestone.
- Environment forms (`SET`, `set_config`, `OWNER TO`, grants) keep every `pg_dump` entry rejected unchanged: no milestone.

Slice records: [PGA-15-1](#pga-15-1--next-coverage-wave-adr).
