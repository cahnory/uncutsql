# Type change guards roadmap

## Goal and scope

A column type change must never lose or invent data silently. Today:

- **SQLite** rebuilds the table with a plain copy, `INSERT OR ROLLBACK INTO new (…) SELECT old_cols FROM old` (`rebuildCopy` in `libs/sqlite/src/rebuild.ts`, statements in `libs/sqlite/src/migration.ts`), with no warning. In a non-STRICT table, column affinity converts some values silently (`'12'` becomes `12`) and keeps others as text (`'abc'`, `'12abc'`). In a STRICT table, the copy aborts on the first value that doesn't fit, with SQLite's raw error and no way forward.
- **PostgreSQL** runs `ALTER COLUMN … TYPE` whenever `pg_cast` has an assignment cast, and only warns (`TypeConversion` in `libs/postgresql/src/migration/lower.ts`) when the cast isn't known to be lossless (`lossless()` in `libs/postgresql/src/migration/casts.ts`): `numeric → integer` rounds, `timestamptz ↔ timestamp` depends on the session `TimeZone`, `varchar(255) → varchar(50)` truncates or fails.

This roadmap makes every type change that may lose or fail on data an explicit decision, and protects the data at apply time with guards. It covers SQLite and PostgreSQL. It is the first production use of data guards beyond drop guards, and later data-migration work will reuse its guard mechanism.

Terms:

- **Lossy conversion:** every value converts, but some lose information (rounding, truncation, time zone, formatting such as `'0012'` → `12`).
- **Failing conversion:** some values can't be converted at all (`'abc'` to `INTEGER`, out of range).
- **Guard:** a check that runs inside the migration and aborts it before any data is damaged, like the existing drop guards (SQLite: `INSERT OR ROLLBACK` into a scratch table whose `CHECK (violations = 0)` fails, `libs/sqlite/src/migration.ts`).

## Architectural invariants

1. **No silent coercion.** A type change never relies on the engine's implicit conversion. Every converted value is proven lossless, guarded, or covered by an explicit answer. A warning is not protection.
2. **Loss and failure are separate decisions.** Accepting loss never covers values that can't be converted.
3. **No guessing, no invented values.** UncutSQL never chooses an answer, and no answer lets the engine invent a value (SQLite `CAST('abc' AS INTEGER)` is `0`).
4. **Questions only when they apply.** A conversion proven lossless and always convertible asks nothing and adds no guard.
5. **Answers go through the existing decision system** (`libs/core/src/decisions.ts`): interactive prompt, decision file, and the `-- uncutsql-decisions:` line of the migration. Existing answers (`drop`, `drop_if_empty`, `rename`) are unchanged.
6. **Guards are ordinary generated SQL** in the up file: hashed, replayable by static replay, accepted by the driver allowlists, no-ops in the resulting structure.
7. **Dialects own cast semantics.** Core owns the questions and answers; each dialect decides whether a conversion is lossless, may lose, or may fail, and writes the guards and the fallback.
8. **No backward compatibility.** The new behavior replaces the old one outright; no detection or upgrade path for migrations generated before.

## Milestones

| ID     | Depends on     | Deliverable                    | Status  |
| ------ | -------------- | ------------------------------ | ------- |
| TCG-01 | —              | ADR 0042 with native probes    | ✅ Done |
| TCG-02 | TCG-01         | Core questions and answers     | ✅ Done |
| TCG-03 | TCG-02         | SQLite guards and fallback     | ✅ Done |
| TCG-04 | TCG-02         | PostgreSQL guards and fallback | ✅ Done |
| TCG-05 | TCG-03, TCG-04 | Documentation and release      | Pending |

```mermaid
flowchart TD
    T1[TCG-01 ADR] --> T2[TCG-02 Core decisions]
    T2 --> T3[TCG-03 SQLite]
    T2 --> T4[TCG-04 PostgreSQL]
    T3 --> T5[TCG-05 Docs and release]
    T4 --> T5
```

### TCG-01 — ADR 0042 with native probes

Status (2026-12-05): done — [ADR 0042](../adr/0042-type-change-guards.md) accepted; it holds the inventory, probes P1, P2…, per-pair classifications, decisions and SQL forms.

