# Model coverage roadmap

## Goal and scope

**Closed 2026-12-12.** The syntax coverage reports measure what the SQLite and PostgreSQL dialects parse ([SQLite report](../syntax-coverage/sqlite.md): 100%; [PostgreSQL report](../syntax-coverage/postgresql.md)). A parsed statement can still be refused by replay with `NotModelledYet`, and the reports cannot tell. [ADR 0055](../adr/0055-model-coverage.md) adds a **Modelled** measure: each probe replayed after its form's setup, data statements lowered to data flows.

This roadmap builds the measure for both dialects, makes SQLite 100% modelled (its grammar is complete), and publishes the PostgreSQL figure that the following PostgreSQL roadmaps close against. Experimental dialects are out of scope.

## Architectural invariants

1. **The engine is the reference.** A probe is valid because the engine runs it after its setup; a replay error the engine does not raise is a model defect, never a probe to drop.
2. **One measure, the real path.** The measure replays through the dialect entry points the CLI uses; no harness-only shortcut into dialect internals.
3. **Sound before exact.** `Opaque` values and `opaque` rows are modelled; only `NotModelledYet`, a setup that does not replay, or a defect counts against the figure.
4. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/*.md` in the same task; `pnpm coverage:syntax --check` fails otherwise.
5. **Generated migrations unchanged.** Generator output stays byte-identical; the demo's checks show it.
6. **No backward compatibility.** Report layout and analyzer types are replaced, not versioned.
7. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs (checked with `--native` for PostgreSQL); a probe is never removed or simplified to make it model.

## Milestones

| ID     | Owner      | Depends on | Deliverable                                          | Relative effort | Status  |
| ------ | ---------- | ---------- | ---------------------------------------------------- | --------------- | ------- |
| MCV-01 | Docs       | —          | ADR accepted, replay entry point chosen, time budget | Low             | ✅ Done |
| MCV-02 | Harness    | MCV-01     | Per-probe model outcome, both dialects               | Medium          | ✅ Done |
| MCV-03 | Harness    | MCV-02     | Modelled column in the reports, `--check`            | Low–medium      | ✅ Done |
| MCV-04 | SQLite     | MCV-03     | SQLite 100% modelled                                 | Medium          | ✅ Done |
| MCV-05 | PostgreSQL | MCV-03     | PostgreSQL defects fixed, figure published           | Medium          | ✅ Done |
| MCV-06 | Docs / all | MCV-04, 05 | Documentation, ADR 0053 consequence closed, release  | Low             | ✅ Done |

### MCV-01 — ADR accepted, replay entry point, time budget

Entry point `replayProbe` (`@uncutsql/core`, added by MCV-02); budget 3 s ([DEVELOPMENT.md](../../apps/syntax-coverage/DEVELOPMENT.md#time-budget)).

- [x] Check the ADR against the code: the analyzer and renderer, the outcome codes, `toDatabaseSchema` for both dialects, the CLI's chain replay (`libs/cli/src/chain.ts`) and how a migration's data statements reach the data-flow lowering. Choose the public entry point that replays "setup as schema, probe as migration" for both dialects; cite it in "Code this relies on". If no public path exists, the ADR says which small public function is added and where.
- [x] Confirm the ADR number is free on `origin/main` and every `roadmap/*` branch; rename the file and links.
- [x] If a finding contradicts a decision, return rescope.
- [x] Mark the ADR **Accepted** with the date, linking this roadmap.
- [x] Record the current `pnpm coverage:syntax` duration and set the time budget for the report run (at most twice today's, or a stated absolute figure) in `apps/syntax-coverage/DEVELOPMENT.md`.

**Acceptance:** the ADR is Accepted and cites existing paths; the entry point and the time budget are recorded.

### MCV-02 — Per-probe model outcome

- [x] `analyze.ts`: for each probe that parses, replay setup + probe through the chosen entry point and classify it as `modelled`, `refused by design`, `not modelled yet`, `blocked by setup` or `defect`, with the diagnostic code and message (ADR Decision 1). Probes that do not parse are `not parsed`.
- [x] Setup replay is cached per form; one probe's failure never stops the run.
- [x] Tests: one fixture catalog per outcome, both dialects.

Status: ✅ Done. `replayProbe` (`@uncutsql/core`) gives `analyzeCatalog` its per-probe `model`; `refused by design` is tested on SQLite only (no PostgreSQL form replays as `OpaqueStatement` yet).

**Acceptance:** the analyzer returns a model outcome for every probe of both catalogs; tests cover each outcome.

### MCV-03 — Modelled column in the reports

- [x] `render.ts`: summary and per-section **Modelled** share and counts; per-form model status; non-modelled probes listed with code and message; defects listed in their own subsection.
- [x] `--check` covers the new content; regenerate both reports.
- [x] The time budget holds.

Status: ✅ Done. Both reports render the Modelled figures and lists; the run is within budget ([DEVELOPMENT.md](../../apps/syntax-coverage/DEVELOPMENT.md#time-budget)).

**Acceptance:** both reports show the parse and model figures; `pnpm coverage:syntax --check` passes; the run is within budget.

### MCV-04 — SQLite 100% modelled

- [x] Fix every SQLite defect and `NotModelledYet` the report lists, each with tests, in the dialect (never in the catalog, invariant 7). A form whose modelling needs a decision no ADR covers returns rescope with the options.
- [x] Fix setups that do not replay only when the dialect is at fault.

Outcome: `CREATE TABLE … AS` modelled (MCV-04-1, [`libs/sqlite/DEVELOPMENT.md`](../../libs/sqlite/DEVELOPMENT.md#create-table--as-mcv-04-1)); `IgnoredIfNotExists` counts as refused by design (MCV-04-2, ADR 0055 Decision 1.2 with ADR 0036); probes whose setup leaves a transaction or savepoint open replay setup and probe as one migration document (MCV-04-4, ADR 0055 Decision 2.2, [DEVELOPMENT.md](../../apps/syntax-coverage/DEVELOPMENT.md#one-document-replay-adr-0055-decision-22)). SQLite: 92.3% modelled, 0 defects. The remaining probes are `ATTACH`/`DETACH`, virtual table forms and the probes their setups block. They wait for a decision on what UncutSQL manages (see Later).

**Acceptance:** the SQLite report shows 100% modelled (refused by design included), except the `ATTACH`/`DETACH` forms, the virtual table forms and the probes blocked by an `ATTACH` or `CREATE VIRTUAL TABLE` setup.

### MCV-05 — PostgreSQL defects fixed, figure published

- [x] Fix every PostgreSQL **defect** (replay errors the engine does not raise) in the sections already 100% parsed: queries, `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE`, `CREATE TABLE AS`, `WITH`. Their `NotModelledYet` probes are fixed too unless ADR 0054 Decision 7 keeps them (`WHERE CURRENT OF`, `CREATE TABLE … AS EXECUTE`).
- [x] PostgreSQL driver: one native case that runs a migration with `MERGE INTO … WHEN MATCHED THEN DELETE`, `INSERT … RETURNING id`, `WITH d AS (DELETE … RETURNING id) INSERT … SELECT id FROM d` and `SELECT … INTO public.copy` through `apply` and asserts the resulting rows (review note left by the PostgreSQL queries roadmap).
- [x] Other sections: no fix here; the report is the backlog of the PostgreSQL roadmaps that follow.

Status: ✅ Done. The query and data statement sections had no defect and no `NotModelledYet` probe, so nothing needed fixing. PostgreSQL is 23.9% modelled (881 of 3989 probes). Their 26 probes blocked by setup belong to the roadmap of the setup statement's section (decision 2026-12-12, ADR 0055 Decision 1.4):

- `INHERITS`, PostgreSQL tables roadmap (18): the `ONLY` / `name *` forms of FROM items, `UPDATE`, `DELETE`, `MERGE` target and source, `TRUNCATE`, plus `TRUNCATE name [, ...]`.
- Composite `CREATE TYPE … AS (…)`, PostgreSQL types and expressions roadmap (4): `INSERT` and `UPDATE … SET` columns with subfield or subscript.
- `PREPARE`, operational statements roadmap (2): `CREATE TABLE … AS EXECUTE`.
- `DECLARE … CURSOR`, operational statements roadmap (2): `UPDATE` / `DELETE … WHERE CURRENT OF`. These stay `NotModelledYet` once the setup replays (ADR 0054 Decision 7).

**Acceptance:** the query and data statement sections of the PostgreSQL report have no defect and no `NotModelledYet` probe; their remaining non-modelled probes are blocked by setup and listed with the roadmap that owns them.

### MCV-06 — Documentation, release

- [x] `apps/syntax-coverage/DEVELOPMENT.md`: method, outcomes, budget. ADR 0053 Consequences: the model measure exists. Root README: the coverage figures if it quotes them.
- [x] Changesets for the packages whose behaviour changed (dialect fixes); the harness is private.
- [x] Run the speed budgets of both dialects; mark this roadmap done.

**Status:** Done 2026-12-12. Docs, ADR 0053 and README updated; changesets: `@uncutsql/core` (existing) and `@uncutsql/sqlite` (the only packages whose `src` changed). `pnpm coverage:syntax` takes 2.57 s (median of three, darwin arm64), within 3 s. Speed budgets: `pnpm bench:dialects` with default parameters, base `3a315645` (parent of the ADR 0055 acceptance commit) and HEAD alternating in one session (Apple M1 Pro, node v24.22.3); medians in ms, run 1 / run 2; all within the 1.25 limit.

| Measure                          | Base            | HEAD            | Ratio       |
| -------------------------------- | --------------- | --------------- | ----------- |
| SQLite synthetic `parse`         | 665.8 / 677.5   | 700.5 / 682.9   | 1.05 / 1.01 |
| SQLite synthetic `analyzeSchema` | 1141.5 / 1116.7 | 1159.2 / 1169.1 | 1.02 / 1.05 |
| SQLite demo `parse` sum          | 7.802 / 7.871   | 8.739 / 8.046   | 1.12 / 1.02 |
| PostgreSQL synthetic `parse`     | 61.6 / 52.6     | 52.2 / 56.7     | 0.85 / 1.08 |
| PostgreSQL synthetic `analyze`   | 67.5 / 67.0     | 66.3 / 69.1     | 0.98 / 1.03 |
| PostgreSQL fixtures `parse` sum  | 42.1 / 41.6     | 40.8 / 42.4     | 0.97 / 1.02 |

**Acceptance:** docs describe the measure; checks pass; the roadmap is closed.

## Later, out of scope

- SQLite `ATTACH`/`DETACH` (ADR 0053 Decision 2: an ADR must decide whether UncutSQL manages attached databases) and virtual tables (object kind in core, columns per module, diff and generation). Awaiting the user's decision; a SQLite roadmap follows it.

- Model coverage for experimental dialects.
- Weighting forms by usage (corpus frequency) instead of equally.
