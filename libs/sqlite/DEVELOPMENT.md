# @uncutsql/sqlite — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Bidirectional SQLite syntax codecs and migration rendering, built on
`@uncutsql/codec` and Effect. This package has **no database-driver dependency**.

## Progress at a glance

The dialect parses every statement class of ADR 0053 Decision 2 and gives each parsed statement
its effect. The [syntax report](../../docs/syntax-coverage/sqlite.md) reads 100.0% of its catalog
(431 forms, every probe parsed, every rejection probe refused). Forms outside the catalog are
listed under [other statement families](#other-statement-families-still-to-implement).

| Area                   | Status                 | Current boundary                                                                                       |
| ---------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------ |
| Lexical syntax         | Covered by the catalog | Comments, quoted identifiers, literals, operators and contextual keywords; legacy quoting remains      |
| Expressions            | Covered by the catalog | Operators, calls, CASE, CAST, RAISE, windows, subqueries and row values                                |
| CREATE TABLE           | Covered by the catalog | Columns, constraints, references, generated columns, table options and `AS` queries (not modelled)     |
| Schema files           | Covered by the catalog | Every statement class: structural, data, session, operational, environment and opaque (see the README) |
| Queries                | Covered by the catalog | SELECT/VALUES, joins, compounds, subqueries and WITH/recursive CTEs                                    |
| Other input statements | Covered by the catalog | DDL, DML, pragmas, transactions, maintenance, `ALTER TABLE`, `ATTACH`/`DETACH`, virtual tables         |
| AST ↔ database model   | Partial                | Every statement class has its effect; some forms are `NotModelledYet` (see the README)                 |
| Migration output       | Supported subset       | Create, drop, add column and rebuild; this is separate from input parsing                              |
| Database execution     | Separate package       | `@uncutsql/sqlite-driver` owns native SQLite access                                                    |

The coverage report counts forms, not statements or conformance: a parsed form can still
be refused by replay. The checklists below track concrete capabilities.
**Checked means implemented within the stated limits, not complete SQLite conformance.**
Update this checklist when adding a grammar feature.

## Lexical syntax

- [x] Whitespace, `--` line comments and `/* ... */` block comments.
- [x] Bare non-keyword identifiers, including non-ASCII names.
- [x] Double-quoted, backtick-quoted and bracket-quoted identifiers; encoding uses
      escaped double quotes. Doubled closing brackets are not an escape.
- [x] String literals with doubled single quotes and hexadecimal blob literals.
- [x] Numeric literals: integers, decimals, exponents, hexadecimal and digit
      separators. SQL spelling preserves precision and INTEGER/REAL distinctions.
- [x] NULL, TRUE/FALSE and CURRENT_TIME/CURRENT_DATE/CURRENT_TIMESTAMP spellings.
- [x] Custom, multiword and parameterized type declarations. One or two signed
      numeric dimensions are accepted; digit separators in dimensions are rejected.
- [x] Contextual keywords and single-quoted words in column types and CAST targets.
      Bare join modifiers and INDEXED require quotes in these positions.
- [x] Bind parameters: `?`, `?NNN`, `:name`, `@name`, `$name` and extended names.
- [x] Single-quoted result and table aliases, including doubled apostrophes. Formatting emits double-quoted aliases.
- [x] Single-quoted schema and relation names in declarations and query table sources.
- [x] Single-quoted table and view column declarations and foreign key names on both sides of a reference.
- [x] Explicit result and table aliases accept SQLite contextual keywords and preserve their spelling.
- [x] Implicit result and table aliases accept unambiguous contextual keywords. Pattern operators such as `LIKE` are also valid implicit table aliases.
- [x] Distinguish implicit `WINDOW`, `FILTER` and `OVER` aliases from window syntax.
- [x] Contextual and single-quoted window names in declarations, OVER references and base windows.
- [x] Contextual schema and relation names in table declarations and query sources, including joins.
- [x] Contextual table and view column names, foreign key columns and target tables, and CREATE INDEX target tables.
- [x] Contextual and single-quoted names for column and table constraints. Consecutive labels use the last name, and formatting preserves the effective names of adjacent constraints, including across the final column and first table constraint.
- [x] Unqualified contextual column references, checked against native SQLite for every bare dialect keyword. TRUE/FALSE and the current date/time keywords retain their literal parsing.
- [ ] General contextual keyword fallbacks and SQLite's legacy quote reinterpretation.
      TRUE/FALSE retain their contextual expression semantics.

Most remaining work is in grammar and semantics rather than token scanning:
recognizing a keyword does not imply support for the construct it introduces.

## Expressions

- [x] Literals, parentheses and one-, two- or three-part column references.
- [x] Unary `+`, `-`, `~`, `NOT`.
- [x] Arithmetic `+`, `-`, `*`, `/`, `%`; concatenation `||`.
- [x] Bitwise `&`, `|`, `<<`, `>>`.
- [x] Comparisons `<`, `>`, `<=`, `>=`, `=`, `!=`, `IS`, `IS NOT`.
      `==`, `<>`, IS DISTINCT FROM and IS NOT DISTINCT FROM normalize to equivalents.
- [x] Postfix ISNULL, NOTNULL and NOT NULL; logical AND and OR.
- [x] BETWEEN / NOT BETWEEN, including nested bounds.
- [x] IN / NOT IN with expression lists, including empty lists.
- [x] Ordinary function calls with zero or more arguments and nested expressions. Bare contextual function names such as `Replace` are accepted.
      Function existence and arity are checked by SQLite, not by this parser.
- [x] Expression-level COLLATE, including repeated clauses and contextual or single-quoted names.
- [x] JSON extraction `->` / `->>`, retaining their distinct result semantics.
      Path evaluation, JSON validity and function/extension availability belong to SQLite.
- [x] LIKE / NOT LIKE with ESCAPE.
- [x] GLOB, REGEXP and MATCH, including their NOT forms.
      Extension function availability/arity and escape-character validation are runtime concerns.
- [x] CAST expressions, including nested operands and custom/parameterized types.
      Type spelling is preserved; SQLite performs the conversion.
- [x] CASE expressions, both simple and searched forms, with nesting and optional ELSE.
- [x] RAISE expressions: IGNORE and ROLLBACK/ABORT/FAIL with expression messages.
      Trigger conditions and action expressions use the same expression codec.
- [x] Aggregate syntax: `*`, DISTINCT/ALL and argument ORDER BY, with ASC/DESC
      and NULLS FIRST/LAST retained explicitly.
- [x] FILTER (WHERE expression).
- [x] OVER with named/inline windows, PARTITION BY, ORDER BY, ROWS/RANGE/GROUPS
      frames and EXCLUDE. Window-name tokens preserve significant quoting.
      Query-level WINDOW declarations are supported by `sqlQuery`.
- [x] IN/NOT IN with tables and table-valued functions, including schema qualifiers
      and empty argument lists.
- [x] Scalar/row subqueries, EXISTS/NOT EXISTS and IN/NOT IN query targets,
      including correlated SELECT, VALUES and WITH queries.
- [x] Row-value expressions and comparisons, including row-list IN and BETWEEN.
      SQLite validates row cardinality and use in scalar contexts.

Parsing and encoding share precedence rules. Encoding inserts parentheses to
retain tree shape, including right-nested expressions; it does not algebraically
simplify or evaluate expressions. DEFAULT accepts literals, signed numbers or
parenthesized constant expressions and rejects column references and bind parameters in both directions.
CHECK and generated expressions can reference columns. SQLite validates their
context restrictions, including prohibiting subqueries.

## Language service inside a script (ADR 0036 Decision 6)

- `src/script-diagnostics.ts` runs `toDatabaseSchema` on the document and drops failures about
  names the document never declares. [Statement outcomes](#statement-outcomes-adr-0053) are shown
  at their statement. It tells end-of-script failures and the missing name of a refused rename from the message text:
  change both together.
- `src/script-lifetimes.ts` holds tables and their lifetimes. A statement that failed changes
  nothing. Foreign-key parent tokens stay unbound until a rename of the name (SQLite rewrites
  them) or the DROP of their table; otherwise they name what holds the name at the end.
- Ended lifetimes have a key suffix made from a hash of the source, so documents do not collide,
  and no completion `kind`. `ALTER` and `DROP` names are occurrences, not references, and not
  completion sites.
- Surviving table and column declarations carry the model's normalized `subject`. After `RENAME TO`,
  the target declaration and surviving columns use the new table name. A column added to an external
  table uses the table's normalized written identity. Valid TEMP tables use the `temp` catalog.
  Ended lifetimes, CTAS tables and their columns, and refused creates have no subject.
- In a document with `DROP` or `RENAME`, each view and index adds a declaration with an empty
  selection, so that the editor's rename clash check refuses its name. The check is not limited
  to the renamed lifetime.
- `complete` reparses the whole document when it contains the word `ALTER` or `DROP`.

Limits:

- The extension also offers the declarations of the current document's last analysis, so a table
  or column declared after the site can still be listed. Excluding them needs a change of the
  completion contract or of the extension.
- Data statements have no rename sites: renaming a table or column that one names leaves it.

## CREATE TABLE and schema files

- [x] CREATE TABLE, TEMP/TEMPORARY, IF NOT EXISTS and optional schema qualification.
- [x] One or more columns with optional type declarations.
- [x] Ordered, optionally named column PRIMARY KEY, NOT NULL, UNIQUE, DEFAULT,
      CHECK, COLLATE, REFERENCES and generated-column constraints.
- [x] Column PRIMARY KEY sort order and AUTOINCREMENT; ON CONFLICT on column
      PRIMARY KEY, NOT NULL and UNIQUE.
- [x] Table PRIMARY KEY, UNIQUE, CHECK and FOREIGN KEY, optionally named.
      Key columns support collation/order, and table keys support ON CONFLICT.
- [x] Contextual and single-quoted names after COLLATE on columns and table PRIMARY KEY and UNIQUE terms.
- [x] Contextual and single-quoted names for the column itself in table PRIMARY KEY and UNIQUE terms.
      CAST, RAISE and the current date/time keywords require quotes in this position.
- [x] Foreign-key target columns, ON DELETE/UPDATE, MATCH with contextual or quoted names, and deferrability.
      Reference options retain their original order.
- [x] `[GENERATED ALWAYS] AS (expression) [VIRTUAL | STORED]`.
- [x] STRICT and WITHOUT ROWID, retaining order and repeated options.
- [x] Semicolon-separated schema statements, comments and empty statements.
- [x] CREATE TABLE AS SELECT/VALUES/WITH, with schema qualification and TEMP/IF NOT EXISTS.
      Parsing and formatting support these statements; replay refuses them with `NotModelledYet`,
      because deriving columns and populating data requires query evaluation.
- [x] CREATE TRIGGER with optional timing, UPDATE OF columns, FOR EACH ROW and WHEN. Use `createTrigger` for one declaration or `schema` for a file. Bodies support queries, INSERT from VALUES or a query, UPDATE assignments and DELETE with an optional WHERE. INSERT takes REPLACE and upsert clauses; as SQLite, it has no WITH before it, DEFAULT VALUES, RETURNING or schema. SQLite also accepts a table alias there, not read yet (its renames then fail). UPDATE FROM is outside the current body grammar. Renaming an upsert's target table rewrites its `excluded.<column>` to the new name, as SQLite 3.54.1 does.
- [x] Contextual and single-quoted names for trigger UPDATE OF columns, INSERT targets and column lists, UPDATE targets and SET columns, and DELETE targets.
- [x] CREATE VIEW, including TEMP, IF NOT EXISTS, schema qualification, optional column names and AS queries. Use `createView` for one declaration.
- [x] CREATE VIRTUAL TABLE, parsed, formatted and [replayed](#virtual-tables-adr-0077-decisions-6-to-8).
- [ ] Remaining SQLite grammar edge cases beyond this explicit subset; this is
      not a claim of exhaustive CREATE TABLE compatibility.

Use `createTable` for a single explicit-column declaration, `createTableStatement`
for either explicit columns or AS queries, `schema` for a schema file, and
`sqlExpression` for a standalone expression. `sqlQuery` accepts SELECT cores and standalone VALUES queries. Unsupported trailing input fails
rather than being silently discarded. Parsing does not perform full schema
validation: conflicting constraints, STRICT type restrictions, name resolution
and generated-column dependencies remain SQLite's responsibility.

### Statement outcomes (ADR 0053)

Statements that parse but that `toDatabaseSchema` refuses, by core code
([`@uncutsql/core`](../core/DEVELOPMENT.md#replay)):

| Code                   | Statements                                                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NotModelledYet`       | `PRAGMA legacy_alter_table` turned on; `CREATE TABLE … AS` whose column name or type needs the engine (below); an unqualified name found nowhere while a database is attached |
| `OpaqueStatement`      | `PRAGMA writable_schema`                                                                                                                                                      |
| `UnmatchedTransaction` | `COMMIT`, `END`, `ROLLBACK`, `RELEASE` and `ROLLBACK TO` without a match; `BEGIN` inside a transaction                                                                        |

### Virtual tables (ADR 0077 Decisions 6 to 8)

- Replay keeps a virtual table as a relation kind of its own in `main`, `temp` and attached schemas.
- `virtual-modules.ts` lists the modules whose arguments are read: a `KnownModule`
  (`virtual-modules/shared.ts`) has a reader, a canonical writer, the columns (hidden flag and
  reported type), `rowid`, `readOnly` and `readsAnyTable`. `spatial.ts` holds `rtree`, `rtree_i32`
  and `geopoly`, `fts5.ts` `fts5`, `fts3.ts` `fts3` and `fts4`, `full-text-tools.ts` `fts5vocab`, `fts4aux` and `fts3tokenize`, `dbstat.ts` `dbstat`.
  Unknown modules keep their tokens and have unknown columns. `tokenizers.ts` checks the FTS3
  tokenizers for `fts3`, `fts4` and `fts3tokenize`.
- `fts3.ts` reads arguments as `fts3InitVtab` does, checked on node:sqlite 3.54.1: only `fts4` has
  options, with no space before `=`, and a value is taken as written after it. Canonical form:
  columns (none when `content` is the only one), `tokenize`, `prefix`, `content`, `compress`,
  `uncompress`, `languageid`, `matchinfo`, `notindexed` (sorted), `order`. Left out: column types,
  `order=asc`, zero prefix lengths, `tokenize=simple`, the arguments that `porter` ignores, and
  `compress` with `content=`.
- An `fts4` table with `content=` and no column has no columns in its definition: the model's
  columns come from the source at creation (`ColumnsOf`), and `fromDatabaseSchema` output replays
  only if the source is written before the table, which holds for tables, not for views.
- `IF NOT EXISTS` compares the name, the module and the definition, read from the arguments alone,
  never the derived columns: a source that changed or went does not make an equal table different.
- `fts5.ts` reads arguments as `fts5ConfigParse` does, checked on node:sqlite 3.54.1: option names
  match by prefix, without case; only spaces separate words. Canonical form: columns, then full
  option names in one order, without defaults (`detail=full`, `columnsize=1`, `content_rowid=rowid`,
  `tokenize=unicode61` …); tokenizer names are lower case and `porter unicode61` is `porter`. The
  order of `prefix` lengths is kept, as it is that of the indexes. `readsAnyTable` is true for
  external content (`content=` a source).
- D1 and libSQL read the 3.54.1 option list; libSQL 3.45.1 refuses `locale` and
  `contentless_unindexed`.
- Differences from SQLite: `ModuleToken` keeps a line break or comment as one space, so FTS5
  arguments that SQLite refuses for it are accepted; SQLite’s column limit ("too many columns") is
  not checked; `ALTER TABLE … RENAME TO` a column name or `rank` is accepted as SQLite accepts it,
  though the table then cannot be opened and `fromDatabaseSchema` refuses it.
- Canonical form, each checked on node:sqlite 3.54.1: the types of R*Tree columns are dropped;
  `geopoly` keeps name, type, `HIDDEN` and a non-binary collation (SQLite enforces no constraint or
  default of a virtual table); `dbstat(main)` is `dbstat`; a `temp` schema before the FTS table of
  `fts5vocab` and `fts4aux` is dropped, and their names are folded; `fts3tokenize(simple)` is
  `fts3tokenize`.
- `geopoly` reads each argument as a column definition. Its syntax-error messages name the first
  token that is not read, which is not proven equal to SQLite's for every malformed text.
- `fts3tokenize` accepts the built-in tokenizers only; one that the application registers is a
  stated limit.
- A trigger that writes a read-only module is accepted, as SQLite creates it; the statements that
  would fire it are not refused.
- `dbstat` of an attached schema is accepted and stays after the document ends, although SQLite can
  then not use it, and `fromDatabaseSchema` output for it does not replay.
- Shadow tables are never in the model (Decision 6.3). `virtual-modules.ts` holds, per module, the
  reserved suffixes, the created tables with their columns and the names `DROP TABLE` takes besides;
  replay derives them from the virtual tables, and the driver reuses them.
  `tests/virtual-table-native.test.ts` compares the list with `pragma_table_list` and
  `pragma_table_xinfo`.
- A reserved name is looked up as SQLite does: the virtual table that an unqualified base name
  finds, whatever the schema of the new object. Protection is per schema.
- A read of a shadow table has its columns, is `opaque` and has `Opaque` rows (relation kind
  `shadow`).
- References in arguments (Decision 7.2), `tests/virtual-table-references.test.ts` (node:sqlite
  3.54.1). `externalContent` (`virtual-tables.ts`) gives the source, its columns and rowid column;
  `generate` orders and recreates by it. `vocabularySource` gives the table of `fts5vocab` and
  `fts4aux`. `data-resolution.ts` checks both for data statements only, never for view or trigger
  bodies, which SQLite does not run on creation or `ALTER`. A source may be a table, view or virtual
  table; messages are SQLite's (`fts3`/`fts4`: `SQL logic error`). The source's columns are reads.
  `database.ts` refuses `DROP`, `RENAME TO`, `DROP COLUMN` and `RENAME COLUMN` of what an FTS table
  names (`contentReader`). Not checked: a write that a trigger makes to an FTS table whose source is
  missing.
- SQLite 3.54.1 keeps protecting a user's table with a reserved name after `DROP TABLE` of the
  virtual table until the schema is read again; replay does not follow this.
- `definition` is what a known module read, and otherwise `{ arguments }`, the `ModuleToken`s. `USING m` and `USING m()` have no tokens:
  they are the same value, written without parentheses (`virtual-tables.ts`).
- `virtual-modules.ts` names the ten modules SQLite ships. Only they take `RENAME TO`, which
  rewrites views, triggers and foreign-key parents as for a table.
- `ALTER TABLE` otherwise, `CREATE INDEX` and `CREATE TRIGGER` are `IncompatibleChange` with
  SQLite's messages. `ANALYZE` locks an attached schema, `REINDEX` does not (SQLite 3.54.1).
- A name starting with `sqlite_` is refused by the codec check at the end of replay, as for a view.
- Data flows: `CREATE`, `RENAME TO` and `DROP` are `TableCreated` (the visible columns, `Null`; none
  for an unknown module), `TableRenamed` and `TableDropped` steps. An `INSERT … SELECT` between
  virtual tables lowers the rowid as a `Column`, and the `rebuild` command keeps its target. Reads and
  writes are described under
  [Data flow lowering](#data-flow-lowering-adr-0048).
- `fromDatabaseSchema` writes virtual tables last, because an index, view or trigger may have a
  name that the virtual table reserves.
- Migrations (SQV-07-4 and SQV-07-5, decisions A to F of ADR 0077): `typeChange.virtualTables`
  (`src/virtual-changes.ts`) lists the answers, renames and recreations. `src/virtual-lowering.ts`
  gives `lowerMigration` its operations, in this order: drop guards, triggers, external-content
  tables (before the views replay will not drop under them), views, indexes, other virtual tables,
  ordinary tables and indexes, virtual renames, then virtual creations and copies with the views they
  name (each creation followed by its `'rebuild'`), other views, `VerifyView`, triggers. A
  recreation or a virtual rename recreates the views and triggers of its schema.
  `lowerMigration` gives `UnsupportedRowCopy` when the source of an external-content table is
  rebuilt, renamed or dropped without that table being recreated.
- Copies: `virtualCopy` (`src/virtual-changes.ts`) holds the conditions of decision D, for both the
  offered answers and the column list. Beyond the columns listed there, it offers no `copy` into an
  R*Tree from another module, into `geopoly` from another module (`NULL` `_shape` is refused), from
  `geopoly` with a `HIDDEN` column (a `SELECT` of the visible columns would lose its values), or where
  a column is named `rowid`. A `CopyVirtualTable` creates the replacement as
  `__uncutsql_rebuild`, inserts, guards, drops the old table and renames. SQLite 3.54.1 rolls back on
  `INSERT OR ROLLBACK` for every writable module.
- R*Tree guard: when a coordinate comes from another module or from an auxiliary column,
  `copyGuardSelect` counts the old rows left-joined to no equal stored row, comparing with
  `+old IS NOT +new` so that no affinity converts a side. The data flow lowering reads it back as a
  `fit` guard.
- With `migrate` (draft layout), expand renames a migrated table whose name is reused to
  `__uncutsql_old_<name>` (its shadow tables with it), then renames the kept virtual tables, then
  creates the new virtual tables whose names are free and whose external-content source exists by
  then; the others stay in contract. Copies and `'rebuild'` are always in contract.
- The `drop_if_empty` guard of a table SQLite cannot scan (contentless `fts4`, contentless `fts5`
  with `columnsize=0`) reads the shadow count record (`countRecordSelect` in `src/rebuild.ts`, also
  used by the driver's `compact`).
- Tests: `apps/demo/tests/virtual-tables.test.ts` generates through the CLI and applies
  on node:sqlite.
- SQLite passes each module argument to the module as text, unread. `ModuleArgument` is its token
  sequence, the one place where the grammar keeps tokens. `spaced` records that whitespace or
  comments preceded a token, and prints as one space: modules read the difference (`rtree` accepts
  `+label` but not `+ label`).
- `arguments` is absent without parentheses and `[]` for `()`. An empty argument (`(a,)`) is kept.
- The language service declares the table with a `subject`, and the visible columns of a known
  module at the span of the table's name, without `nameKey` (not renamable).
- `CREATE TABLE … AS` over a known module's table declares the types SQLite does (`virtualReads`; a
  hidden column without a type is `NUM`); over an unknown module it is refused.
- Tests: `tests/create-virtual-table.test.ts`, `tests/virtual-table-replay.test.ts`,
  `tests/virtual-tables.test.ts`, `tests/virtual-table-reads.test.ts`.

### Static replay (ADR 0036, S3-1)

- [x] `toDatabaseSchema` applies statements one by one in source order. A statement applies
      whole or returns its diagnostics. Index and trigger targets resolve at their statement;
      foreign-key parents and view and trigger bodies are not resolved at a statement.
- [x] Diagnostics carry `statement` and, for a combined AST, `document`. `combineSchemas`
      returns the plain concatenation; `src/documents.ts` keeps the part lengths in a `WeakMap`
      keyed by that array. A copy of the array (filter, spread, JSON) counts as one document.
- [x] A failed statement records the objects it names (its own, and an unresolved target);
      later diagnostics on them are not reported.
- [x] `BEGIN`, `BEGIN IMMEDIATE`, `COMMIT` and `PRAGMA foreign_keys=ON|OFF` are statement
      members `withoutCreate` (`src/codecs/session-statements.ts`).
- [x] A statement with another first word is a `ParseError` subclass ending with "is not
      supported yet" (`src/unsupported-statement.ts`). After `CREATE`, an unknown object kind
      keeps its "Expected …" message.
- [x] `IF NOT EXISTS` over an equal object of the same kind and identity (an index on the same
      table) has no effect, and the first declaration is kept. Over a different object, or another
      kind in the same name space, it is `IgnoredIfNotExists`. Tables compare without their
      indexes; names compare as written, as the model stores them.
- [x] A column that an index term or predicate names and the table does not have is
      `UndeclaredColumn` (`unresolvedIndexColumns` in `src/data-resolution.ts`). As probed on
      `node:sqlite` and libSQL: `rowid`, `oid` and `_rowid_` resolve only in the predicate of a
      rowid table; an unknown `"x"` is refused, not read as a string (`node:sqlite` accepts it only
      with `enableDoubleQuotedStringLiterals`, which no driver sets); `a.y` and `main.a.y` resolve
      in a predicate. Not checked, although SQLite refuses them: a qualified column in a term, a
      qualifier naming another table, and a string-literal term (`('x')`). `retarget` does not
      rewrite `CREATE INDEX` columns.

Changed diagnostics: an index on an undeclared table is `UndeclaredTable` (was
`IndexTableResolution`, kept for an ambiguous table); an index on a view is `WrongObjectKind`; a
trigger on an undeclared target is `UndeclaredTable` or `UndeclaredView`, and another invalid
trigger `InvalidTrigger` (both were `EncodeError`); a table, view or index name taken by another
kind of object is `RelationNameCollision` (a table or view against a view was `EncodeError`;
index against table keeps `DuplicateIndex`); a differing `CREATE … IF NOT EXISTS` is
`IgnoredIfNotExists` instead of a duplicate or collision code. Tests: `tests/script-replay.test.ts`.

### Static replay: drops (ADR 0036, S3-2)

- [x] `DROP TABLE | INDEX | VIEW | TRIGGER [IF EXISTS] [schema.]name`
      (`src/codecs/drop-statement.ts`) is one statement member, `DROP`, with the tags `DropTable`,
      `DropIndex`, `DropView` and `DropTrigger`. `temp` scratch tables are ordinary structure.
- [x] An unqualified name is searched in `temp`, then `main`, then the attached schemas in
      attach order, then the schemas declared without `ATTACH`; found in several of those last
      ones, it is `IncompatibleChange` (nothing gives SQLite's order).
- [x] **H1 confirmed** on SQLite 3.54.1 (`libs/sqlite-driver/tests/replay-drop.test.ts`):
      foreign-key parents, view bodies and trigger bodies are accepted at `CREATE` and at the
      `DROP` of what they name, and fail only when used.
- [x] End resolution (`src/references.ts`): foreign-key parents, table sources, `IN table`,
      `INDEXED BY` and trigger action targets that name a dropped object must resolve in the final
      structure. A view body or trigger resolves unqualified names in its own schema, one in
      `temp` in any schema. A view does not resolve a foreign-key parent (`WrongObjectKind`).
- [ ] Not checked at the end: references to names that no statement ever dropped (accepted as
      before S3-2), columns, and the referenced key of a recreated parent.

Corrections to the SQLite rows of ADR 0036 Decision 3, observed natively:

- `DROP VIEW` also removes the view's triggers, as `DROP TABLE` removes the table's, `temp`
  triggers included.
- `IF EXISTS` has no effect when SQLite's lookup finds nothing: `DROP INDEX` looks among indexes
  and `DROP TRIGGER` among triggers, so another kind of object under that name is ignored.
  `DROP TABLE` and `DROP VIEW` look among both tables and views, and still fail on the other one.
  Without `IF EXISTS`, replay reports `WrongObjectKind` where SQLite may only say "no such …".
- For S3-3: `ALTER TABLE … RENAME TO` fails natively when a view names a dropped table.

Changed diagnostics: new codes `UndeclaredIndex`, `UndeclaredView` (as a drop failure),
`UndeclaredTrigger` and `IncompatibleChange`. Tests: `tests/drop.test.ts`.

### Static replay: ALTER TABLE (ADR 0036, S3-3)

- [x] `ALTER TABLE [schema.]t RENAME TO n | ADD [COLUMN] <column definition>`
      (`src/codecs/alter-table.ts`) is one statement member, `ALTER`. The table is looked up as a
      `DROP TABLE` target is.
- [x] **H4 confirmed, with one exception**, on SQLite 3.54.1
      (`libs/sqlite-driver/tests/replay-alter.test.ts`): with foreign keys on or off, the rename
      rewrites foreign-key parents of the table's schema, view and trigger bodies, trigger and
      index targets and table-qualified columns (`CHECK`, partial index `WHERE`). It does not
      rewrite `x IN t`. `src/rename-references.ts` mirrors this.
- [x] ADD COLUMN refuses what `src/add-column.ts` names; the planner's `unsupportedColumn` shares
      its NOT NULL rule and stays stricter (`CHECK`, `REFERENCES`, virtual generated columns and
      non-literal defaults replay). A foreign key of an added column resolves at the end and is
      reported at the `ADD COLUMN`.
- [ ] Not mirrored: SQLite also refuses a rename while a view or trigger reads a missing column,
      and accepts some refused `ADD COLUMN` forms on an empty table.

Corrections to ADR 0036, observed natively:

- Decision 3: `RENAME TO` also requires every view and trigger of the table's schema and of
  `temp` to find its tables and indexes, before and after the rename (`DependentObject`). Names
  starting with `sqlite_` or `pragma_` are not required. A `sqlite_` target is
  `IncompatibleChange`.
- Decision 4, item 2: a view that still names `t` after `DROP TABLE main.t` makes the rename of the
  replacement fail. Lowering drops the affected views before, so generated rebuilds are not
  affected.

Tests: `tests/alter-table.test.ts`.

#### Constraint actions (SQLite 3.53)

`ADD [CONSTRAINT n] CHECK (…) [ON CONFLICT …]`, `DROP CONSTRAINT n` and `ALTER [COLUMN] c SET NOT
NULL [ON CONFLICT …] | DROP NOT NULL` (`src/alter-constraint.ts`). Existing rows are not checked,
and there is no data-flow step. A table `CHECK` also reads `ON CONFLICT`, which SQLite stores and
ignores.

Native facts (bundled SQLite 3.54.1; `libs/sqlite-driver/tests/replay-alter.test.ts`):

- Views and triggers are not reparsed: broken ones do not prevent these actions.
- `ADD CONSTRAINT` refuses a name that any constraint of the table has. `ADD CHECK` refuses
  undeclared columns (double-quoted ones included), subqueries, parameters, aggregates, window
  functions and `RAISE`.
- `DROP CONSTRAINT` takes the first constraint of the name: it drops `CHECK`, `NOT NULL` and
  foreign keys, drops only the name of `DEFAULT`, `COLLATE` and generated columns, and refuses
  `PRIMARY KEY` and `UNIQUE`.
- `DROP NOT NULL` removes the column's first `NOT NULL` and accepts a column without one.
  `SET NOT NULL` does the same and appends the new one with the statement's conflict clause.

Version compatibility, probed 2026-12-19: SQLite 3.53.3 and 3.53.4 refuse `DROP CONSTRAINT` for a
column `REFERENCES` and a table `FOREIGN KEY` with `constraint may not be dropped: x`; SQLite 3.54.0
accepts and removes them, matching the 3.54.1 facts above. Static replay therefore refuses both on
every version with `IncompatibleChange` (`SQLite versions disagree on dropping a foreign key`),
rather than guessing the engine version. `CHECK` and `NOT NULL` drops and the name-only `DEFAULT`,
`COLLATE` and generated-column behavior matched on 3.53.4 and 3.54.0. Renaming to `oid` or `_rowid_`
and dropping `rowid` also change at 3.54.0: 3.53 accepts them and 3.54 refuses them, so their existing
conservative replay refusals and native tests use that measured threshold.

Every refusal is `IncompatibleChange`, except `UndeclaredTable`, `UndeclaredColumn` and
`WrongObjectKind` (a view).

- [ ] Not mirrored:
  - Function names, argument counts and collations of an added `CHECK` are not checked.
  - A label that names no constraint (`a CONSTRAINT x, b`) is not in the model.
  - Table constraints written after one label without a comma keep its name when SQLite removes
    the label.

### Static replay: DROP COLUMN (ADR 0036 Decision 3)

Native facts (bundled SQLite 3.54.1; `libs/sqlite-driver/tests/replay-alter.test.ts`):

- Refused (`IncompatibleChange`): a `PRIMARY KEY` or `UNIQUE` column, the last column that is not
  generated, and a rowid alias on a rowid table (3.50.4 accepts that one).
- Refused (`DependentObject`): an index (a string term and the partial `WHERE` included), a `CHECK`
  of the table or of another column, a table `FOREIGN KEY` child column, a generated column, and a
  view or trigger that does not resolve before or after the drop (conflict targets, `USING` and
  compound column counts included).
- Accepted: the column's own constraints, a foreign key that names it as parent, and trigger
  `UPDATE OF` lists, `INSERT` column lists and `SET` targets.
- Dropping the last column rebuilds the label that the first table constraint takes from the last
  column's last constraint; a matching name on that table constraint is treated as carried
  (`withoutColumn`, `src/alter-constraint.ts`).

`src/drop-column.ts` holds the table and index checks; views and triggers are traced as for
`RENAME COLUMN`. The replay adds no `Rewrite` cost, which ADR 0049 Decision 7 gives only to the
rebuild copy.

### Static replay: RENAME COLUMN (ADR 0047 Decision 4)

Native facts, on bundled SQLite and libSQL (SQLite 3.45.1), with foreign keys on or off
(`libs/sqlite-driver/tests/replay-alter.test.ts`, `libs/libsql/tests/native/replay.test.ts`):

- Rewritten: the table's `CHECK`, generated columns, key and foreign-key column lists, index terms
  (a string term naming the column included) and partial-index `WHERE`; `REFERENCES t (a)` of every
  table of the schema; the references of views and triggers that resolve to the column; `UPDATE OF`
  lists on the table; `INSERT` column lists and `SET` targets of trigger actions on it.
- Not rewritten: `DEFAULT` values, view and CTE column lists, `USING` lists, a bare `ORDER BY` term
  that names a result alias.
- Every view and trigger of the schema and of `temp` must resolve before and after. SQLite does not
  check `UPDATE OF` lists, `INSERT` column lists or `SET` targets of triggers.
- A result column without `AS` is named after its rewritten text, quoted as the statement quotes
  the new name.
- A missing column, an existing target (compared without case; a case change of the column itself
  is accepted) and a view are errors. Bundled SQLite refuses renames from or to a rowid alias on
  rowid tables; libSQL accepts them.

Design: `traceColumn` (`src/data-resolution.ts`) resolves each view and trigger and records the
references bound to the column, so unqualified names follow the same scoping as data statements;
`src/rename-references.ts` rewrites those nodes and the column lists. A second trace of the result
refuses what no longer resolves or is ambiguous. What cannot be mirrored is `DependentObject` or
`IncompatibleChange` (listed in the README).

### Static replay: data statements (ADR 0036, S3-4)

- [x] `INSERT [OR ROLLBACK] INTO … SELECT`, `UPDATE … SET … [WHERE]` and a query that starts with
      `SELECT` (`src/codecs/data-statements.ts`) are the members `INSERT`, `UPDATE` and `SELECT`.
- [x] `src/data-resolution.ts` resolves their names against the structure at the statement and
      changes nothing: sources, aliases, CTEs, correlated subqueries, result aliases, `USING`,
      `IN table`, `INDEXED BY` and the bodies of the views read. `rowid` resolves on tables
      without `WITHOUT ROWID`. `sqlite_schema` exists in `main`, `temp` and any schema that has
      held an object; `sqlite_sequence` per schema, once it has held an `AUTOINCREMENT` table (it is never dropped, as in SQLite).
- [x] The SQLite, D1 and libSQL lists of fixtures not replayable yet are empty.
- [x] Authored forms (ADR 0046 Decision 1, DMG-03-1): `DELETE FROM t [WHERE]` (member `DELETE`),
      `INSERT [OR verb] … VALUES | DEFAULT VALUES`, `INSERT … ON CONFLICT … DO NOTHING | DO UPDATE`
      (repeatable) and `UPDATE … SET … FROM … [WHERE]`. `Insert.or` replaces `orRollback`; an
      `Insert` without `query` is `DEFAULT VALUES`. Resolution: `excluded.<column>` reads the
      target's columns; `UPDATE … FROM` sources resolve like `SELECT` sources; conflict-target
      columns and `SET` columns are checked against the target.
      The language service reports their diagnostics and offers no symbols, as for `INSERT`/`UPDATE`.
      Native checks: `sqlite-driver`, `libsql-driver` and `d1-driver` apply every form.
- [x] Queries and inserts (SQG-06-1): `Select` is any query (`VALUES`, `WITH`); `Insert` has
      `with`, `replace` (`REPLACE INTO`, never with `or`), `alias` and `returning` (no `table.*`). An
      upsert `SET` item is `Assignment`: `column` or `columns`, with `columnAssignments` splitting a
      row value. The `WITH`, `REPLACE` and `VALUES` statement members are aliases of `Select` and
      `Insert`. Resolution: an alias hides the table's name in upsert clauses; `RETURNING` reaches
      the table by its unqualified name only, not the alias, `excluded` or result aliases; `WITH`
      names are relations everywhere but as the target.
- [x] `UPDATE` and `DELETE` (SQG-06-2): both have `with`, `alias`, `indexed` and `returning`;
      `Update` has `or` and `Assignment` items. An alias hides the table's name in `SET`, `WHERE` and
      `FROM`; `RETURNING` reaches the target by its table name only, as for `INSERT`, and no `FROM`
      source. `INDEXED BY` is checked as in `FROM`. Trigger bodies take no `WITH`, `RETURNING` or
      `INDEXED BY`, as in SQLite. Tests: `tests/update-delete-forms.test.ts`.
- [ ] Not checked: ambiguous names, column counts, whether a view target has an `INSTEAD OF`
      trigger, and the columns of table-valued functions other than `pragma_foreign_key_check`.
- [ ] Stricter than SQLite: an unresolved double-quoted name is not read as a string, and a `WITH`
      query is resolved even when nothing reads it.
- [ ] Looser than SQLite: `INDEXED BY` accepts any index of the table's schema, not only its own.

Tests: `tests/data-statements.test.ts`. A relation of an attached schema that the script did not create
resolves any column ([attached databases](#attached-databases-adr-0077-decisions-4-and-5)).

**Statements that cannot run in the transaction (ADR 0045 Decision 4.3, DMG-02-3).** In a document
that has a `BEGIN … COMMIT` envelope, `toDatabaseSchema` reports, located at the statement:
`PragmaInTransaction` for `PRAGMA foreign_keys` between `BEGIN` and `COMMIT` (SQLite ignores it in a
transaction; before `BEGIN` and after `COMMIT` it stays valid, as the generator writes it) and
`DataStatementOutsideTransaction` for `INSERT`, `UPDATE`, `DELETE` or `SELECT` before `BEGIN` or after
`COMMIT`. Scripts without an envelope (no-envelope mode, D1) are unaffected. Of the pragmas, only
setting `PRAGMA foreign_keys` is restricted; the [other pragmas](#pragma-adr-0053-decisions-2-43-6) are
not. Tests: `tests/transaction-rules.test.ts`.

**Read and write sets (ADR 0046 Decision 1.4, DMG-03-2).** `toDatabaseSchema(statements, side,
{ onDataStatement })` calls it once per `INSERT`, `UPDATE`, `DELETE` and `SELECT`, in order, after
the statement resolves. `resolveDataStatement` returns the sets (`Access`) with its failures; there
is no second resolver. The contract (`DataStatementUse`) is in
[core](../core/DEVELOPMENT.md). SQLite's rules:

- `kind`: `insert`, `update`, `delete`, `query`. `target`: the written table, `{ catalog: schema,
  name }` folded; absent for `query`.
- `overwrites`: the `UPDATE` `SET` columns and the `ON CONFLICT DO UPDATE` `SET` columns;
  `"every column"` for `INSERT OR REPLACE`, `REPLACE INTO` and `UPDATE OR REPLACE` (which deletes the
  rows that conflict), for an unresolved write and for a write to a view
  (its triggers write elsewhere); `[]` otherwise, `DELETE` included.
- `reads`: tables and columns read anywhere (`FROM`, joins and `USING`, subqueries, `WHERE`, `SET`
  values, conflict clauses, `RETURNING` (which also reads the target table); `*` reads every column of its sources). A view is listed with the
  tables its query reads, recursively. `UPDATE`, `DELETE` and any `ON CONFLICT` also read the
  target table; `INSERT … VALUES` does not. `excluded.*` and the conflict-target columns are not
  reads. A table-valued function reads "every table".
- `writes`: the target table with the assigned columns (`UPDATE`, `ON CONFLICT DO UPDATE`), the
  listed columns or all of them (`INSERT` without a list, `DEFAULT VALUES`, `OR REPLACE`, `REPLACE`); no
  columns for `DELETE`.
- Any failed name makes `reads` and `writes` "every table", the statement being reported even
  when the replay fails.
- `print` is the statement member's encoding without terminator; `condition` encodes the `WHERE`
  of `UPDATE` and `DELETE`, absent otherwise.
- Not modeled: writes by triggers and by foreign-key actions of the target table.

Tests: `tests/data-statement-use.test.ts`.

### Statement edits (ADR 0037, SCR-11-2)

`dialect.editStatements` is `sqliteStatementEditor(grammar)`: D1 inherits the SQLite record, and libSQL builds its own from its grammar. `skip` removes the statement and its `;`. `retarget` writes the statement in encoded form, so comments inside it are lost; the target is one unqualified name, and the written schema stays.

| Failure                                | Renamed in the statement                                                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `UndeclaredTable`, `UndeclaredView`    | table sources and qualifiers, statement targets, foreign-key parents                                                                           |
| `UndeclaredColumn` (data statements)   | `INSERT` columns, `UPDATE` and `ON CONFLICT` assignments, conflict targets and column references that the table can hold (`excluded` included) |
| `UndeclaredIndex`, `UndeclaredTrigger` | the `DROP` name; `INDEXED BY` for an index                                                                                                     |

Without a catalog, an unqualified column belongs to the innermost query level that has sources, and is renamed only when the table is one of them. A statement in which nothing is renamed, and any other code, is refused as `UnsupportedRetarget`; replaying the result is the caller's check.

`dialect.carryStatements` (ADR 0050) is core `statementCarrier` over the same delimitation: the carried text replaces the `-- Fill: write the data step here.` line. An `inPlace` `INSERT` takes the replaced one's target name (`__uncutsql_rebuild` numbers differ) and is then re-encoded. D1 removes the member from the inherited record, and libSQL does not set it.

### Static replay: native comparison (ADR 0036, S3-5)

- [x] Rebuilds and drop guards replay through their statements' own effects; no pattern is
      recognized as a unit.
- [x] **H9 confirmed:** the SQLite dialect has no `normalizeSchema`. SQLite stores the `CREATE`
      text, and every SQLite schema fixture and equivalence pair compares equal without folding,
      constraint form, names and order included.
- [x] `libs/sqlite-driver/tests/replay-native.test.ts` compares static replay with the model the
      driver reads back after in-memory native replay (`adopt`), on every conformance fixture
      (up, and up then teardown) and on rebuild, rename, add-column, drop and drop-guard
      transitions. The SQLite list of fixtures not replayable yet is empty.
- [x] Attached schemas cannot go through the driver: `tests/attached-native.test.ts`
      ([ADR 0077 Decision 11.4](../../docs/adr/0077-sqlite-attached-and-virtual-tables.md#decision-11--driver))
      runs scripts on `node:sqlite` (3.54.1) and, after each statement, compares
      `pragma_database_list` and each attached `sqlite_schema` with replay's attachment state
      (`observeAttachments`, not a package export). It also checks that both refuse the same
      `DETACH` statements.

### Static replay: transactions and savepoints (ADR 0053 Decision 4)

Transaction state is per document, and a document starts with no open transaction.

| Statement          | Effect on replay                                                                        | `UnmatchedTransaction` when |
| ------------------ | --------------------------------------------------------------------------------------- | --------------------------- |
| `BEGIN` (any mode) | Saves the state                                                                         | a transaction is open       |
| `COMMIT`, `END`    | Closes the transaction and clears the savepoints                                        | none is open                |
| `ROLLBACK`         | Restores the state at the transaction start and clears the savepoints                   | none is open                |
| `SAVEPOINT name`   | Saves the state; opens a transaction if none is open                                    | never                       |
| `RELEASE name`     | Drops the latest savepoint of the name and those after it; ends a transaction it opened | no savepoint matches        |
| `ROLLBACK TO name` | Restores the latest savepoint of the name, keeps it and drops those after it            | no savepoint matches        |

- Names match case-insensitively.
- `ATTACH` and `DETACH` are not undone: the attachments are kept outside the saved state. A schema
  detached since the save does not come back with its objects.
- The restored state carries no trace of the undone statements: objects, failed names and pending
  end-of-script references. Diagnostics they already reported stay.
- `toDataFlow` turns the flow of each undone statement into a `StructureFlow` without steps, keeping
  its costs. `onDataStatement` still reports every data statement.
- Every `BEGIN` form opens the envelope of the transaction rules, and `END` closes it as `COMMIT` does.
- Tests: `tests/transaction-rules.test.ts`.

### PRAGMA (ADR 0053 Decisions 2, 4.3, 6)

Any name parses to `Pragma`; the grammar does not enumerate names. The canonical print is
`PRAGMA [schema.]name`, `…name=value` or `…name(value)`, with names and values as written. Replay
compares names case-insensitively and ignores the schema.

| Class                                                                                               | Pragmas of [sqlite.org/pragma.html](https://sqlite.org/pragma.html)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `foreign_keys` rules: no structural effect; setting it inside the envelope is `PragmaInTransaction` | `foreign_keys`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `NotModelledYet` when set to a value SQLite reads as true; otherwise no effect                      | `legacy_alter_table`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `OpaqueStatement`, every form, the query included                                                   | `writable_schema`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| No structural effect, no data-flow step                                                             | `analysis_limit`, `application_id`, `auto_vacuum`, `automatic_index`, `busy_timeout`, `cache_size`, `cache_spill`, `cell_size_check`, `checkpoint_fullfsync`, `collation_list`, `compile_options`, `data_version`, `database_list`, `defer_foreign_keys`, `encoding`, `foreign_key_check`, `foreign_key_list`, `freelist_count`, `fullfsync`, `function_list`, `hard_heap_limit`, `ignore_check_constraints`, `incremental_vacuum`, `index_info`, `index_list`, `index_xinfo`, `integrity_check`, `journal_mode`, `journal_size_limit`, `legacy_file_format`, `locking_mode`, `max_page_count`, `mmap_size`, `module_list`, `optimize`, `page_count`, `page_size`, `pragma_list`, `query_only`, `quick_check`, `read_uncommitted`, `recursive_triggers`, `reverse_unordered_selects`, `schema_version`, `secure_delete`, `shrink_memory`, `soft_heap_limit`, `stats`, `synchronous`, `table_info`, `table_list`, `table_xinfo`, `temp_store`, `threads`, `trusted_schema`, `user_version`, `wal_autocheckpoint`, `wal_checkpoint` |

- Deprecated, debug-only and unknown names have no structural effect, as unknown names have in SQLite.
- Modelled settings (Decision 4.3): `foreign_keys`, and `legacy_alter_table`, which changes what a
  later `RENAME` does and is refused when on. No other setting changes how replay reads statements.
- True is ON, YES, TRUE or a nonzero integer, bare or as a string. As in SQLite, a negative number is
  false.
- Parsing does not make a pragma runnable: the [driver](../sqlite-driver/DEVELOPMENT.md) authorizer
  is unchanged.
- Tests: `tests/pragma.test.ts`.

### Operational and environment statements (ADR 0053 Decisions 2, 3, 5)

| Statement | Replay                                                                                             |
| --------- | -------------------------------------------------------------------------------------------------- |
| `ANALYZE` | `main`, `temp` or an attached schema alone is a schema; any other name is a table, view or index   |
| `REINDEX` | `BINARY`, `NOCASE`, `RTRIM` and `EXPRESSIONS` alone; any other name as for `ANALYZE`               |
| `VACUUM`  | The schema is `main`, `temp` or attached; the names in the `INTO` expression resolve with no table |
| `EXPLAIN` | Applies its statement, keeps the diagnostics and restores the structure and the locks (`snapshot`) |
| `ATTACH`  | Adds a schema ([attached databases](#attached-databases-adr-0077-decisions-4-and-5))               |
| `DETACH`  | Removes the schema ([attached databases](#attached-databases-adr-0077-decisions-4-and-5))          |

- A missing name is `UndeclaredTable` (`UndeclaredColumn` inside `INTO`). SQLite's autoindex names
  and `sqlite_stat1` are not modelled, so they count as missing.
- The explained statement never reaches `transactionReplay`, `transactionRules` or
  `onDataStatement`, and has no data-flow step. `EXPLAIN EXPLAIN` is a parse error, as in SQLite.
- The language service gives a table name of `ANALYZE` and `REINDEX` as an occurrence of the table,
  and nothing inside `EXPLAIN`.
- Parsing does not make a statement runnable in a migration: that is the driver's decision.
- Tests: `tests/database-statements.test.ts`.

### Attached databases (ADR 0077 Decisions 4 and 5)

Checked on SQLite 3.54.1 (`node:sqlite`). Tests: `tests/attached-databases.test.ts`. An attached
schema has a known part, the objects the document creates, and an unknown part.

- A qualified name the document neither created nor dropped is an opaque relation (`Relation` kind
  `opaque`: any column and `rowid` resolve). `DROP` of it is accepted and the name is then dropped;
  `RENAME TO` makes the new name a known opaque relation; other `ALTER TABLE` actions, `CREATE INDEX`
  and `CREATE TRIGGER` on it are accepted, the last two making the target known. `CREATE TABLE … AS`
  that needs one of its column names or types is `NotModelledYet`. Names starting with `sqlite_` take
  no DDL.
- An unqualified name found nowhere while a database is attached is `NotModelledYet` (data
  statements, `DROP` with or without `IF EXISTS`, `ALTER`, index and trigger targets, `ANALYZE`,
  `REINDEX`).

- `ATTACH` checks its expression with no relation in scope; a bare identifier is a string.
  Refusals: `DuplicateNamespace` (`main`, `temp`, an attached name), `IncompatibleChange` (an
  eleventh database). `DETACH`: `IncompatibleChange` (`main`, `temp`, locked),
  `UndeclaredNamespace`.
- A schema name that is neither `main`, `temp` nor attached is a schema of the model, as without
  `ATTACH` (`CREATE TABLE aux.t` is accepted).
- `ATTACH … AS aux` while such a schema `aux` holds objects is `DuplicateNamespace`, so that the
  end of the attachment does not remove them.
- With a database attached, a view or trigger outside `temp` naming another schema is
  `IncompatibleChange`. An index or a trigger without a schema does not reach an attached table.
- Locked: in an open transaction, a statement read or wrote the schema (through views and the
  triggers it fires; `IF EXISTS` over a missing name and some pragmas read every schema), or
  `BEGIN IMMEDIATE` or `EXCLUSIVE` started after the attachment. `EXPLAIN` locks nothing.
  Known edge, not modelled: `REINDEX NOCASE` (a collation) in an open transaction locks the
  attached schemas that use it. On SQLite 3.54.1 (node:sqlite), `BEGIN; REINDEX NOCASE; DETACH aux;`
  fails with `database aux is locked`, while replay accepts it. After `COMMIT` or `ROLLBACK`
  the `DETACH` succeeds.
- `EXPLAIN ATTACH` and `EXPLAIN DETACH` check the expression only: SQLite refuses the rest when
  the statement runs.
- Attachments end with their document. A `temp` view or trigger that then still reads one is
  `DependentObject`, at the statement that created it. After `DETACH`, such an object stays and
  its references, a trigger's target included, are resolved at the end of the script.
- An unqualified target of a `temp` trigger resolves as any unqualified name does, opaque relations
  included. `INDEXED BY` an index that an attached file may have is accepted on an opaque table
  only (`Catalog.hasIndex` is `undefined` there).
- `CREATE TRIGGER` on a relation of known kind checks that kind (`InvalidTrigger`); an unknown
  target takes the kind of the timing. A trigger dropped with its table is known as dropped.
- After a `ROLLBACK` or `ROLLBACK TO` that follows `DETACH`, the references of `temp` objects to the
  detached schema are unresolved, as after `DETACH` itself.

### Table options hook

`sqliteGrammar({ tableOptions })` replaces the options read after a CREATE TABLE
definition. The hook receives `sqliteTableOptions` (`["WITHOUT ROWID", "STRICT"]`,
frozen) and returns a non-empty list of uppercase word sequences, tried in order:
`(base) => [...base, "FOO BAR"]`. The assembly copies and freezes the result into
`grammar.tableOptions` and builds the codec with `tableOptionsRule`, which
`createTableStatementBodyRule` receives as `tableOptions`; nothing module-level is
read or mutated. The option type is the `Option extends string` parameter of
`CreateTable`, `CreateTableStatement`, `CreateTableStatementRules`, the CREATE
TABLE rule factories, `SqliteGrammar` and its override types, inferred from the
hook and defaulting to `TableOption`. Tests: `tests/table-options-override.test.ts`
and `tests/types.typecheck.ts`. Type checks that compare option arrays of a new
option type cost about 1,800 instantiations (TypeScript instantiates every array
method); compare the element types instead ([record](../../docs/dialects-poc.md#dia-13-2-table-options-hook)).

## Parser refusals (ADR 0053 Decision 1.4)

The rejection probes of `apps/syntax-coverage/catalogs/sqlite` hold the grammar to what SQLite's
parser refuses; `tests/rejections.test.ts` compares these rules with `node:sqlite`. A rule that
depends on several parts of a node uses `restricted` (`src/operators/restricted.ts`), which refuses
on decoding and encoding.

- Only the last `ON CONFLICT` clause may omit its target, and `DEFAULT VALUES` takes none.
- A window frame cannot go from `CURRENT ROW` to `PRECEDING`, or from `FOLLOWING` to `PRECEDING` or
  `CURRENT ROW`. Without `BETWEEN`, it ends at `CURRENT ROW`.
- `?0` is not a parameter. The upper bound is a build option of SQLite and is not checked.
- `ATTACH` and `DETACH` names are expressions to SQLite, so bare `CAST` and `RAISE` are refused
  (`names.databaseName`).

## Other statement families still to implement

Forms that the catalog does not list, so the syntax report does not count them. Each is a parse
error today.

| Family                  | Remaining input syntax                                                 |
| ----------------------- | ---------------------------------------------------------------------- |
| Queries                 | Contextual-keyword/legacy-quoting compatibility and further edge cases |
| Data changes            | In trigger bodies: a table alias, row-value `SET`, `UPDATE … FROM`     |
| Transactions            | The undocumented name after TRANSACTION (`BEGIN TRANSACTION t`)        |
| Database administration | `ATTACH … KEY`, an expression as the name of `ATTACH` or `DETACH`      |

The migration renderer can emit some of these statements without exposing parsers
for them. For example, generating INSERT … SELECT does **not** mean that
`schema.decode` accepts it.

## Model and migration coverage

- [x] Convert supported table ASTs to/from serializable core database models.
- [x] Render table creation, explicit table renames and dependency-ordered drops.
- [x] Append eligible columns with ALTER TABLE ADD COLUMN.
- [x] Rebuild tables for supported column, constraint and table-option changes.
      Copy matching names, use defaults for new columns, recompute generated values,
      preserve accessible hidden rowids and retained AUTOINCREMENT high-water marks.
- [x] Report data-loss warnings and reject unsupported copy/dependency plans.
- [x] Apply explicit column-rename decisions through rebuild copy mappings, including type/constraint changes.
- [ ] Infer rename candidates by similarity or define custom data transformations.
- [x] Parse and model standalone indexes, including unique, expression and partial indexes. Recreate desired indexes after rebuilds.
- [x] Model and preserve views during rebuilds.
- [x] Model and preserve triggers during rebuilds.
- [ ] General cross-dialect conversion or arbitrary migration-script parsing.

Core owns comparison and logical planning; this dialect lowers those procedures
and renders SQL. Execution is supplied separately by `@uncutsql/sqlite-driver`,
which currently applies migrations to persistent main SQLite databases. See the
[workspace migration documentation](../../DEVELOPMENT.md#generate-migration-files-with-a-lock)
for execution, drift-checking and rebuild limitations.

A JSON-restored model with `externals` (ADR 0024) is refused by name in `fromDatabaseSchema` and
in lowering of either model (`UnsupportedExternal`). So are `extensions` and
`externals.extensions` (ADR 0026, `UnsupportedExtension`).

The exported `dialect.resolveSemanticSchema` derives column types, read
nullability, write policies and key relationships from a structural schema,
including JSON-restored schemas, without a database connection. Its result
includes diagnostics for invalid STRICT column types and unresolved foreign
keys. Views are reported as unsupported relations with their declared column
names when available.

A virtual table is a relation of kind `virtualTable` (`src/semantic-virtual-tables.ts`, ADR 0077
Decision 12). It is `unsupported`, with `sqlite.virtual-table.unsupported`, when its columns are not
known. Visible columns of writable modules hold any value, except the R*Tree `id` and coordinates;
those of read-only modules have the reported types. The `_shape` of `geopoly` must be inserted and
is never `NULL`. Columns that a contentless table does not store have any value, nullable: the type
serves reads and writes, and an insert takes any value, so it is wider than the `NULL` a read
returns. `hiddenColumns` holds `rowid`
(unless a column takes the name, or the module is an R*Tree), then the module's hidden columns:
`rank` is real, the table-named column opaque, `docid` integer. The key is `rowid`, or the R*Tree
`id`.

### Type-change review

SQLite, D1 and libSQL share the [ADR 0042 classification matrix](../../docs/adr/0042-type-change-guards.md#classification-and-copy).
Only ordinary typed STRICT source columns use a single storage class plus NULL.
Every other source uses all storage classes. Generated destinations skip review.
Lowering reports `UnsupportedTypeChange` for TEXT-affinity targets whose source may
hold BLOBs. Fallback validation checks destination affinity, STRICT typing,
nullability and reproducible CHECK constraints.
Lowering reports `UnresolvedTypeChange` when resolved decisions lack a required loss or failure
answer, so callers that skip `dialect.typeChange` cannot emit an unguarded cast for such a retype.

Rebuilds cast retyped writable columns to the destination affinity and use `CAST(value AS ANY)`
for STRICT ANY. NUMERIC copies explicitly normalize integral REAL results per ADR 0042 P2.
`typeChange.conversionKind` is therefore always `explicit`: a copy without the cast is authored.
An `accept_failure` answer counts unconvertible values from the mapped old column in a
scratch table before copying. The named CHECK reports `type_change_failure` with the target
column and type. D1 runs the check inside the closure's transactional batch.
A fallback uses `CASE` to substitute the validated literal for failed conversions. NULL
passes through, and values that convert with loss still use the cast.

A loss guard runs before the copy, after the failure guard for the same conversion. Its
`type_change_loss` CHECK counts convertible non-NULL values with a wrong destination
storage class or a failed round trip. Numeric comparisons bypass affinity, and spelling
comparisons use BLOB bytes. INTEGER to REAL also compares the cast directly with the
original INTEGER to catch saturation at the upper bound.

The exact decimal comparison uses recursive SQL shared by all three paths. It scales a
finite REAL by powers of two to obtain an integer significand, then multiplies decimal digits
in 15-digit chunks by two for positive binary exponents or by five for negative exponents.
For negative exponents the power of five also gives the decimal scale. The comparison
normalizes both spellings to sign, significant digits and scale, with a separate zero case.
Native replay tests cover the P12 bounds on bundled SQLite and libSQL and exercise D1's
transactional batch SQL on bundled SQLite.

## Verification

Tests combine fixtures from the previous implementation, parse/encode round trips,
source-map assertions, compile-only type checks and native SQLite behavior checks.
SQLite is used **in tests**, not imported by the dialect's production code.
The syntax report ([SQLite](../../docs/syntax-coverage/sqlite.md)) measures the grammar form by form
against node:sqlite; `tests/rejections.test.ts` checks the rejection probes. It is not a conformance
score: the [forms outside the catalog](#other-statement-families-still-to-implement) are not counted.

`tests/conformance.test.ts` runs the shared `@uncutsql/conformance` grammar and model checks.
The development-only export `@uncutsql/sqlite/conformance` (`tests/conformance/corpus.ts`)
provides `schemas`: `tests/fixtures/schema/valid/*.sql` and the demo's
`apps/demo/examples/evolution/*.sql`, and `sqliteCorpus` and `extend` from `tests/conformance/rules.ts`: the
grammar's rule corpus, which a derived grammar extends with its own inputs. It is not published (absent from `publishConfig.exports`; `files`
is `dist`).

The same test runs `replayConformance`
([ADR 0036](../../docs/adr/0036-script-semantics.md) Decision 8) over `schemas`, `equivalences` and
`differences`. The pairs are `tests/fixtures/{equivalence,difference}/<name>.{a,b}.sql`, whole
scripts whose comments mean nothing, exported by `@uncutsql/sqlite/conformance`; D1
(`tests/conformance.test.ts`) and libSQL (`tests/model.test.ts`) run them too. Each of the three
test files has its own `notReplayableYet` literal, from fixture name to the ADR's slice expected to
make it pass. A listed fixture that starts passing fails the test until it is removed from the list,
in every target that lists it.

## Parser speed budget (SQLite grammar roadmap, ADR 0053 Decision 7.3)

Baseline of the [SQLite grammar roadmap](../../docs/roadmaps/sqlite-grammar.md), from
`pnpm bench:dialects`:

- command: `pnpm bench:dialects --runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --postgresql-tables 25`
- commit: 59044e2c
- node: v24.22.3
- os: darwin 25.6.0 arm64
- cpu: Apple M1 Pro (10 logical cores)

| Document                                       | Bytes  | Stmts | Operation                             | Median ms | p95 ms   |
| ---------------------------------------------- | ------ | ----- | ------------------------------------- | --------- | -------- |
| synthetic (200 tables)                         | 257203 | 766   | parse                                 | 671.809   | 678.532  |
| synthetic (200 tables)                         | 257203 | 766   | format (encode)                       | 117.953   | 132.871  |
| synthetic (200 tables)                         | 257203 | 766   | toDatabaseSchema                      | 337.316   | 460.066  |
| synthetic (200 tables)                         | 257203 | 766   | analyzeSchema (diagnostics + outline) | 1163.747  | 1337.641 |
| synthetic (200 tables) + trailing syntax error | 257249 | 767   | analyzeSchema (diagnostics + outline) | 672.268   | 680.294  |

Sum of the `parse` medians of the 9 SQLite demo files: 8.058 ms.

Budget: at SQG-09, run `pnpm bench:dialects` with default parameters on the SQG-01 commit and on the
final commit, on the same machine, in the same session. The SQLite synthetic (200 tables) `parse`
median and `analyzeSchema (diagnostics + outline)` median, and the sum of the demo files' `parse`
medians, may each be at most 25% higher on the final commit. Comparing both commits on one machine
removes machine variance; the absolute numbers above are for reference only. Above budget, SQG-09
does not close until the parser is brought back within it.

**Result (SQG-09, rerun on the branch head).** `pnpm bench:dialects` with default parameters, both
commits measured in one session on the same machine (node v24.22.3, Apple M1 Pro), alternating
base and head, two runs each. Medians in ms, run 1 / run 2:

| Measure                                                        | `59044e2c` (SQG-01) | `15123e34` (final)  | Ratio       | Limit |
| -------------------------------------------------------------- | ------------------- | ------------------- | ----------- | ----- |
| synthetic (200 tables) `parse`                                 | 917.167 / 716.379   | 718.593 / 690.404   | 0.78 / 0.96 | 1.25  |
| synthetic (200 tables) `analyzeSchema (diagnostics + outline)` | 1241.004 / 1193.617 | 1196.145 / 1289.436 | 0.96 / 1.08 | 1.25  |
| sum of the 9 SQLite demo files' `parse`                        | 8.077 / 8.547       | 8.253 / 8.193       | 1.02 / 0.96 | 1.25  |

All three are within budget in both runs. The base's first synthetic `parse` (917 ms) is an outlier
of a three-sample measure; the earlier SQG-09-3 run on `0758087c` gave 1.01, 1.08 and 1.00.

### Attached databases and virtual tables roadmap (ADR 0077)

Baseline of the [roadmap](../../docs/roadmaps/sqlite-attached-virtual.md) (SQV-01, 2026-12-27, load
about 4 to 5), from `pnpm bench:dialects`:

- command: `pnpm bench:dialects --runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --postgresql-tables 25`
- commit: ad653e2e
- node: v24.22.3
- os: darwin 25.6.0 arm64
- cpu: Apple M1 Pro (10 logical cores)

| Document                                       | Bytes  | Stmts | Operation                             | Median ms | p95 ms   |
| ---------------------------------------------- | ------ | ----- | ------------------------------------- | --------- | -------- |
| synthetic (200 tables)                         | 257203 | 766   | parse                                 | 744.485   | 862.566  |
| synthetic (200 tables)                         | 257203 | 766   | format (encode)                       | 140.085   | 179.709  |
| synthetic (200 tables)                         | 257203 | 766   | toDatabaseSchema                      | 368.811   | 408.616  |
| synthetic (200 tables)                         | 257203 | 766   | analyzeSchema (diagnostics + outline) | 1292.900  | 1298.372 |
| synthetic (200 tables) + trailing syntax error | 257249 | 767   | analyzeSchema (diagnostics + outline) | 792.920   | 851.828  |

Sum of the `parse` medians of the 9 SQLite demo files: 9.677 ms.

Budget: at SQV-09, run `pnpm bench:dialects` with default parameters on `ad653e2e` and on the final
commit, on the same machine, in the same session. On the final commit, each of these may be at most
25% higher: the synthetic (200 tables) `parse` median, `analyzeSchema (diagnostics + outline)` median
(`languageService.analyze`) and `toDatabaseSchema` median, and the sum of the demo files' `parse`
medians. Above budget, SQV-09 does not close.

**Result (SQV-09).** `pnpm bench:dialects` with default parameters, both commits measured on
2026-12-28 in one session (node v24.22.3, Apple M1 Pro, load about 4 to 8), alternating head and
base. Medians in ms, run 1 / run 2 / run 3:

| Measure                                                        | `ad653e2e` (base)              | `5867d5a9` (final)             | Ratio              | Limit |
| -------------------------------------------------------------- | ------------------------------ | ------------------------------ | ------------------ | ----- |
| synthetic (200 tables) `parse`                                 | 675.720 / 681.248 / 665.003    | 680.555 / 668.433 / 682.425    | 1.01 / 0.98 / 1.03 | 1.25  |
| synthetic (200 tables) `analyzeSchema (diagnostics + outline)` | 1102.844 / 1138.946 / 1111.873 | 1141.871 / 1403.277 / 1165.577 | 1.04 / 1.23 / 1.05 | 1.25  |
| synthetic (200 tables) `toDatabaseSchema`                      | 330.508 / 333.769 / 324.931    | 357.019 / 533.574 / 366.632    | 1.08 / 1.60 / 1.13 | 1.25  |
| sum of the 9 SQLite demo files' `parse`                        | 8.083 / 8.013 / 7.677          | 7.735 / 8.132 / 7.834          | 0.96 / 1.01 / 1.02 | 1.25  |

All four are within budget. Run 2 put the final `toDatabaseSchema` above it (a three-sample
measure); run 3 is the rerun and did not confirm it.

## Migration script format

`encodeMigration` writes a script that `@uncutsql/sqlite-driver` executes and that a second driver
would read. It has this shape, in order:

1. `-- WARNING:` lines, one per plan warning.
2. For a rebuild, the comment `-- Rebuild: run outside a transaction; …` and `PRAGMA foreign_keys=OFF;`.
   Only these two lines precede `BEGIN`.
3. One `BEGIN;`, or `BEGIN IMMEDIATE;` when the plan has a drop guard or a
   [fill](#draft-layout-adr-0047), then the statements, then one `COMMIT;`.
4. For a rebuild only, `PRAGMA foreign_keys=ON;` after `COMMIT`. Nothing else appears outside the
   envelope.

A plan with no operation is `BEGIN;`, `COMMIT;`, or `""` in a profile without an envelope.

Inside the envelope, the scratch tables live in `temp`: `temp.__uncutsql_drop_guard` for a drop
guard (`CREATE TABLE`, `INSERT OR ROLLBACK INTO`, `DROP TABLE`) and `temp.__uncutsql_migration_guard`
for a rebuild or view drop. Virtual tables are written as `CREATE VIRTUAL TABLE` (schema-qualified,
never `IF NOT EXISTS`), `ALTER TABLE … RENAME TO`, `DROP TABLE` and
`INSERT INTO <t> (<t>) VALUES ('rebuild');`. A copy of a virtual table is, in this order, the
replacement's `CREATE VIRTUAL TABLE` as `__uncutsql_rebuild`, `INSERT OR ROLLBACK INTO … SELECT` of
`rowid` (an R*Tree's `id`) and the columns, the guard in `temp.__uncutsql_fit_guard` when a value
could be converted, `DROP TABLE` and `ALTER TABLE … RENAME TO`. The driver accepts `main` and `temp` names only and no ATTACH or
DETACH; savepoints are allowed in the body. Its only other body PRAGMA is `foreign_key_check`.

This format is a contract. A change to it is a breaking change of this package and is recorded
under [Breaking changes](#breaking-changes).

### Draft layout (ADR 0047)

With at least one `migrate` answer, for a down (`DatabaseMigration.down`) that re-creates
something, or with `DatabaseMigration.carry` (ADR 0050), `MigrationPlan.fill` is set and the body
is written in phases (`src/phases.ts`). Otherwise nothing below applies. `carry` alone adds no
fill lines under the placeholder.

A down uses the same layout (ADR 0047 Decision 6): what up removed is a new table or an added
column, relaxed, and a retyped column is migrated back. Its fill lines start with one
`-- main.t.c is re-created empty.` (or `-- table main.t …`) per re-created subject. The contract
rebuild restores the parent's column order and constraints. Guards on what up added are unchanged.
A down that cannot be laid out is written as the unavailable record, with the error as reason.

| Position      | Content                                                                                                           |
| ------------- | ----------------------------------------------------------------------------------------------------------------- |
| `-- Expand`   | Guard table and catalog preflights (on the previous names)                                                        |
|               | Table renames: kept ones, and `__uncutsql_old_<t>` for a migrated table whose name a new view or index takes      |
|               | Column renames: `__uncutsql_old_<c>` for a migrated column whose name is reused, then kept renames                |
|               | New tables, relaxed, and relaxed `ADD COLUMN`s (generated columns after the added columns they read)              |
|               | New views that read nothing rebuilt or created after the fill, and whose name is free                             |
| `-- Fill: …`  | One `-- main.t.c still holds the old values.` or `-- table main.t …` line per migrated subject                    |
| `-- Contract` | Drop guards, trigger, view and index drops, table drops                                                           |
|               | One rebuild per table that needs one, copying by final name (temporary and removed columns are not in the target) |
|               | New indexes, the other views, triggers, view checks, foreign-key checks                                           |

A relaxed column drops `NOT NULL`, `CHECK`, `REFERENCES`, `UNIQUE` and `PRIMARY KEY`; a relaxed
table also drops table constraints, except the primary key of a `WITHOUT ROWID` table. A new table
is rebuilt only when relaxing changed it; its integer primary key is copied as written, with no
rowid to preserve. A migrated type change has no cast and no ADR 0042 guard.

`MigrationPlanError` codes of this layout: `UnsupportedColumnAddition` (non-constant default or
stored generated column), `UnsatisfiableOrder` (a new or renamed table takes the name of a view or
index dropped after the fill) and `TemporaryNameCollision`.

Limits:

- A column added to an existing table as its `INTEGER PRIMARY KEY` is `UnsupportedRowCopy`: the
  rebuild cannot both keep rowids and carry the filled values.
- A rename that static replay refuses (for example, a view naming a result column after the text of
  an expression on the renamed column) is not detected here: `generate` fails at validation.

### Model profile

`sqliteModel(profile?)` (`src/database.ts`, ADR 0017 Decision 4) returns
`{ toDatabaseSchema, fromDatabaseSchema }`; the exported functions are `sqliteModel()`'s.

| Field           | Default (`sqliteModelProfile`)                                         | Use                                                                                                                                                                                                                                                   |
| --------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `grammar`       | the default grammar                                                    | Encodes each table, index, view and trigger for validation, and rereads restored models.                                                                                                                                                              |
| `statementRule` | none                                                                   | Called after each CREATE TABLE, INDEX or VIEW and ALTER TABLE that applied, with the declaration it created or changed and all current ones; its diagnostics are located at that statement. The statement stays applied, so later ones still resolve. |
| `tableOptions`  | `{ STRICT: "sqlite:STRICT", "WITHOUT ROWID": "sqlite:WITHOUT ROWID" }` | Option word → model key, in this order in both directions. Other keys are refused on restore.                                                                                                                                                         |

A grammar with other option words passes `SqliteModelProfile<Option>`, which types
`tableOptions` with one key per word; `sqliteModel` throws a `TypeError` for an unmapped word
and for two words on one key. `tests/profiles.test.ts` proves `grammar` and `tableOptions`
with a made-up `FOO BAR` option; libSQL's tests cover `statementRule`. Codecs come from `src/profile-codecs.ts`: the default grammar maps to the
published codecs, any other grammar to its `createTable`, `columnDefinition`, statement members
(INDEX, VIEW, TRIGGER) and `lexical.names.identifier`. Past the profile boundary, option words
are opaque strings: `MigrationPlan` keeps SQLite's types.

### Lowering profile

`sqliteLowering(profile?)` (`src/migration.ts`, ADR 0016 Decision 2) returns
`{ lowerMigration, encodeMigration }`. Each field given replaces the default of
`sqliteLoweringProfile`; the exported `lowerMigration` and `encodeMigration` are
`sqliteLowering()`'s, and the format above is the default profile's. `tests/lowering.test.ts`
compares the default instance with scripts recorded before profiles existed
(`tests/fixtures/migration/default-scripts.json`, scenarios in `tests/lowering-corpus.ts`).

| Field               | Value                            | Script                                                                                                                                                                 |
| ------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `envelope`          | `"transaction"` (default)        | Items 2–4 above: `BEGIN`/`COMMIT`, and for a rebuild the comment and the `foreign_keys` pragmas.                                                                       |
|                     | `"none"`                         | Only the `-- WARNING:` lines, then the body: no comment, pragma, `BEGIN` or `COMMIT`. The executor owns atomicity. Refused for now (below).                            |
| `scratchSchema`     | `"temp"` (default)               | `temp.__uncutsql_migration_guard` and `temp.__uncutsql_drop_guard`.                                                                                                    |
|                     | `"main"`                         | The same tables in `main`, under names that avoid every table, view and index of both schemas (`_1`, `_2`… suffixes). Each is dropped in the same script.              |
| `abortStatement`    | `"INSERT OR ROLLBACK"` (default) | The verb of the guard inserts (drop guards, preflight counts, `foreign_key_check` counts) and of the rebuild row copy. A failure rolls the transaction back.           |
|                     | `"INSERT"`                       | `INSERT INTO` in the same places. A failure aborts the statement and leaves the transaction open; the executor rolls back. `sqlite_sequence` inserts are always plain. |
| `referencedRebuild` | `"disableForeignKeys"` (default) | Foreign keys are disabled around a rebuild by the envelope's pragmas.                                                                                                  |
|                     | `"closure"`                      | Foreign keys stay on; referencing tables are rebuilt too (below). The transaction envelope is only `BEGIN`/`COMMIT`: no rebuild comment or pragma.                     |

`sqliteLowering` throws a `TypeError` for a value outside these sets, and for `envelope: "none"`
without `referencedRebuild: "closure"`: nothing else keeps foreign keys valid around a rebuild.
The internal `loweringOf` skips these checks; tests use it to show the `"none"` format.

Two more fields (ADR 0017 Decision 4), outside `SqliteLoweringProfile` and its checks:
`model` (default `sqliteModel()`), whose `fromDatabaseSchema` reads both database models back as
statements, split by kind; and `grammar` (default: the default grammar), whose codecs write every
statement and name of the script. A grammar with other option words needs both.

#### Closure rebuild

With `referencedRebuild: "closure"` (ADR 0016 Decision 2), rebuilding a table also
rebuilds every existing table whose desired definition references it, transitively. New tables
are created as usual: they are empty and reference the final names. A closure table without
changes of its own is rebuilt from its current definition. The plan holds one `RebuildTable`
per closure table, ordered parents first, and each carries `references`: the closure tables it
references (itself included) with their temporary names. The body writes the closure once, at
the first rebuild's position:

1. per table, parents first: `CREATE TABLE "main"."__uncutsql_rebuild…"` whose `REFERENCES`
   name the replacements' temporary names, the row-copy insert and the `sqlite_sequence`
   statements;
2. `DROP TABLE` of every closure table, children first;
3. `ALTER TABLE … RENAME TO` of every replacement, parents first. Each rename rewrites the
   references of the other replacements to the final name.

Guard, preflight, `foreign_key_check` and the drop and re-creation of the closure's indexes,
triggers and views are those of a rebuild. One `-- WARNING:` line (code `TableCopy`) names each
copied table: `Rebuilding copies every row of table ["main","child"].`

Diagnostics (`MigrationPlanError`):

- `ForeignKeyCycle` for each table on a cycle between distinct tables of the closure, counting
  references of the previous and desired definitions (self-references are allowed). Copying
  parents first would need deferred checks, which ADR 0016 does not adopt.
- `UnsupportedRowCopy`, as for any rebuild, when a closure table's rows cannot be copied.

`tests/closure-rebuild.test.ts` runs each case on `node:sqlite` with foreign keys on, in the
transaction envelope and with `envelope: "none"` inside a caller transaction.

## Breaking changes

Changes to the published entry points (`index.ts`, `tokens.ts`, `language-service.ts`) made
while the grammar is assembled from factories
([ADR 0002](../../docs/adr/0002-multi-dialect-grammar-composition.md), Decision 11).

### Virtual tables are modelled (SQV-03)

- Replay applies `CREATE VIRTUAL TABLE` instead of refusing it with `NotModelledYet`.
- `SqliteModelObject` includes `CreateVirtualTable`, which `fromDatabaseSchema` returns last,
  after the tables, indexes, views and triggers. The data-resolution `Relation` union has `virtual` and `shadow` kinds.
- `lowerMigration` writes virtual tables (see [Virtual tables](#virtual-tables-adr-0077-decisions-6-to-8)).
- `typeChange` has `virtualTables`, `MigrationOperation` has `CreateVirtualTable` and
  `RebuildVirtualTable`, and `CheckDrop` has `record`.
- `fts5` arguments are read (SQV-04): its `definition` is typed, its columns are known and the
  arguments SQLite refuses are refused.
- Reserved shadow names and changes to shadow tables are refused (`RelationNameCollision`,
  `IncompatibleChange`, `NotModelledYet` for an index).

### `CREATE VIRTUAL TABLE` parses (SQG-08)

- `Statement` has `CreateVirtualTable` (`ModuleArgument`, `ModuleToken` exported);
  `SqliteStatementMembers` has `VIRTUAL` and `SqliteSchemaStatements` has `createVirtualTable`.
- The "Expected TABLE or INDEX or VIEW or TRIGGER" message also lists `VIRTUAL`.

### Maintenance, `ATTACH`, `DETACH` and `EXPLAIN` (SQG-05)

- `Statement` has `DatabaseStatement` (`Analyze`, `Reindex`, `Vacuum`, `Attach`, `Detach`) and
  `Explain`; `SqliteStatementMembers` and `SqliteSchemaStatements` have members for them.

### Generic `PRAGMA` (SQG-04)

- `PragmaForeignKeys` is replaced by `Pragma` (`PragmaValue`, `PragmaName` exported). Names and values
  print as written, no longer normalized to `foreign_keys=ON | OFF`.
- `SqliteSchemaStatements` has a `pragma` member; `SqliteNames` has `bareName` and `pragmaValueName`.

### Transaction statements (SQG-03)

- `Commit` has a required `keyword`; `Begin.mode` and `transaction` cover every form.
  `SessionStatement` has `Rollback`, `Savepoint` and `Release`.
- `SqliteStatementMembers` and `SqliteSchemaStatements` have members for the new statements.
- Replay refuses a `COMMIT` without a transaction and a nested `BEGIN` (`UnmatchedTransaction`).

### No `create-table` subpath

- `@uncutsql/sqlite/create-table` is removed: every name it exported comes from
  `@uncutsql/sqlite`.

### Draft layout (DMG-11-1-c)

A plan with a `migrate` answer is written in [phases](#draft-layout-adr-0047). `MigrationOperation`
has `RenameColumn`, `MigrationPlan` has `fill`, and `MigrationDiagnostic` has three more codes.

### Empty plan (DMG-02-8)

- `encodeMigration` writes a plan with no operation as `BEGIN;`, `COMMIT;` instead of `""` in a
  profile with a transaction envelope.

### Model and lowering profiles (DIA-13-5, additive)

- `toDatabaseSchema` and `fromDatabaseSchema` are typed by `SqliteModel`: the success type of
  `toDatabaseSchema` is `DatabaseSchema` and its error `SchemaDiffError | EncodeError`, where both
  were inferred; `fromDatabaseSchema` returns `SqliteModelObject[]`, the same union as before.
- `sqliteLowering` takes `SqliteLoweringOptions` (adds `model` and `grammar`);
  `SqliteLoweringProfile` and `sqliteLoweringProfile` are unchanged.
- Outputs are byte-identical: the SQLite test suite is unchanged.

### Table options are a grammar hook (DIA-13-2)

- `CreateTableStatementRules` requires `tableOptions: Codec<readonly Option[]>`:
  a caller of `createTableStatementBodyRule` passes
  `tableOptionsRule(sqliteTableOptions)` to keep SQLite's options.
- `CreateTable`, `CreateTableStatement`, `CreateTableStatementRules`,
  `createTableStatementBodyRule`, `createTableBodyRule`, `createTableGrammarRule`,
  `createTableStatementGrammarRule`, `SqliteGrammar`, `SqliteGrammarOverrides` and
  `DerivedSqliteGrammarOverrides` gain a last type parameter `Option extends string`,
  defaulting to `TableOption`: existing type arguments keep their meaning.
- Additive: the `tableOptions` override and grammar field, `TableOptionsOverride`,
  `tableOptionsRule`, `sqliteTableOptions`, `SqliteTableOptions` and
  `TableOptionWords`. The module-level `tableOptions` codec (never exported from
  the package) is replaced by `tableOptionsRule`.

### Closure rebuild diagnostics and warning (DIA-12-3, additive)

- `SqliteLoweringProfile.referencedRebuild` accepts `"closure"`.
- `MigrationDiagnostic` code `ForeignKeyCycle`, used for drops, is also produced for a cycle in
  a closure rebuild; `UnsupportedRowCopy` for a closure table that cannot be copied.
- `MigrationWarning.code` gains `"TableCopy"`, produced only by the closure strategy.
- `RebuildTableOperation` gains the optional `references` field.
- `sqliteLowering({ envelope: "none" })` still throws without `referencedRebuild: "closure"`; the
  message no longer says the strategy is unavailable.

### The language service implements the core contract (DIA-09)

The SQLite language service now implements the dialect-neutral `LanguageService`
contract of `@uncutsql/core`
([ADR 0006](../../docs/adr/0006-language-service-dialect-selection.md), Decision 4).

- `@uncutsql/sqlite/language-service` no longer exports `analyzeSchema`,
  `referenceAt`, `definitions`, `SchemaSymbol`, `SchemaDocument` or `Span`. Use
  `languageService.analyze(source)`, and `referenceAt`, `definitions`,
  `SchemaSymbol`, `SchemaAnalysis` and `SourceSpan` from `@uncutsql/core`.
- `SchemaSymbol.kind` holds the neutral kinds instead of statement tags:
  `CreateTable` and `CreateTableAs` become `table`, `CreateIndex` becomes
  `index`, `CreateTrigger` becomes `trigger`, `CreateView` becomes `view`, and
  `Column` becomes `column`.
- `SchemaDocument.tables` and `references` with `schema`, `table` and `column`
  fields are replaced by `declarations` and `references` with opaque keys.
- Added: `languageService` is also exported from `@uncutsql/sqlite`.

`languageService.analyze(source).ast` holds the statements already decoded alongside the
source map and is absent on parse failure. The [conformance test](tests/conformance.test.ts)
checks parity with `dialect.parse`.

### Rename sites in the language service (ED-05-2b, additive)

[ADR 0018](../../docs/adr/0018-language-service-rename.md) Decisions 2, 3 and 6.
Decoded values, encoding and fixtures are unchanged.

- New source nodes: `ConstraintColumns` (the parenthesized list of a `PRIMARY KEY`,
  `UNIQUE` or `FOREIGN KEY` table constraint), `IndexedColumn` (each `PRIMARY
  KEY`/`UNIQUE` item; first `Identifier` child is the column, a `COLLATE` name is
  a later one) and `IndexTerm` (each `CREATE INDEX` term). The index target is the
  only direct `Identifier` child of `CreateIndex`.
- `analyze` returns `occurrences` (omitted when empty, so existing shapes hold),
  keyed like declarations: key and local foreign key columns, the `ON` table
  (index schema or `main`), and index terms that are exactly one bare column,
  optionally under `COLLATE`. Parenthesized, qualified, quoted-string and
  expression terms, and `WHERE`, are not occurrences. `references` stays
  foreign-key-only.
- Table and column declarations carry `nameKey` (`uppercaseAscii` of the name) and
  `scope` (namespace key for a table, table key for a column). `TEMP` tables and
  their columns have neither (`scope` since EA-03-1, below). `CREATE TABLE … AS` declares a table only.

### Unresolved names and name validation (ED-05-2c, additive)

ADR 0018 Decisions 4, 5 and the `TEMP` rule of 6. No new source nodes: every name
in these regions is already an `Identifier` node.

- `analyze` returns `unresolvedNames` (omitted when empty, sorted by position): one
  entry per `Identifier` node, `nameKey` = `uppercaseAscii` of its semantic name.
  Regions and contexts: `view` (after the view name), `trigger` (after the trigger
  name), `query` (`CREATE TABLE … AS`), `check`, `default`, `generated`, `index`
  (non-column terms and `WHERE`), `table` (name of a `TEMP` table, which has no
  `nameKey`).
- Constraint contexts come from the AST `_tag` of `columns[i].constraints[j]` and
  `tableConstraints[k]`, matched in order to the `ColumnConstraint` and
  `TableConstraint` nodes. Constraint labels are not reported.
- Function names are `Identifier` nodes (first child of `FunctionCall`) and are
  skipped. Collation names, aliases and window names are reported. String literals
  and type names are not identifier nodes.
- `name(input)`: trims; a single identifier token that the column-definition,
  table-name and key-column codecs all accept (`nameIdentifier`,
  `tableKeyColumnName`, `qualifierName`) is kept as written, checked by re-spelling
  its decoded name so comments and trailing text are refused; anything else is
  wrapped in double quotes with `"` doubled. Empty input or U+0000 gives `undefined`.

### Completion context (EA-03-1, additive)

[ADR 0025](../../docs/adr/0025-language-service-completion.md); D1 re-exports the
service. No grammar or codec changes.

- Declarations (tables and columns) carry `kind`, `text` and `scope`. `TEMP` ones
  now have `scope` too (namespace key for a table, table key for a column) but
  still no `nameKey`, so rename is unchanged. `text` is bare when `name()`'s three
  codecs read it back unchanged, except `true`/`false` (a literal as a bare index
  term); otherwise double-quoted.
- `complete`: the replaced span is the identifier characters before the cursor
  plus one opening `"`, `[` or backtick. The probe is the text from a boundary (a
  `;` or the document start; 4 at most within 64 KiB, nearest first) to that span,
  then `uncutsql_completion` and a tail, run through `analyze`. Nothing after the
  cursor is read.
- Tails: `)`, `));`, `);`, `;`, then after `(` or `,`
  `) REFERENCES uncutsql_target);` (table `FOREIGN KEY (`), otherwise
  ` (uncutsql_target);` (`CREATE INDEX … ON`). A parse error before the
  placeholder skips to the next boundary.
- A probe is accepted when a reference or occurrence names the placeholder; its
  key gives `scope` and `expected`. The sites are therefore those of `analyze`:
  `REFERENCES` table and columns, table `PRIMARY KEY`, `UNIQUE` and `FOREIGN KEY`
  columns, and the `CREATE INDEX` target and bare terms. `qualify` is never set.
- `temp` tables are candidates only where the key resolves in `temp` (a `TEMP`
  table's `REFERENCES`, `CREATE INDEX temp.i ON`).
- `declarations` are the probe's declarations ending before the span, with
  document offsets.

### `TriggerAction` and `CreateTrigger` are explicit read-only interfaces (DIA-03-4)

- **Export:** `TriggerAction<Self>` and `CreateTrigger<Self>` from `index.ts`.
- **Old:** types inferred from the rule factories,
  `Value<ReturnType<typeof triggerActionRule<Self>>>` and
  `Value<ReturnType<typeof createTriggerBodyRule<Self>>>`. Their `_tag` and
  `value` fields (`TriggerAction`) and every `CreateTrigger` field except the
  header's were mutable.
- **New:** `TriggerAction<Self>` is the union of the `TriggerSelect`,
  `TriggerInsert`, `TriggerUpdate` and `TriggerDelete` interfaces, and
  `CreateTrigger<Self>` an interface extending the CREATE header. Every field is
  `readonly`; the shapes, tags and default `Self = Expression` are unchanged.
  The `createTrigger` and `schema` codecs are unchanged and read and write these
  types.
- **Migration:** code that reads these values needs no change. Code that
  assigned to their fields must build a new value instead (`{ ...trigger, when }`).
- **Why:** inferred factory types re-instantiated the codec chain at each use;
  the interfaces bring the type check back under the G2 ceiling
  ([record](../../docs/dialects-poc.md#dia-03-4-type-cost-recovery)).

### `SqliteGrammar` has `tableConstraints` and `statements` fields (DIA-03-2, DIA-03-11-b)

- **Export:** `SqliteGrammar` from `index.ts`.
- **Old:** `SqliteGrammar<Self, Members>` at the DIA-02 gate (`4fc9be5`), with
  `columnConstraints` as its only member record.
- **New:** `SqliteGrammar<Self, Members, TableMembers>`. The third parameter
  defaults to `SqliteTableConstraintMembers<Self>`, so existing type arguments
  still apply. Every grammar also has a frozen `tableConstraints` record (the
  table constraint forms after the `tableConstraints` override, DIA-03-2) and a
  frozen `statements` record (`{ TABLE, INDEX, VIEW, TRIGGER }`, the statement
  kinds that `schema` dispatches on, typed as `StatementMembers`, DIA-03-11-b).
  The types of the existing fields are unchanged for the default arguments.
- **Migration:** code that only reads grammars needs no change. Code that
  builds a `SqliteGrammar` value by hand must add both fields, as well as
  `lexicon` and `lexical` (DIA-03-6, below).
- **Why:** table constraints follow the same override as column constraints,
  and statement kinds are data (ADR 0002, Decisions 2 and 9).

### `SqliteGrammarRules` requires `sqliteLexical`; grammars expose `lexicon` and `lexical` (DIA-03-6)

- **Export:** `SqliteGrammarRules` and `SqliteGrammar` from `index.ts`.
- **Old:** `SqliteGrammarRules` held the query, subquery and `expressionFamily`
  factories. `SqliteGrammar` had no lexical fields.
- **New:** `SqliteGrammarRules` also has `sqliteLexical`, the factory that
  builds the grammar's lexical record once per assembly. Every `SqliteGrammar`
  has a frozen `lexicon` (its reserved and contextual words) and a frozen
  `lexical` record (names, CREATE headers, `tableReference`,
  `foreignKeyClause`, `foreignKeyOption`, `indexedColumn`, `indexHint` and
  `typeNames.{cast,columnDeclaration}`). The published `identifier`,
  `columnType`, `tableReference` and `foreignKeyClause` are now fields of the
  default grammar's `lexical` record, with unchanged types and behavior.
- **Migration:** an `instrumentRules` wrapper that returns a new record must
  also return `sqliteLexical` (spread `rules`, or wrap it like the other
  factories). Code that builds a `SqliteGrammar` value by hand must add the two
  fields. Code that only reads grammars needs no change.
- **Why:** the record is the per-assembly lexical state that the `lexicon`
  hook will replace (ADR 0002, Decision 7); instrumenting it shows that it is
  built once per assembly and never while reading or writing.

### `sqliteExpressionMembers` reads names from `ExpressionContext.lexical` (DIA-03-7)

- **Export:** `sqliteExpressionMembers`, `ExpressionContext`, `ExpressionRules`,
  `PrimaryExpressionsOverride` and `SqliteGrammarRules` from `index.ts`.
- **Old:** `sqliteExpressionMembers({ at, constancy, query }, rules?)` built
  column references, function names, COLLATE, CAST, IN tables and OVER from
  SQLite's fixed names. `ExpressionContext` held `at`, `constancy` and `query`.
  `SqliteGrammarRules.inExpression` was `(at, query)`.
- **New:** `ExpressionContext` also requires `lexical: SqliteLexical`, and
  `sqliteExpressionMembers({ at, constancy, lexical, query }, rules?)` reads
  those names, the window keyword and window names, the IN table reference
  and the CAST type words (`lexical.typeNames.cast`) from it.
  `ExpressionRules` has an optional `lexical`, which `expressionRule` and
  `expressionFamily` pass in the context (default: SQLite's record), and a
  grammar passes its own `lexical`. `PrimaryExpressionsOverride` receives the
  grammar's `lexical` as a fourth argument. `SqliteGrammarRules.inExpression`
  is `(at, query, lexical)`.
- **Migration:** code that calls `sqliteExpressionMembers` with a context it
  received (from `expressionRule` or a `primaryExpressions` override) needs no
  change. Code that builds an `ExpressionContext` by hand must add `lexical`
  (for example `grammar.lexical`). An `instrumentRules` wrapper of
  `inExpression` must forward the third argument. Overrides written with one
  to three parameters still compile.
- **Why:** the expression family follows the grammar's lexical record, so a
  derived lexicon (ADR 0002, Decision 7) reaches expressions.

### Constraint and CREATE TABLE factories take the lexical record (DIA-03-8)

- **Export:** `sqliteColumnConstraintMembers`, `columnConstraintRule`,
  `sqliteTableConstraintMembers`, `tableConstraintRule`, `ColumnDefinitionRules`,
  `TableDefinitionRules`, `CreateTableStatementRules`,
  `SqliteColumnConstraintMembers`, `SqliteTableConstraintMembers`,
  `ColumnConstraintsOverride` and `TableConstraintsOverride` from `index.ts`.
- **Old:** `sqliteColumnConstraintMembers(grammar)`,
  `sqliteTableConstraintMembers(grammar)`, `columnConstraintRule(members)` and
  `tableConstraintRule(members)` read column names, constraint labels,
  REFERENCES clauses, indexed columns, collations and declared types from
  SQLite's fixed names. `ColumnDefinitionRules` held `constraint`,
  `TableDefinitionRules` held `column` and `tableConstraint`, and
  `CreateTableStatementRules` held `createTableAs` and `tableDefinition`. The
  `Collate`, `References`, `PrimaryKey`, `Unique` and `ForeignKey` members were
  typed as `typeof` module constants.
- **New:** the four factories take a `lexical: SqliteLexical` second argument:
  `sqliteColumnConstraintMembers(grammar, lexical)`,
  `sqliteTableConstraintMembers(grammar, lexical)`,
  `columnConstraintRule(members, lexical)` and
  `tableConstraintRule(members, lexical)`. `ColumnDefinitionRules`,
  `TableDefinitionRules` and `CreateTableStatementRules` require `lexical`; the
  CREATE TABLE header is `lexical.createHeaders.TABLE` and declared types are
  `lexical.typeNames.columnDeclaration`. The name-reading members are typed as
  `Codec<CollateColumnConstraint>`, `Codec<ReferencesColumnConstraint>`,
  `Codec<KeyTableConstraint<"PrimaryKey">>`, `Codec<KeyTableConstraint<"Unique">>` and
  `Codec<ForeignKeyTableConstraint>` (same values). `ColumnConstraintsOverride`
  and `TableConstraintsOverride` receive the grammar's `lexical` as a second
  argument.
- **Migration:** pass the grammar's record (`grammar.lexical`) to these
  factories and Rules records. `columnConstraints` and `tableConstraints`
  overrides written with one parameter still compile and need no change.
- **Why:** constraints and CREATE TABLE follow the grammar's lexical record, so
  a derived lexicon (ADR 0002, Decision 7) reaches them.

### Query, INDEX, VIEW and TRIGGER factories take the lexical record (DIA-03-9)

- **Export:** `sqliteSchemaStatements`, `SqliteStatementSources`,
  `expressionRule`, `expressionFamily` and `ExpressionRules` from `index.ts`;
  `createIndexBodyRule`, `createViewBodyRule`, `createTriggerBodyRule`,
  `triggerActionRule` and `TriggerRules` from their `codecs/` modules;
  `SqliteGrammarRules` (its `QueryRules` members).
- **Old:** `SqliteStatementSources` held `expression` and `queries`.
  `createIndexBodyRule(expression, indexTerm?)`, `createViewBodyRule(query)`,
  `createTriggerBodyRule(expression, triggerAction)` and
  `triggerActionRule({ expression, select })` read index, view, trigger, table
  and column names from SQLite's fixed names. `ExpressionRules.lexical` was
  optional and defaulted to SQLite's record. The query factories of
  `SqliteGrammarRules` were `fromClause(expression, source)`,
  `tableSource(expression, nested)`, `selectCore(expression, context, from)` and
  `query(expression, parts)`, over SQLite's fixed names.
- **New:** `SqliteStatementSources` also requires `lexical: SqliteLexical`; a
  grammar still satisfies it, so `sqliteSchemaStatements(grammar)` is
  unchanged. The rules are
  `createIndexBodyRule(expression, lexical, indexTerm?)`,
  `createViewBodyRule(query, lexical)`,
  `createTriggerBodyRule(expression, triggerAction, lexical)` and
  `triggerActionRule({ expression, lexical, select })`; the VIEW and TRIGGER
  headers are `lexical.createHeaders.VIEW` and `.TRIGGER`.
  `ExpressionRules.lexical` is required. Each query factory of
  `SqliteGrammarRules` takes the grammar's `lexical` as an extra last argument,
  and reads aliases, qualifiers, CTE and USING names, index hints and window
  names from it.
- **Migration:** pass the grammar's record (`grammar.lexical` for SQLite) to
  these factories and to `expressionRule`/`expressionFamily`. An
  `instrumentRules` wrapper of `fromClause`, `tableSource`, `selectCore` or
  `query` must forward the last argument.
- **Why:** queries and the INDEX, VIEW and TRIGGER statements follow the
  grammar's lexical record, so a derived lexicon (ADR 0002, Decision 7) reaches
  every name. No module-level default record remains.

### `statementBodyRule` takes a record of statement kinds (DIA-03-11-b)

- **Export:** `statementBodyRule` from `index.ts`.
- **Old:** `statementBodyRule({ createTable, statements })` took the CREATE
  TABLE codec and the `sqliteSchemaStatements` record, dispatched on the fixed
  keywords TABLE, INDEX, VIEW and TRIGGER, and wrote any statement that was not
  an index, view or trigger with `createTable`.
- **New:** `statementBodyRule(members)` takes a record of `StatementMember`s,
  each under the keyword that follows `CREATE` and its modifiers, with
  `codec`, `modifiers` and `tags`. Keys are tried in record order. It writes
  each statement with the member whose `tags` claim its `_tag`, and fails with
  `EncodeError` when none does. An empty record, a key that is not one word or
  a tag claimed twice throws a `TypeError` at assembly.
  `sqliteStatementMembers({ createTable, statements })` builds SQLite's
  `{ TABLE, INDEX, VIEW, TRIGGER }` record, and grammars expose it, frozen, as
  `statements`.
- **Migration:** replace `statementBodyRule({ createTable, statements })` with
  `statementBodyRule(sqliteStatementMembers({ createTable, statements }))`. A
  CREATE TABLE codec that writes tags other than `CreateTable` and
  `CreateTableAs` needs its own member.
- **Why:** statement kinds become data (ADR 0002, Decision 9): the dispatch
  keywords and the encoder's tag index come from one record, and an unknown tag
  is an error instead of a silent CREATE TABLE.

### `StatementRules` is renamed `SqliteStatementRules` (DIA-03-11-b)

- **Export:** `SqliteStatementRules` from `index.ts`.
- **Old:** `StatementRules<CreateTableBody, E, R>` at the DIA-02 gate
  (`4fc9be5`), the argument of `statementBodyRule`. DIA-03-1 added a fourth
  parameter, `Self = Expression`.
- **New:** `SqliteStatementRules<CreateTableBody, E, R, Self>`, with the same
  members, the argument of `sqliteStatementMembers`.
- **Migration:** rename the type. The new `Self` parameter has a default, so
  existing type arguments still apply.
- **Why:** it describes the SQLite statement kinds only; `statementBodyRule`
  takes any record of statement members.

### Session statements join `Statement`; statements apply in source order (SCR-03-1)

- **Exports:** `Statement`, `SqliteStatementMembers`, `grammar.statements`.
- **Old:** every statement was a `CREATE` with a `name`; `toDatabaseSchema` resolved index and
  trigger targets against all statements.
- **New:** `Statement` also holds `Begin`, `Commit` and `PragmaForeignKeys`, the record has the
  members `BEGIN`, `COMMIT` and `PRAGMA` (`withoutCreate`), and targets must be declared by an
  earlier statement. A first word other than `CREATE` or a member key fails with "is not
  supported yet" instead of "Expected CREATE".
- **Migration:** narrow on `_tag` before reading `name`; declare a table before its indexes and
  triggers.

### DROP statements join `Statement` (SCR-03-2)

- **Exports:** `Statement`, `SqliteSchemaStatements`, `SqliteStatementMembers`,
  `grammar.statements`; new `DropStatement`, `DropTable`, `DropIndex`, `DropView`, `DropTrigger`.
- **Old:** `DROP` was a parse error.
- **New:** `Statement` also holds the four drops, `SqliteSchemaStatements` has `dropStatement`, and
  the record has the member `DROP` (`withoutCreate`).
- **Migration:** narrow on `_tag`: a drop has `name` and `schema` but no `temporary`.

### ALTER TABLE statements join `Statement` (SCR-03-3)

- **Exports:** `Statement`, `SqliteSchemaStatements`, `SqliteStatementSources`,
  `SqliteStatementRules`, `SqliteStatementMembers`, `grammar.statements`; new
  `AlterTableStatement`, `AlterTableRename`, `AlterTableAddColumn`.
- **Old:** `ALTER` was a parse error; `SqliteStatementSources` had no column definition.
- **New:** `Statement` also holds the two forms and takes a third parameter, `Column`.
  `SqliteStatementSources` requires `columnDefinition` (a grammar has it), `SqliteSchemaStatements`
  has `alterTable` and takes `Column`, and the record has the member `ALTER` (`withoutCreate`).
- **Migration:** narrow on `_tag`; a grammar with other column constraints passes its column
  definition type as `Column` when it annotates these types.

### `RENAME COLUMN` joins `AlterTableStatement` (DMG-11-1-b)

- **Exports:** new `AlterTableRenameColumn`.
- **Old:** `ALTER TABLE … RENAME COLUMN` was a parse error.
- **Migration:** handle the `AlterTableRenameColumn` tag in switches over `Statement`.

### Data statements join `Statement` (SCR-03-4)

- **Exports:** `Statement`, `SqliteSchemaStatements`, `SqliteStatementMembers`,
  `grammar.statements`; new `DataStatement`, `Insert`, `Update`, `Select`.
- **Old:** `INSERT`, `UPDATE` and `SELECT` statements were parse errors.
- **New:** `Statement` also holds `Insert`, `Update` and `Select`, `SqliteSchemaStatements` has
  `insert`, `update` and `select`, and the record has the members `INSERT`, `UPDATE` and `SELECT`
  (`withoutCreate`).
- **Migration:** narrow on `_tag`: `Select` has no `name`.

### `CREATE TABLE … AS` (MCV-04-1)

Structural (ADR 0053 Decision 2). Replay (`createTableAs` in `src/database.ts`, typing in
`src/result-columns.ts`) resolves the query's names, then declares the ordinary rowid table that
SQLite makes ([createtabas](https://sqlite.org/lang_createtable.html#createtabas)) as a
`CreateTable` that replaces the statement: no key, constraint, default or collation, in `temp` for
`TEMP`. A taken name, a temporary table outside `temp` and an `IF NOT EXISTS` over an equal table
(no effect) or a different one (`IgnoredIfNotExists`) are those of `CREATE TABLE`. Facts checked on
`node:sqlite` (`tests/create-table-as.test.ts`, `replay-native.test.ts`):

- **Name.** The alias; else, for a column reference (through `COLLATE`, `likely`, `unlikely` and
  `likelihood`), the column's declared name; else the expression text, which the parser keeps as
  the alias in schema statements. A `*` takes the sources' names; `USING` and `NATURAL` leave out
  the merged column of the right source. A repeated name (ASCII case-insensitive, a `:digits`
  suffix stripped first) takes `:1` to `:4`; a fifth is made unique with a random number.
- **Type.** SQLite writes the affinity of the expression: `INT`, `TEXT`, `NUM`, `REAL`, and nothing
  for BLOB or none. A column reference has its column's affinity (a STRICT `ANY` has none), also
  through `*`, aliases, subqueries, CTEs (with a column list) and views; `CAST` has the affinity of
  its type; `COLLATE` and a scalar subquery pass theirs on. Every other expression has none:
  literals, operators, functions (`likely` included), aggregates, `CASE`, `IS NULL`.
- **Compound queries and `VALUES`.** SQLite combines the affinities of the queries by a rule that
  depends on the operator and their order (`a UNION 1` is `INT`, `b UNION 1` has none). Only a
  column with the same affinity in every query is typed.
- **`NotModelledYet`** (message `CREATE TABLE s.t AS: <what> is not supported yet`), never a
  guess: a compound column whose queries differ; a name SQLite takes from how `TRUE`/`FALSE`
  resolves; a column made unique at random; a reference that is not a declared column (`rowid`);
  `RIGHT`/`FULL JOIN` with `USING` or `NATURAL`; a table-valued function or a table of SQLite's own as
  a source; a recursive CTE read through its own columns.
- **Flows.** `toDataFlow` gives a `StructureFlow` with `TableCreated` (null content), then the
  `insert` flow of `INSERT INTO new SELECT …` lowered by the `INSERT … SELECT` code over the structure
  that holds the new table. `IF NOT EXISTS` over an existing table gives an empty `StructureFlow`
  only. A structural statement, it is not reported to `onDataStatement`.

## Canonical prints of data statements (ADR 0046 Decision 3, DMG-05-1)

`DataStatementUse.print` is the codec encoding of the parsed statement, and core hashes it into the
statement key. Keyword case, whitespace, comments and parentheses the AST does not keep do not
change it, and `encode(decode(print)) === print` (`tests/data-statement-print.test.ts`, one
spelling table per form: `INSERT` values, query, `DEFAULT VALUES`, `ON CONFLICT`, `UPDATE [FROM]`,
`DELETE`, `SELECT`). Spellings the AST keeps print differently: a schema qualifier (`t` vs
`main.t`), an explicit alias equal to the table name (`FROM t` vs `FROM t AS t`), and `JOIN` vs
`INNER JOIN`. SQLite has no `TRUNCATE` or `LOCK`, and its grammar has no alias on `UPDATE` or
`DELETE`.

## Data flow lowering (ADR 0048)

`toDataFlow` replays a script with `toDatabaseSchema`'s loop and lowers each statement from the
structure before it (`src/data-flow.ts`). `sqliteModel` provides it, so libSQL and D1 share it.

- Structure: `TableCreated`, `TableDropped`, `TableRenamed`, `ColumnAdded`, `ColumnRenamed` and `ColumnDropped`;
  other structural statements have no step. Columns hold their default or `Null`; expression
  defaults and generated values are `Opaque`.
- Generated columns are marked with the table's columns their expression reads (`generatedReads`,
  `src/phases.ts`, which also orders added columns).
- Reads of virtual tables (ADR 0077 Decisions 7 and 9.1): a known module's table lowers as a table
  with its visible columns (`readableTable` in `database.ts`: no key but the R\*Tree `id`, 32-bit
  `domains` for coordinates, unstored contentless `fts5` columns as `Null`). `dbstat` and unknown
  modules read every table; an external-content table reads itself and its source, with `Opaque`
  rows in a query. A call form with arguments is `Filtered` by an `OpaqueCondition`.
- Writes to virtual tables (ADR 0077 Decisions 9.2 to 9.4), `tests/virtual-table-writes.test.ts`:
  - A known module's table is written as a table. An unknown module's, and a shadow table, have
    `Opaque` rows and no domains; an external-content table has no domains. No foreign-key action
    runs on a virtual table.
  - `virtualWriteRefusal` (`virtual-tables.ts`) holds SQLite's refusals (3.54.1): upsert,
    `UPDATE`/`DELETE … RETURNING`, contentless `UPDATE`/`DELETE`. `OR` verbs and `INSERT …
    RETURNING` are accepted.
  - An insert that gives the `<table>` column of `fts3`/`fts4`/`fts5` non-`NULL` literals is a
    command: a `write: "none"` flow. With a non-literal value the rows are `Opaque`. What the
    command itself refuses (`'delete-all'` on an ordinary table …) is only `mayAbort`.
  - R\*Tree (`virtual-fit.ts`): `id` and coordinates are lowered without affinity conversion, and
    `domains.targets` holds what they keep exactly. A literal is judged by representability
    (`Math.fround`), never by the converted value. A `NULL` that would be stored is an `altered`
    literal, so that core does not take it for one that fails on a written row. A top-level `CAST`
    is wrapped in an implicit `Convert`, so the hook is asked. Coordinates are `NOT NULL` on reads.
  - Cost preview: no ADR 0049 Decision 7 item states FTS index maintenance (`IndexBuild` names an
    index of the schema), so FTS writes add none beyond their rows and the write lock.
- Full-text rules (`data-resolution.ts`): each source column has a mark that follows it through
  subqueries, views, `WITH` and compound queries. `MATCH` and the auxiliary functions are refused
  only on a marked-as-other column, or on another expression when every source is known. R\*Tree
  columns are never refused (the application's geometry functions). Messages are node:sqlite
  3.54.1's. A contentless `fts4` source needs a `MATCH` on it among the `AND` terms of `WHERE` or
  `ON`. These refusals apply to data statements only, not to the view and trigger bodies that
  `DROP COLUMN` and `RENAME COLUMN` resolve.
- Accepted although SQLite refuses it: `MATCH` under `OR`, `NOT` or in a result column, `NOT
  MATCH`, a second `MATCH` on `fts3`/`fts4`, and `MATCH` through a subquery SQLite does not flatten
  (`LIMIT`, `DISTINCT`). Refused although SQLite accepts it: `MATCH` through a view or subquery
  over a contentless `fts4` table whose own body has no `MATCH`.
- Data statements: a written column is `Opaque` over the reads of its value, except as under
  [values](#values-and-domains); an insert's omitted columns hold their default. Rows are `Filtered` by a `WHERE`, `MayMultiply` with
  joins, and `Opaque` for conflict clauses, aggregates, grouping, `LIMIT`, compounds, derived
  sources and reads the resolver cannot enumerate.
- Conditions (ADR 0048 Decision 7): the `WHERE` of `UPDATE` without `FROM`, `DELETE` and
  `INSERT … SELECT` from one table lowers to `IsNull`, `Compare`, `And`, `Or` and `Not`; any other
  predicate is an `OpaqueCondition`.
- A literal compared in a condition is stated only in the storage class the column keeps: TEXT takes
  text, INTEGER integers, REAL reals, NUMERIC integers and non-integral reals, `BLOB`, untyped and
  `ANY` columns anything (`STRICT` `BLOB` only blobs).
- [Collations are not modeled](#collations-adr-0048-d5): a comparison with a non-`BINARY` column is an `OpaqueCondition`.
- `update` flows carry the declared `defaults`, lowered as omitted insert values.
- `UPDATE … FROM` is `Filtered` when the `FROM` is one table and `=` conjuncts equate every column of
  its primary key, a unique constraint or a unique index (not partial, on expressions or under
  another collation) with the target row; otherwise `MayMultiply`. An equality does not count when
  SQLite compares otherwise than the key: a numeric operand against a non-numeric key (`'1'` and
  `'01'` both equal 1), or a collation that is neither `BINARY` nor the key's.
- `sideWrites` (ADR 0048, D2): the tables written by the declared triggers the statement fires
  (`UPDATE OF` by assigned column, rowid names being one) and by `ON DELETE` and `ON UPDATE` actions
  other than `NO ACTION` and `RESTRICT`, followed through what those writes fire. An upsert also
  updates; `OR REPLACE`, `REPLACE` and `ON CONFLICT REPLACE` also delete. A trigger body writing a
  view or a name not declared at the statement gives `every table`.
- An opaque relation of an attached schema: its reads are `Opaque` values and rows, and it is named
  in `sources` and `reads`; a write is a flow on it with `Opaque` rows, `mayAbort` and no domains. A
  trigger that writes it lists it in `sideWrites`. Known attached tables lower as others; their
  domains carry the `sqlite:attached` option, under which the fit guard asks nothing.
- `REPLACE INTO` lowers as `INSERT OR REPLACE INTO`. An alias, `INDEXED BY` and `RETURNING` change
  nothing written (`RETURNING` adds reads).
- `UPDATE OR IGNORE` and `OR REPLACE` rows are `Opaque`; an `UPDATE`'s `OR` verb also governs its
  side writes and the fit guard, as an insert's does.
- A `WITH` before `UPDATE` or `DELETE` makes opaque only what reads one of its names: such a value
  is `Opaque`, such a `WHERE` an `OpaqueCondition`, and such a `FROM` makes every value and the rows
  `Opaque`.
- `SET (a, b) = (x, y)` lowers as `a = x, b = y`; from a subquery, `a` and `b` are `Opaque`.
- A `WITH` before an insert, or starting its source or a query, makes the rows and inserted values
  `Opaque`, casts included. A generated form with a `WITH` or `REPLACE` is an ordinary statement.

### Values and domains

Values are lowered in assignments of `UPDATE` without `FROM`, `INSERT … VALUES`, `INSERT … SELECT`
from one table without aggregates or grouping, and column defaults. Anything not listed is `Opaque`.

- Columns, `NULL` and literals. `VALUES` rows that differ are a `Case` under opaque conditions; `NULL`
  inserted into the rowid is the `identity` call.
- `CAST` is an explicit `Convert` with failure `garbage`, over `Opaque` when its operand is not
  lowered; `CASE` is a `Case` with lowered conditions. In `UPDATE … FROM` only a top-level `CAST` is
  lowered, with no row in scope.
- `lower`, `upper`, `trim`, `ltrim`, `rtrim`, `substr`, `length`, `coalesce`, `ifnull`, `nullif` and
  `||`. `length` and `||` need arguments of text type (a `TEXT` column counts); `substr` needs
  arguments that can only be text, since the substring of a BLOB is a BLOB.
- A non-literal value that the column's affinity may convert, or a `STRICT` column refuse, is wrapped
  in an implicit `Convert` (`garbage`). A column of the same affinity (`INTEGER` and `NUMERIC` being
  one) is not, and neither is a top-level `CAST` to `INTEGER` or `NUMERIC` affinity into such a
  column of a table that is not `STRICT` (ADR 0048 Decision 7).

ADR 0048 Decision 7 (4): a single `SELECT` not from one table lowers only its top-level `CAST`s, with
no row in scope. A column a `DO UPDATE` assigns is a `Case` of the inserted and updated values
(`upsertValue` in core): `excluded.c` adds nothing, and casts to one type merge into one explicit
`Convert`.

`domains.targets` holds what each column keeps intact, without the bounds and precision that every
SQLite number satisfies; `domains.reads` holds the column's `possibleValues`. NULL follows
`resolveTableColumns`, except that an insert takes `NULL` in the rowid. No `maxLength`.

| Column                 | Keeps (`possibleValues`, `src/semantic-column-type.ts`) |
| ---------------------- | ------------------------------------------------------- |
| `INTEGER`, `NUMERIC`   | integer, real, binary, non-numeric text                 |
| `REAL`                 | real, binary, non-numeric text                          |
| `TEXT`                 | text, binary                                            |
| `BLOB`, untyped, `ANY` | anything                                                |
| Other `STRICT`, rowid  | the declared type                                       |

Declared facts the type limits use ([ADR 0052](../../docs/adr/0052-type-limits.md) Decisions 4 and
5, `src/semantic-column-type.ts`):

- Every `real` domain, the declared one of `NUMERIC` affinity included, has `nonFinite`
  `Infinity` and `-Infinity`: any column stores them as a REAL (probe P3). `integer` domains have
  none, and no domain has `NaN`, which SQLite stores as NULL. Numeric literals carry none.
- A non-`STRICT` text declaration has a declared `maxLength` when its first type argument is a
  positive safe integer in decimal digits (`VARCHAR(10)`); `0`, `0x10` or a fraction give none.
  `possibleValues` never has one: SQLite stores longer text.
- A conversion's domain (`CAST`) drops that length, since SQLite does not shorten the text, and keeps
  `nonFinite`.

Non-numeric text, which a numeric affinity does not read as a number, has the class
`sqlite:non-numeric`, on column domains and on every such literal.

An assigned literal, omitted-column defaults included, is what the column stores (`'12'` into
`INTEGER` is 12). Text stored as a number is `altered` (core refuses it) unless the number's shortest
decimal spelling is the text: `'0012'`, `' 12 '`, `'1e2'` and `'12.0'` are altered, also into `REAL`.
A `STRICT INTEGER` refuses text spelling a fraction, which stays text. Conversions that are not
reproduced exactly (a REAL into `TEXT`, very large numbers) stay as written inside an implicit
`Convert`. A literal inside `CASE` or a function is not an assigned literal.

Generated forms are recognized by parsed shape, with either guard verb. Their SQL comes from the
functions in `src/rebuild.ts` that the lowering writes with; anything else is an ordinary flow.

| Form                                                                  | Flow                                 |
| --------------------------------------------------------------------- | ------------------------------------ |
| Rebuild copy into `__uncutsql_rebuild…`                               | `Column`, `Convert`, fallback `Case` |
| Its rowid pair, read from a hidden alias                              | `identity` call or no assignment     |
| `__uncutsql_drop_guard…`                                              | `drop` guard                         |
| `__uncutsql_type_change_guard…`                                       | `type_change` guard                  |
| `__uncutsql_migration_guard…`: catalog preflights, foreign-key checks | `integrity` guard                    |
| `SELECT * FROM view LIMIT 0`                                          | `integrity` guard on the view        |
| The two `sqlite_sequence` statements of an AUTOINCREMENT rebuild      | `StructureFlow` with no step         |

The catalog preflights are matched by their select list, their catalog source and a `WHERE` made
only of the conditions the lowering writes, whatever their combination.

Row identity: in a rowid table the `INTEGER PRIMARY KEY` holds the volatile call `identity`, in
`TableCreated` and as an omitted insert value. The source of the rowid pair `rebuildCopy` prepends is
always a hidden alias of the old table, so the pair lowers to `identity` (new `INTEGER PRIMARY KEY`
target) or to no assignment (hidden target), and stays in `reads`. An old key copied by name is an
ordinary column copy; any other use of a rowid is an ordinary flow.

Costs (ADR 0049 Decision 7): the rebuild copy has a `Rewrite` of the table it reads. Drop and type
change guards `Scan` their table (`guard`); a `pragma_foreign_key_check` scans each table of its
schema that declares a foreign key (`foreign key`). `CREATE INDEX` is an `IndexBuild`, also a
`unique` scan when unique. `ADD COLUMN` with a `CHECK` is a `check` scan; there is no `not null` scan
(an added `NOT NULL` needs a default) and none for `CREATE TABLE`. The `write` lock of the database is
on the first statement of each document that writes; creating what exists and dropping what does not
write nothing. `TriggersFire` names, per table, the triggers `sideWrites` goes through; past a body
that does not resolve, the list may be incomplete.

## Fit guard answers (ADR 0049 Decision 2)

`Dialect.fitGuard` (`src/fit-guard.ts`, shared by libSQL and D1) answers each `MayNotFit` write.
**No reason gets `Guard`**: what SQLite stores as written is already valid in the column, and what it
alters leaves no trace. So SQLite writes no fit guards and E3's row selection does not arise.

| Column                              | The value may be            | Answer            | Engine                                     |
| ----------------------------------- | --------------------------- | ----------------- | ------------------------------------------ |
| R\*Tree `id` and coordinates        | anything not proven to fit  | `NoGuardPossible` | converted; `NULL` and text as 0            |
| `INTEGER`, `NUMERIC`                | text, or any value          | `NoGuardPossible` | `'0012'` is stored as 12, `'1e2'` as 100   |
| `REAL`                              | text, or any value          | `NoGuardPossible` | `'0012'` is stored as 12.0                 |
| `REAL`                              | an integer beyond 2^53      | `NoGuardPossible` | rounded                                    |
| `REAL`                              | an integer within 2^53      | `NoGuardNeeded`   | the same number                            |
| `TEXT`                              | a number, or any value      | `NoGuardPossible` | stored as its text                         |
| `STRICT INTEGER`, `INT`             | text, or any value          | `NoGuardPossible` | `'12'` is stored as 12                     |
| `STRICT REAL`                       | text, integer, or any value | `NoGuardPossible` | converted, rounded beyond 2^53             |
| `STRICT TEXT`                       | a number, or any value      | `NoGuardPossible` | stored as its text                         |
| `STRICT INTEGER`                    | real, blob, non-numeric     | `NoGuardNeeded`   | the equal integer, or `cannot store …`     |
| `STRICT REAL`, `TEXT`               | blob (non-numeric for REAL) | `NoGuardNeeded`   | `cannot store …`                           |
| `STRICT BLOB`                       | anything but a blob         | `NoGuardNeeded`   | `cannot store …`                           |
| Rowid                               | text, or any value          | `NoGuardPossible` | as `INTEGER`; the rest as below            |
| Rowid                               | real, blob, non-numeric     | `NoGuardNeeded`   | the equal integer, or `datatype mismatch`  |
| Rowid                               | NULL in an `UPDATE`         | `NoGuardNeeded`   | `datatype mismatch`                        |
| `NOT NULL`                          | NULL                        | `NoGuardNeeded`   | `NOT NULL constraint failed`               |
| `NOT NULL` under `REPLACE`, default | NULL                        | `NoGuardPossible` | the default is stored                      |
| `NOT NULL` under `REPLACE`, none    | NULL                        | `NoGuardNeeded`   | `NOT NULL constraint failed`               |
| `NOT NULL` under `IGNORE`           | NULL                        | `NoGuardPossible` | the row is skipped, or keeps its old value |
| `BLOB`, untyped, `ANY`, non-null    | anything                    | not asked         | kept                                       |

- `REPLACE` and `IGNORE` are the statement's `INSERT OR` verb, else the constraint's `ON CONFLICT`. The
  flow passes the verb to the hook as the `sqlite:insert OR` option of `domains.table`.
- A `CHECK` is not part of a column's domain, so it produces no reason.
- A rowid SQLite picks (omitted, or an inserted `NULL`) has no target domain and is not checked.
- `CURRENT_DATE`, `CURRENT_TIME` and `CURRENT_TIMESTAMP` are never NULL, non-numeric text.
- Core counts the input of a nested `CAST` as a possible result, so only a `CAST` around the whole
  value silences the refusal.

Tests: `tests/fit-guard-cases.ts`, run by `tests/fit-guard.test.ts` and, on `node:sqlite` and libSQL,
by `tests/conformance/fit-guard.ts`.

## Folded fit guard probes (ADR 0049 Decision 5)

Inside a rebuild copy `INSERT OR ROLLBACK INTO "__new_t" … SELECT … FROM t`, with a row that does not
fit an `INTEGER` column. Same results on `node:sqlite` (SQLite 3.54.1) and libSQL (3.45.1):
`tests/conformance/folded-guard.ts`, run by both drivers.

| Candidate                                         | `OR ROLLBACK` ends the transaction | Error text                                            | Names the column      | Left in the final schema |
| ------------------------------------------------- | ---------------------------------- | ----------------------------------------------------- | --------------------- | ------------------------ |
| `ELSE abs(-9223372036854775807 - 1)`              | no                                 | `integer overflow`                                    | no                    | nothing                  |
| `ELSE json('x')`                                  | no                                 | `malformed JSON`                                      | no                    | nothing                  |
| `ELSE json_extract('{}', 'main.t.v')`             | no                                 | `bad JSON path: 'main.t.v'`                           | yes, as the path text | nothing                  |
| Named `CHECK` on the new table                    | yes                                | `CHECK constraint failed: <name>`                     | yes, in the name      | the `CHECK`              |
| Temporary `BEFORE INSERT` trigger, `RAISE(ABORT)` | no                                 | the `RAISE` message                                   | yes, in the message   | nothing once dropped     |
| The same with `RAISE(ROLLBACK)`                   | yes                                | the `RAISE` message                                   | yes, in the message   | nothing once dropped     |
| `STRICT` new table (storage class only)           | no                                 | `cannot store TEXT value in INTEGER column __new_t.v` | yes, with `__new_t`   | `STRICT`                 |

- Every candidate aborts and leaves rows and schema unchanged. Where the transaction stays open, the
  driver's `ROLLBACK` undoes it.
- Every candidate raises nothing when all rows fit, the constant `ELSE` expressions included.
- The `node:sqlite` authorizer, the libSQL script runner and static replay accept every script.
- The `CHECK`, the trigger and `STRICT` see the value after the column converted it: `'12'` passes as `12`.
- A predicate that is `NULL` takes the `ELSE` branch, passes a `CHECK` and does not fire a
  `WHEN NOT …` trigger.

## Collations (ADR 0048 D5)

`tests/conformance/collations.ts`, run by both drivers on `node:sqlite` (SQLite 3.54.1) and libSQL
(3.45.1). Results are the same on both.

| Probe                                                                | Result                                                          |
| -------------------------------------------------------------------- | --------------------------------------------------------------- |
| `'a' = 'A'` under `BINARY`, `NOCASE`, `RTRIM`                        | false, true, false                                              |
| `'a ' = 'a'` under `BINARY`, `RTRIM`                                 | false, true                                                     |
| `'é' = 'É'` under `NOCASE` (`BINARY`: false)                         | false: `NOCASE` folds ASCII only                                |
| Precomposed `é` = decomposed `é`, under `BINARY`, `NOCASE`           | false, false                                                    |
| Column declared `COLLATE NOCASE`: `WHERE c = 'A'`, explicit `BINARY` | 1 row, 0 rows: the column's collation applies unless overridden |
| `UNIQUE` index on a `NOCASE` column, `'a'` then `'A'`                | `UNIQUE constraint failed`                                      |
| `length()` of 3 multibyte characters (9 bytes), any collation        | 3 (`octet_length` 9)                                            |
| `upper('ß')`, `lower('É')`, `upper('é')`                             | unchanged; `upper('a')` is `'A'`                                |

## Fit differential tests (ADR 0048 Decision 9)

`tests/conformance/fit-differential.ts`, run by both drivers, compares the verdict on the lowering
(`tests/fit-verdict.ts`) and the [fit guard answer](#fit-guard-answers-adr-0049-decision-2) with the
engine for `INSERT INTO n (…) SELECT … FROM t` (ADR 0049 Decision 6).

- Each seed row runs alone in a rolled-back transaction.
- A row is an error (its message), `kept` (the stored value and its `typeof` are the written
  expression's), `equal` (the same number as integer or real) or `changed`.
- `Fits` and `NoGuardNeeded` change no row, `NoGuardPossible` changes one, `NeverFits` and
  `AlteredLiteral` keep none, and `MayNotFit` has a row changed or failed unless the case says why not.
- No hook answers `Guard`; a case that got one would fail.

| Family             | Example                              | Verdict, outcome                       |
| ------------------ | ------------------------------------ | -------------------------------------- |
| Date default       | `'2020-01-01'` into `DATETIME`       | fits, kept                             |
| Boolean default    | `DEFAULT 1` on `BOOLEAN`             | fits, kept                             |
| Literal round trip | `'0012'` into `INTEGER`              | altered literal, stored 12             |
| Same affinity      | text and blob of `INTEGER` into same | fits, kept                             |
| `TEXT` → `NUMERIC` | `'0012'`, `'abc'`                    | may not fit, changed to 12; kept       |
| `NOT NULL`         | omitted column of a copy, no default | may not fit, error unless `t` is empty |
| Storage classes    | each one, copied within an affinity  | fits, kept                             |
| Collations         | `nullif` under `NOCASE`              | no guard needed, `NOT NULL` error      |
| `REAL` → `INTEGER` | `2.0`, `-0.0`                        | fits, equal                            |
| Beyond 2^53        | `9007199254740993` into `REAL`       | no guard possible, rounded             |

Conservative: an explicit `CAST` and the literal 2^53 into `REAL` are `MayNotFit` though nothing
changes; neither is refused.

## Roadmap

- [x] Dialect-neutral column facts and key resolution from structural schemas. See the [code generation milestones](../../docs/roadmaps/codegen.md).

1. Trigger snapshots and migration lowering now cover table and view owners, including partial logical plans.
2. Extend contextual keyword and legacy quoting compatibility. The lexical and query checklists track individual syntax features.

See the [workspace roadmap](../../docs/roadmaps/workspace.md) for the core and executor dependencies.

### Completed work

- [x] Recognize single-quoted INTEGER rowid aliases during rebuilds. Native SQLite tests verify explicit rowid preservation and the distinction between inline and table-level descending primary keys.
- [x] Accept contextual and single-quoted type words in column declarations and CAST. Native SQLite tests compare keyword acceptance in both type-word positions, declared types and generated-column metadata, and CAST values and storage classes.
- [x] Match SQLite's name syntax in trigger events and actions. Native tests verify that formatting preserves action effects and that UPDATE OF limits firing to updates of listed columns.
- [x] Accept SQLite's contextual and single-quoted column names in table PRIMARY KEY and UNIQUE lists. Native SQLite tests verify the column names, order and uniqueness enforcement after formatting.
- [x] Match SQLite's collation-name syntax in expressions, column constraints and table key terms. Bare join modifiers and INDEXED require quotes after COLLATE.
- [x] Preserve SQLite's expression-text labels for unaliased likelihood calls in CTEs without declared column lists.
- [x] Preserve SQLite's expression-text labels for unaliased likelihood calls in FROM subqueries while retaining inferred source column names in direct CREATE TABLE AS results.
- [x] Preserve SQLite's derived-table column names for unaliased TRUE/FALSE expressions under COLLATE, for shadowed columns and literals.
- [x] Preserve trailing line and block comments in implicit computed result labels, including SQLite's trimming of whitespace after the final comment.
- [x] Preserve implicit TRUE/FALSE result labels for shadowing source columns and unshadowed literals.
- [x] Prevent rebuilds from mapping two independent values onto the same integer primary key.
- [x] Accept SQLite single-quoted query aliases and verify the formatted result with SQLite.
- [x] Verify rowid preservation when declared columns shadow all three hidden aliases and update the rebuild guides.
- [x] Reject rebuilds that discard ordinary column values on conversion to generated columns.
- [x] Make index snapshot ordering reproducible across locales and declaration orders.
- [x] Match SQLite tokenization of a trailing bare block-comment opener.
- [x] Parse and format view declarations, with explicit diagnostics at the migration boundary.

### Follow-up work

- [ ] Match SQLite's declared-type trimming when bare GENERATED ALWAYS ends a type without AS or when comments immediately precede GENERATED or occur between GENERATED and ALWAYS.
- [ ] Match SQLite's acceptance of standalone NULL and DEFERRABLE column constraints.
- [ ] Read the `ON INSERT` action of a foreign key clause, which SQLite takes and ignores.

```sh
pnpm --filter @uncutsql/sqlite check
pnpm --filter @uncutsql/sqlite build
```

For runnable examples and plugin configuration, see the
[demo walkthrough](../../apps/demo/README.md). API examples and package boundaries
are documented in the [workspace README](../../DEVELOPMENT.md).

## Query progress

- [x] Standalone VALUES queries, with one or more nonempty rows.
- [x] VALUES and WITH queries as statements.
- [x] Reuse expression codecs for each cell, including bind parameters.
- [x] SELECT cores, DISTINCT/ALL, wildcards and explicit/implicit aliases.
- [x] FROM tables and table functions, with schema qualifiers and comma-separated sources.
- [x] FROM subqueries, with aliases and recursively nested derived tables.
- [x] INDEXED BY/NOT INDEXED on named table sources.
- [x] Parenthesized source groups, nested joins and aliases.
- [x] WHERE, GROUP BY/HAVING, WINDOW declarations and ORDER BY.
- [x] LIMIT and OFFSET, including comma syntax with its original expression/binding order.
- [x] UNION, UNION ALL, INTERSECT and EXCEPT, with query-level ORDER BY/LIMIT.
- [x] Comma, INNER, CROSS, LEFT/RIGHT/FULL OUTER and NATURAL joins, with ON/USING.
      SQLite modifier order and compatible combinations are preserved, including LEFT RIGHT JOIN.
- [x] WITH/recursive CTEs, multiple definitions, column lists and MATERIALIZED/NOT MATERIALIZED hints.

`sqlQuery` parses one query with an optional final semicolon and emits a canonical
semicolon. `queryGrammar` supplies the query body used by subquery codecs.
Query ASTs stay separate from `schema`, which represents declarations used for
schema comparison and migrations. SQLite validates row widths and execution
context. Standalone VALUES does not permit ORDER BY or LIMIT.

For example, the query API works without a database driver:

```ts
import { Effect } from "effect";

import { sqlQuery } from "@uncutsql/sqlite";

const ast = Effect.runSync(
  sqlQuery.decode(`
  WITH RECURSIVE numbers(n) AS (
    VALUES (1) UNION ALL SELECT n + 1 FROM numbers WHERE n < 3
  )
  SELECT n FROM numbers ORDER BY n
`),
);
const sql = Effect.runSync(sqlQuery.encode(ast));
```

The query checklist covers syntax, not full SQLite semantic validation. Name
resolution, recursive-CTE restrictions, result widths and function capabilities
remain SQLite's responsibility. Contextual keywords and legacy quoting still
have compatibility work listed in the lexical checklist.

Query parsing normalizes implicit computed result-column names into explicit
aliases so formatting does not rename columns. Labels include trailing line
and block comments up to the next SQL token, with trailing ASCII whitespace
trimmed. Unaliased TRUE/FALSE results keep their expression spelling when
SQLite needs to resolve the name. FROM subqueries, CTEs, CREATE VIEW and
CREATE TABLE AS also leave collated TRUE/FALSE expressions unaliased and
retain their original spelling so SQLite can derive their names. These
contexts also leave COLLATE on direct column references unaliased. FROM
subqueries and CTEs without declared column lists retain the expression-text
labels of likelihood calls, including their original case and spacing. Direct
CREATE VIEW and CREATE TABLE AS results leave likelihood wrappers around direct
columns unaliased so SQLite can derive the source column names.
