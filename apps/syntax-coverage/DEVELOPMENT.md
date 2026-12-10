# Syntax coverage harness

`@uncutsql/syntax-coverage` is a private workspace package. It measures how much of each primary engine's grammar the dialects parse, with the goal of covering everything SQLite and PostgreSQL 18 accept. It writes [docs/syntax-coverage/sqlite.md](../../docs/syntax-coverage/sqlite.md) and [docs/syntax-coverage/postgresql.md](../../docs/syntax-coverage/postgresql.md).

UncutSQL's own `DECLARE EXTERNAL …` statements are not engine syntax and have no probes.

## Commands

- `pnpm coverage:syntax` (root) or `pnpm --filter @uncutsql/syntax-coverage report` writes both reports. It first checks the catalogs and runs every SQLite probe on `node:sqlite`, and stops on any mistake or failing probe.
- `pnpm coverage:syntax --check` exits with status 1 when a committed report differs from the regenerated one. The tests run it: regenerate and commit the reports whenever a catalog or a dialect's parser changes what parses.
- `pnpm coverage:syntax --native` also runs every PostgreSQL probe on the embedded PostgreSQL 18.7 server, then records the server version and the catalog digest in `catalogs/postgresql/native.json`. It refuses `UNCUTSQL_POSTGRES_URL`: some probes change cluster-wide state (`ALTER SYSTEM RESET ALL`, `ALTER ROLE CURRENT_USER`), so they run only on a throwaway cluster. The PostgreSQL report says whether the catalog changed since that check. Run it after changing the PostgreSQL catalog.
- `node src/validate.ts <sqlite|postgresql> <catalog module>` checks one catalog module while it is written: catalog mistakes, engine failures and the parse status of each form. It writes nothing.

## Method

- A **catalog** (`catalogs/<dialect>/`) lists the engine's syntax forms by section. A form is a statement, a clause, an option or one alternative of a rule, as the engine documentation names it, with a link to that documentation. Forms come from the engine documentation (SQLite's syntax diagrams, PostgreSQL's command synopses), never from what the dialect supports. A form the engine accepts and runs counts even when the documentation's prose omits it (`TREAT(x AS t)`, the `ANALYSE` spelling); a form its grammar accepts but it refuses to run (`MATCH PARTIAL`) does not.
- Each form has **probes**: example SQL, one per variant the grammar distinguishes (an optional keyword, an alternative spelling, a list). Every probe is valid on the engine after the form's `setup`, which only the engine runs.
- A probe exercises its form and otherwise uses the most basic syntax, so it fails to parse only because of that form. Expressions and query clauses are measured inside `CREATE VIEW … AS SELECT …`, types inside `CREATE TABLE`, so a missing top-level statement does not hide them.
- Each probe is parsed alone with the dialect's `parse`. Parsing is syntax only: the model can still refuse a parsed statement.
- A form is **covered** when all its probes parse, **partial** when some do, **missing** when none do. The headline share is the share of probes that parse.

## Catalog fields

See `src/catalog.ts`. `setup` runs before each probe and is never parsed. `cleanup` (PostgreSQL) runs on the admin database after each probe, for cluster-wide objects such as roles; their names start with `cov_`. `skipNative` gives the reason a probe cannot run on the engine here (a file path, an unavailable extension); the reports count those probes. No two probes of a catalog may have the same text.

## Layout

- `src/catalog.ts`: the catalog types and the catalog checks. `src/analyze.ts`: parsing and statuses. `src/render.ts`: the pure Markdown renderer. `src/sqlite-native.ts`, `src/postgresql-native.ts`: the engine checks. `src/report.ts`: the CLI. `src/validate.ts`: the per-module check.
- `catalogs/sqlite/`: the SQLite catalog. `catalogs/postgresql/`: `relations.ts` (tables, indexes, views, sequences, schemas, types, domains), `objects.ts` (every other object kind, privileges), `statements.ts` (queries, DML, transactions, session and maintenance statements), `expressions.ts` (lexical structure, expressions, operators, data types).
