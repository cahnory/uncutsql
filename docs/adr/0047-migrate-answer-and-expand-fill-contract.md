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

**Answer shape (decided 2026-12-07).** `{ "action": "migrate" }` (that key only) is accepted on the removal questions of tables and columns and on both type-change questions (`type_change_loss`, `type_change_failure`). Enum type and enum label questions do not accept it until the PostgreSQL enum value question (DMG-10). On a type-changed column with both questions, a `migrate` on either answers both: the other may be absent, pending or `migrate`, and any other answer on it is refused as a conflict naming both question ids. The resolved document, and so the decisions line, records `migrate` on both. Once `migrate` is chosen, the prompt does not ask the other question. `--merge-decisions` carries `migrate` like any answer. Reason: Decision 1.1 (one `migrate` answers both) with a complete record on the decisions line.

**Carried to the dialect (decided 2026-12-07).** `resolveMigrationDecisions` puts each table or column removal answered `migrate` in a new optional `DatabaseDiff.migrations`: entries `{ table: TableIdentity; column?: string }` give the source identity and column name, like `DropGuard`. `planDatabaseMigration` copies it to `DatabaseMigration.migrations`. DMG-10 adds the enum label form `{ enum: TableIdentity; value: string }`. A type change answered `migrate` becomes a `TypeChangeAnswer` with `migrate: true` and neither `loss` nor `failure`, so no ADR 0042 guard and no fallback is generated. A removal answered `migrate` gets no drop guard. Until the dialects lay out expand, fill and contract (DMG-10, DMG-11), they ignore `migrations` and lower as today: the removal is a plain drop and the type change is the plain conversion. The author edits the draft. Reason: the dialect needs the answers to lay out the draft (Decisions 2 and 4), the way it already receives drop guards and type-change answers. These are fields of core's diff types, not new `Dialect` members.

**Generate (decided 2026-12-07).** When the resolved up decisions hold at least one `migrate`, `generate` writes the draft pair as it does with `--draft`, with the same refusals (an existing draft, a change of externals). After the drafted paths it prints one line per migrated subject, naming where its old values are (`users.full_name (removed, migrate)`, `users.age (type change, migrate)`, `table orders (removed, migrate)`), then the `finalize` hint. An experimental dialect refuses a `migrate` answer at `generate` with `data statements are not supported yet for <dialect>: answer the question another way`, because its drafts cannot hold the fill (ADR 0046 Decision 2.3). Generate's draft path runs the shared validation without the structural loss check of Decision 5, which a draft fails by design until it is filled. Finalize and the direct path run the check; on the direct path a failure is a generator bug.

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

**Amendment (2026-12-07, DMG-10 probes).** PostgreSQL 18.7, probes in `libs/postgresql/tests/native/expand-contract.ts`. The table's rows are extended as follows.

| Phase    | Added change kinds                                                                                                                                                                                                                                                                       |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expand   | new generated column, with its expression (relaxed: no `NOT NULL`)                                                                                                                                                                                                                       |
| Contract | `SET EXPRESSION` of an existing generated column, including one that reads a temporary or dropped column; drop of a primary key, then `DROP NOT NULL` on its columns, then the new key; drop of a foreign key on or referencing a changed column, then its re-creation after the new key |

- **New generated column.** Added before the fill over a relaxed column it holds `NULL`, and the fill's `UPDATE` recomputes it, so the fill can read it. With `NOT NULL` it cannot be added over unfilled rows. A stored expression that raises on the unfilled values (kept defaults included) aborts at expand; nothing is lost.
- **Existing generated column** (`STORED` or `VIRTUAL`). It follows a temporary rename, so it keeps computing from the old values and the old column cannot be dropped. `SET EXPRESSION` before the fill fails its `NOT NULL`; after the fill it rebinds to the new column. Contract therefore writes it even when its definition did not change, before the old column's drop.
- **Primary key.** Adding one makes its columns `NOT NULL`, so it cannot exist over a relaxed column, and a new table created with it is not relaxed. An existing key follows a temporary rename, does not hinder the fill's `UPDATE`, and refuses a second key until dropped. Dropping it keeps `NOT NULL`, which cannot be dropped while the key exists. Dropping one column of a composite key silently drops the whole key.
- **Foreign key.** It follows the rename of its referenced or referencing column, so one whose definition did not change is still dropped and re-created. The referenced old key and column cannot be dropped while it exists, and the new one cannot be created before the new key. Dropping the referencing column drops it. It stays enforced during the fill: a fill that remaps referencing values needs the author to move the drop to expand, as for `UNIQUE`.

