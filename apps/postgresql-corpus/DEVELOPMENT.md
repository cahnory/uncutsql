# PostgreSQL corpus harness

`@uncutsql/postgresql-corpus` is a private workspace package for PGA-01 of the [PostgreSQL adoption roadmap](../../ROADMAP.postgresql-adoption.md). It parses real PostgreSQL schemas with `@uncutsql/postgresql`, models them, and records every rejected form with its count in a ranked report: [docs/postgresql-corpus-report.md](../../docs/postgresql-corpus-report.md).

## Commands

- `pnpm corpus:postgresql` (root) or `pnpm --filter @uncutsql/postgresql-corpus report` writes the report.
- `pnpm corpus:postgresql --check` exits with status 1 when the committed report differs from the regenerated one.
- `--corpus <dir>` and `--output <file>` override the corpus directory and report path (used by tests).
- `pnpm --filter @uncutsql/postgresql-corpus check:test` runs the tests, which include the `--check` comparison against the committed report. Regenerate and commit the report whenever the corpus, the harness or the dialect changes what it accepts.

## Layout

- `corpus/manifest.json`: `{ "entries": [...] }`, one entry per schema.
- `corpus/<id>/`: the entry's files and its upstream license text.
- `src/split.ts`: statement splitter. `src/classify.ts`: form keys. `src/manifest.ts`: manifest validation and sha256 checks. `src/analyze.ts`: per-entry analysis. `src/render.ts`: the pure Markdown renderer. `src/report.ts`: the CLI.
- `tests/fixtures/`: self-written fixtures for the tests; they are not corpus entries.

## Manifest fields

Each entry is validated at load; an error names the entry (or its index when the id is missing). Unknown fields are rejected.

| Field             | Meaning                                                                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`              | Entry directory name: lowercase letters, digits, `.`, `_`, `-`. Unique.                                                                                         |
| `kind`            | `ddl` (hand-written or ORM-generated DDL users would write in schema files) or `pg_dump` (schema-only `pg_dump` output that `extract` must handle unrewritten). |
| `origin`          | `application`, `prisma`, `rails`, `django`, `drizzle`, `typeorm` or `other`.                                                                                    |
| `source`          | Upstream URL.                                                                                                                                                   |
| `revision`        | Upstream commit or tag.                                                                                                                                         |
| `license`         | SPDX id, from the permissive list below.                                                                                                                        |
| `licenseFile`     | Path of the upstream license text inside the entry directory.                                                                                                   |
| `postgresVersion` | PostgreSQL version the schema targets, or `unspecified`.                                                                                                        |
| `files`           | Ordered `{ path, sha256 }` list, relative to the entry directory. The harness concatenates them in order and verifies each sha256 (lowercase hex).              |
| `native`          | Optional string: native PostgreSQL load status, shown in the report (`not checked` when absent). Filled by a later task.                                        |
| `notes`           | Optional string.                                                                                                                                                |

## License policy

- Permissive licenses only: MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, PostgreSQL, CC0-1.0, Unlicense. The manifest validation rejects any other `license`.
- Files are byte-identical to upstream at the recorded revision; the sha256 in the manifest pins them.
- The upstream license text is kept in the entry directory (`licenseFile`).

## Analysis

1. Each file is split into statements on top-level `;`. The splitter skips `--` comments, nested `/* */` comments, single-quoted strings (doubled quotes and `E''` backslash escapes), double-quoted identifiers and dollar-quoted bodies (`$$…$$`, `$tag$…$tag$`). A line starting with `\` between statements is a psql meta-command pseudo-statement. Each statement keeps its file (`<id>/<path>`), line and column.
2. Each statement is parsed alone with `dialect.parse`. A rejected statement gets a form key (below) and its location.
3. `dialect.toDatabaseSchema` runs on the statements that parsed, in order. Each failure is recorded as `model: <diagnostic code>`, or `model: <error tag>` without diagnostics, or `model: defect`.
4. An entry is accepted unchanged only when the whole concatenated document parses with `dialect.parse` and `toDatabaseSchema` succeeds on it. Environment forms and meta-commands therefore block acceptance.

## Form keys

- When the parse error message contains `(<what> is not supported)` (the dialect's `unsupported` messages), the key is `<what>` with whitespace collapsed and a leading `a`, `an` or `the` removed, for example `three-part name`.
- Otherwise the leading keywords decide: `CREATE <kind>` (modifiers such as `OR REPLACE`, `UNIQUE`, `TEMP`, `CONSTRAINT` are dropped), `CREATE TYPE … AS ENUM|RANGE|(composite)`, `ALTER TABLE … ADD CONSTRAINT|ADD COLUMN|ADD <constraint keyword>`, `ALTER TABLE … ALTER COLUMN … <next two keywords>`, `ALTER TABLE … <first two keywords>`, `ALTER SEQUENCE … OWNED BY`, `ALTER <kind>`, `DROP <kind>`, `COMMENT ON`, `SELECT`.
- Environment forms (category `environment`): `SET`, `RESET`, `SELECT pg_catalog.set_config`, `ALTER <kind> … OWNER TO`, `ALTER DEFAULT PRIVILEGES`, `GRANT`, `REVOKE` and `psql meta-command`. They take precedence over unsupported-clause names and are listed in their own report table, never dropped.
- Anything else is `other: <first two keywords>`.

## Report

`renderReport` is pure and deterministic: entries sorted by id, forms ranked by schemas blocked, then occurrences, then name (code-unit order). It has no timestamps or absolute paths, and its tables are aligned as oxfmt formats Markdown, so the file passes `pnpm check:format` unchanged. Sections: summary per kind with the accepted share, ranked blocking forms for `ddl`, `pg_dump` and overall, environment forms, and a per-schema table with the manifest `native` value.
