# ADR 0047 — The "migrate" answer and expand, fill, contract

**Accepted (2026-12-07).** This ADR adds a third answer to the questions `generate` asks when data could be lost, decides the shape of the draft it produces, and the interim check that the author actually carried the data. It builds on [ADR 0045](0045-migration-drafts-and-finalize.md) (drafts and finalize) and [ADR 0046](0046-data-statements-in-migrations.md) (data statements). The [data migrations roadmap](../roadmaps/data-migrations.md) tracks implementation. Paths refer to `roadmap/data-migrations` at `69c426e9`.

## Context

Questions and answers today (`libs/core/src/decisions.ts`):

| Change                                     | Question                                                    | Answers                                                                               |
| ------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Dropped table or column                    | drop                                                        | `drop`, `drop_if_empty` (a drop guard), `rename`                                      |
| Possibly lossy type change                 | `type_change_loss` ([ADR 0042](0042-type-change-guards.md)) | `accept_loss`, `guard`                                                                |
| Possibly failing type change               | `type_change_failure`                                       | `accept_failure` (a guard), `{ "fallback": { "literal": … } }`                        |
| PostgreSQL enum value removed while in use | none                                                        | refused, `UnsupportedEnumValueRemoval` (`libs/postgresql/src/migration/lower.ts:617`) |

What remains impossible: split or join columns (a removed column can only be dropped or renamed to one column), fill a new `NOT NULL` column from existing data, remap a removed enum value, a conversion other than the engine's cast plus a constant fallback.

## Decision 1 — Three answers

Every question about possible loss gets a common shape:

| Answer      | Existing forms                             | Meaning                                                           |
| ----------- | ------------------------------------------ | ----------------------------------------------------------------- |
| Accept loss | `drop`, `accept_loss`, `fallback`          | The data goes, or is replaced by the stated literal.              |
| Guard       | `drop_if_empty`, `guard`, `accept_failure` | A check aborts at apply if data would be lost.                    |
| **Migrate** | new: `{ "action": "migrate" }`             | The author carries the data with statements written in the draft. |