**Triggers and foreign keys during the fill.** Existing triggers fire on the fill's `UPDATE` (an `updated_at` trigger runs); triggers created in contract do not. UncutSQL never disables triggers; the cost preview ([ADR 0049](0049-fit-guards-and-cost-preview.md)) reports them. SQLite rebuilds keep foreign keys off around the rebuild, as today.

## Decision 3 — Temporary names

1. Temporary names go on the **old** side: `age` is renamed to `__uncutsql_old_age` in expand and the new `age` is added. The fill writes final names and reads temporary ones. In PostgreSQL the old column's indexes and views follow the rename.
2. Columns, tables and enum types use the same scheme; constraint and index names of a renamed table that would collide are renamed with the same prefix. The `__uncutsql_` prefix is already reserved by the generator and the drivers.
3. A temporary name is only used when the new schema reuses the old name. A removed `full_name` migrated into `first_name` and `last_name` keeps its name until contract drops it.
4. A temporary name that already exists, or exceeds PostgreSQL's 63-byte limit, is a `generate` error naming the object. No numbered suffix, no hash.

**PostgreSQL column position (decided 2026-12-07, maintainer; replaces option A, the declare-last rule).** In PostgreSQL, a column retyped through a `migrate` answer, and a column re-added by an enum type rebuild (Decision 4), keeps its declared position. Up gets it through the same tail re-creation as down (Decision 6 item 2, (g) to (j)), from the first column whose position differs:

- the following kept columns are renamed to `__uncutsql_old_<name>`;
- they are added back in the declared order as copies (`ADD COLUMN … GENERATED ALWAYS AS (…) STORED`, then `DROP EXPRESSION`), so no trigger fires;
- what is attached to them is re-created;
- `NOT NULL` is set last;
- identities continue (Decision 6 (j));
- the temporary columns are dropped.

The declare-last rule and its `UnsupportedColumnPosition` refusal for retyped and rebuilt columns are removed. Cost: re-creating the tail rewrites every following column, which is a full table rewrite under an exclusive lock held until commit. Nothing extra happens when the column is already last. The cost preview (ADR 0049 Decision 7) shows this cost, and users get no choice between strategies.

Precisions (planner, 2026-12-08):

- ADR 0004's rule on added columns is unchanged. A column the migration adds (not retyped, not rebuilt) must still follow the table's last existing column, and kept columns copied in the tail count as existing. Otherwise `UnsupportedColumnPosition`.
- The column order check accepts a move of retyped and rebuilt columns to their declared position, and no other reordering.
- The `ColumnNumberLimit` warning of Decision 6 (h) applies to up's tail re-creation too.

## Decision 4 — Dialects

