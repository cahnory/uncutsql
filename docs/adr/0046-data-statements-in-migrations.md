# ADR 0046 — Data statements in migrations

**Accepted (2026-12-07).** This ADR decides which data statements a finalized migration may hold, how finalize identifies them and asks about the data they destroy, how down files are analyzed, and what `compact` and `adopt` do with data statements in history. It builds on [ADR 0045](0045-migration-drafts-and-finalize.md) (drafts and finalize, whose principles apply here). The [data migrations roadmap](../roadmaps/data-migrations.md) tracks implementation. Paths refer to `roadmap/data-migrations` at `69c426e9`.

## Context

- **Statement classes.** [ADR 0036 Decision 1](0036-script-semantics.md#decision-1--statement-classes) puts `INSERT`, `INSERT … SELECT`, `UPDATE`, `DELETE`, `SELECT` and PostgreSQL `LOCK TABLE` in the data class: checked against the structure at the statement, no structural effect. A statement the dialect does not parse is "not supported yet", a parse error.
- **SQLite parses** `INSERT [OR ROLLBACK] INTO t [(columns)] SELECT …`, `UPDATE t SET column = value, … [WHERE …]` and queries starting with `SELECT` (`libs/sqlite/src/codecs/data-statements.ts`), and resolves their names with `resolveDataStatement` (`libs/sqlite/src/data-resolution.ts:493`). No `DELETE`, no `INSERT … VALUES`, no `UPDATE … FROM`.
- **PostgreSQL parses** `INSERT INTO t [(columns)] <query>` and `LOCK TABLE t IN ACCESS EXCLUSIVE MODE` (`libs/postgresql/src/codecs/session-data.ts`). No `UPDATE`, `DELETE` or `INSERT … VALUES`, and no name resolution for data statements beyond temporary tables (`libs/postgresql/src/model/temporary-tables.ts`).
- **Driver allowlists.** The PostgreSQL driver allows DML only in the scratch guard forms (`libs/postgresql-driver/src/script.ts:158-191`, `:441`). The SQLite driver uses an authorizer (`libs/sqlite-driver/src/script.ts:16-61`) that denies transaction misuse, pragmas, attached databases and the history table, and does not deny DML. D1 and libSQL inherit the SQLite paths.
- **Compact.** SQLite compaction replays the prefix in memory and dumps every table's rows as `INSERT` (`libs/sqlite-driver/src/compact.ts:36`). PostgreSQL compaction writes no rows and its restore check compares row digests, so a prefix whose replay leaves rows fails compaction by table name ([ADR 0033 Decision 2](0033-postgresql-compact.md#decision-2--data), which defers the row form "when the protocol admits data statements").
- **Down files** are skipped by `check` and the editor ([ADR 0041, Standalone down files](0041-up-down-migration-files.md#standalone-down-files)).

## Decision 1 — Parser coverage

A finalized migration may hold only statements its dialect parses (ADR 0045 Decision 4.2). Coverage grows to the forms authors write for seeds, backfills and cleanups:

| Dialect                                      | Added forms                                                                                                                                                                                                                                        |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SQLite (D1, libSQL through the shared paths) | `DELETE FROM t [WHERE …]`; `INSERT [OR <verb>] INTO t [(columns)] VALUES (…), …` and `DEFAULT VALUES`; `UPDATE t SET … [FROM …] [WHERE …]`; `INSERT … ON CONFLICT … DO NOTHING \| DO UPDATE SET …`                                                 |
| PostgreSQL                                   | `UPDATE [ONLY] t [AS a] SET … [FROM …] [WHERE …]`; `DELETE FROM [ONLY] t [AS a] [USING …] [WHERE …]`; `INSERT INTO t [(columns)] VALUES (…), … \| DEFAULT VALUES`; `INSERT … ON CONFLICT … DO NOTHING \| DO UPDATE SET …`; `TRUNCATE [TABLE] t, …` |

1. `RETURNING`, `WITH` (CTEs), `MERGE` and PostgreSQL `DO $$ … $$` blocks stay "not supported yet". The `DO` refusal message says to write the statements directly, since the body is PL/pgSQL.
2. Each new form is name-checked against the structure at the statement (ADR 0036 Decision 3) and has no structural effect.
3. PostgreSQL gets data-statement name resolution equivalent to SQLite's `resolveDataStatement`: for each statement, the tables and columns it reads, writes or deletes from.
4. **Read and write sets.** Both dialects expose, per data statement, the tables read and written and the columns read and assigned. The disjoint-tables path ([ADR 0045 Decision 7](0045-migration-drafts-and-finalize.md#decision-7--stale-drafts-and-the-disjoint-tables-path)) and the checks below use them. An unresolved statement reports "every table".

PostgreSQL also parses the identity position copy `SELECT setval('<sequence>', last_value, is_called) FROM <sequence>` that the down tail re-creation writes ([ADR 0047 Decision 6 (j)](0047-migrate-answer-and-expand-fill-contract.md#decision-6--down)); no other top-level `SELECT`.

**Reporting (decided 2026-12-07).** Dialects report data statements through an optional `onDataStatement` callback in the options of `Dialect.toDatabaseSchema`, next to `onExternalUse`, because name resolution needs the structure at the statement, which only the replay has. The dialect calls it once per data statement it applies, in order, with a core `DataStatementUse`: `document` and `statement` (as in `ExternalUse`); `kind` (`insert`, `update`, `delete`, `truncate`, `query`, `lock`); `target` (the written table's `TableIdentity`, absent for `query` and `lock`); `overwrites` (the target's columns whose existing values the statement may replace: the `SET` columns of `UPDATE` and of `ON CONFLICT DO UPDATE`, "every column" for SQLite `INSERT OR REPLACE` and for a write that does not resolve, `[]` otherwise); `reads` and `writes`, each "every table" when a name of the statement does not resolve, otherwise `{ tables, columns }` with columns as `{ table: TableIdentity; column: string }`, `writes.tables` including deleted and truncated tables, and a view read reported with the tables its query reads, recursively; `print`, the dialect codec's encoding of the parsed statement, which is the canonical print of Decision 3; `condition`, the encoding of the statement's `WHERE` condition, absent without one, used only for question wording. Core hashes `print` and never parses it or `condition`. A dialect that parses data statements reports each one; `Dialect.statementKey?` is not added. The conversion's result and diagnostics do not depend on the callback.

## Decision 2 — Driver allowlists and dialects

1. The PostgreSQL driver allows, inside the transaction, every data form the dialect parses. The allowlist grows with the parser, never ahead of it. Data statements after `COMMIT` stay refused.
2. The SQLite driver's authorizer is confirmed by a native test to let `INSERT`, `UPDATE` and `DELETE` through, D1 and libSQL included.
3. **Experimental dialects** (MySQL, MariaDB, DuckDB) refuse authored data statements at finalize with "data statements are not supported yet for <dialect>". MySQL resumes per statement, which breaks non-idempotent DML, and evaluates `SET` left to right. Drafts themselves work there for structural edits.

   **Scope (decided 2026-12-07).** Until classification exists, a data statement in an experimental dialect's draft means any reported data statement, generated ones included, as in ADR 0045 Decision 7.4: finalize refuses a draft holding one, so a draft whose structural plan contains a generated copy (a DuckDB rebuild) cannot be finalized and that migration is generated without `--draft`. The direct `generate` path, whose statements are all generated, is not refused. MySQL and MariaDB parse no data statement, so strict replay refuses one as unparsed; DuckDB reports its parsed `INSERT` with `every table` reads and writes.

## Decision 3 — Statement identity

An answer is keyed by **(file, hash of the statement's canonical print, occurrence number among statements with the same print in that file)**.

- The canonical print is the dialect's codec encoding of the parsed statement. Whitespace, comments and moving the statement keep the key; an edit that changes the parsed statement changes it and re-asks, which is intended: the risk changed.
- Not the statement's index or byte range, which every insertion above would shift.
- Core receives the print from the dialect (`Dialect.statementKey?(ast)` or as part of the read/write sets) and never reads SQL text. Its first milestone confirms that every supported statement encodes canonically (two spellings of the same statement print identically); a form that does not is fixed in its codec.

**Key format (decided 2026-12-07).** A statement key is `<sha256 hex of the print>.<occurrence>`, the occurrence counted from 1 among the file's statements with the same print, in file order. The file, `up` or `down`, is recorded next to the key: the `file` field of `draft.decisions.json`, or the decisions line of that file.

## Decision 4 — Loss caused by the author's statements

1. A `DELETE`, a `TRUNCATE`, and an `UPDATE` (or `INSERT … ON CONFLICT DO UPDATE`) that assigns a column that **already holds content** need an answer, unless proven lossless. "Holds content" means the parent's data, or a value an earlier statement of this migration wrote: a sloppy `UPDATE` after a correct fill destroys the fill.
2. **Approximation until the data flow model** ([ADR 0048](0048-data-flow-model.md)): the first write to a column created in this migration needs no answer, since the column holds only its default; every later write to it in the same migration asks. Every `UPDATE` of a column that existed in the parent asks, conditional fills included. Replaced (2026-12-08, DMG-15) by the overwrite check on content of [ADR 0048 Decision 7](0048-data-flow-model.md#decision-7--the-checks-it-enables).

   **Created columns and earlier writes (decided 2026-12-07).** A column is created in this migration when its table and name are absent from the parent schema (for down, the post-up schema) and it is not the new name of a column, or a column of a table, renamed by a `rename` answer on that file's decisions line. A hand-written rename under a `drop` answer counts as created, since the answer already accepts the loss. A column already holds content from this migration when an earlier statement of the same file wrote it: an `UPDATE` or `ON CONFLICT DO UPDATE` assigning it, any `INSERT` into its table (inserted rows are content, defaults included), or a statement whose writes are `every table`. A `DELETE` or `TRUNCATE` always asks, on created tables too. An unresolved data statement asks one question saying it may write or delete anything.

3. **Answers.** One per risky statement: `{ "action": "accept" }`. There is no other answer: the alternative is to edit the draft. A "migrate" answer ([ADR 0047](0047-migrate-answer-and-expand-fill-contract.md)) covers the fill it implies.
4. **Wording.** Each question names the concrete risk: "statement 4 of draft.up.sql (`UPDATE users SET email = …`) overwrites `users.email` on every row matching `…`", or "on every row" without `WHERE`. Never a generic "possible data loss".
5. **Recording.** Answers are recorded on the decisions line of the file holding the statement (up or down), keyed as in Decision 3, before hashing.
6. **When questions go away.** Syntactic guards (`WHERE col IS NULL`, `WHERE col = <its default literal>`) stop asking with the overwrite check of ADR 0048; general implications need value domains (ADR 0048 slice 4). Nobody should expect fewer questions earlier.
7. **Question budget (exit criterion).** Answer fatigue is the main usability risk: habitual "yes" defeats "no guessing". The milestone that introduces these questions measures how many finalize asks on a corpus of realistic data migrations (seeds, backfills, cleanups, fills, in both dialects; the PostgreSQL adoption corpus is mostly DDL, so the corpus is assembled if needed), sets a cap per migration from that first measurement, and is not done while the corpus exceeds it.

   **Measurement (2026-12-08).** Questions per migration, up and down together, on [the corpus](../../libs/cli/tests/fixtures/data-corpus), as asserted by `libs/cli/tests/data-corpus.test.ts`.
   - SQLite, 13 cases: median 2, max 7. PostgreSQL, 14 cases: median 2, max 7. Re-measured with the overwrite check on content ([ADR 0048 Decision 7](0048-data-flow-model.md#decision-7--the-checks-it-enables)).
   - `cleanup-normalize-values`, 7 in both: seven `UPDATE`s of parent columns (trim, lowercase, empty to `NULL`, recode), one question each.
   - `mixed-purge-before-index`, 5 in both: three `DELETE`s and two `UPDATE`s of a parent column.
   - `cleanup-rename-status-values`, 4 in both: two recoding `UPDATE`s in up and their two reverses in down.
   - `seed-on-conflict-update` (3: the upsert, then a `DELETE` and an `UPDATE` in down) and `seed-on-conflict-ignore` (3: two inserts with a conflict clause, which are unmodeled, and a `DELETE` in down) come next.
   - A SQLite table rebuild written by hand asks one question per copy: its values are not recognized as unchanged. This adds one to `backfill-conditional`, `backfill-from-columns` and `backfill-update-from`, two to `fill-not-null-column` and, with the row-loss question below, two to `mixed-extract-table`.
   - `mixed-extract-table` (`SELECT DISTINCT`) and `cleanup-rebuild-derived-table` (a grouped copy) ask about the rows copied. Seeds into new tables ask nothing, as do PostgreSQL backfills guarded by `IS NULL`, keyed `UPDATE … FROM` and `NOT NULL` fills.
   - Cap (decided 2026-12-07): 7 questions per migration, up and down together.
   - The cap is an exit criterion of the test corpus, not finalize behavior: finalize has no threshold, warning or grouping of questions for users.
   - **Comparison with DMG-05 (2026-12-08).** DMG-05 measured median 1; SQLite 26 and PostgreSQL 27 questions. Split by kind, with the current counts from the test:
     - Kinds DMG-05 counted (overwrites, deletes and truncates): SQLite 26 → 23, PostgreSQL 27 → 24. The only case whose count went down is `backfill-conditional` (3 → 0 in both): its fills are guarded by `IS NULL` and no longer ask. `mixed-purge-before-index`'s `UPDATE` of `revoked` after an earlier overwrite now reads "changes" but is still an `UPDATE` of a parent column, so it stays in this group.
     - Kinds added since: SQLite 11, PostgreSQL 5. SQLite: 7 hand-written rebuild copies (DMG-14: `backfill-conditional`, `backfill-from-columns`, `backfill-update-from` one each, `fill-not-null-column` two, `mixed-extract-table` two), one row-loss question (DMG-14, `SELECT DISTINCT`), one update-multiplicity question (DMG-15, `mixed-extract-table`), two unmodeled conflict-clause inserts (`seed-on-conflict-ignore`). PostgreSQL: two row-loss questions (DMG-14, `mixed-extract-table` and `cleanup-rebuild-derived-table`), one update-multiplicity question (DMG-15, `mixed-extract-table`), two unmodeled conflict-clause inserts (`seed-on-conflict-ignore`). DMG-05 did not count the conflict-clause inserts (its `seed-on-conflict-ignore` was 1), so they are in this group.
     - Totals: SQLite 26 → 34 (23 + 11), PostgreSQL 27 → 29 (24 + 5); median 1 → 2 in both. The DMG-05 kinds went down; the totals are above DMG-05 because of the added kinds.

## Decision 5 — Down

1. Down is a real SQL file the author edits like up. A data-aware down (re-joining split columns, refilling a removed column) is authored SQL with its own questions: a column added in up is a possible loss in down.
2. **Down does not "restore" values from up.** Rows written since up would be overwritten. A stash never outlives its migration.

## Decision 6 — Down analysis

[ADR 0041, Standalone down files](0041-up-down-migration-files.md#standalone-down-files) is amended: a `.down.sql` file is analyzed against the schema after its up.

1. The matching up is found from the name: `NNNNNN.down.sql` → `NNNNNN.up.sql`, `draft.down.sql` → `draft.up.sql`. The post-up schema is the chain replayed through that up (`replayChain`), or, for a draft, the replay of the parent plus `draft.up.sql`.
2. `check` with a down path reports the down's diagnostics. The editor publishes them, with completion against the post-up schema. When the up cannot be found or replayed, the down keeps today's skip message, naming why.
3. A baseline down and an unavailable record get no analysis.

## Decision 7 — `compact`, `adopt` and schema files

1. **SQLite `compact`** is unchanged: replaying the prefix on an empty database and dumping rows already keeps seeded reference rows and drops nothing a one-time backfill of empty tables would have written.
2. **PostgreSQL `compact` writes rows.** The baseline holds the rows the replay leaves, as SQLite's does. The points ADR 0033 Decision 2 left open (`INSERT` or `COPY`, literal type fidelity, generated and identity columns, foreign-key order, trigger suppression while loading) are settled with native probes in the milestone that implements it, as an amendment to ADR 0033. Until then, the existing restore check keeps failing such a compaction by table name, which is safe.
3. **`adopt`** replays against empty tables, so it cannot prove a populated database already received a backfill. When the adopted range holds data statements, `adopt` lists those migrations and requires `--confirm-data` (like `--confirm-externals`): the user confirms the database already holds their effects. Without the flag it refuses. Until classification exists ([ADR 0048](0048-data-flow-model.md)), generated data statements (rebuild copies, guards) count too.

**With classification (decided 2026-12-07, planner, DMG-14).** For a dialect with `toDataFlow`, a migration counts when its up has a data flow or a `ColumnConverted` step that `classifyFlows` classifies authored. It is classified against the schema before it, the schema after it and its decisions line. A dialect without `toDataFlow` counts every data statement, as before. The refusal names those migrations as `Migrations hold authored data statements: …`; the rest of its message is unchanged.

4. **Data statements in schema files** keep [ADR 0036 Decision 2](0036-script-semantics.md#decision-2--schema-files): checked, no effect. Giving them a meaning (seeds) is out of scope.

## Consequences

- Seeds, backfills and cleanups become possible as data-only drafts as soon as Decisions 1–4 land.
- Authored writes are not fit-checked until [ADR 0049](0049-fit-guards-and-cost-preview.md) lands: they rely on the engine's own enforcement (PostgreSQL types, SQLite STRICT). Every release before then states it where data migrations are documented.
- The decisions line can grow long on data-heavy migrations; it stays one line.

## Rejected alternatives

- **Accepting parsed-but-unknown statements without questions.** A statement whose effect is unknown is treated as writing and deleting everything, which asks.
- **Keying answers by statement index.** Any insertion above re-asks everything.
- **A `guard` answer for `DELETE`.** Nothing to compare at apply: the author either means to delete or edits the draft.
- **Allowing `DO` blocks with an opaque body.** Every check would be blind to the idiomatic PostgreSQL backfill.
