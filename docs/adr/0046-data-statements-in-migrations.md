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

## Decision 2 — Driver allowlists and dialects

1. The PostgreSQL driver allows, inside the transaction, every data form the dialect parses. The allowlist grows with the parser, never ahead of it. Data statements after `COMMIT` stay refused.
2. The SQLite driver's authorizer is confirmed by a native test to let `INSERT`, `UPDATE` and `DELETE` through, D1 and libSQL included.
3. **Experimental dialects** (MySQL, MariaDB, DuckDB) refuse authored data statements at finalize with "data statements are not supported yet for <dialect>". MySQL resumes per statement, which breaks non-idempotent DML, and evaluates `SET` left to right. Drafts themselves work there for structural edits.

## Decision 3 — Statement identity

An answer is keyed by **(file, hash of the statement's canonical print, occurrence number among statements with the same print in that file)**.

- The canonical print is the dialect's codec encoding of the parsed statement. Whitespace, comments and moving the statement keep the key; an edit that changes the parsed statement changes it and re-asks, which is intended: the risk changed.
- Not the statement's index or byte range, which every insertion above would shift.
- Core receives the print from the dialect (`Dialect.statementKey?(ast)` or as part of the read/write sets) and never reads SQL text. Its first milestone confirms that every supported statement encodes canonically (two spellings of the same statement print identically); a form that does not is fixed in its codec.

## Decision 4 — Loss caused by the author's statements

1. A `DELETE`, a `TRUNCATE`, and an `UPDATE` (or `INSERT … ON CONFLICT DO UPDATE`) that assigns a column that **already holds content** need an answer, unless proven lossless. "Holds content" means the parent's data, or a value an earlier statement of this migration wrote: a sloppy `UPDATE` after a correct fill destroys the fill.
2. **Approximation until the data flow model** ([ADR 0048](0048-data-flow-model.md)): the first write to a column created in this migration needs no answer, since the column holds only its default; every later write to it in the same migration asks. Every `UPDATE` of a column that existed in the parent asks, conditional fills included.
3. **Answers.** One per risky statement: `{ "action": "accept" }`. There is no other answer: the alternative is to edit the draft. A "migrate" answer ([ADR 0047](0047-migrate-answer-and-expand-fill-contract.md)) covers the fill it implies.
4. **Wording.** Each question names the concrete risk: "statement 4 of draft.up.sql (`UPDATE users SET email = …`) overwrites `users.email` on every row matching `…`", or "on every row" without `WHERE`. Never a generic "possible data loss".
5. **Recording.** Answers are recorded on the decisions line of the file holding the statement (up or down), keyed as in Decision 3, before hashing.
6. **When questions go away.** Syntactic guards (`WHERE col IS NULL`, `WHERE col = <its default literal>`) stop asking with the overwrite check of ADR 0048; general implications need value domains (ADR 0048 slice 4). Nobody should expect fewer questions earlier.
7. **Question budget (exit criterion).** Answer fatigue is the main usability risk: habitual "yes" defeats "no guessing". The milestone that introduces these questions measures how many finalize asks on a corpus of realistic data migrations (seeds, backfills, cleanups, fills, in both dialects; the PostgreSQL adoption corpus is mostly DDL, so the corpus is assembled if needed), sets a cap per migration from that first measurement, and is not done while the corpus exceeds it.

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
