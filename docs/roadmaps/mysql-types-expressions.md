# MySQL types and expressions roadmap

## Goal and scope

After the [MySQL tables roadmap](mysql-tables.md), MySQL's expressions and types are still the subset of ADR 0009: 19 expression kinds, 29 type names, four charsets, no variables, no JSON or spatial forms, no window calls, and no typing beyond what the [queries roadmap](mysql-queries.md) gives. Expressions and types are inside every schema: defaults, `CHECK` constraints, generated columns, functional key parts, views, data statements.

This roadmap brings the MySQL report sections it owns to 100% parsed and 100% modelled, as [ADR 0068](../adr/0068-mysql-types-and-expressions.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures. The sections, as the [MySQL syntax coverage roadmap](mysql-syntax-coverage.md) names them, are `Lexical structure` (with executable comments `/*! … */`), `Literals`, `Variables in expressions`, `Value expressions`, `Comparison and logical operators`, `Arithmetic and bit operators`, `String and pattern-matching operators`, `Casts and type conversion`, `Special-syntax functions`, `Aggregate and window functions`, `Subquery and row comparisons`, `JSON operators and JSON_TABLE`, `Full-text search`, `Data types: numeric`, `Data types: date and time`, `Data types: string, ENUM and SET` and `Data types: spatial and JSON`. Charsets and collations have no section of their own; they are measured through the string types, `Literals` and `Casts and type conversion`. `Variables in expressions` is probed with top-level `SELECT`, so it parses only after the queries roadmap, which runs before this one. Forms, probes and the expected report figures are counted at MYE-01 from the MySQL report, as PGE-01 counted them for PostgreSQL. It is the fifth step of [ADR 0064 Decision 7](../adr/0064-mysql-full-grammar.md#decision-7--order-of-the-work).

Probes whose setup belongs to a later roadmap stay blocked by setup and are owned by it (ADR 0068 Decision 10; counted at MYE-01): stored functions with compound bodies (schema objects), user-defined spatial reference systems and loadable functions (server objects), `SET` and `EXECUTE` (operational).

Decided 2026-12-18 (Claude, carrying the PostgreSQL decisions under ADR 0064 Decision 2; open to the user's review):

- **Everything is modelled, sound before exact,** as ADR 0057 decided for PostgreSQL (ADR 0068 Decision 1).
- **One reading of `sql_mode`:** the driver's. `"…"` is a string, `||` is `OR`; canonical output is the same under every reading mode; a `SET sql_mode` that adds a reading mode is refused by design (ADR 0068 Decision 2).
- **Every expression is typed** by one helper over a built-in function table written from the manual and checked row by row on the pinned server; an untyped view or table column is `NotModelledYet` with a cast hint (ADR 0068 Decision 4).
- **Types are what the server stores:** every 8.4 spelling decodes to its `COLUMN_TYPE`; display widths are kept only where the server keeps them (ADR 0068 Decision 7).
- **Every charset and collation of 8.4** is in the table and every `COLLATE` name is checked; string comparisons are exact only under binary collations (ADR 0068 Decision 6).
- **No type objects:** MySQL has no `CREATE TYPE`, domains or collation objects, so the PostgreSQL milestones for them (PGE-03, PGE-08, PGE-09, PGE-10) have no counterpart.
- **Generated migrations stay byte-identical** for schemas that use none of the new forms (ADR 0068 Decision 9).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when MySQL 8.4 accepts and runs it under the driver's `sql_mode`. A probe added to the catalog is checked on the pinned 8.4.13.1 server first (`pnpm coverage:syntax --native`). Refusals mirror MySQL's, with its messages and error numbers.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement, expression or type as tokens.
3. **One reading.** The grammar reads the driver's `sql_mode`. No grammar hook or setting selects another mode, and canonical output contains no `"`, `||` or `&&`.
4. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay, `diff`, `generate` and the data-flow model. An expression the lowering cannot compute is `Opaque`; a fit check never passes because a form is unknown.
5. **One typing helper.** Every expression is typed by the helper of ADR 0068 Decision 4.2 and the function table; no second typing path is added.
6. **The function table is checked.** Every row of the built-in function table, the charset and collation table, the system variable table and the spatial reference system list is asserted against the pinned server by a native test.
7. **Shared before copied.** Logic this roadmap needs that PostgreSQL implemented in `libs/postgresql` and that is not PostgreSQL-specific moves to `@uncutsql/core` or `@uncutsql/codec` first, with PostgreSQL's output unchanged (ADR 0064 Decision 3).
8. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1).
9. **Generated migrations unchanged.** For schemas that use none of the new forms, generator output stays byte-identical; the demo's checks show it.
10. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/mysql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise, and the run stays within the budget MSC set.
11. **Parser speed has a budget,** set at MYE-01 from `pnpm bench:dialects` and checked at MYE-07.
12. **No backward compatibility.** A changed message, AST shape, model value or canonical spelling replaces the old one.
13. **MariaDB stays green.** Its tests and native tests pass; a form MariaDB does not accept or reads differently is refused by its hooks with "is not supported yet" (ADR 0064 Decision 9.2).
14. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs; a probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner         | Depends on     | Deliverable                                                                    | Relative effort | Status  |
| ------ | ------------- | -------------- | ------------------------------------------------------------------------------ | --------------- | ------- |
| MYE-01 | Docs          | —              | ADR 0068 accepted, speed budget, form counts, tables roadmap hand-over         | Low             | ⬜ Todo |
| MYE-02 | MySQL         | MYE-01         | Lexical structure, literals, variables and the `sql_mode` reading              | Medium          | ⬜ Todo |
| MYE-03 | MySQL         | MYE-01         | Data types, attributes, charsets and collations                                | Medium–high     | ⬜ Todo |
| MYE-04 | Core / MySQL  | MYE-02, MYE-03 | Function table and the typing helper                                           | High            | ⬜ Todo |
| MYE-05 | MySQL         | MYE-04         | Operators, special-syntax functions, subqueries and window calls               | High            | ⬜ Todo |
| MYE-06 | MySQL         | MYE-05         | JSON, `JSON_TABLE`, full-text and spatial forms                                | Medium          | ⬜ Todo |
| MYE-07 | Harness / all | MYE-02..06     | Rejection probes, 100%, driver `inspect` and `extract`, documentation, release | Medium          | ⬜ Todo |

```mermaid
flowchart TD
    Y1[MYE-01 ADR 0068] --> Y2[MYE-02 Lexical, literals, sql_mode]
    Y1 --> Y3[MYE-03 Data types, charsets]
    Y2 & Y3 --> Y4[MYE-04 Function table, typing]
    Y4 --> Y5[MYE-05 Operators, special syntax, windows]
    Y5 --> Y6[MYE-06 JSON, full-text, spatial]
    Y6 --> Y7[MYE-07 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef doing fill:#fff3bf,stroke:#e67700,color:#5c3c00
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

PostgreSQL needed eleven milestones; this roadmap has seven. PGE-03 (type objects), PGE-08 (enum, range and base types), PGE-09 (domains) and PGE-10 (collations) have no MySQL counterpart, and the others reuse PostgreSQL's design and, where ADR 0064 Decision 3 applies, its code.

### MYE-01 — ADR 0068 accepted, speed budget, form counts

- [ ] Check ADR 0068 against the code: the lexer rejections (`lexer/strings.ts`, `numbers.ts`, `operators.ts`, `trivia.ts`), the expression members and their named rejections (`codecs/expression/`), the type-name codec, `model/data-type.ts`, `model/charsets.ts`, `semantic/column-type.ts`, the driver's session settings and `parseColumnType`, and what the queries and tables roadmaps added (the result typing of ADR 0066, the expressions of ADR 0067). Correct the "Code this relies on" section where it is wrong.
- [ ] Count the forms and probes of this roadmap's report sections (covered, partial, parsed, modelled, blocked by setup), list the probes blocked by setups of later roadmaps, and write the expected report figures into Goal and scope, with the arithmetic, as PGE-01 did.
- [ ] Check what the tables roadmap left: the column attributes it reads, `FULLTEXT` and multi-valued indexes, functional key parts, and which expression forms inside them still fail. Correct Goal and scope where it differs.
- [ ] Confirm natively: `VECTOR` refused by 8.4.13; the list of reading modes of ADR 0068 Decision 2.4 (and which combination modes include them); display widths and `ZEROFILL` in `COLUMN_TYPE`; whether the native data directory has the help tables (`mysql.help_topic`); the `->` left-operand rule; the window forms MySQL refuses and where; where an illegal mix of collations is refused at creation. A finding that contradicts a decision returns rescope.
- [ ] Complete the refusal table of ADR 0068 with each MySQL error number and the existing code it uses. A refusal no existing code fits returns rescope.
- [ ] List the PostgreSQL code this roadmap reuses and which of it moves to core or codec (ADR 0064 Decision 3): candidates are the result typing framework of `model/query-result-types.ts` and `type-resolution.ts`, the placement walker of `model/call-placement.ts`, the `JSON_TABLE` column helpers of `model/json-table.ts`, and the `Opaque` and `OpaqueCondition` lowering helpers of `model/data-flow-values.ts`. Record what stays per dialect and why.
- [ ] Decide whether the shared expression setup of the MySQL catalog needs single-`RETURN` stored functions (ADR 0068 Decision 10.1) and count the probes.
- [ ] Confirm ADR number 0068 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [ ] Mark ADR 0068 **Accepted** with the date, linking this roadmap.
- [ ] Record `pnpm bench:dialects` for MySQL and set the speed budget in `libs/mysql/DEVELOPMENT.md` as PGE-01 did: parse and `languageService.analyze` at most x1.25, `toDatabaseSchema` at most x2.0 (PGE-11-3's decision, since view columns are typed through the function table).

**Acceptance:** ADR 0068 is Accepted, cites existing paths, and its refusal table and counts are complete; the baseline and budgets are recorded.
**Depends on:** —
**Design:** ADR 0064, ADR 0068, this roadmap's invariants; reuses PGE-01's checklist.

### MYE-02 — Lexical structure, literals, variables and the `sql_mode` reading

- [ ] `"…"` strings, `||` as `OR`, `&&` as `AND`, `!` as `NOT`, under the driver's mode; the encoder writes `'…'`, `OR`, `AND`, `NOT` with the parentheses the precedence table needs (ADR 0068 Decisions 2.2, 2.3, 5.3). Round-trip tests show the output reads the same under `ANSI_QUOTES`, `PIPES_AS_CONCAT` and `HIGH_NOT_PRECEDENCE` (native).
- [ ] Charset introducers with `COLLATE`, `N'…'`, `X'…'`, `0x…`, `B'…'`, `0b…`, adjacent strings, `DATE`/`TIME`/`TIMESTAMP` literals, ODBC `{d …}`, `{t …}`, `{ts …}`, temporal strings with offsets, digit- and `$`-leading names (ADR 0068 Decision 3.1). Each decodes to its value and type and encodes back canonically; the canonical spellings are recorded in `libs/mysql/DEVELOPMENT.md`. Reuses PGE-04-1's approach.
- [ ] Version comments `/*!…*/` and `/*!NNNNN …*/`: content read up to the pinned version, trivia above it, written without the comment; `skipMysqlTrivia` and the driver's statement splitter agree (ADR 0068 Decision 3.5).
- [ ] User variables, system variables with their scopes, `:=` in expressions; a user variable is `Opaque` and untyped; the refusals in views, generated columns, `CHECK` and defaults (ADR 0068 Decision 3.6).
- [ ] If a probe of these sections writes `?` (it can only appear in prepared text), `PREPARE name FROM 'text'` with literal text, as an operational statement: the text parsed, names checked, `?` typed where MySQL derives a type, no structural effect, the driver keeps refusing it (ADR 0068 Decision 3.4; reuses PGE-04-3).
- [ ] `SET sql_mode` with a reading mode refused by design (`OpaqueStatement`), as the operational roadmap's `SET` rule will call it; the list of reading modes in `libs/mysql/DEVELOPMENT.md` (ADR 0068 Decision 2.4). If the operational roadmap has not parsed `SET` yet, the rule is a function it calls, tested here.
- [ ] Literal typing and data flows: literal types, charsets and coercibility; `Literal` with or without `domain` (ADR 0068 Decision 3.7).
- [ ] The language service highlights, completes and formats each new form; `./tokens` gains the new token kinds. MariaDB's hooks refuse what MariaDB reads differently.

**Acceptance:** the coverage report shows `Lexical structure`, `Literals` and `Variables in expressions` covered and modelled, except probes owned by later roadmaps. Round-trip and native acceptance tests for each lexical form.
**Depends on:** MYE-01
**Design:** ADR 0068 Decisions 2 and 3; reuses PGE-04.

### MYE-03 — Data types, attributes, charsets and collations

- [ ] Every type name and attribute of ADR 0068 Decision 7.1 in the type-name codec, with the model values of Decision 7.2: `UNSIGNED` on every numeric type, `ZEROFILL`, display widths, `FLOAT(p)`, `FLOAT(M, D)`, `BIT`, `YEAR(4)`, the `NATIONAL` forms, `TEXT(M)`, `BLOB(M)`, `LONG` forms, `CHAR BYTE`, `SERIAL`, `SERIAL DEFAULT VALUE`, the spatial types with `SRID`. `fromDatabaseSchema` and `canonicalDatabaseSchema` cover each; the native catalog snapshot compares `COLUMN_TYPE`, `CHARACTER_SET_NAME`, `COLLATION_NAME` and `SRS_ID`.
- [ ] Bounds and refusals of Decision 7.3, with MySQL's messages, checked natively; `VECTOR` refused with Decision 7.7's message.
- [ ] The charset and collation table generated from `INFORMATION_SCHEMA` (every charset, collation, pad attribute and default), replacing the four-charset table, with its native test; the `BINARY`, `ASCII` and `UNICODE` attributes and `CHARACTER SET binary` decoded as Decision 6.4 says; `UndeclaredCollation` for an unknown collation (Decision 6.3).
- [ ] The predefined spatial reference system id list, generated and checked natively; `SRID` checked against it (Decision 7.4).
- [ ] Value domains, limits and cast failures per type, recorded in `libs/mysql/DEVELOPMENT.md` and checked natively under the driver's mode (Decisions 7.5, 7.6). ADR 0011's mapping, codegen and the Zod generator map each type. Reuses PGE-02's per-type table and its native `value-failures` method.
- [ ] `generate`: a column of a new type is created, retyped and dropped as other columns are; retypes go through the MySQL type-change guards of ADR 0065 with the cast failures above. Migration fixtures with a column of each type family, up and down, applied natively.

**Acceptance:** the coverage report shows `Data types: numeric`, `Data types: date and time`, `Data types: string, ENUM and SET` and the spatial and `JSON` type forms of `Data types: spatial and JSON` covered and modelled. The native catalog snapshot equals the model for a fixture holding every type and attribute.
**Depends on:** MYE-01
**Design:** ADR 0068 Decisions 6 and 7; reuses PGE-02.

### MYE-04 — Function table and the typing helper

- [ ] The dialect-neutral typing code MYE-01 listed moves to core or codec, PostgreSQL's tests and output unchanged (ADR 0064 Decision 3).
- [ ] The built-in function table: every function, aggregate, window function and operator of MySQL 8.4, with arity, result type rule, determinism and allowed positions, written from the manual and decoded lazily as `builtin-catalog.ts` is; the system variable table. A native test calls every row on the pinned server, checks arity refusals (1582) and compares each result type with `INFORMATION_SCHEMA.COLUMNS` after `CREATE TABLE … AS SELECT` (ADR 0068 Decision 4.3, Open question 7).
- [ ] The typing helper follows MySQL's rules: result types, aggregation for `CASE`, `IF`, `IFNULL`, `COALESCE`, `GREATEST`, `LEAST`, `UNION` and `VALUES`, temporal arithmetic, charset, collation and coercibility of string results (Decisions 4.2, 6.2). It extends the result typing of ADR 0066.
- [ ] Refusals at creation: unknown function and wrong arity (`UndeclaredFunction`), illegal mix of collations, function placement in generated columns, `CHECK`, defaults and key parts (Decision 4.5). Name resolution of built-in, loadable and stored functions (Decision 4.6).
- [ ] View and `CREATE TABLE … SELECT` columns typed by the helper; an untyped one is `NotModelledYet` with the cast hint (Decision 4.4); defaults, `CHECK`, generated and key-part expressions typed by the same helper (PGE-05-6's review fix, carried).
- [ ] Typing cases grow one per rule, compared natively with `INFORMATION_SCHEMA.COLUMNS`.

**Acceptance:** every expression probe that parses is typed as MySQL types it (native cases); no view probe is `NotModelledYet` for an untyped column among the forms that parse.
**Depends on:** MYE-02, MYE-03
**Design:** ADR 0068 Decisions 4 and 6; reuses PGE-05's design and the code moved by the first item.

### MYE-05 — Operators, special-syntax functions, subqueries and window calls

- [ ] Every operator of ADR 0068 Decision 5.1, each resolved by the function table: `<=>`, `DIV`, `MOD`, `XOR`, bit operators, `IS` tests, `REGEXP`/`RLIKE`, `SOUNDS LIKE`, `BINARY`, `INTERVAL` arithmetic, `COLLATE`, `:=`; deprecated synonyms decoded to their replacements (Decision 5.3).
- [ ] Special-syntax functions of Decision 5.2: every `CAST` and `CONVERT` form (`AT TIME ZONE`, `USING`, spatial and `ARRAY` targets), `CHAR(… USING …)`, `TRIM`, `SUBSTRING … FROM … FOR`, `POSITION … IN`, `EXTRACT`, `DATE_ADD` and its kin, `TIMESTAMPADD`, `TIMESTAMPDIFF`, `GET_FORMAT`, `WEIGHT_STRING`, `GROUP_CONCAT` with `ORDER BY` and `SEPARATOR`, `COUNT(DISTINCT …)`, `DEFAULT(col)`, `VALUES(col)`, keyword and reserved-word functions, `INTERVAL(n, …)`. Each is a typed node, typed by the table, checked natively. Reuses PGE-06-4.
- [ ] Subquery and row comparisons: `EXISTS`, `IN`, `ANY`, `SOME`, `ALL`, scalar subqueries, `ROW(…)` and `(a, b)` comparisons, with row sizes and subquery columns checked as MySQL checks them. Reuses PGE-06-5.
- [ ] Window function calls with every frame form, `OVER name`, `NTH_VALUE … FROM FIRST`, `RESPECT NULLS`, `LEAD`/`LAG` defaults; aggregates as window functions; placement refusals checked natively (Decisions 4.7, 5.4). Reuses PGE-06-2.
- [ ] Data flow: values `Opaque`, conditions `OpaqueCondition`, window rows `opaque`, except where they reduce exactly to the core vocabulary; string comparisons exact only under binary collations (Decision 6.5). Fit tests for a window call, a `REGEXP` condition, a case-insensitive comparison and an `INTERVAL` assignment.

**Acceptance:** the coverage report shows `Value expressions`, `Comparison and logical operators`, `Arithmetic and bit operators`, `String and pattern-matching operators`, `Casts and type conversion`, `Special-syntax functions`, `Aggregate and window functions` and `Subquery and row comparisons` covered and modelled.
**Depends on:** MYE-04
**Design:** ADR 0068 Decisions 4, 5 and 6; reuses PGE-06.

### MYE-06 — JSON, `JSON_TABLE`, full-text and spatial forms

- [ ] `->`, `->>`, `MEMBER OF`, `JSON_VALUE … RETURNING … ON EMPTY … ON ERROR`, `JSON_ARRAYAGG`, `JSON_OBJECTAGG` and the other `JSON_*` functions, typed as MySQL documents them; `CAST … ARRAY` accepted only in a functional key part (ADR 0068 Decision 8.2).
- [ ] `JSON_TABLE` in `FROM` with every column kind, `NESTED PATH`, `DEFAULT … ON EMPTY`, `ON ERROR`; columns typed and named by the `COLUMNS` clause; rows `opaque`; scoped as a table function item (Decision 8.1). Reuses PGE-07-2 and the `JSON_TABLE` helpers moved at MYE-04.
- [ ] `MATCH … AGAINST` in every mode, typed `double`, checked against `FULLTEXT` indexes where MySQL checks it; `OpaqueCondition` (Decision 8.3).
- [ ] Spatial functions and constructors as rows of the function table; values `Opaque` (Decision 8.4).
- [ ] Data flow: values `Opaque`, except all-literal constructors (Decision 8.5).

**Acceptance:** the coverage report shows `JSON operators and JSON_TABLE`, `Full-text search` and `Data types: spatial and JSON` covered and modelled. Native typing cases for each `JSON_TABLE` column kind and `JSON_VALUE … RETURNING` target.
**Depends on:** MYE-05
**Design:** ADR 0068 Decision 8; reuses PGE-07.

### MYE-07 — Rejection probes, 100%, driver `inspect` and `extract`, documentation and release

- [ ] MySQL rejection probes where a rule is easy to get too loose: reserved words as aliases without `AS`, precedence traps (`NOT`, `!`, `BETWEEN`, `COLLATE`), a built-in name followed by a space, `?` outside prepared text, `CAST … ARRAY` outside a key part, `VECTOR`, `YEAR(2)`, `BIT(65)`, `SET` with 65 members, `NTH_VALUE … FROM LAST` and `IGNORE NULLS` if the grammar refuses them, forms the manual's diagrams suggest that MySQL refuses. Checked with `--native`. Execution refusals stay replay and native tests (ADR 0057, "Refusals at execution are not rejection probes").
- [ ] The sections of this roadmap read 100% parsed and 100% modelled, except the probes blocked by setups of later roadmaps listed in Goal and scope; no rejection probe is accepted.
- [ ] `pnpm bench:dialects` is within the MYE-01 budget; `pnpm coverage:syntax` within its budget.
- [ ] The driver's `inspect`, fingerprint and `extract` read every new column type and attribute as replay models it (`parseColumnType` extended), so `apply` verifies migrations that use them (ADR 0057 Decision 5.10, carried). Tested natively in `libs/mysql-driver/tests/`. `PREPARE` stays refused by the driver's allowlist.
- [ ] MariaDB: its tests and native tests pass; its hooks refuse the new forms it reads differently, each listed in its `DEVELOPMENT.md`.
- [ ] `libs/mysql/README.md` covers expressions, types, charsets and collations, the `sql_mode` reading and the refused reading modes; `libs/mysql/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README is current.
- [ ] Changesets for each changed package; the MySQL changeset is `major`, with a `Breaking:` line per concern (AST, type model values, canonical spellings, untyped view columns, `COLLATE` checks).

**Acceptance:** `pnpm verify` passes; the sections of this roadmap read 100% parsed and 100% modelled in the MySQL report, with the listed exceptions.
**Depends on:** MYE-02, MYE-03, MYE-04, MYE-05, MYE-06
**Design:** ADR 0053, ADR 0055, ADR 0064, ADR 0068; reuses PGE-11.

## Later, out of scope

- Schema objects roadmap (ADR 0069): stored functions and procedures with compound bodies, triggers, events, views' own statements; unblocks the probes that call stored functions.
- Server objects roadmap (ADR 0070): `CREATE SPATIAL REFERENCE SYSTEM` (user `SRID`s join the check of ADR 0068 Decision 7.4), loadable functions (join the function table).
- Operational roadmap (ADR 0072): `SET` (it models `sql_mode` and calls the reading-mode refusal of ADR 0068 Decision 2.4), `EXECUTE`, `DEALLOCATE`, `PREPARE … FROM @var`.
- Collations added to a server by configuration files (LDML); a known limit of ADR 0068 Decision 6.3.
- `VECTOR` and the other MySQL 9 forms, with a later LTS line (ADR 0064 Decision 1.4).
- Table `CHECK` constraints in fit checks (ADR 0048 Decision 7, "Constraint fit (later)").
- Runtime validators from `CHECK` constraints, as the PostgreSQL types roadmap left them.
- MariaDB coverage (ADR 0064 Decision 9).
