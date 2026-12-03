# @uncutsql/d1 — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For usage, see the [README](README.md).

**Scope.** Cloudflare D1, composed from `@uncutsql/sqlite`'s public exports as decided in
[ADR 0016](../../docs/adr/0016-cloudflare-d1-target.md). Dependencies: `@uncutsql/codec`,
`@uncutsql/core`, `@uncutsql/sqlite` and `effect`; no Cloudflare package and no driver.
`libs/sqlite` and `libs/sqlite-driver` never name D1 (boundary gate below).

## Progress at a glance

**Checked means implemented within the stated limits.** The checklist follows the slices of
[ADR 0016, Decision 9](../../docs/adr/0016-cloudflare-d1-target.md#decision-9--implementation-slices).

- [x] 1. DIA-12-2, `sqliteLowering(profile)` in `libs/sqlite`
      ([SQLite notes](../sqlite/DEVELOPMENT.md#lowering-profile)).
- [x] 2. DIA-12-3, `referencedRebuild: "closure"` in `libs/sqlite`.
- [x] 3. DIA-12-4, this package: the [record](#dialect-record), the [diagnostics](#diagnostics),
      the boundaries and the [conformance and isolation tests](#testing).
- [x] 4.–7. DIA-12-5 to DIA-12-8, in `@uncutsql/d1-driver`
      ([progress](../d1-driver/DEVELOPMENT.md#progress-at-a-glance)): driver, executor, remote
      transport, CLI entry, demo and closure.

## Dialect record

`src/dialect.ts` spreads SQLite's `dialect` (`parse`, `format`, `combineSchemas`,
`toDatabaseSchema`, `resolveSemanticSchema`), then sets `name: "d1"`, `supportsDropGuards: true`
and D1's `lowerMigration` and `encodeMigration`. A member SQLite adds later is inherited.
`languageService` is SQLite's, re-exported.

`src/lowering.ts` builds `sqliteLowering(d1LoweringProfile)` once, at module load:

| Field               | Value       |
| ------------------- | ----------- |
| `envelope`          | `"none"`    |
| `scratchSchema`     | `"main"`    |
| `abortStatement`    | `"INSERT"`  |
| `referencedRebuild` | `"closure"` |

The script format per value is in the
[SQLite notes](../sqlite/DEVELOPMENT.md#lowering-profile). The guards still read
`temp.sqlite_schema` to refuse undeclared `temp` triggers and views; slice 4's probes check that
D1 accepts that read.

## Diagnostics

`D1PlanError` (tag `"D1PlanError"`) holds `D1MigrationDiagnostic` entries: `code`, `table` (a
core `TableIdentity` as SQLite's model writes it, `{ catalog: "main", name }`), `message` and
`remedy`; the message ends with the remedy. Its `message` is one `catalog.name: message` line per
entry.

- `lowerMigration` runs SQLite's profiled lowering first, so `MigrationPlanError`
  (`ForeignKeyCycle`, `UnsupportedRowCopy`, …) fails first, unchanged. It then checks the after
  model (`src/diagnostics.ts`): `ReservedName` (`/^_cf_/i` on each table, index, view and trigger
  name; an index is reported on its table) and `ColumnLimit` (more than 100 columns).
- `encodeMigration` writes the script, then splits it (`src/statements.ts`) and measures each
  statement, from its first non-comment character through its `;`, in UTF-8 bytes. Over 100,000
  gives `StatementTooLong`. Only then is each operation encoded alone to find the table that
  writes the statement (a rebuild's statement is attributed to the rebuilt table).
- The splitter skips comments, quoted strings and identifiers (`'…'`, `"…"`, `` `…` ``, `[…]`). A
  `CREATE [TEMP] TRIGGER` ends at the `;` after its body: `BEGIN` and `CASE` open a block, `END`
  closes it. It needs no SQL engine, so the dialect imports no driver.

## Static replay (ADR 0036, S4-1)

- [x] D1's scripts replay through SQLite's `parse` and `toDatabaseSchema`, each statement with its
      own effect. The closure, plain `INSERT`, `main` scratch tables and the missing envelope need
      nothing specific to D1; `notReplayableYet` is empty.
- [x] **H4 confirmed for the closure order** on `node:sqlite`, foreign keys on, one transaction per
      script: after the drops (children first), each rename of a replacement (parents first)
      rewrites the other replacements' `REFERENCES` to the final name. No SQLite normal form is
      needed (H9).
- [ ] Open, in lowering rather than replay: a closure rebuild of a table whose `CHECK` qualifies a
      column with the table's name (`CHECK (t.id > 0)`) fails natively with `no such column`: the
      replacement keeps the old qualifier. Static replay accepts the script.

## Testing

`pnpm --filter @uncutsql/d1 check:test`, no database server needed:

- `tests/replay.test.ts`: closure rebuilds (chain, self-reference with `AUTOINCREMENT`, table
  rename) and drop guards. Static replay equals the target model and the structure of the
  declarations `node:sqlite` stores after running the same files.

- `tests/conformance.test.ts`: `captureIsolation` takes SQLite's default scripts over SQLite's
  migration corpus (each `@uncutsql/sqlite/conformance` fixture created, dropped behind a drop
  guard, and migrated to the next fixture; 27 scripts) before `src/index.ts` is imported. After
  building and running the D1 profile, the exported functions and a new `sqliteLowering()` write
  the same bytes. `modelConformance("D1", …)` runs over the same fixtures. Every D1 script of the
  corpus has no envelope, `temp` table or `INSERT OR ROLLBACK`.
  `grammarConformance` stays SQLite's: D1 has no grammar assembly.
- `tests/diagnostics.test.ts`: one test per code (with the 100-column and 100,000-byte bounds,
  the byte count of a two-byte character, a rebuild and a view), the splitter, `ForeignKeyCycle`
  passing through, and a closure rebuild script.
- `tests/package.test.ts`: dependencies, exports and record members.

**Boundaries** (`scripts/check-codegen-boundaries.ts`): `d1` may use codec, conformance (tests),
core and sqlite; `d1-driver` (skipped until it exists) conformance, core, d1 and sqlite. `d1/src`
may not import a driver (`node:sqlite`, `miniflare`, `wrangler`, …). Any file under the `src/` or
`tests/` of `libs/sqlite` and `libs/sqlite-driver` matching `/\bd1\b|cloudflare|miniflare|wrangler/i`
fails the check.
