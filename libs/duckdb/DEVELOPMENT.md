# @uncutsql/duckdb — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Bidirectional DuckDB schema syntax codecs, built on `@uncutsql/codec` and Effect.

**Scope.** The schema subset of DuckDB 2.0.1, as decided in
[ADR 0013](../../docs/adr/0013-duckdb-schema-subset.md). This package has no database-driver
dependency. Its `.` entry point exports the `dialect` record, `duckdbGrammar`, the default
`grammar` and its `schema`, `statement`, `createSchema`, `createTable`, `createIndex`,
`createView`, `query`, `expression` and `typeName` codecs with their AST types, `toDatabaseSchema`, `fromDatabaseSchema` and the
`DuckdbDataType` types, `lowerMigration`, `encodeMigration`, `canonicalDatabaseSchema`,
`liveDataType`, `MigrationPlanError` and the plan, diagnostic and warning types; `./tokens`
exports the lexical layer.

## Progress at a glance

**Checked means implemented within the stated limits, not complete DuckDB conformance.**
The checklist follows the DIA-14 slices of [ADR 0013, Decision 10](../../docs/adr/0013-duckdb-schema-subset.md).

- [x] 1. DIA-14-2, package scaffold and trivia: whitespace, `--` line comments (`#` is not a
      comment) and `/* */` block comments. A `/*` inside a block comment and an unclosed `/*` are
      committed errors. Type-check cost is in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-duckdb-schema-subset).
- [x] 2. DIA-14-3, native harness and probes (`@duckdb/node-api` 2.0.1-r.1): native item 1 and
      probes P1–P6, P13 and P15 run in-process. Results are in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-3-native-harness-and-probes).
- [x] 3. DIA-14-4, lexical layer: bare and quoted names, keywords, strings, numbers and operators.
      Record in [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-4-lexical-layer).
- [x] 4. DIA-14-5, type names, nested types included, the first `duckdbGrammar()` assembly and
      the `DuckdbDataType` conversion; probes P8 and P16. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-5-type-names-and-the-first-grammar-assembly).
- [x] 5. DIA-14-6, expressions over a precedence member record, tied once in
      `duckdbGrammar()`; probe P11. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-6-expressions).
- [x] 6. DIA-14-7, `CREATE SCHEMA`, `CREATE TABLE` and the schema document; grammar
      conformance; native items 3, 4 and 6; probes P7 and P9. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-7-create-schema-create-table-and-the-schema-document).
- [x] 7. DIA-14-8, model: namespaces, tables, constraints and nested data types;
      `modelConformance`, native item 5 and probe P14. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-8-the-model).
- [x] 8. DIA-14-9, indexes: `CREATE INDEX`, the `INDEX` statement member and `DatabaseIndex`;
      probe P10. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-9-indexes).
- [x] 9. DIA-14-10, views: the query family, `CREATE VIEW`, the `VIEW` statement member and
      `DatabaseView`; probe P12. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-10-views).
- [x] 10. DIA-14-11, closure of the schema subset: the greps are clean, the native suite runs
      and the schema subset is complete. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-11-closure-of-the-schema-subset).
- [x] 11. DIA-14-14, ADR 0014 slice 1, probes: P17–P32 run in `tests/native/probes.ts`. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-14-migration-and-driver-probes).
- [x] 12. DIA-14-15, ADR 0014 slice 2: the migration plan, the encoder, the canonical model with
      `liveDataType`, and whole-object lowering (schemas, tables, indexes, views and their
      closure). `AlterTable`, `RenameTable` and drop guards give the temporary
      `UnsupportedAlteration`. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-15-migration-plan-encoder-canonical-form-and-whole-object-lowering).
- [x] 13. ADR 0014 slice 3: in-place alterations.
  - [x] DIA-14-16, part 1: scalar columns, keys, indexes and table renames in place, with index
        restoration around heavy changes. Record in
        [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-16-in-place-alterations-for-scalar-columns-keys-indexes-and-table-renames).
  - [x] DIA-14-17, part 2: nested type changes as `SET DATA TYPE` with the warnings of fact 5,
        and `UnsupportedTypeChange`. Record in
        [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-17-nested-type-changes-and-unsupportedtypechange).
- [x] 14. ADR 0014 slice 4: rebuilds, drop guards and the `dialect` export.
  - [x] DIA-14-18, part 1: table rebuilds with the referencing closure and the copy statements;
        `UnsupportedAlteration` is gone. Record in
        [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-18-table-rebuilds-and-the-referencing-closure).
  - [x] DIA-14-19, part 2: `error()` drop guards in phase 1 and the exported `dialect` record
        (Decision 6). Record in
        [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-19-drop-guards-and-the-dialect-record).

`@uncutsql/duckdb-driver` is designed in
[ADR 0014](../../docs/adr/0014-duckdb-migrations-and-driver.md); its driver slices 5 to 9 are not
on this checklist yet. Semantic resolution and the nested-type codegen vocabulary are designed in
[ADR 0015](../../docs/adr/0015-duckdb-semantic-resolution.md); its slices 1 to 3 change only core
and the TypeScript packages.

- [x] 15. DIA-14-28, ADR 0015 slice 4: `resolveColumnType` in `src/semantic/column-type.ts`
      (Decision 2), with `duckdb.type.opaque` and `duckdb.type.invalid`; probes P33–P36 and P44 in
      `tests/native/semantic.ts`. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-28-duckdb-column-types).
- [x] 16. DIA-14-29, ADR 0015 slice 5: `resolveTableColumns` in `src/semantic/columns.ts`
      (Decision 3), with `usableDefaultFunctions` and `duckdb.column.conflicting-generation`;
      probes P37–P40 in `tests/native/semantic.ts`. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-29-duckdb-column-facts).
- [x] 17. DIA-14-30, ADR 0015 slice 6: `resolveTableKeys` in `src/semantic/keys.ts` (Decision 4)
      and `resolveSemanticSchema` in `src/semantic/schema.ts`, exported from `src/index.ts` but
      not on the `dialect` record; probes P41–P43 in `tests/native/semantic.ts`. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-30-duckdb-keys-foreign-keys-relations-and-views).
- [x] 18. ADR 0015 slice 7: `resolveSemanticSchema` in the `dialect` record, required. The CLI
      loads it by path and reports `duckdb.foreign-key.ineligible-target` for a permuted composite
      foreign key. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-31-resolvesemanticschema-on-the-dialect-record).
- [x] 19. DIA-14-32, ADR 0015 slice 8: the codegen demo `apps/demo/examples/codegen-duckdb/` with
      its native round trip, the `docs/codegen.md` DuckDB section and the five unchanged-output
      proofs. `libs/duckdb` unchanged at 57,223 instantiations. Record in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-32-duckdb-codegen-demo-and-unchanged-outputs).