- [x] Inventory of every type-change path: SQLite rebuild planning and copy, PostgreSQL `AlterColumnType` lowering, the `TypeConversion` and `UnsupportedTypeChange` diagnostics, the enum `USING` conversion, the decision system, drop guards in both dialects, driver allowlists.
- [x] Native probes, recorded as P1, P2… in the ADR, on the supported engines (SQLite as bundled; PostgreSQL 18):
  - [x] SQLite: `CAST` and affinity results per declared type pair, STRICT and non-STRICT;
  - [x] SQLite: convertibility predicate per target affinity (TCG-01-1-g);
  - [x] PostgreSQL: classification, convertibility and loss predicates per accepted cast pair;
  - [x] guard SQL forms (count lossy/failing values and abort) in both dialects.
- [x] Decisions below written into the ADR, with the probe facts that support them, and each undecided point settled.

**Acceptance:** `docs/adr/0042-type-change-guards.md` exists, is marked Accepted, cites its probes, lists for every supported type pair of both dialects its classification (lossless, may lose, may fail) and its convertibility predicate or the reason there is none, and specifies the question texts, the decision JSON shapes, the guard SQL and the fallback SQL.

**Depends on:** —

**Design:**

- Outcome, recorded in the ADR: lossy conversions ask **accept loss** or **guard**; possibly failing ones ask **accept failure** or **fallback** (a literal fitting the target column, checked at `generate`, shape `{ "fallback": { "literal": … } }`); both questions when both apply; loss check is type and round trip; SQLite guards run before the copy, which uses an explicit `CAST`, with static constraint names; PostgreSQL guard form, enum `USING` handling and pairs without a predicate are settled in the ADR.

### TCG-02 — Core questions and answers

- [x] Two question kinds for a retyped column in `libs/core/src/decisions.ts`: conversion loss (answers accept loss, guard) and conversion failure (answers accept failure, fallback with a literal), per ADR 0042.
- [x] A dialect hook through which the dialect classifies a type change (lossless, may lose, may fail, both) and validates a fallback literal against the target column. Core asks only the questions the classification calls for.
- [x] Prompt, decision file and the `-- uncutsql-decisions:` line carry the new questions and answers; a pending one stops `generate` like today's pending decisions.

