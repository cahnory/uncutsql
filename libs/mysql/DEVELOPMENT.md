# @uncutsql/mysql — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Bidirectional MySQL schema syntax codecs, built on `@uncutsql/codec` and Effect.

**Scope.** The schema subset of MySQL 8.4 LTS, as decided in
[ADR 0009](../../docs/adr/0009-mysql-schema-subset.md). This package has no database-driver
dependency. It exports the `dialect` record of
[ADR 0010](../../docs/adr/0010-mysql-migrations-and-driver.md) (see [Dialect record](#dialect-record)).

The schema subset of ADR 0009 is complete. The package provides the trivia codec and the lexical layer of
[ADR 0009, Decision 3](../../docs/adr/0009-mysql-schema-subset.md) in `@uncutsql/mysql/tokens`.
Names keep their source spelling and are written bare only when plain ASCII and not a MySQL 8.4
keyword. The keyword list is checked against the server's `INFORMATION_SCHEMA.KEYWORDS` from
DIA-10-7 on.

## Progress at a glance

**Checked means implemented within the stated limits, not complete MySQL conformance.**
The checklist follows the DIA-10 slices of [ADR 0009](../../docs/adr/0009-mysql-schema-subset.md).

- [x] 1. DIA-10-2, package scaffold and trivia: whitespace, `#` and `--` line comments and
      non-nesting `/* */` block comments. `/*!…*/` version comments and `/*+…*/` optimizer hints
      are committed errors.
- [x] 2. DIA-10-3, lexical layer: bare and backtick names, MySQL 8.4 keywords, `'…'` strings with
      the default `sql_mode` escapes, numbers and the subset's operators. `"…"`, introducers,
      hexadecimal and bit literals, variables, adjacent strings, digit- and `$`-leading names,
      non-BMP names and the operators outside the subset are committed errors.
- [x] 3. DIA-10-4, type names and the charset table: the closed type list with its accepted
      spellings, one canonical spelling, model values with defaults and ranges, and the
      `utf8mb4`/`utf8mb3`/`latin1`/`ascii` collation table with canonicalization. Deprecated and
      out-of-scope types and attributes are named committed errors; `CHARACTER SET binary`,
      unknown charsets, mismatched collations and a charset on a non-string type are diagnostics.
- [x] 4. DIA-10-5, expressions and the first assembly: the expression subset over the manual's
      precedence levels, `CAST` with its own cast-type list, and `mysqlGrammar()`. The root entry
      point exports `grammar`, `expression` and the AST types. Subqueries, row constructors,
      `INTERVAL`, the special-syntax functions, `MATCH`, `REGEXP`, `SOUNDS LIKE`, `MEMBER OF`, the
      `BINARY` operator, JSON operators, window functions, variables and parameters are named
      committed errors. Where MySQL's grammar groups level-11/12 operators differently from its
      table (`a = b IN (1)`, `a BETWEEN 1 AND 2 = b`, `a LIKE b + c`), parentheses are required.
- [x] 5. DIA-10-6, CREATE DATABASE, CREATE TABLE and the schema document, with grammar
      conformance: column attributes (the three `DEFAULT` forms, `ON UPDATE`, `AUTO_INCREMENT`,
      `CHECK`, keys, generated columns), `PRIMARY KEY`, `UNIQUE`, named `INDEX`/`KEY`,
      `FOREIGN KEY` and `CHECK` elements with prefix and functional key parts, and the `ENGINE`
      (InnoDB only), charset and collation options. The root entry point exports
      `createDatabase`, `createTable` and `schema`. Inline `REFERENCES`, unnamed indexes and every
      other out-of-scope form of ADR 0009 Decision 4 are named committed errors.
- [x] 6. DIA-10-7, native harness against a pinned MySQL 8.4.13.1: version and settings check,
      keyword and collation tables against `INFORMATION_SCHEMA`, acceptance oracle over the
      fixtures and formatting fidelity by catalog snapshot (`tests/native.test.ts`).
- [x] 7. DIA-10-8, model: `toDatabaseSchema` and `fromDatabaseSchema`. Databases are namespaces
      and the `schema` of their objects; unqualified objects have none. Column, index and
      constraint keys fold ASCII letters. Case-only collisions and case-only reference
      mismatches, undeclared and system databases, nullable primary keys, misplaced or repeated
      `AUTO_INCREMENT` and duplicate `CHECK`/`FOREIGN KEY` names are diagnostics. Charset pairs
      are canonical and inherited column ← table ← declared database. `UNIQUE` and `INDEX`/`KEY`
      elements are indexes, with MySQL's derived name for an unnamed `UNIQUE`. Model conformance
      and native model fidelity pass.
- [x] 8. DIA-10-9, indexes: `CREATE [UNIQUE] INDEX name ON [db.]table (key_part, …)`, exported
      as `createIndex`, with `FULLTEXT`, `SPATIAL`, `USING`, index options and
      `ALGORITHM`/`LOCK` as named errors (`USING` superseded by PGA-08-11-b, see "Index types"
      below). Column `UNIQUE`, table-level `UNIQUE`/`INDEX`/`KEY` and
      `CREATE INDEX` give one `DatabaseIndex` each, equal for equal declarations. Unnamed `UNIQUE`
      keys are named in declaration order from the declared column spelling, as the server does.
      Unknown target tables, case-only target mismatches, duplicate names and `PRIMARY` as an
      index name are diagnostics.
- [x] 9. DIA-10-10, views: `CREATE VIEW [db.]name [(column, …)] AS query`, exported as
      `createView`, and the view query, exported as `query` (SELECT cores, `INNER`/`CROSS`/
      `LEFT`/`RIGHT` joins, `WHERE`, `GROUP BY`, `HAVING`, set operators, `ORDER BY`, `LIMIT`;
      `LIMIT m, n` is written `LIMIT n OFFSET m`). The Out forms are named errors, as are an
      unaliased result expression (MySQL names it after its source text) and a join after a
      `JOIN` without `ON`/`USING` (MySQL nests it). Views share the table name space, may read
      any declared database, and `fromDatabaseSchema` writes them in dependency order.
      (`SQL SECURITY` and `WITH [CASCADED | LOCAL] CHECK OPTION` superseded by PGA-08-11-c, see
      "View characteristics".)
- [x] 10. DIA-10-11, closure of the schema subset: the native suite passes (100 checks), and the
      core, package and client greps of ADR 0009 are empty. Lowering with implicit commits, the
      driver, semantic resolution and the language service need follow-up ADRs.

Migrations follow the slices of [ADR 0010](../../docs/adr/0010-mysql-migrations-and-driver.md)
Decision 10.

- [x] 1. DIA-10-14, derived names, supporting indexes and the canonical form: `constraintNames`
      (`<table>_chk_<n>`, `<table>_ibfk_<n>`), `renamedConstraintName`, `supportIndexes`,
      `longDerivedNames`, `derivedNameCollisions`, `physicalTable` and
      `canonicalDatabaseSchema(model, defaults)`. Derived `UNIQUE` names account for foreign
      keys' generated keys, and `toDatabaseSchema` reports `DuplicateIndex`,
      `ReservedIndexName` and `FormDependentIndexName` for them. The server assigns the same
      names for every valid fixture and refuses the reported schemas
      ([record](../../docs/dialects-poc.md#dia-10-14-derived-names-supporting-indexes-and-the-canonical-form)).
- [x] 2. DIA-10-15, plan, encoder and whole-object lowering: `lowerMigration` creates, alters and
      drops databases, creates and drops whole tables (explicit names, supporting indexes,
      foreign-key order) and views, and `encodeMigration` writes the script below. Table
      alterations, renames and drop guards fail with the temporary `UnsupportedAlteration`
      ([record](../../docs/dialects-poc.md#dia-10-15-plan-encoder-and-whole-object-lowering)).
- [x] 3a. DIA-10-16, table renames, columns and indexes: one `RENAME TABLE`, then one
      `ALTER TABLE` per table that adds (with `FIRST`/`AFTER`), drops, renames, modifies and
      moves columns and adds, drops and renames indexes, with the views over changed tables
      recreated. `AlterAction` gains `ChangeColumn` for a renamed column that also changes or
      moves. `UnsupportedGeneratedChange` and `DanglingColumnReference` are reported
      ([record](../../docs/dialects-poc.md#dia-10-16-table-renames-column-changes-and-index-changes)).
- [x] 3b. DIA-10-17, charsets: a charset or collation change is a `MODIFY COLUMN` naming both,
      a changed table pair a `DEFAULT CHARACTER SET … COLLATE …` last in the statement, with
      the inheriting columns modified explicitly; `CONVERT TO CHARACTER SET` is never written.
      A lost pair gives `UnresolvedCharset`, another table option `UnsupportedTableOption`, and
      a narrowing charset `TypeConversion`
      ([record](../../docs/dialects-poc.md#dia-10-17-charset-and-collation-changes)).
- [x] 4. DIA-10-18, constraints, drop guards and the `dialect` export: primary-key, `CHECK` and
      foreign-key changes follow the physical constraint set, with foreign keys dropped in
      phase 4 and added in phase 9, renumbered and renamed names recreated with
      `ConstraintRecreated`, and `IncompatibleForeignKey`. Drop guards are the first
      statements. `UnsupportedAlteration` is gone, and the package exports `dialect`
      ([record](../../docs/dialects-poc.md#dia-10-18-constraints-drop-guards-and-the-dialect-record)).
- [x] 5. DIA-10-30, closure (ADR 0010 slice 10): the four greps are empty (core has no `mysql`,
      `charset` or `collation` token; `libs/mysql/src` imports no client; `libs/mysql` names no
      derived dialect; the CLI names no MySQL package), and the native suites pass
      ([record](../../docs/dialects-poc.md#dia-10-30-closure)).

Semantic resolution follows the slices of [ADR 0011](../../docs/adr/0011-mysql-semantic-resolution.md)
Decision 8.

- [x] 1. DIA-10-19, column types: `resolveColumnType` maps every type name to its ADR 0011 domain
      (exact signed and unsigned integer bounds, `decimal` bounds, `boolean` as advisory `tinyint`,
      `time` as `opaque` with `mysql.type.opaque`, invalid types with `mysql.type.invalid`), and
      native probes 1 to 5 pass. The resolver is not exported yet
      ([record](../../docs/dialects-poc.md#dia-10-19-semantic-column-types)).
- [x] 2. DIA-10-20, column facts: `resolveTableColumns` gives nullability (`AUTO_INCREMENT`
      implies NOT NULL), default kinds, usable defaults under the insert-time rule, write
      policies, computed storage and `mysql.column.conflicting-generation`, and native probes 6
      to 13 pass ([record](../../docs/dialects-poc.md#dia-10-20-column-facts)).
- [x] 3. DIA-10-21, keys, foreign keys and views: `resolveSemanticSchema`, exported from `.`,
      gives keys from the primary key and unique column indexes, foreign keys against
      same-order eligible keys across databases with the `mysql.foreign-key.*` errors, views as
      `unsupported` and `mysql.relation.default-database` for qualified relations; native probe
      14 passes ([record](../../docs/dialects-poc.md#dia-10-21-keys-foreign-keys-views-and-the-semantic-schema)).
- [x] 4. DIA-10-22, dialect wiring: the `dialect` record carries `resolveSemanticSchema` as a required
      member, and the CLI reaches it by path in a test
      ([record](../../docs/dialects-poc.md#dia-10-22-dialect-wiring)).
- [x] 5. DIA-10-23, demo and closure: `apps/demo/examples/codegen-mysql` generates Kysely types
      and Effect SQL models with the unchanged mapper and generators, and the four invariant-9
      proofs hold ([record](../../docs/dialects-poc.md#dia-10-23-codegen-demo-and-closure)).
- [x] ADR 0011 follow-up, allowed values (PGA-04-9): `enum` is `text` with its members as
      `values`; `set` stays plain `text`
      ([record](../../docs/postgresql-adoption.md#pga-04-9--allowed-values-in-the-semantic-contract)).

Family hooks follow the slices of ADR 0012 (`docs/adr/0012-*.md`) Decision 8. This file names no
derived dialect, so `rg -i` over `libs/mysql` for one finds nothing.

- [x] 3. DIA-11-4, per-assembly trivia and tokens: the `trivia` hook of `mysqlGrammar`, below
      ([record](../../docs/dialects-poc.md#dia-11-4-per-assembly-trivia-and-tokens)).
- [x] 4. DIA-11-5, the `lexicon`, `typeNames`, `castTypes` and `keyParts` hooks, and
      server-neutral grammar messages, below
      ([record](../../docs/dialects-poc.md#dia-11-5-grammar-hooks-and-neutral-messages)).
- [x] 5. DIA-11-9, model profile (slice 6, part 1): `mysqlModel(profile)` with the `charsets`,
      `constraintNameScope` and `usableKeyPart` fields, and server-neutral model messages, below
      ([record](../../docs/dialects-poc.md#dia-11-9-model-profile)).
- [x] 6. DIA-11-11, lowering profile (slice 7, part 1): `mysqlLowering(profile)` with the
      `derivedNames`, `renameRule`, `dropTables`, `scriptHeader` and `model` fields, and
      server-neutral lowering messages, below
      ([record](../../docs/dialects-poc.md#dia-11-11-lowering-profile)).
- [x] 7. DIA-11-12-b, drop-check form (slice 7, part 2): `mysqlLowering(profile)` with the
      `dropCheck` field, below
      ([record](../../docs/dialects-poc.md#dia-11-12-b-drop-check-form-hook)).
- [x] 8. DIA-11-14-a, omitted-action form (slice 9 prerequisite)

## Grammar hooks

`mysqlGrammar(overrides?)`, exported from `.`, builds MySQL 8.4's grammar without overrides.
Each hook receives MySQL's data and returns the replacement; the assembly
(`assembleMysqlGrammar(rules, overrides)`) builds every rule that reads the data from the
replacement. Nothing is mutated or registered, and hooks never name a target.

- `trivia: (base: MysqlTrivia) => MysqlTrivia`. `MysqlTrivia` is `{ rejected: { prefix, message }[] }`:
  openings that are not skipped but rejected with a committed error carrying `message`, checked
  in order before the other rules. `#`, `-- `, non-nesting block comments and the unterminated
  block-comment error are fixed. `mysqlTrivia` rejects `/*!` and `/*+`. The result is copied
  and frozen when the grammar is built; an empty prefix throws a `TypeError`.
- `lexicon: (base: MysqlLexicon) => MysqlLexicon`. `base` is the frozen `mysqlLexicon`. The
  result is folded to upper case and copied; every name of the grammar (`mysqlNames`) and the
  expression members read the copy, and `grammar.lexicon` is its frozen copy.
- `typeNames: (base: MysqlTypeNameMembers) => MysqlTypeNameMembers`. The record maps each
  lower-case first word to `{ _tag: "Type", name }` (the canonical `TypeNameKey` it reads as)
  or `{ _tag: "Rejected", message }` (a committed error at the word).
  `mysqlTypeNameMembers()` holds MySQL's spellings and its rejected words (`bit`, `serial`,
  spatial types, …). A word left out is not a type name (an uncommitted error). Parameters
  follow from the canonical name. A form that reads as a name no `Type` member has
  (`FLOAT(30)` as `double`, `CHAR VARYING` as `varchar`) is a committed error
  "`NAME` is not supported", and encoding writes only those names. The result is copied and frozen.
- `castTypes: (base: MysqlCastTypes) => MysqlCastTypes`. `MysqlCastTypes` maps each
  `CastTypeName` to its parameters (`none`, `length`, `fsp`, `precision`, `precisionScale`,
  `integer`); every key is optional, and a name left out is refused when read and written.
  Every `CAST` reads the result: expressions, `CHECK`, defaults, generated columns, functional
  key parts and views.
- `keyParts: (base: MysqlKeyPartMembers) => MysqlKeyPartMembers`. The members are
  `Column: Codec<ColumnKeyPart>` (`column [(length)]`) and `Expression:
  Codec<ExpressionKeyPart>` (`(expr)`), tried in record order from the first token of the key
  part; the key part reads and writes `ASC`/`DESC`. One key-part list, built from the result,
  is read by `PRIMARY KEY`, `UNIQUE`, `INDEX` and `CREATE INDEX`.
  `rejectingMember(member, message)`, exported from `.`, reads what `member` reads and fails
  with a committed error at its start; writing it fails with `message`.
- `columnAttributes: (base: MysqlColumnAttributeMembers) => MysqlColumnAttributeMembers`. The
  column attribute members, tried in record order from the attribute's first token. `Check`
  reads `CHECK (expr)`; `ConstraintCheck` reads `CONSTRAINT [symbol] CHECK (expr)` and writes
  every check that has a `constraint`, so `rejectingMember(base.ConstraintCheck, …)` refuses
  the prefix on decode and encode. The result is copied and frozen; `grammar.columnAttributes`
  is that copy.
- `columnCombinations: (base: MysqlColumnCombinations) => MysqlColumnCombinations`. A list of
  `MysqlColumnCombination` functions, `(preceding, next) => string | undefined`: given the
  attributes already read in one column definition and the next one, a refusal's expected-text
  or `undefined`. Every column definition applies all of them to each attribute: a refusal is a
  committed error at the attribute, and encoding fails with `Expected <text>`. MySQL's list
  holds one rule, `GENERATED ALWAYS AS directly after the type`. The result is copied and
  frozen.
- `dropConstraint: boolean` (SCR-06-5). Whether `ALTER TABLE` reads `DROP CONSTRAINT name`
  (`DropConstraint`); MySQL's grammar names it as not supported yet and refuses to encode it.
- `indexTypes: (base: MysqlIndexTypes) => MysqlIndexTypes` (PGA-08-11-b, ADR 0021). Maps
  `BTREE` and `HASH` to `{ _tag: "Accepted" }` or `{ _tag: "Rejected", message }`. Every
  `PRIMARY KEY`, `UNIQUE`, `INDEX` and `CREATE INDEX` reads it; MySQL's refuses `HASH` with
  `USING HASH (InnoDB in MySQL builds a BTREE index and does not keep the type)`, and encoding a
  refused type fails with the same message. The internal `familyGrammar` (`src/grammar.ts`)
  accepts both, for the writers shared by the family: `migration/encode.ts` and the read-back of
  `fromDatabaseSchema`. Which types a target writes is the model profile's `indexTypes`.

Tests: `tests/grammar-hooks.test.ts`. One neutral derivation per hook: a reserved `WIDGET`,
type names without `json` and with a rejected `gadget`, cast types without `json` and with a
bare `FLOAT`, key parts that refuse expressions, a refused `CONSTRAINT` before a column CHECK,
and combination rules that refuse `NULL`, `NOT NULL` and `PRIMARY KEY` after a generated column
or a second column CHECK. It checks propagation into CREATE TABLE, CREATE INDEX, CAST, views and
the document, committed positions, encoding, frozen inputs and independence from the default
grammar.

How the trivia reaches every token:

- `mysqlTokens(trivia)` (`codecs/lexical.ts`) builds the token record: `trivia`, `lexeme`,
  `keyword`, `punctuation`, `operator`, `stringValue`, `numberValue`, `quotedName`, `callee`,
  `tokenStart` and `rejectAt`.
- `mysqlSyntax(tokens)` (`codecs/syntax.ts`) adds the clauses built from tokens: parentheses,
  `phrase`, `rejectForms`, `integer`, `charsetName`, `optionName`, `now`, `decodeTableName`
  and `nameList`.
- The assembly builds one syntax record and passes it to every factory: in the `lexical`
  records of the expression members and elements, in the rule records of statements and
  queries, and as a parameter elsewhere. `expressionFamily`, `statementRule` and `schemaRule`
  take the trivia codec.
- No codec under `src/codecs` is built at module level from tokens. The token-free helpers stay
  in `create-table/clauses.ts` and `@uncutsql/codec`, which also holds the expression engine
  (`precedenceClimbing`) that `expression/expression-family.ts` binds to MySQL's levels.

The `./tokens` exports keep their names, types and behavior as MySQL's default instances
(`trivia`, `skipMysqlTrivia`, `lexeme`, `keyword`, …). The entry point adds `mysqlTrivia`,
`triviaCodec`, `triviaSkipper`, `copyTrivia`, `mysqlTokens` and the `MysqlTrivia`,
`MysqlTriviaRejection` and `MysqlTokens` types. `mysqlNames(lexicon, tokens?)` takes MySQL's
tokens by default. Tests: `tests/trivia-hook.test.ts`, with a neutral derivation that rejects
`/*X!`.

**Breaking changes (internal modules only).** No package entry point lost an export or changed
a type incompatibly; `.` adds `mysqlGrammar` and the `MysqlGrammarOverrides`, `MysqlTrivia` and
`MysqlTriviaRejection` types. Inside `src/codecs`:

- `type-name.ts` no longer exports `integer` or `charsetName`, which are fields of the syntax record;
- `typeName(syntax?)`, `castTypeRule(castTypes, syntax?)` and `mysqlNames` default to MySQL's
  tokens, and `rejectedSubqueries(syntax)` requires them;
- `expression/members.ts` no longer exports `tokenStart` or `rejectAt`, and `infix` and
  `rejectedInfix` take the tokens first;
- `ExpressionRules` gains `trivia`. `ExpressionLexical`, `ElementLexical` and the rule records
  of statements and queries gain `syntax`. `columnAttributeRule`, `tableElementRule`,
  `tableOptionRule`, `mysqlTableOptionMembers`, `tableReferenceRule`, `queryBodyRule` and
  `orderTermRule` take it as a parameter;
- `rowCount` became `rowCountRule(syntax)`, and `rejectedIndexType` and `rejectedIndexOptions`
  became `indexForms(syntax)`, `rejectedEnforcement` a function of the syntax record.

Messages are unchanged.

**Breaking changes of DIA-11-5 (internal modules only).** `.` adds `rejectingMember` and the
`MysqlLexicon`, `MysqlTypeNameMembers`, `TypeNameMember`, `MysqlCastTypes`, `CastParameters` and
`MysqlKeyPartMembers` types. Inside `src/codecs`:

- `typeName(members?, syntax?)` takes the member record first;
- `MysqlCastTypes` keys are optional, and `mysqlCastTypes()` returns the complete record;
- `keyPartList(members, syntax)` takes the key-part members, and
  `mysqlTableElementMembers(lexical, keyParts)` the assembly's key-part list.

**Breaking changes of DIA-11-6 (internal modules only).** `.` adds the
`MysqlColumnCombination` and `MysqlColumnCombinations` types. `MysqlColumnAttributeMembers`
gains `ConstraintCheck`, so a hand-built member record needs it. Inside
`src/codecs/create-table/column-attributes.ts`:

- `columnAttributeRule(members, syntax)` no longer takes `names`;
- `ColumnDefinitionRules` gains `combinations`, and `mysqlColumnCombinations()` returns MySQL's
  list.

Messages are unchanged.

**Changed messages (DIA-11-5).** Grammar messages name the subset or the server, not MySQL
(ADR 0012 Decision 4). Model and lowering messages are unchanged.

| Where                                | Before                                                                                                             | After                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `lexer/trivia.ts`                    | version comments are not supported: MySQL executes their content                                                   | version comments are not supported: the server executes their content                                                |
| `lexer/trivia.ts`                    | optimizer hints are not supported: MySQL applies their content                                                     | optimizer hints are not supported: the server applies their content                                                  |
| `lexer/strings.ts`                   | double-quoted text is a string in MySQL's default sql_mode and an identifier under ANSI_QUOTES; write '…' or \`…\` | double-quoted text is a string or an identifier depending on the server's sql_mode (ANSI_QUOTES); write '…' or \`…\` |
| `lexer/strings.ts`                   | names that start with $ are deprecated in MySQL 8.4: quote them                                                    | names that start with $ are not supported unquoted in the subset: quote them                                         |
| `lexer/operators.ts`                 | deprecated logical OR in MySQL: use OR, or CONCAT for strings                                                      | logical OR (\|\|) is not supported: use OR, or CONCAT for strings                                                    |
| `lexer/operators.ts`                 | deprecated logical AND (&&) in MySQL: use AND                                                                      | logical AND (&&) is not supported: use AND                                                                           |
| `create-table/column-attributes.ts`  | MySQL 8.4 parses and ignores inline REFERENCES; use a FOREIGN KEY table constraint                                 | inline REFERENCES is not supported (servers ignore or apply it differently): use a FOREIGN KEY table constraint      |
| `expression/expression-family.ts`    | parentheses (MySQL does not apply this operator to the expression before it)                                       | parentheses (the server does not apply this operator to the expression before it)                                    |
| `query/from.ts` (encoding)           | A join without ON or USING must be the last join: MySQL nests a later join into it                                 | A join without ON or USING must be the last join: the server nests a later join into it                              |
| `query/query.ts` (encoding)          | MySQL has no OFFSET without LIMIT                                                                                  | OFFSET is not supported without LIMIT                                                                                |
| `query/result-columns.ts`            | … without AS alias (MySQL names it after its source text)                                                          | … without AS alias (the server names it after its source text)                                                       |
| `query/result-columns.ts` (encoding) | An expression column needs an alias: MySQL names it after its source text                                          | An expression column needs an alias: the server names it after its source text                                       |
| `type-name.ts` (encoding)            | Invalid MySQL type name: …                                                                                         | Invalid type name: …                                                                                                 |

`@uncutsql/mysql-driver`'s script splitter keeps its own copies of the two comment messages; the
driver-hook slice rewords them.

## Model profile

`mysqlModel(profile?)` (`src/database.ts`) returns `{ toDatabaseSchema, fromDatabaseSchema,
normalizeSchema }`
under a `ModelProfile` (`src/model/profile.ts`, ADR 0012 Decision 4). Each field given replaces
the one of `mysqlModelProfile`; the exported `toDatabaseSchema` and `fromDatabaseSchema` are
`mysqlModel()`'s, with unchanged signatures. Instances share no state.

| Field                 | Type                                                                 | MySQL's value                                                                                                       |
| --------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `charsets`            | `CharsetTable`: `{ collations, defaults }`                           | `mysqlCharsets`: `collationCharsets` and `defaultCollations` of `model/charsets.ts`                                 |
| `constraintNameScope` | `ConstraintNameScope`: `{ names(table), scope(identity), within }`   | Named `CHECK` and `FOREIGN KEY` constraints (column checks included), scoped per database, `within: "its database"` |
| `usableKeyPart`       | `UsableKeyPart`: `(term: { column, length?, order? }) => boolean`    | No length and no `order` (`DESC`)                                                                                   |
| `renameRule`          | `RenameRule`: `(name, from, to) => string`, on `RENAME TABLE`        | `renamedConstraintName` (`model/rename.ts`)                                                                         |
| `indexTypes`          | `readonly IndexType[]`: the types kept as `mysql:using`              | `[]`                                                                                                                |
| `impliedIndexType`    | `ImpliedIndexType`: `(index, column(key)) => IndexType \| undefined` | `() => undefined`                                                                                                   |

`supportsDataStatements` and `supportsExternalTables` (both `true`) say whether the model reads data
statements and external declarations.

The static replay fields (SCR-06-5; [MariaDB's values](../mariadb/DEVELOPMENT.md#static-replay-adr-0036-s6-5)):

| Field                   | Type                                         | MySQL's value                                     |
| ----------------------- | -------------------------------------------- | ------------------------------------------------- |
| `derivedNames`          | `DerivedNames`: names of unnamed constraints | `mysqlDerivedNames` (`model/constraint-names.ts`) |
| `addedNames`            | `AddedNames`: the same in `ALTER TABLE`      | `mysqlAddedNames`                                 |
| `columnChecks`          | `"constraint" \| "attribute"`                | `"constraint"`                                    |
| `dropListOrder`         | `"any" \| "childrenFirst"`                   | `"any"`                                           |
| `foreignKeyReplacement` | `"refused" \| "accepted"`                    | `"refused"`                                       |

- **`charsets`.** `collations` maps each collation to its charset and `defaults` each charset
  to its default collation; the key order of `defaults` is the order of messages' charset lists.
  A collation is taken as written, so a derived table lists an alias as its own collation; the
  only canonicalization is the shared `utf8` → `utf8mb3`. `charsetRules(table)` builds the
  resolution functions; the module-level `resolveCharsetPair`, `optionsCharsetPair`,
  `isCanonicalPair` and friends are `mysqlCharsetRules`.
- **`constraintNameScope`.** `toDatabaseSchema` reports `DuplicateConstraintName` when two names
  of `names(table)`, folded, have equal `scope(identity)`, within a table or across tables. The
  message ends `is already used in <within> by a CHECK or FOREIGN KEY`. A per-table scope that
  counts a foreign key's `index` name is a `names` function plus `scope: tableKey`.
- **`usableKeyPart`.** The only parameter of index naming (`model/indexes.ts`): whether a column
  term counts when a key covers a foreign key's generated key. `tableIndexes`, `withIndex`,
  `checkFormDependence` and `supportIndexes` take it; `supportIndexes(table, usable?)` keeps
  MySQL's rule by default, so the lowering is unchanged.
- **Index types (PGA-08-11-b, ADR 0021).** `using: { type, position }` is on `IndexElement`,
  `UniqueElement`, `PrimaryKeyElement` and `CreateIndex` exactly when written, and formats back
  where it was. One `USING` per index; `USING RTREE`, a quoted type and `PRIMARY KEY … USING
  HASH` are committed errors. `indexModel` writes a type other than `BTREE` as `options:
  { "mysql:using": type }`; `indexSyntax(table, index, indexTypes)` writes it back after the key
  parts when `indexTypes` holds it, and otherwise keeps the PGA-08-2 refusal (`has option
  mysql:using, which the subset cannot write`). `checkIndexTypes` (end of `toDatabaseSchema`)
  reports `UnsupportedIndexType` for a type the profile does not keep and for `UNIQUE … USING
  HASH` that `impliedIndexType` does not imply, and `UnsupportedIndexOrder` for `DESC` in a key
  stored as HASH. An index with `mysql:using` never covers a foreign key (`coveringTerms`), on
  every profile. `canonicalSchemaOf` adds `impliedIndexType`'s type to an index without one;
  `alterActions` compares `options ?? {}`, so a type change is a drop and add and a rename-only
  change stays `RENAME INDEX`. Changed message: "`USING BTREE | HASH` is not supported" is
  gone; `USING BTREE` parses and `USING HASH` gets the `indexTypes` hook's message. Breaking: `ModelProfile`
  has the two new fields (`mysqlModel` still takes a partial profile).
- **View characteristics (PGA-08-11-c, ADR 0021 Decisions 4 and 5).** `CreateView` has
  `security: "DEFINER" | "INVOKER"` and `checkOption: { level?: "CASCADED" | "LOCAL" }` exactly
  when written, formatted back as written. `viewModel` writes `options` with
  `mysql:sqlSecurity: "INVOKER"` and `mysql:checkOption: "CASCADED" | "LOCAL"` (a bare `WITH
  CHECK OPTION` is `CASCADED`), omitting the defaults and an empty map. `viewSyntax` writes
  `SQL SECURITY INVOKER` and always the check option level; it refuses other keys (`has option
  <key>, which the subset cannot write`) and other values (`has mysql:sqlSecurity "<value>"; the
  subset writes only "INVOKER"`, `has mysql:checkOption "<value>"; the subset writes only
  "CASCADED" or "LOCAL"`). `canonicalView` keeps non-empty `options`. A characteristics-only
  change is a `ReplaceView`, lowered as drop and create with the readers (pair case
  `view-characteristics`). `ALGORITHM`, `DEFINER` and `OR REPLACE` stay committed errors.
  Changed messages: "`SQL SECURITY` is not supported" and "`WITH [CASCADED | LOCAL] CHECK OPTION`
  is not supported" are gone; `CREATE SQL SECURITY` without `DEFINER`/`INVOKER` expects
  "DEFINER or INVOKER". The native catalog snapshot's `views` rows add `security` and
  `checkOption`.

Internal signatures: `tableModel` takes the `ModelRules` (the profile with its charset rules
built); `toDataType`, `optionsPair`, `columnSyntax`, `tableSyntax` and `namespaceStatement` take
optional `CharsetRules`, MySQL's by default (the semantic resolver still uses the default; the
lowering passes its profile's, below). `tests/model-hooks.test.ts` derives each field neutrally.

**Changed messages (DIA-11-9).** Model messages that name MySQL now name the subset or the
server. The charset lists come from the table, so MySQL's wording is unchanged.

| Where                                | Before                                                                        | After                                                                                   |
| ------------------------------------ | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `database.ts` (`fromDatabaseSchema`) | A MySQL database model declares its namespaces                                | A database model of the subset declares its namespaces                                  |
| `database.ts` (`fromDatabaseSchema`) | Database model contains triggers, which the MySQL model does not support      | Database model contains triggers, which the subset does not support                     |
| `database.ts` (`fromDatabaseSchema`) | Invalid MySQL constraint, expression or name in database model                | Invalid constraint, expression or name in database model                                |
| `database.ts` (`fromDatabaseSchema`) | Database model contains values that MySQL does not represent as given         | Database model contains values that the server does not represent as given              |
| `model/tables.ts`                    | … has options unsupported by MySQL: only …                                    | … has options unsupported by the subset: only …                                         |
| `model/tables.ts`                    | Database model contains a table identity unsupported by MySQL: …              | Database model contains a table identity unsupported by the subset: …                   |
| `model/namespaces.ts`                | Database model contains a namespace identity unsupported by MySQL: …          | Database model contains a namespace identity unsupported by the subset: …               |
| `model/views.ts`                     | Database model contains a view identity unsupported by MySQL: …               | Database model contains a view identity unsupported by the subset: …                    |
| `model/views.ts`                     | … has a column list unsupported by MySQL / … has a query unsupported by MySQL | … has a column list unsupported by the subset / … has a query unsupported by the subset |
| `model/constraints.ts`               | … constraint unsupported by MySQL (column and table)                          | … constraint unsupported by the subset                                                  |
| `model/constraints.ts`               | … has a key part unsupported by MySQL                                         | … has a key part unsupported by the subset                                              |
| `model/constraints.ts`               | … is unsupported by MySQL: it needs a key equal to its folded name, …         | … is unsupported by the subset: it needs a key equal to its folded name, …              |

## Lowering profile

`mysqlLowering(profile?)` (`src/migration/lowering.ts`) returns `{ lowerMigration,
encodeMigration, canonicalDatabaseSchema }` under a `LoweringProfile`
(`src/migration/profile.ts`, ADR 0012 Decision 4). Each field given replaces the one of
`mysqlLoweringProfile`, and `model`'s fields replace those of `mysqlModelProfile`. The exported
`lowerMigration`, `encodeMigration` and `canonicalDatabaseSchema` are `mysqlLowering()`'s, with
unchanged signatures and behavior. Instances share no state.

| Field            | Type                                                      | MySQL's value                                                                                                    |
| ---------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `derivedNames`   | `DerivedNames`: `{ check(context), foreignKey(context) }` | `<table>_chk_<n>` and `<table>_ibfk_<n>`, `n` the context's ordinal                                              |
| `renameRule`     | `RenameRule`: `(name, from, to) => string`                | `renamedConstraintName`: rewrites `<from>_chk_` and `<from>_ibfk_`                                               |
| `dropCheck`      | `"dropCheck" \| "dropConstraint"`                         | `"dropCheck"`: `DROP CHECK name`                                                                                 |
| `dropTables`     | `"multiTable" \| "perTable"`                              | `"multiTable"`: one `DROP TABLE a, b`                                                                            |
| `omittedAction`  | `"NO ACTION" \| "RESTRICT"`                               | `"NO ACTION"`: an omitted foreign-key action reads as `NO ACTION`                                                |
| `dataStatements` | `boolean`                                                 | `true`: an empty plan is the header line; a `migrate` answer or `carry` is laid out in expand, fill and contract |
| `typeChanges`    | `"guarded" \| "warned"`                                   | `"guarded"`: questions and `CHECK` guards; `"warned"`: a warning                                                 |
| `scriptHeader`   | `string`, a one-line `--` comment                         | `-- MySQL commits each statement: …` (unchanged)                                                                 |
| `model`          | `ModelProfile` (partial in `mysqlLowering`)               | `mysqlModelProfile`                                                                                              |

- **`derivedNames`.** Called in model order (column checks, then table constraints) for each
  `CHECK` or foreign key that declares no name. A `DerivedNameContext` holds `table`, the model
  `constraint` (a foreign key's `index` property is its index name), `column` (the column's
  spelling, for a column check), `ordinal` (from 1 among the unnamed ones of its kind),
  `previous` (the earlier named constraints) and `taken(name)` (a declared name anywhere in the
  table, or a name given before, folded). "The column name, else the lowest free
  `CONSTRAINT_<n>`" and "the declared name, else `index`, else `<n>`" are each a few lines.
  The names reach `constraintNames`, `physicalTable`, the plan's `CREATE TABLE` and `ADD`
  elements, renumbering, `DerivedNameTooLong` and `DerivedNameCollision`.
- **`renameRule`.** The name a live `CHECK` or foreign key has after `RENAME TABLE`;
  `(name) => name` renames nothing, so a declared `<old>_chk_x` is kept and a derived name that
  the rule leaves stale is recreated under the new one.
- **`dropCheck`.** `dropConstraint` writes each dropped `CHECK` as `DROP CONSTRAINT name`, which
  a server that rejects `DROP CHECK` accepts (ADR 0012 revision (a)). Only that
  statement form changes: the plan and the rest of the script are the same.
- **`dropTables`.** `perTable` writes phase 5 as one `DropTables` statement per table, children
  first, as `multiTable` orders its list.
- **`omittedAction`.** `"RESTRICT"` fills an absent `ON DELETE` or `ON UPDATE` in the physical set,
  which the canonical model and the foreign-key diff both read, so an omitted action equals the
  explicit one with the same action (ADR 0012 revision DIA-11-14). `"NO ACTION"` changes nothing.
- **`model`.** Lowering refuses what `mysqlModel(model).fromDatabaseSchema` refuses, resolves
  charset pairs with its table (`tableSyntax`, `columnSyntax`, `optionsPair`,
  `namespaceStatement`), builds supporting indexes with its `usableKeyPart`, and reports
  `DerivedNameCollision` per `constraintNameScope.scope`, ending `in <within>`.

Internal signatures: `src/migration/alter.ts`'s `liveConstraints`, `constraintDiff`,
`keysDroppedBy` and `alterActions` take the `LoweringRules` first; `lowerMigrationOf`,
`encodeMigrationOf`, `canonicalSchemaOf` and `physicalTableOf` are the profile forms of the
exports. `constraintNames`, `longDerivedNames` and `derivedNameCollisions` take optional
`DerivedNames` (and a `ConstraintNameScope`), MySQL's by default. `tests/lowering-hooks.test.ts`
derives each field neutrally.

**Changed messages (DIA-11-11).** Lowering messages that name MySQL now name the subset or the
server. The script header is the profile's and keeps MySQL's wording by default.

| Where                  | Before                                                           | After                                                                      |
| ---------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `lower.ts`, `alter.ts` | … has option x, which MySQL lowering does not support (only …)   | … has option x, which the subset's lowering does not support (only …)      |
| `lower.ts`             | Database x … , which a MySQL migration cannot hold; remove it    | Database x … , which a migration of the subset cannot hold; remove it      |
| `lower.ts`             | … cannot be migrated: triggers are outside the MySQL subset; …   | … cannot be migrated: triggers are outside the subset; …                   |
| `alter.ts`             | … changes from x to y, which MySQL cannot alter in place …       | … changes from x to y, which the server cannot alter in place …            |
| `alter.ts` (warning)   | … becomes AUTO_INCREMENT; MySQL replaces its 0 and NULL values … | … becomes AUTO_INCREMENT; the server replaces its 0 and NULL values …      |
| `alter.ts` (warning)   | … is recreated as y, since MySQL cannot rename a constraint; …   | … is recreated as y, since the server cannot rename a constraint; …        |
| `lower.ts` (collision) | … is another constraint's name in its database; …                | … is another constraint's name in `<within>`; … (`its database` for MySQL) |

## Dialect record

`dialect` (ADR 0010 Decision 6) is `src/dialect.ts`. Its members, one group per line:

- Identity and documents: `name` (`"mysql"`), `experimental` (ADR 0040), `parse` and `format` over the schema document ([Grammar hooks](#grammar-hooks)), `combineSchemas` (concatenation in source order).
- Model and replay: `toDatabaseSchema` and `normalizeSchema` ([Model profile](#model-profile), [Static replay: databases](#static-replay-databases-adr-0036-s6-1)), `resolveSemanticSchema` (ADR 0011), `managedSchemaRules` (`Database`, no predefined ones).
- Dependencies and externals: `schemaDependencies` (ADR 0065 Decision 1) and `supportsExternals` ([External name comparison](#external-name-comparison)).
- Migrations: `lowerMigration` and `encodeMigration` ([Lowering profile](#lowering-profile), [Migration script format](#migration-script-format)), `supportsDropGuards: true` and `typeChange` ([Type changes](#type-changes)), `fitGuard` ([Fit guard answers](#fit-guard-answers-adr-0049-decision-2)), the `migrate` layout ([Expand, fill and contract](#expand-fill-and-contract-adr-0065-decision-8)).
- Data: `supportsDataStatements: true` and `toDataFlow` ([Data statements](#data-statements-adr-0046-subset-adr-0065-decision-3), [Data flows](#data-flows)).
- Rebase: `editStatements` and `carryStatements` (ADR 0065 Decision 2.3).

It has no `emptyDatabaseSchema`, so the CLI's default empty baseline applies. `languageService` is not a member: it is exported beside `dialect` ([Language service](#language-service-adr-0065-decision-101)).

### Parser baseline (MSC-01)

Measured 2026-12-18 on darwin arm64 (Apple M5 Pro, 18 logical cores), Node 24.22.2, at base `da5c42f8` with the MSC-01 benchmark-only working-tree change. Command: `pnpm bench:dialects` with defaults, including `--mysql-tables 25`; demo iterations are 5 warm-up + 30 samples. The deterministic synthetic schema has 25 tables, 60 statements and 13,239 bytes and uses only forms parsed at this milestone.

| Operation          | Median ms | p95 ms | KB/s (median) | Stmts/s (median) |
| ------------------ | --------: | -----: | ------------: | ---------------: |
| `parse`            |    23.172 | 24.473 |         571.3 |             2589 |
| `toDatabaseSchema` |     0.300 |  0.417 |       44062.7 |           199695 |

MSC changes no parser, so its budget is **unchanged**. This remains the historical MSC-01 baseline; MYF-01 records a fresh baseline and the first MySQL parser budget below.

### Parser speed budget (MYF-01)

Baseline of the [MySQL foundations roadmap](../../docs/roadmaps/mysql-foundations.md), measured 2026-12-19 on darwin 27.2.0 arm64 (Apple M5 Pro, 18 logical cores), Node 24.22.2, at base `883de196` with the MYF-01 test/documentation working-tree change. The benchmark reported the tree as dirty; parser source is unchanged from that base. Command: `pnpm bench:dialects --runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --mysql-tables 25 --postgresql-tables 25` (the default parameters), exit 0. Demo iterations are 5 warm-up + 30 samples. The deterministic MySQL synthetic schema has 25 tables, 60 statements and 13,239 bytes.

| Operation          | Median ms | p95 ms | KB/s (median) | Stmts/s (median) |
| ------------------ | --------: | -----: | ------------: | ---------------: |
| `parse`            |    22.618 | 23.596 |         585.3 |             2653 |
| `toDatabaseSchema` |     0.290 |  0.370 |       45645.1 |           206867 |

Budget: at MYF-13, run `pnpm bench:dialects` with default parameters on the MYF-01 close commit and on the final commit, on the same machine, in the same session. Using the same MySQL synthetic input and iteration counts at both commits, the MySQL synthetic (25 tables) `parse` median and `toDatabaseSchema` median may each be at most 25% higher on the final commit (ratio at most 1.25). Record the baseline and final medians and ratios here, with the command, commits, Node version, OS and CPU. Above budget, MYF-13 does not close until the measurements are brought back within it. A later milestone that adds a MySQL benchmark row, such as `languageService.analyze`, amends this budget explicitly before using that row.

**Result at MYF-13 (2026-12-31): within budget.** `pnpm bench:dialects` (default parameters), MYF-01 close `0aec3287a` against `5fd919ca` plus the change that computes the replay's managed case keys only when a statement needs them. Node v24.22.3, darwin 25.6.0 arm64, Apple M1 Pro (10 logical cores). Three rounds in one session, all used: a commit's value is the median of its three round medians. Synthetic input 13,239 bytes, 60 statements on both sides.

| Operation          | `0aec3287a` median ms | Final median ms | Ratio |
| ------------------ | --------------------: | --------------: | ----: |
| `parse`            |                38.085 |          39.198 | 1.029 |
| `toDatabaseSchema` |                 0.465 |           0.511 | 1.099 |

### Language-service analyze speed budget (MYF-01 amendment, MYF-02)

`languageService.analyze` has a baseline and regression budget separate from parser/`toDatabaseSchema` above and from `complete` under ADR 0025 Decision 6. The analyzer baseline must identify the exact commit and working-tree state and verify that it measures the pushed bounded analyzer from `2a87b73d`, including any subsequently landed replay changes explicitly. No analyze row is valid until that baseline is recorded here and in `docs/dialects-baseline.md`.

The named inputs are `libs/mysql/tests/fixtures/schema/valid/foreign-keys.sql`, `qualified-names.sql`, `indexes.sql`, `checks.sql`, `defaults.sql`, `generated.sql` and `views.sql`; `libs/mysql/tests/fixtures/equivalence/column-actions.a.sql`, `key-actions.a.sql` and `rename-table.a.sql`; `libs/mysql/tests/fixtures/schema/rejected/invalid/trailing-comma.sql`; and deterministic `synthesizeMysql(25)`. These are explicit inputs, not a recursive fixture glob. Every row uses five warm-ups plus 30 samples and records median and p95. Correctness assertions cover stable totality, expected parse/replay diagnostic behavior, bytes and statement counts so later features cannot silently change the measurement method.

At MYF-13, each named fixture's analyze median may be at most **1.25×** the median that the baseline commit `d912d9a7` measures on the same machine, in the same session, with the same command, inputs and iteration counts (see the rule below); record its p95 and median ratio beside the new median. This ratio does not inherit ADR 0025's completion budget. `complete` keeps ADR 0025 Decision 6 independently at every approved MySQL site.

**Baseline recorded 2026-12-24.** The recorded invocation is `node scripts/bench/dialect-baseline.ts` with default `--runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --mysql-tables 25 --postgresql-tables 25`; the canonical equivalent launcher is `pnpm bench:dialects`. It exited 0 on clean HEAD `d912d9a7`; `git status --short` was empty before and after the run. Machine: darwin 27.3.0 arm64, Apple M5 Pro, 18 logical cores, Node 24.22.2. `libs/mysql/src/language-service.ts` is byte-identical to the pushed bounded analyzer at `2a87b73d` (`git diff --exit-code 2a87b73d..d912d9a7 -- libs/mysql/src/language-service.ts`); the measurement explicitly includes the subsequently landed seeded-replay changes in `database.ts` and `model/externals.ts`/`key-alterations.ts` from `5675f322`. It makes no claim about unimplemented `complete`.

| Document                                     |  Bytes | Stmts | Median ms | p95 ms |
| -------------------------------------------- | -----: | ----: | --------: | -----: |
| `schema/valid/foreign-keys.sql`              |    414 |     2 |     0.595 |  0.649 |
| `schema/valid/qualified-names.sql`           |    258 |     3 |     0.396 |  0.489 |
| `schema/valid/indexes.sql`                   |    628 |     4 |     0.818 |  0.963 |
| `schema/valid/checks.sql`                    |    244 |     1 |     0.812 |  0.931 |
| `schema/valid/defaults.sql`                  |    589 |     1 |     1.040 |  1.191 |
| `schema/valid/generated.sql`                 |    212 |     1 |     0.838 |  0.902 |
| `schema/valid/views.sql`                     |  1,352 |     8 |     2.435 |  4.557 |
| `equivalence/column-actions.a.sql`           |    327 |     4 |     0.593 |  0.661 |
| `equivalence/key-actions.a.sql`              |    724 |    10 |     1.253 |  3.320 |
| `equivalence/rename-table.a.sql`             |     54 |     2 |     0.105 |  0.136 |
| `schema/rejected/invalid/trailing-comma.sql` |     25 |     1 |     0.066 |  0.067 |
| synthetic `synthesizeMysql(25)`              | 13,239 |    60 |    22.501 | 24.976 |

The budget compares two commits on one machine, never two machines:

- The table above was measured on an Apple M5 Pro. The machine that records `docs/dialects-baseline.md` is an Apple M1 Pro, where the same work takes about 1.65 times as long (MySQL synthetic `parse`: 22.6 ms against 37 to 38 ms). A ratio between the two machines is not a regression measurement.
- Whoever checks the budget on another machine than the table's runs the baseline commit `d912d9a7` and the checked commit on that machine, in the same session, with the same command and inputs. The medians measured there for `d912d9a7` are the denominators. This is the rule that "Parser speed budget (MYF-01)" already states for `parse` and `toDatabaseSchema`.
- The 2026-12-24 rows stay, as the record of the M5 Pro. This is an analyze baseline only; ADR 0025 Decision 6 remains separate for `complete`.

**Same-session comparison (2026-12-29, Apple M1 Pro, Node v24.22.3).** Baseline `d912d9a7` against `b5ca1bf9`, `pnpm bench:dialects` with default parameters, both measured in one session on one machine; medians in ms. Full table with p95 in [dialects-baseline.md](../../docs/dialects-baseline.md#mysql-analyze-comparison-myf-02). Every ratio is at most 1.25.

| Document                                     | `d912d9a7` median | `b5ca1bf9` median | Ratio |
| -------------------------------------------- | ----------------: | ----------------: | ----: |
| `schema/valid/foreign-keys.sql`              |             1.137 |             1.090 | 0.959 |
| `schema/valid/qualified-names.sql`           |             0.919 |             0.729 | 0.793 |
| `schema/valid/indexes.sql`                   |             1.649 |             1.561 | 0.947 |
| `schema/valid/checks.sql`                    |             1.660 |             1.533 | 0.923 |
| `schema/valid/defaults.sql`                  |             2.062 |             1.907 | 0.925 |
| `schema/valid/generated.sql`                 |             1.633 |             1.529 | 0.936 |
| `schema/valid/views.sql`                     |             4.839 |             4.455 | 0.921 |
| `equivalence/column-actions.a.sql`           |             1.183 |             1.114 | 0.942 |
| `equivalence/key-actions.a.sql`              |             2.454 |             2.316 | 0.944 |
| `equivalence/rename-table.a.sql`             |             0.202 |             0.207 | 1.025 |
| `schema/rejected/invalid/trailing-comma.sql` |             0.120 |             0.112 | 0.933 |
| synthetic `synthesizeMysql(25)`              |            42.693 |            41.748 | 0.978 |

The first pair of the same session (run 1) was over the limit on `equivalence/rename-table.a.sql` at 1.268 (0.232 ms against 0.183 ms); its repeat, the table above, is within the limit on every row.

**Result at MYF-13 (2026-12-31): within budget.** Worst ratio 1.132, on `schema/valid/foreign-keys.sql`. [Full table](../../docs/dialects-baseline.md#mysql-foundations-close-myf-13).

## Language service (ADR 0065 Decision 10.1)

Every MySQL completion site is within ADR 0025 Decision 6 on the Apple M1 Pro, 2026-12-29 ([table](../../docs/dialects-baseline.md#mysql-completion-myf-02)).

- Every `ALTER TABLE` action replay models is read; no action closes a document's name graph. A
  provided `name` promises that the graph covers every token that can denote a name (ADR 0018
  Decision 1), so a rename made in another file must not miss a document.
- Column targets (`MODIFY`, `CHANGE`, `RENAME`, `DROP`, `ALTER COLUMN`) name the table as it is
  before the statement, as replay reads them: a statement can swap names or re-add a dropped one.
  `AFTER` and key lists name the table it produces.
- `CHANGE COLUMN` to a name that differs only by case declares nothing new. Index and constraint
  names are not renamable.
- `ALTER TABLE` and `RENAME TABLE` of a relation that no statement of the document declares work
  on a placeholder, with or without a context: plain keys, declarations without subject. A refused
  source (external, a name the document declares otherwise, ambiguous in the context) stays an
  occurrence. A column that only another document declares keeps the key of the names written with
  it, also after a rename.
- `unresolvedNames` (ADR 0018 Decision 5) lists the identifiers of `CHECK` (`check`), `DEFAULT`
  and `ON UPDATE` (`default`), generated column (`generated`) and functional key part (`index`)
  expressions, and of a view's column list and query (`view`), in refused statements too.
  Function, type, charset and collation names are not listed.
- A token does not say whether it names a table or a column, so each has two entries with the
  same span: a `preserve` key (relations) and a `foldAscii` key (columns).
- `complete` keeps the three limits of ADR 0025 Decision 6 at every site, `CREATE INDEX` and
  `ALTER TABLE` included. No site is exempt because its absolute time is small.
- `complete` parses the whole document only when something outside the repaired statement can
  change what resolves there: a context is given; another statement of the document starts with
  `ALTER`, `DROP` or `RENAME`; or the completed `ALTER TABLE` already holds an action before the one
  being completed. The completed statement does not count as another statement.
- The search for such a statement first tests the text around the completed statement (the text
  before it and after it) for the three words, without regard to case. Only when one is present
  does the syntax-aware scan run, which ignores words in comments, strings and quoted names. The
  word test can only give false positives, so the two steps give the scan's own answer. PostgreSQL
  and SQLite use a word test alone.
- Reason: on 2026-12-28 every `ALTER TABLE` site parsed the document because of its own `ALTER`
  (synthetic medians of 30 to 38 ms, ratios of 56 to 186), and the scan alone cost about 0.65 ms on
  the 8 KB completion schema, which put the `CREATE INDEX` sites (0.08 to 0.25 ms alone) at ratios of
  3.7 to 10.

## Static replay: databases (ADR 0036 S6-1)

- `toDatabaseSchema` applies statements in source order. `src/documents.ts` keeps the document
  boundaries of `combineSchemas` beside the combined array; MariaDB's record uses the same
  function. Diagnostics carry `statement` and `document`; the whole-document checks
  (`checkFormDependence`, `checkIndexTypes`, `validateDatabase`) are located at the statement
  that declares the table.
- A database reported missing is not reported again until a statement creates or drops it.
- `ALTER DATABASE` replaces the namespace's pair (`InvalidCharset` under the profile's charset
  table); existing tables keep theirs, which generated scripts change with `ALTER TABLE`.
- `DROP DATABASE` removes the namespace, its tables and views and the names they claim. A
  foreign key of another database that references it gives `DependentObject` (MySQL error
  3730, confirmed natively in S6-2); collisions with what the refused drop
  keeps are then not reported. Views of other databases that read it are left as written (H2).
- Statements the grammar does not read fail with `… at <line>:<column> is not supported yet`
  (`src/codecs/unsupported.ts`). An unknown keyword after `CREATE` ends with
  `(other statements are not supported yet)`.
- Statement members have a `verb` (`create` when absent); `ALTER_DATABASE` and `DROP_DATABASE`
  are the `alter` and `drop` ones. The migration writer uses their codecs.

## Static replay: tables and views (ADR 0036 S6-2)

- `DROP TABLE`, `DROP VIEW` and `RENAME TABLE` (`codecs/table-changes.ts`, also used by the
  migration writer) apply whole or not at all. Codes: `UndeclaredTable`, `UndeclaredView`,
  `WrongObjectKind`, `DependentObject`, `UndeclaredNamespace`, `CaseMismatch` and, for a rename
  target, `RelationNameCollision`, `CaseCollision` and `DuplicateConstraintName`. After a refused
  statement, no existence or collision diagnostic is reported on the relations it names, until a
  statement creates them.
- `RENAME TABLE` (`model/renames.ts`) applies the profile's `renameRule` to declared constraint
  names and rewrites foreign keys, its own included. Index names are unchanged, so a rename that
  renames a foreign key whose generated key bears that name fails with `FormDependentIndexName`.
  MySQL also renames views with `RENAME TABLE`; the replay refuses it (`WrongObjectKind`), since
  ADR 0036 requires a table source.
- Views are checked at `CREATE VIEW` only and keep their query. `fromDatabaseSchema` and
  lowering refuse a model whose view reads a missing relation.
- **H2 confirmed** on MySQL 8.4.13.1: `CREATE VIEW` over a missing table fails (1146); after a
  `DROP TABLE` or `RENAME TABLE` of what a view reads, the statement succeeds and querying the view
  fails (1356).
- **H6 (drop part) confirmed, with one precision:** `DROP TABLE` of a parent fails (3730), but one
  statement listing the parent and its child succeeds in either order.
- Native checks: `libs/mysql-driver/tests/native.test.ts` (S6-2), including the replayed model of a
  swap-and-drop script against the live one. MariaDB: [S6-5](../mariadb/DEVELOPMENT.md#static-replay-adr-0036-s6-5).

## Static replay: columns (ADR 0036 S6-3)

- `ALTER TABLE` column actions and `DEFAULT CHARACTER SET` (`codecs/alter-table.ts`, whose action
  codec the migration writer uses) apply through `model/alterations.ts`. `COLUMN` is required;
  every other action is `ALTER TABLE … <words> … is not supported yet`.
- Codes: `UndeclaredTable`, `WrongObjectKind`, `UndeclaredColumn` (also a column targeted twice and
  an expression or `AFTER` naming a missing column), `DuplicateColumn`, `DependentObject`,
  `IncompatibleChange`, `DuplicateConstraintName`, `InvalidCharset`, and the column, AUTO_INCREMENT
  and form-dependence codes of `CREATE TABLE`. After a refused `ALTER TABLE`, no existence or
  duplicate diagnostic is reported on the table.
- **H6 (column part) confirmed on MySQL 8.4.13.1, with these precisions:**
  - targets are the columns before the statement, each once (1054, 1091). Renamed and redefined
    columns keep their place, then added columns and `FIRST` / `AFTER` apply in statement order,
    `AFTER` naming the new name. Names are free once all actions apply, so renames may swap.
  - `DROP COLUMN` shrinks indexes and the primary key and drops those left empty. A `CHECK` reading
    only that column goes; one reading other columns too refuses it (3959), even if they are all
    dropped. A foreign key using it, on either side, refuses it (1828, 1829).
  - A rename carries into indexes and foreign keys, but is refused like a drop when a `CHECK`
    (3959), generated column (3108), default expression (3766) or functional key part (3837) that
    the statement keeps reads the column. A change of case only is no rename.
  - **Correction:** a key part follows the column name too. It goes to the first column, in the new
    order, that was its column or that the statement adds under its name: `DROP COLUMN a, ADD
    COLUMN a INT` keeps the keys on `a`. The replay does the same, and refuses it
    (`IncompatibleChange`) when the added column is a `text`, `blob` or `json`, to which the server
    gives a prefix.
  - `MODIFY` and `CHANGE` keep column checks; a primary-key column stays `NOT NULL` and refuses
    `NULL` (1171); `UNIQUE` adds another index (`a`, `a_2`); new string definitions take the default
    charset the statement sets.
- The server keeps the name of a generated foreign-key index when its column is renamed; the model
  would derive another, so the replay reports `FormDependentIndexName`. Generated scripts declare
  these indexes.
- Open, from reading `migration/alter.ts` (no migration reproduces it yet): a migration that renames
  `a` and adds a new `a` before it, with an unchanged key on the renamed column, writes no index
  action, so the server would put the key on the new column.
- Native checks: `tests/native.test.ts` (S6-3). MariaDB: [S6-5](../mariadb/DEVELOPMENT.md#static-replay-adr-0036-s6-5).

## Static replay: keys and constraints (ADR 0036 S6-4)

- `ADD PRIMARY KEY`, `ADD <index element>`, `ADD [CONSTRAINT n] CHECK | FOREIGN KEY`,
  `DROP PRIMARY KEY | INDEX | FOREIGN KEY | CHECK` and `RENAME INDEX` apply through
  `model/key-alterations.ts`, with the same statement rules as the column actions: drops and index
  renames name what the table holds before the statement, and new keys read the columns after it.
- Codes: `UndeclaredConstraint`, `UndeclaredIndex`, `DuplicateIndex`, `ReservedIndexName`,
  `DuplicateConstraintName`, `IncompatibleChange` (a second primary key, a column count),
  `UndeclaredTable`, `UndeclaredColumn`, `MissingReferencedKey` and `DependentObject`.
- **Server behavior, probed on MySQL 8.4.13.1 and replayed:**
  - an unnamed `CHECK` or foreign key added by `ALTER TABLE` takes the number after the highest
    `<table>_chk_<n>` or `<table>_ibfk_<n>` of the table; foreign keys the statement drops still
    count, dropped checks do not. The model writes a name only when its position no longer derives
    it, which also applies to checks that column actions move;
  - an index InnoDB generated for a foreign key stays after `DROP FOREIGN KEY` and is still
    replaced by a later covering key; `RENAME INDEX` makes it ordinary. The model holds such a key
    as an index (`LiveKey.modeled`);
  - an index a foreign key needs is dropped only if another serves it (1553); a referenced key only
    if another primary or unique key is on exactly the referenced columns;
  - a foreign key name cannot be dropped and added in one statement (1826); a `CHECK` name can.
- Drop guards replay as ordinary checks (ADR 0036 Decision 4.4); H6 confirmed for them.
- **H9, normal form** (`model/normal-form.ts`): column checks become table constraints; every
  `CHECK` and foreign key gets its written or derived name; `supportIndexes` join the indexes and
  foreign keys lose their `index` name; constraints are sorted, the primary key first so that
  lowering accepts the normal form ([rebase H1](../cli/DEVELOPMENT.md#rebase-decisions)).
  Confirmed: the list of fixtures not replayable yet is empty. Referential actions are not folded.
- Not checked, though the server refuses it: foreign-key column types, and `ADD PRIMARY KEY` on a
  nullable foreign-key column (1832). The model shares one name space between `CHECK`s and foreign
  keys, as for `CREATE TABLE`; the server does not.
- MariaDB inherits these actions with its own rules ([S6-5](../mariadb/DEVELOPMENT.md#static-replay-adr-0036-s6-5)).
- Native checks: `tests/native.test.ts` (S6-4).

## Data statements (ADR 0046 subset, ADR 0065 Decision 3)

- Codecs: `codecs/data-statements.ts` (`Update`, `Delete`, `Insert`, `Truncate`), members of
  `Statement`, selected by their verb alone. The `dataStatements` grammar hook replaces them
  (MariaDB refuses all four).
- Resolution: `model/data-resolution.ts`, against managed and external tables. `onDataStatement`
  is told on success only; an external target is also told to `onExternalUse`. A profile with
  `supportsDataStatements: false` (MariaDB) refuses a hand-built data statement.
- An external declaration may leave columns out, so an `INSERT` without a column list only
  compares the rows' widths with each other.
- Language service: the target and the written columns are references; the names of expressions,
  aliases and qualifiers are unresolved names (`query`). PostgreSQL's and SQLite's services report
  no name of `UPDATE`, `DELETE`, `INSERT` or `TRUNCATE`.
- Limits (`NotModelledYet`): `INSERT` into a table with a `CHECK`; a database-qualified column of an
  unqualified table.

### Statement retarget

`model/retarget.ts` (ADR 0037 Decision 3) renames, in a data statement:

- a missing table: the target of `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE`, and without an alias
  the column qualifiers that name it. A statement with a qualifier that names another relation is
  refused, as that failure is reported like a missing target.
- a missing column of the target: the `INSERT` column list, `SET` targets and expressions.

### Data flows

`toDataFlow` is the replay of `toDatabaseSchema` with a listener (`model/data-flow.ts`).
Structural statements give their structure steps. Columns that swap names in one `ALTER TABLE`
are renamed through a name that no column can have. The generated drop guards are recognized by
shape (`model/drop-guard.ts`). MariaDB has no `toDataFlow`.

Data statements are lowered by `model/data-flow-values.ts` (expressions) and
`model/data-flow-domains.ts` (types, literals, conversions), under the driver's `sql_mode`. Engine
facts: `tests/native/data-flow.ts` (8.4.13.1). `tests/native/differential.ts` compares the composed
flows with the rows the server leaves, and `tests/data-flow-mutations.test.ts` checks that a wrong
target, column, condition or version changes them (ADR 0048 Decision 9).

| Expression                                   | Value                                                 |
| -------------------------------------------- | ----------------------------------------------------- |
| column                                       | `Column`                                              |
| constant                                     | `Literal`; `altered` when the column stores another   |
| `NULL`                                       | `Null`                                                |
| `CAST`                                       | explicit `Convert` (not `BINARY`, `FLOAT`)            |
| `CASE`                                       | `Case`, when all results are constants or of one type |
| `NOW()`, `CURRENT_TIMESTAMP`, `CURRENT_DATE` | `now`                                                 |
| `LOWER`, `UPPER`, `TRIM`, `LTRIM`, `RTRIM`   | the core call, one text argument                      |
| `CONCAT`                                     | `concat`, text arguments                              |
| `SUBSTR`, `SUBSTRING`, `MID`                 | `substr`, literal start ≥ 1 and length ≥ 0            |
| `CHAR_LENGTH`, `CHARACTER_LENGTH`            | `length`                                              |
| `COALESCE`, `IFNULL`, `NULLIF`               | `coalesce`; `nullif` on numbers only                  |
| value of another type than the column        | implicit `Convert`                                    |

- Opaque: every other expression (arithmetic, `||` which is `OR`, `LENGTH` which counts bytes,
  `COLLATE`, other functions); an `INSERT` value that names a column (it reads the new row); a non-constant value of an
  `AUTO_INCREMENT` column; an expression default; every column of an `INSERT` without a column
  list into an external table.
- An added `NOT NULL` column without a default holds the type's implicit default in existing rows:
  number 0, text `''`, first `ENUM` member, otherwise opaque.
- Conditions: `IS [NOT] NULL`, comparisons, `AND`, `OR`, `NOT`; the rest is `OpaqueCondition`.
- Left to right (ADR 0065 Decision 3.5): a `SET` value reads a column assigned before it with that
  read's `version`, every assignment listed, repeated columns included. An `Opaque` part lists the
  columns those values were computed from. `WHERE` has no version. A generated column read after
  its base was assigned still holds the value from before the statement (native probe, 8.4.13.1).
  Text, `ENUM` and `SET` compare only under `utf8mb4_0900_bin` or `binary`.
- A conversion fails or keeps the value (`error`) when it is lossless or from an integer to a
  number; every other one is `garbage`, as is a `SET` assigned to one that declares the same
  members in another order. A `TIMESTAMP` is lossless into no other type, and a `YEAR` is not into
  `CHAR` or `VARCHAR`, which write 0000 as 0.
- A date or date-time literal without an offset proves no fit into a `TIMESTAMP`, which reads it in
  the session `time_zone`; one with an offset from -14:00 to +14:00 (not -00:00) does. A column
  default was converted when declared, and fits. `DATETIME` domains are labelled `datetime`.
- A domain has a `class` where a column does not keep every value of its kind (byte bound, narrow
  charset, `CHAR`, `TIMESTAMP`, `TIME`, `YEAR`, `SET`, binary types), so only a value proven to fit
  does.
- `identity` (also `NULL` or 0 in `AUTO_INCREMENT`) and `now` in a temporal column have no target
  domain: the server generates them in the column's type.
- Side writes: `CASCADE` and `SET NULL` actions, transitively; `TRUNCATE` has none.
- A write that may not fit is answered by the [fit guard hook](#fit-guard-answers-adr-0049-decision-2).

Type changes are described below.

## Expand, fill and contract (ADR 0065 Decision 8)

**When.** Under a profile with `dataStatements`, a migration for which core's `migratedOf` is
defined (a removal or type change answered `migrate`, a down's `recreated`, or `carry`) is laid
out; every other plan is unchanged.

**Layout.** `src/migration/phases.ts` derives the expanded schema and the two migrations around it;
`lower.ts` writes each in the phase order of ADR 0010 Decision 2, and `MigrationPlan.phases` says
where contract starts.

- The expanded schema is the parent's physical tables (every constraint and supporting index named)
  under the target's table and column names. A migrated column, or removed table, whose name the
  target reuses takes `__uncutsql_old_<name>`; a removed table stays until contract. New columns,
  with `FIRST`/`AFTER`, and new tables are relaxed: no `NOT NULL`, `CHECK`, key, index or foreign
  key.
- An added `AUTO_INCREMENT` column that the fill does not write keeps the property, `NOT NULL` and
  a key it leads in expand, unless the table already has an `AUTO_INCREMENT` column there or the key
  cannot exist yet (another primary key, a relaxed column in the primary key, a held index name).
  Contract then adds them, after a `MODIFY … NOT NULL` of its own, as it does for a column the fill
  writes: the replacement of a migrated or generated-fill column, or a column of a kept table that a
  down re-creates. A new column under another name is still numbered in expand, so filling it from a
  removed column can collide.
- Expand renames tables with one `RENAME TABLE`, a table's columns with one `ALTER TABLE`, which
  rewrites their readers, and adds columns and their keys in another. A `CHECK` that reads a
  temporarily renamed column is only dropped. Views that read a table expand changes are dropped
  first.
- A new or re-created view is created in expand unless its name is held or it reads, directly or
  through a view, what contract changes (core's `placeViews`).
- Contract is the ordinary migration from the expanded schema to the target.
- A down that re-creates a table with `AUTO_INCREMENT`, and each `AUTO_INCREMENT` column added again
  (a migrated retype, a down's re-created column), write an `AutoIncrementValues` warning.
- Guards lead the script, except a type-change guard of a column expand renames, which opens
  contract on the new name. A fallback that the source type holds runs in contract, after the
  foreign-key drops; any other is a [generated fill](#type-changes) at the end of expand.

**Refusals.** `TemporaryNameCollision`, `TemporaryNameTooLong` (the temporary name, or a `CHECK` or
foreign-key name the server derives from a temporary table name, over 64 characters) and
`UnsatisfiableOrder` (a new table takes the name of a view that contract drops).

**Limits.** A removed table answered `migrate` has no fill the grammar can write (`INSERT … SELECT`,
MYQ-04), so `finalize` refuses its draft; the native fixtures run that statement themselves. Contract
is not transactional: a failed statement leaves expand and the fill committed.

Engine facts, 8.4.13.1 under the driver's session settings: `tests/native/expand-contract.ts`.
`old_x` stands for `__uncutsql_old_x`.

| Statement                                                       | Result                                                                                                                                                                                 |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RENAME COLUMN c TO old_c`, then `ADD COLUMN c … AFTER x`       | indexes, primary key and foreign keys (both sides) stay on `old_c`                                                                                                                     |
| both in one `ALTER TABLE`                                       | key parts move to the new `c`; refused (1553) when a foreign key uses the primary key                                                                                                  |
| rename of a column a `CHECK` reads                              | refused (3959); the same statement may drop the `CHECK`, `MODIFY` the generated columns and default that read it, and replace the functional index                                     |
| generated column over a relaxed new column                      | `NULL` until the fill's `UPDATE`; one that followed the rename keeps its values, and the statement dropping `old_c` may redefine it over `c`                                           |
| contract: drop `old_c`, `MODIFY c … NOT NULL`, add keys         | a `NULL` row fails it (1265) with nothing changed; an index that also covers a kept column must be dropped by name before its name is added again (1061)                               |
| `MODIFY c … AUTO_INCREMENT` with `NULL` and `0` rows            | both get generated values; `MODIFY c … NOT NULL` first fails on `NULL` (1138) but not on `0`, which the later statement still renumbers                                                |
| `AUTO_INCREMENT` counter after that `ALTER TABLE`               | highest value plus one when no value was generated; higher when some were (11 after values up to 8 or 9)                                                                               |
| new table with `AUTO_INCREMENT`, `NOT NULL` and its leading key | the key need not be unique; other restrictions are accepted by a later `ALTER TABLE`                                                                                                   |
| `RENAME TABLE t TO old_t`                                       | derived `t_chk_n` and `t_ibfk_n` become `old_t_…`, explicit names stay; over 64 characters the statement fails (1059); a view of `t` fails (1356) until a table or view takes the name |
| `DROP COLUMN old_c`                                             | drops the `CHECK`s that read it alone, guards included; one that reads another column refuses it (3959)                                                                                |

## Fit guard answers (ADR 0049 Decision 2)

`src/fit-guard.ts` (ADR 0065 Decision 7). **No reason gets `Guard`**: the strict server keeps a
value, refuses it, or alters it without a trace, so no fit guard or temporary table is written. A
write is `NoGuardPossible` when any value it may hold is altered. The answers assume
`explicit_defaults_for_timestamp = 1`, the server's default.

| Value into column                                                | Answer   | Server (8.4.13.1)                               |
| ---------------------------------------------------------------- | -------- | ----------------------------------------------- |
| NULL into `NOT NULL`                                             | needed   | refuses                                         |
| integer or `DECIMAL` out of range                                | needed   | refuses                                         |
| text too long by other than spaces, or too long for `TEXT` types | needed   | refuses                                         |
| a character the column's charset does not hold                   | needed   | refuses                                         |
| integer or `DECIMAL` as text                                     | needed   | keeps or refuses                                |
| number, date or time into `JSON`                                 | needed   | refuses                                         |
| a fraction into an integer type or a smaller `DECIMAL` scale     | possible | rounds                                          |
| integer or `DECIMAL` past exact range, or `DOUBLE`, into `FLOAT` | possible | rounds; also into `DOUBLE`                      |
| `FLOAT`/`DOUBLE` into text or binary under 24 characters         | possible | writes fewer digits                             |
| `FLOAT` into a `TEXT` or blob type                               | possible | writes 6 digits                                 |
| text or bytes into a number                                      | possible | `' 012 '` is 12; an `ENUM` is its index         |
| excess trailing spaces into `CHAR`/`VARCHAR`; any into `CHAR`    | possible | cuts them (`TEXT` types refuse)                 |
| fewer fractional seconds                                         | possible | rounds                                          |
| `DATETIME` into `DATE` or `TIME`, `DATE` into `TIME`             | possible | drops a part                                    |
| text to a date, time or `YEAR`                                   | possible | rewrites other spellings                        |
| 1 to 99, or a fraction, into `YEAR`                              | possible | 1970 to 2069                                    |
| `YEAR` into `CHAR`, `VARCHAR`, `BINARY` or `VARBINARY`           | possible | writes 0000 as 0                                |
| numbers and dates or times, either way; `TIME` into `YEAR`       | possible | reads the digits                                |
| number, text or bytes into `ENUM` or `SET`                       | possible | matches under the collation, or index / bitmask |
| text into `JSON`                                                 | possible | drops duplicate keys, reorders keys             |
| a shorter value into `BINARY(n)`                                 | possible | pads with zero bytes                            |
| `TIMESTAMP` to or from another type; text into `TIMESTAMP`       | possible | reads the session's `time_zone`                 |
| `TIME` into `DATE`, `DATETIME` or `TIMESTAMP`                    | possible | adds the current date                           |
| any value under the table option `mysql:statement IGNORE`        | possible | stores a clipped value                          |
| a column the flow does not state                                 | possible | unknown                                         |

- A value of which nothing is known gets every silent row that some type family reaches in the
  column's type: the author writes `CAST(n + 1 AS SIGNED)`.
- A known label that is not exactly one of the column's is compared by letter case and trailing
  spaces only when both are ASCII and the collation is undeclared or not tailored to a language;
  otherwise it is refused, as the collation may match it. An undeclared collation is assumed not to
  be tailored.
- Writes differ from `MODIFY`: the answers rest on `INSERT` and `UPDATE` probes only.
- `IGNORE` is refused by the parser; the queries roadmap sets the option.
- A literal with an offset and more fraction digits than the column is refused as altered. When it
  rounds up, the server also drops the offset.
- Known false refusals: an omitted column with an expression default is an unknown value; a
  non-literal value cannot be written into a `TIMESTAMP`.
- `tests/native/fit-differential.ts` runs every ordered pair of type families under two
  `time_zone`s; a `NoGuardPossible` pair no seed alters states why.

## Costs (ADR 0049 Decision 7)

`toDataFlow` sets `costs` on `ALTER TABLE`, `CREATE INDEX` and the generated guards
(`src/model/data-flow-costs.ts`). `tests/native/online-ddl.ts` measures each row on MySQL 8.4.13.1
with `foreign_key_checks = 1` and compares the rebuild and the lock with the costs, and the index
builds of statements without a rebuild. "Blocks" means
the server refuses `LOCK=NONE`.

| Action                                                                                                                 | Alone   | In place beside others | Rebuild | Blocks |
| ---------------------------------------------------------------------------------------------------------------------- | ------- | ---------------------- | ------- | ------ |
| `ADD COLUMN` (any position, `NOT NULL`, literal or `CURRENT_TIMESTAMP` default)                                        | INSTANT | yes                    | yes     | no     |
| `ADD COLUMN` with an expression default, `STORED`, or inline `CHECK`                                                   | COPY    | no                     | yes     | yes    |
| `ADD COLUMN … AUTO_INCREMENT`                                                                                          | INPLACE | yes                    | yes     | yes    |
| `ADD`/`DROP` of a `VIRTUAL` column                                                                                     | INSTANT | see below              | no      | no     |
| `DROP COLUMN` in no key                                                                                                | INSTANT | yes                    | stored  | no     |
| `DROP COLUMN` in a key                                                                                                 | INPLACE | yes                    | stored  | no     |
| `RENAME COLUMN`, `SET`/`DROP DEFAULT`, `MODIFY` of default or `ON UPDATE`                                              | INSTANT | yes                    | no      | no     |
| `MODIFY` of nullability, or of a stored column's position                                                              | INPLACE | yes                    | yes     | no     |
| `MODIFY` of a virtual column's position                                                                                | INSTANT | yes                    | no      | no     |
| `ENUM`/`SET` members appended in the same storage size, their collation or `utf8mb3` to `utf8mb4`; `BOOLEAN`/`TINYINT` | INSTANT | yes                    | no      | no     |
| `VARCHAR`/`VARBINARY` longer on the same side of 255 bytes                                                             | INPLACE | yes                    | no      | no     |
| `CHAR`, `VARCHAR`, `TEXT` collation or `utf8mb3` to `utf8mb4`, column in no key, byte size on the same side            | INPLACE | yes                    | no      | no     |
| Any other type change, `AUTO_INCREMENT` on or off, a generated expression                                              | COPY    | no                     | yes     | yes    |
| `DEFAULT CHARACTER SET`, `DROP INDEX`, `RENAME INDEX`, `DROP FOREIGN KEY`                                              | INPLACE | yes                    | no      | no     |
| `ADD INDEX`, `ADD UNIQUE`, `CREATE INDEX`                                                                              | INPLACE | yes                    | no      | no     |
| `ADD INDEX` with a functional part, or on a virtual column the statement adds                                          | INPLACE | yes                    | no      | yes    |
| `ADD PRIMARY KEY`, also with `DROP PRIMARY KEY`                                                                        | INPLACE | yes                    | yes     | no     |
| `DROP PRIMARY KEY` without a new one, or dropping every column of it                                                   | COPY    | no                     | yes     | yes    |
| `ADD CHECK`, `ADD FOREIGN KEY`                                                                                         | COPY    | no                     | yes     | yes    |
| `DROP CHECK`                                                                                                           | INSTANT | yes                    | no      | no     |

One statement runs with one algorithm: `COPY` if any action needs it, else `INSTANT` if every action
can, else `INPLACE`, which rebuilds if any action's in-place form does and blocks writes if any
action does. A `VIRTUAL` column, and the hidden one of a functional key part, do not follow that
rule. The statement is a `COPY` when it adds or drops one and:

- it runs in place and has any action but such adds and drops and `ADD`/`DROP` of a non-unique index;
- it renames a column;
- it drops one and adds a stored column;
- it adds one before an existing column without adding a stored column.

Costs, in this order:

- `Lock` `SHARED_READ_ONLY` on the table each `ADD FOREIGN KEY` references;
- `Lock` `SHARED_NO_WRITE` when the statement blocks writes, and `Rewrite` for a copy or rebuild;
- `IndexBuild` per added secondary index, and a `unique` `Scan` for a unique one without a rewrite.
  The index generated for a foreign key is not a build when the statement drops the key or renames
  the index, and is one when a new key replaces it, under the same name or another.
  No `check`, `foreign key` or `not null` scan exists: MySQL does each of those with a rewrite;
- on a generated guard, its `guard` `Scan` after the costs of its `ADD CHECK`.

Limits:

- A table with 64 instant row versions, or one whose row format refuses `INSTANT`, falls back to
  `INPLACE` and is rebuilt: the preview does not say so.
- The short `EXCLUSIVE` lock at the start or end of each DDL statement is not listed.
- An undeclared charset counts as 4 bytes a character.

## Type changes

ADR 0065 Decision 6. `src/migration/type-change.ts` holds the classification, the predicates, the
refusals and `dialect.typeChange`. `conversionKind` is `implicit`.

**Pairs.** Every ordered pair of modelled types is lossless, classified with predicates or refused
(`tests/type-changes.test.ts`). "Number" is the integers, `BOOLEAN`, `DECIMAL`, `FLOAT` and
`DOUBLE`; "text" is `CHAR`, `VARCHAR` and the four `TEXT` types; "binary" is `BINARY`, `VARBINARY`
and the four blob types. A collation alone and `BOOLEAN` ↔ `TINYINT` are lossless.

| From ↔ to                           | Answer                                               |
| ----------------------------------- | ---------------------------------------------------- |
| number ↔ number, text ↔ text        | predicates                                           |
| number ↔ text                       | predicates                                           |
| `ENUM`, `SET` ↔ text, `ENUM`, `SET` | predicates                                           |
| date and time ↔ date and time       | predicates, unless it reads the session              |
| date, time → text                   | predicates (`TIMESTAMP` refused)                     |
| text → date, time                   | predicates (`TIMESTAMP` refused)                     |
| `YEAR` ↔ number, text               | predicates                                           |
| binary ↔ binary, text → binary      | predicates                                           |
| binary → text                       | predicates to a declared `latin1`; refused otherwise |
| text ↔ `JSON`                       | predicates                                           |

Refused pairs (`UnsupportedTypeChange`):

| Pair                                                  | Reason                                                                                 |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `TIMESTAMP` ↔ any other type                          | reads the session `time_zone`                                                          |
| `TIME` → `DATE`, `DATETIME`, `TIMESTAMP`              | reads the current date                                                                 |
| number ↔ `ENUM`, `SET`                                | MySQL converts through the label's index or the bitmask                                |
| `ENUM`, `SET` ↔ date, time, `YEAR`, binary, `JSON`    | only a text converts to and from labels                                                |
| `JSON` ↔ number, date, time, `YEAR`, binary           | only a text converts to and from `JSON`                                                |
| binary ↔ number, date, time, `YEAR`                   | only a text or a binary type converts to and from a binary type                        |
| date, time ↔ number, `YEAR`                           | MySQL reads one through the digits of the other                                        |
| binary → text not declared `latin1`                   | no reliable validity predicate (a regular expression exceeds its stack on long values) |
| text, `JSON`, `ENUM`, `SET` → a profile's own charset | its characters are not known                                                           |

`ascii`, `latin1` and `utf8mb3` have a repertoire test and `utf8mb4` needs none.

**Dates and times** (`tests/native/type-changes.ts`, MySQL 8.4.13.1).

| Pair                             | `convertible`                                     | `kept`                       |
| -------------------------------- | ------------------------------------------------- | ---------------------------- |
| `DATE` → `DATETIME`, more digits | none                                              | none                         |
| `DATE`, `DATETIME` → `TIME`      | none                                              | `c IS NULL`                  |
| `DATETIME` → `DATE`              | `c < '9999-12-31 23:59:59.5'` (fractional source) | `CAST(c AS DATE) = c`        |
| `DATETIME` fewer digits          | before the first value that rounds past year 9999 | `CAST(c AS DATETIME(n)) = c` |
| `TIME`, `TIMESTAMP` fewer digits | none                                              | `CAST` to `n` digits `= c`   |

- A fraction rounds half up and can carry into the date, `DATETIME` → `DATE` included.
- Known limit: a `TIMESTAMP` in the last half unit before `2038-01-19 03:14:07 UTC` rounds out of
  range. No `CHECK` can test it (`UNIX_TIMESTAMP` is refused, errno 3814; literals are read in the
  session zone), so the loss guard stops it, and with `accept_loss` the strict `MODIFY` fails.
- A zero date or a zero part, stored by a non-strict session, fails the strict `MODIFY` to
  `DATETIME` or `DATE`; a `TIME` target stores its time, which `kept` already counts as a loss.

**Text to date, time and `YEAR`.** `convertible` is `REGEXP_LIKE` of the whole text: a calendar day
from year 1 with one- or two-digit parts, an optional time after a space or `T` (`DATETIME`), with
spaces around; `TIME` as `[-]H:M:S[.f]` up to `838:59:59`; `YEAR` as `0000`, 1901 to 2155, or one or
two digits. `kept` is the text of `CAST(c AS <type>)`, and four characters for `YEAR`. Spellings the
server also takes count as failing: other separators, compact digits, year 0000, a missing seconds
part, over six fraction digits, a date-time into `DATE` or `TIME`, a negative zero.

**`YEAR`.** It stores 0 and 1901 to 2155 and rewrites 1 to 99 (`5` is 2005): those convert with a
loss. A fraction is rounded first. As a source it is the integers 0 to 2155.

**Binary.** A text keeps the bytes of its charset. `convertible` is `LENGTH(c) <= limit`; to
`BINARY(n)`, which pads with zero bytes, `kept` is `LENGTH(c) = n`. To `latin1` text the text rules
apply to the bytes. The server cuts excess trailing spaces from some `BINARY` values; the guard
counts them as failing.

**`JSON`.** From text, `convertible` is `JSON_VALID(c)` and `kept` compares the text with
`CAST(c AS JSON)`. To text, the length, byte and repertoire tests read `CAST(c AS CHAR)`;
`LONGTEXT` is lossless. A text nested deeper than 100 levels fails its guard (errno 3819), but the
fallback `UPDATE` then fails with errno 3157.

**Number predicates** (`tests/native/type-changes.ts`, MySQL 8.4.13.1). `convertible` is a range
test; `kept` holds when converting back recovers the value. A predicate is left out when the source type
proves it true. The server facts they rest on:

- `DECIMAL` rounds half away from zero; `FLOAT` and `DOUBLE` to integer round half to even.
- To `BIGINT` or `BIGINT UNSIGNED`, a `DOUBLE` is refused from 2^63 - 1024 and at -2^63, a
  `DECIMAL` from 9223372036854775807.5. A `FLOAT` of 2^63 or more is stored as 2^63 - 1.
- A `DOUBLE` becomes a `DECIMAL` through its shortest decimal spelling.
- An integer is a `FLOAT` or `DOUBLE` when its magnitude is below the power of two that its lowest
  set bit and the mantissa reach (`BIN`, `REGEXP_REPLACE`, `POW`; the subset has no bit operators).
- Negative zero to an integer or `DECIMAL` is a loss.
- A `CHECK` expression that warns fails as violated, so casts that can overflow are reached through
  `CASE`. A bare `CASE` is not a `CHECK` expression (errno 3812): it is written `(CASE …) IS NOT
  FALSE`.

**Text to number** (`tests/native/type-changes.ts`, MySQL 8.4.13.1). `convertible` is a `CASE`
that reaches a cast only once the earlier tests show that it cannot warn: the spelling
(`REGEXP_LIKE`: spaces or tabs, a sign, digits with a fraction, an exponent, spaces or tabs, no
character before or after), then the magnitude, then the target's range on
`CAST(c AS DECIMAL(65, 30))`. `kept` compares the bytes of the text with the text of the converted
number. The server rounds a halfway text away from zero into an integer.

Values that count as failing although a strict `MODIFY` to some number type converts them:

- a text that is not wholly a number: `DECIMAL` takes `'12a'`, `'1,5'` or `'0x1A'` and drops the
  tail, and `'1e'` is taken as 1;
- a line feed or a blank other than space and tab;
- a magnitude of 1e35 or more (as computed in `DOUBLE`, so also within one step below), which a
  `DECIMAL(65, 30)` does not hold;
- a non-zero number that a `DOUBLE` reads as 0 (`'1e-400'`);
- a mantissa of more than 66 characters after its leading zeros, or an exponent of more than 9
  significant digits;
- a `MEDIUMTEXT` or `LONGTEXT` value of more than 65535 characters (the regular expression can
  time out, errno 3699);
- into an integer, a text with more than 30 fraction digits that rounds at the 30th to the halfway
  value beyond the range (`'127.4999…'` into `TINYINT`).

`CAST` of a text that overflows `DOUBLE` warns for a `VARCHAR` or `CHAR` column and not for a
`TEXT` column, so the magnitude is computed from the mantissa and the exponent apart.

**Number to text.** `convertible` is `CHAR_LENGTH(CAST(c AS CHAR)) <= n`, left out when the longest
text of the source type fits: integers and `DECIMAL` by their bounds, `FLOAT` 12 and `DOUBLE` 24
characters. Only `FLOAT` and `DOUBLE` have `kept`, `CAST(CAST(c AS CHAR) AS <type>) = c`: a `FLOAT`
is written with 6 significant digits. `CAST(c AS CHAR)` is the text `MODIFY` stores.

**Text predicates** (`textChecks` in `model/data-flow-domains.ts`). Each is left out when the
declared types prove it.

| Pair                                                 | `convertible`             | `kept`                |
| ---------------------------------------------------- | ------------------------- | --------------------- |
| `VARCHAR` → `VARCHAR`, `TEXT` → `TEXT`, `CHAR` → any | the value fits            | none                  |
| `VARCHAR` ↔ `TEXT` types                             | `RTRIM` of the value fits | the value fits        |
| `VARCHAR` or `TEXT` → `CHAR`                         | `RTRIM` of the value fits | it ends with no space |

"Fits" is `CHAR_LENGTH` for `CHAR(n)` and `VARCHAR(n)`, and bytes in the target charset for
`TINYTEXT`, `TEXT` and `MEDIUMTEXT` (255, 65535, 16777215): `LENGTH(c)` in the same charset,
`CHAR_LENGTH(c)` to `ascii` or `latin1`, else `LENGTH(CAST(c AS CHAR))`. All are exact. A change to
a narrower charset adds `NOT REGEXP_LIKE(CAST(c AS CHAR), <pattern>, 'c')`. A column without a
declared charset may hold any character, in any charset.

Server facts (MySQL 8.4.13.1):

- MySQL's `latin1` holds ASCII, U+0081, U+008D, U+008F, U+0090, U+009D, U+00A0 to U+00FF and the 27
  other characters of cp1252 (every code point to U+FFFF probed).
- `REGEXP_LIKE` of a `latin1` column against a pattern with a supplementary character fails (errno
  1267), so the repertoire tests read `CAST(c AS CHAR)`.
- The strict `MODIFY` cuts excess trailing tabs and line breaks too, also where it refuses excess
  spaces. The guards count them as part of the value, so they are stricter than the server there.

**`ENUM` and `SET` predicates** (Precision n). Labels match by exact text: the bytes of
`CAST(c AS CHAR)`, whatever the collation and charset of the column. A label kept only in another
letter case is removed. A charset change is decided from the labels.

| Pair                   | Lossless when                                 | `convertible`                                     | `kept`                                   |
| ---------------------- | --------------------------------------------- | ------------------------------------------------- | ---------------------------------------- |
| `ENUM` → `ENUM`        | every source label is a target label          | the value is a target label                       | none                                     |
| `SET` → `SET`          | every source member is a target member        | every member is a target member                   | none                                     |
| `ENUM` → `SET`         | every source label is a target member or `''` | the value is a target member or `''`              | none                                     |
| `SET` or text → `ENUM` | never                                         | the whole text is a target label                  | none                                     |
| text → `SET`           | never                                         | every member is a target member                   | members appear once, in the target order |
| `ENUM` → text          | the target stores every label unchanged       | the value is none of the labels it does not store | none                                     |
| `SET` → text           | the target stores the join of all members     | the text predicates of the failing checks         | none                                     |

Members are tested by removing each `,label,` from the wrapped value (`REPLACE`), and their order
with `FIND_IN_SET` and `CONCAT_WS`. A regular expression is not used: on a long `LONGTEXT` it
exceeds its stack limit and the `CHECK` fails.

Server facts (MySQL 8.4.13.1), each rejected by the guard:

- The strict `MODIFY` matches labels under the collation (letter case, `é` to `e`, `ss` to `ß`) and
  trailing spaces.
- A text that is no label is read as an index (`'2'`, `'02'`, a removed label `'2'`; `'0'` stores the
  error value `''` without an error) or, for a `SET`, as a bitmask.
- The empty value of an `ENUM` or `SET` survives a `MODIFY` to an `ENUM` without a `''` label. The
  guard is stricter than the server there.

**Refusals** (`UnsupportedTypeChange`): a conversion that is not lossless on an `AUTO_INCREMENT`
column or on a child foreign-key column with `ON DELETE SET NULL | SET DEFAULT` or `ON UPDATE
CASCADE | SET NULL | SET DEFAULT`; the refused pairs above. A change without its answer is
`UnresolvedTypeChange`.

**Layout.** After the drop guards, one `CHECK` per guard (failure, then loss) on the names before
the migration, numbered in the same sequence; the `ALTER TABLE` of phase 7 starts with their
`DROP CHECK`. A profile with `typeChanges: "warned"` writes none of this.

**Fallback.** `validateFallback` accepts a literal that the target column stores unchanged
(`storedConstant` and core's `fitsInto`), of the target's JSON form (boolean for `BOOLEAN`, number
for number types and `YEAR`, string otherwise; to or from a narrower charset only printable ASCII
is proven). Dates, times and `JSON` take MySQL's canonical spelling (for `JSON`, safe integers,
decimals without exponent and no rare control characters), `NULL` only when the column is nullable
on both sides, and no `CHECK` of the target table evaluates to false for it (`IN` and `BETWEEN` are
read as comparisons; a part core cannot evaluate is left to the server).

`fallbackPath` then picks how it is written. The `UPDATE` writes it when the source column also
stores it unchanged: between text and binary only ASCII, no literal of 2^63 or more from a decimal
or floating source into an integer, and between text and number the literal's text:

- text to number: the number's canonical text (`'1.50'` for 1.5 into `DECIMAL(5, 2)`), which must
  convert back to the literal, below 1e35 in magnitude;
- number to text: the text the server writes for a value of the source type (`floatingText` follows
  its `FLOAT` and `DOUBLE` layout).

The `CHECK`s of the table before the change, still enforced then, are evaluated on the value written
in the source type. After phase 4, each such fallback writes `UPDATE t SET c = <literal>,
<on-update column> = <on-update column> WHERE NOT (<convertible>)` and then its failure guard,
numbered after the leading guards (`tests/native/type-changes.ts`; resumption in the driver's native
tests). Any other literal is written by the generated fill.

**Generated fill** (ADR 0065 Decision 8, Precision k). The column takes the
[layout](#expand-fill-and-contract-adr-0065-decision-8) as a retyped migrated one, without draft or
subject line; without a migrated subject or `carry` there is no `-- Fill:` line. The last statements
of expand are each loss guard (`CHECK` on the old column, dropped with it), then one `UPDATE` per
column: `CASE WHEN <old> IS NULL THEN NULL WHEN <convertible> THEN <old> ELSE <literal> END`, each
`ON UPDATE` column assigned to itself. The `CHECK`s of the table before the change do not constrain
the literal. Proven for every ordered pair of modelled types with such a literal, plus `latin1` and
new-label types. These keep the refusal of the literal, because the fill would not store what the
`MODIFY` stores:

- a `DECIMAL` with a scale into an unsigned integer or `YEAR`: a value that rounds to zero from
  below fails the assignment (errno 1264);
- between a text and a binary type with a non-ASCII literal: the `CASE` writes its bytes in the
  text column's charset (or stores them unconverted), which the files may not state.

**Generated scripts** (`tests/native/type-changes.ts`, MySQL 8.4.13.1). For every classified
ordered pair of modelled types, each guard of the generated script fails on boundary rows and
changes nothing, and the script with a fallback writes the literal into the rows that do not
convert. No row fails the loss guard from `DOUBLE` to text (the server writes every `DOUBLE` so that
it reads back), from `BINARY(9)` to `BINARY(3)`, or from `CHAR(3)` to a date or time; some pairs
have no literal of both types (dates and times to and from short texts, for one).

**Flows.** `ColumnConverted` carries `classification`. A guard is `type_change` when writing it
again from the retype that drops it gives the same AST. Core recognizes the fallback `UPDATE`
([core](../core/DEVELOPMENT.md#flow-functions)). A generated fill is recognized by writing it again
from the old and new column (`fillAssignments`); its flow is a `Case` with an implicit `Convert`,
which core classifies as the answered fallback, and the `x = x` assignments are left out.

## Migration script format

An empty plan is the first line alone, the empty draft of a data-only migration (ADR 0045
Decision 2); under a profile without `dataStatements` it is `""`. Otherwise the script is:

1. the line `-- MySQL commits each statement: a failed apply keeps the statements before it and
   resumes at the failed one.` (a lowering profile's `scriptHeader` replaces it);
2. one `-- WARNING: …` line per warning (`TableDataLoss`, `ColumnDataLoss`, `TypeConversion` under `typeChanges: "warned"`,
   `RowsMayFail`, `AutoIncrementValues`, `ConstraintRecreated`);
3. one statement per line, each ending with `;`.

A plan with `phases` puts `-- Expand` before the statements and, at the end of expand, `-- Fill: write
the data step here.`, one `-- <name> is re-created empty.` line per column a down re-creates, one
`-- [db.]table.column still holds the old values.` line per migrated column, under its current name,
and `-- Contract`. Without a subject (`carry`) there is no such line. A layout for generated fills
alone has `-- Expand` and `-- Contract` only.

Statements come in the phase order of ADR 0010 Decision 2, in these forms:

- drop guards, first: `ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_<n> CHECK (FALSE)` for a
  table, `ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_<n> CHECK (col IS NULL)` for a column,
  with `n` counted from 1 per script. A guard fails with `Check constraint '…' is violated` on a
  row or a non-NULL value, before any other statement; the drop that follows removes it;
- then type-change guards: `ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_<n> CHECK (…)`, dropped
  by the `ALTER TABLE` that converts the column ([Type changes](#type-changes));
- after the phase 4 foreign-key drops, one `UPDATE` and its guard per fallback that the source type
  holds;
- `CREATE DATABASE`, `ALTER DATABASE name CHARACTER SET = x COLLATE = y`, `DROP DATABASE`;
- `DROP VIEW a, b` and `CREATE VIEW`;
- `DROP TABLE a, b` (children first; one `DROP TABLE` per table under `dropTables: "perTable"`)
  and `RENAME TABLE a TO b, …`;
- `CREATE TABLE` with every `CHECK` and foreign key named and every supporting index explicit;
- `ALTER TABLE t …`, one per table and phase: `DROP FOREIGN KEY` (phase 4), `ADD CONSTRAINT …
  FOREIGN KEY` (phase 9), and otherwise `DROP CHECK` (`DROP CONSTRAINT` under `dropCheck:
  "dropConstraint"`), `DROP INDEX`, `RENAME INDEX`,
  `DROP PRIMARY KEY`, `DROP COLUMN`, `RENAME COLUMN`, `ADD COLUMN`, `MODIFY COLUMN`,
  `CHANGE COLUMN`, `ALTER COLUMN … SET DEFAULT` / `DROP DEFAULT`, `ADD PRIMARY KEY`,
  `ADD [UNIQUE] KEY`, `ADD CONSTRAINT … CHECK` and `DEFAULT CHARACTER SET = x COLLATE = y`, in
  that order.

Names are bare or in backticks, never in `"`. The script has no transaction control, `SET`,
`USE`, `LOCK TABLES`, `DELIMITER`, version comment or optimizer hint.

## Baseline

`baselineMigration(model, rows)` writes the baseline of `compact` (ADR 0065 Decision 12.6): the
first migration from the empty model to `model`, in the script format above. A row entry without
values is ignored; one of a table that `model` lacks fails with an `EncodeError`. Without rows the
script is the ordinary first migration. With rows:

1. every `CREATE TABLE`, where a table with rows has its supporting indexes but none of its
   `CHECK`s and foreign keys;
2. one `INSERT` per table with rows, referenced tables first;
3. one `ALTER TABLE` per table with rows, adding its `CHECK`s and foreign keys under the same
   names, then the foreign keys that close a cycle among the other tables;
4. the views.

Foreign keys follow the rows because InnoDB checks them row by row, so a self-reference or a cycle
has no safe insert order while the key exists. `CHECK`s follow them because the static replay does
not model an `INSERT` into a table with a `CHECK`. A line break in a string of an `INSERT` is
written `\n` or `\r`, which keeps the statement on one line.

## External name comparison

References to external tables never fold a non-ASCII letter. Two database or table name parts are
distinct when they have different numbers of code points or, at some position, two different ASCII
characters after the ASCII fold, or a non-ASCII difference involving a non-letter. Parts that are
neither equal nor distinct under this rule, nor ASCII case variants, may alias: the reference is
refused (`UnprovenCaseAlias`). The driver applies the same rule to catalog rows and
connection-database ownership under `lower_case_table_names` 1 and 2; setting 0 is exact.

The native evidence: under `lower_case_table_names` 1, MySQL stored ΟΣ as οσ where JavaScript folds
to ος, and İ as i where JavaScript produces i+U+0307.

The driver recognizes the connection database by both `DATABASE()` and the spelling
`INFORMATION_SCHEMA.SCHEMATA` retains (at setting 2, `DATABASE()` = i can be the catalog's İ).
Another catalog row matching a declaration never proves it distinct from the connection database:
the server is proven to refuse fold-duplicate schema names for ASCII pairs only. A declaration that
matches more than one catalog table is refused.

## Extract

`restoreDefinitions` turns the canonical live model and the catalog texts into a model that
`schemaParts` writes; the reasons are in [ADR 0065](../../docs/adr/0065-mysql-foundations.md)
Decision 11.

- Restored: checks, generated columns, expression, `NOW` and literal defaults, functional index
  parts and view queries (the `connectionDatabase` qualifier removed on the AST). The primary key
  loses its name and comes first; `NO ACTION` is left out.
- Refused: a text the grammar cannot read or that is missing; a `binary`, `varbinary` or literal
  `TIMESTAMP` default; `?` in an `enum` or `set` member or a string literal; a charset pair outside
  MySQL's table; a `NULL` expression default.
- A refusal drops its database, view or table. A refused index goes alone unless
  `foreignKeyNeedsIndex`, which the driver also applies to the indexes it refuses.
- A refusal about a table or view carries its `identity`, and the refused `member`, which the
  driver uses to qualify its name.

MySQL 8.4.13.1:

- `CHECK_CLAUSE`, `GENERATION_EXPRESSION` and `STATISTICS.EXPRESSION` write every string with an
  introducer (`_utf8mb4\'q\'`), so an expression holding a string is refused.
- `COLUMN_DEFAULT` is the bare value; binary columns give hexadecimal (`0x6162`), `YEAR` zero is
  `0000`.
- `VIEW_DEFINITION` qualifies every name and parenthesizes joins, so joined views are refused.
- `VIEW_DEFINITION` drops a literal's introducer (`_latin1'z'` and `_binary'z'` read `'z'`, as
  `_latin1 X'7A'` and `_utf8mb4 0x7A` do). `SHOW CREATE VIEW` keeps every explicit introducer, the
  last two as `_latin1'z'` and `_utf8mb4'z'`, and adds none to a plain literal (`N'n'` reads
  `'n'`), also for a view created under `SET NAMES latin1`. It works on a stale view, with warning 1356.
- So a view whose query holds a string literal is restored only when its `statement` (the
  `SHOW CREATE VIEW` text) is given and holds no introducer (`writtenIntroducer`). A plain literal is
  written as the server states it, and is read in the charset and collation of the session that
  applies it, not of the session that created the view.

## Breaking changes

- MYF-09-5: every `migrate` answer is written in expand, fill and contract; the `NotModelledYet`
  refusal of removed tables and `AUTO_INCREMENT` columns is gone.

- MYF-09-4: `MigrationPlan` gains `phases`, and `MigrationDiagnosticCode` gains
  `TemporaryNameCollision`, `TemporaryNameTooLong` and `UnsatisfiableOrder`. A `migrate` answer on a
  column writes a phased draft instead of being refused with `NotModelledYet`.

- MYF-07-3: the dialect record gains `typeChange`, and `LoweringProfile` the required
  `typeChanges`. A MySQL type change asks the ADR 0042 questions and is written with guards
  instead of being refused with `UncarriedConversion`; `lowerMigration` writes no
  `TypeConversion` warning, refuses a change it cannot guard (`UnsupportedTypeChange`) and one
  without its answer (`UnresolvedTypeChange`). `ColumnConverted` flows carry `classification`.

- MYF-05-2: the dialect record gains `toDataFlow`. `generate` refuses a column type change, and
  `rebase` carries data statements of files as for other dialects with data flows.

- MYF-05-1: `Statement`, `MysqlStatementMembers` and `MysqlGrammar` gain the data statements
  (`dataStatements`), and a member without keywords is selected by its verb. `ModelProfile` gains
  `supportsDataStatements`. Changed message: `UPDATE`, `DELETE`, `INSERT` and `TRUNCATE` are
  read, so a refused form names itself instead of `The <VERB> <WORD> statement`.

- SCR-06-5: `ModelProfile` gains the required `addedNames`, `columnChecks`, `derivedNames`,
  `dropListOrder` and `foreignKeyReplacement`; `MysqlModel` gains `normalizeSchema`;
  `AlterTableAction` gains `DropConstraint`. The MariaDB dialect record gains `normalizeSchema`.
- SCR-06-4: `AlterTableAction` and `MysqlGrammar.alterTableAction` gain the key and constraint
  actions; the dialect record gains `normalizeSchema`.
- SCR-06-3: `Statement`, `MysqlStatementMembers` and `MysqlGrammar` gain `ALTER TABLE`
  (`alterTable`, `alterTableAction`). Changed message: an `ALTER TABLE` the grammar does not read
  names its action instead of `The ALTER TABLE statement`.
- SCR-06-2: `Statement`, `MysqlStatementMembers` and `MysqlGrammar` gain `DROP TABLE`,
  `DROP VIEW` and `RENAME TABLE`, and a member's `verb` may be `rename`. `ModelProfile` gains the
  required `renameRule`.
- SCR-06-1: `Statement`, `MysqlStatementMembers` and `MysqlGrammar` gain the `ALTER DATABASE`
  and `DROP DATABASE` forms. Changed messages: the unknown-`CREATE` rejection ends with "not
  supported yet"; another leading verb gives `The <VERB> <OBJECT> statement at … is not
  supported yet` instead of `Expected CREATE`; a missing database is reported once.
- PGA-04-9: `resolveSemanticSchema` gives `enum` columns a `text` domain with `values`, so their
  generated types become literal unions
  ([opt-out](../../docs/codegen.md#enum-columns)).
- PGA-04-9: `toDataType` deletes the trailing spaces of `enum` and `set` members, as MySQL does,
  in MariaDB too. A stored snapshot that kept them differs from the new model.

## Known limits

- `INFORMATION_SCHEMA` and `SHOW CREATE TABLE` return `?` for an `enum` or `set` member character
  outside the Basic Multilingual Plane (probed with an emoji on MySQL 8.4.13.1), while queries
  return the real label. The model and generated types are right; introspection reads `?`.

- External tables are accepted under MySQL's profile (`supportsExternalTables`). Under a profile
  without it (MariaDB), replay refuses `DECLARE EXTERNAL TABLE`, `fromDatabaseSchema` refuses a
  model with externals, and lowering refuses every external, as `UnsupportedExternal`
  (`database.ts`, `migration/lower.ts`). External
  functions are `UnsupportedExternal` under every profile, and so is a procedure that targets an
  external table under MySQL's.
- `externals.roles`, `externals.databases` and `externals.tablespaces` are not refused:
  `fromDatabaseSchema` writes the model without them (core's `externalObjects` does not list them).
- `extensions` and `externals.extensions` (ADR 0026) are refused the same way
  (`UnsupportedExtension`); `ModelProfile.subsetName` names MariaDB in the message.
- MySQL compares column names with its accent-insensitive system collation. Two non-ASCII column
  names that collide only under that collation (`é` and `e`) are rejected by the server, not by
  `toDatabaseSchema`, which folds ASCII letters only.
- Charsets are resolved from the document only. A table or column with no charset declared at or
  above it has no charset in the model, meaning the target database's defaults.

## Testing

`tests/native.test.ts` checks the codecs against a real MySQL 8.4.13.1 server
([ADR 0009, Decision 7](../../docs/adr/0009-mysql-schema-subset.md)). The environment selects it:

- Unset: an embedded server. The first run downloads the official MySQL 8.4.13.1 archive over HTTPS
  from `cdn.mysql.com` (about 165 MB), verifies its pinned SHA-256 and extracts it into
  `~/Library/Caches/uncutsql-mysql/8.4.13.1-darwin-arm64` (the user cache directory, `~/.cache` on
  Linux). Later runs reuse that tree without network access. Each run starts the server on a Unix socket in a fresh temporary data directory,
  with no TCP listener and no X plugin, and deletes the directory when it stops.
- `UNCUTSQL_MYSQL_URL=mysql://user[:password]@host[:port]`: an external MySQL 8.4.13.1 server. It
  must be dedicated to tests, because fixtures create and drop databases.
- `UNCUTSQL_MYSQL=off`: the native tests are reported as skipped with
  `UNCUTSQL_MYSQL=off: native MySQL tests are disabled (unset it to run them)`.

The 8.4.13.1 build reports `VERSION()` 8.4.13, so the version check asserts 8.4.13. Only
`darwin-arm64` and `linux-x64` (glibc 2.28 or later, used by CI) are pinned; other platforms need
`UNCUTSQL_MYSQL_URL` or `UNCUTSQL_MYSQL=off`. On Linux, `mysqld` loads `libaio.so.1` and
`libnuma.so.1`; on Ubuntu 24.04 the first is `libaio1t64` and needs a `libaio.so.1` link, as the CI
workflow sets up.

Any other value, a malformed URL, a failed download or a server that cannot start fails the run.

`tests/conformance.test.ts` runs `replayConformance` ([ADR 0036](../../docs/adr/0036-script-semantics.md)
Decision 8) over `schemas`, `equivalences` and `differences` (`tests/fixtures/{equivalence,difference}/`).
Each `notReplayableYet` entry is the slice that adds the first statement the fixture fails on:
the MySQL list is empty. MariaDB runs these pairs too.
Native tests never skip on their own. The client is `mysql2`, used from tests only.