- [x] ADR 0015 follow-up, allowed values (PGA-04-9): `ENUM` is `text` with its members as
      `values`, also nested
      ([record](../../docs/postgresql-adoption.md#pga-04-9--allowed-values-in-the-semantic-contract)).

## Trivia

`skipDuckdbTrivia(source, offset)` returns the offset of the first character that is not trivia.
`trivia` is the codec that fails committed at a block comment it cannot skip; it encodes to `""`.

- **Whitespace:** space, tab, line feed, carriage return, vertical tab and form feed.
- **Line comments:** `--` runs to the end of the line, including at the end of input. The line
  end itself is left for the whitespace rule.
- **Block comments:** `/* … */` do not nest. An opening `/*` inside a block comment is rejected
  with `nested block comments are not supported`, even when the outer comment is closed.
- **Unclosed comments:** rejected with the expected text `"*/"`.
- **Positions:** both committed errors are reported at the offset of the outer `/*`, the comment
  the skipper could not consume.

## Lexical layer

`src/lexer/` holds the scanners and `src/codecs/lexical.ts` the codecs over them. Every codec has
`R = never`.

- **`lexeme(codec)`** skips trivia, then fails committed at an out-of-scope token start: a
  rejected operator or `$n`, a dollar quote, `$` or a non-ASCII character, `E'`, `B'` or `X'`
  (either case). `keyword`, `punctuation`, `operator`, `operatorOf`, `stringValue`,
  `numberValue` and the names are lexemes.
- **Keywords.** `keywords.ts` holds four frozen sorted arrays, one per `duckdb_keywords()`
  category. `DuckdbLexicon` has `reserved`, `unreserved`, `columnName` and `typeFunction`;
  `copyLexicon` copies it and `freezeLexicon` freezes it with Sets that throw on mutation.
  `keyword(text)` matches case-insensitively, fails when a word character, `$` or a non-ASCII
  character follows, and writes upper case.
- **Names.** `duckdbNames(lexicon)` copies the lexicon and returns `columnId` (object and column
  names: unreserved and `column_name` keywords bare), `typeFunctionName` (unreserved and
  `type_function`) and `columnLabel` (any keyword; used after `.`). A keyword in two categories is
  bare wherever one of them is allowed. `identifier`, `functionName` and `label` are the default
  lexicon's. Decoding keeps the spelling; `"…"` and `` `…` `` decode alike. Encoding is shared by
  the three classes: bare iff `[A-Za-z_][A-Za-z0-9_]*` and not a `reserved`, `column_name` or
  `type_function` keyword (compared in lower case), `"…"` otherwise.
- **Operators.** One table of supported and rejected tokens, matched longest first. `operator`
  and `operatorOf` accept supported tokens only (others throw at construction); a different
  supported token at the position fails uncommitted.
- **Strings and numbers.** `'…'` with `''`; a second literal after trivia is a committed error at
  its quote. Numbers keep their source text; a word character after one is a committed error at
  that character.

## Type names and the grammar

- **Assembly.** `duckdbGrammar()` copies the lexicon, builds the name codecs, ties the type-name
  knot (`const typeName = lazy(() => type)`) and returns a frozen `{ lexical, lexicon, typeName }`.
  No callback builds a codec. Two calls share nothing.
- **AST** (`src/codecs/type-name.ts`). `TypeName` is a union of explicit interfaces keyed by the
  lower-case canonical `name`: primitives, `decimal` (precision and scale filled in), `enum`,
  `list`, `array` (`length` 1–100000), `struct`/`union` (ordered `{ name, type }` arrays) and
  `map`. Aliases never reach it. `typeNameProblem` checks one node, ignoring nested types; the
  encoder and the model share it.
- **Decoding.** One lower-cased first word, then the parameters, then `[]`/`[n]` suffixes left to
  right. Every refusal after the first word is committed; only a missing word fails uncommitted.
  Folded-duplicate STRUCT/UNION names fail at the second name.
- **Field names.** Read bare unless the word is `reserved`; written bare iff
  `[A-Za-z_][A-Za-z0-9_]*` and not a keyword of any category, as `data_type` writes them (P8).
- **Model** (`src/model/data-type.ts`; the types are exported). `toDataType` adds the
  folded `key` to fields and members. `fromDataType` refuses, with an `EncodeError`, an unknown
  name, missing or extra keys, field objects instead of arrays, a `key` that is not the folded
  `name`, and anything `typeNameProblem` refuses. `formatDataType` writes the canonical spelling
  through the default grammar.

## Expressions

- **Assembly.** `assembleDuckdbGrammar(rules)` (`duckdbGrammar()` passes `duckdbGrammarRules`)
  ties two knots once: `typeName` and `expression`, each a `lazy` reference. `CAST`, `::` and
  typed literals receive the type codec as a parameter; types never contain expressions. The
  subquery members come from `rejectedSubqueries` (`EXISTS (`, `SELECT`, `WITH`, `FROM`,
  `TABLE`, `VALUES (`, `PIVOT`, `UNPIVOT`), tried before every other primary form.
- **Family** (`src/codecs/expression/expression-family.ts`). `@uncutsql/codec`'s
  `precedenceClimbing` bound to DuckDB's levels: precedence climbing over a frozen member record
  keyed by node tag, with one codec per level through `memoizeByPrecedence`.
  Every operand codec is requested while the record is built. A member's `admitted` level keeps
  a prefix form out of tighter positions: `NOT` starts an operand only where the position admits
  level 7 (`a = NOT b`, never `a || NOT b`).
- **Precedence** (`precedence.ts`). ADR 0013's twelve levels, confirmed by P11. Each infix step
  has a `left` limit and a `result` level, which encode what P11 found: comparisons and
  `IS DISTINCT FROM` never chain, `IN` chains (`inChain` 6.5) and `LIKE`/`BETWEEN` do not,
  and `IS NULL` counts as `isNullChain` (8.5). A looser left operand is a committed
  "parentheses" error, never another grouping. DuckDB reads `a IS NULL = b`; the codec refuses
  it rather than guess. The encoder parenthesizes a node whose level is looser than its position.
- **AST** (`types.ts`). `ColumnReference.path` keeps every dotted part uninterpreted.
  `CastExpression.syntax` keeps `CAST` or `::`. `==` decodes as `=` and `!=` as `<>`.
  `TypedLiteral.type` is a type-name value (`timestamptz` writes `TIMESTAMP WITH TIME ZONE`).
- **Names.** The first path part is a `columnId`, the others labels. A function name is any
  non-reserved word or a quoted name; a quoted keyword before `(` is a committed error, since
  `"coalesce"(…)` is a catalog lookup that fails. `CURRENT_DATE` and the other keyword functions
  are not DuckDB keywords: the bare word is the function unless `(` or `.` follows, and a
  one-part reference with that name is written quoted.
- **Refusals.** Each out-of-scope form of Decision 4 is a committed error naming it. The lexer
  names `:=` (named arguments, `struct_pack`), `->` and the other rejected operators before any
  member sees them. `f(x).a` and `a[1].b` are refused ("write ['field']").

## Statements and the schema document

- **Assembly.** After the expression knot, `assembleDuckdbGrammar` builds the clause syntax
  (`ddlSyntax(tokens)`, `src/codecs/create-table/clauses.ts`) once, then three frozen member
  records from `duckdbGrammarRules`: `columnAttributes` (`Check`, `Default`, `Generated`,
  `NotNull`, `Null`, `PrimaryKey`, `References`, `Unique`), `tableConstraints` (`Check`,
  `ForeignKey`, `PrimaryKey`, `Unique`) and `statements` (`BEGIN`, `COMMIT`, `DROP_INDEX`,
  `DROP_SCHEMA`, `DROP_TABLE`, `DROP_VIEW`, `INDEX`, `INSERT`, `SCHEMA`, `SELECT`, `TABLE`,
  `VIEW`; `ALTER_TABLE` too).
  Each record is keyed by the tag its member writes and tried in key order. The rule codecs
  (`columnAttribute`, `columnDefinition`, `tableElement`, `createSchema`, `createTable`,
  `createIndex`, `query`, `createView`, `statement`, `schema`) are grammar fields too.
- **Query** (`src/codecs/query/`, factory `duckdbGrammarRules.query`). `queryRule` takes the
  expression as a parameter and builds `resultColumnRule`, `tableReferenceRule`, `fromItemRule`,
  `selectCoreRule`, `queryBodyRule` and `orderTermRule` once. The expression's subquery members
  stay the rejecting record: no query knot is tied yet. `FROM` is required; joins are left
  associative with a table on the right; `CROSS` takes no condition, every other kind exactly one
  of `ON` and `USING`. `INTERSECT` binds tighter than `UNION`/`EXCEPT` (P12), and a tree that
  would need parentheses fails to encode. `DISTINCT` after a set operator is the default and not
  kept; `ALL` after `SELECT` likewise. `LIMIT`/`OFFSET` hold digit strings, and an operator after
  one is refused. A bare alias is a `columnId`, an alias after `AS` a `columnLabel`; aliases are
  always written after `AS`. `queryMessages` (`query/types.ts`) holds every out-of-scope refusal;
  `* EXCLUDE|REPLACE|RENAME` reuses `unsupportedMessages.starModifier`. Without `FROM`, the error
  is `noFrom` when the core ends there and `FROM` otherwise.
- **CREATE VIEW** (`create-view.ts`). `OR REPLACE`, `TEMP`/`TEMPORARY`, `SECURE` and
  `IF NOT EXISTS` are refused at their keyword (`viewMessages`, `ddlMessages.orReplace`). A column
  list longer than the known result columns of the leftmost core (no star) is a committed error
  and fails encoding; a shorter one is accepted, as DuckDB names the remaining columns.
- **CREATE INDEX** (`create-index.ts`). `terms` hold `{ column }` or `{ expression }`; an
  expression term is written in parentheses, which the AST does not keep. A term must be followed
  by `,` or `)`: `ASC`/`DESC`/`NULLS`, `COLLATE` and any other token are committed errors
  (`indexMessages`, `ddlMessages.collate`), the last one saying to parenthesize the expression.
  `OR REPLACE`, `IF NOT EXISTS`, `USING`, `WITH` and `WHERE` are refused at their keyword. An
  index name has one part; DuckDB refuses a qualified one with a syntax error.
- **AST** (`create-table/types.ts`, `create-schema.ts`). Absent optional fields are omitted. Names
  keep their spelling; `schema` is set only when written. `GeneratedAttribute.storage` is always
  `VIRTUAL`: `AS (e)`, `GENERATED ALWAYS AS (e)` and either with `VIRTUAL` decode alike and are
  written `GENERATED ALWAYS AS (e) VIRTUAL`. Inline `REFERENCES` holds one optional column; a
  `FOREIGN KEY` holds optional `referencedColumns`. Column attributes stay where they were written.
- **DEFAULT.** It reads the whole expression. DuckDB reads a restricted one (it refuses
  `DEFAULT NOT TRUE` and `DEFAULT NULL IS NULL`), so the encoder writes literals, calls, casts,
  constructors, `CASE`, unary and binary operators bare and every other node in parentheses.
- **Combinations** (`columnCombinationProblem`). A generated column takes no other attribute, and
  a column takes one `DEFAULT` and one `PRIMARY KEY`, as DuckDB requires. A refusal is a committed
  error at the attribute and fails encoding too.
- **Dispatch** (`statementRule`). Members name their verb (`create` when absent). It reads the
  verb, skips that verb's modifiers (after `CREATE`: `OR`, `REPLACE`, `TEMP`, `TEMPORARY`,
  `UNIQUE`, `SECURE`) and runs the member of the next word, or the verb's own member (`BEGIN`,
  `COMMIT`, `INSERT`, `SELECT`), from the verb. Any other statement is the committed "The CREATE SEQUENCE statement
  at 1:1 is not supported yet" (`unsupported.ts`). A keyword or tag claimed twice throws at
  assembly.
