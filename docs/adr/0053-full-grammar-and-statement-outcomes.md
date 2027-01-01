# ADR 0053 — Full grammar coverage and what a parsed statement does

**Accepted (2026-12-10)** ([SQLite grammar roadmap](../roadmaps/sqlite-grammar.md)). The goal for SQLite and PostgreSQL is to parse everything the engine accepts. This ADR decides what "parsed" means, what every parsed statement does once read, and how coverage is measured and grown. It amends [ADR 0036](0036-script-semantics.md) Decisions 1, 2 and 7. Experimental dialects are out of scope. Paths are relative to the repository root. [ADR 0077](0077-sqlite-attached-and-virtual-tables.md) amends Decisions 2 and 3 for `ATTACH`, `DETACH` and `CREATE VIRTUAL TABLE`.

## Context

- **Coverage is measured.** `apps/syntax-coverage` lists every syntax form of each engine with example statements (probes) proven valid on the engine, and parses each probe alone with the dialect ([SQLite report](../syntax-coverage/sqlite.md), [PostgreSQL report](../syntax-coverage/postgresql.md), [MySQL report](../syntax-coverage/mysql.md)). First measurement, every form weighted the same: SQLite 69.1% (431 forms), PostgreSQL 18 21.3% (1856 forms). MySQL 8.4's first report (MSC-07, 2026-12-19) covers 978 forms and reads **18.6% parsed and 18.1% modelled**: 401 of 2 458 positive probes parse and 392 are modelled, with 6 defects and 3 blocked by setup; 289 of the 325 rejection probes are refused.
- **Parsing and modelling are one step today.** A statement is either supported (parsed and given an effect by `toDatabaseSchema`) or "not supported yet", a parse error ([ADR 0036 Decision 1.2](0036-script-semantics.md#decision-1--statement-classes)). The exceptions are few: SQLite `CREATE TABLE … AS SELECT` parses and `toDatabaseSchema` refuses it, in schema files and migrations alike, and PostgreSQL likewise refuses some uses of statements it parses (for example on temporary tables).
- **Not every statement has a schema meaning.** Of the 1495 PostgreSQL forms not covered yet, 154 are privileges, roles, databases, tablespaces and cluster settings, and 181 are transactions, session settings, cursors, prepared statements, maintenance, `EXPLAIN`, `COPY`, `DO` and `CALL`. The other 1160 are structural forms, queries and expressions. On the SQLite side, pragmas and the database and maintenance statements (`ATTACH`, `DETACH`, `VACUUM`, `REINDEX`, `ANALYZE`) are 80 of the 136 forms not covered.
- **Promises this builds on.** The README promises that a form not covered yet "is rejected with a file, line and column, never ignored". ADR 0036 Decision 2.1: one language for schema files and migrations, no statement refused because of the file it is in. [ADR 0046](0046-data-statements-in-migrations.md#rejected-alternatives) refuses `DO` because its body hides every effect from the checks.
- **Classes today** ([ADR 0036 Decision 1](0036-script-semantics.md#decision-1--statement-classes)): structural, data, session and transaction, not supported yet. `SAVEPOINT`, `RELEASE`, `ROLLBACK`, `SET` and other pragmas are not supported yet, partly because `ROLLBACK` undoes structure.

## Decision 1 — What full coverage means

1. **Target.** Each dialect parses every form its engine accepts and runs, as the syntax coverage catalog lists them, documented in prose or not. A form the engine's grammar accepts but the engine refuses to run (`MATCH PARTIAL`) is not a target. UncutSQL's own `DECLARE EXTERNAL …` stays, as tooling syntax outside the count.
2. **Typed, canonical.** Every form parses to a typed AST node whose codec encodes it back canonically, as today. There is no generic fallback that reads an unknown statement as tokens. A fallback would accept what the engine refuses, could not be formatted, and would give no canonical print to key answers on ([ADR 0046 Decision 3](0046-data-statements-in-migrations.md#decision-3--statement-identity)).
3. **Measure.** The syntax coverage report is the measure. A form is done when all its probes parse, and the committed report shows it covered. A form added to a catalog is checked on the engine first (`pnpm coverage:syntax`, with `--native` for PostgreSQL).
4. **Not accepting more than the engine** is measured too. Catalog items gain optional rejection probes: statements the engine refuses, which the dialect must refuse. They are added where a dialect rule is easy to get too loose (reserved words, clause order, option combinations), not exhaustively.

## Decision 2 — Statement classes

ADR 0036 Decision 1 is amended. Every statement the dialect parses belongs to one class. The dialect classifies its own statements; core never sees SQL text.

| Class                   | Members                                                                                                                                                                                                                                                                                                                                                                                                                            | Effect in static replay                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Structural              | `CREATE`, `ALTER`, `DROP`, `RENAME` and `COMMENT ON` of objects that live in a database schema: tables, columns, constraints, indexes, views, materialized views, triggers, schemas, types, domains, sequences, functions, procedures, aggregates, operators, casts, collations, text search objects, policies, rules, statistics, publications, foreign data wrappers, servers, foreign tables, extensions; SQLite virtual tables | Changes the structure (ADR 0036 Decision 3), or is not modelled yet (Decision 3).          |
| Data                    | Every query and `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE`, with `WITH` and `RETURNING`; PostgreSQL `LOCK`, `REFRESH MATERIALIZED VIEW` (amended by ADR 0061 Decision 5.4)                                                                                                                                                                                                                                                  | Checked against the structure at the statement; no structural effect (ADR 0036, ADR 0046). |
| Session and transaction | `BEGIN`, `START TRANSACTION`, `COMMIT`, `END`, `ABORT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `ROLLBACK TO`, `SET TRANSACTION`, `SET CONSTRAINTS`, PostgreSQL `SET`, `RESET`, `SHOW`, SQLite `PRAGMA`                                                                                                                                                                                                                                | Decision 4.                                                                                |
| Operational             | `VACUUM`, `ANALYZE`, `REINDEX`, `CLUSTER`, `CHECKPOINT`, `EXPLAIN`, `COPY`, `LISTEN`, `NOTIFY`, `UNLISTEN`, `DISCARD`, `LOAD`, `PREPARE`, `DEALLOCATE`, cursors (`DECLARE`, `FETCH`, `MOVE`, `CLOSE`), prepared transactions                                                                                                                                                                                                       | Decision 5.                                                                                |
| Environment             | `GRANT`, `REVOKE`, `ALTER DEFAULT PRIVILEGES`, `OWNER TO`, `REASSIGN OWNED`, `DROP OWNED`, `SECURITY LABEL`, roles, databases, tablespaces, `ALTER SYSTEM`, subscriptions; SQLite `ATTACH`, `DETACH`                                                                                                                                                                                                                               | Not modelled yet (Decision 3), until an ADR decides whether UncutSQL manages them.         |
| Opaque                  | PostgreSQL `DO`, `CALL`, `EXECUTE`; SQLite `PRAGMA writable_schema`                                                                                                                                                                                                                                                                                                                                                                | Refused on purpose (Decision 6).                                                           |

A statement the dialect does not parse yet stays a parse error ending with "is not supported yet" (ADR 0036 Decision 1.2).

## Decision 3 — Parsed, not modelled yet

1. **A second outcome.** A parsed statement whose class or object kind the model does not handle yet fails in `toDatabaseSchema`, not in `parse`, with the diagnostic code `NotModelledYet`. It is located at its statement like every replay diagnostic (ADR 0036 Decision 3.3), and its message ends with "is not supported yet", so users see one wording for both limits: `CREATE DOMAIN public.email: domains are not supported yet`.
2. **Never ignored.** The statement is refused in schema files and migrations alike. Accepting it with no effect would drop the author's intent silently.
3. **What parsing still gives.** `format` prints the statement canonically. The language services highlight it, give its outline entry when it names an object, and complete inside it. Problems shows the `NotModelledYet` diagnostic at the statement instead of a parse error at a token.
4. **`verify`** treats `NotModelledYet` like a statement the parser does not read (ADR 0036 Decision 7.2, amended): a warning naming the file, the line and the form, and the structural check stops at that migration. It is a limit of UncutSQL, not a mistake of the author.
5. **Parsing can land before modelling.** A roadmap may make a whole area parse first and model it later, as long as each parsed form gets its class and its `NotModelledYet` refusal in the same change. Parse coverage and model coverage grow separately.

## Decision 4 — Session and transaction statements

1. **Boundaries** (`BEGIN` and its modes, `START TRANSACTION`, `COMMIT`, `END`, `SET TRANSACTION`, `SET CONSTRAINTS`) have no structural effect, as `BEGIN` and `COMMIT` have today.
2. **Rollback is modelled.** Static replay keeps the structure at each open `BEGIN` and `SAVEPOINT`. `ROLLBACK` and `ABORT` restore it at the matching `BEGIN`, `ROLLBACK TO` at the matching savepoint, and `RELEASE` drops the savepoint. A rollback without a matching start is a precondition failure (`UnmatchedTransaction`). Ignoring a rollback would replay structure the engine never keeps.
3. **Settings.** A setting that changes how later statements are read is modelled, or is `NotModelledYet` until it is: PostgreSQL `search_path` (name resolution) is the known case. Every other setting, and `SHOW`, has no structural effect. `PRAGMA foreign_keys` keeps its current rules. Each dialect's `DEVELOPMENT.md` lists the settings it models.

## Decision 5 — Operational statements

1. **Replay.** The names an operational statement uses are checked against the structure at the statement (`VACUUM t` needs `t`), as data statements are. It has no structural effect.
2. **Running them.** Whether a migration may run one is the driver's decision. A driver allows a form only once the dialect parses it, never ahead of it ([ADR 0046 Decision 2.1](0046-data-statements-in-migrations.md#decision-2--driver-allowlists-and-dialects)). A form that cannot run inside the migration transaction (`VACUUM`, `REINDEX CONCURRENTLY`) is refused before the migration runs, naming the statement, unless the driver has a path for it, as PostgreSQL concurrent indexes have.
3. **In schema files** they have no effect, as data statements (ADR 0036 Decision 2.2).

## Decision 6 — Opaque statements

`DO`, `CALL`, `EXECUTE` and `PRAGMA writable_schema` run code or rewrite the schema in a way no check can see. They parse, so formatting and the editor work, and replay refuses them with the code `OpaqueStatement` and a message saying what to write instead ("write the statements directly"). This is a refusal for correctness, kept after full coverage, not a "not yet".

## Decision 7 — Order of the work

1. **SQLite first**, in one roadmap: the generic `PRAGMA` rule, transactions and savepoints, `ATTACH`/`DETACH`, maintenance and `EXPLAIN`, top-level `VALUES` and `WITH`, the missing write clauses, `ALTER TABLE` (`DROP COLUMN` and the SQLite 3.53 constraint actions), and virtual tables. It is small enough to reach 100% and tests the method.
2. **PostgreSQL next**, in roadmaps ordered by what blocks real schemas (the [corpus report](../postgresql-corpus-report.md)): queries; `ALTER TABLE`; types and expressions; the other object kinds; operational and session statements. Each roadmap states which forms it parses only and which it models.
3. **Parser speed.** The grammar grows several times. Each roadmap records `pnpm bench:dialects` at its first and last milestone; its first milestone sets the budget it must stay within.

## Code this relies on

As of acceptance:

- **Classes and replay, SQLite.** `toDatabaseSchema` in `libs/sqlite/src/database.ts`: statements apply in source order; `BEGIN`, `COMMIT` and `PRAGMA foreign_keys` (`libs/sqlite/src/codecs/session-statements.ts`) have no structural effect; `transactionRules` raises `PragmaInTransaction` and `DataStatementOutsideTransaction`; `CREATE TABLE … AS` is `UnsupportedSchemaStatement`. A statement the grammar does not read fails in `libs/sqlite/src/unsupported-statement.ts`.
- **Classes and replay, PostgreSQL.** `toDatabaseSchema` in `libs/postgresql/src/database.ts`; `BEGIN`, `COMMIT` and `LOCK TABLE` are in `libs/postgresql/src/codecs/session-data.ts`.
- **Location.** `DiffDiagnostic` in `libs/core/src/diff.ts` has the optional `statement` and `document` indexes and no line; each dialect fills them with `statementLocation` (`libs/sqlite/src/documents.ts`, `libs/postgresql/src/documents.ts`), and `preconditionMessage` (`libs/cli/src/chain.ts`) prints the file and statement number.
- **`verify`.** `parseDocuments` and `replayChain` in `libs/cli/src/chain.ts` stop at the first file that does not parse; `verifyChain` in `libs/cli/src/apply.ts` turns it into the warning.
- **SQLite driver.** The authorizer in `libs/sqlite-driver/src/script.ts` allows one `BEGIN` and `COMMIT`; denies other transaction statements, savepoints, `ATTACH`, `DETACH`, and every pragma except `foreign_keys` off before and on after the transaction, `foreign_key_check`, and `quick_check` for `ALTER TABLE`. It filters actions, not forms: inside the transaction, what it does not deny runs whether the dialect parses it or not.
- **PostgreSQL driver.** The allowlist in `libs/postgresql-driver/src/script.ts` checks every statement before any runs; `CONCURRENTLY` index steps run after `COMMIT`.
- **Measure.** `apps/syntax-coverage` and `docs/syntax-coverage/`.

## Consequences

- The coverage reports can reach 100% while the model still refuses some statements by name. Model coverage has its own measure: the Modelled column of both syntax coverage reports, from replaying each probe with its setup, decided by [ADR 0055](0055-model-coverage.md).
- About a fifth of the missing PostgreSQL forms become cheap: they need a parser rule and a class, no model.
- Users of `format` and the editor gain immediately from parsed forms, even before they are modelled.
- `NotModelledYet`, `UnmatchedTransaction` and `OpaqueStatement` are new diagnostic codes in core.

## Rejected alternatives

- **A generic statement fallback** (any unknown statement read as a token list). Decision 1.2.
- **Accepting environment statements with no effect.** Grants, owners and roles written in a schema file would silently never reach the database, against the README's "never ignored".
- **Keeping "not supported yet" a parse error until a form is modelled.** It ties parse coverage to modelling, keeps formatting and the editor blind to those statements, and leaves the fifth of PostgreSQL that has no schema meaning blocked behind model work it does not need.
- **Treating `ROLLBACK` as having no effect.** Replay would keep structure the engine undid.
- **Refusing operational statements in schema files.** It would break ADR 0036's one language for schema files and migrations.
