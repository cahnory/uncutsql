# PostgreSQL schema objects roadmap

## Goal and scope

After the [PostgreSQL tables roadmap](postgresql-tables.md) and the [PostgreSQL types and expressions roadmap](postgresql-types-expressions.md), the PostgreSQL dialect parses 57.7% of PostgreSQL 18's grammar and models 55.8% ([syntax coverage report](../syntax-coverage/postgresql.md)). Tables, types and expressions are then complete, but the objects around them are not: views take no options, materialized views no indexes, functions only `sql` and `plpgsql` without most options, and procedures, aggregates, rules, policies, event triggers and extended statistics do not parse. The [corpus report](../postgresql-corpus-report.md) shows them blocking real schemas: `CREATE FUNCTION`, `DROP TRIGGER`, `CREATE POLICY`, `CREATE EVENT TRIGGER`, `CREATE AGGREGATE`, `DuplicateFunction`, `UnknownExtension` and the refusal of an index on a materialized view.

This roadmap brings these report sections to 100% parsed and 100% modelled, as [ADR 0061](../adr/0061-postgresql-schema-objects.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures (352 forms and 689 probes; 73 forms covered, 13 partial, 153 probes parsed and 152 modelled today):

| Section                                                          | Forms | Probes | Covered | Partial | Probes parsed | Probes modelled |
| ---------------------------------------------------------------- | ----- | ------ | ------- | ------- | ------------- | --------------- |
| `Views`                                                          | 18    | 47     | 2       | 1       | 5             | 5               |
| `Materialized views`                                             | 27    | 57     | 4       | 1       | 8             | 8               |
| `Sequences`                                                      | 28    | 61     | 19      | 4       | 41            | 41              |
| `Schemas`                                                        | 14    | 30     | 1       | 2       | 3             | 2               |
| `CREATE FUNCTION`                                                | 27    | 53     | 20      | 0       | 40            | 40              |
| `CREATE PROCEDURE`                                               | 10    | 24     | 0       | 0       | 0             | 0               |
| `ALTER FUNCTION`                                                 | 18    | 47     | 0       | 1       | 1             | 1               |
| `ALTER PROCEDURE`                                                | 11    | 24     | 0       | 0       | 0             | 0               |
| `ALTER ROUTINE`                                                  | 6     | 29     | 0       | 0       | 0             | 0               |
| `CREATE AGGREGATE`                                               | 21    | 33     | 0       | 0       | 0             | 0               |
| `ALTER AGGREGATE`                                                | 4     | 14     | 0       | 0       | 0             | 0               |
| `TRIGGER`                                                        | 15    | 39     | 10      | 2       | 30            | 30              |
| `EVENT TRIGGER`                                                  | 7     | 19     | 0       | 0       | 0             | 0               |
| `RULE`                                                           | 10    | 24     | 0       | 0       | 0             | 0               |
| `POLICY`                                                         | 9     | 28     | 0       | 0       | 0             | 0               |
| `EXTENSION`                                                      | 67    | 78     | 4       | 2       | 10            | 10              |
| `COMMENT ON`                                                     | 47    | 53     | 13      | 0       | 15            | 15              |
| `STATISTICS`                                                     | 10    | 23     | 0       | 0       | 0             | 0               |
| `LOCK and REFRESH MATERIALIZED VIEW` (the three `REFRESH` forms) | 3     | 6      | 0       | 0       | 0             | 0               |

The forms come from `apps/syntax-coverage/catalogs/postgresql/relations.ts` (views, materialized views, sequences, schemas), `objects.ts` (the others) and `statements.ts` (`REFRESH`). The `LOCK` forms of the last section stay with the operational roadmap. The roadmap also makes these setups of other sections replay (ADR 0055 Decision 1.4):

- the `LANGUAGE internal` functions with `cstring` and `internal` arguments that the types and expressions roadmap leaves blocked: 33 probes of 22 forms of `CREATE TYPE` and `ALTER TYPE and DROP TYPE` (ADR 0057 Decision 11.1);
- `CREATE RULE`, which the tables roadmap leaves blocked: the 4 probes of `ALTER TABLE … ENABLE | DISABLE [REPLICA | ALWAYS] RULE` (ADR 0056 Decision 11.3);
- `CREATE PROCEDURE` for the 5 probes of `CALL` (the form itself parses in the operational roadmap) and `DROP EXTENSION plpgsql` for one `CREATE LANGUAGE` probe (catalog objects roadmap).

It is the fifth step of [ADR 0053 Decision 7](../adr/0053-full-grammar-and-statement-outcomes.md#decision-7--order-of-the-work).

Probes whose setup or form belongs to a later roadmap stay blocked by setup or `NotModelledYet` and are owned by that roadmap (ADR 0061 Decision 15):

- Roles and privileges (22 forms, 60 probes; the seven `POLICY` setups no longer create a role, the two `TO` forms stay): the setups that create `cov_rel_owner`, `cov_obj_owner`, `cov_obj_super`, `cov_obj_role` or `cov_obj_pol`: every `OWNER TO` form (views, materialized views, sequences, schemas, functions, routines, procedures, aggregates, event triggers, statistics), `ALTER MATERIALIZED VIEW ALL IN TABLESPACE`, `CREATE SCHEMA … AUTHORIZATION`, `CREATE SCHEMA AUTHORIZATION role_specification`, `CREATE SCHEMA IF NOT EXISTS`, `CREATE SCHEMA … schema_element CREATE TABLE`, the two `POLICY … TO` forms, `COMMENT ON ROLE`; the `GRANT` schema element; `COMMENT ON DATABASE`, `TABLESPACE` (their setups use `dblink`) and `LARGE OBJECT`.
- Catalog objects (52 forms, 53 probes): `ALTER EXTENSION … ADD | DROP` and `COMMENT ON` of access methods, casts, conversions, foreign data wrappers, foreign tables, operators, operator classes and families, languages, servers, text search objects and transforms; `COMMENT ON PUBLICATION` and `SUBSCRIPTION`; `CREATE FUNCTION … TRANSFORM` and `CREATE PROCEDURE … TRANSFORM`.

Expected at PGO-13, with ADR 0061 settled questions 1 and 4 answered (a) and 3 answered (b): the report about **72.5% parsed and 68.0% modelled** (1856 forms), that is about 14.8 points parsed and 12.2 points modelled over today's 57.7% and 55.8%. Every section above reads 100% parsed. Modelled: `CREATE AGGREGATE`, `TRIGGER`, `RULE` and the `REFRESH` forms 100%, `Sequences` 96.4%, `CREATE FUNCTION` 96.3%, `Views` and `ALTER FUNCTION` 94.4%, `Materialized views` 92.6%, `ALTER PROCEDURE` 90.9%, `CREATE PROCEDURE` and `STATISTICS` 90.0%, `EVENT TRIGGER` 85.7%, `ALTER ROUTINE` 83.3%, `POLICY` 77.8%, `ALTER AGGREGATE` 75.0%, `Schemas` 57.1%, `COMMENT ON` 53.2%, `EXTENSION` 52.2%; the rest is owned by the roadmaps above. Elsewhere the 33 base type and `CANONICAL` probes and the 4 rule probes read modelled.

Decided 2026-12-12 (Claude, under the user's delegation for the PostgreSQL roadmaps; open to the user's review):

- **Everything is modelled, sound before exact.** Every object kind is in the schema model, compared by `diff`, written by `generate`, and lowered in the data-flow model where it changes what data statements read or write. Generated output stays byte-identical for schemas that use none of the new forms (ADR 0061 Decisions 1 and 2).
- **`OR REPLACE` replaces in every document,** as PostgreSQL does, for every kind that has it (ADR 0061 Decision 2.4).
- **Views take every option;** a write through a view with a check option keeps `mayAbort` and asks nothing more, since a violation aborts the statement, as a table `CHECK` does (ADR 0061 Decisions 3 and 4).
- **`REFRESH MATERIALIZED VIEW` is a data statement** that writes the view; `CONCURRENTLY` runs in the migration transaction: PostgreSQL 18.7 allows it there, checked natively (ADR 0061 Decision 5.5).
- **Routine bodies:** string bodies are opaque text; SQL-standard bodies are parsed and their references are dependencies. A call of a routine that is not `IMMUTABLE` or `STABLE` writes every table, wherever the statement runs it: views, defaults, checks, policies, rule actions, aggregate support functions. `CALL` stays `OpaqueStatement` (ADR 0061 Decisions 7 and 8).
- **Triggers keep "every table" side writes; event triggers are objects with no data-flow effect,** a known limit (ADR 0061 Decision 10).
- **Rules are rewritten exactly:** PostgreSQL's queries run in its order, on one snapshot, with rows and values opaque where a later query reads an earlier one's writes (ADR 0061 Decision 11.4).
- **Row security applies whenever it is enabled.** Reads and matched rows are `filtered`, writes may abort; the migration role is not assumed to bypass it (ADR 0061 Decision 12).
- **Extensions the catalog does not list are accepted,** their objects declared with `DECLARE EXTERNAL` (ADR 0061 Decision 13.5); `plpgsql` is in every database and can be dropped (ADR 0061 Decision 13).
- **Owners, roles and non-built-in languages are recorded as written** until the roles and catalog objects roadmaps (ADR 0061 Decisions 2.3 and 15).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when PostgreSQL 18 accepts and runs it. The syntax coverage catalog lists the forms; a probe added to it is checked on the engine first (`pnpm coverage:syntax --native`). Refusals mirror PostgreSQL's, with its messages.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement, option or body as tokens; a string body is a string constant, as today.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay, `diff`, `generate` and the data-flow model. An effect that cannot be known statically is `Opaque`, `opaque`, an `OpaqueCondition` or "every table"; a check never passes because a form is unknown.
4. **One snapshot per statement, rule rewrites included;** where a later query of a rewrite reads an earlier one's writes, its rows and values are opaque (ADR 0061 Decision 11.4).
5. **One typing helper.** Every expression of a view, policy, rule, body or statistics is typed by the helper of ADR 0057 Decision 2; no second typing path is added.
6. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1).
7. **Generated migrations unchanged.** For schemas that use none of the new forms, generator output stays byte-identical; the demo's checks show it. A property equal to PostgreSQL's default is absent from the model.
8. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/postgresql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise, and the run stays within its 4 s budget (`apps/syntax-coverage/DEVELOPMENT.md`).
9. **Parser speed has a budget,** set at PGO-01 from `pnpm bench:dialects` and checked at PGO-13.
10. **No backward compatibility.** A changed message, AST shape, model key, core list or flow contract replaces the old one.
11. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs (checked with `--native`); a probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner               | Depends on                     | Deliverable                                                          | Relative effort | Status  |
| ------ | ------------------- | ------------------------------ | -------------------------------------------------------------------- | --------------- | ------- |
| PGO-01 | Docs                | —                              | ADR 0061 accepted, speed budget, tables and types roadmaps hand-over | Low             | ✅ Done |
| PGO-02 | Core / harness      | PGO-01                         | Probe replay reuses the shared setup                                 | Medium          | ✅ Done |
| PGO-03 | Core / PostgreSQL   | PGO-02                         | Schemas and sequences                                                | Medium          | ✅ Done |
| PGO-04 | PostgreSQL          | PGO-02                         | Views and writes through views                                       | Medium–high     | ✅ Done |
| PGO-05 | PostgreSQL / driver | PGO-04                         | Materialized views, their indexes and `REFRESH`                      | Medium          | ✅ Done |
| PGO-06 | Core / PostgreSQL   | PGO-02                         | Functions, procedures and routines                                   | High            | ✅ Done |
| PGO-07 | PostgreSQL          | PGO-04, PGO-06                 | Aggregates and calls in the data-flow model                          | Medium–high     | ✅ Done |
| PGO-08 | Core / PostgreSQL   | PGO-06                         | Triggers and event triggers                                          | Medium          | ✅ Done |
| PGO-09 | Core / PostgreSQL   | PGO-04, PGO-07                 | Rules and their rewrite                                              | High            | ✅ Done |
| PGO-10 | Core / PostgreSQL   | PGO-07                         | Policies and row-level security                                      | Medium–high     | ✅ Done |
| PGO-11 | PostgreSQL          | PGO-03, PGO-05, PGO-07, PGO-08 | Extensions                                                           | Medium–high     | ✅ Done |
| PGO-12 | Core / PostgreSQL   | PGO-09, PGO-10, PGO-11         | Comments and extended statistics                                     | Medium          | ✅ Done |
| PGO-13 | Harness / all       | PGO-02..12                     | Rejection probes, 100%, documentation, release                       | Medium          | ✅ Done |

```mermaid
flowchart TD
    O1[PGO-01 ADR 0061] --> O2[PGO-02 Probe setup replayed once]
    O2 --> O3[PGO-03 Schemas, sequences]
    O2 --> O4[PGO-04 Views]
    O4 --> O5[PGO-05 Materialized views, REFRESH]
    O2 --> O6[PGO-06 Functions, procedures]
    O4 & O6 --> O7[PGO-07 Aggregates, calls in flows]
    O6 --> O8[PGO-08 Triggers, event triggers]
    O4 & O7 --> O9[PGO-09 Rules]
    O7 --> O10[PGO-10 Policies, row security]
    O3 & O5 & O7 & O8 --> O11[PGO-11 Extensions]
    O9 & O10 & O11 --> O12[PGO-12 Comments, statistics]
    O12 --> O13[PGO-13 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class O1,O2,O3,O4,O5,O6,O7,O8,O9,O10,O11,O12,O13 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### PGO-01 — ADR 0061 accepted, speed budget, tables and types roadmaps hand-over

Decided 2026-12-16 (planner): ADR 0061 Decisions 11.2 (`"_RETURN"` matches the view's columns exactly) and 14.2 (42P17) follow PostgreSQL 18.7; Decision 6.2: `public` holds the driver's history table, so `generate` refuses to drop it (`PredefinedNamespace`) and the driver refuses a migration that drops or renames it.

- [x] Check ADR 0061 against the code: the view, function, schema, extension, comment and trigger codecs and their named rejections, `model/views.ts`, `model/view-writes.ts`, `model/functions.ts`, `model/function-calls.ts`, `model/triggers.ts`, `model/namespace-changes.ts`, `model/extensions/`, `model/comments.ts`, `callsVolatileDeclared`, `firedTriggers` and `sideWrites`, `composeFlows` in core, the core lists and `CommentTarget`, the driver allowlist. Correct the "Code this relies on" section where it is wrong. Done 2026-12-16: every path and symbol exists; corrected in the ADR: `extension-changes.ts` is in `model/`, `builtinTriggerFunctions` in `builtin-functions.ts`, `pseudoTypes` in `codecs/builtin-type-names.ts`, `applyStatement` holds the "all read `before`" rule of `composeFlows`, `ALTER EXTENSION … UPDATE` without `TO` is rejected too.
- [x] Check what the tables roadmap left: the table and column properties, keys and defaults of ADR 0056 Decision 2 that materialized views reuse; row-level security as a table property; trigger states (ADR 0056 Decision 8.4); `ENABLE | DISABLE RULE` parse and replay refuses them with `NotModelledYet`, their 4 probes blocked by `CREATE RULE`; `LIKE … INCLUDING STATISTICS` copies nothing. Correct Goal and scope where it differs. Done 2026-12-16: all as stated (`rowSecurity` and `forceRowSecurity` are table options, `ENABLE | DISABLE RULE` parses and replay refuses it, `LIKE … INCLUDING STATISTICS` copies nothing); only the report figures moved.
- [x] Check what the types and expressions roadmap left: `RETURN expression` bodies and `VARIADIC` parameters (ADR 0057 Settled question 1), `%TYPE` in the type-name codec, call resolution by argument types, the built-in catalog of signatures, typed view columns, the core lists `types`, `domains` and `collations`, `COMMENT ON TYPE`; the 33 base type and `CANONICAL` probes blocked by `LANGUAGE internal` functions. Correct Goal and scope where it differs. Done 2026-12-16: all as stated; `%TYPE` of a view column is refused by `database.ts` and is for PGO-06; the report figures of Goal and scope are updated.
- [x] Check natively on PostgreSQL 18.7: `REFRESH MATERIALIZED VIEW CONCURRENTLY` inside `BEGIN … COMMIT` (ADR 0061 Decision 5.5); the order in which `CREATE SCHEMA` applies its elements (Decision 6.1); the order of rule actions and the statement, and what a later query of a rewrite sees (Decision 11.3, 11.4). Record the results in ADR 0061; if one contradicts a decision, return rescope. Done 2026-12-16: all three agree with the decisions; results in ADR 0061 Decisions 5.5, 6.1, 11.3 and 11.4.
- [x] Record ADR 0061's settled questions in its decisions (1, 2, 4, 5: answer (a); 3: one snapshot with opaque rows and values, answer (b)). For settled question 4, rewrite the seven `POLICY` setups without the unused role and run `pnpm coverage:syntax --native`. Done 2026-12-16: the seven `POLICY` setups no longer create `cov_obj_pol`; `native.json` regenerated on PostgreSQL 18.7, the report is unchanged (no `POLICY` form parses yet).
- [x] Complete the list of refusals ADR 0061 mirrors from PostgreSQL, each with the existing code it uses and PostgreSQL's SQLSTATE. A refusal no existing code fits returns rescope. Done 2026-12-16: every row has its SQLSTATE, checked on 18.7, and an existing code or the eight new ones; two SQLSTATEs corrected (event trigger tags 42601, statistics kinds on one expression 0A000).
- [x] List the probes blocked by setups of later roadmaps from the report (roles, catalog objects), with their counts; correct Goal and scope if they differ. Done 2026-12-16: 22 forms and 60 probes for roles, 52 forms and 53 probes for catalog objects, as written; counted from the catalogs because unparsed forms are not classified in the report.
- [x] Confirm ADR number 0061 is free on `origin/main` and every `roadmap/*` branch; renumber here if not. Done 2026-12-16: no 0061 on `origin/main`, no `origin/roadmap/*` branch.
- [x] If a finding contradicts a decision, return rescope. Done 2026-12-16: none at the time. The PGO-01 review then found that Decision 6.2 missed the history table in `public`; the planner amended Decision 6.2.
- [x] Mark ADR 0061 **Accepted** with the date, linking this roadmap.
- [x] Record `pnpm bench:dialects` for PostgreSQL and set the speed budget in `libs/postgresql/DEVELOPMENT.md`, as the types and expressions roadmap did (synthetic `parse`, `languageService.analyze` and `toDatabaseSchema` medians, sum of the fixtures' `parse` medians; both commits measured in one session at PGO-13, at most 25% higher). Done 2026-12-16: [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#parser-speed-budget-postgresql-schema-objects-roadmap-adr-0061).
- [x] Record the `pnpm coverage:syntax` run time (three runs) in `apps/syntax-coverage/DEVELOPMENT.md`; this roadmap replays about 540 more probes. Done 2026-12-16: 3.32 s, 3.07 s, 3.10 s; median 3.10 s against the 4 s budget.

**Acceptance:** ADR 0061 is Accepted, cites existing paths, records the native checks and the answers to its open questions; the baseline and budgets are recorded.
**Depends on:** —
**Design:** ADR 0061, this roadmap's invariants.

### PGO-02 — Probe replay reuses the shared setup

The syntax coverage measure replayed each probe on a fresh `[setup, probe]` document, so a shared setup was replayed once per probe; this milestone came first so every later coverage check runs faster (ADR 0061 Decision 16).

- [x] Core: replay a setup once and each probe on top of the resulting state, as ADR 0061 Decision 16 states (a helper next to `replayProbe` in `libs/core`, exported; `replayProbe` keeps its result for a single probe). Amend ADR 0055 where it describes how the measure replays. Status: `replayProbesAfter` and `Dialect.replayAfter` are in `libs/core` with tests; the ADR 0055 amendment is in its Decision 2. PGO-02-3: PostgreSQL implements `replayAfter`, equal to the combined replay for every parsed catalog probe ([record](../../libs/postgresql/DEVELOPMENT.md#replay-after-a-setup-adr-0061-decision-16-pgo-02-3)).
- [x] `apps/syntax-coverage`: group probes by setup text and use the helper, beyond the existing `replayFor` cache; dialects without a setup are unchanged. Done 2026-12-16: `replayFor` keys by setup text and one-document flag and replays through `replayProbesAfter`; PostgreSQL uses `replayAfter`, SQLite falls back per probe.
- [x] The regenerated `docs/syntax-coverage/sqlite.md` and `docs/syntax-coverage/postgresql.md` are byte-identical before and after (same outcomes, same diagnostics). Done 2026-12-16: `git diff --exit-code` on both is clean.
- [x] Record `pnpm coverage:syntax --check` (three runs, before and after) in `apps/syntax-coverage/DEVELOPMENT.md`. Lower the budget only if the new median leaves at least 25% margin. Done 2026-12-16: median 3.08 s before, 2.38 s after; budget lowered to 3 s ([record](../../apps/syntax-coverage/DEVELOPMENT.md#time-budget)).

**Acceptance:** identical reports, a faster run, the helper documented in ADR 0061 Decision 16 and ADR 0055.
**Depends on:** PGO-01.
**Design:** ADR 0061 Decision 16, ADR 0055.

### PGO-03 — Schemas and sequences

Decided 2026-12-16 (planner): owner words leave `postgresql:owner` absent (ADR 0061 Decision 2.3 corrected); a dropped `public` is absent from `namespaces`; `generate` writes `ALTER SCHEMA … RENAME` from the table rename answers (ADR 0061 Decision 6.2); view option keys (Decision 3.1).

- [x] `CREATE SCHEMA [IF NOT EXISTS] [name] [AUTHORIZATION role]` with schema elements `CREATE TABLE`, `VIEW`, `INDEX`, `SEQUENCE`, `TRIGGER` and `GRANT`, applied in PostgreSQL's order; an element naming another schema is refused (ADR 0061 Decision 6.1). The owner is a `postgresql:` key of the namespace's `options`, recorded as written. `GRANT` elements and an unnamed schema of `CURRENT_USER`, `CURRENT_ROLE` or `SESSION_USER` are `NotModelledYet` (Decision 15.1).
      Done 2026-12-16: parse, replay by kind, 42P15 refusal and `postgresql:owner` (PGO-03-2), with the `GRANT` element and the unnamed role word `NotModelledYet`; `DROP` and `ALTER SCHEMA` landed with PGO-03-3 and PGO-03-4; see [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md).
- [x] `ALTER SCHEMA … RENAME TO (every name qualified by the schema follows), `OWNER TO`; `DROP SCHEMA`with lists,`IF EXISTS`, `CASCADE`(the schema's objects and their dependents elsewhere) and`RESTRICT`; `public`included, its absence recorded so that generated output for schemas that keep it is unchanged; an unqualified`CREATE`with`public`dropped is refused (3F000);`generate`keeps refusing a target without`public`with`PredefinedNamespace`, with the message of Decision 6.2; the driver refuses, before running any statement, a migration with a `DROP SCHEMA`naming`public`or an`ALTER SCHEMA public RENAME TO`, with its not-allowed refusal naming the statement, and a native test shows that the history and the database are unchanged (Decision 6.2, 2.6).
      Status (PGO-03-3): `DROP SCHEMA`with lists,`IF EXISTS`, `CASCADE`, `RESTRICT`and`public` done, with the unqualified-`CREATE`3F000 refusal and native tests per dependent kind; see [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md).
      Status (PGO-03-4):`ALTER SCHEMA … RENAME TO`(every object and reference follows,`public`included, 42P06) and`OWNER TO`done, checked natively. 
      Done (PGO-03-8): `schemaDependencies`declares the relations of`CREATE SCHEMA`elements and their needs, and`ALTER SCHEMA … RENAME` needs and declares schemas; see [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#schema-dependencies-adr-0062-decision-2-slo-02-2).
      Done 2026-12-16 (PGO-03-7): the driver refuses`DROP SCHEMA public`and`ALTER SCHEMA public RENAME TO`before any statement runs, checked natively (history and database unchanged); the`PredefinedNamespace` message landed with PGO-03-6; see [DEVELOPMENT.md](../../libs/postgresql-driver/DEVELOPMENT.md).
- [x] Sequences: `TEMPORARY` (outside the structure, with temporary tables), `UNLOGGED`, `SET LOGGED | UNLOGGED`, `ALTER SEQUENCE [IF EXISTS]` with several options, `RESTART [[WITH] n]`, `OWNER TO`, `SET SCHEMA`, the remaining `AS data_type` spelling; `DROP SEQUENCE` with lists, `IF EXISTS`, `CASCADE`, `RESTRICT` (Decision 6.3).
      Done 2026-12-16: every `Sequences` probe parses and is modelled except the four `OWNER TO` ones blocked by the `cov_rel_owner` setup; checked natively; `generate` does not write a sequence owner yet. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md).
- [x] `diff` and `generate`: schema owners, sequence persistence and owners, `ALTER SCHEMA … RENAME`, `SET SCHEMA`; migration fixtures, up and down, applied natively.
      Status (PGO-03-6): schema and sequence owners, sequence persistence and `ALTER SCHEMA … RENAME` under the Decision 6.2 conditions done, with the `PredefinedNamespace` message and fixtures applied natively; no sequence `SET SCHEMA` is written (a paired sequence follows its table). See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md).
      Done 2026-12-16 (PGO-03-7): the driver reads unlogged sequences and fingerprints schema and sequence owners (`role`); eight fixtures left `migrations-driver-pending` and apply natively. Report: `Schemas` 14/14 forms covered, 13/30 probes modelled, `Sequences` 28/28 and 57/61; the rest is the roles-owned `cov_rel_owner` setups (16 and 4) and the `GRANT` element.

**Acceptance:** the coverage report shows `Schemas` and `Sequences` covered, and modelled except the probes owned by the roles and privileges roadmap. A native test per `DROP SCHEMA … CASCADE` dependent kind compares the remaining catalog with PostgreSQL's. A native driver test refuses a migration that runs `DROP SCHEMA public CASCADE` before running any statement.
**Depends on:** PGO-01
**Design:** ADR 0061 Decisions 2, 6 and 15.

### PGO-04 — Views and writes through views

- [x] `CREATE [OR REPLACE] [TEMP | TEMPORARY] [RECURSIVE] VIEW … [(columns)] [WITH (check_option, security_barrier, security_invoker)] AS query [WITH [CASCADED | LOCAL] CHECK OPTION]`, options as `postgresql:` keys of the view, defaults absent (ADR 0061 Decisions 2.2, 3.1). `CREATE OR REPLACE VIEW` under PostgreSQL's column rules (Decision 3.2), in every document (Decision 2.4).
      Done (PGO-04-1): every form parses and replays, with error messages checked natively. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#views-adr-0061-decisions-3-and-4-pgo-04-1).
- [x] Temporary views outside the structure; a view that reads a temporary relation is temporary (Decision 3.3). `RECURSIVE` views stored as PostgreSQL stores them (Decision 3.4).
      Done (PGO-04-1): temporary views are kept with the temporary tables, and a write through one is `NotModelledYet`; both recursive spellings give one model.
- [x] `ALTER VIEW [IF EXISTS]` every form: column defaults in the model, `OWNER TO`, `RENAME [COLUMN]`, `RENAME TO`, `SET SCHEMA`, `SET (…)`, `RESET (…)`; `DROP VIEW` with lists, `IF EXISTS`, `CASCADE`, `RESTRICT` (Decision 3.5).
      Done (PGO-04-2): every form replays, and view column defaults are stored in `postgresql:columnDefaults`; `OWNER TO` stays unmodelled (roles). See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#alter-view-and-drop-view-pgo-04-2).
- [x] Writes through views: the check option refused at creation where PostgreSQL refuses it, `mayAbort` kept, the checked conditions recorded for the language service; an `INSERT` through a view takes the view column's default first (Decision 4). `model/view-writes.ts` documents the order of rules, `INSTEAD OF` triggers and automatic updates; rules come at PGO-09.
      Done (PGO-04-3): the checked `WHERE`s are recorded on the view-write resolution, and view defaults fill omitted columns. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#writes-through-views-adr-0054-decision-52-pgq-05-3-adr-0061-decision-4-pgo-04-3).
- [x] `diff` and `generate`: view options, check options and column defaults written with `CREATE VIEW … WITH` and `ALTER VIEW`; a change PostgreSQL makes in place uses `CREATE OR REPLACE VIEW` or `ALTER VIEW`, any other a drop and create of the view and its dependents. Migration fixtures applied natively.
      Done (PGO-04-4): changes go in place by `ALTER VIEW` or `CREATE OR REPLACE VIEW`, otherwise the view and its dependents are dropped and created; `Views` is fully modelled except `OWNER TO`. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#diff-and-generate-for-views-pgo-04-4).
- [x] Replay: `DROP VIEW` drops temporary views; `DROP TABLE` and `DROP MATERIALIZED VIEW` refuse them, `DROP VIEW` refuses a temporary table (42809).
      Done (PGO-04-6): see [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#alter-view-and-drop-view-pgo-04-2).

**Acceptance:** the coverage report shows `Views` covered, and modelled except `ALTER VIEW … OWNER TO` (roles). Data-flow tests: an `INSERT` through a `LOCAL` and a `CASCADED` check-option view, an `INSERT` taking a view column default; native tests compare the rows PostgreSQL stores.
**Depends on:** PGO-01
**Design:** ADR 0061 Decisions 2, 3 and 4; ADR 0054 Decision 5.2.

### PGO-05 — Materialized views, their indexes and `REFRESH`

Decided (planner): view properties, column properties and indexes are `postgresql:` keys of the view's `options` (no core change); population is replay state, not model (ADR 0061 Decision 5).

- [x] `CREATE MATERIALIZED VIEW … USING`, `WITH (…)`, `TABLESPACE`, every option together, with the keys and defaults of ADR 0056 Decision 2 (ADR 0061 Decision 5.1).
  - PGO-05-3: replay, `fromDatabaseSchema` and `generate` (PGO-05-5) handle the clauses. Record: [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md).
- [x] `ALTER MATERIALIZED VIEW [IF EXISTS]` every form, several actions in one statement, `ALL IN TABLESPACE`; `DROP MATERIALIZED VIEW` with lists, `IF EXISTS`, `CASCADE`, `RESTRICT`.
  - PGO-05-3: all parsed and modelled except the `OWNER TO` and `ALL IN TABLESPACE` probes (roles setup).
- [x] Indexes on materialized views; the refusal of an index on one goes; the driver introspects them (Decision 5.2).
  - PGO-05-2: replay, index statements, view drop and write-back handle `postgresql:indexes`; generated by PGO-05-5, introspected by PGO-05-6.
- [x] Population in replay; a read of a view replay knows unpopulated is refused (Decision 5.3).
  - PGO-05-4: `Structure.unpopulated` replay state; reads of an unpopulated view refused as `IncompatibleChange` 55000.
- [x] `REFRESH MATERIALIZED VIEW [CONCURRENTLY] … [WITH [NO] DATA]` as a data statement: names, flows (`truncate`, then `insert` from the query), no finalize question, `CONCURRENTLY` preconditions, cost preview locks (Decision 5.4, 5.5; ADR 0053 Decision 2 amended). The driver allowlist accepts it, `CONCURRENTLY` included, in the migration transaction (PostgreSQL 18.7 allows it; ADR 0061 Decision 5.5).
  - PGO-05-4: codec, names, flows, refusals, cost locks, ADR 0053 amended; PGO-05-6: driver allowlist and native test in the migration transaction.
- [x] `diff` and `generate`: materialized view properties and indexes, written after the view and again after a recreate. Migration fixtures applied natively.
  - PGO-05-5: in-place changes and re-creation; fixtures run natively up and down.
  - PGO-05-6: the driver reads and fingerprints properties, column properties and indexes; six fixtures left `migrations-driver-pending`. Record: [DEVELOPMENT.md](../../libs/postgresql-driver/DEVELOPMENT.md).

**Acceptance:** the coverage report shows `Materialized views` and the three `REFRESH` forms covered, and modelled except `OWNER TO` and `ALL IN TABLESPACE` (roles). A native test runs a migration that refreshes a view concurrently.
**Depends on:** PGO-04
**Design:** ADR 0061 Decision 5; ADR 0056 Decision 2; ADR 0053 Decision 5.2.

### PGO-06 — Functions, procedures and routines

- [x] Core: `functions` entries gain a `kind` key (absent for a function); one name space for every kind (ADR 0061 Decisions 2.1, 7.1).
      Done: one name space; a duplicate signature of any kind is `DuplicateFunction`, a kind change under `OR REPLACE` is `WrongObjectKind`. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#procedures-adr-0061-decision-77-pgo-06-3).
- [x] Every `CREATE FUNCTION` option: `WINDOW`, `[NOT] LEAKPROOF`, `SUPPORT`, `SET` of any parameter (names checked, `FROM CURRENT`), `TRANSFORM FOR TYPE` (`NotModelledYet`, Decision 15.2), `%TYPE`, options in any order (Decision 7.3).
      Done (PGO-06-1): all options replayed and written by `fromDatabaseSchema`; `TRANSFORM` is `NotModelledYet`. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#create-function-options-adr-0061-decision-73-pgo-06-1).
- [x] Languages `internal` and `c` (`AS 'obj_file', 'link_symbol'`), other names recorded as written; pseudo-types where PostgreSQL accepts them (Decisions 7.4, 7.5). The 33 base type and `CANONICAL` probes of ADR 0057 replay.
      Done (PGO-06-2): the 33 probes replay and read modelled. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#create-function-languages-and-pseudo-types-adr-0061-decisions-74-and-75-pgo-06-2).
- [x] `BEGIN ATOMIC … END` bodies parsed, resolved and stored resolved; their references are dependencies; renames follow (Decision 7.6).
      Done (PGO-06-4): bodies stored resolved, written targets are dependencies, utility statements are `IncompatibleChange`; dropping or retyping a column only a `MERGE` action writes is `NotModelledYet` (model limit). See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#begin-atomic-bodies-adr-0061-decision-76-pgo-06-4).
- [x] `CREATE [OR REPLACE] PROCEDURE` in every form (Decision 7.7).
      Done (PGO-06-3): every form modelled except `TRANSFORM`; a procedure called in a query is `WrongObjectKind`.
- [x] `ALTER FUNCTION`, `ALTER PROCEDURE`, `ALTER ROUTINE` in every form (options, `RESET`, `RENAME TO`, `OWNER TO`, `SET SCHEMA`, `[NO] DEPENDS ON EXTENSION`, several actions, `RESTRICT`), names with or without argument lists; `DROP FUNCTION | PROCEDURE | ROUTINE` with lists, `IF EXISTS`, `CASCADE`, `RESTRICT`.
      Done (PGO-06-5, PGO-06-6): every `ALTER` and `DROP` form replayed and checked natively; `OWNER TO` blocked by roles; a rename or move is `NotModelledYet` when a caller reaches the routine among other overloads. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#alter-function-procedure-routine-pgo-06-5) and [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#drops-if-exists-lists-restrict-and-cascade-adr-0056-decision-9-pgt-02).
- [x] `CREATE OR REPLACE` in every document (ADR 0061 Decision 2.4).
      Done: no schema-file `DuplicateFunction` for functions or procedures; a replacement PostgreSQL refuses keeps `InvalidFunctionReplacement`.
- [x] `diff` and `generate`: every option, procedures, `ALTER FUNCTION` for changes PostgreSQL makes in place, `CREATE OR REPLACE` or drop and create otherwise (`replaceableInPlace`). Migration fixtures applied natively. Codegen ignores procedures.
      Done (PGO-06-7): `generate` writes every option and procedures, fixtures apply natively; `DEPENDS ON EXTENSION` is still refused by `generate`. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#generate-pgo-06-7).

- [x] Driver: `inspect` and `extract` read procedures, window functions, `LEAKPROOF`, `SUPPORT`, every `SET`, the languages `internal` and `c`, `VARIADIC`, `internal` and other pseudo-type signatures and SQL-standard bodies; the fingerprint covers them and the owner; the allowlist accepts `CREATE PROCEDURE`, `ALTER FUNCTION | PROCEDURE | ROUTINE` and `DROP PROCEDURE | ROUTINE`, keeps `BEGIN ATOMIC` bodies whole, and still refuses `CALL`, `DO` and `EXECUTE`.
      Done (PGO-06-8): driver fixtures apply; the five sections are fully parsed and modelled except `TRANSFORM` and `OWNER TO`. PGO-06-9: a C `linkSymbol` equal to the function name is absent in replay and `inspect`. PGO-06-10: a live `SET … FROM CURRENT` counts as such in desired and adopt verification. See [DEVELOPMENT.md](../../libs/postgresql-driver/DEVELOPMENT.md#routines-pgo-06-8). PGO-06-11 (libs/postgresql): a `SUPPORT` reference is a dependency in drops, renames and moves.

**Acceptance:** the coverage report shows `CREATE FUNCTION`, `CREATE PROCEDURE`, `ALTER FUNCTION`, `ALTER PROCEDURE` and `ALTER ROUTINE` covered, and modelled except the `TRANSFORM` and `OWNER TO` probes (later roadmaps); the 33 probes of ADR 0057 Decision 11.1 modelled; the `CALL` setup replays.
**Depends on:** PGO-01
**Design:** ADR 0061 Decisions 2 and 7; ADR 0057 Decision 2; ADR 0023.

### PGO-07 — Aggregates and calls in the data-flow model

- [x] `CREATE [OR REPLACE] AGGREGATE` in both syntaxes with every option, ordered-set and hypothetical; support functions checked by signature; `INITCOND` checked against the state type (ADR 0061 Decision 9.1).
      Done (PGO-07-1): parsed, modelled and checked. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#aggregates-adr-0061-decision-91-pgo-07-1).
- [x] Calls of declared aggregates typed by the helper of ADR 0057, ordered-set and hypothetical calls included (Decision 9.2).
      Done (PGO-07-2): calls resolve and type like built-in aggregates. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#calls-pgo-07-2).
- [x] `ALTER AGGREGATE` (`RENAME TO`, `OWNER TO`, `SET SCHEMA`), `DROP AGGREGATE` with signatures, lists and options (Decision 9.3).
      Done (PGO-07-3): parsed and modelled except `OWNER TO` (roles). See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#alter-aggregate-and-drop-aggregate-pgo-07-3).
- [x] Calls in the data-flow model: the volatile-call rule over every call the statement runs (views read, defaults filled, generated columns and `CHECK` constraints evaluated, aggregate support functions); policies and rule actions join at PGO-10 and PGO-09 (Decision 8).
      Done (PGO-07-4): `runCalls` collects the calls; volatile gives "every table", `STABLE` keeps today's flows. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#calls-a-statement-runs-adr-0061-decision-82-pgo-07-4). PGO-07-7: the calls that foreign-key actions run on rewritten child rows count too.
- [x] `diff` and `generate` for aggregates, after their support functions. Migration fixtures applied natively.
      Done (PGO-07-5): ordered around support functions, fixtures run up and down natively. See [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#generate-pgo-07-5).

**Acceptance:** the coverage report shows `CREATE AGGREGATE` and `ALTER AGGREGATE` covered, and modelled except `ALTER AGGREGATE … OWNER TO` (roles). Data-flow tests: an `INSERT` filling a default that calls a volatile function, a query on a view that calls one, a call of an aggregate with a volatile `SFUNC`, each "may write anything"; the same with `STABLE` functions keeps today's flows.
**Depends on:** PGO-04, PGO-06
**Design:** ADR 0061 Decisions 8 and 9.

### PGO-08 — Triggers and event triggers

- [x] Triggers: `CONSTRAINT TRIGGER … FROM`, every deferral spelling, whole-row `OLD` and `NEW` in `WHEN`, `ALTER TRIGGER … RENAME TO`, `[NO] DEPENDS ON EXTENSION`, `DROP TRIGGER [IF EXISTS] … [CASCADE | RESTRICT]`; `CREATE OR REPLACE TRIGGER` in every document (ADR 0061 Decisions 10.1, 2.4).
      Done: `TRIGGER` 15/15 covered and modelled (`libs/postgresql/DEVELOPMENT.md` "Triggers").
- [x] Core: the `eventTriggers` list; `diff` compares it.
      Done: `DatabaseSchema.eventTriggers` with changes and procedures; other dialects refuse them (`libs/core/DEVELOPMENT.md` "Event triggers").
- [x] `CREATE EVENT TRIGGER` with every event, `WHEN TAG IN (…)`, `EXECUTE FUNCTION | PROCEDURE`; `ALTER EVENT TRIGGER` (`ENABLE [REPLICA | ALWAYS]`, `DISABLE`, `OWNER TO`, `RENAME TO`); `DROP EVENT TRIGGER` with options (Decision 10.3). The `event_trigger` result is checked.
      Done: `EVENT TRIGGER` 7/7 covered, modelled except `OWNER TO` (`libs/postgresql/DEVELOPMENT.md` "Event triggers").
- [x] Data flow: event triggers fire nothing in replay, recorded in `libs/postgresql/DEVELOPMENT.md` as a known limit (Decision 10.4).
      Done: recorded under "Event triggers" > Known limits.
- [x] `diff` and `generate`: event triggers after their functions, state with `ALTER EVENT TRIGGER`. Migration fixtures applied natively.
      Done: ordering and `ALTER EVENT TRIGGER` state in `libs/postgresql/DEVELOPMENT.md` "Generate (PGO-08-4)".
- [x] Review fix (PGO-08-5): `ALTER SCHEMA … RENAME` follows an event trigger's function (Decisions 6.2, 10.3).
      Done: `moveResidents` rekeys `eventTriggers`; native case in `tests/native/event-triggers.ts`.

**Acceptance:** the coverage report shows `TRIGGER` and `EVENT TRIGGER` covered, and modelled except `ALTER EVENT TRIGGER … OWNER TO` (roles).
**Depends on:** PGO-06
**Design:** ADR 0061 Decision 10; ADR 0056 Decision 8.4; ADR 0048 D2.

### PGO-09 — Rules and their rewrite

- [x] Core: the `rules` list.
      Done: `DatabaseSchema.rules`; other dialects refuse them (`libs/core/DEVELOPMENT.md` "Rules").
- [x] `CREATE [OR REPLACE] RULE` with every event, `WHERE`, `ALSO`, `INSTEAD`, `NOTHING`, one or several actions, `NOTIFY` as a rule action; the `"_RETURN"` `ON SELECT` rule of a view, its target list matching the view's columns exactly (ADR 0061 Decisions 11.1, 11.2).
      Done: codec, model, replay checks, write-back (`libs/postgresql/DEVELOPMENT.md` "Rules"); PGO-09-3: rule reads and writes are dependencies, renames and moves rewrite the stored rule (`libs/postgresql/DEVELOPMENT.md` "Rule dependencies").
- [x] `ALTER RULE … RENAME TO`, `DROP RULE [IF EXISTS] … [CASCADE | RESTRICT]`; `ALTER TABLE … ENABLE [REPLICA | ALWAYS] | DISABLE RULE` modelled, the `NotModelledYet` of ADR 0056 Decision 11.2 removed.
      Done: rules follow their relation on drop, rename and move.
- [x] The rewrite of `INSERT`, `UPDATE` and `DELETE` on tables and views with enabled rules, in PostgreSQL's order, on one snapshot, a query that reads an earlier query's writes getting opaque rows and values (Decision 11.4), recursive, with `OLD` and `NEW` substituted; writes through views take rules first (Decisions 11.3, 11.4, 4.1). Rule actions join the calls of Decision 8.2.
      Done (PGO-09-4): `model/rule-rewrite.ts`; rules an automatic view update reaches stay `NotModelledYet` (`libs/postgresql/DEVELOPMENT.md` "Rule rewrite in data flows").
- [x] PostgreSQL's refusals for `RETURNING`, `ON CONFLICT`, `MERGE`, data-modifying `WITH` and recursion (Decision 11.5).
      Done: PostgreSQL's messages (0A000 → `IncompatibleChange`); unconditional `INSTEAD` with `RETURNING` and a single `INSTEAD` action under `WITH` modelled (`libs/postgresql/DEVELOPMENT.md` "Rule refusals").
- [x] `diff` and `generate`: rules after their relations and what their actions read, rule state with `ALTER TABLE`. Migration fixtures applied natively.
      Done: `migration/rules.ts`, four fixtures run natively up and down; `RULE` 10/10, 4 state probes modelled (`libs/postgresql/DEVELOPMENT.md` "Rules in a migration").

**Acceptance:** the coverage report shows `RULE` covered and modelled, and the 4 `ENABLE` and `DISABLE RULE` probes of `ALTER TABLE: triggers, rules and row security` modelled. Differential tests compare the rows PostgreSQL writes with the flows for an `ALSO` rule on `INSERT`, an `ALSO` rule on `DELETE`, a conditional `INSTEAD` rule and an `INSTEAD` rule on a view.
**Depends on:** PGO-04, PGO-07
**Design:** ADR 0061 Decision 11 (11.4 for the flows); ADR 0054 Decisions 2 and 5.2.

### PGO-10 — Policies and row-level security

- [x] Core: the `policies` list; `diff` compares it.
      Done: `DatabaseSchema.policies` with changes and procedures (`libs/core/DEVELOPMENT.md` "Policies").
- [x] `CREATE POLICY` with `AS`, `FOR`, `TO` (roles recorded as written), `USING`, `WITH CHECK`; `ALTER POLICY` every form; `DROP POLICY` with options (ADR 0061 Decision 12.1).
      Done (PGO-10-2): codec, replay, dependencies, renames and write-back; the two `TO` probes stay blocked by their roles setup (`libs/postgresql/DEVELOPMENT.md` "Policies").
- [x] Row security in data flows when it is enabled: reads and matched rows `filtered` by an `OpaqueCondition` over the policies' reads, default deny included; writes `mayAbort`; the policies' reads and calls join the statement's; `TRUNCATE` and referential actions unaffected (Decision 12.2). The limit of Decision 12.3 is recorded in `libs/postgresql/DEVELOPMENT.md` and the README.
      Done (PGO-10-3): `DataResolution.rowSecurity` and `secured` in the flows (`libs/postgresql/DEVELOPMENT.md` "Row security in data flows").
- [x] `diff` and `generate`: policies after their table, the expressions' objects and the row-security property of ADR 0056. Migration fixtures applied natively.
      Done (PGO-10-4): `CREATE`, in-place `ALTER` and drop plus create; fixtures run natively up and down (`libs/postgresql/DEVELOPMENT.md` "Policies in a migration").
      Review fix (PGO-10-5): policy targets follow table renames.

**Acceptance:** the coverage report shows `POLICY` covered, and modelled: seven `POLICY` forms, the two `TO` forms owned by roles. Fit tests: a fill `UPDATE` on a table with row security enabled asks, as an `UPDATE` with an opaque `WHERE` does; the same table without it keeps today's outcome.
**Depends on:** PGO-07
**Design:** ADR 0061 Decisions 12 and 1.5; ADR 0056 Decision 2.

### PGO-11 — Extensions

Decided (ADR 0061 Decision 13): members recorded on the member (`postgresql:memberOf`); relocatability and default version from the catalog. `plpgsql` is present by default like `public` (13.4): every model's `extensions` holds a schema-less `{ name: "plpgsql" }` (read as `pg_catalog`), absent once dropped; `generate` and `fromDatabaseSchema` write `DROP EXTENSION plpgsql` or `CREATE EXTENSION plpgsql` only when its presence changes.

- [x] `CREATE EXTENSION … CASCADE` (the catalog's requirements declared in the same schema); `ALTER EXTENSION … UPDATE` without `TO`, `SET SCHEMA` with relocatability from the catalog (ADR 0061 Decisions 13.1, 13.2). PGO-11-2 done: [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), section "Extensions: CASCADE, UPDATE, SET SCHEMA, DROP".
- [x] `ALTER EXTENSION … ADD | DROP` of every member kind this dialect models (schemas, tables, sequences, views, materialized views, functions, procedures, routines, aggregates, types, domains, collations, event triggers); members recorded, written after their objects, dropped with the extension. The other member kinds parse and are `NotModelledYet` (Decision 15.2). PGO-11-3: the 14 modelled kinds are done (`postgresql:memberOf`, 55000 and 2BP01 checks, `DROP EXTENSION` and `SET SCHEMA` of members, write-back, native `pg_depend` tests; [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), section "Extension members"). Known limit (decided 2026-12-18, ADR 0061 Decisions 13.3 and 15.3): dropping a catalog member (a type or function of a listed extension) is `NotModelledYet`, because the model has no external type but enums.
- [x] `plpgsql` present in every database: `CREATE EXTENSION plpgsql` refused as PostgreSQL refuses it, `DROP EXTENSION plpgsql` modelled, `BuiltinExtension` removed; the model's record chosen so that generated output stays unchanged (Decision 13.4). Done (PGO-11-5): [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), section "plpgsql present by default".
- [x] Extensions the catalog does not list are accepted and recorded; their objects are declared through `DECLARE EXTERNAL` (ADR 0061 Decision 13.5). PGO-11-2 done; `UnknownExtension` is gone.
- [x] `DROP EXTENSION` with lists, `IF EXISTS`, `CASCADE`, `RESTRICT`, members and their dependents (Decision 13.6). Lists, options and the dependents `dropExtension` finds are done (PGO-11-2); members are done (PGO-11-3).
- [x] `diff` and `generate`: members, schema moves, `CASCADE` never written (each extension is declared). Migration fixtures applied natively. PGO-11-4 done: [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), section "Generate for extension members and moves"; four `extension-*` fixtures run up and down.

**Acceptance:** the coverage report shows `EXTENSION` covered, and modelled except the 32 member forms owned by the catalog objects roadmap. A native test per member kind compares `pg_depend` after `ADD` and `DROP`.
**Depends on:** PGO-03, PGO-05, PGO-07, PGO-08
**Design:** ADR 0061 Decisions 13 and 13.5; ADR 0026.

### PGO-12 — Comments and extended statistics

Driver scope (decided 2026-12-18): extended statistics only; `comments-objects-*` fixtures stay in `migrations-driver-pending` because the driver reads no rules, policies, RLS, aggregates or event triggers. Only the fingerprint reads the statistics owner.

- [x] Core: `CommentTarget` gains every kind of ADR 0061 and ADR 0057; the `statistics` list. PGO-12-1: `statistics` list, comments on rules, policies and event triggers, four new `CommentTarget` kinds and `DuplicateStatistics` in core; other dialects refuse statistics ([core DEVELOPMENT.md](../../libs/core/DEVELOPMENT.md)).
- [x] `COMMENT ON` every kind: `AGGREGATE` with aggregate signatures, `PROCEDURE`, `ROUTINE`, routine names without arguments when unique, `EVENT TRIGGER`, `POLICY`, `RULE`, `STATISTICS`, `DOMAIN`, `COLLATION`, `CONSTRAINT … ON DOMAIN`; the kinds of later roadmaps parse and are `NotModelledYet` (ADR 0061 Decisions 14.1, 15). Phase 12c writes the new kinds; the driver allowlist's `commentKinds` follows. PGO-12-5 done: typed targets, replay and `fromDatabaseSchema` write-back, checked natively; `generate` is PGO-12-6. `COMMENT ON FUNCTION` finds an aggregate, as the engine does ([libs/postgresql DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), "Comments"). PGO-12-8: the driver script check accepts every new kind.
- [x] `CREATE STATISTICS` with every form, derived names, kinds and expressions; `ALTER STATISTICS` and `DROP STATISTICS` in every form; statistics dropped with their column or table (Decision 14.2). Decided 2026-12-18 (planner): 54011 and a type with no default btree class are `IncompatibleChange`; expressions' functions, types and labels are dependencies; terms read `stats_param` (ADR 0061 Decision 14.2). PGO-12-2-b: statements, replay, 54011, btree-class checks and shared bare terms done and checked natively ([libs/postgresql DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), "Extended statistics"); dependencies of expressions are PGO-12-2-c. PGO-12-2 done: codec, model, PostgreSQL's checks, derived names, lifecycle, expression dependencies, write-back; [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), section "Extended statistics". diff/generate in PGO-12-4.
- [x] `LIKE … INCLUDING STATISTICS` copies extended statistics (Decision 14.3; ADR 0056 Decision 10.1 amended). PGO-12-3 done: derived names, kinds and expressions copied, target and owner not; native check in `tests/native/statistics.ts` ([libs/postgresql DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), "LIKE").
- [x] `diff` and `generate` for statistics and every comment kind. Migration fixtures applied natively; the native suite compares `pg_description` and `pg_statistic_ext`.
      Done: statistics ordered around their table, columns and functions, renames followed (fixtures `statistics-*`); phase 12c comments every new kind, including created or recreated objects (fixtures `comments-objects-*`, "Comment migrations").
      PGO-12-7: the driver reads statistics (inspect, extract, fingerprint with owner and target, allowlist) and the nine `statistics-*` fixtures apply through it; rules, policies, row-level security, aggregates and event triggers stay unread, so `comments-objects-*` stay pending ([driver DEVELOPMENT.md](../../libs/postgresql-driver/DEVELOPMENT.md), "Statistics").

**Acceptance:** the coverage report shows `COMMENT ON` and `STATISTICS` covered, and modelled except the forms owned by the roles and catalog objects roadmaps.
**Depends on:** PGO-09, PGO-10, PGO-11
**Design:** ADR 0061 Decision 14; ADR 0029.

### PGO-13 — Rejection probes, 100%, documentation and release

- [x] PostgreSQL rejection probes for these sections where a rule is easy to get too loose: `REFRESH … CONCURRENTLY … WITH NO DATA`, `CREATE POLICY … FOR INSERT USING`, `CREATE POLICY … FOR SELECT WITH CHECK`, `CREATE RECURSIVE VIEW` without a column list, `CREATE CONSTRAINT TRIGGER … FOR EACH STATEMENT`, an unknown event trigger event, option clauses in the wrong place, reserved words as names, forms the grammar diagrams suggest that PostgreSQL refuses. Checked with `--native`, in `relations.ts`, `objects.ts` and `statements.ts`. Done (PGO-13-1, PGO-13-2): the object sections gained rejection probes, all refused with SQLSTATE 42601 on PostgreSQL 18.7; the parser now refuses an unknown event trigger event or filter variable, a repeated `tag` filter and `CONSTRAINT TRIGGER … FOR ROW`.
- [x] The sections of this roadmap read 100% parsed and 100% modelled, except the probes owned by later roadmaps listed in Goal and scope; no rejection probe is accepted. Done (PGO-13-1, PGO-13-2): every section reads 100.0% coverage, the report 72.5% parsed and 68.0% modelled, 633 of 633 rejection probes refused, no defect.
- [x] `pnpm bench:dialects` is within the PGO-01 budget; `pnpm coverage:syntax` within its 4 s budget. Done (PGO-13-5): parse 1.01, analyze 1.01, toDatabaseSchema 1.03 (budget 1.25); `coverage:syntax --check` median 2.76 s, within the 3 s budget set at PGO-02 ([parser speed](../../libs/postgresql/DEVELOPMENT.md#budget-check-at-pgo-13-2026-12-18), [coverage time](../../apps/syntax-coverage/DEVELOPMENT.md#time-budget)).
- [x] Migrations accept every form the dialect parses before `COMMIT`; the driver allowlist no longer refuses them (ADR 0046 Decision 2.1). `CALL`, `DO` and `EXECUTE` stay refused. Done (PGO-13-3): the allowlist takes aggregates, event triggers, rules, policies, `CREATE OR REPLACE TRIGGER` and temporary sequences; `COMMENT ON` is unchanged ([driver record](../../libs/postgresql-driver/DEVELOPMENT.md#script-protocol)). Fixed (PGO-13-9): the splitter keeps semicolons inside parentheses, so a multi-action rule is one statement.
- [x] `libs/postgresql/README.md` covers views, materialized views, routines, aggregates, triggers, event triggers, rules, policies, extensions, comments and statistics, their effects on data statements and the known limits of ADR 0061 Decision 15; `libs/postgresql/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README is current. Done (PGO-13-4): stale "not yet" statements removed, aggregates, event triggers, call rule and a Known limits section added to the README; root README figures 72.5% / 68.0%.
- [x] Changesets for each changed package; `.changeset/postgresql-schema-objects-with-postgresql.md` is `major`, with a `Breaking:` line per concern (AST, core lists and `CommentTarget`, `DataFlow.step` if added, `REFRESH` class, `OR REPLACE` in schema files, `UnknownExtension` and `BuiltinExtension`, the removed refusal of an index on a materialized view, row security and call outcomes). Done (PGO-13-6): `postgresql-schema-objects-with-postgresql.md` (major), `postgresql-schema-objects-core.md`, `postgresql-schema-objects-postgresql-driver.md` (major), `postgresql-schema-objects-core-refusals-{mysql,duckdb}.md` (major) and `postgresql-schema-objects-core-refusals-sqlite.md` (patch). Fixed (PGO-13-8): the PostgreSQL changeset's views, functions, plpgsql and AST-rename notes match the fixtures and the source.
- [x] The `function-replace` fixture is back in `fixtures/migrations` (PGO-06-7 had parked it in `migrations-driver-pending`; its `ALTER FUNCTION … PARALLEL SAFE COST 5` is now applied). Done (PGO-13-10): it passes the native pair case and the driver suite (735 passed, 2 skipped); no file content changed.

**Acceptance:** `pnpm verify` passes; the sections of this roadmap read 100% parsed and 100% modelled in the PostgreSQL report, with the listed exceptions; the report reads about 72.5% parsed and 68.0% modelled.
**Depends on:** PGO-02, PGO-03, PGO-04, PGO-05, PGO-06, PGO-07, PGO-08, PGO-09, PGO-10, PGO-11, PGO-12
**Design:** ADR 0053, ADR 0055, ADR 0061.

## Later, out of scope

- A warning (not a refusal) when a schema file defines the same object more than once with `CREATE OR REPLACE` and the definitions differ: the file stays valid and its end state is the last definition (ADR 0061 Decision 2.4), but the warning names both locations so an accidental second definition is seen. Wanted by the user: to do at some point, not optional.
- Ordered rule-rewrite steps (`DataFlow.step` in core) for exact flows when a rewritten query reads what an earlier one writes (ADR 0061 Decision 11.4).

- Catalog objects roadmap: operators, operator classes and families, casts, conversions, languages (`CREATE LANGUAGE`, and checks of the language names this roadmap records as written), transforms (`TRANSFORM FOR TYPE`), access methods, text search objects, foreign data wrappers, servers, user mappings, foreign tables, publications, subscriptions, security labels; their `ALTER EXTENSION … ADD | DROP` and `COMMENT ON` forms (52 forms, 53 probes).
- Roles and privileges roadmap: roles, databases, tablespaces, `GRANT` (also as a schema element), `REVOKE`, default privileges, `OWNED`, `ALTER SYSTEM`, large objects; checks of owners and policy roles; the privileges `LEAKPROOF`, `C` and `internal` functions and event triggers need; whether a migration role bypasses row security; `CREATE SCHEMA AUTHORIZATION CURRENT_USER` without a name; `COMMENT ON ROLE`, `DATABASE`, `TABLESPACE`, `LARGE OBJECT` (22 forms and 60 probes).
- Operational statements roadmap: `COPY`, cursors, prepared statements beyond `PREPARE`, transactions, session settings (`row_security`, `session_replication_role`), maintenance, `LOCK`, `NOTIFY`, `LISTEN`, `DO` and `CALL` beyond `OpaqueStatement` (`CALL` parses there; its setup replays after this roadmap).
- Exact side writes of routines with SQL-standard bodies, and of trigger functions; event triggers in the data-flow model.
- View columns in the semantic contract and codegen (ADR 0029 Decision 5).
- Table and view check conditions in fit checks (ADR 0048 Decision 7, "Constraint fit (later)").
- Experimental dialects.