- **Drops and transactions** (`drop.ts`, `session.ts`). One name per `DROP`, as in DuckDB;
  `RESTRICT` is kept. `IF EXISTS`, `CASCADE` and `BEGIN … READ` are not supported yet. `BEGIN`
  and `COMMIT` keep an optional `TRANSACTION` or `WORK`.
- **Document** (`schemaRule`). Statements separated by `;`, with empty statements and an
  optional final `;`. It writes each statement followed by `;`, one per line; `CREATE TABLE`
  writes one element per line. The source map has one node per statement.
- **Refusals** (`ddlMessages`). Committed errors naming the form: `CONSTRAINT name` before an
  attribute or a table constraint, `COLLATE`, `USING COMPRESSION`, `ON DELETE`/`ON UPDATE`,
  `DEFERRABLE`/`NOT DEFERRABLE`/`INITIALLY`/`DEFERRED`, `STORED`, an untyped generated column,
  `OR REPLACE`, `TEMP`/`TEMPORARY` (except before `… AS SELECT`), `CREATE TABLE … AS`, three-part
  and qualified schema names,
  `AUTHORIZATION` and a trailing comma in the element list. P7 and P9 placed their fixtures: what
  DuckDB accepts is in `rejected/out-of-scope/`, what it refuses in `rejected/invalid/`.