- **PostgreSQL**: expand uses `ADD COLUMN`, `RENAME`, `CREATE TYPE` for a replaced enum (the type rebuild: `ALTER TYPE … RENAME TO __uncutsql_old_<type>`, new type, columns added, fill, old columns and type dropped), which also unlocks enum value removal. `ALTER TYPE … ADD VALUE` is never used in a migration with a fill ([ADR 0045 Decision 4.3](0045-migration-drafts-and-finalize.md#decision-4--finalize-checks-in-this-roadmaps-first-slice)).
- **SQLite**: expand uses `ALTER TABLE … RENAME COLUMN` and `ADD COLUMN`, which only allows relaxed columns. Contract is the rebuild that would happen anyway: one rebuild, not two. The rebuild copy carries the filled columns and leaves the temporary ones out.

**SQLite (decided 2026-12-07).**

1. `ALTER TABLE [schema.]t RENAME [COLUMN] a TO b` joins the SQLite grammar, which schema files and migrations share: like `RENAME TO`, it parses and replays in both (one language: ADR 0036 Decision 2.1, roadmap invariant 2). Its static replay mirrors SQLite's own reference rewriting, as probed natively; where the replay cannot mirror a rewrite exactly, it refuses the statement with a diagnostic naming the dependent. It lowers to a `ColumnRenamed` data-flow step, and the language service gives it rename lifetimes (ADR 0036 Decision 3.2). Reason: this decision makes expand use `RENAME COLUMN`, and both alternatives (two rebuilds, temporary names on the new side) are excluded here and under Rejected. Fact: before this, the dialect rejected the statement (`libs/sqlite/src/codecs/alter-table.ts` had only `RENAME TO` and `ADD`, and `libs/sqlite/tests/conformance/rules.ts` expected rejection). This is the dedicated ADR that ADR 0016 Decision 8 requires, limited to drafts with a `migrate` answer. Without a `migrate` answer the SQLite lowering is unchanged byte for byte, and renames and drops of columns still arrive as rebuilds. Corrected 2026-12-07 (DMG-11-1-b): the first wording limited the statement to migrations, but the dialect has one grammar for both file kinds and ADR 0036 Decision 2.1 refuses no statement by file kind; a schema-file-only refusal would be a mode.
2. In a draft with a `migrate` answer, renames of kept columns and tables are written in expand (`RENAME COLUMN`, `RENAME TO`) so the fill writes final names, as the Decision 2 table requires. The contract rebuild then works from the final names.
3. New tables are created relaxed in expand: each column keeps its type, collation, default and generated expression, without `NOT NULL`, `CHECK`, `FOREIGN KEY`, `UNIQUE` or `PRIMARY KEY`. Table options are kept (`STRICT`), and a `WITHOUT ROWID` table keeps the `PRIMARY KEY` that SQLite requires. Contract rebuilds a new table once into its full definition when its relaxed form differs from that definition; a new table whose relaxed form equals its definition is not rebuilt. A fill that relies on a restriction of a new table (an `ON CONFLICT` target, rowid-alias identities) needs the author to move that restriction into expand, as Decision 2 says for `UNIQUE`. Reason: Decision 2 creates tables relaxed and puts restrictions after the fill. Writing the full definition in expand would make the fill satisfy the constraints immediately, which Decision 2 excludes.
4. New columns of existing tables are added with a relaxed `ADD COLUMN` (nullable, no `CHECK`, `REFERENCES`, `UNIQUE` or `PRIMARY KEY`, constant default kept). A column that SQLite cannot add relaxed (a non-constant default) is a `generate` error naming the column. An order the generator cannot satisfy is a `generate` error naming the two changes. A temporary name `__uncutsql_old_<c>` that already exists is a `generate` error naming it (Decision 3.4).
5. A new view goes in expand when every table it reads exists after expand, none of them is rebuilt in contract, and it reads no column that contract drops. Otherwise it goes in contract, after the rebuilds. New indexes and triggers go in contract, after their table's rebuild.
6. Contract holds exactly one rebuild per table that needs one. Its copy reads final names, carries the columns that expand added and the fill wrote, and leaves out temporary columns and columns removed with `migrate`. The phases are introduced by `-- Expand` and `-- Contract` comments, around the fill comment of Decision 2.

## Decision 5 — Interim structural loss check

Finalize checks every destructive structural statement in up and down (drop of a table, column, type or enum value; a narrowing or lossy type change; the drop of a temporary object). Each one must either:

- match an accepted answer (accept loss, guard, rename), or
- have its old data **read in an assignment before it is destroyed**: the old object appears on the value side of an `UPDATE … SET`, in the `SELECT` list of an `INSERT … SELECT`, or in an `INSERT … VALUES`, not merely in a `WHERE` or a bare `SELECT`.

This is a **presence** check. It cannot prove the data was carried (`last_name = substr(full_name, 1, 0)` passes); it catches an empty fill and a fill that only looks at the column. The question text of Decision 1.3 says so. [ADR 0048](0048-data-flow-model.md) replaces it with "the old data flows into a surviving column's content".

**Amendment (2026-12-08, maintainer), rebase and stale drafts only:** under a `migrate` answer on T.c, an authored conversion step on T.c (`ALTER COLUMN … TYPE … USING`) counts as T.c's fill for the structural loss check ([ADR 0050 Decision 1](0050-rebase-of-data-migrations.md#decision-1--classification-by-data-flow)). Every other loss check stays as it is.

**Implementation (decided 2026-12-07).** Only the dialect's replay knows which statement destroys what, and core never reads SQL. The check therefore reads the per-statement flows of `Dialect.toDataFlow` ([ADR 0048](0048-data-flow-model.md), DMG-13) and lands after it. Core checks each file on its own: up from the parent with up's decisions line, and down from the post-up schema with down's decisions line if it has one. It walks the flows in order and follows rename steps, temporary renames included, back to the file's starting schema.
(1) Destructive steps are: a table dropped, a column dropped, and a column converted with a dialect classification other than lossless. A type drop is checked through its columns. Steps on objects the same file created are not checked.
(2) A destructive step on a starting object passes in any of these cases: the file's decisions answer the object with accept loss (`drop`, `accept_loss`, a `fallback`), guard (`drop_if_empty`, `guard`, `accept_failure`) or `rename`; an earlier guard flow of the same file guards it (the dialect's own drop and type-change guard forms); or an earlier data flow of the same file reads it on an assignment's value side. A value-side read is a `Column` or an `Opaque` read inside an assigned value: `UPDATE … SET`, the `SELECT` list of `INSERT … SELECT`, `INSERT … VALUES`. A read only in a condition, a row source or a query does not count. A dropped table passes when each of its columns at that point passes.
(3) Any other destructive step is refused at its statement through `DiffDiagnostic`, for example `<file>: statement N drops users.full_name (answered migrate), but no earlier statement assigns a value read from it: write the fill, or answer drop`. The wording follows the step and the answer, or says there is no answer.
(4) An unmodeled structural statement (an `Opaque` step) is refused, naming the statement.
(5) A dialect without `toDataFlow` reports no step, so the check refuses every `migrate` answer, which `generate` already refuses there.

**Generated columns (decided 2026-12-07, maintainer, option A2).** A generated column holds no data of its own: it is a computation. The structural loss check never requires an answer or a read for it — not when it disappears with its table, not when it is rebuilt, not when it is dropped by hand. In PostgreSQL, `SET EXPRESSION` (including the phase 6a generation release) is a recomputation, not `Opaque`. Option B (a generated column passes only when its sources pass) was rejected: the loss of a source is already checked on the source itself, and SQL does not let a generated column reference a dropped source, so B's condition would always hold.

**Implementation (planner, 2026-12-07).**

(6) Core knows which columns are generated only from flows. The ADR 0048 vocabulary is amended for this.

- The check folds the structure steps of the files before the checked file with core's `generatedColumns`: the parent chain for up, the parent chain plus up for down. That gives the generated columns of the file's starting schema and what each reads.
- Inside the file it follows the steps.
- A destructive step on a generated column needs no answer and no read: one of its table's columns at a `TableDropped`, a `ColumnDropped`, or a `ColumnConverted`.
- A column that is not known to be generated is checked as data.

(7) A `ColumnConverted` whose types differ only by collation is not destructive.

(8) A `migrate` draft whose fill was not written is refused at finalize by this check.

(9) The drop-column question names the generated columns of the parent that read the dropped column, for example `Drop column "first" in public.person? Generated column "full" reads it.`, or `Generated columns "a", "b" read it.` when several do.

- generate computes it with the same fold over the parent chain's flows, and only when the diff removes a column and the dialect has `toDataFlow`.
- Information only: the same questions, ids, answers and check. Generated columns keep their own drop questions.

**Replaced (2026-12-07, DMG-14).** The checks on the net flow of ADR 0048 Decision 7 replace this check. They keep its refusals and codes, and require the old data to reach a surviving column's content.

## Decision 6 — Down

Down mirrors up: its own questions (a column added in up is a possible loss in down), and its own expand, fill and contract when one is answered `migrate`. Its answers go on the down file's decisions line ([ADR 0045 Decision 3.5](0045-migration-drafts-and-finalize.md#decision-3--drafts-are-ordinary-files)). Down never "restores" values from up.

**Mirror down (decided 2026-12-07, maintainer).**

1. Both dialects. Down mirrors up's answers, with a decisions line in the same format as up. `generate` asks no new question. For each subject answered `migrate` in up, it writes down as expand/fill/contract: a table or column removed by up is re-created without its constraints, the constraints come back in contract; a retyped column is retyped back; the fill is a comment, never a pre-filled conversion. What up added keeps its automatic drop guard. `generate` pre-fills down's decisions line in up's format `{id, table, column?, kind?, resolution}`; the default matches the SQL written (guard or migrate). For a down that accepts the loss, the author sets an entry to `drop` or `accept_loss` and removes the matching guard or fill. Down's ids are computed from up's resolved diff, inverted, renames included — not from a new target→parent diff. `finalize` validates down's line like up's: unknown or duplicate id, changed identity; a typo gets a clear message instead of "no answer". If the author changes a `rename` answer in up, the down ids that depend on it are refused as unknown, with a message saying why.
2. PostgreSQL. Down restores the parent's column order by re-creating only the table's tail, from the first column whose position differs: rename the tail columns to temporary names `__uncutsql_old_<name>`; add them back in the parent's order with their arrival type, copying values without `UPDATE` (`ADD COLUMN … GENERATED ALWAYS AS (…) STORED`, then `DROP EXPRESSION`) so no trigger fires; re-create what is attached to them (indexes, primary key, `UNIQUE`, `CHECK`, outgoing and incoming foreign keys, views, defaults, identity with `setval` on the sequence, generated columns, comments, grants, `UPDATE OF` triggers, policies); set `NOT NULL` last; drop the temporary columns. This covers reverse retypes and columns re-created in the middle of a table; once in place, the unavailable-down record is no longer used for a position problem. The data flow model must recognize this sequence as preserving the data, otherwise the structural loss check refuses dropping the temporary columns. 1600-column limit: PostgreSQL does not reuse dropped column numbers; `generate` reports a table approaching it; the way out is a full table rebuild the author starts on purpose. Up re-creates the tail the same way (Decision 3, amended 2026-12-07). SQLite is not concerned (the contract rebuild already restores the parent's order).