Done 2026-12-05; question flow recorded in ADR 0042. See the [core contract](../../libs/core/DEVELOPMENT.md#migration-decisions) and [CLI decision flow](../../libs/cli/DEVELOPMENT.md#review-migration-decisions).

**Acceptance:** core tests cover each classification asking exactly its questions, each answer recorded and read back from the decision file and the migration line, a fallback literal refused when it doesn't fit, and unchanged behavior for drop and rename questions.

**Depends on:** TCG-01

**Design:** [ADR 0042](../adr/0042-type-change-guards.md).

### TCG-03 — SQLite guards and fallback

- [x] The SQLite dialect classifies each declared type change per ADR 0042.
      SQLite, D1 and libSQL share [classification and fallback validation](../../libs/sqlite/DEVELOPMENT.md#type-change-review). Lowering refuses BLOB-domain conversions to TEXT.
- [x] Rebuild copies convert retyped columns with an explicit `CAST`, and with the fallback `CASE` when answered.
      SQLite, D1 and libSQL share [NUMERIC normalization and pre-copy failure checks](../../libs/sqlite/DEVELOPMENT.md#type-change-review).
- [x] Guards before the copy, through the scratch guard table: failing values (unless a fallback is answered), and lossy values (unless loss is accepted).
- [x] STRICT and non-STRICT tables, `WITHOUT ROWID` tables, D1 and libSQL through the shared SQLite paths.
      [Native replay tests](../../libs/sqlite/DEVELOPMENT.md#type-change-review) cover guard ordering, rollback and exact decimal comparison on SQLite and libSQL, plus D1 batch SQL on SQLite.

**Acceptance:** native tests on real SQLite apply generated migrations for each classification and answer: a guarded lossy or failing value aborts before any write with the ADR's message, an accepted loss converts, a fallback replaces exactly the failing values, a lossless change asks nothing and adds no guard. Static replay of every generated migration gives the target structure.

**Depends on:** TCG-02

**Design:** [ADR 0042](../adr/0042-type-change-guards.md).

### TCG-04 — PostgreSQL guards and fallback

- [x] The PostgreSQL dialect classifies each castable type change per ADR 0042, replacing the `TypeConversion` warning for non-enum casts.
  - [x] Floating-point and numeric modifier pairs (TCG-04-2).
        [PostgreSQL regression tests](../../libs/postgresql/DEVELOPMENT.md#type-change-guards) cover classification, guards, fallbacks and static replay.
  - [x] Text, boolean, JSON and enum pairs (TCG-04-3-c).
        [PostgreSQL regression tests](../../libs/postgresql/DEVELOPMENT.md#type-change-guards) cover guarded casts, fallbacks and enum label renames.
  - [x] Date, time, timestamp and interval pairs (TCG-04-4-b).
        [PostgreSQL regression tests](../../libs/postgresql/DEVELOPMENT.md#type-change-guards) cover temporal guards, exact fallbacks and replay.
- [x] Guards per ADR 0042 for lossy and failing values; the fallback through `USING CASE … END`.
- [x] The driver allowlist accepts the generated guard statements.
      Integer width changes and integer conversions to and from numeric have guard and fallback coverage on PostgreSQL 18 and in static replay. See the [PostgreSQL development notes](../../libs/postgresql/DEVELOPMENT.md#type-change-guards).

Decision 2026-12-06: a conversion reads the values the column holds when it runs; type-change questions follow enum rename answers ([ADR 0042](../adr/0042-type-change-guards.md#a-conversion-reads-the-values-the-column-holds-when-it-runs)).

Decision 2026-12-06: extension dimension predicates read the value in its own type; pgvector fallback literals use canonical text forms ([ADR 0042](../adr/0042-type-change-guards.md#extension-types-dimension-predicates-and-fallback-literals)).

Decision 2026-12-06: a fallback fits only where the conversion's SQL accepts its convertibility predicate; pgvector array dimension changes are guarded, with accept failure as their only failure answer ([ADR 0042](../adr/0042-type-change-guards.md#a-fallback-needs-a-predicate-the-conversions-sql-accepts)).

Decision 2026-12-06: an extension send format the catalog leaves out is read through `array_send` of a one-element array; sparsevec dimensions use it ([ADR 0042](../adr/0042-type-change-guards.md#an-extension-send-format-is-read-through-array_send)).

Status 2026-12-06: Static replay covers pgvector guards and scalar fallbacks, including sparsevec. Native pgvector tests skip where the extension is unavailable. [PostgreSQL development notes](../../libs/postgresql/DEVELOPMENT.md#type-change-guards)

- [x] Core defers type-change questions until enum answers are complete (TCG-04-3-b).
      [Classification and fallback validation receive the accepted renames](../../libs/core/DEVELOPMENT.md#migration-decisions).

**Acceptance:** native tests on PostgreSQL 18 apply generated migrations for each classification and answer, as in TCG-03 (including `numeric → integer`, `varchar(n)` narrowing, `text → integer`, `timestamptz → timestamp`). Static replay of every generated migration gives the target structure.

**Depends on:** TCG-02

**Design:** [ADR 0042](../adr/0042-type-change-guards.md).

### TCG-05 — Documentation and release

- [ ] User documentation of the new questions and answers (`libs/cli/README.md`, decisions section), with one example per dialect.
- [ ] Changesets for the changed packages.

**Acceptance:** the documentation describes both questions, all four answers and the fallback rule; `pnpm check` passes; changesets name the user-visible change.

**Depends on:** TCG-03, TCG-04

**Design:** [ADR 0042](../adr/0042-type-change-guards.md).

## Planning rules

- TCG-01 comes first and alone: no implementation before the ADR is accepted.
- TCG-03 and TCG-04 are independent once TCG-02 is done.
- Every task leaves `pnpm check` green.

## Out of scope

- Data migrations (authored fills, drafts), expressions as fallback, column reuse.
- Experimental dialects (MySQL, MariaDB, DuckDB): their type-change behavior doesn't change.
- Other loss sources than a column type change (drops, enum value removal) beyond what ADR 0042 needs for consistency.
- Batching or online conversion of large tables.

## References

- [ADR 0004](../adr/0004-postgresql-migrations-and-driver.md), [ADR 0028](../adr/0028-postgresql-enums.md) (enum conversions), [ADR 0036](../adr/0036-script-semantics.md) (static replay), [ADR 0041](../adr/0041-up-down-migration-files.md) (migration files).
- `libs/core/src/decisions.ts`, `libs/sqlite/src/rebuild.ts`, `libs/sqlite/src/migration.ts`, `libs/postgresql/src/migration/lower.ts`, `libs/postgresql/src/migration/casts.ts`, `libs/postgresql-driver/src/script.ts`.