## Model

`src/database.ts` holds `toDatabaseSchema` and `fromDatabaseSchema` (ADR 0013 Decisions 5 and
6); `src/model/` holds `names.ts` (`foldKey`, DuckDB's ASCII lower-case fold), `identity.ts`,
`namespaces.ts`, `tables.ts`, `constraints.ts`, `indexes.ts`, `views.ts` and `data-type.ts`.

- **Keys.** Identities (`schema`, `name`), namespace identities, column keys, constraint column
  lists and foreign-key targets are `foldKey` values; `name` fields keep the declared spelling.
  Expressions are their AST with `ColumnReference` parts and `FunctionCall` names folded;
  literals, struct keys and cast types are kept.
- **Namespaces.** `main` comes first with `{ "duckdb:predefined": true }`. `CREATE SCHEMA` of
  `main`, `temp`, `system`, `pg_catalog` or `information_schema` is `PredefinedNamespace`.
- **Statement order.** See [static replay](#static-replay-source-order-session-and-drops-adr-0036-s7-1).
  A table follows its `CREATE SCHEMA` (`UndeclaredNamespace`) and the
  tables its foreign keys reference. `IF NOT EXISTS` on an equal table adds nothing, on a
  different one is `IgnoredIfNotExists`.
- **Diagnostics.** `DuplicateNamespace`, `DuplicateRelation` (tables and views per schema, P14), `DuplicateColumn`, `NullablePrimaryKey`, `MultiplePrimaryKeys`, `UnknownColumn`,
  `SequenceNotSupported` (`nextval`/`currval` anywhere in a `DEFAULT`, `CHECK` or generated
  expression), and for foreign keys `CrossSchemaForeignKey`, `UnknownTable`,
  `MissingReferencedKey`, `ReferencedColumnsNotKey` (set comparison with a PK or UNIQUE key) and
  `ForeignKeyArity`.
- **Constraints.** Table constraints `PrimaryKey`/`Unique` `{ columns }`, `Check`
  `{ expression }` and `ForeignKey` `{ columns, referencedColumns, schema, table }`, in
  declaration order; column-level forms map to them. Column constraints are `NotNull` (also for
  primary-key columns), `Default` and `Generated` (`storage: "VIRTUAL"`), in that order.
- **Indexes** (`indexes.ts`). `CREATE INDEX` appends `{ key, name, terms, unique, where: null }`
  to its table's `indexes`, which is absent while a table has none. Terms are `{ column: key }`
  or `{ expression }` (folded like other expressions); `(a)` is `{ column: "a" }`, as
  `duckdb_indexes()` stores it. Diagnostics: `UnknownTable` (no earlier table in the resolved
  schema), `UnknownColumn` (column terms only), `SequenceNotSupported` and `DuplicateIndex`
  (folded name per schema, P14; the index is dropped, so core's per-table check stays silent).
  Nested-type keys and constant terms are not checked (P10). A later `CREATE TABLE IF NOT EXISTS`
  compares the table without its indexes.
- **Views** (`views.ts`). `CREATE VIEW` adds `{ columns?, identity, name, query }` to `views`,
  which is absent while there is none. `query` is `queryModel(query)`: table names, schemas,
  table aliases, `USING` columns and expressions fold as above, but result-column aliases keep
  their spelling, and an unaliased result column other than a column reference keeps its
  references' spelling (function names still fold): DuckDB names such a column after its rendered
  text, while an unaliased reference takes the catalog column's name. `columns` keep their
  spelling. Diagnostics: `UndeclaredNamespace`, `UnknownTable` (a FROM table that no earlier
  table or view declares; unqualified ones are looked up in the view's schema, then `main`, P12),
  `SequenceNotSupported` and `DuplicateRelation` both ways. An index on a view is `UnknownTable`
  naming the view. Result columns are not resolved against the catalog.
- **Writing.** `fromDatabaseSchema` writes `CREATE SCHEMA` for every namespace but `main`, then
  each table qualified with its schema's declared name: columns with canonical types and no
  `NOT NULL` on primary-key columns, then every constraint at table level, foreign keys
  qualified with the same schema. Then every table's indexes, with declared column spellings and
  parenthesized expressions. Then every view qualified with its schema's declared name, ordered so
  that a view follows the views it reads (`viewsInDependencyOrder`; a cycle is refused); the
  restored model compares views by identity. It refuses with an `EncodeError` what the subset
  cannot write (see its doc comment), and checks that the result reads back as the same model.

## Static replay: source order, session and drops (ADR 0036 S7-1)

`toDatabaseSchema` applies statements in order. A statement with a diagnostic changes nothing,
and the relations, indexes and schemas it names are remembered: later absences and collisions on
them are not reported. Each diagnostic has `statement`, and `document` in an AST of
`combineSchemas` (`src/documents.ts`, boundaries kept beside the array). `BEGIN` and `COMMIT`
have no effect.

| Statement     | Refusals                                                                                           |
| ------------- | -------------------------------------------------------------------------------------------------- |
| `DROP TABLE`  | `UndeclaredTable`, `WrongObjectKind`, `DependentObject` (another table's foreign key)              |
| `DROP VIEW`   | `UndeclaredView`, `WrongObjectKind`                                                                |
| `DROP INDEX`  | `UndeclaredIndex`, `WrongObjectKind` (unqualified names are in `main`)                             |
| `DROP SCHEMA` | `UndeclaredNamespace`, `DependentObject` (a table or view is left), `PredefinedNamespace` (`main`) |

**H3 confirmed** on DuckDB 2.0.1 (`libs/duckdb-driver/tests/replay.test.ts`): a view is bound at
`CREATE VIEW`, and dropping what it reads is not refused. Binding goes through the views it reads,
so a new view over a broken one is refused, and replay checks FROM relations the same way. DuckDB
also binds columns; replay does not resolve a view's columns, so a view naming a missing column,
or reading a view that lost one, is accepted.

## Static replay: ALTER TABLE (ADR 0036 S7-2)

`codecs/alter-table.ts` reads one action per statement, and lowering's encoder writes through it.
`model/alterations.ts` applies it; the first refusal is reported, the table's own rules before its
dependents. Codes: `UndeclaredTable`, `AlterTableTargetNotTable`, `UndeclaredColumn`,
`DuplicateColumn`, `DuplicateRelation`, `DuplicateConstraintName` (a repeated `UNIQUE`),
`SequenceNotSupported`, `IncompatibleChange` and `DependentObject`.

**H7 confirmed and corrected** on DuckDB 2.0.1 (`libs/duckdb-driver/tests/replay.test.ts`). It
changes ADR 0036 Decision 3's DuckDB rows as follows:

- Any index of the table blocks every action but `SET`/`DROP DEFAULT` and `ADD COLUMN` without
  `NOT NULL` or `UNIQUE`. So `DROP COLUMN` is refused with any index, and a rename never has an
  index to carry into: renames carry into constraints and generations only.
- A foreign key of another table that references the table blocks the same actions. A
  self-reference does not.
- An index dropped (or created and dropped) in the open transaction still blocks
  `ADD PRIMARY KEY`, `ADD UNIQUE` and `ADD COLUMN … UNIQUE`, `SET DATA TYPE` of a column it
  reads, and `DROP COLUMN` of a column it reads or that precedes one. A referencing table
  dropped in the transaction blocks nothing.
- After `RENAME TO` of a table holding a foreign key, DuckDB refuses `DROP TABLE` of the parent
  even once the child is gone, and replay does too. A renamed self-referencing table replays with
  the reference on its new name, but DuckDB then fails its row changes (ADR 0014 fact 4).
- DuckDB accepts `ALTER TABLE <view> RENAME TO`; replay refuses it
  (`AlterTableTargetNotTable`, Decision 3: the source has that kind).

**Open: lowering.** An in-place `DROP COLUMN` or `SET DATA TYPE` drops the table's indexes in the
same transaction, which the third rule above does not allow when an index reads the column (or,
for `DROP COLUMN`, a later one). Such a script fails natively and in replay; lowering needs a
rebuild there. This corrects the DIA-14-16 finding, which probed indexes on other columns only.

## Static replay: rebuild, drop guard and normal form (ADR 0036 S7-3)

`codecs/data.ts` reads the statements of a rebuild and of a drop guard, and lowering's encoder
writes through the grammar; names in `temp` are written quoted, as the driver's allowlist expects.

- `CREATE {TEMP | TEMPORARY} TABLE name AS SELECT` shares the `TABLE` member: it fails uncommitted
  before `AS`, so `CREATE TABLE` keeps its messages for other temporary tables.
- Select lists (also of `INSERT`) hold `column`, `table.column` and casts of them, from one table,
  without aliases or other clauses; the rest is not supported yet.
- Temporary tables are kept outside the structure. Unqualified names of `DROP TABLE`, `INSERT`,
  the guard and a copy's source find them first. A copy takes the source types without
  constraints; DuckDB names a cast column `CAST(c AS T)`.
- Data statements resolve relations, columns and the `INSERT` value count. Types, constraints,
  generated targets and columns of a view are not checked.
- Not supported yet: copying a view or one column twice (`IncompatibleChange`), and `ALTER TABLE`
  or `CREATE INDEX` on a temporary table (`UnsupportedTemporaryTable`), which DuckDB accepts.

**H9 confirmed:** the dialect's `normalizeSchema` (`model/normal-form.ts`) only sorts table
constraints, since `ADD PRIMARY KEY` and `ADD UNIQUE` append. The list of fixtures not replayable
yet is empty, and every migration case replays up and down (`tests/replay-migrations.test.ts`).

## Migrations

`src/migration/` holds ADR 0014's plan (`plan.ts`), lowering (`lower.ts`), in-place
alterations (`alter.ts`), encoder (`encode.ts`) and canonical model (`canonical.ts`). It reuses the model helpers of `src/model/`
(`namespaceStatement`, `tableSyntax`, `indexSyntax`, `viewSyntax`, `queryRelations`,
`viewsInDependencyOrder`), so lowering refuses what `fromDatabaseSchema` refuses.

- **Lowering so far** (slice 2). `CreateNamespace` writes `CREATE SCHEMA` except for `main`;
  `DropNamespace` writes `DROP SCHEMA` last. `CreateTable` writes every key, check and foreign key
  inline, then one `CREATE INDEX` per index, tables parents first. `DropTable` writes one
  `DROP TABLE` per table, children first, with a `TableDataLoss` warning; the engine drops the
  table's indexes with it. Views affected by a dropped or replaced view or a dropped table are
  dropped readers first and created again, dependencies first, if the after model keeps them.
  Unqualified view references resolve in the view's schema, then in `main` (P12).
- **Diagnostics.** `UnsupportedNamespace`, `PredefinedNamespace`, `UnsupportedNamespaceChange`
  (also a `RenameTable` whose schemas differ), `UnsupportedTableOption`, `UnsupportedTrigger` and `ReservedName` (a schema, table, column,
  index or view whose folded name starts with `__uncutsql_`) run first. `RetainedForeignKey`,
  `ForeignKeyCycle`, `ViewReferencesMissingRelation` and `ViewCycle` run on the after model
  before `fromDatabaseSchema`, which would refuse those models with a less precise `EncodeError`.
  `UnsupportedTypeChange` refuses a column whose struct change keeps no field, at any depth
  (`s`, `l.element`, `s.f`), since the cast fails statically even on `NULL` rows.
- **Drop guards** (slice 4 part 2, Decision 4). Each `DropGuard` is one phase 1 `Guard` on the
  before table, in core's order. A column guard of a renamed table may name the after table; it
  resolves to the before table. The message is `drop_if_empty: <schema>.<table>[.<column>]
  contains data` in declared spellings, and the guard reads the column only for `IS NOT NULL`, so
  a column holding only `NULL` passes.
- **The `dialect` record** (`src/dialect.ts`, Decision 6): `name: "duckdb"`, `parse` and `format`
  over the schema document with trivia, `combineSchemas` as `combineDocuments`, `toDatabaseSchema`,
  `lowerMigration`, `encodeMigration`, `supportsDropGuards: true`, and `emptyDatabaseSchema` with
  only `main` (`duckdb:predefined`). `resolveSemanticSchema` is required (ADR 0015 slice 7), as in
  the PostgreSQL record.
- **In-place alterations** (`alter.ts`, slice 3). Each `AlterTable` or `RenameTable` is
  decided per table by Decision 1's table. The physical set matches before and after
  `PrimaryKey`, `Unique`, `ForeignKey` and `Check` entries after applying table and column renames
  to columns, referenced columns and expressions; an unmatched after `Unique`, or `PrimaryKey` on
  a table without one, is added in place. Column order is compared after renames, since core's
  `ColumnOrderChanged` ignores renamed columns. Phase 8 writes `DropColumn`, `RenameColumn`,
  `SetDataType`, `SetDefault`/`DropDefault`, `SetNotNull`/`DropNotNull`, `AddColumn`,
  `AddPrimaryKey`, `AddUnique`, per table in after-model order, with `ColumnDataLoss`,
  `TypeConversion` and `RowsMayFail` warnings. Two engine rules go beyond the ADR's light/heavy
  split (record DIA-14-16): `ADD COLUMN … NOT NULL` is heavy, since an index blocks it, and a table
  with indexes cannot take `ADD PRIMARY KEY` or `ADD UNIQUE` in place, since an index dropped in
  the same transaction still blocks them, so it needs a rebuild. Tables with column changes or a
  rename join the phase 3 view closure.
- **Rebuilds** (`rebuild.ts`, slice 4 part 1). `alterTable` returns the table's rebuild reasons
  and whether its in-place change is heavy. `lowerMigration` extends rebuilds to the referencing
  closure: every surviving table whose foreign key references a rebuilt table or one with a heavy
  change, transitively, a self-reference included. A referenced table with only a heavy change
  stays in place: phase 6 drops its children before phase 8 alters it, and phase 9 creates them
  again. A rebuilt table drops every index in phase 4, is copied out in phase 5 and dropped in
  phase 6 with dropped tables, children first; it is created under its after name in phase 9,
  refilled and its copy dropped in phase 10, its indexes created in phase 11. Copies are numbered
  `__uncutsql_copy_<n>` in phase 9 order. The copy holds the surviving before columns under their
  before names, without the columns that are generated in the after model; a column generated
  before and stored after keeps its computed values. The refill casts retyped columns with
  `CAST(c AS type)`. A table with no column to copy has no copy statements. Warnings per rebuilt
  table: `TableRebuilt` with its reasons, then `ColumnDataLoss`, `TypeConversion` and
  `RowsMayFail` (new `NOT NULL` without a default, `SET NOT NULL`, new keys, `CHECK`s and foreign
  keys), and a `RowsMayFail` for a self-referencing table: DuckDB checks a foreign key only
  against rows of earlier statements, so one `INSERT … SELECT` cannot refill rows that reference
  each other (record DIA-14-18).
- **Nested type changes** (slice 3 part 2) are one `SetDataType` each, never struct field actions,
  under the scalar conditions. `typeChange` walks both types, matching struct fields by folded key
  and union members by name. Warnings: one `ColumnDataLoss` per removed struct field ("values of
  field f of s are dropped"); one `RowsMayFail` for a removed `ENUM` value, a removed or renamed
  `UNION` member, or a list or array turned into an array of another length; `TypeConversion`
  when anything else changes, or when no other warning applies.
- **Plan identities** carry declared spellings (`main.audit`, `app."Order"`): DuckDB resolves
  names case-insensitively, and the script reads like the schema.
- **Canonical model.** `canonicalDatabaseSchema` follows ADR 0014 Decision 7 item 1. A `Check`
  keeps the set of columns it reads: `constraint_column_names` lists a column once per read, so a
  live reader dedupes it. `fromDatabaseSchema` refuses canonical models. A reserved name fails
  with `MigrationPlanError`.

### Migration script format

An empty plan encodes to `""`. Otherwise the script is:

1. one `-- WARNING: <message>` line per warning, line breaks in the message replaced by spaces;
2. `BEGIN;`;
3. one statement per plan entry, starting on its own line and ending with `;` at the end of a
   line. `CREATE TABLE` keeps the codec's layout, one element per line; every other statement is
   one line;
4. `COMMIT;`.

Every relation is schema-qualified. Names use the bare-or-`"…"` codec, rebuild copies are always
`"__uncutsql_copy_<n>"` in `temp`, and strings use `'…'` with `''`. Every statement is a grammar rule. The script never contains
`SET`, `RESET`, `PRAGMA`, `ATTACH`, `DETACH`, `USE`, `INSTALL`, `LOAD`, `COPY`, `EXPORT`,
`IMPORT`, `CHECKPOINT` or `CALL`, block comments, backticks, `e'…'` strings, dollar quotes,
`IF NOT EXISTS`, `CASCADE` or `CONSTRAINT`. The migration-only forms are:

```sql
SELECT error('<message>') FROM s.t [WHERE c IS NOT NULL] LIMIT 1
DROP SCHEMA s
DROP VIEW s.v
DROP INDEX s.i
CREATE TEMPORARY TABLE "__uncutsql_copy_<n>" AS SELECT c, … FROM s.t
DROP TABLE s.t
ALTER TABLE s.t RENAME TO u
ALTER TABLE s.t ADD COLUMN <column definition>
ALTER TABLE s.t DROP COLUMN c
ALTER TABLE s.t RENAME COLUMN c TO d
ALTER TABLE s.t ALTER COLUMN c SET DATA TYPE <type>
ALTER TABLE s.t ALTER COLUMN c SET DEFAULT <expression>
ALTER TABLE s.t ALTER COLUMN c DROP DEFAULT
ALTER TABLE s.t ALTER COLUMN c SET NOT NULL
ALTER TABLE s.t ALTER COLUMN c DROP NOT NULL
ALTER TABLE s.t ADD PRIMARY KEY (c, …)
ALTER TABLE s.t ADD UNIQUE (c, …)
INSERT INTO s.t (c, …) SELECT <value>, … FROM temp."__uncutsql_copy_<n>"
DROP TABLE temp."__uncutsql_copy_<n>"
```

Guards come first after `BEGIN;`. Each fails on its first row, which aborts the transaction; the
message is a string literal written by the string codec, and DuckDB reports it after
`Invalid Input Error: `:

```sql
SELECT error('drop_if_empty: main.audit contains data') FROM main.audit LIMIT 1;
SELECT error('drop_if_empty: main.account.note contains data') FROM main.account WHERE note IS NOT NULL LIMIT 1;
```

A rebuild copies out with `CREATE TEMPORARY TABLE`, refills with `INSERT … SELECT` from
`temp."__uncutsql_copy_<n>"`, casting retyped columns, and drops the copy before `COMMIT;`.

## Testing

- `tests/trivia.test.ts`: whitespace, comments, nested and unclosed comment errors with their
  offsets, `#` as a token, and the empty encoding.
- `tests/lexical.test.ts`: names in each quote form and class, non-ASCII and `$`, case
  preservation, encoding per keyword category, round trips, keywords after `.`, lexicon copy
  isolation and freezing, and every rejected string, number and operator form (committed).
- `tests/type-name.test.ts`: every alias, the DECIMAL defaults and bounds, refused `VARCHAR(n)`,
  suffix order, STRUCT/MAP/UNION/ENUM, deep nesting, folded duplicates, every out-of-scope type,
  round trips, the assembly's freezing and independence, and the model conversion both ways.
- `tests/expression.test.ts`: every in-scope form, grouping on decode, parentheses on encode only
  where the table needs them, the refused chains, every out-of-scope form (committed) and
  malformed nodes on encode.
- `tests/grammar.test.ts`: the assembly is frozen and independent per call, the member record is
  frozen with the subquery rejections first, and a round trip runs no factory and requests no
  operand codec.
- `tests/create-schema.test.ts`: `CREATE SCHEMA` and its refusals, statement dispatch and
  modifiers, duplicate members, the document's empty statements, separators and source map.
- `tests/create-index.test.ts`: the AST of column and expression terms, formatting, every refusal
  with its offset, missing parts and malformed values on encode.
- `tests/query.test.ts`: the AST of a core, canonical formatting of every clause and join kind,
  left-associative joins, set-operator precedence, every out-of-scope form with its offset, forms
  DuckDB refuses, and malformed values on encode.
- `tests/create-view.test.ts`: the AST, formatting, every refusal and the column-count rule; the
  view model (folded and kept spellings, equal models for case-only differences), FROM
  resolution, the shared name space, indexes on views and sequences; `fromDatabaseSchema` output,
  dependency order and every refusal, cycles included.
- `tests/create-table.test.ts`: the AST of every attribute and constraint, nested-type columns,
  the generated `VIRTUAL` default, `DEFAULT` parentheses, every refusal with its offset, the
  combination rules on decode and encode, and the member records' keys and freezing.
- `tests/conformance.test.ts` also runs `replayConformance` ([ADR 0036](../../docs/adr/0036-script-semantics.md)
  Decision 8) over `schemas`, `equivalences` and `differences` (`tests/fixtures/{equivalence,difference}/`).
- `tests/replay-migrations.test.ts`: each migration case's golden up script, and its down,
  replay statically to the other side's structure.
- `tests/replay.test.ts`: source order, locations in combined documents, each `DROP` refusal,
  view binding, temporary copies, data statements, failure silencing and the unread forms. `libs/duckdb-driver/tests/replay.test.ts`
  runs the same rules on the native engine.
- `tests/conformance.test.ts`: `captureIsolation` at module load, `grammarConformance` over a
  corpus covering every rule (each attribute, constraint and statement member, the name classes,
  `expression`, `query`, `createView`, `typeName` and `schema` with every fixture), the fixture directories (rejected
  files fail; out-of-scope ones fail committed without mentioning an extension; invalid ones
  starting with `-- server-refused:` parse and map to the model instead), fixed-point
  formatting, `modelConformance` over the valid fixtures (`tests/conformance/corpus.ts`,
  unpublished export `./conformance`) with the exported `dialect` record, and
  `assertIndependent` over `grammar` and two
  `duckdbGrammar()` instances.
- `tests/database.test.ts`: `main` and declared schemas, reserved schema names, folded keys with
  kept names and case-only references, folded expression names, duplicates, primary-key
  `NOT NULL`, column-to-table constraint mapping, foreign-key targets, `nextval`/`currval`,
  equal models for decimal and alias spellings, field order, the written text, indexes (terms,
  per-schema names, unknown tables and columns, written text), and every `fromDatabaseSchema`
  refusal.
- `tests/types.typecheck.ts` (compile only): the published codecs' AST types, the grammar fields,
  that the member records cover exactly their AST tags, and that the semantic primitive table
  covers exactly `PrimitiveTypeName`.
- `tests/semantic-column-type.test.ts`: every primitive name, from the model and JSON-restored;
  decimals including `(38,0)` and `(38,38)`; `ENUM`; nested types to depth three with nullable
  elements; `duckdb.type.opaque` messages with Decision 6 paths in path order; and
  `duckdb.type.invalid` (unknown facts) for `null` and every refused value.
- `tests/semantic-columns.test.ts`: from SQL through `toDatabaseSchema`, nullability, default
  kinds, every row of the literal and function tables of `tests/native/semantic.ts` (usable, and a
  counterpart that is not), defaults that store a value the model does not prove, literal and
  map-key edge cases, the write-policy table, and `duckdb.column.conflicting-generation` on
  hand-written models.
- `tests/semantic-schema.test.ts`: keys from constraints and unique indexes, every
  `duckdb.key.*` and `duckdb.foreign-key.*` code (permutation and type mismatch included, the
  others on hand-written models), `duckdb.relation.search-path`, `duckdb.view.unsupported`, and
  resolution stable under JSON restoration of the model.
- `tests/package.test.ts`: the dependencies (codec, core and effect only), the devDependencies
  (conformance, tsdown and the exact `@duckdb/node-api` pin), the entry points, the root exports
  (`resolveSemanticSchema` included), the `dialect` record's members (Decision 6 plus the required
  `resolveSemanticSchema`, only `main` in `emptyDatabaseSchema`), the `./conformance` corpus, and no
  import of another dialect package.
- `tests/migration.test.ts` (no engine): one `tests/fixtures/migrations/unsupported/<case>/`
  per diagnostic code (`before.sql`, `after.sql` or `after.json` with `{ sql, merge }`, optional
  `decisions.json`, `expected.json`), `EncodeError` for unwritable models, ordering assertions
  for phases 1 to 13, phase 1 guards of an up and a down with their labels, each rebuild reason, the closure over a child, a grandchild and a
  self-reference, renamed foreign-key holders, the copy columns and casts, the empty plan,
  warnings and the
  envelope, every statement kind of the encoder, and no forbidden form in the scripts of the
  valid fixtures. `tests/workflow.ts` plans migrations as the CLI does.
- `tests/canonical.test.ts`: the reductions of the canonical model, its refusals, stability
  under JSON restoration for every valid fixture, and `liveDataType` both ways.
- `tests/fixtures/schema/`: `valid/` (10 files: schemas, scalar and nested-type columns, keys,
  foreign keys, checks and generated columns, names and case, empty statements, indexes, views
  across schemas), `rejected/invalid/` (22, refused by DuckDB; the 4 marked `-- server-refused:`
  are accepted by the parser and the model) and `rejected/out-of-scope/` (57, accepted by DuckDB
  and refused by the parser; `view-*` and `query-*` cover every view and query refusal). Expressions in valid fixtures name columns in lower case, since the model folds
  them and `duckdb_indexes().expressions` keeps the written spelling.
- `tests/native.test.ts`: native item 1 (`version()` is `v2.0.1`, `preserve_identifier_case` is
  `preserve_case`, `enable_legacy_parser` is false or absent), native item 2
  (`duckdb_keywords()` equals `src/lexer/keywords.ts` per category), item 3 (valid and
  out-of-scope fixtures execute, invalid ones fail), item 4 (each valid fixture and its formatting
  give equal `tests/native/catalog.ts` snapshots of `duckdb_schemas/tables/columns/constraints/
  indexes/views()` on two fresh instances, internal objects excluded, `duckdb_tables().sql`
  included), item 5 (each valid fixture and the statements of its JSON-restored model give equal
  snapshots, `duckdb_tables().sql` excluded since it keeps key placement and `duckdb_views().sql`
  since it keeps name spellings; view columns stay), item 6 (`data_type` of every valid fixture
  table column equals `formatDataType(toDataType(type))`), a check that instances are not shared,
  probes P1–P16 (`tests/native/probes.ts`; P12 records `duckdb_views().sql` renderings, view
  column names and FROM lookup, and compares `duckdb_views()` for each valid fixture and its
  formatting; P7 and P9 assert
  declared constraint names, placement and the foreign-key outcomes; P10 the keys on nested types
  and expressions, and that the model accepts the server-refused ones; P14 the name spaces; P8 compares `data_type` with the codec's spelling for 34 types; P11 evaluates each
  adjacent precedence pair in both groupings and 13 chaining cases), and the configuration paths.
  `tests/native/migrations.ts` adds ADR 0014 Decision 8 items 1 and 2: each valid fixture
  migrates empty → fixture → empty, statement by statement inside one transaction, and each state
  has the catalog snapshot and live canonical model of a fresh build (`fromDatabaseSchema` of the
  JSON-restored model) or of an empty database. Pair cases in `tests/fixtures/migrations/<case>/`
  (whole objects, and one per in-place row: `add-column`, `drop-column`, `rename-column`,
  `set-data-type`, `defaults`, `not-null`, `add-keys`, `indexes`, `rename-table`, most with a
  table that has an index and one that has none, and `nested-struct`, `nested-collections`,
  `nested-enum-union` for fact 5, and one `rebuild-*` case per rebuild trigger: `generation`,
  `column-order`, `dropped-constraints`, `added-constraints`, `retyped-key`, `closure` (a heavy
  change of a referenced table over a child with a self-reference and a grandchild) and
  `renames` (of a table holding a foreign key and of a referenced table); each `check.sql`
  checks rows and foreign-key links, then drops every parent after its children, which a
  corrupted parent record would refuse (fact 4)) compare the up script with the golden
  `expected.sql` (written when missing; `UNCUTSQL_UPDATE_GOLDEN=1` rewrites it), run it on the
  seeded before database, compare the state with a fresh after build and run `check.sql`. Each
  `fails-*.sql` of a case adds rows that a data-dependent change refuses: the up script must
  fail, and after `ROLLBACK` the catalog snapshot is unchanged. When
  core's `planDownMigration` reverses the up and lowering accepts the down, the down runs after
  the up and must give the fresh before state; a down with drop guards runs without `seed.sql`,
  whose rows the up may carry into guarded columns. Native guard tests show that a table guard
  and a column guard abort the transaction with their message on data, leaving the catalog
  unchanged after `ROLLBACK`, and pass on an empty table or an all-`NULL` column. The test reads the
  live canonical model itself; the driver's `inspect.ts` replaces it in slice 6.
  `tests/native/semantic.ts` adds ADR 0015 probes P33–P36 and P44: integer bounds taken from the
  resolver's table, decimal and real values, temporal infinities and `24:00:00`, nested NULLs,
  map keys, array length and struct fields, `ENUM` members (a case variant is refused), all read
  back as `VARCHAR`, and the `getRowObjectsJS()` value of every Decision 2 type. Probes P37–P40
  check omission and explicit NULL, the literal table (each usable default stores its value, each
  counterpart creates and fails at insert, and conservative defaults store), each function pair,
  and generated-column refusals; P37 and P40 also compare `is_nullable` with the resolver.
  P41–P43 check NULLs under `UNIQUE`, unique-index enforcement, refused nested-type keys,
  foreign-key eligibility and type pairs, and unqualified name resolution in `main`.

**Native engine** (`tests/native/engine.ts`, unpublished export `./native-testing`). DuckDB
2.0.1 runs in-process through the `@duckdb/node-api` `2.0.1-r.1` devDependency. Its native
library comes from the platform's `@duckdb/node-bindings-<os>-<cpu>` optional dependency, about
63 MB, pinned by `pnpm-lock.yaml`. After `pnpm install` the tests run offline, with no server,
container or download.

- `withInstance(body)` opens a fresh `:memory:` instance with `autoinstall_known_extensions` and
  `autoload_known_extensions` set to `false`, and closes it afterward. Two checks never share an
  instance, and no check loads or downloads an extension.
- `UNCUTSQL_DUCKDB` unset or empty runs the native tests. `UNCUTSQL_DUCKDB=off` skips them with
  the reason "UNCUTSQL_DUCKDB=off: native DuckDB tests are disabled (unset it to run them)". Any
  other value is a configuration error. The runner and release checks never set `off`.
- If the bindings cannot load, for example when the optional platform dependency is missing,
  every native test fails. The error says to reinstall with the optional dependency or to set
  `UNCUTSQL_DUCKDB=off`. Native tests never skip on their own.
- **Changing the pin:** update `@duckdb/node-api` and `pinnedVersion` together, re-run the
  probes, and record the results in `docs/dialects-poc.md`.

## Boundaries

A JSON-restored model with `externals` (ADR 0024) is refused by name in `fromDatabaseSchema` and in
lowering of either model (`UnsupportedExternal`). So are `extensions` and `externals.extensions`
(ADR 0026, `UnsupportedExtension`).

`scripts/check-codegen-boundaries.ts` lists `duckdb` with `codec`, `conformance` and `core`. Its
`src/` may not import `@duckdb/*` or `duckdb`, and `conformance` stays client-free. Only
`tests/` imports `@duckdb/node-api`.

## Breaking changes

- SCR-07-1: an unread statement's parse error is "The … statement at <line>:<column> is not
  supported yet", instead of "… (other statements are not supported)". A statement with a
  diagnostic is no longer applied, so errors that followed from it are no longer reported.
  `StatementMember` gains `verb`, and `Statement` six members.
- SCR-07-3: `Statement` gains `CreateTemporaryTable`, `Guard` and `Insert`;
  `DuckdbStatementMembers` gains `INSERT` and `SELECT`, and `TABLE` also writes
  `CreateTemporaryTable`; `dialect` gains `normalizeSchema`. `DROP` writes a name in `temp`
  quoted. Unread `INSERT` and `SELECT` forms keep the "not supported yet" message.
- PGA-04-9: `resolveSemanticSchema` gives `ENUM`, also nested, a `text` domain with `values`, so
  generated types become literal unions ([opt-out](../../docs/codegen.md#enum-columns)).
