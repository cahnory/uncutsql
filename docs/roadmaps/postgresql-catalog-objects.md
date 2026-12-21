# PostgreSQL catalog objects roadmap

## Goal and scope

After the [PostgreSQL tables roadmap](postgresql-tables.md), the [PostgreSQL types and expressions roadmap](postgresql-types-expressions.md) and the [PostgreSQL schema objects roadmap](postgresql-schema-objects.md), the PostgreSQL dialect parses about 72.5% of PostgreSQL 18's grammar and models about 68.0% ([syntax coverage report](../syntax-coverage/postgresql.md); 72.5% and 68.0% today). Tables, types, expressions and the schema objects are then complete. The catalog objects around them are not: operators, operator classes and families, casts, conversions, languages, transforms, access methods, text search objects, foreign data, publications, subscriptions and security labels do not parse. Real schemas use them: text search configurations behind `to_tsvector('english', …)` in generated columns and indexes, `postgres_fdw` servers and foreign tables, publications, custom operators and operator classes.

This roadmap brings these report sections to 100% parsed and 100% modelled, as [ADR 0073](../adr/0073-postgresql-catalog-objects.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures (206 forms and 489 probes; none parses today):

| Section                                      | Forms | Probes | Covered | Partial | Probes parsed | Probes modelled |
| -------------------------------------------- | ----- | ------ | ------- | ------- | ------------- | --------------- |
| `OPERATOR`                                   | 12    | 31     | 0       | 0       | 0             | 0               |
| `OPERATOR CLASS and OPERATOR FAMILY`         | 20    | 40     | 0       | 0       | 0             | 0               |
| `CAST`                                       | 5     | 12     | 0       | 0       | 0             | 0               |
| `CONVERSION`                                 | 6     | 11     | 0       | 0       | 0             | 0               |
| `LANGUAGE`                                   | 8     | 19     | 0       | 0       | 0             | 0               |
| `TRANSFORM`                                  | 3     | 7      | 0       | 0       | 0             | 0               |
| `ACCESS METHOD`                              | 3     | 6      | 0       | 0       | 0             | 0               |
| `TEXT SEARCH`                                | 24    | 51     | 0       | 0       | 0             | 0               |
| `FOREIGN DATA WRAPPER, SERVER, USER MAPPING` | 21    | 64     | 0       | 0       | 0             | 0               |
| `FOREIGN TABLE`                              | 35    | 118    | 0       | 0       | 0             | 0               |
| `IMPORT FOREIGN SCHEMA`                      | 3     | 6      | 0       | 0       | 0             | 0               |
| `PUBLICATION`                                | 15    | 48     | 0       | 0       | 0             | 0               |
| `SUBSCRIPTION`                               | 26    | 49     | 0       | 0       | 0             | 0               |
| `SECURITY LABEL`                             | 25    | 27     | 0       | 0       | 0             | 0               |

The forms come from `apps/syntax-coverage/catalogs/postgresql/objects.ts`. The roadmap also models the forms the schema objects roadmap leaves to it (ADR 0061 Decision 15.2; 52 forms, 53 probes, parsed after that roadmap and blocked by their setups):

- the 32 `ALTER EXTENSION … ADD | DROP` forms of access methods, casts, conversions, foreign data wrappers, foreign tables, operators, operator classes, operator families, languages (`LANGUAGE` and `PROCEDURAL LANGUAGE`), servers, text search configurations, dictionaries, parsers and templates, and transforms (`EXTENSION`, 32 probes);
- the 18 `COMMENT ON` forms of the same kinds and of publications and subscriptions (`COMMENT ON`, 18 probes);
- `CREATE FUNCTION … TRANSFORM` (2 probes) and `CREATE PROCEDURE … TRANSFORM` (1 probe).

No probe of another section is blocked by a setup of these kinds, except the `GRANT` and `REVOKE` forms, whose setups also create roles. It is the sixth step of [ADR 0053 Decision 7](../adr/0053-full-grammar-and-statement-outcomes.md#decision-7--order-of-the-work).

Probes whose setup belongs to a later roadmap, or that cannot replay by construction, stay blocked by setup and are listed (ADR 0073 Decision 16):

- Roles and privileges (19 forms, 46 probes): the setups that create `cov_obj_owner`, `cov_obj_super` or `cov_obj_um`: `OWNER TO` of operators (3 probes), operator classes (2) and families (2), conversions (2), languages (2), text search configurations (2) and dictionaries (2), foreign data wrappers (2), servers (2), foreign tables (2), publications (2) and subscriptions (2); `CREATE USER MAPPING FOR { user_name | … }` (5), `ALTER USER MAPPING` (6), `DROP USER MAPPING` (6); and `SECURITY LABEL ON ROLE`, `DATABASE`, `TABLESPACE`, `LARGE OBJECT` (4, with ADR 0073 open question 2 (a)).
- By construction: the 3 `IMPORT FOREIGN SCHEMA` forms (6 probes), whose setup builds the server's connection options at run time in `DO` blocks (ADR 0073 open question 4). The statement itself is refused by design (`OpaqueStatement`, ADR 0073 Decision 10).

Expected at PGC-10, with ADR 0073 open questions 1 to 4 answered as proposed: the report about **83.6% parsed and 80.7% modelled** (1856 forms), that is about 11.1 points parsed and 12.7 points modelled over the figures the schema objects roadmap expects. Every section above reads 100% parsed. Modelled: `CAST`, `TRANSFORM`, `ACCESS METHOD` 100%, `FOREIGN TABLE` 97.1%, `SUBSCRIPTION` 96.2%, `PUBLICATION` 93.3%, `OPERATOR` and `TEXT SEARCH` 91.7%, `OPERATOR CLASS and OPERATOR FAMILY` 90.0%, `LANGUAGE` 87.5%, `SECURITY LABEL` 84.0%, `CONVERSION` 83.3%, `FOREIGN DATA WRAPPER, SERVER, USER MAPPING` 76.2%, `IMPORT FOREIGN SCHEMA` 0% (by construction). Elsewhere, `EXTENSION`, `CREATE FUNCTION` and `CREATE PROCEDURE` read 100% modelled and `COMMENT ON` 91.5% (its four role, database, tablespace and large object forms wait). Without open questions 2 and 3 (a), 46 forms stay blocked or become defects and the report reads about 78.2% modelled.

Decided 2026-12-12 (Claude, under the user's delegation for the PostgreSQL roadmaps; open to the user's review):

- **Everything is modelled, sound before exact.** Every object kind is in the schema model, compared by `diff` and written by `generate`; generated output stays byte-identical for schemas that use none of them (ADR 0073 Decisions 1 and 2).
- **Operators, operator classes and families, casts and conversions are schema objects.** Declared operators and casts join the typing helper of ADR 0057, with PostgreSQL's resolution rules; the index operator class checks resolve declared classes (ADR 0073 Decisions 3 to 5).
- **Languages, transforms and access methods are schema objects.** Routines in a declared language are accepted, routine languages and table access methods are checked, handlers resolve against declared and built-in functions (ADR 0073 Decision 6).
- **Text search parsers, templates, dictionaries and configurations are objects;** `regconfig` and `regdictionary` constants resolve against them and are dependencies in stored expressions (ADR 0073 Decision 7).
- **Foreign tables are tables** for name resolution and data flows: reads are opaque rows typed by the declared columns, writes change no local table. Wrapper, server, user mapping and table options are recorded as written (ADR 0073 Decisions 8 and 9).
- **`IMPORT FOREIGN SCHEMA` is refused by design** with `OpaqueStatement`: write `CREATE FOREIGN TABLE` instead (ADR 0073 Decision 10).
- **Publications are checked against the structure,** and `UPDATE`, `DELETE` and `INSERT … ON CONFLICT DO UPDATE` on a published table without a usable replica identity are refused as PostgreSQL refuses them (ADR 0073 Decision 11). Foreign tables and other non-publishable relations are refused by publications.
- **Subscriptions are objects; the driver refuses the forms PostgreSQL refuses in a transaction block,** and every `DROP SUBSCRIPTION`, until the operational roadmap (ADR 0073 Decision 12).
- **Security labels are recorded per object and provider, not checked;** no provider ships with PostgreSQL, so their probes keep `skipNative` (ADR 0073 Decision 13).
- **Name checks follow the `Undeclared…` and `Duplicate…` families;** the new codes are listed in ADR 0073 Decision 14.2.

## Architectural invariants

1. **The engine is the reference.** A form is in scope when PostgreSQL 18 accepts and runs it. The syntax coverage catalog lists the forms; a probe added to it is checked on the engine first (`pnpm coverage:syntax --native`). Refusals mirror PostgreSQL's, with its messages.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement, option list or member as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay, `diff`, `generate` and the data-flow model. What cannot be known statically (remote rows, wrapper options, providers) is recorded as written or opaque; a check never passes because an effect is unknown.
4. **One snapshot per statement** (ADR 0054 Decision 2). A read of a foreign table is opaque, whatever the statement wrote before.
5. **One typing helper.** Declared operators and casts join `queryResultTypes` and the built-in catalog of ADR 0057; no second typing path is added.
6. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1).
7. **Generated migrations unchanged.** For schemas that use none of the new forms, generator output stays byte-identical; the demo's checks show it. A property equal to PostgreSQL's default is absent from the model.
8. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/postgresql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise, and the run stays within its 3 s budget (`apps/syntax-coverage/DEVELOPMENT.md`).
9. **Parser speed has a budget,** set at PGC-01 from `pnpm bench:dialects` and checked at PGC-10.
10. **No backward compatibility.** A changed message, AST shape, model key, core list or flow contract replaces the old one.
11. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs (checked with `--native`); a probe is never removed or simplified to make it parse or model. A setup added to a `skipNative` item runs alone on the engine (ADR 0073 open question 2).

## Milestones

| ID     | Owner                         | Depends on                     | Deliverable                                                                                   | Relative effort | Status         |
| ------ | ----------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------- | --------------- | -------------- |
| PGC-01 | Docs                          | —                              | ADR 0073 accepted, speed budget, earlier roadmaps hand-over                                   | Low             | ✅ Done        |
| PGC-02 | Core / PostgreSQL             | PGC-01                         | Core lists, name codes, extension catalog; languages, transforms, access methods, conversions | Medium–high     | ✅ Done        |
| PGC-03 | PostgreSQL                    | PGC-02                         | Operators and casts, in the typing helper                                                     | High            | ✅ Done        |
| PGC-04 | PostgreSQL                    | PGC-03                         | Operator classes and families, in index checks                                                | Medium–high     | ✅ Done        |
| PGC-05 | PostgreSQL                    | PGC-02                         | Text search objects and `regconfig` resolution                                                | Medium          | ✅ Done        |
| PGC-06 | PostgreSQL                    | PGC-02                         | Foreign data wrappers, servers and user mappings                                              | Medium          | ✅ Done        |
| PGC-07 | PostgreSQL                    | PGC-06                         | Foreign tables and `IMPORT FOREIGN SCHEMA`                                                    | High            | ✅ Done        |
| PGC-08 | PostgreSQL / driver / harness | PGC-02                         | Publications and subscriptions                                                                | Medium–high     | ✅ Done        |
| PGC-09 | Core / PostgreSQL             | PGC-04, PGC-05, PGC-07, PGC-08 | Security labels, comments and extension members of every new kind                             | Medium          | ✅ Done        |
| PGC-10 | Harness / all                 | PGC-02..09                     | Rejection probes, 100%, documentation, release                                                | Medium          | ✅ Done        |
| PGC-11 | Core / PostgreSQL / driver    | PGC-10                         | Database-wide objects managed by declaration; external declarations for them                  | Medium–high     | 🟡 In progress |

```mermaid
flowchart TD
    C1[PGC-01 ADR 0073] --> C2[PGC-02 Core lists, languages, access methods]
    C2 --> C3[PGC-03 Operators, casts]
    C3 --> C4[PGC-04 Operator classes, families]
    C2 --> C5[PGC-05 Text search]
    C2 --> C6[PGC-06 Wrappers, servers, user mappings]
    C6 --> C7[PGC-07 Foreign tables, IMPORT]
    C2 --> C8[PGC-08 Publications, subscriptions]
    C4 & C5 & C7 & C8 --> C9[PGC-09 Security labels, comments, members]
    C9 --> C10[PGC-10 Rejection probes, 100%, release]
    C10 --> C11[PGC-11 Managed by declaration, externals]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class C1,C2,C3,C4,C5,C6,C7,C8,C9,C10 done
    class C11 active
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### PGC-01 — ADR 0073 accepted, speed budget, earlier roadmaps hand-over

- [x] Check ADR 0073 against the code: `rejectedKinds` in `codecs/comment.ts`, the `LANGUAGE` check and handler pseudo-types of `codecs/create-function.ts`, `indexMethods` in `codecs/create-index.ts`, `model/operator-classes.ts`, `model/extensions/` (entries, catalog, `indexExtensionProblems`, `extensionProblems`), `builtin-functions.ts`, `migration/casts.ts`, `queryResultTypes`, the core lists and `CommentTarget`, the driver allowlist and introspection. Correct the "Code this relies on" section where it is wrong.
- [x] Check what the tables roadmap left: `ALTER TABLE` actions, inheritance and partitions that foreign tables reuse; table access methods recorded as written (ADR 0056 Decision 3.1, amended here); the operator class checks of indexes, exclusion constraints and partition keys; replica identity as a table property.
- [x] Check what the types and expressions roadmap left: the typing helper and the built-in catalog of operators and casts (ADR 0057 Decision 2.3) that declared ones join; `regconfig` and `regdictionary` as types; the shell type pattern that shell operators follow; extension operators in the catalog.
- [x] Check what the schema objects roadmap left: the 52 forms and 53 probes of ADR 0061 Decision 15.2 parse and are blocked by their setups; language names recorded as written; `TRANSFORM FOR TYPE` `NotModelledYet`; extension members (ADR 0061 Decision 13.3); unlisted extensions accepted (ADR 0061 Settled question 1). Correct Goal and scope where it differs.
- [x] Check natively on PostgreSQL 18.7: the subscription forms refused in a transaction block (ADR 0073 Decision 12.5); `CREATE LANGUAGE name` without a handler behaves as `CREATE EXTENSION` (Decision 6.1); `COMMUTATOR` and `NEGATOR` create shell operators (Decision 3.1); the member checks each index method makes at `CREATE OPERATOR CLASS` (Decision 4.1); a `regconfig` constant in a view or generated column is a dependency that follows renames (Decision 7.5); dropping a column of a publication column list or row filter (Decision 11.3); `UPDATE` and `DELETE` that match no row on a published table without replica identity (Decision 11.4); `SECURITY LABEL` with no provider (Decision 13.2). Record the results in ADR 0073; if one contradicts a decision, return rescope.
- [x] Record ADR 0073's settled questions in its decisions: 1 (c), 2 (a), 3 (a), 4 (a).
- [x] Complete the list of refusals ADR 0073 mirrors from PostgreSQL, each with its code and PostgreSQL's SQLSTATE. A refusal no code of Decision 14 fits returns rescope.
- [x] List the probes blocked by setups of later roadmaps from the report (roles), with their counts; correct Goal and scope if they differ.
- [x] Confirm ADR number 0073 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [x] If a finding contradicts a decision, return rescope. The two contradictions (Decisions 9.1 and 11.2) were decided by the planner and recorded on 2026-12-19, with 11.4 and 6.2 (ADR 0073 Settled questions).
- [x] Mark ADR 0073 **Accepted** with the date, linking this roadmap.
- [x] Record `pnpm bench:dialects` for PostgreSQL and set the speed budget in `libs/postgresql/DEVELOPMENT.md`, as the schema objects roadmap did (synthetic `parse`, `languageService.analyze` and `toDatabaseSchema` medians, sum of the fixtures' `parse` medians; both commits measured in one session at PGC-10, at most 25% higher).
- [x] Record the `pnpm coverage:syntax` run time (three runs) in `apps/syntax-coverage/DEVELOPMENT.md`; this roadmap replays about 540 more probes.

**Status (2026-12-19): done.** ADR 0073 is accepted. The planner amended Decisions 9.1, 11.2, 11.4 and 6.2 after the native checks (publications refuse non-publishable relations such as foreign tables; a table listed twice is deduplicated; `ON CONFLICT DO UPDATE` is checked; plpgsql keeps `UndeclaredExtension`); see ADR 0073 Settled questions.

**Acceptance:** ADR 0073 is Accepted, cites existing paths, records the native checks and the answers to its open questions; the baseline and budgets are recorded.
**Depends on:** —
**Design:** ADR 0073, this roadmap's invariants.

### PGC-02 — Core lists, name codes, extension catalog; languages, transforms, access methods, conversions

**Status (2026-12-19): done.** Syntax coverage after PGC-02: PostgreSQL 73.6% covered and 69.1% modelled; LANGUAGE, TRANSFORM, ACCESS METHOD and CONVERSION are covered and modelled except their `OWNER TO` probes (roles), and `CREATE FUNCTION … TRANSFORM` and `CREATE PROCEDURE … TRANSFORM` are modelled. PGC-02-1 adds the core lists and refusals for these four kinds (`libs/core/DEVELOPMENT.md`, "Languages" to "Conversions"). Planner decision: PGC-02 adds only these four lists; `operators`, `operatorFamilies`, `casts`, `textSearch`, `foreignData`, `publications`, `subscriptions` and `securityLabels` join core with the milestone that models them. Planner decision (PGC-02-3 rescope): extensions whose control file fixes their schema (the five procedural languages) follow the `plpgsql` rule (ADR 0073 Decision 15.3). Planner decision (PGC-02-3-b rescope): the five procedural language entries take their control fields from the server and their members from its install scripts, and are checked natively where the server can load them (ADR 0073 Decision 15.4). Planner decision (PGC-02-4 rescope): catalog entries list member functions with an `internal` argument or result, as the built-in list does (ADR 0073 Decision 15.5); a routine's declared language resolves before the `plpgsql` rule (Decision 6.5). PGC-02-4-b: done, contrib entries regenerated and the three inline handlers added (`libs/postgresql/DEVELOPMENT.md`, "Extension catalog"). Planner decision (PGC-02-5 rescope): `USING rtree` in an index or exclusion constraint falls back to `gist` when no method named `rtree` resolves, as PostgreSQL's `DefineIndex` does (ADR 0073 Decision 6.6). Planner decision (PGC-02-6 rescope): a routine's `TRANSFORM FOR TYPE` resolves an array type, or a domain over an array, to its element type, which the model stores and the transform lookup uses, as PostgreSQL's `CreateFunction` does (ADR 0073 Decision 6.7). Planner decision (PGC-02-7 rescope): `ALTER CONVERSION` of a built-in conversion is `UndeclaredConversion` and its `DROP` is `DependentObject`, as for built-in languages (ADR 0073 Decision 5.5); a second default for an encoding pair is checked at `CREATE DEFAULT` only, as PostgreSQL's `ConversionCreate` does (Decision 5.6). Planner decision (PGC-02-8 rescope): a recreated table access method moves its dependents to heap and back; the rebuild of indexes on a recreated declared index method comes with PGC-04 (ADR 0073 Decision 6.8). Planner decision (PGC-02-9 rescope): a function on a dependency cycle through transforms is created without its TRANSFORM FOR TYPE clause and replaced with it after the transforms, and the reverse on drop (ADR 0073 Decision 6.9). Planner decisions of the milestone, in short: core lists come with the milestone that models them; encoding aliases resolve to canonical names; a declared index method takes the capabilities of its built-in handler; a recreated table access method goes through heap (6.8); a function on a transform cycle is staged (6.9).

- [x] Core: the lists of ADR 0073 Decision 2.1 (absent when empty), `CommentTarget` kinds for them; `diff` compares each list. SQLite refuses a model that holds any of them.
- [x] The `Undeclared…` and `Duplicate…` codes of Decision 14.2 in `MigrationDiagnosticCode` and replay; the built-in object lists of Decision 14.1, generated from PostgreSQL 18.7 and checked by a native test. _Status (2026-12-19): the codes of this milestone's four kinds (`UndeclaredLanguage`, `DuplicateLanguage`, `UndeclaredTransform`, `DuplicateTransform`, `UndeclaredAccessMethod`, `DuplicateAccessMethod`, `UndeclaredConversion`, `DuplicateConversion`) are listed with the ADR 0036 codes (ADR 0036 Decision 1.5) and emitted by replay. The codes of the other kinds come with the milestone that models them, per the planner decision that PGC-02 adds only these four lists._
- [x] Extension catalog: entries list the kinds of Decision 15.1; the extensions ADR 0073 open question 1 settles join the catalog (proposed: `file_fdw`, `postgres_fdw`, `dblink`, and the languages and dictionaries the embedded server ships); names that resolve nowhere when an unlisted extension is declared are recorded as written, if open question 1 keeps (b). _Status (2026-12-19): done; entries list the new kinds and the catalog adds `file_fdw`, `postgres_fdw`, `dblink`, `dict_int`, `dict_xsyn`, `unaccent` and the five languages (see DEVELOPMENT.md "Extension catalog"). The unlisted-extension rule (Decision 15.2 (b)) is applied per kind by the kind tasks; the fixed-schema extensions follow Decision 15.3._
- [x] Languages: `CREATE [OR REPLACE] [TRUSTED] [PROCEDURAL] LANGUAGE` with `HANDLER`, `INLINE`, `VALIDATOR`, the form without handler as `CREATE EXTENSION`; `ALTER [PROCEDURAL] LANGUAGE`, `DROP [PROCEDURAL] LANGUAGE` with options (Decision 6.1). Routine languages are checked (`UndeclaredLanguage`; ADR 0061 Decision 7.4 amended). _Status (2026-12-19): parse and replay done, checked natively; `diff`, `generate` and the driver come in PGC-02-8 (`libs/postgresql/DEVELOPMENT.md`, "Languages")._
- [x] Access methods: `CREATE ACCESS METHOD … TYPE INDEX | TABLE HANDLER`, `DROP ACCESS METHOD`; declared index methods join `indexMethods`; table access methods in `USING` and `SET ACCESS METHOD` are checked (Decision 6.3; ADR 0056 Decision 3.1 amended). _Status (2026-12-19): parse and replay done, with the `rtree` fallback (Decision 6.6), checked natively; `diff`, `generate` and the driver are in the item below (`libs/postgresql/DEVELOPMENT.md`, "Access methods")._
- [x] Transforms: `CREATE [OR REPLACE] TRANSFORM`, `DROP TRANSFORM`; `TRANSFORM FOR TYPE` in `CREATE FUNCTION` and `CREATE PROCEDURE` resolves and is a dependency (Decision 6.4); the `NotModelledYet` of ADR 0061 Decision 15.2 goes. _Status (2026-12-19): parse and replay done, checked natively, with the array resolution of Decision 6.7; `diff`, `generate` of the transform objects and the driver come in PGC-02-9 (`libs/postgresql/DEVELOPMENT.md`, "Transforms")._
- [x] Conversions: `CREATE [DEFAULT] CONVERSION`, `ALTER CONVERSION` (`RENAME TO`, `OWNER TO`, `SET SCHEMA`), `DROP CONVERSION`; encodings and the function checked (Decision 5.4). _Status (2026-12-19): parse and replay done, checked natively, with the built-in and default rules of Decisions 5.5 and 5.6; `diff`, `generate` and the driver come in PGC-02-9 (`libs/postgresql/DEVELOPMENT.md`, "Conversions")._
- [x] `diff` and `generate` for these kinds, in the phases of Decision 2.5. The driver introspects them. Migration fixtures applied natively.
      _Status: done for languages (PGC-02-8-b), access methods (PGC-02-8-c, table method recreated through heap, Decision 6.8), transforms (PGC-02-9-b, transform-cycle functions staged, Decision 6.9) and conversions (PGC-02-9-c, other changes as drop + create): `generate`, driver introspection and native fixtures (`libs/postgresql/DEVELOPMENT.md`, per-kind sections); PGC-02-10 review fix writes conversion creates after conversion drops._

**Acceptance:** the coverage report shows `LANGUAGE`, `TRANSFORM`, `ACCESS METHOD` and `CONVERSION` covered, and modelled except their `OWNER TO` probes (roles); `CREATE FUNCTION … TRANSFORM` and `CREATE PROCEDURE … TRANSFORM` modelled. A native test per kind compares the catalog rows after a migration that creates, alters and drops it.
**Depends on:** PGC-01
**Design:** ADR 0073 Decisions 2, 5.4, 6, 14 and 15.

### PGC-03 — Operators and casts, in the typing helper

**Status (2026-12-19):** PGC-03-1 adds the core lists `operators` and `casts` (`libs/core/DEVELOPMENT.md`, "Operators" and "Casts"); SQLite, MySQL, MariaDB and DuckDB refuse them; PostgreSQL does not create them yet.

- [x] `CREATE OPERATOR` with every option, prefix operators, shell operators from `COMMUTATOR` and `NEGATOR`, estimator signatures; `ALTER OPERATOR` (`SET (…)`, `SET SCHEMA`, `OWNER TO`); `DROP OPERATOR` with `NONE`, lists and options (ADR 0073 Decisions 3.1, 3.2).
      Done: parsed, replayed and written by `fromDatabaseSchema` (`libs/postgresql/DEVELOPMENT.md`, "Operators").
- [x] Typing: declared operators in the operator resolution of ADR 0057, `OPERATOR(schema.op)` included; operator calls follow the volatile-call rule; conditions with them are `OpaqueCondition` (Decisions 3.3, 3.4; ADR 0057 Decision 2.6 amended).
      Done (PGC-03-3): declared and extension operators resolve in the one helper, stored expressions depend on their operators (`libs/postgresql/DEVELOPMENT.md`, "Operators").
- [x] `CREATE CAST … WITH FUNCTION | WITHOUT FUNCTION | WITH INOUT [AS ASSIGNMENT | AS IMPLICIT]` and `DROP CAST`, with PostgreSQL's checks (Decision 5.1).
      Done: parsed, replayed, `casts` in the model and written by `fromDatabaseSchema` (`libs/postgresql/DEVELOPMENT.md`, "Casts").
- [x] Typing: declared casts in the cast table, by context; implicit casts in resolution; `ALTER COLUMN … TYPE` without `USING` follows declared assignment casts (`migration/casts.ts`); values through a declared cast are `Opaque` and the fit checks ask (Decisions 5.2, 5.3).
      Done (PGC-03-6): declared and extension casts in the one typing helper; retypes and replay follow them; stored expressions that cast depend on the function (`libs/postgresql/DEVELOPMENT.md`, "Casts").
- [x] `diff` and `generate` for operators and casts, after their functions and types; a change PostgreSQL makes in place with `ALTER OPERATOR`, any other with drop and create. Migration fixtures applied natively.
      Done: operators (PGC-03-7) and casts (PGC-03-8, drop and create only) generated, fixtures `operators-*` and `casts-*` applied natively, the driver reads them (same records).

**Status (2026-12-19): done.** Syntax coverage after PGC-03: PostgreSQL 74.5% covered and 69.9% modelled; OPERATOR and CAST are covered and modelled except `ALTER OPERATOR … OWNER TO` (roles). Planner decisions of the milestone, in short: shell operators are model entries, and a shell no written `CREATE OPERATOR` creates is a known limit (`UnsupportedFunction`); unknown operator attributes are refused and the obsolete sort attributes are read as `MERGES`; operators of catalog extensions resolve, and the no-refusal rule applies only to unlisted extensions; only declared operators are opaque in flows; `WITHOUT FUNCTION` is unchecked where physical properties are unknown; a `WITH FUNCTION` cast is a call of its function.

**Acceptance:** the coverage report shows `OPERATOR` and `CAST` covered, and modelled except `ALTER OPERATOR … OWNER TO` (roles). Typing tests compare the result type of expressions with declared operators and casts with PostgreSQL's, natively; a fit test shows an `INSERT` through a declared assignment cast asking.
**Depends on:** PGC-02
**Design:** ADR 0073 Decisions 3 and 5; ADR 0057 Decision 2.

### PGC-04 — Operator classes and families, in index checks

**Status (2026-12-20): done.** Syntax coverage after PGC-04: `OPERATOR CLASS and OPERATOR FAMILY` is 100.0% covered (20 of 20 forms) and 90.0% modelled (36 of 40 probes): the four probes not modelled are the two `OWNER TO` forms (roles). Planner decisions of the milestone, in short: built-in and extension classes and families are not objects of a schema file (14.4); a class owns only the members it creates for its own type; a changed class, or the classes of a recreated declared index method (6.8), are dropped and created with the indexes and exclusion constraints that use them, and a partition key or range type that uses one is `UnsupportedFunction`. Earlier in the milestone: built-in and extension operator classes and families, text search objects and wrappers are not objects of a schema file. `ALTER` of one, and `CREATE OPERATOR CLASS … FAMILY` of a built-in or extension family, is `Undeclared<Kind>`; `DROP` is `DependentObject` (ADR 0073 Decision 14.4). PGC-04-2 adds the core list `operatorFamilies` with its classes (`libs/core/DEVELOPMENT.md`, "Operator families and classes"); SQLite, MySQL, MariaDB and DuckDB refuse it. PGC-04-4 done: replay follows PostgreSQL 18.7 for what drops, renames and moves of functions, operators, types, access methods, schemas and extensions do to classes and families; a class owns only the members it creates for its own type, the other members go silently with what they name (`libs/postgresql/DEVELOPMENT.md`, "Operator classes and families", Dependencies). PGC-04-7: ownership follows `amadjustmembers` per method, and `canonicalDatabaseSchema` moves unowned class members to the family so replay and the driver agree; a class with no own member is written with its family's loose members.

- [x] `CREATE OPERATOR FAMILY`; `CREATE OPERATOR CLASS … [DEFAULT] FOR TYPE … USING … [FAMILY …] AS` with `OPERATOR` (types, `FOR SEARCH`, `FOR ORDER BY`), `FUNCTION` (types, signature), `STORAGE`; the implicit family; member checks per method as PGC-01 lists them (ADR 0073 Decision 4.1).
      Done (PGC-04-3): parsed, replayed, modelled and written back (`libs/postgresql/DEVELOPMENT.md`, "Operator classes and families").
- [x] `ALTER OPERATOR FAMILY … ADD | DROP`, `RENAME TO`, `OWNER TO`, `SET SCHEMA`; `ALTER OPERATOR CLASS`; `DROP OPERATOR CLASS | FAMILY … USING` with options (Decision 4.2).
      Done (PGC-04-3): same record; modelled except the two `OWNER TO` forms.
- [x] Index checks: `UndeclaredOperatorClass` and the default-class lookup resolve declared classes in indexes, exclusion constraints, partition keys and range `SUBTYPE_OPCLASS`; one default per type and method; an index on a declared index method needs a class of that method (Decision 4.3).
      Done (PGC-04-5): classes resolve in replay; their users refuse or cascade on drop (same record, Index checks).
- [x] `diff` and `generate`: families, classes and members, after their operators and functions, before the indexes that use them. Migration fixtures applied natively. Includes recreating the indexes and exclusion constraints of a recreated declared index method (ADR 0073 Decision 6.8).
      Done (PGC-04-6): `migration/operator-families.ts`, native fixtures, driver read and fingerprint (same record, Generate and driver).

**Acceptance:** the coverage report shows `OPERATOR CLASS and OPERATOR FAMILY` covered, and modelled except the two `OWNER TO` forms (roles). A native test creates an index with a declared default class and compares `pg_index.indclass`.
**Depends on:** PGC-03
**Design:** ADR 0073 Decision 4; ADR 0056 Settled question 4; ADR 0020.

### PGC-05 — Text search objects and `regconfig` resolution

**Status (2026-12-20): done.** Syntax coverage after PGC-05: `TEXT SEARCH` is 100.0% covered (24 of 24 forms) and 91.7% modelled (47 of 51 probes): the four probes not modelled are the two `OWNER TO` forms (roles). Planner decisions of the milestone, in short: Decision 14.4 applies to text search objects (built-in and extension ones are not objects of a schema file); parser, template and configuration parameters are a closed set and only built-in templates check dictionary option names (Decision 7.6); the built-ins are generated from PostgreSQL 18.7 (Decision 7.4). `generate` changes dictionary options, configuration mappings and owners in place and drops and creates anything else, with what is built on it: the dictionaries of a template, the configurations of a parser or of a dictionary that goes, and the stored expressions that name a configuration or dictionary (`FunctionDependentsRebuilt`). Details: core list `textSearch` ([libs/core/DEVELOPMENT.md](../../libs/core/DEVELOPMENT.md), "Text search"); parse, replay, constants and "Generate and driver" in [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), "Text search".

- [x] `CREATE TEXT SEARCH PARSER | TEMPLATE | DICTIONARY | CONFIGURATION` (`PARSER` and `COPY`), with function signatures and dictionary options recorded as written (ADR 0073 Decision 7.1). Done: PGC-05-3 (parser, template, dictionary) and PGC-05-4 (configuration, `COPY` of built-in and declared ones, checked natively).
- [x] Configuration mappings: `ADD`, `ALTER`, `ALTER … REPLACE`, `DROP [IF EXISTS] MAPPING`, token types checked against the parser (Decision 7.2). Done (PGC-05-4): token types checked for `default` and `prsd_lextype` parsers, parser and dictionary dependencies with `CASCADE` and renames following.
- [x] `ALTER` (`(options)`, `RENAME TO`, `OWNER TO`, `SET SCHEMA`) and `DROP` of every kind (Decision 7.3); the built-in text search objects generated from PostgreSQL 18.7 (Decision 7.4). Done: PGC-05-2 (built-ins), PGC-05-3 and PGC-05-4 (all four kinds).
- [x] `regconfig` and `regdictionary` constants resolve and are dependencies in stored expressions: `DROP` needs `CASCADE`, renames follow (Decision 7.5).
- [x] `diff` and `generate`: parsers and templates after their functions, dictionaries, then configurations with their mappings, before the views, defaults and indexes that name them. Migration fixtures applied natively. Done (PGC-05-6): `text-search-{create,alter,drop}` fixtures, driver inspect, fingerprint, extract and allowlist. Review fix (PGC-05-7): drops after the tables phase 7 drops; fixtures `text-search-drop-table`, `text-search-recreate-drop-table`.

**Acceptance:** the coverage report shows `TEXT SEARCH` covered, and modelled except the two `OWNER TO` forms (roles). A native test drops a configuration that a generated column names, with and without `CASCADE`.
**Depends on:** PGC-02
**Design:** ADR 0073 Decision 7.

### PGC-06 — Foreign data wrappers, servers and user mappings

**Status (2026-12-20): done.** Syntax coverage after PGC-06: `FOREIGN DATA WRAPPER, SERVER, USER MAPPING` is 100.0% covered (21 of 21 forms) and 76.2% modelled (16 of 21 forms, 43 of 64 probes): the five forms not modelled need a role setup (roles). Planner decisions of the milestone, in short: Decision 14.4 applies to the wrappers of catalog extensions (`file_fdw`, `postgres_fdw`), which are not objects of a schema file; a server's `TYPE` or wrapper and a mapping's role are another object (a drop and a create, with the mappings of a server that goes), while handler, validator, version, options and owner change in place. Details: core list `foreignData` ([libs/core/DEVELOPMENT.md](../../libs/core/DEVELOPMENT.md), "Foreign data"); parse, replay and "Generate and driver" in [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), "Foreign data".

- [x] `CREATE FOREIGN DATA WRAPPER` with `[NO] HANDLER`, `[NO] VALIDATOR`, `OPTIONS`; `ALTER FOREIGN DATA WRAPPER` every form; `DROP FOREIGN DATA WRAPPER` with lists and options (ADR 0073 Decision 8.1). Done: PGC-06-2, checked natively; the validator is not run (known limit).
- [x] `CREATE SERVER [IF NOT EXISTS]` with `TYPE`, `VERSION`, `OPTIONS`; `ALTER SERVER`; `DROP SERVER` with lists and options (Decision 8.2). Done: PGC-06-2; dropping a server hooks user mappings and foreign tables in `removeServer`.
- [x] `CREATE USER MAPPING [IF NOT EXISTS]`, `ALTER USER MAPPING`, `DROP USER MAPPING [IF EXISTS]`, with the role identities of Decision 8.3. Done: PGC-06-3, checked natively against `pg_user_mappings`; `DROP SERVER` and `ALTER SERVER … RENAME` act on the mappings.
- [x] Options recorded as written, `ADD`, `SET` and `DROP` checked as PostgreSQL does (Decision 8.4); the catalog's `file_fdw` and `postgres_fdw` wrappers and functions resolve (open question 1). Done: wrappers and servers in PGC-06-2, user mappings in PGC-06-3 (`codecs/options.ts` is the shared option list).
- [x] `diff` and `generate`: wrappers, servers and user mappings in dependency order, options with `OPTIONS (ADD | SET | DROP …)`. Migration fixtures applied natively. Done: PGC-06-4 (fixtures `foreign-data-{create,alter,drop}`, driver reads, fingerprints and extracts them).

**Acceptance:** the coverage report shows `FOREIGN DATA WRAPPER, SERVER, USER MAPPING` covered, and modelled except the five forms with role setups (roles).
**Depends on:** PGC-02
**Design:** ADR 0073 Decision 8; ADR 0073 open question 1.

### PGC-07 — Foreign tables and `IMPORT FOREIGN SCHEMA`

**Status (2026-12-20): done.** Syntax coverage after PGC-07: `FOREIGN TABLE` is 100.0% covered (35 of 35 forms) and 97.1% modelled (116 of 118 probes; the two not modelled are `ALTER FOREIGN TABLE … OWNER TO`, which needs a role setup); `IMPORT FOREIGN SCHEMA` is 100.0% covered (3 of 3 forms) and blocked by setup by construction (6 probes). Planner decisions of the milestone, in short: a foreign table is a table with `postgresql:server` and `postgresql:options`, its column `OPTIONS` a column entry; reads are opaque and writes touch no local table; no loss question for a foreign table (core `TypeChangeSupport.holdsNoData`); `generate` writes `CREATE FOREIGN TABLE` after the server, `ALTER FOREIGN TABLE` in place, and recreates a table whose server changes or that changes kind; option order is not state. Details: parse, replay, data flow and "Generate and driver" in [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), "Foreign tables"; driver in [libs/postgresql-driver/DEVELOPMENT.md](../../libs/postgresql-driver/DEVELOPMENT.md).

- [x] `CREATE FOREIGN TABLE [IF NOT EXISTS]` with every column and table clause, `LIKE`, `INHERITS`, `PARTITION OF … FOR VALUES | DEFAULT`, `SERVER`, `OPTIONS`, as tables with `postgresql:` keys; keys, exclusion constraints and indexes refused (ADR 0073 Decision 9.1). Done: PGC-07-1, checked natively; `CREATE` and `DROP FOREIGN TABLE` are covered and modelled ([libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), "Foreign tables"). Review fix PGC-07-6: ATTACH PARTITION of a foreign table refused as PostgreSQL does.
- [x] `ALTER FOREIGN TABLE` every action, several in one statement, `IF EXISTS`, `ONLY`, `*`, column and table `OPTIONS`; `DROP FOREIGN TABLE` with lists and options; `WrongObjectKind` across kinds (Decision 9.2). Done: PGC-07-2, checked natively; `FOREIGN TABLE` is covered and modelled except `OWNER TO` ([libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), "Foreign tables").
- [x] Data flow: reads give `opaque` rows and `Opaque` values typed by the columns, constraints not assumed; writes give flows with no local side writes except local triggers; foreign partitions as ADR 0056 Decision 5.4 (Decisions 9.3, 9.4). Done: PGC-07-3 ([libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), "Foreign tables").
- [x] No loss question for dropping or recreating a foreign table (Decision 9.5). Done: PGC-07-3; also no column-drop or retype question (new `TypeChangeSupport.holdsNoData` in core). Review decision PGC-07-5: a local table that becomes foreign is a removed table for the migration decisions (Decision 9.6). Implemented PGC-07-7.
- [x] `IMPORT FOREIGN SCHEMA` in every form parses, checks its names and is refused with `OpaqueStatement` (Decision 10). Done: PGC-07-1 (unit tests for every form; 6 probes blocked by setup by construction).
- [x] `diff` and `generate`: foreign tables with tables, options with `OPTIONS (…)`, a server change as a recreate. Codegen and the Zod generator see foreign tables as tables. Migration fixtures applied natively. Done: PGC-07-4 (fixtures `foreign-tables-{create,alter,drop,server-change}` up and down; the driver reads, fingerprints, extracts and allows them; [libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), "Foreign tables"). Review fix PGC-07-6: local children of a dropped foreign table detached first (fixture foreign-tables-drop-child). Review fix PGC-07-8: semantic schema test for the generators.

**Acceptance:** the coverage report shows `FOREIGN TABLE` covered, and modelled except `ALTER FOREIGN TABLE … OWNER TO` (roles); `IMPORT FOREIGN SCHEMA` covered and blocked by setup by construction (open question 4). Data-flow tests: a query on a foreign table after an `INSERT` into it reads opaque rows; an `UPDATE` on a partitioned table with a foreign partition.
**Depends on:** PGC-06
**Design:** ADR 0073 Decisions 9 and 10; ADR 0056 Decisions 4 and 5; ADR 0053 Decision 6.

### PGC-08 — Publications and subscriptions

**Status (2026-12-20): done.** Syntax coverage after PGC-08: `PUBLICATION` is 100.0% covered (15 of 15 forms) and 93.3% modelled (46 of 48 probes); `SUBSCRIPTION` is 100.0% covered (26 of 26 forms) and 96.2% modelled (47 of 49 probes); the four probes not modelled are the `OWNER TO` forms (roles). Planner decisions of the milestone, in short: Decision 12.6 is amended, so the PostgreSQL `openTransaction` check covers the whole catalog (67 items carry the field); generate writes a new subscription with `connect = false`, then `ENABLE` in the migration when the model is enabled (Decision 12.4 amended 2026-12-20), and warns `SubscriptionNotConnected` that the slot and the first `REFRESH PUBLICATION` happen outside the migration; the driver refuses the Decision 12.5 forms from the parsed statement; `inspect` refuses a subscription whose connection string the role cannot read.

- [x] `CREATE PUBLICATION` with `FOR ALL TABLES`, tables (`ONLY`, `*`, column lists, row filters), `TABLES IN SCHEMA` (`CURRENT_SCHEMA`), `WITH (…)`; `ALTER PUBLICATION` (`ADD`, `SET`, `DROP`, `SET (…)`, `OWNER TO`, `RENAME TO`); `DROP PUBLICATION` with lists and options; the checks of Decision 11.2 (the relation-kind refusal and the deduplication) and the dependencies of Decision 11.3.
      Done (PGC-08-3): parse, replay, dependencies and write-back, checked natively. See `libs/postgresql/DEVELOPMENT.md`, "Publications".
- [x] Data statements: `UPDATE`, `DELETE`, `MERGE` and `INSERT … ON CONFLICT DO UPDATE` on a published table without a usable replica identity are refused at the statement (Decision 11.4).
      Done (PGC-08-4): refused in replay, also through views, rules, CTEs and `BEGIN ATOMIC` bodies; checked natively. See `libs/postgresql/DEVELOPMENT.md`, "Publications".
- [x] `CREATE SUBSCRIPTION` with every parameter, option combinations PostgreSQL refuses as parse errors; `ALTER SUBSCRIPTION` every form; `DROP SUBSCRIPTION` with options (Decisions 12.1, 12.2).
      Done (PGC-08-5): parse, replay and write-back, checked natively; subscription item setups end with `;` so setup and probe replay as one document. See `libs/postgresql/DEVELOPMENT.md`, "Subscriptions".
- [x] Harness, as ADR 0073 open question 3 settles: `openTransaction` on every item whose setup leaves a transaction block open (the 24 subscription items and the items of other sections the native check lists, Decision 12.6 as amended), and the PostgreSQL native check of the field in `src/postgresql-native.ts`. As open question 2 settles: setups for the two refreshing `ALTER SUBSCRIPTION` forms.
      Done: the native check covers the whole catalog, `skipNative` setups run alone, the two refreshing forms have setups.
- [x] Driver: refuses before running the forms of Decision 12.5, naming the statement; the other subscription and publication forms join the allowlist.
      Done (PGC-08-6, PGC-08-7): allowlist extended; `script.ts` refuses the five forms from the parsed statement (one driver test each); inspect, fingerprint and `extract` read both. See `libs/postgresql-driver/DEVELOPMENT.md`.
- [x] `diff` and `generate`: publications after their tables; subscriptions with `connect = false` and the `SubscriptionNotConnected` warning (Decision 12.4). Migration fixtures applied natively, rolled back or with `slot_name = NONE`.
      Done (PGC-08-6, PGC-08-7): subscriptions come last; fixtures `publications-*` and `subscriptions-create | alter` run natively up and down. Review fix (PGC-08-9): a new enabled subscription is enabled in the up, which replays to the model. See `libs/postgresql/DEVELOPMENT.md`, "Publications" and "Subscriptions".

**Acceptance:** the coverage report shows `PUBLICATION` and `SUBSCRIPTION` covered, and modelled except their `OWNER TO` forms (roles). A driver test per refused form; a native test of the replica identity refusal.
**Depends on:** PGC-02
**Design:** ADR 0073 Decisions 11 and 12; ADR 0053 Decisions 2 and 5.2; ADR 0055 Decision 2.2.

### PGC-09 — Security labels, comments and extension members of every new kind

**Status (2026-12-21): done.** Report: SECURITY LABEL 100.0% parsed, 84.0% modelled (the rest are the shared-object forms and one setup-blocked probe); COMMENT ON 100.0% / 91.5%; EXTENSION 100.0% / 100.0%; PostgreSQL total 83.6% parsed, 80.7% modelled. Planner decisions: a label's target resolves as a comment target, and labels on objects of declared extensions are accepted (Decision 13.5); labels are written after the comments and again after a recreate, a removed label of a kept object is `IS NULL`, and the other dialects refuse them with `UnsupportedSecurityLabel` (Decisions 2.5, 13.6).

- [x] Core: the `securityLabels` list; `diff` compares it. Done (PGC-09-2): `securityLabels` paired by target and provider, `SetSecurityLabel`, `domain`/`type` comment targets; SQLite, MySQL, MariaDB and DuckDB refuse them, PostgreSQL generates it (PGC-09-7).
- [x] `SECURITY LABEL [FOR provider] ON` every kind PostgreSQL labels, `IS 'label' | NULL`, aggregate signatures; recorded per object and provider, not checked; labels on roles, databases, tablespaces and large objects parse and wait for the roles roadmap (ADR 0073 Decision 13). As ADR 0073 open question 2 settles, each item gets a setup that the native check runs alone. Done (PGC-09-4, PGC-09-7): parsed, replayed, written back, generated and read by the driver ([Security labels](../../libs/postgresql/DEVELOPMENT.md#security-labels)).
- [x] `COMMENT ON` the 18 kinds of ADR 0061 Decision 15.2; phase 12c and the driver's `commentKinds` follow (ADR 0073 Decision 2.7). Done (PGC-09-3): replay, write-back, phase 12c, driver allowlist and `inspect`, `comments-catalog-objects` native fixture; only `DATABASE`, `LARGE OBJECT`, `ROLE` and `TABLESPACE` stay `NotModelledYet`.
- [x] `ALTER EXTENSION … ADD | DROP` of the 16 kinds of this roadmap, with ADR 0061 Decision 13.3's rules. Done (PGC-09-5); generate in PGC-09-6. Replay, `DROP EXTENSION`, `SET SCHEMA` and write-back, checked natively ([Extension members of the catalog kinds](../../libs/postgresql/DEVELOPMENT.md#extension-members-of-the-catalog-kinds-pgc-09-5)).
- [x] `diff` and `generate`: labels after the object and its comment. Migration fixtures checked by reparsing for labels (Decision 13.3) and applied natively for comments and members. Done (PGC-09-6, PGC-09-7): members generated and fixtures applied natively; label fixtures in `fixtures/migrations-reparse-only/`. Review fix (PGC-09-8): labels are paired across the renames of `changes` and of the reviewer, so a renamed object keeps its label. Review fix (PGC-09-9): `decodeDatabaseSchema` checks each label's `CommentTarget` per kind, so a model with labels loads ([libs/core/DEVELOPMENT.md](../../libs/core/DEVELOPMENT.md#security-labels)).

**Acceptance:** the coverage report shows `SECURITY LABEL` covered, and modelled except its four shared-object forms (roles); the 18 `COMMENT ON` forms and 32 `EXTENSION` member forms of ADR 0061 Decision 15.2 modelled.
**Depends on:** PGC-04, PGC-05, PGC-07, PGC-08
**Design:** ADR 0073 Decisions 2.7 and 13; ADR 0061 Decisions 13 and 14.

### PGC-10 — Rejection probes, 100%, documentation and release

**Status (2026-12-21): done.** Report: 83.6% parsed, 80.7% modelled, 1100 of 1100 rejection probes refused; bench ratios 1.04 / 1.00 / 1.01 (parse / analyze / toDatabaseSchema) against 1.25. Planner decision: `CREATE OPERATOR` with `LEFTARG` only is refused by replay (42P13, `IncompatibleChange`), not by the parser, so it is not a rejection probe (ADR 0073 Settled questions); the rejection probes are PostgreSQL's 42601 refusals.
Review fix (PGC-10-8): catalog rechecked with `--native` on PostgreSQL 18.7; `native.json` digest and report header current.
Review fix (PGC-10-9): the changeset and driver README say that database-wide catalog objects are always compared, with the superuser need and the remedy (documentation only).

- [x] PostgreSQL rejection probes for these sections where a rule is easy to get too loose: `CREATE CAST` without a method, `WITH FUNCTION` and `WITHOUT FUNCTION` together, `CREATE SUBSCRIPTION … WITH (connect = false, enabled = true)`, `slot_name = NONE` with `create_slot = true`, a row filter on `TABLES IN SCHEMA`, `CREATE FOREIGN TABLE` without `SERVER`, `PARTITION BY` on a foreign table, `SECURITY LABEL` without `IS`, option clauses in the wrong place, reserved words as names, forms the grammar diagrams suggest that PostgreSQL refuses. Checked with `--native`, in `objects.ts`.
      PGC-10-2 (165, operator to text search sections) and PGC-10-3 (302, foreign data wrapper to security label sections): all 42601 on PostgreSQL 18.7, no parser change; repeated `PARSER`, `START` or `LEXIZE` parameters are engine-accepted, so not probes.
- [x] The sections of this roadmap read 100% parsed and 100% modelled, except the probes listed in Goal and scope; no rejection probe is accepted.
      PGC-10-2/PGC-10-3: all 14 sections read 100.0% parsed; unmodelled probes are only the listed exceptions, 0 defects.
- [x] `pnpm bench:dialects` is within the PGC-01 budget; `pnpm coverage:syntax` within its 3 s budget.
      PGC-10-7: within budget ([libs/postgresql/DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md), "Budget check at PGC-10"); coverage median 2.94 s ([apps/syntax-coverage/DEVELOPMENT.md](../../apps/syntax-coverage/DEVELOPMENT.md), "Time budget").
- [x] Migrations accept every form the dialect parses before `COMMIT`; the driver allowlist no longer refuses them, except the subscription forms of ADR 0073 Decision 12.5 (ADR 0046 Decision 2.1). `IMPORT FOREIGN SCHEMA` is refused by replay.
      PGC-10-4: `SECURITY LABEL ON PROCEDURAL LANGUAGE` now accepted; `tests/script.test.ts` covers one statement per form family and the refusals.
- [x] `libs/postgresql/README.md` covers every kind of this roadmap, its effects on typing and data statements, and the known limits of ADR 0073 Decision 16 (options, providers, remote data, secrets in options); `libs/postgresql/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README is current.
      PGC-10-5: README "Catalog objects" subsections and Decision 16 known-limits list; root README reads 83.6% / 80.7%.
- [x] Changesets for each changed package; `.changeset/postgresql-catalog-objects-with-postgresql.md` is `major`, with a `Breaking:` line per concern (AST, core lists and `CommentTarget`, checked languages and table access methods, typing with declared operators and casts, statement classes of subscriptions and security labels, driver refusals, publication refusals of `UPDATE`, `DELETE` and `INSERT … ON CONFLICT DO UPDATE`).
      PGC-10-6: also `-core.md`, `-postgresql-driver.md` and `-core-refusals-{sqlite,mysql,duckdb}.md`; mariadb and the private packages have none.

**Acceptance:** `pnpm verify` passes; the sections of this roadmap read 100% parsed and 100% modelled in the PostgreSQL report, with the listed exceptions; the report reads about 83.6% parsed and 80.7% modelled.
**Depends on:** PGC-02, PGC-03, PGC-04, PGC-05, PGC-06, PGC-07, PGC-08, PGC-09
**Design:** ADR 0053, ADR 0055, ADR 0073.

### PGC-11 — Database-wide objects managed by declaration; external declarations for them

**Decided by the user (2026-12-21), after the roadmap review.** PGC-08 and PGC-10 made every database-wide catalog object (publications, subscriptions, foreign data wrappers, servers, user mappings, languages, access methods, casts, transforms) that no extension owns and that is not built in always compared and reported as drift, with no external declaration. That is not viable: a Supabase database holds the publication `supabase_realtime`, which the platform owns, so `apply` fails on every Supabase project, and the remedy (drop it, or declare it and adopt) breaks the platform or is refused once the database has history. This milestone replaces that rule before the roadmap is released. It amends ADR 0073 (and ADR 0024's managed scope, for these kinds).

**Status (2026-12-21): in progress.** Planner decision (PGC-11-1): the external kinds are `PUBLICATION`, `FOREIGN DATA WRAPPER` and `SERVER`, declared by name. Members of managed tables in an external publication are the core list `publicationMembers`. The driver's scope holds the database-wide objects the model holds; `extract` is unchanged (ADR 0073 Decision 17).

The rule, decided:

1. **Managed by declaration.** A database-wide object of these kinds is managed only when the model holds it, that is, when the schema files (or the migrations) create it. `inspect`, drift, the apply-time checks, `adopt` and the catalog fingerprint ignore the ones the model does not hold, as they ignore schemas UncutSQL does not manage (ADR 0024). One the model holds is compared exactly, and missing or changed is drift as today. Creating one that already exists fails as PostgreSQL fails (loud, never silent).
2. **External declarations.** `DECLARE EXTERNAL` gains the database-wide kinds that schema files reference or alter, so a schema can name an object another tool owns without managing it: at least `PUBLICATION` (for `ALTER PUBLICATION supabase_realtime ADD TABLE messages`), `SERVER` and `FOREIGN DATA WRAPPER` (foreign tables, user mappings), and the others where a reference exists. The planner settles the exact list and syntax in ADR 0073, following ADR 0024 Decision 2 and ADR 0038 (externals at up and down).
3. **Membership of managed tables in an external publication** is managed: `ALTER PUBLICATION <external> ADD | DROP | SET TABLE` of managed tables is replayed, diffed and generated (`ALTER PUBLICATION … ADD | DROP TABLE`), and drift compares only the managed members. The external publication's own options, owner and other members are never compared or written. The apply-time check verifies that the external exists, as for other externals.
4. Reading a subscription's `subconninfo` needs a superuser only when the model holds a subscription.

- [x] Decision task: amend ADR 0073 (and reference ADR 0024) with rules 1 to 4; settle the external kinds, their syntax and what each references; record the review history (PGC-10-9 rule replaced).
- [x] Core and dialect: external declarations of the chosen kinds (parse, replay, the model's externals, refusals for the other dialects if core changes); references and `ALTER PUBLICATION` membership on an external publication.
  - PGC-11-2 done: core externals (publications, wrappers, servers), `publicationMembers` with diff, procedures and renames, `changedExternals`, refusals in the other dialects; PostgreSQL refused members and member procedures with `EncodeError` until PGC-11-4 and 11-5.
  - PGC-11-3 done: `DECLARE EXTERNAL PUBLICATION | FOREIGN DATA WRAPPER | SERVER` parsed, replayed (duplicates, references, refused targets, uses, seeded) and written back; native fixture `valid-external/external-foreign-data` not run in the sandbox (`libs/postgresql/DEVELOPMENT.md`).
  - PGC-11-4 done: `ALTER PUBLICATION … ADD | DROP | SET TABLE` of an external publication replayed into `publicationMembers` (dependencies, replica identity checks, uses, write-back; native check in `tests/native/publications.ts`); the member procedures remain for PGC-11-5.
- [x] Driver: `inspect`, fingerprint, drift, apply-time checks and `adopt` scoped to the database-wide objects the model holds; managed members of external publications compared; the apply-time existence check of the new externals.
  - PGC-11-6 done: the scope holds the database-wide objects of the model (`src/scope.ts`; `inspect`, fingerprint, `inspectRefusals`, `subconninfo` and its privilege check filtered by it; `extract` reads every object); native tests in `libs/postgresql-driver/tests/database-wide-scope.native.test.ts`. Members of external publications and the existence check remain.
  - PGC-11-7 done: existence checks and adopt stand-ins for external publications, wrappers and servers, and the managed members of external publications read, fingerprinted and described (`publicationMembers`); native tests in `libs/postgresql-driver/tests/external-publications.native.test.ts` (`libs/postgresql-driver/DEVELOPMENT.md`).
- [x] `diff` and `generate`: membership changes on external publications; externals never created or dropped.
  - PGC-11-5 done: members written as `ALTER PUBLICATION … ADD | DROP TABLE` in the managed phases, none for dropped tables or renames, re-added after a recreate; native pair fixtures `publication-members-*` (`libs/postgresql/DEVELOPMENT.md`).
- [x] Tests: a native fixture where a publication `supabase_realtime` exists before the first migration (created outside UncutSQL): `apply` succeeds and ignores it; with `DECLARE EXTERNAL PUBLICATION supabase_realtime` and `ALTER PUBLICATION supabase_realtime ADD TABLE messages`, `apply` adds the table, `down` removes it, and drift sees a member removed by hand. A native test that an unmanaged server, wrapper and cast are ignored too.
- [ ] Docs and changesets: replace the PGC-10-9 text (README "Managed schemas only", the adopt section, the `Breaking:` paragraph of `.changeset/postgresql-catalog-objects-postgresql-driver.md`) with the new rule; README sections for the external kinds; `libs/postgresql/DEVELOPMENT.md` and `libs/postgresql-driver/DEVELOPMENT.md` match.

**Acceptance:** `pnpm verify` passes; the Supabase fixture applies up and down natively; no database-wide object outside the model is compared, reported or fingerprinted; the coverage report is unchanged or better.
**Depends on:** PGC-10
**Design:** ADR 0073 (amended here), ADR 0024, ADR 0038.

## Later, out of scope

- Allow `DROP SUBSCRIPTION` in the driver when the same migration first runs `ALTER SUBSCRIPTION … DISABLE` and `SET (slot_name = NONE)` on it (a static check on the migration, proved by replay, no database introspection at apply). Warn that the slot stays on the publisher, where an orphaned slot retains WAL until it is dropped there. Native tests. Today every `DROP SUBSCRIPTION` is refused (ADR 0073).
- Roles and privileges roadmap: roles, databases, tablespaces (checks of the tablespace names ADR 0056 records as written, and a database whose default tablespace is not `pg_default`), `GRANT` and `REVOKE` (on wrappers, servers, languages and the other kinds of this roadmap too), default privileges, `OWNED`, `ALTER SYSTEM`, large objects; checks of owners and of the role names in user mappings; the privileges superuser-only forms need; unblocks the 19 forms and 46 probes listed in Goal and scope.
- Operational statements roadmap: `COPY`, cursors, prepared statements, transactions, session settings (`search_path`, `default_text_search_config`, `SET ROLE`), maintenance, `LOCK`, `DO` and `CALL` beyond `OpaqueStatement`; a path for the subscription forms the driver refuses (`CREATE SUBSCRIPTION` with a slot, `REFRESH PUBLICATION`, `DROP SUBSCRIPTION`).
- Wrapper and dictionary options checked against their validators and files; security labels checked against a provider; rows a subscription applies in the data-flow model.
- Experimental dialects.
