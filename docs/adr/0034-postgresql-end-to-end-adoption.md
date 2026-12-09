# ADR 0034 — PostgreSQL end-to-end adoption demo: application, database setup, external schema, schema change, codegen, layout, CLI guide audit and slices

**Accepted (PGA-14-1, 2026-12-03).** This ADR decides how PGA-14 runs `extract`, `adopt`, a schema change, `generate`, `apply` and `codegen` through the CLI on a real open-source application, and how the demo and the CLI guide present it. Statements marked P*n* come from the native probes on PostgreSQL 18.7 recorded in [Native probes](#native-probes). Statements marked H*n* are hypotheses that the slice named with them confirms. F*n* are findings that need no fix in this milestone.

## Context

- **Roadmap.** PGA-14 chooses an application from the corpus, runs the whole CLI sequence on it, adds it to the demo and documents the workflow in `libs/cli/README.md`, including Supabase-style external schemas. Acceptance: the demo runs in CI against native PostgreSQL, and the guide covers each command without a SQLite-only note.
- **Candidates.** Corpus entries whose `extract.status` is `round-trips`: `atuin-server`, `dittofeed`, `hoppscotch`, `nextjs-saas-starter`, `temporal`, `vercel-ai-chatbot` (`apps/postgresql-corpus/corpus/manifest.json`). Each entry directory holds the upstream files and their `LICENSE`. The manifest records the source URL, revision and sha256 of each file.
- **Native tests.** `pnpm check` runs them on embedded PostgreSQL 18.7 through `nativeServer()` (`@uncutsql/postgresql/native-testing`). `UNCUTSQL_POSTGRES_URL` selects an external server and `UNCUTSQL_POSTGRES=off` skips them. `apps/demo/tests/postgresql.test.ts` already covers each command on small hand-written schemas: extract (`:514`), adopt (`:592`) and compact (`:681`).
- **Codegen demo.** `apps/demo/examples/codegen-postgresql` holds a schema, a configuration with `types.byKind` mappings, and committed `generated/` files. `apps/demo/tests/codegen-postgresql.test.ts` copies it to a temporary directory, symlinks the demo's `node_modules`, runs `codegen --check` and compiles the output with `tsc`. `.oxfmtrc.json` ignores its `generated/` directory.
- **Extract** refuses to write into an existing schema ("Refusing to overwrite existing schema at …", `libs/cli/src/extract.ts:98`).

## Decision 1 — The application: Hoppscotch

**Hoppscotch** (`hoppscotch` corpus entry, MIT, revision `f690151d3f262c97305f87ddf141c6c39699b21e`). It is an open-source API development platform. Its backend database is built by 22 Prisma migrations (125 statements). Extracted, it has 23 tables, 22 foreign keys, 24 indexes, 4 enums, the `pg_trgm` extension, a PL/pgSQL trigger function and 2 triggers (P2). Its indexes include GIN indexes with `gin_trgm_ops` and on `jsonb`.

- **Why it, over dittofeed.** Dittofeed is larger (31 tables, 45 foreign keys, 16 enums), and its whole sequence passes as well (P2). Hoppscotch also exercises extensions, functions, triggers and index methods with operator classes (PGA-05 to PGA-07), and has a long migration history. Neither has a sequence (identifiers are text). Only atuin-server has standalone or serial sequences, but it has no foreign keys.
- **Rejected candidates.** atuin-server: 5 tables and no foreign keys. nextjs-saas-starter and vercel-ai-chatbot: 5 and 7 tables, no index, 1 migration each. temporal: 37 tables but no foreign key and no enum.
- **Probe result.** The whole sequence passes on all six candidates (P2). No defect blocks a candidate, so no fix slice is added.

## Decision 2 — How the demo builds the existing database

- **Copied files.** The 22 `migration.sql` files are copied byte for byte from `apps/postgresql-corpus/corpus/hoppscotch/` into `apps/demo/examples/postgresql-adoption/upstream/migrations/<Prisma directory>/migration.sql`, with `LICENSE`. A short `upstream/README.md` states the source URL, the revision, the license and that the files are an unchanged copy of the corpus entry. The demo is an example that users read, so it holds what it runs.
- **No dependency on `@uncutsql/postgresql-corpus`.** `apps/demo` does not depend on the corpus package and does not read its directory. The corpus is a private harness whose files and revisions change with the coverage work. Its splitter handles psql meta-commands, and Hoppscotch has none.
- **Loading.** The test sends each file as one plain multi-statement query, in sorted directory order, as `psql -f` would. This gives the same database as the corpus splitter (P6). Prisma's `UPDATE` and `DELETE` statements run on empty tables.
- **Order.** `auth.sql` (Decision 3) runs before the upstream files.

## Decision 3 — The Supabase-style external schema

- **Stand-in.** `apps/demo/examples/postgresql-adoption/auth.sql` holds `CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);`. A comment in the file says that it stands in for the `auth.users` table of Supabase Auth, reduced to the columns the demo uses. It is a demo file, not under `upstream/`. Hoppscotch itself does not use Supabase, and its files are not edited.
- **Scope.** The configuration sets `managedSchemas: ["public"]`. `auth` is outside the scope and is never altered.
- **First extract.** `auth` exists but nothing references it. `extract` then writes no `3-externals.uncut.sql`, reports nothing and omits nothing (P4). The test asserts this: exit status 0, empty stderr, no externals file.
- **The change links the application to it.** The scenario says so: the deployment moves sign-in to Supabase Auth and links each Hoppscotch user to an auth account. The user declares the external table and adds a referencing column (Decision 4). After the change, `extract` writes the declaration itself (P4).

## Decision 4 — The schema change and what the test asserts

**Change.** Two edits to the extracted files, written in extract's canonical form so that a later `extract` gives the same files:

- a new `schema/3-externals.uncut.sql`: `DECLARE EXTERNAL TABLE auth.users (id UUID NOT NULL, PRIMARY KEY (id));`, in the multi-line layout extract writes;
- in `schema/6-tables/public/user.uncut.sql`, after the last column of `public."User"`: `"authUserId" UUID,` and `CONSTRAINT "User_authUserId_fkey" FOREIGN KEY ("authUserId") REFERENCES auth.users (id),`.

The column must be the last one: `generate` refuses a column declared before existing ones (P3). Migration 2 is `ALTER TABLE … ADD COLUMN` and `ADD CONSTRAINT … FOREIGN KEY … REFERENCES auth.users (id)` (P3).

**Native test**, in this order, on database A (`auth.sql`, then the upstream files):

1. `extract <A> schema`: status 0, empty stderr, no `3-externals.uncut.sql`. The files equal the committed `schema/`, except the two changed files: the user file equals the committed one without the two lines of the change, and the externals file is absent.
2. `generate schema`: `migrations/000001.sql` equals the committed one.
3. `adopt <A> 1`: "Initialized database history through migration 1.". History is `[1]`.
4. `apply <A>`: "Database is up to date.".
5. A row is inserted into `public."User"`. The committed versions of the two changed files are written. `generate schema`: `000002.sql` and `uncutsql.lock.json` equal the committed ones.
6. `apply <A>`: "Applied 000002.sql.", then "Database is up to date.". History is `[1, 2]`. The row is kept, with `"authUserId"` NULL (P8).
7. `extract <A> after`: equals the committed `schema/`, externals file included.
8. `codegen --check` in the test directory: status 0.
9. `compact 2 --yes --replay-database <R>` writes `baseline-000002.sql`. On database B (`auth.sql` only), `apply <B>` gives "Applied baseline-000002.sql.". `extract` of B equals the committed `schema/` (P7).

**Codegen.** The generated code is committed in `generated/` and checked with `codegen --check`. A second test needs no database: it copies the example, runs `codegen --check`, and compiles `generated/*.ts` with `tsc --strict`, as `codegen-postgresql.test.ts` does. It runs when native tests are off. The mapper uses the `types.byKind` mappings of the `codegen-postgresql` example (`boolean`, `date`, `decimal`, `timestamp`), plus `json: { "value": "string" }` (P5, F1). The configuration states that this mapping assumes a driver that returns JSON as text.

**Compact is included** (step 9). The roadmap does not require it, but it costs about 2 seconds (P7). It checks `compact` on a real schema with an extension, a function, triggers and GIN indexes, which PGA-13-4 did not cover. Nothing it writes is committed, and the demo README presents it as optional.

## Decision 5 — Demo layout

```text
apps/demo/examples/postgresql-adoption/
  upstream/LICENSE
  upstream/README.md                         source URL, revision, license
  upstream/migrations/<22 Prisma directories>/migration.sql
  auth.sql                                   Supabase-style stand-in (Decision 3)
  uncutsql.config.json
  schema/                                    extract's files after the change (Decision 4)
  migrations/000001.sql, 000002.sql, uncutsql.lock.json
  generated/database.ts, generated/models.ts
apps/demo/tests/postgresql-adoption.test.ts
```

- **Configuration:** `dialect` `@uncutsql/postgresql`, `driver` `@uncutsql/postgresql-driver`, `schema` `./schema`, `migrations` `./migrations`, `managedSchemas` `["public"]`, mapper `application` (`@uncutsql/typescript` with the Decision 4 mappings), and generators `db` (`@uncutsql/generator-kysely`) and `effect` (`@uncutsql/generator-effect`), both writing to `./generated`. The configuration names packages, which resolve because the tests copy the example and symlink the demo's `node_modules`, as `codegen-postgresql.test.ts` does.
- **Test file.** The new `apps/demo/tests/postgresql-adoption.test.ts` keeps `postgresql.test.ts` focused on single commands. It holds the native test (Decision 4, `skip: server.skip`) and the offline codegen test.
- **Formatting.** `.oxfmtrc.json` ignores the example's `generated/**` and `migrations/**`, as it does for the other generated demo outputs. Upstream `.sql` files are not formatted.
- **Updating the committed outputs.** When extract, the generator or a code generator changes its output, the test fails on the file comparison. The demo README says how to refresh the files: run the sequence in a scratch copy, then copy back `schema/`, `migrations/` and `generated/`.
- **Demo README section** "Adopt an existing PostgreSQL database (Hoppscotch)":
  - what the example is, where the upstream files come from, and what `auth.sql` stands for;
  - how to run it: `pnpm --filter @uncutsql/demo exec node --test tests/postgresql-adoption.test.ts`, on embedded PostgreSQL by default, or with `UNCUTSQL_POSTGRES_URL` set to a PostgreSQL 18.7 server;
  - the sequence as a user runs it in their own project:

    ```sh
    psql "$DATABASE_URL" -f auth.sql                       # stand-in for Supabase Auth
    for f in upstream/migrations/*/migration.sql; do psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f"; done
    uncutsql extract "$DATABASE_URL" schema
    uncutsql generate
    uncutsql adopt "$DATABASE_URL" 1
    # declare auth.users and add "authUserId" (the diff of Decision 4)
    uncutsql generate
    uncutsql apply "$DATABASE_URL"
    uncutsql codegen
    uncutsql compact 2 --yes --replay-database "$SCRATCH_URL"   # optional
    ```

  - the command that runs in place: `pnpm demo:cli --config examples/postgresql-adoption/uncutsql.config.json codegen --check`.

## Decision 6 — CLI guide audit (`libs/cli/README.md`)

| Line(s) | Content                                                                                                           | Change (PGA-14-3)                                                                                                                                          |
| ------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 27–30   | Install block with only `# SQLite`                                                                                | Add a `# PostgreSQL` line: `npm install --save-dev @uncutsql/cli @uncutsql/postgresql @uncutsql/postgresql-driver`. The prose for the other dialects stays |
| 53–60   | Configuration example with `@uncutsql/sqlite`                                                                     | No change: a generic example of the keys, and the [Managed schemas](../../libs/cli/README.md#managed-schemas) example right below is PostgreSQL            |
| 84–93   | `defineConfig` example with `@uncutsql/sqlite`                                                                    | No change, for the same reason                                                                                                                             |
| 119     | Error `managedSchemas is not supported by the sqlite dialect yet`                                                 | No change: it quotes a message                                                                                                                             |
| 153     | Commands row: extract "Write the schema of an existing database. SQLite and PostgreSQL."                          | "Write the schema of an existing database." The MySQL note (line 335) says which drivers lack it                                                           |
| 232–234 | Roll back example `uncutsql down app.sqlite`                                                                      | Add `uncutsql down postgresql://app@db.example.com/app`                                                                                                    |
| 247–254 | "With SQLite (for PostgreSQL, see [below](../../libs/cli/README.md#postgresql)):" and a SQLite-only command block | Drop the sentence. The block shows the three commands for both targets, a SQLite file and a `postgresql://` URI                                            |
| 277–281 | "run `uncutsql adopt app.sqlite N`. Adoption replays migrations 1 to N (in memory for SQLite)"                    | "run `uncutsql adopt <database> N`. Adoption replays migrations 1 to N (in memory for SQLite, in a replay database for PostgreSQL)"                        |
| 283–289 | `### PostgreSQL` repeats the three commands                                                                       | Keep the file layout, replay database and external schema text. Drop the repeated command block, which the section's block now holds                       |
| 357–378 | Generate code example with `@uncutsql/sqlite`                                                                     | No change to the example. The walkthrough shows the PostgreSQL `types.byKind` mappings                                                                     |

The other mentions (`<database>` targets at 165, transactions at 181, the libSQL and D1 note at 274, the MySQL note at 335, both compact examples at 340–341) already cover PostgreSQL and do not change.

**End-to-end walkthrough.** A new subsection, `### Walkthrough: adopt a PostgreSQL application`, goes at the end of "Start from an existing database", after `### PostgreSQL`. It covers:

- the configuration with `managedSchemas: ["public"]`;
- `extract` with an unreferenced `auth` schema, which writes nothing for it;
- `generate`, `adopt <url> 1` and `apply` ("Database is up to date.");
- referencing `auth.users`: the `DECLARE EXTERNAL TABLE` written by hand, the column appended after the last one (P3), then `generate` and `apply`, and that a later `extract` writes the declaration itself;
- `codegen` with the PostgreSQL `types.byKind` mappings, a foreign key to an external table adding no brand, and the JSON mapping (F1);
- a link to the demo example.

The "Contents" list gets no new entry, because the walkthrough is a subsection.

## Decision 7 — Slices

| Slice    | Owner            | Scope and files                                                                                                                                                                                                                                                                                                              | Tests and docs                                                                                                                                                              | Depends on |
| -------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| PGA-14-2 | `@uncutsql/demo` | Decisions 2 to 5: `apps/demo/examples/postgresql-adoption/` (upstream copy with `LICENSE` and `README.md`, `auth.sql`, configuration, committed `schema/`, `migrations/`, `generated/`), `apps/demo/tests/postgresql-adoption.test.ts` (native test with steps 1 to 9, offline codegen test), `.oxfmtrc.json` ignore entries | Both tests, H1 and H2. `apps/demo/README.md` section (Decision 5). Record in `docs/postgresql-adoption.md`; roadmap status under the first PGA-14 item, which is ticked     | —          |
| PGA-14-3 | Closure          | Decision 6: the `libs/cli/README.md` edits and the walkthrough. Corpus re-check with `pnpm corpus:postgresql --native`, then `--check`                                                                                                                                                                                       | The record and the milestone record with the corpus acceptance rate in `docs/postgresql-adoption.md`. Roadmap: second item ticked, status Done, `class P14` moved to `done` | PGA-14-2   |

## Native probes

PostgreSQL 18.7 was probed through the repository's embedded harness (`nativeServer()` in `libs/postgresql/tests/native/server.ts`), as superuser. Each candidate was loaded with `entryStatements` from `apps/postgresql-corpus/src/native.ts`, into a database where `auth.users (id uuid PRIMARY KEY, email text)` had been created first. The CLI (`libs/cli/src/index.ts`) was run as a subprocess in a temporary project with `managedSchemas: ["public"]`, the demo's `node_modules` symlinked, and Kysely and Effect SQL generators. The probe script is not part of the repository.

| #   | Probe              | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Version            | `server_version` 18.7                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| P2  | Candidate sequence | See [Candidates](#candidates). On every candidate: `extract` exit 0 with empty stderr; `generate` writes `000001.sql`; `adopt <url> 1` initializes the history; `apply` is up to date; the change (P3) generates and applies `000002.sql`; `apply` is up to date again; `compact 2` (P7) passes. Each CLI step took 0.4 to 1.2 s                                                                                                                                                                                                                                                        |
| P3  | Schema change      | A nullable `UUID REFERENCES auth.users (id)` column inserted as the first column: `generate` exits 1 with "PostgreSQL appends columns; declare owner_id after the last existing column of public.history". Appended after the last column: migration 2 is `ALTER TABLE public."User" ADD COLUMN owner_id UUID;` and `ALTER TABLE public."User" ADD CONSTRAINT "User_owner_id_fkey" FOREIGN KEY (owner_id) REFERENCES auth.users (id);` in one transaction                                                                                                                               |
| P4  | External schema    | Before the change, with `auth.users` present and unreferenced, `extract` writes no `3-externals.uncut.sql` and nothing on stderr. A hand-written `DECLARE EXTERNAL TABLE auth.users (id UUID NOT NULL PRIMARY KEY);` is accepted by `generate` and `apply`. After the change, `extract` writes `DECLARE EXTERNAL TABLE auth.users (id UUID NOT NULL, PRIMARY KEY (id));` in its multi-line layout, and writes the column and a named `CONSTRAINT "User_owner_id_fkey" FOREIGN KEY … REFERENCES auth.users (id)` line instead of the inline `REFERENCES`                                 |
| P5  | Codegen mappings   | Without `types.byKind`, `codegen` exits 1 on every candidate with `typescript-unsupported-domain` (`timestamp`). With the `codegen-postgresql` mappings, Hoppscotch and dittofeed fail on `json`. `json` as an external type: `kysely-required-opaque-insert` on required JSON columns. External type for `select`, `string` for `insert` and `update`: `effect-opaque-type`. `json: { "value": "string" }`: `codegen` and `codegen --check` exit 0, and `tsc --strict` compiles `database.ts` (313 lines) and `models.ts` (362 lines) for Hoppscotch. Dittofeed's output also compiles |
| P6  | Plain loading      | Hoppscotch loaded as 22 plain multi-statement queries, one per file in sorted order: the whole sequence of P2, P5, P7 and P8 gives the same results as with the corpus splitter                                                                                                                                                                                                                                                                                                                                                                                                         |
| P7  | Compact            | `compact 2 --yes --replay-database <R>`: "Compacted migrations 1 through 2." (about 1 s for Hoppscotch). A database holding only `auth.users`: "Applied baseline-000002.sql.". `extract` of it and of the adopted database write identical files, on all six candidates. Hoppscotch's baseline (332 lines) starts with `CREATE EXTENSION pg_trgm SCHEMA public VERSION '1.6'`                                                                                                                                                                                                           |
| P8  | Rows               | A `public."User"` row inserted after `adopt` is kept by migration 2, with the new column NULL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### Candidates

Counts come from the extracted files: `CREATE TABLE`, `REFERENCES` clauses, `CREATE [UNIQUE] INDEX`, enum types. The change was applied to the first table file in path order, and to `public."User"` for Hoppscotch.

| Candidate           | License    | Upstream                     | Tables | Foreign keys | Indexes | Enums | Other                                  | Sequence (P2) | Codegen                               |
| ------------------- | ---------- | ---------------------------- | ------ | ------------ | ------- | ----- | -------------------------------------- | ------------- | ------------------------------------- |
| atuin-server        | MIT        | 22 sqlx files, 35 statements | 5      | 0            | 4       | 1     | 2 sequences, 3 serial columns          | passes        | fails on `timestamp` only; not re-run |
| dittofeed           | MIT        | 11 Drizzle files, 193        | 31     | 45           | 32      | 16    | —                                      | passes        | passes with the P5 mappings           |
| hoppscotch          | MIT        | 22 Prisma files, 125         | 23     | 22           | 24      | 4     | `pg_trgm`, 1 function, 2 triggers, GIN | passes        | passes with the P5 mappings           |
| nextjs-saas-starter | MIT        | 1 Drizzle file, 11           | 5      | 6            | 0       | 0     | 5 serial columns                       | passes        | fails on `timestamp` only; not re-run |
| temporal            | MIT        | 1 file, 43                   | 37     | 0            | 5       | 0     | 1 serial or identity column            | passes        | fails on `timestamp` only; not re-run |
| vercel-ai-chatbot   | Apache-2.0 | 1 Drizzle file, 7            | 7      | 8            | 0       | 0     | —                                      | passes        | fails on `timestamp` only; not re-run |

### Hypotheses and findings

- **H1** (PGA-14-2): `extract`, `generate` and `codegen` write byte-identical files across runs and machines on PostgreSQL 18.7 with `pg_trgm` 1.6, so the committed `schema/`, `migrations/` and `generated/` can be compared byte for byte.
- **H2** (PGA-14-2): the native test, steps 1 to 9, takes under 20 seconds on embedded PostgreSQL. The probe took about 12 seconds for the Hoppscotch sequence.
- **F1:** neither generator accepts a structured JSON type. An external type is opaque, which Kysely refuses for a required insert and Effect SQL refuses without a runtime schema (P5). The demo maps `json` to `string`. This is a code generation limit, outside PGA-14.
- **F2:** a new column must come after the existing ones, and `generate` says so (P3). No README states it yet, so the walkthrough does (Decision 6).

## Rejected alternatives

- **Dittofeed.** It is larger, but it has no extension, function or trigger.
- **Atuin, nextjs-saas-starter, vercel-ai-chatbot, temporal.** They are too small, or have no foreign keys (Decision 1).
- **Reading the corpus directory, or depending on `@uncutsql/postgresql-corpus`.** The demo would change whenever the corpus does, and readers would have to look in a private harness to see what runs.
- **The corpus splitter for loading.** Hoppscotch has no psql meta-commands, and plain files load as `psql -f` does (P6).
- **Editing the upstream files to reference `auth.users`.** That would misrepresent Hoppscotch. The reference is the demo's own change.
- **Creating `auth.users` from the schema files.** `auth` is another tool's schema. It is declared as external, never created (roadmap invariant 3).
- **Generating code from the extracted schema before the change only.** The roadmap asks for codegen after the change, and the committed outputs show the new column.
- **Not committing the generated migrations.** The reader would not see what `adopt` records, and the test could not detect a change in the generated SQL.
- **A JSON external type in the demo.** Both generators refuse it (P5, F1).
- **Adding the walkthrough to `postgresql.test.ts`.** That file tests single commands on small schemas. A separate file keeps the scenario readable.

## Consequences

- The demo gains a PostgreSQL adoption example on Hoppscotch's real schema. Its upstream files are copied with their license, and a stand-in `auth.users` represents Supabase Auth. CI runs the whole CLI sequence on it against native PostgreSQL: extract with no omission, generate, adopt, a change that references the external table, apply with rows kept, codegen, and compact.
- The example commits extract's files after the change, both migrations, the lock and the generated code. Tests compare them byte for byte, so a change in an output requires refreshing the example.
- `apps/demo` does not depend on the corpus package.
- The CLI guide loses its SQLite-only wording and gains a PostgreSQL walkthrough with external schemas.
- No product code changes. No coverage change.
- **Limits:**
  - JSON columns are typed as `string` in the demo's generated code (F1);
  - the committed outputs assume PostgreSQL 18.7 and `pg_trgm` 1.6 (H1).
