# Syntax coverage harness

`@uncutsql/syntax-coverage` is a private workspace package. It measures how much of each primary engine's grammar the dialects parse, with the goal of covering everything SQLite and PostgreSQL 18 accept. It writes [docs/syntax-coverage/sqlite.md](../../docs/syntax-coverage/sqlite.md) and [docs/syntax-coverage/postgresql.md](../../docs/syntax-coverage/postgresql.md).

UncutSQL's own `DECLARE EXTERNAL …` statements are not engine syntax and have no probes.

## Commands

- `pnpm coverage:syntax` (root) or `pnpm --filter @uncutsql/syntax-coverage report` writes both reports. It first checks the catalogs, runs every SQLite probe on `node:sqlite` and prepares every SQLite rejection probe there, and stops on any mistake, failing probe or prepared rejection probe.
- `pnpm coverage:syntax --check` exits with status 1 when a committed report differs from the regenerated one. The tests run it: regenerate and commit the reports whenever a catalog or a dialect's parser changes what parses.
- `pnpm coverage:syntax --native` also runs every PostgreSQL probe and rejection probe on the embedded PostgreSQL 18.7 server, then records the server version and the catalog digest in `catalogs/postgresql/native.json`. It refuses `UNCUTSQL_POSTGRES_URL`: some probes change cluster-wide state (`ALTER SYSTEM RESET ALL`, `ALTER ROLE CURRENT_USER`), so they run only on a throwaway cluster. The PostgreSQL report says whether the catalog changed since that check. Run it after changing the PostgreSQL catalog.
- `node src/validate.ts <sqlite|postgresql> <catalog module>` checks one catalog module while it is written: catalog mistakes, engine failures, the parse status of each form and the rejection probes the dialect accepts. It writes nothing.

## Method