1. `migrate` is offered on the drop question (tables and columns), on the type-change questions (one `migrate` answers both the loss and the failure question of a column, since the author writes the conversion; ADR 0042's guards are then not generated for that column), and on a new PostgreSQL question for an enum value removed (which today is refused).
2. `rename` stays its own answer, the cheap case of migrate with no copy.
3. The prompt says what is promised: "You promise to carry this data. Finalize checks that a statement writes something read from it, not that nothing is lost."
4. At least one `migrate` makes `generate` write a draft ([ADR 0045 Decision 2](0045-migration-drafts-and-finalize.md#decision-2--commands)).
5. **Column reuse** (rename `full_name` to `first_name`, then `UPDATE` it in place) is not a `generate` answer in this roadmap. The author writes it in the draft; finalize checks it like any plan: the rename answer covers the drop, and the in-place `UPDATE` asks its overwrite question ([ADR 0046 Decision 4](0046-data-statements-in-migrations.md#decision-4--loss-caused-by-the-authors-statements)).
6. A refusal at `generate` is not a fourth answer: ADR 0042 already refuses conversions without a reliable predicate.

## Decision 2 — Draft layout

With at least one `migrate`, the draft's up is laid out in three phases inside the migration's single transaction:

1. **Expand**: everything additive. New schemas, types, tables, sequences, functions and columns, the columns created **relaxed** (nullable, no `CHECK`, no foreign key; a default is kept, since it is a value, not a constraint). Old objects answered `migrate` whose name the new schema reuses are renamed to a temporary name (Decision 3).
2. **Fill**: an empty slot where the author writes the data step against the schema expand built.
3. **Contract**: everything destructive or restrictive. `SET NOT NULL`, `CHECK`, `UNIQUE`, primary and foreign keys, new indexes and triggers, drops, and the old objects' removal.

- **The old object is the stash.** The fill is a same-row `UPDATE t SET new = f(old)`, so PostgreSQL tables without a primary key work. No side table, no row key.
- **One file, one transaction.** No other session sees the intermediate schema (PostgreSQL transactional DDL, SQLite `BEGIN IMMEDIATE`).
- **Contract is itself a guard**: an unfilled `NOT NULL` column fails `SET NOT NULL` and rolls back.
- **The fill slot is a plain comment**, `-- Fill: write the data step here.` followed by one comment line per migrated object naming where its old values are (`users.full_name still holds the old values.`). It is guidance, not a marker: finalize never looks for it, and an empty fill is caught by Decision 5.
- **Without any `migrate`** the layout is the generator's usual order.

**Classification of change kinds.** The rule is what the fill needs: an object the fill reads or relies on exists during the fill; a restriction the fill's data must satisfy comes after. A `UNIQUE` the fill relies on (`ON CONFLICT`) is moved to expand by the author. An order the generator cannot satisfy is a `generate` error naming the two changes.

| Phase    | Change kinds                                                                                                                                                                                                           |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expand   | create schema, extension, type, sequence, function, table (relaxed), view the fill reads; add column (relaxed, default kept); rename of a kept object; temporary rename of a migrated object                           |
| Contract | `SET NOT NULL`; add `CHECK`, `UNIQUE`, primary key, foreign key, exclusion; create index, trigger, view depending on contracted columns; drop column, table, type, sequence, function; enum type replacement; comments |

Defaults on generated columns, primary-key changes and foreign keys pointing at changed columns are listed with native probes in the PostgreSQL milestone and added to this table as an amendment.

**Triggers and foreign keys during the fill.** Existing triggers fire on the fill's `UPDATE` (an `updated_at` trigger runs); triggers created in contract do not. UncutSQL never disables triggers; the cost preview ([ADR 0049](0049-fit-guards-and-cost-preview.md)) reports them. SQLite rebuilds keep foreign keys off around the rebuild, as today.

## Decision 3 — Temporary names

1. Temporary names go on the **old** side: `age` is renamed to `__uncutsql_old_age` in expand and the new `age` is added. The fill writes final names and reads temporary ones. In PostgreSQL the old column's indexes and views follow the rename.
2. Columns, tables and enum types use the same scheme; constraint and index names of a renamed table that would collide are renamed with the same prefix. The `__uncutsql_` prefix is already reserved by the generator and the drivers.
3. A temporary name is only used when the new schema reuses the old name. A removed `full_name` migrated into `first_name` and `last_name` keeps its name until contract drops it.
4. A temporary name that already exists, or exceeds PostgreSQL's 63-byte limit, is a `generate` error naming the object. No numbered suffix, no hash.

## Decision 4 — Dialects

- **PostgreSQL**: expand uses `ADD COLUMN`, `RENAME`, `CREATE TYPE` for a replaced enum (the type rebuild: `ALTER TYPE … RENAME TO __uncutsql_old_<type>`, new type, columns added, fill, old columns and type dropped), which also unlocks enum value removal. `ALTER TYPE … ADD VALUE` is never used in a migration with a fill ([ADR 0045 Decision 4.3](0045-migration-drafts-and-finalize.md#decision-4--finalize-checks-in-this-roadmaps-first-slice)).
- **SQLite**: expand uses `ALTER TABLE … RENAME COLUMN` and `ADD COLUMN`, which only allows relaxed columns. Contract is the rebuild that would happen anyway: one rebuild, not two. The rebuild copy carries the filled columns and leaves the temporary ones out.

## Decision 5 — Interim structural loss check

Finalize checks every destructive structural statement in up and down (drop of a table, column, type or enum value; a narrowing or lossy type change; the drop of a temporary object). Each one must either:

- match an accepted answer (accept loss, guard, rename), or
- have its old data **read in an assignment before it is destroyed**: the old object appears on the value side of an `UPDATE … SET`, in the `SELECT` list of an `INSERT … SELECT`, or in an `INSERT … VALUES`, not merely in a `WHERE` or a bare `SELECT`.

This is a **presence** check. It cannot prove the data was carried (`last_name = substr(full_name, 1, 0)` passes); it catches an empty fill and a fill that only looks at the column. The question text of Decision 1.3 says so. [ADR 0048](0048-data-flow-model.md) replaces it with "the old data flows into a surviving column's content".

## Decision 6 — Down

Down mirrors up: its own questions (a column added in up is a possible loss in down), and its own expand, fill and contract when one is answered `migrate`. Its answers go on the down file's decisions line ([ADR 0045 Decision 3.5](0045-migration-drafts-and-finalize.md#decision-3--drafts-are-ordinary-files)). Down never "restores" values from up.

## Example

PostgreSQL, `full_name` split into `first_name` (`NOT NULL`) and `last_name`, with `full_name` answered `migrate`:

```sql
-- uncutsql-chain v1 <parent> <schema-hash>
-- uncutsql-decisions: {"decisions":[{"id":"…","resolution":{"action":"migrate"}}]}
BEGIN;
-- Expand
ALTER TABLE users ADD COLUMN first_name text;
ALTER TABLE users ADD COLUMN last_name text;
-- Fill: write the data step here.
-- users.full_name still holds the old values.
-- Contract
ALTER TABLE users ALTER COLUMN first_name SET NOT NULL;
ALTER TABLE users DROP COLUMN full_name;
COMMIT;
```

## Consequences

- Splits, joins, `NOT NULL` fills from data, enum value removal and custom conversions become possible.
- A migrated type change has no ADR 0042 guard; until [ADR 0049](0049-fit-guards-and-cost-preview.md) lands, the fill's values are protected only by the target column's own enforcement. Releases before then say so.
- **Why expand/fill/contract is the default plan.** The old column stays intact through the fill, so checks can compare old and new and constraints do not silently move with a rename. Column reuse gives that up, so it stays an explicit authored choice.

## Rejected alternatives

- **A stash table keyed by row.** Needs a key, which PostgreSQL tables may lack, and outlives nothing useful.
- **Temporary names on the new side.** The fill would write temporary names and contract would rename every new object; it only helps zero-downtime deployment, which is out of scope.
- **Merging an authored `UPDATE` into `ALTER … TYPE … USING`.** Same values, different observable behavior: `USING` fires no `UPDATE` trigger.
- **Generating the fill.** That is the value mappings question, deferred (roadmap, Later).
