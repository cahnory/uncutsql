# MySQL accounts and privileges roadmap

## Goal and scope

After the [MySQL schema objects roadmap](mysql-schema-objects.md) and the [MySQL server objects roadmap](mysql-server-objects.md), every object of a MySQL database is modelled, but not who may use it or whose privileges it runs with: accounts, roles, `GRANT`, `REVOKE`, `SET DEFAULT ROLE`, `SET ROLE` and `SET PASSWORD` do not parse, and `DEFINER` is recorded as written.

This roadmap brings the account sections of the [MySQL syntax coverage report](../syntax-coverage/mysql.md) to 100% parsed and 100% modelled, as [ADR 0071](../adr/0071-mysql-accounts-and-privileges.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures. Sections in scope, as MSC names them: `CREATE USER`, `ALTER USER`, `DROP USER and RENAME USER`, `Roles` (`CREATE ROLE`, `DROP ROLE`, `SET DEFAULT ROLE`, `SET ROLE`), `GRANT`, `REVOKE` and `SET PASSWORD`. Form and probe counts are counted at MYP-01 from the MySQL report. The roadmap also models the forms the earlier roadmaps leave to it: the `DEFINER` clauses of views, routines, triggers and events (ADR 0069), and the probes of every earlier roadmap whose setups create an account or a role, counted at MYP-01. With ADR 0071 open question 4 (a), it also models `SET GLOBAL | PERSIST | PERSIST_ONLY` of `partial_revokes` and `mandatory_roles`. It is the eighth step of [ADR 0064 Decision 7](../adr/0064-mysql-full-grammar.md).

It reuses the PostgreSQL roles and privileges roadmap (PGP) throughout: the core `environment` and `privileges` lists, the external-role preflight, `UnmanagedClusterObject`, the migration role without a name, introspection that maps the session's user. Where PGP has landed, MYP adds MySQL's kinds to its code; where it has not, MYP adds that code to core in PGP's shape, once for both (ADR 0064 Decision 3). MySQL has no owners, default privileges, cluster databases, `ALTER SYSTEM` or large objects, so this roadmap has fewer milestones than PGP.

Decided 2026-12-18 (Claude, carrying the PostgreSQL decisions under ADR 0064 Decision 2; open to the user's review):

- **Everything is modelled, sound before exact.** Each form has its class and its effect in replay; structural forms are compared by `diff` and written by `generate`, whose output stays byte-identical for schemas that use none of them (ADR 0071 Decisions 1 and 2).
- **UncutSQL manages the databases of its model.** Database-, table-, column- and routine-level privileges on them, and the `DEFINER` of their objects, are part of the schema model. Accounts, roles, role grants, `PROXY`, global and dynamic privileges are server objects: replay models them in the environment state, and `generate` refuses schema files that change them (`UnmanagedClusterObject`) (ADR 0071 Decision 2).
- **Accounts are external.** Schema files reference accounts through `DECLARE EXTERNAL ACCOUNT 'u'@'h'`; `apply` checks they exist. Every account reference resolves against the migration account (`CURRENT_USER`), MySQL's reserved accounts, external accounts and accounts created earlier in replay (ADR 0071 Decision 3).
- **Passwords are never kept,** only whether one is set, per factor; the driver masks them in its messages and refuses forms whose generated password or challenge a migration would lose (ADR 0071 Decisions 4.2 and 11).
- **Privileges outlive their object,** as in MySQL: the model keeps them across drops and renames, and `generate` revokes before drops and moves them across renames (ADR 0071 Decision 5).
- **`DEFINER` is checked like a PostgreSQL owner;** the default is the migration account, absent from the model (ADR 0071 Decision 7).
- **`SET ROLE` is modelled here and refused by the driver;** it changes no identity (ADR 0071 Decision 8).
- **Privileges do not change data flows.** Migrations run as one account (ADR 0071 Decision 10).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when MySQL 8.4.13 accepts and runs it. The syntax coverage catalog lists the forms; a probe added to it is checked on the pinned server first (`pnpm coverage:syntax --native`). Refusals mirror MySQL's, with its error numbers and messages.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown option, privilege or account clause as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay, and in `diff` and `generate` where it is structural. An account that does not resolve is refused; what only the server knows (passwords, authentication strings, plugins) is recorded as written or not kept, and no check passes because of it.
4. **Managed databases only.** `diff` and `generate` never create, alter or drop an account or a role, and never write a global, dynamic, proxy or role grant. Server state lives in `environment`, which canonical models drop.
5. **The migration account has no name.** A model holds the same definers and grants for every environment; the driver maps the session's `CURRENT_USER()` to the migration account when it compares.
6. **One language.** Replay refuses no statement because of the file it is in (ADR 0036 Decision 2.1); `UnmanagedClusterObject` is a managed-scope check of the desired state.
7. **Shared before copied.** Core lists, codes and the externals preflight are PGP's; MySQL adds its kinds to them, never a copy (ADR 0064 Decision 3).
8. **Generated migrations unchanged.** For schemas that use none of the new forms, generator output stays byte-identical; the demo's checks show it.
9. **No secret leaves a migration file.** No password or authentication string is kept in a model, a snapshot, a history row or a driver message.
10. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/mysql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise.
11. **Parser speed has a budget,** set at MYP-01 from `pnpm bench:dialects` and checked at MYP-06.
12. **No backward compatibility.** A changed message, AST shape, model key, core list or external declaration replaces the old one.
13. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs (checked with `--native`); a probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner                 | Depends on | Deliverable                                                          | Relative effort | Status  |
| ------ | --------------------- | ---------- | -------------------------------------------------------------------- | --------------- | ------- |
| MYP-01 | Docs                  | —          | ADR 0071 accepted, speed budget, form counts                         | Low             | ⬜ Todo |
| MYP-02 | Core / MySQL / driver | MYP-01     | Account references, external accounts, environment state, `DEFINER`  | Medium          | ⬜ Todo |
| MYP-03 | MySQL / driver        | MYP-02     | Accounts, roles, passwords, role grants, `SET ROLE`, server settings | High            | ⬜ Todo |
| MYP-04 | Core / MySQL          | MYP-03     | Privileges in the model, `diff` and `generate`; partial revokes      | High            | ⬜ Todo |
| MYP-05 | Driver                | MYP-04     | Introspection, extract, drift, preflight and replay databases        | Medium          | ⬜ Todo |
| MYP-06 | Harness / all         | MYP-02..05 | Rejection probes, 100%, documentation, release                       | Medium          | ⬜ Todo |

```mermaid
flowchart TD
    M1[MYP-01 ADR 0071] --> M2[MYP-02 References, externals, DEFINER]
    M2 --> M3[MYP-03 Accounts, roles, SET ROLE]
    M3 --> M4[MYP-04 Privileges, diff, generate]
    M4 --> M5[MYP-05 Introspection, extract, drift]
    M5 --> M6[MYP-06 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### MYP-01 — ADR 0071 accepted, speed budget, form counts

- [ ] Check ADR 0071 against the code: the state of PGP's core lists (`environment`, `privileges`, `DatabaseExternals.roles`, `UnmanagedClusterObject`) on `origin/main`; ADR 0065's externals and managed databases in the MySQL record; the `DEFINER` model of ADR 0069; `allowed`, `checkStatement` and the stop message of the driver; `inspectDatabase`. Correct "Code this relies on" where it is wrong.
- [ ] Count the forms and probes of the account sections in the MySQL report, and the earlier-roadmap forms whose setups create an account or a role or that name a `DEFINER`. Write the counts in Goal and scope and in ADR 0071 Context.
- [ ] Check natively on MySQL 8.4.13 the ten engine facts of ADR 0071 Context, and: name matching of `user@host` (case of user and host); `DROP USER CURRENT_USER()` and `RENAME USER CURRENT_USER()`; `REVOKE` on a dropped table's grant; columns privileges after a column rename and drop; routine privileges after `DROP` and recreate; the role-cycle refusal; an unknown dynamic privilege; what `INFORMATION_SCHEMA.*_PRIVILEGES` shows without `SELECT` on `mysql.*`; `partial_revokes` and escaped names. Record the results in ADR 0071; if one contradicts a decision, return rescope.
- [ ] Complete the refusal table of ADR 0071 Decision 12 with MySQL's error numbers and messages. A refusal no code fits returns rescope.
- [ ] Record the user's answers to ADR 0071's open questions.
- [ ] Confirm ADR number 0071 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [ ] Mark ADR 0071 **Accepted** with the date, linking this roadmap.
- [ ] Record `pnpm bench:dialects` for MySQL and set the speed budget in `libs/mysql/DEVELOPMENT.md`, as the earlier MySQL roadmaps did (at most 25% higher at MYP-06, both commits measured in one session).

**Acceptance:** ADR 0071 is Accepted, cites existing paths, records the native checks, the counts and the answers to its open questions; the baseline and budget are recorded.
**Depends on:** —
**Design:** ADR 0071, this roadmap's invariants; reuses PGP-01's checklist.

### MYP-02 — Account references, external accounts, environment state, `DEFINER`

- [ ] Core, reusing PGP-02: `DatabaseSchema.environment`, `DatabaseExternals.roles` and `UnmanagedClusterObject` in `checkManagedScope`, added in PGP's shape if PGP has not landed. MySQL account names as `user@host` in it (ADR 0071 Decisions 2.3, 2.4).
- [ ] `DECLARE EXTERNAL ACCOUNT 'user'[@'host']`: codec, model, language service (highlight, outline, completion) (Decision 3.1).
- [ ] Account references (`'u'@'h'`, `u`, `CURRENT_USER`, `CURRENT_USER()`, `USER()` where MySQL takes it) resolve as Decision 3.2; the reserved accounts generated from the pinned server and checked by a native test.
- [ ] `DEFINER` of views, routines, triggers and events (ADR 0069's key) resolves; `CURRENT_USER` is the absent default; `diff` compares it; `generate` writes `ALTER VIEW`, `ALTER EVENT` or a recreate (Decision 7).
- [ ] Driver, reusing PGP-02's preflight: external accounts are checked to exist before the migrations that rely on them (Decision 11.3).

**Acceptance:** unit tests for each resolution and refusal; the `DEFINER` forms of ADR 0069 read modelled in the report; a native preflight test with a missing external account; a native test applies a generated definer change.
**Depends on:** MYP-01
**Design:** ADR 0071 Decisions 2, 3, 7 and 12; ADR 0024; ADR 0038; PGP-02.

### MYP-03 — Accounts, roles, passwords, role grants, `SET ROLE`, server settings

- [ ] `CREATE USER` and `ALTER USER` with every option: authentication factors, plugins, `IDENTIFIED BY | WITH … BY | AS`, `RANDOM PASSWORD`, `INITIAL AUTHENTICATION`, `ADD | MODIFY | DROP nFACTOR`, `REQUIRE`, resource limits, password and lock options, `COMMENT`, `ATTRIBUTE`, `DEFAULT ROLE`, `IF [NOT] EXISTS`, `USER()`; passwords kept as "set" only (ADR 0071 Decisions 4.1 to 4.3).
- [ ] `DROP USER`, `RENAME USER`, `CREATE ROLE`, `DROP ROLE` with lists and `IF [NOT] EXISTS`; the definer refusal; the migration account refusal (Decisions 3.4, 4.5, 4.6).
- [ ] `SET PASSWORD` every form; `SET DEFAULT ROLE`; role grants and revokes with `WITH ADMIN OPTION`, `IF EXISTS`, `IGNORE UNKNOWN USER`; cycles refused (Decisions 4.3, 4.4).
- [ ] `SET ROLE` every form, active roles per document (Decision 8), reusing PGP-07's per-document state.
- [ ] As ADR 0071 open question 4 settles: `SET GLOBAL | PERSIST | PERSIST_ONLY` of `partial_revokes` and `mandatory_roles` in the server state (Decision 9).
- [ ] Driver: these forms join the allowlist; `SET ROLE` and the result-returning forms are refused before any statement runs; passwords and authentication strings are masked in stop messages and progress through `redactUrlMessage` (Decision 11.1, 11.2).

Registration forms (`INITIATE`, `FINISH` and `UNREGISTER`) are excluded under ADR 0071 Decision 1.6 and ADR 0064 Decision 1.1: the pinned community build lacks server-side WebAuthn and FINISH needs a live authenticator challenge/response. They are documented as exclusions, not positive or skipped coverage; the driver keeps its defensive refusal.

**Acceptance:** the report shows the accounts, roles and `SET PASSWORD` sections and the role forms of `GRANT` and `REVOKE` covered and modelled; the earlier-roadmap probes whose setups create an account replay their setups. A driver test per refused form; a native test where a failing `CREATE USER … IDENTIFIED BY` reports its statement with the password masked.
**Depends on:** MYP-02
**Design:** ADR 0071 Decisions 4, 8, 9 and 11; PGP-03; the SQLite `ATTACH` refusal (decision log, MCV B).

### MYP-04 — Privileges in the model, `diff` and `generate`; partial revokes

- [ ] Core, reusing PGP-05: the `privileges` list with MySQL targets by level and name; `diff` compares it (ADR 0071 Decision 5.1).
- [ ] `GRANT` and `REVOKE` of static privileges at each level they take, columns, routines, `ALL [PRIVILEGES]`, `WITH GRANT OPTION`, `REVOKE ALL PRIVILEGES, GRANT OPTION`, `IF EXISTS`, `IGNORE UNKNOWN USER`, `AS … WITH ROLE`; dynamic privileges and `PROXY` in the server state, the dynamic list generated from the pinned server (Decisions 5.3, 5.4).
- [ ] Database names as ADR 0071 open question 2 settles (Decision 5.7).
- [ ] Privileges outlive drops and renames; routine drops drop theirs (Decision 5.5).
- [ ] Partial revokes and restrictions under `partial_revokes` (Decision 6).
- [ ] `generate`: grants after creation, revokes before drops, revokes and grants around renames, routine grants after a recreate; `DanglingPrivilege` for the desired model (Decision 5.6). Migration fixtures applied natively, compared on the grant tables.

**Acceptance:** the report shows `GRANT` and `REVOKE` covered and modelled (with MYP-03). Native tests: grants survive a `DROP TABLE` and reach a new table of the same name, as replay predicts; a generated rename moves grants. The demo's checks show generated migrations unchanged.
**Depends on:** MYP-03
**Design:** ADR 0071 Decisions 5 and 6; PGP-05.

### MYP-05 — Introspection, extract, drift, preflight and replay databases

- [ ] `inspectDatabase` reads definers and the grants on managed databases from the four grant tables, mapping `CURRENT_USER()` to the migration account; grants on names without an object included; the fingerprint covers them. As ADR 0071 open question 6 settles, `apply` fails naming the missing `SELECT` (Decision 11.4).
- [ ] Extract writes `DEFINER`, `GRANT` and `DECLARE EXTERNAL ACCOUNT`; `adopt` compares them (Decision 11.5), reusing PGP-08.
- [ ] Replay databases (`adopt`, `compact`): stand-in locked roles for missing external accounts, dropped after the replay; `compact` refuses a range with environment statements (Decisions 3.1, 11.6).
- [ ] The README sections on extract, adopt and apply say that grants and definers are compared.

**Acceptance:** native tests: extract of a database with database, table, column and routine grants and named definers round-trips; `apply` reports a grant added outside UncutSQL as drift; two sessions with different migration accounts read the same snapshot.
**Depends on:** MYP-04
**Design:** ADR 0071 Decisions 3.1 and 11; ADR 0031, ADR 0032, ADR 0033; PGP-08.

### MYP-06 — Rejection probes, 100%, documentation and release

- [ ] MySQL rejection probes where a rule is easy to get too loose: privileges and roles mixed in one `GRANT`, a privilege at a level that refuses it (`FILE ON db.*`), a column list on `EXECUTE`, `WITH ADMIN OPTION` on a privilege grant, `IDENTIFIED BY` twice, an `ATTRIBUTE` that is not a JSON object, `DEFAULT ROLE` with `ALL` in `CREATE USER`, forms the manual's diagrams suggest that MySQL refuses. Checked with `--native`.
- [ ] The sections of this roadmap read 100% parsed and 100% modelled, and the earlier-roadmap forms modelled; no rejection probe is accepted.
- [ ] `pnpm bench:dialects` is within the MYP-01 budget; `pnpm coverage:syntax` within its budget.
- [ ] `libs/mysql/README.md` covers privileges, definers, `DECLARE EXTERNAL ACCOUNT`, the environment statements and `UnmanagedClusterObject`, passwords in migrations, and the known limits of ADR 0071 (the migration account has no name, privileges of the migration account not checked, grants of external accounts unknown); `libs/mysql-driver/README.md` covers the allowlist, refusals, masking, the grant-table access and drift; `libs/mysql/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README is current.
- [ ] Changesets for each changed package; the MySQL changeset is `major`, with a `Breaking:` line per concern (AST, external accounts, checked definers, grants and definers in `diff` and drift, driver allowlist and refusals, grant-table access).

**Acceptance:** `pnpm verify` passes; the sections of this roadmap read 100% parsed and 100% modelled in the MySQL report.
**Depends on:** MYP-02, MYP-03, MYP-04, MYP-05
**Design:** ADR 0053, ADR 0055, ADR 0064, ADR 0071; PGP-09.

## Later, out of scope

- Server management, as for PostgreSQL clusters: accounts, roles and server settings could enter UncutSQL's scope as a separate concern with its own files and commands, never mixed into a database's schema files or generated migrations.
- Operational statements roadmap (ADR 0072): `SHOW GRANTS`, `SHOW CREATE USER`, every other `SET`, `activate_all_roles_on_login`.
- Managed accounts, account names that differ by environment (a mapping), and privilege checks of the migration account.
- A `compact` baseline that carries environment statements.
- A deliberate opt-in for the driver's refusals (`SET ROLE`, `RANDOM PASSWORD`), designed once for every refusal (decision log, MCV B).
- MariaDB's account grammar (`IDENTIFIED VIA`, `SET ROLE` semantics), decided for MariaDB on its own.
