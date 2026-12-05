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

| ID     | Depends on     | Deliverable                    | Status         |
| ------ | -------------- | ------------------------------ | -------------- |
| TCG-01 | —              | ADR 0042 with native probes    | 🟡 In progress |
| TCG-02 | TCG-01         | Core questions and answers     | Pending        |
| TCG-03 | TCG-02         | SQLite guards and fallback     | Pending        |
| TCG-04 | TCG-02         | PostgreSQL guards and fallback | Pending        |
| TCG-05 | TCG-03, TCG-04 | Documentation and release      | Pending        |

```mermaid
flowchart TD
    T1[TCG-01 ADR] --> T2[TCG-02 Core decisions]
    T2 --> T3[TCG-03 SQLite]
    T2 --> T4[TCG-04 PostgreSQL]
    T3 --> T5[TCG-05 Docs and release]
    T4 --> T5
```

### TCG-01 — ADR 0042 with native probes

Status note (2026-12-05): exact round-trip decision recorded in [ADR 0042](../adr/0042-type-change-guards.md) (Proposed).
Status note (2026-12-05): decision "Non-STRICT source columns hold any storage class" recorded in ADR 0042 (non-STRICT INTEGER → REAL is "both").
Status note (2026-12-05): decision "STRICT typing counts only where every engine of the shared SQLite paths enforces it" recorded in ADR 0042 (a VIRTUAL generated column of a STRICT table holds any storage class).
Status note (2026-12-05): decision "Conversions that read the session or cannot be reversed" recorded in ADR 0042 (session-dependent or NULL-producing values fail; without a faithful reverse every value is lossy).
Status note (2026-12-05): decision "Generated destination columns are recomputed, not converted" recorded in ADR 0042 (a column that stays generated asks nothing; the base columns it reads carry the guards).
Status note (2026-12-05): decision "A fallback literal fits only a column the conversion can write" recorded in ADR 0042 (a PostgreSQL STORED generated retype is a conversion; its failure question accepts only "accept failure").
Status note (2026-12-05): decision "Type-change guards neither add nor remove supported pairs" recorded in ADR 0042 (text → integer stays refused; TCG-04 tests the refusal).
SQLite probes and specification recorded in [ADR 0042](../adr/0042-type-change-guards.md).
PostgreSQL probes and specification recorded in [ADR 0042](../adr/0042-type-change-guards.md).

- [ ] Inventory of every type-change path: SQLite rebuild planning and copy, PostgreSQL `AlterColumnType` lowering, the `TypeConversion` and `UnsupportedTypeChange` diagnostics, the enum `USING` conversion, the decision system, drop guards in both dialects, driver allowlists.
- [ ] Native probes, recorded as P1, P2… in the ADR, on the supported engines (SQLite as bundled; PostgreSQL 18):
  - [x] SQLite: results of `CAST` and of column affinity for each pair of declared types, STRICT and non-STRICT, on well-formed, badly formed, padded, real-valued and blob inputs;
  - [x] SQLite: a **convertibility predicate** per target affinity, telling "converts, possibly with loss" (`'0012'`) from "can't convert" (`'12abc'`), or the probe facts for TCG-01-1-g;
  - [x] PostgreSQL: classification, convertibility and loss predicates for each cast pair `generate` accepts;
  - the guard forms: the SQL that counts lossy and failing values and aborts, in both dialects.
- [ ] Decisions below written into the ADR, with the probe facts that support them, and each undecided point settled.

**Acceptance:** `docs/adr/0042-type-change-guards.md` exists, is marked Accepted, cites its probes, lists for every supported type pair of both dialects its classification (lossless, may lose, may fail) and its convertibility predicate or the reason there is none, and specifies the question texts, the decision JSON shapes, the guard SQL and the fallback SQL.

**Depends on:** —

**Design:**

- Decided: a lossy conversion asks a question with two answers, **accept loss** or **guard** (the migration aborts if any value would lose information).
- Decided: a possibly failing conversion asks a separate question with two answers, **accept failure** (a guard aborts the migration before conversion) or **fallback** (failing values are replaced by a literal the user gives). User decision (2026-12-05): SQLite uses static constraint names for both guards, identifying the table, column, target type and failed check. Only PostgreSQL includes the count, if its guard form can carry it.
- Decided: the fallback is a literal. It must fit the target column (type, `NOT NULL`, length, and `CHECK` where it can be evaluated), checked at `generate`. Its decision shape is extensible, `{ "fallback": { "literal": … } }`, so a later data-migration feature can add an expression form.
- Decided: the loss check on a generated conversion is **type and round trip**: the converted value has the target type, and converting it back gives the original (`'0012'` → `12` → `'12'` is a loss).
- Decided: in SQLite, the guard runs **before the copy**, on the old table, and the generated copy converts with an **explicit `CAST`** (plus the fallback `CASE` when answered), never through column affinity, so the guard predicts the copy exactly. The abort uses the existing scratch guard table.
- Decided: a conversion with both possibilities asks both questions; a conversion with only one asks only that one.
- Undecided: the PostgreSQL guard form (reusing the drop guard mechanism or not) and its placement relative to `ALTER COLUMN … TYPE`.
- Undecided: whether the enum `USING` conversion (which fails on a value that isn't a label) becomes a "may fail" conversion with these questions.
- Undecided: for a type pair with no reliable convertibility predicate, the exact behavior (only "accept failure" offered, or the change refused).

### TCG-02 — Core questions and answers

- [ ] Two question kinds for a retyped column in `libs/core/src/decisions.ts`: conversion loss (answers accept loss, guard) and conversion failure (answers accept failure, fallback with a literal), per ADR 0042.
- [ ] A dialect hook through which the dialect classifies a type change (lossless, may lose, may fail, both) and validates a fallback literal against the target column. Core asks only the questions the classification calls for.
- [ ] Prompt, decision file and the `-- uncutsql-decisions:` line carry the new questions and answers; a pending one stops `generate` like today's pending decisions.

**Acceptance:** core tests cover each classification asking exactly its questions, each answer recorded and read back from the decision file and the migration line, a fallback literal refused when it doesn't fit, and unchanged behavior for drop and rename questions.

**Depends on:** TCG-01

**Design:** [ADR 0042](../adr/0042-type-change-guards.md).

### TCG-03 — SQLite guards and fallback

- [ ] The SQLite dialect classifies each declared type change per ADR 0042.
- [ ] Rebuild copies convert retyped columns with an explicit `CAST`, and with the fallback `CASE` when answered.
- [ ] Guards before the copy, through the scratch guard table: failing values (unless a fallback is answered), and lossy values (unless loss is accepted).
- [ ] STRICT and non-STRICT tables, `WITHOUT ROWID` tables, D1 and libSQL through the shared SQLite paths.

**Acceptance:** native tests on real SQLite apply generated migrations for each classification and answer: a guarded lossy or failing value aborts before any write with the ADR's message, an accepted loss converts, a fallback replaces exactly the failing values, a lossless change asks nothing and adds no guard. Static replay of every generated migration gives the target structure.

**Depends on:** TCG-02

**Design:** [ADR 0042](../adr/0042-type-change-guards.md).

### TCG-04 — PostgreSQL guards and fallback

- [ ] The PostgreSQL dialect classifies each castable type change per ADR 0042, replacing the `TypeConversion` warning for non-enum casts.
- [ ] Guards per ADR 0042 for lossy and failing values; the fallback through `USING CASE … END`.
- [ ] The driver allowlist accepts the generated guard statements.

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
