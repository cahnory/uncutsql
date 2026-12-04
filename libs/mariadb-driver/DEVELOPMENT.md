# @uncutsql/mariadb-driver — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

MariaDB 12.3 LTS migration driver ([ADR 0012](../../docs/adr/0012-mariadb-target.md)). It is
`mysqlExecutor(mariadbProfile)` from `@uncutsql/mysql-driver`, which owns `mysql2`; this package
never imports `mysql2` (the boundary script enforces it).

## Progress at a glance

The checklist follows the driver slices of
[ADR 0012, Decision 8](../../docs/adr/0012-mariadb-target.md#decision-8--implementation-slices).

- [x] 9. Connection, introspection and fingerprint (DIA-11-14)
      ([record](../../docs/dialects-poc.md#dia-11-14-mariadb-driver-connection-introspection-and-fingerprint)).
- [x] 10. Execution and partial failure: apply, no-op, rollback, drift, lock,
      `migrationConformance` (DIA-11-15,
      [record](../../docs/dialects-poc.md#dia-11-15-mariadb-driver-execution)) and
      [partial-failure tests 1–9](#partial-failure-and-resumption) (DIA-11-16,
      [record](../../docs/dialects-poc.md#dia-11-16-mariadb-driver-partial-failure-and-resumption)).
- [ ] 11. CLI and end-to-end.

## Scope

The entry point exports `executor` (`apply`, `checkpoint`, `rollback`, `dialect: "mariadb"`),
`applyMigrations`, `rollbackMigration`, `parseTarget(target, env?)` and `redactTarget`.

## Driver profile

`src/profile.ts` holds `mariadbProfile`. Fields not listed are MySQL's.

| Field                | MariaDB's value                                                                                                                        | ADR 0012  |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `dialect`            | `@uncutsql/mariadb`'s `dialect.name` (`mariadb`) and `canonicalDatabaseSchema`                                                         | 35        |
| `targetScheme`       | `mariadb`                                                                                                                              | 5         |
| `passwordVariable`   | `UNCUTSQL_MARIADB_PASSWORD`                                                                                                            | 5         |
| `checkServerVersion` | `12.3.` prefix and `-MariaDB` in `VERSION()`                                                                                           | 33        |
| `session`            | the subset's mode; `SET NAMES … utf8mb4_uca1400_ai_ci`; mysql2 `charset` kept at `utf8mb4_0900_ai_ci` (P18); default lock wait `86400` | 7, 33, 34 |
| `systemDatabases`    | MySQL's four (P19)                                                                                                                     | 35        |
| `introspection`      | see below                                                                                                                              | 10, 26–28 |
| `fingerprint`        | see below                                                                                                                              | 26–29     |
| `trivia`             | `mariadbTrivia` from `@uncutsql/mariadb/tokens` (`/*M!` refused)                                                                       | 2         |
| `lock`               | wait timeout `31536000`, issued again while `0`; `SET STATEMENT max_statement_time = 0 FOR` (below)                                    | ADR 0039  |

**Introspection.**

- `parseColumnType` drops integer display widths (`int(11)`, `int(10) unsigned`) and `year(4)`;
  `tinyint(1)` is `boolean` (P6). Then MySQL's parser applies, so `zerofill` stays unsupported.
- `columnDefault` (P15): SQL NULL and the text `NULL` are no default; `current_timestamp([n])` on
  `datetime`/`timestamp` is `now`; a quoted string or a number is a literal; anything else is an
  expression.
- `STATISTICS` reads `IGNORED` as visibility (an ignored index is reported as an invisible index)
  and has no expression key parts; `TABLE_CONSTRAINTS` has no `ENFORCED`; `TABLES` skips
  `TEMPORARY` and joins `COLLATION_CHARACTER_SET_APPLICABILITY` on `FULL_COLLATION_NAME`, since
  `COLLATION_NAME` is `uca1400_ai_ci` for `utf8mb4_uca1400_ai_ci`.

**Fingerprint.** `check` reads `CHECK_CONSTRAINTS` alone (it has `TABLE_NAME`), without `LEVEL`,
which a migrated check reports differently from a created one. There is no `expression` kind.
`check` and `column` skip temporary tables. `column` and `view` are otherwise MySQL's.

## Execution and history

Execution is MySQL's executor unchanged: the same history and progress tables, the session-level
`GET_LOCK` (`uncutsql:` and 32 hex digits, 41 characters; P17: it survives DDL and `COMMIT`), the
unbounded wait for it (below), a 5 s table-lock wait, and statement-by-statement files with a progress row. The profile changes only:

- history rows are written with `dialect = 'mariadb'`, and a row with any other `dialect`
  (`mysql` included) makes the history "not a matching prefix", so a MySQL history is refused;
- `server_version` holds MariaDB's `VERSION()` (`12.3.4-MariaDB`);
- the snapshot and fingerprint are MariaDB's introspection and fingerprint (above).

### Waiting for the migration lock (ADR 0039)

The behavior and message are MySQL's (`@uncutsql/mysql-driver`'s DEVELOPMENT.md, "Locking"); the
profile's `lock` rules differ. Probes on MariaDB 12.3.4:

| Probe                                                           | Result                                                                                                    |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `GET_LOCK(name, -1)` on a held lock                             | refused: `NULL` at once, warning 1411 "Incorrect timeout value: '-1'"                                     |
| `GET_LOCK` under `max_statement_time = 1`                       | `NULL` after 1 s                                                                                          |
| `SET STATEMENT max_statement_time = 0 FOR SELECT GET_LOCK(…)`   | waits and returns `1`; the session value is unchanged                                                     |
| waiter's socket closed, or `KILL`ed, then the holder releases   | the waiter's session ends (within 1.5 s) and the lock stays free, also on a release right after the close |
| `KILL QUERY` of a waiter                                        | `NULL`, which fails the run                                                                               |
| client killed while its `ALTER TABLE` waits for a metadata lock | the server ends the statement within about 1 s, which frees the lock                                      |
| client killed while its copying `ALTER TABLE` runs              | the statement runs to its end, and its session keeps the migration lock                                   |

So a negative timeout is not supported, and the wait is one year, issued again.

## Partial failure and resumption

MySQL's resumption applies unchanged: progress row, forward and down resumption from the recorded
state, completion in the migration's own direction only, final verification, and the lock (P16:
each DDL statement commits, `ALTER` and `RENAME` are atomic, and the lowering drops tables one per
statement; P17: `GET_LOCK` survives DDL). ADR 0010's partial-failure tests 1–9 pass natively
through `StatementHook` (`@uncutsql/mysql-driver/testing`); none is omitted.

One profile field was added: `guard` (see `@uncutsql/mysql-driver`'s DEVELOPMENT.md). A failed
drop guard raises `ER_CONSTRAINT_FAILED` (4025, "CONSTRAINT \`g\` failed for \`db\`.\`t\`")
instead of 3819, and MariaDB has no `DROP CHECK`, so `mariadbProfile.guard` is
`{ drop: "dropConstraint", violationErrno: 4025 }`. Without it, test 8 stopped at the failed guard
as an ordinary statement and left the earlier guards in place.

Differences in the tests' expected text, not in behavior:

- a duplicate key is reported as `for key 'a'` (MySQL: `'t.a'`), and an unknown view column as
  `in 'SELECT'` (MySQL: `in 'field list'`);
- the fingerprint has a `default` entry for every column, so a column added during a stop lists
  `default <default>.z.extra` beside `table <default>.z` in the "differs" message.

## Open issues

- **Messages naming MySQL.** Three executor messages still say MySQL under MariaDB: the
  implicit-commit sentence of a stopped statement, the server-upgrade note of a fingerprint
  difference ("The server changed from MySQL …") and "adopt is not available for MySQL". They need
  neutral wording or a profile field in `libs/mysql-driver`.

- **Parenthesized constant defaults.** MariaDB stores `DEFAULT (1)` as `1` and `DEFAULT ('t')` as
  `'t'`, so they read back as literals while the desired model has an expression. No fixture
  declares one; a native test records the behavior.

Omitted foreign-key actions: `REFERENTIAL_CONSTRAINTS` reports them as `RESTRICT`.
`@uncutsql/mariadb`'s lowering profile sets `omittedAction: "RESTRICT"`, so the canonical form
matches; the driver folds nothing.

## Testing

`pnpm --filter @uncutsql/mariadb-driver check`. The first native run builds the pinned server
(see `@uncutsql/mariadb`'s DEVELOPMENT.md); with it cached, the native file takes about 100 s
(much of it the migration and table lock waits).

- `tests/target.test.ts`: target parsing, refusals, `UNCUTSQL_MARIADB_PASSWORD` and redaction.
- `tests/profile.test.ts`: the profile's values, version check, session statements, `COLUMN_TYPE`
  parser, default reader and statements, without a server.
- `tests/package.test.ts`: dependencies, no `mysql2`, and the five exports.
- `tests/native.test.ts` runs against the dialect's harness (`@uncutsql/mariadb/native-testing`):
  `UNCUTSQL_MARIADB=off` skips it, and `UNCUTSQL_MARIADB_URL` selects an external server. It
  checks the version, the executor's connection path (`checkpoint` on an empty database), the
  password variable, the session read-back (P2), `lower_case_table_names`, canonical live-model
  equality for every fixture of `@uncutsql/mariadb/conformance`, unsupported live objects,
  fingerprint stability, and execution: `migrationConformance` over the 14 corpus fixtures, apply
  with checkpoint resumption and a no-op re-apply, `dialect = 'mariadb'` history and refusal of
  other dialects, rollback to the empty database, structural and fingerprint drift, `GET_LOCK`
  across DDL and `COMMIT` (P17), the migration lock (concurrent applies, waits longer than 5 s, a
  statement time limit, interruption, a killed run), table-lock waits, and partial-failure tests
  1–9.
