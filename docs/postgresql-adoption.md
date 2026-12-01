# PostgreSQL adoption records

Detailed records for the [PostgreSQL adoption roadmap](../ROADMAP.postgresql-adoption.md).

## PGA-01-1 — Corpus harness

The harness lives in [apps/postgresql-corpus](../apps/postgresql-corpus/DEVELOPMENT.md) (method, manifest fields, license policy, form keys). `pnpm corpus:postgresql` writes [the corpus report](postgresql-corpus-report.md); `--check` fails when it is stale, and the package tests run that check.

- Corpus: empty (`corpus/manifest.json` has no entries). Acceptance rate: n/a until entries are added.
- Native PostgreSQL loading: added by [PGA-01-2](#pga-01-2--native-validity-check).

## PGA-01-2 — Native validity check

`pnpm corpus:postgresql --native` loads each entry into a fresh database on the pinned PostgreSQL 18.7 server (or `UNCUTSQL_POSTGRES_URL`) and records `valid`, `invalid` or `unverified` in the manifest `native` field; see [native mode](../apps/postgresql-corpus/DEVELOPMENT.md#native-mode). `pnpm check` reads only the recorded field.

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

[ADR 0018](adr-0018-postgresql-adoption-priorities.md) orders PGA-02 to PGA-10 by the report's blocking forms (PGA-08, 03, 06, 02, 05, 07, 04, 09, 10), names PGA-08's first forms (index access methods, then operator classes), accepts out-of-line constraints, `SET DEFAULT` and `OWNED BY` declarations in schema files (PGA-03), and fixes how milestones record acceptance.

- Corpus acceptance (baseline): ddl 1 of 10 (10.0%), pg_dump 0 of 5 (0.0%), overall 1 of 15 (6.7%). History: [corpus acceptance history](../apps/postgresql-corpus/DEVELOPMENT.md#corpus-acceptance-history).

## PGA-08-1 — Index and materialized view model ADR

[ADR 0019](adr-0019-postgresql-index-methods-and-materialized-views.md) adds optional namespaced `options` maps to `DatabaseIndex` and `DatabaseView`, with no lock version change. Other dialects refuse unknown keys by name. In the model, `USING btree` and default operator classes are normalized away. The other five built-in methods (`postgresql:method`) and `INCLUDE` (`postgresql:include`) become index options, and built-in operator classes stay in the term. A materialized view is a view with `postgresql:materialized`. It has no model value for `WITH [NO] DATA`, and indexes on it are out.

- Slices: PGA-08-2, -3, -4, -7, -9 and -10 (files listed in Decision 7). Later planning must add two MySQL/MariaDB second-consumer slices (`mysql:using`, view characteristics) before PGA-08 closes. Indexes on materialized views are an optional third.
- No coverage change: corpus acceptance stays at the PGA-01 baseline.

## PGA-08-2 — Core index field

`DatabaseIndex` gains the optional `options` map of ADR 0019 Decision 2. `decodeDatabaseSchema` validates it with `properties()`, `IndexChanged` compares `options ?? {}`, and `validateDatabase` and the lock `formatVersion` (2) are unchanged. A SQLite model JSON written before the field decodes and diffs unchanged (`libs/core/tests/diff.test.ts`).

- Refusals: SQLite `indexesFromDatabaseSchema`, MySQL/MariaDB and DuckDB `indexSyntax`, and PostgreSQL `indexSyntax` (every key, until PGA-08-3) refuse a non-empty map with `Index <name> of <table> has option <key>, which <dialect> cannot write`. `fromDatabaseSchema`, `planMigration` and PostgreSQL's canonical form all reach these writers; each dialect's `tests/index-options.test.ts` covers both paths. The round-trip checks of MySQL, DuckDB and PostgreSQL `fromDatabaseSchema` treat `options: {}` as absent.
- No coverage change: PostgreSQL parsing is unchanged, so corpus acceptance stays at the PGA-01 baseline.

## PGA-08-3 — Index access methods

`CREATE INDEX … USING method` parses for the six built-in methods. A non-btree method is the `postgresql:method` index option. `USING btree` and no `USING` give the same model, and the driver introspects `pg_am.amname` the same way. Other methods (`hnsw`, quoted `"GIN"`) fail with `(index access method <name> is not supported)`. See [ADR 0019](adr-0019-postgresql-index-methods-and-materialized-views.md) and the [maintainer note](../libs/postgresql/DEVELOPMENT.md).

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

  This corrects ADR 0019's hypothesis: `spgist`, not only `hash`, is single-column. An explicit `ASC` is refused too (`brin (a ASC)`), so the `UnsupportedIndexMethodOption` diagnostic reads the written ordering, not the model.

Corpus (`pnpm corpus:postgresql`):

- `USING method` before: rank 1, 10 schemas, 605 occurrences. After: gone. The 557 `btree`, 74 `gin` and 3 `gist` uses parse.
- Newly exposed forms (overall table): `operator class` (5 schemas, 46), `regconfig` (1, 21, `to_tsvector('…'::regconfig, …)` in gin terms), `index access method hnsw` (1, 1), `ANY, ALL and SOME` (1, 3), `bit` (1, 1), and `CREATE INDEX` (1, 2: `WITH (fastupdate=off)` and a `::bpchar` cast, which the classifier keys by keyword). `INCLUDE` grows to 2 schemas and 4 occurrences, `operator ->` to 2 and 3. `model: UndeclaredTable` grows from 5 schemas (252) to 9 (366), because pg_dump indexes now parse and then reference tables that earlier rejected statements left undeclared.
- Acceptance: unchanged at 1 of 15 (ddl 1 of 10, pg_dump 0 of 5). Every schema that used `USING` is still blocked by other forms.
