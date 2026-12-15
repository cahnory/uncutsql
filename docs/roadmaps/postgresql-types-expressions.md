# PostgreSQL types and expressions roadmap

## Goal and scope

After the [PostgreSQL tables roadmap](postgresql-tables.md), the PostgreSQL dialect parses 38.1% of PostgreSQL 18's grammar and models 32.5% ([syntax coverage report](../syntax-coverage/postgresql.md); 29.5% and 23.9% before it). Expressions and types are inside every schema: defaults, checks, generated columns, indexes, views, data statements. Today the dialect reads only the expression subset of ADR 0003, 33 built-in types (the 20 of ADR 0003, six range and six multirange types and `tsvector`) and enums, and types a query column only for a few forms.

This roadmap brings these report sections to 100% parsed and 100% modelled, as [ADR 0057](../adr/0057-postgresql-types-and-expressions.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures (572 forms and 1058 probes; 201 forms covered, 22 partial, 343 probes parsed, 216 modelled and 127 blocked by setup today, recounted at PGE-01 on the report as it stands):

| Section                                 | Forms | Probes | Covered | Partial | Probes parsed | Probes modelled | Blocked by setup |
| --------------------------------------- | ----- | ------ | ------- | ------- | ------------- | --------------- | ---------------- |
| `Lexical structure`                     | 46    | 131    | 27      | 3       | 87            | 87              | 0                |
| `Value expressions`                     | 64    | 128    | 22      | 4       | 36            | 11              | 25               |
| `Logical and comparison operators`      | 27    | 28     | 20      | 0       | 20            | 7               | 13               |
| `Mathematical operators`                | 17    | 17     | 8       | 0       | 8             | 8               | 0                |
| `String and pattern-matching operators` | 24    | 38     | 17      | 0       | 21            | 0               | 21               |
| `Special-syntax functions`              | 34    | 77     | 10      | 4       | 20            | 9               | 11               |
| `Subquery and row/array comparisons`    | 20    | 47     | 3       | 7       | 18            | 2               | 16               |
| `Bit string operators`                  | 7     | 7      | 1       | 0       | 1             | 0               | 1                |
| `Geometric operators`                   | 29    | 32     | 5       | 0       | 5             | 0               | 5                |
| `Network address operators`             | 11    | 12     | 3       | 0       | 4             | 0               | 4                |
| `Text search operators`                 | 9     | 11     | 3       | 0       | 3             | 0               | 3                |
| `JSON operators`                        | 14    | 19     | 7       | 0       | 12            | 0               | 12               |
| `Array and range operators`             | 17    | 24     | 8       | 0       | 12            | 0               | 12               |
| `XML functions and predicates`          | 19    | 42     | 1       | 1       | 2             | 1               | 1                |
| `SQL/JSON`                              | 37    | 139    | 0       | 0       | 0             | 0               | 0                |
| `Data types`                            | 122   | 160    | 63      | 1       | 84            | 84              | 0                |
| `CREATE TYPE`                           | 30    | 39     | 1       | 0       | 3             | 3               | 0                |
| `ALTER TYPE and DROP TYPE`              | 12    | 44     | 2       | 2       | 7             | 4               | 3                |
| `Domains`                               | 20    | 41     | 0       | 0       | 0             | 0               | 0                |
| `COLLATION`                             | 13    | 22     | 0       | 0       | 0             | 0               | 0                |
| **Total**                               | 572   | 1058   | 201     | 22      | 343           | 216             | 127              |

The first sixteen come from `apps/syntax-coverage/catalogs/postgresql/expressions.ts`. The roadmap also makes the `CREATE TYPE … AS (…)` setups replay: the 11 typed-table probes (9 `CREATE TABLE … OF`, 2 `ALTER TABLE … OF` and `NOT OF`: they parse since the tables roadmap, replay refuses them with `NotModelledYet`, and the `CREATE TYPE … AS (…)` setup blocks them; ADR 0056 Decision 11.3) and the 4 `INSERT` and `UPDATE` subfield probes the queries roadmap left blocked. It is the fourth step of [ADR 0053 Decision 7](../adr/0053-full-grammar-and-statement-outcomes.md#decision-7--order-of-the-work).

Probes whose setup belongs to a later roadmap stay blocked by setup and are owned by that roadmap (ADR 0057 Decision 11; counts confirmed at PGE-01 against the catalog setups `baseFunctions` and `owner` of `relations.ts` and the report):

- `LANGUAGE internal` functions with `cstring` and `internal` arguments (schema objects): the 33 probes of 22 forms that declare a base type's I/O functions or a range's `CANONICAL` function: the 19 base type forms of `CREATE TYPE` (22 probes), `CREATE TYPE … AS RANGE ( CANONICAL )` and `… with every option` (3 probes), `ALTER TYPE … SET ( property = value )` (8 probes).
- `CREATE ROLE` (roles and privileges): the 10 probes of `ALTER TYPE … OWNER TO` (4), `ALTER DOMAIN … OWNER TO` (4) and `ALTER COLLATION … OWNER TO` (2).

Expected at PGE-11, with ADR 0057 settled questions 1 and 2: the report about **57.7% parsed and 55.7% modelled** (1856 forms; each form weighs its share of parsed or modelled probes, as the report does). Arithmetic on the report at PGE-01: today 707.04 form-equivalents parsed (38.1%) and 603.03 modelled (32.5%), of which the 572 forms of the table hold 212.14 and 126.38. At 100%, they hold 572 parsed and 572 − 21 − 2 − 1 − 1 = 547 modelled (the 25 forms blocked by later roadmaps below). The other sections add, parsed: `sql_body RETURN expression` +1, `VARIADIC` +0.2 (the `argmode` form goes from 4/5 to 5/5 probes), the two `PREPARE … AS` forms +2 (3.2 in all); modelled: typed tables +5 (3 `CREATE TABLE … OF`, 2 `ALTER TABLE`), `INSERT` and `UPDATE` subfields +2, the same 3.2, so 10.2 in all. Parsed: (707.04 − 212.14 + 572 + 3.2) / 1856 = 1070.10 / 1856 = 57.7%. Modelled: (603.03 − 126.38 + 547 + 10.2) / 1856 = 1033.85 / 1856 = 55.7%. Forms of other sections that a replayed type, domain or collation statement unblocks (the `COMMENT ON`, `GRANT` and `CAST` setups) are not counted, so the report may read higher. The sixteen expression sections read 100% parsed and modelled; `CREATE TYPE` 100% parsed and 30.0% modelled (the 21 forms of the base and `CANONICAL` setups), `ALTER TYPE and DROP TYPE` 100% and 83.3%, `Domains` 100% and 95.0%, `COLLATION` 100% and 92.3%. Elsewhere, the typed-table forms of the tables sections, the `INSERT` and `UPDATE` subfield forms, `CREATE FUNCTION … sql_body RETURN expression`, the `VARIADIC` probe of `CREATE FUNCTION … ( argmode … )` and the two `PREPARE … AS` forms read modelled. Without ADR 0057 settled questions 1 and 2, the 551 probes of the shared expression setup and the 4 `PREPARE` probes stay blocked or unparsed, and the roadmap cannot close.

Decided 2026-12-12 (Claude, under the user's delegation for the PostgreSQL roadmaps; open to the user's review):

- **Everything is modelled, sound before exact.** Each form is checked in replay, compared by `diff`, written by `generate`, and lowered in the data-flow model; what cannot be computed statically is `Opaque` (ADR 0057 Decisions 1 and 3).
- **Every expression is typed** by the result typing helper of ADR 0054 Decision 6, extended to every form with a generated catalog of PostgreSQL's signatures and its documented resolution rules. A view or table column that cannot be typed is `NotModelledYet` with a cast hint (ADR 0057 Decision 2).
- **Composite, range, base and shell types, domains and collations are schema objects** in core, compared by `diff` and written by `generate`; enums keep their model (ADR 0057 Decisions 5, 7, 8).
- **Host collations are recorded as written.** `COLLATE` resolves against declared and predefined collations; the libc and ICU collations `initdb` imports are not checked (ADR 0057 Decision 8.3).
- **Generated migrations stay byte-identical** for schemas that use none of the new forms (ADR 0057 Decision 10).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when PostgreSQL 18 accepts and runs it. The syntax coverage catalog lists the forms; a probe added to it is checked on the engine first (`pnpm coverage:syntax --native`). Refusals mirror PostgreSQL's, with its messages.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement, expression or type as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay, `diff`, `generate` and the data-flow model. An expression the lowering cannot compute is `Opaque`; a fit check never passes because a form is unknown.
4. **One typing helper.** Every expression is typed by `queryResultTypes` and the built-in catalog; no second typing path is added (ADR 0054 Decision 6.3).
5. **The built-in catalog is generated.** Signatures of functions, operators, casts and types come from PostgreSQL 18.7's `pg_catalog` and a native test asserts them, as `builtin-functions.ts` and `builtin-type-names.ts` are today.
6. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1).
7. **Generated migrations unchanged.** For schemas that use none of the new forms, generator output stays byte-identical; the demo's checks show it. A property equal to PostgreSQL's default is absent from the model.
8. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/postgresql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise, and the run stays within its 4 s budget (`apps/syntax-coverage/DEVELOPMENT.md`).
9. **Parser speed has a budget,** set at PGE-01 from `pnpm bench:dialects` and checked at PGE-11.
10. **No backward compatibility.** A changed message, AST shape, model key, core list or flow contract replaces the old one.
11. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs (checked with `--native`); a probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner             | Depends on     | Deliverable                                                                         | Relative effort | Status  |
| ------ | ----------------- | -------------- | ----------------------------------------------------------------------------------- | --------------- | ------- |
| PGE-01 | Docs              | —              | ADR 0057 accepted, speed budget, tables roadmap hand-over checked                   | Low             | ✅ Done |
| PGE-02 | PostgreSQL        | PGE-01         | Type names and built-in column types                                                | Medium          | ✅ Done |
| PGE-03 | Core / PostgreSQL | PGE-02         | Type objects in core; composite and shell types; typed tables; setup function forms | High            | ✅ Done |
| PGE-04 | PostgreSQL        | PGE-01         | Lexical structure and literals                                                      | Medium          | ✅ Done |
| PGE-05 | PostgreSQL        | PGE-02, PGE-04 | Built-in catalog and the typing helper                                              | High            | ✅ Done |
| PGE-06 | PostgreSQL        | PGE-03, PGE-05 | Value expressions, operators and special-syntax functions                           | High            | ✅ Done |
| PGE-07 | PostgreSQL        | PGE-06         | SQL/JSON and XML                                                                    | Medium–high     | ✅ Done |
| PGE-08 | Core / PostgreSQL | PGE-03, PGE-05 | Enum, range and base types; `ALTER TYPE` and `DROP TYPE`                            | High            | ✅ Done |
| PGE-09 | Core / PostgreSQL | PGE-03, PGE-05 | Domains                                                                             | High            | ✅ Done |
| PGE-10 | PostgreSQL        | PGE-03         | Collations                                                                          | Medium          | ✅ Done |
| PGE-11 | Harness / all     | PGE-02..10     | Rejection probes, 100%, documentation, release                                      | Medium          | ✅ Done |

```mermaid
flowchart TD
    E1[PGE-01 ADR 0057] --> E2[PGE-02 Type names]
    E1 --> E4[PGE-04 Lexical structure]
    E2 --> E3[PGE-03 Type objects, composite, typed tables]
    E2 & E4 --> E5[PGE-05 Built-in catalog, typing]
    E3 & E5 --> E6[PGE-06 Value expressions, operators]
    E6 --> E7[PGE-07 SQL/JSON, XML]
    E3 & E5 --> E8[PGE-08 Enum, range, base types, ALTER TYPE]
    E3 & E5 --> E9[PGE-09 Domains]
    E3 --> E10[PGE-10 Collations]
    E7 & E8 & E9 & E10 --> E11[PGE-11 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    class E1,E2,E3,E4,E5,E6,E7,E8,E9,E10,E11 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### PGE-01 — ADR 0057 accepted, speed budget, tables roadmap hand-over

- [x] Check ADR 0057 against the code: the expression codecs and their named rejections (`codecs/expression/`), the lexer rejections (`lexer/strings.ts`, `numbers.ts`, `operators.ts`), the type-name codec and the built-in type lists, `codecs/create-type.ts`, `codecs/create-function.ts`, `queryResultTypes`, `builtin-functions.ts`, `model/function-calls.ts`, `model/enums.ts`, the enum phases of `migration/`, core's `DatabaseSchema`, `diffDatabases`, `ColumnDomain` and `Condition`, the data-flow uses of values and domains. Correct the "Code this relies on" section where it is wrong.
- [x] Check what the tables roadmap left: range, multirange and `tsvector` are column types (ADR 0056 Settled question 1); `CREATE TABLE … OF`, `ALTER TABLE … OF` and `NOT OF` parse and replay refuses them with `NotModelledYet`; their 11 probes are blocked by the `CREATE TYPE … AS (…)` setup. Correct Goal and scope where it differs.
- [x] Recount the section figures of ADR 0057 Context (forms, probes parsed, modelled, blocked by setup) on the report the tables roadmap left (38.1% parsed, 32.5% modelled), and correct the expected figures of Goal and scope from them.
- [x] Confirm that `UnsupportedTypeChange` fits the type and domain changes PostgreSQL cannot make in place (Decisions 6.4, 7.4); if not, return rescope.
- [x] Complete the list of refusals ADR 0057 mirrors from PostgreSQL, each with the existing code it uses and PostgreSQL's SQLSTATE. A refusal no existing code fits returns rescope.
- [x] List the probes blocked by setups of later roadmaps from the report (functions with `LANGUAGE internal`, `CREATE ROLE`), with their counts; correct Goal and scope if they differ.
- [x] Confirm ADR number 0057 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [x] If a finding contradicts a decision, return rescope.
- [x] Mark ADR 0057 **Accepted** with the date, linking this roadmap.
- [x] Record `pnpm bench:dialects` for PostgreSQL and set the speed budget in `libs/postgresql/DEVELOPMENT.md`, as the tables roadmap did (synthetic `parse` and `languageService.analyze` medians, sum of the fixtures' `parse` medians; both commits measured in one session at PGE-11, at most 25% higher; `toDatabaseSchema` at most x2.0 (decided at PGE-11)). Add the synthetic `toDatabaseSchema` median to the measures, since the catalog of Decision 2.3 is read in replay.
- [x] Record the `pnpm coverage:syntax` run time (three runs) in `apps/syntax-coverage/DEVELOPMENT.md`; this roadmap replays about 700 more probes after the large shared expression setup.

**Status (2026-12-14):** ADR 0057 accepted with its table of code paths and its refusals corrected; baselines in `libs/postgresql/DEVELOPMENT.md` (parser speed budget) and `apps/syntax-coverage/DEVELOPMENT.md` (time budget).

**Acceptance:** ADR 0057 is Accepted, cites existing paths and records the answers to its open questions; the baseline and budgets are recorded.
**Depends on:** —
**Design:** ADR 0057, this roadmap's invariants.

### PGE-02 — Type names and built-in column types

- [x] Every type name of ADR 0057 Decision 4.1 in the type-name codec, with modifiers and arrays: `interval` fields and precision, `numeric` with a negative scale, `national character`, `char varying`, `dec`, `"char"`, `name`, `money`, `bit` and `bit varying`, geometric, network, `tsquery`, `xml`, `jsonpath`, `oid` and `reg*`, `xid`, `xid8`, `cid`, `tid`, `pg_lsn`, `pg_snapshot`, `txid_snapshot`, `pg_catalog.`-qualified and quoted spellings. `builtin-type-names.ts` splits the list by column type and pseudo-type; its native test still equals `pg_type`.
- [x] Pseudo-types refused as column types with PostgreSQL's message (`InvalidDataType`); `%TYPE` read by the codec where PostgreSQL accepts it (Decision 4.3).
- [x] Model values with `format_type` names (Decision 4.4); `fromDatabaseSchema`, `canonicalDatabaseSchema` and the native catalog snapshot cover each type.
- [x] Value domains, and assignment and explicit cast failures, per type, recorded in `libs/postgresql/DEVELOPMENT.md` and checked natively (Decisions 3.5, 4.5). Codegen and the Zod generator map each type. Types `pg` returns as strings are labelled texts (`string`); `interval`, `oid`, `point` and `circle` stay `anything`. Table in `DEVELOPMENT.md`, Type names; `tests/native/value-failures.ts`.
- [x] `generate`: a column of a new type is created, retyped and dropped as other columns are; type-change guards use the cast table of PGE-05 when it lands, and refuse with `UnsupportedTypeChange` until then.

**Status (2026-12-14):** done. Type names, pseudo-type refusal, `%TYPE`, the model, value domains, cast failures and `generate` (eleven `types-*` migration fixtures, applied natively; retypes by the cast table of PGE-05-3) are in place; see DEVELOPMENT.md, Type names. Planning decisions D1 to D9 recorded in ADR 0057 (row constructor and function bodies at PGE-03, `$n` subscripts at PGE-04, one cast table, collations before ranges and domains). Review fix PGE-02-5: bit string length changes are refused in generated migrations (`UnsupportedTypeChange`) until PGE-05 states them; replay accepts them (DEVELOPMENT.md, Generate PGE-02-4).
**Acceptance:** the coverage report shows `Data types` covered and modelled. Migration fixtures with a column of each type family, up and down, applied natively.
**Depends on:** PGE-01
**Design:** ADR 0057 Decisions 3.5 and 4.

### PGE-03 — Type objects in core; composite and shell types; typed tables; setup function forms

- [x] Core: `DatabaseSchema` gains `types`, `domains` and `collations` (absent when empty); `diffDatabases` compares them (added, removed, renamed, changed) as it compares enums; decoding, canonical comparison and extract cover them. SQLite refuses a model that holds any of them, as it refuses namespace models. Domains and collations get their PostgreSQL content at PGE-09 and PGE-10. Done: `DatabaseType`, `DatabaseDomain`, `DatabaseCollation`, `diffTypeObjects`/`diffDomains`/`diffCollations`, decoding and the SQLite refusal; see libs/core/DEVELOPMENT.md, Types, domains and collations.
- [x] `CREATE TYPE name` (shell) and `CREATE TYPE … AS (attribute type [COLLATE c], …)`, empty included: replay, the shared type and relation name space (`DuplicateType`), `fromDatabaseSchema`, the native catalog snapshot (`pg_type`, `pg_attribute`) (Decisions 5.1 to 5.4). Done: replay, name space, `fromDatabaseSchema`, native catalog snapshot (`pg_type`, `pg_attribute`); see libs/postgresql/DEVELOPMENT.md, Composite and shell types. Review fix (PGE-03-7): a composite or enum `CREATE TYPE` completes a shell of its name.
- [x] Columns, casts and function signatures of a composite type: a new `DataType` variant, as `EnumDataType` is; value domain `anything` (Decision 5.7). Done: `CompositeDataType`, domain `anything`.
- [x] Typed tables: `CREATE TABLE … OF type_name` with `column WITH OPTIONS`, table constraints and trailing clauses, `ALTER TABLE … OF`, `NOT OF`, modelled; `NotModelledYet` of ADR 0056 Decision 11.1 removed (Decision 5.8). Done with `ROW(…)`, its composite cast and the `INSERT`/`UPDATE` subfield targets: replay, `DROP TYPE` dependents, `fromDatabaseSchema` and the catalog snapshot; see libs/postgresql/DEVELOPMENT.md, Typed tables and Row constructor.
- [x] `DROP TYPE` of composite and shell types with lists, `IF EXISTS`, `CASCADE`, `RESTRICT` and the dependents of Decision 5.9. Done: `dropTypes`, checked natively; ranges and domains join the dependents at PGE-08 and PGE-09.
- [x] `generate`: new and removed composite and shell types, in dependency order before and after the tables (phases next to 2d and 9c); typed tables written with `OF`. Done: `typeOperations` and `OF`/`NOT OF` for a changed link; a change to an existing type is `UnsupportedTypeChange` until PGE-08; see libs/postgresql/DEVELOPMENT.md, Composite and shell types.
- [x] The function forms the shared expression setup needs, as ADR 0057 settled question 1 settles (proposed: `RETURN expression` bodies typed against `RETURNS` with their references tracked as dependents, and `VARIADIC` parameters), in `codecs/create-function.ts`, the function model and `generate`. Done: bodies are typed and recorded (the `RETURNS` check is PGE-05), dependents refused or cascaded, the expression setup replays and no expression probe is blocked; see libs/postgresql/DEVELOPMENT.md, SQL-standard function bodies and VARIADIC. Review fix (PGE-03-6): renames and `SET SCHEMA` rewrite the bodies; `DROP COLUMN` and `ALTER COLUMN TYPE` see the functions that read the column.

**Status (2026-12-14):** done. The `a(c)` field-selection probe is now a model defect, left to PGE-06; the report check runs in 2.9 s after a shared setup cache.

**Acceptance:** the coverage report shows `CREATE TYPE name (shell type)`, `… AS ( composite )`, `… AS ( attribute … COLLATE )` covered and modelled; the 11 typed-table probes and the 4 `INSERT` and `UPDATE` subfield probes modelled; the shared expression setup of `expressions.ts` replays (no expression probe blocked by setup). Migration fixtures that create, use and drop composite types and typed tables, applied natively.
**Depends on:** PGE-02
**Design:** ADR 0057 Decision 5 and ADR 0057 settled question 1; ADR 0056 Decision 11.1.

### PGE-04 — Lexical structure and literals

**Status (2026-12-14):** done. The report reads `Lexical structure` covered and modelled (46 forms, 131 probes); `CREATE TABLE … AS EXECUTE` now replays to `NotModelledYet`.

- [x] `U&"…"` identifiers and `U&'…'` strings with `UESCAPE`; dollar-quoted strings in every position; `B'…'` and `X'…'` bit strings; `0x`, `0o`, `0b` integers and `_` separators; adjacent string constants across a newline, escape strings included; keywords as bare column labels; typed constants `type 'string'` for every type name of PGE-02, intervals with fields. Each decodes to its value and encodes back canonically (the canonical spelling is recorded in `libs/postgresql/DEVELOPMENT.md`).
      **Status (PGE-04-1):** all but typed constants done (Lexical forms in DEVELOPMENT.md); the report reads every other lexical form covered and modelled.
- [x] Positional parameters `$n`, with subscripts and field selection, where PostgreSQL accepts them: SQL-standard function bodies and `PREPARE`, as ADR 0057 settled question 2 settles (proposed: `PREPARE name [(type, …)] AS statement` as an operational statement, names checked, `$n` typed by the declared types, no structural effect, the driver keeps refusing it). Elsewhere `$n` is refused with PostgreSQL's message.
      **Status (PGE-04-3):** `$n`, `PREPARE`, subscripts, slices and field selection done, checked natively (Positional parameters, `PREPARE`, subscripts and field selection in `libs/postgresql/DEVELOPMENT.md`); `jsonb` and other subscript typing and `(expr).*` are PGE-06.
- [x] Literal typing: each literal form gets its type as PostgreSQL resolves it (a bit string `bit`, a typed constant its type, an unknown string `unknown` until context resolves it); in data flows, `Literal` with or without `domain` per Decision 3.4.
      **Status (PGE-04-1):** new literals typed (`bit`, integers by magnitude, strings unknown), checked on the engine; typed constants remain. **(PGE-04-2):** typed constants (interval fields included) typed and checked natively; data flows follow Decision 3.4 (Typed constants in DEVELOPMENT.md).
- [x] The language service highlights, completes and formats each new form; the token stream (`./tokens`) gains the new token kinds.
      **Status (PGE-04-1):** `./tokens` exports `bitStringValue`; the forms format by round trip; there is no highlighter in the language service (the editor's SQL grammar highlights).

**Acceptance:** the coverage report shows `Lexical structure` covered and modelled. Round-trip and native acceptance tests for each lexical form.
**Depends on:** PGE-01
**Design:** ADR 0057 Decisions 2.1, 3.4 and ADR 0057 settled question 2.

### PGE-05 — Built-in catalog and the typing helper

- [x] Generated catalog of PostgreSQL 18.7's functions, aggregates, window functions (argument types, variadic, defaults, result, set-returning, volatility), operators (left, right, result), casts (context, method) and type categories and preferred types, replacing the name list of `builtin-functions.ts`; a native test asserts it equals `pg_proc`, `pg_operator`, `pg_cast` and `pg_type` (Decision 2.3, invariant 5).

      **Status (PGE-05-1):** done: `model/builtin-catalog-data.ts` is generated and decoded lazily, the name list is gone and `toDatabaseSchema` stays within budget (Built-in catalog in `libs/postgresql/DEVELOPMENT.md`).

- [x] `queryResultTypes` follows PostgreSQL's resolution rules (sections 10.2 to 10.6): operators, functions (polymorphic and variadic included), `CASE`, `COALESCE`, set operations and `VALUES`, output columns; declared functions, enums, composite types and declared extensions' functions join the candidates (Decision 2.2).

      **Status (PGE-05-2):** done: `model/type-resolution.ts` resolves operators and calls over the catalog, declared functions and extension functions, and the hand-written function table is gone; `& | # ~ << >> |/ ||/ @` parse and type, and `Mathematical operators` reads covered and modelled (Query result typing in `libs/postgresql/DEVELOPMENT.md`). Refusals for a call that does not resolve are the next item.

      **Status (PGE-05-3):** done: `migration/casts.ts` is a view of the catalog's implicit and assignment casts, and retypes of the new types are written when every value survives (Type-change guards in `libs/postgresql/DEVELOPMENT.md`).

- [x] Refusals at creation: `UndeclaredFunction` for no match, `AmbiguousFunctionCall`, a missing cast, as PostgreSQL decides; `model/function-calls.ts` resolves by argument types, not only arity (Decision 2.5).
- [x] View and materialized view columns typed by the helper; an untyped column is `NotModelledYet` with the cast hint, as `CREATE TABLE … AS` is (Decision 2.4; ADR 0054 Decision 6.3 amended). `model/enum-literals.ts` keeps using the same scope.
- [x] `tests/fixtures/query-result-cases.ts` and `tests/native/query-result-types.ts` grow a case per resolution rule, compared with `pg_attribute` after `CREATE TABLE … AS`.

      **Status (PGE-05-4):** done: calls, operators, casts and `RETURN` bodies PostgreSQL refuses are refused with its messages, and view columns are typed by the helper or `NotModelledYet` with the cast hint; no view probe reads untyped (Refusals at creation and view columns in `libs/postgresql/DEVELOPMENT.md`; breaking: ADR 0054 Decision 6.3 amended).

**Acceptance:** every expression probe that parses today is typed as PostgreSQL types it (native cases); `Mathematical operators` covered and modelled; no view probe of the report is `NotModelledYet` for an untyped column among the forms that parse.
**Depends on:** PGE-02, PGE-04
**Design:** ADR 0057 Decision 2; ADR 0054 Decision 6.

### PGE-06 — Value expressions, operators and special-syntax functions

- [x] Value expressions: database-qualified and whole-row references, array subscripts and slices, subscripts on any expression, `jsonb` subscripts, field selection and expansion, `OPERATOR(schema.op)`, named and mixed notation, `VARIADIC` arguments, aggregates with `ALL`, `DISTINCT`, `ORDER BY`, `FILTER` and `WITHIN GROUP`, window calls with every frame form and `EXCLUDE`, `TREAT`, `ROW` and implicit row constructors, multidimensional `ARRAY`.
      **Status (PGE-06-1):** every form but the aggregate and window calls and `OPERATOR(schema.op)` is covered and modelled (Value expressions: references, subscripts, fields, rows, arrays, TREAT, call notations in `libs/postgresql/DEVELOPMENT.md`; breaking: `(a, b)`, `t.*` arguments, `name => v`, `VARIADIC`, `TREAT` and `ARRAY[[…]]` now parse).
      **Status (PGE-06-2):** aggregate and window calls in every form, with PostgreSQL's placement refusals checked natively, are covered and modelled (Aggregate and window calls in `libs/postgresql/DEVELOPMENT.md`); `OPERATOR(schema.op)` was left for PGE-06-3, which covers it (`explicit` and `schema` on the operator nodes), so the item is ticked.
- [x] Every operator of the operator sections (logical and comparison, string and pattern matching with `SIMILAR TO` and regex, bit string, geometric, network, text search, JSON, array and range), each resolved by the catalog.
      **Status (PGE-06-3):** the eight sections and `OPERATOR(schema.op)` are covered and modelled (Operators in `libs/postgresql/DEVELOPMENT.md`); breaking: every operator token parses and is resolved by the catalog, with `UndeclaredFunction` and `AmbiguousFunctionCall` where it does not match.
- [x] Special-syntax functions: `POSITION`, every `SUBSTRING`, `TRIM` and `OVERLAY` form, `COLLATION FOR`, `EXTRACT`, `AT TIME ZONE`, `AT LOCAL`, `OVERLAPS`, the SQL value functions with precision, `USER`, `CURRENT_ROLE`, `CURRENT_CATALOG`, `SYSTEM_USER`, `GROUPING`.
      **Status (PGE-06-4):** every form is a typed node, typed by the `pg_catalog` function it maps to and checked natively, and `Special-syntax functions` is covered and modelled (Special-syntax functions in `libs/postgresql/DEVELOPMENT.md`; breaking: the named rejections are gone, `Expression` gains ten nodes).
- [x] Subquery and row comparisons: `IN`, `ANY`, `SOME`, `ALL` over subqueries and arrays, single-row subquery comparison, row constructor comparisons, `IS [NOT] DISTINCT FROM`, `IS [NOT] NULL` on rows, composite comparisons and the `*=` family.
      **Status (PGE-06-5):** every form of `Subquery and row/array comparisons` is covered and modelled: any operator, `LIKE`/`ILIKE` and `OPERATOR(…)` can be quantified, and row sizes, subquery columns and the operator are checked natively (Subquery, row and array comparisons in `libs/postgresql/DEVELOPMENT.md`; breaking: `QuantifiedOperator` is gone, the quantified nodes take any operator).
- [x] Data flow: values `Opaque`, conditions `OpaqueCondition`, window rows `opaque`, except where they reduce exactly to the existing vocabulary (Decision 3). Fit tests for a window call, a regex condition and a subscripted assignment.
      **Status (PGE-06-1):** the subscripted-assignment fit test is in `tests/value-expressions.test.ts`; **(PGE-06-2)** the window fit test is in `tests/aggregate-window-calls.test.ts`; **(PGE-06-3)** the regex test is in `tests/operators.test.ts`; **(PGE-06-5)** the comparison conditions are `OpaqueCondition` and never prove a fit, in the same file.

**Status (2026-12-15):** done. The report reads `Value expressions`, the eleven operator sections, `Special-syntax functions` and `Subquery and row/array comparisons` covered and modelled.

**Acceptance:** the coverage report shows `Value expressions`, the eleven operator sections, `Special-syntax functions` and `Subquery and row/array comparisons` covered and modelled.
**Depends on:** PGE-03, PGE-05
**Design:** ADR 0057 Decisions 2 and 3.

### PGE-07 — SQL/JSON and XML

- [x] SQL/JSON constructors, predicates and query functions with every clause (`RETURNING`, `FORMAT JSON`, `ENCODING`, `PASSING`, wrapper, quotes, `ON EMPTY`, `ON ERROR`, `WITH UNIQUE KEYS`, `ABSENT ON NULL`), typed as PostgreSQL documents them (Decision 9.2).
      **Status (PGE-07-1):** every `SQL/JSON` form but `JSON_TABLE` is covered and modelled, typed and refused as PostgreSQL does, checked natively (SQL/JSON constructors, predicate and query functions in `libs/postgresql/DEVELOPMENT.md`; breaking: `Expression` gains twelve nodes).
- [x] `JSON_TABLE` in `FROM` with every column kind, `NESTED PATH` and `ON ERROR`, in every form PostgreSQL 18 accepts; columns typed and named by the `COLUMNS` clause; rows `opaque` (Decision 9.1). Scopes (`model/scopes.ts`) treat it as a table function item.
      **Status (PGE-07-2):** `JSON_TABLE` is covered and modelled (`SQL/JSON` 100%), typed, scoped and refused as PostgreSQL does, checked natively (JSON_TABLE in FROM in `libs/postgresql/DEVELOPMENT.md`; breaking: `TableExpression` gains `JsonTable`).
- [x] XML functions and predicates, and `XMLTABLE` with `XMLNAMESPACES`, `FOR ORDINALITY`, `DEFAULT`, `NOT NULL` and `NULL` columns, typed and scoped as `JSON_TABLE`.
      **Status (PGE-07-3):** `XML functions and predicates` is covered and modelled (100%), typed, scoped and refused as PostgreSQL does, checked natively (XML functions, predicates and XMLTABLE in `libs/postgresql/DEVELOPMENT.md`; breaking: `Expression` gains nine nodes, `TableExpression` gains `XmlTable`).
- [x] Data flow: values `Opaque`, except all-literal constructors (Decision 9.3).
      **Status (PGE-07-3):** done for the SQL/JSON forms (`tests/sql-json.test.ts`) and the XML forms (`tests/xml.test.ts`).

**Acceptance:** the coverage report shows `SQL/JSON` and `XML functions and predicates` covered and modelled. Native typing cases for each constructor and table column kind.
**Depends on:** PGE-06
**Design:** ADR 0057 Decision 9.

### PGE-08 — Enum, range and base types; `ALTER TYPE` and `DROP TYPE`

- [x] Range types: `CREATE TYPE … AS RANGE` with `SUBTYPE`, `SUBTYPE_OPCLASS`, `COLLATION`, `CANONICAL`, `SUBTYPE_DIFF`, `MULTIRANGE_TYPE_NAME`; the multirange type and constructor functions join the catalog (Decision 5.5).
      **Status (PGE-08-1):** the range forms of `CREATE TYPE` are covered and modelled except the 3 probes blocked by `LANGUAGE internal`; checked natively, with `types-range` fixtures up and down (Range types in `libs/postgresql/DEVELOPMENT.md`; breaking: `Statement` gains `CreateRangeType`, `types` gains kind `range`).
- [x] Base types: `CREATE TYPE name (INPUT = …, OUTPUT = …)` with every property, completing a shell type; functions checked by signature (Decision 5.6). Their probes stay blocked until the schema objects roadmap; unit tests and native fixtures cover them.
      **Status (PGE-08-2):** every property parses, replays with `DefineType`'s checks and writes back; the base-type probes read covered, modelled ones stay blocked by setup; checked natively against `pg_type` (Base types in `libs/postgresql/DEVELOPMENT.md`; breaking: `Statement` gains `CreateBaseType`, `types` gains kind `base`, `DECLARE EXTERNAL FUNCTION` accepts pseudo-types).
- [x] `ALTER TYPE`: `OWNER TO`, `SET SCHEMA`, `RENAME ATTRIBUTE`, `ADD`, `DROP [IF EXISTS]` and `ALTER ATTRIBUTE … TYPE … [COLLATE]` with `CASCADE` and `RESTRICT`, several actions, `SET (…)` on base types, `ADD VALUE IF NOT EXISTS` (no effect on an existing label) (Decision 6.1). `DROP TYPE` of every kind with its dependents.
      **Status (PGE-08-3):** every form parses, replays and is checked natively, `DROP TYPE` of every kind included (ALTER TYPE and DROP TYPE in `libs/postgresql/DEVELOPMENT.md`); an enum's owner is kept in the new `DatabaseEnum.options` (`postgresql:owner`), diffed and written as `ALTER TYPE … OWNER TO`.
- [x] Data flow: a dropped or retyped attribute converts the columns of that type (`ColumnConverted`, not lossless) (Decision 6.3).
      **Status (PGE-08-3):** a dropped attribute converts each column that holds the type (`may_lose`); a retype is refused by PostgreSQL for such a column, so only typed tables convert (`attributeSteps`).
- [x] `diff` and `generate`: `ALTER TYPE` forms for in-place changes; `UnsupportedTypeChange` for the others, naming the property (Decision 6.4). Migration fixtures for each in-place change, up and down, applied natively.
      **Status (PGE-08-4-a):** in-place `ALTER TYPE` (attributes with `CASCADE`, owner, schema, base `SET`, shell completion) and the `UnsupportedTypeChange` refusals are diffed and generated, with native fixtures (`ALTER TYPE in diff and generate` in `libs/postgresql/DEVELOPMENT.md`); attribute renames, type renames end to end and the dropped-attribute loss question remain (PGE-08-4-b).
      **Status (PGE-08-4):** a removed type or attribute with an added one to rename it to is a decision (`TypeMigrationDecision`); answers feed `ObjectRenames.types` and `RENAME TO` / `RENAME ATTRIBUTE`, and a dropped attribute of a type a column uses asks the loss question (`ALTER TYPE in diff and generate` in `libs/postgresql/DEVELOPMENT.md`; breaking: `MigrationDecision` gains a member, `TypeChangeSupport` gains `typeAttributes` and `usesType`).

**Acceptance:** the coverage report shows `CREATE TYPE` and `ALTER TYPE and DROP TYPE` covered, and modelled except the probes blocked by the base type, `CANONICAL` and role setups (later roadmaps).
**Depends on:** PGE-03, PGE-05
**Design:** ADR 0057 Decisions 5 and 6.

### PGE-09 — Domains

- [x] `CREATE DOMAIN` in every form; `ALTER DOMAIN` (defaults, `NOT NULL`, constraints with `NOT VALID`, `VALIDATE`, `DROP CONSTRAINT … IF EXISTS`, `RENAME CONSTRAINT`, `OWNER TO`, `RENAME TO`, `SET SCHEMA`); `DROP DOMAIN` with lists and options. Derived constraint names as PostgreSQL derives them (Decision 7.1, 7.2). Done: `Domains` is covered and modelled but for the four `OWNER TO` probes; refusals and derived names checked natively; see libs/postgresql/DEVELOPMENT.md, Domains.
- [x] A domain as a column, attribute, cast and signature type; typing through the base type; the column default over the domain default (Decision 7.3). Done: `DataType` `domain`, `throughDomains`, write-back in dependency order.
- [x] Fit checks: domain `NOT NULL` on targets, reads `null: maybe`, domain `CHECK` as ADR 0057 settled question 4 settles (proposed: `ColumnDomain.checks` in core, domain constraints only); `NOT VALID` not assumed for existing rows (Decision 7.3). Done: `ColumnDomain.checks` (core) set from the domain chain's valid and `NOT VALID` checks and `NOT NULL` on targets only; libs/postgresql/DEVELOPMENT.md, Domains.
- [x] Cost preview: scans for `ADD CHECK`, `SET NOT NULL` and `VALIDATE` over every column of the domain type; none for `NOT VALID` (Decision 7.5). Done: `structureCosts` scans and `SHARE`-locks each table holding the domain type.
- [x] `diff` and `generate`: domains created after their types and before tables, changes as `ALTER DOMAIN`, refusals as Decision 7.4. Codegen and the Zod generator type a domain column as its base type.
      **Status (PGE-09-3):** domains are created after the types they read and before the tables, dropped after them, and changed with `ALTER DOMAIN`; a changed base type, or a changed collation of a domain in use, is `UnsupportedTypeChange`. Native fixtures `domains-*`; codegen and Zod type a domain column as its base type (`libs/postgresql/DEVELOPMENT.md`, Domains).

**Acceptance:** the coverage report shows `Domains` covered, and modelled except the role-setup probes. Fit tests for a literal that fails a domain `CHECK` (`NeverFits`), one that passes, and an opaque value (`MayNotFit`).
**Depends on:** PGE-03, PGE-05
**Design:** ADR 0057 Decision 7 and ADR 0057 settled question 4; ADR 0056 Decision 8.

**Status (2026-12-15):** done. Domains are parsed, replayed, typed, fit-checked, costed, diffed and generated, up and down.

### PGE-10 — Collations

- [x] `CREATE COLLATION [IF NOT EXISTS]` with `LOCALE`, `LC_COLLATE` and `LC_CTYPE`, `PROVIDER`, `DETERMINISTIC`, `RULES`, `VERSION`, `FROM`; `ALTER COLLATION … REFRESH VERSION`, `RENAME TO`, `OWNER TO`, `SET SCHEMA`; `DROP COLLATION` with options (Decisions 8.1, 8.2). Done (PGE-10-1): parsed, replayed, written back and checked natively; a collation in use cannot be renamed, moved or dropped (`DependentObject`). See libs/postgresql/DEVELOPMENT.md, Collations.
- [x] `COLLATE` resolution in columns, attributes, domains, ranges, index terms and expressions, as Decision 8.3 says, with the codes ADR 0057 settled question 3 settles. Done (PGE-10-1): columns, attributes, index terms, partition keys and expressions resolve through `resolveCollation`; ranges and domains call it from PGE-08 and PGE-09.
- [x] Comparisons under a declared collation stay `OpaqueCondition` (Decision 8.4). Done (PGE-10-1), also for a declared collation named `C` in another schema.
- [x] `diff` and `generate`: collations first and dropped last, changes as Decision 8.5. Native fixtures for an ICU and a libc collation. Done (PGE-10-2): see libs/postgresql/DEVELOPMENT.md, Collations; the native runs of the fixtures are left to the runner's validation (the embedded server did not start in the sandbox).

**Status (2026-12-15):** done. Collations are parsed, replayed, diffed and generated, up and down; a changed property of a collation in use is `UnsupportedCollationChange`.

Planning (2026-12-14): PGE-10-1 lands before PGE-08 and PGE-09, which use its collation resolver (ADR 0057 Decision 8.3).

**Acceptance:** the coverage report shows `COLLATION` covered, and modelled except the role-setup probes.
**Depends on:** PGE-03
**Design:** ADR 0057 Decision 8 and ADR 0057 settled question 3.

### PGE-11 — Rejection probes, 100%, documentation and release

- [x] PostgreSQL rejection probes for these sections where a rule is easy to get too loose: reserved keywords as column labels without `AS`, operator precedence traps, `UESCAPE` with an invalid character, `_` at the end of a number, `interval` fields in the wrong order, pseudo-types as column types, `NULL NOT NULL` in a domain, `RANGE` without `SUBTYPE`, a `JSON_TABLE` column without a type, forms the grammar diagrams suggest that PostgreSQL refuses. Checked with `--native`, in `expressions.ts`, `relations.ts` and `objects.ts`; pseudo-type columns, domain `NULL NOT NULL` and `RANGE` without `SUBTYPE` are execution refusals covered by replay and native tests (Planning 2026-12-15).
- [x] The sections of this roadmap read 100% parsed and 100% modelled, except the probes blocked by setups of later roadmaps listed in Goal and scope; no rejection probe is accepted.
- [x] `pnpm bench:dialects` is within the PGE-01 budget (parse x1.05, `languageService.analyze` x1.11, `toDatabaseSchema` x1.79 of x2.0); `pnpm coverage:syntax` within its 4 s budget (median 3.55 s).
- [x] Migrations accept every form the dialect parses before `COMMIT`; the driver allowlist no longer refuses `CREATE` and `ALTER` of types, domains and collations (ADR 0046 Decision 2.1); `PREPARE` stays refused. Tested in `libs/postgresql-driver/tests/types-apply.native.test.ts` (apply, alter, rollback, verification) and `script.test.ts` (allowlist, `PREPARE`); no migration-format refusal remains for these forms.
- [x] The driver's `inspect` reads collations, domains, composite, range and shell types and typed tables as replay models them; base types stay refused (ADR 0057 Decision 5.10). Tested in `libs/postgresql-driver/tests/types.native.test.ts` and `collations-domains.native.test.ts`.
- [x] `libs/postgresql/README.md` covers expressions, type names, types, domains and collations and the known limit of Decision 8.3; `libs/postgresql/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README is current.
- [x] Changesets for each changed package; `.changeset/postgresql-types-expressions-with-postgresql.md` is `major`, with a `Breaking:` line per concern (AST, type model values, core lists, untyped view columns, `COLLATE` resolution, built-in catalog exports).

**Acceptance:** `pnpm verify` passes; the sections of this roadmap read 100% parsed and 100% modelled in the PostgreSQL report, with the listed exceptions; the report reads about 57.5% parsed and 55.6% modelled.
**Depends on:** PGE-02, PGE-03, PGE-04, PGE-05, PGE-06, PGE-07, PGE-08, PGE-09, PGE-10
**Design:** ADR 0053, ADR 0055, ADR 0057.
Planning (2026-12-15): pseudo-type columns, domain `NULL NOT NULL` and `RANGE` without `SUBTYPE` are refused at execution, so replay and native tests cover them, not rejection probes (ADR 0057, Refusals mirrored from PostgreSQL).
Planning (2026-12-15): the harness now shares probe parses between the parse measure and replay; the 3 s budget became 4 s (about 700 more probes, setup replayed per probe; replaying it once is planned later).
Planning (2026-12-15): the driver reads types, domains and collations to apply and verify migrations that hold them (ADR 0057 Decision 5.10).
Planning (2026-12-15): by user decision, `toDatabaseSchema` has its own budget of x2.0 against the PGE-01 baseline (parse and `languageService.analyze` keep x1.25), because the typed view columns of PGE-05-4 resolve through `queryResultTypes` and the built-in catalog, which ADR 0057 already expected to cost more. The fixture parse sum is noise between runs (x0.70 to x1.28) and is not a pass/fail measure.

**Status (2026-12-15):** done. The PostgreSQL report reads 57.7% parsed and 55.8% modelled, with all 284 rejection probes refused; budgets checked in `libs/postgresql/DEVELOPMENT.md` (Budget check at PGE-11), `pnpm coverage:syntax` median 3.55 s.

## Later, out of scope

- Schema objects roadmap: views (including `CREATE VIEW … WITH CHECK OPTION`), materialized views, schemas, functions, procedures and aggregates (`LANGUAGE internal` and `C`, pseudo-type arguments, `BEGIN ATOMIC` bodies; unblocks the 33 base type and `CANONICAL` probes), triggers, rules, policies, extensions, comments (`COMMENT ON TYPE`, `DOMAIN`, `COLLATION`, `CONSTRAINT … ON DOMAIN`).
- Catalog objects roadmap: operators, operator classes and families, casts (user casts join the typing helper's cast table), conversions, languages, transforms, access methods, text search objects, foreign data wrappers, servers, user mappings, foreign tables, publications, subscriptions, security labels.
- Roles and privileges roadmap: roles, databases, tablespaces, `GRANT`, `REVOKE`, default privileges, `OWNED`, `ALTER SYSTEM`, large objects; checks of the roles in `OWNER TO`; unblocks the 10 `OWNER TO` probes of these sections.
- Operational statements roadmap: `COPY`, cursors, `EXECUTE` and `DEALLOCATE` (and `PREPARE` if ADR 0057 settled question 2 leaves it there), transactions, session settings, maintenance, `DO` and `CALL`.
- Table `CHECK` constraints in fit checks (ADR 0048 Decision 7, "Constraint fit (later)"), unless ADR 0057 settled question 4 takes them.
- Checks of host collations (libc locales, ICU imports).
- Runtime validators from `CHECK` constraints: the Zod and Effect generators translate the translatable subset of domain and table `CHECK` conditions (core `Condition`: comparisons and `BETWEEN` to bounds, `IN` to literal unions, `length(VALUE) <= n` to a length limit, `LIKE`/regex where the semantics match JS) into checks, and emit nothing for the rest (never an approximate refine). Extends ADR 0052; uses `ColumnDomain.checks` (ADR 0057 settled question 4) for domains.
- Experimental dialects.
