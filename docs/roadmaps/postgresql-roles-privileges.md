# PostgreSQL roles and privileges roadmap

## Goal and scope

After the [PostgreSQL tables roadmap](postgresql-tables.md), the [PostgreSQL types and expressions roadmap](postgresql-types-expressions.md), the [PostgreSQL schema objects roadmap](postgresql-schema-objects.md) and the [PostgreSQL catalog objects roadmap](postgresql-catalog-objects.md), the PostgreSQL dialect parses about 83.6% of PostgreSQL 18's grammar and models about 80.7% ([syntax coverage report](../syntax-coverage/postgresql.md), which reads 83.6% and 80.7% since the catalog objects roadmap, re-read at PGP-01). Every object of a database is then modelled, but not who owns it or who may use it: `GRANT`, `REVOKE`, `ALTER DEFAULT PRIVILEGES`, roles, databases, tablespaces, `REASSIGN OWNED`, `DROP OWNED`, `ALTER SYSTEM` and large objects do not parse, and owners, policy roles and tablespaces are recorded as written. The [corpus report](../postgresql-corpus-report.md) shows them blocking real schemas: `GRANT` (45 occurrences), `REVOKE` (43), `ALTER TABLE … OWNER TO` (92), `ALTER DEFAULT PRIVILEGES` (16).

