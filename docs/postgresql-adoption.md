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
