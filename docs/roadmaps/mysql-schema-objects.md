# MySQL schema objects roadmap

## Goal and scope

After the [MySQL tables roadmap](mysql-tables.md) and the [MySQL types and expressions roadmap](mysql-types-expressions.md), MySQL tables, types and expressions are complete, but the objects around them are not: databases take only a charset pair, views refuse `OR REPLACE`, `ALGORITHM` and `DEFINER`, and procedures, functions, triggers and events do not parse. The driver splits scripts at every `;`, so a compound body cannot even reach the server. Real MySQL schemas use all of them, usually behind the client's `DELIMITER` command.

This roadmap brings these report sections of the [MySQL report](../syntax-coverage/mysql.md) to 100% parsed and 100% modelled, as [ADR 0069](../adr/0069-mysql-schema-objects.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures:

| Section                                         | Forms                                   | Probes | Covered | Probes parsed | Probes modelled |
| ----------------------------------------------- | --------------------------------------- | ------ | ------- | ------------- | --------------- |
| `Databases`                                     | counted at MYO-01 from the MySQL report |        |         |               |                 |
| `Views`                                         | counted at MYO-01                       |        |         |               |                 |
| `Triggers`                                      | counted at MYO-01                       |        |         |               |                 |
| `Stored procedures and functions`               | counted at MYO-01                       |        |         |               |                 |
| `Events`                                        | counted at MYO-01                       |        |         |               |                 |
| `Compound statements: blocks and declarations`  | counted at MYO-01                       |        |         |               |                 |
| `Compound statements: flow control and cursors` | counted at MYO-01                       |        |         |               |                 |
| `Conditions and diagnostics`                    | counted at MYO-01                       |        |         |               |                 |

Compound statements are probed inside `CREATE PROCEDURE`. `DELIMITER` is client syntax and has no probe (ADR 0069 Decision 7); it is still parsed, formatted and honoured by the driver, with unit and native tests. It is the fifth MySQL grammar step of [ADR 0064 Decision 7](../adr/0064-mysql-full-grammar.md#decision-7--order-of-the-work), after the [PostgreSQL schema objects roadmap](postgresql-schema-objects.md) (PGO; on branch `roadmap/postgresql-schema-objects`), whose milestones it mirrors and reuses.

Probes whose setup or body belongs to a later roadmap stay blocked by setup, a parse error, or `NotModelledYet`, and are owned by that roadmap (ADR 0069 Decisions 1.2 and 12), counted at MYO-01:

- Accounts and privileges (MYP): probes whose setup creates an account to use as `DEFINER`, and bodies holding `GRANT`, `REVOKE` or account statements.
- Server objects (MYC): `ENCRYPTION 'Y'` if the pinned server needs a keyring component for it (otherwise it is not a target, ADR 0064 Decision 1.1).
- Operational (MYS): bodies holding `PREPARE`, `EXECUTE`, `DEALLOCATE`, `CALL` of a dynamic statement, `LOAD DATA`, `SET` of system variables, `HANDLER`, `SHOW` or transaction statements, until MYS parses them.

Expected at MYO-08: these eight sections read 100% parsed and 100% modelled, except the probes owned above. The report's overall figures are computed at MYO-01.

Decided 2026-12-18 (Claude, drafting under ADR 0064 Decision 2; open to the user's review):

- **Everything is modelled, sound before exact.** Every object kind is in the schema model, compared by `diff`, written by `generate`, read by the driver, and lowered in the data-flow model where it changes what data statements read or write (ADR 0069 Decisions 1 and 2, PG 0061 Decision 1).
- **Late binding, end resolution.** MySQL resolves bodies when they run and refuses no drop because of a view or body; replay accepts what MySQL accepts and, as SQLite's replay does, checks at the end of the document the references a drop or rename left dangling (ADR 0069 Decision 3).
- **Bodies are parsed, typed and canonical,** checked as MySQL checks them at `CREATE`, and stored as written (ADR 0069 Decision 6).
- **`DELIMITER` is accepted as tooling syntax outside the count;** compound bodies need none (ADR 0069 Decision 7).
- **Definers are recorded as written** in `mysql:definer`, for MYP to resolve (ADR 0069 Decision 2.3).
- **Every stored function call writes every table; triggers write every table; events have no data-flow effect** (ADR 0069 Decisions 9 to 11).
- **Events are a new core list** with `UndeclaredEvent` and `DuplicateEvent` (ADR 0069 Decision 11.1).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when MySQL 8.4 accepts and runs it. The MySQL catalog lists the forms; a probe added to it is checked on the pinned 8.4.13.1 server first (`pnpm coverage:syntax --native`). Refusals mirror MySQL's, with its error numbers and messages.
2. **Typed and canonical.** Every form, every body statement and `DELIMITER` parse to a typed AST node whose codec encodes it back canonically. No generic fallback reads a statement, option or body as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay, `diff`, `generate`, the driver and the data-flow model. An effect that cannot be known statically is `Opaque`, `opaque` or "every table"; a check never passes because a form is unknown.
4. **Late binding is the engine's.** Replay never refuses at a statement what MySQL accepts there; the end check of ADR 0069 Decision 3.3 is labelled stricter than the engine.
5. **One typing helper.** View queries, body expressions and routine signatures are typed by ADR 0068's helper.
6. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1); `DELIMITER` reads alike everywhere.
7. **The parser and the driver agree on statement boundaries** (ADR 0069 Decision 7.5), checked over every MySQL fixture.
8. **Generated migrations unchanged.** For schemas that use none of the new forms, generator output stays byte-identical. A property equal to MySQL's default is absent from the model.
9. **Shared before copied** (ADR 0064 Decision 3). Logic PGO put in `libs/postgresql` that is not PostgreSQL-specific moves to `@uncutsql/core` or `@uncutsql/codec` in the milestone that needs it, PostgreSQL's output byte-identical.
10. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/mysql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise and stays within its time budget.
11. **Parser speed has a budget,** set at MYO-01 from `pnpm bench:dialects` and checked at MYO-08 (ADR 0064 Decision 10).
12. **No backward compatibility.** A changed message, AST shape, model key, core list or driver contract replaces the old one.
13. **MariaDB keeps passing** (ADR 0064 Decision 9): its hooks refuse with "is not supported yet" what MariaDB does not accept or means differently.
14. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the server still runs; a probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner                 | Depends on     | Deliverable                                                 | Relative effort | Status  |
| ------ | --------------------- | -------------- | ----------------------------------------------------------- | --------------- | ------- |
| MYO-01 | Docs                  | —              | ADR 0069 accepted, speed budget, form counts, native checks | Low             | ⬜ Todo |
| MYO-02 | MySQL / driver        | MYO-01         | Databases                                                   | Low–medium      | ⬜ Todo |
| MYO-03 | MySQL / driver        | MYO-01         | Compound statements, `DELIMITER` and statement boundaries   | High            | ⬜ Todo |
| MYO-04 | MySQL / driver        | MYO-01         | Views, definers and end resolution                          | Medium          | ⬜ Todo |
| MYO-05 | Core / MySQL / driver | MYO-03, MYO-04 | Stored procedures and functions, calls in data flows        | Medium–high     | ⬜ Todo |
| MYO-06 | MySQL / driver        | MYO-03, MYO-04 | Triggers                                                    | Medium          | ⬜ Todo |
| MYO-07 | Core / MySQL / driver | MYO-03, MYO-04 | Events                                                      | Medium          | ⬜ Todo |
| MYO-08 | Harness / all         | MYO-02..07     | Rejection probes, 100%, documentation, release              | Medium          | ⬜ Todo |

```mermaid
flowchart TD
    O1[MYO-01 ADR 0069] --> O2[MYO-02 Databases]
    O1 --> O3[MYO-03 Compound statements, DELIMITER]
    O1 --> O4[MYO-04 Views, definers, end resolution]
    O3 & O4 --> O5[MYO-05 Procedures and functions]
    O3 & O4 --> O6[MYO-06 Triggers]
    O3 & O4 --> O7[MYO-07 Events]
    O2 & O5 & O6 & O7 --> O8[MYO-08 Rejection probes, 100%, release]
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### MYO-01 — ADR 0069 accepted, speed budget, form counts, native checks

Reuses PGO-01's checklist.

- [ ] Check ADR 0069 against the code as it is after MYE: the database, view and drop codecs and their named refusals, `database.ts` replay, `model/views.ts`, `model/namespaces.ts`, the lowering's `UnsupportedTrigger`, the driver's `split`, `allowed`, inspection and fingerprint, core's `functionKey` and lists, SQLite's `references.ts`. Correct "Code this relies on" where it is wrong.
- [ ] Count the forms and probes of the eight sections from the MySQL report; fill the Goal and scope table; list the probes owned by MYP, MYC and MYS with their counts.
- [ ] Check natively on 8.4.13.1, and record the results in ADR 0069; a result that contradicts a decision returns rescope:
  - late binding: a procedure, trigger and event body naming a missing table is created; `DROP TABLE` and `RENAME TABLE` under a view and a body succeed, and reading the view fails with 1356; a view naming a missing stored function fails at `CREATE` (Decision 3);
  - `NEW.missing` at `CREATE TRIGGER` fails with 1054; dropping a column a trigger uses succeeds (Decisions 3.2, 10.2);
  - the stored body text after `RENAME TABLE` is unchanged (Decision 6.2);
  - 1418 on the pinned server's defaults (Decision 8.4);
  - top-level `SIGNAL` of classes `01`, `02` and `45`, `RESIGNAL` outside a handler (Decision 6.6);
  - the `mysql` client's `DELIMITER` rules with the archive's `bin/mysql`: position, case, quoted argument, `\d`, a delimiter inside an unquoted identifier (Decision 7.2);
  - `READ ONLY` refused by `CREATE DATABASE`; `ENCRYPTION 'Y'` without a keyring component (Decision 4.1);
  - `ACTION_ORDER` after `FOLLOWS`, `PRECEDES` and a sibling drop; foreign-key cascades fire no trigger (Decision 10);
  - an `AT` event in the past with `NOT PRESERVE`; `DISABLE ON SLAVE` as stored; `ENDS` before `STARTS` (Decision 11);
  - every error number, SQLSTATE and message of the refusal table.
- [ ] Answer ADR 0069's open questions with the user's review, or record that the drafted answers stand.
- [ ] Confirm ADR number 0069 is free on `origin/main` and every `roadmap/*` branch.
- [ ] Mark ADR 0069 **Accepted** with the date, linking this roadmap.
- [ ] Record `pnpm bench:dialects` for MySQL and set the speed budget in `libs/mysql/DEVELOPMENT.md`, as PGO-01 did; record the `pnpm coverage:syntax` run time, and whether MySQL needs `Dialect.replayAfter` (PG 0061 Decision 16) to stay within it.

**Acceptance:** ADR 0069 is Accepted, cites existing paths, records the native checks; the counts, baseline and budgets are recorded.
**Depends on:** —
**Design:** ADR 0069, ADR 0064, this roadmap's invariants.

### MYO-02 — Databases

Reuses PGO-03's lifecycle and its driver refusal (PGO-03-7).

- [ ] `CREATE | ALTER {DATABASE | SCHEMA}` with every option: `[DEFAULT] CHARACTER SET`, `COLLATE`, `ENCRYPTION`, `READ ONLY` (ALTER only, if confirmed); `IF NOT EXISTS`; unnamed `ALTER DATABASE` on the default database (ADR 0069 Decisions 4.1, 4.4). `mysql:encryption` and `mysql:readOnly` keys, defaults absent; encryption inherited by later tables (Decision 4.2).
- [ ] Read-only databases refuse later statements on their objects (3989) and take no writes in data flows (Decision 4.3).
- [ ] `DROP {DATABASE | SCHEMA} [IF EXISTS]`: every object kind of the database goes with it; references other databases make to it fall under end resolution (Decisions 4.5, 3.3).
- [ ] `diff` and `generate`: database options with `ALTER DATABASE`; migration fixtures applied natively.
- [ ] Driver: introspection and fingerprint of `ENCRYPTION` and `READ ONLY`; the allowlist keeps databases; a migration that drops the connection's database or sets it `READ ONLY = 1` is refused before any statement runs, with a native test showing history and database unchanged (Decision 4.6).

**Acceptance:** the report shows `Databases` covered and modelled, except probes owned by MYC. A native driver test refuses a migration that runs `DROP DATABASE` of its own database.
**Depends on:** MYO-01
**Design:** ADR 0069 Decision 4; PG 0061 Decision 6.2.

### MYO-03 — Compound statements, `DELIMITER` and statement boundaries

Reuses PGO-06-4's body parsing (each body statement through the dialect's full statement rule) and the existing top-level codecs.

- [ ] Codecs for `[label:] BEGIN … END [label]`, `DECLARE` (variables with `DEFAULT`, conditions, `CONTINUE | EXIT` handlers for SQLSTATEs, error numbers, condition names, `SQLWARNING`, `NOT FOUND`, `SQLEXCEPTION`, cursors), local `SET`, `IF`, `CASE` (simple and searched), `LOOP`, `REPEAT`, `WHILE`, `ITERATE`, `LEAVE`, `RETURN`, `OPEN`, `FETCH [[NEXT] FROM]`, `CLOSE`, `SIGNAL`, `RESIGNAL`, `GET [CURRENT | STACKED] DIAGNOSTICS` with every item (ADR 0069 Decision 6.1). Probed inside `CREATE PROCEDURE`: the probes of the three compound sections parse once MYO-05's `CREATE PROCEDURE` lands, so this milestone tests through a minimal procedure codec it shares with MYO-05.
- [ ] Checks at `CREATE` as MySQL makes them: labels, declaration order and duplicates, undeclared variables, conditions and cursors, `RETURN` placement, statements refused in stored programs, in functions and in triggers (Decision 6.3). Local names before columns in body scopes (Decision 6.4).
- [ ] Top-level `SIGNAL`, `RESIGNAL` and `GET DIAGNOSTICS` with the classes and effects of Decision 6.6.
- [ ] `DELIMITER`: lexer and document grammar, a `Delimiter` AST node, `format` round trip with the terminator in force, no class, skipped by replay; `generate` and `extract` never write it (Decision 7).
- [ ] Driver: statement boundaries from the parser (or a scanner checked against it over every fixture), `DELIMITER` consumed, never sent; ADR 0010 Decision 3's refusals kept; a native test runs a migration with and without `DELIMITER` (Decision 7.5).
- [ ] Language service: completion and diagnostics inside bodies, local variables in scope.

**Acceptance:** compound bodies parse, check and format canonically; a migration file written for the `mysql` client with `DELIMITER //` applies through the driver natively; a file without `DELIMITER` applies the same.
**Depends on:** MYO-01
**Design:** ADR 0069 Decisions 6 and 7; ADR 0010 Decision 3; PG 0061 Decision 7.6.

### MYO-04 — Views, definers and end resolution

Reuses PGO-04 (views, check options, in-place replacement) and SQLite's end resolution (`libs/sqlite/src/references.ts`), moved to core if it is not SQLite-specific (invariant 9).

- [ ] `CREATE [OR REPLACE] [ALGORITHM = …] [DEFINER = …] [SQL SECURITY …] VIEW`, `ALTER VIEW`, `DROP VIEW [IF EXISTS] … [RESTRICT | CASCADE]` (ADR 0069 Decision 5). `mysql:algorithm`; updatability; 1368 on a non-updatable check-option view; 1352 on a temporary table; `ALTER VIEW` of a table 1347.
- [ ] `mysql:definer` for every kind of this roadmap, recorded as written, `CURRENT_USER` absent (Decision 2.3); the shared codec for `DEFINER = account` that MYO-05 to MYO-07 use.
- [ ] End resolution: drops and renames leaving a view or body reading a missing object are accepted; a later read of an invalid view is refused (1356); dangling references at the end of the document are reported at the breaking statement, view columns included (Decision 3.3).
- [ ] Check options in data flows keep `mayAbort` and record the checked conditions (Decision 5.4).
- [ ] `diff` and `generate`: `CREATE OR REPLACE VIEW` for a changed view, readers recreated only when a column they read changes (checked natively), every characteristic and definer written (Decision 5.7). Migration fixtures applied natively.
- [ ] Driver: reads `ALGORITHM` and `DEFINER` from `SHOW CREATE VIEW`, the definer absent when it is the connection's account; fingerprint follows; allowlist accepts `CREATE OR REPLACE`, `ALTER VIEW` and every characteristic prefix.

**Acceptance:** the report shows `Views` covered and modelled, except probes owned by MYP. A native test drops and recreates a table under a view in one migration.
**Depends on:** MYO-01
**Design:** ADR 0069 Decisions 2.3, 3 and 5; ADR 0021 (amended).

### MYO-05 — Stored procedures and functions, calls in data flows

Reuses PGO-06 (routine model, options as `definition` keys, `generate`, driver) and PGO-07-4 (`runCalls`, moved to core or codec if shared).

- [ ] Core: the routine key field of ADR 0069 Open question 2 (or its answer at MYO-01); PostgreSQL output byte-identical.
- [ ] `CREATE PROCEDURE | FUNCTION [IF NOT EXISTS]` with `DEFINER`, parameters, `RETURNS`, every characteristic in any order, bodies of MYO-03; `ALTER PROCEDURE | FUNCTION` characteristics; `DROP PROCEDURE | FUNCTION [IF EXISTS]` (Decision 8.2). Separate name spaces (8.1); 1418 under the server defaults (8.4); built-in names and argument counts (8.5).
- [ ] Calls of stored functions typed by `RETURNS`; every call in a data statement or a view it reads gives "every table" (Decision 9.1). `CALL` stays opaque.
- [ ] `diff` and `generate`: `ALTER` for characteristics, drop and create otherwise; routines after views (Decision 3.4). Migration fixtures applied natively.
- [ ] Driver: `inspect` and `extract` read routines from `information_schema.ROUTINES` and `PARAMETERS`, parse the stored body with the dialect; fingerprint; allowlist.

**Acceptance:** the report shows `Stored procedures and functions` and the three compound-statement sections covered and modelled, except probes owned by MYP and MYS. Data-flow tests: a query calling a stored function, a view reading one, each "may write anything".
**Depends on:** MYO-03, MYO-04
**Design:** ADR 0069 Decisions 6, 8 and 9; PG 0061 Decisions 7 and 8.

### MYO-06 — Triggers

Reuses PGO-08 (trigger lifecycle, `generate` ordering) and ADR 0027's driver pattern.

- [ ] `CREATE TRIGGER [IF NOT EXISTS]` with `DEFINER`, timing, event, `FOLLOWS | PRECEDES`; `DROP TRIGGER [IF EXISTS]`; schema, view and temporary-table refusals; `NEW` and `OLD` rules (ADR 0069 Decisions 10.1, 10.2).
- [ ] `mysql:actionOrder` as MySQL computes it; lifecycle with `DROP TABLE`, `RENAME TABLE`, `DROP DATABASE` (10.3, 10.4).
- [ ] Data flow: "every table" side writes on firing writes, `ON DUPLICATE KEY UPDATE` and `REPLACE` included; no trigger on cascaded rows; none on `TRUNCATE` (10.5).
- [ ] `diff` and `generate`: groups in order, drop and create for any change; the `UnsupportedTrigger` refusal goes. Migration fixtures applied natively.
- [ ] Driver: introspection from `information_schema.TRIGGERS`, fingerprint, allowlist.

**Acceptance:** the report shows `Triggers` covered and modelled, except probes owned by MYP. A native test checks `ACTION_ORDER` after a generated migration.
**Depends on:** MYO-03, MYO-04
**Design:** ADR 0069 Decision 10; PG 0061 Decision 10; ADR 0048 D2.

### MYO-07 — Events

Reuses PGO-08's event trigger list (core list, changes, procedures, refusal in other dialects).

- [ ] Core: the `events` list, `diff` comparison, `UndeclaredEvent` and `DuplicateEvent`; SQLite and PostgreSQL refuse models with events (ADR 0069 Decision 11.1).
- [ ] `CREATE EVENT [IF NOT EXISTS]` with every schedule, completion, state and comment; `ALTER EVENT` with every clause and `RENAME TO`; `DROP EVENT [IF EXISTS]` (11.2). No data-flow effect (11.5).
- [ ] Schedules as written; the driver compares constant schedules exactly and others by shape, and accepts the absence of ended `NOT PRESERVE` events (11.3, 11.4).
- [ ] `diff` and `generate`: `ALTER EVENT` in place, events last (11.6). Migration fixtures applied natively.
- [ ] Driver: introspection from `information_schema.EVENTS`, fingerprint, allowlist.

**Acceptance:** the report shows `Events` covered and modelled, except probes owned by MYP. A native test applies, alters and drops an event, and one whose schedule has ended reports no drift.
**Depends on:** MYO-03, MYO-04
**Design:** ADR 0069 Decision 11; PG 0061 Decision 10.3, 10.4.

### MYO-08 — Rejection probes, 100%, documentation and release

- [ ] Rejection probes where a rule is easy to get too loose: `ALTER VIEW` without `AS`, `DETERMINISTIC` in `ALTER FUNCTION`, `OR REPLACE PROCEDURE`, `ALTER TRIGGER`, `FOR EACH STATEMENT`, `RETURN` in a procedure, a handler before a variable, an end label without a begin label, `ON SCHEDULE` without `AT` or `EVERY`, `IF NOT EXISTS` on `CREATE VIEW`. Checked with `--native`.
- [ ] The eight sections read 100% parsed and 100% modelled, except the probes owned by later roadmaps; no rejection probe is accepted.
- [ ] `pnpm bench:dialects` within the MYO-01 budget; `pnpm coverage:syntax` within its budget.
- [ ] MariaDB's tests and native tests pass; its hooks refuse what MariaDB does not accept (ADR 0064 Decision 9).
- [ ] `libs/mysql/README.md` covers databases, views, routines, compound statements, `DELIMITER`, triggers and events, their data-flow effects and the known limits of ADR 0069 Decision 12; `libs/mysql/DEVELOPMENT.md`, `libs/mysql-driver/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; ADR 0009's out-of-scope list carries "superseded in part by ADR 0069" notes.
- [ ] Changesets for each changed package; the MySQL one is `major`, with a `Breaking:` line per concern (AST, core `events` and routine key, view options, driver split and allowlist).

**Acceptance:** `pnpm verify` passes; the eight sections read 100% parsed and 100% modelled in the MySQL report, with the listed exceptions.
**Depends on:** MYO-02, MYO-03, MYO-04, MYO-05, MYO-06, MYO-07
**Design:** ADR 0053, ADR 0055, ADR 0064, ADR 0069.

## Later, out of scope

- A warning (not a refusal) when a schema file defines the same view twice with `CREATE OR REPLACE` and the definitions differ (carried from the PGO roadmap; wanted by the user).
- Reading routine and trigger bodies for exact side writes instead of "every table".
- A language-service warning for body references to relations that do not exist at the end of the document (not checked by replay, ADR 0069 Decision 3.3).
- The `\d` short form of `DELIMITER`.
- MYP: definers and privileges checked; `DROP USER` of a definer. MYC: loadable functions, keyring components. MYS: `CALL`, prepared statements, `SET sql_mode` and `mysql:sqlMode`, `USE`, the event scheduler, `SHOW CREATE …`.
- ADR 0068: `/*! … */` executable comments that `mysqldump` wraps routines and triggers in.
- Experimental dialects (MariaDB-specific forms such as `CREATE OR REPLACE PROCEDURE`).
