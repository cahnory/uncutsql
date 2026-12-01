# PostgreSQL adoption records

Detailed records for the [PostgreSQL adoption roadmap](../ROADMAP.postgresql-adoption.md).

## PGA-01-1 — Corpus harness

The harness lives in [apps/postgresql-corpus](../apps/postgresql-corpus/DEVELOPMENT.md) (method, manifest fields, license policy, form keys). `pnpm corpus:postgresql` writes [the corpus report](postgresql-corpus-report.md); `--check` fails when it is stale, and the package tests run that check.

- Corpus: empty (`corpus/manifest.json` has no entries). Acceptance rate: n/a until entries are added.
- Native PostgreSQL loading: added by [PGA-01-2](#pga-01-2--native-validity-check).

## PGA-01-2 — Native validity check

`pnpm corpus:postgresql --native` loads each entry into a fresh database on the pinned PostgreSQL 18.7 server (or `UNCUTSQL_POSTGRES_URL`) and records `valid`, `invalid` or `unverified` in the manifest `native` field; see [native mode](../apps/postgresql-corpus/DEVELOPMENT.md#native-mode). `pnpm check` reads only the recorded field.

- Native probe results: none yet (the corpus is empty).
