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

## Milestones

| ID     | Owner                          | Depends on     | Deliverable                                                     | Relative effort | Status         |
| ------ | ------------------------------ | -------------- | --------------------------------------------------------------- | --------------- | -------------- |
| PGA-01 | Workspace / PostgreSQL         | —              | Real-schema corpus, coverage harness and ranked gap report      | Medium          | ✅ Done        |
| PGA-02 | Core / CLI / PostgreSQL        | PGA-01         | Managed scope and external objects                              | Medium–high     | Pending        |
| PGA-03 | PostgreSQL / core              | PGA-01         | Sequences and `serial` types                                    | Medium          | 🟡 In progress |
| PGA-04 | PostgreSQL / core / TypeScript | PGA-01         | Enums, with allowed values in the semantic contract             | High            | Pending        |
| PGA-05 | PostgreSQL / driver            | PGA-02         | Extensions and extension-provided types                         | Medium–high     | Pending        |
| PGA-06 | PostgreSQL / core              | PGA-01         | Functions                                                       | High            | Pending        |
| PGA-07 | PostgreSQL / core              | PGA-06         | Triggers                                                        | Medium          | Pending        |
| PGA-08 | PostgreSQL                     | PGA-01         | Expression, index and view coverage                             | High            | ✅ Done        |
| PGA-09 | PostgreSQL / codegen           | PGA-01         | Comments                                                        | Low–medium      | Pending        |
| PGA-10 | PostgreSQL / driver / CLI      | PGA-08         | Non-transactional steps: concurrent index creation              | Medium–high     | Pending        |
| PGA-11 | PostgreSQL / driver / CLI      | PGA-02, PGA-03 | `extract`                                                       | High            | Pending        |
| PGA-12 | PostgreSQL driver / CLI        | PGA-11         | `adopt`                                                         | Medium          | Pending        |
| PGA-13 | PostgreSQL driver / CLI        | PGA-11         | `compact`                                                       | Low–medium      | Pending        |
| PGA-14 | Workspace / demo               | PGA-12, PGA-13 | End-to-end adoption of an existing database                     | Medium          | Pending        |
| PGA-15 | Corpus-driven                  | PGA-14         | Next coverage wave (domains, row-level security, partitions, …) | Variable        | Pending        |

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
    class P1,P8 done
    class P3 active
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

- [ ] Let the configuration declare which schemas UncutSQL manages, with `public` as the default.
- [ ] Let schema files declare external objects (for example `auth.users` in Supabase) that foreign keys, views and triggers can reference without UncutSQL creating, altering or dropping them.
- [ ] Make drift detection and introspection ignore unmanaged schemas and objects owned by extensions (`pg_depend` with `deptype = 'e'`).
- [ ] Check at apply time that every declared external object exists with compatible columns.

**Acceptance:** a database with an unmanaged schema and a foreign key to an external table can be generated, applied and checked for drift. No statement touches the unmanaged schema.

### PGA-03 — Sequences and `serial` types