**Implementation (planner, 2026-12-07).**

(a) Down's decisions line holds `{"decisions":[…],"version":1}` (plus finalize's `statements`), one entry `{id, table, column?, kind?, resolution}` per answered question, without up's `before`/`after` snapshots: down's questions are computed from up's resolved diff, whose snapshots up's line holds. `generate` writes down's line only when up holds at least one `migrate` answer and down is not the unavailable record; every other generated down is unchanged byte for byte. An author may add the line to any down.

(b) Down's questions are those of up's resolved diff inverted, with the id functions of up's questions: a table up added gives a table removal question; a column up added gives a column removal question (for a table up renamed, source and target identities swapped); a column type change up made gives the type-change questions that the dialect's `typeChange.classify` of the inverted change asks; a label up added gives a label removal question. Candidates are the inverted diff's additions, as in up. Each question accepts the answers the same question accepts in up. Pre-filled defaults: `drop_if_empty` for a table or column up added (the automatic drop guard); `migrate` for every question of a column retyped with `migrate` in up. Questions without a pre-filled default (a label up added) are left out of the pre-filled line.

(c) Finalize (and the direct `generate` path, through the shared validation) validates down's line: every entry has an `id`; an unknown id, a duplicate id, an entry whose `table`, `column` or `kind` differs from its question's, or an answer the question does not accept is refused, naming the down file, `line 1` and the id. The message for a missing or unknown id lists down's question ids with their subjects and, when up's line holds a `rename` answer, says that down's ids follow up's renames and names them. An absent entry is not an error: the checks on the net flow still refuse an unanswered loss.