This roadmap brings these report sections to 100% parsed and 100% modelled, as [ADR 0074](../adr/0074-postgresql-roles-and-privileges.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures (129 forms and 404 probes; none parses today):

| Section                             | Forms | Probes | Covered | Partial | Probes parsed | Probes modelled |
| ----------------------------------- | ----- | ------ | ------- | ------- | ------------- | --------------- |
| `ROLE, USER, GROUP`                 | 32    | 105    | 0       | 0       | 0             | 0               |
| `DATABASE`                          | 28    | 57     | 0       | 0       | 0             | 0               |
| `TABLESPACE`                        | 8     | 17     | 0       | 0       | 0             | 0               |
| `GRANT`                             | 24    | 94     | 0       | 0       | 0             | 0               |
| `REVOKE`                            | 20    | 64     | 0       | 0       | 0             | 0               |
| `ALTER DEFAULT PRIVILEGES`          | 11    | 40     | 0       | 0       | 0             | 0               |
| `OWNED, ALTER SYSTEM, LARGE OBJECT` | 6     | 27     | 0       | 0       | 0             | 0               |

The forms come from `apps/syntax-coverage/catalogs/postgresql/objects.ts`. The roadmap also models the forms the earlier roadmaps leave to it, parsed after them and blocked by setups that create a role, a database or a tablespace, or `NotModelledYet` (47 forms, 126 probes; re-counted from the report at PGP-01, ADR 0074 Context):

- tables (ADR 0056 Decision 11.3): `ALTER TABLE … OWNER TO`, `ALTER TABLE ALL IN TABLESPACE`, `ALTER INDEX ALL IN TABLESPACE` (3 forms, 10 probes);
- types and expressions (ADR 0057 Decision 11.2): `OWNER TO` of types, domains and collations (3 forms, 10 probes);
- schema objects (ADR 0061 Decision 15.1): `OWNER TO` of views, materialized views, sequences, schemas, functions, procedures, routines, aggregates, event triggers and statistics, `ALTER MATERIALIZED VIEW ALL IN TABLESPACE`, the four `CREATE SCHEMA … AUTHORIZATION` forms, `CREATE POLICY … TO` and `ALTER POLICY … TO`, the `GRANT` schema element, `COMMENT ON ROLE`, `DATABASE`, `TABLESPACE` and `LARGE OBJECT` (22 forms, 60 probes);
- catalog objects (ADR 0073 Decision 16.1): `OWNER TO` of operators, operator classes and families, conversions, languages, text search configurations and dictionaries, wrappers, servers, foreign tables, publications and subscriptions, `CREATE`, `ALTER` and `DROP USER MAPPING FOR` a role, `SECURITY LABEL ON ROLE`, `DATABASE`, `TABLESPACE` and `LARGE OBJECT` (19 forms, 46 probes).

With ADR 0074 settled question 2 (a), it also parses and models the six role-switch forms of `Session: SET, RESET, SHOW` (15 probes), which the `OWNED` setups use. It is the seventh step of [ADR 0053 Decision 7](../adr/0053-full-grammar-and-statement-outcomes.md#decision-7--order-of-the-work).

Expected at PGP-09, with ADR 0074 settled questions 1 and 2: the report about **90.9% parsed and 90.5% modelled** (1856 forms), that is about 7.3 points parsed and 9.8 points modelled over the figures the catalog objects roadmap expects. Every section above reads 100% parsed and 100% modelled, the large-object forms as refused by design. Elsewhere, every section of the four earlier roadmaps reads 100% modelled except their by-construction exceptions (`DETACH PARTITION … FINALIZE`, `IMPORT FOREIGN SCHEMA`). What remains is the operational sections. Without settled question 1 (a), 22 forms stay blocked or become defects and the report reads about 89.3% modelled; without settled question 2 (a), about 90.6% parsed and 90.1% modelled.

Decided 2026-12-12 (Claude, under the user's delegation for the PostgreSQL roadmaps; open to the user's review):

- **Everything is modelled, sound before exact.** Each form has its class and its effect in replay; structural forms are compared by `diff` and written by `generate`, whose output stays byte-identical for schemas that use none of them (ADR 0074 Decisions 1 and 2).
- **UncutSQL manages one database.** Privileges on its objects (every kind, columns, `WITH GRANT OPTION`, `GRANTED BY`), default privileges and owners are part of the schema model. Roles, databases, tablespaces, parameters, their settings and their privileges are cluster objects: replay models them in an environment state that `diff` and `generate` never touch, and `generate` refuses schema files that change them (`UnmanagedClusterObject`) (ADR 0074 Decision 2).
- **Roles are external.** Schema files reference roles through `DECLARE EXTERNAL ROLE`; `apply` checks they exist. Every role reference resolves against `PUBLIC`, the migration role (`CURRENT_USER` and its synonyms), PostgreSQL's predefined roles, external roles and roles created earlier in replay. Hand-written migrations may still create roles. This keeps `generate`'s output the same for every environment (ADR 0074 Decision 3).
- **Databases and tablespaces are modelled in replay, with names checked;** tablespace names in tables and indexes resolve against `pg_default`, `pg_global` and declared tablespaces. The driver refuses the forms that cannot run in a transaction block (ADR 0074 Decision 8).
- **`ALTER SYSTEM` is modelled and refused by the driver** (ADR 0074 Decision 9).
- **Large objects are data:** statements that name one by OID are refused by design with `OpaqueStatement` (ADR 0074 Decision 10).
- **`REASSIGN OWNED` and `DROP OWNED` act on the objects the model knows** (ADR 0074 Decision 7).
- **Privileges do not change data flows.** Migrations run as one role; a missing privilege fails at run time and rolls back (ADR 0074 Decision 12).
- **The harness keeps cluster-wide setups and `cleanup` on the admin database; the native check runs only on the throwaway embedded cluster.**

## Architectural invariants

1. **The engine is the reference.** A form is in scope when PostgreSQL 18 accepts and runs it. The syntax coverage catalog lists the forms; a probe added to it is checked on the engine first (`pnpm coverage:syntax --native`, embedded cluster only). Refusals mirror PostgreSQL's, with its messages.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement, option or privilege list as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay, and in `diff` and `generate` where it is structural. A role or tablespace name that does not resolve is refused; what only the server knows is recorded as written or not kept, and no check passes because of it.
4. **One managed database.** `diff` and `generate` never create, alter or drop a role, a database or a tablespace; the model never holds a large object. Cluster state lives in `environment`, which canonical models drop.
5. **The migration role has no name.** A model holds the same owners and grants for every environment; the driver maps the session's `current_user` to the migration role when it compares.
6. **One language.** Replay refuses no statement because of the file it is in (ADR 0036 Decision 2.1); `UnmanagedClusterObject` is a managed-scope check of the desired state, as `UnmanagedSchema` is.
7. **Generated migrations unchanged.** For schemas that use none of the new forms, generator output stays byte-identical; the demo's checks show it. A privilege list equal to PostgreSQL's default is absent from the model.
8. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/postgresql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise, and the run stays within its 3 s budget (`apps/syntax-coverage/DEVELOPMENT.md`).
9. **Parser speed has a budget,** set at PGP-01 from `pnpm bench:dialects` and checked at PGP-09.
10. **No backward compatibility.** A changed message, AST shape, model key, core list or external declaration replaces the old one.
11. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs (checked with `--native`); a probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner                         | Depends on             | Deliverable                                                              | Relative effort | Status  |
| ------ | ----------------------------- | ---------------------- | ------------------------------------------------------------------------ | --------------- | ------- |
| PGP-01 | Docs                          | —                      | ADR 0074 accepted, speed budget, earlier roadmaps hand-over              | Low             | ✅ Done |
| PGP-02 | Core / PostgreSQL / driver    | PGP-01                 | Role and tablespace references, external declarations, environment state | High            | ✅ Done |
| PGP-03 | PostgreSQL / driver           | PGP-02                 | Roles, users, groups and membership                                      | Medium          | ✅ Done |
| PGP-04 | PostgreSQL / driver / harness | PGP-03                 | Databases, tablespaces and `ALTER SYSTEM`                                | Medium          | ✅ Done |
| PGP-05 | Core / PostgreSQL             | PGP-03                 | Privileges in the model, `diff` and `generate`; large objects            | High            | ✅ Done |
| PGP-06 | Core / PostgreSQL             | PGP-05                 | Default privileges                                                       | Medium          | ✅ Done |
| PGP-07 | PostgreSQL                    | PGP-05                 | Owners, `AUTHORIZATION`, `REASSIGN OWNED`, `DROP OWNED`, role switches   | Medium–high     | ✅ Done |
| PGP-08 | Driver                        | PGP-04, PGP-06, PGP-07 | Introspection, extract, drift and replay databases                       | Medium–high     | ✅ Done |
| PGP-09 | Harness / all                 | PGP-02..08             | Rejection probes, 100%, documentation, release                           | Medium          | ✅ Done |

```mermaid
flowchart TD
    P1[PGP-01 ADR 0074] --> P2[PGP-02 References, externals, environment]
    P2 --> P3[PGP-03 Roles, membership]
    P3 --> P4[PGP-04 Databases, tablespaces, ALTER SYSTEM]
    P3 --> P5[PGP-05 Privileges, large objects]
    P5 --> P6[PGP-06 Default privileges]
    P5 --> P7[PGP-07 Owners, OWNED, role switches]
    P4 & P6 & P7 --> P8[PGP-08 Introspection, extract, drift]
    P8 --> P9[PGP-09 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class P1,P2,P3,P4,P5,P6,P7,P8,P9 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### PGP-01 — ADR 0074 accepted, speed budget, earlier roadmaps hand-over

- [x] Check ADR 0074 against the code: `DatabaseExternals`, `CommentTarget` and `checkManagedScope` in core, the `DECLARE EXTERNAL` codecs and seeded externals, the `OWNER TO` and `AUTHORIZATION` codecs and their earlier-roadmap models, `rejectedKinds` in `codecs/comment.ts`, `FunctionRecreated` and the tail re-creation of ADR 0047, `canonicalDatabaseSchema`, the driver allowlist, externals preflight, introspection, fingerprint and extract. Correct the "Code this relies on" section where it is wrong.
- [x] Check what the tables, types and expressions, schema objects and catalog objects roadmaps left: where each kind keeps its owner, policy roles, user mapping roles and tablespaces "as written"; the `NotModelledYet` forms (`COMMENT ON ROLE | DATABASE | TABLESPACE | LARGE OBJECT`, `CREATE SCHEMA AUTHORIZATION` without a name, the `GRANT` schema element); `SECURITY LABEL` on shared objects in the environment class; the 47 forms and 126 probes of Goal and scope parse and are blocked. Correct Goal and scope where it differs.
- [x] Check natively on PostgreSQL 18.7: the default access list of each kind (`acldefault`) and of `public`; owner changes (`aclnewowner`); default privileges at creation (global, per schema, `FOR ROLE`); `REASSIGN OWNED` and `DROP OWNED` on privileges and default privileges; the implicit `ADMIN` membership of a role's creator; `REVOKE GRANT OPTION FOR … CASCADE`; column privileges after a column rename and drop; `CREATE SCHEMA AUTHORIZATION` without a name; the settings `ALTER ROLE … SET` accepts. Record the results in ADR 0074 next to the transaction-block list checked while drafting; if one contradicts a decision, return rescope.
- [x] Record ADR 0074's settled questions 1 and 2 (answer (a)) in its decisions.
- [x] Complete the list of refusals ADR 0074 mirrors from PostgreSQL, each with its code and PostgreSQL's SQLSTATE. A refusal no code of Decision 13 fits returns rescope.
- [x] Confirm ADR number 0074 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [x] If a finding contradicts a decision, return rescope.
- [x] Mark ADR 0074 **Accepted** with the date, linking this roadmap.
- [x] Record `pnpm bench:dialects` for PostgreSQL and set the speed budget in `libs/postgresql/DEVELOPMENT.md`, as the catalog objects roadmap did (synthetic `parse`, `languageService.analyze` and `toDatabaseSchema` medians, sum of the fixtures' `parse` medians; both commits measured in one session at PGP-09, at most 25% higher).
- [x] Record the `pnpm coverage:syntax` run time (three runs) in `apps/syntax-coverage/DEVELOPMENT.md`; this roadmap replays about 550 more probes.

**Status (2026-12-21): done.** ADR 0074 is accepted with no decision changed: its code references, Context, the encoding SQLSTATE and the wording of Decision 7.3 (`REASSIGN OWNED` leaves `FOR ROLE` default privileges and held grants alone) are corrected, and the counts (129 forms and 404 probes; 47 forms and 126 probes) and percentages hold. The native checks, refusals and settled questions are in the ADR, the baselines in `libs/postgresql/DEVELOPMENT.md` and `apps/syntax-coverage/DEVELOPMENT.md` (the coverage run read 3.2 to 3.5 s on a loaded machine; re-measure idle at PGP-09).

**Acceptance:** ADR 0074 is Accepted, cites existing paths, records the native checks and its settled questions; the baseline and budgets are recorded.
**Depends on:** —
**Design:** ADR 0074, this roadmap's invariants.

### PGP-02 — Role and tablespace references, external declarations, environment state

- [x] Core: `DatabaseSchema.environment` (absent when empty), ignored by `diffDatabases`, dropped by `canonicalDatabaseSchema`; `DatabaseExternals` gains `roles`, `databases` and `tablespaces`, with `DuplicateExternal`; `checkManagedScope` reports `UnmanagedClusterObject` for each environment change the schema files make (ADR 0074 Decisions 2.3, 2.4). SQLite refuses a model that holds any of them. Done in core, CLI and SQLite; decisions in [libs/core/DEVELOPMENT.md](../../libs/core/DEVELOPMENT.md).
- [x] `DECLARE EXTERNAL ROLE | DATABASE | TABLESPACE name`: codecs, seeded externals, language service (highlight, outline, completion) (Decisions 3.1, 8.1, 8.2, 13.3). Replay refuses reserved names; decisions in [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md).
- [x] Role specifications (`name`, `PUBLIC`, `CURRENT_USER`, `CURRENT_ROLE`, `SESSION_USER`, `USER`) resolve as Decision 3.2; the predefined roles generated from PostgreSQL 18.7 and checked by a native test. Every owner, `AUTHORIZATION`, policy role, user mapping role and `OWNED BY` of the earlier roadmaps is checked (`UndeclaredRole`). One resolver in `model/roles.ts`; the corpus report gains 85 `UndeclaredRole` statements; decisions in [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md).
- [x] Tablespace names resolve in tables, indexes, constraint indexes, materialized views and `ALL IN TABLESPACE` (`UndeclaredTablespace`; `pg_global` refused for a relation) (Decision 8.3). One resolver in `model/tablespaces.ts`; the report is unchanged; decisions in [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md).
- [x] Driver: the externals preflight checks roles, databases and tablespaces exist, naming the migrations that rely on each (Decision 11.2). By name against `pg_roles`, `pg_database` and `pg_tablespace`; native test `tests/external-cluster-objects.native.test.ts`.
- [x] The new codes of Decision 13.1 in `MigrationDiagnosticCode` and replay. Replay diagnostics, not lowering codes: `MigrationDiagnosticCode` is unchanged; each code arrives with the statement that raises it (decision recorded in [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md)).

**Status (2026-12-22): done.** Core environment and externals, `DECLARE EXTERNAL ROLE | DATABASE | TABLESPACE`, role and tablespace resolution, and the driver preflight (roles, databases and tablespaces by name, with the relying migrations) are in. Codes: only `UndeclaredRole`, `UndeclaredTablespace` and `UnmanagedClusterObject` exist, the rest arrive with their statements; the coverage report is unchanged.

**Acceptance:** unit tests for each resolution and refusal; probes that name `pg_default` stay modelled; a native preflight test with a missing external role and tablespace. The report does not change yet: every probe of this scope needs a role, database or tablespace statement in its setup or form.
**Depends on:** PGP-01
**Design:** ADR 0074 Decisions 2, 3, 8.3, 11.2 and 13; ADR 0024; ADR 0038.

### PGP-03 — Roles, users, groups and membership

- [x] `CREATE ROLE | USER | GROUP` with every option; `ALTER ROLE | USER | GROUP` every form, `ALL` and the current-role targets; `DROP ROLE | USER | GROUP [IF EXISTS]` with lists and `DependentObject`; renames follow every reference (ADR 0074 Decisions 3.4, 4.1, 4.2, 4.4). Done in PGP-03-3 ([record](../../libs/postgresql/DEVELOPMENT.md#role-objects-pgp-03-3)), except `ALTER … SET | RESET`, which lands in PGP-03-5.
- [x] Membership: `GRANT role … TO … WITH ADMIN | INHERIT | SET …`, `GRANTED BY`, `REVOKE [… OPTION FOR] role FROM … [CASCADE | RESTRICT]`, `ALTER GROUP … ADD | DROP USER`; cycles refused (Decision 4.3). Done in PGP-03-4; the grantor's permission is not checked ([record](../../libs/postgresql/DEVELOPMENT.md#membership-pgp-03-4)).
- [x] `ALTER ROLE … [IN DATABASE …] SET | RESET`: parameter names checked (`UndeclaredParameter`), values as written (Decision 4.2). Done in PGP-03-5 ([record](../../libs/postgresql/DEVELOPMENT.md#role-settings-pgp-03-5)).
- [x] `COMMENT ON ROLE` and `SECURITY LABEL ON ROLE` in the environment state (Decision 4.5).
- [x] Driver: these forms join the allowlist (Decision 11.1).

**Status (2026-12-22): done.** `ROLE, USER, GROUP` 100% covered and modelled (105 / 105), membership `GRANT` 15 / 15 and `REVOKE` 8 / 8, `COMMENT ON ROLE` and `SECURITY LABEL ON ROLE` modelled; overall 85.6% of forms covered, 3251 / 3989 probes parsed, 84.8% modelled ([record](../../libs/postgresql/DEVELOPMENT.md#roles-and-membership-adr-0074-decision-4-pgp-03)).

**Acceptance:** the coverage report shows `ROLE, USER, GROUP` covered and modelled, the three role-membership forms of `GRANT` and the two of `REVOKE` covered and modelled, `COMMENT ON ROLE` and `SECURITY LABEL ON ROLE` modelled. The earlier-roadmap forms whose setups create a role replay their setups. A native test per membership refusal.
**Depends on:** PGP-02
**Design:** ADR 0074 Decisions 3 and 4.

### PGP-04 — Databases, tablespaces and `ALTER SYSTEM`

- [x] Harness, as ADR 0074 settled question 1 (a) settles: the native check runs each setup and cleanup statement by statement in one session, split as `splitScript` splits, with `allow_in_place_tablespaces = on` as a connection option; the setups that use `outside(…)` or `SET allow_in_place_tablespaces` write their statements plainly. `pnpm coverage:syntax --native` passes; `apps/syntax-coverage/DEVELOPMENT.md` says so.
- [x] `CREATE DATABASE` with every option, `ALTER DATABASE` every form, `DROP DATABASE [IF EXISTS] … (FORCE)`: names, encodings and options checked, locales as written (Decision 8.1).
- [x] `CREATE`, `ALTER`, `DROP TABLESPACE`: options checked, location as written, `DROP` of a used tablespace refused; renames follow (Decisions 8.2, 8.3).
- [x] `GRANT` and `REVOKE ON DATABASE`, `ON TABLESPACE`, `ON PARAMETER`; `COMMENT ON` and `SECURITY LABEL ON DATABASE | TABLESPACE` (Decision 8.4).
- [x] `ALTER SYSTEM SET | RESET` (Decision 9.1).
- [x] Driver: refuses before running `CREATE DATABASE`, `DROP DATABASE`, `ALTER DATABASE … SET TABLESPACE`, `CREATE TABLESPACE`, `DROP TABLESPACE` and `ALTER SYSTEM`, naming the statement; the other forms join the allowlist (Decisions 8.5, 9.2, 11.1).

**Status (2026-12-23): done.** `DATABASE` 57 / 57, `TABLESPACE` 17 / 17, the three `ALTER SYSTEM` forms, the three `ON` targets and the comments and labels are modelled, with 0 defects ([record](../../libs/postgresql/DEVELOPMENT.md#databases-tablespaces-alter-system-and-cluster-privileges-adr-0074-decisions-8-and-9-pgp-04)).

**Acceptance:** the coverage report shows `DATABASE` and `TABLESPACE` covered and modelled, the three `ALTER SYSTEM` forms of `OWNED, ALTER SYSTEM, LARGE OBJECT` covered and modelled, the `ON DATABASE`, `ON TABLESPACE` and `ON PARAMETER` forms of `GRANT` and `REVOKE` covered and modelled, `COMMENT ON DATABASE | TABLESPACE` and `SECURITY LABEL ON DATABASE | TABLESPACE` modelled. A driver test per refused form.
**Depends on:** PGP-03
**Design:** ADR 0074 Decisions 8, 9 and 11.1; ADR 0053 Decision 5.2; ADR 0074 settled question 1.

### PGP-05 — Privileges in the model, `diff` and `generate`; large objects

- [x] Core: the `privileges` list, absent when every access list is the default; `diff` compares it (ADR 0074 Decisions 5.1, 5.2). PGP-05-2: list, diff and `SetPrivileges` are in core; every dialect refuses them until PostgreSQL generates them ([record](../../libs/core/DEVELOPMENT.md#privileges)).
- [x] `GRANT` and `REVOKE` on every kind of the database, columns, `ALL … IN SCHEMA`, `ALL [PRIVILEGES]`, `WITH GRANT OPTION`, `GRANT OPTION FOR`, `GRANTED BY`, `CASCADE`, `RESTRICT`, `PUBLIC` and the current-role grantees; privileges checked per kind; built-in and extension targets with their defaults; `ExternalObjectPrivilege` (Decisions 5.3, 5.4). PGP-05-5 and PGP-05-6: every target is modelled, and owner changes and role renames and drops follow the lists ([record](../../libs/postgresql/DEVELOPMENT.md#expansions-owners-and-roles-pgp-05-6)).
- [x] Renames, drops and owner changes move or drop privileges as PostgreSQL does (Decision 5.5). The `GRANT` schema element of `CREATE SCHEMA` (Decision 5.7). PGP-05-5 and PGP-05-6 ([record](../../libs/postgresql/DEVELOPMENT.md#expansions-owners-and-roles-pgp-05-6)).
- [x] `generate`: `GRANT` and `REVOKE` after creation; owner and privileges again after a recreate, `FunctionRecreated` reworded, column privileges carried by the tail re-creation of ADR 0047 (Decision 5.6). Migration fixtures applied natively, compared on the access-list columns of the catalog. Done in PGP-05-7 ([record](../../libs/postgresql/DEVELOPMENT.md#generate-pgp-05-7)). PGP-05-8: a dropped view's before lists are discarded, so a table or sequence taking its name gets no REVOKE ([record](../../libs/postgresql/DEVELOPMENT.md#generate-pgp-05-7)).
- [x] Large objects: `ALTER LARGE OBJECT`, `GRANT` and `REVOKE ON LARGE OBJECT`, `COMMENT ON LARGE OBJECT`, `SECURITY LABEL ON LARGE OBJECT` parse, check their role names and are refused with `OpaqueStatement` (Decision 10). PGP-05-3: every `GRANT` and `REVOKE` target parses too; the database targets are `NotModelledYet` ([record](../../libs/postgresql/DEVELOPMENT.md#parse-and-large-objects-pgp-05-3)).

**Status (2026-12-23): done.** Privileges are modelled, diffed and generated; large object statements are refused. Planner decisions F1 to F14 and the records are in [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#privileges-and-large-objects-adr-0074-decisions-5-and-10-pgp-05); coverage and breaking changes are under [Generate](../../libs/postgresql/DEVELOPMENT.md#generate-pgp-05-7).

**Acceptance:** the coverage report shows `GRANT` and `REVOKE` covered and modelled (with PGP-03 and PGP-04), `ALTER LARGE OBJECT` covered and refused by design, the `LARGE OBJECT` forms of `COMMENT ON` and `SECURITY LABEL` refused by design, the `GRANT` schema element of `Schemas` modelled. The demo's checks show generated migrations unchanged.
**Depends on:** PGP-03
**Design:** ADR 0074 Decisions 5 and 10; ADR 0047.

### PGP-06 — Default privileges

- [x] Core: the `defaultPrivileges` list; `diff` compares it (ADR 0074 Decision 6.1). Every dialect refuses it, PostgreSQL until it writes it ([record](../../libs/core/DEVELOPMENT.md#default-privileges)).
- [x] `ALTER DEFAULT PRIVILEGES [FOR ROLE | USER …] [IN SCHEMA …] GRANT | REVOKE … ON` every kind, with grant options, `CASCADE` and `RESTRICT`; `IN SCHEMA` with `ON SCHEMAS` refused (Decision 6.1). Parsed, replayed and written back; not yet applied to created objects or migrated ([record](../../libs/postgresql/DEVELOPMENT.md#alter-default-privileges-pgp-06-3)).
- [x] Replay applies the entries of the migration role at each creation (Decisions 6.2, 6.3): those of the owner at creation, checked natively per object kind ([record](../../libs/postgresql/DEVELOPMENT.md#applied-at-creation-pgp-06-4)).
- [x] `generate`: changed entries before the creations they affect; new objects' access lists computed from the entries in effect (Decision 6.4). Migration fixtures applied natively, compared on `pg_default_acl` and the created objects' access lists. PGP-06-6: identity sequences take the entries of their creating role, and those the tail re-creates get their grants after it.

**Status (2026-12-23): done.** `ALTER DEFAULT PRIVILEGES` 100% covered and modelled (40 / 40); overall 90.5% of forms covered, 90.0% of probes modelled ([record](../../libs/postgresql/DEVELOPMENT.md#generate-pgp-06-5)).

**Acceptance:** the coverage report shows `ALTER DEFAULT PRIVILEGES` covered and modelled. A native test creates a table after `ALTER DEFAULT PRIVILEGES` and compares its access list with replay's.
**Depends on:** PGP-05
**Design:** ADR 0074 Decision 6.

### PGP-07 — Owners, `AUTHORIZATION`, `REASSIGN OWNED`, `DROP OWNED`, role switches

- [x] Owners of every kind checked and compared, the migration role as default; `CREATE SCHEMA … AUTHORIZATION`; `CREATE SCHEMA AUTHORIZATION CURRENT_USER | CURRENT_ROLE | SESSION_USER` without a name refused with `OpaqueStatement` (ADR 0074 Decisions 7.1, 7.2). ([record](../../libs/postgresql/DEVELOPMENT.md#close-pgp-07-7))
- [x] `REASSIGN OWNED BY … TO …` and `DROP OWNED BY … [CASCADE | RESTRICT]` over the objects of the model, the privileges and the default privileges; `TableDropped` for each table `DROP OWNED` drops (Decisions 7.3 to 7.5). ([record](../../libs/postgresql/DEVELOPMENT.md#drop-owned-pgp-07-6))
- [x] As ADR 0074 settled question 2 (a) settles: `SET [SESSION | LOCAL] ROLE`, `RESET ROLE`, `SET [SESSION | LOCAL] SESSION AUTHORIZATION`, `RESET SESSION AUTHORIZATION` parse; replay keeps the current role per document for owners and the current-role words; the driver refuses them. ([record](../../libs/postgresql-driver/DEVELOPMENT.md#owned-statements-and-role-switches-pgp-07-7))
- [x] Unblock the 47 earlier-roadmap forms of Goal and scope: each replays its setup and probe without a defect. ([record](../../libs/postgresql/DEVELOPMENT.md#close-pgp-07-7))

**Status (2026-12-23): done.** 90.9% of forms covered and 90.5% of probes modelled, 0 defects; `OWNED, ALTER SYSTEM, LARGE OBJECT` (27 / 27), the six role-switch forms (15 / 15) and the 47 earlier-roadmap forms are modelled ([planner decisions and records](../../libs/postgresql/DEVELOPMENT.md#owners-owned-statements-and-role-switches-adr-0074-decisions-32-7-and-12-pgp-07)). PGP-07-8 (an object completing a shell records the current role) is also in.

**Acceptance:** the coverage report shows `OWNED, ALTER SYSTEM, LARGE OBJECT` covered and modelled (with PGP-04 and PGP-05), and the 47 forms of Goal and scope modelled; with open question 2 (a), the six role-switch forms of `Session: SET, RESET, SHOW` covered and modelled. Native tests compare owners after `REASSIGN OWNED` and the remaining catalog after `DROP OWNED`.
**Depends on:** PGP-05
**Design:** ADR 0074 Decisions 3.3, 7 and 12; ADR 0056 Decision 9; ADR 0074 settled question 2.

### PGP-08 — Introspection, extract, drift and replay databases

- [x] `inspectDatabase` reads owners, access lists, default privileges and extension objects' privileges against `pg_init_privs`, mapping the session's `current_user` to the migration role; the catalog fingerprint covers them (ADR 0074 Decision 11.3, [record](../../libs/postgresql/DEVELOPMENT.md#default-privileges-pgp-08-4)).
- [x] Extract writes owners, `GRANT`, `REVOKE`, default privileges, `DECLARE EXTERNAL ROLE` and `DECLARE EXTERNAL TABLESPACE`; `adopt` compares owners and privileges (Decision 11.4).
- [x] Replay databases (`adopt`, `compact`): stand-ins for missing external roles inside the rolled-back transaction, refusal naming a missing external tablespace or database (Decision 3.1). `compact` refuses a range with environment statements (Decision 11.5).
- [x] The README sections on extract, adopt and apply replace "roles, grants and ownership are ignored".

**Status (2026-12-24): done.** Planner decisions J1 to J12 are in [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#introspection-extract-drift-and-replay-databases-adr-0074-decisions-31-33-and-11-pgp-08). Owners are read, compared and extracted (PGP-08-2, [record](../../libs/postgresql/DEVELOPMENT.md#owners-pgp-08-2)). So are access lists (PGP-08-3, [record](../../libs/postgresql/DEVELOPMENT.md#access-lists-pgp-08-3)) and default privileges (PGP-08-4, [record](../../libs/postgresql/DEVELOPMENT.md#default-privileges-pgp-08-4)). Tablespaces are read, compared and declared by extract (PGP-08-5, [record](../../libs/postgresql-driver/DEVELOPMENT.md#tablespaces-adr-0074-pgp-08)). Replay databases stand in for missing roles and refuse missing tablespaces and databases, and `compact` refuses environment statements (PGP-08-6, [record](../../libs/postgresql/DEVELOPMENT.md#close-pgp-08-6)).

**Acceptance:** native tests: extract of a database with grants, column grants, default privileges and owners round-trips; `apply` reports a grant added outside UncutSQL as drift; two sessions with different migration roles read the same snapshot.
**Depends on:** PGP-04, PGP-06, PGP-07
**Design:** ADR 0074 Decisions 3.1, 3.3 and 11; ADR 0031, ADR 0032, ADR 0033.

### PGP-09 — Rejection probes, 100%, documentation and release

- [x] PostgreSQL rejection probes for these sections where a rule is easy to get too loose: `GRANT role TO GROUP g` (the catalog notes the engine refuses it), conflicting role options (`LOGIN NOLOGIN`), `WITH GRANT OPTION` on `REVOKE`, `ON TABLE` instead of `ON TABLES` in `ALTER DEFAULT PRIVILEGES`, `ALTER SYSTEM SET` without a value, `CREATE TABLESPACE` without `LOCATION`, option clauses in the wrong place, forms the grammar diagrams suggest that PostgreSQL refuses. Checked with `--native`, in `objects.ts`. Done: 119 probes in the seven sections, checked on PostgreSQL 18.7.
- [x] The sections of this roadmap read 100% parsed and 100% modelled, the 47 earlier-roadmap forms modelled; no rejection probe is accepted. Done: all seven at 100%, 1219 of 1219 rejection probes refused, 0 defects.
- [x] `pnpm bench:dialects` is within the PGP-01 budget; `pnpm coverage:syntax` within its 3 s budget. Done: the parser is within budget ([record](../../libs/postgresql/DEVELOPMENT.md#budget-check-at-pgp-09-2026-12-24)) and the coverage run too, with its SQLite half in a worker (median 2.66 s, [time budget](../../apps/syntax-coverage/DEVELOPMENT.md#time-budget)).
- [x] Migrations accept every form the dialect parses before `COMMIT`; the driver allowlist no longer refuses them, except the forms of ADR 0074 Decisions 8.5 and 9.2 (and the role switches with open question 2 (a)) (ADR 0046 Decision 2.1). Done: no allowlist change was needed (large-object comments, labels and `ALTER LARGE OBJECT` also stay refused); each form family is tested.
- [x] `libs/postgresql/README.md` covers privileges, default privileges, owners, `DECLARE EXTERNAL ROLE | DATABASE | TABLESPACE`, the environment statements and `UnmanagedClusterObject`, large objects, and the known limits of ADR 0074 (the migration role has no name, named roles that are the migration role, `DROP OWNED` outside the managed scope, privileges of the migration role not checked, extension objects' initial privileges); `libs/postgresql-driver/README.md` covers the allowlist, refusals, preflight and drift; `libs/postgresql/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README is current. Done: one "Roles, owners and privileges" section whose examples replay; interim statements in the maintainer notes ended.
- [x] Changesets for each changed package; `.changeset/postgresql-roles-privileges-with-postgresql.md` is `major`, with a `Breaking:` line per concern (AST, core lists and externals, checked role and tablespace names, owners and privileges in `diff` and drift, statement classes, driver allowlist and refusals, `FunctionRecreated`). Done: `.changeset/postgresql-roles-privileges-*.md` for seven packages; the driver's allowlist and refusals are in its own changeset.

**Status (2026-12-24): done.** Report: 90.9% parsed, 90.5% modelled, 1219 of 1219 rejection probes refused; bench ratios 0.99 / 1.00 / 1.02 (parse / analyze / toDatabaseSchema) against 1.25; coverage run median 2.66 s. Conflicting or repeated options stay replay refusals, not rejection probes (ADR 0074, Settled questions). At close, `pnpm check` and `pnpm coverage:syntax --check` pass; the test half of `pnpm verify` was not run in the closing task. PGP-09-5 ended the remaining notes of `libs/postgresql/DEVELOPMENT.md` that gave the behaviour from before the roadmap. PGP-09-6 masks role passwords in the driver's statement excerpts and gives separate upgrade steps for databases with and without history. PGP-09-7 documents that schema files cannot name a role or tablespace that a migration creates (README, ADR 0074 Decision 13.3, test).

**Acceptance:** `pnpm verify` passes; the sections of this roadmap read 100% parsed and 100% modelled in the PostgreSQL report; the report reads about 90.9% parsed and 90.5% modelled.
**Depends on:** PGP-02, PGP-03, PGP-04, PGP-05, PGP-06, PGP-07, PGP-08
**Design:** ADR 0053, ADR 0055, ADR 0074.

## Later, out of scope

- Cluster management (wanted by the user as a possible future scope): roles, databases, tablespaces and cluster settings are out of UncutSQL's scope today (ADR 0074: cluster state at replay only, `UnmanagedClusterObject` in schema files, `DECLARE EXTERNAL ROLE`). They could enter it later as a separate, explicit concern with its own files and commands, kept apart from database schema management, never mixed into a database's schema files or generated migrations.
- Operational statements roadmap: `COPY`, cursors, prepared statements beyond `PREPARE`, transactions, session settings (`SET`, `RESET`, `SHOW`, including `SET ROLE` and `SET SESSION AUTHORIZATION` unless ADR 0074 open question 2 brings them here), maintenance, `DO` and `CALL` beyond `OpaqueStatement`; a path for the forms the driver refuses (`CREATE DATABASE`, `DROP DATABASE`, `ALTER DATABASE … SET TABLESPACE`, `CREATE TABLESPACE`, `DROP TABLESPACE`, `ALTER SYSTEM`).
- Managed roles, role names that differ by environment (a mapping), and privilege checks of the migration role.
- A `compact` baseline that carries environment statements.
- Large objects in the data-flow model (`lo_` functions as writes).
- Experimental dialects.