- [ ] Support `CREATE SEQUENCE` with its options and `OWNED BY`, and `nextval` defaults.
  - PGA-03-3 done: [ADR 0022](../adr/0022-postgresql-sequences-and-serial.md) adds `DatabaseSchema.sequences` to core and decides the syntax, `serial` expansion, `nextval` defaults, migrations, driver and codegen, sliced into PGA-03-4 to -9. No coverage change; [record](../postgresql-adoption.md#pga-03-3--sequences-model-adr).
- [ ] Accept `smallserial`, `serial` and `bigserial` as the shorthand PostgreSQL expands them to (an owned sequence plus a default). Record the spelling so that formatting preserves it.
- [ ] Generate migrations for created, altered, renamed and dropped sequences, and for switching between `serial` and identity columns where PostgreSQL allows it.
- [ ] Resolve `serial` and `nextval` defaults as values generated by the database for code generation.
- [ ] Accept out-of-line declarations in schema files and fold them into the declared object: `ALTER TABLE [ONLY] … ADD [CONSTRAINT name] …`, `ALTER TABLE [ONLY] … ALTER COLUMN … SET DEFAULT` and `ALTER SEQUENCE … OWNED BY`, as [ADR 0019 Decision 3](../adr/0019-postgresql-adoption-priorities.md#decision-3--out-of-line-constraints-belong-in-schema-files) limits them.
  - PGA-03-1 done: `ALTER TABLE [ONLY] … ADD [CONSTRAINT name] …` parses and folds into the table's constraints; `SET DEFAULT` and `OWNED BY` remain. Corpus acceptance stays 1 of 15 (6.7%); [record](../postgresql-adoption.md#pga-03-1--out-of-line-constraints).
  - PGA-03-2 done: `ALTER TABLE [ONLY] … ALTER [COLUMN] … SET DEFAULT` parses and folds into the column default; `OWNED BY` remains. Corpus acceptance stays 1 of 15 (6.7%); [record](../postgresql-adoption.md#pga-03-2--out-of-line-defaults).

**Acceptance:** native round trips, and Kysely and Effect SQL output that treats `serial` columns as optional on insert.

### PGA-04 — Enums, with allowed values in the semantic contract

- [ ] Support `CREATE TYPE … AS ENUM` and columns, arrays, defaults and casts that use enum types.
- [ ] Migrations: `ALTER TYPE … ADD VALUE [BEFORE | AFTER]` and `RENAME VALUE`. Removing or reordering values is refused with a way forward, or rewritten through a new type if an ADR accepts the data and locking cost.
- [ ] Handle the transaction restriction: a value added by `ADD VALUE` cannot be used in the same transaction. Either refuse plans that add a value and use it, or split them in a documented way.
- [ ] Add a general "allowed values" refinement to the semantic contract, used by PostgreSQL enums and MySQL `enum` (ADR 0011 lists it as a follow-up). Map it to TypeScript literal unions in Kysely and Effect SQL.

**Acceptance:** native tests cover adding a value followed by its use. Code generation produces the same literal union for a PostgreSQL enum and an equivalent MySQL `enum`.

### PGA-05 — Extensions and extension-provided types

- [ ] Support `CREATE EXTENSION [IF NOT EXISTS] name [SCHEMA s] [VERSION v]` in schema files.
- [ ] Allow types and functions provided by extensions (for example `citext`, `hstore`, `vector`, PostGIS `geometry`) when the extension is declared. Model them as named external types, `opaque` for code generation unless a mapping profile says otherwise.
- [ ] Before applying, check that each extension is available on the server, and report a clear error if it is not.
- [ ] Never alter or drop objects owned by an extension.

**Acceptance:** a schema with `citext` and `vector` columns and a GIN or HNSW index can be generated and applied natively, wherever the test environment provides those extensions.

### PGA-06 — Functions

- [ ] Support `CREATE [OR REPLACE] FUNCTION` in `sql` and `plpgsql`, with dollar quoting, arguments, return types, volatility, `SECURITY DEFINER` and `SET search_path`.
- [ ] Identify a function by name and argument types, to support overloading.
- [ ] Compare bodies as normalized opaque text (invariant 5). Use `CREATE OR REPLACE` when the signature and return type stay the same, and drop and recreate otherwise, ordered around everything that depends on the function.
- [ ] Track dependencies on functions from defaults, `CHECK` constraints, generated columns, indexes, views and triggers.

**Acceptance:** native tests change a function body that a `CHECK` constraint and an index use, and the migration applies in one transaction.

### PGA-07 — Triggers

- [ ] Support `CREATE TRIGGER … EXECUTE FUNCTION` with timing, events, `UPDATE OF` columns, `FOR EACH ROW | STATEMENT`, `WHEN` and transition tables.
- [ ] Order trigger and function changes around table and view changes. Inspect live triggers to detect drift.
- [ ] Add the common `updated_at` trigger pattern to a demo.

**Acceptance:** the demo's `updated_at` trigger keeps working after a column change that rewrites the table. Apply detects a changed trigger body.

### PGA-08 — Expression, index and view coverage

- PGA-08 closure: corpus acceptance 1 of 15 (6.7%); see [the milestone record](../postgresql-adoption.md#pga-08--expression-index-and-view-coverage-milestone).
- [x] Add the expression forms ranked by PGA-01, in particular: `::` casts, subqueries, `ANY`/`ALL`, `IS [NOT] DISTINCT FROM`, regular expressions, `LIKE`/`ILIKE`, JSON operators (`->`, `->>`, `@>`, `?`, `#>`) and array constructors.
  - PGA-08-12 done: `~`, `~*`, `!~`, `!~*`, `@>`, `?` and `#>` are binary operators at the `->` level; other operators stay rejected by name. Corpus acceptance stays at 1 of 15 (6.7%). See [the operator record](../postgresql-adoption.md#pga-08-12--regular-expression-and-json-containment-operators).
  - PGA-08-11-d done: `expr op ANY | SOME | ALL (array | subquery)` with the comparison operators parses and formats to a fixed point (`SOME` kept as written); the subquery form is view-only. Corpus acceptance stays at 1 of 15 (6.7%). See [the quantified comparison record](../postgresql-adoption.md#pga-08-11-d--any-some-and-all-comparisons).
  - PGA-08-8 done: `->` and `->>` are binary operators at the `||` level, left associative; the other JSON operators stay rejected. Corpus acceptance stays at 1 of 15. See [the JSON operator record](../postgresql-adoption.md#pga-08-8--json-operators---and--).
- [x] Indexes: `USING` (btree, hash, gin, gist, brin, and access methods from declared extensions), operator classes, `INCLUDE`, and storage parameters if the corpus needs them.
  - PGA-08-1 done: [ADR 0020](../adr/0020-postgresql-index-methods-and-materialized-views.md) decides the index and view options maps, access methods, operator classes, `INCLUDE` and materialized views, sliced into PGA-08-2 to -10. See [the model ADR record](../postgresql-adoption.md#pga-08-1--index-and-materialized-view-model-adr).
  - PGA-08-2 done: core has the optional `DatabaseIndex.options` map, and every dialect writer refuses keys it cannot write, PostgreSQL included until PGA-08-3. See [the core index field record](../postgresql-adoption.md#pga-08-2--core-index-field).
  - PGA-08-3 done: `CREATE INDEX … USING` accepts the six built-in methods, modelled as `postgresql:method` (btree omitted), with capability diagnostics, drift and drop-and-create migrations. Corpus acceptance stays at 1 of 15. See [the access method record](../postgresql-adoption.md#pga-08-3--index-access-methods).
  - PGA-08-4 done: index terms accept built-in operator classes, with default classes normalized away in the model and the driver, and drop-and-create on a class change. Corpus acceptance stays at 1 of 15; `gin_trgm_ops` (extension) still blocks. See [the operator class record](../postgresql-adoption.md#pga-08-4--operator-classes).
  - PGA-08-7 done: `CREATE INDEX … INCLUDE (columns)` is modelled as `postgresql:include`, renamed with its columns, introspected and recreated on change. Corpus acceptance stays at 1 of 15. See [the INCLUDE record](../postgresql-adoption.md#pga-08-7--include).
  - PGA-08-11-b done: `USING BTREE | HASH` parses at both positions; MariaDB models `HASH` as `mysql:using` (introspected, recreated on change, kept by renames), MySQL refuses it by name, and a short `UNIQUE … USING HASH` is refused because MariaDB drops it at the next `ALTER TABLE`. Corpus acceptance stays at 1 of 15. See [the index types record](../postgresql-adoption.md#pga-08-11-b--mysql-and-mariadb-index-types).
- [x] Views: the remaining query forms from the corpus, `WITH`, and materialized views with `REFRESH` left to the user.
  - PGA-08-11-e done: view queries accept non-recursive `WITH name [(columns)] AS (query)`, also in subqueries; CTE references are not tables and add no view dependency. Corpus acceptance stays at 1 of 15 (6.7%). See [the view WITH record](../postgresql-adoption.md#pga-08-11-e--view-with-queries).
  - PGA-08-5 done: view queries accept parenthesized joins and compound operands, keeping only the parentheses structure needs. Corpus acceptance stays at 1 of 15. See [the parenthesized query record](../postgresql-adoption.md#pga-08-5--parenthesized-joins-and-compound-operands).
  - PGA-08-6 done: view expressions accept scalar, `EXISTS`, `ARRAY(…)` and `IN` subqueries; DDL positions reject them, naming the position. Corpus acceptance stays at 1 of 15. See [the subquery record](../postgresql-adoption.md#pga-08-6--subqueries).
  - PGA-08-9 done: `CREATE MATERIALIZED VIEW … [WITH [NO] DATA]` parses and models as a view with `postgresql:materialized`; other dialects refuse view options, and migrations refuse materialized views until PGA-08-10. Corpus acceptance stays at 1 of 15. See [the materialized view record](../postgresql-adoption.md#pga-08-9--materialized-views-syntax-and-model).
  - PGA-08-10 done: migrations create, drop and recreate materialized views in dependency order with a cost warning, and the driver introspects them and detects drift; `REFRESH` stays the user's job. Corpus acceptance stays at 1 of 15. See [the materialized view migration record](../postgresql-adoption.md#pga-08-10--materialized-views-migrations-and-drift).
  - PGA-08-11-c done: MySQL and MariaDB model `SQL SECURITY INVOKER` and `WITH [CASCADED | LOCAL] CHECK OPTION` as `mysql:sqlSecurity` and `mysql:checkOption`, introspected from `VIEWS` and replaced on change, which meets ADR 0020's second-consumer requirement. Corpus acceptance stays at 1 of 15. See [the view characteristics record](../postgresql-adoption.md#pga-08-11-c--mysql-and-mariadb-view-characteristics).

**Acceptance:** each new form has native round-trip and migration tests. The corpus acceptance rate is recorded.

### PGA-09 — Comments

- [ ] Support `COMMENT ON` for schemas, tables, columns, views, types, functions, indexes and constraints, and migrate comment changes.
- [ ] Pass table and column comments through the semantic contract so that generators can emit them as documentation comments.

**Acceptance:** changing a comment produces a one-statement migration, and generated Kysely and Effect SQL code carries column comments.

### PGA-10 — Non-transactional steps: concurrent index creation

- [ ] Record an ADR on non-transactional steps: opt-in (per index or per migration), position in the migration, resumption after partial failure, and how the history table records progress.
- [ ] Support `CREATE INDEX CONCURRENTLY` and `DROP INDEX CONCURRENTLY`, and clean up an invalid index left by a failed concurrent build.
- [ ] Reuse the MySQL partial-failure approach where it fits.

**Acceptance:** native tests interrupt a concurrent build and resume it. Migrations without the opt-in stay transactional.

### PGA-11 — `extract`

- [ ] Introspect the managed scope into canonical schema files, grouped like SQLite (one file per table with its indexes, triggers and comments, plus files for types, sequences, functions and views).
- [ ] List every object that cannot be represented in a diagnostic with its kind and name, and exit with a non-zero status unless the user explicitly accepts the omission.
- [ ] Ignore roles, grants and ownership. Report row-level security policies as unmanaged until PGA-15 decides otherwise.
- [ ] Check the property in invariant 7 on every corpus `pg_dump` loaded into native PostgreSQL.

**Acceptance:** extraction round-trips on the corpus databases that use only supported forms. The other databases produce complete diagnostics.

### PGA-12 — `adopt`

- [ ] Mark migrations 1 to N as applied to an existing PostgreSQL database by replaying them in memory and comparing the result with live introspection, as SQLite does.
- [ ] Explain differences in terms of objects, not raw catalog rows.

**Acceptance:** native tests adopt a database created outside UncutSQL, then apply a new migration to it.

### PGA-13 — `compact`

- [ ] Replace migrations 1 to N with a PostgreSQL baseline, as SQLite does. Databases already past N continue unchanged.

**Acceptance:** a database created from the baseline and a database created from the original migrations have identical introspection.

### PGA-14 — End-to-end adoption of an existing database

- [ ] Choose an open-source application from the corpus with a realistic database. Run extract, adopt, a schema change, generate, apply and codegen on it.
- [ ] Add it to the demo and document the workflow in the CLI guide, including Supabase-style external schemas.

**Acceptance:** the demo runs in CI against native PostgreSQL. The documentation covers each command without a SQLite-only note.

### PGA-15 — Next coverage wave

- [ ] Re-run the corpus report and choose the next forms. Likely candidates: domains and composite types, row-level security (`ENABLE ROW LEVEL SECURITY`, `CREATE POLICY`), partitioned tables, `EXCLUDE` constraints, generated columns that use functions, and grants if the managed scope is extended to them.

**Acceptance:** an ADR records the choice, backed by the report.

## Roadmap integration and planning rules

This file is versioned in `docs/roadmaps/` with the other roadmaps. The [workspace roadmap](workspace.md) still controls cross-project scheduling. PGA-01 is the entry milestone.

After PGA-01, PGA-02, PGA-03, PGA-04, PGA-06, PGA-08 and PGA-09 can proceed independently. PGA-01 may reorder them, but must not change their dependencies without updating this file. [ADR 0019](../adr/0019-postgresql-adoption-priorities.md) records the priority order from the corpus report: PGA-08, PGA-03, PGA-06, PGA-02, PGA-05, PGA-07, PGA-04, PGA-09, PGA-10. PGA-11 may start once PGA-02 and PGA-03 are done. Do not mark a milestone done because this roadmap exists. A task that finishes a checklist item ticks it (`[x]`); a task that starts or closes a milestone updates its Status cell and diagram class as part of that task. Each milestone can be split into bounded tasks with stable child IDs.

## Out of scope

- npm publication and release management.
- `extract`, `adopt` and `compact` for MySQL. They follow this roadmap and reuse its contracts.
- Analyzing or type-checking function and trigger bodies.
- Roles, grants and ownership management, until PGA-15.
- Data migrations and backfills beyond what an `ALTER` statement performs.
- Importing from other migration tools' history tables.

## Verification limits and references

This roadmap comes from a review of the repository after DIA-10, the [PostgreSQL README](../../libs/postgresql/README.md) and the [CLI guide](../../libs/cli/README.md). Its priorities are hypotheses until PGA-01 ranks them. PostgreSQL behavior cited here (enum values in transactions, concurrent index builds, extension-owned objects) must be confirmed by native probes in the milestone that relies on it.

- [ADR 0003 — PostgreSQL schema subset](../adr/0003-postgresql-schema-subset.md)
- [ADR 0004 — PostgreSQL migrations and driver](../adr/0004-postgresql-migrations-and-driver.md)
- [ADR 0005 — PostgreSQL semantic resolution](../adr/0005-postgresql-semantic-resolution.md)
- [ADR 0011 — MySQL semantic resolution](../adr/0011-mysql-semantic-resolution.md)
- [ADR 0022 — PostgreSQL sequences, serial types, nextval defaults and OWNED BY](../adr/0022-postgresql-sequences-and-serial.md)
- [Multi-dialect roadmap](dialects.md)
- [PostgreSQL ALTER TYPE](https://www.postgresql.org/docs/current/sql-altertype.html)
- [PostgreSQL CREATE INDEX (concurrent builds)](https://www.postgresql.org/docs/current/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY)
- [PostgreSQL extension objects](https://www.postgresql.org/docs/current/extend-extensions.html)
- [PostgreSQL CREATE FUNCTION](https://www.postgresql.org/docs/current/sql-createfunction.html)
