# PostgreSQL adoption roadmap

## Goal and scope

Make UncutSQL usable on real PostgreSQL projects, including databases that already exist. Today a typical PostgreSQL schema is rejected almost immediately (`serial`, enums, extensions, functions and triggers are unsupported). The CLI also cannot extract, adopt or compact a PostgreSQL database, so only projects started from scratch can use it.

Success is measured on real schemas, not on feature lists. A corpus of real-world PostgreSQL schemas sets priorities and tracks progress. The final milestone runs the full adoption workflow on an existing database: extract, adopt, edit, generate, apply, codegen.

This roadmap assumes the multi-dialect work ([multi-dialect roadmap](dialects.md)) provides whatever it depends on: grammar composition, the shared conformance suite, engine and provider contracts, and dialect selection in the language service. It does not cover npm publication.

## Architectural invariants

1. Every invariant of the dialect and code generation roadmaps still applies. In particular, core never interprets PostgreSQL syntax, and dialects never import drivers.
2. Nothing is silently dropped or ignored. A form that is not supported yet is rejected with its name and location. An object found in a live database that UncutSQL cannot represent is listed in a diagnostic.
3. The schema files describe the managed scope. Objects outside that scope (other tools' schemas, objects created by extensions, roles) are never altered or dropped. They can only be referenced if they are declared as external.
4. Migrations stay transactional by default. A step that PostgreSQL cannot run in a transaction (for example `CREATE INDEX CONCURRENTLY`) needs an explicit opt-in. Partial failure and resumption must be defined for it, following the MySQL implicit-commit work.
5. Bodies written in other languages (PL/pgSQL, SQL functions) are opaque text compared after a documented normalization. UncutSQL does not analyze or rewrite them.
6. A new kind of data in the semantic contract (for example a closed set of allowed values) is a general-purpose extension with at least two consumers. It is never a PostgreSQL switch in the mapper or generators.
7. Extract, then parse, then `toDatabaseSchema` must equal live introspection. Extracted files are canonical: formatting them changes nothing.
8. New syntax that names a table or column reports it in the language service: as a reference, an occurrence, or an unresolved name when it is not resolved. Navigation, rename and completion (editor autocomplete roadmap) rely on it, and a name the service does not report is silently missed by rename.

## Milestones

| ID     | Owner                          | Depends on     | Deliverable                                                     | Relative effort | Status  |
| ------ | ------------------------------ | -------------- | --------------------------------------------------------------- | --------------- | ------- |
| PGA-01 | Workspace / PostgreSQL         | —              | Real-schema corpus, coverage harness and ranked gap report      | Medium          | ✅ Done |
| PGA-02 | Core / CLI / PostgreSQL        | PGA-01         | Managed scope and external objects                              | Medium–high     | ✅ Done |
| PGA-03 | PostgreSQL / core              | PGA-01         | Sequences and `serial` types                                    | Medium          | ✅ Done |
| PGA-04 | PostgreSQL / core / TypeScript | PGA-01         | Enums, with allowed values in the semantic contract             | High            | ✅ Done |
| PGA-05 | PostgreSQL / driver            | PGA-02         | Extensions and extension-provided types                         | Medium–high     | ✅ Done |
| PGA-06 | PostgreSQL / core              | PGA-01         | Functions                                                       | High            | ✅ Done |
| PGA-07 | PostgreSQL / core              | PGA-06         | Triggers                                                        | Medium          | ✅ Done |
| PGA-08 | PostgreSQL                     | PGA-01         | Expression, index and view coverage                             | High            | ✅ Done |
| PGA-09 | PostgreSQL / codegen           | PGA-01         | Comments                                                        | Low–medium      | ✅ Done |
| PGA-10 | PostgreSQL / driver / CLI      | PGA-08         | Non-transactional steps: concurrent index creation              | Medium–high     | ✅ Done |
| PGA-11 | PostgreSQL / driver / CLI      | PGA-02, PGA-03 | `extract`                                                       | High            | ✅ Done |
| PGA-12 | PostgreSQL driver / CLI        | PGA-11         | `adopt`                                                         | Medium          | ✅ Done |
| PGA-13 | PostgreSQL driver / CLI        | PGA-11         | `compact`                                                       | Low–medium      | ✅ Done |
| PGA-14 | Workspace / demo               | PGA-12, PGA-13 | End-to-end adoption of an existing database                     | Medium          | ✅ Done |
| PGA-15 | Corpus-driven                  | PGA-14         | Next coverage wave (domains, row-level security, partitions, …) | Variable        | ✅ Done |

```mermaid
flowchart TD
    P1[PGA-01 Corpus] --> P2[PGA-02 Managed scope]
    P1 --> P3[PGA-03 Sequences]
    P1 --> P4[PGA-04 Enums]
    P1 --> P6[PGA-06 Functions]
    P1 --> P8[PGA-08 Expressions and indexes]
    P1 --> P9[PGA-09 Comments]
    P2 --> P5[PGA-05 Extensions]
    P6 --> P7[PGA-07 Triggers]
    P8 --> P10[PGA-10 Concurrent indexes]
    P2 --> P11[PGA-11 extract]
    P3 --> P11
    P11 --> P12[PGA-12 adopt]
    P11 --> P13[PGA-13 compact]
    P12 --> P14[PGA-14 End-to-end adoption]
    P13 --> P14
    P14 --> P15[PGA-15 Next wave]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class P1,P2,P3,P4,P5,P6,P7,P8,P9,P10,P11,P12,P13,P14,P15 done
```

Green nodes are done, yellow nodes are in progress. The Status column and the `class` lines of the diagram are updated when a milestone starts or closes: the task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

`extract` (PGA-11) requires only managed scope and sequences. Every coverage milestone finished before it widens what it can extract. Coverage milestones that are not finished make `extract` list the objects it cannot represent, per invariant 2.

### PGA-01 — Real-schema corpus, coverage harness and ranked gap report

- [x] Assemble a corpus of real PostgreSQL schemas with compatible licenses: open-source applications, ORM output (Prisma, Rails, Django, Drizzle, TypeORM) and schema-only `pg_dump` output. Record the source, license and PostgreSQL version of each.
- [x] Separate two inputs: hand-written or ORM-generated DDL, which users would write in schema files, and `pg_dump` output, which `extract` must handle without the user rewriting it.
- [x] Add a harness that parses each schema, models it and records every rejected form with its count. Where possible, also load each schema in native PostgreSQL to confirm it is valid.
  - PGA-01-1: harness in `apps/postgresql-corpus` (`pnpm corpus:postgresql`); [record](../postgresql-adoption.md#pga-01-1--corpus-harness).
  - PGA-01-2: `--native` records `valid`/`invalid`/`unverified` per entry; [record](../postgresql-adoption.md#pga-01-2--native-validity-check).
  - PGA-01-3: ten `ddl` entries (hand-written, Prisma, Drizzle); [record](../postgresql-adoption.md#pga-01-3--ddl-corpus-entries).
  - PGA-01-4: five `pg_dump` entries; [record](../postgresql-adoption.md#pga-01-4--pg_dump-corpus-entries-and-ranked-report).
- [x] Publish a ranked report: the forms that block the most schemas, and the share of the corpus accepted without changes. See [the corpus report](../postgresql-corpus-report.md).
- [x] Record an ADR that confirms or reorders PGA-02 to PGA-10 from the report, and decides whether out-of-line constraints (`ALTER TABLE … ADD CONSTRAINT`) belong in schema files.
  - PGA-01-5: [ADR 0019](../adr/0019-postgresql-adoption-priorities.md) sets the order, puts out-of-line constraints in PGA-03, baseline acceptance 1 of 15 (6.7%); [record](../postgresql-adoption.md#pga-01-5--adoption-priorities-adr).

**Acceptance:** the harness runs in `pnpm check` or a dedicated command, and the report can be reproduced. Each later milestone records the corpus acceptance rate it reaches.

### PGA-02 — Managed scope and external objects

Closed: corpus acceptance stays 1 of 15 (6.7%); a foreign key to an external table is generated, applied and drift-checked natively without changing the unmanaged schema ([PGA-02-9](../postgresql-adoption.md#pga-02-9--closure)); see the [milestone record](../postgresql-adoption.md#pga-02--managed-scope-and-external-objects-milestone).

- [x] Let the configuration declare which schemas UncutSQL manages, with `public` as the default.
  - PGA-02-1: scope, externals, introspection and apply check decided in [ADR 0024](../adr/0024-postgresql-managed-scope-and-external-objects.md); [record](../postgresql-adoption.md#pga-02-1--managed-scope-adr).
  - PGA-02-3: `managedSchemas` key, checked against the files; [record](../postgresql-adoption.md#pga-02-3--managed-schemas-configuration).
- [x] Let schema files declare external objects (for example `auth.users` in Supabase) that foreign keys, views and triggers can reference without UncutSQL creating, altering or dropping them.
  - PGA-02-2: core externals and `checkManagedScope`; [record](../postgresql-adoption.md#pga-02-2--core-externals-and-managed-scope).
  - PGA-02-4: `DECLARE EXTERNAL` syntax, refused by the model until PGA-02-5; [record](../postgresql-adoption.md#pga-02-4--declare-external-syntax).
  - PGA-02-5-a: externals in the model, canonical form and migrations; [record](../postgresql-adoption.md#pga-02-5-a--external-objects-in-the-model).
  - PGA-02-5-b: foreign key and view targets must be declared or external (breaking); [record](../postgresql-adoption.md#pga-02-5-b--undeclared-reference-targets).
  - PGA-02-6: editor support for externals and foreign keys to them; trigger references join in PGA-07; [record](../postgresql-adoption.md#pga-02-6--language-service-and-semantics).
- [x] Make drift detection and introspection ignore unmanaged schemas and objects owned by extensions (`pg_depend` with `deptype = 'e'`).
  - PGA-02-7: scoped introspection and fingerprint, extension objects ignored (breaking); [record](../postgresql-adoption.md#pga-02-7--scoped-introspection-and-drift).
- [x] Check at apply time that every declared external object exists with compatible columns.
  - PGA-02-8: every up transaction checks external tables and functions (breaking); [record](../postgresql-adoption.md#pga-02-8--apply-time-external-check).

**Acceptance:** a database with an unmanaged schema and a foreign key to an external table can be generated, applied and checked for drift. No statement touches the unmanaged schema.

### PGA-03 — Sequences and `serial` types

- PGA-03 closed: corpus acceptance 1 of 15 (6.7%); see [the milestone record](../postgresql-adoption.md#pga-03--sequences-and-serial-types-milestone).
- [x] Support `CREATE SEQUENCE` with its options and `OWNED BY`, and `nextval` defaults.
  - Done: [ADR 0022](../adr/0022-postgresql-sequences-and-serial.md) model ([PGA-03-3](../postgresql-adoption.md#pga-03-3--sequences-model-adr)), core `DatabaseSchema.sequences` with refusal in the other dialects ([PGA-03-4](../postgresql-adoption.md#pga-03-4--core-sequences)), `CREATE SEQUENCE` and `nextval` defaults ([PGA-03-5-a](../postgresql-adoption.md#pga-03-5-a--create-sequence-and-nextval-defaults)), driver introspection and drift ([PGA-03-8](../postgresql-adoption.md#pga-03-8--sequence-introspection-and-drift)).
- [x] Accept `smallserial`, `serial` and `bigserial` as the shorthand PostgreSQL expands them to (an owned sequence plus a default). Record the spelling so that formatting preserves it.
  - Done: all six spellings parse, format as written and expand to an owned sequence ([PGA-03-5-b](../postgresql-adoption.md#pga-03-5-b--serial-types)).
- [x] Generate migrations for created, altered, renamed and dropped sequences, and for switching between `serial` and identity columns where PostgreSQL allows it.
  - Done: sequence migrations and `serial`↔identity switches apply natively ([PGA-03-7](../postgresql-adoption.md#pga-03-7--sequence-migrations)).
- [x] Resolve `serial` and `nextval` defaults as values generated by the database for code generation.
  - Done: `serial` columns are optional on insert in Kysely and Effect SQL ([PGA-03-9](../postgresql-adoption.md#pga-03-9--nextval-defaults-in-code-generation)).
- [x] Accept out-of-line declarations in schema files and fold them into the declared object: `ALTER TABLE [ONLY] … ADD [CONSTRAINT name] …`, `ALTER TABLE [ONLY] … ALTER COLUMN … SET DEFAULT` and `ALTER SEQUENCE … OWNED BY`, as [ADR 0019 Decision 3](../adr/0019-postgresql-adoption-priorities.md#decision-3--out-of-line-constraints-belong-in-schema-files) limits them.
  - Done: `ADD CONSTRAINT` ([PGA-03-1](../postgresql-adoption.md#pga-03-1--out-of-line-constraints)), `SET DEFAULT` ([PGA-03-2](../postgresql-adoption.md#pga-03-2--out-of-line-defaults)) and `OWNED BY` ([PGA-03-6](../postgresql-adoption.md#pga-03-6--alter-sequence-owned-by)) fold into the declared object.

**Acceptance:** native round trips, and Kysely and Effect SQL output that treats `serial` columns as optional on insert.

### PGA-04 — Enums, with allowed values in the semantic contract

- [x] Support `CREATE TYPE … AS ENUM` and columns, arrays, defaults and casts that use enum types.
  - PGA-04-1: design in [ADR 0028](../adr/0028-postgresql-enums.md), slices PGA-04-2 to PGA-04-11; [record](../postgresql-adoption.md#pga-04-1--enums-model-adr).
  - PGA-04-2-a: core `enums` kind; [record](../postgresql-adoption.md#pga-04-2-a--core-enums). PGA-04-2-b: enum and value rename decisions; [record](../postgresql-adoption.md#pga-04-2-b--enum-decisions).
  - PGA-04-3: enum statements and user type names parse and format; [record](../postgresql-adoption.md#pga-04-3--enum-syntax).
  - PGA-04-4-a: schema files model enums, external enums and references; [record](../postgresql-adoption.md#pga-04-4-a--enum-model). PGA-04-4-b: unknown literals refused, `enum_ops` accepted; [record](../postgresql-adoption.md#pga-04-4-b--enum-literals-and-enum_ops).
  - PGA-04-5: language service for enum types within one document; [record](../postgresql-adoption.md#pga-04-5--enum-language-service).
- [x] Migrations: `ALTER TYPE … ADD VALUE [BEFORE | AFTER]` and `RENAME VALUE`. Removing or reordering values is refused with a way forward, or rewritten through a new type if an ADR accepts the data and locking cost.
  - PGA-04-6-a: enum types and labels migrate; removal and reordering refused; [record](../postgresql-adoption.md#pga-04-6-a--enum-migrations).
  - PGA-04-7: columns retype to, from and between enums (the removal's way forward); [record](../postgresql-adoption.md#pga-04-7--retyping-through-enums).
  - PGA-04-8: PostgreSQL driver introspects enums, reports drift, checks externals; [record](../postgresql-adoption.md#pga-04-8--enum-introspection-and-drift).
- [x] Handle the transaction restriction: a value added by `ADD VALUE` cannot be used in the same transaction. Either refuse plans that add a value and use it, or split them in a documented way.
  - PGA-04-6-b: such plans are refused (`NewEnumValueUsed`); enum and value renames carry into dependents; [record](../postgresql-adoption.md#pga-04-6-b--carried-enum-renames-and-new-values).
- [x] Add a general "allowed values" refinement to the semantic contract, used by PostgreSQL enums and MySQL `enum` (ADR 0011 lists it as a follow-up). Map it to TypeScript literal unions in Kysely and Effect SQL.
  - PGA-04-9: refinement in core, MySQL, DuckDB and the TypeScript mapper; [record](../postgresql-adoption.md#pga-04-9--allowed-values-in-the-semantic-contract).
  - PGA-04-10: PostgreSQL enum columns resolve to their labels; enum arrays stay opaque; [record](../postgresql-adoption.md#pga-04-10--enum-semantic-resolution).
  - PGA-04-11: `accounts.plan` in the PostgreSQL demo with a native CLI acceptance test; [record](../postgresql-adoption.md#pga-04-11--closure).

**Acceptance:** native tests cover adding a value followed by its use. Code generation produces the same literal union for a PostgreSQL enum and an equivalent MySQL `enum`.

Closed: corpus acceptance stays 1 of 15; see the [milestone record](../postgresql-adoption.md#pga-04--enums-milestone).

### PGA-05 — Extensions and extension-provided types

Closed: corpus acceptance stays 1 of 15 (6.7%); a `citext` and `pg_trgm` GIN schema is generated, applied and torn down natively, and the `vector` case is skipped for lack of pgvector ([PGA-05-13](../postgresql-adoption.md#pga-05-13--closure)); see the [milestone record](../postgresql-adoption.md#pga-05--extensions-and-extension-provided-types-milestone).

- [x] Support `CREATE EXTENSION [IF NOT EXISTS] name [SCHEMA s] [VERSION v]` in schema files.
  - PGA-05-10: driver applies extension migrations and detects drift (breaking for hand-installed extensions); [record](../postgresql-adoption.md#pga-05-10--extension-drift-and-execution).
  - PGA-05-1: syntax, core model and external extensions in [ADR 0026](../adr/0026-postgresql-extensions.md); [record](../postgresql-adoption.md#pga-05-1--extensions-model-adr).
  - PGA-05-2: core `DatabaseSchema.extensions`, external extensions, `UnsupportedExtension` in every dialect; [record](../postgresql-adoption.md#pga-05-2--core-extensions).
  - PGA-05-4: `CREATE EXTENSION` and `DECLARE EXTERNAL EXTENSION` parse, format and model; [record](../postgresql-adoption.md#pga-05-4--extension-declarations).
- [x] Allow types and functions provided by extensions (for example `citext`, `hstore`, `vector`, PostGIS `geometry`) when the extension is declared. Model them as named external types, `opaque` for code generation unless a mapping profile says otherwise.
  - PGA-05-1: closed per-extension catalog, qualification and `opaque` mapping in [ADR 0026](../adr/0026-postgresql-extensions.md#decision-3--what-a-declared-extension-makes-available).
  - PGA-05-3: catalog of 11 initial extensions (`vector` unverified natively); [record](../postgresql-adoption.md#pga-05-3--extension-catalog).
  - PGA-05-5: catalog types accepted in every type position, mapped to `opaque`; [record](../postgresql-adoption.md#pga-05-5--extension-types).
  - PGA-05-6: extension function calls resolve; `uuid_generate_v4()` defaults make columns optional on insert; [record](../postgresql-adoption.md#pga-05-6--extension-functions).
  - PGA-05-7: indexes accept extension access methods and operator classes, including defaults; [record](../postgresql-adoption.md#pga-05-7--extension-index-methods-and-operator-classes).
  - PGA-05-9: driver introspects extensions, their types, index methods and operator classes; [record](../postgresql-adoption.md#pga-05-9--extension-introspection).
  - PGA-05-12: editor outlines extensions and navigates from their objects to the declaration; [record](../postgresql-adoption.md#pga-05-12--extension-language-service).
- [x] Before applying, check that each extension is available on the server, and report a clear error if it is not.
  - PGA-05-11: every up transaction checks managed (availability, schema, update path, privileges) and external (breaking) extensions; [record](../postgresql-adoption.md#pga-05-11--apply-time-extension-check).
  - PGA-05-1: check decided in [ADR 0026](../adr/0026-postgresql-extensions.md#decision-7--apply-time-availability-check).
- [x] Never alter or drop objects owned by an extension.
  - PGA-05-10: dropping an extension with a dependent fails instead of cascading; [record](../postgresql-adoption.md#pga-05-10--extension-drift-and-execution).
  - PGA-05-1: phase-ordered migrations naming extension objects only as references, in [ADR 0026](../adr/0026-postgresql-extensions.md#decision-5--migrations).
  - PGA-05-8: migrations create, update and drop managed extensions; [record](../postgresql-adoption.md#pga-05-8--extension-migrations).
  - PGA-05-13: native acceptance passes for `citext` and `pg_trgm`; `vector` is skipped without pgvector; [record](../postgresql-adoption.md#pga-05-13--closure).

**Acceptance:** a schema with `citext` and `vector` columns and a GIN or HNSW index can be generated and applied natively, wherever the test environment provides those extensions.

### PGA-06 — Functions

Closed: corpus acceptance stays 1 of 15 (6.7%); native function body changes apply in one transaction ([PGA-06-8](../postgresql-adoption.md#pga-06-8--closure)); see the [milestone record](../postgresql-adoption.md#pga-06--functions-milestone).

- [x] Support `CREATE [OR REPLACE] FUNCTION` in `sql` and `plpgsql`, with dollar quoting, arguments, return types, volatility, `SECURITY DEFINER` and `SET search_path`.
  - PGA-06-1: functions model decided in [ADR 0023](../adr/0023-postgresql-functions.md); [record](../postgresql-adoption.md#pga-06-1--functions-model-adr).
  - PGA-06-7: driver introspects functions, refuses unsupported and extension-owned ones, detects drift via a `functions` fingerprint; [record](../postgresql-adoption.md#pga-06-7--function-introspection-and-drift).
- [x] Identify a function by name and argument types, to support overloading.
  - PGA-06-2: core `functions` kind keyed by signature, with `UnsupportedFunction` refusal; [record](../postgresql-adoption.md#pga-06-2--core-functions).
  - PGA-06-3: dollar-quoted bodies and `CREATE [OR REPLACE] FUNCTION` syntax; [record](../postgresql-adoption.md#pga-06-3--dollar-quotes-and-create-function-syntax).
  - PGA-06-4: functions with overloads in the PostgreSQL model and outline; [record](../postgresql-adoption.md#pga-06-4--functions-model).
- [x] Compare bodies as normalized opaque text (invariant 5). Use `CREATE OR REPLACE` when the signature and return type stay the same, and drop and recreate otherwise, ordered around everything that depends on the function.
  - PGA-06-6: `CREATE OR REPLACE` or drop and create with rebuilt dependents; [record](../postgresql-adoption.md#pga-06-6--function-migrations).
- [x] Track dependencies on functions from defaults, `CHECK` constraints, generated columns, indexes, views and triggers.
  - PGA-06-5: calls resolve everywhere (`UndeclaredFunction`), `functionDependents(model)` and references; triggers join in PGA-07; [record](../postgresql-adoption.md#pga-06-5--function-references).

**Acceptance:** native tests change a function body that a `CHECK` constraint and an index use, and the migration applies in one transaction.

### PGA-07 — Triggers

Closed: corpus acceptance stays 1 of 15 (6.7%); the demo's `updated_at` trigger survives a native table rewrite, and `apply` detects a changed body and a disabled trigger; see the [milestone record](../postgresql-adoption.md#pga-07--triggers-milestone).

- [x] Support `CREATE TRIGGER … EXECUTE FUNCTION` with timing, events, `UPDATE OF` columns, `FOR EACH ROW | STATEMENT`, `WHEN` and transition tables.
  - PGA-07-1: design in [ADR 0027](../adr/0027-postgresql-triggers.md); [record](../postgresql-adoption.md#pga-07-1--triggers-model-adr).
  - PGA-07-2: core trigger scope, key, target validation and rename-aware diff; [record](../postgresql-adoption.md#pga-07-2--core-triggers).
  - PGA-07-3: `CREATE TRIGGER` parses and formats, other trigger forms rejected by name; [record](../postgresql-adoption.md#pga-07-3--trigger-syntax).
  - PGA-07-4: triggers modelled, validated and written back; [record](../postgresql-adoption.md#pga-07-4--trigger-model-and-references).
  - PGA-07-5: language service declares, outlines, references and renames through triggers; [record](../postgresql-adoption.md#pga-07-5--trigger-language-service).
- [x] Order trigger and function changes around table and view changes. Inspect live triggers to detect drift.
  - PGA-07-6: trigger migrations in phases 2c and 12a; [record](../postgresql-adoption.md#pga-07-6--trigger-migrations).
  - PGA-07-7: driver introspects triggers and detects drift; [record](../postgresql-adoption.md#pga-07-7--trigger-introspection-and-drift).
- [x] Add the common `updated_at` trigger pattern to a demo.
  - PGA-07-8: `tickets.updated_at` in the PostgreSQL demo, with a native CLI acceptance test; [record](../postgresql-adoption.md#pga-07-8--closure).

**Acceptance:** the demo's `updated_at` trigger keeps working after a column change that rewrites the table. Apply detects a changed trigger body.

### PGA-08 — Expression, index and view coverage

- PGA-08 closed: corpus acceptance 1 of 15 (6.7%); see [the milestone record](../postgresql-adoption.md#pga-08--expression-index-and-view-coverage-milestone).
- [x] Add the expression forms ranked by PGA-01, in particular: `::` casts, subqueries, `ANY`/`ALL`, `IS [NOT] DISTINCT FROM`, regular expressions, `LIKE`/`ILIKE`, JSON operators (`->`, `->>`, `@>`, `?`, `#>`) and array constructors.
  - PGA-08-12: `~`, `~*`, `!~`, `!~*`, `@>`, `?`, `#>` binary operators; [record](../postgresql-adoption.md#pga-08-12--regular-expression-and-json-containment-operators).
  - PGA-08-11-d: `op ANY | SOME | ALL (array | subquery)`, subquery form view-only; [record](../postgresql-adoption.md#pga-08-11-d--any-some-and-all-comparisons).
  - PGA-08-8: `->` and `->>` binary operators; [record](../postgresql-adoption.md#pga-08-8--json-operators---and--).
- [x] Indexes: `USING` (btree, hash, gin, gist, brin, and access methods from declared extensions), operator classes, `INCLUDE`, and storage parameters if the corpus needs them.
  - PGA-08-1: [ADR 0020](../adr/0020-postgresql-index-methods-and-materialized-views.md) decides index/view options, sliced into PGA-08-2 to -10; [record](../postgresql-adoption.md#pga-08-1--index-and-materialized-view-model-adr).
  - PGA-08-2: core `DatabaseIndex.options` map, writers refuse unknown keys; [record](../postgresql-adoption.md#pga-08-2--core-index-field).
  - PGA-08-3: built-in access methods as `postgresql:method`; [record](../postgresql-adoption.md#pga-08-3--index-access-methods).
  - PGA-08-4: built-in operator classes (extension classes like `gin_trgm_ops` still block); [record](../postgresql-adoption.md#pga-08-4--operator-classes).
  - PGA-08-7: `INCLUDE` as `postgresql:include`; [record](../postgresql-adoption.md#pga-08-7--include).
  - PGA-08-11-b: MySQL/MariaDB `USING BTREE | HASH`, MariaDB `mysql:using`; [record](../postgresql-adoption.md#pga-08-11-b--mysql-and-mariadb-index-types).
- [x] Views: the remaining query forms from the corpus, `WITH`, and materialized views with `REFRESH` left to the user.
  - PGA-08-11-e: non-recursive `WITH` in view queries; [record](../postgresql-adoption.md#pga-08-11-e--view-with-queries).
  - PGA-08-5: parenthesized joins and compound operands; [record](../postgresql-adoption.md#pga-08-5--parenthesized-joins-and-compound-operands).
  - PGA-08-6: scalar, `EXISTS`, `ARRAY(…)`, `IN` subqueries in views, rejected in DDL; [record](../postgresql-adoption.md#pga-08-6--subqueries).
  - PGA-08-9: `CREATE MATERIALIZED VIEW` as `postgresql:materialized`; [record](../postgresql-adoption.md#pga-08-9--materialized-views-syntax-and-model).
  - PGA-08-10: materialized view migrations and drift, `REFRESH` left to the user; [record](../postgresql-adoption.md#pga-08-10--materialized-views-migrations-and-drift).
  - PGA-08-11-c: MySQL/MariaDB `mysql:sqlSecurity` and `mysql:checkOption`; [record](../postgresql-adoption.md#pga-08-11-c--mysql-and-mariadb-view-characteristics).

**Acceptance:** each new form has native round-trip and migration tests. The corpus acceptance rate is recorded.

### PGA-09 — Comments

Closed: corpus acceptance stays 1 of 15 (6.7%); a changed comment migrates in one statement, is drift-checked natively and reaches generated Kysely and Effect SQL code; see the [milestone record](../postgresql-adoption.md#pga-09--comments-milestone).

- [x] Support `COMMENT ON` for schemas, tables, columns, views, types, functions, indexes and constraints, and migrate comment changes.
  - Design in [ADR 0029](../adr/0029-postgresql-comments.md) ([PGA-09-1](../postgresql-adoption.md#pga-09-1--comments-model-adr)); core comments, diff and `SetComment` ([PGA-09-2](../postgresql-adoption.md#pga-09-2--core-comments)); `COMMENT ON` syntax ([PGA-09-3](../postgresql-adoption.md#pga-09-3--comment-syntax)).
  - PGA-09-4 folds comments into the model and canonical output ([PGA-09-4-a](../postgresql-adoption.md#pga-09-4-a--comment-model)), with default comments of `public` and extensions folding to none ([PGA-09-4-b](../postgresql-adoption.md#pga-09-4-b--default-comments)); language service navigation and rename ([PGA-09-5](../postgresql-adoption.md#pga-09-5--comment-language-service)).
  - Migrations for created, changed and recreated objects ([PGA-09-6-a](../postgresql-adoption.md#pga-09-6-a--comment-migrations), [PGA-09-6-b](../postgresql-adoption.md#pga-09-6-b--comments-of-recreated-objects)); introspection and drift ([PGA-09-7](../postgresql-adoption.md#pga-09-7--comment-introspection-and-drift)); demo and native acceptance test ([PGA-09-10](../postgresql-adoption.md#pga-09-10--closure)).
- [x] Pass table and column comments through the semantic contract so that generators can emit them as documentation comments.
  - Contract, mapper and both generators ([PGA-09-8](../postgresql-adoption.md#pga-09-8--comments-in-the-semantic-contract-and-generators)); relation and table column comments resolved, view column comments wait for resolved views ([PGA-09-9](../postgresql-adoption.md#pga-09-9--comment-semantic-resolution)).

**Acceptance:** changing a comment produces a one-statement migration, and generated Kysely and Effect SQL code carries column comments.

### PGA-10 — Non-transactional steps: concurrent index creation

Closed: corpus acceptance stays 1 of 15 (6.7%); through the CLI, an interrupted concurrent build resumes and a migration without the opt-in fails atomically ([PGA-10-6](../postgresql-adoption.md#pga-10-6--closure)); see the [milestone record](../postgresql-adoption.md#pga-10--non-transactional-steps-milestone).

- [x] Record an ADR on non-transactional steps: opt-in (per index or per migration), position in the migration, resumption after partial failure, and how the history table records progress.
  - [ADR 0030](../adr/0030-postgresql-non-transactional-steps.md) ([PGA-10-1](../postgresql-adoption.md#pga-10-1--non-transactional-steps-adr)): per-index `CONCURRENTLY` opt-in, steps after `COMMIT`, a progress table, resumption with invalid-index cleanup.
- [x] Support `CREATE INDEX CONCURRENTLY` and `DROP INDEX CONCURRENTLY`, and clean up an invalid index left by a failed concurrent build.
  - Schema files, model and migrations accept the opt-in and place its steps after `COMMIT` ([PGA-10-2](../postgresql-adoption.md#pga-10-2--concurrent-index-syntax-and-model), [PGA-10-3](../postgresql-adoption.md#pga-10-3--concurrent-steps-in-lowering-and-encoding)); the driver takes a session migration lock, runs the steps, drops a failed build's invalid index and resumes on the next run ([PGA-10-4](../postgresql-adoption.md#pga-10-4--driver-protocol-locking-and-invalid-indexes), [PGA-10-5](../postgresql-adoption.md#pga-10-5--concurrent-step-execution-and-resumption)).
  - PGA-10-6: an interrupted build resumes through the CLI ([record](../postgresql-adoption.md#pga-10-6--closure)).
- [x] Reuse the MySQL partial-failure approach where it fits.
  - PGA-10-5: a progress table with ADR 0010's messages and resumption rule, no abandonment.

**Acceptance:** native tests interrupt a concurrent build and resume it. Migrations without the opt-in stay transactional.

### PGA-11 — `extract`

Closed: corpus acceptance stays 1 of 15 (6.7%); CLI-extracted files rebuild a new database, and omissions need `--allow-omissions` ([PGA-11-8](../postgresql-adoption.md#pga-11-8--closure)); see the [milestone record](../postgresql-adoption.md#pga-11--extract-milestone).

- [x] Introspect the managed scope into canonical schema files, grouped like SQLite (one file per table with its indexes, triggers and comments, plus files for types, sequences, functions and views).
  - Done per [ADR 0031](../adr/0031-postgresql-extract.md) ([PGA-11-1](../postgresql-adoption.md#pga-11-1--extract-adr)): the dialect restores definitions and writes the layout ([PGA-11-4](../postgresql-adoption.md#pga-11-4--definitions-and-parts)), the driver collects externals ([PGA-11-5](../postgresql-adoption.md#pga-11-5--external-references)), and `extract` writes from one snapshot with a read-back check ([PGA-11-6](../postgresql-adoption.md#pga-11-6--extract-operation)).
- [x] List every object that cannot be represented in a diagnostic with its kind and name, and exit with a non-zero status unless the user explicitly accepts the omission.
  - Done: the contract, `--allow-omissions` and the exit status are in core and the CLI ([PGA-11-2](../postgresql-adoption.md#pga-11-2--extract-contract-and-cli)); the driver reports unsupported objects with their `pg_depend` dependents ([PGA-11-3](../postgresql-adoption.md#pga-11-3--collecting-introspection)).
- [x] Ignore roles, grants and ownership. Report row-level security policies as unmanaged until PGA-15 decides otherwise.
  - Done (PGA-11-3): ignored; row-level security, policies and rules are reported as unmanaged.
- [x] Check the property in invariant 7 on every corpus `pg_dump` loaded into native PostgreSQL.
  - Done ([PGA-11-7](../postgresql-adoption.md#pga-11-7--corpus-extract-stage)): the three loadable dumps extract with complete omissions; two need extensions the server lacks.

**Acceptance:** extraction round-trips on the corpus databases that use only supported forms. The other databases produce complete diagnostics.

### PGA-12 — `adopt`

Closed: corpus acceptance stays 1 of 15 (6.7%); a database created outside UncutSQL is adopted, then migrated, through the CLI ([PGA-12-6](../postgresql-adoption.md#pga-12-6--closure), [milestone record](../postgresql-adoption.md#pga-12--adopt-milestone)).

- [x] Mark migrations 1 to N as applied to an existing PostgreSQL database by replaying them in memory and comparing the result with live introspection, as SQLite does.
  - Done per [ADR 0032](../adr/0032-postgresql-adopt.md) ([PGA-12-5](../postgresql-adoption.md#pga-12-5--adopt)): replay runs in a rolled-back transaction on a temporary or supplied database, not in memory.
- [x] Explain differences in terms of objects, not raw catalog rows.
  - Done ([PGA-12-3](../postgresql-adoption.md#pga-12-3--object-level-differences)): `adopt`, `apply` and `down` drift list missing, unexpected or changed objects.

**Acceptance:** native tests adopt a database created outside UncutSQL, then apply a new migration to it.

### PGA-13 — `compact`

Closed: corpus acceptance stays 1 of 15 (6.7%); the baseline builds the same database as the original migrations ([milestone record](../postgresql-adoption.md#pga-13--compact-milestone)).

- [x] Replace migrations 1 to N with a PostgreSQL baseline, as SQLite does. Databases already past N continue unchanged.
  - Done per [ADR 0033](../adr/0033-postgresql-compact.md) ([PGA-13-3](../postgresql-adoption.md#pga-13-3--compact-and-restore-check), [PGA-13-4](../postgresql-adoption.md#pga-13-4--closure)): the CLI writes the replayed tip as a baseline, then replays it and compares the result, data included.

**Acceptance:** a database created from the baseline and a database created from the original migrations have identical introspection.

### PGA-14 — End-to-end adoption of an existing database

Closed: corpus acceptance stays 1 of 15 (6.7%); the CLI adopts and then changes Hoppscotch's database, with a Supabase-style external schema ([milestone record](../postgresql-adoption.md#pga-14--end-to-end-adoption-milestone)).

- [x] Choose an open-source application from the corpus with a realistic database. Run extract, adopt, a schema change, generate, apply and codegen on it.
  - PGA-14-1: [ADR 0034](../adr/0034-postgresql-end-to-end-adoption.md) chooses Hoppscotch ([record](../postgresql-adoption.md#pga-14-1--end-to-end-adoption-adr)).
  - PGA-14-2: the demo runs the whole sequence, then compact, on Hoppscotch on native PostgreSQL ([record](../postgresql-adoption.md#pga-14-2--end-to-end-adoption-demo)).
- [x] Add it to the demo and document the workflow in the CLI guide, including Supabase-style external schemas.
  - PGA-14-3: a CLI guide walkthrough covers the workflow ([record](../postgresql-adoption.md#pga-14-3--closure)).

**Acceptance:** the demo runs in CI against native PostgreSQL. The documentation covers each command without a SQLite-only note.

### PGA-15 — Next coverage wave

Closed: corpus acceptance stays 1 of 15 (6.7%); ADR 0035 chooses the next forms from the re-run report ([milestone record](../postgresql-adoption.md#pga-15--next-coverage-wave-milestone)).

- [x] Re-run the corpus report and choose the next forms. Likely candidates: domains and composite types, row-level security (`ENABLE ROW LEVEL SECURITY`, `CREATE POLICY`), partitioned tables, `EXCLUDE` constraints, generated columns that use functions, and grants if the managed scope is extended to them.
  - PGA-15-1: [ADR 0035](../adr/0035-postgresql-next-coverage-wave.md) proposes built-in types, table row types, partitioned tables, row-level security with policies, and extension operators, and defers the rest ([record](../postgresql-adoption.md#pga-15-1--next-coverage-wave-adr)).

**Acceptance:** an ADR records the choice, backed by the report.

## Roadmap integration and planning rules

This file is versioned in `docs/roadmaps/` with the other roadmaps. The [workspace roadmap](workspace.md) still controls cross-project scheduling. PGA-01 is the entry milestone.

After PGA-01, PGA-02, PGA-03, PGA-04, PGA-06, PGA-08 and PGA-09 can proceed independently. PGA-01 may reorder them, but must not change their dependencies without updating this file. [ADR 0019](../adr/0019-postgresql-adoption-priorities.md) records the priority order from the corpus report: PGA-08, PGA-03, PGA-06, PGA-02, PGA-05, PGA-07, PGA-04, PGA-09, PGA-10. PGA-11 may start once PGA-02 and PGA-03 are done. Do not mark a milestone done because this roadmap exists. A task that finishes a checklist item ticks it (`[x]`); a task that starts or closes a milestone updates its Status cell and diagram class as part of that task. Each milestone can be split into bounded tasks with stable child IDs.

## Out of scope

- npm publication and release management.
- `extract`, `adopt` and `compact` for MySQL. They follow this roadmap and reuse its contracts.
- Analyzing or type-checking function and trigger bodies.
- Roles, grants and ownership management ([ADR 0035](../adr/0035-postgresql-next-coverage-wave.md) Decision 4).
- Data migrations and backfills beyond what an `ALTER` statement performs.
- Importing from other migration tools' history tables.

## Verification limits and references

This roadmap comes from a review of the repository after DIA-10, the [PostgreSQL README](../../libs/postgresql/README.md) and the [CLI guide](../../libs/cli/README.md). Its priorities are hypotheses until PGA-01 ranks them. PostgreSQL behavior cited here (enum values in transactions, concurrent index builds, extension-owned objects) must be confirmed by native probes in the milestone that relies on it.

- [ADR 0003 — PostgreSQL schema subset](../adr/0003-postgresql-schema-subset.md)
- [ADR 0004 — PostgreSQL migrations and driver](../adr/0004-postgresql-migrations-and-driver.md)
- [ADR 0005 — PostgreSQL semantic resolution](../adr/0005-postgresql-semantic-resolution.md)
- [ADR 0011 — MySQL semantic resolution](../adr/0011-mysql-semantic-resolution.md)
- [ADR 0022 — PostgreSQL sequences, serial types, nextval defaults and OWNED BY](../adr/0022-postgresql-sequences-and-serial.md)
- [ADR 0023 — PostgreSQL functions in the model, syntax, migrations, introspection and slices](../adr/0023-postgresql-functions.md)
- [ADR 0024 — PostgreSQL managed scope and external objects](../adr/0024-postgresql-managed-scope-and-external-objects.md)
- [ADR 0026 — PostgreSQL extensions and extension-provided types, functions, index methods and operator classes](../adr/0026-postgresql-extensions.md)
- [ADR 0027 — PostgreSQL triggers in syntax, model, references, migrations, introspection, language service and slices](../adr/0027-postgresql-triggers.md)
- [ADR 0028 — PostgreSQL enums and the allowed-values refinement in the semantic contract](../adr/0028-postgresql-enums.md)
- [ADR 0029 — PostgreSQL comments in syntax, model, migrations, introspection, semantic contract and slices](../adr/0029-postgresql-comments.md)
- [ADR 0030 — PostgreSQL non-transactional steps: concurrent index creation, opt-in, partial failure, resumption and history](../adr/0030-postgresql-non-transactional-steps.md)
- [ADR 0031 — PostgreSQL extract: scope, executor contract, omissions, file layout, external declarations and corpus round trip](../adr/0031-postgresql-extract.md)
- [ADR 0032 — PostgreSQL adopt: replay environment, prefix replay, comparison, object-level differences, history initialization and slices](../adr/0032-postgresql-adopt.md)
- [ADR 0033 — PostgreSQL compact: replay reuse, baseline rendering, data, restore check, history and slices](../adr/0033-postgresql-compact.md)
- [ADR 0034 — PostgreSQL end-to-end adoption demo: application, database setup, external schema, schema change, codegen, layout, CLI guide audit and slices](../adr/0034-postgresql-end-to-end-adoption.md)
- [ADR 0035 — PostgreSQL next coverage wave from the re-run corpus report](../adr/0035-postgresql-next-coverage-wave.md)
- [Multi-dialect roadmap](dialects.md)
- [PostgreSQL ALTER TYPE](https://www.postgresql.org/docs/current/sql-altertype.html)
- [PostgreSQL CREATE INDEX (concurrent builds)](https://www.postgresql.org/docs/current/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY)
- [PostgreSQL extension objects](https://www.postgresql.org/docs/current/extend-extensions.html)
- [PostgreSQL CREATE FUNCTION](https://www.postgresql.org/docs/current/sql-createfunction.html)