- A **catalog** (`catalogs/<dialect>/`) lists the engine's syntax forms by section. A form is a statement, a clause, an option or one alternative of a rule, as the engine documentation names it, with a link to that documentation. Forms come from the engine documentation (SQLite's syntax diagrams, PostgreSQL's command synopses), never from what the dialect supports. A form the engine accepts and runs counts even when the documentation's prose omits it (`TREAT(x AS t)`, the `ANALYSE` spelling); a form its grammar accepts but it refuses to run (`MATCH PARTIAL`) does not.
- Each form has **probes**: example SQL, one per variant the grammar distinguishes (an optional keyword, an alternative spelling, a list). Every probe is valid on the engine after the form's `setup`, which only the engine runs.
- A probe exercises its form and otherwise uses the most basic syntax, so it fails to parse only because of that form. Expressions and query clauses are measured inside `CREATE VIEW … AS SELECT …`, types inside `CREATE TABLE`, so a missing top-level statement does not hide them.
- Each probe is parsed alone with the dialect's `parse`. Parsing is syntax only: the model can still refuse a parsed statement.
- Each parsed probe is also replayed with `replayProbe` from `@uncutsql/core` (the setup as schema, the probe as migration, data statements lowered to flows) and gets a model outcome ([ADR 0055](../../docs/adr/0055-model-coverage.md)): `modelled`, `refused by design` (`OpaqueStatement` or `IgnoredIfNotExists`), `not modelled yet`, `blocked by setup`, `defect` (any other diagnostic or a thrown error) or `not parsed`. `IgnoredIfNotExists` counts as refused by design: ADR 0036 keeps `IF NOT EXISTS` over a different object as a failure after full coverage, because the engine would skip the statement silently (ADR 0055 Decision 1.2). A setup that does not parse or replay blocks every probe of its form, replayed once. The analyzer caches that setup work per form (the setup parse and, for one-document forms, the setup-alone replay) by wrapping the dialect, with no change to `replayProbe`.
- A form can have **rejection probes** ([ADR 0053 Decision 1.4](../../docs/adr/0053-full-grammar-and-statement-outcomes.md#decision-1--what-full-coverage-means)): statements the engine refuses, which the dialect's parser must refuse. Add them where a rule is easy to get too loose (reserved words, clause order, option combinations), not exhaustively. A statement that only replay refuses is not one. They are parse only. The reports count those refused and list those accepted; they do not count in coverage.
- A form is **covered** when all its probes parse, **partial** when some do, **missing** when none do. The headline share is the share of probes that parse.
- The **Modelled** share is the sum over forms of (modelled + refused by design) / probes of the form, divided by the forms: each form weighs the same, like coverage. `blocked by setup` and `not parsed` count as not modelled. The reports list defects, probes not modelled yet, probes blocked by setup and refusals by design with their code and message.

### One-document replay (ADR 0055 Decision 2.2)

Decided 2026-12-12 (model coverage roadmap, MCV-04).

- A catalog item sets `openTransaction: true` when its `setup` leaves a transaction or a savepoint open on the engine. The field states a fact about the setup; it changes no setup and no probe (catalogs are not bent to the measure).
- The engine checks the field. The SQLite native check (`src/sqlite-native.ts`) runs each item's setup on node:sqlite and fails the run, naming the form, when `database.isTransaction` differs from `item.openTransaction === true`. The PostgreSQL catalog sets the field on no item yet and `src/postgresql-native.ts` does not check it: the PostgreSQL Transactions section belongs to a later PostgreSQL roadmap, which adds both.
- `catalogProblems` refuses `openTransaction` on an item without `setup`.
- For such an item the analyzer calls `replayProbe(dialect, setup, probe, { oneDocument: true })`. `replayProbe` then parses setup and probe alone (`SetupUnparsed`, `ProbeUnparsed` as before); replays the setup alone as one document (`combineSchemas([setup])`, `toDatabaseSchema`, then `toDataFlow`) and answers `SetupFailed` with its diagnostics when that fails; parses the setup text, a newline and the probe text as one document (a failure is `ProbeUnparsed`) and replays it the same way. Every diagnostic of that replay is the probe's (`Replayed`): the setup alone replays clean and replay runs in source order. The probe's flows are the flows of that replay whose `statement` index is at or after the setup's statement count. Without the option `replayProbe` is unchanged.
- Why: a field checked on the engine keeps the engine as the reference and keeps core free of dialect AST knowledge. Retrying a probe in one document after an `UnmatchedTransaction` was rejected: it would hide real defects.

## Catalog fields

- See `src/catalog.ts`. `setup` runs before each probe and is never parsed. `cleanup` (PostgreSQL) runs on the admin database after each probe, for cluster-wide objects such as roles; their names start with `cov_`. `rejects` lists the form's rejection probes, one statement each, run after the same `setup`: on SQLite each must fail to prepare, on PostgreSQL each must fail when run. `skipNative` gives the reason a probe cannot run on the engine here (a file path, an unavailable extension); the reports count those probes. No two probes or rejection probes of a catalog may have the same text. `openTransaction: true` states that the `setup` leaves a transaction or savepoint open: setup and probe then replay as one document, and the SQLite native check fails when `isTransaction` disagrees ([One-document replay](#one-document-replay-adr-0055-decision-22)).

## Layout

- `src/catalog.ts`: the catalog types and the catalog checks. `src/analyze.ts`: parsing, replay and statuses. `src/render.ts`: the pure Markdown renderer. `src/sqlite-native.ts`, `src/postgresql-native.ts`: the engine checks. `src/report.ts`: the CLI. `src/validate.ts`: the per-module check.
- `catalogs/sqlite/`: the SQLite catalog. `catalogs/postgresql/`: `relations.ts` (tables, indexes, views, sequences, schemas, types, domains), `objects.ts` (every other object kind, privileges), `statements.ts` (queries, DML, transactions, session and maintenance statements), `expressions.ts` (lexical structure, expressions, operators, data types).

## Time budget

`pnpm coverage:syntax` must finish within **3 s**, the model measure of [ADR 0055](../../docs/adr/0055-model-coverage.md) included. Measured 2026-12-12 on darwin arm64, three runs of the parse-only report: 1.42 s, 1.18 s, 1.17 s; median 1.18 s. The budget is twice the median, rounded up to the next whole second. With the model measure, measured 2026-12-12 on darwin arm64: 3.01 s, 2.66 s, 2.60 s; median 2.66 s.
Today, 2026-12-12 on darwin arm64 (`pnpm coverage:syntax --check`, three runs, setup parse and one-document setup replay cached per form): 2.42 s, 2.45 s, 2.40 s; median 2.42 s (2.78 s before the cache), within the 3 s budget.
Today, 2026-12-14 on darwin arm64 (`pnpm coverage:syntax --check`, three runs, at the start of the PostgreSQL types and expressions roadmap, PGE-01): 2.60 s, 2.55 s, 2.47 s; median 2.55 s. That roadmap replays about 700 more probes after the large shared expression setup; PGE-11 must keep the run within the 3 s budget.
Today, 2026-12-14 on darwin arm64 (PGE-03-5, the expression setup now replays): 3.94 s, 3.54 s, 3.45 s; median 3.54 s, over budget. The analyzer now also shares the replay cache between forms with the same setup text (`replayFor`): 2.89 s, 2.82 s, 2.90 s; median 2.89 s (including `pnpm` start-up), within the 3 s budget.
