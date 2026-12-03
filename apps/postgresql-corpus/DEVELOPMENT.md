# PostgreSQL corpus harness

`@uncutsql/postgresql-corpus` is a private workspace package for PGA-01 of the [PostgreSQL adoption roadmap](../../docs/roadmaps/postgresql-adoption.md). It parses real PostgreSQL schemas with `@uncutsql/postgresql`, models them, and records every rejected form with its count in a ranked report: [docs/postgresql-corpus-report.md](../../docs/postgresql-corpus-report.md).

## Commands

- `pnpm corpus:postgresql` (root) or `pnpm --filter @uncutsql/postgresql-corpus report` writes the report.
- `pnpm corpus:postgresql --check` exits with status 1 when the committed report differs from the regenerated one.
- `pnpm corpus:postgresql --native` loads every entry into native PostgreSQL, extracts those that load, records the results in the manifest `native` and `extract` fields, then writes the report. See [Native mode](#native-mode). It cannot be combined with `--check`.
- `--corpus <dir>` and `--output <file>` override the corpus directory and report path (used by tests).
- `pnpm --filter @uncutsql/postgresql-corpus check:test` runs the tests, which include the `--check` comparison against the committed report. Regenerate and commit the report whenever the corpus, the harness or the dialect changes what it accepts.

## Layout

- `corpus/manifest.json`: `{ "entries": [...] }`, one entry per schema.
- `corpus/<id>/`: the entry's files and its upstream license text.
- `src/split.ts`: statement splitter. `src/classify.ts`: form keys. `src/manifest.ts`: manifest validation and sha256 checks. `src/analyze.ts`: per-entry analysis. `src/render.ts`: the pure Markdown renderer. `src/native.ts`: native loading, role and extension scanning. `src/extract-stage.ts`: the extract stage. `src/report.ts`: the CLI.
- `tests/fixtures/`: self-written fixtures for the tests; they are not corpus entries.

## Manifest fields

Each entry is validated at load; an error names the entry (or its index when the id is missing). Unknown fields are rejected.

| Field             | Meaning                                                                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`              | Entry directory name: lowercase letters, digits, `.`, `_`, `-`. Unique.                                                                                                                            |
| `kind`            | `ddl` (hand-written or ORM-generated DDL users would write in schema files) or `pg_dump` (schema-only `pg_dump` output that `extract` must handle unrewritten).                                    |
| `origin`          | `application`, `prisma`, `rails`, `django`, `drizzle`, `typeorm` or `other`.                                                                                                                       |
| `source`          | Upstream URL.                                                                                                                                                                                      |
| `revision`        | Upstream commit or tag.                                                                                                                                                                            |
| `license`         | SPDX id, from the permissive list below.                                                                                                                                                           |
| `licenseFile`     | Path of the upstream license text inside the entry directory.                                                                                                                                      |
| `postgresVersion` | PostgreSQL version the schema targets, or `unspecified`.                                                                                                                                           |
| `files`           | Ordered `{ path, sha256 }` list, relative to the entry directory. The harness concatenates them in order and verifies each sha256 (lowercase hex).                                                 |
| `native`          | Optional `{ status, server, detail? }` written by `--native` (see [Native mode](#native-mode)); shown in the report, `not checked` when absent.                                                    |
| `managedSchemas`  | Optional schema names, distinct and including `public`: the scope of the [extract stage](#extract-stage). Absent: every user namespace. `supabase-postgres` leaves `auth` and `storage` unmanaged. |
| `extract`         | Optional `{ status, server, detail? }` written by `--native` for `valid` entries and removed for others; `not checked` in the report when absent.                                                  |
| `notes`           | Optional string.                                                                                                                                                                                   |

## Corpus sources

`ddl` entries (PGA-01-3), each copied byte-for-byte from upstream at the commit in its `revision`. Migration histories are one entry, in application order (lexical file order, which is the order of each tool; Drizzle's matches `meta/_journal.json`).

| Origin                   | Entries                                                                |
| ------------------------ | ---------------------------------------------------------------------- |
| Hand-written application | `atuin-server`, `harbor`, `hatchet`, `temporal`, `temporal-visibility` |
| Prisma                   | `hoppscotch`, `umami`                                                  |
| Drizzle                  | `dittofeed`, `nextjs-saas-starter`, `vercel-ai-chatbot`                |

`pg_dump` entries (PGA-01-4), each one schema-only dump file copied byte-for-byte at the commit in its `revision`. `postgresVersion` is read from the `Dumped from database version` line; Rails strips the dump header, so Rails entries are `unspecified`.

| Origin | Entries                                                                       |
| ------ | ----------------------------------------------------------------------------- |
| Rails  | `danbooru`, `feedbin` (`db/structure.sql`)                                    |
| Other  | `graphile-starter` (graphile-migrate), `pagila`, `supabase-postgres` (dbmate) |

Composition: 15 entries, 10 `ddl` (5 application, 2 Prisma, 3 Drizzle) and 5 `pg_dump` (2 Rails, 3 other).

Gaps and excluded sources:

- `pg_dump` from Django, Prisma, Drizzle or TypeORM projects: no entry; these tools do not commit dumps. A dump is independent of the ORM that created the schema, so the `pg_dump` kind is covered by origin `other`.
- `gitlabhq/gitlabhq` `db/structure.sql` (MIT, Rails) was not added: about 3 MB, larger than the rest of the corpus together.
- Django and TypeORM: no entry. Django migrations are Python operations and TypeORM migrations are TypeScript with SQL in string literals; no permissively licensed project was found that commits their SQL text as files.
- Sources not used: `supabase/auth` (Go template placeholders such as `{{ index .Options "Namespace" }}` in the SQL), `graphile/worker` (psql-style `:GRAPHILE_WORKER_SCHEMA` variables), `supabase/storage` (`DO` blocks create cluster-wide roles during a native load), `langfuse/langfuse` (mixed license), `prisma/prisma-examples` (sample applications, not real schemas).

## License policy

- Permissive licenses only: MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, PostgreSQL, CC0-1.0, Unlicense. The manifest validation rejects any other `license`.
- Files are byte-identical to upstream at the recorded revision; the sha256 in the manifest pins them.
- The upstream license text is kept in the entry directory (`licenseFile`).

## Analysis

1. Each file is split into statements on top-level `;`. The splitter skips `--` comments, nested `/* */` comments, single-quoted strings (doubled quotes and `E''` backslash escapes), double-quoted identifiers and dollar-quoted bodies (`$$…$$`, `$tag$…$tag$`). A line starting with `\` between statements is a psql meta-command pseudo-statement. Each statement keeps its file (`<id>/<path>`), line and column.
2. Each statement is parsed alone with `dialect.parse`. A rejected statement gets a form key (below) and its location.
3. `dialect.toDatabaseSchema` runs on the statements that parsed, in order. Each failure is recorded as `model: <diagnostic code>`, or `model: <error tag>` without diagnostics, or `model: defect`.
4. An entry is accepted unchanged only when the whole concatenated document parses with `dialect.parse` and `toDatabaseSchema` succeeds on it. Environment forms and meta-commands therefore block acceptance.

## Native mode

`--native` checks that each entry is valid PostgreSQL, independently of what the dialect accepts. Only this mode loads `pg` and the server helpers of `@uncutsql/postgresql/native-testing`; the report and `--check` read the recorded `native` field and never need a server.

Server, from the environment (as for the `@uncutsql/postgresql` native tests):

- unset: an embedded PostgreSQL 18.7 cluster (`embedded-postgres`) on a Unix socket in a temporary directory, removed afterward;
- `UNCUTSQL_POSTGRES_URL=postgres://…`: an external server; the user needs `CREATEDB` and `CREATEROLE`;
- `UNCUTSQL_POSTGRES=off`: the command exits with status 1 and the reason.

Per entry:

1. Every `CREATE EXTENSION` name is looked up in `pg_available_extensions`. A missing one stops the entry before any statement runs.
2. Roles named by `OWNER TO`, `GRANT … TO`, `REVOKE … FROM`, `GRANTED BY`, `ALTER DEFAULT PRIVILEGES FOR ROLE` and the granted roles of a role-membership `GRANT`/`REVOKE` are created `NOLOGIN` when they do not exist (`PUBLIC`, `CURRENT_USER`, `CURRENT_ROLE`, `SESSION_USER` excluded).
3. A database is created from `template0` (UTF-8, `C` locale), and the splitter's statements run one at a time in file order. psql meta-commands are skipped and counted.
4. The database and the roles created in step 2 are dropped.

| `status`     | Meaning                                                                                       | `detail`                                                              |
| ------------ | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `valid`      | Every statement ran.                                                                          | Statements executed and meta-commands skipped.                        |
| `invalid`    | A statement failed; the load stopped there.                                                   | `<id>/<file>:<line>:<column>: <server message>` of the first failure. |
| `unverified` | An extension used by `CREATE EXTENSION` is not available on the server; nothing was executed. | The missing extensions.                                               |

`server` is the server's `server_version` (for example `18.7`). The writer keeps the manifest's field order and two-space JSON (oxfmt-stable); a new `native` or `extract` field goes last in its entry.

Tests: `tests/native-scan.test.ts` covers role and extension scanning, status mapping and the manifest writer without a server. `tests/extract-stage.test.ts` covers extract status mapping, completeness and the two manifest fields. `tests/native.test.ts` loads and extracts the `tests/fixtures/native/` fixtures on the server and is skipped with its reason under `UNCUTSQL_POSTGRES=off`.

## Extract stage

[ADR 0031 Decision 9](../../docs/adr/0031-postgresql-extract.md#decision-9--invariant-7-on-the-corpus). `--native` runs it for every `valid` entry, in the database where the entry was just loaded. The scope is the entry's `managedSchemas`, or every user namespace. Steps, in order; the first failing one stops the stage:

1. `extract`: the driver's `extract` on that scope.
2. `round trip`: the concatenated parts parse and model; without omissions, their canonical model equals `inspectDatabase` of the database.
3. `fixed point`: formatting each part changes nothing.
4. `completeness`: every catalog relation, function, type, constraint, index, trigger, policy and rule of the scope is in the model or named by an omission, directly or through the table, view or domain that owns it. The corpus reads the catalog with its own query; overloads of a function are compared by count.
5. `replay`, only without omissions: the first migration generated from the parts is applied to a second fresh database, and the `catalogFingerprint` of both is equal. That database is empty, so an entry whose `managedSchemas` makes the parts declare external objects fails here.

| `status`      | Meaning                    | `detail`                                                                                        |
| ------------- | -------------------------- | ----------------------------------------------------------------------------------------------- |
| `round-trips` | Every step holds.          | None.                                                                                           |
| `omissions`   | Steps 1 to 4 hold.         | Counts per category, then `: ` and the first three omission lines. The report shows the counts. |
| `fails`       | A step failed or differed. | The step and its first difference, shortened to 400 characters.                                 |

The PGA-11 acceptance counts `pg_dump` entries only: none may be `fails`. `ddl` entries are recorded.

## Form keys

- When the parse error message contains `(<what> is not supported)` or `(<what> are not supported)` (the dialect's `unsupported` messages), the key is `<what>` with whitespace collapsed and a leading `a`, `an` or `the` removed, for example `three-part name` or `schema-qualified names`. The generic `(other statements are not supported)` gives no key; the leading keywords decide.
- Otherwise the leading keywords decide: `CREATE <kind>` (modifiers such as `OR REPLACE`, `UNIQUE`, `TEMP`, `CONSTRAINT` are dropped), `CREATE TYPE … AS ENUM|RANGE|(composite)`, `ALTER TABLE … ADD CONSTRAINT|ADD COLUMN|ADD <constraint keyword>`, `ALTER TABLE … ALTER COLUMN … TYPE|SET DATA TYPE|SET NOT NULL|DROP NOT NULL|<next two keywords>`, `ALTER TABLE … <first two keywords>`, `ALTER SEQUENCE … OWNED BY`, `ALTER <kind>`, `DROP <kind>`, `COMMENT ON`, `SELECT`, and the first keyword alone for `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `WITH`, `DO`, `BEGIN`, `COMMIT`, `END` and `ROLLBACK` (so table, CTE and type names never enter a key).
- Environment forms (category `environment`): `SET`, `RESET`, `SELECT pg_catalog.set_config`, `ALTER <kind> … OWNER TO`, `ALTER DEFAULT PRIVILEGES`, `GRANT`, `REVOKE` and `psql meta-command`. They take precedence over unsupported-clause names and are listed in their own report table, never dropped.
- Anything else is `other: <first two keywords>`.

## Report

`renderReport` is pure and deterministic: entries sorted by id, forms ranked by schemas blocked, then occurrences, then name (code-unit order). It has no timestamps or absolute paths, and its tables are aligned as oxfmt formats Markdown, so the file passes `pnpm check:format` unchanged. Sections: summary per kind with the accepted share, ranked blocking forms for `ddl`, `pg_dump` and overall, environment forms, and a per-schema table with the manifest `native` and `extract` values. The summary counts `round-trips` and `omissions` per kind.

[ADR 0019](../../docs/adr/0019-postgresql-adoption-priorities.md) turns the report into the milestone order and fixes how milestones record their acceptance rate.

## Corpus acceptance history

One row per milestone that changes what the dialect accepts, and per corpus composition change ([ADR 0019 Decision 4](../../docs/adr/0019-postgresql-adoption-priorities.md#decision-4--recording-the-corpus-acceptance-rate)).

| Milestone | Entries (ddl + pg_dump) | ddl            | pg_dump      | Overall       |
| --------- | ----------------------- | -------------- | ------------ | ------------- |
| PGA-01    | 15 (10 + 5)             | 1 of 10, 10.0% | 0 of 5, 0.0% | 1 of 15, 6.7% |
| PGA-08    | 15 (10 + 5)             | 1 of 10, 10.0% | 0 of 5, 0.0% | 1 of 15, 6.7% |
| PGA-03-1  | 15 (10 + 5)             | 1 of 10, 10.0% | 0 of 5, 0.0% | 1 of 15, 6.7% |
| PGA-07    | 15 (10 + 5)             | 1 of 10, 10.0% | 0 of 5, 0.0% | 1 of 15, 6.7% |