(d) Only subjects answered `migrate` are mirrored. A removal or a type change answered otherwise keeps down unavailable as today; a label up added keeps its current down.

(e) `planDownMigration` marks the plan it returns as a down with a new optional field `DatabaseMigration.down: { recreated: readonly MigratedSubject[] }`: the tables, columns and enum labels down re-creates because up removed them with `migrate`, named as the parent names them. It is a field of core's diff types, not a `Dialect` member. A dialect lays a down out in expand, fill and contract when `down.recreated` is not empty or a type change is answered `migrate`; the fill comment has one line per re-created subject (`-- public.users.full_name is re-created empty.`) and one per retyped column as in up.

(f) PostgreSQL: a label removed with `migrate` in up comes back in down through the same type rebuild (Decision 4), never `ALTER TYPE … ADD VALUE`; the rebuilt type's columns take their parent positions by the tail re-creation.

(g) Data flow (ADR 0048 Decision 2 amendment): a generated column's `content` is its expression as the dialect lowers it, at least a bare column reference of the same table, and `Opaque` over its table's other columns otherwise. In the net flow, a write to a column a generated column reads makes the generated column's content `Opaque` over its reads, and `ColumnMaterialized` ends its generation and keeps its content. The tail copy (rename to `__uncutsql_old_c`, `ADD COLUMN c … GENERATED ALWAYS AS (__uncutsql_old_c) STORED`, `DROP EXPRESSION`, drop of `__uncutsql_old_c`) therefore composes to `c`'s identity.

(h) 1600 columns: the PostgreSQL lowering adds a `-- WARNING:` line (`MigrationWarning` code `ColumnNumberLimit`) when a tail re-creation brings a table to 1400 or more column numbers counted from what `generate` sees: the before table's columns plus every column the migration adds to it, tail copies included. The message names the table and the count, says that columns dropped earlier also count, that PostgreSQL never reuses column numbers and stops at 1600, and that the way out is a full table rebuild started on purpose.

(i) The tail re-creation re-creates the attachments the schema model declares. The model holds no grants or row-level policies, so there are none to re-create; the native probes (DMG-10-9) record what PostgreSQL does to unmanaged ones.

