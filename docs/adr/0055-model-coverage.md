# ADR 0055 — Model coverage in the syntax coverage reports

**Proposed (2026-12-11)** ([model coverage roadmap](../roadmaps/model-coverage.md)). [ADR 0053](0053-full-grammar-and-statement-outcomes.md#consequences) lets parsing land before modelling and says model coverage needs its own measure later. This ADR decides that measure: what "modelled" means for a probe, how it is computed and where it is reported. SQLite and PostgreSQL only. Paths are relative to the repository root.

## Context

- **The reports measure parsing only.** `apps/syntax-coverage` parses each probe alone with the dialect's `parse` (`apps/syntax-coverage/src/analyze.ts`). A probe that parses can still be refused by replay with `NotModelledYet` (`libs/core/src/statement-outcomes.ts`), and the report cannot tell.
- **Probes already carry what replay needs.** Each form has a `setup` that the engine runs before each probe (`apps/syntax-coverage/src/catalog.ts`); today the dialect never reads it.
- **Statements mean different things by file.** In a schema file data statements have no effect ([ADR 0036 Decision 2.2](0036-script-semantics.md)); in a migration they are replayed and lowered to data flows ([ADR 0048](0048-data-flow-model.md)).
- **Some refusals are final.** `OpaqueStatement` ([ADR 0053 Decision 6](0053-full-grammar-and-statement-outcomes.md#decision-6--opaque-statements)) is a refusal for correctness that stays after full coverage.

## Decision 1 — What "modelled" means for a probe

1. A probe is **modelled** when the dialect replays its form's `setup` followed by the probe, as a migration applied to the schema the setup builds, and replay reports no `NotModelledYet` and no parse failure for the probe. Data statements are also lowered to data flows; an `Opaque` value or `opaque` rows count as modelled (sound before exact), a lowering that answers `NotModelledYet` does not.
2. **Refused by design** counts as modelled: `OpaqueStatement`, and any refusal an ADR keeps after full coverage. The report lists them in their own column so they stay visible.
3. **Not modelled yet:** the probe parses and replay answers `NotModelledYet` for it.
4. **Blocked by setup:** the setup does not parse or replays with an error. The probe cannot be measured and counts as not modelled; the report names the failing setup statement. Making setups replay is part of the roadmap of the section the setup statement belongs to.
5. **Model defects:** any other replay error on a probe the engine accepts after the same setup (a precondition failure the engine does not raise). The report lists them as defects; the roadmap that owns the form fixes them. A probe that does not parse is not modelled and is not a defect.

## Decision 2 — How it is computed

1. One measure per probe, run in the same pass as parsing, by the dialect's public entry points the CLI uses for `check` (no harness-only path into dialect internals).
2. The setup is replayed as a schema file, the probe as a one-statement migration on top of it, so data statements get their data flows. Cluster-wide `cleanup` SQL is never read by the dialect.
3. Rejection probes are unchanged: parse only.
4. The report run stays within a time budget recorded at the first milestone; the measure may cache the replayed setup per form.

## Decision 3 — Where it is reported

1. Each report gains a **Modelled** share next to the parse share, in the summary and per section, with the counts `modelled`, `refused by design`, `not modelled yet`, `blocked by setup`, `defect`.
2. Each form's detail line shows its model status the way it shows its parse status; non-modelled probes are listed with their code and message.
3. `pnpm coverage:syntax --check` covers the new column: a change to what replay models regenerates the report in the same commit.
4. Every later roadmap of ADR 0053 Decision 7 closes when its sections reach 100% parsed **and** 100% modelled (refused by design included), not parsed only.

## Rejected alternatives

- **A separate model report.** Two documents drift; one table with two columns shows the gap where it is.
- **Counting `blocked by setup` as unmeasured and excluding it.** It would raise the share by hiding exactly the statements that do not replay yet.
- **Replaying probes without setup.** Most probes name objects the setup creates; replay would fail on undeclared names, not on the form.

## Code this relies on

To be completed by the first milestone, with the paths it checks: the analyzer (`apps/syntax-coverage/src/analyze.ts`), the renderer (`apps/syntax-coverage/src/render.ts`), the outcome codes (`libs/core/src/statement-outcomes.ts`), and the replay entry points the CLI uses (`libs/cli/src/chain.ts`).
