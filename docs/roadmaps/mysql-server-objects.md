# MySQL server objects roadmap

## Goal and scope

After the [MySQL tables roadmap](mysql-tables.md), the [MySQL types and expressions roadmap](mysql-types-expressions.md) and the [MySQL schema objects roadmap](mysql-schema-objects.md), the MySQL dialect parses and models tables, types, expressions, views, routines, triggers and events. The objects of the instance around them do not parse: tablespaces, spatial reference systems, plugins, components, loadable functions, resource groups and servers. Real schemas name some of them: a general tablespace in `CREATE TABLE … TABLESPACE`, an `SRID` on a spatial column, a loadable function in a view, an engine or a full-text parser that a plugin provides.

This roadmap brings the MySQL report sections it owns to 100% parsed and 100% modelled, as [ADR 0070](../adr/0070-mysql-server-objects.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures:

| Section                                      | Forms             | Probes            |
| -------------------------------------------- | ----------------- | ----------------- |
| `Tablespaces`                                | counted at MYC-01 | counted at MYC-01 |
| `Spatial reference systems`                  | counted at MYC-01 | counted at MYC-01 |
| `Resource groups`                            | counted at MYC-01 | counted at MYC-01 |
| `Servers`                                    | counted at MYC-01 | counted at MYC-01 |
| `Loadable functions, plugins and components` | counted at MYC-01 | counted at MYC-01 |

The forms and probes are counted at MYC-01 from the MySQL report (`docs/syntax-coverage/mysql.md`). It also checks what earlier roadmaps record as written: the `TABLESPACE` table and partition option (tables roadmap) and the column `SRID` (types roadmap). MYC-01 lists any other probe of an earlier section blocked by a setup of these kinds.

Logfile groups, `ADD | DROP DATAFILE` and the other NDB Cluster forms are not a target: the pinned server refuses to run them, and the MySQL catalog leaves them out (ADR 0064 Decision 1.1, confirmed natively at MSC-05; ADR 0070 Decision 1.3). The dialect refuses them with an NDB wording, covered by unit tests.

This is the sixth grammar step of [ADR 0064 Decision 7](../adr/0064-mysql-full-grammar.md#decision-7--order-of-the-work), the counterpart of the PostgreSQL catalog objects roadmap (draft, PGC: `.local/chain/postgresql-catalog-objects/roadmap-postgresql-catalog-objects.md`).

Decided 2026-12-18 (Claude, under the user's delegation for the MySQL program; open to the user's review):

- **Every object here is an instance object.** MySQL keeps them per instance, not per database, so they follow the PostgreSQL roles and privileges decision for cluster objects (draft, PGP): replay keeps them in the cluster state, schema files refuse them (`UnmanagedClusterObject`), `DECLARE EXTERNAL` declares what each environment provides, `apply` checks it, `generate` never writes them (ADR 0070 Decisions 2 and 3).
- **Names are checked.** Tablespace names, SRIDs, engines, full-text parsers, plugins, components, resource groups and loadable functions resolve against built-in lists generated from 8.4.13.1, external declarations and the cluster state (ADR 0070 Decision 11).
- **A closed catalog of plugins and components,** with what each provides; unlisted ones are recorded as written and what they might provide is opaque, as PGC does for unlisted extensions and SQLite for unknown virtual table modules (ADR 0070 Decision 8).
- **Loadable function calls are typed by their `RETURNS` type,** with opaque values and the volatile-call rule (ADR 0070 Decision 9).
- **The driver runs these statements,** except `SET RESOURCE GROUP`; resumption learns to see instance objects (ADR 0070 Decision 10).
- **Forms the native server cannot run on macOS** are proven on `linux-x64` (ADR 0070 Open question 3).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when MySQL 8.4.13.1 accepts and runs it. A probe added to the catalog is checked on the engine first (`pnpm coverage:syntax --native`), on `linux-x64` when the form needs it (ADR 0070 Open question 3). Refusals mirror MySQL's, with its error numbers.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement, option or clause as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its class and its effect in replay and the cluster state. What cannot be known statically (libraries, data file directories, WKT, CPU numbers, what an unlisted plugin provides) is recorded as written or opaque; a check never passes because an effect is unknown.
4. **Instance objects stay out of the schema model.** `diff` ignores the cluster state and externals; `generate` writes none of these statements; generated migrations do not change.
5. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1); `UnmanagedClusterObject` refuses the desired state, not the statement.
6. **Shared before copied** (ADR 0064 Decision 3). The cluster state, the external declarations, the preflight and the catalog pattern are PostgreSQL's, in core where they are not PostgreSQL-specific.
7. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/mysql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise.
8. **Parser speed has a budget,** set at MYC-01 from `pnpm bench:dialects` and checked at MYC-07.
9. **No backward compatibility.** A changed message, AST shape, model key or external list replaces the old one.
10. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs; a probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner                    | Depends on | Deliverable                                                                       | Relative effort | Status  |
| ------ | ------------------------ | ---------- | --------------------------------------------------------------------------------- | --------------- | ------- |
| MYC-01 | Docs                     | —          | ADR 0070 accepted, speed budget, form counts, native checks                       | Low             | ⬜ Todo |
| MYC-02 | Core / MySQL / driver    | MYC-01     | Instance state, external declarations, preflight, driver allowlist and resumption | Medium          | ⬜ Todo |
| MYC-03 | MySQL                    | MYC-02     | Tablespaces (general and undo), checked tablespace names, NDB refusals            | Medium          | ⬜ Todo |
| MYC-04 | MySQL                    | MYC-02     | Spatial reference systems, checked `SRID`                                         | Low–medium      | ⬜ Todo |
| MYC-05 | MySQL / harness          | MYC-02     | Plugins, components, their catalog, loadable functions in typing                  | Medium–high     | ⬜ Todo |
| MYC-06 | MySQL / driver / harness | MYC-02     | Resource groups, `SET RESOURCE GROUP`, servers                                    | Low–medium      | ⬜ Todo |
| MYC-07 | Harness / all            | MYC-03..06 | Rejection probes, 100%, documentation, release                                    | Medium          | ⬜ Todo |

```mermaid
flowchart TD
    Y1[MYC-01 ADR 0070] --> Y2[MYC-02 Instance state, externals, driver]
    Y2 --> Y3[MYC-03 Tablespaces]
    Y2 --> Y4[MYC-04 Spatial reference systems]
    Y2 --> Y5[MYC-05 Plugins, components, loadable functions]
    Y2 --> Y6[MYC-06 Resource groups, servers]
    Y3 & Y4 & Y5 & Y6 --> Y7[MYC-07 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### MYC-01 — ADR 0070 accepted, speed budget, form counts, native checks

- [ ] Check ADR 0070 against the code: the table options and column attributes the tables and types roadmaps opened (`TABLESPACE`, `SRID`, `ENGINE`, `WITH PARSER`) and how they are recorded; `DatabaseSchema.environment`, `UnmanagedClusterObject` and the external tablespaces of PGP in core; MySQL externals and the preflight as the foundations roadmap left them; the driver allowlist and `resumption`. Correct "Code this relies on" where it is wrong.
- [ ] Count the forms and probes of each section this roadmap owns from the MySQL report, and the probes of earlier sections blocked by setups of these kinds. Write them into Goal and scope.
- [ ] Check what the `linux-x64` archive ships in `lib/plugin`: the libraries the plugin, component and loadable function probes need (`version_token.so`, `component_validate_password.so`, a library with an aggregate loadable function). A form whose library neither archive ships returns rescope (ADR 0070 Open question 3).
- [ ] Check natively on 8.4.13.1: that `INNODB_TABLESPACES` keeps no trace of the NDB-documented options InnoDB accepts (Decision 4.1); `CREATE OR REPLACE SPATIAL REFERENCE SYSTEM` on an SRID a column uses, with a changed definition (Decision 5.3); `DROP FUNCTION` of an unqualified name that is both loadable and stored, and of a qualified one (Decision 9.2); `CREATE FUNCTION … SONAME` with a native function's name (Decision 9.1); the result types of loadable calls, with the built-in loadable functions (Decision 9.3); loadable calls in `CHECK` and `DEFAULT` (Decision 9.3); resource group rules on `linux-x64` (Decision 6.1). Record the results in ADR 0070; if one contradicts a decision, return rescope.
- [ ] Complete the refusals table of ADR 0070 with the error numbers and messages of 8.4.13.1. A refusal no code of Decision 11 fits returns rescope.
- [ ] Record ADR 0070's open questions in its decisions, with the user's answers or the proposed ones.
- [ ] Confirm ADR number 0070 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [ ] If a finding contradicts a decision, return rescope.
- [ ] Mark ADR 0070 **Accepted** with the date, linking this roadmap.
- [ ] Record `pnpm bench:dialects` for MySQL and set the speed budget in `libs/mysql/DEVELOPMENT.md`, as the earlier MySQL roadmaps did.

**Acceptance:** ADR 0070 is Accepted, cites existing paths, records the native checks and the answers to its open questions; Goal and scope hold the counts; the baseline and budget are recorded.
**Depends on:** —
**Design:** ADR 0070, ADR 0064, this roadmap's invariants.

### MYC-02 — Instance state, external declarations, preflight, driver allowlist and resumption

Reuses PGP's `environment`, `UnmanagedClusterObject` and external tablespaces, ADR 0038's preflight and the MySQL externals of the foundations roadmap.

- [ ] Core: the MySQL kinds join `environment` (`spatialReferenceSystems`, `servers`, `loadableFunctions`, `plugins`, `components`, `resourceGroups`; `tablespaces` shared) and `DatabaseExternals` (ADR 0070 Decisions 2.3 and 3.2). PostgreSQL and SQLite refuse a model that holds a MySQL-only kind, as they refuse other foreign kinds.
- [ ] `UnmanagedClusterObject` for every environment statement in MySQL schema files (Decision 2.4).
- [ ] The `DECLARE EXTERNAL` forms of Decision 3.1, in the grammar, the language service (outline, completion) and the canonical print.
- [ ] Preflight: the driver checks each external a migration relies on (Decision 3.3), with the catalog reads of Decision 10.4; one error lists every mismatch with the migrations relying on it.
- [ ] Driver: the allowlist runs every statement of ADR 0070 Decision 1.1 except `SET RESOURCE GROUP`, refused before running (Decision 10.1). Resumption reads the instance objects the migration names and treats a change to the one statement `c + 1` names as that statement (Decision 10.2; shared with the foundations roadmap's resumption of data statements). `compact` refuses environment statements (Decision 10.3).
- [ ] The new codes of Decision 11.3 in `MigrationDiagnosticCode` and replay.

**Acceptance:** a native test runs a migration that creates a tablespace, fails after it, and resumes without running it again; a preflight test reports a missing external tablespace with the migrations that need it; schema files with an instance statement are refused with `UnmanagedClusterObject`.
**Depends on:** MYC-01
**Design:** ADR 0070 Decisions 2, 3, 10 and 11; PGP Decisions 2, 3 and 11; ADR 0038; ADR 0010 Decision 3.

### MYC-03 — Tablespaces (general and undo), checked tablespace names, NDB refusals

Reuses PGP-08's tablespace rules (`UndeclaredTablespace`, drop of a used tablespace, renames that follow).

- [ ] `CREATE TABLESPACE` with every option InnoDB runs, the NDB-documented options it accepts with no effect, name checks (Decision 4.1); `ALTER TABLESPACE` (`RENAME TO`, `AUTOEXTEND_SIZE`, `ENCRYPTION`, `ENGINE_ATTRIBUTE`, accepted options); `DROP TABLESPACE` refused while it holds a table (Decision 4.2).
- [ ] `CREATE`, `ALTER … SET ACTIVE | INACTIVE` and `DROP UNDO TABLESPACE`, the two built-in undo tablespaces, the rule of two active ones (Decision 4.3).
- [ ] Tablespace names in `CREATE TABLE`, `ALTER TABLE` and partition options resolve; `innodb_temporary` only for temporary tables (Decision 4.4); the "recorded as written" of the tables roadmap goes.
- [ ] The NDB forms of Decision 1.3, which the catalog leaves out, are refused by the dialect with the NDB wording; unit tests cover each.
- [ ] `extract` writes `DECLARE EXTERNAL TABLESPACE` for each non-built-in tablespace a table uses. Migration fixtures applied natively; `ENCRYPTION` forms with the setup run alone (Open question 3).

**Acceptance:** the coverage report shows `Tablespaces` covered and modelled; a native test drops a tablespace that holds a table and compares the refusal; a table on an undeclared tablespace is `UndeclaredTablespace` in replay.
**Depends on:** MYC-02
**Design:** ADR 0070 Decisions 1.3 and 4; PGP Decision 8.

### MYC-04 — Spatial reference systems, checked `SRID`

- [ ] `CREATE [OR REPLACE] SPATIAL REFERENCE SYSTEM [IF NOT EXISTS]` with every attribute, `DROP SPATIAL REFERENCE SYSTEM [IF EXISTS]`; `OR REPLACE` with `IF NOT EXISTS` refused; `IgnoredIfNotExists` over a different definition (Decision 5.1).
- [ ] The built-in SRID list, generated from 8.4.13.1 and checked by a native test; built-in systems replaced and dropped as the engine allows (Decision 5.2).
- [ ] Column `SRID` resolves; a used SRID cannot be dropped, and `OR REPLACE` follows the rule MYC-01 recorded (Decision 5.3); the "recorded as written" of the types roadmap goes.
- [ ] `extract` writes `DECLARE EXTERNAL SPATIAL REFERENCE SYSTEM` for each non-built-in SRID a column uses. Migration fixtures applied natively.

**Acceptance:** the coverage report shows `Spatial reference systems` covered and modelled; a native test creates a column on a created SRID, refuses its drop, and compares.
**Depends on:** MYC-02
**Design:** ADR 0070 Decision 5.

### MYC-05 — Plugins, components, their catalog, loadable functions in typing

Reuses the extension catalog pattern of ADR 0026 and PGC-02 (entries generated from the server, checked natively; unlisted names recorded as written), moved to core where it is not PostgreSQL-specific (ADR 0064 Decision 3).

- [ ] `INSTALL` and `UNINSTALL PLUGIN`, `INSTALL COMPONENT` with lists and the `SET` clause, `UNINSTALL COMPONENT` (Decisions 8.1 and 8.4).
- [ ] The catalog of plugins and components shipped with 8.4.13.1 Community, with their engines, full-text parsers, loadable functions, system variables and authentication plugins, generated on `linux-x64` and checked natively; unlisted ones recorded as written with opaque provisions (Decisions 8.2 and 8.3).
- [ ] Engines in `CREATE TABLE` and parsers in `WITH PARSER` resolve against the active ones and the catalog (`UndeclaredEngine`, `UndeclaredParser`; Decision 8.5).
- [ ] `CREATE [AGGREGATE] FUNCTION … SONAME`, `DROP FUNCTION` for loadable functions with the rule MYC-01 recorded; the built-in loadable functions generated from 8.4.13.1 (Decisions 9.1, 9.2 and 9.4).
- [ ] Typing and data flow: unqualified calls resolve native, loadable, stored; result types from `RETURNS`; `Opaque` values and the volatile-call rule; refused in generated columns and where MySQL refuses them (Decision 9.3). Uses reported to the preflight (Decision 9.5).
- [ ] `extract` writes `DECLARE EXTERNAL [AGGREGATE] FUNCTION`, `PLUGIN` and `COMPONENT` for what the managed objects use. Migration fixtures applied natively on `linux-x64`.

**Acceptance:** the coverage report shows `Loadable functions, plugins and components` covered and modelled; a typing test compares the result type of a view column calling a built-in loadable function with the server's; a table on an engine of an installed listed plugin replays, and on an unlisted plugin's engine replays with the name recorded.
**Depends on:** MYC-02
**Design:** ADR 0070 Decisions 8 and 9; ADR 0026; PGC Settled question 1.

### MYC-06 — Resource groups, `SET RESOURCE GROUP`, servers

- [ ] `CREATE`, `ALTER` and `DROP RESOURCE GROUP` with every attribute; built-in groups; priority ranges by type; VCPU specs recorded as written (Decision 6.1).
- [ ] `SET RESOURCE GROUP` with and without `FOR`, names checked, refused by the driver (Decisions 6.2 and 6.3).
- [ ] Harness: catalog items gain the platform condition of ADR 0070 Open question 3; resource group probes are proven on `linux-x64` and skipped on `darwin-arm64` with the reason.
- [ ] `CREATE SERVER`, `ALTER SERVER … OPTIONS`, `DROP SERVER [IF EXISTS]`, options recorded as written (Decision 7).
- [ ] Migration fixtures applied natively (servers everywhere, resource groups on `linux-x64`).

**Acceptance:** the coverage report shows `Resource groups` and `Servers` covered and modelled; a driver test refuses `SET RESOURCE GROUP` before running any statement.
**Depends on:** MYC-02
**Design:** ADR 0070 Decisions 6 and 7.

### MYC-07 — Rejection probes, 100%, documentation and release

- [ ] Rejection probes where a rule is easy to get too loose (the NDB forms stay out of the catalog, ADR 0064 Decision 1.1): `ALTER | DROP TABLESPACE … ENGINE` (a syntax error in 8.4), `CREATE OR REPLACE SPATIAL REFERENCE SYSTEM IF NOT EXISTS`, `INSTALL PLUGIN IF NOT EXISTS`, `CREATE SERVER IF NOT EXISTS`, `CREATE TABLESPACE` with the options in the wrong place, reserved words as names. Checked with `--native`.
- [ ] The sections of this roadmap read 100% parsed and 100% modelled, except listed exceptions; no rejection probe is accepted.
- [ ] `pnpm bench:dialects` is within the MYC-01 budget; `pnpm coverage:syntax` within its time budget.
- [ ] `libs/mysql/README.md` covers instance objects, external declarations, what replay checks and the known limits (libraries, data file directories, WKT, VCPU specs, unlisted plugins, passwords in server options, instance objects shared by every database); `libs/mysql/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match.
- [ ] Changesets for each changed package; `.changeset/mysql-server-objects-with-mysql.md` is `major`, with a `Breaking:` line per concern (AST, externals and cluster state, checked tablespace names, SRIDs, engines, parsers and loadable functions, driver allowlist and resumption).

**Acceptance:** `pnpm verify` passes; the sections of this roadmap read 100% parsed and 100% modelled in the MySQL report, with the listed exceptions.
**Depends on:** MYC-03, MYC-04, MYC-05, MYC-06
**Design:** ADR 0053, ADR 0055, ADR 0064, ADR 0070.

## Later, out of scope

- Accounts and privileges roadmap: accounts, roles, `GRANT` and `REVOKE` (on tablespaces and the other instance kinds too), the authentication plugins `IDENTIFIED WITH` names, resolved through this roadmap's catalog.
- Operational roadmap: `SET GLOBAL`, `SET PERSIST`, `RESET PERSIST`, `ALTER INSTANCE` (including `ROTATE INNODB MASTER KEY`), replication.
- `FEDERATED` tables, if a later decision makes them a target on a server started with the engine: PGC's foreign table rules and the `CONNECTION` server name check (ADR 0070 Decision 7.3).
- A native server with a keyring component on `linux-x64`, so that `ENCRYPTION` forms run natively.
- WKT checking for spatial reference system definitions; data file directory checks against `innodb_directories`.
- Instance management as its own subject, with its own files and commands, never mixed with schema files or generated migrations (as PGP's "Later" says for cluster management).
- The general opt-in for driver refusals (decision log, MCV B), for `SET RESOURCE GROUP` among others.
- NDB Cluster as a target.
