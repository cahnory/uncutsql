# ADR 0008 — Shared components and the per-dialect conformance suite

**Accepted (DIA-08-1, 2026-11-30).** This ADR records which components SQLite and PostgreSQL share, and the design of the reusable per-dialect conformance suite. The [multi-dialect roadmap](roadmaps/dialects.md#dia-08--shared-components-and-conformance-suite) tracks implementation status. The decisions are based on the source at `9ba0e37` and on the extraction candidates named by ADRs [0002](adr-0002-multi-dialect-grammar-composition.md), [0003](adr-0003-postgresql-schema-subset.md), [0004](adr-0004-postgresql-migrations-and-driver.md) and [0005](adr-0005-postgresql-semantic-resolution.md). The native part of the suite follows the contracts of [ADR 0007](adr-0007-engine-version-capability-contracts.md). Paths are relative to the repository root.

The acceptance rule is the roadmap's: both dialects pass the shared suite, and nothing extracted has only one consumer. The outcome:

- Two helpers are identical and move to existing foundations: the precedence memo goes to `@uncutsql/codec`, and the migration-run validation of both drivers goes to `@uncutsql/core`.
- The conformance harness becomes a new private package, `@uncutsql/conformance`.
- Every other candidate differs in behavior and stays in its package.

## Context

- **Candidates.** ADR 0003 names delimited-token scanning, the precedence memo, frozen-set construction and the conformance helpers (`docs/adr-0003-postgresql-schema-subset.md:235`). It also names the native harness (`:365`), SQLite + PostgreSQL coexistence, which no single package can test (`:375`), and the comparison of the two conformance files (`:378`). ADR 0004 adds the history-table protocol and checkpoint/prefix validation, the envelope check, the drop-guard scratch table, `-- WARNING:` rendering, the view dependency closure, and the native harness and catalog snapshot (`docs/adr-0004-postgresql-migrations-and-driver.md:467-473`, harness reuse at `:372`). ADR 0005 adds the usable-default and write-policy tables (`docs/adr-0005-postgresql-semantic-resolution.md:248`). ADR 0002 makes its conformance checks the future reusable suite (`docs/adr-0002-multi-dialect-grammar-composition.md:95,102`).
- **Two conformance files.** `libs/sqlite/tests/conformance.test.ts` and `libs/postgresql/tests/conformance.test.ts` were written separately (ADR 0003 Decision 7). Each has its own enumeration, coverage, round-trip, JSON and snapshot helpers. The model chain is in SQLite's `tests/database.test.ts:53-58` (no `decodeDatabaseSchema`, no diff) and in PostgreSQL's conformance file (`:540-553`, with diff and plan).
- **Native execution today.**
  - SQLite tests use in-process `node:sqlite` databases (`libs/sqlite/tests/sqlite.test.ts:36-37`). Driver tests use temporary files (`libs/sqlite-driver/tests/executor.test.ts:42-48`) and generate migrations with their own helper (`:29-41`).
  - PostgreSQL tests use `libs/postgresql/tests/native/server.ts`. It is exported to the driver and demo tests as `@uncutsql/postgresql/native-testing` (`libs/postgresql/package.json`, ADR 0004 line 366-372).
  - The PostgreSQL native lowering oracle runs scripts through `pg` directly (`libs/postgresql/tests/native/migrations.ts:37-45`), not through the executor.
- **Boundaries.** `scripts/check-codegen-boundaries.ts:8-17` lists the allowed project dependencies of each `libs/*` package and checks manifests and every `src/` and `tests/` import. `sqlite-driver` and `codec` are not listed today, so their imports are unchecked. Dialect tests may not import a driver: the `sqlite` and `postgresql` entries allow only `codec` and `core`, and drivers depend on their dialect. So native migrations through an executor can only run in a driver's tests.

## Decision 1 — Candidate table

"Identical" means the same algorithm and output, up to the names of local variables. A shared component needs two consumers, SQLite and PostgreSQL, in the slice that extracts it.

| Candidate                                    | SQLite                                                                                                                                                                            | PostgreSQL                                                                                                                                                                         | Identical?                                                                                                                                                                                                                                   | Decision                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Precedence memo                              | `libs/sqlite/src/codecs/expression/operators.ts:53-66`; used at `binary-expression.ts:14`, `expression-rule.ts:99`                                                                | `libs/postgresql/src/codecs/expression/precedence.ts:74-87`; used at `expression-family.ts:86`                                                                                     | Yes (parameter name only)                                                                                                                                                                                                                    | **Extract** to `@uncutsql/codec` (Decision 2)                                                                                                   |
| Checkpoint and prefix validation of a run    | `libs/sqlite-driver/src/index.ts:245-274` (IDs, baseline, checksums), `:299-318` (history tip), `:329-332` (next file)                                                            | `libs/postgresql-driver/src/index.ts:208-235`, `:274-290`, `:304-307`                                                                                                              | Yes                                                                                                                                                                                                                                          | **Extract** to `@uncutsql/core` (Decision 2)                                                                                                    |
| Conformance helpers                          | `libs/sqlite/tests/conformance.test.ts:139-153` (`TextRule`, guards), `:181-218` (`rulesOf`), `:221-236` (fixture types, `coverage`), `:243-277` (harness), `:114-125` (snapshot) | `libs/postgresql/tests/conformance.test.ts:52-57`, `:96-100`, `:108-132`, `:135-150`, `:153-189`, `:76-91`                                                                         | Partly: fixture types, `coverage`, the `statements.<kind>.codec` enumeration and the round-trip and JSON assertions are identical. Enumeration differs: SQLite skips classifier functions, recurses into `lexical` and wraps without trivia. | **Extract** as the suite (Decision 3). The differences become explicit options with both values used.                                           |
| Delimited-token scanning                     | `libs/sqlite/src/lexer/quoted.ts:6-47`: a `quoted(open, close, doubles)` codec. It accepts `""`, and its encoder refuses NUL and undoubled closers.                               | `libs/postgresql/src/lexer/identifier.ts:22-51`: `"…"` only, empty is a committed error, no encoder check. `strings.ts:56-77`: a scanner returning `{ end, value }`                | No                                                                                                                                                                                                                                           | **Keep**                                                                                                                                        |
| Frozen-set construction                      | `libs/sqlite/src/lexer/lexicon.ts:13-23,25-31,40-44`: folds to upper case before building the set; two categories                                                                 | `libs/postgresql/src/lexer/lexicon.ts:21-39,50-56`: folds to lower case inside `frozenSet`; four categories                                                                        | No. Only the 6-line mutation guard matches.                                                                                                                                                                                                  | **Keep**. The common residue is not a combinator, so ADR 0002 Decision 4 keeps it out of codec, and a package for 6 lines would be speculative. |
| History-table protocol                       | `libs/sqlite-driver/src/index.ts:25-27,86-175,199-214`: `main."__uncutsql_migrations"`, six columns, `BEGIN IMMEDIATE` (`:295`)                                                   | `libs/postgresql-driver/src/history.ts:21-32,181-274`: own schema, catalog and server-version columns, advisory lock (`index.ts:51`)                                               | No                                                                                                                                                                                                                                           | **Keep**. Storage, columns and locking are engine behavior (invariant 8).                                                                       |
| Envelope check of `script.ts`                | `libs/sqlite-driver/src/script.ts:20-110`: SQLite authorizer, `PRAGMA foreign_keys` outside the envelope                                                                          | `libs/postgresql-driver/src/script.ts:236-247`: token scanner, exactly `BEGIN`/`COMMIT`, allowlist                                                                                 | No                                                                                                                                                                                                                                           | **Keep**. ADR 0007 Decision 4 makes each format a dialect-family convention.                                                                    |
| Drop-guard scratch table                     | `libs/sqlite/src/migration.ts:451-456,481-496`: one `temp` table per guard, named `CHECK`, `INSERT OR ROLLBACK`, `BEGIN IMMEDIATE` (`:540-542`)                                   | `libs/postgresql/src/migration/lower.ts:1225-1244`, `encode.ts:144-156,164-167,180-190`: `LOCK TABLE`, one `ON COMMIT DROP` table with a `reason` column shared by a run of guards | No                                                                                                                                                                                                                                           | **Keep**                                                                                                                                        |
| `-- WARNING:` rendering                      | `libs/sqlite/src/migration.ts:536-538`: `replace(/[\r\n]/g, " ")`                                                                                                                 | `libs/postgresql/src/migration/encode.ts:191-193`: `replace(/[\r\n]+/g, " ")`                                                                                                      | No. A CRLF becomes two spaces in SQLite and one in PostgreSQL, and that changes checksummed output.                                                                                                                                          | **Keep**. One line each, and unifying would change one dialect's scripts.                                                                       |
| View dependency closure                      | `libs/sqlite/src/plan-declarations.ts:8-50`, `views.ts:89-91`: drops and recreates every view of an affected schema                                                               | `libs/postgresql/src/migration/lower.ts:1102-1136` (dependency order, `ViewCycle`), `:1159-1175` (reader closure)                                                                  | No                                                                                                                                                                                                                                           | **Keep**                                                                                                                                        |
| Native harness                               | In-process `node:sqlite`: `libs/sqlite/tests/sqlite.test.ts:36-37`, temporary files in `libs/sqlite-driver/tests/executor.test.ts:42-48`                                          | Embedded or external server: `libs/postgresql/tests/native/server.ts:29-49,198-241`                                                                                                | No                                                                                                                                                                                                                                           | **Keep** per dialect. Both implement the suite's `NativeTargets` interface (Decision 3).                                                        |
| Catalog snapshot                             | `PRAGMA` comparison in `libs/sqlite/tests/sqlite.test.ts:42-68`; driver inspection in `libs/sqlite-driver/src/index.ts:38-84`                                                     | Test snapshot in `libs/postgresql/tests/native/catalog.ts:10-88`; driver fingerprint in `libs/postgresql-driver/src/catalog.ts:18-138`, which adds coverage and excludes history   | No. The two PostgreSQL copies are not a SQLite/PostgreSQL pair, and a dialect test cannot import the driver.                                                                                                                                 | **Keep**                                                                                                                                        |
| Usable default and write policies (ADR 0005) | `libs/sqlite/src/semantic-columns.ts:65-89,106-140`: storage-class match, `ON CONFLICT REPLACE`, rowid writes (`:142`)                                                            | `libs/postgresql/src/semantic/columns.ts:215-234,249-278`: closed function list, `NULL::type`, identity and generated writes, another conditional message                          | No                                                                                                                                                                                                                                           | **Keep**                                                                                                                                        |

## Decision 2 — Extracted helpers

**Precedence memo → `@uncutsql/codec`.**

- Export `memoizeByPrecedence<A>(build: (precedence: number) => Codec<A>): (precedence: number) => Codec<A>` from `libs/codec/src/memo.ts` through `libs/codec/src/index.ts`. The body is the existing one.
- Its doc comment keeps the rule both copies state: the memo belongs to the caller, so every assembly owns its codecs (invariant 5).
- It is a combinator over codec factories, which ADR 0002 Decision 4 allows in codec. Both dialects already depend on codec, so no edge is added.
- Neither dialect exports the helper publicly, so there is no breaking change.

**Migration-run validation → `@uncutsql/core`.** Core already defines the contract these checks enforce: `MigrationSource`, `MigrationCheckpoint`, and "files start immediately after it (at it for rollback)" (`libs/core/src/executor.ts:5-16,41-42`). The checks are dialect-neutral: IDs, checksums and positions, never SQL. Add to `libs/core/src/executor.ts`:

```ts
/** The positions a run of migration files covers. */
export interface MigrationRun {
  /** A root baseline: the first file, when it carries `baselineCheckpoint`. */
  readonly baseline?: MigrationSource;
  readonly direction: "up" | "down";
  readonly lastId: number;
  /** The ID before the first file. */
  readonly offset: number;
}
/** The run, or `undefined` when IDs, baseline, checkpoint, SQL or checksums are invalid. */
export const migrationRun: (
  direction: "up" | "down",
  migrations: readonly MigrationSource[],
  checkpoint: MigrationCheckpoint | undefined,
  sha256: (sql: string) => string,
) => MigrationRun | undefined;
/** Whether the history tip read under the write transaction is a matching prefix of the run. */
export const continuesRun: (
  run: MigrationRun,
  migrations: readonly MigrationSource[],
  checkpoint: MigrationCheckpoint | undefined,
  tip: MigrationCheckpoint,
) => boolean;
/** The file to execute after the tip, or `undefined` when the run is complete. */
export const nextMigration: (
  run: MigrationRun,
  migrations: readonly MigrationSource[],
  tipId: number,
) => MigrationSource | undefined;
```

- **Checksums.** Each driver passes its own SHA-256 function, so core keeps its no-Node-import rule.
- **What stays in each driver.** The error types, the messages ("Invalid migration IDs, SQL or checksums", "Database checkpoint is not a matching prefix of the supplied migrations"), the reserved-name checks and everything that touches the database.
- **Compatibility.** These are additions to core's public API, so nothing breaks.
- **Third consumer.** The DIA-12 driver (ADR 0007 Decision 5) is a scheduled consumer.

## Decision 3 — The conformance suite

**Location and dependencies.**

- New package `libs/conformance`, named `@uncutsql/conformance`, with `"private": true`, no build and no `publishConfig`. It exports `"."` → `./src/index.ts`.
- Dependencies: `@uncutsql/codec`, `@uncutsql/core` and `effect`. It uses `node:test` and `node:assert/strict`.
- It never imports a dialect, a driver, `pg`, `embedded-postgres` or `node:sqlite`, and it never names a dialect (invariants 1, 7 and 8).
- Its own `tests/` exercise the harness on a synthetic assembly built from codec combinators.

**Who calls it.**

| Check                                                                  | Caller                                                                                                                             | Why there                                                                              |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Grammar: every rule has fixtures, round trip, JSON restoration of ASTs | `libs/sqlite/tests/conformance.test.ts`, `libs/postgresql/tests/conformance.test.ts`                                               | They need package-internal word lists for the isolation snapshot.                      |
| Model: JSON restoration of the model, empty diff, no procedures        | the same files                                                                                                                     | Needs only the `Dialect` record and `fromDatabaseSchema`.                              |
| Native migrations through the executor                                 | `libs/sqlite-driver/tests/conformance.test.ts`; `libs/postgresql-driver/tests/native.test.ts`, which keeps one cluster per process | Dialects do not import drivers (invariant 8).                                          |
| SQLite + PostgreSQL coexistence                                        | `apps/demo/tests/coexistence.test.ts`                                                                                              | The demo already depends on both dialects and both drivers (`apps/demo/package.json`). |

**Dialect corpus export.** Each dialect adds a development export `"./conformance": "./tests/conformance/corpus.ts"`, as `./native-testing` does (ADR 0004 line 366). It is not listed in `publishConfig.exports`, and `files` stays `dist`. The module exports the dialect's `schemas: readonly SchemaFixture[]`: the valid schema files the model, native and coexistence checks share.

- PostgreSQL: `tests/fixtures/schema/valid/*.sql`, the current corpus.
- SQLite: a new `tests/fixtures/schema/valid/` with at least five schemas in `main`, covering tables, indexes, views and triggers, plus `apps/demo/examples/*.sql`, which its conformance file reads today (`libs/sqlite/tests/conformance.test.ts:53`).

**API.**

```ts
export interface RuleFixture {
  readonly accepted: readonly string[];
  readonly rejected: readonly string[];
}
export type RuleCorpus = Readonly<Record<string, RuleFixture>>;
export interface SchemaFixture {
  readonly file: string;
  readonly text: string;
}

/** How an assembly's fields are read. Both values of every option have a consumer. */
export interface Enumeration {
  /** Trivia around each wrapped rule: PostgreSQL passes its `trivia`, SQLite none. */
  readonly trivia?: Codec<void>;
  /** Frozen data fields that are not rules: `["lexicon"]` for both. */
  readonly data: readonly string[];
  /** Frozen records enumerated recursively, skipping factory functions: SQLite's `["lexical"]`. */
  readonly nested?: readonly string[];
}
export const rulesOf: (assembly: object, enumeration: Enumeration) => ReadonlyMap<string, TextRule>;
export const coverage: (
  assembly: object,
  corpus: RuleCorpus,
  enumeration: Enumeration,
) => { readonly missing: readonly string[]; readonly unknown: readonly string[] };
export const grammarConformance: (
  name: string,
  assembly: object,
  corpus: RuleCorpus,
  enumeration: Enumeration,
) => void;

/** Taken at module load, before other instances are built; asserted after. */
export const captureIsolation: (snapshot: {
  readonly corpus: () => ReadonlyMap<string, string>;
  readonly sharedState: () => unknown;
}) => { readonly assertUnchanged: () => void };
export const assertIndependent: (
  instances: Readonly<Record<string, object>>,
  fields: readonly string[],
) => void;

export interface DialectUnderTest<Ast> {
  readonly dialect: Dialect<Ast, unknown, Error>;
  readonly fromDatabaseSchema: (model: DatabaseSchema) => Effect.Effect<Ast, Error>;
  readonly schemas: readonly SchemaFixture[];
}
export const modelConformance: <Ast>(name: string, subject: DialectUnderTest<Ast>) => void;

/** How the native checks reach a fresh, empty target of the executor. */
export interface NativeTargets {
  /** `false`, or the reason every native check is skipped. */
  readonly skip: string | false;
  readonly withTarget: <A>(body: (target: string) => Promise<A>) => Promise<A>;
}
export const migrationConformance: <Ast>(
  name: string,
  subject: DialectUnderTest<Ast> & {
    readonly executor: MigrationExecutor;
    readonly targets: NativeTargets;
  },
) => void;
export const coexistence: (subjects: Readonly<Record<string, DialectUnderTest<unknown>>>) => void;
```

Exact type parameters (error and requirement channels) are fixed by the slice that writes them. The members are the ones above.

**Checks.** Each function registers `node:test` tests.

1. **Round trip** (`grammarConformance`).
   - `rulesOf` enumerates every codec field, every codec of a frozen record field, and `statements.<kind>.codec`. It recurses into `nested` records and skips factory functions there and classifier functions at the top level. It uses a document field as is, and asserts every `data` field and every record frozen.
   - Any other field fails the enumeration. This is the union of `libs/sqlite/tests/conformance.test.ts:181-218` and `libs/postgresql/tests/conformance.test.ts:108-132`.
   - One test checks coverage: no missing or unknown rule, and each fixture has an accepted and a rejected input. Per rule, one test checks `decode → encode → decode` equality, formatting stability and rejection.
2. **JSON restoration.**
   - AST: per rule, `JSON.parse(JSON.stringify(ast))` encodes to the same text (`grammarConformance`, a second test per rule, as SQLite does today).
   - Model (`modelConformance`): for every schema fixture, `dialect.parse → dialect.format → dialect.parse` is stable. Then `toDatabaseSchema → JSON → decodeDatabaseSchema → fromDatabaseSchema → toDatabaseSchema` returns an equal model.
3. **Empty diff after restoration** (`modelConformance`). `diffDatabases(model, restored).changes` is empty, and `planDatabaseMigration` of it has no procedures. This is PostgreSQL's chain (`:540-553`), now applied to SQLite too.
4. **Native migrations** (`migrationConformance`, ADR 0007).
   - A non-native test first asserts `executor.dialect === dialect.name` (ADR 0007 Decision 5, item 4).
   - Then each schema fixture gets one native test, on a fresh target from `targets.withTarget`. The baseline is `dialect.emptyDatabaseSchema ?? { tables: [] }`.
     - **Up.** The empty baseline → fixture migration is built as the CLI builds it: `diffDatabases`, `planDatabaseMigration`, `dialect.lowerMigration`, `dialect.encodeMigration`. It becomes `MigrationSource` 1. Its `sql` is the script preceded by the CLI's `-- uncutsql-up` line, so every run exercises the comment requirement of ADR 0007 Decision 4. It is applied with `executor.apply`, whose `verifySchema` fails on a non-empty diff. Then `executor.checkpoint` returns `{ id: 1, sha256 }`.
     - **Teardown.** The fixture → empty migration is built with every pending decision answered `drop` (`prepareMigrationDecisions`, `resolveMigrationDecisions`). It is applied after checkpoint 1, and the live model diffs empty against the baseline.
     - **Re-apply.** Applying both files again executes nothing: `appliedIds` is empty and `lastAppliedId` is 2.
     - **Rollback.** Optional operations are capabilities by presence (ADR 0007 Context). When `executor.rollback` exists, rolling back migration 2 restores the fixture's model. Otherwise the step is registered as a test skipped with the reason "executor has no rollback", never omitted.
5. **Coexistence** (`coexistence`, called from the demo).
   - The demo imports SQLite statically and snapshots `format(parse(x))` and the model JSON of SQLite's schemas. It then imports PostgreSQL dynamically and snapshots PostgreSQL's.
   - It interleaves parse, format, `toDatabaseSchema` and `fromDatabaseSchema` across both dialects, in both orders, and each output stays byte-identical to its snapshot.
   - It also builds `sqliteGrammar()` and `postgresqlGrammar()` instances and checks them with `assertIndependent`.
   - This closes ADR 0003 line 375. Each dialect's own conformance file keeps its in-package isolation test, through `captureIsolation` and `assertIndependent`.

**Native configuration.**

- **SQLite.** `targets` creates a temporary directory per check and returns a file path; the executor refuses `:memory:` (`libs/sqlite-driver/src/index.ts:229-243`). `skip` is always `false`.
- **PostgreSQL.** The driver's `native.test.ts` derives `targets` from its existing `nativeServer()`. `skip` is `server.skip`, and `withTarget` runs `server.withDatabase` and passes `cluster.url(client.database)`. So the rules of ADR 0003 Decision 6 and ADR 0004 line 372 still hold, through `resolveServerConfig` and `serverUnavailable`:
  - `UNCUTSQL_POSTGRES_URL` selects an external server.
  - `UNCUTSQL_POSTGRES=off` registers every native check as skipped with the reason `offReason`. The reporter counts it (`scripts/test-reporter.ts:21-24`).
  - Any other value, a malformed URL or an embedded server that cannot start fails the run.
  - The version test stays first in that file.
- **The suite's guard.** `migrationConformance` fails at registration when `skip` is an empty string. It never decides to skip by itself, so a native check cannot be skipped silently.

**Boundary script** (`scripts/check-codegen-boundaries.ts`):

```ts
const boundaries = {
  cli: ["codec", "core"],
  conformance: ["codec", "core"], // new
  core: [],
  "generator-effect": ["core", "typescript"],
  "generator-kysely": ["core", "typescript", "kysely"],
  postgresql: ["codec", "conformance", "core"], // + conformance (tests only)
  "postgresql-driver": ["conformance", "core", "postgresql"], // + conformance (tests only)
  sqlite: ["codec", "conformance", "core"], // + conformance (tests only)
  "sqlite-driver": ["conformance", "core", "sqlite"], // new entry: was unchecked
  typescript: ["core"],
} as const;
```

- **Test-only edges.** A second check reports any `src/` import of `@uncutsql/conformance`, and any `dependencies` or `peerDependencies` entry for it. The edge is allowed only as a `devDependency` and from `tests/`.
- **Driver-free suite.** The driver-import ban that guards PostgreSQL's `src/` (`:89-98`) is extended to every source of `conformance`, with `node:sqlite` added to the pattern.
- **Coexistence edge.** `apps/demo` gains the devDependency `@uncutsql/conformance`. Apps are outside the script, as today.

## Decision 4 — What stays per dialect

- **Lexical layer.** Quoting, folding and lexicons differ in rules, not only in data (Decision 1). ADR 0002 line 228 already assigns a separate lexical layer to a dialect with other quoting rules.
- **Migration lowering and its rendering.** Guards, warnings, envelopes and view closures stay where invariant 7 puts them. Two engines lowering the same procedure differently is the expected outcome. A shared encoder would be a modified copy with flags.
- **Executor internals.** History storage, locking, script checking, inspection and the catalog fingerprint all touch the engine (invariant 8). Only the engine-free run validation is shared (Decision 2).
- **Semantic resolution.** The usable-default and write-policy tables encode different engine rules. ADR 0005 Consequences already expected no sharing.
- **Native harnesses.** A server for PostgreSQL and files for SQLite. The suite only fixes the `NativeTargets` interface they implement. `@uncutsql/postgresql/native-testing` stays where ADR 0004 put it: moving it would give the conformance package a `pg` dependency, against its driver-free rule.
- **Dialect-specific tests.** These stay in their files, beside the suite calls:
  - SQLite: the mini-dialect matrix, the `bareArray` fixtures, the ARRAY recursion tests and the public-entry-point test (`libs/sqlite/tests/conformance.test.ts:538-1044`);
  - PostgreSQL: rejected and out-of-scope fixtures, and namespaced views (`libs/postgresql/tests/conformance.test.ts:523-565`);
  - PostgreSQL's native lowering oracle: goldens, pair cases and guard checks (`libs/postgresql/tests/native/migrations.ts`). It tests lowering details that the suite's executor-level check does not.

## Decision 5 — Implementation slices

Each slice fits one session and ends with `pnpm check` green. It updates the DIA-08 status in `docs/roadmaps/dialects.md`, and adds its subsection to a "DIA-08: shared components and conformance suite" section of `docs/dialects-poc.md`. A slice that changes `libs/codec` or dialect sources records the type-check instantiation count there, measured as in the DIA-03 sections. Every extraction replaces both copies in the slice that introduces it.

1. **DIA-08-2 — Precedence memo and migration-run validation.**
   - Files: `libs/codec/src/memo.ts` and `index.ts`; the two memo copies are deleted and their four call sites import from codec. `libs/core/src/executor.ts` and `index.ts` gain the Decision 2 functions; `runMigrations` in both drivers calls them.
   - Tests: `libs/codec/tests` (one build per precedence; separate memos are distinct). `libs/core/tests` (a baseline after a checkpoint, down without its checkpoint, a gap in IDs, empty or NUL SQL, a checksum mismatch, a tip behind the checkpoint, next-file selection up and down). The existing driver tests pass unchanged, natively for PostgreSQL.
   - Docs: `libs/codec/README.md` and `libs/core/README.md` (new exports).
2. **DIA-08-3 — Conformance package and grammar checks.**
   - Files: `libs/conformance/` (manifest, tsconfig, README, `src/` with the enumeration, coverage, `grammarConformance`, `captureIsolation`, `assertIndependent`, and `tests/` on a synthetic assembly). `scripts/check-codegen-boundaries.ts` gets the `conformance`, `sqlite` and `postgresql` entries and the test-only check. Both dialect manifests get the devDependency, and `pnpm-lock.yaml` is updated.
   - Both conformance files replace their helpers with suite calls and keep their corpora and dialect-specific tests.
   - Tests: the suite's self-tests, mirroring both current harness self-tests: a missing rule, an unknown rule, an unfrozen record, a non-rule field, a nested factory skipped. Both dialects pass with the same corpora. The per-rule test count may change for PostgreSQL (two tests per rule); the rule set must not.
   - Docs: `libs/conformance/README.md` (API and how a dialect adopts it).
3. **DIA-08-4 — Model checks and corpus exports.**
   - Files: `modelConformance` in the suite. Both dialects get `tests/conformance/corpus.ts` and their `./conformance` development export. SQLite gets `tests/fixtures/schema/valid/` (Decision 3). Both conformance files call `modelConformance`.
   - PostgreSQL's model-chain test (`:540-553`) is replaced by the suite call. SQLite's `database.test.ts:53-58` stays, as a unit test of its options.
   - Tests: suite self-tests (a dialect whose `fromDatabaseSchema` drops a column fails). Both dialects pass.
   - Docs: the Testing sections of `libs/sqlite/README.md` and `libs/postgresql/README.md` (the `./conformance` export is unpublished).
4. **DIA-08-5 — Native migrations through the executors.**
   - Files: `migrationConformance` and `NativeTargets` in the suite. `scripts/check-codegen-boundaries.ts` gets the `sqlite-driver` entry and the `postgresql-driver` edge. Both driver manifests get the devDependency.
   - Callers: `libs/sqlite-driver/tests/conformance.test.ts`, and `libs/postgresql-driver/tests/native.test.ts`, after its version test.
   - Tests: suite self-tests with a fake executor (a wrong `dialect` string fails, a missing `rollback` gives a skipped test with its reason, an empty `skip` string fails). The SQLite run, and the PostgreSQL run against the embedded server. One run with `UNCUTSQL_POSTGRES=off` must show the native checks skipped with `offReason`.
   - Docs: `libs/sqlite-driver/README.md` and `libs/postgresql-driver/README.md` (the conformance run and its environment variables).
5. **DIA-08-6 — Coexistence and closure.**
   - Files: `coexistence` in the suite, `apps/demo/tests/coexistence.test.ts` and its devDependency.
   - Tests: the coexistence test of Decision 3 item 5.
   - Docs: `docs/architecture.md`, a paragraph under "Workspace boundaries" on the conformance package and its test-only edges. `docs/roadmaps/dialects.md` gets the DIA-08 items ticked, its Outcome, and its Status and diagram class.
   - Checks: greps confirming that `libs/conformance/src` names no dialect and imports no driver, and that no `src/` imports `@uncutsql/conformance`.

## Rejected alternatives

- **A SQL-family package for the lexer** (quoting, folding, frozen sets). The implementations differ (Decision 1). A parameterized merge would be a modified copy with flags, against invariant 2 and ADR 0002 Decision 4.
- **`frozenSet` in codec.** It is not a combinator, and the folding around it differs.
- **A shared executor base**, with history table, locking and envelope. These are engine behavior (invariant 8). Only the engine-free validation qualifies (Decision 2).
- **A shared `-- WARNING:` renderer.** Unifying the regular expressions changes one dialect's checksummed scripts for a one-line gain.
- **The suite in core.** Core would depend on `node:test` and `node:assert` and publish test code.
- **The suite calling dialects or the coexistence test in `libs/conformance/tests`.** Dialects devDepend on the suite, so the suite depending on them is a workspace cycle.
- **Native migrations from dialect tests**, or the suite running scripts through `pg` or `node:sqlite` directly. Dialects may not import drivers, and raw execution would bypass the executor contract and the envelope checks that ADR 0007 relies on.
- **Moving the PostgreSQL native server into the suite.** That gives the suite a `pg` dependency, and SQLite has no server to share it with.
- **Skipping native checks automatically when no server is found.** It would hide a broken environment. Only `UNCUTSQL_POSTGRES=off` skips, with its reason.
- **One merged corpus format.** SQLite's rule corpus and fixture groups and PostgreSQL's directories stay as they are. The suite takes a rule corpus and a schema list, which both already have.

## Consequences

- **Public API.** `@uncutsql/codec` gains `memoizeByPrecedence` and `@uncutsql/core` gains three run-validation functions. Both are additions. Dialects and drivers keep their public API. The `./conformance` exports are unpublished, like `./native-testing`.
- **Boundaries.** One private package and test-only edges are added. `sqlite-driver` comes under the boundary script for the first time.
- **New dialects.** DIA-10 and DIA-14 adopt the suite by supplying a rule corpus, an enumeration, a schema list, `fromDatabaseSchema`, and in their driver an executor and `NativeTargets`. Passing it is their conformance acceptance.
- **Stricter SQLite checks.** SQLite's model chain now goes through `decodeDatabaseSchema` and the diff, and its schemas are executed through its executor. A divergence found by DIA-08-4 or DIA-08-5 is fixed in that slice, or recorded in `docs/dialects-poc.md` with a follow-up task if the fix is outside the slice's files.
- **No family package.** Further sharing waits for a third implementation that matches one of the kept candidates exactly. MySQL (DIA-10) is the first chance for the lexer and the guard pattern.