(j) Identity continuation (planner, 2026-12-07, DMG-10-13 rescope). The schema model names an identity column's sequence `<table>_<column>_seq` and stores no other name; PostgreSQL names the sequence of an identity added while that name is taken `<table>_<column>_seq1` (probes, DMG-10-9). So that the down ends on the parent's schema, the tail re-creation of an identity column `c` of `t` renames the old sequence first and copies its position with the one top-level `SELECT` the dialect accepts. In expand, before the column renames: `ALTER SEQUENCE <schema>.t_c_seq RENAME TO __uncutsql_old_t_c_seq` (Decision 3's collision and 63-byte errors apply to this name and name the sequence). The column copy as in item 2. In contract, for the copy `c`: `SET NOT NULL`, then `ALTER TABLE … ALTER COLUMN c ADD GENERATED { ALWAYS | BY DEFAULT } AS IDENTITY (<parent options>)`, then `SELECT setval('<sequence>', last_value, is_called) FROM <old sequence>` (names schema-qualified outside `public`, as `nextval` defaults are written), then the drop of `__uncutsql_old_c`, which drops the old sequence. The new sequence takes the implicit name. An identity column cannot drop its `NOT NULL`, so before `SET NOT NULL` the old column's constraint is renamed to `__uncutsql_old_<constraint>` (Decision 3.2); otherwise the copy's is named `<table>_<column>_not_null1`.

- Replay, in migration documents only: `ALTER SEQUENCE s RENAME TO <name>` is accepted when `s` is the implicit sequence name of an identity column at the statement; the replay records the new name for that identity, and the record follows the column through renames. From then on the implicit name is free for the name-space and implicit-sequence collision checks. A document that ends while such a record remains is refused, since the model cannot hold a renamed identity sequence. Schema files refuse the form.
- The identity position copy `SELECT setval('<sequence>', last_value, is_called) FROM <sequence>` is accepted in exactly this shape. The first argument is a string literal naming a sequence, optionally schema-qualified. Both names must resolve at the statement to a declared sequence or to an identity sequence (by its implicit or recorded name), otherwise `UndeclaredSequence`. Every other top-level `SELECT` stays "not supported yet", and `setval` in an expression stays `UnsupportedSequenceFunction`. Schema files refuse it.
- It is reported through `onDataStatement` as kind `query`, with no target, overwrites `[]` and no writes. It reads the tables owning the two sequences (none for a sequence without an owner, `every table` when an owner does not resolve). Its print is its canonical encoding. `toDataFlow` lowers it to a `StructureFlow` with no step, like the generated `LOCK TABLE`: ADR 0048 does not model sequence positions. It asks no finalize question.
- The driver allows it inside the migration's transaction (ADR 0046 Decision 2.1) and refuses it after `COMMIT`.
- Rejected: renaming `t_c_seq1` back after the drop, which needs the model to predict PostgreSQL's choice of suffix; accepting any top-level `SELECT`, which goes beyond what the down needs.

**Probes (2026-12-07, DMG-10-9).** PostgreSQL 18.7, `libs/postgresql/tests/native/tail-recreation.ts` and `libs/postgresql-driver/tests/tail-recreation.native.test.ts`; table in [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#down-tail-re-creation-probes-adr-0047-decision-6).

- The copy keeps values and fires no trigger for `integer`, `numeric`, `text COLLATE "POSIX"`, `jsonb`, arrays, `timestamptz`, an enum and a `NOT NULL` domain; none is refused.
- Identity (`ALWAYS`, `BY DEFAULT`) continues from the old sequence's position with `setval`. `ADD GENERATED … AS IDENTITY` needs `NOT NULL` first (`55000`), so for an identity column `NOT NULL` precedes the identity. The new sequence is named `<table>_<column>_seq1` unless the old one is renamed first.
- Incoming foreign keys on a re-created primary key or `UNIQUE` are re-created and validate.
- Introspection reads the parent's column order despite the holes in `attnum`. Dropped numbers are not reused; a table rebuild numbers from 1 again.
- A `NOT NULL` set on the copy (also implicitly by a primary key) while the temporary column still has its own is named `<table>_<column>_not_null1`, which `extract` refuses; `DROP NOT NULL` on the temporary column first keeps the default name.
- An `UPDATE OF` trigger, a view, a generated column and a policy follow the temporary column and block its drop (`2BP01`) until dropped or re-bound; a policy therefore rolls the migration back. A column grant follows it and disappears with it.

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
