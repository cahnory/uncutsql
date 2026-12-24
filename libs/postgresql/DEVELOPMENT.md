# @uncutsql/postgresql — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Bidirectional PostgreSQL schema syntax codecs, built on `@uncutsql/codec` and Effect.
This package has **no database-driver dependency**, and its source never imports `pg` or
`embedded-postgres`. The native test harness (`tests/native/`) is the only place those clients
appear.

The package is under construction. The lexical layer (trivia, keywords, identifiers, string and
numeric constants, and operator tokens), built-in type names, expressions, CREATE SCHEMA,
CREATE TABLE, the schema document and its model (`toDatabaseSchema`/`fromDatabaseSchema`) are
implemented so far.

## Progress at a glance

**Checked means implemented within the stated limits, not complete PostgreSQL conformance.**
The checklist follows the DIA-04 slices of [ADR 0003, Decision 8](../../docs/adr/0003-postgresql-schema-subset.md).

- [x] 1. Package scaffold and trivia: whitespace, `--` line comments and nested `/* */` block comments.
- [x] 2. Core namespace extension: the namespace model, JSON decoding, `DuplicateNamespace` and
      `UndeclaredNamespace` validation, namespace changes in the diff, `Create`/`Drop`/`AlterNamespace`
      procedures, SQLite rejection of namespace models and procedures, and CLI drift descriptions.
- [x] 3. Lexical layer: identifiers, keywords, strings, numbers and operators. Bare names fold to
      lower case, and names are written bare only when they read back unchanged. `E''` strings
      decode their escapes, and strings are always written as standard strings. Dollar quotes
      outside function bodies (item 13), `$n`, `U&`, bit strings, `0x`/`0o`/`0b` integers and `_` separators are rejected.
- [x] 4. Type names: the closed list of built-in spellings from ADR 0003 Decision 3, with
      modifiers and arrays (`T[]`, `T[n]…`, `T ARRAY[n]`). Aliases decode to the canonical name
      (`int4` → `integer`), so formatting is canonical and round trips are stable; only
      `float(p)` stays in the AST and the model maps it to `real` or `double precision`. The
      model value is `{ name, modifiers?, dimensions? }` with `format_type` names, and keeps only
      the dimension count. `serial` (outside a column type, item 9c), interval fields and
      the other out-of-scope built-ins are rejected. User type names are item 20.
- [x] 5. Expressions: the forms of ADR 0003 Decision 4 (literals and typed literals, column
      references, function calls with `*` and `DISTINCT`, `COALESCE`/`NULLIF`/`GREATEST`/`LEAST`,
      SQL value functions, casts, unary and binary operators, `IS`, `BETWEEN`, `IN`,
      `LIKE`/`ILIKE … ESCAPE`, `CASE`, `COLLATE` and `ARRAY[…]`), read by precedence climbing over
      a member record that carries PostgreSQL's precedence table. The encoder adds parentheses
      only where the table requires them. `grammar.defaultExpression` is the `b_expr` that
      `DEFAULT` reads, so `1 NOT NULL` stops before `NOT NULL`, and its encoder parenthesizes
      predicates, boolean operators and `COLLATE`. Subqueries (until 10b), row constructors, subscripts,
      `ANY`/`ALL`/`SOME` after operators other than comparisons (PGA-08-11-d adds the comparison form), `SIMILAR TO`, regex and JSON operators other than `->` and `->>` (10c),
      `ISNULL`/`NOTNULL`,
      `AT TIME ZONE`, `EXTRACT`-style syntax, `FILTER`/`OVER`/aggregate `ORDER BY` and parameters are
      rejected. `postgresqlGrammar()` assembles a frozen record of codecs.
- [x] 6. CREATE SCHEMA, CREATE TABLE and the schema document, with the conformance harness.
      `CREATE SCHEMA [IF NOT EXISTS] name` and `CREATE TABLE [IF NOT EXISTS] [schema.]name (…)`
      with an empty list allowed, column definitions (`name type [COLLATE c] [constraint …]`),
      every in-scope column constraint (`NULL`, `NOT NULL`, `CHECK`, `DEFAULT` read as `b_expr`,
      `GENERATED ALWAYS AS (…) STORED | VIRTUAL`, identity columns with `START`, `INCREMENT`,
      `[NO] MINVALUE`, `[NO] MAXVALUE`, `CACHE` and `[NO] CYCLE`, `UNIQUE [NULLS [NOT] DISTINCT]`,
      `PRIMARY KEY`, `REFERENCES` with `MATCH FULL | SIMPLE`, actions and deferrability), and the
      table constraints `CHECK`, `UNIQUE`, `PRIMARY KEY` and `FOREIGN KEY`. A missing generated
      keyword decodes as `VIRTUAL`, and the formatter always writes it. `schema` reads statements
      separated by `;`, with empty statements, and dispatches by key word with no fallback.
      Every out-of-scope form (`TEMPORARY`, `LIKE`, `PARTITION OF`, `OF`,
      `ON COMMIT`, three-part names, `SEQUENCE NAME`/`AS`/`OWNED BY`, index parameters, `SET NULL (…)`,
      `MATCH PARTIAL`, `STORAGE`, `COMPRESSION`,
      `WITHOUT OVERLAPS`, `PERIOD`, `AUTHORIZATION` and schema elements) is a parse error that
      names it. The fixtures under `tests/fixtures/schema/` drive the conformance harness.
- [x] 7. Native harness against a pinned PostgreSQL 18.7: version check, acceptance oracle over
      the fixtures and formatting fidelity by catalog snapshot (see Verification).
- [x] 8. Model: namespaces, tables and constraints (`toDatabaseSchema` and `fromDatabaseSchema`).
      Identities have no catalog; `schema` is the namespace, and unqualified names resolve to
      `public`, always present as `{ "postgresql:predefined": true }`. Statements are read in
      order: an object must follow its `CREATE SCHEMA`, and `IF NOT EXISTS` on an existing object
      adds nothing. Diagnostics: `CREATE SCHEMA public`, `pg_` and `information_schema` names,
      undeclared schemas, names over 63 UTF-8 bytes, relation-name collisions, duplicate schemas,
      differing `IF NOT EXISTS` definitions and out-of-range types. Columns hold the canonical
      `dataType`; `COLLATE` is a leading `Collate` constraint and identity columns an `Identity`
      constraint with `generation` and named sequence options. Constraint properties are semantic:
      defaults are omitted and referenced tables carry their schema. `fromDatabaseSchema` writes
      `CREATE SCHEMA` only for non-predefined namespaces, qualifies every name, refuses unsupported
      values with `EncodeError` and checks that its output maps back to the input model.
- [x] 9. CREATE INDEX: `CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] name ON
    [schema.]table (term, …) [WHERE predicate]`, where a term is a column, a function call or a parenthesized expression
      with optional `COLLATE`, `ASC | DESC` and `NULLS FIRST | LAST`. The name is required and
      unqualified. `ONLY`,
      `NULLS [NOT] DISTINCT`, `WITH (…)`, `TABLESPACE` and unnamed indexes are committed parse
      errors naming the form. In the model each index joins `indexes` of its table, in the table's
      schema, with its folded name as key and semantic terms (`ASC` and the matching nulls order
      omitted) and `where` (`null` without predicate). Diagnostics: undeclared tables, relation-name
      collisions with tables and indexes, names over 63 UTF-8 bytes and differing
      `IF NOT EXISTS` definitions. A column that a term, the predicate or `INCLUDE` names and the
      table does not have is `UndeclaredColumn` (`undeclaredIndexColumns` in `model/indexes.ts`).
      As probed natively: a missing column is refused even under `IF NOT EXISTS` over an existing
      name; `a.y` and `public.a.y` resolve, and the table's name alone is its whole row. Not checked, although PostgreSQL refuses them: system columns ("index creation on system
      columns is not supported") and a qualifier naming another table for an existing column.
      `fromDatabaseSchema` writes each index after its table.
      `CONCURRENTLY` (PGA-10-2, ADR 0030 Decisions 1 and 2) is the index option
      `postgresql:concurrently`, whose only value is `true`; an absent key means no opt-in.
      `fromDatabaseSchema` writes it back. It is a migration option, not live state:
      `canonicalDatabaseSchema` removes it and `sameIndexDefinition` ignores it. Lowering is under
      [Concurrent index steps](#concurrent-index-steps). Native fixtures:
      `valid-concurrent/`, kept out of `valid/` because that corpus is migrated; the native checks
      run each concurrent statement as a query of its own.
- [x] 9b. CREATE SEQUENCE and nextval defaults (PGA-03-5-a, ADR 0022 Decisions 2 and 4):
      `codecs/create-sequence.ts` keeps the written options, their order and `IF NOT EXISTS` (the
      identity option codec of `clauses.ts` plus `AS` and `OWNED BY`). `regclass` is a cast target
      only (`castTarget` in `type-name.ts`), checked against a string-literal operand in the cast
      member; every other use stays rejected. `model/sequences.ts` builds `definition` (`dataType` always,
      defaults omitted, shared with identity columns through `canonicalSequenceValues`, which
      `migration/canonical.ts` also uses), the regclass name rules and the `NextValue` default
      `{ _tag: "NextValue", sequence: { schema, name } }`, which `defaultSyntax` writes back as
      `nextval('name'::regclass)`. `toDatabaseSchema` shares one relation name space across tables,
      views, indexes and sequences. Diagnostics: `InvalidSequenceOptions`, `UndeclaredSequence`,
      `NotASequence`, `UnboundSequenceReference` (also for a literal that is not a name),
      `UnsupportedSequenceFunction`, `SequenceOwnerNotTable`, `SequenceOwnerSchema`, and the existing
      `UndeclaredTable`, `UndeclaredColumn`, `NameTooLong`, `RelationNameCollision`,
      `IgnoredIfNotExists`. `fromDatabaseSchema` writes sequences before the tables, with `AS` and
      every non-default option; owners are written by PGA-03-6 (item 9d).
      `tests/native/catalog.ts` compares them in `sequences`.
- [x] 9c. `serial` types (PGA-03-5-b, ADR 0022 Decision 3): `serialTypeName` in
      `codecs/type-name.ts` reads the six spellings only through `columnDefinitionRule`; the
      `ColumnDefinition.type` AST is `SerialTypeName | TypeName` and keeps the spelling, while
      `typeName` and the cast target still reject them by name. `toDatabaseSchema` expands a
      serial column in `tableModel` (type, leading `NOT NULL` unless declared, trailing `Default`
      with `NextValue`) and, in `createTable`, adds the owned sequence named by
      `serialSequenceName` (= `makeObjectName`, shared with identity names). Collisions are checked
      against a pre-scan of every relation the document declares and against earlier expansions
      (`SerialSequenceNameCollision`); `InvalidSerialColumn` covers `DEFAULT`, `NULL`, identity,
      generated and a later `SET DEFAULT`. `model/serial.ts` finds the columns whose model is
      exactly an expansion (default last, sequence read by that default only) for
      `fromDatabaseSchema`, which writes the spelling by integer type and omits the sequence;
      `sameModel` compares sequences sorted, since a serial sequence is created with its table.
      Native test: derived names, `NOT NULL` and the catalog equal to the explicit form (P1a,
      P1b, P1e).
- [x] 9d. ALTER SEQUENCE … OWNED BY (PGA-03-6, ADR 0022 Decision 2): `codecs/alter-sequence.ts`
      under the dispatch key `ALTER_SEQUENCE`, with the owner codec shared with `CREATE SEQUENCE`
      (`decodeSequenceOwner`, `encodeSequenceOwner`). Every other action is named like the corpus
      classifier names it, from `tokensAt` and `isKeyword` of `alter-table.ts`
      (`ALTER SEQUENCE … RESTART`, `… RENAME TO`, `… SET SCHEMA`, `… OWNER TO`, `… INCREMENT`,
      `ALTER SEQUENCE IF EXISTS`, `OWNED BY NONE`, `multiple ALTER SEQUENCE options`). In
      `toDatabaseSchema`, `alterSequence` sets `owner` in document order through the
      `sequenceOwner` check that `CREATE SEQUENCE` shares, so both give the same model.
      Diagnostics: `UndeclaredSequence`, `NotASequence`, `UndeclaredTable`, `UndeclaredColumn`,
      `SequenceOwnerNotTable`, `SequenceOwnerSchema` and `DuplicateSequenceOwner` (owner already
      set by `CREATE SEQUENCE`, an earlier `ALTER SEQUENCE` or a serial expansion; never an
      override). `fromDatabaseSchema` writes every sequence that is not a serial expansion as a
      `CREATE SEQUENCE` without `OWNED BY` before the tables and an owned one's
      `ALTER SEQUENCE … OWNED BY` after all tables (`alterSequenceSyntax`), as `pg_dump` orders
      them; no owned-sequence refusal remains. The language service reports the owner table and
      column as references and does not outline the statement. Fixtures: `valid/alter-sequence.sql`
      (with `pg_dump`'s spelling of a serial column), two `rejected/invalid` and three
      `rejected/out-of-scope`.
- [x] 9f. Cross-schema table renames (PGT-03-6-d): phase 8 writes `SetTableSchema`
      (`ALTER TABLE a.t SET SCHEMA b`) first, then `RenameTable` on `b.t` when the name changes
      too; `takenNames` counts `b.t` between the two. The owned sequences of the table move with
      `SET SCHEMA` and pair as `SequenceRenamed`: nothing is written when only their schema
      differs, otherwise one `ALTER SEQUENCE b.old RENAME TO new` after the table statements. They
      are never dropped and created. Native: pair case `rename-table-schema`, up and down.
- [x] 9e. Sequence migrations (PGA-03-7, ADR 0022 Decision 5): `lowerMigration` adds phase 6a
      (`DROP DEFAULT` of defaults reading a removed sequence, `OWNED BY NONE` of surviving
      sequences whose owner is dropped or changes, `DROP IDENTITY`), phase 7b (`DROP SEQUENCE …
    RESTRICT`, except for sequences dropped with their owner table or column), sequence renames
      in phase 8 after column renames, phase 8b (`CREATE SEQUENCE`, then one `ALTER SEQUENCE` of
      changed parameters per changed definition) and phase 11b (`OWNED BY`). `sequenceChange`
      compares resolved parameters; a type change resets a bound at the old type's limit, as
      PostgreSQL does, so `serial` → `bigserial` writes only `AS BIGINT`. `applyRenames` renames
      sequences, their `NextValue` readers (defaults follow by OID, P8) and owners. The
      `serial` ↔ identity switches need no special case beyond their `SequenceRestarted`
      warnings. Native: pair cases `sequence-changes` and `sequence-switches`, both switches
      restarting at `START`, a rolled-back `ALTER SEQUENCE`, and the `MINVALUE` check against the
      current value; the corpus fixtures with sequences now migrate both ways.
- [x] 9a. Index access methods (PGA-08-3, ADR 0020 Decisions 1, 2 and 5): `USING method` between
      the table and the terms. `CreateIndex.method` holds the folded name exactly when `USING` was
      written, so `USING btree` formats back. Only the six built-in methods (`indexMethods` in
      `codecs/create-index.ts`) parse; any other name, quoted `"GIN"` included, is a committed
      error `(index access method <name> is not supported)`, keyed by the corpus as such. The model
      stores a non-btree method as `options["postgresql:method"]` and never stores btree;
      `indexSyntax` refuses `btree`, unknown values and keys of other dialects. The
      `UnsupportedIndexMethodOption` diagnostic reports `UNIQUE`, several terms or a written
      `ASC | DESC | NULLS` that the method's `pg_am` properties forbid (`methodCapabilities`, checked
      against `pg_indexam_has_property` in the native suite). `sameIndexDefinition` and
      `canonicalIndex` keep the options, so a method change is a drop and a create. The driver
      reads `pg_am.amname`, omits btree and refuses other methods by name.
- [x] 9b. Operator classes (PGA-08-4, ADR 0020 Decision 3): `IndexTerm.opclass` (`{ name,
    schema? }`, `schema` only `pg_catalog`, kept as written) after `COLLATE`. Names come from
      `operatorClasses` in `model/operator-classes.ts`, the `pg_catalog` classes of the six methods
      with input type and `opcdefault`, checked against `pg_opclass` in the native suite. Another
      name, another schema and parameters `name(…)` are committed errors
      `(operator class <name> is not supported)` and `(an operator class with parameters is not
    supported)`, replacing `(an operator class is not supported)`. The model term stores
      `opclass` unqualified, except a class PostgreSQL would pick anyway: for a column term, the
      default for its type and the method (`defaultOperatorClass`: `anyarray` for arrays, `text`
      for `character varying`, `anyrange` and `anymultirange` for the range types); for an expression term, any default class outside
      `ambiguousDefaults` (`bpchar_ops`, `oid_ops` and their BRIN minmax forms, which PostgreSQL
      also accepts on `text` or `integer` and then writes). The native suite checks both rules
      against `pg_get_indexdef` for every supported type. A class of another method is an
      `UnsupportedIndexMethodOption` diagnostic. `canonicalTerm` keeps `opclass`, so a class change
      is a drop and a create. The driver reads `pg_index.indclass`, sets `opclass` only when
      `pg_get_indexdef` writes it, and refuses classes outside `pg_catalog` or the table.
      Remaining gap: an expression of an unsupported type (such as `oid`) with a default class
      whose input differs (`int4_ops`) is written by PostgreSQL but omitted by the model, so it
      shows as drift.
- [x] 9c. `INCLUDE` (PGA-08-7, ADR 0020 Decision 4): `CreateIndex.include`, the column names in
      written order, present exactly when `INCLUDE (…)` was written, read after the terms and
      before `NULLS [NOT] DISTINCT`, `WITH (…)`, `TABLESPACE` (still rejected) and `WHERE`. Only
      plain column names parse. The model stores them as `options["postgresql:include"]` (an
      empty list is never stored); `indexSyntax` refuses anything but a non-empty list of names.
      `methodCapabilities.include` (`can_include`: btree, gist, spgist) drives an
      `UnsupportedIndexMethodOption` diagnostic. `renameIndex` renames included columns,
      `canonicalIndex` keeps the option, and lowering drops an index whose `INCLUDE` reads a
      removed column; any other change of the list is a drop and a create. No diagnostic reports
      an included column the table lacks, as for key columns. The driver reads the `indkey`
      positions after `indnkeyatts` and matches ` INCLUDE (…)` in `pg_get_indexdef` before
      ` WHERE`.
- [x] 10. Views: the query family (`grammar.query`: SELECT cores, joins, `GROUP BY`/`HAVING`,
      `UNION | INTERSECT | EXCEPT [ALL]`, `ORDER BY`, `LIMIT`/`OFFSET`) and
      `CREATE VIEW [schema.]name [(columns)] AS query`. `OR REPLACE`, `TEMPORARY`, `RECURSIVE`,
      `WITH (…)` and `WITH [CASCADED | LOCAL] CHECK OPTION` are committed parse errors naming the
      form (`MATERIALIZED VIEW` is read since 10d); a column list longer than the result columns is rejected, as
      in PostgreSQL. In the model each view is `{ identity, name, columns?, query }` with the
      semantic query, where FROM tables always carry their schema. View names share the
      relation-name collision check with tables and indexes. `fromDatabaseSchema` writes views
      after the tables; native tests compare `pg_get_viewdef`.
- [x] 10a. Parenthesized joins and compound operands (PGA-08-5, ADR 0019 Decision 2):
      `fromItemRule` reads `( join )` as a FROM item at any depth; it must hold a join (PostgreSQL's
      `joined_table`); an alias after it is kept on the `Join` (PGQ-04). Without an alias no node
      keeps parentheses: left nesting gives the plain chain, and
      `Join.right` is a `FromItem`, a join there being written in parentheses. `querySyntax`
      (`codecs/query/compound.ts`) reads a parenthesized query as an operand: without its own
      `ORDER BY`/`LIMIT`/`OFFSET` it is its body; with them it is a `Query` operand
      (`QueryOperand`), always written in parentheses. A compound is parenthesized only against
      precedence or association. When the whole query is one parenthesized operand, its clauses
      merge with the outer ones as in PostgreSQL, each at most once. AST change for readers of
      `Join.right` and `CompoundSelect.left`/`right`: both are wider unions now.
- [x] 10b. Subqueries (PGA-08-6, ADR 0019 Decision 2, ADR 0003 Decision 4): the expression ↔
      query knot is tied once in `assemblePostgresqlGrammar` with `lazy(() => query)`, passed to
      `postgresqlExpressionMembers` as its third argument (replacing the `rejectedSubqueries`
      record), and the query still takes the expression as a parameter. `postgresqlSubqueryMembers`
      builds `ScalarSubquery` `(query)`, `ExistsExpression` `EXISTS (query)`, `ArraySubquery`
      `ARRAY(query)` (primary, `b_expr`) and `InSubquery` `expr [NOT] IN (query)` (predicate,
      postfix, not `b_expr`), tried before every other form. `(` and `IN (` commit only before
      `SELECT`/`VALUES`/`WITH`/`TABLE`, so `((SELECT 1))` is a parenthesized scalar subquery and
      `IN ((SELECT 1), 2)` a list; `NOT EXISTS` is a `NotExpression`. DDL positions read
      `withoutSubqueries(codec, position)`: a decoded `Query` source node is a committed error at
      that query, `(PostgreSQL does not allow subqueries in <position>)`, for `CHECK constraints`,
      `DEFAULT expressions`, `generated column expressions`, `index expressions` and
      `index predicates`, and a subquery node fails encoding. So `ConstraintLexical` now has
      `checkExpression`, `defaultExpression` and `generatedExpression`, `CreateIndexRules` a
      `predicate`, and `grammar.defaultExpression` rejects subqueries while `grammar.expression`
      accepts them. `resolveQuery` qualifies every `TableReference` at any depth, and
      `viewReferences` walks the whole query, so tables read only in subqueries order view drops
      and creates. AST change: `Expression` has the four new tags. `ANY`/`ALL`/`SOME`, derived
      tables and `LATERAL` keep their messages inside subqueries.
- [x] 10d. View `WITH` (PGA-08-11-e): `Query.with` holds `CommonTableExpression`s (`name`,
      `columns?`, `query`), read by `querySyntax` (`codecs/query/compound.ts`) at every query
      start, so parenthesized operands and subqueries accept it too. A query with `with` is a
      `Query` operand, always parenthesized in a compound. `rewriteReferences`
      (`model/views.ts`) tracks the CTE scope: a schema-less `TableReference` to a name in scope
      stays unqualified in the model and is skipped by `viewReferences`. AST change: `Query.with`.
      PGQ-07-1 moved the clause to `withRule` (`codecs/query/with.ts`), shared with `INSERT`,
      `UPDATE`, `DELETE` and `MERGE`. AST change: `WithClause` (`with`, `recursive`) on `Query` and
      those four, and `materialized`, `search` and `cycle` on `CommonTableExpression`.
      PGQ-07-2: `CommonTableExpression.query` is a `CteBody`, a `Query` or a `CteWrite` (`Insert`,
      `Update`, `Delete`, `Merge`); the write codecs reach `withRule` through a `lazy` knot
      (`write`), and `placed` (`codecs/query/with-placement.ts`) wraps the statement members to refuse
      PostgreSQL's placements as parse errors: a data-modifying CTE in a view (`views must not
      contain data-modifying statements in WITH`, `materialized views must not use data-modifying
      statements in WITH`), in a `WITH` that is not the statement's own (`WITH clause containing a
      data-modifying statement must be at the top level`), a read of one without `RETURNING`
      (`WITH query "w" does not have a RETURNING clause`) and a self-reference under `RECURSIVE`
      (`recursive query "w" must not contain data-modifying statements`). The expression and query
      codecs alone do not check placement; the statement does.
- [x] 10c. JSON operators `->` and `->>` (PGA-08-8, ADR 0019 Decision 2 step 5): both are in
      `binaryPrecedence` at the other-operator level (7, with `||`), left associative, so the
      binary operator codec reads them as tokens and the encoder parenthesizes them only where the
      table requires. AST change: `BinaryExpression.operator` includes `->` and `->>`. The other
      JSON operators keep their `operator … is not supported` message. Fixture:
      `valid/json-operators.sql`.
- [x] 10e. Regular expression and JSON containment operators (PGA-08-12): `~ ~* !~ !~* @> ? #>`
      join `binaryPrecedence` at level 7 (left associative, opaque). AST change:
      `BinaryExpression.operator` includes them. Everything else (`#>>`, `<@`, `?|`, `?&`, `@?`,
      `@@`, `#-`, prefix `~`) keeps the `operator … is not supported` message. Fixture:
      `valid/regex-operators.sql`; migration pair `migrations/operator-changes`.
- [x] 10d. Materialized views, syntax and model (PGA-08-9, ADR 0020 Decision 6):
      `CREATE MATERIALIZED VIEW [IF NOT EXISTS] name [(columns)] AS query [WITH [NO] DATA]`.
      AST change: `CreateView` gains `materialized?: true`, `ifNotExists?: true` and
      `withData?: boolean` (`WITH DATA` true, `WITH NO DATA` false), the last two on materialized
      views only. `USING`, `WITH (…)` storage parameters and `TABLESPACE` are committed errors
      naming the form. Core's `DatabaseView` gains the optional `options` map (contract of
      `DatabaseIndex.options`, compared by `ViewChanged`); the model writes
      `options: { "postgresql:materialized": true }` and nothing for `IF NOT EXISTS` or the DATA
      clause, and `viewSyntax` refuses any other key or value. `IF NOT EXISTS` over a different
      relation is `IgnoredIfNotExists`. `CREATE INDEX` on a materialized view is modelled
      as one on a table (PGO-05-2, below). SQLite, MySQL,
      MariaDB and DuckDB refuse any view option by name in `fromDatabaseSchema` and lowering.
      The Outline lists a materialized view as a view.
- [x] 10e. Materialized views, migrations and drift (PGA-08-10, ADR 0020 Decision 6): the
      PGA-08-9 refusal is gone. Materialized views share the view dependency graph; `DropView`
      gains `materialized?: true` (`DROP MATERIALIZED VIEW`), and `CreateView` writes no DATA
      clause, so PostgreSQL populates the view. Every create of a materialized view adds the
      `MaterializedViewComputed` warning, worded "is recreated … recomputed by the new query"
      when a materialized view of that name was dropped first, "is created … computed by its
      query" otherwise. `canonicalDatabaseSchema` keeps `postgresql:materialized`; the driver
      reads relkind `m` as that view and no longer refuses an index on it (PGO-05-6). Pair case: `migrations/materialized-views`.
- [x] 12. Out-of-line constraints (PGA-03-1, ADR 0019 Decision 3): `alterTable` reads
      `ALTER TABLE [ONLY] [schema.]t ADD [CONSTRAINT n] table_constraint` into `AlterTable`
      (`only?`, `schema?`, `table`, `action: AddConstraint`), reusing the table-constraint codec.
      `statementRule` dispatches `ALTER_<WORD>` members on `ALTER <word>` next to `CREATE <word>`;
      rejections use the corpus classifier's form keys, so report keys stay stable.
      `toDatabaseSchema` appends the constraint to its table in document order (`UndeclaredTable`,
      `AlterTableTargetNotTable`, `DuplicateConstraintName`); `fromDatabaseSchema`, migrations and
      the driver are unchanged. Native: `ONLY` and no `ONLY` give equal catalogs on a plain table.
      PGA-03-2 adds the action `SetDefault` (`ALTER [COLUMN] c SET DEFAULT a_expr`), folded into the
      column as a `Default` constraint (`UndeclaredColumn`, `InvalidColumnDefault` for identity and
      generated columns). Since ADR 0036 S5-1 it replaces an existing default.
- [x] 13. Function syntax (PGA-06-3, ADR 0023 Decisions 2 and 3): `createFunction` reads
      `CREATE [OR REPLACE] FUNCTION [schema.]name (args) [RETURNS type | SETOF type | TABLE (…)] option …`
      into `CreateFunction`, with no model mapping yet. Arguments are `[IN | OUT | INOUT | IN OUT] [name] type
    [{DEFAULT | =} expr]` (defaults read as `b_expr`); results may also be `void`, `trigger` and, with
      `OUT` arguments, `record`. Options come in any order and keep their spelling (`STRICT` or
      `RETURNS NULL ON NULL INPUT`, `TO` or `=`, quoted `LANGUAGE`); a repeat is
      `ConflictingFunctionOptions` and `RETURNS trigger` with `sql` is `InvalidFunctionResult`, both parse errors
      for now. The body is `{ quoting: "dollar", tag, text } | { quoting: "standard", text } | { quoting: "escape", text }`
      with the raw text (`functionBodyValue`, the only place a dollar quote is lexed: tags are case-sensitive, the
      first occurrence of the tag closes, an unterminated quote is a committed error at its opening). Elsewhere `$`
      stays rejected: "dollar-quoted strings outside function bodies are not supported yet". Rejected by name
      ("… is not supported yet"): other languages, pseudo and polymorphic types (row and user type names are item 20),
      `SET parameter = DEFAULT` (`WINDOW`, `LEAKPROOF`, `SUPPORT`, `TRANSFORM` and `SET` of any parameter since PGO-06-1), `BEGIN ATOMIC` bodies (`RETURN` bodies and `VARIADIC` since PGE-03-5), `AS 'obj', 'symbol'`, `CREATE PROCEDURE`,
      `CREATE AGGREGATE` and `CREATE EVENT TRIGGER`. `toDatabaseSchema` maps it since PGA-06-4 (item 14). Tests: `tests/create-function.test.ts`.
- [x] 14. Function model (PGA-06-4, ADR 0023 Decisions 1, 3 and 4): `src/model/functions.ts` maps each
      `CreateFunction` to a `DatabaseFunction` in `toDatabaseSchema` and back in `fromDatabaseSchema`.
      Identity is `public` or the written schema; `signature` lists the `IN` and `INOUT` argument types.
      A type is `{ name, dimensions?: 1 }`: modifiers and array sizes are dropped, because PostgreSQL
      discards them in function signatures and results (native test "PostgreSQL discards argument and result type modifiers",
      so the hypothesis of Decision 1 holds); `float(p)` maps as for columns. `definition` keys: `arguments` (always,
      `[]` when empty; `{ type, mode?: "out" | "inout", name?, default? }`, `default` the expression as a column default),
      `language`, `returns` (always; `{ type, setOf? }` or `{ table: [{ name, type }] }`; with `OUT` arguments one gives its type,
      several give `record`, and an explicit result that differs is `InvalidFunctionResult`), `body`, and,
      only off PostgreSQL's defaults, `volatility`, `strict`, `security`, `parallel`, `cost` and `rows` (canonical
      decimal strings via `canonicalDecimal`: `100.0` and `1e2` are `100`; `COST`/`ROWS` 0 is `InvalidFunctionOptions`),
      `set: { name: text }` (PGO-06-1: any parameter; the `proconfig` text, so `search_path` is `a, "B"`).
      The body is the string constant's value (`bodyValue`): dollar text verbatim, `'…'` undoubled, `E'…'` decoded
      by the string codec (an invalid `E'…'` is `InvalidFunctionBody`). Diagnostics: `DuplicateFunction` (a plain `CREATE` of an existing key), `InvalidFunctionReplacement` (see below), `UndeclaredNamespace`, `InvalidDataType`, `InvalidFunctionArguments`
      (`OUT` with a default, an input after a default without one), `InvalidFunctionResult`, `InvalidFunctionOptions`,
      `InvalidFunctionBody`. Argument defaults are stored as written; calls are not resolved (PGA-06-5).
      Replay rule ([ADR 0023](../../docs/adr/0023-postgresql-functions.md) Decision 3, amended by
      ADR 0061 Decision 2.4): `OR REPLACE` replaces the function in every document when
      `replaceableInPlace` (`src/model/functions.ts`, shared with lowering) holds, and gives
      `InvalidFunctionReplacement` otherwise (result, routine kind, input names or a lost default; the message
      says to `DROP FUNCTION` first). A plain `CREATE` of an existing key is `DuplicateFunction`.
      `fromDatabaseSchema` writes `CREATE FUNCTION s.f(args) RETURNS … LANGUAGE …`, then volatility, `PARALLEL`,
      `STRICT`, `SECURITY DEFINER`, `COST`, `ROWS`, `SET search_path TO …`, then `AS $tag$body$tag$`, after
      sequences and before tables, each function after the functions its argument defaults call (any overload of the
      called name; a cycle is refused). `dollarTagFor(body)` picks the tag: the first of `$$`, `$function$`,
      `$function1$`, … whose first occurrence in `body + tag` is at its end; PGA-06-6 lowering reuses it. The model is
      checked by reparsing, with functions compared as a set. The language service outlines functions
      (kind `function`, new in `@uncutsql/core`'s `SchemaSymbolKind` and mapped to `SymbolKind.Function` in the VS Code
      extension). `canonicalDatabaseSchema` keeps functions sorted by key. Migrations came with PGA-06-6 (item 15); the
      shared schema corpus (`conformance/corpus.ts`) still leaves out fixtures that declare a function until the driver
      introspects them (PGA-06-7). Tests: `tests/functions.test.ts`, `valid/functions*.sql`, native `functions` in the catalog snapshot.
      `toDatabaseSchema` no longer reports `UnsupportedFunction`; a function in an undeclared schema is `UndeclaredNamespace`.
- [x] 15. Function migrations (PGA-06-6, ADR 0023 Decision 6). `ReplaceFunction` lowers to
      `CREATE OR REPLACE FUNCTION` (`replaceableInPlace`) when the result is the same (type,
      `setOf`, and the names and types of two or more `OUT`/`TABLE` columns; one `TABLE` column is
      `SETOF` its type), the input argument names are the same, and no input loses its default;
      otherwise it is a drop and a create. The statement always carries the full definition
      (`functionSyntax`, tag from `dollarTagFor`). Sets, computed from `functionDependents(before)`
      and `calledFunctionKeys`: - recreated: replaced functions not changed in place, closed over the kept functions whose
      argument default calls one (they are recreated too; removed callers drop in phase 7c); - in place: `CREATE OR REPLACE`; `changesResults` is true unless only `cost`, `rows` or
      `parallel` differ. A kept function whose argument default calls a function dropped in
      phase 9b is also written again in place, so its default resolves to a remaining overload; - gone: recreated and removed; rebuilding: gone plus in-place changes that change results.
      Phases (ADR 0004 Decision 2, as amended): - 3: views and materialized views that call a gone function join the closure; - 4 and 12: indexes that call a rebuilding function are dropped and created from the after
      model (`FunctionDependentsRebuilt`); - 6 and 11: `CHECK` constraints that call a rebuilding function are dropped and added again,
      which revalidates the rows; - 6a: `DROP DEFAULT` for defaults that call a function dropped in 7c, then for stored
      generated columns `DROP NOT NULL` (explicit NOT NULL only) and
      `SET EXPRESSION AS (NULL::type)`, or `DROP EXPRESSION` when the after model ends the
      generation (values kept), then `DROP COLUMN` of removed columns whose default or generation
      calls one; - 7c: one `DROP FUNCTION s.f(types), … RESTRICT` of the recreated functions and their removed
      argument-default callers, dependents first (`FunctionRecreated` for each recreated one); - 8c: `CREATE FUNCTION` for added and recreated functions and `CREATE OR REPLACE FUNCTION` for
      in-place changes, after the functions their argument defaults call (`orderFunctions`); - 9: `SET DEFAULT` for released defaults and for defaults that call a removed function;
      `SET EXPRESSION AS (expr)` for released generations and those of rebuilding functions,
      then `SET NOT NULL` and the rename to the declared name of a released NOT NULL; - 9b: one `DROP FUNCTION … RESTRICT` of the other removed functions, dependents first.
      Native result (recorded in the adoption record): `SET EXPRESSION AS (NULL::type)` releases
      the dependency, including for `varchar(10)`, but fails with "contains null values" on a NOT
      NULL column with rows, hence the `DROP NOT NULL` release. A primary-key column cannot drop
      NOT NULL; such a generated key column still fails at apply. `UnsupportedFunction` now
      reports only JSON-restored functions outside Decision 3 (another language, a type outside
      the subset, a parameter PostgreSQL does not accept in `set`). `canonicalDatabaseSchema` reduces
      argument defaults to `default: true` and keeps bodies exactly. Tests:
      `tests/function-migrations.test.ts`; pair cases `function-replace` (P16, in place, seeded)
      and `function-recreate` (P9, bigint result, NOT NULL stored generated column); native
      section 5 of `tests/native/migrations.ts` (P7 and P14 cases, each drop and create shown to
      fail as `CREATE OR REPLACE`, and an `sql` body that reads a table created later); the
      corpus fixtures with functions now migrate both ways. Native migration scripts run with
      `SET LOCAL check_function_bodies = off`, as the driver does.
- [x] 16. External objects (PGA-02-5-a, ADR 0024 Decisions 2 and 3): `src/model/externals.ts` maps
      `DECLARE EXTERNAL TABLE` and `FUNCTION` to `model.externals` and back. Tables have empty
      options, no indexes, only `NotNull` column constraints and unnamed `PrimaryKey` and
      `Unique` table constraints (column keys included), the primary key first; functions have a
      `definition` of `returns` and `volatility` only, so their arity is that of the signature and
      no argument has a default. `validateDatabase` gives `DuplicateExternal` and
      `ExternalInManagedNamespace`; diagnostics locate objects by identity, as all model
      diagnostics do. `fromDatabaseSchema` writes tables, then functions, each by key, after
      `CREATE SCHEMA`, and refuses other content with `EncodeError`. Calls resolve to external
      functions declared earlier. `canonicalDatabaseSchema` resolves implicit referenced columns
      against external primary keys, then drops `externals`. Lowering never targets externals and
      a view may read an external table. Lowering compares the resolved foreign keys of both
      models: if the primary key of an external changes under an implicit reference, the next
      generated migration drops and adds that foreign key. `toDatabaseSchema` resolves foreign key
      targets, listed referenced columns and view `FROM` relations after reading the whole
      document (PGA-02-5-b); `fromDatabaseSchema` and lowering therefore refuse JSON-restored
      models with unresolved ones. `RetainedForeignKey` remains reachable when a managed table
      becomes external, and `ViewReferencesMissingRelation` for a view that reads a sequence,
      which lowering does not support. Tests: `tests/externals.test.ts`; native fixtures in
      `tests/fixtures/schema/valid-external/`.
- [x] 17. External objects in the language service and semantic resolver (PGA-02-6, ADR 0024
      Decisions 2 and 6): see [Language service](#language-service). A foreign key to an external
      table resolves against its declared keys; externals are not in `relations`. A call to an
      external function is schema-qualified, so a default that calls one is not usable.
- [x] 18. Trigger syntax (PGA-07-3, ADR 0027 Decision 1): `createTrigger` reads
      `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER name {BEFORE | AFTER | INSTEAD OF} event [OR event …]
    ON [schema.]relation [deferral] [REFERENCING item [item]] [FOR [EACH] {ROW | STATEMENT}]
    [WHEN (condition)] EXECUTE {FUNCTION | PROCEDURE} [schema.]f ([argument, …])` into `CreateTrigger`.
      Events are `INSERT`, `UPDATE [OF column, …]`, `DELETE` and `TRUNCATE`; items are
      `{OLD | NEW} TABLE [AS] name`; deferral (constraint triggers only) is `[NOT] DEFERRABLE` then
      `INITIALLY {IMMEDIATE | DEFERRED}`, each optional. An argument is a string, an unsigned integer or
      decimal, or a name or key word (bare ones fold; `quoted` keeps the quoting). `WHEN` is a full
      expression without subqueries. The AST keeps the written form, so formatting is a fixed point.
      Parse errors with PostgreSQL's reason (`InvalidTrigger: …`): repeated events or `UPDATE OF`
      columns, `OLD ROW`/`NEW ROW`, a transition table named twice, a constraint trigger that is not
      `AFTER` and `FOR [EACH] ROW`, has `REFERENCING` or `OR REPLACE`, deferral on a plain trigger,
      and negative arguments. Rejected by name ("… is/are not supported yet"): `DROP TRIGGER`,
      `ALTER TRIGGER … RENAME TO | [NO] DEPENDS ON EXTENSION`,
      `ALTER TABLE … ENABLE | DISABLE [REPLICA | ALWAYS] TRIGGER`, `CONSTRAINT TRIGGER … FROM`,
      whole-row `OLD`, `NEW`, `OLD.*` and `NEW.*` in `WHEN` (the expression grammar has no whole-row
      reference), `INITIALLY` written before `[NOT] DEFERRABLE`, and exponent arguments.
      `CREATE EVENT TRIGGER` keeps its rejection. Tests: `tests/create-trigger.test.ts`,
      `rejected/out-of-scope/trigger-*.sql`.
- [x] 19. Trigger model and references (PGA-07-4, ADR 0027 Decisions 2 and 3): see
      [Triggers](#triggers).
- [x] 20. Enum syntax (PGA-04-3, ADR 0028 Decision 1): `codecs/create-type.ts` reads
      `CREATE TYPE [schema.]name AS ENUM ([label, …])` (`createEnumType`) and
      `ALTER TYPE [schema.]name ADD VALUE label [{BEFORE | AFTER} label]` (`alterType`);
      `declareExternalType` reads `DECLARE EXTERNAL TYPE schema.name AS ENUM (…)`. Labels are string
      constants of at most 63 bytes, distinct within a list; formatting writes standard strings.
      After the built-in spellings and the extension catalog's types, `typeName` reads any other
      `[schema.]name`, quoted or not, as `UserTypeName` (`userDefined: true`), with array
      dimensions and without modifiers; it does not resolve the name. An unquoted unqualified name
      is a `type_function_name`. `codecs/builtin-type-names.ts` lists the `pg_catalog` types (a
      native test asserts it): the unsupported ones, quoted or not, and any `pg_catalog.` name are
      "type X is not supported yet", and a quoted spelling of a supported, serial or extension type
      is rejected too. In an argument list, `character varying`, `bit varying` and
      `time`/`timestamp without …` are one type, not a name and a type. A typed literal
      (`type 'text'`) has no user type form. Rejected by name: `ALTER TYPE …` `SET SCHEMA`,
      `OWNER TO`, the attribute actions, `SET (…)` and `ADD VALUE IF NOT EXISTS`; composite, range,
      base and shell types; `%TYPE`, `%ROWTYPE` and three-part type names. Invalid: `CREATE TYPE IF NOT EXISTS`, `ALTER TYPE … DROP VALUE`. Tests:
      `tests/enum-syntax.test.ts`, `tests/type-name.test.ts`.
- [x] 21. Enum model (PGA-04-4-a, ADR 0028 Decisions 1 and 3): see [Enums](#enums).
- [x] 22. Enum literals and `enum_ops` (PGA-04-4-b, ADR 0028 Decision 3): see [Enums](#enums).
- [x] 23. Enum object migrations (PGA-04-6-a, ADR 0028 Decision 4): see [Enums](#enums).
- [x] 24. Carried enum renames and `NewEnumValueUsed` (PGA-04-6-b): see [Enums](#enums).
- [x] 25. Retyping to, from and between enums (PGA-04-7): see [Enums](#enums). Tests:
      `tests/enum-retype.test.ts`, `tests/native/migrations.ts`.
- [x] 26. Enum semantic resolution (PGA-04-10, ADR 0028 Decision 6): see [Enums](#enums).
- [x] 11. Closure: final checks and documentation. `pnpm check` passes, core has no PostgreSQL-specific
      token, and the native suite passes (see Verification).

## Statement edits (ADR 0037, SCR-11-2)

`dialect.editStatements` finds the statement through the document's source map. `skip` removes it and its `;`. `retarget` writes it in encoded form, so comments inside it are lost; the target is one unqualified name, and the schema stays.

- `UndeclaredTable`, `UndeclaredView`: statement targets (`ALTER`, `DROP`, `CREATE INDEX` and `TRIGGER`, `INSERT`, `LOCK`, `COMMENT ON`), foreign-key parents, and query sources with their qualifiers.
- `UndeclaredColumn`: `ALTER TABLE` column actions and constraint column lists, referenced columns, index terms and `INCLUDE`, trigger `UPDATE OF` and `WHEN`, `INSERT` columns, `COMMENT ON COLUMN`, and column references that the table can hold. Without a catalog, an unqualified reference belongs to the innermost level that has sources.
- `UndeclaredIndex`: `DROP INDEX`. `UndeclaredTrigger`: `DROP TRIGGER`.

Other kinds (sequences, types, functions, schemas, extensions), targets in another schema, and a failure whose diagnostic carries no column (a missing column of `COMMENT ON`) are not supported yet: they fail with `UnsupportedRetarget`, as does a statement in which nothing is renamed. Failures reported on another object than the missing one set `DiffDiagnostic.missing`.

## Enums

`model/enums.ts` (ADR 0028 Decisions 1 and 3).

- **Model.** `CREATE TYPE` gives `enums`, `DECLARE EXTERNAL TYPE` `externals.enums`, with labels in
  sort order. `ADD VALUE` folds into the enum declared earlier; the formatter keeps the statement.
- **References.** A column, argument, result, external column or cast that names an enum holds
  `EnumDataType` (`{ kind: "enum", schema, name, dimensions? }`; function types collapse dimensions
  to 1). Casts keep their type-name AST while statements are read and are converted in the final
  model; `fromDatabaseSchema` converts them back (`enumTypeSyntax`) before encoding. Code that
  compares type names must check `kind`: an enum may be named `trigger`, `serial` or `regclass`
  when qualified.
- **Resolution.** Enums declared earlier in document order, then external enums, which resolve in
  any order. Unqualified means `public`. Catalog extension names never read as user types.
- **Diagnostics**, on the type (or the object that names it, with its column): `UndeclaredType`
  (declared later; differs only in case; unmanaged schema; `ALTER TYPE` of an external type),
  `DuplicateType` (second `CREATE TYPE`; a table, view, materialized view or external table of that
  key; a type of an extension declared in that schema), `ShadowedTypeName`, `DuplicateEnumValue`,
  `InvalidEnumValue`, `UnknownEnumValue`, `NameTooLong`, `UndeclaredNamespace`, and core's `ExternalInManagedNamespace` and
  `DuplicateEnum` (managed and external). The array type `_name` never collides (native probe).
- **Canonical output.** `CREATE TYPE schema.name AS ENUM (…)` by key after the extensions, then
  `DECLARE EXTERNAL TYPE` before the other externals; references are qualified.
- **Canonical model.** `canonicalDatabaseSchema` keeps `enums` sorted by key, with labels compared
  exactly and in order.
- **Migrations** (ADR 0028 Decision 4). Phase 2d, after 2c (drop triggers) and before 3:
  `RENAME TO`, then `RENAME VALUE`, then `CREATE TYPE`, then `ADD VALUE`, each by enum key. Added
  labels are written in after order, `BEFORE` the next after-order label that exists by then, or
  without a position. Phase 9c, after 9b and before 10: `DROP TYPE` of removed enums. A removed
  label (or a `drop` answer) is `UnsupportedEnumValueRemoval`; kept labels in another order are
  `UnsupportedEnumValueOrder`, so the down plan of an added label is unavailable. External enums
  produce no procedure. Lowering converts the enum values of casts in its operations to type names
  (`enumTypeSyntax`).
- **Carried renames.** `applyRenames` first applies `renameEnums` (`model/enum-renames.ts`): enum
  declarations, every `EnumDataType` and the literals `mapEnumLiterals` finds. Lowering reads that
  renamed before model everywhere, since phase 2d precedes whatever names a type.
  `carriedProcedures` (`migration/enum-changes.ts`) then replaces core's function and `ReplaceView`
  procedures with a comparison against it, which pairs functions whose `functionKey`s are equal
  modulo renames: unchanged, replaced in place, or recreated when `CREATE OR REPLACE` cannot make
  the other changes (dropped under the new type name). Tables and triggers are already compared
  with the renamed model. Core only asks to rename a name that disappears, so no object that core
  finds unchanged differs after the renames. A bare literal as a function argument default is not
  a Decision 3 position: renaming its label replaces the function.
- **New values.** `newValueDiagnostics` runs on the finished operations: for each `AddValue` label
  it reports `NewEnumValueUsed` for the literals (`mapEnumLiterals` on the after model, CHECK
  constraints under their physical names) in objects that an operation writes: defaults,
  generation expressions, CHECK constraints, indexes, views, trigger `WHEN` and function argument
  defaults. Function bodies are not read.
- **Retyping** (`enumRetype`, `migration/casts.ts`), with an unchanged dimension count. Enum or
  `text`/`character varying`/`character` to an enum: `AlterColumnType` with `using`
  (`c::TEXT::e`, `c::TEXT[]::e[]`) and one `TypeConversion` warning about the rewrite and lock.
  Enum to text-like uses an explicit cast. Both directions use [type-change guards](#type-change-guards)
  and drop
  the default in phase 6a and set it in phase 9, drop in phases 4 and 6 and recreate in 11 and 12
  the CHECK constraints that read the column and the indexes whose predicate or expression terms
  read it (PostgreSQL rebuilds plain column terms), and join `retyped` for views, triggers and
  foreign keys. Every other pair with an enum, and a generated column, is `UnsupportedTypeChange`.
  A `using` retype to an enum with an `AddValue` is `NewEnumValueUsed`, one per added label.
- **Semantic resolution** (ADR 0028 Decision 6). `resolveColumnType` takes the managed and
  external enums (`modelEnums`) and resolves a reference to an enforced `text` domain with the
  labels in sort order, without repeats. An enum the model does not hold is opaque. Enum arrays
  stay opaque like every array, so `status[]` has no values until arrays become lists (ADR 0015
  follow-up). A string literal default, or a cast of one to the column's enum, is usable
  (`UnknownEnumValue` guarantees the label); a boolean one is not, even on an enum named
  `boolean`. The comparison with a MySQL `enum` is in `apps/demo/tests/enum-domains.test.ts`,
  since dialect packages cannot depend on each other.
- **Not planned:** a table or view that takes the name of an enum the same migration drops, or an enum
  that takes the name of a relation it drops, fails at apply.
- **Literals** (`model/enum-literals.ts`). `mapEnumLiterals(model, visit)` calls `visit(label,
  enum, owner)` (`owner.source` is the model object) for every string literal, or array literal element, that resolves to an enum in the
  positions of ADR 0028 Decision 3, and writes back the label it returns; unchanged objects keep
  their identity. `UnknownEnumValue` is built on it, on the final model, so labels added by
  `ADD VALUE` anywhere count. Carried renames and `NewEnumValueUsed` are built on it too.
  External objects
  are not read. In view queries a column is typed through aliases, joins, outer queries, CTEs and
  other views; a compound query, an unlabelled expression column other than a column reference and
  a `*` over a `USING` join leave a relation's columns unknown, so that nothing is reported through
  it.
- **`enum_ops`** is the built-in default of `btree` and `hash` for enums, so the model omits it.
  `methodViolations` refuses it on a column term of another type; expression terms are not typed.
  With `gin`, it is `btree_gin`'s class, and without that extension the message says it "does not
  exist for access method gin without extension btree_gin" (as for every built-in class name that
  an extension provides for another method).
- **Tests.** `tests/enums.test.ts`, `tests/enum-literals.test.ts`, `tests/enum-migrations.test.ts`,
  `tests/enum-carried.test.ts`, `tests/semantic-enums.test.ts`, `tests/fixtures/schema/valid-enums/` (in the native migration corpus), and the native checks in
  `native.test.ts` and `native/migrations.ts`.

## Triggers

`model/triggers.ts` (ADR 0027 Decisions 2 and 3). A `CREATE CONSTRAINT TRIGGER` must be written `FOR EACH ROW`: `FOR ROW` and `FOR EACH STATEMENT` are parse errors, as in PostgreSQL's grammar (PGO-13-2).

- Model: `identity: { schema: target.schema, name }`, `scope: "target"` and `target`. `definition`
  keys, omitting PostgreSQL's defaults:
  - `timing`: `before`, `after` or `instead of`;
  - `events`: a subset of `insert`, `delete`, `update`, `truncate`, in that order;
  - `columns`: the `UPDATE OF` columns, as written;
  - `level`: `row`; omitted for `statement`;
  - `when`: the expression, with `OLD.c` and `NEW.c` as column references qualified `old` or `new`
    and calls qualified as everywhere. `OLD.*` and `NEW.*` are `WholeRowReference` nodes (table
    `old` or `new`; they parse as operands only there and in arguments), and a bare `OLD` or `NEW`
    is a column reference without qualifier that the model reads as the whole row, as PostgreSQL
    does; a whole-row reference follows the rules of column references (no `OLD` in an `INSERT`
    trigger, no `NEW` in a `DELETE` one, none in a statement trigger, and no `NEW` in a `BEFORE`
    trigger of a table with a generated column). Renames leave them as they are;
  - `oldTable`, `newTable`: the transition table names;
  - `function`: `{ schema, name }`; `pg_catalog` for a built-in;
  - `arguments`: the stored texts (an integer up to 2147483647 is reprinted, so `0042` is `'42'`);
  - `constraint`: present for a constraint trigger, `{ deferrable?: true, initiallyDeferred?: true,
    from?: { schema, name } }`; `from` is the resolved `FROM referenced_table`. The trigger depends
    on that relation: dropping it drops the trigger and its comment, with or without `CASCADE`
    (PostgreSQL 18.7, checked natively, where the roadmap expected a `DependentObject` refusal), and
    renames and moves of the table or view follow;
  - `postgresql:dependsOn`: the sorted extension names of `ALTER TRIGGER … DEPENDS ON EXTENSION`
    (the extension must be declared, `plpgsql` included; `NO DEPENDS` removes it). `DROP EXTENSION`
    drops the trigger, `CREATE OR REPLACE` drops the dependency, and a partition clone does not
    inherit it (each trigger has its own);
  - `enabled`: `disabled`, `replica` or `always`; omitted when enabled in `origin` mode. It is written by
    `ALTER TABLE … ENABLE | DISABLE TRIGGER` after the triggers, not by `CREATE TRIGGER` (see
    [Trigger states](#trigger-states-adr-0056-decision-84-pgt-04)).
- Diagnostics are reported on the target (`column` for column problems): `UndeclaredTable`,
  `ExternalTriggerTarget`, `UndeclaredColumn`, `InvalidTrigger` (PostgreSQL's creation rules, also
  a `NEW` generated column in a `BEFORE` trigger's `WHEN`, and `WHEN` references other than
  `OLD.c`/`NEW.c`/whole rows), `DuplicateTrigger` (42710, PostgreSQL's texts: a plain `CREATE` or a
  rename over an existing name, `OR REPLACE` of a constraint trigger or of a partition clone),
  `UndeclaredTrigger` (42704) and `IncompatibleChange` (0A000, the rename of a clone),
  `DuplicateConstraintName` (a constraint trigger named like a declared or derived constraint),
  `NameTooLong`, `UnsupportedSequenceFunction` and the function diagnostics below. `UPDATE OF`
  columns of a view are checked only when every output name is stated (a label, a column reference
  or the view's column list); otherwise PostgreSQL alone checks them.
- Executed function (`resolveTriggerFunction`): only a function without input parameters is a
  candidate, as in PostgreSQL. Candidates are earlier declared and external functions, extension
  functions (no catalog entry returns `trigger`) and the built-in `builtinTriggerFunctions`.
  `internalTriggerFunctions` and any non-`trigger` result are `InvalidTriggerFunction`; also
  `UndeclaredFunction` and `AmbiguousFunctionCall`. `native.test.ts` asserts both lists and
  `builtinAggregateNames` against `pg_proc`.
- `WHEN` calls use the position `trigger condition`: any volatility; `TriggerFunctionCall`,
  `SetReturningFunctionCall`, and `InvalidTrigger` for aggregates.
- `functionDependents` adds `{ kind: "trigger", identity: target, trigger: name }` for the executed
  function and the `WHEN` calls.
- `CREATE OR REPLACE TRIGGER` replaces in every document, a different definition included (the
  schema-file `DuplicateTrigger` rule is gone): it resets the state to `origin`, keeps the comment,
  drops the extension dependency and gives a partitioned parent new clones. `ALTER TRIGGER … RENAME
  TO` re-keys the trigger, its clones and its comments; a rename to its own name changes nothing;
  a missing trigger is refused before a collision. `DROP TRIGGER [IF EXISTS] … [CASCADE |
  RESTRICT]` drops one trigger; `IF EXISTS` skips a missing trigger and a missing relation.
  Replay of a constraint trigger keeps the constraint name slot as the trigger's name: PostgreSQL
  leaves the `pg_constraint` row under the old name when the trigger is renamed, which the model does
  not track (known limit; only a later constraint of that old name would differ).
- `fromDatabaseSchema` writes triggers, then their states, last, ordered by target (tables, then views, in model order)
  and name bytes, in `pg_get_triggerdef`'s shape, with `FROM` and the deferral; the
  `ALTER TRIGGER … DEPENDS ON EXTENSION` statements follow the triggers (clones included). A built-in function is unqualified, or
  `pg_catalog.f` when `public` declares or declares externally an `f`.
- `applyRenames` renames targets, `UPDATE OF` columns and `OLD.`/`NEW.` columns.
- `canonicalDatabaseSchema` keeps triggers, sorted by `triggerKey`, with `when` reduced to `true`
  and the keys above (`constraint.from` follows table renames).
- Migrations (ADR 0027 Decision 4). Phase 2c, after 2b and before 3, drops: removed triggers;
  changed ones unless equal modulo the table and column renames; kept ones that name in `UPDATE OF`
  or `WHEN` a column phase 9 retypes or phase 9 or 6a drops; kept ones whose executed or `WHEN`
  function phase 7c or 9b drops; kept ones on a view phase 3 drops; and those of tables phase 7
  drops. Phase 12a, after 12 and before 12b, creates the added and changed triggers and the dropped
  ones the after model keeps, by target in model order, then name. Down migrations use the same
  rules on the reversed models. A trigger is also dropped before the table or view of its `FROM`
  is dropped. A renamed trigger is a drop and a create; `DEPENDS ON EXTENSION` is written after the
  create (phase 12a). Functions replaced in place and table rewrites keep other triggers,
  and `FunctionDependentsRebuilt` never names a trigger.
- Lowering gives `UnsupportedTrigger` only for a JSON-restored trigger with an unknown definition
  key, a wrongly shaped value or an identity without `scope: "target"`.
- Breaking changes (PGO-08-1): the schema-file `DuplicateTrigger` rule for `OR REPLACE` is gone and
  its message is PostgreSQL's (`trigger "x" for relation "t" already exists`); `CreateTrigger`
  gains `from`, `DropTrigger` gains `ifExists` and `cascade`, `Statement` gains `AlterTrigger`
  (`AlterTriggerRename`, `AlterTriggerDependsOn`), and `WholeRowReference` is read as an operand
  for `OLD.*` and `NEW.*`; the model gains `constraint.from` and `postgresql:dependsOn`; the
  "not supported yet" messages for `FROM`, `INITIALLY` before `DEFERRABLE`, whole-row `OLD`/`NEW`,
  `ALTER TRIGGER` and exponent arguments are gone; the same deferral clause twice is accepted, as
  PostgreSQL accepts it, for constraints too. The driver does not read `tgconstrrelid` or the
  extension dependency yet.
- Tests: `tests/triggers.test.ts`, `tests/trigger-statements.test.ts`,
  `tests/trigger-migrations.test.ts`, `tests/native/triggers.ts`, the `trigger-constraint-from` and
  `trigger-depends-on-extension` migration fixtures, `tests/fixtures/trigger-cases.ts` (also run natively), `tests/native.test.ts` and
  `tests/fixtures/schema/valid-triggers/`, which the native migration corpus includes and the
  driver's native file applies and introspects.

## Comments

`codecs/comment.ts` reads `COMMENT ON target IS string | NULL`
([ADR 0029, Decision 1](../../docs/adr/0029-postgresql-comments.md#decision-1--syntax)) into
`CommentOn`, dispatched by the `COMMENT_ON` statement member. The model holds comments, and
migrations write them ([Migrations](#comment-migrations)). Target names are reported by the
[language service](#language-service).

- Targets (PGO-12-5, ADR 0061 Decisions 14.1 and 15): every kind of PostgreSQL's `CommentStmt`
  is a typed `CommentTarget` that encodes canonically (`PROCEDURAL LANGUAGE` is `LANGUAGE`).
  `FUNCTION`, `PROCEDURE` and `ROUTINE` read `[schema.]name [(args)]` and `AGGREGATE` a
  signature, both with `routineReferenceCodec` of `ALTER` and `DROP` (modes, names, `OUT`, `*`,
  `ORDER BY`); `CONSTRAINT name ON DOMAIN d` is `DOMAIN CONSTRAINT`; `OPERATOR` has `left` and
  `right` types, absent for `NONE`; `LARGE OBJECT` keeps its number as text. Argument types are
  written in canonical spelling.
- Strings: `'…'`, `E'…'`, `$$…$$` and `$tag$…$tag$` (`commentString` in `codecs/lexical.ts`),
  decoded to their text and always written as a standard string. Adjacent strings and `U&'…'`
  are rejected by the lexer.
- `IS NULL` gives a `CommentOn` without `text`.
- Rejected by name ("… is not supported yet", at the offending token): `IS ''` ("write IS NULL to
  remove a comment") and a database-qualified column. An operator with one type is PostgreSQL's
  "missing argument" error.
- Tests: `tests/comment-syntax.test.ts`, `tests/comment-kinds.test.ts` (replay and write-back),
  native `tests/native/comment-kinds.ts` (`pg_description` and refusals).

### Model

`model/comments.ts` resolves targets, folds texts and writes them back.

- `toDatabaseSchema` resolves each statement against the objects declared before it, and applies
  the texts after the last statement, so comments take no part in the comparison of repeated
  declarations (`IF NOT EXISTS`, `OR REPLACE`). View column comments go to `columnComments`; a view
  whose output names the declaration does not state accepts any column.
- Constraints resolve by `namedConstraints` (`migration/names.ts`): written or derived names.
  Function signatures go through `functionModel`, without argument names and modes.
- Routines (PGO-12-5): comments of every routine kind go in the routine's `comment` (slot `function`),
  found by `resolveRoutine`, as `DROP` does: a name without arguments must be unique
  (`AmbiguousFunctionCall`, 42725); `PROCEDURE` of a function, `FUNCTION` of a procedure and
  `AGGREGATE` of a function are `WrongObjectKind` (42809); `FUNCTION` and `ROUTINE` find an aggregate,
  as PostgreSQL does (checked natively, `tests/native/comment-kinds.ts`).
- Objects that carry their own comment: event triggers, rules, policies, statistics, domains and
  collations hold `comment` on their map entry (`attachComment` in `database.ts`), so it follows renames,
  moves and `CREATE OR REPLACE RULE`, and goes with a dropped object. A rule replaced keeps its comment.
  **Decision (planner):** the comment of a domain constraint is a `comment` field on its entry in
  the domain's `postgresql:checks` or `postgresql:notNull` definition, absent when none; core never
  reads it and a change is a `DomainChanged`, because core does not know domain constraints (table
  constraints keep their comment on the constraint). `RENAME CONSTRAINT` keeps it.
- The catalog kinds (PGC-09-3, ADR 0073 Decision 2.7) hold `comment` on their entry like the kinds above
  (`attachComment`; `CommentState` carries their replay maps): `ACCESS METHOD`, `CAST`, `CONVERSION`,
  `FOREIGN DATA WRAPPER`, `LANGUAGE` (and `PROCEDURAL LANGUAGE`), `OPERATOR`, `OPERATOR FAMILY` and
  `CLASS` (resolved `USING method`; a class's comment is on the class inside its family), `SERVER`, the four
  `TEXT SEARCH` kinds and `TRANSFORM`, with `PUBLICATION` and `SUBSCRIPTION`. `FOREIGN TABLE` is a
  table: its comment keeps the `table` slot, and `TABLE` of a foreign table or `FOREIGN TABLE` of a table
  is `InvalidCommentTarget` (`… is a foreign table, not a table`; PostgreSQL 42809). A missing object is the
  `Undeclared<Kind>` code of ADR 0073 Decision 14.2 with PostgreSQL's message, and "… is declared later";
  a language, access method, cast, operator, class, family, text search object or wrapper of a declared
  catalog extension (`LANGUAGE plpgsql` included) is `ExtensionObjectComment`; a built-in one (languages
  `sql`, `c`, `internal`, the index methods and `heap`, `pg_catalog` objects) is `InvalidCommentTarget`
  (`<label> is built in, which no schema file declares`; a known limit: PostgreSQL accepts), and an object in
  an unmanaged schema `ExternalObjectComment`. `COMMENT ON OPERATOR … (int, NONE)` is a syntax error, as in
  PostgreSQL. Only `DATABASE`, `ROLE`, `TABLESPACE` and `LARGE OBJECT` replay as `NotModelledYet` (roles roadmap).
- Diagnostics, at the target (`table`, and `column` for `COLUMN`): `UndeclaredEventTrigger`,
  `UndeclaredRule`, `UndeclaredPolicy`, `UndeclaredStatistics`, `UndeclaredCollation` and
  `UndeclaredConstraint` for the new kinds, with PostgreSQL's wording; `UndeclaredTable`,
  `UndeclaredColumn`, `UndeclaredFunction`, `UndeclaredType`, `UndeclaredNamespace`,
  `UndeclaredExtension` and `UndeclaredCommentTarget` (index, sequence, constraint, trigger), with
  "… is declared later" when a later statement declares the object;
  `ExternalObjectComment` (external object or unmanaged schema); `ExtensionObjectComment` (catalog
  type or function of a declared extension); `InvalidCommentTarget` (kind mismatch, `NOT NULL`
  constraint, constraint trigger as `CONSTRAINT`, derived name shared by several constraints,
  primary key or unique index, identity sequence, built-in type).
- Statements apply in order: a later text replaces the earlier one, and `IS NULL` removes it.
- `fromDatabaseSchema` writes the comments of rules, policies, statistics, event triggers, domains,
  collations, domain constraints and the catalog kinds (`objectComments`, which also lists operator
  families with their classes, wrappers and servers) after the last of those objects, a foreign table's
  with `FOREIGN TABLE` (`tableComments`; its columns stay `COLUMN`), and a
  procedure's or aggregate's with `PROCEDURE` or `AGGREGATE`; `generate` writes them too
  ("Comment migrations").
  It writes each other comment after the declaration of its object, `public`'s first;
  a serial sequence's follows its table's comments. A comment on a constraint that has no
  commentable name (`NOT NULL`, `Default`) fails with `EncodeError`.
- Default comments: `standard public schema` on `public`, and the catalog `comment` on an
  extension. `COMMENT ON` with that text folds to no comment, and `fromDatabaseSchema` drops it from a model that holds it
  (`withoutDefaultComments`).
- `canonicalDatabaseSchema` and `physicalConstraints` keep comments.
- Tests: `tests/comments.test.ts`. The native suite compares `pg_description` after applying the
  canonical output of `tests/fixtures/comment-cases.ts`.

### Semantic resolution

`semantic/schema.ts` and `semantic/columns.ts` copy comments into the semantic contract
unchanged, with no dialect tag ([ADR 0029, Decision 5](../../docs/adr/0029-postgresql-comments.md#decision-5--semantic-contract-and-code-generation)).

- Tables, views and materialized views: `comment` on their relation identity. A column's comment
  goes to its `SemanticColumn.comment`. Uncommented objects have no `comment` key.
- View column comments (`columnComments`) are not passed through: a view resolves as `unsupported`
  with no columns, so no `SemanticColumn` exists to carry them, and generators omit such views.
  They wait for resolved view columns ([ADR 0029, Decision 5](../../docs/adr/0029-postgresql-comments.md#decision-5--semantic-contract-and-code-generation)).
- Tests: `tests/semantic-schema.test.ts`, `tests/semantic-columns.test.ts`.

### Comment migrations

Phase 12c (ADR 0029 Decision 3; `migration/comments.ts`), after 12b and before `DROP SCHEMA`,
writes at most one `COMMENT ON` per object: namespaces, extensions, enums, sequences, functions,
then each table (itself, columns, constraints, indexes), each view (itself, columns) and triggers.
PGO-12-6 adds collations, domains and their constraints (after the functions), then rules,
policies, statistics and event triggers. PGC-09-3 adds languages, transforms, access methods,
publications, subscriptions, conversions, operators, casts, text search objects, wrappers and servers, then
operator families with their classes (last); a foreign table's comment is `FOREIGN TABLE`. A function target is `PROCEDURE` for a procedure
and `AGGREGATE name(signature)` for an aggregate (`functionComments`).

- The new kinds follow the same rule: `SetComment` (rules, policies, statistics, event triggers) and
  the comment of a domain, a collation or a domain constraint that an `AlterDomain`,
  `RenameDomain`, `AlterCollation` or `RenameCollation` procedure changes write the after text or
  `IS NULL`. `CommentPhase.written` lists the statements that create objects (`CreateCollation`,
  `CreateDomain`, `AlterDomain … ADD CONSTRAINT`, `CreateRule` without `OR REPLACE`, `CreatePolicy`,
  `CreateStatistics`, `CreateEventTrigger`, and the create statements of the catalog kinds: a recreated
  operator or cast gets its comment again): those objects get their comment again, never `IS NULL`.
  `CREATE OR REPLACE RULE`, `ALTER POLICY` and `ALTER STATISTICS` keep the comment.
- **Changed.** A domain or collation whose only change is its comment is no longer refused
  (`UnsupportedTypeChange` / `UnsupportedCollationChange`), and `MigrationDiagnosticCode` loses
  `UnsupportedComment` again (PGO-12-1's interim refusal for rules, policies and event triggers).
- Tests: `tests/comment-migrations.test.ts`; fixtures `migrations-driver-pending/comments-objects-add`,
  `-change`, `-recreate` and `comments-catalog-objects` (the catalog kinds: add, change, remove, recreate) run
  natively up and down. Core's `diffComments` now compares the comments of wrappers and servers. The native catalog snapshot gains `comments`
  (`pg_description` of every object that is not pinned, by `pg_describe_object`).

**Driver scope (decided 2026-12-18, planner, PGO-12-7 rescope).** In this roadmap the driver (`@uncutsql/postgresql-driver`) gains extended statistics and their comments (PGO-12-7-b). It does not gain readers for rules, policies, row-level security, aggregates or event triggers. No milestone of the PostgreSQL schema objects roadmap plans their driver introspection: PGO-05 and PGO-06 did for their kinds, PGO-07 to PGO-10 did not. PGO-12's acceptance is the coverage report. The facts: `inspect` refuses every rule and policy (`unsupported(...)`), row-level security (`unsupported("row-level security")`) and event-trigger functions (`unsupported("event_trigger function")`), and it has no reader for aggregates. The fixtures `comments-objects-add`, `-change` and `-recreate` create an aggregate, an event trigger, a rule, a policy with row-level security and a statistic. So they stay in `migrations-driver-pending`, applied natively up and down by this package, as `rule-*` and `policy-*` already are, until a later driver task reads those kinds. The driver allowlist still accepts `COMMENT ON` of every kind `generate` writes (PGO-12-8); a database that holds those objects is refused by `inspect`, as before. Statistics owner: the driver does not read ownership into the model. As for types and domains, the driver's canonical form drops `postgresql:owner` from statistics. The fingerprint's statistics entry carries `role`, the owner by name, absent for the running role, as for schemas, sequences and functions. So an `ALTER STATISTICS … OWNER TO` change is drift seen by the fingerprint, not by the model. PGO-12 closes with this limit documented.

- Created objects with a comment get `IS '…'`: those of create procedures, added columns and
  indexes, and added or changed constraints.
- So do the objects the plan drops and creates: constraints of phases 5, 6 and 11 (including
  temporarily dropped foreign keys and rebuilt CHECKs), indexes of phases 4 and 12, views of the
  phase 3 closure with their columns, recreated functions, triggers of phases 2c and 12a, and
  sequences. They never get `IS NULL`.
- Paths that keep an object (`ALTER COLUMN … TYPE`, `CREATE OR REPLACE FUNCTION`, renames,
  `ALTER TYPE`) write only changes. `applyRenames` must therefore keep constraint comments.
- `SetComment` writes the after text, or `IS NULL`; `public` and extensions get their default text
  (`defaultComment`), also when the after model no longer lists `public`.
- Constraint comments are compared again between the constraints that lowering keeps, and
  function comments between the enum-renamed before model and the after model, because core pairs
  neither across the renames.
- A view that phase 12 creates never gets `IS NULL`: its commented column may be gone.
- Tests: `tests/comment-migrations.test.ts`, `tests/native.test.ts`.

## Security labels

`SECURITY LABEL [FOR provider] ON kind target IS 'label' | NULL` (ADR 0073 Decision 13, PGC-09-4). Diff and generate (PGC-09-7) are below; the driver is in `libs/postgresql-driver/DEVELOPMENT.md`.

- **Codec** (`codecs/security-label.ts`). `SecurityLabel { provider?, target, label? }`; `label` is absent for `IS NULL`. The target is a `CommentTarget` read by the codecs of `codecs/comment.ts` (`commentTargetCodecs`), limited to the kinds of PostgreSQL 18's `SecLabelStmt`; `PROCEDURAL LANGUAGE` is written `LANGUAGE`. The provider is a non-reserved word or a string and is always written as a string. An empty label is a label: PostgreSQL's `SetSecurityLabel` deletes only for `NULL`.
- **Replay** (`model/security-labels.ts`, `model/label-slots.ts`). A target resolves with `resolveComment`, with its codes and messages that start `SECURITY LABEL ON <kind> <target>:`; a domain may be written `ON TYPE`. Labels on roles, databases, tablespaces and large objects answer `NotModelledYet` until the roles roadmap. The label is not checked and a label without `FOR` has no provider (Decision 13.2).
- **Decision 13.5.** A target that resolves to an object a declared extension provides (type, function, language) is accepted instead of refused with `ExtensionObjectComment`. It is held under `["provided", extension, kind, key]`, goes with `DROP EXTENSION` and follows `ALTER EXTENSION … SET SCHEMA`. A provided function written without an argument list takes the arguments of the catalog entry; it is written back as `ROUTINE`.
- **Held in the comment map.** A label is an entry of the replay's `comments` map under `["securityLabel", provider | null, ...slot]`, so `moveComments`, snapshots and rollbacks cover it. `forgetSlot` and `moveSlot` replace a bare `comments.delete` or re-key wherever a slot is dropped or moved. The objects that hold their own comment (domains, event triggers, languages, publications, subscriptions) are checked after each statement (`pruneLabels`), and their renames call `moveSlot`.
- **Folding.** `foldSecurityLabels` sets `DatabaseSchema.securityLabels` from the map, sorted by `securityLabelKey`: enums `enum`, other types `type`, domains `domain`, aggregates and procedures `function`, materialized views `view`, foreign tables `table`, schemas `namespace`, columns of views `viewColumn`. A model without labels has no key.
- **Write-back.** `fromDatabaseSchema` writes the labels last, after every object, comment and member; replay of the output gives the same model.
- **Generate** (`migration/security-labels.ts`, phase 12d, PGC-09-7). `SetSecurityLabel` lowers to `SecurityLabelOn`, written after the comments of phase 12c and before `DROP SCHEMA` (Decision 2.5). The kind follows the target as `fromDatabaseSchema` writes it (`securityLabelTarget`). A label is written when it is new or changed; when its object is created or dropped and created again (`commentSlots`: tables, columns, views, functions, domains, enums, types, schemas, languages…), since PostgreSQL drops it with the object; and when a created extension provides its object, an extension that is recreated included. A removed label of a kept object is `IS NULL`; a label that goes with its dropped object, or with a dropped or recreated extension, writes nothing. The down migration is the mirror. A schema without labels generates the same script as before. `UnsupportedSecurityLabel` is gone from PostgreSQL's `MigrationDiagnosticCode`.
- **Tests.** `tests/security-label-migrations.test.ts` (ordering, recreates, `IS NULL`, down, extensions) and the fixtures of `tests/fixtures/migrations-reparse-only/`: replay of before + up gives the after model and after + down the before model. They are not applied natively: no provider ships with PostgreSQL 18.7 (Decision 13.3), and `tests/native/migrations.ts` and the driver tests read only `fixtures/migrations/` and `fixtures/migrations-driver-pending/`.
- **Limits.** No provider ships with PostgreSQL, so no native test applies a label; the coverage setups run natively alone. A label on a built-in object is refused as a comment is. A provided aggregate is written as `ROUTINE`. A label follows the renames of the diff (core pairs it across them): a renamed object keeps an unchanged label, and a removed label is written `IS NULL` on the new name.

## Concurrent index steps

ADR 0030 Decisions 1 and 3 (`migration/concurrent.ts`). `MigrationPlan.operations` is the
transaction; `steps` holds the statements after `COMMIT`: `DropIndex` with `concurrently`, in
phase 4 order, then each `CreateIndex` with `definition.concurrently`, in phase 12 order, followed
by its phase 12c `CommentOn`. The key of the before model (renamed) governs a drop, the key of the
after model a creation. Only indexes of surviving tables can become steps: those of created tables
are built in phase 12 without a warning, and those of dropped tables go with them.

An opted-in step stays in the transaction, with a `ConcurrentIndexFallback` warning
(`index s.t.i is built in the migration transaction: <reason>`, for drops too), when:

- a creation is a unique index that alone resolves the referenced columns of a foreign key that
  phase 11 adds (no non-deferrable primary key, unique constraint or kept unique index does). It is
  then created before the foreign keys of phase 11, not in phase 12;
- a drop's index uses a column the migration drops or retypes, reads a column retyped to or from an
  enum, calls a dropped or recreated function, uses an access method or operator class of a dropped
  extension, could be picked by an added foreign key on its columns (PostgreSQL takes the oldest
  matching unique index), or has the name of a relation the transaction creates.

`UniquenessNotEnforced` is written for a unique index dropped and built concurrently and unique on
both sides; its text differs when the drop stayed in the transaction.

A kept index that only gains or loses the key sets `optInChanged`: without any statement, the
script is a comment line, `BEGIN;` and `COMMIT;`. `NewEnumValueUsed` reads the transaction only.

Known gap, with or without the key: a new unique index that a new foreign key needs is created in
phase 12, after the foreign key, unless it is an opted-in index of a surviving table.

Tests: `tests/concurrent-migrations.test.ts`.

## External declarations

`codecs/declare-external.ts` reads `DECLARE EXTERNAL TABLE` and `DECLARE EXTERNAL FUNCTION`
([ADR 0024, Decision 2](../../docs/adr/0024-postgresql-managed-scope-and-external-objects.md)) into
`DeclareExternalTable` and `DeclareExternalFunction`, dispatched by the `DECLARE_TABLE` and
`DECLARE_FUNCTION` statement members. The AST keeps column or table key spelling, argument names
and the written volatility. Clauses and kinds outside the decision are committed errors
(`… in an external declaration is not supported yet`, `DECLARE EXTERNAL VIEW is not supported yet`);
argument modes (including `IN`), type modifiers on function types and `record` results are among
them. The model is item 16 and the editor support item 17. Fixtures
`rejected/out-of-scope/external-*.sql` are not PostgreSQL, so the native suite expects the server
to reject them.

### Seeded externals

`toDatabaseSchema(statements, side, { externals })` (`model/seeded-externals.ts`,
[ADR 0036 amendment A2](../../docs/adr/0036-script-semantics.md#amendment-2026-12-03-scr-14-1--externals-in-static-replay))
treats the seed as declared before the first statement, and the resulting `externals` include it.

- Before each statement and at the end, an entry is hidden while its schema is managed; an
  extension also while a managed extension has its name.
- A document's `DECLARE EXTERNAL` replaces the seeded entry of the same key.
- Seeded entries are restored as given after type and value renames. While visible they count as
  dependents (`DROP TYPE`, `DROP EXTENSION`), like declared externals.
- Missing extension requirements and type name collisions are not reported on seeded entries.
- A missing referenced key is `MissingReferencedKey`, checked by `ALTER TABLE … ADD` only, as for
  managed tables.

### External uses

`options.onExternalUse` (`model/external-uses.ts`,
[ADR 0038](../../docs/adr/0038-externals-at-up-and-down.md) Decision 1) reports what references
resolved against externals, seeded or declared by the document, in statement order, once per
statement and part. It is called only when the conversion succeeds.

| Reference                                                                   | Reported part                                                                 |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Foreign key (`CREATE TABLE`, `ADD COLUMN`, `ADD CONSTRAINT`)                | Table with the referenced columns (the primary key's if implicit) and the key |
| View `FROM` item; `LOCK TABLE`; `INSERT` query relation                     | Table with no column or constraint                                            |
| `INSERT` target                                                             | Table with the listed columns                                                 |
| Call resolved to an external function (defaults, expressions, triggers)     | Function, each candidate overload                                             |
| Type name resolved to an external enum (columns, arguments, results, casts) | Enum                                                                          |
| Extension type, function, index method or operator class                    | Extension                                                                     |
| `CREATE EXTENSION` requiring an external extension                          | Extension                                                                     |

- `DECLARE EXTERNAL` statements report nothing.
- Not reported: an enum label written without its type name (`SET DEFAULT 'x'` on an existing
  column, `INSERT` values), calls inside an `INSERT` query (not resolved), and later changes of a
  column that already references an external.

## Extract: definitions and parts

`src/extract.ts` is the dialect side of `extract`
([ADR 0031, Decisions 5 and 6](../../docs/adr/0031-postgresql-extract.md)).

### `restoreDefinitions(model, definitions)`

Puts deparsed texts, read under `search_path = pg_catalog`, into a canonical model, and returns
`{ model, refusals }`. It never fails.

| `definitions` | Text                                       | Entry names                 | Codec                               | Refusal `kind`                                    |
| ------------- | ------------------------------------------ | --------------------------- | ----------------------------------- | ------------------------------------------------- |
| `columns`     | `pg_get_expr(adbin, adrelid)`              | `schema`, `table`, `column` | `DEFAULT` or `GENERATED` constraint | `column default`, `generated column expression`   |
| `checks`      | `pg_get_constraintdef`                     | `schema`, `table`, `name`   | `tableConstraint`                   | `check constraint`                                |
| `indexes`     | `pg_get_indexdef`                          | `schema`, `name`            | `createIndex`                       | `index definition`                                |
| `views`       | `pg_get_viewdef`                           | `schema`, `name`            | `query`, without the final `;`      | `view definition`, `materialized view definition` |
| `functions`   | `pg_get_expr(proargdefaults, 0)`           | `key` (`functionKey`)       | a list of `DEFAULT` expressions     | `function argument default`                       |
| `triggers`    | `pg_get_triggerdef`, read only with `WHEN` | `schema`, `table`, `name`   | `createTrigger`                     | `trigger definition`                              |

- Values take the form `toDatabaseSchema` gives them: a whole `nextval` default is `NextValue`,
  extension types of `public` lose the schema, user types are model values, view tables are
  qualified. Calls are not resolved, since `pg_catalog` leaves only built-ins unqualified.
- A refusal is an `ExtractOmission` of core (`unsupported`, `kind`, qualified `name`, `detail`)
  plus the entry's optional `unit`. It covers a text the codec rejects, a sequence function
  outside a whole default, a `nextval` without a literal name and a missing text.
- A refused object is left out of the returned model: the table for a default, generated
  expression or `CHECK`. Its dependents stay, so the caller omits them before `schemaParts`.
  Texts of objects the model does not hold are ignored, so the call can be repeated on a reduced
  model.

### `schemaParts(model)`

Runs `fromDatabaseSchema` and assigns each statement to the part of the Decision 5 table. Each
part is `{ name, path, sql }`, formatted by `dialect.format`; empty parts are absent. Parts are in
load order: the parts sorted by `path` and ordered by `orderSchemaDocuments` (ADR 0062 Decision 5). Every table, child and partition has its own part; the `late` and `only` indexes of a partitioned table, their comments and their `ATTACH PARTITION` statements are in `7-partition-indexes/<schema>/<root>`, one part per partition tree. Constraints are inline, foreign keys
included, so the files are declarations and PostgreSQL may not run them in file order. The model
holds no `NOT NULL` constraint names, so PostgreSQL names those constraints itself.

Tests: `tests/extract.test.ts`, and `tests/native/extract.ts` (registered by
`tests/native.test.ts`), which round-trips every valid fixture. Records:
[PGA-11-4](../../docs/postgresql-adoption.md#pga-11-4--definitions-and-parts).

## Schema dependencies (ADR 0062 Decision 2, SLO-02-2)

`src/schema-dependencies.ts` is the dialect's `schemaDependencies(document)`: one pass over the
statements, giving what the document declares and needs for `orderSchemaDocuments`.

- Keys: `relation` and `type` are `tableKey(relationIdentity(schema, name))` (an unqualified name
  is in `public`, as replay resolves it); `schema` is the folded schema name. A `CREATE INDEX` is
  in its table's schema. A temporary table, including `CREATE TEMP TABLE … AS`, declares nothing.
- Labels of a need: `table s.n` (INHERITS, PARTITION OF, the ALTER TABLE subject, `INHERIT`,
  `ATTACH PARTITION`), `relation s.n` (a `LIKE` source), `index s.n` (`ALTER INDEX … ATTACH
  PARTITION`), `type s.n`, `schema n`. A non-`public` declaration needs its schema.
- Type needs use `mapUserTypes` (`model/enums.ts`), the walk `resolveUserTypes` is built on, so
  both see the same `UserTypeName` nodes. `OF type` and `ALTER TABLE … OF` are not user type
  names and are read from their fields.
- A `CREATE TYPE … AS RANGE` also declares the `type` key of its multirange type, because replay
  finds a range by it (`rangeOfMultirange`); the name comes from `multirangeIdentity`.
- A `CREATE SCHEMA` declares its schema and, through `schemaPlan`, the relations of its elements
  and their needs (PGO-03-8), under the statement's index. `ALTER SCHEMA … RENAME TO` needs the
  old schema and declares the new one.
- A need on a key an earlier statement of the same document declares is left out.
- Invariant 12 of the roadmap: a task that adds or changes a statement that declares or needs one
  of these key kinds updates `schemaDependencies` in the same task.

Tests: `tests/schema-dependencies.test.ts`.

## Extension catalog

`src/model/extensions/` holds the closed catalog of
[ADR 0026, Decision 3](../../docs/adr/0026-postgresql-extensions.md): `entry.ts` (types),
`contrib.ts` (the sixteen contrib extensions, generated: the ten of ADR 0026 plus `file_fdw`, `postgres_fdw`, `dblink`, `dict_int`, `dict_xsyn` and `unaccent`), `languages.ts` (the five procedural languages,
generated, with `schema: 'pg_catalog'`), `vector.ts` (pgvector) and `catalog.ts`
(the assembled catalog and its lookups, exported from the package). Lookups search the whole
catalog, so a caller checks that the owning extension is declared. The declarations use names and
`requires`, and [extension types](#extension-types) use the types.

Declarations (`declarations.ts`; ADR 0026 Decisions 1 and 2):

- Codecs: `codecs/create-extension.ts` and `declareExternalExtensionRule` in
  `codecs/declare-external.ts`, dispatched under `EXTENSION` and `DECLARE_EXTENSION`. The AST has
  `quoted` on a name or version written in quotes that canonical text leaves out, and
  `versionFirst` when `VERSION` precedes `SCHEMA`.
- `toDatabaseSchema` reports at identity `{ name, schema }`: `ExtensionRequirementMissing` (any declaration order; no catalog entry
  requires another, so only tests reach it), `UndeclaredNamespace`, `NameTooLong` and
  `IgnoredIfNotExists` for a differing repeat; core reports duplicates and
  `ExternalInManagedNamespace`.
- `extensionPositions` gives each extension's first declaring statement, for the use-before-
  declaration checks of the slices that resolve extension objects.
- `canonicalDatabaseSchema` keeps managed extensions and drops external ones.
- Fixtures with extensions are left out of the native migration oracle. Language service support:
  see [Language service](#language-service).

Fixed schema (ADR 0073 Decision 15.3): `plperl`, `plperlu`, `plpython3u`, `pltcl` and `pltclu` have `schema = pg_catalog` in their control files, as `plpgsql` has. Their entries record no schema, so `CREATE EXTENSION` without `SCHEMA` is generated and `SCHEMA s` naming another schema is refused with PostgreSQL's message (`IncompatibleChange`). The driver reads and checks them in `pg_catalog`. `ExtensionEntry.schema` is `pg_available_extension_versions.schema`, absent when `CREATE EXTENSION` chooses it, and `fixedExtensionSchema(name)` gives it (`pg_catalog` for `plpgsql`). With `CASCADE`, PostgreSQL ignores a `SCHEMA` that names another schema (`CreateExtensionInternal`, checked natively), so that form is recorded without schema too. `DECLARE EXTERNAL EXTENSION` may leave out `SCHEMA` for such an extension only. A call or type of the extension resolves in `pg_catalog`, unqualified or qualified.

Procedural languages the server may not load (ADR 0073 Decision 15.4): the five entries take their control-file fields from `pg_available_extension_versions` and their members from the shipped `<name>--<defaultVersion>.sql`, under the generation rules: `plperl` and `plperlu` have `<name>_call_handler()` and `<name>_validator(oid)`, `plpython3u` has `plpython3_call_handler()` and `plpython3_validator(oid)`, and `pltcl` and `pltclu` have `<name>_call_handler()`, all returning `language_handler`; `plperl`, `plperlu` and `plpython3u` also list their `<name>_inline_handler(internal)` returning `void` (Decision 15.5). Native checks are skipped per extension, with `extension <name> is not available on this server` or `the library of extension <name> cannot be loaded on this server`; `UNCUTSQL_POSTGRES_URL` pointing to a server with the languages runs them all.

Migration phases (ADR 0026 Decision 5; `extensionOperations` in `migration/lower.ts`):

- 2b, right after `CREATE SCHEMA`: `CREATE EXTENSION` and `ALTER EXTENSION … UPDATE TO` in one
  list, ordered by requirements, then name (`orderExtensions`).
- 12b, after every other drop and before `DROP SCHEMA`: `DROP EXTENSION`, in the reverse order. No
  data decision, since no catalog extension has configuration tables.
- No per-object dependency is tracked. A wrong order fails at the server and rolls back.
- `UpdateExtension` has no down migration (`planDownMigration` in core). `MoveExtension` is
  `SetExtensionSchema` (PGO-11-4, below). External extensions produce no procedures. A managed extension
  that becomes external is a removal in core's diff, so it is dropped.
- Tests: `tests/extension-migrations.test.ts`. No catalog entry requires another, so the
  requirement order is tested with a replaced catalog lookup.

- Every entry lists, besides types, functions, operator classes and index access methods, the kinds of ADR 0073 Decision 15.1, as empty arrays when it has none: `operators` (`left` is `null` for a prefix operator), `operatorFamilies`, `casts` (`BuiltinCast` shape), `languages`, `foreignDataWrappers` (`handler` and `validator` as `regproc` writes them) and `textSearch` (configuration, dictionary, parser, template). `accessMethods` stays the index methods: the native check asserts that no catalog extension provides a table access method. The unlisted-extension rule (Decision 15.2 (b)) is applied per kind by the kind tasks, not by the catalog. The procedural language entries list the language their script creates (`trusted` from `CREATE TRUSTED LANGUAGE`).
- Types exclude the array types (`arrays` records them). They include index storage types
  (`gtrgm`, `ghstore`, `gbtreekey*`) and the row types of the `pg_stat_statements` views. Views
  are not listed.
- Functions include aggregates (`aggregate`) and those with an `internal` argument or result
  (ADR 0073 Decision 15.5); only type input/output functions are left out.
- No catalog extension has configuration tables (`pg_extension.extconfig` is NULL), which
  ADR 0026 Decision 5 relies on. The native suite checks it.
- **`vector` is a hypothesis**, written from pgvector's documentation and the corpus: types and
  dimension bounds (16,000 for `vector` and `halfvec`, 1,000,000,000 for `sparsevec`), documented
  functions, operators (`<->`, `<#>`, `<=>`, `<+>`, `<~>`, `<%>`, comparison, arithmetic, `||`), casts, operator families (named as their classes) (no support functions), `hnsw`, `ivfflat`, operator classes and
  `trusted = false`. Its `comment` is that of pgvector's control file.

Generation: on PostgreSQL 18.7, run `CREATE EXTENSION <name>` in a fresh database, then these
queries with `$1 = <name>`. `<member of C>` stands for
`EXISTS (SELECT FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid WHERE d.refclassid = 'pg_extension'::regclass AND d.classid = 'C'::regclass AND d.objid = x.oid AND d.deptype = 'e' AND e.extname = $1)`.

```sql
-- default comment, requires, trusted (default version) and configuration tables
SELECT a.comment, v.requires::text[], v.trusted, e.extconfig FROM pg_extension e
JOIN pg_available_extensions a ON a.name = e.extname
JOIN pg_available_extension_versions v ON v.name = a.name AND v.version = a.default_version
WHERE e.extname = $1;
-- types; `modified` is false for every contrib type
SELECT typname, typarray <> 0 AS arrays, typmodin::oid <> 0 AS modified FROM pg_type x
WHERE <member of pg_type> AND NOT EXISTS (SELECT FROM pg_type b WHERE b.typarray = x.oid);
-- functions
SELECT proname, ARRAY(SELECT format_type(t, NULL) FROM unnest(proargtypes)
    WITH ORDINALITY AS u(t, i) ORDER BY i) AS arguments,
  pg_get_function_result(oid), provolatile, pronargdefaults, provariadic <> 0, prokind
FROM pg_proc x WHERE <member of pg_proc>
  AND NOT EXISTS (SELECT FROM pg_type t WHERE x.oid IN
    (t.typinput, t.typoutput, t.typreceive, t.typsend, t.typmodin, t.typmodout));
-- operator classes
SELECT am.amname, x.opcname, format_type(x.opcintype, NULL), x.opcdefault FROM pg_opclass x
JOIN pg_am am ON am.oid = x.opcmethod WHERE <member of pg_opclass>;
-- index access methods (the native check also asserts amtype = i)
SELECT amname, amtype FROM pg_am x WHERE <member of pg_am>;
-- operators
SELECT oprname, CASE WHEN oprleft = 0 THEN NULL ELSE format_type(oprleft, NULL) END,
  format_type(oprright, NULL), format_type(oprresult, NULL)
FROM pg_operator x WHERE <member of pg_operator>;
-- operator families
SELECT am.amname, x.opfname FROM pg_opfamily x JOIN pg_am am ON am.oid = x.opfmethod
WHERE <member of pg_opfamily>;
-- casts
SELECT format_type(castsource, NULL), format_type(casttarget, NULL), castcontext, castmethod
FROM pg_cast x WHERE <member of pg_cast>;
-- languages
SELECT lanname, lanpltrusted FROM pg_language x WHERE <member of pg_language>;
-- foreign data wrappers
SELECT fdwname, NULLIF(fdwhandler::regproc::text, -), NULLIF(fdwvalidator::regproc::text, -)
FROM pg_foreign_data_wrapper x WHERE <member of pg_foreign_data_wrapper>;
-- text search objects: the same with pg_ts_config (cfgname), pg_ts_dict (dictname),
-- pg_ts_parser (prsname) and pg_ts_template (tmplname)
-- initial access lists (`initialAccess`, ADR 0074 Decision 5.4): members whose pg_init_privs list
-- differs from their kind's default; the same with pg_class ('r', or 's' for a sequence), pg_type
-- ('T'), pg_language ('l') and pg_foreign_data_wrapper ('F')
SELECT x.proname, x.proargtypes, a.grantee, a.privilege_type, a.is_grantable
FROM pg_proc x
JOIN pg_init_privs p ON p.classoid = 'pg_proc'::regclass AND p.objoid = x.oid AND p.objsubid = 0
CROSS JOIN LATERAL aclexplode(p.initprivs) a
WHERE <member of pg_proc> AND NOT (p.initprivs @> acldefault('f', x.proowner)
  AND acldefault('f', x.proowner) @> p.initprivs);
-- relations (`relations`), with their column names except for sequences
SELECT relname, relkind, ARRAY(SELECT attname FROM pg_attribute WHERE attrelid = x.oid
    AND attnum > 0 AND NOT attisdropped ORDER BY attnum)
FROM pg_class x WHERE <member of pg_class> AND relkind IN ('r', 'p', 'f', 'v', 'm', 'S');
```

`initialAccess` and `relations` are used for privileges only (`extensionInitialAccess`,
`extensionRelation`). An initial list writes the owner as an empty grantee. On 18.7 `dblink`,
`pg_stat_statements` and `pgstattuple` have initial lists, and `pg_stat_statements` alone has
relations. The native check asserts that no member has a column initial list. The procedural
languages have none (their scripts hold no `GRANT` or `REVOKE`), and `vector` none either.

Control-file fields, without installing the extension (no library needed; ADR 0073 Decision 15.4):

```sql
-- control-file fields, without installing the extension
SELECT a.comment, a.default_version, v.relocatable, v.schema, v.requires::text[], v.trusted
FROM pg_available_extensions a
JOIN pg_available_extension_versions v ON v.name = a.name AND v.version = a.default_version
WHERE a.name = $1;
```

`tests/native.test.ts` runs the same queries and compares each entry. A contrib extension missing
from `pg_available_extensions` fails the run, as a packaging regression. The `vector` check is
skipped with "extension vector is not available on this server" unless
`UNCUTSQL_POSTGRES_URL` points to a server with pgvector. It then requires equal types, methods,
operator classes, requirements and trust, checks the dimension bounds and that every listed
function exists, and reports unlisted functions as diagnostics.

### Extension types

ADR 0026 Decision 3 (types) and Decision 4, from PGA-05-5:

- Codec (`codecs/type-name.ts`): a catalog type name, unqualified or after `schema.` (any
  identifier, quoted included), gives an `ExtensionTypeName` `{ name, schema?, modifiers?,
  dimensions? }`, with `schema` as written. The catalog's modifier rule is a committed parse error
  ("citext without type modifiers", "vector with one positive integer modifier"). Encoding writes
  the name in lower case after its qualifier. Every other qualified or quoted name keeps its
  rejection. Since the codec is shared, extension types are accepted in columns, casts, typed
  literals, function arguments and results, external declarations and `AS` of a sequence (the
  sequence model refuses them).
- Model (`model/data-type.ts`): `ExtensionDataType` has `schema`, the qualifier or `public`.
  `toDataType` checks the dimension bounds with pgvector's messages ("dimensions for type vector
  cannot exceed 16000"). `fromDataType` drops the `public` qualifier, as `format_type` does under
  the migrations' `search_path`. A function type keeps `schema` and drops modifiers.
- Resolution (`model/extensions/types.ts`): `toDatabaseSchema` runs `resolveExtensionTypes` on
  each statement before reading it. Every `type` field of the ASTs is a type name. A failure is
  `UndeclaredType`, on the statement's object, with the column for table columns and their
  constraints. The extension must be declared by an earlier statement (otherwise "… which is
  declared later"). An unqualified type needs its extension in `public`, and a qualifier must be
  the extension's schema. The pass also drops the `public` qualifier from every type name in the
  AST, so casts in expressions such as `'x'::public.citext` and `'x'::citext` give one model.
- Migrations (`migration/casts.ts`): the cast table has no extension casts. `castable` accepts
  only the same schema and name (a modifier change), and `lossless` is false when the modifier
  changes. Every other change involving an extension type is `UnsupportedTypeChange` with its own
  message. `tests/extension-types.test.ts` checks `castable`, `lossless` and the
  `ALTER COLUMN TYPE` text directly.
- Semantics (`semantic/column-type.ts`): extension types and their arrays are `opaque`, with
  `postgresql.type.opaque` naming the qualified type (`public.citext`). The contract is unchanged.
- Not yet: driver introspection maps built-in `format_type` names only.
- Tests: `tests/type-name.test.ts` (codec, modifiers, `fromDataType`) and
  `tests/extension-types.test.ts` (positions, resolution, written form, canonical form, cast
  rules, semantics). Native fixtures: `valid-external/extension-types.sql` (public `citext`,
  `hstore`, `citext[]`, casts and a function) and `extension-types-external.sql` (external
  `citext` in `extensions`, with a setup). The native `pg_proc` check leaves out extension
  members. `public.vector(20)` is tested without a server.

### Extension functions

ADR 0026 Decision 3 (functions), from PGA-05-6:

- Resolution (`model/function-calls.ts`, `model/extensions/functions.ts`): a call's candidates are
  the declared or external functions of its schema and the catalog overloads of the extensions
  declared earlier in that schema, filtered by arity (`defaults`, and `variadic` without an upper
  bound). Volatility, `SETOF`/`TABLE` results and `trigger` results drive the position checks of
  ADR 0023 Decision 5. A resolved call is qualified in the model, so `uuid_generate_v4()` and
  `public.uuid_generate_v4()` are one value.
- An unqualified built-in name never reaches an extension, and extensions do not count for
  `AmbiguousFunctionCall`. `public.gen_random_uuid()` written qualified is pgcrypto's function.
- An unresolved call that names a catalog function ends its `UndeclaredFunction` message with the
  extension to declare, "declared later", or the schema to write.
- `functionDependents` has no entry for extension functions: they are not model functions.
- Usable defaults (`semantic/columns.ts`): `nonNullExtensionDefaultFunctions` is a closed list of
  zero-argument functions that never return NULL. `usableExtensionCalls(model)` gives the
  qualified calls that a declared extension makes usable, leaving out names the model also
  declares as functions. ADR 0026 Decision 4 names `uuid_generate_v4()`; the rest of the list
  follows ADR 0005's closed-list rule.
- Tests: `tests/extension-functions.test.ts`. Native fixtures:
  `valid-external/extension-functions.sql` (the `feedbin` form, `uuid-ossp` and `pgcrypto`) and
  `extension-functions-external.sql` (external `uuid-ossp` in `extensions`, with a setup).

### Extension index methods and operator classes

ADR 0026 Decision 3 (index access methods, operator classes), from PGA-05-7:

- Codec (`codecs/create-index.ts`): accepts any identifier after `USING`, kept as written (PGC-02-5);
  whether the method exists is for replay ("Access methods" below), so `CreateIndex.method` is a `string`. A class name parses as any optionally qualified identifier and is
  kept as written (PGC-04-5); whether it exists is for replay ("Index checks" under "Operator classes and families").
- Resolution (`model/extensions/indexes.ts`): an unqualified or `pg_catalog` built-in class of the
  method wins. Otherwise the catalog class of (method, name) needs its extension declared earlier,
  in the written schema (`public` when unqualified); then a declared class; then, under the
  unlisted-extension rule, a name recorded as written. `UndeclaredIndexMethod` suppresses the class
  checks of that index. A built-in class of another method stays `UnsupportedIndexMethodOption`.
- Model term: `opclass`, plus `opclassSchema` for a class outside `public` and `pg_catalog`.
  `canonicalTerm` keeps both.
- Defaults (`model/operator-classes.ts`): `extensionColumnDefault` applies when the method has no
  built-in default for the column type; `character varying` and `citext` fall back to the `text`
  class. A column term relying on it without the extension is `UndeclaredOperatorClass`. A written
  default is dropped, except on an expression term when listed in `ambiguousExtensionDefaults`. The
  native suite checks both rules for `btree`, `gin`, `gist` and `hash` with `btree_gin`,
  `btree_gist`, `citext` and `hstore`.
- `methodViolations` does not check the capabilities of `hnsw` and `ivfflat`: no server with
  pgvector has verified them.
- Tests: `tests/extension-indexes.test.ts`. Native fixtures:
  `valid-external/extension-indexes.sql` and `extension-indexes-external.sql` (with a setup).

## Language service

`languageService` (from `@uncutsql/postgresql` and `@uncutsql/postgresql/language-service`)
implements the `@uncutsql/core` contract of
[ADR 0006, Decision 3](../../docs/adr/0006-language-service-dialect-selection.md). Select it in
`uncutsql.config.json` with `"dialect": "@uncutsql/postgresql"`. `languageService.analyze(source)`
is synchronous and total:

- a parse failure gives one diagnostic, one character wide, at the failure offset;
- `ast` holds the statements already decoded alongside the source map and is absent on parse
  failure. The [conformance test](tests/conformance.test.ts) checks parity with `dialect.parse`;
- the Outline lists `CREATE SCHEMA` (namespace), `CREATE TABLE` (table, one column per column
  definition), `CREATE INDEX` (index), `CREATE FUNCTION` (function, without children) and `CREATE [MATERIALIZED] VIEW` (view, one column per name
  in its column list) flat in document order. `detail` is the written schema of a table or view, or of an
  index's target;
- external declarations: `DECLARE EXTERNAL TABLE` declares table and column keys as
  `CREATE TABLE` does, with its key lists as rename occurrences, and is outlined as a table with
  its columns. `DECLARE EXTERNAL FUNCTION` declares the function key and is outlined as a
  function. Core has no symbol kind for externals, so `detail` is `external table` or
  `external function`, followed by `in <schema>` when written;
- view `FROM` items: each table name, at any depth, is a reference with the table key (written
  schema or `public`), also for managed tables, because one document cannot tell them apart. An
  unqualified name that a `WITH` of the view uses as a CTE reference gives none anywhere in that
  view. The names stay in `unresolvedNames`, so rename still refuses a table that a view reads;
- function calls: each `CREATE FUNCTION` declares the key `["pg_proc", namespace, name]`
  (overloads share it; no `nameKey`, so it is not renamable), and each call whose name is declared
  in the document is a reference with that key, `selection` on the name. `pg_proc` cannot be a
  schema name, so the key never equals a table key. Built-in calls have no declaration and no
  reference. `FunctionName` nodes are skipped by `unresolvedNames`;
- extensions ([ADR 0026](../../docs/adr/0026-postgresql-extensions.md) Decision 8): `CREATE
  EXTENSION` and `DECLARE EXTERNAL EXTENSION` declare `["pg_extension", name]` without `nameKey`
  (not renamable) or completion `kind`, and are outlined as `extension`; `detail` is the written
  `SCHEMA` of a managed one and `external extension` for an external one. References to the key:
  - catalog type names in any `TypeName` node (its name is re-read from the source, the node has
    no children);
  - calls to catalog function names that no function of the document declares, except unqualified
    built-in names and `pg_catalog` calls. Among several providers, one the document declares wins;
  - a catalog access method after `USING`, and written catalog operator classes
    (`writtenClassExtension`; they leave `unresolvedNames`). A default class that is not written
    has no reference.

  A reference is emitted whether or not the extension is declared, and does not check the schema
  or arity: one document cannot tell. `analyze` adds no diagnostic for an extension that the
  document never declares, since a diagnostic suspends project checks. An unresolved use has no definition (VS Code warns
  "Unresolved reference"), and `toDatabaseSchema` reports its `Undeclared…` diagnostic. Limit: a
  user function that shares a catalog name and is declared in another document is read as the
  extension's. Tests: `tests/extension-language-service.test.ts`;

- triggers ([ADR 0027](../../docs/adr/0027-postgresql-triggers.md) Decision 6):
  - `CREATE TRIGGER` declares `["pg_trigger", schema, relation, name]` with kind `trigger`,
    `nameKey` and `scope` the relation key, so it is renamable and only the declaration changes.
    Columns share that scope, so a rename to a name that a trigger or column of the relation has
    is refused, although PostgreSQL would allow a trigger named like a column;
  - it is outlined as a top-level `trigger` with `detail` `on schema.relation`, in document order,
    so after the relations in canonical files;
  - references: the `ON` relation (table key, `selection` on the name), the `UPDATE OF` columns and
    `OLD.c`/`NEW.c` (column keys; the qualifier is nothing), and the executed function and `WHEN`
    calls, resolved as other calls. A view target or view column has no declaration to go to;
  - `unresolvedNames`, context `trigger`: other column references in `WHEN` (every part) and bare
    or quoted word arguments, which may name columns (`tsvector_update_trigger`). String arguments
    and transition table names are not reported;
  - completion mode skips the whole statement, and no completion context expects a trigger.
    Tests: `tests/language-service-triggers.test.ts`;
- enum types ([ADR 0028](../../docs/adr/0028-postgresql-enums.md) Decision 3):
  - `CREATE TYPE` and `DECLARE EXTERNAL TYPE` declare `["pg_type", schema, name]` with kind
    `type`, `nameKey` and `scope` the namespace key, which tables share, so a rename to the name of
    a type or table of the schema is refused;
  - each is outlined as a top-level `type` without children, in document order (before the
    relations in canonical files), with `detail` `enum`, or `external enum in <schema>`;
  - references, `selection` on the name: every user type name in a `TypeName` node (column,
    external column, cast and array cast, argument and result types) and the `ALTER TYPE` target,
    when the document declares the type, in any order (`toDatabaseSchema` checks the order);
  - otherwise the name is in `unresolvedNames`, context `type`, so rename refuses it. Limit: this
    includes a type declared in another document, which therefore has no definition there and
    cannot be renamed;
  - labels are neither declarations nor references. Completion mode drops type names, and core
    never offers a `type` declaration as a candidate. Tests: `tests/language-service-types.test.ts`;
- comments ([ADR 0029](../../docs/adr/0029-postgresql-comments.md) Decision 1). `COMMENT ON`
  declares and outlines nothing:
  - references: the relation of `TABLE`, `VIEW`, `MATERIALIZED VIEW`, `COLUMN`, `CONSTRAINT … ON`
    and `TRIGGER … ON` (table key, `selection` on the name; views have no declaration), the
    `COLUMN` column, the `TRIGGER` name, the `EXTENSION`, and a `TYPE` target, signature type or
    `FUNCTION` name (every overload) that the document declares;
  - `occurrences`: the column of a view or materialized view that the document creates. A column of
    any other relation is read as a table column, since another document may declare the table;
  - `unresolvedNames`, context `comment`: a `TYPE` target, signature type or `FUNCTION` name that
    the document does not declare, including extension and built-in functions;
  - not reported: index, constraint, sequence and schema names;
  - functions (no `nameKey`) and view columns (no declaration) cannot be renamed, although their
    comment targets are among the key's rename sites;
  - completion mode skips the statement. Tests: `tests/language-service-comments.test.ts`;
- the Outline does not list `ALTER TABLE`; the `REFERENCES` target and columns of an out-of-line
  foreign key are references like inline ones, and its other names are rename sites (below);
- foreign-key navigation: each table declares the key `[namespace, table]` and each column
  `[namespace, table, column]`, with `public` for unqualified names. Each `REFERENCES` target and
  each referenced column is a reference. Names are semantic, so `REFERENCES App.Accounts (ID)`
  reaches `app.accounts (id)`, while `"Accounts"` reaches only a table declared as `"Accounts"`.
  View names, index targets and query columns are not references. Diagnostics are described under
  [Language service inside a script](#language-service-inside-a-script-adr-0036-decision-6).
- rename sites ([ADR 0018](../../docs/adr/0018-language-service-rename.md), Decisions 2, 3, 6):
  - `occurrences` (never `references`, so hover, Find references and ED-03 are unchanged) hold each
    `PRIMARY KEY`, `UNIQUE` and local `FOREIGN KEY` column (keyed in the declaring table), the
    `CREATE INDEX` target (table key, written schema or `public`) and each unparenthesized bare
    index column (keyed in the target table). `ALTER TABLE` adds its target (table key) and the
    local columns of an added constraint or the `ALTER COLUMN` column (keyed in the altered
    table). Parenthesized, function and expression terms are not sites. The array is omitted when
    empty.
  - Sites are found by source node, not sibling order: `ConstraintColumns` wraps the local column
    list of table constraints only (not view column lists), and `IndexColumn` wraps the
    `Identifier` of a bare index column inside the term's `ColumnReference` node. Both are node
    additions; the AST and encoding are unchanged.
  - Table references and occurrences keep the whole `QualifiedName` span and set `selection` to its
    last `Identifier`; column sites set none. Declarations set `nameKey` (the semantic name) and
    `scope` (`keyOf(namespace)` for a table, the table key for a column).
- unresolved names and name validation (ED-05-2e, Decisions 4, 5):
  - `unresolvedNames` (omitted when empty, sorted by position) holds one entry per `Identifier`
    node, with `nameKey` the semantic name (bare folded, quoted verbatim). Contexts: `view`
    (everything after the view name), `check`, `default` and `generated` (column and table
    constraints, including those added by `ALTER TABLE`, and `ALTER COLUMN … SET DEFAULT`), `index`
    (expression terms, parenthesized terms, `WHERE`). The constraint
    context comes from the AST `_tag`, matched to its `ColumnConstraint`/`TableConstraint` node
    in order; a named constraint's label is the first direct identifier and is skipped. String
    literals, function names (`FunctionName` is not entered) and type names (`TypeName` is not entered) are not
    reported there. The `trigger`, `type` and `comment` contexts are described under triggers, enum
    types and comments (above). `CREATE TABLE AS` contexts are those of its query.
  - Node addition: `ColumnReference` now has its one to three `Identifier` nodes as children
    (it had none). The AST and encoding are unchanged.
  - `name(input)`: trimmed input that is exactly one `ColId` token keeps its text, with the
    semantic name as `nameKey` (`Users` → `users`, `"Users"` → `Users`). Anything else (reserved
    word, spaces, `a -- x`) is double-quoted with `"` doubled and `nameKey` is the raw input.
    `undefined` when empty, containing U+0000, or when `nameKey` exceeds 63 UTF-8 bytes.

- completion ([ADR 0025](../../docs/adr/0025-language-service-completion.md)):
  - every declaration has `kind` and `text` (bare only when `identifierToken` reads it back as
    itself, otherwise double-quoted); tables also have `qualifiedText`.
  - `complete` probes the statement before the cursor (boundaries: `;` or the document start, 4 at
    most within 64 KiB) with `uncutsql_completion` and a tail, and accepts the probe when a
    reference or occurrence names the placeholder. `qualify` is set for a table site written
    without a qualifier.
  - The probe runs `analyze` in completion mode, which drops the references of view `FROM` items
    and of sequence owners (`OWNED BY`): they are not sites. A new reference source that is not a site must be
    dropped there too.
  - A parse failure before the placeholder moves to the next boundary, except that ` SET DEFAULT 0;`
    is still tried: `ALTER TABLE t ALTER column` without `SET DEFAULT` is refused at `ALTER`,
    before the column.

## Language service inside a script (ADR 0036 Decision 6)

- `src/script-diagnostics.ts` runs `toDatabaseSchema` on the document and shows the failed
  preconditions (by code), at the statement. It also shows the statement outcomes `NotModelledYet`,
  `OpaqueStatement` and `UnmatchedTransaction` (ADR 0053 Decision 3.3) at their statement; no
  PostgreSQL statement emits them yet. Model limits (names too long, unsupported
  constructs) are not shown. An `Undeclared…` failure is hidden unless the document declares what
  is missing, which is read from the message: every `schema.name` in it must be declared, or it
  says "declared later" or "is provided by extension x,". Change messages and this file together.
- `src/script-lifetimes.ts` holds the lifetimes of tables, columns, triggers, types, functions and
  extensions. A refused `ALTER`, `DROP` or rename changes nothing. A reference names the lifetime
  running at its statement, else the next one (forward foreign keys, ADR 0024 Decision 3). A
  function ends when as many `DROP FUNCTION` name it as `CREATE` declared overloads.
- Ended lifetimes have a key suffix made from a hash of the source, and no completion `kind`.
  Constraints, indexes, views, sequences, schemas and enum labels have no declaration, so their
  renames only affect diagnostics.
- Surviving managed table and column declarations carry the final `toDatabaseSchema` identity as
  their `subject` ([ADR 0043, Decision 2](../../docs/adr/0043-mapper-types-in-the-editor.md#decision-2--declarations-carry-their-semantic-identity)).
  Subjects use the same normalized names as navigation keys. Local conversion failures suppress
  subjects. Missing dependencies that can resolve in another document allow subjects, including
  for columns added by `ALTER TABLE`.
- In a document that drops or renames, each view, index, sequence and index-backed constraint
  name adds a declaration with an empty selection, so that the editor's rename clash check refuses
  it. The check is not limited to the renamed lifetime.
- `complete` reparses the whole document when it contains the word `ALTER` or `DROP`. `DROP` and
  rename names are not completion sites.
- Temporary tables are tracked only so that `DROP TABLE` of one leaves the table it shadows.

Limits: the extension also offers the declarations of the current document's last analysis, so a
table or column declared after the site can still be listed. Data statements have no rename sites.

Tests are in `tests/language-service-script.test.ts`, `tests/language-service.test.ts` and
`tests/conformance.test.ts`.

## Type-change guards

The `typeChange` hook classifies numeric, text, boolean, JSON, enum and temporal pairs, including
same-rank arrays. It shares lowering's cast support and generated-dependency checks.
Numeric modifier proofs use the admitted decimal grid and its rounded endpoints.
Float comparisons with integers or `numeric` decode `float8send` into an exact decimal and
check the sign of zero where the target cannot preserve it. Float-to-numeric typmods apply
to the native intermediate `numeric` produced by the cast. [ADR 0042](../../docs/adr/0042-type-change-guards.md)

Lowering reports `UnresolvedTypeChange` when resolved decisions lack a required loss or failure
answer. It attaches answers to the source column and emits guards immediately before the retype
under an ACCESS EXCLUSIVE lock. The scratch table reports the failure count first and the loss
count second. Array failure checks use element bounds with `ALL`, input validation, or
the binary array payload for the disjoint double-to-real ranges. Loss checks unnest arrays in
a CTE and count a row once if any convertible element loses information. Both checks run
against the old type. The fallback `USING CASE` preserves NULLs and casts convertible values,
keeping the native array shape. STORED columns use assignment and require a guard for possible
conversion failures. VIRTUAL destinations recompute.

Text loss checks compare the source and converted spellings under `COLLATE "C"`. STORED
text assignment checks length after stripping trailing ASCII spaces. JSONB input validation
gates the JSON round-trip comparison. Enum classification uses before labels after accepted
renames and the target schema's labels. Lowering reads the same source domain from its renamed
model. Enum array convertibility uses native array input to check every label inside
`USING CASE`, where PostgreSQL prohibits subqueries and `unnest`.

Date-to-timestamp guards admit infinities and the finite timestamp date range. Session-dependent
casts admit only the infinities that survive independently of the session. Timestamp-to-time
requires finite input and always loses the date. Timetz-to-time always loses the offset.
Timestamp-to-date checks the finite clock against midnight. Time-to-interval compares exact
microsecond epochs, including 24:00. Precision narrowing compares values at the target precision:
`timestamp(6)` to `timestamp(0)` is `may_lose`, so a generated change asks about the loss and can
guard it (pinned by the classification test of `tests/migration.test.ts`).
Interval loss compares all three binary components. Interval narrowing admits infinities and
checks the signed microsecond component against the rounding headroom before casting. Array
failure checks use native scalar bounds with `ALL` or inspect the binary array payload.

Temporal fallback validation checks positive-year ISO calendar dates, clocks and timestamps
with explicit offsets for zoned types. Interval input uses ISO duration fields with exact
component bounds and target precision. Fallback CHECK comparisons use native type ordering
when the operands fit the supported input forms.

**Cast table (PGE-05-3).** `migration/casts.ts` has no list: `casts()` is the generated catalog's
implicit and assignment casts between the types the model names (`modelTypeName` maps `pg_type`
names, `bpchar` to `character`), and a native test equals it to `pg_cast`. `castable` reads it for
every type. A retype involving a type outside the closed list (`outsideClosedList`: `inet`, `oid`,
`bit`, …) is written, as `ALTER COLUMN … TYPE … USING col::type`, only when `keepsEveryValue`: the
same base (only modifiers change), or one of the implicit casts to a type without modifiers that
keep every value, a closed list of exactly `cidr`→`inet`, `macaddr`→`macaddr8` and
`bit`→`bit varying` (`valuePreserving`). Every other implicit cast (`integer`→`oid`, `text`→`name`,
`macaddr8`→`macaddr`, …) and every assignment cast may alter or reject values, so any other castable
pair is `UnsupportedTypeChange` because no guard checks it. Automatic I/O conversion to
text for these types is not written either. Fixtures: `types-retype` (applied up and down
natively), `unsupported/types-retype-refused`. A declared assignment or implicit cast between the
two types is also castable (`declaredAssignment`), and the conversion is `may_fail`-and-`may_lose`
(`both`) with no predicate, so the fit check asks (see "Casts", Retypes).

`tests/migration.test.ts` and `tests/enum-migrations.test.ts` cover classification and fallback
validation.
`tests/native/migrations.ts` checks loss and failure counts, rollback, fallback results
and static replay, including numeric boundaries, STORED text narrowing, JSONB normalization
retypes after enum label renames, temporal infinities and interval rounding bounds.

The pgvector dimension guards use `vector_dims` for `vector` and `halfvec`. For a non-NULL
`sparsevec` value `v`, `get_byte` decodes the signed big-endian dimension from zero-based bytes
24–27 of `array_send(ARRAY[v])`. The same predicate works in the scalar fallback's `USING CASE`
and the same-rank array guard, which checks non-NULL elements through `unnest`. Array fallbacks
are refused because PostgreSQL forbids subqueries in `ALTER TYPE USING`. Scalar fallbacks use
dense `[e1,…,ek]` or sparse `{i:e,…}/d` strings with exact binary32 elements, or binary16 for
`halfvec`.

Static replay matches the target for pgvector guards and scalar fallbacks. On PostgreSQL 18.7,
`tests/native/migrations.ts` confirmed that `substr(array_send(ARRAY[v]), 25)` equals `int4send(v)`.
The pgvector migration tests skipped with `extension vector is not available on this server`.

## Migration script format

`encodeMigration` writes a script that `@uncutsql/postgresql-driver` executes and that a second
driver would read. It is `-- WARNING:` lines (when the plan has warnings), then exactly `BEGIN;`
and exactly `COMMIT;`, with `;`-terminated statements between them. An empty plan encodes to
`BEGIN;`, `COMMIT;`, with no comment.

**Row boundary.** A plan that creates tables has `rowsAt`: the first operation after the table
creations and before their foreign keys. `encodeMigration(plan, rows)` writes the given statements
there, without reading them; the PostgreSQL driver's `compact` loads a baseline's rows this way.

Only [concurrent index steps](#concurrent-index-steps) follow `COMMIT;`, one `;`-terminated
statement per line: `DROP INDEX CONCURRENTLY schema.name`, `CREATE [UNIQUE] INDEX CONCURRENTLY name
ON …` (never `IF NOT EXISTS`) and `COMMENT ON INDEX`. The line before `BEGIN;` is then
`-- Statements after COMMIT run one at a time outside the transaction: a failed apply resumes at the
failed one.`; the transaction may be empty. A plan that only changes the opt-in is
`-- Only the CONCURRENTLY opt-in of an index changes: no statement to run.`, `BEGIN;`, `COMMIT;`.
`@uncutsql/postgresql-driver` refuses scripts with steps until PGA-10-4 and PGA-10-5.

The driver accepts these body statements, matched on their leading keywords:

- `CREATE SCHEMA`, `CREATE SEQUENCE`, `CREATE TABLE`, `CREATE VIEW`,
  `CREATE MATERIALIZED VIEW`, `CREATE [UNIQUE] INDEX`, `CREATE FUNCTION`,
  `CREATE OR REPLACE FUNCTION`;
- `DROP SCHEMA`, `DROP SEQUENCE`, `DROP TABLE`, `DROP VIEW`, `DROP MATERIALIZED VIEW`,
  `DROP INDEX`, `DROP FUNCTION`;
- `ALTER TABLE`, `ALTER SEQUENCE` and `LOCK TABLE`;
- `ALTER MATERIALIZED VIEW` (every form, `ALL IN TABLESPACE` included) and `REFRESH MATERIALIZED
  VIEW [CONCURRENTLY]`, in the transaction: PostgreSQL 18.7 runs `CONCURRENTLY` in a transaction
  block (ADR 0061 Decision 5.5, PGO-05-6). Contract change: an older driver refuses scripts that
  contain them, so dialect and driver versions move together;
- `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER`, `ALTER TRIGGER` and `DROP TRIGGER`;
- `CREATE [OR REPLACE] AGGREGATE`, `CREATE [OR REPLACE] RULE`, `CREATE POLICY`, `CREATE EVENT TRIGGER`,
  `CREATE [GLOBAL | LOCAL] TEMP|TEMPORARY SEQUENCE`, and `ALTER` and `DROP` of `AGGREGATE`, `RULE`,
  `POLICY` and `EVENT TRIGGER` (PGO-13-3; a temporary object is dropped by the migration that makes it);
- `CREATE TYPE`, `ALTER TYPE` and `DROP TYPE`;
- `COMMENT ON` followed by `COLUMN`, `CONSTRAINT`, `EXTENSION`, `FUNCTION`, `INDEX`,
  `MATERIALIZED VIEW`, `SCHEMA`, `SEQUENCE`, `TABLE`, `TRIGGER`, `TYPE` or `VIEW`.

Lowering writes `COMMENT ON kind target IS '…'` or `… IS NULL`, never `IS ''`, with the target
forms of canonical output. The text is a standard string, so it may span lines. The driver
refuses every other `COMMENT ON` kind, `DATABASE` and `ROLE` included.

Lowering writes `CREATE TYPE s.n AS ENUM (…)`, `DROP TYPE s.n`, `ALTER TYPE s.n RENAME TO m`,
`ALTER TYPE s.n RENAME VALUE 'a' TO 'b'` and `ALTER TYPE s.n ADD VALUE 'x' [BEFORE 'y']`, never
with `IF EXISTS`, `IF NOT EXISTS` or `CASCADE`. The driver accepts `ALTER TYPE` as a whole, as
`ALTER TABLE`; the owner of an enum is modelled (`DatabaseEnum.options`).

Lowering writes `CREATE [CONSTRAINT] TRIGGER` in the canonical form of `fromDatabaseSchema` and
`DROP TRIGGER name ON schema.relation`, never with `OR REPLACE`, `IF EXISTS` or `CASCADE`. The
driver accepts `ALTER TRIGGER` and, as a migration, `CREATE OR REPLACE TRIGGER` (PGO-13-3).

Lowering also writes `CREATE EXTENSION name SCHEMA s [VERSION 'v']`, `ALTER EXTENSION name UPDATE
TO 'v'` and `DROP EXTENSION name`, never with `IF NOT EXISTS` or `CASCADE`. The driver accepts
these three forms.

Lowering writes `CREATE [OR REPLACE] FUNCTION s.f(args) RETURNS … LANGUAGE …` with every
attribute and `AS $tag$body$tag$` (the tag of `dollarTagFor`), `DROP FUNCTION s.f(types), …
RESTRICT`, and `ALTER TABLE … ALTER COLUMN c SET EXPRESSION AS (NULL::type)` to release a stored
generated column. The driver runs each migration with `SET LOCAL check_function_bodies = off`,
so function bodies are checked at their first call, not at apply. Statement splitting is
unchanged: a dollar-quoted body is one token whatever it contains (`;`, an inner `$$` inside
`$function$`, a tag that differs only in case).

Lowering writes `CREATE SEQUENCE s.x AS type …` without `OWNED BY`, `DROP SEQUENCE a, b, …
RESTRICT`, and `ALTER SEQUENCE` with exactly one of `RENAME TO`, `OWNED BY t.c | NONE` or the
changed parameters (`AS`, `INCREMENT BY`, `[NO] MINVALUE`, `[NO] MAXVALUE`, `START WITH`,
`CACHE`, `[NO] CYCLE`, in that order), or `SET LOGGED | UNLOGGED` (`SetPersistence`, never an option of
`SetOptions`), never `RESTART`. `nextval` defaults are written
`nextval('name'::regclass)`, schema-qualified outside `public`.

`CONCURRENTLY` is refused in the body, and no statement may name `__uncutsql_migrations` or another
`__uncutsql_` identifier, except in the drop-guard forms below.

Drop guards use three exact forms, all on `"__uncutsql_drop_guard"`:

- `LOCK TABLE schema.table IN ACCESS EXCLUSIVE MODE`, emitted only for a drop guard's table;
- `CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT
  NULL CHECK (violation = 0)) ON COMMIT DROP`, created before the first guard of a run of
  consecutive guards;
- `INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT …, 1 FROM … LIMIT 1`
  followed by `DROP TABLE pg_temp."__uncutsql_drop_guard"` after the last one.

A failing check reports its reason in the server's `DETAIL`. This format is a contract: a change
to it is a breaking change of this package and must be recorded in its README.

Breaking changes:

- PGA-11-4 (ADR 0031 Decision 6): `BinaryOperator` gains `~~`, `~~*`, `!~~` and `!~~*`, which
  were refused as "operator ~~ is not supported".
- PGA-10-3 (ADR 0030 Decision 3): the script format gains steps after `COMMIT`, which an older
  driver refuses. `MigrationPlan` gains `steps` and `optInChanged`, `DropIndex` gains
  `concurrently`, `MigrationWarning` gains `ConcurrentIndexFallback` and `UniquenessNotEnforced`,
  and `MigrationDiagnosticCode` loses `UnsupportedConcurrentIndex`.
- PGA-10-2 (ADR 0030 Decision 2): `MigrationDiagnosticCode` gains `UnsupportedConcurrentIndex`.
  Changed message: `CREATE INDEX CONCURRENTLY` parses instead of "CONCURRENTLY is not supported",
  and `lowerMigration` refuses it ("concurrent index builds are not supported yet").
- PGA-09-6-a (ADR 0029 Decision 3): the script format gains `COMMENT ON`, which a driver of this
  format must accept. `MigrationOperation` gains `CommentOn`, and `MigrationDiagnosticCode` loses
  `UnsupportedComment`: commented models lower. Changed message: `FunctionRecreated` ends
  "privileges and ownership set outside uncutsql are lost".
- PGA-09-4-b (ADR 0029 Decision 1): `ExtensionEntry` gains the required `comment`.
  `toDatabaseSchema` leaves out a comment equal to the default of `public` or of an extension, and
  `fromDatabaseSchema` does not write one.
- PGA-09-4-a (ADR 0029 Decision 1): `toDatabaseSchema` accepts `COMMENT ON` instead of reporting
  `UnsupportedComment`, with the new codes `DuplicateComment`, `ExternalObjectComment`,
  `ExtensionObjectComment`, `InvalidCommentTarget`, `UndeclaredCommentTarget` and
  `UndeclaredExtension`. `fromDatabaseSchema` and `canonicalDatabaseSchema` accept commented
  models; `physicalConstraints` returns constraint comments.
- PGA-09-3 (ADR 0029 Decision 1): `Statement` gains `CommentOn` and
  `PostgresqlStatementMembers` gains `COMMENT_ON`, so an exhaustive switch on statements must
  handle it. Changed message: `COMMENT ON` parses, and `toDatabaseSchema` refuses it as
  `UnsupportedComment` instead of the parser rejecting the statement.
- PGA-04-10 (ADR 0028 Decision 6): enum columns resolve to a `text` domain with `values` instead
  of `opaque`, without the `postgresql.type.opaque` warning, so code generation types them as
  literal unions unless a column override applies.
- PGA-04-7 (ADR 0028 Decision 4): `AlterColumnType` gains `using`, written as `USING …`.
  Changed message: `UnsupportedTypeChange` for a pair with an enum no longer says "not supported
  yet for enum types"; it names the conversions an enum allows.
- PGA-04-6-b (ADR 0028 Decision 4): `MigrationDiagnosticCode` gains `NewEnumValueUsed`, which
  refuses plans that lowered before and failed at apply.
- PGA-04-6-a (ADR 0028 Decision 4): the script format gains `CREATE TYPE`, `ALTER TYPE` and
  `DROP TYPE`, which older drivers refuse. `MigrationOperation` gains `CreateType`, `DropType`,
  `RenameType`, `RenameValue` and `AddValue`. `MigrationDiagnosticCode` drops `UnsupportedEnum`
  and gains `UnsupportedEnumValueRemoval` and `UnsupportedEnumValueOrder`.
  `canonicalDatabaseSchema` accepts enums and returns them.
- PGA-04-4-b (ADR 0028 Decision 3): `toDatabaseSchema` reports `UnknownEnumValue` for unknown
  labels in defaults, casts and comparisons, and refuses `enum_ops` on a non-enum column of a
  `btree` or `hash` index. Changed message: a built-in operator class name that an undeclared
  extension provides for the method is "does not exist for access method … without extension …"
  instead of "is provided by extension …".
- PGA-04-4-a (ADR 0028 Decision 3): `DataType` gains `EnumDataType`, so an exhaustive switch on
  data types must handle `kind: "enum"`. `toDatabaseSchema` models enums instead of reporting
  `UnsupportedEnum`, and `fromDatabaseSchema` writes them. An unknown user type, table row types
  included, is `UndeclaredType`.
- PGA-04-3 (ADR 0028 Decision 1): `Statement` gains `CreateEnumType`, `AlterTypeAddValue` and
  `DeclareExternalType`, `PostgresqlStatementMembers` gains `TYPE`, `ALTER_TYPE` and
  `DECLARE_TYPE`, and `TypeName` gains `UserTypeName` (`userDefined: true`; `isBuiltinTypeName` is
  false for it). Unknown, quoted and qualified type names parse and fail in `toDatabaseSchema`
  (`UnsupportedEnum`) instead of in the parser. Changed messages: "built-in type name (X is not
  supported)" is "built-in type name (type X is not supported yet)"; "user-defined types", "quoted
  type names", "schema-qualified names" and "row and user types" rejections are gone; the
  expected-statement lists add `TYPE`; `DROP TYPE` is rejected by name.
- PGA-07-6 (ADR 0027 Decision 4): scripts may contain `CREATE [CONSTRAINT] TRIGGER` and
  `DROP TRIGGER`, which older drivers refuse. `MigrationOperation` gains `CreateTrigger` and
  `DropTrigger`. `canonicalDatabaseSchema` returns `triggers` instead of refusing them. Changed
  message: `UnsupportedTrigger` states what is wrong with the JSON-restored trigger.
- PGA-07-4 (ADR 0027 Decisions 2 and 3): `CREATE TRIGGER` is modelled, so `UnsupportedTrigger` no
  longer comes from `toDatabaseSchema`; `fromDatabaseSchema` writes triggers. `FunctionDependentKind`
  gains `trigger`, `FunctionDependent` gains `trigger`, and `CallPosition` gains
  `trigger condition`. Changed messages: `canonicalDatabaseSchema` refuses triggers as "which
  PostgreSQL migrations do not support yet", and the lowering `UnsupportedTrigger` reads "trigger
  migrations are not supported yet".
- PGA-07-3 (ADR 0027 Decision 1): `Statement` gains `CreateTrigger` and
  `PostgresqlStatementMembers` gains `TRIGGER`. Changed messages: the expected-statement list adds
  `TRIGGER`; `DROP TRIGGER` and `ALTER TRIGGER` are rejected by name; `ALTER TABLE … ENABLE | DISABLE
  … TRIGGER` reads "is not supported yet"; a `CREATE TRIGGER` fails in `toDatabaseSchema`
  (`UnsupportedTrigger`) instead of in the parser.
- PGA-05-8 (ADR 0026 Decision 5): scripts may contain the three extension statements above.
  `MigrationOperation` gains `CreateExtension`, `UpdateExtension` and `DropExtension`.
  `MigrationDiagnosticCode` replaces `UnsupportedExtension` with `UnsupportedExtensionChange`
  ("Extension X moves from schema A to B: moving an extension is not supported yet").
- PGA-05-7 (ADR 0026 Decision 3): `CreateIndex.method` is a `string` and
  `OperatorClassName.schema` any schema. `isOperatorClassOf` and `defaultOperatorClass` take any
  method name. A column term relying on an undeclared extension's default class (`USING gist (id)`
  on `integer`) is now `UndeclaredOperatorClass`. Catalog class names that parsed as unsupported
  now fail in the model, and the refusal of an unknown `postgresql:method` adds "or an extension
  one".
- PGA-05-6 (ADR 0026 Decision 3): changed `UndeclaredFunction` messages. A name in the extension
  catalog adds "; … is provided by extension …" (or "declared later", or the schema to write), and
  "declared overloads" includes extension overloads.
- PGA-05-5 (ADR 0026 Decisions 3 and 4): `TypeName` is `BuiltinTypeName | ExtensionTypeName`
  and `DataType` is `BuiltinDataType | ExtensionDataType`. Their `name` is a plain string unless
  narrowed (`isBuiltinTypeName`, `schema === undefined`). Catalog type names parse where
  "user-defined types are not supported" was reported, and `schema.<catalog type>` parses where
  "schema-qualified names are not supported" was. Lowering's `UnsupportedTypeChange` has a second
  message for extension types: "Column c of s.t: changing A to B is not supported, because the
  casts of extension types are not known yet; …".
- PGA-05-4 (ADR 0026): `Statement` gains `CreateExtension` and `DeclareExternalExtension`, and
  `PostgresqlStatementMembers` gains `EXTENSION` and `DECLARE_EXTENSION`; exhaustive switches and
  hand-built member records must add them. The list of expected statements in parse errors names
  `EXTENSION`. `fromDatabaseSchema` writes extensions instead of refusing them, and
  `canonicalDatabaseSchema` keeps managed ones. The `UnsupportedExtension` lowering message is now
  "Extension X cannot be migrated: PostgreSQL migrations do not support extensions yet; remove the
  extension".
- PGA-05-2 (ADR 0026 Decision 2): `MigrationDiagnosticCode` gains `UnsupportedExtension`. Until
  PGA-05-4, a JSON-restored model with `extensions` or `externals.extensions` is refused by name in
  `fromDatabaseSchema` and in lowering of either model.
- PGA-02-5-b (ADR 0024 Decision 3): foreign key targets and view `FROM` relations that resolve to
  no declared or external object give `UndeclaredTable`; listed referenced columns that the
  target lacks give `UndeclaredColumn`. Both were accepted. This also applies to JSON-restored
  models and to lock models in `lowerMigration`: a lock that holds such a reference cannot be
  migrated from, and nothing upgrades it. `ViewReferencesMissingRelation` has a new message for a
  view that reads a sequence.
- PGA-02-5-a (ADR 0024): `MigrationDiagnosticCode` loses `UnsupportedExternal`; `DECLARE
  EXTERNAL` and JSON-restored `externals` are accepted. Changed message: every
  `UndeclaredNamespace` diagnostic ends with "; declare objects that another tool owns with
  DECLARE EXTERNAL".
- PGA-02-4: the `Statement` union gains `DeclareExternalTable` and `DeclareExternalFunction`, and
  `PostgresqlStatementMembers` gains `DECLARE_TABLE` and `DECLARE_FUNCTION`.
- PGA-02-2 (ADR 0024 Decision 3): `MigrationDiagnosticCode` gains `UnsupportedExternal`. Until
  PGA-02-5, a JSON-restored model with `externals` is refused by name in `fromDatabaseSchema` and
  in lowering of either model.
- PGA-06-6 (ADR 0023 Decision 6): the script format accepts the leading keywords
  `CREATE FUNCTION`, `CREATE OR REPLACE FUNCTION` and `DROP FUNCTION`; an older driver refuses
  scripts that contain them, so the dialect and the driver move together. The driver's migration
  transaction adds `SET LOCAL check_function_bodies = off` (`transactionSettings`), so a body error
  surfaces at the first call instead of at apply. Lowering no longer refuses functions:
  `UnsupportedFunction` is now only for JSON-restored functions outside Decision 3. Plans gain the
  operations `CreateFunction` and `DropFunctions` (`FunctionSignature`) and the warning codes
  `FunctionDependentsRebuilt` and `FunctionRecreated`. A default released in phase 6a, or one
  that calls a removed function, is set again in phase 9 even when unchanged.
  `canonicalDatabaseSchema` reduces function argument defaults to `default: true`.
- PGA-06-5 (ADR 0023 Decision 5): function calls in defaults (inline and `ALTER … SET DEFAULT`),
  `CHECK` constraints, generated columns, index expressions and predicates, view queries and
  argument defaults are resolved against `model/builtin-functions.ts` (the 2,788 names of
  `pg_catalog`) and the functions declared earlier in the document. Two accepted forms become
  `UndeclaredFunction`: an unqualified call to a name that is neither built-in nor declared
  (`DEFAULT uuid_generate_v4()` without the extension), and a qualified call to an undeclared
  function (`DEFAULT app.f()`). New diagnostics: `AmbiguousFunctionCall`, `FunctionNotImmutable`,
  `UserFunctionInVirtualColumn`, `TriggerFunctionCall`, `SetReturningFunctionCall`. A resolved call
  is qualified in the model (`schema: "public"`), so `f(a)` and `public.f(a)` are one value;
  built-in calls are unchanged. `pg_catalog.f(…)` is written bare in the model when `public`
  declares an `f` too, and `fromDatabaseSchema` writes such a call as `pg_catalog.f(…)`. Model
  consumers that read `FunctionCall.schema` see `public` on user calls. New export:
  `functionDependents(model)`. Source map: a `FunctionCall` node now starts with a `FunctionName`
  child (the name tokens), which the language service reads; the AST and encoding are unchanged.
- PGA-03-7 (ADR 0022 Decision 5): the script format accepts the leading keywords
  `CREATE SEQUENCE`, `ALTER SEQUENCE` and `DROP SEQUENCE`; an older driver refuses scripts that
  contain them, so the dialect and the driver move together. Lowering no longer refuses
  sequences: the diagnostic code `UnsupportedSequence` is removed, and `SequenceOwnerSchema` and
  `SequenceOwnerNotTable` are added for JSON-restored models. Plans gain the operations
  `CreateSequence`, `DropSequences` and `AlterSequence` (`AlterSequenceAction`) and the warning
  codes `SequenceDataLoss`, `SequenceRestarted` and `SequenceStartChanged`; adding an identity to
  a column whose sequence default is dropped warns `SequenceRestarted` instead of `RowsMayFail`.
  `DROP IDENTITY` moves from phase 9 to phase 6a, so it now precedes the other column work.
  `canonicalDatabaseSchema` includes `sequences`, and `ImplicitSequenceNameCollision` and
  `DerivedNameCollision` also count model sequences.
- PGA-03-6 (ADR 0022 Decision 2): `ALTER SEQUENCE … OWNED BY` is accepted and `Statement` gains
  `AlterSequence` (new codec `alterSequence`, grammar field and dispatch key `ALTER_SEQUENCE`).
  `fromDatabaseSchema` no longer refuses an owned sequence. The generic "other statements are
  not supported" message of `ALTER SEQUENCE` is replaced by one naming the action. New
  diagnostic: `DuplicateSequenceOwner`; `UndeclaredSequence` and `NotASequence` also come from
  `ALTER SEQUENCE`.

- PGA-03-5-b (ADR 0022 Decision 3): `serial`, `smallserial`, `bigserial` and their `serial2/4/8`
  aliases are accepted as a `CREATE TABLE` column type, so `ColumnDefinition.type` is
  `SerialTypeName | TypeName` and a serial column adds an owned sequence to
  `DatabaseSchema.sequences`. New diagnostics: `InvalidSerialColumn`,
  `SerialSequenceNameCollision`. `fromDatabaseSchema` writes the serial spelling for an exact
  expansion. The message of the other positions is now "only supported as the type of a CREATE
  TABLE column".

- PGA-03-5-a (ADR 0022 Decision 4) turns two accepted forms into diagnostics. `DEFAULT nextval('s')`
  without an earlier `CREATE SEQUENCE s` gives `UndeclaredSequence`. `currval`, `lastval` and `setval`
  in any schema expression, and `nextval` outside a whole column default, give
  `UnsupportedSequenceFunction`. A `nextval('s')` default is now the model value `NextValue`, not
  the call expression. Both are in the README too.
- ADR 0005 amendment (PGA-03-9, ADR 0022 Decision 7): Decision 2's usable defaults include the
  `NextValue` default, whatever the column type. A NOT NULL column with it (every `serial` column)
  gets insert omission `allowed`, default `expression`, and inserts and updates allowed. Sequence
  bounds do not narrow the column domain. The semantic contract gains no new kind of data.
- PGA-08-10 adds the leading keywords `CREATE MATERIALIZED VIEW` and `DROP MATERIALIZED VIEW`
  (ADR 0020 Decision 6). An older driver refuses scripts that contain them, so the dialect and
  the driver move together. `REFRESH MATERIALIZED VIEW` is not accepted. Plans also gain the
  `MaterializedViewComputed` warning code and the `DropView.materialized` field.

## Verification

`pnpm test` runs the conformance harness and `tests/native.test.ts`, which checks the codecs
against a native PostgreSQL 18.7 server ([ADR 0003, Decision 6](../../docs/adr/0003-postgresql-schema-subset.md)):

- the server reports `server_version_num = 180007` (the first test);
- every `tests/fixtures/schema/valid/*.sql` and `rejected/out-of-scope/*.sql` executes on a fresh
  database, and every `rejected/invalid/*.sql` and `rejected/out-of-scope/external-*.sql`
  (UncutSQL-only syntax) is rejected by PostgreSQL;
- every valid fixture and its formatted form give equal catalog snapshots
  (`tests/native/catalog.ts`);
- every valid fixture round-trips through `restoreDefinitions` and `schemaParts`
  (`tests/native/extract.ts`), and the parts rebuild the same catalog snapshot.

`tests/fixtures/schema/valid-external/` holds valid fixtures that declare externals. The native
checks treat them as valid fixtures: they run an optional `<fixture>.setup.sql`, which creates
the unmanaged side, then the fixture without its `DECLARE` statements (any valid fixture may have
a setup script). They are outside `valid/`, which the conformance corpus and the driver tests run
as plain PostgreSQL.

The server comes from the exact dev dependency `embedded-postgres` 18.7.0-beta.19, whose
`@embedded-postgres/<os>-<cpu>` package is allowlisted under `allowBuilds` in
`pnpm-workspace.yaml`. `tests/native/server.ts` runs `initdb` (UTF-8, `C` locale, trust) in a
fresh directory under the system temporary directory, listens only on a Unix socket there, creates
a database from `template0` for each check, and deletes the directory when the tests end.
Measured cluster startup (initdb and start) on an Apple Silicon Mac: about 0.8 s, and about 7 s on
the very first run after installation; the whole native file takes about 6 s. In the DIA-04-13 closure run, `node --test libs/postgresql/tests/native.test.ts`
reported 112 passing tests in 14.4 s (`duration_ms`, including cluster startup).

- `UNCUTSQL_POSTGRES_URL=postgres://…` uses an external PostgreSQL 18.7 server instead (the
  version check still applies).
- `UNCUTSQL_POSTGRES=off` skips the native tests, with that reason shown by the test reporter.
- Otherwise a missing binary or a failed `initdb` fails the tests with the error and the remedy.

`tests/conformance.test.ts` runs the shared `@uncutsql/conformance` grammar and model checks.
The development-only export `@uncutsql/postgresql/conformance` (`tests/conformance/corpus.ts`)
provides `schemas`, the `tests/fixtures/schema/valid/*.sql` files. Like `./native-testing`, it
is not published (absent from `publishConfig.exports`; `files` is `dist`).

`tests/conformance.test.ts` also runs `replayConformance` ([ADR 0036](../../docs/adr/0036-script-semantics.md)
Decision 8) over `schemas`, `equivalences` and `differences`. The pairs are
`tests/fixtures/{equivalence,difference}/<name>.{a,b}.sql`, whole scripts whose comments mean nothing.
`notReplayableYet` is empty. `libs/postgresql-driver/tests/replay-static.native.test.ts` compares
the static replay of each fixture's up file with the model read back after native apply, both
canonical (`canonicalDatabaseSchema`) because the catalog deparses expressions in its own spelling.

## Static replay: tables and columns (ADR 0036, S5-1)

`model/alterations.ts` applies `DROP TABLE` and the `ALTER TABLE` actions to the structure at the
statement; `model/column-uses.ts` resolves the column references of expressions and view queries.
`combineSchemas` keeps document boundaries (`documents.ts`), and diagnostics carry `statement` and
`document`; whole-document checks are located at the statement that declares the table or view.

**Changed message** (`UndeclaredTable` of `ALTER TABLE`): "ALTER TABLE s.t targets a table that no
earlier CREATE TABLE declares" is now `ALTER TABLE s.t <action>: table s.t is not declared by an
earlier statement`. `SET DEFAULT` on an unknown column takes the same form. A statement the grammar
does not read (`BEGIN`, `DROP VIEW`) now fails with `The <verb> statement at l:c is not supported
yet` instead of expecting `CREATE or ALTER`. Foreign keys added by `ALTER TABLE` resolve at their
statement and must reference a key (`MissingReferencedKey`).

**H5, confirmed with a correction** (`libs/postgresql-driver/tests/drop-column.native.test.ts`,
PostgreSQL 18): `DROP COLUMN` removes every index and constraint that involves the column,
multi-column ones, expressions, predicates and `INCLUDE` too, not only those using that column
alone. Views, foreign keys referencing it, generated columns, `UPDATE OF` triggers and other users
of its owned sequence refuse it. Other columns of a dropped primary key stay `NOT NULL`.

Renames give a constraint an explicit name where the derived one would change. A column rename
expands a `*` that covers the table, as PostgreSQL stored it.

Known differences from PostgreSQL:

- `DROP COLUMN` of the last column is refused (ADR 0036 Decision 3), though PostgreSQL accepts it.
  Lowering drops columns before adding them, so a generated migration that replaces every column of
  a table does not replay. Needs a decision.
- `ADD COLUMN` leaves a `*` of an earlier view as written, so the replayed view reads the new
  column and PostgreSQL's does not.
- A column rename under a `USING` join is refused as not supported yet.

**`ALTER COLUMN` actions** (`alterColumn` in `model/alterations.ts`). `TYPE` without `USING` uses
`retypableWithoutUsing` (`migration/casts.ts`). `SET <identity option>` changes the resolved
identity sequence, so values it does not set stay, as in PostgreSQL. Beyond ADR 0036 Decision 3,
the other refusals of PostgreSQL are applied: `DROP DEFAULT` on identity and generated columns,
`ADD … AS IDENTITY` on a nullable, defaulted, generated or non-integer column, `DROP EXPRESSION`
on a virtual column, and `TYPE` on a column that a generated column or a trigger uses.

**Changed behavior** (supersedes ADR 0019 Decision 3 for defaults): generated migrations change a
default with `SET DEFAULT` alone, so it now replaces an existing one, `serial` defaults included;
`DuplicateDefault` and the `ALTER TABLE` case of `InvalidSerialColumn` are gone.

## Static replay: indexes, views and triggers (ADR 0036, S5-2)

`codecs/drop-objects.ts` reads `DROP INDEX [CONCURRENTLY]`, `DROP [MATERIALIZED] VIEW` and
`DROP TRIGGER … ON` of one object; `model/alterations.ts` applies them. `CONCURRENTLY` has no model
meaning. `DROP INDEX` of a constraint's index, or of the only unique index serving a foreign key,
is `DependentObject`. `DROP TRIGGER` on an undeclared relation is `UndeclaredTable`.

**Changed message:** "DROP TRIGGER is not supported yet: a schema file declares the end state; …"
is gone, since schema files accept the statement (supersedes ADR 0027 Decision 1 on this point).

## Static replay: types and enums (ADR 0036, S5-3)

`codecs/create-type.ts` reads `ALTER TYPE … RENAME TO` and `RENAME VALUE` beside `ADD VALUE`, and
`codecs/drop-objects.ts` reads `DROP TYPE`; `model/type-changes.ts` applies the three. Renames
convert the structure's casts to their model form and go through `renameEnums`
(`mapEnumLiterals`), so repeated declarations compare in model form (`sameDeclaration`). Labels
follow only in `mapEnumLiterals` positions: a bare literal as a function argument default keeps the
old label and is not reported. Function bodies are text and follow neither rename.

**H8 confirmed:** generated scripts do not use a value added in the same transaction, because
`newValueDiagnostics` refuses the plan (`NewEnumValueUsed`) for every written literal and `USING`
retype; static replay does not check it. Not covered: function bodies, which are not read, so a
generated `LANGUAGE sql` function whose body uses the new label fails when applied.

**Breaking changes:** `alterType` and `grammar.alterType` are `Codec<AlterType>`, a union that adds
`AlterTypeRename` and `AlterTypeRenameValue`; `Statement` also gains `DropType`, and
`PostgresqlStatementMembers` gains `DROP_TYPE`.

**Changed messages:** the "a schema file declares the end state" rejections of `DROP TYPE`,
`ALTER TYPE … RENAME TO` and `RENAME VALUE` are gone (supersedes ADR 0028 Decision 1 on this
point); `SET SCHEMA` is now only "not supported yet".

## Static replay: sequences and functions (ADR 0036, S5-4)

`codecs/alter-sequence.ts` reads the three `ALTER SEQUENCE` shapes and `codecs/drop-objects.ts`
`DROP SEQUENCE` and `DROP FUNCTION | PROCEDURE | ROUTINE` (PGO-06-6, in the Drops section); `model/alterations.ts` applies the drops and the rename.

- Options (`alteredSequenceModel`): the values the model omits are made explicit before the change,
  because PostgreSQL stores them. `AS` moves a bound equal to the old type's extreme.
- An `ALTER SEQUENCE … OWNED BY` whose table or column is missing is `UndeclaredSequenceOwner`;
  `SequenceOwnerSchema` and `SequenceOwnerNotTable` are as in `CREATE SEQUENCE`, which keeps
  `UndeclaredTable` and `UndeclaredColumn`. A second owner stays `DuplicateSequenceOwner`:
  generated scripts write `OWNED BY NONE` first.
- `DROP FUNCTION` refuses every dependent of `functionDependents`, more than the trigger, default
  and check that ADR 0036 names, as PostgreSQL does. It is read in full since PGO-06-6 (below).

**Breaking changes:** `AlterSequence` (the type of `alterSequence` and `grammar.alterSequence`) is a
union of `AlterSequenceOwner` (tag `AlterSequence`, whose `owner` can be `"NONE"`),
`AlterSequenceRename` and `AlterSequenceOptions`; `Statement` also gains `DropSequence` and
`DropFunction`, and `PostgresqlStatementMembers` gains `DROP_SEQUENCE` and `DROP_FUNCTION`.

**Changed messages and codes:** `ALTER SEQUENCE` failures start with the statement; a missing owner
table or column changes code as above. `ALTER SEQUENCE … RENAME TO`, options and `OWNED BY NONE`
are no longer rejected.

### Identity sequence rename and position copy (ADR 0047 Decision 6 (j), ADR 0056 Decision 2.9)

Two forms of a generated down. The position copy is read in any document since PGT-04-4 reads the
rename the same way. Tests: `tests/identity-position.test.ts`, `tests/identity-options.test.ts`.

- `ALTER SEQUENCE s RENAME TO n`, `s` being the sequence of an identity column, in any document and
  any number of times: `renameIdentitySequence` records `n` as the `sequenceName` of the `Identity`
  constraint (`sequenceNameProperty`; no record when `n` is the derived name), so the name follows
  the column and ends with it or its identity. It is schema state (see "Identity options" below), no
  longer a record that a document must clear. `identitySequences` and `identitySequenceOf`
  (`migration/names.ts`) give each identity's actual sequence name; `identitySequenceName` is only the
  derived one.
- `SELECT setval('[schema.]sequence', last_value, is_called) FROM [schema.]sequence`
  (`SequencePositionCopy`, `codecs/session-data.ts`; any other `SELECT` is a query). In a
  migration, both names must be a declared or identity sequence (`UndeclaredSequence`), it changes
  no structure, is reported as a `query` data statement that reads the owning tables and writes
  nothing, and lowers to a `StructureFlow` without steps. After `COMMIT` it is
  `DataStatementAfterCommit`. Outside a migration, the replay reads it as the ordinary query it is
  (`positionCopyQuery`).

**Breaking changes:** `Statement` gains `SequencePositionCopy`, `PostgresqlStatementMembers`
`STATEMENT_SELECT`, and the grammar `sequencePositionCopy`.

## Static replay: schemas, extensions and comments (ADR 0036, S5-5)

`codecs/drop-objects.ts` reads `DROP SCHEMA` and `DROP EXTENSION`, `codecs/create-extension.ts`
`ALTER EXTENSION … UPDATE TO`; `model/namespace-changes.ts` and `model/extension-changes.ts` apply
them.

- `DROP SCHEMA`: externals declared so far count as contents, so a drop cannot turn an external of a
  managed schema (`ExternalInManagedNamespace`) into a valid one. A schema that only externals name
  is `UndeclaredNamespace`. `public` drops like any schema (see DROP SCHEMA, PGO-03-3, below).
- An `ALTER` or `DROP EXTENSION` of an external extension is `UndeclaredExtension`, as `DROP TYPE`
  of an external type is `UndeclaredType`.
- `DROP EXTENSION` dependents: requiring extensions, types (columns, casts, signatures), calls that
  resolve to a catalog function and no declared one, index access methods, written operator classes
  and default classes that only the extension provides. The catalog lists no operators and function
  bodies are not read, so those uses are not seen.
- `COMMENT ON` has the one precondition of ADR 0036, an existing target, because migrations write a
  changed comment over the old one.

**Breaking changes:** `CommentOn.text` is optional; `Statement` gains `AlterExtensionUpdate`,
`DropExtension` and `DropSchema`, and `PostgresqlStatementMembers` gains `ALTER_EXTENSION`,
`DROP_EXTENSION` and `DROP_SCHEMA`. The `DuplicateComment` code is gone: a second comment
replaces the first.

**Changed messages:** `COMMENT ON … IS NULL` is no longer rejected; the rejection of `IS ''` ends
"write IS NULL to remove a comment".

## Static replay: session, data and normal form (ADR 0036, S5-6)

**Queries (ADR 0054 Decision 3.1).** `QueryStatement` wraps the query AST of views; `STATEMENT_SELECT`
writes it and is also read under `VALUES`, `TABLE`, `WITH` and `(`. Bodies: `SelectCore` (the list may
be empty), `ValuesBody` (columns `column1`, …), `TableBody` (`SELECT * FROM name`; `tableBodyCore` in
`model/query-nodes.ts` gives walks that core, and a column rename that reaches its `*` rewrites it
to one) and compounds. A query is a data statement of kind `query` without target: it writes and
overwrites nothing, except as below (a query that calls a declared function that may write writes
every table; see Data flow lowering), changes no structure in any document, and without `ONLY` a table reads its inheritance descendants too (see Inheritance).
Its refusals are reported on the missing relation. After `COMMIT` it is `DataStatementAfterCommit`.
A data statement calling `set_config` (unqualified or `pg_catalog`) with the setting `search_path`,
or with a non-literal setting name, is `NotModelledYet` (ADR 0053 Decision 4.3); other settings are
accepted. A data statement may read an identity sequence. In an `INSERT`, a bare `VALUES` list is `values`;
with clauses or set operators it is a `query`. Tests: `tests/top-level-query.test.ts`.

**Breaking changes:** `Statement` gains `QueryStatement`; `QueryBody` gains `TableBody` and
`ValuesBody`; `STATEMENT_SELECT` also writes `QueryStatement`; a query in a schema file is no longer
refused.

`codecs/session-data.ts` reads `BEGIN`, `COMMIT`, `LOCK TABLE` and `INSERT` (with
`OVERRIDING { SYSTEM | USER } VALUE` before a query or `VALUES`; before `DEFAULT VALUES` it is a
syntax error, as in PostgreSQL),
`temporaryTableRule` (`codecs/create-table`) reads temporary tables, and `model/temporary-tables.ts`
holds their lifetimes and the name checks of data statements.

- Temporary tables are kept outside the structure. Unqualified names of `DROP TABLE`, `LOCK TABLE`
  and `INSERT` search `pg_temp` first. `ALTER TABLE`, `CREATE INDEX`, `CREATE TRIGGER`,
  `DROP TRIGGER` and `COMMENT ON` on one are `UnsupportedTemporaryTable`, as are their foreign keys.
  Drops and renames of types, sequences and functions do not see their uses by temporary tables.
- `COMMIT` drops `ON COMMIT DROP` tables. Without a transaction they last to the end of the script,
  though PostgreSQL drops them at once.
- Data statements check relations and columns only. A column of a relation whose columns are not
  all known is taken as declared. Writes to views: [below](#writes-through-views-adr-0054-decision-52-pgq-05-3).
- Data statement codecs (DMG-03-3, `codecs/data-statements.ts`): `Update`, `Delete`, `Truncate`, and `Insert` with `values`, `defaultValues` and `onConflict` next to `query` (exactly one source). A value is an expression or `{ _tag: "DefaultValue" }`. Name checks and read/write sets: see below. `DO` is refused in `statementRule` with `doRefusal`.

**Data statement resolution and read/write sets (ADR 0046 Decisions 1.2–1.4, DMG-03-4).**
`model/data-resolution.ts` `resolveDataStatement` is the only resolver of `INSERT`, `UPDATE`, `DELETE`,
`TRUNCATE` and `LOCK TABLE`. It builds on `unresolvedNames` (`model/column-uses.ts`, which also takes
`NameReads`: the first scope level and the `onColumn` / `onTable` callbacks) and `resolveQuery`. Tables
resolve through the search path (`public`; `pg_temp` first for a name that a temporary table holds).
Refusals keep the shape of `INSERT`: `UndeclaredTable` / `UndeclaredColumn` on the written table, with
`missing` / `object` for ADR 0037's retarget (which does not yet rewrite the new forms).
`toDatabaseSchema(statements, side, { onDataStatement })` calls it once per data statement, in order,
also when the replay fails; `print` is `grammar.statement` and `condition` is `grammar.expression` of the
`WHERE`. The contract (`DataStatementUse`) is in [core](../core/DEVELOPMENT.md).

- `kind`: `insert`, `update`, `delete`, `truncate`, `lock` and `query` (the identity position copy
  of a migration is a `query` too, which `database.ts` resolves itself). `target`: the written table, the first one for `TRUNCATE`;
  absent for `lock` and `query`. A temporary table is `pg_temp.name`.
- `overwrites`: the `SET` columns of `UPDATE` and of `ON CONFLICT DO UPDATE`, each once, the column
  of a subfield or subscript target included; `[]` otherwise (`DELETE` and
  `TRUNCATE` included); "every column" when a name does not resolve.
- `reads`: tables and columns read in `FROM`, `USING`, subqueries, `WHERE` and `SET` values; `*` and a
  whole-row reference read every column of their relation. A view is listed with the tables and
  columns its query reads, recursively. `UPDATE`, `DELETE` and any `ON CONFLICT` also read the target
  table; `INSERT … VALUES`, `TRUNCATE` and `LOCK TABLE` do not. `excluded.*`, the conflict-target
  columns and expressions and the constraint name are not reads (the conflict-target predicate is). A
  subfield or subscript assignment of `UPDATE` or `DO UPDATE` reads its column.
- `writes`: the target with the assigned columns (`UPDATE`), the listed columns or all of them (`INSERT`
  without a list, `DEFAULT VALUES`), and for `ON CONFLICT DO UPDATE` the inserted columns followed by
  the `SET` columns, without duplicates; no columns for `DELETE`; every truncated table of a `TRUNCATE`. Any
  refusal makes `reads` and `writes` "every table".
- `TRUNCATE` (ADR 0054 Decision 5.4, `truncatedTables` in `model/alterations.ts`): the truncated set is
  the listed tables, once each, then with `CASCADE` every managed or external table with a foreign key
  to one of them, recursively. Without `CASCADE` such a table outside the list is `DependentObject`,
  in PostgreSQL's message, detail and hint; a self-reference does not refuse. A view is
  `WrongObjectKind`.
- Not modeled: writes by triggers and by foreign-key actions, the writes of inheritance
  (`ONLY` is ignored by writes until PGT-07-5 and PGT-07-6) and partitions.
- DMG-02-3's `NewEnumValueUsed` now covers the label uses of `INSERT … VALUES`, `ON CONFLICT`, `UPDATE`
  and `DELETE` (`visitDataEnumLiterals` in `model/enum-literals.ts`), and `DataStatementAfterCommit` every
  data form.

Tests: `tests/data-statement-use.test.ts`.

### Replay after a setup (ADR 0061 Decision 16, PGO-02-3)

`dialect.replayAfter` (`replayAfter` in `src/database.ts`) gives what `toDatabaseSchema(combineDocuments([setup, probe]), "after", { onDataStatement: () => {} })` then `toDataFlow` give, with the setup walked once per `replayAfter(setup)` call. There is one walk, `replayWalk`: `replay` walks then runs `finish` (the whole-document checks); `replayAfter` walks the setup alone as `combineDocuments([setup, []])` (so its locations carry document 0), keeps `copy()` of its state, and for each probe starts a walk over the combined document at the probe's first statement from a fresh copy, then runs `finish`. One walk per probe collects the flows and tells the data statements; a lowering that throws is a defect only when `finish` succeeds, as `toDataFlow` runs only after `toDatabaseSchema` succeeds.

- **What is copied.** `ReplayCopy` holds every mutable variable of `replayWalk`: the object maps and lists, `diagnostics`, `failed`, `adopting`, `origin`, `dataFacts`, `unresolved` comments, temporaries, `addedLabels`, the enum scope's `removed`, the external lists and the extensions a `DROP EXTENSION` took out of the scan. Values are immutable model objects, so containers are copied (and `tableIndexes` lists). New replay state must join `ReplayCopy` and the initialisation from `from`; otherwise the equivalence tests fail.
- **Scans.** The scans made before the walk (`declaredRelations`, `declaredFunctions`, `extensionPositions`, `enumScope`, `transactionEnvelopes`) are recomputed over the combined document. The setup's walk records each entry it consults (`relation:`, `function:`, `extension:`, `type:`, `namespace:`, `types:*`, including the later-statement scans of `DROP EXTENSION` and `CREATE TRIGGER`); `scanEntries(probe)` lists what the probe contributes in the same form.
- **Fallback.** The combined document is replayed instead when the setup's walk reports a diagnostic or throws, when the probe contributes an entry the setup consulted (a call of a function the probe declares, a serial sequence name the probe declares), or when the probe has a `DECLARE EXTERNAL` statement. `replayAfter` is never called with externals, so the seed and external uses are inert.

Tests: `tests/replay-after.test.ts` (the listed cases, the walks made); `apps/syntax-coverage/tests/replay-after.test.ts` compares `replayProbesAfter` with `replayProbe` for every parsed probe of both catalogs.

### INSERT, UPDATE and DELETE clauses (ADR 0054 Decisions 5.1 and 7, PGQ-05-1)

- AST: a `SET` list is `SetClause[]`, an `Assignment` (`column`, `path?`, `value`) or a
  `RowAssignment` (`targets`, `values` or `query`); `assignedColumns` gives one entry per column.
  `Insert.columns` is `SetTarget[]`. `OnConflict.target` is `{ terms, where? }` (index terms) or
  `{ constraint }`. `Update` and `Delete` keep the cursor of `WHERE CURRENT OF` in `cursor`.
- Refused by the parser, as PostgreSQL does: `ASC`, `DESC` and `NULLS` in a conflict target,
  `DEFAULT` for a subfield or element, and a row value that is not `ROW (…)`, a list of two or more or
  a subquery, or whose length differs from the column list. The result count of `= (query)` is not
  checked.
- Arbiters (`arbiterRefusal` in `model/alterations.ts`): the declared primary key, unique
  constraints and unique indexes, matched on the set of columns, the expressions, `COLLATE` and the
  operator class. `ON CONSTRAINT` takes a primary key or unique constraint. Not decided, so accepted:
  - whether a written predicate implies a partial index's own (without a predicate, a partial index
    never matches);
  - the collation of an expression index term without `COLLATE`.
- An external table is matched against its declaration, which has no indexes and no constraint names
  (ADR 0024): only its declared `PRIMARY KEY` and `UNIQUE`, under their derived names.
- Not refused: a deferrable constraint as arbiter, which PostgreSQL refuses at execution.

Tests: `tests/data-statement-clauses.test.ts`, `tests/native/arbiters.ts`.

### RETURNING (ADR 0054 Decision 5.1, PGQ-05-2)

- AST: `Insert`, `Update` and `Delete` have `returning?: Returning` (`oldAlias?`, `newAlias?`,
  `outputs: ResultColumn[]`), one codec (`returningRule`). It prints `OLD` before `NEW`.
- Names (`withReturnedRows` in `model/column-uses.ts`), as PostgreSQL: `old` and `new` answer
  qualified names only; one without an alias is left out when its name is taken; an alias that is
  already a name of the statement is `DuplicateRelation`. `OLD` or `NEW` twice is a parse error.
- Effect: column reads are added to `reads` (`old`, `new` and the target read the target); no write.
  `DataResolution.sourceReads` leaves an `INSERT`'s `RETURNING` out of its row sources and values.
- A call of a declared function in `RETURNING` makes the flow unresolved, as in any other clause.
- Not refused: aggregate and window calls in `RETURNING`. Not rewritten by retargeting.

Tests: `tests/data-statement-clauses.test.ts`, `tests/data-statement-print.test.ts`,
`tests/native/returning.ts`.

**Statements that cannot run in the transaction (ADR 0045 Decision 4.3, DMG-02-3).** In a document
that has a `BEGIN … COMMIT` envelope, `toDatabaseSchema` reports, located at the statement (tests:
`tests/transaction-rules.test.ts`):

- `ConcurrentlyInTransaction`: `CREATE [UNIQUE] INDEX CONCURRENTLY` or `DROP INDEX CONCURRENTLY`
  between `BEGIN` and `COMMIT` (the engine refuses it in a transaction block). The ADR 0030 steps
  after `COMMIT` stay valid.
- `DataStatementAfterCommit`: `INSERT` or `LOCK TABLE` after `COMMIT` (the driver refuses it).
- `NewEnumValueUsed`: an `INSERT` that reads an enum label added by `ALTER TYPE … ADD VALUE` earlier
  in the transaction (casts, comparisons and a bare literal at an enum target column;
  `visitInsertEnumLiterals`). The message names the type rebuild (ADR 0047) and two migrations.

Documents without an envelope are unaffected; generated history never triggers a rule.

**H9, confirmed** (the list of fixtures not replayable yet is empty): `model/normal-form.ts` folds
column and table forms of `CHECK`, `PRIMARY KEY`, `UNIQUE` and foreign keys into named table
constraints (`physicalConstraints`, referenced columns resolved), sorted by name; drops `NULL`,
`COLLATE "default"` and the names of defaults, identities and generations; and writes the implied
`NOT NULL` of primary key and identity columns, with a name only when it is not the derived one.

**Breaking changes:** `Statement` gains `Begin`, `Commit`, `CreateTemporaryTable`, `Insert` and
`LockTable`; `PostgresqlStatementMembers` gains the `STATEMENT_*` members, and `TABLE` also writes
`CreateTemporaryTable`; `dialect` gains `normalizeSchema`. New codes: `InvalidTemporaryTable`,
`UnsupportedTemporaryTable`, `UnsupportedStatement`.

### Writes through views (ADR 0054 Decision 5.2, PGQ-05-3; ADR 0061 Decision 4, PGO-04-3)

`model/view-writes.ts` follows PostgreSQL, one view at a time, for `INSERT`, `UPDATE`, `DELETE` and
the actions of `MERGE`, in PostgreSQL's order (documented at the top of the file):

0. `INSTEAD` rules come first (PGO-09, "Rule rewrite in data flows").
1. An `INSTEAD OF` trigger for the operation writes. The flow has no `target` and
   `sideWrites: "every table"`; the sets write every table.
2. An automatically updatable view (one table or updatable view in `FROM`; no `DISTINCT`,
   `GROUP BY`, `HAVING`, set operation, `WITH`, `LIMIT`, `OFFSET`, `FETCH`, `TABLESAMPLE`,
   aggregate or set-returning function) writes its base table. Columns map to base columns, each
   view's `WHERE` joins the rows condition, and the base table's triggers and foreign-key actions
   fire. `ON CONFLICT` infers on the base table.
3. Anything else is `IncompatibleChange` in PostgreSQL's words, as is writing a view column that is
   not a column of its base relation. `ON CONSTRAINT` on a view is `UndeclaredConstraint`.
   `TRUNCATE` of a view and any write to a materialized view are `WrongObjectKind`.

View column defaults (Decision 4.3). An `INSERT` (or a `MERGE` insert action) fills each column it
omits, and each `DEFAULT` it writes, with the default of the highest view on the path that outputs
the column, else the base column's default, as `rewriteTargetListIU` does at each view. The filled
value is lowered as a table default (`defaultContent`); like table defaults, its calls are not
followed by the volatile-call rule. A filled column is written by the view, so an omitted column
whose view default is on an expression output is refused (0A000, `cannot insert into column … of
view …`), also when the default is on a view under the written one. The resolution keeps the
defaults by base column (`ViewWrite.defaults`). An `UPDATE … SET c = DEFAULT` through a view stays
`Opaque`.

Check options (Decision 4.2). A level is `checked` when its view has `postgresql:checkOption`, or a
view above it has a `cascaded` one, and the statement inserts or updates (`rewriteTargetView`: a
`DELETE` checks nothing). The checked `WHERE`s are recorded on the resolution as `ViewWrite.checks`
(base view first, each with its view, alias and scope). The language service sees no table `CHECK`
for a write, so it reads none of them either: they are on the resolution only. They are not fit
questions and nothing is refused statically; a failing row aborts at run time (44000), and every
write flow keeps `mayAbort: true`. A write that ends at an `INSTEAD OF` trigger records no check.

A base view's outputs are named as PostgreSQL does (`viewNames`): the `CREATE VIEW` column list, then
the item's label, then the column it is, then the function name, else `?column?`; an unlabelled
expression never hides the other columns.

A `MERGE` needs an `INSTEAD OF` trigger for each of its actions, or none: triggers for some only
refuse an updatable view, and a view that is not updatable is refused for its first action without
one. `DO NOTHING` needs nothing.

- Native checks (`tests/native/view-writes.ts`, PostgreSQL 18.7): the refusals and accepted writes
  of `tests/fixtures/view-write-cases.ts`; the rows stored by inserts through views with defaults
  hold the values the flows assign; a write through a check-option view aborts (44000, naming a
  recorded view) exactly when a recorded condition fails on its row.
- Aggregates of extensions are not recognized, and window functions do not parse yet.
- A condition naming a renamed view column is not checked for a new enum label.

### MERGE names and sets (ADR 0054 Decision 5.3, PGQ-06-2)

`resolveDataStatement` resolves `MERGE` as `UPDATE … FROM` with the source as the `FROM` item.
`NameReads.merge` (`column-uses.ts`) hides the side a clause cannot see: the target in `NOT MATCHED`,
the source in `NOT MATCHED BY SOURCE`, with PostgreSQL's message and detail. A target and a source of
one name are `DuplicateRelation`.

The sets read what `ON`, the conditions, the values, `RETURNING` and the source read, and write the
target with the updated and inserted columns; `overwrites` are the updated ones.
`DataStatementUse.kind` is `delete` with a `DELETE` action, so that core asks about deleted rows
(its question then names no overwritten column), `insert` with `INSERT` actions only, else `update`.

### Query result typing (ADR 0054 Decisions 6.2 and 6.3, PGQ-08-1)

`queryResultTypes(query, structure)` (`model/query-result-types.ts`) gives each result column of a
query its name and its type (`DataType`) or `untyped`, over the structure at the statement. It is
the one typing helper; `CREATE TABLE … AS` and views call it (below); tests also call it
(`tests/query-result-types.test.ts`, and `tests/native/query-result-types.ts`, which compares each
case with `pg_attribute` after `CREATE TABLE … AS` on PostgreSQL 18; the cases are
`tests/fixtures/query-result-cases.ts`). The result is `undefined` when the columns themselves are
not known: `*` over a function in `FROM`, a `USING` or `NATURAL` join, or an unknown relation.

The scope (tables, views, CTEs, derived tables, aliased joins, column aliases) is the one of the
enum literals walk: `model/enum-literals.ts` keeps each column's `DataType` and takes the output
rules (`OutputRules`: an expression column, a compound or `VALUES` body, the settling of unknown
literals) as a parameter; `enumRules` keep the enum walk as it was, and views go through
`modelRelation`. The query is resolved with `resolveQuery` first.

- Names: the alias, else the column, else the function name, else `?column?`, as `FigureColname`:
  a cast takes its operand's name or the type's internal name (`int4`, `varchar`), `CASE` the name of
  its `ELSE`, else `case`; `coalesce`, `greatest`, `least`, `nullif`, `array`, `exists`, a scalar
  subquery its column's name, and the SQL value functions their own name.
- Types: column references keep their modifiers; casts and typed literals give the written type; an
  integer literal is `integer` within int4, `bigint` within int8, else `numeric` (a `-` before it is
  part of it), a decimal or exponent is `numeric`, a string or `NULL` is `text` once nothing else
  resolves it; comparisons, `IS`, `IN`, `LIKE`, `BETWEEN`, `EXISTS` and logical operators are
  `boolean`.
- Resolution (PGE-05-2, `model/type-resolution.ts`; the Type Conversion rules of PostgreSQL's
  documentation, sections 10.2 to 10.6): the one place that resolves an operator or a function call,
  over the generated built-in catalog (`pg_operator`, `pg_proc`, `pg_cast`, `pg_type`), the declared
  functions of the structure and the catalog functions of declared extensions. An exact match wins
  (an unknown literal operand of a binary operator is first taken to be of the other operand's type);
  else the candidates that convert implicitly (`pg_cast`, array types element by element); then most
  exact matches, most preferred types in the category of the argument, the category an unknown
  literal takes (the string category if a candidate accepts it, else the one category all share, the
  preferred type of it), and the one type of the known arguments. Polymorphic parameters
  (`anyelement`, `anyarray`, `anynonarray`, `anyenum`, `anycompatible*`) must agree and fix the
  result; a variadic function takes at least one argument for its variadic parameter, a default
  covers trailing ones. An argument the dialect cannot type matches anything, and the call is typed
  only when every candidate that accepts it gives the same concrete result. A result the dialect
  has no model type for (a range, `bpchar`, a pseudo-type) and a call that does not resolve are
  `untyped`; refusing them is PGE-05-3. A declared function with the signature of a catalog one is
  behind it (`pg_catalog` comes first in the search path). Operators: `+ - * / % ^`, `||`, the JSON
  operators and the bitwise and prefix operators (`& | # ~ << >> |/ ||/ @`) all come from the
  catalog; comparison operators are `boolean` (every one of them returns it). Aggregates and
  window functions are catalog functions. `NULLIF` is the type its `=` takes the first argument
  to (modifiers kept when it is the argument's own type).
- Mathematical operators: `& | # << >>` bind as the other operators (`precedence.other`), `|/ ||/ @ ~` are
  prefix operators whose operand is read above that level (`|/ a + b` is `|/ (a + b)`, `|/ a || b`
  is `(|/ a) || b`); `UnaryExpression.operator` holds any of them and the signs. In data flows they
  are `Opaque`: only the signs of a number literal reduce to a constant, and every consumer of
  `UnaryExpression` that reads a number checks for the signs.
- Union resolution (`CASE`, `COALESCE`, `GREATEST`, `LEAST`, set operations, `VALUES`, `ARRAY[…]`):
  `select_common_type` over the same catalog: unknowns take the other type, the first non-unknown
  type is kept unless a later one in the same category is preferred or the earlier one converts to it
  and not the reverse; a different category is untyped where PostgreSQL fails (the `ELSE` of a `CASE`
  comes first). Modifiers stay only when every input has the same type and modifiers, a `NULL`
  argument of `COALESCE` being dropped first; a bare `character` (PostgreSQL's `bpchar`) is untyped.
- Known limits: the `SEARCH` and `CYCLE` columns of a recursive CTE, and columns of table functions
  and `USING` joins of different types, are untyped; a lateral item does not see the items before it.

### Refusals at creation and view columns (ADR 0057 Decisions 2.4 and 2.5, PGE-05-4)

The helper reports what PostgreSQL refuses when it types an expression, as `ExpressionProblem`s the
statement reports with its own prefix: a call with no matching signature is `UndeclaredFunction`
(`function f(integer) does not exist`, 42883), an ambiguous one `AmbiguousFunctionCall`
(`function f(integer, integer) is not unique`, 42725), the same for operators (`operator does not
exist: integer + text`), an explicit cast with no `pg_cast` entry and no input/output conversion
`IncompatibleChange` (`cannot cast type integer to point`, 42846), each with PostgreSQL's hint. A
`RETURN` body whose type has no assignment cast to `RETURNS` is `IncompatibleChange`
(`return type mismatch in function declared to return integer`, 42P13); a bare literal is `text`
there, as in the engine. `tests/native/lexical-forms.ts` checks each against PostgreSQL 18.

A refusal is sure or absent (`refusalOf` in `model/type-resolution.ts`): every argument must be a
base type of the catalog or a bare literal. Enums, composites, domains, ranges and pseudo-types
never refuse, nor does a call of a name that no function has (`resolveCalls` reports it), a
`type(value)` cast, an operator while an extension is declared, or an ambiguity among bare
literals. `resolveCalls` checks arity only; the argument types come from the helper. Views,
`CREATE TABLE … AS`, `RETURN` bodies and `PREPARE` are typed as queries. `CHECK`, default, generated,
index expression and predicate, and partition-key expressions (CREATE TABLE, ALTER TABLE, CREATE
INDEX, EXCLUDE) are typed by the same helper as a column of a query over the table being defined
(its declared columns before it is registered; none for a default), with the same refusals,
reported as `<place>: <message>`. `calls` in `database.ts` does it and skips the schema model for an
expression with no call, operator or cast node. Boolean forms (`IS`, `AND`, `NOT`, `IN`,
`BETWEEN`) type their operands for refusals. Known limit: trigger `WHEN` conditions are still
checked for arity only.

View and materialized view columns are typed by the helper. A column that cannot be typed is
`NotModelledYet` with the cast hint, as for `CREATE TABLE … AS`, unless the statement is already
refused or reads a relation that a later statement declares (a view may precede its tables).
The forms that parse and read untyped before are typed: `name` value functions, set-returning
calls and `type(value)`, functions in `FROM` (outputs, definition lists, `WITH ORDINALITY`,
`ROWS FROM`, `LATERAL`), `USING` and `NATURAL` join columns, system columns, whole-row references,
`jsonb` subscripts, range and multirange operators, field selection on a catalog function's outputs.

**Breaking changes:** a view or materialized view with a column the helper cannot type is
`NotModelledYet` (amends ADR 0054 Decision 6.3); a call, operator, cast or `RETURN` body PostgreSQL
refuses is refused at replay; `OutputRules` gains `tableFunction` and `ExpressionProblem.code`
gains `UndeclaredFunction` and `AmbiguousFunctionCall`. Test fixtures with such columns now cast them
or read them as typed (`extension-language-service`, `enum-literals`, `create-table-as`).

### CREATE TABLE … AS and SELECT … INTO (ADR 0054 Decisions 6 and 7, PGQ-08-2)

- AST: `CreateTableAs` (`codecs/create-table/types.ts`, codec `create-table-as.ts`) with `persistence`
  (`TEMP`, `TEMPORARY` or `UNLOGGED`; `GLOBAL` and `LOCAL` are read and not kept), `columns`, `using`,
  `parameters` (`StorageParameter`, a number, string or word value), `withoutOids`, `onCommit`,
  `tablespace`, `noData` (the default `WITH DATA` is not kept) and `query`: a `Query`, or
  `ExecutePrepared` for `AS EXECUTE`. `SELECT … INTO` is `SelectCore.into` (`IntoClause`; `TABLE`,
  `GLOBAL` and `LOCAL` are not kept). The statement member `TABLE` tries `CreateTableAs` first: it
  fails uncommitted, and the other forms read, unless the head has no element list.
- Placement (`codecs/query/with-placement.ts`): `INTO` stands only in the first core of the query of
  a top-level query statement; elsewhere `SELECT ... INTO is not allowed here`, after a set operator
  `INTO is only allowed on first SELECT of UNION/INTERSECT/EXCEPT`, in `CREATE TABLE AS`
  `CREATE TABLE AS cannot specify INTO`. `INTO` after `FROM` is refused as before.
- Replay (`createTableAs` in `database.ts`): a `QueryStatement` with `INTO` becomes the
  `CreateTableAs` without it (`selectIntoTable`). The query's names are checked as a top-level
  query's (its refusals stop the statement); the columns come from `queryResultTypes` over the
  structure at the statement, temporary tables included, renamed by the column list, nullable, with
  no default or constraint. `DuplicateColumn`, `IncompatibleChange` (`too many column names were
  specified`), `NotModelledYet` (`AS EXECUTE`; a column of an untyped type, with the cast hint; columns
  the helper cannot know), `InvalidTemporaryTable` (`ON COMMIT` on a table that is not temporary; a
  temporary table in another schema). `ON COMMIT DROP` is as for `CREATE TEMPORARY TABLE`;
  `DELETE ROWS` and `PRESERVE ROWS` have no structural effect. `UNLOGGED`, `USING`, `WITH (…)` and
  `TABLESPACE` are table properties as for `CREATE TABLE` (ADR 0056 Decision 2.6; section "Table
  properties"), `WITHOUT OIDS` changes nothing. `IF NOT EXISTS` over an equal table, options
  included, skips the statement.
- Flows (`flowLowering`): a `StructureFlow` with `TableCreated` (every column `Null`), then, unless
  `WITH NO DATA` or the table existed, the flows of `createTableInsert` (`INSERT INTO t SELECT …`,
  the query's `WITH` lifted as in `WITH … INSERT`), lowered once the table exists; all carry the
  statement's location. The data facts are those of that insert (`query` with `WITH NO DATA`).
- A model from `CREATE TABLE AS` equals the model of the equivalent `CREATE TABLE` with the same properties, so code generation
  and diffs see the same table. Tests: `tests/create-table-as-parse.test.ts`,
  `tests/create-table-as.test.ts`.

## Canonical prints of data statements (ADR 0046 Decision 3, DMG-05-1)

`DataStatementUse.print` is the codec encoding of the parsed statement, and core hashes it into the
statement key. Keyword case, whitespace, comments, `TABLE` in `TRUNCATE` and `LOCK`, `AS` before an
alias, the `TRUNCATE` defaults below and parentheses the AST does not keep do not change it, and `encode(decode(print)) === print`
(`tests/data-statement-print.test.ts`, one spelling table per form: `INSERT` values, query, `DEFAULT
VALUES`, `OVERRIDING`, `ON CONFLICT`, `UPDATE [FROM]`, `DELETE [USING]`, `TRUNCATE`, `LOCK TABLE`,
queries). Spellings the
AST keeps print differently: a schema qualifier (`t` vs `public.t`), `ONLY`, `OVERRIDING`, and `JOIN` vs `INNER
JOIN`. A query prints without `ALL` after `SELECT`, `DISTINCT` after a set operator, `*` after a
`TABLE` name or parentheses that change nothing; `TABLE t` and `SELECT * FROM t` print differently.
The identity position copy's literal prints the sequence name without spaces, quoted only where
needed.

Select list, grouping and `WINDOW` (`codecs/query/grouping.ts`, `window.ts`): `GROUP BY ALL` and
`EXCLUDE NO OTHERS` are dropped, `(expr)` is its expression, and a call of a function named `cube` or
`rollup` is parenthesized in `GROUP BY`. An existing window named `partition`, `range`, `rows` or
`groups` is quoted. `windowDefinitionRule` reads `( … )` and is the codec for `OVER (…)`. The `WINDOW`
refusals are parse errors in PostgreSQL's words (`tests/native/windows.ts`). Names: `[schema.]table.*`
covers the `FROM` item of that name (an aliased item has no schema) or is `UndeclaredTable`; a bare
name is an output column first in `DISTINCT ON`, an input column first in `GROUP BY`, and always an
input column in a window.

**Breaking changes:** `AllColumns` gains `schema`; `SelectCore` gains `distinctOn`, `groupByDistinct`
and `windows`, and `groupBy` holds `GroupingElement`s; a `table.*` that names no `FROM` item is now
refused.

Ordering, limit and locking (`codecs/query/order-limit.ts`, `locking.ts`), matching PostgreSQL's
deparse: `LIMIT ALL` and the `ROW`/`ROWS` of `OFFSET` are dropped; `FETCH … ONLY` is the limit and
prints `LIMIT count`, 1 without a count; `WITH TIES` prints `OFFSET … FETCH FIRST count ROWS WITH
TIES`, with `count` in parentheses unless PostgreSQL reads it bare. `USING OPERATOR(op)` without a
schema prints `USING op`, `!=` prints `<>`; the operator is not resolved. Locking clauses print after
`LIMIT`/`OFFSET`. PostgreSQL's refusals are parse errors in its words (`tests/native/query-tail.ts`);
of the aggregates, only built-in ones are known. An `OF` name that is no `FROM` item of its query
level is `UndeclaredTable`, in views too. `LIMIT` and `OFFSET` do not
see their own query's columns. In the language service an `OF` name of an unaliased table refers to
it, and `OF` completes any table. `FOR READ ONLY` is not supported yet.

**Breaking changes:** `Query.limit` and `offset` are expressions, not integer texts; `Query` gains
`withTies` and `locking`, and `OrderTerm` gains `using`.

Relation names, the rule for every statement of the PostgreSQL queries roadmap: `ONLY` is kept per
relation (`ONLY (t)` prints as `ONLY t`) and `*` is not, since descendants are the default. Likewise
`TRUNCATE` keeps `RESTART IDENTITY` and `CASCADE`, and drops `TABLE`, `CONTINUE IDENTITY` and
`RESTRICT`. `UPDATE` and `DELETE` targets do not read `*` yet.

`MERGE` (`codecs/merge.ts`) prints `MERGE INTO [ONLY ]name[ AS alias] USING source ON condition`, then
each `WHEN MATCHED | NOT MATCHED BY SOURCE | NOT MATCHED[ AND condition] THEN action`, then
`RETURNING`. `*` and `BY TARGET` are dropped. `source` is one `FROM` item, never a list. Actions are
`UPDATE SET …`, `DELETE`, `DO NOTHING` and `INSERT[ (target, …)][ OVERRIDING … VALUE] VALUES (…)` or
`INSERT DEFAULT VALUES`, which takes neither a column list nor `OVERRIDING`. `merge_action()` is a
`MergeActionCall` node that only the `RETURNING` list of `MERGE` reads, its subqueries included: the
grammar builds a second expression and query for it. The syntax refusals are at PostgreSQL's
positions (`tests/native/merge.ts`).

A `WHEN` clause after an unconditional one of its kind is a parse error in PostgreSQL's words.

**Breaking changes:** `Statement` gains `Merge`, `Expression` gains `MergeActionCall`, and the
grammar gains `merge` and the `STATEMENT_MERGE` member.

`FROM` items and joins (`codecs/query/from.ts`) print as:

- `[ONLY ]name[ AS alias[ (c, …)]][ TABLESAMPLE method (arg, …)[ REPEATABLE (seed)]]`
- `[LATERAL ](query)[ AS alias[ (c, …)]]`, `VALUES` included
- `left [NATURAL ]JOIN | LEFT JOIN | RIGHT JOIN | FULL JOIN | CROSS JOIN right[ ON expr | USING (c, …)[ AS alias]]`
- `(join) AS alias[ (c, …)]`; without an alias, parentheses stay only around a join on the right
- `item, item[, …]` (`FromList`), looser than `JOIN`

- `[LATERAL ]call[ WITH ORDINALITY][ AS alias[ (c, …)]]`, or `[LATERAL ]call AS[ alias] (name type, …)`
- `[LATERAL ]ROWS FROM (call[ AS (name type, …)], …)[ WITH ORDINALITY][ AS alias[ (c, …)]]`; a
  list written after a one-function `ROWS FROM` moves inside it

A table function is a `TableFunction` node. Its calls are plain `FunctionCall`s: the other forms
PostgreSQL takes there (`coalesce(…)`, `CAST`, `current_date`) are refused, and so is `COLLATE` in a
definition list. PostgreSQL's refusals of definition lists and of `FOR … OF` a function are parse
errors in its words.

**Breaking changes:** `FromItem` adds `FromList`, and its other members are `TableExpression`
(`DerivedTable`, `Join`, `TableFunction`, `TableReference`), which `Join.left` and `right` now hold; `TableReference`
gains `only`, `columnAliases` and `sample`; `Join` gains `alias`, `columnAliases`, `natural` and
`usingAlias`.

### FROM scopes (ADR 0054 Decision 3.2, PGQ-04-1-c)

`model/scopes.ts` is the one name resolution of views, top-level queries and data statements: it
mirrors PostgreSQL's parse namespace. `fromLevel` builds a query level from a FROM item, after the
written table of an `UPDATE … FROM` or `DELETE … USING` (`NameReads.from` in `column-uses.ts`,
`NodeScope` in `data-resolution.ts`). A `Level` holds the items bare names and `*` reach (`items`:
one per comma-list element, a join being one item whose columns are its merged ones, then the
left's, then the right's), the items qualified names reach (`named`), the FROM items this part
cannot reference (`hidden`) and the items a LATERAL reference may not use (`blocked`). An `Entry`
is a relation, a CTE, a derived table, a join (`join`) or one of them under an alias column list
(`renames`); `originsOf` maps its columns to the relation columns they read, for read sets and
renames. `ONLY` reads the table; without it the entry has `descends`, and the reads list every descendant (ADR 0056 Decision 4.3). `outputNames` and `queryColumns` read derived tables, CTEs
and `*` over joins through the same levels. `fromLevel` also returns each item's `sources` (its
derived query, function arguments or relation reference), which `NameReads.lazyFrom` walks for
`readsOf` only when the node reads a column of the item.

The columns of a table function, decided for each of its functions:

1. A column definition list gives them.
2. Else a declared function gives its `RETURNS TABLE` or OUT columns (`columnN` for an unnamed one
   of several), and any other result one column, named by the alias of a function alone, else by the
   function. `record` without OUT parameters is not known, nor are overloads that disagree. A table
   or composite result type would give its columns, but no function can declare one today
   (`UndeclaredType`).
3. Else a built-in function reads `builtinResultColumns` (`model/builtin-functions.ts`):
   `generate_series`, `generate_subscripts`, one-argument `unnest`, `regexp_matches`,
   `regexp_split_to_table`, `string_to_table`, `json[b]_object_keys` (one column),
   `json[b]_array_elements[_text]` (`value`) and `json[b]_each[_text]` (`key`, `value`). Any other
   built-in or extension function is not known. `unnest(tsvector)` reads as the one-column `unnest`.
4. `WITH ORDINALITY` adds `ordinality`; `ROWS FROM` concatenates. One function not known makes the
   whole item's columns not all known, so any column name resolves.

Definition lists are not checked against function results. An undeclared function is refused where
calls are checked (`model/function-calls.ts`).

Parts see what PostgreSQL lets them: a non-LATERAL derived table and `TABLESAMPLE` arguments see
none of the items before them, a LATERAL one and every table function see them, `ON` sees the two sides of its join, and the
written table of a data statement is not for its FROM items. The tables inside an aliased join are
hidden from names but not from `FOR … OF`, which reaches every FROM item of its level; `OF` a join
alias is a parse error, as in PostgreSQL.

Refusals, each PostgreSQL 18's message after the statement (`tests/native/from-scopes.ts`):

| PostgreSQL refusal                                                                                                                                                  | Code                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `table name "t" specified more than once` (the written table counts)                                                                                                | `DuplicateRelation`  |
| `table "x" has 3 columns available but 4 columns specified`, `join expression "j" …`                                                                                | `IncompatibleChange` |
| `invalid reference to FROM-clause entry for table "t". <detail or hint>`, a LATERAL reference across a `RIGHT`/`FULL` join or to the written table                  | `IncompatibleChange` |
| `column reference "a" is ambiguous`, `table reference "t" is ambiguous`, `ORDER BY "a" is ambiguous`, `common column name "a" appears more than once in left table` | `IncompatibleChange` |
| `invalid reference to FROM-clause entry for table "t"` (a name not visible from that part)                                                                          | `UndeclaredTable`    |
| `column "c" specified in USING clause does not exist in left table`                                                                                                 | `UndeclaredColumn`   |
| `column name "a" appears more than once in USING clause`                                                                                                            | `DuplicateColumn`    |
| `TABLESAMPLE clause can only be applied to tables and materialized views`                                                                                           | `WrongObjectKind`    |
| `tablesample method foo does not exist` (any method but `system` and `bernoulli`)                                                                                   | `UndeclaredFunction` |

Ambiguity is refused only when certain: two known columns of the name at the same level, after
PostgreSQL's precedence (merged columns count once; a bare `ORDER BY` or `DISTINCT ON` name is an
output first, and an `ORDER BY` name is ambiguous only when two outputs read different columns; a
`GROUP BY` name is an input first; an outer level only when no inner one has the name). A column
not known (a relation whose columns are unknown, an output PostgreSQL names but the model does not,
such as `count(*)`) makes it uncertain, and it is not refused. In a view, only these reason-bearing
refusals and `FOR … OF` are reported, against the whole document's columns; plain undeclared
columns stay unchecked there. A rename does not rewrite a `NATURAL` join over the table, a `USING`
join on the column, or a `*` over a join with merged columns, an alias column list or an unnamed
item (`unsupported`).

**Breaking changes:** `model/column-uses.ts` no longer exports `fromItemEntries`, `ColumnsOf`,
`Entry`, `UnresolvedName`, `relationOfKey` or `systemColumns` (they are in `scopes.ts`);
`DataResolution.entriesOf` is `scopeOf`, and `readsOf` takes a `NodeScope`.

## Data flow lowering (ADR 0048)

`toDataFlow` runs `toDatabaseSchema`'s replay and lowers each statement from the structure at it
(`src/model/data-flow.ts`).

- Structure: `TableCreated`, `TableDropped` (also temporary tables at `COMMIT` with
  `ON COMMIT DROP`), `TableRenamed`, `ColumnAdded`, `ColumnRenamed`, `ColumnDropped`,
  `ColumnConverted`, `TypeDropped`, `ColumnRecomputed` for `SET EXPRESSION` and
  `ColumnMaterialized` for `DROP EXPRESSION`. Other statements have no step. Columns hold their
  literal default or `Null`; identity and bare `nextval` (serial) columns hold an implicit `Convert`
  of the `identity` call; other expression and generated values are `Opaque`, except a
  generation that is an unqualified reference to another column of the same type, which is that
  `Column` (the tail copy of ADR 0047 Decision 6; across types the assignment cast stays `Opaque`). With
  `OVERRIDING USER VALUE`, identity columns of an `INSERT` hold their default whatever is supplied.
- Generated columns are marked in `TableCreated` and `ColumnAdded` with the table's columns their
  expression reads (`generatedReads`, `src/migration/type-change.ts`); `ColumnRecomputed` carries
  the new expression's reads, none for the phase 6a release `NULL::type`.
- `ALTER COLUMN … TYPE`: `Column` when the type is unchanged, `Convert` for no `USING`, `c::T` or
  the enum form `c::text::T`, the ADR 0042 fallback `Case` only as `typeChangeAction` writes it,
  else `Opaque`. `Convert` is `implicit` for no or a bare `USING`, `explicit` for a cast.
  `typeChange.conversionKind` expects `explicit` exactly when `typeChangeAction` writes `USING`, and
  `implicit` otherwise (generated columns).
- Data statements: a written column is `Opaque` over the reads of its value, except as below; an
  insert's omitted columns hold their default. Rows are `Filtered` by a `WHERE` and `MayMultiply`
  with `USING` or a join. A subfield or subscript target writes its column `Opaque` over the values'
  reads, the subscripts' and, for `UPDATE` and `DO UPDATE`, the old value. A row-value `SET` gives
  each column its element, lowered as a single `SET`; `= (subquery)` is `Opaque` over the subquery's
  reads. Rows are `Opaque` for `ON CONFLICT`, `DISTINCT [ON]`, grouping (grouping
  sets, `ROLLUP` and `CUBE` included), a `WINDOW` clause, `LIMIT`, `OFFSET`, `FETCH`, `SKIP LOCKED`, recursive CTEs, compounds, views as sources, and result columns calling a function that is not known to be scalar.
- `WITH` (ADR 0054 Decision 4.1, `inlinedCtes` in `src/model/derived-tables.ts`): the lowering reads
  each reference to a CTE as the derived table of its query, so the rules below apply to it;
  `MATERIALIZED` changes nothing. A recursive CTE (one that reads itself under `RECURSIVE`) keeps
  its `WITH` in that derived table, which nothing places: `Opaque` rows. What the statement reads is
  as written, unreferenced CTEs included. This replaced the rule that any `WITH` made the rows of an
  `INSERT … SELECT` `Opaque` (no test or corpus expectation held it). A placed derived table keeps
  its column names, so a chain of CTEs or derived tables lowers.
- Data-modifying CTEs (ADR 0054 Decisions 4.2 and 4.3): `resolveDataStatement` resolves each as the
  same statement over the CTEs before it, or over all the others under `RECURSIVE` (`partCtes` in
  `src/model/query-nodes.ts`, used by `flowLowering` too); its reads and writes join the statement's, and
  `DataFacts.parts` (core `DataStatementPart`) lists its kind, target and overwrites, which finalize
  asks about one by one (kind and target of the use stay the statement's). Name checks see the
  structure before the statement. `flowLowering` gives the CTEs' flows first, in `WITH` order, then
  the statement's, each `MERGE` with its own `disjointGroup` (its position in the `WITH`); core's
  same-table rule makes two parts writing one table `opaque`. A reference to a data-modifying CTE
  is placed as `carriedWrite` (`src/model/cte-sources.ts`): for `DELETE` and `UPDATE`, the query of
  its target, `FROM` or `USING` and `WHERE` whose `RETURNING` columns are the assigned value (`new`,
  unqualified) or the column before the statement (`old`, `DELETE`). In a `DELETE`, `new` (or the new alias)
  carries NULL, as PostgreSQL 18 returns. `INSERT`, `MERGE`, `WHERE
  CURRENT OF`, a column set to `DEFAULT` or to a subfield, a subquery in `RETURNING` and a `*`
  beside several `FROM` items have no exact carry: the source is `opaque` (as a recursive CTE).
  Harmless overwrites are per statement, so a CTE's overwrites always ask.
- Recursion refusals are PostgreSQL's words under `IncompatibleChange` (`src/model/recursion.ts`);
  `WITH RECURSIVE` before `MERGE` is a parse error. A data statement checks its CTEs first, as a
  query of their own.
- `FROM` items (ADR 0054 Decision 3.3): alias column lists, `USING … AS` and aliased
  joins lower as the table or join they name; a table with descendants read without `ONLY` (or with `*`) is a `UNION ALL` of itself and each descendant, rows `Opaque`, sources every table (`fromSources`, `descendsIn`); `ONLY` and a table without descendants lower as before; a comma list or `NATURAL` join is a join
  (`MayMultiply`). `TABLESAMPLE`, table function, `ROWS FROM` and `LATERAL` rows are `Opaque` (a scalar subquery is an
  expression, not a `FROM` item, and does not count).
- The reads of one value or condition (`DataResolution.readsOf`, decision 2026-12-11, PGQ-04-3). A
  node reads the columns it references. For each `FROM` item one of those columns reaches, it also
  reads what that item's values come from: for a relation, the column itself (and for a view,
  everything its query reads, followed as `onTable` follows it); for a derived table (a CTE placed
  as one included), everything its query reads; for a table function, everything its arguments
  read. A `FROM` item the node does not reference, a join's `ON` condition and `TABLESAMPLE`
  arguments are not its reads. They choose or match rows, and the rows' shape (`Filtered`,
  `MayMultiply`, `Opaque`) already tells that; they do not give values. So in
  `UPDATE z SET k = t.a FROM t JOIN u ON t.b = u.d` the value is `Opaque` over `t.a` alone, as
  before PGQ-04, and in `INSERT INTO z (k) SELECT t.a FROM t JOIN u ON t.b = u.d` it is `Opaque`
  over `t.a` alone. In `UPDATE z SET k = d.p FROM (SELECT a AS p FROM t WHERE t.b > 0) AS d` it
  stays `Opaque` over `t.a` and `t.b`. Why: a `FROM` item's own reads are not the node's (review of
  PGQ-04). Skipping the `FROM` level entirely is unsound, because it loses the columns that a
  derived table, a placed recursive CTE, a table function or a view computes from. Reading the
  whole body of each referenced item is sound and keeps the outcomes the existing tests hold. Reads
  per output column of a derived query are not computed. The statement's own reads (`facts.reads`,
  `sourceReads`) and its refusals still walk every part of its `FROM`.
- Derived tables (`placedQuery` and `placedSource` in `src/model/derived-tables.ts`, the helper for
  CTEs too): the query is placed where it is read, so its `FROM` becomes the outer one, its columns
  replace the references to them and its `WHERE` joins the outer one. This needs a single `SELECT`
  or `TABLE` without `LATERAL`, `WITH`, `LIMIT`, `OFFSET`, `SKIP LOCKED`, grouping, `DISTINCT`,
  windows or non-scalar calls, and an outer query without grouping, `DISTINCT`, windows or, when it
  names columns, subqueries. `SELECT *` over `(VALUES …)` without a `WHERE` inserts as
  `INSERT … VALUES`. Anything else, `VALUES` elsewhere included, makes rows `Opaque` and leaves
  values `Opaque` over their reads (a top-level cast stays a `Convert`). A derived table beside
  other `FROM` items is not placed: the join is `MayMultiply`, or `Opaque` when its query does not
  lower.
- Queries: one `DataFlow` with `write: "none"`, the query's reads, rows as for the query of an
  `INSERT`, and no cost. `TABLE name` lowers as `SELECT * FROM name`, also in an `INSERT`.
- Calls that may write (decision 2026-12-11, review of the PostgreSQL queries roadmap). A data
  statement (a top-level query included) that calls a declared or external function whose
  volatility is absent or `VOLATILE` may write any table: its function body is not modelled. Every
  flow of the statement gets `sideWrites: "every table"`, and its `DataStatementUse` gets
  `writes: "every table"` and `overwrites: "every column"`, so finalize asks core's existing "could
  not be resolved and may write or delete anything" question. This applies ADR 0048's settled D2
  rule (an unmodelled function body that runs writes every table, as for trigger functions), ADR
  0046's rejected alternative (a statement whose effect is unknown is treated as writing and
  deleting everything) and ADR 0054 Decision 1.3. A call of an `IMMUTABLE` or `STABLE` function
  keeps the existing lowering (reads every table, no side write), because PostgreSQL refuses data
  changes inside a non-volatile function. The calls looked at are those `callsDeclared` sees: the
  statement as written (every clause, CTEs and `RETURNING` included) and the queries of the views
  it writes through. Calls reached through views it reads, column defaults and constraints are not
  followed.
- ADR 0048 Decision 7 (4): a single `SELECT` not from one table (or grouped, aggregated, `LIMIT`ed)
  lowers only its top-level casts, with no row in scope. A column a `DO UPDATE` assigns is a `Case`
  of the inserted and updated values (`upsertValue` in core): `excluded.c` adds nothing, and casts to
  one type merge into one explicit `Convert`. The sequence value above is also the column's
  `defaults` entry.
- Conditions (ADR 0048 Decision 7, `src/model/data-flow-values.ts`): the `WHERE` of `UPDATE` without
  `FROM`, `DELETE` and `INSERT … SELECT` from one table lowers to `IsNull`, `Compare`, `And`, `Or`
  and `Not`; any other predicate is an `OpaqueCondition`. So is a comparison of a column whose
  collation is not `C`, `POSIX` or `default`, which may be nondeterministic.
- Values (ADR 0048 Decision 7) are lowered for `UPDATE` without `FROM`, `INSERT … VALUES`,
  `INSERT … SELECT` from one table and column defaults: columns, `NULL`, literals, casts, `CASE`, the
  clock values and the functions below; anything else is `Opaque`. Several `VALUES` rows with
  different values are a `Case` on unknown conditions.
- Clock values (ADR 0049 E4): `CURRENT_DATE` (`date`), `CURRENT_TIME` (`timetz`),
  `CURRENT_TIMESTAMP` and `now()` (`timestamptz`) are a volatile `Call` under a `Convert` to its own
  type, which states the domain. Core does not know the call, so its NULL is "maybe".
- Casts: `CAST` and `::` are explicit `Convert`s. An assigned non-constant of another type is an
  implicit one when an assignment cast exists (`assignable`, `src/migration/casts.ts`), else `Opaque`
  (text into an enum). The failure is `garbage` when `silentlyAlters` says the conversion may
  truncate, round or drop a part (also `timestamp` into `date`, an integer into `boolean`, a float or
  float array into text, which `extra_float_digits = 0` rounds), else `error`.
- A bare `character` is `character(1)`: the parser canonicalizes it, so `'abc'::character` truncates
  silently (`garbage`, domain `maxLength` 1) and a column declared `character` holds one character.
  A bare `bpchar` is refused by the parser, so no unbounded `character` reaches the lowering. `json`
  into `jsonb` is `garbage`, since `jsonb` drops duplicate keys and reorders keys; `mayError` is set
  because `lossless` is false.
- Domains: a `Literal` states exactly its value and a `Convert` its target type's domain
  (`resolveColumnType`; `varchar(n)` and `character(n)` have `maxLength`). A string longer than its
  column beyond trailing spaces stays that text, which never fits. Writing flows with a target carry
  `domains`, with the target `table` as at the statement, unless a `BEFORE` row trigger fires on the
  write.
- Labels (`class`, `columnTypeDomains` in `src/semantic/column-type.ts`) separate types of one kind:
  `postgresql:time`, `timetz`, `timestamp`, `timestamptz`, `jsonb` (`json` has none), `uuid` (text,
  `maxLength` 36) and `interval`. Time, timestamp and interval types state `fractionalDigits` (the
  modifier, else 6). `interval` stays `opaque`, with its codegen warning, but its label makes it a
  domain here. A time or timestamp literal states its own digits.
- Non-finite values (`nonFinite`, [ADR 0052](../../docs/adr/0052-type-limits.md) Decision 4, probe
  P4 on PostgreSQL 18, the supported server): `real`, `double precision` and bare `numeric` store
  `NaN`, `Infinity` and `-Infinity`; `numeric(p)` and `numeric(p, s)` store `NaN`; integers none. A
  numeric literal carries none.
- Functions, as core's function table names them:

  | PostgreSQL                             | Core               | Operands        |
  | -------------------------------------- | ------------------ | --------------- |
  | `lower`, `upper`                       | the same           | text            |
  | `btrim`, `ltrim`, `rtrim`              | `trim`, the same   | text            |
  | `substr`, `"substring"(s, start[, n])` | `substr`           | text, `integer` |
  | `length`, `char_length`                | `length`           | text            |
  | `\|\|`                                 | `concat`           | text            |
  | `CASE`, `COALESCE`, `NULLIF`           | `Case`, the others | one base type   |

  Constants of `CASE`, `COALESCE` and `NULLIF` take the base type, and a length or precision stays
  only when every result has it. The key-word syntax of `trim(…)` and `substring(…)` does not parse.

- Two signature wrappers add what core's table cannot know, as implicit `Convert`s that cannot fail:
  the argument of `lower` and `upper` is converted to unbounded `text`, since full case mapping can
  lengthen a value ([probes](#collations-adr-0048-d5)); the result of `length` and `char_length` is
  converted to `integer`, which gives it that domain.
- A literal is stated only when the column type prints it back as written (`statesValue`,
  `src/migration/type-change.ts`): integers, floats (at most 6 significant digits for `real`, 15 for
  `double precision`) and `numeric` (at its scale) as plain decimals,
  `boolean`, text types (`character` at its full length), enum labels, `json`, and `date`, `time`
  and `timestamp` in ISO output form, and `uuid` in lowercase hyphenated form. Arrays, `jsonb`,
  zoned times, `interval` and extension types are never stated.
- An explicit cast over an operand that is not lowered is still an explicit `Convert`, over `Opaque`
  (`from` "unknown", `garbage`, `mayError`). In `UPDATE … FROM` only a top-level cast is lowered, with
  no row in scope; every other value is `Opaque` (ADR 0048 Decision 7).
- `update` flows carry the declared `defaults`, lowered as omitted insert values.
- `UPDATE … FROM` is `Filtered` when each table of the `FROM` is matched once (`matchesOnce`):
  equalities cover every column of its primary key, a unique constraint (neither `DEFERRABLE`) or a
  unique index (not partial, on expressions, or with a collation or operator class) with the target
  row or tables already matched. The equalities are the `=` conjuncts of the `WHERE` and the `USING`
  or `NATURAL` columns (in a `LEFT` join, only toward the right side). The `FROM` may be tables,
  comma lists and `INNER` or `LEFT` joins with `USING` or `NATURAL`, or one derived table over them;
  `ON`, `CROSS`, `RIGHT` and `FULL` joins and views are `MayMultiply`, as is `DELETE … USING` a join.
  An equality does not count when PostgreSQL may compare otherwise than the key: a float against a
  non-float key, `character` against a text key, another type against a temporal key, a collation
  that may be nondeterministic and is not the key's, a subquery, an SQL value function or a function
  not known to be scalar.
- `reads` is `every table` and rows `Opaque` when columns cannot be enumerated or a declared
  function is called.
- `sideWrites` (ADR 0048, D2): `every table` when a declared trigger fires (functions are not
  modeled; `UPDATE OF` by assigned column, an upsert also updating), else the child tables of the
  `ON DELETE` (for `DELETE` and `TRUNCATE`) and `ON UPDATE` actions other than `NO ACTION` and
  `RESTRICT`, followed through what those writes fire.
- `TRUNCATE` gives one `truncate` flow per truncated table (list order, then cascade order), each with
  its `target` and the statement's index; `sideWrites`, triggers and costs are those of that table.
  `RESTART IDENTITY` and `CONTINUE IDENTITY` give the same flows. PostgreSQL parses no standalone
  query.
- `MERGE` gives at most one `update`, one `delete` and one `insert` flow, in that order, all with
  `disjointGroup: 0`; `DO NOTHING` gives none.
  - Rows of `update` and `delete` are `Filtered` by an `OpaqueCondition` over `ON` and every `AND`
    condition (and the `WHERE` of a written view). They never multiply.
  - An updated column is a `Case` over the `UPDATE` actions that assign it, in clause order, else
    the column. A `WHEN MATCHED` value is lowered as in `UPDATE … FROM`, a `NOT MATCHED BY SOURCE`
    one as in `UPDATE`. `defaults` as for `UPDATE`.
  - Each `INSERT` action is lowered as `INSERT … SELECT` from the source, a `DEFAULT` value leaving
    its column out; several are a `Case` per column, or the value they all store. Rows are the
    source's, filtered: `MayMultiply` and `Opaque` stay.
  - `sideWrites`, triggers and domains are those of the corresponding write. Into a view written by
    triggers, each flow has no `target`.
- Guards: an insert into `pg_temp."__uncutsql_drop_guard"` is a `drop` or `type_change` guard only
  when `dropGuardInsert` or `typeChangeGuardInsert` (`src/migration/encode.ts`) writes the same
  statement. A type-change guard is matched against the next retype of its column.

- `LOCK TABLE <table> IN ACCESS EXCLUSIVE MODE` written as `lockTableSql` writes it (a qualified
  name, the form before a guard) is a `StructureFlow` with no step; any other lock is a `write:
  none` data flow.

Costs (ADR 0049 Decision 7, `src/model/data-flow-costs.ts`). Temporary tables cost nothing.

- `Rewrite`: `ALTER COLUMN … TYPE`, unless the type is unchanged, or the conversion has no `USING`
  beyond the column or its cast and is `binaryCoercible` (`varchar(n)` to a wider `varchar` or
  `text`, `text` to unbounded `varchar`); `SET EXPRESSION`; `ADD COLUMN` with an identity, a stored
  generation or a volatile default (`serial` included). A default is volatile when it calls a
  function other than a short list of built-ins (`now`, `lower`, …) or a declared `IMMUTABLE` or
  `STABLE` one.
- `Scan`: `not null` for `SET NOT NULL` and for an added `NOT NULL` column without a default;
  `check`, `unique` (also `CREATE UNIQUE INDEX`) and `foreign key` for added constraints (`NOT
  VALID` does not parse); `guard` for the generated guards.
- `IndexBuild`: `CREATE INDEX` and added primary keys and `UNIQUE`s.
- `Lock`, one per table at its strongest mode: `ACCESS EXCLUSIVE` for `ALTER TABLE`, `DROP TABLE`,
  `DROP INDEX`, `DROP TRIGGER`, the generated `LOCK TABLE`, and on the table referenced by a dropped
  foreign key; `SHARE ROW EXCLUSIVE` for `ADD FOREIGN KEY` (both tables), the table referenced by a
  new foreign key and `CREATE TRIGGER`; `SHARE` for `CREATE INDEX`. `CONCURRENTLY` forms and data
  statements, an authored `LOCK TABLE` included, report none.
- `TriggersFire`: the declared triggers behind `sideWrites`, also on tables reached through
  foreign-key actions; `TRUNCATE` fires only truncate triggers.

### Calls a statement runs (ADR 0061 Decision 8.2, PGO-07-4)

`runCalls` (`model/data-resolution.ts`) is the one helper that collects every call a data statement runs; `DataResolution.calls` carries them and `callsVolatileDeclared` reads them (`dataFlow` and `refreshFlows` in `model/data-flow.ts`). They are:

- the statement as written, and the queries of the plain views it reads (recursively) or writes through; a materialized view's query is not run by a read;
- the column defaults an `INSERT`, a `MERGE … INSERT`, `ON CONFLICT DO UPDATE` and `DEFAULT` in a `SET` fill: the columns the statement omits or sets to `DEFAULT` (without a column list, those past the first `VALUES` row, all of them for a query source). A view column default (Decision 4.3) replaces the table's; a domain default fills when the column has none;
- for `INSERT`, `UPDATE` and `MERGE`, on each written table (descendants and the base table of a view included): table and column `CHECK` constraints, generated column expressions, and the `CHECK` constraints of the domains of the column types. PostgreSQL refuses a generated column that calls a non-`IMMUTABLE` function, so no test can show a volatile one;
- for a call of a declared aggregate, its support functions (`SFUNC`, `FINALFUNC`, `COMBINEFUNC`, `SERIALFUNC`, `DESERIALFUNC`, `MSFUNC`, `MINVFUNC`, `MFINALFUNC`), not the aggregate's own volatility: a declared one by its volatility, a built-in one by the built-in catalog, one found in neither as volatile;
- foreign-key actions (PGO-07-7): `foreignKeyActions` (`model/partition-foreign-keys.ts`, shared with `sideWrites`) walks the child writes of an `UPDATE`, `DELETE` or `MERGE`, recursively; on each rewritten child (`ON UPDATE` actions, `ON DELETE SET NULL` and `SET DEFAULT`) the table, column and domain `CHECK` constraints and generated columns count, and `SET DEFAULT` adds the defaults of the set columns. A deleted child adds none but is walked on.
- `REFRESH MATERIALIZED VIEW`: the stored query, unless `WITH NO DATA`.

A volatile call among them gives `sideWrites`, the told `writes` and `overwrites` "every table". `callsDeclared`, which makes `reads` "every table", stays on the statement as written (and the views written through), so a `STABLE` or `IMMUTABLE` call reached another way keeps today's flows. PGO-09 (rule actions) and PGO-10 (policies) extend `runCalls`. Tests: `tests/data-flow.test.ts`.

**Breaking changes.** More flows become "may write anything": a statement whose view, default, `CHECK`, domain `CHECK` or aggregate support function is volatile. A call of a declared aggregate no longer counts as volatile by itself: its support functions decide, so one with `STABLE` or built-in immutable supports now gives no side writes.

## Collations (ADR 0048 D5)

`tests/native/collations.ts`, PostgreSQL 18.7.

| Probe                                                                    | Result                      |
| ------------------------------------------------------------------------ | --------------------------- |
| `'a' = 'A'`, precomposed `é` = decomposed, under `default`, `C`, `POSIX` | false, false                |
| The same under a nondeterministic ICU collation (`und-u-ks-level2`)      | true, true                  |
| The same under the default of a database with that ICU locale            | false, false: deterministic |
| `varchar(3)`, 3 then 4 multibyte characters, under each collation        | accepted, `22001`           |
| `upper('ß')`, `lower('İ')` under `und-x-icu`                             | 2 characters each           |
| `upper('ß')` under `C`                                                   | 1 character                 |

## Fit differential tests (ADR 0048 Decision 9)

`tests/native/fit-differential.ts` compares `domainOf` + `fitsInto` of the lowering
(`tests/fit-verdict.ts`) with PostgreSQL for `UPDATE t SET w = <expression>`.

- Each seed row runs alone in a rolled-back transaction, under two settings sets of `DateStyle`,
  `IntervalStyle` and `extra_float_digits`: `ISO, MDY`, `postgres`, `1` and `SQL, DMY`,
  `sql_standard`, `0`.
- A row is an error (its SQLSTATE), `kept` (the stored value, cast back to the type of the
  expression, is the expression's value; `bpchar` for a `character(n)` target, the text for `json`)
  or `changed`.
- `Fits` changes no row, `NeverFits` keeps none, and `MayNotFit` has a row not kept unless the case
  is marked conservative. A loss inside the expression (`v::numeric(6,2)`, `v::uuid` of an uppercase
  text) is not observed.
- The sets leave `TimeZone` at the server's default. `timestamp with time zone` into
  `timestamp without time zone` stores the session's local time, which the same session reads back
  as the same instant (except in a repeated hour), so that case is conservative.

| Family              | Example                                   | Verdict, outcome          |
| ------------------- | ----------------------------------------- | ------------------------- |
| Formatting          | `double precision` into `text`            | may not fit, changed at 0 |
| Collations          | `upper(v)` of `ßß` into `varchar(3)`, ICU | may not fit, `22001`      |
| `NULL`              | `NULL` into `NOT NULL`                    | never fits, `23502`       |
| Numeric edges       | `bigint` out of range into `integer`      | fits, `22003`             |
| Timestamp into date | `04:05:06` into `date`                    | may not fit, changed      |
| Enums               | `'maybe'` into an enum                    | may not fit, `22P02`      |
| `character(n)`      | `'abc'` into `character(2)`               | never fits, `22001`       |
| `varchar`           | 51 characters of `varchar(255)` into 50   | may not fit, `22001`      |
| Fractional seconds  | `timestamp(6)` into `timestamp(0)`        | may not fit, changed      |
| Time zones          | `time with time zone` into `time`         | may not fit, changed      |
| `jsonb`             | `json` with duplicate keys into `jsonb`   | may not fit, changed      |
| `uuid`              | an uppercase literal into `uuid`          | may not fit, changed      |

Where core asks the [fit guard hook](#fit-guard-answers-adr-0049-decision-2), the same cases check
its answer (ADR 0049 Decision 6): no row changes under `NoGuardNeeded`, and a row changes under
`NoGuardPossible` unless the case says why none can. No case gets `Guard`.

Known false refusals: a numeric literal that the column type does not print back is an unknown value,
so `1e2` into `integer`, `1.5` into `numeric(6,2)`, `-0.0` into `numeric`, and `1e300` or
`9007199254740992` into `double precision` are refused although the engine keeps them.

## Fit guard answers (ADR 0049 Decision 2)

`src/fit-guard.ts`. **No reason gets `Guard`**: PostgreSQL enforces every column domain, so a stored
value never shows a misfit. No fit guard is written, and `select` is not read.

The reason is NULL or "it may be …, and the column holds …"; the answer follows what assigning the
value does. `NoGuardPossible` names the coercion.

| Value into column                                                                            | Answer   | Engine                                      |
| -------------------------------------------------------------------------------------------- | -------- | ------------------------------------------- |
| NULL into `NOT NULL` or a primary key                                                        | needed   | `23502`                                     |
| integer or `numeric` beyond the range or precision                                           | needed   | `22003`                                     |
| text into an enum, `uuid`, `boolean`, `json`, `bytea`; no cast                               | needed   | `22P02` for a literal, else `42804`         |
| text longer than `varchar(n)` or `character(n)`, not by spaces                               | needed\* | `22001`                                     |
| text longer than the length by spaces only                                                   | possible | cuts them                                   |
| `numeric` with more fractional digits than the column's scale                                | possible | rounds                                      |
| `numeric` or float into an integer type (not `numeric(p,0)`)                                 | possible | rounds                                      |
| integer, `numeric` or float into a float type that does not hold it                          | possible | rounds                                      |
| float into `numeric`                                                                         | possible | keeps 6 or 15 significant digits            |
| time, timestamp or interval with more fractional digits                                      | possible | rounds                                      |
| `timestamptz` into `timestamp`; `timestamp` or `date` into `timestamptz`                     | possible | follows the session's `TimeZone`            |
| `timetz` into `time`; `time` into `timetz`                                                   | possible | drops the offset; adds the session's        |
| timestamp into `date` or a time type; `interval` into `time`                                 | possible | drops the date, the time of day or the days |
| `json` into `jsonb`                                                                          | possible | keeps the last duplicate key, reorders      |
| float (or an array of floats) into a text type or `citext`                                   | possible | the text follows `extra_float_digits`       |
| date, timestamp, interval or `bytea`, reached only through a value of which nothing is known | possible | the text follows session settings           |
| any value into another extension type                                                        | possible | its casts are not modeled                   |
| a column the flow does not state                                                             | possible | unknown                                     |

\* "needed" only when no silent row applies: a bound that allows longer text also allows trailing
spaces, so `varchar(255)` into `varchar(50)` is `NoGuardPossible`.

- A value of which nothing is known (`anything`) gets every silent row that some built-in type
  reaches in the column's type (for an array, its element type): `NoGuardNeeded` for enums, `uuid`,
  `boolean`, `bytea` and `json`.
- Core asks about arrays and extension types only for NULL, as their columns hold `anything`.
- The lowering calls date, timestamp, interval and `bytea` into any text type `Fits`, a too-short
  `varchar(n)` or `character(n)` failing loudly with 22001, so core does not ask about them.
- Identity and `serial` values are `Opaque`: an authored `INSERT` that omits such a column is asked
  about an unknown value, which an integer column refuses.
- A generated `timestamp(6)` → `timestamp(0)` type change is caught by ADR 0042: it is `may_lose`,
  with the loss guard `at::timestamp(0) <> at` before the `ALTER`.

## Expand and contract probes (ADR 0047 Decision 2)

`tests/native/expand-contract.ts`, PostgreSQL 18.7. Placements are in the
[ADR amendment](../../docs/adr/0047-migrate-answer-and-expand-fill-contract.md#decision-2--draft-layout).

| Probe                                                      | Result                                    |
| ---------------------------------------------------------- | ----------------------------------------- |
| Stored generated column added over a relaxed column        | `NULL`, recomputed by the fill's `UPDATE` |
| The same with `NOT NULL`, or an expression that raises     | `23502`, `22012`                          |
| Existing generated column (stored, virtual), input renamed | follows the rename                        |
| `SET EXPRESSION` to a still empty column, `NOT NULL`       | `23502`                                   |
| Drop of a column a generated column reads                  | `2BP01`                                   |
| `PRIMARY KEY` over an unfilled column                      | `23502`                                   |
| Second primary key                                         | `42P16`                                   |
| `DROP NOT NULL` on a primary key column                    | `42P16`                                   |
| After `DROP CONSTRAINT` of a primary key                   | columns stay `NOT NULL`                   |
| Drop of one column of a composite primary key              | the key is dropped without `CASCADE`      |
| Foreign key, referenced or referencing column renamed      | follows the rename                        |
| New foreign key to a column without a key                  | `42830`                                   |
| Fill remapping values under the old foreign key            | `23503`                                   |
| Drop of the referenced key or column                       | `2BP01`                                   |
| New foreign key under the old one's name                   | `42710`                                   |
| Drop of the referencing column                             | the foreign key is dropped with it        |

## Down tail re-creation probes (ADR 0047 Decision 6)

`tests/native/tail-recreation.ts`, PostgreSQL 18.7; the introspection probe is
`libs/postgresql-driver/tests/tail-recreation.native.test.ts`. The copy is `RENAME COLUMN` to
`__uncutsql_old_c`, `ADD COLUMN c … GENERATED ALWAYS AS (__uncutsql_old_c) STORED`,
`DROP EXPRESSION`.

| Probe                                                                | Result                                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Copy of scalar, collated, `jsonb`, array, enum and domain columns    | values identical, no type refused                                   |
| `UPDATE` and `UPDATE OF` triggers during the copy                    | none fires                                                          |
| `ADD GENERATED … AS IDENTITY` on a nullable copy                     | `55000`                                                             |
| `setval` of the new identity sequence from the old one               | next value continues                                                |
| Name of the new identity sequence                                    | `t_c_seq1`; `t_c_seq` if old renamed                                |
| `NOT NULL` or primary key on the copy, old `NOT NULL` still there    | constraint named `t_c_not_null1`                                    |
| The same after `DROP NOT NULL` on the temporary column               | `t_c_not_null`                                                      |
| Incoming foreign keys re-created on a copied primary key or `UNIQUE` | validated and enforced                                              |
| Introspected column order after the tail re-creation                 | the parent's                                                        |
| Column numbers after dropping the temporary columns, then a rebuild  | holes, then contiguous from 1                                       |
| Drop of a temporary column an `UPDATE OF` trigger or a view names    | `2BP01` until dropped or replaced                                   |
| Drop of a temporary column a generated column reads                  | `2BP01` until `SET EXPRESSION`                                      |
| Drop of a temporary column a policy names                            | `2BP01`; the transaction rolls back                                 |
| Column grant                                                         | stays on the old column, dropped with it; phase 12e grants it again |

## Folded fit guard probes (ADR 0049 Decision 5)

`tests/native/folded-guard.ts`, PostgreSQL 18.7; the allowlist check is
`libs/postgresql-driver/tests/folded-guard.test.ts`. A `text` column becomes `integer` through
`ALTER COLUMN … TYPE … USING` and through `ADD COLUMN … GENERATED ALWAYS AS (…) STORED`, with the same
results.

| Candidate                                                 | With a row that does not fit                                      | Names the column     | With every row fitting | Static replay |
| --------------------------------------------------------- | ----------------------------------------------------------------- | -------------------- | ---------------------- | ------------- |
| `ELSE (v::text \|\| 'x')::integer`                        | `22P02` `invalid input syntax for type integer: "12abcx"`         | no (shows the value) | applies                | accepts       |
| `ELSE (v::text \|\| ' does not fit public.t.v')::integer` | `22P02`, the concatenated text                                    | yes, in that text    | applies                | accepts       |
| `ELSE 'x'::integer`, `('x'::text)::integer`, `1 / 0`      | `22P02`, `22P02`, `22012`                                         | no                   | fails, empty table too | not probed    |
| `CHECK … NOT VALID`, `VALIDATE`, then the conversion      | `23514` `check constraint "<name>" of relation "t" is violated …` | yes, in the name     | applies                | accepts       |

- Every error aborts the transaction (`25P02` until `ROLLBACK`), which restores rows and structure.
  No candidate leaves anything in the final schema; the `CHECK` is dropped before the conversion.
- The driver's script allowlist accepts the non-constant and `CHECK` scripts.
- A `NULL` value raises nothing: `NULL || 'x'` is `NULL`, which is written, and a `CHECK` passes.
- A generation expression must be immutable: `timestamptz::text` is refused (`42P17`).
- `VALIDATE` is a scan of its own, besides the conversion's.
- Static replay accepts the `CHECK` form since PGT-05-2: the parser reads `NOT VALID` and
  `VALIDATE CONSTRAINT`.

## Expand, fill and contract layout (ADR 0047)

A migration with `DatabaseMigration.migrations` (a table, column or enum label removal answered `migrate`) or a
`TypeChangeAnswer` with `migrate` is split in two lists inside `lowerMigration`; without them both are
the same list and the output is unchanged. `MigrationPlan.phases` tells `encodeMigration` where the
comments go. Helpers are in `src/migration/phases.ts`.

- **Expand**, in this order: drop guards, schemas, extensions, temporary table renames, temporary
  type renames, enum changes, renames of tables, temporary column renames, renames of columns and sequences, new
  sequences, new and replaced functions, relaxed columns, relaxed tables, new views.
- **Contract**: everything else, in the usual order. Statements usually written before the renames
  use the new names. Constraint renames, sequence parameter changes and recreated functions are
  here. `SET EXPRESSION` of a generation that read a removed column comes before the column drops.
- **Relaxed** columns keep default, generation and identity (with its `NOT NULL`). `SET NOT NULL`,
  keys, `CHECK` and foreign keys follow in contract, for new tables too.
- **Views.** A new view is in expand unless it is materialized, re-created, calls a recreated
  function, or reads a relation whose columns contract drops or retypes, that gets its primary key
  in contract, or that is a contract view.
- **Retype.** A column retyped with `migrate` is lowered as a removal of the old column and an
  addition of the new one, not as `ALTER COLUMN … TYPE`: relaxed `ADD COLUMN` in expand; in
  contract the old column's drop, then the new column's restrictions. Keys, foreign keys (those of
  dropped tables too), `CHECK`, indexes, views, triggers and comments on it are dropped and created
  again. No ADR 0042 guard. Conversions that are refused without `migrate` (no assignment cast, or
  a generated column reading the column) ask no question, so they stay refused.
- **Position** (ADR 0004 amendment). A retyped column keeps its declared position through the
  [tail re-creation](#tail-re-creation-adr-0047-decisions-3-and-6). The column order check lets only
  retyped and rebuilt columns move. An added column must still follow the last kept column, else
  `UnsupportedColumnPosition`.
- **Temporary names.** A retyped column is renamed to `__uncutsql_old_<name>` when the desired table
  reuses its name; a column also renamed otherwise keeps its old name until contract. A removed
  column's name cannot be reused. A removed table is renamed when a relation or type of the desired
  schema takes its name. Its primary key and unique constraints are renamed only when expand takes
  their name; new indexes and constraints are created after the old table is dropped. A plain index
  cannot be renamed (the dialect has no `ALTER INDEX`), so an expand statement that needs its name
  is an order error. The PostgreSQL driver accepts `__uncutsql_old_` identifiers.
- **Codes.** `TemporaryNameCollision`, `TemporaryNameTooLong` and `UnsatisfiableOrder`: a name held
  until contract, a generated column added over a column altered in place or declared before a
  retyped column it reads, an expand definition calling a recreated function, or a retype that
  cannot be split.
- **Retypes refused** (checked natively): a new identity over a `NOT NULL` old column (constraint and
  sequence names collide), a new `GENERATED ALWAYS` identity (the fill cannot write it), and a column
  owning a sequence that the migration keeps (dropping the old column would take it).
- **Enum type rebuild** (Decision 4). A removed label answered `migrate` rebuilds its type: `RENAME
  TO __uncutsql_old_<type>` and `CREATE TYPE` with the desired labels in expand (no `ADD VALUE` or
  `RENAME VALUE`), `DROP TYPE` of the old one in contract. Every column of a kept table that stays of
  the enum or its array is added again as a retyped column is, position included. A column
  that changes to another type is converted in place. The type always takes the temporary name.
- **Rebuild refusals** (`UnsatisfiableOrder`, naming the dependent): a function whose signature
  uses the type or whose body mentions its name (a word match, so a column of that name counts); a
  default or `CHECK` of a kept table using a removed label; a kept generated column reading a
  rebuilt column; an external table, or an unchanged default, generation, `CHECK`, index, view or
  trigger casting to the type that the rebuild does not otherwise write again. The dialect has no
  domains or composite types.
- **Not split yet.** An enum without a removed label answered `migrate` still uses `ADD VALUE`, so
  finalize refuses a fill that uses the value (`NewEnumValueUsed`). The loss check reads enum
  answers through no column, so an unfilled rebuilt column is reported as `(no answer)`.

Tests: `tests/expand-fill-contract.test.ts`, `tests/native/expand-fill-contract.ts` (cases in
`tests/fixtures/expand-cases.ts`).

### Carried statements (ADR 0050 Decision 1)

- `DatabaseMigration.carry` splits a plan as above without any `migrate` answer, with no subject
  lines. A type change without `migrate` stays `ALTER COLUMN … TYPE` in contract. A down is split too
  and, like any phased down, restores the column order. The layout's order refusals apply: for
  example, a removed table keeps its name until contract unless it is answered `migrate`.
- `dialect.carryStatements` is core `statementCarrier` over the delimitation of `editStatements`:
  the carried text replaces the `-- Fill: write the data step here.` line. `inPlace` statements (an
  edited `ALTER COLUMN … TYPE … USING`) are copied verbatim over the regenerated ones.

Tests: `tests/carry-statements.test.ts`, and one apply in `tests/native/expand-fill-contract.ts`.

### Tail re-creation (ADR 0047 Decisions 3 and 6)

A down (`DatabaseMigration.down`) is laid out in phases when it re-creates something or retypes with
`migrate`; a re-created enum label rebuilds its type, never `ADD VALUE`. The fill comment lists
`… is re-created empty.` (a label as `public.mood value 'sad'`) before the retyped columns. There is
no down when up renames an enum type that a column uses: core reads it as a type change.

In a down, for every table, and in an up, for a table with a retyped or rebuilt column, every column
from the first one that appending would misplace is added again, in the declared order
(`src/migration/tail.ts`). They go through the retype path (constraints, indexes, foreign keys, views,
triggers and comments are dropped and created again), with these differences:

- A kept column is renamed back, renamed aside, copied by a stored generation and `DROP EXPRESSION`.
  Its default is set in contract.
- A generated column is added with its expression, or with `NULL::type` and `SET EXPRESSION` when it
  reads a column added after it. A generated column before the tail that reads it is rebound with
  `SET EXPRESSION`.
- Contract ends with `SET NOT NULL`, identities, sequence ownership (`OWNED BY NONE`, then the new
  column), then the old columns, then the type and extension drops they were holding.
- The old `NOT NULL` is dropped first so the copy gets the default name. An identity cannot drop it,
  so its constraint is renamed to `__uncutsql_old_<constraint>`.
- Identity: the old sequence is renamed in expand, and `setval` copies its position (Decision 6 (j)).
- `ColumnNumberLimit` warns when the table's columns plus those the migration adds reach 1400.
- Up only: a kept column of the tail that changes type or stops being generated is
  `UnsatisfiableOrder`. Both run after the fill, and finalize's net flow check refuses a conversion
  made by or on a copy, or the drop of a column whose generation expand ended. A collation change is
  made by the copy.

Tests: `tests/tail-recreation.test.ts`, `tests/native/expand-fill-contract.ts` (cases in
`tests/fixtures/tail-cases.ts`).

## ALTER TABLE statements (ADR 0056 Decision 7, PGT-02)

`ALTER TABLE [IF EXISTS] { [ONLY] name [*] | ONLY (name) } action [, action …]`. The head is read with
`decodeRelationExpr`; `*` and the parentheses are not kept, `ifExists` and `only` are. A rename
(`RENAME [COLUMN]`, `RENAME CONSTRAINT`, `RENAME TO`) is a statement of its own, as in PostgreSQL's
grammar: a comma before or after it, or a trailing comma, is a parse error. An unsupported action
in a list is refused under the name it has alone.

**Atomicity.** `alterTable` in `database.ts` snapshots the `Structure` maps and the replay-local
`origin` and `failed`, applies the actions, and at the first one that reports anything but
`NameTooLong` (which does not stop an action) restores the snapshot and keeps only that action's
diagnostics. `IF EXISTS` on a name that denotes nothing has no effect and no diagnostic; another
kind of relation is still `AlterTableTargetNotTable`, and an external table is not skipped (it refuses as without `IF EXISTS`). Temporary tables keep `UnsupportedTemporaryTable`.

**Pass order.** Actions apply in the pass of PostgreSQL 18's `AlterTablePass` (`tablecmds.c`, from
`ATPrepCmd` and `ATParseTransformCmd`), written order within a pass; `model/alter-order.ts` holds the
table, shared by replay, steps and costs.

| Pass            | Actions                                                                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| DROP            | `DROP COLUMN`, `DROP CONSTRAINT`, `DROP DEFAULT`, `DROP NOT NULL`, `DROP IDENTITY`, `DROP EXPRESSION`, `SET WITHOUT OIDS`                                                                              |
| ALTER_TYPE      | `ALTER COLUMN … TYPE`                                                                                                                                                                                  |
| ADD_COL         | `ADD COLUMN` (its column constraints apply with it; PostgreSQL moves a column `PRIMARY KEY` or `UNIQUE` to the index pass)                                                                             |
| SET_EXPRESSION  | `SET EXPRESSION AS`                                                                                                                                                                                    |
| COL_ATTRS       | `SET NOT NULL`                                                                                                                                                                                         |
| ADD_INDEX       | `ADD PRIMARY KEY`, `ADD UNIQUE`                                                                                                                                                                        |
| ADD_OTHERCONSTR | `ADD CHECK`, `ADD FOREIGN KEY`, `SET DEFAULT`, `ADD GENERATED … AS IDENTITY`                                                                                                                           |
| MISC            | `SET GENERATED`, `SET <sequence option>`, `SET LOGGED \| UNLOGGED`, `SET ACCESS METHOD`, `SET TABLESPACE`, `SET (…)`, `RESET (…)`, `OWNER TO`, `CLUSTER ON`, `SET WITHOUT CLUSTER`, `REPLICA IDENTITY` |

Native checks (`tests/native/alter-table-actions.ts`): `ADD COLUMN c, DROP COLUMN c` and
`ALTER b SET DEFAULT 1, DROP COLUMN b` are refused (drop first); `DROP COLUMN b, ADD COLUMN b text`
and a `CHECK` on the new type beside `ALTER … TYPE` are accepted; a refused statement changes
nothing.

**Data flow.** `alterSteps` gives each action's steps in application order, on the structure before
the statement; a skipped `IF EXISTS` statement gives none. `alterCosts` takes the union of the
actions' costs: locks merge as `locks` does, a table has at most one `Rewrite`, the `Scan` items of
a rewritten table are dropped (PostgreSQL combines the rewrites and scans of one statement in
`ATRewriteTables`), other equal items appear once.

**Action-level `IF [NOT] EXISTS`, `SET DATA TYPE`, `RESTRICT`.** `SET DATA TYPE` is another spelling
of `TYPE` and `RESTRICT` after `DROP COLUMN` or `DROP CONSTRAINT` is the default; neither is kept,
and `CASCADE` stays "not supported yet" until PGT-02-5. Without `IF NOT EXISTS`, `ADD COLUMN` over
an existing column is `DuplicateColumn`. With it, an equal column (the model the action would add,
compared as `sameDeclaration` does) has no effect and a different one is `IgnoredIfNotExists`,
refusing the whole statement. `DROP COLUMN IF EXISTS` of a missing column, `DROP CONSTRAINT IF
EXISTS` of a missing constraint, `DROP EXPRESSION IF EXISTS` on a column that is not generated and
`DROP IDENTITY IF EXISTS` on a column that is not an identity column have no effect and no
diagnostic (PostgreSQL gives a notice); a missing column under `ALTER COLUMN` is still
`UndeclaredColumn`, a constraint trigger name is still `WrongObjectKind`, and a virtual generated
column still refuses `DROP EXPRESSION`. A skipped action gives no step and no cost (`skippedAction`,
read on the table before the statement, except that `ADD COLUMN IF NOT EXISTS` after a same-name `DROP COLUMN` in the pass order is not skipped) and does not end a column's name lifetime in the language service; the other actions apply. Native checks: `tests/native/alter-table-actions.ts`.

**Breaking changes:** `AlterTable.action` is replaced by `actions`, a non-empty list in written order; each action is an `AlterTableAction` source node. `AlterTable` gains `ifExists`; several actions replay in PostgreSQL's pass order. `AddColumn` gains `ifNotExists`; `DropColumn`, `DropConstraint`, `DropExpression` and `DropIdentity` gain `ifExists`.

## Drops: IF EXISTS, lists, RESTRICT and CASCADE (ADR 0056 Decision 9, PGT-02)

`DROP TABLE [IF EXISTS] name [, …] [CASCADE | RESTRICT]`, `DROP INDEX [CONCURRENTLY] [IF EXISTS] name
[, …] [CASCADE | RESTRICT]`, and `ALTER TABLE … DROP COLUMN` / `DROP CONSTRAINT` with `CASCADE` or
`RESTRICT`. `RESTRICT` is the default behavior: it is read and not kept; `cascade?: true` is kept (the
`Truncate` precedent). `CASCADE` of the other DROP statements stays "not supported yet"
(`rejectIfExists`, `rejectTail`).

**Replay.** A list is checked together, all or none; dependents inside the list do not hold the drop
back (`dropTables`, `dropIndexes` in `model/alterations.ts`; a foreign key still needs a key that no
index of the list removes). With `IF EXISTS` a name that nothing has is skipped and the rest are
dropped; another kind of relation is still `WrongObjectKind`, and the index of a constraint is still
`DependentObject`, also with `CASCADE` (PostgreSQL's internal dependency). Temporary tables go through
`dropAnyTable`. `DROP INDEX CONCURRENTLY` of several indexes is `IncompatibleChange` with PostgreSQL's
message (`RemoveRelations`, SQLSTATE 0A000), also with `IF EXISTS`; with `CASCADE` it is
`IncompatibleChange` with `DROP INDEX CONCURRENTLY does not support CASCADE`; `CONCURRENTLY IF EXISTS`
of one index replays as `DROP INDEX CONCURRENTLY`. The driver allowlist is unchanged until PGT-10.
Native checks: `tests/native/drops.ts`, `tests/native/drop-cascade.ts`.

**CASCADE rules.** Without `CASCADE` (or with `RESTRICT`) the first dependent refuses with
`DependentObject`, as before. With it every dependent the check names goes instead, recursively, the
statement all or none:

| Dropped                                                          | Dependent                                                                           | Goes with it                                                                                                         |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| table, column                                                    | view or materialized view that reads it                                             | the view, its triggers and comments, and recursively the views that read it (`removeViews`, shared with `DROP VIEW`) |
| table, column, unique index, `UNIQUE` / `PRIMARY KEY` constraint | foreign key that references or needs it, of another table or of the same            | the constraint and its comment only, never its table (`removeForeignKeys`)                                           |
| column                                                           | generated column that uses it                                                       | the column, with its own dependents (recursion)                                                                      |
| column                                                           | trigger whose column list or `WHEN` uses it                                         | the trigger and its comment                                                                                          |
| table, column                                                    | default that uses a sequence the table or column owns; view that reads the sequence | the default only; the view with its readers (`releaseSequence`)                                                      |

Inheritance children go with `DROP TABLE … CASCADE` (below); partitions and partition indexes come at PGT-08. The language service
ends the trigger holders of the views that `DROP TABLE … CASCADE` takes, read from the earlier
`CREATE VIEW` statements that read the tables; `DROP COLUMN … CASCADE` ends none, because the service
does not resolve the columns a view reads.

**Data flow.** `TableDropped` for each table dropped, nothing for a skipped name; a dependent view or
foreign key adds nothing, and `CASCADE` drops the descendants of an inheritance parent too, each with its own `TableDropped` (PGT-07-2). Costs: an `ACCESS EXCLUSIVE`
lock per table of the dropped indexes, none with `CONCURRENTLY`; with `CASCADE` also one on each other
table whose foreign key goes (`RemoveConstraintById` opens it with that lock), read before the statement
applies (`columnForeignKeys`, `constraintForeignKeys`, `foreignKeysNeeding`). Diagnostics of a
`DROP INDEX` list are reported on its first index.

**Breaking changes:** `DropIndex.name`/`schema` are replaced by `indexes`; `DropIndex` and `DropTable` gain `ifExists`.
`DropTable`, `DropIndex`, `DropColumn` and `DropConstraint` gain `cascade`.

**`DROP FUNCTION | PROCEDURE | ROUTINE` (PGO-06-6, ADR 0061 Decisions 2.6, 7.1 and 7.7).** One codec (`dropFunctionRule`) under `DROP_FUNCTION`, `DROP_PROCEDURE` and `DROP_ROUTINE`; `DropFunction` is `{ kind, functions, ifExists?, cascade? }` with `kind` the written word (`FUNCTION`, `PROCEDURE`, `ROUTINE`) and each item `{ name, schema?, arguments? }` read by the reader of `ALTER FUNCTION` (`routineReferenceCodec`: modes, names and types; `arguments` absent without a list). `RESTRICT` is read and not kept; the encoder writes no `RESTRICT`. Replay resolves each item with `resolveRoutine` (kind checks, `OUT` left out, a name without a list must be unique: 42725), all or none; with `IF EXISTS` a name that finds no routine (or a missing schema or built-in type) is skipped, a routine of another kind or an ambiguous name still refuses. **Known limit:** `IF EXISTS` with an undeclared user type (enum, domain, composite) in the list is still `UndeclaredType`, where PostgreSQL skips it. `dropFunctions(state, targets, cascade)` applies the drop: without `CASCADE` the first dependent is `DependentObject`; with it the callers go (the row below).

| Dropped           | Dependent                                                                                             | Goes with it                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| function, routine | view or materialized view, trigger, default (default only), check constraint, generated column, index | as `removeCaller` does for each; a function whose `BEGIN ATOMIC` or `RETURN` body calls it is dropped, recursively |

A domain constraint or default that calls the function still refuses with `DependentObject`, also with `CASCADE`. Checked natively (`tests/native/drop-cascade.ts`: defaults, checks, generated columns, indexes, triggers, views and their readers, `BEGIN ATOMIC` bodies, a list with `IF EXISTS`, `DROP ROUTINE`; the `RETURN`-body and domain refusals were already native). Tests: `tests/sequence-function-changes.test.ts`, `tests/conformance.test.ts`. `generate` writes its own `DROP FUNCTION … RESTRICT` (`DropFunctions` operation), unchanged.

**Breaking changes (PGO-06-6):** `DropFunction` gains `kind`, `ifExists` and `cascade`; its items are `RoutineReference` (`arguments` optional, with modes and names) instead of `{ arguments: { type }[] }`; the encoder no longer writes `RESTRICT`; `PostgresqlStatementMembers` gains `DROP_PROCEDURE` and `DROP_ROUTINE`; `DROP FUNCTION` without a list, with `IF EXISTS`, `CASCADE`, argument names or modes is accepted instead of refused with "is not supported yet"; its replay messages are those of `resolveRoutine` (`function f(integer) does not exist, or no earlier statement declares it`) instead of "is not declared by an earlier statement"; `routineReferenceCodec` is new.

## Table properties (ADR 0056 Decisions 2 and 3, PGT-03)

| Key                           | Value                                                                                                                     | Absent when                                                       | Set by                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------- |
| `postgresql:unlogged`         | `true`                                                                                                                    | logged                                                            | `UNLOGGED`, `SET UNLOGGED` (`SET LOGGED` removes it) |
| `postgresql:accessMethod`     | method name, folded                                                                                                       | `heap`, `DEFAULT`                                                 | `USING`, `SET ACCESS METHOD`                         |
| `postgresql:parameters`       | list of `name=value` texts as `pg_class.reloptions` stores them; TOAST parameters prefixed `toast.`; sorted by code point | no parameter                                                      | `WITH (…)`, `SET (…)`, `RESET (…)`                   |
| `postgresql:tablespace`       | name, folded                                                                                                              | `pg_default`                                                      | `TABLESPACE`, `SET TABLESPACE`, `ALL IN TABLESPACE`  |
| `postgresql:owner`            | role name, folded unless quoted                                                                                           | the creating role; `CURRENT_USER`, `CURRENT_ROLE`, `SESSION_USER` | `OWNER TO`                                           |
| `postgresql:replicaIdentity`  | `"full"`, `"nothing"` or `{ "index": name }`                                                                              | `DEFAULT`                                                         | `REPLICA IDENTITY`                                   |
| `postgresql:clusterOn`        | index name                                                                                                                | no clustering index                                               | `CLUSTER ON` (`SET WITHOUT CLUSTER` removes it)      |
| `postgresql:rowSecurity`      | `true`                                                                                                                    | disabled                                                          | `ENABLE ROW LEVEL SECURITY` (`DISABLE` removes it)   |
| `postgresql:forceRowSecurity` | `true`                                                                                                                    | not forced                                                        | `FORCE ROW LEVEL SECURITY` (`NO FORCE` removes it)   |

**`CREATE [UNLOGGED] TABLE … [USING] [WITH | WITHOUT OIDS] [TABLESPACE]` (PGT-03-2).** `CreateTable` has
`unlogged`, `using`, `parameters` (`StorageParameter[]`), `withoutOids` and `tablespace`, each present
exactly when written; the codec reads them after the element list in PostgreSQL's order
(`codecs/create-table/storage-clauses.ts`, shared with `CREATE TABLE … AS`; a parameter value may carry
a sign). `ON COMMIT` stays refused (`INHERITS` is read since PGT-07-2, `PARTITION BY` since PGT-08-2), and the temporary form takes none of
the new clauses until PGT-03-3. Replay builds `options` with `tableOptionsOf` (`model/table-options.ts`;
`CREATE TABLE`, `CREATE TABLE … AS`, `SELECT … INTO`); `IF NOT EXISTS` compares options. The access
method and tablespace names are recorded, not checked against a server. `fromDatabaseSchema` writes the
clauses, and `canonicalDatabaseSchema` keeps the known keys; any other table option key is refused when
writing SQL. `migration/lower.ts` lowers them (PGT-03-7, below).

Storage parameters are checked in `model/storage-parameters.ts` against the heap and TOAST lists of
PostgreSQL 18 (`reloptions.c`, confirmed on 18.7: names, bounds, `toast.` only for the TOAST-capable
ones, `vacuum_index_cleanup` as an enum that also takes Boolean spellings). Refusals are
`IncompatibleChange` `CREATE TABLE s.t: <PostgreSQL's 22023 message>`; `oids = true` is
`tables declared WITH OIDS are not supported` and `oids = false` is dropped. Integer values read as
`parse_int` does (hex and octal text, fractions rounded, 32-bit), Booleans as `parse_bool` (unique
prefixes, `on`, `off`, `1`, `0`). The stored text is what `reloptions` holds: an integer constant in
decimal, a float, string or word as written, a bare name as `true`; the list is sorted by code point.
A TOAST parameter of a table with no TOAST table is recorded and invisible in the catalog.
A foreign key from a logged table to an unlogged one is `IncompatibleChange` (`constraints on permanent
tables may reference only permanent tables`), checked with the foreign key targets at the end of the
document; `SET LOGGED` and `SET UNLOGGED` check it at their statement (PGT-03-4).
Tests: `tests/create-table-properties.test.ts`, `tests/native/table-properties.ts` (catalog snapshot
`tables`: persistence, access method, parameters with the TOAST ones prefixed, tablespace).

**Breaking changes (PGT-03-2):** `CreateTable` gains `unlogged`, `using`, `parameters`, `withoutOids` and
`tablespace`; `UNLOGGED`, `USING`, `WITH` and `TABLESPACE` of `CREATE TABLE … AS` are structural, no
longer kept for formatting only; `CREATE UNLOGGED TABLE`, `USING`, `WITH`, `WITHOUT OIDS` and `TABLESPACE`
of `CREATE TABLE` are accepted instead of refused.

**Row security and rules (PGT-04-5).** `SetRowSecurity { enabled }` and `SetForceRowSecurity { forced }` are `AlterTablePropertyAction` tags; the two keys are independent, as `relrowsecurity` and `relforcerowsecurity` are, and absent when off (`unsupportedOptionKeys` accepts only `true`). They sit in pass 11 (`AT_PASS_MISC`, `ATPrepCmd`) and take ACCESS EXCLUSIVE (`AlterTableGetLockLevel`), so costs report the lock and no rewrite; they have no row flow. `propertyActionsOf` writes them after the replica identity for a new table (phase 12); `propertyChanges` writes a change in the storage slot, `ENABLE`/`DISABLE` then `FORCE`/`NO FORCE`. The native catalog snapshot `tables` rows gain `rowSecurity` and `forceRowSecurity` (null when off). `ENABLE [REPLICA | ALWAYS] RULE name` and `DISABLE RULE name` parse to `AlterTableSetRule { mode, name }` (not a property action); replay sets the `enabled` key of the rule ("Rules", PGO-09-2; before it refused the whole `ALTER TABLE` with `NotModelledYet`, ADR 0056 Decision 11.2) and generate never sees it. Tests: `tests/alter-table-properties.test.ts`, fixture `migrations-driver-pending/table-row-security` (the driver does not fingerprint table properties yet, as for PGT-03-7).

**Breaking changes (PGT-04-5):** `AlterTablePropertyAction` gains `SetRowSecurity` and `SetForceRowSecurity`; `AlterTableStatementAction` gains `AlterTableSetRule`; `ENABLE | DISABLE ROW LEVEL SECURITY`, `[NO] FORCE ROW LEVEL SECURITY` and `ENABLE | DISABLE RULE` are accepted instead of rejected (the rule forms are refused at replay); the table option keys `postgresql:rowSecurity` and `postgresql:forceRowSecurity` are known; the native catalog `tables` rows gain `rowSecurity` and `forceRowSecurity`.

**Temporary tables (PGT-03-3).** `CREATE [GLOBAL | LOCAL] {TEMPORARY | TEMP} TABLE` reads `GLOBAL` and `LOCAL` and does not keep them. It takes the trailing clauses in grammar order (`USING`, `WITH` / `WITHOUT OIDS`, `ON COMMIT`, `TABLESPACE`); the clauses are on `CreateTemporaryTable.table`, and `CreateTemporaryTable.onCommit` (`PRESERVE ROWS | DELETE ROWS | DROP`) is present when written. `CreateTable.onCommit` parses too, and replay refuses it with `InvalidTemporaryTable`. `CREATE TEMPORARY TABLE IF NOT EXISTS` stays rejected. The temporary entry (`TemporaryTable`) holds `onCommit?: "DELETE ROWS" | "DROP"` (`PRESERVE ROWS`, the default, is absent) and a table that carries the access method, parameter and tablespace keys, with storage parameters checked as for `CREATE TABLE`. `COMMIT` drops the `DROP` tables (`TableDropped`) and, for the `DELETE ROWS` ones, adds one `truncate` flow per table after the structure flow, read on the state before the `COMMIT`; this applies to `CREATE TEMP TABLE … AS` too. Temporary tables stay out of `diff` and `generate`. Tests: `tests/create-table-properties.test.ts`, `tests/data-flow.test.ts`; the native forms run through the syntax coverage probes (`pnpm coverage:syntax --native`).

**Breaking changes (PGT-03-3):** `CreateTemporaryTable.onCommitDrop` and `TemporaryTable.onCommitDrop` are replaced by `onCommit`; `CreateTable` gains `onCommit`; `CREATE GLOBAL | LOCAL TEMPORARY TABLE` and the trailing clauses of a temporary table are accepted instead of refused; `CREATE TABLE … ON COMMIT` is no longer a parse error but a replay refusal. Several-subcommand and `RESET` value refusals raised by PostgreSQL after parsing (SQLSTATE 42601) parse and are refused in replay with `IncompatibleChange`.

**Table actions of `ALTER TABLE` (PGT-03-4).** `AlterTablePropertyAction` (`codecs/alter-table.ts`) adds `SetPersistence`, `SetAccessMethod` (`method` absent for `DEFAULT`), `SetTablespace`, `SetParameters`, `ResetParameters` (a value parses, replay refuses it) and `SetWithoutOids`, in action lists; the parameter list is the one of `WITH (…)` (`storage-clauses.ts`). Replay (`alterAction`, `alteredTableOptions` in `model/table-options.ts`): `SET (…)` merges by name with the `CREATE TABLE` checks, except that `oids` is an unknown parameter (as in PostgreSQL); `RESET (…)` removes by name and validates none, as PostgreSQL does; a default (`heap`, `DEFAULT`, `pg_default`, the current persistence) leaves the key absent. The written-order refusals of `ATPrepCmd` run before any action applies, on the table as the statement finds it (`refusedBeforeApplying`): a second `SET TABLESPACE` (42601); a second `SET ACCESS METHOD` or persistence change after one that changes the table (0A000; a first action with no effect does not count); the foreign key rule (42P16): `SET LOGGED` of a table that references an unlogged one, `SET UNLOGGED` of a table that a logged one references (that message names the referencing table), self-references ignored. Passes are in the table above (`tablecmds.c`, `ATPrepCmd`). Costs: `SET LOGGED | UNLOGGED`, `SET ACCESS METHOD`, `SET TABLESPACE` and `SET WITHOUT OIDS` take ACCESS EXCLUSIVE, and the first three add a `Rewrite` only when the property changes. `SET` and `RESET (…)` take SHARE UPDATE EXCLUSIVE, which no cost reports, except `user_catalog_table`, ACCESS EXCLUSIVE (`reloptions.c`, confirmed with `pg_locks`); no rewrite. None has a row flow. A `toast.` parameter is validated and recorded even when the table has no TOAST table, where PostgreSQL ignores it. Tests: `tests/alter-table-properties.test.ts`, `tests/native/alter-table-actions.ts`.

**Note for PGT-04:** PostgreSQL 15+ also changes the persistence of a table's owned sequences on `SET LOGGED | UNLOGGED`; ADR 0056 Decision 2.9 (corrected 2026-12-13) makes the model follow at PGT-04-9 and PGT-04-10.

**Breaking changes (PGT-03-4):** `AlterTableStatementAction` gains `SetPersistence`, `SetAccessMethod`, `SetTablespace`, `SetParameters`, `ResetParameters` and `SetWithoutOids`; `ALTER TABLE … SET LOGGED | UNLOGGED | ACCESS METHOD | TABLESPACE | (…) | WITHOUT OIDS` and `RESET (…)` are accepted instead of rejected.

**SET SCHEMA (PGT-03-6).** `AlterTableSetSchema` (`{ _tag: "SetSchema"; schema }`, `codecs/alter-table.ts`) is, like the renames, the only action of its statement: a comma before or after it is a parse error. Replay (`moveTable` in `model/alterations.ts`, reusing `carry` with `RelationChange.schema`): the table moves with its columns, constraints, indexes, triggers and comments; the sequences it owns (identity are derived from the table; `OWNED BY` ones are re-keyed by `relocateSequence`, with their `nextval` defaults, readers and comments); views, foreign keys and `nextval` defaults keep referencing it. The `origin` of the table follows. Checked on 18.7 (`tests/native/set-schema.ts`): a move to the schema the table is already in is accepted and has no effect; a relation of the name in the target (table, view, index of the table or of a constraint, identity or owned sequence) is `RelationNameCollision` with `relation "%s" already exists in schema "%s"`, a type of the table's name `DuplicateType` with `type "%s" already exists in schema "%s"`; a schema no `CREATE SCHEMA` declares is `UndeclaredNamespace` (the message is the model's, not PostgreSQL's); `IF EXISTS` on a missing table has no effect; external tables refuse as for every `ALTER TABLE`, temporary tables as the statement class does. Data flow: one `TableRenamed` step from the old identity to the same name in the new schema, none when the schema is the same; cost: ACCESS EXCLUSIVE, no rewrite. Core now pairs tables across schemas (`candidates` `schema.name`, ADR 0056 amendment). Not done: the `generate` lowering of a cross-schema `TableRenamed` (`SET SCHEMA` then `RENAME TO`; `applyRenames` and the `Renames.tables` maps carry names only; `diffSequences` does not pair owned sequences across namespaces), so `generate` still writes a moved table as a drop and an add unless the decision answers `rename`, which would then lower wrongly: PGT-03-6 follow-up. A rename of a table with an identity column, after or before the move, diverges from PostgreSQL in the name of the identity sequence, as `RENAME TO` does on its own (the engine keeps `t_id_seq`).

**Owner, clustering, replica identity and `ALL IN TABLESPACE` (PGT-03-5).** `AlterTablePropertyAction` adds `OwnerTo` (`role`: a folded name, or one of `ownerWords`: `CURRENT_USER`, `CURRENT_ROLE`, `SESSION_USER`; a quoted role spelled like one of those words reads as the word), `ClusterOn`, `SetWithoutCluster` and `ReplicaIdentity` (`identity`: `DEFAULT`, `FULL`, `NOTHING` or `{ index }`); `AlterTableMoveAll` (`ALTER TABLE ALL IN TABLESPACE name [OWNED BY role, …] SET TABLESPACE name [NOWAIT]`) is a statement of its own, read by the `ALTER_TABLE` member of `codecs/schema.ts` when the words after `ALTER TABLE` are `ALL IN TABLESPACE`. Replay: an owner word leaves `postgresql:owner` absent, a named role is recorded and not checked (Decision 3.1). `ClusterOn` and `ReplicaIdentity USING INDEX` check the index in `model/index-properties.ts`, in the order of `check_index_is_clusterable` (`cluster.c`) and `ATExecReplicaIdentity` (`tablecmds.c`), checked on 18.7: a missing index is `UndeclaredIndex`; a table, view or sequence of that name is `"%s" is not an index` (`index_open`, before the table check, which Decision 2's table does not list); an index of another table is `"%s" is not an index for table "%s"`; then the access method (only `btree` and `gist` cluster; `hash`, `gin`, `spgist`, `brin` and the extension methods, `hnsw` and `ivfflat` among them, do not: their handlers leave `amclusterable` false), then a partial index; for the replica identity a non-unique, deferrable, expression or partial index and a nullable key column. The index is a plain index or the index of a primary key or unique constraint. The two properties name the index: `RENAME CONSTRAINT` of its constraint renames them, `ALTER COLUMN … TYPE`, a column or table rename keep them, and `DROP INDEX`, `DROP CONSTRAINT` and `DROP COLUMN` (`CASCADE` too) remove `clusterOn` and turn a replica identity on that index into `"nothing"` (`withSettledIndexProperties`). `ALTER COLUMN … DROP NOT NULL` of a key column of the replica identity index is refused (`column "%s" is in index used as replica identity`). `ALL IN TABLESPACE` moves each structure table (not external, not temporary) of the tablespace (`pg_default` matches absent) whose owner matches `OWNED BY` (a word matches an absent owner, a name the recorded one); a move to the same tablespace and `NOWAIT` have no effect; only tables move, as in PostgreSQL. Passes: all four actions are MISC (`ATPrepCmd`), so a `DROP COLUMN` of the same statement runs before them. Costs: `OWNER TO` and `REPLICA IDENTITY` take ACCESS EXCLUSIVE, `CLUSTER ON` and `SET WITHOUT CLUSTER` SHARE UPDATE EXCLUSIVE, which no cost reports (`AlterTableGetLockLevel`, confirmed with `pg_locks`); none rewrites. `ALL IN TABLESPACE` takes ACCESS EXCLUSIVE and a `Rewrite` per moved table; no action or statement has a row flow. `fromDatabaseSchema` writes one `ALTER TABLE` with `OWNER TO`, `CLUSTER ON` and `REPLICA IDENTITY` after the table's indexes (`tablePropertyStatements`); `canonicalDatabaseSchema` keeps the three keys. The native catalog snapshot (`tests/native/catalog.ts`, `tables`) reports `owner` (null for the running role), `replicaIdentity` (`full`, `nothing`, `index <name>`; an `i` with no `indisreplident` index reads as `nothing`) and `clusterOn`. Tests: `tests/alter-table-index-properties.test.ts`, `tests/native/alter-table-index-properties.ts` (the tablespace and role forms run natively; the coverage probes of `OWNER TO` and `ALL IN TABLESPACE` stay blocked by the `CREATE ROLE cov_rel_owner` setup, which the roles roadmap owns).

**Generate (PGT-03-7).** A new table writes `UNLOGGED`, `USING`, `WITH (…)` and `TABLESPACE` in its `CREATE TABLE` (`tableSyntax`) and `OWNER TO`, `CLUSTER ON` and `REPLICA IDENTITY` as `ALTER TABLE` operations after its indexes (phase 12, `propertyActionsOf`). `TableOptionsChanged` lowers key by key in `migration/table-properties.ts` (`propertyChanges`), to the `AlterTablePropertyAction` nodes of the `ALTER TABLE` codec, which `AlterTableAction` now includes and `encode.ts` writes through `grammar.alterTable`. Slots: _released_ (before phase 4's index drops) holds a replica identity or clustering change whose old index the migration drops or that no longer names an index; _persistence_ and _storage_ (phase 9d, after the column work) hold the other keys; _indexed_ (after phase 12's index creation) holds `CLUSTER ON` and `REPLICA IDENTITY USING INDEX`. A property naming an index the migration drops and creates again is written again, since dropping the index forgets it. A property naming an index built after `COMMIT` (`CONCURRENTLY`) is `UnsatisfiableOrder`. Persistence order (`lower.ts`, "Phase 9d"): over the kept foreign keys between tables that change in the same direction, referencing tables first for `SET UNLOGGED`, referenced first for `SET LOGGED`; self-references are ignored; the foreign keys among tables left in a cycle are dropped (phase 5) and added again (phase 11). Foreign keys that are new, dropped or retyped need no order. `UnsupportedTableOption` now means an option key that is not one of the seven properties, or a value of another shape (`unsupportedOptionKeys`); its message names the key. Tests: `tests/migration.test.ts` (statements, order, the refusal), fixtures `table-properties-{create,add,remove,index-swap}` in `tests/fixtures/migrations`, and `table-properties-change`, `table-persistence-{linked,cycle}`, `table-unlogged-{create,change}` in `tests/fixtures/migrations-driver-pending` (read by `tests/native/migrations.ts` only: the driver refuses `CREATE UNLOGGED TABLE` and does not fingerprint table properties yet; move them when it does). Not done: a tablespace is not checked, so `SET TABLESPACE` with a name the server lacks fails when applied (access methods are checked since PGC-02-5, "Access methods"); `owner` and the non-default tablespace and access method are tested by the statements of `tests/migration.test.ts` only, not natively.

**Breaking changes (PGT-03-7):** `UnsupportedTableOption` is raised for an unknown option key or value shape only, with the key in its message (`CreateTable` options and `TableOptionsChanged` of known keys lower instead of being refused); `AlterTableAction` of the migration plan includes `AlterTablePropertyAction`.

**Breaking changes (PGT-03-5):** `AlterTablePropertyAction` gains `OwnerTo`, `ClusterOn`, `SetWithoutCluster` and `ReplicaIdentity`; `Statement` gains `AlterTableMoveAll`; `ALTER TABLE … OWNER TO | CLUSTER ON | SET WITHOUT CLUSTER | REPLICA IDENTITY` and `ALTER TABLE ALL IN TABLESPACE` are accepted instead of rejected; the native catalog snapshot rows of `tables` gain `owner`, `replicaIdentity` and `clusterOn`.

## Column properties (ADR 0056 Decision 2, PGT-04)

PGT-04-2 covers column `STORAGE`, `COMPRESSION`, `SET STATISTICS` and the attribute options: parse,
replay, model and write-back; PGT-04-3 lowers their changes in `generate` (below).

| Entry (`kind`) | Properties                                                      | Absent when                                         | Set by                           |
| -------------- | --------------------------------------------------------------- | --------------------------------------------------- | -------------------------------- |
| `Storage`      | `storage`: `PLAIN`, `EXTERNAL`, `EXTENDED` or `MAIN`            | equal to the type's `typstorage`; `STORAGE DEFAULT` | `STORAGE`, `SET STORAGE`         |
| `Compression`  | `method`: `pglz` or `lz4` (the folded name)                     | `COMPRESSION default`                               | `COMPRESSION`, `SET COMPRESSION` |
| `Statistics`   | `target`: integer from 0 to 10000                               | -1 or `DEFAULT`                                     | `SET STATISTICS`                 |
| `Options`      | `options`: `name=value` texts of `attoptions`, code point order | no option                                           | `SET (…)`, `RESET (…)`           |

The entries (`storageKind`, `compressionKind`, `statisticsKind`, `optionsKind`, `model/constraints.ts`)
come right after `Collate`, in this order, before every constraint; `withLeadingEntry` keeps the
order, and `isLeadingKind` is what code that puts a constraint after the collation tests (a serial
column's `NOT NULL`, `SET NOT NULL`, a dropped primary key). `canonicalDatabaseSchema` keeps them.

**Parse.** `ColumnDefinition` has `storage` and `compression`, present exactly when written, between
the type and `COLLATE` as in PostgreSQL 18 (`STORAGE` after `COLLATE` or a constraint is a syntax
error). Each holds the folded name, or `default` for the `DEFAULT` keyword, because PostgreSQL treats
`DEFAULT` and the quoted `"default"` alike; a reserved word is a syntax error and any other name
parses, PostgreSQL checks it when it runs. `ALTER COLUMN` gains `SetStorage`, `SetCompression`,
`SetStatistics` (`target` is the canonical decimal text of a 32-bit integer, absent for `DEFAULT`),
`SetColumnOptions` and `ResetColumnOptions` (`parameters` as table `SET (…)`; a value parses in `RESET`
and replay refuses it). Every action prints canonically (`STORAGE` words in capitals).

**Checks** (`model/column-properties.ts`, `model/storage-parameters.ts`; all `IncompatibleChange`
with PostgreSQL 18.7's text, confirmed natively by `tests/native/column-properties.ts`). A column
definition reports `Column a: <message>`; an `ALTER COLUMN` action reports its own verb.

| Case                                                                | SQLSTATE | Message                                                                                                                                 |
| ------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| a storage other than `PLAIN` on a type whose `typstorage` is plain  | 0A000    | `column data type %s can only have storage PLAIN`                                                                                       |
| an unknown storage (compared without case)                          | 22023    | `invalid storage type "%s"`                                                                                                             |
| a method other than default on a type with plain storage            | 0A000    | `column data type %s does not support compression`                                                                                      |
| an unknown method (case matters; `"DEFAULT"` quoted is unknown)     | 22023    | `invalid compression method "%s"`                                                                                                       |
| a statistics target below -1                                        | 22023    | `statistics target %d is too low`                                                                                                       |
| an attribute option other than `n_distinct`, `n_distinct_inherited` | 22023    | `unrecognized parameter "%s"`, `unrecognized parameter namespace "%s"`                                                                  |
| an option below -1, not a number, given twice                       | 22023    | `value %s out of bounds for option "%s"`, `invalid value for floating point option "%s": %s`, `parameter "%s" specified more than once` |
| `RESET` with a value                                                | 42601    | `RESET must not include values for parameters`                                                                                          |

A target above 10000 is recorded as 10000 (PostgreSQL clamps with a warning). A bare option name is
`true`, so `SET (n_distinct)` is refused as a non-number. `RESET` checks no name and a namespaced name
removes nothing. The storage is checked before the compression, column by column. `lz4` is accepted: a
server built without it refuses it when the migration runs.

**The type's default storage** is `typeStorage` (`model/column-properties.ts`): arrays and the
built-in types `text`, `bytea`, `json`, `jsonb`, `varchar` and `char` are `EXTENDED`, `numeric` is
`MAIN`, the other built-in types and enums are `PLAIN`, an extension type has `storage` in its catalog
entry (`ExtensionType.storage`; pgvector's three types are `EXTERNAL` from its SQL scripts, a
hypothesis like the rest of that entry until a server has pgvector). `tests/native/column-properties.ts`
asserts the built-in, array, enum and contrib types against `pg_type`, and the extension catalog test
asserts every contrib entry. Known limit: a type the model cannot name (an invalid type, which is
reported on its own) records a written storage as is, unchecked. Index columns copy the storage of
their table column in PostgreSQL; the model holds no index column storage.

**Replay.** `ALTER COLUMN … TYPE` does what PostgreSQL 18.7 does to `pg_attribute` (confirmed natively):
`attstorage` and `attcompression` go back to the new type's defaults, even for the same type, while the
statistics target and the options stay. `SET STORAGE`, `SET COMPRESSION`, `SET STATISTICS`, `SET (…)` and
`RESET (…)` each replace or remove their entry (`alteredColumn`, `model/alterations.ts`). All four
actions take the miscellaneous pass (`alter-order.ts`, after a type change and an added column).

**Costs and data flow.** `SET STORAGE` and `SET COMPRESSION` take ACCESS EXCLUSIVE; `SET STATISTICS` and
the options take SHARE UPDATE EXCLUSIVE, which no cost reports (`pg_locks`, confirmed natively). None
rewrites, none has a step or a row flow.

**Write-back.** `columnSyntax` writes `STORAGE` and `COMPRESSION` in the column definition, so a new
table or column from `generate` carries them. `tablePropertyStatements` writes `SET STATISTICS` and
`SET (…)` as `ALTER COLUMN` actions of one `ALTER TABLE` after the table and its indexes, with the table
properties. The native catalog snapshot (`tests/native/catalog.ts`, `columns`) reports `storage`
(when not the type's), `compression`, `statistics` and `options`; the server's own `pg_attver=` entry
of `attoptions` is not an option and is left out.

**Open for PGT-04-3:** `normal-form.ts` and `lower.ts` do not read the entries yet, so `diff` and
`generate` ignore a change of them, and a new table's `Statistics` and `Options` are not written by
`generate`; `tests/fixtures/schema/valid/column-properties.sql` holds only what generate writes today.

**Breaking changes (PGT-04-2):** `ColumnDefinition` gains `storage` and `compression`;
`AlterTableColumnAction` gains `SetStorage`, `SetCompression`, `SetStatistics`, `SetColumnOptions` and
`ResetColumnOptions`; `ExtensionType` gains the required `storage`; a column's constraint list may hold
`Storage`, `Compression`, `Statistics` and `Options` entries after `Collate`; the native catalog
snapshot rows of `columns` gain `storage`, `compression`, `statistics` and `options`. `STORAGE`,
`COMPRESSION` and the five `ALTER COLUMN` forms are accepted instead of refused, so the out-of-scope
fixtures `storage.sql` and `compression.sql` are gone.

## Identity options (ADR 0056 Decisions 2.5 and 2.9, PGT-04)

PGT-04-4. `SEQUENCE NAME`, `RESTART` and several identity changes in one `ALTER COLUMN`. PGT-04-9
adds the identity `LOGGED` and `UNLOGGED` options and a schema-qualified `SEQUENCE NAME`, as ADR 0056
Decision 2.9 (corrected 2026-12-13) models them: `sequencePersistence` on the `Identity` entry,
`unlogged` on other sequences, no identity sequence schema. In-place changes of a kept identity's
persistence follow (PGT-04-11, PGT-04-12); PGT-04-10 adds `ALTER SEQUENCE … SET LOGGED | UNLOGGED | SET SCHEMA` and the persistence of serial and owned sequences.

**Parse.** `IdentityOption` is a `SequenceOption`, `{ _tag: "SequenceName", name, schema? }` or
`{ _tag: "Persistence", unlogged }` (`LOGGED | UNLOGGED`, one group, so both in one list is `conflicting
or redundant options`); the options of
`GENERATED … AS IDENTITY ( … )` in `CREATE TABLE`, `ADD COLUMN` and `ALTER COLUMN … ADD GENERATED` are
`IdentityOption`s, at most one per group. `AlterIdentityChange` is `Generation`, an `IdentityOption` or
`{ _tag: "Restart", value?, withKeyword? }` (the optional `WITH` is kept as written, as `columnKeyword`
is). An `ALTER COLUMN` holds one or more changes in written order (`SET GENERATED …`, `SET <option>`,
`RESTART [[WITH] n]`, including `RESTART` alone), each kind once as PostgreSQL's
`alter_identity_column_option_list` requires. `SET RESTART` is a PostgreSQL error (`sequence option
"restart" not supported here`) and stays a parse error here. `SET SEQUENCE NAME x` parses and replay
refuses it with `IncompatibleChange` and PostgreSQL's text, `invalid sequence option SEQUENCE NAME`
(42601). `SET LOGGED` and `SET UNLOGGED` of a column parse and are refused as `IncompatibleChange` with
`option "logged" not recognized` (XX000).

**Model.** `sequenceName` is a property of the `Identity` entry, absent when it is
`<table>_<column>_seq` (`identityInTable`). `sequencePersistence` (`"logged"` or `"unlogged"`) is absent
when it equals the table's persistence when the identity is created (`CREATE TABLE`, `ADD COLUMN`, `ADD
GENERATED`). A qualified `SEQUENCE NAME` in the table's schema is the unqualified name; in another schema
it is `SequenceOwnerSchema` with `relation "s.t" does not exist` (PostgreSQL looks the table up in the
sequence's schema; it does not report 55000). On a temporary table both options are
`InvalidTemporaryTable` (`cannot set logged status of a temporary sequence`, 42P16). `ALTER TABLE … SET
LOGGED | UNLOGGED` that changes the table's persistence removes `sequencePersistence`
(`identitiesAfterPersistence`), except for a column `ADD COLUMN` creates in the same statement, which keeps
the persistence the table had (PostgreSQL links that sequence after the change); `ADD GENERATED` in the
same statement follows the table. `SET LOGGED` of a logged table changes nothing. `RENAME TO` and `RENAME COLUMN` keep PostgreSQL's
name: `keepSequenceNames` (`model/alterations.ts`, next to `keepNames`) records the name the sequence
had when it no longer equals the derived one, and drops the record when it does again; `SET SCHEMA`
moves the sequence under its name. `applyRenames` (`migration/canonical.ts`) applies the same rule to the
renames of a diff, so `diff` sees a changed `sequenceName`. A `SEQUENCE NAME` that is a relation of the
schema, the table itself, a constraint index of the table or another explicit name of the table is
`RelationNameCollision` (`relation "x" already exists`, `identityNameProblem`); an explicit name also
collides with the derived sequence of a table that exists. A derived name is only checked at `generate`
(`ImplicitSequenceNameCollision`), since PostgreSQL picks another one. `RESTART` changes nothing in
the model and gives no row flow; it is checked against the bounds the same statement leaves
(`RESTART value (n) cannot be less than MINVALUE (m)`, `… greater than MAXVALUE (m)`, 22023). It takes
ACCESS EXCLUSIVE on the table, as every identity change (`pg_locks`, confirmed natively with the
sequence's RowExclusive and ShareRowExclusive locks, which no cost reports). `introspect` of the driver
reads the name too (`inspect.ts`), and its fingerprint shows it.

**Sequence persistence and schema (PGT-04-10).** `ALTER SEQUENCE [IF EXISTS] [s.]n SET LOGGED | UNLOGGED` parses to
`AlterSequenceSetPersistence { ifExists, unlogged }` and `… SET SCHEMA s` to `AlterSequenceSetSchema { ifExists, target }`;
`IF EXISTS` is taken before these two only, and any other action keeps `ALTER SEQUENCE IF EXISTS is not supported yet`.
The persistence of a sequence of the model is the `unlogged: true` key of its `definition` (absent when logged);
`ALTER SEQUENCE … option` keeps it. On an identity's sequence it sets that identity's `sequencePersistence`
(absent when it equals the table's), in any document (`setSequencePersistence`). A serial column's sequence takes the
persistence of its table in `CREATE TABLE` and `ADD COLUMN`; `ALTER TABLE … SET LOGGED | UNLOGGED` that changes the
table's persistence sets it on every sequence the table owns, `OWNED BY` ones included, except those of serial columns
`ADD COLUMN` creates in the same statement (`ownedSequencesAfterPersistence`); `OWNED BY` alone changes nothing. `serialColumns`
expects `unlogged: true` exactly when the table is unlogged, so a serial that differs is written as a sequence of its own.
`SET SCHEMA` of an identity's sequence or of one with an `owner` is `SequenceOwnerSchema` with PostgreSQL's
`cannot move an owned sequence into another schema` (0A000), before the schema is looked up; an unowned sequence moves
(`moveSequence`) with `UndeclaredNamespace` and `RelationNameCollision` (`relation "n" already exists in schema "s"`), and its `nextval`
defaults, views and comments follow as in a rename. `IF EXISTS` on a missing sequence has no effect; a relation that is not a sequence
is `NotASequence`. No row flow; locks and costs are those of the other `ALTER SEQUENCE` forms. `fromDatabaseSchema` writes
`ALTER SEQUENCE … SET UNLOGGED` after the `CREATE SEQUENCE` of an unlogged sequence; `canonicalDatabaseSchema` keeps the key. `generate`
still refuses an unlogged sequence (`sequenceSyntax` without `persistence`) until PGT-04-11. Checked natively in
`tests/native/sequence-persistence.ts` against `pg_class.relpersistence` and `relnamespace`.

**Generate.** A new identity writes `SEQUENCE NAME`, and `LOGGED` or `UNLOGGED` when `sequencePersistence`
is present, in its options (`columnConstraintSyntax`; `fromDatabaseSchema` and the plan's `AddIdentity`).
A changed persistence is `ALTER SEQUENCE [schema.]name SET LOGGED | UNLOGGED` (PGT-04-11),
written in phase 9e after the table's `SET LOGGED | UNLOGGED` (phase 9d) and the sequence renames. For
each kept identity (not a column the tail re-creation or a retype adds again) and each kept sequence,
`lower.ts` computes the persistence the earlier statements leave: the table's new persistence when the
table changes and owns it (an identity always; a sequence only if the owner is the same after renames, as
phase 6a releases the others until phase 11b), else the persistence it had, or for a new identity its
option or the table's before the change. It writes `SET` only where that differs from the target's:
`sequencePersistence`, else the table's, for an identity; `unlogged` for another sequence. A created
sequence with `unlogged: true` is `CREATE SEQUENCE` then `SET UNLOGGED` in phase 8b (no statement that
creates a sequence gives it that persistence yet). A sequence no column owns that moves schema stays drop
and create with `SequenceDataLoss`. Down migrations use the same rules. Fixtures `identity-unlogged-create`,
`identity-unlogged-add`, `identity-persistence-change` (`migrations`) and `identity-unlogged-table`,
`sequence-unlogged`, `serial-unlogged-table` (`migrations-driver-pending`: the driver reads neither
unlogged tables nor unlogged sequences that are not identities'), applied natively up and down. The driver
(PGT-04-12) reads `relpersistence` of each identity sequence into `sequencePersistence` (absent when logged,
as the table is: unlogged tables are refused), so the fingerprint shows it; an unlogged sequence that no
identity owns stays refused. Native round trip: `libs/postgresql-driver/tests/native.test.ts`. A changed
`sequenceName` of a kept identity is `ALTER SEQUENCE [schema.]old RENAME TO new`, in phase 8 after the
table, column and owned-sequence renames (`identityRenameOps` in `migration/lower.ts`), up and down.
This changes the output of a table or column rename of an identity column on purpose: it renames the
sequence to the name the target declares. ADR 0047's tail re-creation keeps its rule (the old sequence
is renamed aside, the position copied) with the actual name of the old and of the new sequence.

**Native checks** (`tests/native/identity-options.ts`, PostgreSQL 18.7): the sequence names of
`pg_class` and `pg_depend` after `SEQUENCE NAME`, renames, `SET SCHEMA`, `ALTER SEQUENCE … RENAME TO`
and `RESTART`, replayed and written back; `pg_class.relpersistence` of each identity sequence (snapshot
`identitySequences` holds it) after `LOGGED`, `UNLOGGED`, `CREATE UNLOGGED TABLE`, `ADD COLUMN`, `ADD
GENERATED` and `SET LOGGED | UNLOGGED`, alone and in one statement, replayed and written back; the
refusals and their codes; the locks. Migration fixtures
`identity-sequence-name` and `rename-table-identity`, applied up and down.

**Breaking changes:** `RenamedIdentitySequence` and `takeRenamedSequences` are removed;
`renamedSequenceProperty` is `sequenceNameProperty` and the `renamed` field of `identitySequences` is
`explicit`; `IdentityColumnConstraint.options`, `AlterTableAddIdentity.options` and the plan's
`AddIdentity.options` are `IdentityOption[]`; `AlterIdentityChange` gains `Restart` and
`SequenceName`; `rejectedSequenceOptions` no longer lists `SEQUENCE NAME` and `RESTART` (the sequence
statements keep their own lists); `sequenceOptions` is `identityOptions(names)`; the fingerprint of the
driver gains the identity sequence `name`; `identitySequenceName` is exported. PGT-04-10: the `AlterSequence` union gains `AlterSequenceSetPersistence` and
`AlterSequenceSetSchema`; the `definition` of a sequence gains `unlogged`, so the serial sequences of unlogged tables carry it;
`sequenceSyntax` takes a `persistence` flag. PGT-04-9: `IdentityOption`
gains `Persistence` and `SequenceName` gains `schema`; `withoutDerivedSequenceName` is `identityInTable`
(with the table's persistence); the `Identity` entry gains `sequencePersistence`.

**Changed messages:** `ALTER COLUMN … RESTART` is no longer refused; `LOGGED`, `UNLOGGED` and a qualified
`SEQUENCE NAME` in identity options are accepted instead of `… is not supported yet`; `SET LOGGED` and
`SET UNLOGGED` of a column are `IncompatibleChange` instead of a parse error. PGT-04-10: `ALTER SEQUENCE … SET LOGGED | UNLOGGED | SET SCHEMA` are
accepted instead of `… is not supported yet`; `ALTER SEQUENCE IF EXISTS` with another action reports its message after the sequence name.

## Trigger states (ADR 0056 Decision 8.4, PGT-04)

PGT-04-6. `ENABLE | DISABLE [REPLICA | ALWAYS] TRIGGER name | ALL | USER`: parse, replay, model, write-back and data flow. PGT-04-7: the lowering in `generate` and the `UnreproducibleTriggerState` refusal.

**Parse.** `AlterTableSetTriggerState { mode: "ORIGIN" | "REPLICA" | "ALWAYS" | "DISABLED", trigger: { name } | "ALL" | "USER" }`, an `AlterTableStatementAction` of its own, in action lists, pass 11 (`AT_PASS_MISC`). PostgreSQL's grammar takes `ALL` and `USER` only after a plain `ENABLE` or `DISABLE`; `ENABLE REPLICA | ALWAYS TRIGGER ALL` is a syntax error there and here (checked natively), so internal triggers can only be set to `origin` or `disabled` by a statement. There is no `SYSTEM` selector: `TRIGGER system` and a quoted `"ALL"` or `"USER"` are names.

**Model.** The state is `disabled`, `replica` or `always`, absent for `origin` (`model/trigger-states.ts`). A user trigger holds it as the `enabled` key of its `definition`. A foreign key holds `checkTriggers` (its triggers on the referencing table) and `actionTriggers` (those on the referenced table), a deferrable `PRIMARY KEY` or `UNIQUE` constraint `recheckTrigger`, in the `properties` of the column or table constraint. `EXCLUDE` holds it too (PGT-05-5). `UnsupportedTrigger` accepts `enabled` and refuses any other value than the three states. `canonicalDatabaseSchema` keeps the keys.

**Replay** (`setTriggerState`, `model/alterations.ts`). A name resolves to a user trigger of the table. A name that no user trigger has and that has the form of an internal name (`RI_ConstraintTrigger_a_<digits>`, `RI_ConstraintTrigger_c_<digits>`, `PK_ConstraintTrigger_<digits>`, `Unique_ConstraintTrigger_<digits>`, case-sensitive: PostgreSQL's names are mixed case, so it takes a quoted name) is `UnreproducibleTriggerState`, naming the table and the trigger; any other is `UndeclaredTrigger` with PostgreSQL's text, `trigger "x" for table "t" does not exist`. `ALL` sets the user triggers, the check side of the table's foreign keys, the action side of every foreign key that references it (its own included) and the recheck trigger of its deferrable keys; `USER` the user triggers only. A statement is all or none, like any `ALTER TABLE`. States follow what PostgreSQL does (`tests/native/trigger-state.ts`, PostgreSQL 18.7): a foreign key or deferrable key that is added, dropped and added again starts in `origin`; renaming a trigger's table, a constraint, a column or the table keeps the states; `CREATE OR REPLACE TRIGGER` enables the trigger in `origin` again; `ALTER COLUMN … TYPE` re-creates, hence resets to `origin`, every foreign key that has the column on its referencing or its referenced side and every deferrable key that has it, and nothing else, even for a type that changes nothing (`resetRebuiltStates`). The lock is SHARE ROW EXCLUSIVE on the named table only (`AlterTableGetLockLevel`, confirmed with `pg_locks`), with no rewrite, no scan and no row flow. `UnreproducibleTriggerState` is a precondition code of `script-diagnostics.ts` (shown by the language service) and a `MigrationDiagnosticCode` for PGT-04-7. The language service highlights a named trigger as a use of that trigger, so a rename of the trigger edits it; `UndeclaredTrigger` is shown only for a trigger the document declares, as `DROP TRIGGER`'s is.

**Partition trees.** Without `ONLY`, a state set on a partitioned table or a partition follows the clones; see "Partitions: foreign keys and triggers".

**Write back** (`stateStatements`, `model/triggers.ts`). After the triggers, per table in model order: `ALTER TABLE t DISABLE TRIGGER ALL` when its internal states (check sides of its foreign keys, action sides of those that reference it, recheck triggers) are all `disabled`; then, for the user triggers whose state differs from what `ALL` left, one `… TRIGGER USER` when they all share one state that `USER` can set, else `… TRIGGER name` in name order. Internal states in more than one mode, or one that `ALL` cannot give (`replica`, `always`), are an `EncodeError` with the message of `unreproducibleStatesMessage`, which names the table and its constraints; PGT-04-7 reuses it for the diff refusal. The written text is replayed and compared with the model, so a state on a constraint that has no such trigger is refused too.

**Data flow** (`model/data-flow.ts`). `firedTriggers` skips `disabled` and `replica` triggers (replay runs in the origin role), so `TriggersFire` lists only the triggers that fire and `sideWrites` does not count them. A foreign key's action is dropped from the side writes when its `actionTriggers` is `disabled` or `replica` (`ForeignKeyReference.actionTriggers`). No other check reads a foreign key: the fit checks assume none holds (`uniqueKeys` already ignores deferrable keys, whose recheck trigger decides), so `checkTriggers` and `recheckTrigger` change no flow today.

**Generate** (`migration/trigger-states.ts`, called by `lowerMigration` after the tail statements, so after every statement that creates a trigger). A state never rebuilds anything: `sameDefinition` ignores `checkTriggers`, `actionTriggers` and `recheckTrigger`, and phase 2c compares triggers without `enabled`. The migration then computes, per slot, the state the statements leave and the state the after model wants. Left: `origin` for a trigger the migration creates (phase 12a), a constraint it adds or adds again (`createdConstraints`, a created table), and a deferrable key whose column an `ALTER COLUMN … TYPE` rewrites; the before state otherwise (`keptConstraints`, the before triggers by after key). A table whose slots differ gets `ENABLE | DISABLE TRIGGER ALL`, which also gives its user triggers that state; then the user triggers that differ are written as one `… TRIGGER USER` when all of them differ to the same `origin` or `disabled`, else by name in name order. A slot that differs on a table whose wanted internal states are in more than one mode, or `replica` or `always`, is `UnreproducibleTriggerState` (`MigrationPlanError`, message of `unreproducibleStatesMessage`); the same states left as they are, or a model that only holds them, are not refused. `fromDatabaseSchema` of the lowering validation drops those tables' internal states first (`withoutUnreproducibleStates`), so the refusal is the diagnostic and not an `EncodeError`. Down migrations lower the reversed models with the same rules. Output for models without states is unchanged. Fixtures `trigger-state-user`, `trigger-state-all` and `trigger-state-rebuilt-fk` are in `fixtures/migrations-driver-pending/`: the driver does not read a disabled trigger or the internal triggers yet (`Unsupported live schema object disabled trigger`). They run natively up and down against `pg_trigger.tgenabled`; `tests/trigger-migrations.test.ts` covers the rules and the refusal.

**Native checks** (`tests/native/trigger-state.ts`, PostgreSQL 18.7): 23 forms replayed against `pg_trigger` (`tgenabled` per user trigger, per foreign key side and per recheck trigger, the `internalTriggers` and `triggers.enabled` of the catalog snapshot) and written back; the sets of `ALL` and `USER`; the refusals and their messages; the internal names against the pattern; the locks and costs.

**Breaking changes:** `AlterTableStatementAction` gains `AlterTableSetTriggerState`; `ENABLE | DISABLE [REPLICA | ALWAYS] TRIGGER` is accepted instead of rejected (the `rejected/out-of-scope` fixtures `trigger-enable` and `trigger-disable` are removed; a `valid/` fixture waits for the driver, because the native migration and extract checks run `generate` and `extract` over every valid fixture, which do not read states yet); the trigger `definition` key `enabled`, the constraint properties `checkTriggers`, `actionTriggers` and `recheckTrigger`, `UnreproducibleTriggerState` in `MigrationDiagnosticCode`; `ForeignKeyReference` gains `actionTriggers` and `checkTriggers`; the native catalog gains `internalTriggers` and `triggers.enabled`. `diff` reports a changed state as a changed trigger or constraint; `generate` writes it as `ENABLE | DISABLE TRIGGER`. `AlterTableAction` of the migration plan gains `AlterTableSetTriggerState`.

## Indexes (ADR 0056 Decisions 2, 3 and 10.2, PGT-06)

PGT-06-1: `CREATE INDEX` without a name and `NULLS [NOT] DISTINCT`.

**Parse.** `CreateIndex.name` is absent when not written; PostgreSQL's grammar requires a name only after `IF NOT EXISTS`, and so does the codec. `CreateIndex.nulls` is `"DISTINCT" | "NOT DISTINCT"`, present exactly when written, after `INCLUDE` and before `WHERE`, on unique and non-unique indexes alike (PostgreSQL 18.7 accepts both and stores `indnullsnotdistinct` for both). `NamedCreateIndex` is a `CreateIndex` with its name: what `indexModel` takes and `indexSyntax` and the migration plan give.

**Derived name** (`derivedIndexName`, `migration/names.ts`, beside the constraint names). `ChooseIndexColumnNames`: each term is named by its column, else by `FigureColname` of its expression (the function name, `case`, the type of a cast of a non-column, …), else `expr`; the `INCLUDE` columns follow (PostgreSQL 18.7 names them too: `(a) INCLUDE (b)` is `t_a_b_idx`). A name equal to an earlier one gets the counter appended without a separator (`a`, `a1`, `a2`; `expr`, `expr1`), clipped to 63 bytes. The index is `<table>_<columns>_idx` (`ChooseIndexNameAddition`, `makeObjectName`). When any relation of the schema has that name, the label becomes `idx1`, `idx2`, … (`ChooseRelationName`), the smallest free: tables, views, sequences, indexes, the indexes of primary key and unique constraints, and the sequences of identity columns, as they exist at that statement. Replay (`createIndex`, `database.ts`) derives the name, so everything after it, the model, `diff`, `generate` and `fromDatabaseSchema`, sees an explicit name: output for schemas without unnamed indexes is unchanged. Other readers of statements skip an unnamed index or use its derived name without collisions: the declared-relation sets (`declaredRelations`, `script-diagnostics.ts`), `extract.ts`, the cost items (`IndexBuild`) and the language service, which declares no symbol for it (it reports the table, the method and the columns as uses).

**Model.** `NULLS NOT DISTINCT` is the index option `postgresql:nullsNotDistinct: true`; `NULLS DISTINCT`, the default, is absent. `indexSyntax` refuses any other value. `catalogSnapshot` gains `indnullsnotdistinct` per index.

**Native checks** (`tests/native/index-names.ts`, PostgreSQL 18.7): 31 setups replayed against `pg_class` (duplicate and expression names, `INCLUDE`, long names, collisions with tables, views, sequences, indexes and constraint indexes, other schemas) and written back; `indnullsnotdistinct` for unique and non-unique indexes.

**Breaking changes:** `CreateIndex.name` is optional and `CreateIndex` gains `nulls`; the "an unnamed index" and `NULLS [NOT] DISTINCT` rejections are removed; the index option `postgresql:nullsNotDistinct`; `makeObjectName` callers are unchanged; `figure` of `model/query-result-types.ts` is exported.

PGT-06-2: `WITH (…)`, `TABLESPACE` and operator class parameters.

**Parse.** After `NULLS`: `[WITH (name [= value], …)] [TABLESPACE name]`, then `WHERE`, PostgreSQL's order. `CreateIndex.parameters` and `CreateIndex.tablespace` are present exactly when written; `IndexTerm.opclassParameters` holds `opclass (name = value, …)`. All reuse `storageClauseCodecs` of `codecs/create-table/storage-clauses.ts`. The "operator class with parameters", `WITH` and `TABLESPACE` rejections are removed.

**Model** (index options and term keys; absent when equal to the default):

| Key                      | Value                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `postgresql:parameters`  | sorted `name=value` reloptions texts, as the table key; `WITH (deduplicate_items)` is `deduplicate_items=true`                                                                                         |
| `postgresql:tablespace`  | the name; `pg_default` is absent (Decision 3.2)                                                                                                                                                        |
| term `opclassParameters` | `name=value` texts in written order, as `pg_attribute.attoptions` stores them; recorded, never checked (Decision 3.3). A term with parameters keeps its operator class even when it is the default one |

**Checks** (`indexStorageParameters`, `model/storage-parameters.ts`, `reloptions.c` of PostgreSQL 18; replay reports `IncompatibleChange` as `CREATE INDEX schema.name: <PostgreSQL's 22023 message>`, before anything is modelled). Namespaces are refused first (`unrecognized parameter namespace "toast"`), then each name, repeat and value in written order, as for tables. Lists, verified against 18.7:

| Method       | Parameters                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| btree        | `fillfactor` 10..100, `deduplicate_items` bool, `vacuum_cleanup_index_scale_factor` real 0..1e10 (deprecated, still accepted) |
| hash, spgist | `fillfactor` 10..100                                                                                                          |
| gist         | `fillfactor` 10..100, `buffering` enum `on`, `off`, `auto`                                                                    |
| gin          | `fastupdate` bool, `gin_pending_list_limit` 64..INT_MAX                                                                       |
| brin         | `pages_per_range` 1..131072, `autosummarize` bool                                                                             |

Parameters of an extension access method (`hnsw`, `ivfflat`) are recorded as written (sorted), unchecked. Constraint indexes (PGT-05-4) call the same `indexStorageParameters`.

**Generate.** `indexSyntax` writes the clauses of a new index (values as strings, which PostgreSQL reads for every type); `canonical` keeps the keys; a changed property is `ALTER INDEX` (PGT-06-4, below). `extract` takes the two options from the parsed `pg_get_indexdef`.

**Native checks** (`tests/native/index-properties.ts`, PostgreSQL 18.7): each method's parameters, every clause together, operator class parameters and a real tablespace, replayed, written back and compared by `catalogSnapshot` (now with `reloptions`, tablespace and `attoptions` per index); 20 bound and name refusals compared with PostgreSQL's message; operator class parameters PostgreSQL refuses are recorded. Fixture `migrations-driver-pending/index-properties-create`: the driver refuses indexes with storage parameters or operator class parameters (`Unsupported live schema object index`); move it to `migrations` when it reads them.

**Breaking changes:** `CreateIndex` gains `parameters` and `tablespace`, `IndexTerm` gains `opclassParameters`; the index options `postgresql:parameters` and `postgresql:tablespace` and the term key `opclassParameters`; `defaultTablespace` of `model/table-options.ts` is exported.

## ALTER INDEX (ADR 0056 Decisions 2, 3 and 3.4, PGT-06-3)

`ALTER INDEX` in `codecs/alter-index.ts` (statement key `ALTER_INDEX`, class structural): `AlterIndex` (`actions`: `SetTablespace`, `SetParameters`, `ResetParameters`, `SetStatistics`, as a comma list, which PostgreSQL's `alter_table_cmds` allows), `AlterIndexRename`, `AlterIndexDependsOn` (no `IF EXISTS`, as PostgreSQL has none) and `AlterIndexMoveAll`. `ATTACH PARTITION` is `AlterIndexAttach`, alone in its statement (PGT-08-6, "Partitions: indexes and keys"); any other table action is not read. The column of `SET STATISTICS` is a number only (`Iconst`, 32 bits); `DEFAULT` is the same as -1.

**Model** (`model/alter-index.ts`). A plain index holds `postgresql:tablespace`, `postgresql:parameters` (sorted `name=value` texts), `postgresql:statistics` (`[{ column, target }]` sorted by column number, targets 0 to 10000; -1 and DEFAULT remove the entry, above 10000 is clamped) and `postgresql:dependsOn` (sorted names). The index of a `PRIMARY KEY` or `UNIQUE` constraint holds `tablespace`, `parameters` and `dependsOn` in the constraint's properties (the constraint has no statistics: its columns are never expressions). Each is absent when empty or default.

**Replay.** All actions of a statement apply in order or none. Refusals, checked natively (`tests/native/alter-index.ts`), mirror PostgreSQL's texts: a missing index is `UndeclaredIndex` `relation "x" does not exist` (a missing schema is reported the same way); a table, view or sequence is `WrongObjectKind` `"x" is not an index`; the column number of `SET STATISTICS` is checked first against 1..32767, then the target (< -1 is too low), then the index (column out of range, included column, non-expression column); `SET (…)` ignores `toast.` items as PostgreSQL does for an index and refuses another namespace; `RESET` with a value, and two `SET TABLESPACE`, are refused; a missing extension is `UndeclaredExtension`, also for `NO DEPENDS`. `RENAME TO` of a key's index renames the constraint (`renameConstraint`); a name already taken by a relation, an index or a constraint index is `RelationNameCollision`; the clustering and replica identity properties and the index comment follow. **Known difference:** PostgreSQL also renames a table, view or sequence through `ALTER INDEX … RENAME TO`; replay refuses it. `ALL IN TABLESPACE` moves the plain and key indexes in the tablespace of the structure tables owned by one of the `OWNED BY` roles (`ownedByAny`, shared with `ALTER TABLE ALL IN TABLESPACE`); temporary and external tables are left alone.

**Other statements.** `DROP EXTENSION` drops the plain indexes that depend on the extension (`dropIndexes`, so a foreign key that needs one refuses) and is refused (`DependentObject`) while a key's index depends on it, as PostgreSQL refuses without `CASCADE`. `ALTER COLUMN … TYPE` rebuilds the indexes that use the column, which loses `statistics` and `dependsOn` but keeps parameters and tablespace (`resetRebuiltIndexes`, checked natively).

**Costs.** Locks are those of `pg_locks` (PostgreSQL 18.7), taken on the index and never on its table: `SET TABLESPACE` and `[NO] DEPENDS ON EXTENSION` take ACCESS EXCLUSIVE (a `Lock` item whose `table` is the index), `SET TABLESPACE` to another tablespace also a `Rewrite` item; `RENAME`, `SET`, `RESET` and `SET STATISTICS` take SHARE UPDATE EXCLUSIVE, which no item reports. `ALL IN TABLESPACE` locks and rewrites each moved index. There is no row flow.

**Write back.** `indexPropertyStatements` (`model/tables.ts`) writes one `ALTER INDEX … SET STATISTICS` per index and one `DEPENDS ON EXTENSION` per extension, for plain and key indexes, after the table's indexes and property statements; `tableStatements` leaves the two options out of `CREATE INDEX`, `tableConstraintSyntax` leaves `dependsOn` out of the constraint. `indexSyntax` refuses them, so callers pass `withoutAlterOptions(index)` and write them as `ALTER INDEX` (PGT-06-4, below). `canonical` keeps the keys. `extract` puts the statements in the part of their table. The native catalog snapshot reports `statistics` (`attstattarget` per index column) and `dependsOn` (`pg_depend` type `x`) per index.

**Native checks** (`tests/native/alter-index.ts`, PostgreSQL 18.7): 33 forms replayed, written back and compared by `catalogSnapshot`; 33 refusals with PostgreSQL's SQLSTATE and message; `DROP EXTENSION` of a dependent index and of a key's; the locks of nine forms against the cost items; `ALL IN TABLESPACE` with a real tablespace and a role. `tests/alter-index.test.ts` covers parse, print, replay, costs and write-back without a server. The coverage report shows the `ALL IN TABLESPACE` probes blocked by the role setup, as for `ALTER TABLE`.

**Breaking changes:** the statements `AlterIndex`, `AlterIndexRename`, `AlterIndexDependsOn` and `AlterIndexMoveAll` (type `AlterIndexStatement`); the index options `postgresql:statistics` and `postgresql:dependsOn` and the constraint property `dependsOn`; the catalog snapshot rows of indexes gain `statistics` and `dependsOn`; `decodeMoveAll`, `encodeMoveAll`, `holderOfName`, `setIndexes`, `moveComments`, `slot`, `parameterKey` and `withoutAlterOptions` are exported.

PGT-06-4: generate.

**Generate** (`migration/index-properties.ts`, `lower.ts`). An `IndexChanged` that differs only in `postgresql:parameters`, `postgresql:tablespace`, `postgresql:statistics` or `postgresql:dependsOn` (`withoutIndexProperties` equal) is not dropped: `indexAlterations` gives one `ALTER INDEX` per change (`SET (…)` for new or changed parameter texts, `RESET (…)`, `SET TABLESPACE` with `pg_default` for a removed one, `ALTER COLUMN n SET STATISTICS` with `DEFAULT` for a removed target, `DEPENDS ON EXTENSION`, then `NO DEPENDS ON EXTENSION`). A key constraint matches its before constraint modulo `parameters`, `tablespace` and `dependsOn` (`withoutKeyIndexProperties`), so it is kept and altered on its name instead of dropped and added. A new, rebuilt or new-table index and key get their statistics and dependencies after creation (`CREATE INDEX` and `ADD CONSTRAINT` carry parameters and tablespace). The `AlterIndex` operations run after the indexes and the table properties that name them and before `DROP EXTENSION`, so a dependency is removed before its extension goes. An index that a later rule rebuilds (retyped column, recreated function) is written in full instead. A property of an index built after `COMMIT` with `CONCURRENTLY` is `UnsatisfiableOrder`, as for table properties. A retype (`ALTER COLUMN … TYPE`) rebuilds the indexes that use the column (`indexUsesColumn`, `keyUsesColumn`), which loses their statistics targets and extension dependencies, so `generate` writes them again after the type change (PGT-06-5; fixture `index-properties-retype`). Down migrations use the same rules. Fixtures (`tests/fixtures/migrations`, applied natively up and down): `index-properties-change`, `index-statistics`, `index-depends-extension`, `constraint-index-parameters-change`; the tablespace is covered by `tests/migration.test.ts` only, as the fixture server has none. `index-properties-change`, `index-depends-extension` and `constraint-index-parameters-change` are in `migrations-driver-pending` (the driver cannot read indexes with parameters or dependencies yet); the driver's script allowlist accepts `ALTER INDEX`.

**Breaking changes:** `MigrationOperation` gains `AlterIndex`; `indexPropertyStatements` returns `AlterIndex | AlterIndexDependsOn`; `resetParameter` is exported from `migration/table-properties.ts`; `keyIndexProperties` and `plainIndexProperties` from `model/alter-index.ts`.

## Constraint validity, enforcement and inheritability (ADR 0056 Decisions 2.4 and 8, PGT-05)

PGT-05-2. `NOT VALID`, `[NOT] ENFORCED`, `NO INHERIT`, table-level `NOT NULL`, `VALIDATE CONSTRAINT` and `ALTER CONSTRAINT`: parse, replay, model, write-back. Data flow, fit and costs are PGT-05-3; lowering a change in place is PGT-05-8.

**Parse.** `decodeAttributes` (`codecs/create-table/clauses.ts`) reads PostgreSQL's `ConstraintAttributeSpec` in any order and refuses, per kind, what PostgreSQL refuses (checked natively, `tests/native/constraint-validity.ts`). `CHECK`: `NO INHERIT`, `NOT VALID`, `[NOT] ENFORCED`; `FOREIGN KEY`: deferrability, `NOT VALID`, `[NOT] ENFORCED`; `NOT NULL col`: `NO INHERIT`, `NOT VALID`; `UNIQUE` and `PRIMARY KEY`: deferrability. A column constraint is narrower, as the grammar is: `NOT NULL [NO INHERIT]`, `CHECK (…) [NO INHERIT] [[NOT] ENFORCED]` (`NO INHERIT` only straight after the parenthesis), `REFERENCES … [deferrability] [[NOT] ENFORCED]`; `NOT VALID` is not a column attribute. `INITIALLY DEFERRED NOT DEFERRABLE` and `ENFORCED NOT ENFORCED` are refused; the refusals are parse errors worded `a <KIND> constraint without <WORD>`. AST: `enforced?: boolean` (written), `noInherit?: true`, `notValid?: true` on the nodes above; `NotNullTableConstraint { column, name?, noInherit?, notValid? }` joins `TableConstraint`, written `NOT NULL col [NO INHERIT] [NOT VALID]` after the `CONSTRAINT name`. `ALTER TABLE` gains `ValidateConstraint { name }`, `AlterConstraint { name, deferrable?, initially?, enforced? }` (at least one attribute; `NOT VALID` refused) and `SetConstraintInheritance { name, inherit }`, all in pass 11 (`AT_PASS_MISC`, checked: `VALIDATE` and `ALTER CONSTRAINT` run after an `ADD` of the same statement). `ADD CONSTRAINT … NOT NULL` is pass 8: after `SET NOT NULL` (pass 7) and before a key's pass 9 (so `ADD PRIMARY KEY (c), ADD CONSTRAINT n NOT NULL c` names the constraint `n`).

**Model.** `Constraint.properties` keys `notValid`, `notEnforced` and `noInherit`, each `true` or absent. PostgreSQL stores `NOT ENFORCED` as not valid (`convalidated` false), so `notEnforced` always comes with `notValid`. A table-level `NOT NULL` is the column's own `NotNull` entry: named by `name` only when written, merged with the column's (an explicit name wins; two names, or `NO INHERIT` on one only, are `IncompatibleChange` with PostgreSQL's 42601 text). A `NOT NULL NO INHERIT` on a primary key column is refused in `CREATE TABLE`, as PostgreSQL refuses it. `canonicalDatabaseSchema` keeps the keys (and `noInherit`, `notValid` of a `NotNull` entry).

**Replay** (`model/alterations.ts`). `CREATE TABLE` makes `NOT VALID` constraints valid (`createdValid`), but not `NOT ENFORCED` ones. `ADD … NOT VALID` records `notValid`; `ADD … NOT ENFORCED` records both. `VALIDATE CONSTRAINT` (`validateConstraint`) clears `notValid` on a `CHECK`, foreign key or `NOT NULL`; it refuses `NOT ENFORCED` (`cannot validate NOT ENFORCED constraint`) and any other kind (`cannot validate constraint "x" of relation "t"`). `ALTER CONSTRAINT` (`alterConstraint`): deferrability only on foreign keys (`… is not a foreign key constraint`), enforcement only on foreign keys (`cannot alter enforceability of constraint …`); a written deferral attribute sets both `deferrable` and `initially`, so `INITIALLY IMMEDIATE` alone makes the key not deferrable and `INITIALLY DEFERRED` alone makes it deferrable; `NOT ENFORCED` of an enforced key sets `notEnforced` and `notValid` and drops `checkTriggers` and `actionTriggers`; `ENFORCED` of a not enforced key clears both (it validates the data, which replay cannot know: PGT-05-3 treats the rows as unchecked), and of an enforced key changes nothing, `notValid` stays. `[NO] INHERIT` (`setConstraintInheritance`) is for `NOT NULL` only (`… is not a not-null constraint`). `ADD NOT NULL` (`addNotNull`) on a column that has one: no change when compatible; another name is `cannot create not-null constraint …`, another `NO INHERIT` is `cannot change NO INHERIT status of NOT NULL constraint …`, a `NOT VALID` one met by a valid `ADD` is `incompatible NOT VALID constraint …` (all 55000, `IncompatibleChange`). `SET NOT NULL` validates a `NOT VALID` one and is refused on a `NO INHERIT` one. A missing constraint of `VALIDATE` and `ALTER CONSTRAINT` is `UndeclaredConstraint` with PostgreSQL's text. A `NOT ENFORCED` foreign key has no internal triggers: `isForeignKeyConstraint` is false for it, so `ALL` and `USER` skip it and the trigger-state writer sees no slot; `ENFORCED` creates them in `origin` mode.

**Data flow and costs** (PGT-05-3, `model/data-flow.ts`, `model/data-flow-costs.ts`). `notNull` takes `writing`: a read domain refuses `NULL` only for a NOT NULL that is neither `notValid` nor `notEnforced` (existing rows may hold `NULL`); the write domain (`targets`) still refuses it for a `notValid` one, as PostgreSQL checks new rows, and never for a `notEnforced` one. A `NOT ENFORCED` foreign key (`ForeignKeyReference.notEnforced`) adds no cascaded side write; a `NOT VALID` one still does. `CHECK` constraints are not used by domains or by `fit-guard.ts` (which judges types only), so they need no rule. Costs: `ADD … NOT VALID` and `NOT ENFORCED` scan nothing (`constraintCosts`); `VALIDATE CONSTRAINT` scans (`check`, `foreign key` or `not null`) only a constraint that is not valid and takes no reported lock (SHARE UPDATE EXCLUSIVE); `ALTER CONSTRAINT` takes SHARE ROW EXCLUSIVE (`AlterTableGetLockLevel`) and scans when it turns a `NOT ENFORCED` key to `ENFORCED`. Locks are from the PostgreSQL 18 source; the `pg_locks` check is left to the runner's native validation. Table-level `ADD … NOT NULL` still reports no scan, as before.

**Write back.** `tableConstraintSyntax` and `columnConstraintSyntax` write the keys (`notEnforced` as `enforced: false`, a lone `notValid` as `NOT VALID`); a column constraint cannot say `NOT VALID` and is refused. A constraint that is not valid and enforced is written by `tableAdditions` (`model/tables.ts`): one `ALTER TABLE … ADD` per constraint after the `CREATE TABLE`, for the first such table constraint and every table constraint after it (so they read back in order), and for each `NOT NULL` that is not valid (`ADD CONSTRAINT n NOT NULL col NOT VALID`). `generate` appends them after a created table (`createTableOps`, `migration/lower.ts`, through `tableAdditionConstraints`), and writes an added constraint's keys through `tableConstraintSyntax`. Known limits: a `NOT NULL NO INHERIT` on a primary key column is replayed but cannot be written back (`EncodeError`; `CREATE TABLE` refuses it); a phased (expand and contract) migration writes the `NOT NULL` of a new table without its `NO INHERIT` or `NOT VALID` (PGT-05-8). The catalog snapshot (`tests/native/catalog.ts`) gains `valid`, `enforced` and `noInherit` per constraint; `NOT NULL` constraints were already rows.

**Generate, in place** (PGT-05-8, `propertyChange`, `migration/lower.ts`). A kept CHECK or foreign key (same name, same definition but its validity, enforcement and, for a foreign key, deferrability keys) is matched in a third pass, after the exact ones, and changed by `AlterTableConstraintPropertyAction`s (`migration/plan.ts`, written by the `ALTER TABLE` codec) in phase 11 after the adds: `VALIDATE CONSTRAINT` for `notValid` to absent; `ALTER CONSTRAINT [NOT] DEFERRABLE [INITIALLY …] [[NOT] ENFORCED]` (one statement) on a foreign key, `ENFORCED` when `notEnforced` and `notValid` both go and `NOT ENFORCED` when both come. A key rebuilt for a type change or a persistence cycle drops its alters. `ENFORCED` marks the constraint created for the trigger states (its triggers are new); `ENFORCED` and `VALIDATE` carry a `RowsMayFail` warning. A kept NOT NULL (a column entry, not a physical constraint) is handled where the column is: `VALIDATE CONSTRAINT`, `ALTER CONSTRAINT … [NO] INHERIT`, or `DROP NOT NULL` then `ADD CONSTRAINT … NOT NULL … NOT VALID` for valid to not valid. Everything else drops and adds: valid to `NOT VALID`, a `CHECK`'s enforcement (PostgreSQL 18 alters it on foreign keys only), a not enforced key that stays not valid when enforced. Down migrations apply the same rules to the reversed models. Fixtures `constraint-validate`, `constraint-enforced`, `constraint-deferrable-change` and `not-null-no-inherit` apply up and down natively; the driver's `inspect` reads `notValid` and `notEnforced` on CHECK and foreign keys, so all four run through its fixture tests; `tests/migration.test.ts` covers the rest. PGT-05-9: an added NOT NULL with `NOT VALID` or `NO INHERIT`, on a kept or an added column, is written as `ADD CONSTRAINT … NOT NULL`, never as `SET NOT NULL` (a new column keeps a lone `NO INHERIT` inline), with no `RowsMayFail` for `NOT VALID`; fixtures `not-null-not-valid-kept`, `not-null-no-inherit-kept` and `not-null-not-valid-added`.

**Native checks** (`tests/native/constraint-validity.ts`, PostgreSQL 18.7): 49 forms replayed against `pg_constraint` (`convalidated`, `conenforced`, `connoinherit`, with the foreign keys' internal triggers) and written back; 23 refusals with PostgreSQL's message and the replay code; 21 statements the grammar or the attribute checks refuse, which the parser refuses too. `tests/constraint-validity.test.ts` covers parse, print, model, replay, pass order and write-back without a server.

**Breaking changes:** `rejectedAttributes` is removed; `decodeDeferrability` is `decodeAttributes` with the deferrable words only; the `NOT VALID`, `NO INHERIT`, `[NOT] ENFORCED` and table-level `NOT NULL` rejections are removed (fixtures `no-inherit`, `not-enforced`, `not-valid`, `table-not-null` of `rejected/out-of-scope`); `TableConstraint` gains `NotNullTableConstraint`, `CheckColumnConstraint`, `CheckTableConstraint`, `ReferencesColumnConstraint` and `ForeignKeyTableConstraint` gain `enforced`, `noInherit` and `notValid` as above; `AlterTableStatementAction` gains `ValidateConstraint`, `AlterConstraint` and `SetConstraintInheritance`; the constraint properties `notValid`, `notEnforced`, `noInherit`; `isForeignKeyConstraint` excludes `NOT ENFORCED` keys; `extract` reads a `NOT VALID` check text now, so its refusal test uses a text with `DEFERRABLE` (`unsupported check constraint … (Expected a CHECK constraint without DEFERRABLE …)`); the folded guard probe `CHECK NOT VALID then VALIDATE` replays. Changed messages: the `(NOT VALID is not supported)` and `(NO INHERIT is not supported)` family is gone; the refusals above are new.

## Constraint index parameters (ADR 0056 Decision 2.1, PGT-05)

PGT-05-4. `INCLUDE`, `WITH (…)` and `USING INDEX TABLESPACE` of `UNIQUE` and `PRIMARY KEY`, at column and table level, in `CREATE TABLE` and `ALTER TABLE … ADD`. `EXCLUDE` is PGT-05-5 (below); `USING INDEX` keys are a later item.

**Parse.** PostgreSQL's order: column `UNIQUE [NULLS [NOT] DISTINCT] | PRIMARY KEY [WITH (…)] [USING INDEX TABLESPACE name]` (no `INCLUDE`), then the deferral attributes; table `UNIQUE [NULLS [NOT] DISTINCT] (cols) | PRIMARY KEY (cols) [INCLUDE (cols)] [WITH (…)] [USING INDEX TABLESPACE name]`, then the attributes. `constraintIndexParameters` (`codecs/create-table/column-constraints.ts`) reads and writes `WITH` and the tablespace; the list is a grammar `definition`, so `namespace.name` is a syntax error here (`readParameters(state, false)`), unlike an index's `reloption_list`. AST: `ConstraintIndexParameters { parameters?, tablespace? }` on the four key nodes, and `include?` on the table ones; each is present exactly when written.

**Model.** `Constraint.properties` keys `include` (written order), `parameters` (the btree list checked and made canonical by `indexStorageParameters`, sorted `name=value` texts as `reloptions`) and `tablespace` (`pg_default` absent); each is absent when empty or default. A bad list is `IncompatibleChange` with PostgreSQL's text (22023): `Column a: …`, `table s.t: …` or `ALTER TABLE s.t: …` (`constraintIndexRefusal`). `columns` stays the key columns, so `uniqueKeys`, `index-properties.ts` (`CLUSTER ON`, replica identity: key columns only in PostgreSQL) and foreign key targets need no change. `include` columns are used like key columns by rename, `DROP COLUMN` (the constraint goes with it, checked natively), retype (a deferrable key's recheck trigger is recreated) and the undeclared-column check of `ADD`. An unnamed `UNIQUE` is named from its key columns followed by its `INCLUDE` columns (`t_a_b_key` for `UNIQUE (a) INCLUDE (b)`, checked natively); `PRIMARY KEY` is always `t_pkey`. `CREATE TABLE` does not check that key columns exist (existing gap, also for `include`).

**Write back and generate.** `tableConstraintSyntax` and `columnConstraintSyntax` turn the texts back into parameters (as string values) and write the clauses inline, in `CREATE TABLE` and `ADD CONSTRAINT`. A changed parameter, include list or tablespace of an existing constraint is a different definition, so `generate` drops and adds it until PGT-06-4 lowers it to `ALTER INDEX`. `canonicalDatabaseSchema` keeps the keys and renames `include`. Costs are unchanged: the index build and the unique scan of an added key. Output for schemas without the keys is byte-identical.

**Native checks** (`tests/native/constraint-index-parameters.ts`, PostgreSQL 18.7): 12 forms replayed, written back and compared with the whole catalog snapshot (which reports each index's definition, `reloptions` and tablespace, constraint indexes included), among them rename, retype, drop of an `INCLUDE` column, `CLUSTER ON` and `REPLICA IDENTITY USING INDEX`; 5 refusals of a `WITH` list with PostgreSQL's message; the statements the grammar refuses (42601); a real tablespace. Fixture `migrations-driver-pending/constraint-index-parameters-create` (up and down). `tests/constraint-index-parameters.test.ts` covers parse, print, model and write-back without a server.

**Breaking changes:** `rejectedIndexParameters` is removed; `UniqueColumnConstraint`, `PrimaryKeyColumnConstraint`, `UniqueTableConstraint` and `PrimaryKeyTableConstraint` gain `parameters` and `tablespace`, the table ones `include`; the constraint properties `include`, `parameters`, `tablespace`; `textParameters` moved from `model/indexes.ts` to `model/storage-parameters.ts`; the out-of-scope fixtures `include`, `index-with` and `using-index-tablespace` are removed; the derived name of `UNIQUE (a) INCLUDE (b)` lists `b`.

## EXCLUDE constraints (ADR 0056 Decision 3.3, PGT-05-5)

PGT-05-5. `[CONSTRAINT name] EXCLUDE [USING method] (element WITH operator, …) [INCLUDE (…)] [WITH (…)] [USING INDEX TABLESPACE t] [WHERE (predicate)] [deferrability]`, in `CREATE TABLE` and `ALTER TABLE … ADD`. The default method is btree (`gram.y`, `access_method_clause`).

**Parse.** `ExcludeTableConstraint` (`codecs/create-table/types.ts`) holds `elements` (an `IndexTerm` with `operator: SortOperator`), `method?`, `include?`, `parameters?`, `tablespace?`, `where?` and the deferrability. Terms are read by `indexTermRule` (`codecs/create-index.ts`), the method by `decodeIndexMethod`, the operator by `sortOperatorRule` (`codecs/query/order-limit.ts`): bare or `OPERATOR([schema.]op)`, not a bare `schema.op`. `EXCLUDE` is unreserved, so it starts a constraint only before `(` or `USING` (`excludeLead`; also after `ALTER TABLE … ADD`). `NOT VALID`, `NO INHERIT` and `[NOT] ENFORCED` are parse errors (PostgreSQL refuses them with 0A000 at run time). `ConstraintLexical` gains `indexTerm` and `indexPredicate`.

**Model.** Kind `Exclude`, properties `method` (absent for btree), `elements` (the index term model of `indexTermModel` plus `operator` and `operatorSchema`, both as written, never checked), `include`, `parameters`, `tablespace` (as the keys), `where`, `deferrable` / `initially` and `recheckTrigger` (a deferrable one has the internal trigger, `hasRecheckTrigger`). It has no `columns`, so `uniqueKeys` and foreign key targets ignore it. The derived name is `<table>_<columns>_excl` (`excludeName`): the term names (`expr` for an expression) then the `INCLUDE` columns, with `excl1`, `excl2` against the names of the constraints before it in the table; a collision with another relation is not emulated, as for the other derived names. A default operator class is omitted as for an index (`columnTypes` of the table; `CREATE TABLE` takes the types of its column definitions).

**Replay** (`database.ts`, `model/exclusions.ts`). The limits of the method are those of an index (`methodViolations`, `indexExtensionProblems`: `UnsupportedIndexMethodOption`, `UndeclaredOperatorClass`), then `access method "gin" does not support exclusion constraints` for `gin` and `brin` (0A000, PostgreSQL's text). A bad `WITH` list is `IncompatibleChange`. Columns of the terms, the predicate and `INCLUDE` must exist (`UndeclaredColumn`; `CREATE TABLE` checks them for `EXCLUDE` only, it does not for keys). Dependents: `DROP COLUMN` of any column it reads drops it, as for keys; a rename rewrites `elements`, `where` and `include`; `ALTER COLUMN TYPE` rebuilds it (the recheck trigger state resets); `hasOwnIndex` makes its index a relation name of the schema, so `ALTER INDEX`, `RENAME CONSTRAINT`, comments and name collisions treat it as a key's. `CLUSTER ON` it needs a btree or gist method and no predicate; `REPLICA IDENTITY USING INDEX` is refused (not unique); both give PostgreSQL's message (checked natively). `SET STATISTICS` of an expression column of its index is refused (the model does not record it). `ON CONFLICT ON CONSTRAINT` it is still refused, with the message of an index that is not an arbiter.

**Costs.** Adding it gives `IndexBuild` and a `unique` scan, as `ADD UNIQUE` does.

**Write back and generate.** `tableConstraintSyntax` writes it inline in `CREATE TABLE` and `ADD CONSTRAINT`. A change of the elements, method, predicate, `INCLUDE` or deferrability is a drop and an add; a change of `parameters`, `tablespace` or `dependsOn` alone is `ALTER INDEX` (`isKeyConstraint` is `hasOwnIndex`). A new deferrable one counts as creating an internal trigger for the trigger-state writer. The catalog snapshot (`tests/native/catalog.ts`) reports `operators` per constraint (`conexclop`); `contype x` and its index were already rows.

**Known limits.** Operators are recorded as written (ADR 0056 Decision 3.3). PostgreSQL merges identical unnamed constraints written in one `CREATE TABLE`; the model keeps both, as it does for keys. The driver's `inspect` still refuses an existing `EXCLUDE` (`unsupported constraint`), so the fixture `migrations-driver-pending/exclude-constraint` (applied natively up and down) waits for it.

**Native checks** (`tests/native/exclude.ts`, PostgreSQL 18.7): 17 forms replayed, written back and compared with the whole catalog snapshot; derived names with collisions; 4 refusals of a method or a `WITH` list with PostgreSQL's message and 2 limits of the method compared without the quotes; `CLUSTER ON` and `REPLICA IDENTITY` on a partial one; an undeclared column; a wrong operator that replay accepts and PostgreSQL refuses (42809); the grammar errors. `tests/exclude.test.ts` covers parse, print, model, dependents and lowering without a server.

**Breaking changes:** `TableConstraint` gains `ExcludeTableConstraint`; `ConstraintLexical` gains `indexTerm` and `indexPredicate`; `undeclaredIndexColumns` takes the column names; `termModel` and `termSyntax` of `model/indexes.ts` are exported as `indexTermModel` and `indexTermSyntax`; the `EXCLUDE` out-of-scope fixture and the `ADD EXCLUDE` rejections are removed.

## Temporal keys, PERIOD foreign keys and ON DELETE column lists (ADR 0056 Decision 2.1, PGT-05-6)

PGT-05-6. `UNIQUE | PRIMARY KEY (…, col WITHOUT OVERLAPS)`, `FOREIGN KEY (…, PERIOD col) REFERENCES t [(…, PERIOD refcol)]` and `ON DELETE SET NULL | SET DEFAULT (cols)` (`gram.y`: `opt_without_overlaps`, `optionalPeriodName`, `opt_column_list` of `key_action`). Checked natively on PostgreSQL 18.7.

**Parse.** `markedColumnList` (`codecs/create-table/clauses.ts`) reads a key's column list with its mark; `PERIOD` and `WITHOUT` stay unreserved (`PERIOD` marks a column only before another column name). The AST keeps every column in `columns` and flags the last one: `withoutOverlaps?: true` on `UniqueTableConstraint` and `PrimaryKeyTableConstraint`, `period?: true` on `ForeignKeyTableConstraint` (its `referencedColumns` end in the period column too). `PERIOD` on one list only, `ON UPDATE SET NULL (…)` and an empty list are parse errors. `ReferenceClause` gains `onDeleteColumns?` (also in a column `REFERENCES`).

**Model.** Keys: `withoutOverlaps` is the temporal column (the last of `columns`, which hold all). Foreign keys: `period: true` (the last column of each list), `onDeleteColumns` (a list as written, duplicates kept). Derived names use every column, as PostgreSQL does (`t_a_r_key`, `c_a_r_fkey`). A temporal key's index is GiST, so `WITH (…)` and `ALTER INDEX … SET (…)` are checked for `gist` (`keyMethod`, `model/index-properties.ts`, `model/alter-index.ts`). A rename follows `withoutOverlaps` and `onDeleteColumns`; `canonical.ts` carries all three in the physical set, so a change is a drop and an add.

**Replay** (`model/temporal-keys.ts`, `model/alterations.ts`, `database.ts`), each with PostgreSQL's message and `IncompatibleChange` unless named:

- fewer than two columns (42601); a last column that is not a range or multirange (42804), checked before the operator classes;
- a scalar column without a GiST operator class (42704, `UndeclaredOperatorClass`): the built-in classes, else `btree_gist` declared before it;
- a `PERIOD` foreign key needs a `WITHOUT OVERLAPS` key on its referenced columns, the period column being the key's (42830, `MissingReferencedKey`); with the list omitted, a primary key that is not one gives 42704 ("could not identify an overlaps operator");
- a foreign key without `PERIOD` that references a temporal primary key is refused (42830, two messages: list omitted or written);
- a `PERIOD` foreign key accepts `NO ACTION` only: any other `ON DELETE` or `ON UPDATE` action is 0A000;
- the `ON DELETE SET` list names declared columns (42703, `UndeclaredColumn`) among the foreign key's (42P10).
  `CREATE TABLE` checks the foreign key rules in `resolveReferences`, `ALTER TABLE` in `addedConstraintProblem`. A deferrable temporal key has the recheck trigger (`hasRecheckTrigger`, checked natively).

**Data flow.** `uniqueKeys` skips a key with `withoutOverlaps`: rows may share its scalar columns, so a join on them is not a one-to-one match. `sideWrites` updates `onDeleteColumns` only for a delete; an update, or no list, writes every foreign key column. A `PERIOD` key has no action, so no side write. Costs are those of any key.

**Known limits.** The type of the foreign key columns is not compared with the referenced ones (as for plain foreign keys), so PostgreSQL's 42804 "cannot be implemented" is left to the run. A key column retyped to a type without a GiST class is not rechecked. A deferrable referenced key is not refused. `parameters` are kept in code point order, so `WITH (fillfactor = 70, buffering = on)` is written back as `buffering` first, as for every key.

**Native checks** (`tests/native/temporal-keys.ts`): 17 forms replayed, written back and compared with the whole catalog snapshot, which now reports `conperiod` (`period`) and `confdelsetcols` (`deleteSetColumns`); 23 refusals with PostgreSQL's code and message; the grammar errors. `tests/temporal-keys.test.ts` and `tests/data-flow.test.ts` cover the rest without a server. Fixture `migrations-driver-pending/temporal-keys` (applied natively up and down) waits for the driver's `inspect`, as `exclude-constraint` does.

**Breaking changes:** `ReferenceClause`, `UniqueTableConstraint`, `PrimaryKeyTableConstraint` and `ForeignKeyTableConstraint` gain the fields above; `columnList` no longer refuses `PERIOD` and `WITHOUT OVERLAPS` (the key codecs use `markedColumnList`); `ForeignKeyReference` gains `onDeleteColumns` and `period`; the `set-null-columns` out-of-scope fixture and the `PERIOD`, `WITHOUT OVERLAPS` and column-list rejections are removed.

## ADD UNIQUE | PRIMARY KEY USING INDEX (ADR 0056 Decision 10.3, PGT-05-7)

PGT-05-7. `ADD [CONSTRAINT name] { UNIQUE | PRIMARY KEY } USING INDEX index [deferrability]` (`gram.y`: `ExistingIndex`; `transformIndexConstraint`, `parse_utilcmd.c`). Checked natively on PostgreSQL 18.7.

**Parse.** One action, `AlterTableAddConstraintUsingIndex` (`_tag: "AddConstraintUsingIndex"`, `key: "Unique" | "PrimaryKey"`, `name?`, `index`, `Deferrability`), read in `codecs/alter-table.ts`. The index name is unqualified. `NOT VALID`, `NO INHERIT`, `[NOT] ENFORCED`, `INCLUDE`, `WITH`, `NULLS NOT DISTINCT` and `NOT DEFERRABLE INITIALLY DEFERRED` are parse errors (PostgreSQL refuses them with 42601 or 0A000).

**Replay** (`addKeyUsingIndex`, `model/alterations.ts`). The plain index leaves the model and the constraint takes its place, named after `name`, else after the index (no rename when they are equal). `include`, `parameters`, `tablespace`, `dependsOn` and `nulls` come from the index's options; deferrability is the action's (`INITIALLY DEFERRED` implies `DEFERRABLE`, and the key has the recheck trigger in origin mode like any deferrable key). `clusterOn` and `replicaIdentity` follow the rename. A `PRIMARY KEY` makes its columns NOT NULL as the model of any primary key does (no NOT NULL entry is added; one that exists is kept). Refusals, in PostgreSQL's order, with its message and `IncompatibleChange` unless named:

- missing index (`UndeclaredIndex`, 42704); a relation that is not an index (42809);
- an index of another table (55000, `index "i" does not belong to table "t"`); an index of a constraint, exclusion included (55000, already associated);
- not unique, expressions, partial (42809); a column with a descending order, `NULLS FIRST`, an operator class that is not the default or a collation other than the column's (42809, "does not have default sorting behavior"); the default written out is accepted;
- a constraint name that a relation has (42P07, `RelationNameCollision`); a second primary key (42P16);
- a primary key over a `NOT VALID` or `NO INHERIT` NOT NULL (55000).
  "Is not valid" and "is a deferrable index" cannot arise: the model holds no invalid index, and a deferrable index belongs to a constraint already. An index with a comment is refused (`index "i" has a comment, which the model cannot keep on the index of a constraint`): PostgreSQL keeps the comment on the index, which the model cannot hold for the index of a key (`COMMENT ON INDEX` of one is refused too). `ADD … USING INDEX` on a partitioned table is refused (PGT-08-2, [Partitions](#partitions-adr-0056-decisions-5-and-6-pgt-08)).

**Costs** (`data-flow-costs.ts`). `ACCESS EXCLUSIVE` on the table; no index build and no uniqueness scan (the index exists); a `PRIMARY KEY` over a column that is not NOT NULL (valid) or identity scans for NOT NULL.

**Generate.** Nothing is written for the form: the model holds an ordinary constraint (`CONSTRAINT k UNIQUE (a) …`), and a table that uses no key adoption generates what it did.

**Native checks** (`tests/native/using-index.ts`): 18 forms replayed, written back and compared with the catalog snapshot (constraints, index names, NOT NULL, clustering, replica identity, tablespace); 17 refusals with PostgreSQL's SQLSTATE and message; the grammar errors. `tests/using-index.test.ts` covers the rest without a server.

**Breaking changes:** `AlterTableStatementAction` gains `AddConstraintUsingIndex`; the `USING INDEX` rejection of `ADD UNIQUE | PRIMARY KEY` is removed.

## Inheritance (ADR 0056 Decisions 4, 6 and 9, PGT-07)

| Key or entry          | Where                                               | Value                                                  | Absent when                                 |
| --------------------- | --------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------- |
| `postgresql:inherits` | table option                                        | list of `{ name, schema }` in `INHERITS` order         | no parent                                   |
| `Inherited`           | column entry, after `Options`                       | `count` (at least 1), `local: true` when also declared | local-only column                           |
| `inherited`           | `Constraint.properties` of `CHECK`, `NotNull` entry | integer, at least 1                                    | declared by the table only                  |
| `local`               | same                                                | `true`                                                 | not inherited, or not declared by the table |

[ADR 0056](../../docs/adr/0056-postgresql-tables.md) Decisions 4.6, 4.7 and 6.7 define these keys. PGT-07-2 does parse, replay and write-back below, PGT-07-3 the recursion of `ALTER TABLE`; the other PGT-07 tasks record reads, writes, the driver and `generate` below.

**Parse.** `CreateTable.inherits?` is a list of `QualifiedName`, present exactly when written, read right after the element list and before `PARTITION BY`, `USING`, `WITH`, `ON COMMIT` and `TABLESPACE` (`readInherits`, `codecs/create-table/create-table.ts`; the temporary form reads it too and replay refuses it). `ALTER TABLE` gains `Inherit { parent }` and `NoInherit { parent }`, pass 11 (`AT_PASS_MISC`, `model/alter-order.ts`). The language service resolves, highlights and completes the parents as other table references.

**Replay** (`model/inheritance.ts`; `database.ts`, `model/alterations.ts`). `mergedWithParents` merges as `MergeAttributes` does (checked natively, `tests/native/inheritance.ts`). The child's columns are the parents' in `INHERITS` order merged by name, then its own that merged with none. Merging needs equal types (typmod included) and collations. `NOT NULL` is the union: an entry the child declares keeps its name and counts the parents' (`inherited`, `local: true`); otherwise the entry takes the name the parent has (`p_a_not_null`, also for a primary key or identity column of the parent). A `DEFAULT` the child declares wins; two parents' defaults must be equal. A generated parent column is the child's (the child may repeat it, not give it a default or an identity); a child generation on a plain column is refused. Identity is not inherited. `Storage` and `Compression` entries are the parent's (two parents must agree). `Statistics` and `Options` are not inherited. A `CHECK` keeps the parent's name; a same-named one of the child with the same expression merges, another expression is refused; the same expression under another name does not merge. `NO INHERIT` constraints, keys, indexes and foreign keys are not inherited; a `NOT ENFORCED` check stays so, a `NOT VALID` one is valid in the child. `attachedToParent` (`INHERIT`) requires each parent column (same type and collation, generated alike, `NOT NULL` where the parent has it) and each inheritable `CHECK` (same name and expression) and counts the parent; the child keeps its column order. `detachedFromParent` (`NO INHERIT`) lowers the counts; one that reaches 0 loses the `Inherited` entry or the `inherited` and `local` keys. PostgreSQL keeps the `inhseqno` of the parents that stay, so the native snapshot compares the rank. `INHERIT` is refused for a parent that is a view (`ALTER action INHERIT cannot be performed on relation`, `WrongObjectKind`), `NO INHERIT` of anything that is no parent says `relation "p" is not a parent of relation "c"`. A missing parent is `UndeclaredTable`, an external table may be a parent, and a temporary parent is refused as PostgreSQL does; `CREATE TEMPORARY TABLE … INHERITS` is `UnsupportedTemporaryTable`. `RENAME TO` and `SET SCHEMA` of a parent rewrite the entry of each child (`carry`); `IF NOT EXISTS` compares the whole model, parents included.

**`ALTER TABLE` on a parent** (`database.ts` `refusedByInheritance` and `descend`, `model/inheritance.ts`, `reachedTables` in `model/alter-order.ts`). Each action applies to the named table first, then to the descendants as PostgreSQL 18 does (checked natively, one case per row). `ONLY` stops the recursion; `name *` is the default. A refusal on any table refuses the whole statement. Adding or dropping a column or constraint goes one level at a time, as `ATExecAddColumn`, `ATExecDropColumn` and `dropconstraint_internal` do: a child that lacks the column gets it (`count` 1) and its own children are visited; one that has it counts one parent more, keeps `local`, needs the parent's type and collation, and passes on only the constraints it lacked. A drop lowers the count; the child column or constraint goes at 0 when it is not local, and with `ONLY` it stays as the child's own (`count` − 1, `local: true`). A diamond counts each path. A dropped column leaves the inherited `CHECK` and `NOT NULL` of a child that keeps the column untouched, as PostgreSQL does. The actions that go to every descendant once (type, default, storage, statistics, expressions, renames) run as the same action `ONLY` on each descendant.

| Action                                                                                                                                                                                                                                   | Without `ONLY`                                                        | With `ONLY`                                                                           | On a child, for what it inherits                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `ADD COLUMN`                                                                                                                                                                                                                             | each descendant gets it or merges (type, collation); identity refused | refused (`column must be added to child tables too`), unless `IF NOT EXISTS` finds it | allowed, goes down                                                  |
| `DROP COLUMN`                                                                                                                                                                                                                            | child column goes at count 0 unless local                             | children's column becomes local                                                       | refused (`cannot drop inherited column`)                            |
| `ADD CHECK`, `ADD NOT NULL`                                                                                                                                                                                                              | each descendant gets it or merges by name                             | refused unless `NO INHERIT`                                                           | allowed                                                             |
| `ADD PRIMARY KEY`                                                                                                                                                                                                                        | children's key columns get `NOT NULL`                                 | same; refused when a child column is nullable                                         | allowed                                                             |
| `DROP CONSTRAINT`, `DROP NOT NULL`                                                                                                                                                                                                       | goes at count 0 unless local                                          | children's constraint becomes local                                                   | refused (`cannot drop inherited constraint`)                        |
| `SET NOT NULL`                                                                                                                                                                                                                           | each descendant gets it                                               | parent's constraint is `NO INHERIT` when it has children                              | allowed                                                             |
| `ALTER COLUMN TYPE`                                                                                                                                                                                                                      | every descendant                                                      | refused (`type of inherited column … must be changed in child tables too`)            | refused (`cannot alter inherited column`)                           |
| `SET` / `DROP DEFAULT`, `SET STORAGE`, `SET STATISTICS`, `SET EXPRESSION`                                                                                                                                                                | every descendant                                                      | named table only                                                                      | allowed, goes down                                                  |
| `DROP EXPRESSION`                                                                                                                                                                                                                        | every descendant                                                      | refused (`ALTER TABLE / DROP EXPRESSION must be applied to child tables too`)         | refused (`cannot drop generation expression from inherited column`) |
| `RENAME COLUMN`, `RENAME CONSTRAINT`                                                                                                                                                                                                     | every descendant                                                      | refused (`… must be renamed in child tables too`)                                     | refused (`cannot rename inherited …`)                               |
| `VALIDATE CONSTRAINT`                                                                                                                                                                                                                    | every descendant                                                      | refused while the constraint is not valid                                             | allowed                                                             |
| `ALTER CONSTRAINT … [NO] INHERIT` (`NOT NULL`)                                                                                                                                                                                           | children's constraint counts one parent less (local) or gets it       | same                                                                                  | refused (`cannot alter inherited constraint`)                       |
| `SET COMPRESSION`, column `SET (…)`, identity actions, `SET` / `RESET (…)`, `SET LOGGED` / `UNLOGGED`, access method, tablespace, owner, row security, replica identity, `CLUSTER`, triggers, `UNIQUE`, `EXCLUDE`, foreign keys, indexes | named table only                                                      | named table only                                                                      | allowed                                                             |

Data flow: an action that changes descendants gives its structure steps for each of them (`ColumnAdded` only where the column is new, `ColumnDropped` only where it goes, `ColumnConverted`, `ColumnRenamed`, `ColumnRecomputed`, `ColumnMaterialized`), and costs the lock and rewrite the same action takes on it (`reachedTables`, `structureSteps`, `structureCosts`). Tables without children behave as before.

**Reads** (PGT-07-4, ADR 0056 Decision 4.3). A table reference without `ONLY` reads the table and every descendant, recursively, in queries, view queries, subqueries, `FROM` / `USING` and `MERGE … USING`; the visible columns are the parent's. `Entry.descends` (`model/scopes.ts`) marks it, `onTable` and `onColumn` (`model/data-resolution.ts`) add each descendant's table and the same-named columns to the reads, and a view read in a data statement reads its query's descendants. In the data flow the source is `Opaque` rows over the parent and each descendant (`fromSources`, `opaqueSource`'s `descends`), and its values are not lowered from the parent's columns. Unchanged: a view that reads a parent depends on the parent only, and foreign-key checks read the referenced table only. Writes are below.

**Writes** (PGT-07-5, ADR 0056 Decision 4.4). `UPDATE`, `DELETE`, the matched `UPDATE` and `DELETE` actions of a `MERGE`, and `TRUNCATE` without `ONLY` write the table and every descendant, as PostgreSQL 18 does (checked natively, `tests/native/inheritance-writes.ts`: one case per write kind with rows in a parent, a child and a grandchild, comparing the rows each table holds with the flows). `INSERT`, `MERGE`'s `NOT MATCHED` insert and any statement with `ONLY` write the named table only. `dataFlow` (`model/data-flow.ts`) gives one flow per table on the statement's snapshot (`writingEach`): each takes its own target, the same columns by name, its `WHERE` filter and its own side writes; a read of the written row is retargeted to that table (the parent's too where the statement also reads the table as a whole: a subquery, `FROM`, `USING` or `MERGE` source). The same-rows rule does not apply between them. A `SET … = DEFAULT` keeps the named table's defaults, as PostgreSQL resolves them there. Row triggers and foreign-key actions fire per table; statement triggers fire for the named table only, except `TRUNCATE`, which fires them for each table it empties (`rowsOnly` in `sideWrites`). The use facts (`resolveDataStatement`) list each descendant among the tables and columns written, and the reads of the written table's columns are read in each descendant. `truncatedTables` adds the descendants of a listed table unless `ONLY`, then follows the foreign keys: `RESTRICT` refuses on a table that references a descendant, `CASCADE` empties the referencing table alone, not its own children. A data-modifying CTE on a parent has a flow per table and, read, an `Opaque` source (`carriedWrite` keeps `ONLY` on its target, so the read of the parent without `ONLY` is the `UNION ALL` of Decision 4.3). A write through an automatically updatable view takes `ONLY` from the view's own reference to its base relation (`onBase`), not from the statement. Locks and scans are per flow, so each written table has its own.

**Drop** (`dropTables`). A parent with a child outside the list is `DependentObject` naming it (`table s.c depends on table s.p`, PostgreSQL's detail); a list that holds the parent and its children drops them together; `CASCADE` drops every descendant with its own views, foreign keys and owned sequences. Data flow: `TableDropped` for each dropped table, the descendants after the table (`structureSteps`); `CREATE TABLE … INHERITS` is `TableCreated` with the merged columns and their defaults.

**Write back** (`declaredPart`, `parentsFirst`, `tableSyntax`). A child is written `CREATE TABLE c (<local columns and constraints>) INHERITS (…)` after its parents. A column with `Inherited` and `local` is written as a local column; an inherited-only column, `NOT NULL` or `CHECK` is not written. The round-trip check refuses a child whose column order only `INHERIT` or `NO INHERIT` can give (`EncodeError`), as PostgreSQL's `CREATE TABLE` cannot produce it.

**Generate** (PGT-07-7, ADR 0056 Decisions 6.1, 6.3, 6.5 and 6.7; `migration/inheritance.ts`, called first by `lowerMigration`). Lowering reads each table's declared part (`declaredPart`, without the `postgresql:inherits` option for a kept table), so a column, `NOT NULL` or `CHECK` that the parents alone give produces no statement on the child, and the procedures' changes are filtered to match (`declaredChanges`: a child's type change follows its parent's and is not written). A new child keeps the option and is written `CREATE TABLE … INHERITS (…)` with its local part. For a kept table whose parents change, `planInheritance` compares the parent lists after the table renames and finds the first position k that differs, moved earlier to the first parent that gives a column or constraint the target marks local and the source marks inherited. It writes `NO INHERIT` for each source parent from k on before phase 4, so no change recurses to it and a dropped parent can go in phase 7, and `INHERIT` for each desired parent from k on after phase 11, when the child holds what the parents require (added as local columns and constraints) and a new parent exists. The marks that remain are computed (`detachedFromParent` of the source, then the columns and constraints that `INHERIT` requires, added local) and compared with the target's `local` per column, `CHECK` and `NOT NULL`; a difference is `UnsupportedTableOption` naming the table, the column or constraint and the property `local`. A column order that PostgreSQL cannot give (an inherited column added before a child's own) is `UnsupportedColumnPosition`. When a kept child's own additions and its parent's changes meet (`childFirst`), the tables are processed children first so that the child's column is added before the parent's and PostgreSQL merges them; otherwise parents come first, so that a parent's drop precedes the child's drop of the column that stays local. A schema without inheritance skips all of this (`planInheritance` returns nothing). Fixtures: `tests/fixtures/migrations/inherits-*` (new parent and child, parent `ADD COLUMN` and `CHECK` through two levels, `INHERIT` with the child's missing column added first, `NO INHERIT`, renamed parent, dropped parent with a kept child), applied natively up and down. Not covered: the catalog fingerprint of the driver does not read `pg_inherits`, so a change of parents alone does not show in it (the `inherits-detach` fixture also adds a column for the fingerprint test); removal and type-change questions that core asks of a child's inherited column are not filtered. `canonicalDatabaseSchema` keeps the keys.

**Native checks** (`tests/native/inheritance.ts`, PostgreSQL 18.7): 39 forms, and 55 more for `ALTER TABLE` on a parent (the forms whose column order only `INHERIT` or `NO INHERIT` can give are not written back), replayed and compared with the `pg_inherits` rank, `attislocal`, `attinhcount`, `conislocal` and `coninhcount` of the catalog snapshot (`tests/native/catalog.ts`), and written back where the order allows; 40 refusals, and 26 more for `ALTER TABLE`, with PostgreSQL's message. `tests/inheritance.test.ts` covers the rest without a server, among them the language service, `generate` and the semantic columns of a child.

**Breaking changes:** `CreateTable` gains `inherits` (and the temporary form); `AlterTableStatementAction` gains `Inherit` and `NoInherit`; `isLeadingKind` includes `Inherited`; `knownKeys` includes `postgresql:inherits`; `dropTables` takes the listed keys and expands them; the `INHERITS` rejection and the fixture `rejected/out-of-scope/inherits.sql` are removed; the native catalog snapshot gains `local` and `inheritCount` on columns and constraints and the `inherits` query.

## Partitions (ADR 0056 Decisions 5 and 6, PGT-08)

| Key or entry                                      | Where                           | Value                                                                                                  | Absent when     |
| ------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------- |
| `postgresql:partitionBy`                          | table option                    | `{ strategy, key: [index-term shape] }`                                                                | not partitioned |
| `postgresql:partitionOf`                          | table option                    | `{ name, schema, bound }`, bound `"default"` \| `{ in }` \| `{ from, to }` \| `{ modulus, remainder }` | not a partition |
| `postgresql:attachedTo`                           | index option                    | `{ name, schema }` of the parent index                                                                 | not attached    |
| `inherited` (constraints) / `Inherited` (columns) | as in Inheritance               | `count` / `inherited` 1, no `local` on a partition                                                     | —               |
| `inherited: true`                                 | trigger `definition` of a clone | `true`                                                                                                 | not a clone     |

[ADR 0056](../../docs/adr/0056-postgresql-tables.md) Decisions 5.7 to 5.11 define these keys; the PGT-08 tasks record parse, replay, data flow, driver and `generate` below.

### Partitioned tables (PGT-08-2)

**Parse.** `CreateTable.partitionBy?` is `{ strategy: "range" | "list" | "hash", key: PartitionKeyElement[] }`, present exactly when written. An element is a column, a function call or a parenthesized expression, then optional `COLLATE` and an operator class (`codecs/create-table/types.ts`; the elements are read by the index term rule, which refuses `ASC`, `DESC`, `NULLS` and class parameters, as PostgreSQL's `part_elem` does). The shared trailing-clause reader (`readTrailing`) reads it after `INHERITS` and before `USING`, `WITH`, `ON COMMIT` and `TABLESPACE`; the temporary and typed forms take it too. Printed `PARTITION BY RANGE (a, (b + 1), c COLLATE "C" text_pattern_ops)`. The `PartitionBy` node is what the language service reads: a bare column is a use of a column of the table being created (resolved, renamed and completed as a constraint's), the rest of the key is reported as an index's expressions are.

**Replay** (`model/partitioning.ts`; `newTableOptions` in `database.ts`, for `CREATE TABLE` and the temporary form). `postgresql:partitionBy` is `{ strategy, key: [index term] }` (ADR 0056 Decision 5.7): each term is an `indexTermModel` with the method `btree` (`hash` for `HASH`); a `collation` equal to the column's own and an operator class that is the default are absent. It is the last of `knownKeys` in clause order. `RENAME COLUMN` rewrites the key (`rewriteTable`). Checked in this order, natively (`tests/native/partitioned-tables.ts`, cases in `tests/fixtures/partitioned-cases.ts`, which the unit test shares):

| Refusal                                                                               | Message of PostgreSQL 18                                                                                                       | Code                 |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| `INHERITS` with `PARTITION BY`                                                        | `cannot create partitioned table as inheritance child`                                                                         | `IncompatibleChange` |
| `UNLOGGED`                                                                            | `partitioned tables cannot be unlogged`                                                                                        | `IncompatibleChange` |
| `TABLESPACE pg_default`                                                               | `cannot specify default tablespace for partitioned relations`                                                                  | `IncompatibleChange` |
| `WITH (…)` with a parameter that is not `toast.`                                      | `cannot specify storage parameters for a partitioned table`                                                                    | `IncompatibleChange` |
| `LIST` with several elements                                                          | `cannot use "list" partition strategy with more than one column`                                                               | `IncompatibleChange` |
| a missing column                                                                      | `column "c" named in partition key does not exist` (`column "c" does not exist` in an expression)                              | `UndeclaredColumn`   |
| a system column                                                                       | `cannot use system column "xmin" in partition key`                                                                             | `IncompatibleChange` |
| a generated column, also read by an expression                                        | `cannot use generated column in partition key`                                                                                 | `IncompatibleChange` |
| an expression that reads no column                                                    | `cannot use constant expression as partition key`                                                                              | `IncompatibleChange` |
| a function that is not `IMMUTABLE`                                                    | `functions in partition key expression must be marked IMMUTABLE`                                                               | `IncompatibleChange` |
| a collation on a type that has none                                                   | `collations are not supported by type integer`                                                                                 | `IncompatibleChange` |
| an operator class that the method or the type does not take                           | `operator class "x" does not exist for access method "btree"`, `… does not accept data type integer`                           | `IncompatibleChange` |
| a type with no default class                                                          | `data type json has no default operator class for access method "hash"`                                                        | `IncompatibleChange` |
| `PRIMARY KEY`, `UNIQUE`, `EXCLUDE` that lacks a key column, or with another collation | `unique constraint on partitioned table must include all partitioning columns`                                                 | `IncompatibleChange` |
| the same, where the key has an expression before the missing column is found          | `unsupported UNIQUE constraint with partition key definition` (`PRIMARY KEY`, `EXCLUDE`)                                       | `IncompatibleChange` |
| `EXCLUDE` on a key column with an operator other than `=`                             | `cannot match partition key to index on column "r" using non-equal operator "&&"`                                              | `IncompatibleChange` |
| a `NO INHERIT` `CHECK` or `NOT NULL`                                                  | `cannot add NO INHERIT constraint to partitioned table "t"`, `not-null constraints on partitioned tables cannot be NO INHERIT` | `IncompatibleChange` |
| `ADD … USING INDEX`                                                                   | `ALTER TABLE / ADD CONSTRAINT USING INDEX is not supported on partitioned tables`                                              | `IncompatibleChange` |
| `DROP COLUMN`, `ALTER COLUMN TYPE` of a key column (also one an expression reads)     | `cannot drop column "a" because it is part of the partition key of relation "t"` (`alter`)                                     | `IncompatibleChange` |
| `SET LOGGED`, `SET UNLOGGED`                                                          | `ALTER action SET LOGGED cannot be performed on relation "t"`                                                                  | `WrongObjectKind`    |
| `SET (…)` with a parameter that is not `toast.`                                       | `cannot specify storage parameters for a partitioned table`                                                                    | `IncompatibleChange` |
| `CLUSTER ON`, `SET WITHOUT CLUSTER`                                                   | `cannot mark index clustered in partitioned table`                                                                             | `IncompatibleChange` |
| `INHERIT` of a partitioned table                                                      | `cannot change inheritance of partitioned table`                                                                               | `IncompatibleChange` |
| `INHERITS`, `INHERIT` of a partitioned parent                                         | `cannot inherit from partitioned table "p"`                                                                                    | `IncompatibleChange` |
| `NO INHERIT` of a partitioned parent                                                  | `relation "t" is not a partition of relation "p"`                                                                              | `IncompatibleChange` |

Key constraints (`keyedConstraintProblem`) go through the key elements in order, as `DefineIndex` does: an element that is an expression refuses at once; a column must be an index column of the constraint with the key's collation (the column's own when none is written; an operator class does not count, as PostgreSQL accepts `text_pattern_ops` against `text_ops`). Constraints copied by `LIKE … INCLUDING INDEXES` into a partitioned table are checked as well. Accepted as PostgreSQL accepts them: `USING`, `SET ACCESS METHOD`, `SET TABLESPACE` of a tablespace other than `pg_default`, `REPLICA IDENTITY`, row security, deferrable keys, a key column that is an identity column, a temporary partitioned table. `toast.` parameters are validated in `CREATE TABLE` and have no effect on a table without a TOAST table, so they are not stored and `SET` or `RESET` of them changes nothing (`ALTER` does not validate their names, as PostgreSQL does not).

Known limits. A declared function that is not `IMMUTABLE` is refused although PostgreSQL inlines and accepts a simple one (as for an index expression); the built-in functions that are not immutable are a list (`notImmutableBuiltins`). A collation is not checked against a server's. PostgreSQL stores `heap` as the access method of a partitioned table that names it and none for one that does not, which the model cannot tell apart (`heap` is absent, Decision 2.1): written back, a table that said `USING heap` loses it. An `EXCLUDE` that does not use `btree`, `hash` or `gist` is not checked for the access method rule.

**Write-back and generate.** `tableSyntax` writes `PARTITION BY` after the columns and constraints (`partitionBySyntax`, which refuses a malformed option with `EncodeError`); a new partitioned table is written in `CREATE TABLE`, with its key, by `lowerMigration`. A kept table whose strategy or key changes, a table that becomes partitioned or stops being, is `UnsupportedTableOption`: `Table s.t changes its partition key (property postgresql:partitionBy), which PostgreSQL cannot do in place; re-create the table and migrate its data` (`partitionDiagnostics`, `migration/lower.ts`; the messages for the strategy, `becomes partitioned`, `stops being partitioned`). Fixture: `tests/fixtures/migrations-driver-pending/partitioned-new-table` (a range, a hash and a list-by-expression table), applied natively up and down; it is "driver-pending" because the driver's `inspect` does not read partitioned tables yet.

**Native snapshot.** `tests/native/catalog.ts` reads `pg_partitioned_table` (`partitioned`: strategy, key columns, expressions, collations, operator classes); each form of the key is replayed, written back and compared with PostgreSQL's catalog.

**Data flow.** `CREATE TABLE … PARTITION BY` is `TableCreated`; data statements on a partitioned table are unchanged until PGT-08-8.

**Breaking changes:** `CreateTable` gains `partitionBy` (the temporary form too); `CreateTableRules` gains `indexTerm`; `knownKeys` includes `postgresql:partitionBy`; `CallPosition` gains `partition key`; the `PARTITION BY` rejection and the fixture `rejected/out-of-scope/partition-by.sql` are removed; `catalogSnapshot` gains `partitioned`.

### Partitions: PARTITION OF (PGT-08-3)

**Parse.** `CreateTable.partitionOf?` is `{ parent: { name, schema? }, bound: PartitionBound }`, present exactly when written, in `CREATE [TEMP | UNLOGGED] TABLE [IF NOT EXISTS] name PARTITION OF parent [( element, … )] bound [PARTITION BY …] [USING …] [WITH (…)] [ON COMMIT …] [TABLESPACE …]` (also `WITHOUT OIDS`). The elements are those of a typed table: table constraints and `ColumnOptions` (`name [WITH OPTIONS] constraint …`), never a column type or `LIKE`; the list is never empty. `INHERITS` is not read after a partition's bound, as PostgreSQL's grammar does not take it. `PartitionBound` (`codecs/create-table/partition-bound.ts`, one codec that `ATTACH PARTITION` reuses) is `In { values }`, `Range { from, to }` (a datum is an expression, `MinValue` or `MaxValue`), `Hash { modulus, remainder }` (read in either order, printed `MODULUS m, REMAINDER r`; unsigned, at most 2^31 − 1) or `Default`. A subquery in a bound does not parse. The parent is a table reference of the language service (resolved, highlighted, completed: `wordTails` repairs `PARTITION OF par`).

**Replay** (`model/partitions.ts`; `partitionParent`, `partitionedFrom`, `createTable` and `createTemporaryTable` in `database.ts`, `tableModel` for the elements). In order, each refusal of PostgreSQL 18 with its message (checked natively, `tests/native/partitions.ts`, cases in `tests/fixtures/partition-of-cases.ts`, which the unit test shares; the rows are in ADR 0056's refusals table):

1. The parent must exist (`UndeclaredTable`), be a table (`WrongObjectKind`) and be partitioned (`WrongObjectKind`, `"p" is not partitioned`), and be as temporary as the partition (`IncompatibleChange`, Decision 5.10). An external table is not partitioned.
2. `tableModel` reads each `ColumnOptions` as a column of the parent's type and collation. A name the parent lacks is `UndeclaredColumn`, a name twice `DuplicateColumn`, an identity `IncompatibleChange`. A table-level `NOT NULL` on an inherited column adds the column.
3. The bound is checked and the columns are merged (`mergedWithPartitionParent` over `mergedWithParents`, so the merge of inheritance is the one copy). The marks are PostgreSQL's: every column is `Inherited` with `count` 1 and no `local` (`attislocal` is false on a partition); the parent's `CHECK` and `NOT NULL` come with `inherited: 1`; a `NOT NULL` the partition declares over the parent's keeps `inherited: 1, local: true`; a `CHECK` of the parent's name and expression merges with `inherited: 1` and no `local` (unlike inheritance); a `NO INHERIT` one of that name is refused. A default, `NOT NULL` or `CHECK` of the elements is the partition's own; a generation of its own is accepted on a generated parent column and a default is not. The parent's keys and indexes are cloned ("Partitions: indexes and keys"); its foreign keys and triggers are not cloned (below).
4. The key and the properties of a `PARTITION BY` clause are checked on the merged columns (Partitioned tables above), so a sub-partition keys on the parent's columns. `USING`, `WITH`, `TABLESPACE`, `UNLOGGED` and `WITHOUT OIDS` are the partition's own table properties, accepted as PostgreSQL accepts them on a table (`UNLOGGED` on a permanent parent too); `ON COMMIT` on a permanent partition is `InvalidTemporaryTable`.
5. `IF NOT EXISTS` over an existing name compares the whole model and checks no bound.

`postgresql:partitionOf` is `{ name, schema, bound }`. A partitioned partition holds it and `postgresql:partitionBy`. `RENAME TO` and `SET SCHEMA` of a parent rewrite the link of each partition (`withRenamedPartitionParent`, in `carry`).

**Bound checks** (`partitionBoundModel`, in the order of `transformPartitionBound` and `check_new_partition_bound`). Strategy of the bound against the parent's; `DEFAULT` of a hash parent; for a range, the datum count (`FROM`, then `TO`), then `MINVALUE` / `MAXVALUE` order and `NULL` per side; for a hash bound, modulus above zero and remainder below it. A column in a datum is refused (`MINVALUE` in a list bound is read as a column). Then the stored text of each datum, as `pg_get_expr(relpartbound)` prints it:

| Key column                                        | Literal                                                 | Stored                                                                                         | Refusal                                                                                                                                                                        |
| ------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `integer`                                         | `5`, `'7'`, `' 8 '`, `2.5`, `1e2`                       | `5`, `7`, `8`, `3`, `100`; negative values quoted (`'-5'`); decimals round half away from zero | a string that is no integer, `integer out of range`, `value "x" is out of range for type integer`, a boolean (`specified value cannot be cast to type integer for column "a"`) |
| `smallint`, `bigint`                              | as above                                                | always quoted (`'6'`)                                                                          | the same with the type's name                                                                                                                                                  |
| `text`, `character varying(n)`                    | a string, a number, a boolean                           | `'x'`, `'5'`, `'true'`; quotes doubled                                                         | `value too long for type character varying(n)`                                                                                                                                 |
| `boolean`                                         | `true`, `false`, a string PostgreSQL reads as a boolean | `true`, `false`                                                                                | `invalid input syntax for type boolean`, a number                                                                                                                              |
| any other type, an expression key, a call, a cast |                                                         | the print of the expression as written                                                         | none                                                                                                                                                                           |

A list keeps the first of equal values. Overlap is checked among the literals it can compare: list values by equality (`NULL` included), ranges as half-open tuples with `MINVALUE` below and `MAXVALUE` above every value (only integer and boolean columns order), hash bounds by modulus and remainder (the moduli must divide each other first), a second `DEFAULT`. A bound that is not a literal (a call, a cast, a type the model does not coerce, text in a range, numeric, date) is accepted without the checks that need its value, and stays as the print of its expression: PostgreSQL stores the constant it computes, so `inspect` shows another text (known limit, Decision 5.7). Rows that the new partition takes from a `DEFAULT` partition cannot be known and are not checked.

**Temporary.** A temporary partition of a temporary parent is an entry of `temporaries` holding the link (`schema: "pg_temp"`) and the bound, checked against the temporary siblings; `DROP TABLE` of the parent removes the partitions, `ON COMMIT` is the entry's.

**Drop** (`dropTables`, `partitionKeys`). `DROP TABLE` of a partitioned table drops its partitions, recursively and without `CASCADE`, as PostgreSQL does; a view or foreign key that depends on a partition is `DependentObject` without `CASCADE` and goes with `CASCADE`. `DROP TABLE` of a partition alone is allowed. Data flow: `CREATE TABLE … PARTITION OF` is `TableCreated` with the partition's columns and defaults, `DROP TABLE` is a `TableDropped` for the table and one for each partition (temporary ones too).

**Write back** (`partitionDeclaredPart`, `partitionOfSyntax`, `parentsFirst`). A partition is written `CREATE TABLE p PARTITION OF parent [(own elements)] bound [PARTITION BY …] [properties]`, after its parent. The elements are `name WITH OPTIONS constraint …` for each column with something of its own (a default or generation that differs from the parent's, a `NOT NULL` or `CHECK` it declares, other column constraints) and its own table constraints; what the parent gives alone, and the column order, are not written. Datums are parsed back from their stored text. `generate` writes no partition: a model that holds `postgresql:partitionOf`, before or after, is refused with `UnsupportedTableOption` naming the table and the property, until PGT-08-10 (`partitionOfDiagnostics`, `migration/lower.ts`; tested).

**Interim limits** (later tasks of PGT-08): `ALTER TABLE` does not reach partitions, so a column added to a parent is not added to its partitions (PGT-08-5); a data statement on a partitioned table does not read or write its partitions (PGT-08-8); `inspect` and the driver read partitions since PGT-08-9 (libs/postgresql-driver/DEVELOPMENT.md, "Partitions").

**Native snapshot.** `tests/native/catalog.ts` reads `partitions` (`relispartition`, the parent from `pg_inherits`, `pg_get_expr(relpartbound, oid)`). 30 forms are replayed, compared with the catalog (the partitions, `attislocal`, `attinhcount`, `conislocal`, `coninhcount`), written back and applied to a second database; 8 drops are compared with the tables left; 2 temporary trees are accepted; each of the 63 refusals has PostgreSQL's message (`tests/native/partitions.ts`). `tests/partitions.test.ts` covers the rest without a server.

**Breaking changes:** `CreateTable` gains `partitionOf` (the temporary form too); `CreateTableRules` gains `partitionBound`; `CallPosition` gains `partition bound`; `knownKeys` includes `postgresql:partitionOf`; `tableStatements` and `tableSyntax` take the tables by key; `mergedWithParents` refuses a `NO INHERIT` `CHECK` of an inherited name (`constraint "x" conflicts with inherited constraint on relation "c"`, as PostgreSQL does for inheritance too); `parentsFirst` orders a partition after its parent; the `PARTITION OF` rejection and the fixture `rejected/out-of-scope/partition-of.sql` are removed; `catalogSnapshot` gains `partitions`.

### Partitions: ATTACH and DETACH (PGT-08-4)

**Parse.** `ALTER TABLE [IF EXISTS] [ONLY] name ATTACH PARTITION partition bound` is `AttachPartition { partition, bound }` (`bound` is the `PartitionBound` of `PARTITION OF`, one codec) and `DETACH PARTITION partition [CONCURRENTLY | FINALIZE]` is `DetachPartition { partition, mode? }`, `mode` present exactly when written. PostgreSQL's grammar (`partition_cmd`) takes each alone: a comma after it, or one of them after another action, is a parse error (`ALTER TABLE p ADD COLUMN z int, ATTACH PARTITION …` fails at `ATTACH`, as in PostgreSQL). `ONLY` and `*` on the parent are accepted and change nothing, as in PostgreSQL. Pass 11 (`AT_PASS_MISC`, `model/alter-order.ts`). The language service reads `partition` as a table use (resolved, renamed, completed).

**Replay** (`partitionAction` in `database.ts`; `attachedAsPartition`, `detachedPartition`, `withDetachedCheck` in `model/partitions.ts`). `IF EXISTS` on a missing parent has no effect; on a missing partition it still refuses (checked natively). Checks run in PostgreSQL's order (`ATExecAttachPartition`), each with its message (ADR 0056's refusals table, `tests/native/partitions.ts`, cases in `tests/fixtures/partition-attach-cases.ts`, shared with `tests/partition-attach.test.ts`):

1. The parent must be partitioned (`WrongObjectKind`). For `DETACH CONCURRENTLY` a `DEFAULT` partition of the parent is refused first, before the partition is looked up.
2. The partition must exist and be a table; a temporary one is refused for a permanent parent; `ATTACH` refuses a partition, an inheritance child, an inheritance parent (a partitioned table with partitions attaches), then an identity column, a column the parent lacks, the bound (`partitionBoundModel`, the checks of `PARTITION OF`: so a wrong bound is reported before a missing column or another type), a circular link, and last the merge `attachedToParent` does for `INHERIT`: missing column, type, collation, generated or not, `NOT NULL`, the parent's `CHECK` by name and expression, and a `NO INHERIT` `CHECK` of the parent's name (`constraint "pc" conflicts with non-inherited constraint on child table "c"`).
3. `DETACH`: the table must be a partition of that parent.

Effect of `ATTACH`: `postgresql:partitionOf` is set (`{ name, schema, bound }`); every column is `Inherited` with `count` 1 and no `local`; the parent's `CHECK` and `NOT NULL` get `inherited: 1` and no `local`, the table's own constraints stay as they are; the table keeps its column order, its constraint names (a `NOT NULL` keeps the table's own name, unlike `PARTITION OF`, which takes the parent's) and its defaults. Effect of `DETACH`: the link is removed; `detachedFromParent` (the `NO INHERIT` of inheritance) makes the columns and constraints local. `PARTITION OF` written back from an attached table is not the same table (column order, constraint names, defaults), which the write-back refuses with its usual "values that PostgreSQL does not represent as given" when it would differ; `generate` waits for PGT-08-10.

`CONCURRENTLY` and `FINALIZE` leave a `CHECK` on the table, which PostgreSQL adds in the step that completes the detach (`DetachAddConstraintIfNeeded`, checked natively): the partition constraint, from the bound of the partition after the bounds of its ancestors (`partitionQual`). Name: the derived name of a `CHECK` (`<table>_<column>_check`, `<table>_check` over several columns), with a number when taken (`c_a_check1`); none when the table already has the same expression. A list gives `key IS NOT NULL AND key = v` (`= ANY (v::type[])` for several, `key IS NULL OR …` with `NULL`, `key` and `NOT key` for a boolean), a range gives `IS NOT NULL` of every key column, the equal leading datums, then the lower and upper arms as PostgreSQL builds them (`>=` after the last or before `MINVALUE`, `<=` before `MAXVALUE`); a hash partition gets none. `FINALIZE` detaches an attached partition, as ADR 0056 Decision 5.6 says (PostgreSQL refuses it without a pending detach, which replay does not hold), and gives the same `CHECK`. Known limits: a constant of a type the model does not coerce (anything but `smallint`, `integer`, `bigint`, `text`, `character varying`, `boolean`) is the stored bound text cast to the column's type, where PostgreSQL prints its computed constant (`1.50::numeric(5,2)`, a `timestamptz` in the session's zone); a `character varying` key is not cast to `text` as PostgreSQL does; a table whose constraints merely imply the partition constraint gets the `CHECK` here and not in PostgreSQL; the constraint is not copied to the partitions of a partitioned table that is detached (PGT-08-5).

**Not checked** (cannot be known statically): that the rows of the attached table fit the bound (`partition constraint of relation "c" is violated by some row`), and the rows that move out of a `DEFAULT` partition. They are what the `Scan` below stands for.

**Data flow.** `ATTACH` costs a `Scan` with reason `check` on the table and on the parent's `DEFAULT` partition when it has one (ADR 0056 Decision 5.11), and ACCESS EXCLUSIVE locks on both (`pg_locks`, PostgreSQL 18.7: the table, the default partition; the parent takes SHARE UPDATE EXCLUSIVE, below what a cost reports). `DETACH` scans nothing and locks the parent, the partition and the default partition ACCESS EXCLUSIVE; `CONCURRENTLY` takes SHARE UPDATE EXCLUSIVE on the parent (not reported) and ACCESS EXCLUSIVE on the partition when it completes (a second session holding ACCESS SHARE on the partition blocks it, checked natively), so it reports that lock only. No structure step: the tables keep their columns. The driver refuses `CONCURRENTLY` and `FINALIZE` in PGT-08-9, not here.

The foreign keys and row triggers of the parent are cloned at `ATTACH` and dropped or made the table's own at `DETACH` (see "Partitions: foreign keys and triggers").

**Native.** `tests/native/partitions.ts` replays 27 forms (every bound kind, `DEFAULT`, `IF EXISTS`, `ONLY` and `*`, the marks of `attislocal`, `attinhcount`, `conislocal`, `coninhcount`, the `CHECK` of each key shape), writes them back where the write-back can express them and compares the catalog, and checks 31 refusals against PostgreSQL's message. `FINALIZE` has no native form: PostgreSQL refuses it on an attached partition (`cannot complete detaching partition "c"`) and its probe in the coverage report stays blocked by its setup, which writes `pg_inherits` (ADR 0056 Settled question 2). `DETACH … CONCURRENTLY` and `FINALIZE` cannot run in a multi-statement query, so the native cases run statement by statement.

**Breaking changes:** `AlterTableStatementAction` gains `AttachPartition` and `DetachPartition`; `AlterTableRules` gains `partitionBound`; the coverage probes of `ALTER TABLE: partitions` are parsed and modelled (`FINALIZE`: blocked by its setup).

### Partitions: ALTER TABLE (PGT-08-5)

A table's children are its inheritance children plus its partitions: `treeChildKeys` and `treeDescendantKeys` (`model/inheritance.ts`, over `precedingTables`, which also orders the write-back) feed `refusedByInheritance` and `descend` (`database.ts`) and `reachedTables` (`model/alter-order.ts`). The reads, writes and `DROP` keep `childKeys` and `descendantKeys` (inheritance only): partition reads and writes are a later PGT-08 task. A partition holds the same marks as an inheritance child (`attinhcount`, `conislocal`), so every row of the Inheritance table above holds for a partitioned table and its partitions, checked natively one case per row (`tests/native/partitions.ts`, `tests/fixtures/partition-alter-cases.ts`: a tree `p` > `c` > `d` and `p` > `e`). Only these rows differ:

| Action                                       | On a partitioned table, without `ONLY`                               | On a partitioned table, with `ONLY`                                                     | On a partition                                                                                                       |
| -------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `ADD COLUMN`                                 | as inheritance                                                       | refused (`column must be added to child tables too`)                                    | refused (`cannot add column to a partition`), also `IF NOT EXISTS`                                                   |
| `DROP COLUMN`                                | as inheritance                                                       | refused (`cannot drop column from only the partitioned table when partitions exist`)    | refused (`cannot drop inherited column`)                                                                             |
| `ADD CHECK`, `ADD NOT NULL`                  | as inheritance                                                       | refused, also `NO INHERIT` (`NO INHERIT` is refused on a partitioned table in any case) | own, `NO INHERIT` allowed                                                                                            |
| `SET NOT NULL`                               | each partition gets it                                               | refused when the column is nullable (`constraint must be added to child tables too`)    | own                                                                                                                  |
| `DROP NOT NULL`                              | as inheritance                                                       | allowed (the partitions' constraint becomes local)                                      | refused when the parent marks the column (`column "%s" is marked NOT NULL in parent table`), also its own `NOT NULL` |
| `ALTER CONSTRAINT … NO INHERIT` (`NOT NULL`) | refused (`… on partitioned table … cannot be NO INHERIT`)            | same                                                                                    | refused as for inheritance                                                                                           |
| `INHERIT`, `NO INHERIT`                      | `INHERIT` refused (`cannot change inheritance of partitioned table`) | same                                                                                    | both refused (`cannot change inheritance of a partition`)                                                            |
| `SET DEFAULT`                                | every partition                                                      | named table only                                                                        | the partition's own, and its partitions'                                                                             |

`VALIDATE CONSTRAINT` and `ALTER CONSTRAINT` recurse as for inheritance. Storage, tablespace, access method, replica identity, owner and row security apply to the named table only (`ENABLE | DISABLE TRIGGER` follows the clones, see "Partitions: foreign keys and triggers"), and the refusals of "Partitioned tables" (`SET UNLOGGED`, `CLUSTER`, storage parameters) apply to a partitioned table. The refusals are rows of ADR 0056's table (Decision 5.9), with PostgreSQL 18's message each.

Data flow: the structure steps and the locks follow the tree as for inheritance. A partitioned table has no storage, and PostgreSQL's `ATRewriteTables` skips it (PostgreSQL 18 `tablecmds.c`; not run natively here, as the catalog shows no rewrite), so `structureCosts` drops a `Rewrite` or a `Scan` on it and keeps them on the leaf partitions; the lock stays on every table of the tree. The cost of `ATTACH` and `DETACH` is unchanged.

**Known gap:** `ALTER TABLE p SET ACCESS METHOD heap` on a partitioned table stores `heap` in PostgreSQL but the model drops it as the default, so the write-back differs from the catalog; the form is not in the native cases.

**Breaking changes:** `ALTER TABLE` on a partitioned table recurses to its partitions; `NO INHERIT` on a partition is refused with `cannot change inheritance of a partition` instead of `relation … is not a partition of relation …`; `ADD COLUMN` on a partition is refused; a `Rewrite` or `Scan` cost is no longer given for a partitioned table.

### Partitions: indexes and keys (PGT-08-6)

**Parse.** `CreateIndex.only` is `true` exactly when `ON ONLY` was written. `ALTER INDEX [schema.]name ATTACH PARTITION [schema.]index` is `AlterIndexAttach { name, schema?, partition }`, alone in its statement and without `IF EXISTS`, as PostgreSQL's grammar takes it (a `IF EXISTS`, a comma or another action is a parse error, checked natively). The language service has no resolution of index names (none of `DROP INDEX`, `ALTER INDEX` or `COMMENT ON INDEX` has one); it reads the new forms without reporting them.

**Model** (`model/partition-indexes.ts`, pure helpers; `model/partition-index-clones.ts`, their effect on the structure). `postgresql:attachedTo` is the index option `{ name, schema }` of the parent index (the `indexes.ts` option `attachedToOption`). A partitioned index is a plain index of a partitioned table; `ON ONLY` is not stored. Completeness (`indisvalid`) is derived, never stored: `indexIsComplete` is true when every partition has an index attached to it and the index of a partitioned partition is complete too (`keyIsComplete` for keys). The index of a `PRIMARY KEY`, `UNIQUE` or `EXCLUDE` constraint is its constraint; its clone on a partition is a table-level constraint with `inherited: 1` and no `local`, which holds the attachment (a key constraint with `inherited > 0` is always a clone, as the keys never inherit otherwise). A clone has no `name` where the name is the derived one, else the name PostgreSQL gives it after a collision (`derivedKeyName`, `migration/names.ts`, the `pkey`, `key` and `excl` labels with `1`, `2`, … until the name is free). A parent key is matched to its clone by kind and definition (`keyDefinition`: everything but names, storage parameters, tablespace and dependencies).

**Replay.**

- `CREATE INDEX` on a partitioned table, without `ONLY`, adds the index and then `ensureIndex` to each partition, recursively: an unattached index of the partition with the same definition (`sameIndexDefinition`: uniqueness, method, terms, predicate, `INCLUDE`, `NULLS NOT DISTINCT`) is adopted, else an index is built, with the parent's definition, parameters and tablespace (not its statistics or dependencies) and the name `derivedIndexName` gives (collisions with every relation of the schema take `idx1`, `idx2`, …). `ON ONLY` adds the index alone, also on a table that is not partitioned. `CONCURRENTLY` on a partitioned table is refused, `ON ONLY` or not.
- A partition created (`PARTITION OF`) or attached (`ATTACH`) later gets an index for each parent index, incomplete ones included, and a clone of each key, adopting equal ones (checked natively). `DETACH` keeps both: the indexes lose `postgresql:attachedTo`, the cloned keys lose `inherited` and `local` (the table's own).
- `ADD PRIMARY KEY | UNIQUE | EXCLUDE` on a partitioned table (and the same in `CREATE TABLE`, once partitions exist) clones the new keys, recursively, unless `ONLY`; an `ONLY` key is cloned onto later partitions only (checked natively). `DROP CONSTRAINT` of a key drops its clones, `ONLY` or not; `DROP CONSTRAINT` of a clone is refused. A clone can be renamed through `ALTER INDEX … RENAME TO` or `RENAME CONSTRAINT`.
- Every clone onto a partitioned partition is checked as a key of that table (`keyedConstraintProblem`): a key or unique index that lacks a partition column of a sub-partitioned partition refuses the statement, with its message, and leaves nothing (`guarded`).
- `ALTER INDEX parent ATTACH PARTITION child` (`attachPartitionIndex`, `model/alter-index.ts`; PostgreSQL's `ATExecAttachPartitionIdx`, checked natively) refuses, in order: a parent that is not the index of a partitioned table (`WrongObjectKind`), a child that is missing (`UndeclaredIndex`) or not an index, a child that is no index of a partition of the parent's table, one attached to another index, a second index of the partition for the same parent, and a definition that differs; the message is `cannot attach index "c" as a partition of index "p"`. Attaching again is a no-op. The index of a constraint attaches to the index of a constraint, which makes the child's constraint a clone; a plain index never matches a key's index. Attaching the index of a constraint to a plain index, which PostgreSQL accepts, is refused with `NotModelledYet` (the model holds no such attachment).
- `DROP INDEX` of an index that is attached to another is refused (`DependentObject`, also with `CASCADE`), unless the parent goes in the same statement; `DROP INDEX` of a parent drops what is attached to it, recursively, without `CASCADE`. `ALTER INDEX … SET (…)` and `RESET (…)` on the index of a partitioned table are refused (`WrongObjectKind`); `RENAME`, `SET TABLESPACE`, `DEPENDS ON EXTENSION` apply to the parent alone, and a rename or `SET SCHEMA` of a parent index moves the attachments with it.

The new refusals are rows of ADR 0056's table. No new diagnostic code.

**Data flow.** `CREATE INDEX` on a partitioned table costs an `IndexBuild` per leaf partition (with the derived name, and a `unique` `Scan` for a unique index) and a `SHARE` lock on every table of the tree; `ON ONLY` locks the parent alone and builds nothing. `ATTACH` and `PARTITION OF` keep the cost of ADR 0056 Decision 5.11 (no `IndexBuild` for the indexes they build). `ALTER INDEX … ATTACH PARTITION` has no row flow.

**Write-back** (`model/partition-index-writing.ts`, `indexWritings`: the one module `generate` reuses in PGT-08-11). Each index of a partitioned tree is written one of two ways. When every partition has exactly one index attached to it, with the name PostgreSQL would derive (simulated in the order of the parent's indexes, against the names of everything that is not attached), the parent's definition, parameters and tablespace, no comment, and no unattached equal index it would adopt, then `CREATE INDEX name ON parent` is written after every table (so that PostgreSQL builds and attaches the partition indexes itself) and the attached indexes are not written. Otherwise the parent index is written `CREATE INDEX name ON ONLY parent`, after every table too (before, PostgreSQL would build an index on each partition that exists later), each partition index is written `CREATE INDEX` in its table's group, and `ALTER INDEX parent ATTACH PARTITION child` follows the parent's statement. The statements of an index that goes after the tables (its comment, statistics and dependencies) follow it. Cloned constraints are never written; the parent's are. The write-back checks that its text reads back as the model; the check compares the indexes of a partitioned table or a partition by name, as the order of a table's indexes is not a property of PostgreSQL's.

**Native.** `tests/native/catalog.ts` reads `indexAttachments` (relkind `I`, `pg_inherits` on indexes, `indisvalid`) and `keyClones` (`conislocal`, `coninhcount`, `conparentid`). `tests/native/partitioned-indexes.ts` replays 33 forms, compares both with the model (completeness included), writes them back where the write-back can express them and applies the text to a second database, and checks 24 refusals against PostgreSQL's message (`tests/fixtures/partitioned-index-cases.ts`, shared with `tests/partitioned-indexes.test.ts`). The probes of `CREATE INDEX … ON ONLY` and `ALTER INDEX … ATTACH PARTITION` are parsed and modelled in the coverage report.

**Known limits.** A detached clone keeps `connoinherit` false in PostgreSQL, which no table's own key has: the write-back of a detached clone differs in that column (not modelled). `ATTACH` of a table whose key constraints are equal but differ in deferrability builds a second key where PostgreSQL may adopt. A clone of a parent index with an unattached index of the same definition on a partition that is itself partitioned adopts it without recursing, as PostgreSQL does.

**Breaking changes:** `CreateIndex` gains `only`; `AlterIndexStatement` gains `AlterIndexAttach`; the `ON ONLY` and `ATTACH PARTITION` rejections and the fixture `rejected/out-of-scope/index-only.sql` are removed; the index option `postgresql:attachedTo`; a key constraint of a partition can hold `inherited: 1`; `catalogSnapshot` gains `indexAttachments` and `keyClones`; `partitionChildren` is exported; `derivedKeyName` is new in `migration/names.ts`; the `ON ONLY` and `ATTACH PARTITION` forms of the coverage report are parsed and modelled.

### Partitions: foreign keys and triggers (PGT-08-7)

ADR 0056 Decisions 5.8 and 8.4, checked natively (`tests/native/partition-clones.ts`, cases in `tests/fixtures/partition-clone-cases.ts`, shared with `tests/partition-clones.test.ts`; PostgreSQL 18.7).

**Model.** Nothing new is stored but the marks and states that exist: a clone is a table-level `ForeignKey` with `inherited: 1`, no `local`, and a `name` where it is not the one derived for its table; a cloned trigger holds `inherited: true` in its `definition`. Two kinds of foreign key clone exist, told apart by `foreignKeySides` (`model/partition-foreign-keys.ts`) from the structure, not by a key: a _referencing clone_ (a partition of the referencing table, from its parent's key: the same shape, i.e. columns, target, referenced columns, match, actions, deferrability and enforcement) has the check triggers only; a _constraint per referenced partition_ (the key's table, a partition of the referenced table, whose parent the key also references) has the action triggers only. A clone holds `checkTriggers` or `actionTriggers` for its side only. A key that cannot be told apart has both sides, the cautious reading. PostgreSQL makes no constraint when both tables are partitioned and the clone and the per-partition constraint would combine (checked natively).

**Replay.** `reconcileForeignKeys` runs after every `CREATE TABLE`, `ALTER TABLE`, `DROP TABLE` and `DROP TRIGGER` that can change a tree, and is idempotent: it adds the clones that are missing (every trigger in `origin` mode), keeps the others with their names and states (`ALTER CONSTRAINT` on the key gives them its deferrability and enforcement), and drops those that no key or partition gives any more. A referencing clone has its parent's name, or `<name>_1`, `_2`, … (the first not taken in the schema) when the partition has a constraint of that name; a constraint per referenced partition is named from the referencing key and such a counter, partitions depth first. `PARTITION OF` refuses an own constraint named as a key it clones (`DuplicateConstraintName`); `ATTACH` adopts an equal foreign key under its own name (not a `NOT VALID` one when the parent's is valid), and a different one stays beside the clone. `DETACH` makes the clones its own (`detachForeignKeys`) with their check state and new action triggers in `origin` mode; the constraints per partition of the detached partition go. Row triggers (`model/partition-trigger-clones.ts`): `CREATE TRIGGER` on a partitioned table, `PARTITION OF` and `ATTACH` clone each row trigger (constraint triggers included, statement triggers never) with the parent's state, recursively; a partition with a trigger of that name refuses the statement (`DuplicateTrigger`, nothing is adopted); `CREATE OR REPLACE` replaces the clones; `DROP TRIGGER` of the parent and `DETACH` drop them (`pruneTriggerClones`). `DROP TRIGGER` of a clone is `DependentObject`, `DROP CONSTRAINT` of a clone `IncompatibleChange`; a clone's foreign key can be renamed on its own and the parent's rename does not reach it (checked natively). `DROP TABLE … CASCADE` of a referenced partition drops the key it comes from and all its clones (`cloneFamily`). A row trigger with a transition table on a partitioned table is `InvalidTrigger`.

**Trigger states.** Without `ONLY`, `ENABLE | DISABLE TRIGGER` follows the link of each trigger it sets to its clones (`descendantTargets`, `model/partition-trigger-states.ts`): user triggers by name, the check triggers of referencing clones, the action triggers of the constraints per partition. A trigger a partition declares, the recheck trigger of a cloned deferrable key and a key of the partition that is not a clone are not reached; `ALL` on a partition sets the check side of its clones and the action side of the constraints that reference it, never its parent's. `ONLY` sets the named table. A clone created later (a partition, a referenced partition, a trigger of a new key) starts in `origin` mode, except a cloned user trigger, which holds its parent's state.

**Data flow.** Side writes and cascades use the partition's own constraints: a delete on a referenced partition fires the cascade of its constraint per partition unless its action side is disabled or replica-only, and a referencing clone adds none (its key's action triggers belong to the key, `noActionSide` in `model/data-flow.ts`). A cloned trigger fires on writes to its partition by its own state.

**Write-back.** Clones are never written (`withoutForeignKeyClones` in `splitTable`, `triggerStatements`, and the partition's declared part); the parent's keys and triggers are. `stateStatements` simulates its statements on a partition tree, a parent first, so that a table is written the states that the `ALL` and name statements on its parent, which reach the clones, left different. `internalSlots` counts a clone's side only. `ENABLE | DISABLE TRIGGER ALL` on a partition tree can write back a state that `UnreproducibleTriggerState` refuses on another table when it mixes modes.

**Native.** `catalogSnapshot` gains `foreignKeyClones` (`conparentid`, `conislocal`, `coninhcount`) and `triggerLinks` (`tgparentid`, `tgenabled`, internal triggers as `table.constraint:check | action`), compared with the model for every form (CREATE, `PARTITION OF`, `ATTACH`, `DETACH`, `ADD CONSTRAINT`, `ENABLE | DISABLE TRIGGER` on parents, partitions, referenced partitions and with `ONLY`) and, where the write-back can express it, after the write-back. A table that was attached is not written as `PARTITION OF` (see "ATTACH and DETACH"), so those forms stay un-written (`false`).

**Known limits.** A detached clone of a key keeps its own `connoinherit` (see "indexes and keys"). `VALIDATE CONSTRAINT` reaches the clones by the existing recursion by name, so a clone renamed on its own is not reached. `ALTER TRIGGER … RENAME` is not parsed, so the parent's rename reaching the clones is not modelled. The order of the partitions of a referenced table, for the counters of its constraints, is the order they were created in, where PostgreSQL's is the order of their bounds.

**Breaking changes:** `ForeignKeyReference` gains `constraint`; `setTriggerState` takes `only` and follows clones; a foreign key of a partitioned table, or one that references a partitioned table, replays with clone constraints (`inherited: 1`) and a cloned row trigger has `definition.inherited: true`; `catalogSnapshot` gains `foreignKeyClones` and `triggerLinks`; `DROP TRIGGER` and `DROP CONSTRAINT` of a clone are refused; `stateStatements` orders the tables of a partition tree parent first.

### Partitions: reads and writes (PGT-08-8)

ADR 0056 Decisions 4.3, 4.4 and 5.4, on the machinery of "Inheritance" (Reads, Writes), checked natively (`tests/native/partition-writes.ts`: one case per write kind on a two-level tree, rows compared with the flows; `tests/partition-writes.test.ts` without a server; PostgreSQL 18.7).

**Tree.** `treeDescendantKeys` (inheritance children and partitions) replaces `descendantKeys` for reads, writes and `TRUNCATE`; `model/partition-tree.ts` adds `writtenKeys` (a partitioned table holds no row: its leaves are written, itself never), `boundColumns` and `treeRelations`, which adds the temporary tables of a tree under `pg_temp` to the structure's relations (they are kept apart), so a temporary tree follows the same rules (Decision 5.10).

**Reads.** A reference without `ONLY` lists every table of the tree among the reads (`onTable`, `onColumn`, `Entry.descends`), and the source of the flow is `Opaque` rows over the leaf partitions (`fromSources`, `leafSources`). `ONLY` on a partitioned table reads the table alone: no rows. A partition read directly is a plain read; a sub-partitioned one reads its leaves.

**Writes.** `INSERT`, `UPDATE`, `DELETE`, the actions of `MERGE` and `TRUNCATE` on a partitioned table give one flow per leaf (`writingEach`, `insertingEach`), each with the leaf as target and the same columns by name. Its rows are `Filtered` by an `OpaqueCondition` that reads the partition key columns of each partitioned ancestor from the named table down (`bounded`), `And`-ed with the statement's own filter; a `Total` or `Filtered` shape only, an `Opaque` or `MayMultiply` one stays. An `UPDATE` (or `MERGE` update) that assigns a column of that key has rows `Opaque` on the flows it may move rows between. `UPDATE` and `DELETE` with `ONLY`, and a `MERGE … ONLY` matched action, write nothing: the flow has `write: "none"`. A `MERGE` insert is routed to the leaves whatever `ONLY` says. A partition named directly is a plain write (no bound); one named sub-partition gives a flow per leaf below it. Statement triggers fire on the named table only (a partitioned table has no row to fire, so `firedTriggers` skips its row triggers: the clones fire on the leaves), and for `TRUNCATE` on every table it empties; row triggers and foreign-key actions fire per leaf through its own clones. The use facts list every table of the tree among the tables written. `TRUNCATE … CASCADE` follows the constraints per referenced partition and the clones of the referencing side. Locks and scans are per flow, as for inheritance. A moved row is not a separate `insert` flow of the target leaf: its `update` flow has `Opaque` rows.

**Refusal.** `TRUNCATE ONLY` of a partitioned table: `cannot truncate only a partitioned table. Do not specify the ONLY keyword, or use TRUNCATE ONLY on the partitions directly.` (`IncompatibleChange`, ADR 0056 Decision 5.9; `truncatedTables`).

**Breaking changes:** a data statement on a partitioned table has flows for its leaf partitions and none for itself; a partitioned table's row triggers no longer fire on it; `TRUNCATE ONLY` of a partitioned table is refused; `keyColumnNames` is exported.

### Partitions: driver (PGT-08-9)

`canonicalDatabaseSchema` reduces the terms of `postgresql:partitionBy` as index terms (`{ column }` or `{ expression: null }`), so a model that `inspect` reads compares with a replayed one. `restoreDefinitions` takes `partitionKeys` (`pg_get_partkeydef`) and puts the expressions back into the key; `schemaParts` writes a partition in its own part; the write-back compares the constraints of a partition without their order, and `extract` gives a key clone no name where it is the derived one. The rest is in `libs/postgresql-driver/DEVELOPMENT.md`, "Partitions".

**Breaking changes:** `ExtractDefinitions` gains `partitionKeys`; the canonical model reduces the partition key terms.

### Domains and collations: driver (PGE-11-2-b)

`canonicalDatabaseSchema` holds `collations` (identity, name and comment, an empty `definition`) and `domains` (no `postgresql:owner`, `postgresql:default` as `true`, `postgresql:checks` as `{ name, notValid? }` sorted by name, a `postgresql:collationSchema` of `public` or `pg_catalog` dropped); both lists are omitted when empty. `ExtractDefinitions` gains `domainChecks` (`pg_get_constraintdef`, by domain and constraint), `domainDefaults` (`pg_get_expr(typdefaultbin, 0)`) and `collations` (`CollationProperties`); `restoreDefinitions` puts the parsed expressions and the collation properties into the model, refusing a domain whose text is missing or unreadable.

**Breaking changes:** `ExtractDefinitions` gains `domainChecks`, `domainDefaults` and `collations`; the canonical model gains `collations` and `domains`.

### Types and typed tables: driver (PGE-11-2-c)

`canonicalDatabaseSchema` drops `postgresql:owner` from `types`; the rest of their `definition` (attributes, range options, shell) is kept as replay holds it. The package exports `multirangeIdentity`, which the driver uses to tell a named multirange type from the derived one.

**Breaking changes:** canonical `types` have no `postgresql:owner`.

### Partitions: generate (PGT-08-10)

ADR 0056 Decisions 6.1, 6.2, 6.4 and 6.5. `planInheritance` (`migration/inheritance.ts`) also plans partitions; a model with none skips it.

- **New partition.** Written `CREATE TABLE … PARTITION OF parent [(own columns and constraints)] bound [PARTITION BY …]` after its parent, with `partitionDeclaredPart` only: inherited columns, `CHECK` and `NOT NULL` and the clones of keys and foreign keys are never written. The lowering sees a created partition without its inherited marks, so derived names do not collide.
- **Kept partition, same parent and bound.** Its columns are its parent's: `ownPartition` drops the link, the marks, the inherited-only constraints and the clones, and `withColumnsOf` puts it on the target's columns, so the parent's column additions, removals, renames and type changes are not written for it (`ColumnAdded`, `ColumnRemoved`, `ColumnRenamed` and `ColumnOrderChanged` are dropped). What it declares itself (a default, its own `CHECK`) is still written. The parent's change is written on the parent and PostgreSQL recurses.
- **Changed bound or parent, regular table to partition, partition to regular table.** `DETACH PARTITION` from the old parent before phase 4 (with the `NO INHERIT` list, `InheritancePlan.detach`), the table's own changes as an ordinary table (types no longer follow the parent), then `ATTACH PARTITION … FOR VALUES …` after phase 11 (`InheritancePlan.attach`), so the table is aligned and a new parent exists; a dropped parent goes after the detach. The clones of keys and foreign keys are in neither side, so PostgreSQL's own attach adopts or builds them. A `RowsMayFail` warning names the partition, the parent and the bound. After `ATTACH` the table keeps its columns' order, so a target order that the kept and added columns cannot give is `UnsupportedColumnPosition` (the helper of `INHERIT`, `columnOrderDiagnostics`). A constraint name that differs after attach (a `NOT NULL` named for the parent) is renamed.
- **Refusals.** A changed strategy or key and a table that becomes partitioned or the reverse stay `UnsupportedTableOption` (PGT-08-2). Trigger clones are not written by `fromDatabaseSchema`; dropping or changing a parent's row trigger on a tree is not covered by a fixture.
- **Not covered.** The driver's fingerprint does not read bounds, so `partition-rebound` is in `migrations-driver-pending`. A new sub-partition repeats a `WITH OPTIONS DEFAULT` that equals its parent's (harmless).

Tests: `tests/partition-migrations.test.ts`; fixtures `partition-{new-tree,new-partition,attach,detach,parent-add-column}` in `tests/fixtures/migrations` and `partition-rebound` in `migrations-driver-pending`, applied natively up and down.

**Breaking changes:** `InheritancePlan` gains `warnings`; `AlterTableAction` gains `AttachPartition` and `DetachPartition`; `generate` no longer refuses a model with a partition (the `UnsupportedTableOption` of PGT-08-3 is gone); `inheritedOnly` (model/inheritance.ts) is exported and `withoutMarks` (model/partitions.ts) too.

### Partitions: generate, indexes (PGT-08-11)

ADR 0056 Decision 6.6. `lowerMigration` (`migration/lower.ts`) takes the shape of each index from `indexWritings` (`model/partition-index-writing.ts`), the module the write-back uses, run on the full after model; a schema with no partitioned table skips it. `migration/partition-indexes.ts` holds `attachOperation` (`ALTER INDEX … ATTACH PARTITION`, an `AlterIndex` operation) and `AttachedCreate`.

- **New parent index.** `late` (every partition index has the derived name): one `CREATE INDEX … ON parent`; the attached indexes are not written (their `CreateIndex` is removed once the parent's is known). Otherwise `only`: `CREATE INDEX … ON ONLY parent`, a `CREATE INDEX` per partition index, then `ALTER INDEX parent ATTACH PARTITION child` (all `ALTER INDEX` statements come last, so every index exists). In a new tree the same applies in phase 12, parents first.
- **Kept partition index that becomes attached.** `attachmentChange`: `sameIndexDefinition` no longer compares `postgresql:attachedTo` (it is not part of a definition), so the change is an `ATTACH PARTITION` alone. An index that stops being attached, or moves to another parent, is `UnsupportedTableOption` (PostgreSQL has no statement for it).
- **Drops and rebuilds.** A `DROP INDEX` of an attached index is not written when its parent index is dropped in the same migration (PostgreSQL drops it); with the parent staying it is `UnsupportedTableOption`. A rebuilt parent index is dropped and created through the parent, its partition indexes included.
- **New partition of an indexed parent.** PostgreSQL builds the clones with `PARTITION OF`; nothing is written when the index has the name PostgreSQL derives (`hasDerivedName`), else `UnsupportedTableOption`.
- **Detach and attach.** A re-bound partition keeps its indexes: `detachedIndexes` (`migration/inheritance.ts`) takes `attachedTo` off both sides and drops from the target the attached indexes the table lacks, which `ATTACH` adopts or builds. The clones of keys stay unwritten; a primary key added to a partitioned table is one `ADD CONSTRAINT` on the parent.
- **Properties.** Statistics targets and dependencies are written per index as for plain indexes; replay refuses `SET (…)` on a partitioned index (PGT-08-6), so a parameter change there is not generated.

Tests: `tests/partition-migrations.test.ts`; fixtures `partition-index-{derived,only,new-tree}` and `partition-primary-key` in `tests/fixtures/migrations`, applied natively up and down. Known limit: a partition re-attached under a parent index whose partition index has a non-derived name gets the derived name from PostgreSQL, which `generate` does not rename.

**Breaking changes:** `MigrationOperation` `AlterIndex` may hold `AlterIndexAttach`; `sameIndexDefinition` ignores `postgresql:attachedTo`; the interim `UnsupportedTableOption` for index clones is gone; `hasDerivedName` is new in `model/partition-index-writing.ts`.

## LIKE (ADR 0056 Decision 10.1, PGT-09)

PGT-09-1 parses and replays `CREATE TABLE … LIKE`; [typed tables](#typed-tables-adr-0057-decision-58-pge-03-3) (PGE-03-3) replay as tables of their type.

**Parse.** `TableLike` (`_tag: "Like"`) is a `TableElement`: `source` is `{ name, schema? }` and `options` the ordered list of `{ include, kind }`, printed `LIKE s INCLUDING ALL EXCLUDING COMMENTS`. The language service resolves and completes `source` as a table use (`TableLike` node).

**Replay** (`model/like.ts`, `likeCopy` and `tableModel` in `database.ts`). `likeFlags` applies the options in order (`ALL` sets all). The columns are copied where the element stands, so a constraint of the new table may name them; a column name that appears twice is `DuplicateColumn`, `column "x" specified more than once`. Checked natively (`tests/native/create-table-like.ts`, PostgreSQL 18.7), and ADR 0056 Decision 10.1 corrected where it differed:

| Copied                                               | When                     | Detail                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| names, types, collations                             | always                   |                                                                                                                                                                                                                                                                         |
| `NOT NULL`                                           | always                   | an explicit `NotNull` entry with the source's constraint name (also for a key, identity or serial column), `noInherit` kept, valid                                                                                                                                      |
| default                                              | `DEFAULTS`               | a serial default keeps the source's sequence                                                                                                                                                                                                                            |
| generation expression                                | `GENERATED`              |                                                                                                                                                                                                                                                                         |
| identity                                             | `IDENTITY`               | options kept; `sequenceName` and `sequencePersistence` dropped: the sequence is `<table>_<column>_seq`, persistence the table's                                                                                                                                         |
| `CHECK`                                              | `CONSTRAINTS`            | table constraints with the source's names (the name is a property only when the new table would derive another), `NO INHERIT` and `NOT ENFORCED` kept, `NOT VALID` becomes valid                                                                                        |
| `PRIMARY KEY`, `UNIQUE`, `EXCLUDE`, indexes          | `INDEXES`                | named as PostgreSQL derives them for the new table (`likeIndexes`), after the table's own keys, with its counters (`t_pkey1`); `dependsOn`, index statistics, the `CONCURRENTLY` opt-in and trigger states are not copied; a second primary key is `IncompatibleChange` |
| `STORAGE`, `COMPRESSION`                             | `STORAGE`, `COMPRESSION` |                                                                                                                                                                                                                                                                         |
| comments of columns, `CHECK` constraints and indexes | `COMMENTS`               | copied from the comment map as it is at the statement (`copyComments`); the comment of a key constraint is not copied by PostgreSQL                                                                                                                                     |
| extended statistics                                  | `STATISTICS`             | each object of the source on the new table (`likeStatistics`), after the table: named as `CREATE STATISTICS` derives it for the table (`derivedStatisticsName`), with its columns, expressions and kinds; the statistics target and owner are not copied, natively      |

Never copied: foreign keys, triggers, table properties, column statistics targets and attribute options (no option copies them, natively). The copy holds no `Inherited` entry and no `inherited` / `local` key, also from an inheritance child; with `INHERITS` the copied columns merge with the parents as local columns. A copied name equal to another explicit constraint name of the table is `IncompatibleChange` (`constraint "x" for relation "t" already exists`).

**Sources.** A table, an external table, a temporary table (`pg_temp` first for an unqualified name) and a view or materialized view, whose columns are its result columns (`resultTypes`, as `CREATE TABLE … AS` types them: nullable, no collation, an untyped column is `NotModelledYet`). A name that is an index, sequence, constraint index or identity sequence is `WrongObjectKind` (`relation "i" is invalid in LIKE clause`); a missing one `UndeclaredTable` (`relation "x" does not exist`). A partitioned table is a source as a table is: its columns, `NOT NULL`, defaults, checks, keys and indexes copy by option, and the copy is a plain table with no `PARTITION BY` (checked natively, `tests/native/partitioned-tables.ts`); with its own `PARTITION BY` the copied keys must hold the key rule of Partitions. PostgreSQL also accepts a composite type and a foreign table, which the model does not hold yet (they are `UndeclaredTable` here until the objects exist).

**Engine details left out of the model.** The sequence of an identity that `LIKE` creates is typed `bigint` with the source's limits as explicit `MINVALUE` / `MAXVALUE`; the model has no sequence type, so the native test compares the catalogs without `identitySequences.type`. `INCLUDING STATISTICS` copies extended statistics with the replay's model (`likeStatistics`); the native test (`statistics: LIKE …`) compares them with the catalog after the written-back replay. PostgreSQL picks `t_a_seq1` when `t_a_seq` exists, and the replay refuses the collision as for any identity (`identityNameProblem`). Comments on `NOT NULL` constraints are not supported by the model, so none are copied.

**Data flow.** `TableCreated` lists the copied columns with their defaults (the table after the statement). **Write-back** writes a plain table: the copied `NOT NULL` names, checks, keys, indexes and comments, with no `LIKE`.

**Tests.** `tests/create-table-like.test.ts` (parse, print, replay, refusals, flows, write-back, language service) and `tests/native/create-table-like.ts` (every option and a mix of forms replayed, written back and compared with the catalog and the comments; each refusal with PostgreSQL's message).

**Breaking changes:** `TableElement` gains `TableLike`; `CreateTable.elements` of a script with `LIKE` replays instead of being refused (`tests/fixtures/schema/rejected/out-of-scope/like.sql` is gone).

## Typed tables (ADR 0057 Decision 5.8, PGE-03-3)

**Parse.** `CreateTable.ofType` (`{ name, schema? }`) marks `CREATE [TEMP | UNLOGGED] TABLE [IF NOT EXISTS] name OF type [( … )]`. The list is optional and never empty: `elements` is empty when it is absent. Its elements are table constraints and `ColumnOptions` (`name [WITH OPTIONS] [constraint …]`, `withOptions` kept as written), never a column type or `LIKE`. The trailing clauses are the shared reader's, except `INHERITS`, which PostgreSQL does not take after `OF`; `PARTITION BY` is read as for any table. `ALTER TABLE` actions are `Of { type }` and `NotOf`.

**Model.** The table records its type in the `postgresql:ofType` option (`{ name, schema }`, `ofTypeOption`, `model/typed-tables.ts`). Its columns are the type's attributes in order (type and collation from the attribute), with the defaults, `NOT NULL`s and `CHECK`s of its own `name WITH OPTIONS …` elements; `typedDefinition` turns the statement into an ordinary table definition over the attributes, so every table rule (keys, `PARTITION BY`, trailing clauses) applies unchanged. `fromDatabaseSchema` writes `OF type` with one `WITH OPTIONS` element per column that holds a constraint of its own.

**Replay** (checked natively, `tests/native/typed-tables.ts`). The type must be a composite one: a missing type is `UndeclaredType` (`type "x" does not exist`), a shell one too (`type "s" is only a shell`), an enum is `WrongObjectKind` (`type e is not a composite type`) and a table or view row type too (`type r is the row type of another table`). An element naming no attribute is `UndeclaredColumn`, one named twice `DuplicateColumn`. A typed table takes no `ADD COLUMN`, `DROP COLUMN`, `ALTER COLUMN … TYPE`, `RENAME COLUMN`, `INHERIT` or `NO INHERIT` (`WrongObjectKind`, `cannot add column to typed table` and its kin). `ALTER TABLE … OF type` checks the columns as `ATExecAddOf` does and refuses with `IncompatibleChange` (42804): `table is missing column "b"`, `table has column "x" where type requires "b"`, `table "t" has different type for column "b"` (type, modifiers or collation) and `table has extra column "c"`; a table with an inheritance parent is `typed tables cannot inherit`. `NOT OF` clears the option, and a table that is not typed is `WrongObjectKind` (`"t" is not a typed table`). `DROP TYPE` treats a typed table as a dependent: `DependentObject` without `CASCADE`, and `CASCADE` drops the table with its own dependents (`dropTables`). The `NotModelledYet` of ADR 0056 Decision 11.1 is gone.

**Tests.** `tests/typed-tables.test.ts`, `tests/native/typed-tables.ts` (refusals, catalog round trips, `CASCADE`; the snapshot gains `typedTables`, `reloftype`). Introspection (`extract.ts`) does not read composite types yet, so no typed table is in the valid fixture corpus: `rejected/out-of-scope/of-type.sql` is gone and the unit tests cover the forms.

**Left to later tasks.** None here: `ALTER TYPE` of a composite type with typed tables is in ALTER TYPE and DROP TYPE (PGE-08-3).

**Breaking changes:** `TableElement` gains `ColumnOptions`; `CREATE TABLE … OF` no longer fails to parse and no longer replays to `NotModelledYet`: `ALTER TABLE … OF` and `NOT OF` apply; the `postgresql:ofType` table option is a known key.

## Row constructor and subfield targets (ADR 0057 planning decision D1, PGE-03-3)

**Parse.** `RowExpression { elements }` is `ROW(expression, …)` and `ROW()`, a primary (`codecs/expression/postgresql-members.ts`, before the special syntax that refused the word); the implicit `(a, b)` form is the same node with `implicit: true` (PGE-06-1).

**Typing.** `queryResultTypes` types it `record` and names the column `row`; `ROW(…)::t` and `CAST(ROW(…) AS t)` with a composite `t` are typed `t` by the cast. A row of another width than `t` is `IncompatibleChange` with PostgreSQL's `cannot cast type record to t` (42846, `rowCastProblem` in `model/function-calls.ts`). In data flows it is `Opaque` over its reads (`lowered` has no case for it) and never a key value.

**Subfield targets.** `INSERT INTO t (p.x)` and `UPDATE t SET p.x = …` resolve the path against the composite type of the column (`subfieldProblem`, `model/types.ts`, called from `model/data-resolution.ts`): a field the type lacks is `UndeclaredColumn` (`cannot assign to field "z" of column "p" because there is no such column in data type pt`), a field of a type that is not composite `WrongObjectKind` (`… because its type integer is not a composite type`). A subscript or slice ends the check. The data-flow rule for subfield writes is unchanged.

**Tests.** `tests/row-constructor.test.ts`.

**Breaking changes:** `Expression` gains `RowExpression`; `ROW(…)` no longer fails to parse; a subfield target of a column that is not composite, or of a missing field, is refused in replay; `Structure` gains an optional `types`.

## Type names (ADR 0057 Decision 4, PGE-02)

**Parse.** `typeName` reads every non-pseudo type of `pg_catalog` (`builtin-type-names.ts`: `columnBuiltinTypes`, the system catalog row types in `catalogRowTypes` and the `pseudoTypes` split, whose union the native test equals to `pg_type`), the SQL spellings (`national character [varying]`, `nchar [varying]`, `char varying`, `dec`, `bit [varying]`, `varbit`, `double precision`, …), quoted names (`"int4"`, `"char"`, `"bit"`), `pg_catalog.`-qualified names and `_x` array names, with `[]`, `[n]` and `ARRAY` suffixes. An interval field combination or precision the grammar refuses (`year(3)`, `year to day`), a modifier on a type without one (`inet(3)`) and a qualified SQL keyword type (`pg_catalog.integer`) are parse errors (42601).

**Canonical spellings.** `format_type`'s: `character varying(10)`, `character(10)`, `bit varying(8)`, `numeric(10,2)`, `timestamp with time zone`, `"char"`, `name`, `interval day to second(3)`. A type that `format_type` prints with its schema keeps it.

**Interval fields.** Model modifiers are `[mask, precision]`: `mask` is PostgreSQL's range bit mask (`intervalRanges`: `year` 4, `month` 2, `year to month` 6, `day` 8, `day to second` 120, …) and `precision` is `intervalFullPrecision` (65535) when absent. `interval(p)` without fields is `[p]`. `dataTypeLabel` prints the fields as `format_type` does.

**Pseudo-types.** A column of a pseudo-type (`record`, `cstring`, `internal`, `any*`, `trigger`, …) is refused with `InvalidDataType` and PostgreSQL's message (`column "c" has pseudo-type record`, 42P16); they stay valid as cast targets. Invalid modifiers are `InvalidDataType` with PostgreSQL's 22023 messages (`numeric(0)`, `bit(0)`, `numeric(5,-1001)`, interval precision). `tests/native/column-types.ts` checks each against the engine.

**`%TYPE`.** `table.column%TYPE` (schema-qualified allowed, no `[]`) is read in `CREATE FUNCTION` parameter and result types (`ColumnTypeReference`) and resolved at the statement to the column's type; a missing table is `UndeclaredTable` and a missing column `UndeclaredColumn`, with PostgreSQL's messages. Unit tests in `tests/create-function.test.ts`; its probe belongs to the schema objects roadmap.

**Value domains and cast failures (ADR 0057 Decisions 3.5 and 4.5, PGE-02-3).** `columnTypeDomains` gives a type a domain only where it states what `pg` returns and the engine keeps: a text of any content, labelled `postgresql:<name>` (as `tsvector` and the ranges), so no type passes for another and code generation writes `string`. `pg` (`pg-types` 2.2.0) returns `oid`, `point`, `circle` and `interval` as a number or an object, so their domain is `anything` (labelled `opaque`) and code generation warns `postgresql.type.opaque` and asks for an override; arrays are `anything`. The Zod generator consumes the mapped TypeScript types, so it needs no per-type table. A literal of these types has no `domain` (`statesValue` is false): no fit is proven from it.

The failures are `silentlyAlters` (`src/migration/casts.ts`); a conversion with no assignment cast in `casts` is `Opaque` on assignment. `garbage`: the stored value can differ from the written one (the cast does not raise); `error`: it raises or keeps the value. Checked against PostgreSQL 18.7 by `tests/native/value-failures.ts`, which also compares the model's failure for every type pair of its table.

| Type (target)                                                                                                                                                                                                                                                      | Domain                               | Assignment failure                                                            | Explicit cast failure                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bit(n)` from `bit` or `bit varying`                                                                                                                                                                                                                               | text                                 | `error` (22026), no cast to `bit(n)` from text                                | `garbage`: pads or truncates, unless the source is `bit(n)`                                                                                         |
| `bit varying(n)`                                                                                                                                                                                                                                                   | text                                 | `error` (22001)                                                               | `garbage` from a longer or unbounded source, from text always; `error` from a shorter `bit varying`                                                 |
| `interval` with fields                                                                                                                                                                                                                                             | `anything` (labelled)                | `garbage`: drops the lower fields                                             | `garbage`, also from text                                                                                                                           |
| `name` and `"char"` from text                                                                                                                                                                                                                                      | text                                 | `garbage`: 63 bytes, the first byte                                           | `garbage`                                                                                                                                           |
| `money` from `numeric`, float or text                                                                                                                                                                                                                              | text                                 | `garbage`: rounds to cents (`numeric` only: others have no cast)              | `garbage`; an integer is `error`                                                                                                                    |
| `oid` and `reg*` from `smallint` or `integer`                                                                                                                                                                                                                      | `anything` (`oid`), text (`reg*`)    | `garbage`: a negative number wraps; from `bigint` `error` (22003)             | `garbage`; from `bigint` or text `error`                                                                                                            |
| `cidr` from `inet`                                                                                                                                                                                                                                                 | text                                 | `garbage`: zeroes the host bits                                               | `garbage`                                                                                                                                           |
| `inet`, `cidr`, `macaddr`, `macaddr8`, `box`, `line`, `lseg`, `path`, `polygon`, `point`, `circle`, `tsquery`, `jsonpath`, `xml`, `pg_lsn`, `pg_snapshot`, `txid_snapshot`, `xid`, `xid8`, `cid`, `tid`, `aclitem`, `refcursor`, `int2vector`, `oidvector`, `pg_*` | text (`point`, `circle`: `anything`) | none: no assignment cast from text (42804), except `regclass` (kept or 42P01) | `error` (22P02, 42601, 2200N, 42P01): input is read whole. Respelling (`'a & b'` prints `'a' & 'b'`) is not a failure: the value is the printed one |
| other types                                                                                                                                                                                                                                                        | by `columnTypeDomains`               | by `silentlyAlters`                                                           | by `silentlyAlters`                                                                                                                                 |

The driver reads a column collation only when it differs from the type's (`name` is `C` by default).

**Tests.** `tests/type-name.test.ts`, `tests/column-types.test.ts`, `tests/fixtures/schema/valid/column-types.sql` (one column of each family, compared with the catalog snapshot and replayed up and down), `tests/native/column-types.ts`.

**Breaking changes:** `TypeName` gains the interval-fields modifier and `PseudoTypeName`; the named rejections of `regclass`, row types and the other types now read are gone (`rejected/out-of-scope/regclass-column.sql`, `function-row-type.sql`); `builtin-type-names.ts` exports `columnBuiltinTypes` and `pseudoBuiltinTypes` instead of one list.

## Composite and shell types (ADR 0057 Decision 5, PGE-03)

**Parse.** `createType` (`codecs/create-type.ts`, which replaces `createEnumType`) reads `CREATE TYPE name` (`CreateShellType`), `CREATE TYPE name AS ( [attribute type [COLLATE c] [, …]] )` (`CreateCompositeType`, the empty list included) and `AS ENUM`. A `COLLATE` name is `[schema.]name`, resolved by the collation resolver (PGE-10). A base type is read (Base types); `AS RANGE` is read too (Range types). `DropType` is `{ types: [{ name, schema? }], ifExists?, cascade? }`: lists, `IF EXISTS`, `CASCADE` and `RESTRICT` (read, not kept), as `DropIndex`.

**Model.** `DatabaseSchema.types` holds a `kind: "shell"` entry with an empty `definition`, or a `kind: "composite"` one whose `definition["postgresql:attributes"]` lists `{ name, type, collation? }` in order (`model/types.ts`). `type` is a model `DataType`; `collation` is absent at `default`. A composite column, attribute, cast and function signature type is `CompositeDataType` (`{ kind: "composite", name, schema, dimensions? }`), as `EnumDataType` is: replay resolves a user type name to the enum or the composite type, `resolveUserTypes` marks the name (`UserTypeName.kind`) and `toDataType` reads the mark. Its default storage is `EXTENDED` and its value domain is `anything` (`opaque`, with the `postgresql.type.opaque` warning).

**Name space** (checked against PostgreSQL 18.7, `tests/native/types.ts`). A name held by an enum or another type, or by a table or view row type, is `DuplicateType` with `type "n" already exists` (42710); a composite type is a relation too, so a sequence, index or later relation of its name is `relation "n" already exists` (42P07), also `DuplicateType`. A shell type and a sequence or index of one name coexist, and a table, view, composite or enum type created after a shell type of its name completes it: the shell leaves the model, and the comment of the shell stays on the type that completes it (PGE-03-7). A duplicate attribute is `DuplicateColumn` (`column "a" specified more than once`), an unknown or not yet declared attribute type is `UndeclaredType`, and a pseudo-type attribute is `InvalidDataType` (`column "a" has pseudo-type record`). A shell type used as a column, attribute or cast type is `UndeclaredType` with `type "s" is only a shell` (PostgreSQL's 42704, so the class is `UndeclaredType`, not `WrongObjectKind`; `type "s[]" does not exist` for an array). `ALTER TYPE … ADD VALUE | RENAME VALUE` of one is `WrongObjectKind` (`c is not an enum`, 42809); `ALTER TYPE … RENAME TO` is modelled (ALTER TYPE and DROP TYPE).

**DROP TYPE** (`dropTypes`, `model/type-changes.ts`). The list is resolved whole, a repeated name counts once, `IF EXISTS` skips a type that does not exist and not an external one, and a type that only the list's own composite types use is dropped with them. A column, a composite type's attribute or a function that uses the type is `DependentObject` (2BP01). `CASCADE` drops the columns of the type (with their views, keys and inheritance children, as `DROP COLUMN … CASCADE` does), the functions that name it and the attributes of other composite types, as PostgreSQL does (native catalog snapshots). It refuses what the model cannot drop with it: another user of the type, such as a default expression, and a table whose only columns have the type (PostgreSQL leaves a table without columns; the model has none). Data flow: `ColumnDropped` for each column a `CASCADE` drops, then `TypeDropped`.

**Write-back.** `fromDatabaseSchema` writes the types after the enums and before the sequences, a composite type after the composite types its attributes use, with `COMMENT ON TYPE`; `sameModel` and `canonicalDatabaseSchema` compare and normalize `types`; `schemaParts` puts them in `2-types`.

**Generate** (`migration/lower.ts`, `typeOperations`; PGE-03-4, `tests/fixtures/migrations-driver-pending/types-*`, checked natively up and down). Phase 2d creates the new composite and shell types after the enums, a composite type after the ones its attributes use. Phase 9c drops the removed ones before the enums, in the reverse order. A typed table is created with `CREATE TABLE … OF type (column WITH OPTIONS …, constraints)`, in phase 10 as any table. A table whose type link changes gets `ALTER TABLE … NOT OF` before the column work (a typed table refuses it) when it was typed, and `ALTER TABLE … OF type` with the table properties after it when it is; a change of type is both. New types get their `COMMENT ON TYPE` in phase 12c. Interim rule (ADR 0057 planning decision D3): any change to an existing composite or shell type, its attributes, kind, comment or name, is `UnsupportedTypeChange` naming the type and the property, until PGE-08 writes `ALTER TYPE`. The down migration reverses the procedures (`planDownMigration` now reverses type, domain and collation procedures too) and lowers with the same rules.

**Left to later tasks.** Base types and `ALTER TYPE` of composite types are PGE-08 and later.

**Tests.** `tests/composite-types.test.ts`, the language service cases of `tests/language-service-types.test.ts`, `tests/native/types.ts` (refusals with PostgreSQL's messages, the catalog snapshot of a composite column written back, `CASCADE`), and `tests/native/catalog.ts`, whose snapshot gains `types` and the attributes of composite types (`pg_type`, `pg_attribute`).

**Breaking changes:** `createEnumType` and `grammar.createEnumType` are `createType` (`Codec<CreateType>`, the union of `CreateEnumType`, `CreateCompositeType` and `CreateShellType`); `DropType` is `{ types, ifExists?, cascade? }` and no longer `{ name, schema? }`; `Statement` gains `CreateCompositeType` and `CreateShellType`; `DataType` gains `CompositeDataType`; `CREATE TYPE name`, `CREATE TYPE name AS (…)`, `DROP TYPE IF EXISTS`, lists and `CASCADE` no longer fail to parse; `readEnumDefinition` (`DECLARE EXTERNAL TYPE`) reports `AS ENUM` for every other form.

## Range types (ADR 0057 Decision 5.5, PGE-08-1)

**Parse.** `CREATE TYPE name AS RANGE ( option = value [, …] )` is `CreateRangeType` with one optional field per option (`subtype`, `subtypeOpclass`, `collation`, `canonical`, `subtypeDiff`, `multirangeTypeName`); the codec writes them in that order. An unknown or repeated option and an empty list are parse errors (PostgreSQL's 42601, as `CREATE COLLATION`); a missing `SUBTYPE` is a replay diagnostic.

**Model.** `types` holds `kind: "range"` with `definition` keys `postgresql:subtype` (a model type without modifiers: the catalog keeps none), and, only when not PostgreSQL's default, `postgresql:subtype-opclass` (a name; the default is `defaultOperatorClass("btree", subtype)`), `postgresql:collation` (`{ name, schema? }`; `default` is absent), `postgresql:canonical` and `postgresql:subtype-diff` (`{ name, schema }`, `pg_catalog` for a built-in) and `postgresql:multirange` (`{ name, schema }` when not `derivedMultirangeName`: the first `range` of the name becomes `multirange`, else `_multirange` is appended). The multirange type is no entry of its own: `multirangeIdentity` gives its name, it resolves in column types to the range (`resolveUserTypes`) and it takes type name space (`DuplicateType` against types, enums and row types, in both orders). The constructors `range(a, b)`, `range(a, b, flags)`, `multirange()`, `multirange(range)` and `multirange(VARIADIC range[])` are `rangeConstructors`: synthesized functions that join the declared ones in `CallScope.earlier` and in `queryResultTypes`. A range or multirange column is a `CompositeDataType` reference (`kind: "composite"` means a user type that is not an enum), its domain `anything`, its storage `EXTENDED`.

**Replay** (`rangeModel`, checked natively, `tests/native/range-types.ts`). A range type completes a shell type of its name. `SUBTYPE_OPCLASS` must be a built-in btree class (`operator class "x" does not exist for access method "btree"`, `UndeclaredOperatorClass`) that accepts the subtype (`IncompatibleChange`, 42804); `COLLATION` goes through `resolveCollation` and a non-collatable subtype is `InvalidDataType` (42809); `SUBTYPE_DIFF` must be a function `(subtype, subtype)` returning `double precision`, immutable, else `UndeclaredFunction` (`function f(integer, integer) does not exist`) or `IncompatibleChange` (42P17); `CANONICAL` needs a shell type of the name (`cannot specify a canonical function without a pre-created shell type`) and a function `(range) → range`. `MULTIRANGE_TYPE_NAME` may be schema-qualified; the range name itself is `DuplicateType`. `DROP TYPE` of a range drops its multirange; `DROP TYPE` of the multirange alone is `DependentObject` (`type public.r requires it`); a range depends on its subtype (`DependentObject`, and `CASCADE` drops the range with its columns); `ALTER TYPE … ADD VALUE` is `WrongObjectKind`.

**Generate.** `createTypeStatements` writes range types after the types they use. A `CANONICAL` or `SUBTYPE_DIFF` function other than a `pg_catalog` one is refused at write time: functions are written after types, and the range would precede its function (a late range phase is left to the schema objects roadmap, which also unblocks the `CANONICAL` probes). A change to an existing range type is `UnsupportedTypeChange` naming the option (`SUBTYPE`, `COLLATION`, …; ALTER TYPE in diff and generate). Fixtures `types-range` and `types-range-drop`, applied natively up and down. The native snapshot's `types` rows carry `pg_range` (subtype, collation, operator class, functions, multirange) and the range of a multirange.

**Left to later tasks.** `CANONICAL` with a declared function; introspection (`extract.ts`) does not read composite or range types yet.

**Breaking changes:** `Statement` and `CreateType` gain `CreateRangeType`; `DatabaseSchema.types` gains kind `range`; `AS RANGE` no longer fails to parse.

## Base types (ADR 0057 Decision 5.6, PGE-08-2)

**Parse.** `CREATE TYPE name ( property [= value] [, …] )` is `CreateBaseType` with one optional field per property, written in PostgreSQL's order (`input`, `output`, `receive`, `send`, `typmodIn`, `typmodOut`, `analyze`, `subscript`, `internalLength`, `passedByValue`, `alignment`, `storage`, `like`, `category`, `preferred`, `default`, `element`, `delimiter`, `collatable`); `ANALYSE` reads as `analyze`. A function is a qualified name or a string constant, a Boolean may be bare (`PASSEDBYVALUE`), `on`/`off`/`0`/`1` or a word, `alignment` and `storage` keep their word in lower case for replay to check, `category`, `default` and `delimiter` keep the text of a string, word or number (`DEFAULT = NONE` is the text `none`), `internallength` is an integer or `VARIABLE`. **Deviation from the engine:** PostgreSQL ignores an unknown property with a warning and `CREATE TYPE t ()` is a syntax error; here an unknown or repeated property (42601 `conflicting or redundant options`) is a parse error too, as for range types, because an ignored property would be a statement part with no effect.

**Model.** `types` holds `kind: "base"`; the definition has `postgresql:input`, `output`, `receive`, `send`, `typmod-in`, `typmod-out`, `analyze`, `subscript` (`{ name, schema }`, `pg_catalog` for a built-in) and, only when not PostgreSQL's default (variable length, not passed by value, `int4` alignment, `plain` storage, category `U`, not preferred, delimiter `,`, not collatable, no default), `internallength`, `passedbyvalue`, `alignment`, `storage`, `category`, `preferred`, `default`, `delimiter`, `collatable`, plus `like` and `element` (model types). With `LIKE` the defaults of length, passing, alignment and storage are the other type's, so a property written then is kept even when it equals the plain default. Category and delimiter keep their first character (`'ab'` is `a`; `DELIMITER = ''` is kept as the empty string). The value domain is `anything`.

**Replay** (`baseModel`, checked natively, `tests/native/base-types.ts`). The statement completes the shell type of its name; without one it is `UndeclaredType` (`type "t" does not exist`) and a name that something else holds is `DuplicateType`. The checks follow `DefineType` and stop at the first: missing `INPUT`/`OUTPUT`, `TYPMOD_OUT` without `TYPMOD_IN`, category, alignment and storage words, `LIKE` and `ELEMENT` types (a shell type is `type "t" is only a shell`), then each function in order. A function is found by name and signature among the built-ins and the declared and external functions: `INPUT` `(cstring)` or `(cstring, oid, integer)` returning the type, `OUTPUT` `(type)` returning `cstring`, `RECEIVE` `(internal)` or `(internal, oid, integer)` returning the type, `SEND` `(type)` returning `bytea`, `TYPMOD_IN` `(cstring[])` returning `integer`, `TYPMOD_OUT` `(integer)` returning `cstring`, `ANALYZE` `(internal)` returning `boolean`, `SUBSCRIPT` `(internal)` returning `internal`; none found is `UndeclaredFunction` (42883), a wrong result `IncompatibleChange` (42P17), and `array_subscript_handler` is refused for a user type. Then the size rules (`invalid type internal size`, passed-by-value sizes 1, 2, 4, 8 with their alignments `c`, `s`, `i`, `d`, variable-length alignment `i` or `d`, `-2` with `c`, `fixed-size types must have storage PLAIN`) and `ELEMENT` without `SUBSCRIPT` (`element type cannot be specified without a subscripting function`, 22023). With `LIKE`, a rule that needs a value that is not written is not checked (the model holds no `typlen`, `typalign` or `typstorage` of built-in types), and the length of an `ELEMENT` type is not checked. `DECLARE EXTERNAL FUNCTION` and `CREATE FUNCTION` accept pseudo-types in arguments and results (`cstring`, `internal`, `cstring[]`, …; PGO-06-2) and their signatures may name a shell type (`CREATE FUNCTION` only in a language other than SQL); a shell type used elsewhere stays `only a shell`. The functions live in a schema the document does not manage (`ExternalInManagedNamespace` otherwise).

**Generate.** `createTypeStatements` writes a base type as its `CreateShellType` and its `CreateBaseType`. The schema document puts the shell with the other types, then the external declarations, then the completions and the types that use a base type (`firstLate` in `fromDatabaseSchema`); a migration creates the shell then the type, and drops the type once. A change to an existing base type, or a shell completed by a later model, is `UnsupportedTypeChange` naming the property (`CATEGORY`, `INTERNALLENGTH`, …) unless `ALTER TYPE … SET` or the shell completion writes it (ALTER TYPE in diff and generate). The native snapshot's `types` rows carry a `base` record (length, passing, alignment, category, delimiter, element, the seven functions, the array type) for base types outside extensions. Migration fixtures cannot carry the external functions (a fixture's `before.sql` is run as written), so the native checks compare `pg_type` after the written document instead.

**Left to later tasks.** The probes were blocked by setup (`LANGUAGE internal` functions) until the schema objects roadmap, which accepts them (PGO-06). `ALTER TYPE … SET (…)` and the diff of a changed base type are in ALTER TYPE and DROP TYPE.

**Breaking changes:** `Statement` and `CreateType` gain `CreateBaseType`; `DatabaseSchema.types` gains kind `base`; a `CREATE TYPE name (…)` no longer fails to parse; `DECLARE EXTERNAL FUNCTION` accepts pseudo-types.

## ALTER TYPE and DROP TYPE (ADR 0057 Decisions 5.8, 5.9, 6.1 and 6.3, PGE-08-3)

**Parse** (`codecs/create-type.ts`). `ALTER TYPE name` reads `OWNER TO role` (`AlterTypeOwner`, the role a folded name or `CURRENT_ROLE`, `CURRENT_USER`, `SESSION_USER`), `SET SCHEMA` (`AlterTypeSetSchema`), `RENAME TO`, `RENAME VALUE`, `RENAME ATTRIBUTE a TO b [CASCADE | RESTRICT]` (`AlterTypeRenameAttribute`), `ADD VALUE [IF NOT EXISTS] [BEFORE | AFTER]` (`AlterTypeAddValue.ifNotExists`), a list of `ADD ATTRIBUTE a type [COLLATE c]`, `DROP ATTRIBUTE [IF EXISTS] a` and `ALTER ATTRIBUTE a [SET DATA] TYPE type [COLLATE c]` (`AlterTypeAttributes.actions`, each with `cascade`, `RESTRICT` read and not kept, `SET DATA` read and not kept), and `SET ( property [= value | NONE] [, …] )` (`AlterTypeSet`: `receive`, `send`, `typmodIn`, `typmodOut`, `analyze`, `subscript` as a name or `"NONE"`, `storage` as a word; a bare property is `NONE`, a repeated one replaces the earlier, as in PostgreSQL). Another property of `CREATE TYPE` is a parse error `type attribute "x" cannot be changed`, an unknown one `is not recognized` (42601). `DROP VALUE` stays a parse error.

**Replay** (`database.ts` `changeType`, `model/alter-types.ts`, checked natively, `tests/native/alter-types.ts`). The target is an enum, a type of the `types` list, a table or view row type, or undeclared. An attribute action on an enum, shell, range or base type is `WrongObjectKind` with PostgreSQL's `relation "e" does not exist` (42P01); `ADD VALUE` and `RENAME VALUE` on another kind `c is not an enum`, `SET (…)` `e is not a base type` (42809); a shell type is `UndeclaredType` (`type "s" is only a shell`) for `RENAME TO`, `SET SCHEMA` and `SET`, and takes `OWNER TO`. `ALTER TYPE t RENAME ATTRIBUTE` on a table is `ALTER TABLE t RENAME COLUMN`, as in PostgreSQL; any other action on a table or view row type is `WrongObjectKind`. Attribute actions run as PostgreSQL does: every action is prepared first (a typed table of the type without that action's `CASCADE` is `DependentObject`, 2BP01 `cannot alter type "c" because it is the type of a typed table`; a retype while a column holds the type, directly, in an array or through a composite or range type, is `IncompatibleChange`, 0A000, whatever `CASCADE` says), then they apply in order, all or none. A missing attribute is `UndeclaredColumn` (`column "x" of relation "c" does not exist`; `RENAME ATTRIBUTE` says `column "x" does not exist`), a repeated one `DuplicateColumn`; a type that holds the composite type, a pseudo-type or a collation on a type with none is `InvalidDataType`. `CASCADE` applies the action to each typed table of the type and to its partitions and inheritance children through the `ALTER TABLE` helpers (`dropColumn`, `alterColumn`, `renameColumn`). `RENAME TO` and `SET SCHEMA` (`relocateType`) carry every user of the type (columns, casts, signatures, attributes, the `postgresql:ofType` of typed tables, comments) through `renameEnums` (`moves`), for every kind; a range type keeps its multirange type, so the model pins `postgresql:multirange` unless the new name derives it, and likewise pins `postgresql:constructor` for the constructor functions, which PostgreSQL leaves under the old name and schema (calls resolve to them, checked natively). The array type follows the type. A name taken is `DuplicateType` (`relation "d" already exists` for a rename, `type "c" already exists in schema "z"` for a move); a schema no statement declares is `UndeclaredNamespace`. `OWNER TO` records the role as written in `postgresql:owner` of the type definition, and of an enum in `DatabaseEnum.options` (absent and `{}` are the same); the running role is no property. `diffDatabases` reports an owner change as an `EnumChanged`; `generate` writes `ALTER TYPE … OWNER TO` (operation `OwnType`) after the `CREATE TYPE` of an enum with an owner, or alone for a change (`CURRENT_USER` when the owner is removed). `SET (…)` checks the functions by signature as `CREATE TYPE` does (`alterBase`), `STORAGE` as `AlterType` does (`cannot change type's storage to PLAIN`, `fixed-size types must have storage PLAIN`), and `NONE` removes the function. `ADD VALUE IF NOT EXISTS` over an existing label has no effect, whatever its position says.

**DROP TYPE** (`dropTypes`). Every kind is dropped with its array type; a range type goes with its multirange type, which cannot be dropped alone. A column, attribute, range, function, typed table or default that uses the type is `DependentObject`; the row type of a table or view is `table t requires it`. `CASCADE` drops the columns that hold the type, the typed tables (and their partitions), the functions that name it, the ranges over it and the attributes of other composite types, and the declared external functions that name it (a base type's own input and output functions, which PostgreSQL drops too).

**Data flow** (`attributeSteps`, `model/data-flow.ts`). A dropped attribute converts each column that holds the type (`ColumnConverted`, `may_lose`, an `Opaque` value over the column), so the loss checks ask as for a column type change. A retype of an attribute cannot meet such a column (PostgreSQL refuses it), so its steps are those of the typed tables it reaches: `ColumnConverted` with the type-change classification and conversion, as `ALTER COLUMN … TYPE`; an added, dropped or renamed attribute gives `ColumnAdded`, `ColumnDropped` or `ColumnRenamed` on each typed table. `DROP TYPE … CASCADE` gives `TableDropped` for the typed tables.

**Not modelled yet.** `ALTER TYPE` of the multirange type of a range type. A view that reads an attribute that `DROP ATTRIBUTE` removes is not refused. `diff` and `generate` of the forms are in ALTER TYPE in diff and generate.

**Breaking changes:** `AlterType` gains `AlterTypeAttributes`, `AlterTypeOwner`, `AlterTypeRenameAttribute`, `AlterTypeSet` and `AlterTypeSetSchema`, and `alterTypeRule` takes `{ names, typeName }`; `AlterTypeAddValue` gains `ifNotExists`; `ALTER TYPE … ADD VALUE IF NOT EXISTS`, `OWNER TO`, `SET SCHEMA`, `RENAME ATTRIBUTE`, the attribute actions and `SET (…)` parse instead of being refused; `ALTER TYPE … RENAME TO` of a composite, shell, range or base type is modelled instead of `NotModelledYet`; `EnumRenameMaps` gains `moves`; `renameType` is replaced by `relocateType`; `typeUsers` gains the owner kind `externalFunction`; the definition key `postgresql:owner` is known; core's `DatabaseEnum` gains `options` (and `decodeDatabase` accepts it), and `diffDatabases` reports a changed `options` as `EnumChanged`; `MigrationOperation` gains `OwnType`.

## ALTER TYPE in diff and generate (ADR 0057 Decisions 6.2 and 6.4, PGE-08-4)

**Diff and generate** (`migration/type-alterations.ts`, phase 2d of `migration/lower.ts`). A kept type is written in place with `ALTER TYPE`:

- a composite type's attributes in one statement (drops, retypes, then adds), with `CASCADE` on each action when a typed table uses the type; the typed tables' own column changes are left out (`withoutTypedColumns`);
- `SET (…)` for the base type properties it accepts (`RECEIVE`, `SEND`, `TYPMOD_IN`, `TYPMOD_OUT`, `ANALYZE`, `SUBSCRIPT`, `STORAGE`; a removed function is `NONE`);
- `OWNER TO` (a removed owner is `CURRENT_USER`); a new type with a recorded owner gets it after its creation, in `generate` too (`createTypeStatements` ignores `postgresql:owner`);
- `RENAME TO` then `SET SCHEMA`, run before the types are created; the other changes run after;
- a shell that becomes a base type is written as `CREATE TYPE name (…)`, which completes it.

Enum changes keep `migration/enum-changes.ts`.

**Refusals.** `UnsupportedTypeChange` ("Type X changes its P, which PostgreSQL cannot change in place for K types; …", no new code) names the type and the property for: the kind (but shell to base), a range's subtype and options, the name or schema of a range type (its multirange type and constructors keep their names), a base type's other properties (I/O functions, `CATEGORY`, `INTERNALLENGTH`, `PASSEDBYVALUE`, …), a storage back to `PLAIN`, an attribute order other than the kept ones then the new ones, the type or collation of an attribute while a column holds the type, and the comment of a type (no `COMMENT ON TYPE` diff in core yet). Enum label removal and reordering keep `UnsupportedEnumValueRemoval` and `UnsupportedEnumValueOrder`.

**Tests.** `tests/type-alterations.test.ts`: every form and every refusal as statements, and type and attribute renames, the loss question and its `guard` refusal. `SET SCHEMA` with a hand-built `RenameType`. Native, up and down, in `migrations-driver-pending`: `types-attributes`, `types-attributes-typed` (add, drop, retype with `CASCADE`), `types-attribute-retype`, `types-rename`, `types-attribute-rename`, `types-attribute-rename-typed` and `types-attribute-drop` (with `decisions.json`); `types-owner` is in `migrations` (`pg_database_owner`, the fixture runner cannot create roles). `tests/native/base-type-alterations.ts` runs `SET` on a base type against `pg_type` (a fixture cannot carry the external functions; `STORAGE` is up only). `SET SCHEMA` has no native run: no decision produces it. The refusals of a composite are in `fixtures/migrations/unsupported/unsupported-composite-change`.

**Renames and the loss question** (ADR 0057 Decisions 6.2 and 6.3; core's `TypeMigrationDecision`):

- `typeChange.typeAttributes` gives core the attribute names of a composite type and `usesType` the columns that hold a type (`typeContains`); core never reads `definition`.
- An answered attribute rename is one `ALTER TYPE … RENAME ATTRIBUTE a TO b` per attribute (`CASCADE` when a typed table uses the type), before the other attribute actions, which read the attributes under their new names. A typed table's own column question has the same answer, or `drop`; both are left out of the table's changes (`withoutTypedColumns`).
- An answered type rename is `RenameType`. `enumRenames` adds it to the `moves` of the renames carried into the before model, so `renameEnums` follows it into columns, attribute types, function signatures and the `postgresql:ofType` of typed tables, and a column of the type is not a retype.
- `typeChange.classify` returns `may_lose` for a column whose declared type is unchanged (modulo accepted type renames) when a composite type it holds (`heldComposites`: through attributes, arrays and range subtypes) loses an attribute that no answered rename keeps; `displayTypes` names it (`public.pt without pt.label`). The question is asked for columns of tables without changes too (`usesType`).
- No column change carries that conversion, so a `guard` or `migrate` answer for it is `UnsupportedTypeChange` ("answer accept_loss"); only `accept_loss` is written.
- Type renames through `SET SCHEMA` (a move to another schema) are not carried into columns yet. A renamed composite type is matched by its after key (`attributeActions`, the loss refusal) and `withoutTypedColumns` pairs a typed table of the old name with one of the new name, so its attribute changes are written once, with `CASCADE`.

**Breaking changes:** `MigrationDecision` gains `TypeMigrationDecision` (`type`, `attribute?`; ids `["type", key]` and `["type", key, attribute]`), `TypeChange` gains `attributeRenames` and `typeRenames`, `TypeChangeSupport` gains `typeAttributes` and `usesType`, the `AlterType` and `RenameType` procedures gain `attributeRenames`, and a dropped attribute of a held type asks `type_change_loss`; `MigrationOperation` gains `AlterType`; the `UnsupportedTypeChange` message of a type changes and the interim "not supported yet" refusal of any composite or shell change is gone; `ownerKey` is exported from `model/types.ts` (`model/alter-types.ts` re-exports it); `schemaOf`, `resolvedIdentity` (was `qualified`) and `label` move to `migration/names.ts`; ADR 0004's `UnsupportedTypeChange` trigger covers a type or domain change PostgreSQL cannot make in place.

## SQL-standard function bodies and VARIADIC (ADR 0057 settled question 1, PGE-03-5)

**Parse.** `CREATE FUNCTION … RETURN expression` (`FunctionOption` `Return`, the expression read by `bodyExpression`, which may hold subqueries) and `VARIADIC` as an argument mode. `LANGUAGE sql` may be left out with `RETURN`; another language, or a second body (`AS` and `RETURN`), is a 42P13 refusal; `BEGIN ATOMIC` is read too, see [BEGIN ATOMIC bodies](#begin-atomic-bodies-adr-0061-decision-76-pgo-06-4).

**Model.** The definition holds `returnBody` (the parsed expression) and, when `queryResultTypes` types it, `returnBodyType`, instead of `body`; an argument `mode` may be `variadic`. A name in the body that is not a parameter (bare or qualified by the function name) is `UndeclaredColumn` (42703); the functions, tables and types it reads are resolved at the statement. The body is not checked against `RETURNS` (PGE-05). A `VARIADIC` parameter that is not the last input or not an array is `IncompatibleChange` with PostgreSQL's message (42P13).

**Dependents.** Objects a body reads are dependents of the function, as PostgreSQL records them: dropping one is `DependentObject`, `CASCADE` drops the function (`tests/native/function-bodies.ts`). Renames and `SET SCHEMA` rewrite bodies (`carry`), and `DROP COLUMN` (`CASCADE` drops the function and its callers) and `ALTER COLUMN TYPE` (`DependentObject`) see the functions that read the column.

**Calls.** `model/function-calls.ts` accepts any number of trailing element-type arguments for a variadic function; the `VARIADIC arr` call syntax is PGE-06.

**Generate and diff.** The function diff compares `returnBody`; `generate` writes `RETURN` bodies and `VARIADIC` parameters canonically (`tests/fixtures/migrations-driver-pending/functions-return-body*`, up and down natively).

**Coverage.** The shared expression setup (`ex_c`, `ex_s`, `ex_f`, `ex_fv`, `ex_fc`) replays: no expression probe is blocked by setup, and the two `RETURN expression` probes and the `VARIADIC` probe of `CREATE FUNCTION … ( argmode … )` are modelled. The probe `a(c)` (field selection in functional notation) is now a model defect, left to PGE-06.

**Tests.** `tests/function-bodies.test.ts`, `tests/create-function.test.ts`, `tests/native/function-bodies.ts`, fixtures `valid-functions/function-return-body.sql` and `valid-functions/function-variadic.sql` (outside `valid`: the driver does not read these objects yet).

**Breaking changes:** the "RETURN expression bodies" and "VARIADIC arguments" rejections and the fixtures `rejected/out-of-scope/function-return-body.sql` and `function-variadic.sql` are removed; `FunctionOption` gains `Return`, `FunctionArgumentMode` gains `"VARIADIC"`, `CreateFunctionRules` gains `bodyExpression`; the function `definition` has `returnBody` and `returnBodyType` and no `body` for a `RETURN` function; `functionModel` takes the body type.

## Parser speed budget (PostgreSQL queries roadmap, ADR 0054)

Baseline of the [PostgreSQL queries roadmap](../../docs/roadmaps/postgresql-queries.md), from
`pnpm bench:dialects`:

- command: `pnpm bench:dialects --runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --postgresql-tables 25`
- commit: 02afb0f2
- node: v24.22.3
- os: darwin 25.6.0 arm64
- cpu: Apple M1 Pro (10 logical cores)

The PostgreSQL rows use the demo iteration counts; `languageService.analyze` is the operation that
SQLite's rows call `analyzeSchema (diagnostics + outline)`.

| Document                                      | Bytes | Stmts | Operation               | Median ms | p95 ms |
| --------------------------------------------- | ----- | ----- | ----------------------- | --------- | ------ |
| synthetic (25 tables)                         | 19709 | 60    | parse                   | 54.112    | 59.163 |
| synthetic (25 tables)                         | 19709 | 60    | format (encode)         | 2.512     | 6.759  |
| synthetic (25 tables)                         | 19709 | 60    | toDatabaseSchema        | 4.080     | 5.261  |
| synthetic (25 tables)                         | 19709 | 60    | languageService.analyze | 66.613    | 85.929 |
| synthetic (25 tables) + trailing syntax error | 19755 | 61    | languageService.analyze | 55.282    | 61.150 |

`bench:dialects` measures no PostgreSQL demo: its PostgreSQL files are the 28 fixtures of
`tests/fixtures/schema/valid`, which stand for the demo files. Sum of their `parse` medians:
27.000 ms.

Budget: at PGQ-09, run `pnpm bench:dialects` with default parameters on the PGQ-01 commit and on the
final commit, on the same machine, in the same session. The PostgreSQL synthetic (25 tables) `parse`
median and `analyzeSchema (diagnostics + outline)` median, and the sum of the demo files' `parse`
medians (the fixtures that both commits have), may each be at most 25% higher on the final commit.
Comparing both commits on one machine removes machine variance; the absolute numbers above are for
reference only. Above budget, PGQ-09 does not close until the parser is brought back within it.

### Budget check at PGQ-09 (2026-12-11)

One `pnpm bench:dialects` run per commit, default parameters, in one session on one machine:

- commits: 02afb0f2 (PGQ-01 baseline, from a temporary worktree, removed afterwards) and 7860a48a
  (final; this task changes no parser code after it)
- node: v24.22.3; os: darwin 25.6.0 arm64; cpu: Apple M1 Pro (10 logical cores)

| Measure (ms, median)                                      | 02afb0f2 | 7860a48a | Ratio |
| --------------------------------------------------------- | -------- | -------- | ----- |
| PostgreSQL synthetic (25 tables), parse                   | 54.873   | 53.927   | 0.98  |
| PostgreSQL synthetic (25 tables), languageService.analyze | 64.501   | 67.938   | 1.05  |
| Sum of `parse` over the 28 fixtures                       | 39.368   | 40.778   | 1.04  |

All three are within the budget (at most 1.25).

## Parser speed budget (PostgreSQL tables roadmap, ADR 0056)

Baseline of the [PostgreSQL tables roadmap](../../docs/roadmaps/postgresql-tables.md), from
`pnpm bench:dialects` (default parameters), at PGT-01:

- command: `pnpm bench:dialects --runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --postgresql-tables 25`
- commit: 235e9cdf (PGT-01 baseline; only documentation changes after it)
- node: v24.22.3
- os: darwin 25.6.0 arm64
- cpu: Apple M1 Pro (10 logical cores)

| Measure (ms, median)                                      | Baseline |
| --------------------------------------------------------- | -------- |
| PostgreSQL synthetic (25 tables), parse                   | 53.537   |
| PostgreSQL synthetic (25 tables), languageService.analyze | 64.898   |
| Sum of `parse` over the 28 fixtures                       | 43.066   |

The fixtures are the 28 files of `tests/fixtures/schema/valid`, which stand for the demo files.
Another run on the same commit gave 60.304 and 70.010 ms for the two synthetic rows, so only a
comparison of two commits in one session is meaningful.

Budget: at PGT-10, run `pnpm bench:dialects` with default parameters on the PGT-01 commit and on the
final commit, on the same machine, in the same session. The PostgreSQL synthetic (25 tables) `parse`
median, its `languageService.analyze` median and the sum of the fixtures' `parse` medians (the
fixtures that both commits have) may each be at most 25% higher on the final commit (ratio at most
1.25). Above budget, PGT-10 does not close until the parser is brought back within it.

### Budget check at PGT-10 (2026-12-14)

One `pnpm bench:dialects` run per commit, default parameters, in one session on one machine:

- commits: 235e9cdf (PGT-01 baseline, from a temporary worktree, removed afterwards) and 748eec6d
  (final, at the PGT-10 check; the fixtures added since PGT-01 are left out of the sum)
- node: v24.22.3; os: darwin 25.6.0 arm64; cpu: Apple M1 Pro (10 logical cores)

| Measure (ms, median)                                      | 235e9cdf | 748eec6d | Ratio |
| --------------------------------------------------------- | -------- | -------- | ----- |
| PostgreSQL synthetic (25 tables), parse                   | 52.403   | 48.411   | 0.92  |
| PostgreSQL synthetic (25 tables), languageService.analyze | 64.878   | 62.953   | 0.97  |
| Sum of `parse` over the 28 baseline fixtures              | 40.673   | 39.468   | 0.97  |

All three are within the budget (at most 1.25).

## Parser speed budget (PostgreSQL types and expressions roadmap, ADR 0057)

Baseline of the [PostgreSQL types and expressions roadmap](../../docs/roadmaps/postgresql-types-expressions.md), from
`pnpm bench:dialects` (default parameters), at PGE-01:

- command: `pnpm bench:dialects --runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --postgresql-tables 25`
- commit: 2d30d007 (PGE-01 baseline; only documentation changes after it)
- node: v24.22.3
- os: darwin 25.6.0 arm64
- cpu: Apple M1 Pro (10 logical cores)

| Measure (ms, median)                                      | Baseline |
| --------------------------------------------------------- | -------- |
| PostgreSQL synthetic (25 tables), parse                   | 48.005   |
| PostgreSQL synthetic (25 tables), languageService.analyze | 61.548   |
| PostgreSQL synthetic (25 tables), toDatabaseSchema        | 4.506    |
| Sum of `parse` over the 31 fixtures                       | 40.954   |

`toDatabaseSchema` is a new measure for this roadmap, because replay reads the built-in catalog of ADR
0057 Decision 2.3. The fixtures are the 31 files of `tests/fixtures/schema/valid`, which stand for the
demo files. Another run on the same commit gave 47.712, 63.003 and 4.350 ms for the three synthetic
rows, so only a comparison of two commits in one session is meaningful.

Budget (user decision at PGE-11): `parse` and `languageService.analyze` may be at most 25% higher than
the PGE-01 baseline (ratio at most 1.25); `toDatabaseSchema` has its own budget of ratio at most 2.0,
because the typed view columns of PGE-05-4 resolve through `queryResultTypes` and the built-in catalog,
and ADR 0057 already expected it to do more work. The fixture parse sum is noise between runs (ratios
0.70 to 1.28) and is not a pass/fail measure. Both commits are measured on an idle machine.

### Budget check at PGE-11 (2026-12-15)

- method: 3 alternating runs of `node scripts/bench/dialect-baseline.ts --synthetic-runs 10` on 2d30d007 (PGE-01 baseline) and e8f09909, idle machine; median of the PostgreSQL synthetic (25 tables) medians
- node: v24.22.3; os: darwin 25.6.0 arm64; cpu: Apple M1 Pro (10 logical cores)

| Measure (ms, median)                                      | 2d30d007 | e8f09909 | Ratio        | Budget |
| --------------------------------------------------------- | -------- | -------- | ------------ | ------ |
| PostgreSQL synthetic (25 tables), parse                   | 56.2     | 59.2     | 1.05         | 1.25   |
| PostgreSQL synthetic (25 tables), languageService.analyze | 69.3     | 76.8     | 1.11         | 1.25   |
| PostgreSQL synthetic (25 tables), toDatabaseSchema        | 5.14     | 9.18     | 1.79         | 2.0    |
| Sum of `parse` over the fixtures                          | noise    | noise    | 0.70 to 1.28 | none   |

All budgeted measures are within budget.

## Parser speed budget (PostgreSQL schema objects roadmap, ADR 0061)

Baseline of the [PostgreSQL schema objects roadmap](../../docs/roadmaps/postgresql-schema-objects.md), from
`pnpm bench:dialects` (default parameters), at PGO-01 (2026-12-16):

- command: `pnpm bench:dialects --runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --postgresql-tables 25`
- commit: 998ed3a9 (PGO-01 baseline; only documentation and one catalog change after it)
- node: v24.22.3
- os: darwin 25.6.0 arm64
- cpu: Apple M1 Pro (10 logical cores)

| Measure (ms, median)                                      | Baseline |
| --------------------------------------------------------- | -------- |
| PostgreSQL synthetic (25 tables), parse                   | 55.425   |
| PostgreSQL synthetic (25 tables), languageService.analyze | 83.826   |
| PostgreSQL synthetic (25 tables), toDatabaseSchema        | 17.494   |
| Sum of `parse` over the 33 fixtures                       | 52.869   |

The fixtures are the 33 files of `tests/fixtures/schema/valid`, which stand for the demo files. Only
a comparison of two commits in one session is meaningful (the machine was at load 3 during this run).

Budget: at PGO-13, run `pnpm bench:dialects` with default parameters on the PGO-01 commit and on the
final commit, on the same machine, in the same session, on an idle machine. The PostgreSQL synthetic
(25 tables) `parse`, `languageService.analyze` and `toDatabaseSchema` medians may each be at most 25%
higher on the final commit (ratio at most 1.25). The sum of the fixtures' `parse` medians is for
reference only, not pass/fail: PGE-11 measured it as noise (ratios 0.70 to 1.28). Above budget,
PGO-13 does not close until the parser is brought back within it.

### Budget check at PGO-13 (2026-12-18)

- method: 3 alternating runs of `node scripts/bench/dialect-baseline.ts --synthetic-runs 10` on 998ed3a9 (PGO-01 baseline, a temporary worktree, removed afterwards) and 26e30f40 (HEAD), one session; median of the three per-run PostgreSQL synthetic (25 tables) medians. Load was not idle at the start (1 min 10.4, 5 min 38.8; `fseventsd` and `mds` were busy) and 2.5 to 5.7 (1 min) before each run.
- node: v24.22.3; os: darwin 25.6.0 arm64; cpu: Apple M1 Pro (10 logical cores)

| Measure (ms, median of 3 runs)                            | 998ed3a9          | 26e30f40          | Ratio | Budget |
| --------------------------------------------------------- | ----------------- | ----------------- | ----- | ------ |
| PostgreSQL synthetic (25 tables), parse                   | 56.029            | 56.597            | 1.01  | 1.25   |
| PostgreSQL synthetic (25 tables), languageService.analyze | 83.181            | 83.629            | 1.01  | 1.25   |
| PostgreSQL synthetic (25 tables), toDatabaseSchema        | 18.178            | 18.685            | 1.03  | 1.25   |
| Sum of `parse` over the PostgreSQL fixtures (reference)   | 53.912 (33 files) | 55.358 (36 files) | n/a   | none   |

Per-run medians (ms, runs 1 to 3): parse 54.475, 56.029, 56.813 (998ed3a9) and 56.597, 55.172, 57.067 (26e30f40); analyze 83.181, 83.433, 81.889 and 84.686, 83.629, 82.653; toDatabaseSchema 18.239, 17.775, 18.178 and 18.335, 18.685, 19.177. The fixture sum is not comparable: the set grew from 33 to 36 files.

All budgeted ratios are within 1.25.

## Parser speed budget (PostgreSQL catalog objects roadmap, ADR 0073)

Baseline of the [PostgreSQL catalog objects roadmap](../../docs/roadmaps/postgresql-catalog-objects.md), from
`pnpm bench:dialects` (default parameters), at PGC-01 (2026-12-19):

- command: `pnpm bench:dialects --runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --postgresql-tables 25`
- commit: 0c34851d (PGC-01 baseline; documentation only after it)
- node: v24.22.3
- os: darwin 25.6.0 arm64
- cpu: Apple M1 Pro (10 logical cores)
- load: 1 min 2.1 before the run, 1.8 after (`uptime`)

| Measure (ms, median)                                      | Baseline |
| --------------------------------------------------------- | -------- |
| PostgreSQL synthetic (25 tables), parse                   | 55.921   |
| PostgreSQL synthetic (25 tables), languageService.analyze | 87.212   |
| PostgreSQL synthetic (25 tables), toDatabaseSchema        | 18.613   |
| Sum of `parse` over the 36 fixtures                       | 56.770   |

The fixtures are the 36 files of `tests/fixtures/schema/valid`. Only a comparison of two commits in one
session is meaningful.

Budget: at PGC-10, run `pnpm bench:dialects` with default parameters on the PGC-01 commit and on the
final commit, on the same machine, in the same session, on an idle machine. The PostgreSQL synthetic
(25 tables) `parse`, `languageService.analyze` and `toDatabaseSchema` medians may each be at most 25%
higher on the final commit (ratio at most 1.25). The sum of the fixtures' `parse` medians is for
reference only, not pass/fail, as PGO-13 settled. Above budget, PGC-10 does not close until the parser is
brought back within it.

### Budget check at PGC-10 (2026-12-21)

- method: 3 alternating runs of `node scripts/bench/dialect-baseline.ts --synthetic-runs 10` on 0c34851d (PGC-01 baseline, a temporary worktree, removed afterwards) and cee34b4a (HEAD), one session; median of the three per-run PostgreSQL synthetic (25 tables) medians. Load was not idle: 1 min 2.8 to 4.2 before the six runs, 5 min 9.3 to 13.4 (earlier work on the machine).
- node: v24.22.3; os: darwin 25.6.0 arm64; cpu: Apple M1 Pro (10 logical cores)

| Measure (ms, median of 3 runs)                            | 0c34851d | cee34b4a | Ratio | Budget |
| --------------------------------------------------------- | -------- | -------- | ----- | ------ |
| PostgreSQL synthetic (25 tables), parse                   | 55.916   | 57.937   | 1.04  | 1.25   |
| PostgreSQL synthetic (25 tables), languageService.analyze | 84.675   | 84.292   | 1.00  | 1.25   |
| PostgreSQL synthetic (25 tables), toDatabaseSchema        | 18.712   | 18.941   | 1.01  | 1.25   |

Per-run medians (ms, runs 1 to 3): parse 55.679, 56.057, 55.916 (0c34851d) and 55.807, 59.385, 57.937 (cee34b4a); analyze 84.195, 84.675, 85.409 and 84.035, 89.406, 84.292; toDatabaseSchema 18.345, 18.779, 18.712 and 18.692, 18.993, 18.941.

Uptime before each run (1 min load): 4.22, 2.86, 2.80, 3.38, 3.37, 3.99 for runs 1 to 6 in the order baseline, HEAD, baseline, HEAD, baseline, HEAD.

Verdict: within budget. All three ratios are at most 1.25 (the largest is 1.04).

## Parser speed budget (PostgreSQL roles and privileges roadmap, ADR 0074)

Baseline of the [PostgreSQL roles and privileges roadmap](../../docs/roadmaps/postgresql-roles-privileges.md), from
`pnpm bench:dialects` (default parameters), at PGP-01 (2026-12-21):

- command: `pnpm bench:dialects --runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --postgresql-tables 25`
- commit: 7fbc8a8d (PGP-01 baseline; documentation only after it)
- node: v24.22.3
- os: darwin 25.6.0 arm64
- cpu: Apple M1 Pro (10 logical cores)
- load: 1 min 4.5 before the run, 5.7 after (`uptime`); not idle, so the medians are higher than the catalog objects baseline

| Measure (ms, median)                                      | Baseline |
| --------------------------------------------------------- | -------- |
| PostgreSQL synthetic (25 tables), parse                   | 64.062   |
| PostgreSQL synthetic (25 tables), languageService.analyze | 96.581   |
| PostgreSQL synthetic (25 tables), toDatabaseSchema        | 20.593   |
| Sum of `parse` over the 36 fixtures                       | 63.747   |

The fixtures are the 36 files of `tests/fixtures/schema/valid`. Only a comparison of two commits in one
session is meaningful.

Budget: at PGP-09, run `pnpm bench:dialects` with default parameters on the PGP-01 commit and on the
final commit, on the same machine, in the same session, on an idle machine. The PostgreSQL synthetic
(25 tables) `parse`, `languageService.analyze` and `toDatabaseSchema` medians may each be at most 25%
higher on the final commit (ratio at most 1.25). The sum of the fixtures' `parse` medians is for
reference only, not pass/fail, as PGO-13 settled. Above budget, PGP-09 does not close until the parser is
brought back within it.

### Budget check at PGP-09 (2026-12-24)

- method: 3 alternating runs of `node scripts/bench/dialect-baseline.ts --synthetic-runs 10` on 7fbc8a8d (PGP-01 baseline, a temporary worktree, removed afterwards) and d7a4da34 (HEAD), one session; median of the three per-run PostgreSQL synthetic (25 tables) medians.
- node: v24.22.3; os: darwin 25.6.0 arm64; cpu: Apple M1 Pro (10 logical cores)

| Measure (ms, median of 3 runs)                            | 7fbc8a8d | d7a4da34 | Ratio | Budget |
| --------------------------------------------------------- | -------- | -------- | ----- | ------ |
| PostgreSQL synthetic (25 tables), parse                   | 57.573   | 56.911   | 0.99  | 1.25   |
| PostgreSQL synthetic (25 tables), languageService.analyze | 84.242   | 84.376   | 1.00  | 1.25   |
| PostgreSQL synthetic (25 tables), toDatabaseSchema        | 18.800   | 19.119   | 1.02  | 1.25   |

Per-run medians (ms, runs 1 to 3 of each commit): parse 57.573, 58.107, 57.374 (7fbc8a8d) and 56.911, 57.785, 56.434 (d7a4da34); analyze 84.242, 83.048, 84.402 and 84.376, 85.682, 83.587; toDatabaseSchema 18.800, 19.032, 18.646 and 19.119, 19.374, 18.752.

Uptime 1 min load before each run, in the order 7fbc8a8d, d7a4da34, alternating: 2.69, 2.96, 2.18, 2.91, 2.66, 2.73 (after the runs: 3.04, 3.39, 2.91, 3.57, 2.95, 4.00). The 5 min load was 3.2 to 3.9 during the runs (earlier work on the machine). The fixtures' `parse` sum was not recorded (reference only).

Verdict: within budget. All three ratios are at most 1.25 (the largest is 1.02).

## Built-in catalog (ADR 0057 Decision 2.3, PGE-05-1)

`model/builtin-catalog-data.ts` is generated from PostgreSQL 18.7's `pg_catalog`; `model/builtin-catalog.ts` decodes it on first use (`builtinFunctions()`, `builtinOperators()`, `builtinCasts()`, `builtinTypes()`, `builtinFunctionNames()`, `builtinAggregateNames()`), so loading the dialect and `toDatabaseSchema` pay nothing for the 266 KB of rows. It holds, with `pg_type.typname` type names:

- functions, aggregates, window functions and procedures (`pg_proc`, `pg_catalog` only): name, kind, input and all argument types, argument modes and names, variadic element type, number of defaults, result, set-returning, volatility;
- operators: name, left, right, result;
- casts: source, target, context (`implicit`, `assignment`, `explicit`), method;
- types: name, category, preferred, element, array type, `typtype`, collatable (`typcollation <> 0`), `typlen`, `typbyval`, `typalign` (the physical properties `CREATE CAST … WITHOUT FUNCTION` compares; PGC-03-5).
- languages (`pg_language` without an `e` dependency, so `internal`, `c` and `sql`): name, trusted (`builtinLanguages()`);
- access methods (`pg_am`): name, `index` or `table`, handler (`builtinAccessMethods()`);
- conversions (`pg_conversion`): name, namespace, source and target encoding, function, default (`builtinConversions()`);
- operator families (`pg_opfamily` of `pg_catalog`): name, access method (`builtinOperatorFamilies()`; the built-in classes stay in `model/operator-classes.ts`, PGC-04-3);
- encodings: the canonical names `pg_encoding_to_char(i)` for `i` in 0..63 (`builtinEncodings()`).
- predefined roles (`pg_authid` rows named `pg_…`, 16 in 18.7): the names (`builtinRoles()`; ADR 0074 Decision 3.2, PGP-02-3).
- text search objects of `pg_catalog` (ADR 0073 Decision 7.4, PGC-05-2), each decoded lazily:
  - parsers (`pg_ts_parser`): name and the `START`, `GETTOKEN`, `END`, `LEXTYPES` and `HEADLINE` functions (`builtinTextSearchParsers()`);
  - templates (`pg_ts_template`): name, `INIT` (absent when none) and `LEXIZE` (`builtinTextSearchTemplates()`);
  - dictionaries (`pg_ts_dict`): name, template name, and `dictinitoption` as stored (`builtinTextSearchDictionaries()`);
  - configurations (`pg_ts_config`): name and parser name; their mappings (`pg_ts_config_map`), as the rows `textSearchMappingsRows` (configuration, token alias of `ts_token_type(parser)`, `mapseqno`, dictionary), are decoded into `mappings`, sorted by token alias then sequence number (`builtinTextSearchConfigurations()`);
  - token types of `ts_token_type('default')`: `tokid` and alias, in `tokid` order (`builtinTextSearchTokenTypes()`).

`encodingName(written)` mirrors `pg_char_to_encoding` (ADR 0073 Decision 14.1): it cleans the name as
`clean_encoding_name` does (ASCII letters and digits, lowercase), rejects names of 64 bytes or more, and reads
`encodingNameTable`, the `pg_encname_tbl` of PostgreSQL 18.7 (81 names: the canonical ones and the aliases such
as `unicode`, `latin1`, `win1251`, `sjis`). The table is not generated: the 18.7 source is not in the repository, so
it was taken from the 18.7 binary's strings and checked natively, name by name (`tests/native/builtin-catalog.ts`).

`model/builtin-functions.ts` no longer lists names; it keeps `builtinResultColumns`, the set-returning and trigger lists, and re-exports the name sets from the catalog. `migration/casts.ts` is a view of the catalog since PGE-05-3.

- settings: the names of `pg_settings` without a dot (`builtinSettings()`, PGO-06-1; see CREATE FUNCTION options) and their `context` (`builtinSettingContexts()`, PGP-03-5).

- initial access lists (ADR 0074 Decision 5.4, planner decision F6; PGP-05-4): the `pg_catalog` routines and types and the languages whose list on a fresh server differs from `acldefault` (`builtinInitialAccess(kind, name, argumentTypes)`). 18.7 has 66 routines and no type or language. A row is kind, name, argument types and `grantee=PRIVILEGE` items; the empty grantee is the owner (the bootstrap superuser, never named), and every item is granted by it. The query:

  ```sql
  -- for pg_proc (code 'f'), pg_type ('T') and pg_language ('l')
  SELECT proname, proargtypes, (SELECT … FROM aclexplode(proacl))
  FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace AND proacl IS NOT NULL
    AND NOT (proacl @> acldefault('f', proowner) AND acldefault('f', proowner) @> proacl);
  ```

**Default access lists** (`model/access-lists.ts`): one row per kind, from native check 1 of ADR 0074; a column's default is empty, for the owner too. `publicSchemaInitialList` is the list of `public`. `objectDefaultAccess(kind, owner, initial?)` is the default of a resolved object: the initial list of the built-in or extension catalog with `owner` put in, else `acldefault`. The native suite compares `acldefault` with every row and the routine lists and `public` with a fresh server.

**Regenerate** (embedded server; rows come from `scripts/builtin-catalog-query.ts`):
`UNCUTSQL_WRITE_BUILTIN_CATALOG=1 node --test --test-name-pattern="writes the built-in" libs/postgresql/tests/native.test.ts`, then `pnpm exec oxfmt libs/postgresql/src/model/builtin-catalog-data.ts`. Without the variable, `tests/native/builtin-catalog.ts` asserts that each table equals the catalog (`pg_proc`, `pg_operator`, `pg_cast`, `pg_settings`, `pg_type`, `pg_language`, `pg_am`, `pg_conversion` and the encoding names) and that every encoding alias reads as its canonical name; `tests/builtin-catalog.test.ts` checks the decoders and `encodingName`. Rows are sorted by code point, so the file is deterministic.

**Speed (PGE-05-1).** `pnpm bench:dialects`, PostgreSQL synthetic (25 tables), `toDatabaseSchema` median 4.737 ms against the PGE-01 baseline of 4.506 ms (ratio 1.05, budget 1.25); the other runs differ by noise.

**Breaking changes:** `builtinFunctionNames` and `builtinAggregateNames` are functions returning the set, not sets.

## Roadmap

See [docs/roadmaps/dialects.md](../../docs/roadmaps/dialects.md), section DIA-04, for the status of the
PostgreSQL schema subset.

**Generate (PGT-04-3).** `columnPropertyChanges` (`migration/column-properties.ts`) turns the entries of a
column into `AlterTableColumnPropertyAction`s (`SetStorage`, `SetCompression`, `SetStatistics`,
`SetColumnOptions`, `ResetColumnOptions` of the `ALTER TABLE` codec, written like the table properties).
A new column, in a new or a kept table, writes `STORAGE` and `COMPRESSION` inline (`columnSyntax`) and
its statistics and options as `ALTER COLUMN` right after it. A kept column writes only what changed, in
the column work after the type, null and default changes: `SET STORAGE`, `SET COMPRESSION` and `SET
STATISTICS` take `DEFAULT` for a removed entry, `SET (…)` the added or changed options and `RESET (…)`
the removed ones; a column is never rebuilt for these entries. After `ALTER COLUMN … TYPE` (or a
collation change) the wanted storage and compression are written again whether or not they changed,
since PostgreSQL put them back to the new type's defaults, and an entry the retype leaves at the default
is not written; statistics and options survive a retype and are compared as usual. A column that a tail
re-creation or an enum rebuild adds again is a new column: `copyColumn` keeps its `STORAGE` and
`COMPRESSION` and its statistics and options follow it (in a phased migration, in contract). A down
migration lowers the reversed models with the same rules. Tests: `tests/migration.test.ts`; fixtures
`column-properties-{create,retype}` in `tests/fixtures/migrations` and `column-properties-change` in
`migrations-driver-pending` (the driver's fingerprint does not show a change of these attributes
alone; move it when it does), applied up and down natively.

**Generate (PGE-02-4).** A column of a type of this section is created, retyped within one type (modifiers only) and dropped like any other column. A retype between different types is allowed only where `migration/casts.ts` has the cast; otherwise it is `UnsupportedTypeChange` naming the column and both types (`money` to `numeric`, `integer` to `xid8`). A bit string length change is refused the same way, except widening a `bit varying` or making it unbounded: `bit(n)` to another length, or a shorter `bit varying`, fails on every non-null row (22026, 22001). Replay still accepts these statements, as PostgreSQL does. The refusal (`migrationCastable`) stays until PGE-05 states the rule in the cast table. PGE-05-3 derives the table from the catalog (Type-change guards). Fixtures `types-{strings,money,numeric-scale,interval,geometric,network,tsquery,xml,jsonpath,oid,system-ids}` in `tests/fixtures/migrations`, applied up and down natively.

## Lexical forms (ADR 0057 Decision 2.1, PGE-04-1)

Every form below is read where PostgreSQL reads it and decodes to its value. Nothing keeps the spelling, so each has one canonical print; checked on PostgreSQL 18.7 (`tests/lexical.test.ts`, `tests/expression.test.ts`, `tests/query-result-types.test.ts` with its native twin).

| Form                                                  | AST                                      | Canonical spelling                                       |
| ----------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------- |
| `'…'`, `E'…'`, `U&'…'` [`UESCAPE 'c'`], `$tag$…$tag$` | `StringLiteral.value` (the decoded text) | `'…'` with `''` (always standard)                        |
| adjacent constants across a newline (`'a'\n'b'`)      | one constant, the texts joined           | the joined text                                          |
| `B'…'`, `X'…'`                                        | `BitStringLiteral.value` (binary digits) | `B'…'`; `X'1F'` is `B'00011111'`                         |
| `0x…`, `0o…`, `0b…`, `_` between digits               | `NumericLiteral.value` (decimal text)    | decimal digits: `0x1F` is `31`, `1_000e1_0` is `1000e10` |
| `U&"…"` [`UESCAPE 'c'`] (a name)                      | the name                                 | `"…"` when it needs quotes, else bare                    |
| bare column label (`SELECT 1 abort`)                  | `ExpressionColumn.label`                 | `AS label`, quoted as any label                          |
| `type 'string'` (PGE-04-2)                            | `TypedLiteral` (`type`, `value`)         | the type name's canonical print, a space, the string     |

**Typed constants (PGE-04-2).** Every type name the type-name codec reads takes the `type 'string'` form (`pg_catalog.int4 '1'`, `numeric(5,2) '1.5'`, `timestamp with time zone '…'`, `time(2) without time zone '…'`, `bit varying '101'`); `'s'::type`, `CAST('s' AS type)` and `typename('s')` read the same types. An interval's fields follow the string, as `gram.y` has it (`ConstInterval Sconst opt_interval`): `INTERVAL '1' DAY`, `INTERVAL '1-2' YEAR TO MONTH`, `INTERVAL '1.234' SECOND(2)`; the precision form is `INTERVAL(2) '1.234 s'`. `interval day '1'` and `interval(2) '1' day` are refused, as PostgreSQL does. The AST type holds the fields as the modifiers `[range mask, precision]` (`decodeIntervalFields`, `encodeIntervalFields`); the same type in a column or cast prints `INTERVAL DAY TO SECOND(3)`. Array and user types have no typed-constant form. `queryResultTypes` gives a typed constant its type (an untyped string stays `unknown`). In data flows (Decision 3.4) a typed constant of a type with a checked domain is a `Literal` with that domain when the text is valid input that prints back equal, else the explicit `Convert` of the text; a type with no domain (extension types) is a `Literal` without `domain`, which proves no fit. Natives: `tests/native/lexical-forms.ts` (type and value against the engine), `tests/fixtures/query-result-cases.ts` (`pg_attribute`).

**Strings.** Joining follows PostgreSQL's scanner: whitespace holding a newline, and `--` comments, between two quotes; a block comment or a missing newline ends the constant. It applies to `'…'`, `E'…'` (the joined text keeps escape processing), `U&'…'` and `B'…'`/`X'…'`, not to dollar quotes. `UESCAPE` is looked for after any trivia; its operand is a standard, escape or dollar string of one byte that is not a hex digit, `+`, a quote or a space. A Unicode string is decoded after joining, with surrogate pairs combined. The messages are PostgreSQL's, as the `expected` text of a committed error at the literal (or at the `UESCAPE` operand): `invalid Unicode escape: Unicode escapes must be \XXXX or \+XXXXXX`, `invalid Unicode surrogate pair`, `invalid Unicode escape value`, `invalid Unicode escape character`, `UESCAPE must be followed by a simple string literal`, `"2" is not a valid binary digit`, `"g" is not a valid hexadecimal digit`. A dollar tag is an identifier start then identifier characters without `$`; `$1` stays refused. A function body of joined constants or a `U&'…'` string is kept as its value in a standard string (`quoting: "standard"`); a plain body keeps its raw text.

**Numbers.** `radix (_? digit)+`, `decimal (_? decimal)*`, as scan.l. A prefix without digits is `invalid hexadecimal|octal|binary integer`; any other word character after a number is `trailing junk after numeric literal`; `1..2` is `1` then `..`. A literal's type follows its value: `integer`, `bigint` or `numeric` by magnitude (`0x80000000` is `bigint`, `0xFFFFFFFFFFFFFFFF` `numeric`), so a data-flow `Literal` spells the decimal.

**Bare labels.** `asLabelOnlyKeywords` (`lexer/keywords.ts`) is the `AS_LABEL` set of `kwlist.h` (those `pg_get_keywords()` reports with `barelabel = false`); every other key word, reserved ones included, is a bare label. PostgreSQL's LALR parser reads an operator keyword as a label when no operand follows (`SELECT 1 between`, `SELECT 1 and FROM t`): `resultColumnRule` reads the expression again up to the last word before its error and takes that word as the label.

**Types.** A `BitStringLiteral` is `bit` with no length (`"bit"` in `format_type`), so `queryResultTypes` gives it `{ name: "bit" }`; strings stay `unknown`/`text` as before. A bit string has no data-flow value (`Opaque`).

**Token stream.** `./tokens` exports `bitStringValue` (node kind `BitString`); `stringValue`, `numberValue`, `identifier` and the name codecs read the new spellings, and `commentString` is gone (`stringValue` reads dollar quotes). The editor highlights with its SQL grammar; the language service has no token highlighter to extend, and formatting is the codec round trip above.

**Tests.** Round trips and refusals in `tests/lexical.test.ts`, `tests/expression.test.ts`, `tests/query.test.ts`, `tests/create-function.test.ts`; result types in `tests/fixtures/query-result-cases.ts` (native). Facts that need no native run here were taken from the engine with single-user `postgres --single`.

**Breaking changes:** `Expression` gains `BitStringLiteral`; `NumericLiteral.value` is the decimal spelling; `commentString` is removed; `lexeme` refuses only `$n`; `functionBodyValue` is a `lexeme`; the messages `dollar-quoted strings outside function bodies are not supported yet`, `Unicode escape literals (U&) are not supported`, `bit-string constants (B'' and X'') are not supported`, `adjacent string literals are not supported` and the `0x`/`_` number refusals are gone, and `end of numeric constant` is `trailing junk after numeric literal`; a bare label is any non-`AS_LABEL` key word.

### Positional parameters, `PREPARE`, subscripts and field selection (PGE-04-3)

**Parameters.** `$n` is the token `parameterValue` (`./tokens`, node kind `Parameter`) and the primary `ParameterReference` (`index`); a number past int4 is `parameter number too large`, a word right after it `trailing junk after parameter`; `$0` parses. Replay gives it a value only in a SQL-standard function body (the n-th input argument, named or not, `OUT` excluded) and in `PREPARE`; elsewhere, or past the last parameter, it is `IncompatibleChange` with `there is no parameter $n` (42P02, checked natively). A `$n` in a function's argument default is refused too.

**`PREPARE name [(type, …)] AS statement`** is the statement `Prepare` (`statement` is a `Preparable`: query, `VALUES`, `INSERT`, `UPDATE`, `DELETE` or `MERGE`). Replay checks the statement's names as at its run and does nothing else: no structure change, no prepared-name registry, no data flow (`dataFacts` is not fed; the flow is an empty `StructureFlow`). `$n` is typed by the declared types and is untyped past them. `EXECUTE` and `DEALLOCATE` belong to the operational roadmap; `CREATE TABLE … AS EXECUTE` now replays to `NotModelledYet`. The PostgreSQL driver still refuses `PREPARE`.

**Subscripts and field selection.** `SubscriptExpression` (`subscripts`: `{ kind: "index" }` or `{ kind: "slice", lower?, upper? }`, one node per run of `[…]`) and `FieldSelection` (`field`) are read after a column, a parameter or a parenthesized expression, as `opt_indirection` of `gram.y` has it: `f(x)[1]` and `ARRAY[1][1]` are not read. One slice makes the whole run slices, and a plain `[n]` in it reads as `[1:n]`, as PostgreSQL reads it (`a[1:2][3]` prints `a[1:2][1:3]`). The printer writes a column in parentheses before `.field` (`(a).f`; `a.f` is a column of table `a`) and a slice run in parentheses before another (`(a[1:2])[3]`). `(expr).*` and a subscript or field after a subquery `(SELECT …)[1]` are not read yet (PGE-06). `queryResultTypes` types an array element as its element type and a slice as the array, a `point` element as `double precision`, a field by the composite type's attribute, `$n` by its parameter; the result column is named as `FigureColname` does (`ia[1]` is `ia`, `(p).x` is `x`). `analyseQuery` returns the refusals found while typing, reported where a query is typed (`CREATE TABLE … AS`, a function body, `PREPARE`): a subscript of a built-in type or a user type that has none is `IncompatibleChange` with `cannot subscript type T because it does not support subscripting` (42804, checked natively), a field the composite type lacks is `UndeclaredColumn` with `column "f" not found in data type T` (42703). A field of a non-composite type, other types' subscripts (`jsonb`, `int2vector`, `box`…) and `ROW(…)::composite` fields over an unresolved cast type stay untyped (PGE-06). In data flows these values are `Opaque` over their reads, and never a key value.

**Tests.** `tests/subscripts.test.ts`, `tests/prepare.test.ts`, `tests/language-service-script.test.ts`; natives in `tests/native/lexical-forms.ts` and the `tests/fixtures/query-result-cases.ts` group (`pg_attribute`).

**Breaking changes:** `Expression` gains `ParameterReference`, `SubscriptExpression` and `FieldSelection`; `Statement` gains `Prepare` (and `PostgresqlStatementMembers.STATEMENT_PREPARE`, `grammar.prepare`, `PostgresqlGrammar.prepare`); `lexeme` refuses nothing (`unsupportedTokenStart` is removed); the messages `positional parameters ($n) are not supported` and `supported syntax (an array subscript is not supported)` are gone (`$n` and `[` after an expression are read or fail as any other token); `queryResultTypes` takes the types of the parameters as its third argument and `analyseQuery` is new; `Environment` gains `parameters`.

### Value expressions: references, subscripts, fields, rows, arrays, TREAT, call notations (PGE-06-1)

**Parse** (`codecs/expression/postgresql-members.ts`, types in `types.ts`). `ColumnReference` gains `database` (`db.schema.table.column`), recorded as written and not checked (planning decision D9); `WholeRowReference { database?, schema?, table }` is `t.*` read as an argument of a call or an element of a row constructor only (in a result column `t.*` stays `AllColumns`; elsewhere it is refused). A call argument that is not plain is `CallArgument { name?, value, variadic? }`: `name => value`, the old `name := value` (printed `=>`), `VARIADIC value`, `VARIADIC name => value`. `TreatExpression { expression, type }` prints `TREAT(x AS TYPE)`; `treat(x)` without `AS` is refused, as `TREAT` is a column-name key word. `RowExpression` takes `implicit: true` for `(a, b)` (two elements or more, no indirection). `ArrayExpression` takes `nested: true` for the `[…]` arrays of a multidimensional constructor (all elements nested or none). `(query)` takes subscripts and field selection like a parenthesized expression. `(expr).*` is the select-list item `FieldExpansion` (`SelectColumn = ResultColumn | FieldExpansion`; `SelectCore.columns` holds it, `RETURNING` does not read it): the operand must be parenthesized and one of the forms that take an indirection (PostgreSQL's `c_expr` forms).

**Typing** (`model/query-result-types.ts`, `model/type-resolution.ts`). One path: `functionResult` takes the labels of the arguments and binds them as `MatchNamedCall` does (leading positional arguments, then names, each parameter once, the others defaulted; `VARIADIC` binds the last parameter of a variadic function; a labeled call has no variadic expansion) against the catalog's `proargnames` and the declared parameters' names. A call of one argument of composite type selects the field of that name first (`a(c)` is `(c).a`, `ParseComplexProjection`); `CallScope.fieldNamed` keeps replay from refusing such a call as undeclared when some composite type or table has the field (a view's row type is not known there, so `a(v)` on a view stays refused). `WholeRowReference` is the row type of its table; `(t).col` and `(p).*` read the fields of a composite type or of a table or view in the model; `FieldExpansion` is typed field by field and is `untyped` where the type is not known. Subscripts also type `box`, `lseg`, `line`, `name`, `int2vector` and `oidvector` (no slices). `TREAT(x AS t)` resolves as the explicit cast and has `t` without modifiers (the operand itself when it already has that type); its column is named after the type. `ROW(…)` and `(a, b)` name their column `row` with strength 2, so `(a, b)::t` is named `row`. A one-argument call `a(x)` is left to typing as the field selection `(x).a` only when some composite type or table has a field `a` and `x` may be composite: a literal, a cast to a non-composite type and a column of a non-composite type in the table being defined (in a view, the tables it reads) cannot be, so `a(n)` there is `UndeclaredFunction`; every other form may be. A clause the typing does not walk (a view's `WHERE`) is refused by the call resolution with its own message; a typed call says `function a(integer) does not exist`.

**Data flow.** None of these forms is in the core vocabulary: values are `Opaque` over their reads (`WholeRowReference` reads every column of its table, as `t.*` does), a subscripted or field assignment writes the whole column `Opaque` over its old value (as before), and `comparesAsKey` refuses a row, a whole row and nothing of `TREAT` but its written type.

**Replay and views.** A view with `(c).*` is not automatically updatable here (`Views containing a field expansion are not automatically updatable.`: PostgreSQL makes only the expanded columns not updatable); `SELECT … (c).*` columns are unknown to `column-uses`, `scopes` and the enum walk, so they are skipped, never guessed. A rename of a table rewrites the table of a `WholeRowReference`.

**Not here.** `OPERATOR(schema.op)` (PGE-06-3).

**Tests.** `tests/value-expressions.test.ts` (round trips, replay, the data flow of a subscripted assignment: `Opaque`, and the verdict of the array column), `tests/row-constructor.test.ts`, the `value expressions` group of `tests/fixtures/query-result-cases.ts` (checked against `pg_attribute` in `tests/native/query-result-types.ts`).

**Breaking changes:** `Expression` gains `CallArgument`, `TreatExpression` and `WholeRowReference`; `ColumnReference` gains `database` and four-part names no longer fail; `RowExpression` gains `implicit`, `ArrayExpression` gains `nested`; `ResultColumn` stays and `SelectCore.columns` is `SelectColumn[]` (`FieldExpansion`); `(a, b)`, `t.*` arguments, `name => v`, `VARIADIC`, `TREAT`, `ARRAY[[…]]` and `(query)[i]` no longer fail to parse, and their messages (`supported syntax (a row constructor is not supported)`, `supported syntax (the TREAT(…) syntax is not supported)` for `TREAT(x AS t)`, `end of column reference (at most schema.table.column)`) are gone or changed; a `ROW(…)` column is named `row` through a cast; the refusal of an unresolved call with named or `VARIADIC` arguments prints them (`g(z => integer)`).

### Aggregate and window calls (PGE-06-2)

**Parse** (`codecs/expression/postgresql-members.ts`). `FunctionCall` gains `orderBy` (`ORDER BY` inside the call), `withinGroup`, `filter` (`FILTER (WHERE …)`), `over` (`OVER (definition)`) and `window` (`OVER name`; `OVER (w)` is `over: { existing: "w" }`, a copy, not the same thing). `ALL` is the default and not kept. The definition is the `codecs/query/window.ts` one (`windowDefinitionRule`), with every `ROWS`/`RANGE`/`GROUPS` frame and `EXCLUDE`. `FILTER` is a clause only when `(` follows.

**Placement** (`model/call-placement.ts`, run on every replayed statement in `database.ts`). PostgreSQL's refusals, in its words, as `IncompatibleChange`: calls in `WHERE`, `GROUP BY`, `JOIN` conditions, `HAVING` (windows), window definitions, frame offsets and `FILTER`; nested aggregate and window calls; a window function without `OVER`; `FILTER` or `OVER` on a function that cannot take it; an unknown `OVER name`; the frame rules of an inline window (`windowError`); `DISTINCT`/`ORDER BY` with `OVER`; `WITHIN GROUP` with `ORDER BY`, `DISTINCT` or `OVER`, and an ordered-set aggregate without it. The first problem of a statement is reported. Outside a query the same refusals apply to `UPDATE SET`, `WHERE`, `VALUES`, `RETURNING`, `LIMIT`/`OFFSET`, `CHECK`, `DEFAULT`, generated columns, indexes, partition keys and bounds, trigger `WHEN` and `USING`. Not covered: the "must appear in the GROUP BY clause" check. The built-in ordered-set aggregates are `orderedSetAggregates` (`model/builtin-catalog.ts`), asserted against `pg_aggregate` natively.

**Typing.** `callResult` types a call through the catalog: `functionResult` takes `kinds` (`aggregate`/`window` with `OVER`, `aggregate`/`function` without) and `WITHIN GROUP` terms join the arguments, as PostgreSQL does (`rank(1) WITHIN GROUP (ORDER BY i)` is `rank("any", "any")`; `sum(i) WITHIN GROUP (…)` is the unresolved `sum(integer, integer)`).

**Data flow.** `reshapesRows` treats a call with `over`, `window`, `filter`, `orderBy` or `withinGroup` as reshaping (`readsOneRow`), so a source holding a window call has `Opaque` rows and its values are `Opaque`; `functionValue` and `comparesAsKey` never lower such a call. Views with window calls are not automatically updatable (`Views that return window functions are not automatically updatable.`), and `FOR UPDATE` with them is refused (`FOR UPDATE is not allowed with window functions`).

**Tests.** `tests/aggregate-window-calls.test.ts` (round trips, placement refusals, the fit test of a window call), `tests/native/aggregate-window-calls.ts` (accepted forms, refusals with the engine's messages and codes, `pg_aggregate`), the `aggregate and window calls` group of `tests/fixtures/query-result-cases.ts`.

**Breaking changes:** `FunctionCall` gains the five fields above; `FILTER`, `OVER`, `WITHIN GROUP` and an aggregate `ORDER BY` no longer fail to parse, and their messages (`supported syntax (a window function is not supported)` and the like) are gone. `Extras` of `functionResult` gains `kinds`.

### Operators (ADR 0057 Decisions 2.6 and 3.2, PGE-06-3)

**Parse** (`codecs/expression/postgresql-members.ts`, `lexer/operators.ts`, `precedence.ts`). Any operator token is read as PostgreSQL's scanner defines it; `operatorOf` and the "operator … is not supported" refusal are gone. `BinaryExpression.operator` and `UnaryExpression.operator` are strings (`!=` reads as `<>`); `binaryBinding` gives `+ -`, `* / %`, `^` and the comparisons their levels and every other operator the `other` level, and a prefix operator reads its operand above that level. `isPrefixOperator` refuses the tokens `gram.y` does not take as a prefix (`* / % ^ < > = <= >= <>`). `OPERATOR([schema.]op)` is `explicit: true` with the optional `schema` on both nodes; it binds at the `other` level whatever the operator is and prints as written (`3 OPERATOR(pg_catalog.+) 4`). `UnaryExpression` is tried before the function call, which would read `OPERATOR(` as a call. New forms: `SIMILAR TO [ESCAPE]` is `PatternExpression` with `operator: "SIMILAR TO"`; `BETWEEN SYMMETRIC` is `BetweenExpression.symmetric` (`ASYMMETRIC`, the default, is not kept); `IS [NOT] UNKNOWN` is an `IsExpression` test; `ISNULL` and `NOTNULL` read as `IS NULL` and `IS NOT NULL`; `IS [NOT] [NFC|NFD|NFKC|NFKD] NORMALIZED` is `NormalizedExpression` and `NORMALIZE(x [, form])` is `NormalizeCall` (the form is a key word, as in PostgreSQL: `normalize(x, 'NFC')` is a syntax error).

**Typing.** `operatorResult` resolves every operator against the generated catalog (`pg_operator`); a call with no match is `UndeclaredFunction` (also an operator name the catalog does not hold) and an ambiguous one `AmbiguousFunctionCall`, unless an extension the catalog does not list is declared (PGC-03-3: the operators of catalog extensions and the declared ones are candidates, see "Operators (ADR 0073 …; PGC-03-2)"). `OPERATOR(schema.op)` resolves among the operators of that schema; a call that matches nothing there is refused like any other (PostgreSQL's "schema does not exist" is not told apart: the message is `operator does not exist: integer other.+ text`). The fixed-length types with an element type (`box`, `line`, `lseg`, besides `name` and `point`) are not arrays when resolving polymorphic operators (`box + point` is `box`). `NormalizeCall` is typed as `normalize(text, text)` and its column is named `normalize`.

**Data flow.** The new predicates (`SIMILAR TO`, regex, `^@`, `@@`, `<@`, `IS UNKNOWN`, `IS NORMALIZED`, `BETWEEN SYMMETRIC`, …) are `OpaqueCondition` over their reads and their values `Opaque`; `ISNULL`/`NOTNULL` lower as `IsNull` and `<>`/`!=` as `Compare`. An `explicit` operator is never lowered as the plain one (its schema may differ) and `comparesAsKey` accepts only the operators of the old table (`binaryPrecedence`).

**Tests.** `tests/expression.test.ts` (round trips, levels, refusals), `tests/operators.test.ts` (lowering and the fit test of a regex condition), `tests/create-table-as.test.ts` (refusals), the operator groups of `tests/fixtures/query-result-cases.ts` (checked against `pg_attribute` natively).

**Breaking changes:** `BinaryExpression.operator` and `UnaryExpression.operator` are `string`, both gain `explicit` and `schema`; `IsExpression.test` gains `UNKNOWN`, `BetweenExpression` gains `symmetric`, `PatternExpression.operator` gains `SIMILAR TO`; `Expression` gains `NormalizedExpression` and `NormalizeCall`; `operatorOf` (`tokens.ts`) and `prefixPrecedence`, `UnaryOperator` are removed (`anyOperator` reads any token); the messages `operator X is not supported`, `ISNULL and NOTNULL …`, `SIMILAR TO is not supported`, `BETWEEN SYMMETRIC is not supported` and `the NORMALIZE(…) syntax is not supported` are gone; an operator with no catalog entry is now refused where it was untyped.

### Special-syntax functions (ADR 0057 Decision 2, PGE-06-4)

**Parse** (`codecs/expression/postgresql-members.ts`). Each form is a typed node, written canonically: `PositionCall` (its operands are `b_expr`, read with the restricted expression that `ExpressionContext.restricted` gives, so `IN` is not taken as an operator), `SubstringCall` (`FROM`, `FOR`, `FOR … FROM` with `forFirst`, `SIMILAR … ESCAPE`), `TrimCall` (`side`, `characters`, `from`, the argument list), `OverlayCall`, `CollationFor`, `ExtractCall` (the field is its text: the six key words are written bare, every other field as a string), `AtTimeZone` and `AtLocal` (at the `AT` level, the right operand above it), `OverlapsExpression` (`row OVERLAPS row`, each a row of two), `GroupingCall`, and `SqlValueFunction` with `precision` and the names `USER`, `CURRENT_ROLE`, `CURRENT_CATALOG` and `SYSTEM_USER`. The plain list forms `substring(a, b)` and `overlay(a, b, c)` are a `FunctionCall`, written without quotes. `SIMILAR` without `TO` is no longer a committed error in `similarTo`, so `SUBSTRING(s SIMILAR p ESCAPE e)` can read it.

**Typing.** `special-calls.ts` gives the `pg_catalog` call PostgreSQL's grammar makes of each node (`position(string, substring)`, `substring` with `1` for `FOR` alone, `btrim`/`ltrim`/`rtrim`, `overlay`, `pg_collation_for`, `extract(text, source)`, `timezone(zone, value)`, `timezone(value)`, `overlaps` of the four values), and `queryResultTypes` resolves it with the one call path, so an unresolved form is `UndeclaredFunction` with PostgreSQL's `function pg_catalog.…` text. `GROUPING` is `integer`; the time functions with a precision `p` have the modifier `min(p, 6)`. The column names follow `FigureColname` (`substring`, `btrim`, `timezone`, `grouping`, `user`, `system_user`, …). The call forms are checked against `pg_attribute` in `tests/fixtures/query-result-cases.ts` and `tests/native/query-result-types.ts`; `tests/native/special-syntax.ts` runs every form and PostgreSQL's refusals (a `GROUPING` in `WHERE`, `GROUP BY` or `JOIN`, a `GROUPING` argument that is not grouped, an `OVERLAPS` row of three, an unresolved call).

**Refusals** (`call-placement.ts`). `GROUPING` is refused where an aggregate is (`grouping operations are not allowed in WHERE`), with more than 31 arguments, and when a column argument is not named by the `GROUP BY` (matched by column name, so `GROUPING(a.i)` over `GROUP BY b.i` is accepted); only the select list, `HAVING` and `DISTINCT ON` of the level are checked, not `ORDER BY`.

**Data flow.** A special call is never exact: its value is `Opaque` over its reads, and the node returns `false` from `comparesAsKey`. `CURRENT_TIME(p)` and the other time functions with a precision are `Opaque` too (the rounding is not the exact clock); without a precision they stay the clock value of ADR 0049 E4.

**Tests.** `tests/special-syntax.test.ts` (nodes, round trips, refusals, opaque values), the native files above; `tests/expression.test.ts` no longer expects the named rejections.

**Breaking changes:** `Expression` gains `PositionCall`, `SubstringCall`, `TrimCall`, `OverlayCall`, `CollationFor`, `ExtractCall`, `AtTimeZone`, `AtLocal`, `OverlapsExpression` and `GroupingCall`; `SqlValueFunction` gains `precision` and four names; `ExpressionContext` gains `restricted`; the messages `supported syntax (AT TIME ZONE is not supported)` and `the EXTRACT(…)`, `POSITION(…)`, `SUBSTRING(…)`, `TRIM(…)`, `OVERLAY(…)`, `GROUPING(…)` ones are gone.

### Subquery, row and array comparisons (ADR 0057 Decisions 2 and 3, PGE-06-5)

**Parse.** `QuantifiedComparison` and `QuantifiedSubquery` take any operator: the keyword forms `LIKE`, `ILIKE`, `NOT LIKE` and `NOT ILIKE` (kept as written in `operator`), any operator token, and `OPERATOR([schema.]op)` (`explicit`, `schema`), as `subquery_Op` does in `gram.y`. `operatorCodecs` (`postgresql-members.ts`) is the one reader of an operator, shared with `BinaryExpression`.

**Typing and refusals** (`quantifiedTypes` and `compared` in `query-result-types.ts`, checked natively in `tests/native/row-comparisons.ts`, `IncompatibleChange`). The operator resolves over the left type and the array's element or the subquery's column through the catalog (`LIKE` is `~~`, `NOT ILIKE` is `!~~*`) and must yield `boolean`. Refused with PostgreSQL's messages: `op ANY/ALL (array) requires array on right side`, `op ANY/ALL (array) requires operator to yield boolean`, `unequal number of entries in row expressions` (`=`, `<>`, `<`, `<=`, `>`, `>=` and `IS DISTINCT FROM`), `subquery has too many columns` / `too few columns` (`IN`, quantified and row-versus-subquery comparisons), and `subquery must return only one column` for a multi-column scalar subquery that is not compared with a row. The refusals are found where `queryResultTypes` types the expression, as the other typing refusals are.

**Data flow.** No form reduces to `IsNull`, `Compare`, `And`, `Or` or `Not` exactly, so each is an `OpaqueCondition` over its reads, in `tests/operators.test.ts`.

**Breaking changes:** `QuantifiedOperator` is removed; `QuantifiedComparison.operator` and `QuantifiedSubquery.operator` are `string` and both gain `explicit` and `schema`; `a LIKE ANY (b)` and `a + ALL (b)` no longer fail with `ANY, ALL and SOME outside`.

### SQL/JSON constructors, predicate and query functions (ADR 0057 Decision 9.2 and 9.3, PGE-07-1)

**Parse** (`codecs/expression/json-members.ts`, helpers shared with the other call forms in `call-helpers.ts`). Twelve typed nodes: `JsonObjectCall`, `JsonArrayCall`, `JsonArraySubquery` (the query form of `JSON_ARRAY`, read by `JsonArrayCall`), `JsonObjectAggCall`, `JsonArrayAggCall` (both with `FILTER` and `OVER`, read by `callTail` as a `FunctionCall` does), `JsonParseCall` (`JSON(…)`), `JsonScalarCall`, `JsonSerializeCall`, `IsJsonExpression`, `JsonExistsCall`, `JsonValueCall` and `JsonQueryCall`. A value is `{ expression, format? }` (`FORMAT JSON [ENCODING UTF8 | UTF16 | UTF32]`), `RETURNING` is `{ type, format? }`. Written canonically: `key : value` is `key VALUE value`, `EMPTY` is `EMPTY ARRAY`, `WITH UNIQUE` is `WITH UNIQUE KEYS`, and the noise words `ARRAY` of a wrapper and `ON SCALAR STRING` of the quotes are dropped. A key before `VALUE` is a `c_expr` as in `gram.y` (`t || 'x' VALUE i` is refused at `VALUE`, `(t || 'x') VALUE i` and `t || 'x' : i` read); an unknown encoding is refused with PostgreSQL's message. `JSON_OBJECT(arguments)` that are no entries is the `pg_catalog.json_object` function (a `FunctionCall`). The `FROM` alias rule leaves `FORMAT JSON` to `JSON_ARRAY(query FORMAT JSON)`. The behaviors of `ON EMPTY` and `ON ERROR` read any of `DEFAULT expression | ERROR | NULL | TRUE | FALSE | UNKNOWN | EMPTY [ARRAY | OBJECT]`; the function that does not take one refuses it when typed, as PostgreSQL does.

**Typing and refusals** (`model/sql-json.ts`, `IncompatibleChange` with PostgreSQL's message, checked in `tests/native/sql-json.ts`). Result types: the constructors `json` or the `RETURNING` type (modifiers kept), `JSON` and `JSON_SCALAR` `json`, `JSON_SERIALIZE` `text` or `RETURNING`, `IS JSON` and `JSON_EXISTS` `boolean`, `JSON_VALUE` `text` or `RETURNING`, `JSON_QUERY` `jsonb` or `RETURNING`; the column names are the function's (`json_objectagg`, `json_serialize`, …), `IS JSON` has none. Refused: the document cast to a `RETURNING` type the catalog has no cast to (`bytea` is the document's encoding and always allowed), an `ENCODING` of a non-`bytea` input or output and a non-UTF8 output encoding, explicit `FORMAT JSON` (implicit for `JSON_SERIALIZE`) on a value that is no string, `bytea`, `json` or `jsonb`, a subquery of `JSON_ARRAY` with other than one column, a `JSON_SERIALIZE` `RETURNING` that is no string or `bytea`, `IS JSON` of another type, a context item with no cast to `jsonb` and a path with none to `jsonpath`, a behavior the function does not take (`invalid ON ERROR behavior`), a `DEFAULT` that breaks `transformJsonBehavior`'s rule (the top node must be a constant, a non-aggregate function call or an operator, a cast of one counting as its operand unless it is a catalog cast function: otherwise `can only specify a constant, non-aggregate function, or operator expression for DEFAULT`; then no column anywhere under it, `DEFAULT expression must not contain column references`; then no set-returning call at the top, `DEFAULT expression must not return a set`), a `DEFAULT` with no cast to the result type, `FORMAT JSON` in the `RETURNING` of `JSON_VALUE` and of a non-string `JSON_QUERY`, and `OMIT QUOTES` with a wrapper. `textual` (`type-resolution.ts`) answers the string question; a type the dialect does not know is never refused. Aggregate placement (`call-placement.ts`) treats `JsonObjectAggCall` and `JsonArrayAggCall` as aggregate calls (`WHERE`, nesting, `ORDER BY` with `OVER`).

**Not checked.** The text of a path literal (`syntax error at end of jsonpath input`) and the value of a `DEFAULT` constant against the result type (`invalid input syntax for type integer`) are runtime errors of PostgreSQL's constant folding; the replay accepts them.

**Data flow.** A value is `Opaque` over its reads, and the nodes return `false` from `comparesAsKey`. A constructor whose operands are all constants (`JSON_OBJECT`, `JSON_ARRAY`, `JSON`, `JSON_SCALAR`, `JSON_SERIALIZE`) is a `Literal` without `domain` whose `value` is the node's JSON, so no fit is proven; the aggregates, the subquery form and the query functions are never literal. `IS JSON` is an `OpaqueCondition`.

**Tests.** `tests/sql-json.test.ts` (nodes, round trips, refusals, data flow), `tests/native/sql-json.ts` (accepted forms and refusals against PostgreSQL 18.7), the SQL/JSON groups of `tests/fixtures/query-result-cases.ts` (checked against `pg_attribute`).

**Breaking changes:** `Expression` gains the twelve nodes above; `JSON_OBJECT(`, `JSON_ARRAY(`, `JSON_OBJECTAGG(`, `JSON_ARRAYAGG(`, `JSON(`, `JSON_SCALAR(`, `JSON_SERIALIZE(`, `JSON_EXISTS(`, `JSON_VALUE(` and `JSON_QUERY(` no longer fall to `the JSON_…(…) syntax is not supported`, and `IS JSON` no longer fails to parse; `JSON_TABLE` still does. `startsQuery`, `firstOf`, `decodeList`, `encodeList`, `opened` and `closed` moved from `postgresql-members.ts` to `call-helpers.ts`.

### JSON_TABLE in FROM (ADR 0057 Decision 9.1, PGE-07-2)

**Parse** (`codecs/query/json-table.ts`, read by `from.ts`; the clauses shared with the query functions (`FORMAT JSON`, `PASSING`, behaviors, wrapper, quotes) moved to `codecs/expression/json-clauses.ts`). `JsonTable` is a `TableExpression` with `context` (a value with its `FORMAT JSON`), `path`, `pathName`, `passing`, `columns`, the table-level `onError`, `lateral`, `alias` and `columnAliases`. A column is `JsonTableOrdinalityColumn`, `JsonTableValueColumn` (`format`, `path`, `wrapper`, `quotes`, `onEmpty`, `onError`), `JsonTableExistsColumn` or `JsonTableNestedPath` (`path`, `pathName`, `columns`). Column paths are string constants. `nested` alone is a column name; `NESTED` followed by `PATH` or a string starts a nested path. Written canonically: `NESTED` is `NESTED PATH`, `EMPTY` is `EMPTY ARRAY`, the noise words of a wrapper and of the quotes are dropped.

**Columns and scope.** The row holds the columns of a level in the order written, then those of its nested paths, each in turn the same (`jsonTableLeaves` in `model/json-table.ts`, as PostgreSQL orders them). `FOR ORDINALITY` is `integer`; `EXISTS` and value columns have the type written. Without an alias the item goes by `json_table`. `scopes.ts` builds its entry as for a table function (it always reads the items before it, written `LATERAL` or not), and `locking.ts` refuses `FOR UPDATE OF` it with `cannot be applied to a table function`.

**Refusals** (`jsonTableColumns` in `model/sql-json.ts`, sharing the checks of the query functions; `tests/native/json-table.ts`): a path that is no string constant, a column or path name written twice, a table-level behavior other than `ERROR` and `EMPTY [ARRAY]`, a behavior the column does not take (`invalid ON ERROR behavior for column "a"`; a value column is a `JSON_QUERY` with a format, wrapper or quotes clause or a `json` or `jsonb` type, else a `JSON_VALUE`; `EXISTS` takes `ERROR`, `TRUE`, `FALSE`, `UNKNOWN`), `FORMAT JSON` on a non-string type, an encoding of a non-`bytea` or a non-UTF8 one, `OMIT QUOTES` with a wrapper, a `DEFAULT` that breaks the same three-step rule or has no cast, a context with no cast to `jsonb`, more column aliases than columns (`JSON_TABLE function has 1 columns available but 2 columns specified`) and two unaliased `JSON_TABLE` items.

**Not checked.** The text of a path (`syntax error at end of jsonpath input`), a `DEFAULT` constant that does not read as the column type, and the coercion of an `EXISTS` column to a type with no `boolean` conversion (`could not coerce ON ERROR expression (FALSE) to the RETURNING type`, which PostgreSQL raises when the plan is built, not for `CREATE VIEW`): the replay accepts them.

**Data flow.** Rows are `opaque` (`opaqueSource`) and the values of its columns `Opaque` over the reads of the document, the `PASSING` values and the defaults. An aggregate in it is refused as in a function of `FROM`.

**Tests.** `tests/json-table.test.ts` (node, round trips, syntax refusals, scope, refusals, data flow), `tests/native/json-table.ts` (accepted forms and refusals against PostgreSQL 18.7), the `JSON_TABLE columns` group of `tests/fixtures/query-result-cases.ts` (names and types against `pg_attribute`).

**Breaking changes:** `TableExpression` gains `JsonTable`; `functionItemName` takes a `JsonTable` or a `TableFunction`; `JSON_TABLE(` no longer fails to parse. The context of `JSON_EXISTS`, `JSON_VALUE` and `JSON_QUERY` with `FORMAT JSON` and no cast to `jsonb` is refused with `cannot cast type X to jsonb` (it was `cannot use non-string types with explicit FORMAT JSON clause`), a `bytea` context without `FORMAT JSON` is refused likewise, and a `PASSING` value takes the `ENCODING` check of the context.

### XML functions, predicates and XMLTABLE (ADR 0057 Decisions 9.1 and 9.2, PGE-07-3)

**Parse.** `codecs/expression/xml-members.ts` reads `XMLELEMENT` (with `XMLATTRIBUTES`), `XMLFOREST`, `XMLCONCAT`, `XMLPI`, `XMLROOT`, `XMLPARSE`, `XMLSERIALIZE`, `XMLEXISTS` and the postfix `IS [NOT] DOCUMENT` into `XmlElementCall`, `XmlForestCall`, `XmlConcatCall`, `XmlPiCall`, `XmlRootCall`, `XmlParseCall`, `XmlSerializeCall`, `XmlExistsCall` and `IsDocumentExpression`. `XMLCOMMENT`, `XMLTEXT` and `XMLAGG` are ordinary functions. Written canonically: the `BY REF` and `BY VALUE` of `PASSING` are dropped, `XMLROOT`'s `VERSION NO VALUE` is `version: "NO VALUE"`, `INDENT` and `NO INDENT` are `indent: true | false`. `XMLEXISTS`'s path and value are `c_expr`s (`at(precedence.primary)`); `XMLSERIALIZE` takes a `SimpleTypename`, so a type with array bounds is a syntax error.

**XMLTABLE** (`codecs/query/xml-table.ts`, read by `from.ts`). `XmlTable` is a `TableExpression` with `namespaces` (`uri` and `name`, no `name` for `DEFAULT`), `path`, `passing`, `columns`, `lateral`, `alias` and `columnAliases`. A column is `XmlTableOrdinalityColumn` or `XmlTableValueColumn` with its `options` in the order written (`PATH`, `DEFAULT`, `NOT NULL`, `NULL`, or any other `name value` as `OPTION`): the grammar accepts a repeated option, so it is the typing that refuses it. Options and namespaces are `b_expr`s and the path and document `c_expr`s, so `QueryRules` and `FromRules` gain `bExpression` and `primary`. Without an alias the item goes by `xmltable`; `scopes.ts` reads it as a function item (always `LATERAL`), `locking.ts` refuses `FOR UPDATE OF` it, and its rows are `opaque` (`opaqueSource`).

**Typing** (`model/sql-xml.ts`). The constructors are `xml`; `XMLSERIALIZE` is its written type; `XMLEXISTS` is the call of `pg_catalog.xmlexists(text, xml)` (`special-calls.ts`) and `IS DOCUMENT` `boolean`; their column names are `xmlelement`, `xmlforest`, `xmlconcat`, `xmlpi`, `xmlroot`, `xmlparse`, `xmlserialize` and `xmlexists`. `XMLTABLE` columns are named as written, `FOR ORDINALITY` is `integer`, a value column has its type.

**Refusals** (`tests/native/xml.ts`, with PostgreSQL's messages): an unnamed `XMLFOREST` or `XMLATTRIBUTES` value that is no column reference, a repeated attribute name, `argument of XMLCONCAT | XMLROOT | XMLSERIALIZE | IS DOCUMENT | XMLTABLE must be type xml, not type X` (`lacksAssignment`), `cannot cast XMLSERIALIZE result to X` (the target must take `text` implicitly: `lacksImplicit`), `XMLEXISTS` over a non-`text` path or non-`xml` value, and in `XMLTABLE`: a repeated `FOR ORDINALITY`, `PATH`, `DEFAULT` or nullability option, an unrecognized option, a repeated column or namespace name, two default namespaces, a `DEFAULT` with no assignment to the column type, an aggregate, more column aliases than columns (`XMLTABLE function has 1 columns available but 2 columns specified`) and two unaliased `XMLTABLE` items.

**Not checked.** `DEFAULT` namespaces (`DEFAULT namespace is not supported`) and `xmlpi(name xml)` are refused when the query runs, not for `CREATE VIEW`; the XPath text of a path is not read.

**Data flow.** Values are `Opaque` over their reads; a constructor whose operands are all constants is a `Literal` without `domain` (type `xml`, or the `XMLSERIALIZE` type), as the SQL/JSON constructors. `IS DOCUMENT` is an `OpaqueCondition`; an aggregate in an `XMLTABLE` is refused as in a function of `FROM`.

**Tests.** `tests/xml.test.ts` (nodes, round trips, refusals, data flow), `tests/native/xml.ts` (accepted forms and refusals against PostgreSQL 18.7), the `XML constructors` and `XMLTABLE columns` groups of `tests/fixtures/query-result-cases.ts`.

**Breaking changes:** `Expression` gains nine nodes and `TableExpression` gains `XmlTable`; `functionItemName` takes an `XmlTable` too; `QueryRules` and `FromRules` gain `bExpression` and `primary`; `xmlelement(`, `xmlforest(`, `xmlconcat(`, `xmlpi(`, `xmlroot(`, `xmlparse(`, `xmlserialize(`, `xmlexists(`, `XMLTABLE(` and `IS DOCUMENT` no longer fail to parse.

## Collations (ADR 0057 Decision 8, PGE-10-1)

**Parse** (`codecs/create-collation.ts`). `CreateCollation` (`options` in the order written: `LOCALE`, `LC_COLLATE`, `LC_CTYPE`, `PROVIDER`, `DETERMINISTIC`, `RULES`, `VERSION`; a repeated option is a parse error), `CreateCollationFrom`, `AlterCollation{RefreshVersion,Rename,Owner,SetSchema}` and `DropCollation` (`collations`, `ifExists?`, `cascade?`). The parser does not judge what a provider accepts; the model does, as PostgreSQL does when it runs the statement. `COLLATE [schema.]name` keeps `collationSchema` in the column, `ALTER COLUMN … TYPE`, composite attribute, index term and partition key ASTs, and in the `Collate` entry and index term models.

**Model** (`model/collations.ts`). `DatabaseSchema.collations` holds `{ identity, name, definition }`; the definition has the properties that are not PostgreSQL's defaults: `provider` (`icu` or `builtin`; libc is absent), `locale` (icu, builtin; `C.UTF8` is `C.UTF-8`) or `lcCollate` and `lcCtype` (libc; `LOCALE` sets both), `deterministic: false`, `rules`, `version` (as written; the server's version is not a property, `REFRESH VERSION` has no effect), `owner` (as written, absent for `CURRENT_USER` and its kin) `from` (the source name of a `FROM` that names a collation the model does not know, as written, dots included) and `fromSchema` (its schema, when written). `FROM` copies the definition of a declared or predefined source at the statement, without its `version` and `owner`; `FROM "default"` is refused (`collation "default" cannot be copied`).

**Resolver** (`resolveCollation`, the one resolver of ADR 0057 planning decision D7). A `COLLATE` name is predefined (`default`, `C`, `POSIX`, `ucs_basic`, `unicode`, `pg_c_utf8`, `pg_unicode_fast`, unqualified or in `pg_catalog`), declared (unqualified in `public`, or qualified with a schema), or a host collation: any other unqualified or `pg_catalog` name, and a name qualified with a schema no statement declares. Host collations are recorded as written and not checked (known limit: PostgreSQL knows the libc and ICU collations `initdb` imports, the model does not); a name qualified with a managed schema that does not declare it is `UndeclaredCollation` (42704, `collation "s.n" for encoding "UTF8" does not exist`). Collations resolve in the statement order: one declared later is undeclared. Used by columns, `ALTER COLUMN … TYPE`, composite attributes, index terms and every expression the replay scans (`scan`); PGE-08 and PGE-09 use it for range types and domains. A `COLLATE` on a type with no collation is `InvalidDataType` (42804, `collations are not supported by type integer`), by the `collatable` flag of the built-in catalog (`type-resolution.ts`); a type the catalog does not hold (extension types) is not checked, an enum is not collatable. Expressions are not typed for this check: `x COLLATE c` on a non-text expression is not refused (known limit). A comparison under a declared collation stays an `OpaqueCondition` (ADR 0048 D5: only `C`, `POSIX` and `default` compare byte for byte).

**Replay and codes** (checked on PostgreSQL 18.7, `tests/native/collations.ts`). A duplicate is `DuplicateCollation` (42710): `collation "n" for encoding "UTF8" already exists` for a libc collation made from options, `collation "n" already exists` for ICU, builtin and a copy of `C` or `POSIX` (which have no encoding); `IF NOT EXISTS` over a different definition is `IgnoredIfNotExists`. Option refusals are `IncompatibleChange` with PostgreSQL's text: `parameter "locale" | "lc_collate" | "lc_ctype" must be specified`, `unrecognized collation provider: x`, `conflicting or redundant options`, `ICU rules cannot be specified unless locale provider is ICU`, `nondeterministic collations not supported with this provider` (libc, builtin) and `invalid locale name "x" for builtin provider`. A missing collation in `ALTER` or `DROP` is `UndeclaredCollation`, `IF EXISTS` skips it. `DROP` of a collation that a column, attribute, index term, partition key or expression uses is `DependentObject`, with or without `CASCADE` (PostgreSQL's `CASCADE` drops the columns, which the model does not do). A rename clash is `DuplicateCollation` (`already exists in schema "s"`), `SET SCHEMA` to an undeclared schema `UndeclaredNamespace`. Not checked: the locale of a libc or ICU collation (PostgreSQL asks the host or ICU; an ICU locale is kept as written, so write the language tag PostgreSQL stores, `en-US`), and `VERSION`.
Collation users (`collationUsers`) include domains (their `COLLATE`, also inside a `CHECK` or `DEFAULT`) and range types (their `collation` option), for replay and for generate.

**Open limit.** `RENAME TO` and `SET SCHEMA` of a collation that is in use are `DependentObject`: PostgreSQL follows the objects that use it, the model would have to rewrite every `COLLATE` that names it. A drop schema holding a collation is `DependentObject` too.

**Write-back.** `fromDatabaseSchema` writes the collations after the extensions and before the enums, each with its `ALTER … OWNER TO`; `sameModel` compares them by key; the snapshot of `tests/native/catalog.ts` has a `collations` query (provider, locale, options; not the version).

**Diff and generate** (PGE-10-2, `migration/collation-changes.ts`). `CreateCollation`, `AlterCollation` and `DropCollation` are plan operations. Collations are created in phase 2a (after the namespaces, before the extensions, types, domains and tables) and dropped in phase 12b (after every object that used them, before the namespaces); a down, lowered from the reversed procedures, drops them last too. Owner, name and schema changes are `ALTER COLLATION … OWNER TO | RENAME TO | SET SCHEMA`; an owner that disappears is `OWNER TO CURRENT_USER`. Any other property (provider, locale, `LC_COLLATE`, `LC_CTYPE`, determinism, rules, version, source collation, comment) cannot be altered: when `collationUsers` finds no user in the before model the plan is `DROP COLLATION` then `CREATE COLLATION`, both in phase 2a; otherwise `diff` refuses with `UnsupportedCollationChange` (`Collation s.c changes its locale, which PostgreSQL cannot alter, and table s.t uses it; …`). A version or source-collation change is treated like the others (ADR 0057 names provider, locale, determinism and rules only). Fixtures: `collations-created` (an ICU and a libc collation, each used by a column) and `collations-changed` (properties changed on unused collations, one used collation unchanged) in `tests/fixtures/migrations-driver-pending` (the driver does not read collations and refuses `DROP COLLATION` in a migration yet; `tests/native/migrations.ts` reads them), and `unsupported/unsupported-collation-change`; unit tests in `tests/collations.test.ts`.

**Language service.** A collation is in the outline (kind `type`, detail `collation`) and declares no type name; the script diagnostics count it among the names a document declares.

**Tests.** `tests/collations.test.ts` (syntax, model, resolver cases, refusals), the language service case of `tests/language-service-types.test.ts`, `tests/native/collations.ts` (refusals with PostgreSQL's messages, a catalog round trip of every form). The coverage report shows `COLLATION` covered, and modelled except the two `OWNER TO` probes the role setup blocks.

**Breaking changes:** `ColumnDefinition`, `AlterColumnType`, `CompositeAttribute`, `IndexTerm` and `PartitionKeyElement` gain `collationSchema` (a `COLLATE s.c` no longer fails to parse, and an index term's "unqualified collation" refusal is gone); the `Collate` column entry, composite attributes and index terms gain `collationSchema`; `COLLATE` resolves: a managed-schema name that is not declared is `UndeclaredCollation` and a type with no collation is `InvalidDataType`; `Statement` gains `CreateCollation`, `CreateCollationFrom`, `AlterCollation{Owner,RefreshVersion,Rename,SetSchema}` and `DropCollation`; `DatabaseSchema.collations` is filled; `NamespaceStructure` gains `collations`; the codes `UndeclaredCollation`, `DuplicateCollation` and `UnsupportedCollationChange` are new.

## Domains (ADR 0057 Decision 7, PGE-09-1)

**Parse** (`codecs/create-domain.ts`). `CreateDomain` (`type`, `qualifiers` in the order written: `DomainCollate`, `DomainDefault`, `DomainCheck`, `DomainNotNull`, `DomainNull`, each constraint with an optional `name`), `AlterDomain{SetDefault,DropDefault,SetNotNull,DropNotNull,AddConstraint,DropConstraint,RenameConstraint,ValidateConstraint,Owner,Rename,SetSchema}` and `DropDomain` (`domains`, `ifExists?`, `cascade?`). The parser keeps repeated qualifiers; the replay judges them, as PostgreSQL does when it runs the statement. `NOT VALID` is read only after an `ALTER DOMAIN … ADD CHECK`: PostgreSQL has no `NOT VALID` in `CREATE DOMAIN` (syntax error) and refuses it on `NOT NULL` (0A000), so both are parse errors. A subquery in a `DEFAULT` or `CHECK` is a parse error, as in a table.

**Model** (`model/domains.ts`). `DatabaseSchema.domains` holds `{ identity, name, definition }`; the definition has `postgresql:type` (the base type, a `DataType`: any column type, another domain included), `postgresql:collation` and `postgresql:collationSchema`, `postgresql:default` (the expression), `postgresql:notNull` (`{ name }`), `postgresql:checks` (`{ expression, name, notValid? }` in creation order) and `postgresql:owner` (as written). `NULL` leaves no trace. A domain is a `DataType` `{ kind: "domain", name, schema, dimensions? }`; `throughDomains` replaces it by its base type (dimensions add up) where typing needs one: column value domains (`semantic/column-type.ts`), enum literals and column types of a query (`modelRelation`), function parameters and results (`query-result-types.ts`).

**Derived names** (checked natively, `tests/native/domains.ts`). An unnamed `CHECK` is `<domain>_check`, then `_check1`, `_check2`, …; a `NOT NULL` is `<domain>_not_null`; both go through `makeObjectName` (63 bytes) and avoid every constraint name of the schema, table constraints included (`reservedConstraintNames`), in statement order. `ADD NOT NULL` on a domain that has one is skipped, whatever its name; `SET NOT NULL` after `DROP NOT NULL` derives the name again.

**Replay and codes** (PostgreSQL 18.7). `NULL` with `NOT NULL` (42601), `NOT NULL` twice (42P17), two defaults (42601) and two `COLLATE` (42601) are `IncompatibleChange`, as are a column reference in a `DEFAULT` (0A000) and in a `CHECK` other than `VALUE` (42703, 42P01). A repeated or taken constraint name is `DuplicateConstraintName`, a missing one `UndeclaredConstraint`, `VALIDATE` of the `NOT NULL` constraint `WrongObjectKind` (42809). A name taken by a type, a table or a composite type is `DuplicateType`; a base type that no statement declares is `UndeclaredType`; a missing domain in `ALTER` or `DROP` is `UndeclaredType` (`IF EXISTS` skips it), another kind of object is `WrongObjectKind`; `COLLATE` on a base type with no collation is `InvalidDataType`, a pseudo-type base too. `DROP DOMAIN` with a column, domain, composite attribute, function or view that uses it is `DependentObject` (`CASCADE` goes through `dropTypes`, which refuses what it cannot drop). `RENAME TO` and `SET SCHEMA` follow every user, as `ALTER TYPE` does (`relocateType`, `carry`).

**Fit checks and cost preview** (PGE-09-2, `model/data-flow.ts` `valueDomains`, `domainFit` in `model/data-flow-values.ts`, `domainScans` in `model/data-flow-costs.ts`). A column of a domain type holds its base type's value domain (`enumSchema` now carries the domains; `assignedValue` types a literal through them). On targets only, the domain chain (a domain over a domain adds up; arrays of a domain are skipped) makes the target not nullable under a `NOT NULL`, and sets `ColumnDomain.checks`: each `CHECK`, valid or `NOT VALID` (PostgreSQL checks new rows against both), lowered by `loweredCondition` over the column `writtenValue`. Lowering is exact only for base types `smallint`, `integer`, `bigint`, `numeric`, `text` and `character varying`; any other base type (`character` pads, floats have `NaN`, extension types) and any form `loweredCondition` does not read is an `OpaqueCondition`, hence `MayNotFit`. A domain with a collation lowers under it (only the deterministic ones compare). Reads keep `null: maybe` and ignore the constraints: existing rows may break a `NOT VALID` check. Table `CHECK` constraints are untouched. Costs: `ADD CHECK`, `ADD NOT NULL`/`SET NOT NULL` and `VALIDATE CONSTRAINT` of a `NOT VALID` check take SHARE and scan (`check`, `not null`) every table with a column of the domain, an array, a domain over it, a composite attribute or a range subtype of it (`get_rels_with_domain`, PostgreSQL 18.7 `domaincmds.c`); `NOT VALID`, a `NOT NULL` already set and a valid constraint scan nothing. Native: `tests/native/fit-differential.ts` family `domain checks`; unit: `tests/data-flow-domains.test.ts`, `tests/data-flow-costs.test.ts`. The SHARE lock mode is from the source; the `pg_locks` check is left to the runner's validation.

**Open limits.** A `DEFAULT` that PostgreSQL refuses for its type (`DEFAULT 'x'` on an integer, 22P02) is not typed; a `nextval` call in a domain default is `UnsupportedSequenceFunction`; `DROP TYPE` and `ALTER TYPE` name a domain as a wrong kind or a missing type; a column `COLLATE` over a domain is not checked.

**Write-back.** `fromDatabaseSchema` writes each domain with every constraint named (`CONSTRAINT d_check CHECK …`), up to its first `NOT VALID` check, then `ALTER DOMAIN … ADD CONSTRAINT … NOT VALID` for the rest and `OWNER TO`. Types and domains are written in dependency order (`dependencyOrder`): a domain follows the types it uses and precedes the composite types that use it; a domain that reads a base type follows the base type. `sameModel` compares domains by key; the snapshot of `tests/native/catalog.ts` has a `domains` query (base type, collation, default, `NOT NULL`, each constraint with its validity).

**Diff and generate** (PGE-09-3, `migration/domain-changes.ts`, ADR 0057 Decision 7.4). `domainOperations` turns the `CreateDomain`, `DropDomain`, `AlterDomain` and `RenameDomain` procedures into operations (`CreateDomain`, `AlterDomain`, `DropDomain`). Creation: each domain is written as `domainStatements` writes it (every constraint named, the `NOT VALID` ones and the owner by `ALTER DOMAIN`) and placed among the created types by `dependencyOrder`, so it follows the types it reads and precedes the composite types and domains that read it (phase 2d); without a created domain the order of the types is unchanged. Drops: after the tables (phase 9c), in the reverse order of the same dependency order. A rename and a move (`RENAME TO`, `SET SCHEMA`) run before the creations, and `enumRenames` carries them into every reference. A kept domain changes in place, in this order: `DROP CONSTRAINT` (a removed check, one whose expression changed, one that goes back to `NOT VALID`), `DROP NOT NULL`, `SET`/`DROP DEFAULT`, `ADD CONSTRAINT … NOT NULL` (always named) or `RENAME CONSTRAINT`, `ADD CONSTRAINT … CHECK` (`NOT VALID` when the model says so), `VALIDATE CONSTRAINT` for a `NOT VALID` check that is now valid, then `OWNER TO` (`CURRENT_USER` when the owner is no longer recorded). Checks are paired by name; a rename of a constraint is a drop and an add, but for the `NOT NULL`. Refused with `UnsupportedTypeChange`, naming the domain and the property: the base type, the comment (replayed since PGO-12-5, written by `generate` in PGO-12-6), and the collation when a column, domain, type, view or function of the original model uses the domain; an unused domain with a new collation is dropped and created. No decision produces a domain rename yet (`ObjectRenames.domains` is empty), so `RENAME TO` and `SET SCHEMA` are tested with a hand-built `RenameDomain`. Tests: `tests/domain-changes.test.ts`; native, up and down, in `fixtures/migrations-driver-pending/domains-create`, `domains-drop`, `domains-defaults`, `domains-checks`, `domains-collation`; refusals in `fixtures/migrations/unsupported/unsupported-domain-*`. Not guarded: a `SET NOT NULL` or `ADD CHECK` that existing rows break fails in PostgreSQL; the cost preview reports its scan (PGE-09-2).

**Codegen.** `resolveColumnType` types a domain column through `throughDomains`, so the semantic schema and every generator (Kysely, Effect, Zod) give the base type's column; `CHECK` and `NOT NULL` of the domain are not translated (a later roadmap). A domain column used to resolve opaque, because the canonical data type read it as an enum; `canonicalDataType` now keeps the kind of a type of the schema. Tests: `apps/demo/tests/codegen-domain.test.ts`, `tests/semantic-column-type.test.ts`.

**Language service.** A domain is in the outline (kind `type`, detail `domain`) and declares a type name; the script diagnostics count it among the names a document declares.

**Tests.** `tests/domains.test.ts` (syntax, model, names, refusals, write-back), `tests/native/domains.ts` (refusals with PostgreSQL's messages, derived names, a catalog round trip of every form, the column default over the domain default). The coverage report shows `Domains` covered, and modelled except the four `OWNER TO` probes the role setup blocks.

**Function calls in domain expressions.** A domain's `CHECK` and `DEFAULT` may call functions. The replay, the dependents and the generate ordering follow ADR 0057 Decision 7.6; PGE-09-6 implements generate ordering (below). Replay: `DomainScope.calls` passes each CHECK (`CREATE DOMAIN`, `ADD CONSTRAINT`) and DEFAULT (`CREATE DOMAIN`, `SET DEFAULT`) through the table `calls` closure, which reports `UndeclaredFunction` and `AmbiguousFunctionCall` with the places `the default of domain <schema>.<name>` and `check constraint <name> of domain <schema>.<name>`; the definition stores the resolved expression. `qualifyBuiltinCalls` covers `model.domains` when `public` declares a function. Dependents: `functionDependents` lists the kinds `domain constraint` (with `constraint`) and `domain default`, and `DROP FUNCTION` of a called function is `DependentObject` (`check constraint <name> of domain <label>`, `the default of domain <label>`); `lower.ts` orders them as below.

Generate placement (`placeDomains`, `deferCalls` in `migration/domain-changes.ts`; placed in `lower.ts`). `deferCalls` takes the `CHECK` and `DEFAULT` that call a function the migration writes (added, recreated, or replaced in place with changing results) out of `CREATE DOMAIN` and `ALTER DOMAIN`: they become `ADD CONSTRAINT` (name and `NOT VALID` kept) and `SET DEFAULT`, written right after the `CREATE FUNCTION` of the last function they call, in the list of that function (`early`, `operations`, or after `lateCreates`; the latest list wins). A check that follows a deferred one of the same domain waits too, so constraints keep their order. A part of the before model that stays and calls a function phase 7c or 9b drops, or one replaced in place with changing results, is released in phase 6a (`DROP CONSTRAINT`, `DROP DEFAULT`), added again after the function and listed in `FunctionDependentsRebuilt` (`check constraint <name> of domain <label>`, `the default of domain <label>`). Parts that the migration changes or removes are dropped in phase 2d as before; a dropped domain releases its parts that call a dropped function in 6a and is dropped in 9c. `fromDatabaseSchema` writes a schema the same way (deferred parts after the functions, after the late functions when they call one). Fixtures: `migrations-driver-pending/domains-functions*`.

**Breaking changes:** `Statement` gains `CreateDomain`, `AlterDomain{AddConstraint,DropConstraint,DropDefault,DropNotNull,Owner,Rename,RenameConstraint,SetDefault,SetNotNull,SetSchema,ValidateConstraint}` and `DropDomain`, and `PostgresqlStatementMembers` gains `DOMAIN`, `ALTER_DOMAIN` and `DROP_DOMAIN`; `DataType` and `UserTypeName.kind` gain `domain`; `resolveColumnType` takes the domains as a third argument; `DatabaseSchema.domains` is filled; `EnumScope` gains `domains` and `TypeStructure` gains `domains`; `DomainScope` gains `calls`, `FunctionDependentKind` gains `domain constraint` and `domain default`, and `Structure` gains an optional `domains`.

## CREATE SCHEMA (ADR 0061 Decision 6.1, PGO-03-2)

`CREATE SCHEMA [IF NOT EXISTS] [name] [AUTHORIZATION role_spec] [element …]` keeps its elements (`CREATE TABLE`, `VIEW`, `INDEX`, `SEQUENCE`, `TRIGGER`, and `GRANT`, a `GrantPrivileges` from `codecs/grant.ts`) in written order. `IF NOT EXISTS` with elements is a parse error: PostgreSQL 18.7 answers 0A000 `CREATE SCHEMA IF NOT EXISTS cannot include schema elements`, not 42601.

Replay expands a statement with elements before the walk (`expandSchemaElements` in `database.ts`, `schemaPlan` in `model/schema-elements.ts`): the schema without elements, then the elements by kind (sequences, tables, views, indexes, triggers), each with its schema written. A name that an element creates and another writes bare is qualified by the new schema, as `search_path` puts it first (`FROM`, `REFERENCES`, `INHERITS`, `LIKE`, `OWNED BY`, and a literal argument of `nextval`, `currval`, `setval`). Expanded statements keep the location of the `CREATE SCHEMA` (`expandStatements` in `documents.ts`). An element naming another schema (`public` included) is refused as a whole with `IncompatibleChange` and PostgreSQL's 42P15 message, on the element. `GRANT` elements run last, as written ([PGP-05-6](#expansions-owners-and-roles-pgp-05-6)). An unnamed `AUTHORIZATION CURRENT_USER | CURRENT_ROLE | SESSION_USER` is `NotModelledYet`, and applies nothing. The owner is `postgresql:owner` in the namespace `options` (`ownerOption`), a role word leaves it absent; `CREATE SCHEMA IF NOT EXISTS` over a schema with other options reports `IgnoredIfNotExists`.

Tests: `tests/create-schema.test.ts`; `tests/native/create-schema.ts` (creation order, 42P15, 0A000).

**Breaking changes:** `CreateSchema.name` is optional, and it gains `authorization` and `elements`; `SchemaElement` and `Grant` are new; `createSchemaRule` takes the element codecs, not the names; `namespaceModel` takes an optional owner; `AUTHORIZATION` and schema elements no longer fail to parse.

## DROP SCHEMA (ADR 0061 Decisions 2.6 and 6.2, PGO-03-3)

`DROP SCHEMA [IF EXISTS] name [, …] [CASCADE | RESTRICT]` reads as `schemas`, `ifExists?` and `cascade?` (`RESTRICT` is read, not kept). `dropNamespaces` (`model/namespace-changes.ts`) checks the list together: a missing name is `UndeclaredNamespace` unless `IF EXISTS` skips it; without `CASCADE`, or with an external resident, the first resident is `DependentObject`. `CASCADE` runs the helper of each kind's own `DROP … CASCADE`, in this order, and restores the structure if one refuses (`saved`): `dropTables` (views, foreign keys, owned sequences, descendants), views, sequences (`releaseSequence`), `dropFunctions` with `cascade`, `dropTypes` (enums, composites, domains: dependent columns, typed tables, functions), collations, `dropExtension`. `dropFunctions(…, cascade)` drops the callers outside the dropped functions: views, triggers, column defaults, check constraints, generated columns (with their dependents) and indexes. A domain constraint or default that calls a dropped function, and a collation that a remaining column uses, still refuse with `DependentObject`: `CASCADE` does not drop them in this model.

`public` is an ordinary schema here: dropping it leaves `namespaces` without it, `CREATE SCHEMA public` adds `namespaceModel("public")` back, and an unqualified `CREATE` of any kind (table, view, sequence, function, type, domain, collation, `CREATE TABLE AS`, extension) while it is absent is `UndeclaredNamespace` with PostgreSQL's 3F000 message, `no schema has been selected to create in` (`missingSchema` in `database.ts`). Data flow: `schemaDropTables` replays the drop on a copy and gives one `TableDropped` per table that goes, those of dependents included.

Tests: `tests/drop-schema.test.ts`; `tests/native/drop-cascade.ts` (one case per dependent kind, `DROP SCHEMA public` with and without `CASCADE`, 3F000 per kind).

**Breaking changes:** `DropSchema.name` becomes `schemas`, and it gains `ifExists` and `cascade`; `dropNamespace` is `dropNamespaces`; `dropFunctions` with `cascade` drops callers; the `IncompatibleChange` for `DROP SCHEMA public` is gone.

**Changed messages:** an unqualified `CREATE` while `public` is dropped says `no schema has been selected to create in`.

## ALTER SCHEMA (ADR 0061 Decision 6.2, PGO-03-4)

`ALTER SCHEMA name RENAME TO new_name` reads as `AlterSchemaRename` (`name`, `target`) and `ALTER SCHEMA name OWNER TO role_spec` as `AlterSchemaOwner` (`name`, `role`), in `codecs/alter-schema.ts`. `OWNER TO` sets `postgresql:owner` in the namespace's `options` (`ownedNamespace`); a role word removes it, as for `AUTHORIZATION` (Decision 2.3).

`renameNamespace` (`model/namespace-changes.ts`) checks in `RenameSchema`'s order (`schemacmds.c`, REL_18_7): a missing schema is `UndeclaredNamespace` (`schema "x" does not exist`), a taken name `DuplicateNamespace` (42P06, `schema "x" already exists`); `database.ts` then reports a `pg_` name with CREATE SCHEMA's `ReservedNamespaceName` (PostgreSQL: 42939 `unacceptable schema name`) and a long one with `NameTooLong`. The move runs the existing helpers first: `moveTable` per table (foreign keys, views, indexes, attached indexes, triggers, owned sequences, inheritance and partition parents, comments), `relocateSequence` per other sequence (`nextval` defaults, views), `relocateType` per enum, composite, range and domain (columns, signatures, typed tables). What has no move of its own (views, functions and every call to them, trigger functions, collations, extensions and their types and functions) is requalified: every `schema`, `collationSchema` and `postgresql:collationSchema` equal to the old name takes the new one, the maps are rekeyed by identity and `functionKey`, and comment slots follow (`qualifiedKeyMover`). The keys are the whole qualification: a schema rename keeps every name, as PostgreSQL holds references by OID. Renaming `public` qualifies its unqualified collation uses (`qualifyPublicCollations`, the forms `collationUsers` reads); the new entry has no `postgresql:predefined` and `public` is absent. `database.ts` rekeys `origin`, `anyEncoding` and the removed type keys. Data flow: one `TableRenamed` per table of the schema, as `ALTER TABLE … SET SCHEMA` gives; no cost item, as PostgreSQL only updates `pg_namespace`.

Not done here: the driver allowlist and its refusal of `ALTER SCHEMA public RENAME TO` (Decision 6.2 (c)), and `generate` writing `ALTER SCHEMA … RENAME`.

Tests: `tests/alter-schema.test.ts`; `tests/native/alter-schema.ts` (catalog after a rename of a schema holding each kind, read from `public` too; 42P06, 3F000 and 42939 messages; `public` renamed; `OWNER TO` a role and `CURRENT_USER`).

**Breaking changes:** `ALTER SCHEMA … RENAME TO` and `OWNER TO` parse (they failed before); `AlterSchema`, `AlterSchemaRename`, `AlterSchemaOwner` and the `alterSchema` codec are new; `relocateSequence`, `namespaceIdentity` are exported.

## Sequences (ADR 0061 Decision 6.3, PGO-03-5)

`CREATE SEQUENCE` gains `persistence?: "TEMPORARY" | "UNLOGGED"` (`TEMP`, `LOCAL TEMP` and `GLOBAL TEMP` are `TEMPORARY`; PostgreSQL's `OptTemp` allows one word). `ALTER SEQUENCE` is `AlterSequenceOptions` (`ifExists`, `options`), in any order as `SeqOptList` reads them: `As`, the identity options, `OwnedBy` and `Restart` (`value?`), each group once; `AlterSequenceOwner` (`role`, a folded name or a role word), and `ifExists` on `AlterSequenceRename`, `AlterSequenceSetPersistence` and `AlterSequenceSetSchema`. The former `AlterSequence` node (`OWNED BY` alone) is the one-option `AlterSequenceOptions`; `AlterSequence` is the union. `DropSequence` has `ifExists?` and `cascade?`, as `DropType` has, and `RESTRICT` is not kept.

Replay: `UNLOGGED` sets the `unlogged` key of the definition that `SET UNLOGGED` sets. A temporary sequence is in `TemporarySequences` (`model/temporary-tables.ts`), outside the structure and in the name space of the temporary tables: `pg_temp` is searched first by `DROP SEQUENCE`, it goes with the temporary table that owns it (`OWNED BY` accepts a temporary table only: `SequenceOwnerSchema` for a permanent one), it is carried in the replay checkpoint, and `ALTER SEQUENCE` on it is `UnsupportedTemporaryTable`. A `nextval` default that names it is not resolved (`UndeclaredSequence`). The options apply together in `alteredSequenceModel`; `RESTART WITH n` changes nothing but is checked against the new bounds (`RESTART value (n) cannot be less than MINVALUE (m)`, 22023, `InvalidSequenceOptions`). `OWNER TO` sets or, for a role word, removes `postgresql:owner` in the definition, which options keep; it is `IncompatibleChange` for a sequence a column owns (`cannot change owner of sequence`, 0A000, `ATExecChangeOwner`). `IF EXISTS` on a missing sequence is skipped. `dropSequences(state, names, ifExists, cascade)` is all or none; `IF EXISTS` skips a name no relation, no identity sequence has; `CASCADE` runs `releaseSequence` (defaults using it, views reading it, recursively). `generate` does not write `postgresql:owner` of a sequence yet (`sequenceSyntax` refuses the key; the `diff` and `generate` item of PGO-03).

Tests: `tests/alter-sequence.test.ts`, `tests/sequences.test.ts`, `tests/sequence-function-changes.test.ts`, `tests/fixtures/schema/valid/sequence-forms.sql`; native: `tests/native/sequences.ts` (persistence, `pg_temp`, restart bounds, owner, IF EXISTS) and `tests/native/drop-cascade.ts` (`DROP SEQUENCE … CASCADE`).

**Breaking changes:** `AlterSequence` (`OWNED BY` alone) is `AlterSequenceOptions` with an `OwnedBy` option; `AlterSequenceOptions` gains `ifExists` and the options `Restart` and `OwnedBy`; `AlterSequenceOwner` and `SequenceRestart` are new; `AlterSequenceRename` gains `ifExists`; `DropSequence` encodes without `RESTRICT` and gains `ifExists`, `cascade`; `CreateSequence` gains `persistence`; `alterSequenceSyntax` returns `{ owner, statement }`; `dropSequences` takes `ifExists` and `cascade`.

**Changed messages:** `ALTER SEQUENCE … RESTART`, `OWNER TO`, `IF EXISTS` and several actions are no longer "not supported yet"; `CREATE TEMP | UNLOGGED SEQUENCE` and `DROP SEQUENCE` without `RESTRICT` parse.

**Generate (PGO-03-6).** A new schema writes `CREATE SCHEMA` then `ALTER SCHEMA … OWNER TO role` (phase 2); a changed `postgresql:owner` writes `OWNER TO role`, or `OWNER TO CURRENT_USER` when the model drops it (`AlterNamespace` lowers only an owner change; other option changes stay `UnsupportedNamespaceChange`). `fromDatabaseSchema` writes the owner of `public` as `ALTER SCHEMA public OWNER TO`. A new sequence writes `CREATE SEQUENCE`, `SET UNLOGGED` (PGT-04, unchanged: not `UNLOGGED` in `CREATE SEQUENCE`, to keep generated migrations byte-identical) and `ALTER SEQUENCE … OWNER TO`; a kept sequence writes `SET LOGGED | UNLOGGED` and `OWNER TO` in phase 9e, and the model's `postgresql:owner` key of the definition is the role (`sequenceRole`, `sequenceRoleSyntax`; `sequenceSyntax` accepts the key with persistence). New operations `OwnSchema`, `RenameSchema` and the sequence action `OwnerTo`. `canonicalDatabaseSchema` drops both owners, as for types: the driver reads no ownership, and the verification compares canonical models with the catalog. The native snapshot reports `owner` for schemas and `role` and `persistence` for sequences.

`ALTER SCHEMA old RENAME TO new` follows ADR 0061 Decision 6.2 in `migration/schema-renames.ts` (`schemaRename`): when the three conditions hold, `lowerMigration` lowers the migration as if the schema had been renamed first. The rename is the first operation, the before model and the procedures read `new` for `old` (every `schema` key), the `CreateNamespace`/`DropNamespace` pair, the `Drop*`/`Create*` of equal objects and the procedures whose two sides are then equal are removed, `RenameTable` becomes `AlterTable`, and a differing owner or comment of the schema is written as usual (`OWNER TO`, `COMMENT ON SCHEMA`). A schema that holds no object is not paired. Otherwise the lowering is unchanged. A sequence paired across schemas by core always has its owner table in the pair, whose `SET SCHEMA` carries it (`ALTER SEQUENCE … SET SCHEMA` would fail: it is already there), so no sequence `SET SCHEMA` is written; a standalone sequence is not paired and is dropped and created. `PredefinedNamespace` reads `Namespace public holds the migration history table and cannot be dropped; keep public in the schema`. Tests: `tests/migration.test.ts`; fixtures `schema-rename-kept`, `sequence-moved-schema` in `tests/fixtures/migrations`, and `schema-rename` (the driver allowlist does not accept `ALTER SCHEMA` yet, PGO-03-7), `schema-owner-{create,add,change}`, `sequence-owner-{create,add,change}` in `tests/fixtures/migrations-driver-pending` (owners are not fingerprinted by the driver). Not done: the driver refusal of `DROP SCHEMA public` (PGO-03-7).

## Views (ADR 0061 Decisions 3 and 4, PGO-04-1)

`CREATE [OR REPLACE] [TEMP | TEMPORARY] [RECURSIVE] VIEW … [WITH (…)] AS query [WITH [CASCADED | LOCAL] CHECK OPTION]` parses to `CreateView` (`orReplace`, `temporary`, `recursive`, `options`, `checkOption`, each as written; `GLOBAL` and `LOCAL` before `TEMP` are read and not kept). `CREATE RECURSIVE VIEW` needs a column list. Replay is `createView` in `database.ts`; the key and refusal helpers are in `model/views.ts`, the option checks in `model/storage-parameters.ts` (`viewParameters`), the check-option test in `model/view-writes.ts` (`checkOptionRefusal`).

| Key (view `options`)         | Value                   | From                                                               |
| ---------------------------- | ----------------------- | ------------------------------------------------------------------ |
| `postgresql:checkOption`     | `"local"`, `"cascaded"` | `WITH (check_option = …)`, `WITH [CASCADED \| LOCAL] CHECK OPTION` |
| `postgresql:securityBarrier` | `true`, absent when off | `WITH (security_barrier [= bool])`                                 |
| `postgresql:securityInvoker` | `true`, absent when off | `WITH (security_invoker [= bool])`                                 |

- Options are checked as `transformRelOptions` and `view_reloptions` do, in written order: unknown name and bad value are `IncompatibleChange` with 22023's message, a repeat too (`WITH (check_option = …)` and a trailing check option repeat `check_option`). `toast.` items are dropped unchecked, as PostgreSQL 18.7 does. Booleans use `parse_bool`.
- `WITH CHECK OPTION` on a query that is not automatically updatable, or has no updatable column, is `IncompatibleChange` with 0A000's message and its hint in parentheses. Only the query itself is tested, not the views under it.
- `OR REPLACE` keeps the old columns in order, with names and types, and may append columns (`IncompatibleChange`, 42P16); over a table, sequence or materialized view it is `WrongObjectKind` (42809). Options are replaced (the owner and comments stay). Column defaults and comments of the view stay, as in PostgreSQL. Collations are not compared.
- A temporary view, or a view that reads a temporary relation, is kept with the temporary tables (`Temporaries`, `view: true`); in a named non-temporary schema it is refused (42P16), as a materialized view that reads one (0A000). A write through a temporary view is `NotModelledYet`.
- A recursive view is stored as `WITH RECURSIVE v (cols) AS (q) SELECT cols FROM v`.
- `fromDatabaseSchema` writes `security_barrier` and `security_invoker` as `WITH (…)` and the check option as `WITH [LOCAL | CASCADED] CHECK OPTION` after the query. Lowering a change of options is in [Diff and generate for views](#diff-and-generate-for-views-pgo-04-4).
- Tests: `create-view.test.ts` (codec), `create-view-forms.test.ts` (replay), `native/view-forms.ts` (messages and stored options on PostgreSQL 18.7), fixture `valid/view-forms.sql`.

### Diff and generate for views (PGO-04-4)

A view that both models hold and that differs (columns, query or options, as core compares them) is classified by `viewInPlace` (`migration/view-changes.ts`); `lower.ts` phase 3 keeps it out of the dropped views when PostgreSQL changes it in place:

| Change                                                                                                                                      | Written                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Options only                                                                                                                                | `ALTER VIEW … SET (…)` for the options set or changed, `RESET (…)` for the removed ones (the check option included) |
| Query within the column rules of Decision 3.2 (same leading names and types, columns only appended; both queries typed, `queryResultTypes`) | `CREATE OR REPLACE VIEW` with the whole new definition and options, readers untouched                               |
| Column default                                                                                                                              | `ALTER VIEW … ALTER … SET DEFAULT`, `DROP DEFAULT`                                                                  |
| Owner                                                                                                                                       | `ALTER VIEW … OWNER TO role`, `CURRENT_USER` when removed                                                           |
| Anything else: a materialized view whose query or columns change, a column that cannot be typed, a changed name or type, a dropped column   | drop and create, with the readers, as before                                                                        |

The in-place statements come in the view phase (dependencies first), after tables and indexes are final. A view that something else drops (a table or column it reads, a recreated function) is recreated whole: `CREATE VIEW … WITH (…) … CHECK OPTION`, then `OWNER TO` and the defaults (`AlterView` operations, `migration/plan.ts`), then its comments. A new view is written the same way. The canonical form of a view keeps its options and the presence of each column default, not its owner. `CREATE OR REPLACE` does not compare column collations, as replay does not.

A column the typer cannot type (`untyped`) among the kept leading columns of either query means drop and create, because the replace rule cannot be checked on it.

Tests: `tests/migration.test.ts` ("views: …", "canonical: a view …"; the untyped-column case edits a replayed model with one cast rewritten to `regclass`, because replay refuses untyped view columns; it checks `viewInPlace` and that lowering fails with an `EncodeError`, since the reparse of the emitted view in `fromDatabaseSchema` refuses the column, so the guard in `viewInPlace` is a second guard behind that refusal); fixtures `view-options-add`, `view-options-change`, `view-options-remove`, `view-column-defaults`, `view-replace-append`, `view-recreate-dependents`, applied up and down natively (the catalog snapshot compares `reloptions`). **Changed output.** `replace-view/expected.sql`: a view that appends a column is `CREATE OR REPLACE VIEW`, not dropped and created with its readers.

### ALTER VIEW and DROP VIEW (PGO-04-2)

`ALTER VIEW [IF EXISTS] name action` parses to `AlterView` (`codecs/alter-view.ts`), one action per statement; a list of actions is a committed error. The actions reuse the shapes and tags of `ALTER TABLE`: `SetDefault`, `DropDefault`, `RenameColumn`, `RenameTable`, `SetSchema`, `OwnerTo`, `SetParameters`, `ResetParameters`. `DROP [MATERIALIZED] VIEW [IF EXISTS] name [, …] [CASCADE | RESTRICT]` parses to `DropView` with `views`, `ifExists`, `cascade`, as `DropType`; materialized lists share the rule and `dropViews`.

Replay is `alterView` in `database.ts`; the changes are `renameView`, `moveView`, `renameViewColumn` and `dropViews` in `model/alterations.ts`, the option change `alteredViewOptions` in `model/views.ts`.

| Key (view `options`)        | Value                                                                     | From                                        |
| --------------------------- | ------------------------------------------------------------------------- | ------------------------------------------- |
| `postgresql:columnDefaults` | object: output column name to a `Default` constraint, as a table column's | `ALTER VIEW … ALTER [COLUMN] c SET DEFAULT` |
| `postgresql:owner`          | role name; absent for `CURRENT_USER` and the like                         | `ALTER VIEW … OWNER TO`                     |

- A default is typed and resolved as a table column default (`calls`, `resolveDefault`); a column the view does not output is `UndeclaredColumn` (42703). `DROP DEFAULT` of a column without one is no error. The key is absent when no column has a default, `CREATE OR REPLACE VIEW` keeps it.
- `RENAME COLUMN` writes the full output column list to `columns` (the query itself is unchanged), re-keys defaults, column comments and trigger columns, and rewrites the uses in views, function bodies and trigger conditions that read the view. `RENAME TO` and `SET SCHEMA` move the view with its triggers and comments; readers keep reading it. A taken name is `RelationNameCollision` (42P07), with PostgreSQL's message; a move to the schema the view is in has no effect.
- `SET (…)` replaces by name and checks the whole list as `CREATE VIEW` does; `RESET (…)` removes by name. A `check_option` on a view that is not automatically updatable is `IncompatibleChange` (0A000). `RESET` with a value is a syntax error in PostgreSQL (42601); replay reports `IncompatibleChange` with its message, as for tables.
- `ALTER VIEW` of a table or materialized view and `DROP VIEW` of a table are `WrongObjectKind` (42809); `IF EXISTS` skips a missing name only. `ALTER VIEW` of a temporary view is `UnsupportedTemporaryTable` for now.
- Temporary views live in the `pg_temp` entries (`temporaries`, `view: true`). `DROP VIEW` drops them (also with `IF EXISTS`); `DROP TABLE` and `DROP MATERIALIZED VIEW` refuse them, and `DROP VIEW` refuses a temporary table, all `WrongObjectKind` (42809, `"tv" is not a table` / `a materialized view` / `a view`), the statement dropping nothing.
- `DROP VIEW` lists are all or none; a view read by one outside the list (or by a function body) is `DependentObject` unless `CASCADE`, which drops the readers recursively with their triggers and comments (`removeViews`).
- `fromDatabaseSchema` writes `postgresql:owner` as `ALTER VIEW … OWNER TO` and `postgresql:columnDefaults` as one `ALTER VIEW … ALTER COLUMN … SET DEFAULT` per column in name order, after the `CREATE VIEW` and before its comments (`viewDefaultStatements`).
- Tests: `alter-view.test.ts` (replay), `conformance.test.ts` (codec fixtures), `native/view-alter-forms.ts` (messages, SQLSTATEs, catalog after each form, `CASCADE`, all or none on PostgreSQL 18.7). The `ALTER VIEW … OWNER TO` probes of the coverage catalog stay unmodelled until the roles setup exists.

**Breaking changes.** The `CREATE VIEW` modifier, `WITH (…)` and check-option rejections are gone, and the `rejected/out-of-scope/view-*` fixtures for them became `valid/view-forms.sql`; `viewModel` takes the options as a third argument and `viewSyntax` accepts the three option keys. `DropView` has `views` (a list), `ifExists` and `cascade` instead of `name` and `schema`; `ALTER VIEW` is parsed, where it was an unsupported statement.

### Diff and generate for materialized views (PGO-05-5)

`viewInPlace` keeps a materialized view that both models hold when its `query` and `columns` are equal and only the keys of ADR 0061 Decision 5 differ (`postgresql:` properties, column properties, extensions, owner, `postgresql:indexes`). `lower.ts` places the work in the phases of the tables:

| Change                                                     | Written                                                                                                                                                                                                               | Phase                                              |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Access method, `WITH (…)`, tablespace, owner, extensions   | `ALTER MATERIALIZED VIEW … SET ACCESS METHOD`, `SET (…)`, `RESET (…)`, `SET TABLESPACE`, `OWNER TO` (`CURRENT_USER` when removed), `[NO] DEPENDS ON EXTENSION`; `propertyChanges` of tables, one statement per action | with the table storage changes                     |
| Column storage, compression, statistics, options           | `ALTER MATERIALIZED VIEW … ALTER COLUMN …` (`columnPropertyChanges`; a removed one is written as its default)                                                                                                         | with the table storage changes                     |
| Clustering index                                           | `CLUSTER ON i` after the creation of `i`; `SET WITHOUT CLUSTER` before `i` is dropped                                                                                                                                 | as for tables (`released`, `indexed`)              |
| Index removed, or changed beyond its properties            | `DROP INDEX`, then `CREATE INDEX` when changed                                                                                                                                                                        | `indexSteps`, as for tables (`CONCURRENTLY` rules) |
| Index parameters, tablespace, statistics, extensions       | `ALTER INDEX`                                                                                                                                                                                                         | after the view                                     |
| Index added                                                | `CREATE INDEX`, then its `ALTER INDEX` properties                                                                                                                                                                     | after the view, `indexSteps`                       |
| Comment of the view or of an index                         | `COMMENT ON MATERIALIZED VIEW                                                                                                                                                                                         | INDEX`                                             | phase 12c |
| Query or columns, or something the view reads is recreated | drop and create the view with its readers; then its indexes, `CLUSTER ON`, column properties, extensions and comments are written again from the after model (`materializedPropertyStatements`, `viewIndexes`)        | view phase, after the `CREATE`                     |

Index drops and creations of a view join those of the tables (`indexDrops`, `indexCreates`), so `indexSteps` decides which run after `COMMIT`; a created index is emitted after its view, with its `ALTER INDEX` statements, then the property statements that name it (`viewWork` in `lower.ts`). A `CLUSTER ON` that names an index built after `COMMIT` is `UnsatisfiableOrder`, as for tables; so is an `ALTER INDEX` of one. `AlterMaterializedView` is a new `MigrationOperation`. A view changed in place is not recomputed, so it has no `MaterializedViewComputed` warning. The interim refusal (`UnsupportedViewOption`) of PGO-05-2 and PGO-05-3 is removed. Down migrations use the same rules on the reversed models.

Tests: `tests/migration.test.ts` ("the indexes and properties of a materialized view change in place", "a materialized view that is created again gets …"); fixtures (in `migrations-driver-pending`) `matview-properties-create`, `-change`, `-remove`, `matview-indexes-add`, `-drop`, `-change` and `matview-recreate-indexes`, applied up and down natively; the native catalog snapshot (`tests/native/catalog.ts`) gains `materializedViews` (owner, clustered index, access method, parameters, tablespace, extensions). PGO-05-6 moved the fixtures to `tests/fixtures/migrations` except `matview-indexes-change` (it sets index storage parameters, which the driver does not read for any index), which stays in `migrations-driver-pending`.

## Materialized views: indexes (ADR 0061 Decision 5.2, PGO-05-2)

**Key.** The indexes of a materialized view are the list `options["postgresql:indexes"]` of the view (`viewIndexesOption`, `model/views.ts`), each in core's `DatabaseIndex` shape with the option keys of a table index, in creation order; absent when there is none. No change to `@uncutsql/core`. A plain view takes none: `viewSyntax` refuses the key on it, and on a value that is not a non-empty list of indexes.

**Replay.** `createIndex` in `database.ts` takes a materialized view as the owner of an index as it takes a table, with the same forms, checks and messages. The terms resolve against the output columns of the view, typed as `CREATE TABLE … AS` types them (`viewOutput`); a view whose columns are not known, or an index that reads a column the helper leaves untyped, is `NotModelledYet`. PostgreSQL 18.7 refuses no form on a materialized view that it accepts on a table (checked natively, `WITH NO DATA` included).

- The indexes live in the structure's `indexes` and `tableIndexes` maps under the view's key, as a table's do, and `declaredSchema` folds them into the view's options; `applyComments` puts the comment of `COMMENT ON INDEX` in the index. So the name space (`relationNameTaken`, `taken`), `ALTER INDEX` (`RENAME TO`, `SET TABLESPACE`, `SET (…)`, `RESET (…)`, `ALTER [COLUMN] n SET STATISTICS`, `[NO] DEPENDS ON EXTENSION`, `IF EXISTS`, `ALL IN TABLESPACE`), `DROP INDEX` and `DROP EXTENSION` reach them with no second path; `indexHolder` (`model/alterations.ts`) is the table or view that holds an index key. `ATTACH PARTITION` is `WrongObjectKind`, as for any non-partitioned index.
- `removeViews` (`DROP MATERIALIZED VIEW`, and `CASCADE` from a table, a schema or a column) drops the indexes with their comments. `CREATE TABLE … LIKE view INCLUDING INDEXES` copies them.
- An index name that is taken, in either direction, is `RelationNameCollision`; the message of the `CREATE` statements is replay's `Relation s.n is declared twice in its schema`, that of `ALTER INDEX … RENAME TO` is PostgreSQL's.
- Costs are those of `CREATE INDEX` on a table (`SHARE` lock, no rewrite); there is no row flow.
- The terms keep the shape the column-rename rewrite of a table index uses, for `ALTER MATERIALIZED VIEW … RENAME COLUMN` (PGO-05-3).

**Write-back and migrations.** `fromDatabaseSchema` writes each index after its `CREATE MATERIALIZED VIEW` with `indexSyntax`, then its comment and its `ALTER INDEX` properties (`model/view-indexes.ts`). `canonicalDatabaseSchema` keeps the key, each index reduced as a table's is. `generate` writes them (PGO-05-5, below); the driver does not introspect them before PGO-05-6.

**Tests.** `tests/materialized-view-indexes.test.ts` (replay, write-back, the key), and `tests/native/materialized-view-indexes.ts` (PostgreSQL 18.7: `pg_index`, `pg_class`, comments and the catalog written back for each form; SQLSTATEs and the `ALTER INDEX` messages of each refusal).

**Breaking changes.** `UnsupportedMaterializedViewIndex` is removed and an index on a materialized view is no longer refused; the view option key `postgresql:indexes` is new, and the diagnostic code `UnsupportedViewOption`, added for the interim refusal of `generate`, is gone again (PGO-05-5).

## Materialized views: properties and ALTER MATERIALIZED VIEW (ADR 0061 Decision 5.1, PGO-05-3)

**Codec.** `CREATE MATERIALIZED VIEW [IF NOT EXISTS] name [(cols)] [USING method] [WITH (…)] [TABLESPACE t] AS query [WITH [NO] DATA]` in PostgreSQL's order (`CreateView` gains `using` and `tablespace`; `options` is no longer plain-view only; `WITHOUT OIDS` is not read). `codecs/alter-materialized-view.ts` (statement key `ALTER_MATERIALIZED`, class structural) has three nodes: `AlterMaterializedView` (`actions`, a comma list in written order, with the tags and shapes of the `ALTER TABLE` actions: `SetStatistics`, `SetStorage`, `SetCompression`, `SetColumnOptions`, `ResetColumnOptions`, `ClusterOn`, `SetWithoutCluster`, `SetAccessMethod`, `SetTablespace`, `SetParameters`, `ResetParameters`, `OwnerTo`, `RenameColumn`, `RenameTable`, `SetSchema`; a rename and `SET SCHEMA` are alone in their statement, as PostgreSQL's grammar has it), `AlterMaterializedViewDependsOn` (alone, no `IF EXISTS`, as PostgreSQL's `AlterObjectDependsStmt`) and `AlterMaterializedViewMoveAll`. The actions PostgreSQL's grammar takes and refuses on a materialized view (`ADD COLUMN`, `SET NOT NULL`, `SET LOGGED`, `ENABLE ROW LEVEL SECURITY`, 42809 `ALTER action … cannot be performed on relation`) are not read, and `REPLICA IDENTITY`, which PostgreSQL 18.7 accepts, is not read yet either: both stay unsupported statements.

| Key of `options`              | Value                                                                      | Set by                                              | Absent at                  |
| ----------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------- | -------------------------- |
| `postgresql:accessMethod`     | method name                                                                | `USING`, `SET ACCESS METHOD`                        | `heap`                     |
| `postgresql:parameters`       | sorted `name=value` texts                                                  | `WITH`, `SET (…)`, `RESET (…)`                      | none                       |
| `postgresql:tablespace`       | name                                                                       | `TABLESPACE`, `SET TABLESPACE`, `ALL IN TABLESPACE` | `pg_default`               |
| `postgresql:clusterOn`        | index name                                                                 | `CLUSTER ON`, `SET WITHOUT CLUSTER`                 | not clustered              |
| `postgresql:owner`            | role                                                                       | `OWNER TO`                                          | running role (owner words) |
| `postgresql:dependsOn`        | sorted extension names                                                     | `[NO] DEPENDS ON EXTENSION`                         | none                       |
| `postgresql:columnProperties` | output column to `Storage`, `Compression`, `Statistics`, `Options` entries | column actions                                      | no column has one          |

**Replay** (`database.ts` `alterMaterializedView`, `model/materialized-views.ts`). The keys are built as a table's (`tableOptionsOf`, `alteredTableOptions`); storage parameters are the table's (PostgreSQL 18.7 refuses `security_barrier` and `check_option` on a materialized view, 22023). Column actions use the checks of `model/column-properties.ts` over the type of the view column (`viewOutput`); a missing column is `UndeclaredColumn`, an untyped one `NotModelledYet`. `CLUSTER ON` uses `clusterOn` over the view's indexes; a dropped or renamed index settles `postgresql:clusterOn` (`settledView`, `withRenamedViewIndex`). `RENAME COLUMN`, `RENAME TO` and `SET SCHEMA` go through `carryView`, which now also re-keys `postgresql:columnProperties`, rewrites the terms of the view's indexes, re-keys `tableIndexes` and moves the index names and their comments with the view; an index name taken in the target schema is `RelationNameCollision`. `ALL IN TABLESPACE` moves each materialized view with `movedByAll`; `DEPENDS ON EXTENSION` needs a declared extension (`UndeclaredExtension`), and `DROP EXTENSION` drops the views that depend on it unless a view or function reads them (`DependentObject`, 2BP01). A relation that is not a materialized view is `WrongObjectKind` (42809, `"x" is not a materialized view`), also under `IF EXISTS`; `IF NOT EXISTS` compares `declarationOf` the existing view (the keys a later `ALTER` sets are left out). The messages of the storage, compression, statistics, cluster and parameter refusals are PostgreSQL's.

**Costs** (`structureCosts`, checked with `pg_locks` on PostgreSQL 18.7): `SET ACCESS METHOD`, `SET TABLESPACE` (plus a rewrite when the value changes), `OWNER TO`, `SET STORAGE`, `SET COMPRESSION`, the renames, `SET SCHEMA` and `DEPENDS ON EXTENSION` take `ACCESS EXCLUSIVE`; `SET (…)` with `user_catalog_table` too; `SET (…)`, `RESET (…)`, `CLUSTER ON`, `SET STATISTICS` and the attribute options take `SHARE UPDATE EXCLUSIVE`, below what a cost reports.

**Write-back.** `fromDatabaseSchema` writes `USING`, `WITH` and `TABLESPACE` in the `CREATE`, then after the indexes one `ALTER MATERIALIZED VIEW` with `OWNER TO`, `CLUSTER ON` and the column `SET STATISTICS`, `SET (…)`, `SET STORAGE`, `SET COMPRESSION` actions, then one `DEPENDS ON EXTENSION` statement per extension (`materializedPropertyStatements`). `viewSyntax` takes the keys on materialized views only. `canonicalDatabaseSchema` keeps them and leaves the owner out. `generate` writes them (PGO-05-5).

**Coverage.** `Materialized views`: every probe parses; all are modelled but the six blocked by the roles setup (`OWNER TO` ×4, `ALL IN TABLESPACE` ×2).

**Tests.** `tests/materialized-view-properties.test.ts` (codec, replay, write-back, canonical form, the migration refusal) and `tests/native/materialized-view-properties.ts` (PostgreSQL 18.7: `pg_class.relam`, `reloptions` including the toast table's, `reltablespace`, `indisclustered`, `pg_attribute`, `pg_depend`, the catalog written back, SQLSTATEs and messages, locks). PostgreSQL 18.7 adds an internal `pg_attver` attribute option to the columns of a materialized view, which the driver must ignore (PGO-05-6).

**Breaking changes.** `CreateView` has `using` and `tablespace`, and `options` is allowed on a materialized view; the `USING`, `WITH` and `TABLESPACE` rejections of `CREATE MATERIALIZED VIEW` are gone; `ALTER MATERIALIZED VIEW` is parsed (`AlterMaterializedView`, `AlterMaterializedViewDependsOn`, `AlterMaterializedViewMoveAll`, type `AlterMaterializedViewStatement`); the option keys of the table above are new on a materialized view; `viewSyntax` accepts `postgresql:owner` on a materialized view.

## REFRESH MATERIALIZED VIEW and population (ADR 0061 Decisions 5.3 to 5.5, PGO-05-4)

**Codec.** `codecs/refresh-materialized-view.ts` (statement key `STATEMENT_REFRESH`): `RefreshMaterializedView` has `schema`, `name`, `concurrently` (true when written) and `withData` (`true` for `WITH DATA`, `false` for `WITH NO DATA`, absent when neither is written, as `CreateView`). `CONCURRENTLY … WITH NO DATA` is a parse error with PostgreSQL's 42601 text. The command tag is `REFRESH MATERIALIZED VIEW`, so a `BEGIN ATOMIC` body refuses it (0A000, checked natively).

**Class and names.** A data statement (ADR 0053 Decision 2 amended): `data()` in `database.ts` resolves it with `resolveDataStatement` (kind `query`, so `onDataStatement` is told a statement that writes no table, overwrites nothing and has no target). A missing view is `UndeclaredView`; a relation that is not a materialized view is `WrongObjectKind`, worded as PostgreSQL words it: a table is 0A000 `"t" is not a materialized view`, a view, index or sequence 42809 `"p" is not a table or materialized view`.

**Population** is replay state, not model: `Structure.unpopulated` holds the keys of the views known unpopulated, copied by `replayAfter` (`ReplayCopy.unpopulated`). `CREATE MATERIALIZED VIEW … WITH NO DATA` and `REFRESH … WITH NO DATA` add a view, `REFRESH` with data and a creation with data remove it, `removeViews` (drops, cascades) and `carryView` (renames, moves) keep the set in sync. `unpopulatedRead` (`model/population.ts`) finds the unpopulated view that a resolved query reads, directly or through plain views. A statement that runs a query reading one is `IncompatibleChange`, 55000 `materialized view "v" has not been populated. Use the REFRESH MATERIALIZED VIEW command.` (the hint follows the message): queries and data statements, `CREATE TABLE … AS` and `SELECT … INTO` with data, `CREATE MATERIALIZED VIEW` with data, `REFRESH` with data of another view. `CREATE VIEW`, and a creation `WITH NO DATA`, are not refused. A read that PostgreSQL's planner proves empty without a scan is refused all the same.

**CONCURRENTLY** (`concurrentlyRefusal`): an unpopulated view is 0A000 `CONCURRENTLY cannot be used when the materialized view is not populated`; a view with no unique index on plain columns without `WHERE` is 55000 `cannot refresh materialized view "public.v" concurrently` with PostgreSQL's hint. Both are `IncompatibleChange`; the first is checked first, as PostgreSQL does. Nothing is refused before running in the migration transaction: PostgreSQL 18.7 runs it in a transaction block.

**Flows** (`refreshFlows`, `model/data-flow.ts`). A `truncate` flow on the view, then, unless `WITH NO DATA`, an `insert` flow: rows `Opaque`, values `Opaque` over what the stored query reads, `reads` those columns (or "every table" when unresolved), `mayAbort: true` (a unique index may refuse the rows). The insert names no row source: core asks about rows copied from a source (`rowRisk`), and a materialized view holds no authored data. The calls of the query follow the volatile-call rule (`runCalls` in `model/data-resolution.ts`, which PGO-07-4 extends): a volatile declared function makes `sideWrites` and the told `writes` "every table". **Finalize** asks nothing, which `tests/refresh-materialized-view.test.ts` shows through `prepareStatementDecisions` and `checkDataFlows`; no change to core was needed.

**Costs.** `refreshLock`: `EXCLUSIVE` with `CONCURRENTLY`, `ACCESS EXCLUSIVE` otherwise, on the truncate flow (`pg_locks` checked natively).

**Coverage.** The three `REFRESH` forms of `LOCK and REFRESH MATERIALIZED VIEW` are covered and modelled.

**Tests.** `tests/refresh-materialized-view.test.ts` and `tests/native/refresh-materialized-view.ts` (PostgreSQL 18.7: `relispopulated` against the replay's population over the forms, the 55000 reads, the `CONCURRENTLY` and name refusals with their SQLSTATEs and messages, the locks).

**Breaking changes.** `REFRESH MATERIALIZED VIEW` is parsed (`RefreshMaterializedView`, in `Statement`) and is a data statement, no longer an operational one; a read of a materialized view that replay knows unpopulated, and `CREATE TABLE … AS` or `CREATE MATERIALIZED VIEW` over one, is refused; `DataStatement` has the new node.

## CREATE FUNCTION options (ADR 0061 Decision 7.3, PGO-06-1)

`WINDOW`, `[NOT] LEAKPROOF`, `SUPPORT name`, `SET parameter {TO | =} value [, …]`, `SET parameter FROM CURRENT` and `TRANSFORM FOR TYPE t [, …]` parse in any order (`codecs/create-function.ts`: `Window`, `Leakproof`, `Support`, `Set`, `SetFromCurrent`, `Transform`). A repeated `WINDOW`, `LEAKPROOF`, `SUPPORT` or `TRANSFORM` is `ConflictingFunctionOptions`; a repeated `SET` of one name replaces the earlier one in place, as PostgreSQL does. Values are a string, a signed number (an integer that fits 32 bits is printed again: `007` is `7`, `0x10` is `16`) or a name (`true`, `false` and `on` included; other reserved words are refused). `SET p TO DEFAULT` stays refused. The `SET TIME ZONE`, `SET SCHEMA`, `SET NAMES`, `SET ROLE` and `SET SESSION AUTHORIZATION` spellings are not read.

**Model** (`model/functions.ts`, `model/function-settings.ts`). Keys absent at their defaults: `window: true`, `leakproof: true`, `support: { name, schema }` (resolved: a built-in is `pg_catalog`), `set: { name: text }`. The text is what `pg_proc.proconfig` stores: elements joined with `, `, quoted like identifiers for the settings with `GUC_LIST_QUOTE` (`search_path`, `temp_tablespaces`, `*_preload_libraries`, `output_plugin_libraries`), a number as printed, a name folded. A built-in setting is stored in `pg_settings`' spelling (`DateStyle`, `TimeZone`; matching ignores case; `sort_mem`, `vacuum_mem` and `ssl_ecdh_curve` are old names) and `generate` writes it in lower case. `set: { name: { fromCurrent: true } }` is `FROM CURRENT`. `TRANSFORM` has no key: the statement is `NotModelledYet` (Decision 15.2) and creates nothing. `generate` writes the options after `LANGUAGE` in pg_dump's order (`WINDOW` first, `LEAKPROOF` after `SECURITY`, `SUPPORT` and `SET` after `ROWS`), so functions without them print as before.

**Refusals.** An unknown name without a dot is `IncompatibleChange` with PostgreSQL's 42704 text `unrecognized configuration parameter "x"`; an invalid custom name (`x.1b`, `x..y`) is `IncompatibleChange` with 42602 `invalid configuration parameter name "…"`; several values for a setting that takes one is `InvalidFunctionOptions` (22023 `SET x takes only one argument`). `SUPPORT` resolves to a function `(internal) RETURNS internal` (a built-in of `pg_catalog`, which comes first when the name is unqualified, or a declared one): none is `UndeclaredFunction` (42883 `function f(internal) does not exist`), another result is `InvalidFunctionResult` (42P17 `support function f must return type internal`). `OR REPLACE` that changes `WINDOW` is `InvalidFunctionReplacement` (42809 `cannot change routine kind`). `%TYPE` of a view or materialized view column is the type the view gives that column at the statement; a column the typing helper leaves untyped is `NotModelledYet`. A `SUPPORT` reference is a dependency (`function support` in `functionDependents`): `DROP FUNCTION` of the support function is `DependentObject` without `CASCADE` and drops the routine with it, and a rename or move of the support function rewrites `support` of the routines that name it (PGO-06-11; `tests/native/drop-cascade.ts`).

**Settings list.** The names come from `pg_settings` (PostgreSQL 18.7, without the names of loadable modules, which have a dot) into `model/builtin-catalog-data.ts` (`settingsRows`; Built-in catalog above). Three more names are known and are not in `pg_settings`: `role`, `session_authorization` (hidden) and the old spellings. The list settings and their quoting (`listSettings`) are constants asserted natively. `tests/native/function-options.ts` checks the 42704 message, every name of the catalog, the custom name rules, the `proconfig` text of every `SET` form listed there, `SUPPORT`, the kind change and `%TYPE` of a view column against the engine.

**Known limits.** (1) `FROM CURRENT` stores the session's value when PostgreSQL creates the function (`work_mem=4MB`); replay has no session, so the model records `{ fromCurrent: true }` and `generate` writes `FROM CURRENT` again, which stores the value of the session that runs the migration. A custom name needs a placeholder in the session (`SET z.q FROM CURRENT` without one is 42704) and is accepted here. (2) Values are not checked against the setting's type, range or unit (`work_mem TO 4` is refused by PostgreSQL), and the contexts that refuse a name in a function (`postmaster`, `sighup`, `internal`, `backend`, `transaction_isolation`, `is_superuser`) are not checked; only the name is. (3) A custom name that differs from an earlier one in case only is the same setting and is stored in the spelling its session saw first; the model keeps the first spelling of the function. (4) `LEAKPROOF`, `SUPPORT` and `WINDOW` need privileges or a language PostgreSQL checks (Decision 15.1); the model does not. The `TRANSFORM` probes stay blocked by their setup, which declares `internal` types (PGO-06-3).

**Breaking changes.** The `configuration: { search_path: [names] }` key is `set: { search_path: "text" }` (the text `proconfig` stores). `SetSearchPath` is `Set`, with any parameter name and values of kind `identifier`, `number` or `string`; `FunctionSearchPathValue` is `FunctionSettingValue`. A repeated `SET search_path` is no longer `ConflictingFunctionOptions`. The schema-file rule of ADR 0023 Decision 3 is gone: a second `CREATE OR REPLACE FUNCTION` of the same signature replaces the first in a schema file, as in a migration, and only a plain `CREATE` of an existing signature is `DuplicateFunction`. The messages for a plain duplicate and for the rejected options changed. Functions that used none of the new forms generate the same SQL.

## CREATE FUNCTION languages and pseudo-types (ADR 0061 Decisions 7.4 and 7.5, PGO-06-2)

**Parse.** `LANGUAGE` takes any name (bare or a string, written as read; `FunctionOption` `Language.name` is a string). `AS 'obj_file', 'link_symbol'` is `As` with `linkSymbol`; two strings outside `LANGUAGE c` are the 42P13 `only one AS item needed for language "x"`. `functionType` has no pseudo-type refusal: every type name is read, `record`, `trigger` and `void` in any position. `RETURNS record` needs `OUT` arguments only in `sql` and `plpgsql`.

**Model** (`model/functions.ts`). `language` is the name as written; a C function keeps `body` (the object file) and `linkSymbol` only when it differs from the function name (the one-string form stores the name in `prosrc`, so a link equal to the name is the default and absent); `ALTER … RENAME` leaves `prosrc` alone, so the renamed C routine gets `linkSymbol` = its old name when it had none, and loses a `linkSymbol` equal to the new name; the default `cost` is 1 for `c` and `internal`, else 100, absent at the default. `LANGUAGE internal` needs `body` to be a C name of the built-in catalog, `builtinInternalNameSet()` (`prosrc` of the `internal` language, `internalsRows` in `builtin-catalog-data.ts`: `window_row_number` is no `proname`), else `UndeclaredFunction`: `there is no built-in function named "x"`. Other languages are not checked, nor the C file and symbol.

**Pseudo-type rules** (`pseudoTypeProblems`, checked natively in `tests/native/function-languages.ts`, the engine text with its detail as `message. detail`). 42P13 `InvalidFunctionResult`: `cannot determine result data type` (a polymorphic result, or an `OUT` parameter, needs an input of its family: `anyelement`, `anyarray`, `anynonarray`, `anyenum`, `anyrange`, `anymultirange`; `anycompatible*` likewise; ranges need a range or multirange) and `unsafe use of pseudo-type "internal"` (an `internal` result needs an `internal` input). `sql`: `SQL functions cannot return type x` (`InvalidFunctionResult`) and `SQL functions cannot have arguments of type x` (`InvalidFunctionArguments`) except polymorphic types, `record` and `void` as results. `plpgsql`: `PL/pgSQL functions cannot return type x` and `… cannot accept type x` (0A000, `IncompatibleChange`) except `trigger`, `event_trigger`, `void`, `record` and polymorphic types. `VARIADIC anyarray` and `anycompatiblearray` are arrays. These apply to a statement with a `LANGUAGE` or `RETURN`; `DROP`, `COMMENT` and `DECLARE EXTERNAL` names are not checked. A shell type in a signature is allowed outside SQL (`enums.ts`).

**Routine languages (ADR 0073 Decisions 6.2 and 6.5).** A routine's `LANGUAGE` is checked, see "Languages" below; the name is read as PostgreSQL 18.7 reads it: a string or quoted name is not folded (`LANGUAGE 'SQL'` is `UndeclaredLanguage`, checked natively).

**Known limits.** (1) A SQL function that names a shell type is `UndeclaredType: type "s" is only a shell`; PostgreSQL says `SQL function cannot accept shell type s` (42P13). (2) `LANGUAGE internal` is checked by name, not by signature, as PostgreSQL does. (3) `LANGUAGE c` is not loaded: PostgreSQL refuses a missing file or symbol (58P01, 42883).

**Breaking changes.** `FunctionOption` `Language.name` is any string, not `"sql" | "plpgsql"`; `As` has `linkSymbol`; `functionType(base)` has no `position` and `pseudo` parameters; the messages `LANGUAGE x is not supported yet`, `the pseudo-type x is not supported yet`, `record as an argument type is not supported yet` and `AS 'obj_file', 'link_symbol' is not supported yet` are gone; the `UnsupportedFunction` diagnostic for another language and for `record`, `trigger` and `void` arguments is gone; `definitionKeys` has `linkSymbol`; `builtinCatalog` has `internalsRows`.

## Procedures (ADR 0061 Decision 7.7, PGO-06-3)

**Parse.** `CREATE [OR REPLACE] PROCEDURE` is read by the codec of `CREATE FUNCTION` (`createFunctionRule`, one argument, option and body reader); the AST is `CreateFunction` with `kind: "procedure"` (absent for a function) and no `returns`. The schema record has the keys `FUNCTION` and `PROCEDURE` on the same codec (`statementRule` accepts one codec under several keys). `RETURNS` is a syntax error. A function-only option (`WINDOW`, strictness, volatility, `PARALLEL`, `COST`, `ROWS`, `[NOT] LEAKPROOF`, `SUPPORT`) is 42P13 `InvalidFunctionDefinition: invalid attribute in procedure definition`. `BEGIN ATOMIC` is read for both kinds (PGO-06-4).

**Model** (`model/functions.ts`). A procedure is a `functions` entry with `definition.kind = "procedure"` and no `returns`; the signature is the input argument types, as for a function, so `OUT` arguments do not identify it. `isProcedure`, `routineKind` (`function`, `window`, `procedure`) and `callableFunctions` are the helpers. `resultShape` compares the `OUT` arguments of a procedure as its row from the first one. Core holds no `kind` logic (`DatabaseFunction.definition` documents the key).

**Replay** (`database.ts`, checked natively in `tests/native/procedures.ts` on PostgreSQL 18.7). One name space: the same signature of any kind is `DuplicateFunction` (42723). `CREATE OR REPLACE` of another routine kind (procedure, window, plain) is `WrongObjectKind` (42809 `cannot change routine kind`), checked before the result; the window case was `InvalidFunctionReplacement` before. The other replacement rules (result, input names, a lost default) apply to a procedure and stay `InvalidFunctionReplacement`. Argument rules: an `OUT` argument after an argument with a default is `InvalidFunctionArguments` (`procedure OUT parameters cannot appear after one with a default value`; `INOUT` is allowed); `VARIADIC` followed by an `OUT` argument is `IncompatibleChange` (`must be the last parameter`), followed by an input it keeps `must be the last input parameter`; a repeated argument name is `InvalidFunctionArguments` (`parameter name "a" used more than once`, for functions too; a pure input and a pure output may share a name). `TRANSFORM` is `NotModelledYet`.

**Calls and drops.** A call in a query (`SELECT p(1)`, `FROM p(1)`) does not see procedures: with a procedure of that name and arity it is `WrongObjectKind` (42809 `p(integer) is a procedure`, as PostgreSQL), without one `UndeclaredFunction`. `DROP FUNCTION` of a procedure is `WrongObjectKind` (`is not a function`). Procedures are left out of the declared-function counts, `usableExtensionCalls` (codegen), the default volatility check, extension call checks and the lookups of base and range type functions. `CALL` stays `OpaqueStatement` and unparsed (operational roadmap); its probe setups replay.

**`generate`.** `fromDatabaseSchema` writes `CREATE PROCEDURE` (`functionSyntax` refuses a procedure with function-only keys). Lowering refused a procedure with `UnsupportedFunction` until PGO-06-7; since then `generate` writes and drops procedures (see "Generate (PGO-06-7)").

**Known limits.** (1) The editor (`language-service.ts`) lists a procedure as a function symbol. (2) The valid-schema fixture for `CREATE PROCEDURE` waited for PGO-06-7, which landed (the old `rejected/out-of-scope/function-procedure.sql` is removed). (3) The `TRANSFORM` probe (its setup needs `CREATE TRANSFORM`) stays open in the coverage report.

**Breaking changes.** `CREATE PROCEDURE` is no longer rejected by name (`rejectedCreateForms` has no `procedure`); `CreateFunction` has `kind`; `definition` may hold `kind`; `replacementRefusals` of a routine kind, including a window function, is reported as `WrongObjectKind` `cannot change routine kind` by replay instead of `InvalidFunctionReplacement`; a repeated function argument name is refused; the `Expected …` list of unsupported statements names `PROCEDURE`.

## BEGIN ATOMIC bodies (ADR 0061 Decision 7.6, PGO-06-4)

PGO-06-4-b: query and `RETURN` statements. PGO-06-4-c: `INSERT`, `UPDATE`, `DELETE`, `MERGE` and a data-modifying `WITH`.

**Parse.** `BEGIN ATOMIC stmt; … END` is PostgreSQL 18.7's `routine_body_stmt: stmt | ReturnStmt` (`createFunctionRule`, shared by `CREATE PROCEDURE`). The AST is a `FunctionOption` `{ _tag: "AtomicBody", statements }`; each statement is read by the dialect's full statement rule (`CreateFunctionRules.bodyStatement`, tied to `statement` with `lazy` in `grammar.ts`), `RETURN expression` is `{ _tag: "ReturnStatement", expression }`, bare `;` are dropped, and an empty body is `statements: []`. The body is the last clause (a clause after `END` is a syntax error, as in PostgreSQL). `LANGUAGE sql` may be left out; another language is 42P13 `inline SQL function body only valid for language SQL`, and `AS` with a body is 42P13 `duplicate function body specified`. `CALL` has no statement of its own in the dialect, so `CALL` in a body is the existing parse error of an unsupported statement, not the 0A000 refusal below.

**Model.** The definition holds `atomicBody`, the list of resolved statements (FROM tables schema-qualified, calls resolved), and no `body`; a `RETURN` function keeps `returnBody`. `sqlBody(fn)` and `withSqlBody(fn, node)` (`model/functions.ts`) are the only readers and writer of the two keys: dependencies, `carry`, `SET SCHEMA`, DROP/ALTER COLUMN dependents, `CASCADE`, ordering (`lateFunctionKeys`, `orderFunctions`), `functionDependents` and the diff go through them. `functionSyntax` writes the body back canonically, as a view is written; `generate` still refuses procedures (PGO-06-7).

**Replay** (`database.ts`, checked natively in `tests/native/function-bodies.ts` on PostgreSQL 18.7). Each query statement is resolved and typed with the ADR 0057 helper (`analyseQuery` with an `outer` relation holding the arguments, so a name resolves to the query's own columns first and then to an argument, bare or qualified by the routine name; `$n` is the n-th input argument); a `RETURN` goes through the existing `RETURN` path. A `SELECT` without `FROM` that names no argument is `UndeclaredColumn`; an unknown table, function or `$n` keeps the codes of a `RETURN` body (a column of a query with `FROM` is checked as for a view). Refused where the routine is created: a statement that PostgreSQL's parse analysis turns into a utility command is `IncompatibleChange` (0A000) `<command tag> is not yet supported in unquoted SQL function body` (`model/command-tags.ts`; checked natively: every DDL statement, `TRUNCATE TABLE`, `LOCK TABLE`, `COMMENT`, `COMMIT`, `CALL`, `EXPLAIN`, `PREPARE`, `SET`, `SHOW`, `COPY`; `SELECT … FOR UPDATE` is a query), and `SELECT … INTO` is `IncompatibleChange` `SELECT ... INTO is not allowed here` (42601). The result is checked against the last statement as `check_sql_fn_retval` does (42P13 → `IncompatibleChange`, `return type mismatch in function declared to return T` with PostgreSQL's detail): `void` accepts anything, an empty body only `void`, otherwise one column assignable to `T`. Not checked: a procedure, a `record`, `TABLE` or `OUT` result (their columns are not compared), and a column the dialect cannot type. A `RETURN` body keeps its own check.

**Data statements** (PGO-06-4-c). A data statement in a body, or a data-modifying CTE of a query, is stored resolved: its target is qualified (`resolveWrites`, `model/views.ts`) as a FROM item is. Names resolve through `resolveDataStatement` (`model/data-resolution.ts`), the resolution of top-level data statements, whose optional last parameter is the routine's arguments (`NameReads.arguments` of `unresolvedNames`, `model/column-uses.ts`): an outermost scope level after every relation of the statement, so a column of the statement's relations wins over an argument of the same name, and an argument is read bare or as `routine.name` (checked natively, both forms; a view the statement follows does not see it). `$n` is checked as in a query. Its refusals are reported at the `CREATE` with their codes (`UndeclaredTable`, `UndeclaredColumn`, the `ON CONFLICT` refusal) as `<noun> <name>: <verb>: <reason>`. `RETURNING` is typed by the ADR 0057 helper as the query `writeOutputs` gives, so the last-statement check covers it; a data statement without `RETURNING` as the last statement of a non-`void` function is the existing "final statement must be SELECT or INSERT/UPDATE/DELETE/MERGE RETURNING" refusal (42P13). The data flow is unchanged: a body is not lowered for exact side writes, and the volatile-call rule of ADR 0061 Decision 8.1 holds. The query path of PGO-06-4-b (`analyseQuery` with `outer`) stays for plain queries.

**Dependents.** The relations, columns, types and functions a body reads are dependencies as PostgreSQL records them (`pg_depend`): `DROP` of one is `DependentObject` (2BP01) without `CASCADE` and drops the routine with it; a rename of a table, column, schema or type follows into the body (a renamed column keeps its output name as a label). The function rename follows with `ALTER FUNCTION` (PGO-06-5).

Written targets are dependencies too. `queryRelations` (`model/views.ts`) returns the target of each `INSERT`, `UPDATE`, `DELETE` and `MERGE` after the FROM relations, so `DROP TABLE`, `SET SCHEMA`, `lateFunctionKeys` (the routine is created after the tables) and the diff see them; a view never holds one. `rewriteRelation` (`model/column-uses.ts`) rewrites the target name and schema, the insert list, `SET` targets, `ON CONFLICT` target and assignments, `MERGE` actions and `RETURNING` (a renamed column keeps its output name as a label), with `excluded` and the old and new rows in scope. Column dependencies follow `pg_depend` on PostgreSQL 18.7 (compared natively): an insert list, or the first columns an `INSERT` without a list gives values to, and a `SET` list; every column of the table for `ON CONFLICT DO UPDATE` (the `excluded` row); not `DO NOTHING`.

**Known limit.** PostgreSQL 18.7 records no dependency on a column that only a `MERGE` action writes: `DROP COLUMN` and a new type succeed, the function keeps a stored body that writes `"........pg.dropped.N........"` (or the old type) and fails at its next call (`table row type and query-specified row type do not match`). The model cannot hold that body, so `rewriteRelation` reports such a column as `mergeWritten` (not `used`) and `dropColumn` and the retype refuse it with `NotModelledYet`, naming the routine, as a limit and not a PostgreSQL refusal (ADR 0061 Decision 7.6; `mergeLimit` in `model/alterations.ts`). A column the body also reads, or an `INSERT` or `SET` list writes, is a dependency as PostgreSQL has it; renames follow.

**Tests.** `tests/atomic-body.test.ts` (codec round trips for every statement kind, resolution, renames, dependents, refusals, last-statement check, write-back), `tests/native/function-bodies.ts` (refusals with PostgreSQL's codes and messages; routine definitions and `pg_depend` after a rename, `SET SCHEMA` and `CASCADE`, for a function and a procedure, and for each data statement kind with the arguments by name, qualified and by `$n`; and the `DROP COLUMN` and retype of a column only a `MERGE` writes, accepted by PostgreSQL and refused by the replay).

**Breaking changes.** The rejection of `BEGIN ATOMIC` by name and the fixture `rejected/out-of-scope/function-atomic-body.sql` are removed; `FunctionOption` gains `AtomicBody` and the statement type `ReturnStatement`; `CreateFunctionRules` gains `bodyStatement`; the function `definition` may hold `atomicBody` instead of `body`; `sqlBody` and `withSqlBody` replace direct reads of `definition["returnBody"]`; `analyseQuery` takes an optional `outer` relation. PGO-06-4-c: `INSERT`, `UPDATE`, `DELETE`, `MERGE` and a data-modifying `WITH` in a body replay (the interim `NotModelledYet` is gone); `resolveDataStatement` takes an optional routine (`arguments`) and `unresolvedNames` an `arguments` read; `queryRelations` also returns written targets; `rewriteRelation` rewrites data statements and its result gains `mergeWritten`; `mergeSides` moves from `model/data-resolution.ts` to `model/column-uses.ts`; `resolveWrites` and `writingTags` are new in `model/views.ts`.

## ALTER FUNCTION, PROCEDURE, ROUTINE (PGO-06-5)

**Parse.** One codec (`alterFunctionRule`, `codecs/alter-function.ts`) under the keys `ALTER_FUNCTION`, `ALTER_PROCEDURE` and `ALTER_ROUTINE`; the AST keeps the written word (`routine`) and the argument list (`arguments`, absent without one, possibly empty). Nodes: `AlterFunction` (`options`, `restrict`), `AlterFunctionRename`, `AlterFunctionOwner`, `AlterFunctionSetSchema`, `AlterFunctionDependsOn`. The options are read by `commonOptionCodecs` (`create-function.ts`), the reader `CREATE` uses too; ALTER also reads `SET p TO | = DEFAULT` (`SetDefault`), `RESET p` and `RESET ALL`, which `CREATE` still refuses. A repeated option group is a parse error (42601), as in PostgreSQL; `RESTRICT` follows options only; there is no `IF EXISTS`. Arguments are `[mode] [name] type`, no default.

**Lookup** (`resolveRoutine`, `model/functions.ts`; PGO-06-6 uses it for `DROP`). With a list, the input types decide: `OUT` is left out, names and the other modes are not read. A routine of another kind is `WrongObjectKind` (`p(…) is not a function`). Without a list only the wanted kind counts (`FUNCTION`: not procedures; `PROCEDURE`: procedures; `ROUTINE`: any): none is `UndeclaredFunction` (`could not find a function named …`, `procedure` for `PROCEDURE`, `function` for `ROUTINE`), several are `AmbiguousFunctionCall` (`function | procedure | routine name … is not unique`). A written schema must exist (`UndeclaredNamespace`). All checked natively.

**Replay** (`alterRoutine`, `model/alter-function.ts`). Options set their `definition` key and an option at its default removes it (`COST` is compared with the default of the language, `ROWS` with 1000). `COST` or `ROWS` of 0, `ROWS` on a function that returns no set, an unknown or list-only `SET` value: `InvalidFunctionOptions`; an unknown setting name: `IncompatibleChange`; a function-only option on a procedure, through `ALTER PROCEDURE` or `ALTER ROUTINE`: `InvalidFunctionOptions` (42P13), at replay, after the lookup, as PostgreSQL does. `SET`, `RESET` and `SET … DEFAULT` edit the `set` object in order, left to right: a name already there changes in place (case-insensitive), `DEFAULT` and `RESET` remove it, `RESET ALL` clears it; the result matches `proconfig` natively. `OWNER TO` sets `postgresql:owner`, or removes it for `CURRENT_ROLE`, `CURRENT_USER` and `SESSION_USER`. `[NO] DEPENDS ON EXTENSION` keeps `postgresql:dependsOn` (sorted names, as the index option); the extension must be declared (`plpgsql` always is). `CREATE OR REPLACE` keeps both keys (`keptByReplace`). A change of volatility does not re-check uses.

**Rename and move.** `RENAME TO` and `SET SCHEMA` re-key the entry in place and rewrite the resolved calls of every holder (tables, indexes, views, domains, triggers and their `WHEN`, the argument defaults and bodies of functions), the executed function of a trigger, and the comment slot. A signature taken in the target is `DuplicateFunction`; a rename to the same name is too; `SET SCHEMA` to the same schema changes nothing. **Known limit:** a call is held by name and arity, so a call that reaches the routine among other overloads of its name cannot tell which one it meant after the change; the statement is refused with `NotModelledYet`, naming the holder, and nothing changes. `generate` (PGO-06-7) does not write `ALTER FUNCTION` yet: `functionSyntax` refuses a model that holds `postgresql:owner` or `postgresql:dependsOn`.

**Tests.** `tests/alter-function.test.ts` (codec, resolution, each option, `SET`/`RESET`, kinds, renames with every kind of caller, collisions, owner, extension, `CREATE OR REPLACE`); `tests/native/alter-function.ts` (`proconfig` after twelve `SET`/`RESET` scripts, stored options and defaults, refusal codes and messages, lookup, collisions, callers after a rename). The `OWNER TO` probes with `cov_obj_owner` stay blocked by their role setup (8 of 62 blocked probes).

**Breaking changes.** `FunctionOption` readers `Cost`, `Leakproof`, `Parallel`, `Rows`, `Security`, `Set`, `Strictness`, `Support` and `Volatility` move to `commonOptionCodecs`; `groupLabel` is exported; `Statement` gains `AlterFunctionStatement`; `statementRule` accepts the keys `ALTER_FUNCTION`, `ALTER_PROCEDURE` and `ALTER_ROUTINE`; the message of an unsupported `ALTER` kind lists `FUNCTION`, `PROCEDURE` and `ROUTINE`; `decodeArgumentMode`, `encodeArgumentHead` (`create-function.ts`) and `settingEntry` (`model/function-settings.ts`) are shared by `CREATE` and `ALTER`; `resolveRoutine` and `callReaches` are new; the function `definition` may hold `postgresql:owner` and `postgresql:dependsOn`; `CREATE OR REPLACE` keeps them.

## Generate (PGO-06-7)

**Choice** (`lower.ts` phase 8c, `migration/function-changes.ts`). A changed routine whose definition differs only in `cost`, `leakproof`, `parallel`, `rows`, `security`, `set`, `strict`, `support`, `volatility` or the owner is written with `ALTER FUNCTION | PROCEDURE name(types) action …` (`alterActions`); a removed option is written as its default (`VOLATILE`, `CALLED ON NULL INPUT`, `SECURITY INVOKER`, `NOT LEAKPROOF`, `PARALLEL UNSAFE`, the language's `COST`, `ROWS 1000`), a settings change as `RESET p`, `SET p TO …` or `RESET ALL`. Anything else differing (body, arguments, result, language, `WINDOW`, a removed `SUPPORT`, which has no action) is `CREATE OR REPLACE` when `replaceableInPlace` holds, else drop and create. An altered routine keeps its place in `changesResults` and the rebuild of dependents, so warnings and rebuilds are those of a replacement; an owner-only change rebuilds nothing.

**Owner.** `definition["postgresql:owner"]` is written with `ALTER … OWNER TO` after `CREATE` (also in `fromDatabaseSchema`, `functionOwner`), after a recreation, and when it changes on a kept routine (`CURRENT_USER` for a removed one); a replacement or alteration keeps the owner PostgreSQL finds. `canonicalDatabaseSchema` leaves it out, as for other kinds.

**Order.** A `SUPPORT` function is created before the routine that names it (`orderFunctions`) and is dropped after it; a recreated support function recreates the routines that name it. Routines whose `BEGIN ATOMIC` body reads a relation are created after it and dropped before it (`lateFunctionKeys`). `DROP` of procedures is `DROP PROCEDURE`, and `DROP ROUTINE` when functions are in the list. A pseudo-type in a signature (`internal`) is written as it is.

**Not written yet.** `DEPENDS ON EXTENSION` (`postgresql:dependsOn`) is still refused by `functionSyntax`; the native catalog snapshot (`tests/native/catalog.ts`) now reads procedures, window functions, `LEAKPROOF`, `SUPPORT` and SQL-standard bodies, and owners are left out (roles are cluster objects).

**Tests.** `tests/migration.test.ts` (ALTER, OR REPLACE or recreate, settings, support, owner, procedures, atomic order) and the fixtures `function-alter-*`, `function-atomic-dependency`, `function-internal`, `function-support`, `procedure-*` of `tests/fixtures/migrations`, applied up and down natively.

## Aggregates (ADR 0061 Decision 9.1, PGO-07-1)

**Parse.** `codecs/create-aggregate.ts` reads `CREATE [OR REPLACE] AGGREGATE` under the schema key `AGGREGATE` (no longer in `rejectedCreateForms`). The AST is `CreateAggregate`: `signature` (`direct`, `ordered` when `ORDER BY` is written, `star` for `(*)`) in the new syntax, absent in the old one (`BASETYPE = type, …`, printed `name (BASETYPE = …)`, `BASETYPE = ANY` is no argument and prints `"any"`). Options are typed nodes in written order (`Function`, `Type`, `Size`, `Flag`, `InitialValue`, `Modify`, `Parallel`, `SortOperator`); names fold as PostgreSQL's `defname` does and print upper case; a flag prints bare when true. `SORTOP` reads the operator as `ORDER BY … USING` does (`OPERATOR(schema.op)` included). A grammar-level refusal is a parse error: an argument default, `*` with `ORDER BY`, an empty option list.

**Model** (`model/aggregates.ts`). A `functions` entry with `definition.kind = "aggregate"`; `isAggregate` (next to `isProcedure`, `model/functions.ts`) tells it. Identity: schema, name and the input types as `proargtypes` has them, direct then aggregated, none for `*` and `BASETYPE = ANY`; `VARIADIC "any" ORDER BY VARIADIC "any"` is one argument. `definition` keys: `arguments` (as a function's, `mode: "variadic"`), `directArguments` (ordered-set and hypothetical only, `aggnumdirectargs`), `hypothetical`, `returns.type` (stored: `prorettype`, the final function's result as declared, else the state type; polymorphic results stay polymorphic), `sfunc`, `finalfunc`, `combinefunc`, `serialfunc`, `deserialfunc`, `msfunc`, `minvfunc`, `mfinalfunc` (`{ schema, name }`, built-ins `pg_catalog`), `stype`, `mstype`, `sspace`, `msspace` (numbers), `initcond`, `minitcond` (text), `finalfuncExtra`, `mfinalfuncExtra`, `finalfuncModify`, `mfinalfuncModify` (`read_only`, `shareable`, `read_write`), `sortop` (`{ schema, name }`, `pg_catalog` for a built-in), `parallel` (`safe`, `restricted`). Defaults are absent as `pg_aggregate` stores them: `SSPACE` and `MSSPACE` 0, `PARALLEL UNSAFE`, `FINALFUNC_MODIFY` and `MFINALFUNC_MODIFY` `read_only` (`read_write` for an ordered-set or hypothetical aggregate), flags false. The last of a repeated option wins, as in PostgreSQL. Code that treats entries as plain functions skips aggregates: `callableFunctions` (unless asked with `aggregates`), `candidates` of `FROM` calls, `resolveRoutine` for `FUNCTION` and `PROCEDURE`, `ALTER FUNCTION` (`WrongObjectKind`, `is an aggregate function`), `followCallers` and codegen (`semantic/columns.ts`, which leaves aggregates out of the usable calls). `aggregateSupports` lists the support functions with the arity each is looked up with: an aggregate depends on them (`aggregate support` in `functionDependents`; dropping one needs `CASCADE`, which drops the aggregate).

**Checks** (replay, `DefineAggregate` and `AggregateCreate` of PostgreSQL 18.7, `tests/native/aggregates.ts`). Option rules (`InvalidFunctionOptions`): `stype` and `sfunc` are required, the moving-aggregate options need `MSTYPE` (and `MSTYPE` needs `MSFUNC` and `MINVFUNC`), `SERIALFUNC` and `DESERIALFUNC` go together and need an `internal` state, `HYPOTHETICAL` needs `ORDER BY` and direct arguments matching the aggregated ones, `*_MODIFY`, `PARALLEL` and `SSPACE` values. Arguments: `OUT` and `INOUT` are `IncompatibleChange` (0A000), a repeated name `InvalidFunctionArguments`, a `VARIADIC` direct argument needs one `VARIADIC` aggregated argument of the same type. Support functions are looked up as PostgreSQL does, by exact or polymorphic signature among the built-in catalog, declared functions and external functions: `SFUNC`, `MSFUNC` and `MINVFUNC` (state, aggregated arguments; the result is the state type), `FINALFUNC` and `MFINALFUNC` (state and the direct arguments, or every argument with `*_EXTRA`), `COMBINEFUNC` (state, state), `SERIALFUNC` (`internal`, returns `bytea`), `DESERIALFUNC` (`bytea`, `internal`, returns `internal`). Missing is `UndeclaredFunction` (42883), a schema that is not declared `UndeclaredNamespace`, a function PostgreSQL finds only with a coercion `InvalidFunctionArguments` (`requires run-time type coercion`), a wrong result `InvalidFunctionResult`, a `VARIADIC "any"` argument needing a `VARIADIC "any"` function `InvalidFunctionArguments`. A polymorphic or `internal` result needs matching inputs (`pseudoTypeProblems`). `INITCOND` and `MINITCOND` must be valid input of the state type (`IncompatibleChange`, 22P02, the validation of partition bounds, `coerced`); a strict declared transition function with no initial value needs a state type binary-coercible from the first argument. `SORTOP` is checked after the functions: one argument only, and a built-in operator `op(arg, arg)`; otherwise `UndeclaredFunction` (`operator does not exist`), or `NotModelledYet` when an extension is declared (extensions have no operator catalog). The name space is the functions': a taken signature is `DuplicateFunction`; `OR REPLACE` of another routine kind is `WrongObjectKind`; a change of aggregate kind or of the number of direct arguments is `InvalidFunctionReplacement`; the other replacement rules are a function's. `OR REPLACE` replaces in every document.

**Writing.** `fromDatabaseSchema` writes `CREATE AGGREGATE` (`aggregateSyntax`, always the new syntax, qualified names), and `generate` writes aggregates since [PGO-07-5](#generate-pgo-07-5). `ALTER AGGREGATE` and `DROP AGGREGATE` are [PGO-07-3](#alter-aggregate-and-drop-aggregate-pgo-07-3).

**Known limits.** (1) An unknown option name, which PostgreSQL accepts with a warning and ignores, an old-style synonym (`SFUNC1`, `STYPE1`, `INITCOND1`) and a value that is not a name, a type, a signed number or a string (an `INITCOND` or `SSPACE` given as a string where a number is read, `INITCOND = NULL`) are parse errors; PostgreSQL's replay-time refusal of such a value is not reproduced. (2) The built-in catalog holds no strictness: the refusals about a strict transition function (omitted `INITCOND`, strict final function with extra arguments, strictness of `MSFUNC` and `MINVFUNC`) are checked for declared functions only. (3) An `INITCOND` of a type the dialect cannot validate (an enum, a composite, a domain, a range) is recorded unchecked. (4) `SORTOP` naming an extension's operator is `NotModelledYet`. (5) Support functions are stored as `{ schema, name }`; two overloads of one name that both fit are told apart by the lookup at creation only.

**Breaking changes.** `CREATE AGGREGATE` is no longer rejected by name (`rejectedCreateForms` has no `aggregate`); `Statement` gains `CreateAggregate`; `routineKind` gains `aggregate` and `routineKindText`; `callableFunctions` leaves aggregates out; `FunctionDependentKind` gains `aggregate support`; `registerRoutine` in `database.ts` is the one place a function, procedure or aggregate enters the name space.

### Calls (PGO-07-2)

A call of a declared aggregate goes through the paths of built-in and extension aggregates; there is no second one. **Resolution** (`model/function-calls.ts`): `callableFunctions(…, true)` and `candidates(…, "call")` take aggregates; the arity is the call's arguments plus the `WITHIN GROUP` terms (`argumentCount`), `f(*)` reaches an aggregate with no arguments, and `declaredCandidate` marks it `aggregate`, so `InvalidTrigger` applies in a trigger `WHEN`. A call nobody takes is `UndeclaredFunction`. Resolved calls reach `calledFunctionKeys` and `functionDependents` like function calls. **Placement** (`callPlacementProblem(node, declared)`): a declared aggregate is an aggregate for `WHERE`, `GROUP BY`, nesting and the other places; an ordered-set one without `WITHIN GROUP` is refused with `WITHIN GROUP is required for ordered-set aggregate …`, a plain one with it (when its arity fits) with `… is not an ordered-set aggregate, so it cannot have WITHIN GROUP`, `OVER` on an ordered-set one as the built-in ones (all `IncompatibleChange`, engine messages, 42809 or 42803). **Typing** (`query-result-types.ts`): the aggregate joins the declared candidates of `functionResult`; its result is the stored `returns.type` (FINALFUNC result, else STYPE), and a polymorphic one is resolved from the arguments as PostgreSQL does (only for aggregates: a declared function with a polymorphic result stays untyped). `FROM agg()` still reaches no aggregate. Natively checked: `calls of declared aggregates` in `tests/fixtures/query-result-cases.ts` (against `pg_attribute`: plain, `*`, `DISTINCT`, `FILTER`, `OVER`, `ORDER BY`, polymorphic, ordered-set, hypothetical) and `tests/native/aggregates.ts` (refusals).

**Known limits.** The "must appear in the GROUP BY clause" rule is not checked (as for built-in aggregates); a plain aggregate called with `WITHIN GROUP` whose arity does not fit is the engine's unresolved call (42883), reported as `UndeclaredFunction`.

**Breaking changes.** A call of a declared aggregate is no longer `NotModelledYet`; `callableFunctions` takes `aggregates`, `candidates` a kind, `callPlacementProblem` the declared aggregates; `CreateAggregate` counts in `CallScope.declared`.

### ALTER AGGREGATE and DROP AGGREGATE (PGO-07-3)

ADR 0061 Decisions 9.3 and 2.6. Native checks: `tests/native/aggregate-changes.ts`; replay: `tests/aggregate-changes.test.ts`.

**Parse.** `alterFunctionRule` and `dropFunctionRule` gain the word `AGGREGATE` under the keys `ALTER_AGGREGATE` and `DROP_AGGREGATE`; the nodes are the ones of `ALTER FUNCTION` (`AlterFunctionRename`, `AlterFunctionOwner`, `AlterFunctionSetSchema`) and `DropFunction`, with `routine` / `kind` `AGGREGATE`. An aggregate is written with a `signature` (`AggregateSignature`: `*`, the arguments, or `[direct] ORDER BY aggregated`; read by `aggregateSignatureCodec`, which `CREATE AGGREGATE` uses too) instead of `arguments`, and the list is required. `ALTER AGGREGATE` takes `RENAME TO`, `OWNER TO` and `SET SCHEMA` only.

**Lookup** (`resolveRoutine`, `want: "AGGREGATE"`). The input types decide, as in PostgreSQL: the direct then the aggregated arguments (`aggregateInputs`; a `VARIADIC` direct argument stands for the one `VARIADIC` aggregated argument of the same type, else 42P13), so `a(x ORDER BY y)` and `a(x, y)` name the same aggregate; names and modes are not read; `OUT` is `IncompatibleChange` (0A000 in PostgreSQL). A missing aggregate is `UndeclaredFunction` (`aggregate a(*) does not exist`); a routine that is not an aggregate is `WrongObjectKind` (`function f(integer) is not an aggregate`). **Engine facts (18.7):** `FUNCTION` and `ROUTINE` find an aggregate; `ALTER FUNCTION | ROUTINE` `RENAME TO`, `OWNER TO` and `SET SCHEMA` of an aggregate run (the lookup does not refuse it), the other `ALTER FUNCTION` options refuse with `"a" is an aggregate function` (42809); `DROP FUNCTION` of an aggregate, with or without `IF EXISTS` or a list, refuses with the same text and the hint `Use DROP AGGREGATE to drop aggregate functions.` (appended to the reason in parentheses: refusals carry no hint field); `DROP ROUTINE` reaches it; `PROCEDURE` says `a(integer) is not a procedure`. A name without a list counts aggregates among the functions it must be unique among (42725).

**Replay.** `alterRoutine` and `dropFunction` are the ones of functions. A rename or move re-keys the entry and rewrites the resolved calls of every holder, now including calls of aggregates (`followCallers` takes `callableFunctions(…, true)`). `OWNER TO` is Decision 2.3's, as for functions. `DROP AGGREGATE` takes lists (all or none) and `IF EXISTS`; with `CASCADE` its views, defaults, checks, bodies and triggers go, otherwise they are `DependentObject`.

**Dependencies.** An aggregate depends on every support function it names (`functionDependents`, kind `aggregate support`, since PGO-07-1): `DROP FUNCTION` of one is `DependentObject` without `CASCADE`, and with it the aggregate goes with its dependents. A rename or move of a support function rewrites the aggregate's `sfunc`, `finalfunc`, … reference by name, schema and the arity the aggregate looks it up with (`followCallers`, `aggregateSupports`). The state and argument types are found in the entry's signature and definition (`typeUsers`): `DROP TYPE` is `DependentObject`, and `DROP TYPE … CASCADE` drops the aggregate with its dependents (`dropFunctions(…, true)`).

**Known limits.** `SORTOP` names a built-in or extension operator, which the model cannot drop, so no dependency is kept for it. `ALTER AGGREGATE … OWNER TO` is parsed and replayed, but its two probes are blocked by their setup (`CREATE ROLE`), so the report shows it "not modelled".

**Breaking changes.** `RoutineWord` and `RoutineWant` gain `AGGREGATE`; `RoutineReference` and `RoutineName` gain `signature`; `routineReferenceCodec.decode` takes `isAggregate`; `routineWords` is exported by `codecs/alter-function.ts`; `aggregateSignatureCodec` is new (`createAggregateRule` uses it); `PostgresqlStatementMembers` gains `ALTER_AGGREGATE` and `DROP_AGGREGATE`; `resolveRoutine` finds an aggregate for `FUNCTION` (so `ALTER FUNCTION | ROUTINE a RENAME TO` of an aggregate runs, as in PostgreSQL) and refuses `ALTER FUNCTION` options and `DROP FUNCTION` of it with `"a" is an aggregate function` instead of `WrongObjectKind … is not a function`; `aggregateSupports` entries gain `key`; `DROP TYPE … CASCADE` drops the dependents of a function it drops; the message of an unsupported `ALTER` or `DROP` kind lists `AGGREGATE`.

### Generate (PGO-07-5)

Aggregates are `functions` entries, so phase 8c of `migration/lower.ts` handles them with the functions it already orders; the differences are these. **Order.** `orderFunctions` places an aggregate after every support function it names (`aggregateSupportKeys`, by name, any overload); a drop is the reverse, with `DROP AGGREGATE name(signature) RESTRICT` in a statement of its own before the functions' (`FunctionSignature.aggregate` holds the signature, written by `aggregateSignatureCodec`; `*` and `ORDER BY` included). **Changes.** `alterActions` knows one `ALTER AGGREGATE` form, `OWNER TO` (`CURRENT_USER` when the owner is removed, as for functions); any other difference is `CREATE OR REPLACE AGGREGATE` (`routineSyntax`), unless `replacementRefusals` or `aggregateRefusals` (kind, number of direct arguments, result, argument names) apply: then the aggregate is dropped and created, with its dependents and the `FunctionDependentsRebuilt` warning, like a function. A recreated support function recreates the aggregates that name it (`aggregate support` in `functionDependents`). `functionDiagnostics` checks only an aggregate's argument types. Natively applied up and down: `tests/fixtures/migrations-driver-pending/aggregate-{create,replace,recreate,owner,ordered-set,support-recreate}` (the driver neither reads aggregates nor allows `CREATE AGGREGATE` in a migration yet; move them when it does); the catalog snapshot reads `pg_aggregate` (`aggregates` in `tests/native/catalog.ts`). Output for schemas without aggregates is unchanged.

**Breaking changes.** `FunctionSignature` gains `aggregate`; the `CreateFunction` operation may hold a `CreateAggregate`; `aggregateSignatureOf` is exported by `model/aggregates.ts`. Lowering no longer refuses aggregates.

## Languages (ADR 0073 Decisions 6.1, 6.2, 6.5; PGC-02-4)

**Parse** (`codecs/language.ts`; tags `CreateLanguage`, `AlterLanguageOwner`, `AlterLanguageRename`, `DropLanguage`). `CREATE [OR REPLACE] [TRUSTED] [PROCEDURAL] LANGUAGE name [HANDLER h [INLINE i] [VALIDATOR v | NO VALIDATOR]]`; handler names may be qualified; `TRUSTED` and `PROCEDURAL` are kept as written (`trusted`, `procedural`), `INLINE` and `VALIDATOR` without `HANDLER` are parse errors. `ALTER [PROCEDURAL] LANGUAGE name RENAME TO n | OWNER TO role` (role words stay words). `DROP [PROCEDURAL] LANGUAGE [IF EXISTS] name [CASCADE | RESTRICT]` takes one name (PostgreSQL also takes a list, not read yet). `statementRule` reads `TRUSTED` and `PROCEDURAL` as `CREATE` modifiers and `ALTER PROCEDURAL` has its own key.

**Model** (`model/languages.ts`; core `languages`, sorted by name). `postgresql:handler`, `postgresql:inline` and `postgresql:validator` are `{ schema, name }` references (built-in and catalog-extension functions are in `pg_catalog`), `postgresql:trusted` only when true, `postgresql:owner` as for other kinds. Names are unique across built-in languages (`internal`, `c`, `sql`), declared ones and those of declared catalog extensions (`plpgsql` while its extension is present). `fromDatabaseSchema` writes `CREATE LANGUAGE … HANDLER` (and `ALTER LANGUAGE … OWNER TO`) after the functions it names and before the first routine written in it (`orderFunctions` takes `languageFunctionNames(languages)`, which makes a routine follow the handler, inline handler and validator of its language); a language no routine uses follows the non-late functions.

**Replay** (checked natively in `tests/native/function-languages.ts`, PostgreSQL 18.7).

- Without `HANDLER` it is `CREATE EXTENSION name` (`IF NOT EXISTS` with `OR REPLACE`), with its diagnostics (`DuplicateExtension` for `plpgsql`); the AST stays `CreateLanguage`.
- With `HANDLER`, in PostgreSQL's order: the handler (`h()`, result `language_handler`, else `IncompatibleChange` 42809), the inline handler (`i(internal)`), the validator (`v(oid)`), each missing one `UndeclaredFunction` (42883 `function h() does not exist`); then the name (`DuplicateLanguage` 42710). Functions resolve in `pg_catalog` (built-in, plpgsql's only while its extension is present, those of declared catalog extensions, `internal` arguments included), then in `public`, or in the schema written. `OR REPLACE` replaces a declared language and keeps its owner and comment; replacing a built-in or extension language (which PostgreSQL allows) is `DuplicateLanguage`.
- `ALTER` and `DROP` of a missing language are `UndeclaredLanguage` (42704; `DROP IF EXISTS` has no effect). `RENAME` onto an existing name, its own included, is `DuplicateLanguage`, and the routines of the language follow. `DROP` of a built-in or extension language is `DependentObject` (2BP01, `cannot drop language sql because it is required by the database system`, `… plpgsql because extension plpgsql requires it`); with routines it is `DependentObject` and `CASCADE` drops them with the routine cascade. `ALTER` of a built-in or extension language is `UndeclaredLanguage` (`… is built in` or `… provided by extension x, which no schema file declares`): PostgreSQL allows it, the model has no object to change, as for comments on built-in types.
- A routine's `LANGUAGE` resolves in the order of Decision 6.5: `sql`, `internal`, `c`; a declared language, `plpgsql` included (checked before the plpgsql rule); a language of a declared catalog extension. Otherwise `plpgsql` is `UndeclaredExtension`, any other name `UndeclaredLanguage` (42704), except when an earlier statement declares an extension the catalog does not list (`declaresUnlistedExtension`, `model/extensions/declarations.ts`): the name is then recorded as written. `DROP EXTENSION` of a catalog extension is `DependentObject` while routines are in its languages, `CASCADE` drops them. The body of a routine in a declared language is opaque text.
- `script-diagnostics.ts` treats `UndeclaredLanguage` like `UndeclaredEventTrigger`: another document may declare the language.

**Generate and driver (PGC-02-8-b).** `migration/languages.ts` (`languageOperations`) turns the `CreateLanguage`, `AlterLanguage` and `DropLanguage` procedures into the operations `CreateLanguage`, `AlterLanguage` (owner) and `DropLanguage` of `plan.ts`; the hooks are in `lower.ts` phase 8c and `dropFunctions`.

- Create: `CREATE [TRUSTED] LANGUAGE name HANDLER h [INLINE i] [VALIDATOR v]`, each clause only when its `postgresql:` key is present, right before the first routine written in the language (`orderFunctions` puts the routine after the handler functions), else after the last handler function written. `generate` of the owner follows as `ALTER LANGUAGE … OWNER TO`.
- Change: a handler, inline, validator or trusted change is `CREATE OR REPLACE [TRUSTED] LANGUAGE …`, which PostgreSQL 18 applies in place (`CreateProceduralLanguage` replaces the `pg_language` row and keeps the owner, ACL and comment; checked natively); an owner change is `ALTER LANGUAGE … OWNER TO`, `CURRENT_USER` when the owner is removed. No drop and create is used.
- Drop: `DROP LANGUAGE name` after the routines written in it and before the functions it names (`dropFunctions` splits its batch: aggregates, routines of the dropped languages, the language, the rest); a language whose functions stay is dropped after phase 9b.
- Refused: a kept language whose handler, inline handler or validator the migration drops to recreate it is `UnsupportedFunction` (the language cannot be dropped with its routines); change them in two migrations.
- Fixtures (`tests/fixtures/migrations/languages-create`, `languages-alter`, `languages-drop`, applied up and down natively with the `pg_language` rows of `tests/native/catalog.ts`): the handlers are C functions of the `plpgsql` library, the way `tests/native/function-languages.ts` builds them. Unit tests: `tests/language-migrations.test.ts`.
- Canonical model (`canonicalDatabaseSchema`) holds `languages` without owners, as event triggers.
- Driver (`libs/postgresql-driver`): the allowlist takes `CREATE [OR REPLACE] [TRUSTED] [PROCEDURAL] LANGUAGE`, `ALTER [PROCEDURAL] LANGUAGE` and `DROP [PROCEDURAL] LANGUAGE`; `inspectDatabase` reads user languages (`pg_language` rows with an OID of 16384 or more that no extension owns) as `postgresql:handler`, `postgresql:inline`, `postgresql:validator` (`{ schema, name }`) and `postgresql:trusted`; the owner and the comment are in the catalog fingerprint (`languages` entry, `comment on language`), which old history rows lack (`laterEntries`); `extract` writes the languages in the category of their handler, units and omissions follow `pg_depend`. `COMMENT ON LANGUAGE` is modelled (PGC-09-3).

**Known limits.** (1) A routine in a declared language named `plpgsql` gets the plpgsql body analysis whatever the handler (the name decides, Decision 6.5). (2) Replay does not refuse dropping or replacing a handler function that a declared language names (no dependency of a language on its functions); `generate` refuses to recreate one under a kept language. A routine that leaves a dropped language while a function of that language is dropped early is not ordered. (3) `DROP LANGUAGE` takes one name. (4) The libraries of `plperl` and the like do not load on the embedded server: `CREATE LANGUAGE plperl2 HANDLER plperl_call_handler …` is covered by unit tests only.

**Breaking changes.** A routine in a language that resolves nowhere is `UndeclaredLanguage` instead of recorded as written; `CREATE | ALTER | DROP LANGUAGE` parse; the `Expected …` list of unsupported statements names `LANGUAGE`.

## Access methods (ADR 0073 Decisions 6.3, 6.6; PGC-02-5)

**Parse** (`codecs/access-method.ts`; tags `CreateAccessMethod`, `DropAccessMethod`, under the keys `ACCESS` and `DROP_ACCESS`). `CREATE ACCESS METHOD name TYPE INDEX | TABLE HANDLER h` (`h` may be qualified); `DROP ACCESS METHOD [IF EXISTS] name [CASCADE | RESTRICT]` (`RESTRICT` is not kept). `decodeIndexMethod` (`CREATE INDEX`, `EXCLUDE USING`) accepts any identifier, kept as written; the closed list moved to replay, and the encoder quotes the name.

**Model** (`model/access-methods.ts`; core `accessMethods`, sorted by name). `{ name, kind, definition: { "postgresql:handler": { schema, name } } }`. The built-in methods (`builtinAccessMethods()`) and the methods of a declared catalog extension are not in the list. `fromDatabaseSchema` writes the list (`accessMethodStatements`) and `sameModel` compares it.

**Generate and driver (PGC-02-8-c).** `migration/access-methods.ts` (`accessMethodOperations`, `splitMethodSettings`) turns the `CreateAccessMethod`, `DropAccessMethod` and `AlterAccessMethod` procedures into the operations `CreateAccessMethod` and `DropAccessMethod` of `plan.ts`. A kind change is a drop and a create in core; a handler change is `AlterAccessMethod`; both are a recreate (PostgreSQL 18.7 has no `ALTER ACCESS METHOD`).

- Order. `fromDatabaseSchema` writes `CREATE ACCESS METHOD name TYPE INDEX | TABLE HANDLER h` after the functions and before the tables, views and indexes. `lower.ts` creates an added method right after phase 8c (functions), before the column and property work that may use it; a removed method is dropped after phase 9d (relations changed or dropped), in the reverse of the creation order, and before the late function drops of phase 9b. Comments follow `commentSlots` (`CreateAccessMethod` is a created slot); `COMMENT ON ACCESS METHOD` is still not modelled.
- Recreate (Decision 6.8, table methods). After the table properties of phase 9d: `ALTER TABLE | MATERIALIZED VIEW … SET ACCESS METHOD heap` for each relation that uses the method before and after (a materialized view that the migration drops and creates is not touched), then `DROP ACCESS METHOD`, `CREATE ACCESS METHOD`, then `SET ACCESS METHOD m` for those relations and for the relations that take `m` in this migration (their `SET` is moved out of the property changes, which run before the drop). A table created in the migration uses the method after the create. The rows are rewritten, not lost; checked natively.
- Refused: a method whose handler function the migration recreates early (phase 7c) is `UnsupportedFunction`; change them in two migrations. In an expand/contract (`phased`) migration, a table created with `USING m` for a recreated method runs before the drop and fails when applied.
- Canonical model (`canonicalDatabaseSchema`) holds `accessMethods`, sorted by name.
- Fixtures (`tests/fixtures/migrations/access-methods-create`, `-drop`, `-table-recreate`, applied up and down natively; the handler of the recreate is an `internal` alias of `heap_tableam_handler`, since the server has one table handler) and `catalogSnapshot` rows `accessMethods` (`tests/native/catalog.ts`). Native tests in `tests/native/access-methods.ts`: rows kept through the recreate, created and dropped `pg_am` rows. Unit tests: `tests/access-method-migrations.test.ts`.
- Driver (`libs/postgresql-driver`): the allowlist takes `CREATE ACCESS METHOD` and `DROP ACCESS METHOD`; `inspectDatabase` reads user methods (`pg_am` rows with an OID of 16384 or more that no extension owns) as `kind` and `postgresql:handler` (`{ schema, name }`), and the access method of a table (`postgresql:accessMethod`, absent for heap), which it did not read before; the fingerprint has an `accessMethods` entry and a `method` on `relations` (`laterEntries`: old history rows lack them); `extract` writes the methods in the category of their handler, units and omissions follow `pg_depend`. Comments on access methods are not read. Tests: `tests/access-methods.native.test.ts`.

**Replay** (checked natively in `tests/native/access-methods.ts`, PostgreSQL 18.7).

- `CREATE`: the name first (built-in, declared, or of a declared catalog extension: `DuplicateAccessMethod` 42710), then the handler `h(internal)` among declared, built-in and extension functions (`UndeclaredFunction` 42883; a result other than `index_am_handler` or `table_am_handler` of the kind is `IncompatibleChange` 42809).
- Index uses (`CREATE INDEX`, `EXCLUDE` in `CREATE TABLE` and `ALTER TABLE … ADD`): `resolveIndexMethod`. Built-in, catalog extension (declaration checked by `indexExtensionProblems`) or declared index method; a table method is `IncompatibleChange` with our message `access method "heap" is not of type INDEX` (PostgreSQL 18.7 fails with XX000 in the handler). Otherwise a written `rtree` is `gist` (below); a name that an unlisted extension may provide is recorded as written (Decision 15.2 (b)); any other is `UndeclaredIndexMethod` (42704 `access method "x" does not exist`).
- **rtree fallback** (Decision 6.6). `withResolvedMethods` rewrites the method of the statement to `gist` before the replay reads it, when no method named `rtree` resolves: the model records `gist`, gist's capabilities, operator classes and checks apply. A declared `rtree` takes precedence. The AST keeps `rtree`; the notice is not reported. Table uses have no fallback. Checked natively: `pg_am.amname` is `gist` for `CREATE INDEX`, `EXCLUDE` in `CREATE TABLE` and in `ALTER TABLE`.
- **Declared index method capabilities** (planner decision). A declared method whose handler is a built-in index handler (`bthandler`, `ginhandler`, …, in `pg_catalog`) has that method's capabilities in `methodViolations`, the exclusion check and the storage-parameter checks (`like`, threaded through `indexModel`, `indexParameterRefusal`, `constraintIndexRefusal`, `tableConstraintModel`); the messages name the declared method. With another handler, capabilities and options are not checked, as for `hnsw` and `ivfflat`. A term of an index on a declared method needs a declared class of that method, written or the default of the column's type (PGC-04-5; "Index checks"); without one it is `UndeclaredOperatorClass` (42704 `data type integer has no default operator class for access method "obj_am"`, as PostgreSQL).
- Table uses (`CREATE TABLE … USING`, `CREATE TABLE … AS … USING`, `CREATE MATERIALIZED VIEW … USING`, `ALTER TABLE | MATERIALIZED VIEW … SET ACCESS METHOD`; `DEFAULT` is unchanged): `heap`, a declared table method, or a name an unlisted extension may provide; otherwise `UndeclaredAccessMethod` (42704). An index method is `IncompatibleChange` (55000 `access method "btree" is not of type TABLE`).
- `DROP`: a missing method is `UndeclaredAccessMethod`, no effect with `IF EXISTS`; a built-in or extension method is `DependentObject` (2BP01 `cannot drop access method btree because it is required by the database system`, or `because extension x requires it`). Dependents: the indexes and exclusion constraints of an index method, the tables and materialized views of a table method. `RESTRICT` refuses with `DependentObject`; `CASCADE` drops them through `dropConstraint`, `dropIndexes`, `dropViews` and `dropTables` (ADR 0056 Decision 9). Our message names the first dependent in qualified form (`table public.u depends on access method m`), the engine's detail does not.
- The language service (`isIndexMethod`, `accessMethodExtension`) is unchanged: a declared method or `rtree` has no extension to suggest.

**Known limits.** Dropping or replacing a handler function that a declared method names is not refused yet. Membership of an extension is modelled ([Extension members of the catalog kinds](#extension-members-of-the-catalog-kinds-pgc-09-5)). Recreating a declared index method rebuilds its indexes (fixture `access-methods-index-recreate`); exclusion constraints on it are not read by the driver (`migrations-driver-pending/access-methods-exclusion-recreate`).

**Breaking changes.** `generate` and the driver handle access methods (PGC-02-8-c): a model that holds one no longer refuses, the driver fingerprint gains `accessMethods` and `method` on `relations`, and `inspect` reads a table's non-heap access method. `CREATE | DROP ACCESS METHOD` parse; `USING` of an index or exclusion constraint takes any identifier instead of a parse rejection (an unknown one is `UndeclaredIndexMethod` in replay); `USING rtree` replays as `gist`; an unknown or index table access method is refused (`UndeclaredAccessMethod`, `IncompatibleChange`) instead of recorded; the `Expected …` list of unsupported statements names `ACCESS`.

Tests: `tests/access-methods.test.ts`, `tests/native/access-methods.ts`.

## Transforms (ADR 0073 Decisions 6.4 and 6.7; PGC-02-6)

**Parse** (`codecs/transform.ts`; tags `CreateTransform`, `DropTransform`, under the keys `TRANSFORM` (with `OR REPLACE`) and `DROP_TRANSFORM`). `CREATE [OR REPLACE] TRANSFORM FOR type LANGUAGE lang ( FROM SQL WITH FUNCTION f[(args)] [, TO SQL WITH FUNCTION g[(args)]] )`, either element alone or both in either order; the node keeps `fromSql` and `toSql` and writes `FROM SQL` first. The function references are the `RoutineReference` of `ALTER FUNCTION`. `DROP TRANSFORM [IF EXISTS] FOR type LANGUAGE lang [CASCADE | RESTRICT]` (`RESTRICT` is not kept).

**Model** (`model/transforms.ts`, `model/routine-transforms.ts`; core `transforms`, sorted by type and language). `{ type, language, definition }`: `type` is the type value of the model (`{ name }`, `{ name, dimensions: 1 }` for an array, `kind` and `schema` for a user type); `definition` holds `postgresql:fromSql` and `postgresql:toSql` as `{ name, schema }`, each only when written. A routine's `TRANSFORM FOR TYPE` is stored in the function definition under `postgresql:transforms` as the resolved types in the written order (repeats kept, as `pg_proc.protrftypes` keeps them), and only when the clause is present. `integer[]` and `integer` give equal models. `fromDatabaseSchema` writes the clause back and the transforms ("Generate" below); a changed `TRANSFORM` list of a routine is `CREATE OR REPLACE` (not an `ALTER FUNCTION` action).

**Replay** (checked natively in `tests/native/transforms.ts`, PostgreSQL 18.7).

- `CREATE`, in the order of `CreateTransform`: the type (`UndeclaredType`; a pseudo-type or a domain is `IncompatibleChange` 42809 `data type x is a pseudo-type | a domain`), the language by the order of Decision 6.5 (`UndeclaredLanguage` 42704), then the `FROM SQL` and the `TO SQL` function, each fully before the next: the lookup (`UndeclaredFunction` 42883 `function f(internal) does not exist`, or `could not find a function named "f"` without arguments; several functions of a name without arguments `function name "f" is not unique`; a procedure `f(integer) is not a function` 42809), the result (`return data type of FROM SQL function must be internal`, `… TO SQL function must be the transform data type`), then `check_transform_function` (`transform function must not be volatile`, `… must be a normal function`, `… must not return a set`, `… must take one argument`, `first argument of transform function must be type internal`). These are `IncompatibleChange` (PostgreSQL's 42P17). An existing type and language is `DuplicateTransform` (42710), replaced by `OR REPLACE` (the comment is kept). Functions resolve as `resolveLanguageFunction` does (built-in, catalog extension, declared; `pg_catalog` then `public`).
- `DROP`: a missing type or language is refused (`IF EXISTS`: no effect, and no diagnostic for the type), a missing transform is `UndeclaredTransform` (42704). `RESTRICT` with routines that use it is `DependentObject`; `CASCADE` drops them with the routine cascade.
- A routine's `TRANSFORM FOR TYPE` (Decision 6.7): each type resolves; an array type, or a domain over an array (through domains), is its element type (`transformElementType`); a transform for that type and the routine's language must exist, else `UndeclaredTransform` (42704) naming the resolved type. A domain over a scalar stays a domain and is refused, as PostgreSQL does. The routine depends on the transforms: `DROP TRANSFORM` needs `CASCADE`.
- Cascades. `functionDependents` gains the kind `transform` (a transform depends on its functions: `DROP FUNCTION` is `DependentObject` without `CASCADE`, which drops the transform and the routines that use it, through `removeCaller`); `typeUsers` lists the transforms of a type (`DROP TYPE`, `CASCADE` likewise); `DROP LANGUAGE` is `DependentObject` while a transform is in the language, `CASCADE` drops them; `ALTER LANGUAGE … RENAME` renames the language of the transforms; `ALTER FUNCTION … RENAME | SET SCHEMA` of a transform function follows (`followCallers`).
- `schemaDependencies` (ADR 0062 Decision 2): the kind `transform`. `CREATE TRANSFORM` declares `[type, array, language]`; a routine with `TRANSFORM FOR TYPE` and a `DROP TRANSFORM` need it, a routine by the element type (an array written by the key of its element), so `integer[]` meets the `integer` transform. A domain cannot be resolved there and adds no edge. A transform on a user type needs the type through the type names, as every statement does.
- An unknown type in `CREATE | DROP TRANSFORM` or in a routine's `TRANSFORM FOR TYPE` ends the statement after its `UndeclaredType` (`DROP TRANSFORM IF EXISTS` has none, as PostgreSQL skips it). `extract` puts a transform after its function.

**Generate** (PGC-02-9; `migration/transforms.ts`, `model/transform-order.ts`, `model/transform-statements.ts`). `CREATE TRANSFORM FOR t LANGUAGE l (FROM SQL WITH FUNCTION f(internal), TO SQL WITH FUNCTION g(internal))` writes each element only when the model holds it. A changed `postgresql:fromSql` or `postgresql:toSql` is `CREATE OR REPLACE TRANSFORM` (the comment is kept); a changed type or language is a drop and a create, as the core diff reports it. A transform is written after its functions and its language and before the routines whose clause names it (`orderWithTransforms`; a declared language that holds a transform is its own step after the functions it names); a transform that stays and names a function the migration recreates is `UnsupportedFunction` (as for languages and access methods). Drops are reversed: `DROP TRANSFORM` follows the routines that name it and precedes the functions it runs (`dropFunctions` in `lower.ts`); a transform whose functions all stay is dropped at the end of phase 9b; a routine that is replaced, not dropped, and names a dropped transform outside a cycle is `UnsupportedFunction`. Never `CASCADE`. **Cycle** (ADR 0073 Decision 6.9; `cycleFunctions`): a function on a dependency cycle through transforms is created without its clause, the transforms follow, and `CREATE OR REPLACE FUNCTION` writes it with the full clause right after the last transform its clause names; when the cycle already exists in the before model and stays, the function is replaced in place with its clause. Down and any drop of the cycle: `CREATE OR REPLACE FUNCTION` without the clause (before definition), then `DROP TRANSFORM`, then `DROP FUNCTION`. `fromDatabaseSchema` writes the same stages, `extract` puts the staged replace in the part of the last transform it names, and `canonicalDatabaseSchema` keeps the list. Models without transforms give the same output as before. **Driver** (`libs/postgresql-driver`): the script allowlist accepts `CREATE [OR REPLACE] TRANSFORM` and `DROP TRANSFORM`; `inspect` reads the `pg_transform` rows that are not extension members and each function's `protrftypes` (stored order, repeats kept) into `postgresql:transforms`; the fingerprint has a `transforms` entry and a `transforms` attribute on functions. Fixtures `transforms-create`, `transforms-replace`, `transforms-drop` and `transforms-cycle` (`tests/fixtures/migrations`, applied natively up and down; the native catalog snapshot compares `pg_transform` and `protrftypes`); tests `tests/transform-migrations.test.ts` and, in the driver, `tests/transforms.native.test.ts` (inspect, fingerprint, a migration that creates, replaces and drops a transform, extract with a cycle).

**Known limits.** (1) `DROP EXTENSION` of an extension whose language has transforms drops them (PGC-09-5). (2) `ALTER TYPE … RENAME` and `ALTER EXTENSION … SET SCHEMA` of a transform's type do not follow into the transforms yet. (3) A transform whose function is an overload of the same name and a single `internal` argument is found by the name and schema only. (4) The `data type x is a pseudo-type` message names the type as resolved, where PostgreSQL names it as written (a schema that was not written appears for a user type outside `public`). (5) `DROP TRANSFORM` takes one type, as PostgreSQL does.

**Breaking changes.** `TRANSFORM FOR TYPE` in a routine is modelled instead of `NotModelledYet`; `CREATE | DROP TRANSFORM` parse; `FunctionDependentKind` gains `transform` and `FunctionDependent` gains `transform`; `Structure` gains `transforms`; `SchemaKey.kind` of PostgreSQL gains `transform`; the `Expected …` list of unsupported statements names `TRANSFORM`.

Tests: `tests/transforms.test.ts`, `tests/native/transforms.ts`.

## Conversions (ADR 0073 Decisions 5.4–5.6; PGC-02-7, PGC-02-9)

**Parse** (`codecs/conversion.ts`; tags `CreateConversion`, `AlterConversionOwner`, `AlterConversionRename`, `AlterConversionSetSchema`, `DropConversion`, under the keys `CONVERSION` (with `DEFAULT`), `ALTER_CONVERSION` and `DROP_CONVERSION`). `CREATE [DEFAULT] CONVERSION [s.]name FOR 'src' TO 'dst' FROM [s.]f` keeps the encodings as written (`source`, `destination`) and the function as a name; `ALTER CONVERSION … RENAME TO | OWNER TO role | SET SCHEMA s` (role words stay words); `DROP CONVERSION [IF EXISTS] [s.]name [CASCADE | RESTRICT]` (`RESTRICT` is not kept).

**Model** (`model/conversions.ts`; core `conversions`, sorted by identity). `{ identity, name, definition }` with `postgresql:for` and `postgresql:to` (canonical encoding names), `postgresql:function` (`{ name, schema }`), `postgresql:default` only when `DEFAULT`, and `postgresql:owner` when `OWNER TO` names a role. The built-in conversions (`builtinConversions()`, all in `pg_catalog`) are not in the model. `fromDatabaseSchema` writes them after the functions (`conversionStatements`: `CREATE [DEFAULT] CONVERSION`, then `OWNER TO` when set) and `sameModel` compares the list.

**Replay** (checked natively in `tests/native/conversions.ts`, PostgreSQL 18.7).

- `CREATE`, in the order of `CreateConversionCommand` and `ConversionCreate`: the schema (`UndeclaredNamespace`), the source then the destination encoding (`encodingName`, so PostgreSQL's aliases; `IncompatibleChange` 42704 `source | destination encoding "x" does not exist`), `SQL_ASCII` on either side (`IncompatibleChange` 42P17 `encoding conversion to or from "SQL_ASCII" is not supported`), the function `f(integer, integer, cstring, internal, integer, boolean)` (`resolveLanguageFunction`: built-in, catalog extension, declared; `UndeclaredFunction` 42883, a result other than `integer` is `IncompatibleChange` 42P17 `encoding conversion function f must return type integer`), the name (`DuplicateConversion` 42710 `conversion "x" already exists`), then, for `DEFAULT`, a default of the pair in the schema, declared or (in `pg_catalog`) built in (`DuplicateConversion` `default conversion for LATIN1 to UTF8 already exists`).
- One default per pair is checked at `CREATE` only (Decision 5.6). `SET SCHEMA` and `RENAME TO` check the name (`DuplicateConversion` `conversion "x" already exists in schema "s"`), so a schema can hold two defaults for one pair. `SET SCHEMA` into the conversion's own schema changes nothing; `RENAME TO` its own name is a duplicate.
- Lookup (`conversionSource`): a qualified name in its schema, an unqualified one in `pg_catalog` first (built-in), then the default schema. `ALTER` of a name that resolves to a built-in conversion is `UndeclaredConversion` `<verb>: conversion "x" is built in, which no schema file declares`; `DROP` of one is `DependentObject` 2BP01 `cannot drop conversion x because it is required by the database system`, also under `IF EXISTS` and `CASCADE` (Decision 5.5). A missing conversion is `UndeclaredConversion` 42704, none under `DROP … IF EXISTS`. A comment stays with its conversion across a rename or a move.
- Cascades. `functionDependents` gains the kind `conversion`: `DROP FUNCTION` of its function is `DependentObject` without `CASCADE`, which drops the conversion (`removeCaller`); `ALTER FUNCTION … RENAME | SET SCHEMA` of the function follows (`followCallers`). `DROP SCHEMA` is `DependentObject` while it holds a conversion; `CASCADE` drops them, and `ALTER SCHEMA … RENAME` requalifies them and their function.
- `schemaDependencies` (ADR 0062 Decision 2): a conversion in a schema other than `public` and `ALTER … SET SCHEMA` need the `schema` key. The function is no key of a document, as for a transform.
- `extract` puts a conversion after its function. Conversions have no data-flow effect.

**Generate** (PGC-02-9; `migration/conversions.ts`, wired in `lower.ts`, `plan.ts` and `encode.ts`). A new conversion is `CREATE [DEFAULT] CONVERSION s.n FOR 'a' TO 'b' FROM s.f` with the canonical encodings (`DEFAULT` only when `postgresql:default` is set), then `ALTER CONVERSION … OWNER TO` when it has an owner, after its function and schema (with the access methods, in `early`). A change of owner alone is `ALTER CONVERSION … OWNER TO role` (`CURRENT_USER` when the owner is removed, as for languages); any other difference (encodings, function, default) is `DROP CONVERSION` and `CREATE`, as is a kept conversion whose function the migration drops and creates. Drops come before every function drop (right after the identity and column drops), so a conversion goes before its function and its schema, and all drops precede the creates of a recreated one. Never `IF EXISTS` or `CASCADE`. `canonicalDatabaseSchema` keeps the list without owners; a created conversion's comment is written after it. Models without conversions give the same output as before. **Driver** (`libs/postgresql-driver`): the script allowlist accepts `CREATE [DEFAULT] CONVERSION`, `ALTER CONVERSION` and `DROP CONVERSION`; `inspect` reads the `pg_conversion` rows of managed schemas that are not extension members (canonical encodings through `pg_encoding_to_char`, the function, the default flag), no longer an unsupported object; the fingerprint has a `conversions` entry with the owner as `role`, and comments on conversions are in its `comments` entry. Fixtures `conversions-create` (one `DEFAULT`, one owner), `conversions-alter` (changed function, changed encodings, owner set and removed) and `conversions-drop`, applied natively up and down; the native catalog snapshot compares the `pg_conversion` rows outside `pg_catalog`. The engine runs the function at creation, so a fixture's function must be the library's own for the encodings.

**Known limits.** (1) The function is not called at creation, as PostgreSQL does, so a function that rejects the encodings is accepted. (2) `ALTER` of a built-in conversion is refused where PostgreSQL accepts it (Decision 5.5). (3) Two defaults for one pair in one schema (Decision 5.6) do not round-trip: `fromDatabaseSchema` writes both `CREATE DEFAULT` and the replay refuses the second, so the model is refused. (4) `ALTER EXTENSION … ADD | DROP CONVERSION` and `COMMENT ON CONVERSION` keep their status. (5) `OWNER TO` stores the role as written; role setup belongs to the roles roadmap.

**Breaking changes.** `CREATE [DEFAULT] | ALTER | DROP CONVERSION` parse and replay; the driver no longer refuses a conversion (`Unsupported live schema object conversion`) and reads it; `MigrationOperation` gains `CreateConversion`, `AlterConversion` and `DropConversion`; `FunctionDependentKind` gains `conversion` and `FunctionDependent` gains `conversion`; `Structure` gains `conversions`; `LanguageFunctionShape` gains `display` and `resultMessage`; the `Expected …` list of unsupported statements names `CONVERSION`.

Tests: `tests/conversions.test.ts`, `tests/native/conversions.ts`, `tests/conversion-migrations.test.ts` and, in the driver, `tests/conversions.native.test.ts` (inspect, fingerprint, a migration that creates, changes and drops a conversion, extract).

## Operators (ADR 0073 Decisions 3.1, 3.2; PGC-03-2)

**Parse** (`codecs/operator.ts`). `CREATE OPERATOR [schema.]name (FUNCTION | PROCEDURE = f, LEFTARG, RIGHTARG, COMMUTATOR, NEGATOR, RESTRICT, JOIN, HASHES, MERGES)`; `ALTER OPERATOR name (left | NONE, right)` with `OWNER TO`, `SET SCHEMA` or `SET (RESTRICT | JOIN = f | NONE, COMMUTATOR, NEGATOR, HASHES, MERGES)`; `DROP OPERATOR [IF EXISTS] name (left | NONE, right) [, …] [CASCADE | RESTRICT]`. `COMMUTATOR` and `NEGATOR` take `op` or `OPERATOR(schema.op)`, written back as `OPERATOR(…)` only when qualified. Operand types are `{ type }` nodes, where the replay resolves type names. `(type, NONE)`, a single type and `NONE, NONE` are parse errors. Planner decisions: (1) `PROCEDURE` prints as `FUNCTION`, and the obsolete `SORT1`, `SORT2`, `LTCMP` and `GTCMP` read as `MERGES`, as `DefineOperator` treats them (checked natively: `oprcanmerge`). (2) An unknown attribute, `HASHES = value` and an attribute `ALTER` cannot change are parse errors: PostgreSQL warns and ignores the first, and invariant 2 forbids a generic option list.

**Model** (`model/operators.ts`; core `operators`, sorted by key). Identity: schema, name, `left` (absent for a prefix operator) and `right` as model types. Definition, defaults absent: `postgresql:function`, `postgresql:commutator`, `postgresql:negator`, `postgresql:restrict`, `postgresql:join` (`{ name, schema }`; the types of a commutator are swapped and those of a negator are the same), `postgresql:hashes` and `postgresql:merges` when true, `postgresql:owner`. Planner decision (3): a shell operator (`oprcode = 0`) is an entry without `postgresql:function`. The built-in operators and those of declared catalog extensions are not in the model. `operatorKey` is local to the module because core does not export its own.

**Replay** (`createOperator`, `alterOperator`, `dropOperator` in `database.ts`; checked in `tests/native/operators.ts`, PostgreSQL 18.7). `CREATE`, in the engine's order: schema (`UndeclaredNamespace`), no `FUNCTION` (42P13), no types or `LEFTARG` alone (42P13, with the detail `Postfix operators are not supported.`), types, the function with the operand types (`UndeclaredFunction` 42883), the estimators with their signatures (`internal, oid, internal, integer` and `internal, oid, internal, smallint, internal`, result `float8`: 42883, or `IncompatibleChange` 42P17), `OperatorValidateParams` (only binary operators have commutators, join selectivity, merge and hash; only boolean ones have negators, estimators, merge and hash: 42P13), then `DuplicateOperator` 42723. The link target is looked up in the creation namespace (`public`, or the schema written), not in the schema of the operator; a missing one is made as a shell. The target points back at the operator unless it points elsewhere (42P13, `commutator operator x is already the commutator of operator y`); an operator that is its own negator is refused. A shell that a `CREATE` completes keeps the links other operators gave it, and a link written to another operator is refused. `ALTER … SET`: estimators may be set, changed or `NONE`; `HASHES` and `MERGES` may be set again; `COMMUTATOR` and `NEGATOR` must name a full operator (a missing one is `UndeclaredOperator`, a shell `operator is only a shell`), and one already set to another operator is 42P13. `SET SCHEMA` into a schema that has the operator is `DuplicateOperator` (the engine fails on its unique index, 23505); links follow. `DROP` of a missing operator, of one in a schema that does not exist, or with a missing schema is `UndeclaredOperator` 42883 (`operator does not exist: integer === integer`); a missing type is `UndeclaredType` and, with `IF EXISTS` and one operator, skips it; a built-in or extension operator is `DependentObject`. Dropping an operator clears the links that point to it; a shell it leaves stays. Dependencies: `functionDependents` has the kind `operator` for the function and the estimators; `DROP FUNCTION` is `DependentObject` without `CASCADE`, which drops the operator (`removeCaller`); `ALTER FUNCTION` `RENAME` and `SET SCHEMA` follow (`followCallers`); `typeUsers` lists operators by operand type and `DROP TYPE` uses `RESTRICT`/`CASCADE`; `DROP SCHEMA` and `ALTER SCHEMA … RENAME` hold and requalify them. `fromDatabaseSchema` writes each operator with its present keys after the functions and types, then `ALTER OPERATOR … OWNER TO`; a shell has no statement and a model that holds one no full operator names is refused by `sameModel`. `schemaDependencies` has the kind `operator` (declared by `CREATE`, shells included; needed by `ALTER` and `DROP`), and `UndeclaredOperator` is treated like `UndeclaredLanguage` in script diagnostics. `extract` puts operators with the functions. Decision 15.2 (b) does not list operators, so a name that resolves nowhere is `UndeclaredOperator` even with an unlisted extension declared.

**Known limits.** (1) Planner decision (4): a shell that no full operator names is refused by the round-trip check, as PostgreSQL has no statement that creates a shell alone. (2) The function is not called. (3) A built-in or extension operator is no object of a schema file: `ALTER OPERATOR` of one is `UndeclaredOperator` where PostgreSQL accepts it, and a `COMMUTATOR` or `NEGATOR` that names one in the creation namespace is refused (PostgreSQL would update its catalog row). (4) `ALTER OPERATOR … SET (COMMUTATOR = x)` on a prefix operator is refused with `only binary operators can have commutators`; PostgreSQL fails with XX000 `cache lookup failed for type 0`. (5) `DROP OPERATOR IF EXISTS` with several operators and a missing type reports the type. (6) `OWNER TO` with a role setup keeps its status (the three `OWNER TO` probes are blocked by the role setup). (7) `DROP` and `ALTER` effects on stored expressions that use an operator are in "Dependencies"; `diff`, `generate` and the driver are in "Generate and driver".

**Breaking changes.** `CREATE | ALTER | DROP OPERATOR` parse and replay; `FunctionDependentKind` gains `operator` and `FunctionDependent` gains `operator`; `OPERATOR(schema.op)` of a schema other than `pg_catalog` is typed and refused when nothing matches (it was untyped); `Refusal` and `ExpressionProblem` gain `UndeclaredOperator`; `operatorResult` and `nullifResult` take the model's operators; `Structure` gains `operators`; `TypeUser` gains `operator`; the `Expected …` list of unsupported statements names `OPERATOR`.

**Typing** (PGC-03-3; `operatorCall` in `type-resolution.ts`, `operatorType` and `operatorCandidates` in `query-result-types.ts`). There is one helper: the candidates are the built-in operators, then the `ExtensionOperator`s of the declared catalog extensions and the declared operators named like the call, in the written schema or in `public` (what the search path holds), through the `resolve`/`select` of functions. A candidate of the same signature as a built-in one is hidden by it. The result is the one of the operator's function (built-in, an extension's or declared); an operand type the model cannot write is `any` and a result it cannot give is untyped. A shell is a candidate like another, as in `OpernameGetCandidates`; when it is the one picked the call is `UndeclaredOperator` (42883) `operator is only a shell: integer ==== integer`, with the schema before the name when written (`OPERATOR(public.====)`), as `make_op` words it (native: `tests/native/operators.ts`). `OPERATOR(schema.op)` looks in that schema alone (`pg_catalog`: the built-in ones). Planner decision (1): a call that matches nothing is refused (`UndeclaredFunction` `operator does not exist`) unless a declared extension is not in the catalog (`declaresUnlistedExtension`), whose operators the model cannot hold; the PGE-06-3 reason (any declared extension) holds only for those. A refusal is not told while a declared candidate has an operand type the dialect does not know (as for functions). Views, defaults, `CHECK`s, generated columns, index expressions and routine bodies type through the same helper, so they replay with declared operators. `NULLIF` resolves its `=` through the same candidates.

**Data flow** (PGC-03-3; `data-resolution.ts`, `data-flow-values.ts`). Without typing the operands (sound before exact): every declared operator of the written name and arity that is visible (the written schema, or `public`) is a possible call. `runCalls` finds the operators in the statement and in what it runs (views, defaults, `CHECK`s, domains), and the declared function of each joins the calls of the volatile-call rule (ADR 0061 Decision 8.2): a volatile one gives `sideWrites: "every table"`. A condition whose comparison has a declared operator of that name and arity visible is an `OpaqueCondition` over its reads, a `||` value is `Opaque`, and `comparesAsKey` refuses the expression; the rest (`IN`, `BETWEEN`, `LIKE`, quantified forms) were opaque already. Planner decision (2): built-in and catalog-extension operators keep their lowering, so the flows and migrations of schemas without declared operators do not change; a declared `=` for some types makes every `=` of the schema opaque (the cost of not typing). Known limit: unlike a call of a declared function, an operator does not make the statement read `"every table"` (the condition is opaque instead), so a function body that reads other tables is not followed through an operator.

**Dependencies** (PGC-03-4; `operatorDependents` and `storedExpressions` in `model/function-calls.ts`, `dropOperators` in `model/alterations.ts`, `followOperatorUses` in `model/alter-function.ts`). PostgreSQL records a normal dependency of a stored expression on each operator it uses (`pg_depend` on `pg_operator`). `storedExpressions` is the one walk over the objects that hold expressions (view and materialized view queries, `CHECK`s, defaults, generated columns, index expressions and predicates, partition keys, domain `CHECK`s and defaults, trigger `WHEN`, policies, statistics, rules, argument defaults and SQL-standard bodies); `functionDependents` and `operatorDependents` read it. Without typing the operands (sound before exact), a use reaches every declared operator of its name and arity that is visible, as a call reaches every overload (nodes: prefix and infix operators, `OPERATOR(s.op)`, `op ANY | ALL`, `IN`, `IS DISTINCT FROM`, `NULLIF` as `=`).

- `DROP OPERATOR` with a dependent is `DependentObject` (2BP01), `cannot drop operator ===(integer,integer) because other objects depend on it (view public.v depends on operator ===(integer,integer))`; PostgreSQL's message is the first part, its detail the parenthesis. `CASCADE` drops the views, the default, the `CHECK`, the index and the generated column (`dropOperators`, through `removeCaller` as for functions), and the routines whose body uses it (`dropFunctions` with `CASCADE`). `DROP FUNCTION … CASCADE` of an operator's function drops the operator through the same path, and then its dependents.
- `ALTER OPERATOR … SET SCHEMA` rewrites the stored uses (`followOperatorUses`, the walk of `followCallers`): a use is written `OPERATOR(schema.op)` unless the new schema is `public`, where the plain form stays or returns, as `pg_get_viewdef` and `pg_get_expr` print it. A use whose name a built-in operator or another declared one of the same arity also has cannot be told apart: `NotModelledYet`, the move is refused.
- `schemaDependencies` adds nothing for a use in an expression: it keys operators by operand types, which untyped expressions do not give, and function calls need no document either; the order of the statements places them.

**Known limits (dependencies).** (1) A use counts as a dependent of every declared operator of its name and arity, so a built-in use of a name a declared operator shares (`a + b` over integers, with a declared `+` for text) refuses `DROP OPERATOR`, where PostgreSQL does not. (2) Uses in `BETWEEN` (`>=`, `<=`) and `LIKE`/`SIMILAR TO` (`~~`) are not found, and an extension's operator of a declared one's name is not told apart in `SET SCHEMA`. (3) `CASCADE` does not drop a domain's constraint or default, or a partition key, that uses the operator (`DependentObject`, as for functions). (4) `DROP SCHEMA … CASCADE` and `DROP TYPE … CASCADE` drop the operators they hold without their dependents. `FunctionDependentKind` gains `partition key`, so a partition key that calls a function now depends on it too.

**Generate and driver** (PGC-03-7; `migration/operators.ts`, `operatorOperations`; hooks in `migration/lower.ts`; `libs/postgresql-driver`). Operators are created after the functions and types they name and dropped before them, after their dependents; models without operators give the same output as before.

- _Creates:_ `CREATE OPERATOR` with each `postgresql:` key present, then `ALTER OPERATOR … OWNER TO` when owned (`operatorStatements`), in model order, after the functions (one that reads relations is created last, and so is its operator). A shell is never written alone: a `COMMUTATOR` or `NEGATOR` clause of a full operator creates it, and a shell that becomes full is completed by `CREATE OPERATOR`.
- _In place_ (PostgreSQL 18.7, `AlterOperator`; checked natively by `operators-alter`): `ALTER OPERATOR … SET (RESTRICT, JOIN)` set, changed or `NONE`; `COMMUTATOR`, `NEGATOR`, `HASHES`, `MERGES` from unset to set; `OWNER TO` (`CURRENT_USER` when removed). A link is held on both operators, so the changes are compared with what the drops leave (`DROP OPERATOR` clears the links that point to it) and what the creates link back (`CREATE OPERATOR … COMMUTATOR = x` sets the link of `x`): a link another statement makes is not written again. Any other change (the function, a link that changes or goes, `HASHES` or `MERGES` removed, a full operator that becomes a shell, a schema move, which is another identity) is `DROP OPERATOR` then `CREATE OPERATOR`, and so are the operators whose link it clears and sets again.
- _Dependents:_ an operator dropped or recreated is "gone" like a function in `lower.ts`: its views, indexes, `CHECK` constraints, defaults, generated columns, triggers, rules, policies and statistics (`operatorDependents`, keyed by operator key) are dropped before it and written again after it, and `FunctionDependentsRebuilt` names them. A domain constraint or default, a function argument default or SQL body and a partition key that use it are `UnsupportedFunction` (`… change them in separate migrations`): the operator is dropped before the functions, so these could not be rebuilt around it.
- _Refusals_ (`UnsupportedFunction`): a kept operator whose function or estimator the migration recreates (`… recreates before it can change the operator; change them in separate migrations`), as for languages and transforms; and, planner decision, a shell of the target that no operator written in the same migration creates, with the message that PostgreSQL has no statement that creates a shell alone (`fromDatabaseSchema` and the round-trip check keep such a model from being written, so only a model read from a database reaches it). Never `IF EXISTS` or `CASCADE`.
- _Model:_ `canonicalDatabaseSchema` keeps `operators` without owners; `CreateOperator` is a created comment slot (`COMMENT ON OPERATOR` is modelled, PGC-09-3). `extract` writes an operator in the category of its function (`5-functions`, `9-late-functions`).
- _Driver:_ the script allowlist takes `CREATE`, `ALTER` and `DROP OPERATOR` (and the class and family forms, PGC-04-6); `inspect` reads the `pg_operator` rows of managed schemas that no extension owns, shells included (`oprcode = 0`), into this model (operators are no longer an unsupported live object); the fingerprint has an `operators` entry (`laterEntries`: older history rows lack it) with operands, function, links, estimators, flags and the owner; units and omissions follow `pg_depend`.
- _Known limits:_ an operator whose operand type the model cannot hold is left out of the inspected model, as for transforms. The warning for a rebuilt dependent reuses the code `FunctionDependentsRebuilt`.
- _Tests:_ `tests/operator-migrations.test.ts`; the fixtures `operators-create`, `-alter` and `-drop` applied natively up and down (`catalogSnapshot` has the `pg_operator` rows); `libs/postgresql-driver/tests/operators.native.test.ts`.

Tests: `tests/operators.test.ts` (codec, replay, dependencies, round trip, typing and shell refusals), `tests/data-flow.test.ts` (volatile operator function, opaque condition), the `declared operators` group of `tests/fixtures/query-result-cases.ts` and `tests/native/operators.ts` (the engine's messages, the shell calls, and the catalog compared with the model for sequences of shells and links) and the corpus entries in `tests/conformance.test.ts`.

## Operator classes and families (ADR 0073 Decision 4; PGC-04-3)

**Parse** (`codecs/operator-class.ts`). `CREATE OPERATOR FAMILY name USING m`; `CREATE OPERATOR CLASS name [DEFAULT] FOR TYPE t USING m [FAMILY f] AS item, …` with `OPERATOR n op [(l, r)] [FOR SEARCH | FOR ORDER BY f]`, `FUNCTION n [(l[, r])] f[(args)]` and `STORAGE t`; `ALTER OPERATOR FAMILY name USING m ADD item, … | DROP OPERATOR | FUNCTION n (l[, r]), …`, `RENAME TO`, `OWNER TO`, `SET SCHEMA`; `ALTER OPERATOR CLASS` with the last three; `DROP OPERATOR CLASS | FAMILY [IF EXISTS] name USING m [CASCADE | RESTRICT]`. The statements share the keys `OPERATOR`, `ALTER_OPERATOR` and `DROP_OPERATOR` with the operator ones (`operatorKinds` picks by the word after `OPERATOR`). An operator is `op` or `schema.op` (PostgreSQL's `any_operator`); a function is a `RoutineReference`; types are `{ type }` nodes. `(l)`, `NONE` and a third type in an `OPERATOR` item are parse errors; `STORAGE` parses in `ADD` and the replay refuses it, as the engine does.

**Model** (`model/operator-families.ts`; core `operatorFamilies`, sorted by key, classes inside sorted). Family definition: `postgresql:operators` and `postgresql:functions` (the loose members of `ALTER … ADD`), `postgresql:owner`. Class definition: `postgresql:type`, `postgresql:default` when true, `postgresql:storage` only when it differs from the type, the members created with the class, `postgresql:owner`. Operator member `{ strategy, operator, left, right, orderFamily? }`; function member `{ support, left, right, function: { schema, name, arguments } }` (no types for an options function); sorted by number, left, right. A class without `FAMILY` uses the declared family of its schema, name and method, or creates it.

**Replay** (`createOperatorFamily`, `createOperatorClass`, `alterOperatorClass`, `dropOperatorClass`; checked in `tests/native/operator-classes.ts`, PostgreSQL 18.7). Order: method (`UndeclaredAccessMethod`; a table method is `WrongObjectKind` with the engine's `access method "heap" is not of type INDEX`), schema, duplicate name, `FAMILY`, `DEFAULT` against the built-in, extension and declared defaults, then the items in order: number range, operator or function lookup, `FOR ORDER BY` family, boolean result, support signatures. A declared index method takes the checks of its handler's built-in method; any other method has no number or signature checks. Duplicates: in one statement, `appears more than once` (`IncompatibleChange`); against the family in `ALTER … ADD`, the same number and types is `DuplicateOperatorFamily` 42710 and the same operator under another number 23505 (`IncompatibleChange`); in `CREATE OPERATOR CLASS … FAMILY` both are 23505. `DROP` of a member that the family lacks is `UndeclaredOperator` or `UndeclaredFunction` (42704). `DROP CLASS` keeps the family, `DROP FAMILY` drops its classes. Decision 14.4: `ALTER` of a built-in or extension class or family and `CREATE OPERATOR CLASS … FAMILY` of such a family are `Undeclared<Kind>`; `DROP` is `DependentObject` with the engine's `required by the database system` or `extension e requires it`. Decision 15.2 (b): with an unlisted extension declared, `ALTER` and `DROP` of a class that resolves nowhere are accepted without effect; families are not listed. `fromDatabaseSchema` writes the families, then the classes (`FAMILY` omitted when the family has the class's schema and name), the loose members as `ALTER OPERATOR FAMILY … ADD`, then the owners; `canonicalDatabaseSchema` keeps the list without owners. `schemaDependencies` has the kinds `operatorFamily` and `operatorClass`; `extract` places them with the operators (late when a member function is).

**Dependencies** (PGC-04-4; ADR 0073 Decision 2.6; `model/operator-family-members.ts`; checked on PostgreSQL 18.7 in `tests/native/operator-classes.ts`, from `pg_depend`). What a member depends on decides what a drop does:

- A **class-owned** member is one `CREATE OPERATOR CLASS` makes a hard dependency of the class and the method's `amadjustmembers` leaves so (`ownershipOf`, `model/operator-family-ownership.ts`, checked in `tests/native/operator-classes.ts`). btree: the operator and the comparison function (1) with the class's input type on both sides, whatever else is cross-type or another support function (sort support, `in_range`, equal image, options, skip support). hash: the operator and function 1 with the input type on both sides; the extended hash function and the options function are the family's. GiST: no operator; consistent (1), union (2), penalty (5), picksplit (6) and same (7) whatever their types; compress, decompress, distance, fetch, options, sort support and translate are the family's. GIN: no operator; extract value (2) and extract query (3); compare, consistent, triconsistent, compare partial and options are the family's. SP-GiST: no operator; functions 1 to 5; compress and options are the family's. BRIN has no `amadjustmembers`: every member, cross-type ones included, is the class's. A declared method follows the built-in method of its handler; any other method keeps the members with the input type on both sides. It depends on its function or operator with `NORMAL` and on the class with `INTERNAL`. `DROP FUNCTION` and `DROP OPERATOR` are `DependentObject` 2BP01 (`operator class c for access method btree depends on function cmp(integer,integer)`; `functionDependents` and `operatorDependents` gain the kind `operator class`, with `family` and `method`). `CASCADE` drops the whole class and its owned members (`removeCaller`); the family stays.
- **Every other member** (a cross-type one, one of `ALTER OPERATOR FAMILY … ADD`, a GiST, GIN or SP-GiST operator, an options function without types, an ordering operator) belongs to the family and depends with `AUTO` on its function, operator, types and sort family. It goes with any of them, with or without `CASCADE`, and no statement is refused for it (`dropLooseMembers`). `DROP OPERATOR CLASS` leaves such members of the class in the family (`withoutClass`).
- `DROP OPERATOR FAMILY` of a btree sort family removes the `FOR ORDER BY` members that name it, from families and classes, and is never refused for them.
- `DROP TYPE` of a class's input or storage type is `DependentObject` (`operator class c for access method btree depends on type t`; `typeUsers` gains the kind `operatorClass`), and `CASCADE` drops the class. A member of a family alone that names the type goes with it. `ALTER TYPE … RENAME | SET SCHEMA` follows into classes and members (`carry`).
- `DROP ACCESS METHOD` drops the method's families, classes and members without `CASCADE`: a family depends on its method with `AUTO`. Indexes still refuse it.
- `DROP SCHEMA` is `DependentObject` while it holds a family (`operator family s.f for access method btree depends on schema s`), or a class of another family; `CASCADE` drops them, and the members of the family alone of a class that goes stay. `ALTER SCHEMA … RENAME` requalifies families, classes and every name in their members. `DROP SCHEMA … CASCADE` now drops the operators of the schema through `dropOperators`, with what depends on them.
- `ALTER FUNCTION … RENAME | SET SCHEMA` and `ALTER OPERATOR … SET SCHEMA` follow into the members (`followFunction`, `followOperator`).
- `DROP EXTENSION` of a catalog extension whose type, function, operator or family a member names: a class that owns such a member (or has the type) is `DependentObject`, `CASCADE` drops it, and the other members go silently.
- `schemaDependencies`: a class or `ALTER OPERATOR FAMILY … ADD` needs the operators and the sort families its members name, as `DROP OPERATOR` needs its operator.

The statements differ from what the planner first expected (a loose member, a sort family and an access method refuse their drop): the engine never refuses them. Index dependents of a class are "Index checks" below.

**Index checks** (PGC-04-5; ADR 0073 Decision 4.3; `model/operator-classes.ts`, `model/operator-class-uses.ts`; the messages and the `pg_index.indclass` / `pg_get_indexdef` comparison are checked on PostgreSQL 18.7 in `tests/native/operator-classes.ts`).

- _Resolution._ A written class of a method is a built-in one (unqualified or `pg_catalog`), a catalog-extension one, a declared one (its schema, or `pg_catalog` then `public`, as the search path gives), or, when a declared extension is not in the catalog, a name recorded as written (Decision 15.2 (b)). Otherwise `UndeclaredOperatorClass` 42704 `operator class "x" does not exist for access method "m"` (the name qualified as written). The codec keeps any optionally qualified name; `ClassScope` (`families`, `unlisted`, `coercible`) carries what replay holds and is threaded as the last argument to `indexExtensionProblems`, `methodViolations`, `indexModel`, `tableConstraintModel`, `excludeProblems`, `partitionKeyModel`, `temporalKeyProblems`, `rangeModel` (`RangeScope.classes`) and `AccessMethodScope.classes`. A declared class that does not take the column type (`IsBinaryCoercible`, the cast table of replay) is `UnsupportedIndexMethodOption` in indexes and exclusions, `IncompatibleChange` in partition keys and range types, with `operator class "c" does not accept data type t`.
- _Defaults._ `defaultOperatorClass`, `extensionColumnDefault`, `isDefaultOperatorClass` and `hasDefaultBtreeClass` see the declared `DEFAULT` classes: a class of exactly the type first, then the built-in and extension defaults, then one the type is binary coercible to (`GetDefaultOpClass`). A written class that is the default is omitted from the model term; another is `opclass`, plus `opclassSchema` when its schema is not `public`. A range type keeps the schema as `postgresql:subtype-opclass-schema`. An index on a declared method needs a class of that method for each column (`declaredMethodClassProblems`); an expression term of such an index is accepted when the method has a declared default.
- _Dependencies_ (native, from `pg_depend`). An index, an exclusion constraint, a partition key and a range type depend on their class, written or default. `DROP OPERATOR CLASS | FAMILY` with `RESTRICT` is `DependentObject` 2BP01 `cannot drop operator class c for access method m because other objects depend on it`; `CASCADE` drops the index, the constraint, the partitioned table (and its partitions) or the range type (`dropClassUses`). A cascade that removes a class (a function, operator, type, extension or schema it needs) drops its users the same way (`removeClassWithUses`). `ALTER OPERATOR CLASS … RENAME | SET SCHEMA` and `ALTER SCHEMA … RENAME` rewrite the terms that name the class (`renameClassUses`).
- _Limits._ A key `WITHOUT OVERLAPS` and an index on a materialized view that rely on a declared default are not found as users of the class (their column types are not read there). A type with no declared binary cast to a class input is not accepted by it where the cast table cannot tell.

**Generate and driver** (PGC-04-6; ADR 0073 Decisions 2.5 and 6.8; `migration/operator-families.ts`, `operatorFamilyOperations`; fixtures `operator-classes-{create,alter,drop}` and `access-methods-index-recreate`, and `migrations-driver-pending/{operator-classes-exclusion,access-methods-exclusion-recreate}` for exclusion constraints, which the driver does not read; `tests/operator-class-migrations.test.ts`; driver `tests/operator-classes.native.test.ts`). The operations `CreateOperatorFamily`, `CreateOperatorClass`, `AlterOperatorClass` and `DropOperatorClass` of `plan.ts` are made from the `operatorFamilies` of the two models, not from the core procedures. Creates follow the operators of phase 8c, so they precede the tables, constraints and indexes that use them; drops follow the indexes and exclusion constraints (phases 4 to 6) and precede the operators and functions: classes in reverse creation order, then the loose members, then the families. In place: the loose members of a family (`ALTER OPERATOR FAMILY … DROP`, then `ADD`) and the owners (`CURRENT_USER` when removed). Any other change of a class, or a class that moves to another family, is a drop and a create; the members a dropped class leaves in a kept family (the ones the family owns) count as loose members, so they are dropped before the class is created again. Every family and class of a recreated declared access method is dropped and created, after `CREATE ACCESS METHOD` (Decision 6.8), with the indexes and exclusion constraints on the method. An index or exclusion constraint that uses a class dropped here (`modelClassUses`, which reads what `DROP OPERATOR CLASS … CASCADE` drops) is dropped and written again with the `FunctionDependentsRebuilt` warning (the class in place of the function); those of a dropped table are dropped first. `UnsupportedFunction` (`… change them in separate migrations`): a kept class or family member that runs an operator or function the migration recreates; a partition key, range type or materialized view index that uses a dropped class; a range type that names a class created in the same migration (types are created before the operators); a class that names a function reading relations (created after the indexes); a loose function member without operand types, which no `DROP` names. Never `IF EXISTS` or `CASCADE`. `CreateOperatorFamily` and `CreateOperatorClass` are created comment slots; `canonicalDatabaseSchema` keeps `operatorFamilies` without owners. `indexSyntax` accepts any access method name other than `btree` (replay checks that it exists) and any class name, so an index on a declared method is written. The driver allows `CREATE | ALTER | DROP OPERATOR CLASS | FAMILY`; `inspect` reads the `pg_opfamily` and `pg_opclass` rows of managed schemas that no extension owns, with the `pg_amop` and `pg_amproc` rows: members with an `INTERNAL` dependency on a class are the class's, the others the family's. Replay keeps every member a `CREATE OPERATOR CLASS` writes inside the class, so `canonicalDatabaseSchema` applies `canonicalMembers` (`model/operator-family-members.ts`) after the shape check: each class keeps the members it owns by the per-method rule of "Dependencies", and the others move to the family's `postgresql:operators` and `postgresql:functions`, deduplicated and sorted as the model sorts them. The inspected model then equals the canonical one, and `fromDatabaseSchema` compares the families of a model and of its replay through the same function. A class can end up with no member and no storage type (a GiST class with operators only): `operatorFamilyStatements` writes it with the loose members of its family whose left type is the class's input type and that the class would not own (`ownershipOf`, `model/operator-family-ownership.ts`), and removes them from the family's `ALTER OPERATOR FAMILY … ADD`. The choice (the planner's, PGC-04-7): PostgreSQL puts such members in the family whichever statement writes them, so the replayed state is the same and the round trip is stable, and skipping the class would lose a class the engine holds. Classes are taken in written order, so the first one borrows them; a class that finds none is refused as before. `operatorFamilyStatements` takes the access methods of the model it writes (`generate` passes the after model's). The classes of index terms and partition keys are read from `pg_index.indclass` (`opclassUser`, `methodUser`); the fingerprint has an `operatorFamilies` entry (`laterEntries`) of family, class, operator and function rows; `extract` covers families and classes; units and omissions follow `pg_depend` (`pg_opfamily` and `pg_opclass` are own units; the two catalogs left `unmodeledCatalogs`). Models without families give the same output as before.

**Known limits.** (1) A built-in or extension class or family cannot be altered or extended (Decision 14.4; PostgreSQL accepts). (2) A class with no member of its own and no storage type (a GiST class with operators only, or one a cascade leaves empty) is written with the loose members of its family that have its input type, and refused only when there are none. The options function of a `CREATE OPERATOR CLASS` has the class's type in the catalog and none in replay (it is the family's either way); the two shapes are not reconciled, so a class with an options function does not round-trip through the driver (open). (3) Dropping a member that a class created is not modelled: only loose members are found. (4) `NONE` operand types of an `OPERATOR` item are not parsed. (5) `diff`, `generate` and the driver are in "Generate and driver".

**Breaking changes.** (PGC-04-5:) an operator class name no longer fails to parse: an unknown one is `UndeclaredOperatorClass` in replay (the parse error `operator class x is not supported` is gone); `isModelClass` accepts any name; `defaultOperatorClass`, `extensionColumnDefault`, `isDefaultOperatorClass`, `indexModel`, `methodViolations` and the others above take the declared classes. `FunctionDependentKind` gains `operator class` and `FunctionDependent` gains `family` and `method`; `TypeUser` gains `operatorClass`; `Structure` gains `accessMethods` and `operatorFamilies`; `DROP OPERATOR CLASS` keeps the members of the family alone in the family; `DROP SCHEMA … CASCADE` drops operators through `dropOperators`. (PGC-04-3:) `CREATE | ALTER | DROP OPERATOR CLASS | FAMILY` parse and replay; `Statement` gains their nodes; `OperatorSource` carries the schema and the result; `canonicalDatabaseSchema` keeps `operatorFamilies`; the report section is covered and modelled except the two `OWNER TO` forms. (PGC-04-7:) `canonicalDatabaseSchema` moves the members a class does not own into the family, so a model with operator families no longer canonicalizes to its replay shape; `operatorFamilyStatements` takes the access methods and writes a class without member of its own with the loose members of its family, instead of refusing it; `operatorFamilyOperations` takes `afterAccessMethods`; `splitClass` follows PostgreSQL's `amadjustmembers` per method (`ownershipOf`), so btree and hash support functions other than the comparison and hash function, GiST, GIN and SP-GiST optional functions and every BRIN member are owned differently: `DROP FUNCTION` of an optional support function now drops its member silently.

## Text search (ADR 0073 Decision 7; PGC-05-3 to PGC-05-6)

Parsers, templates, dictionaries and configurations, and the `regconfig` constants that name them (below), then `diff`, `generate` and the driver ("Generate and driver").

**Parse** (`codecs/text-search.ts`; tags `CreateTextSearchParser | Template | Dictionary` under the key `TEXT`, `AlterTextSearchDictionary | Owner | Rename | SetSchema` under `ALTER_TEXT`, `DropTextSearch` under `DROP_TEXT`). Parser parameters are `START`, `GETTOKEN`, `END`, `LEXTYPES`, `HEADLINE`; template ones `INIT`, `LEXIZE`; each at most once, in any order, as `[s.]function`. An unknown or repeated name, a name without `= value`, and an empty list are parse errors (Decision 7.6; the engine accepts a repeated one, and the last wins). A required parameter that is missing is not a parse error: the AST fields are optional and replay refuses them. A dictionary keeps `template` and its other options as `{ name, value }` in written order. A value is `{ kind: "string" | "number" | "name" }`, so a negative number, a quoted string and a (qualified) name or keyword are written back as read; a `TEMPLATE` written among the options moves first. `ALTER … DICTIONARY (name [= value], …)` keeps a name without a value, which removes the option. `OWNER TO` is for dictionaries only (the engine has no `OWNER TO` for the other two). `DROP` takes a name list, as the engine does.

**Model** (`model/text-search.ts`; core `textSearch`, parsers, then templates, then dictionaries, each by identity). Defaults are absent. Parser: `postgresql:start | gettoken | end | lextypes` and `postgresql:headline` when written. Template: `postgresql:init` when written and `postgresql:lexize`. Each is a `{ name, schema }` reference (`pg_catalog` for a built-in function). Dictionary: `postgresql:template` (`{ name, schema }`), `postgresql:options` (absent when empty; ordered `{ name, value }`) and `postgresql:owner`. An option value is the text of a string constant or of a name (`english` and `'english'` are one value), and a number is `{ number: text }`, because the engine stores a number unquoted and a number option needs a number (`dict_int`'s `MAXLEN`). The built-in objects (`builtinTextSearch*()`, all in `pg_catalog`) and the extension ones (`ExtensionEntry.textSearch`, in the extension's schema) are not in the model. `fromDatabaseSchema` writes the objects after the functions (`textSearchStatements`: parsers, templates, dictionaries, then `OWNER TO`); `sameModel` compares them; `canonicalDatabaseSchema` keeps them without owners.

**Replay** (`createTextSearchFunctions`, `createDictionary`, `alterTextSearch`, `dropTextSearch` in `database.ts`; checked in `tests/native/text-search.ts`, PostgreSQL 18.7). `CREATE PARSER | TEMPLATE`, in the engine's order: the schema (`UndeclaredNamespace`), each function in the order of `parserFunctions` and `templateFunctions` (`resolveLanguageFunction`: built-in, catalog extension, declared, `pg_catalog` first; signatures in `textSearchFunctionShapes`: `start(internal, integer)`, `gettoken(internal, internal, internal)`, `end(internal)` returning `void`, `lextypes(internal)`, `headline(internal, internal, tsquery)`, `init(internal)`, `lexize(internal × 4)`, all returning `internal` otherwise; a missing one is `UndeclaredFunction` 42883 `function f(internal, integer) does not exist`, a wrong result `IncompatibleChange` 42P17 `function f(…) should return type internal`), the required parameters (`IncompatibleChange` 42P17 `text search parser gettoken method is required`, `text search template lexize method is required`), then the name (`DuplicateTextSearchParser | Template | Dictionary` with the engine's `duplicate key value violates unique constraint "pg_ts_parser_prsname_index"` and the like). The engine resolves the functions as it reads the parameters, so a missing function is reported before a missing parameter; the AST has no written order, so with several faults the first in the order above is reported. `CREATE DICTIONARY`: the schema, the template (`textSearchSource`: a qualified name in its schema, an unqualified one in `pg_catalog` then `public`; built-in, declared or of a declared catalog extension; `UndeclaredTextSearchTemplate` 42704 `text search template "x" does not exist`; no `TEMPLATE` is `IncompatibleChange` 42P17 `text search template is required`), the options (below), the name. Options (Decision 7.6): for a built-in template, a name it does not accept is `IncompatibleChange` 22023 with the template's message (`unrecognized simple dictionary parameter: "x"`, `… Snowball …`, `… synonym …`, `… Thesaurus …`, `… Ispell …`) and a missing required one too (`missing Language | Synonyms | DictFile | Dictionary | AffFile parameter`, in the order the template checks them); a declared template without `INIT` takes no option (`IncompatibleChange` 42601 `text search template "t" does not accept options`, as the engine's `DefineTSDictionary` and `AlterTSDictionary` check); a declared template with `INIT` and an extension template are not checked. `ALTER DICTIONARY (…)` applies the changes in order as `AlterTSDictionary` does (the first option of the name goes, one with a value is appended) and checks the result, so `TEMPLATE` is an option name there and `(name)` of an absent option changes nothing. `RENAME TO` and `SET SCHEMA` check the name in the new schema (`DuplicateTextSearch<Kind>` `text search parser "q" already exists in schema "public"`) and the schema (`UndeclaredNamespace`); a move into the own schema does nothing, a rename to the own name is a duplicate; the dictionaries of a renamed or moved template follow it. `DROP` takes a name list, all or none: a missing name is `UndeclaredTextSearch<Kind>` 42704 (none under `IF EXISTS`), a missing schema `UndeclaredNamespace`. Decision 14.4: `ALTER` of a built-in or extension object is `UndeclaredTextSearch<Kind>` `<verb>: text search dictionary "x" is built in | provided by extension e, which no schema file declares`; `DROP` of one is `DependentObject` 2BP01 `cannot drop text search dictionary simple because it is required by the database system` (`… parser "default" …`; `… because extension dict_int requires it`), also under `IF EXISTS` and `CASCADE`. Decision 15.2 (b): while an extension the catalog does not list is declared, a template that resolves nowhere is recorded as written (and its options are not checked), and an `ALTER` or `DROP` of a name that resolves nowhere does nothing.

Dependencies. `functionDependents` has the kinds `text search parser` and `text search template` (the overloads of the signatures above): `DROP FUNCTION` is `DependentObject` (`text search template t depends on function …`), `CASCADE` drops the object (`removeTextSearch`: a template takes its dictionaries); `ALTER FUNCTION … RENAME | SET SCHEMA` follow (`followCallers`). `DROP TEXT SEARCH TEMPLATE` is `DependentObject` while a dictionary names it (`cannot drop text search template t because other objects depend on it (text search dictionary d depends on text search template t)`); `CASCADE` drops the dictionaries. `DROP SCHEMA` is `DependentObject` while it holds one (`CASCADE` drops them, and the dictionaries of a template that goes), `ALTER SCHEMA … RENAME` requalifies them. `DROP EXTENSION` of an extension that provides the template of a declared dictionary is `DependentObject` (`text search dictionary public.d depends on text search template intdict_template`, the engine's own dependency), `CASCADE` drops the dictionary. `schemaDependencies` has the kinds `textSearchParser | Template | Dictionary`, declared by `CREATE` and by `RENAME TO` and `SET SCHEMA` (not needed by `ALTER` and `DROP`: the object may be built in); a non-`public` schema is needed. Script diagnostics treat `UndeclaredTextSearch<Kind>` like `UndeclaredOperator`: an object another document declares is external. `extract` puts a parser or template with the functions it names (after the late functions when one of them is late) and a dictionary after its template. No effect in the data-flow model: these objects hold no rows.

**Configurations and mappings** (PGC-05-4; `tests/text-search.test.ts`, `tests/native/text-search.ts`). Parse: `CREATE … CONFIGURATION c (PARSER = p | COPY = s)` is `CreateTextSearchConfiguration` (`parser`, `copy`; a closed set, each once; a single reserved word such as `default` is a valid name, as `def_arg` reads it); `ALTER … CONFIGURATION` adds `AlterTextSearchMapping` with `action` `add | alter | replace | drop` (`tokens` as folded names, `dictionaries`, or `old` and `new` for `replace`, `ifExists` for `drop`), and `AlterTextSearchOwner` gains `kind` (`dictionary | configuration`); `TextSearchKind` gains `configuration`. Model: `postgresql:parser` (`{ name, schema }`, `pg_catalog.default` for the built-in parser), `postgresql:mappings` (absent when empty; `{ token, dictionaries: [{ name, schema }] }` in token-id order for a parser whose types are known, else in written order) and `postgresql:owner`; configurations sort after dictionaries. Replay (`createConfiguration`, `alterMapping`): the schema, then the parser (`UndeclaredTextSearchParser`) or source (`UndeclaredTextSearchConfiguration`), both `PARSER` and `COPY` (`IncompatibleChange`; the engine's SQLSTATE is 42601, not the 42P17 of Decision 7.6), then the name (`DuplicateTextSearchConfiguration`, `pg_ts_config_cfgname_index`). `COPY` copies the parser and the mappings at the statement: of a built-in configuration from the generated mappings (`builtinMappings`), of a declared one from the model. Token types are checked first (`IncompatibleChange` 22023 `token type "x" does not exist`) against the built-in `default` list, also for a declared parser whose `LEXTYPES` is `prsd_lextype` (`parserTokenTypes`); another parser's types are recorded as written. Then the dictionaries (`UndeclaredTextSearchDictionary`), then the change, as `MakeConfigurationMapping` runs it: `ADD` of a mapped token is `IncompatibleChange` 23505 (`pg_ts_config_map_index`); `ALTER MAPPING FOR` replaces the mapping of a token, mapped or not; `REPLACE` swaps the old dictionary in the listed tokens (all without `FOR`) and does nothing where it is not mapped; `DROP MAPPING` of an unmapped token is `IncompatibleChange` 42704 `mapping for token type "x" does not exist` unless `IF EXISTS`; a repeated token in a list is mapped once (all checked natively). Dependencies: a parser or a dictionary named by a configuration is a dependency (`textSearchUsers`): `DROP` is `DependentObject` (`text search configuration c depends on text search parser p`), `CASCADE` drops the configurations (`removeTextSearch`, also reached by a template, `DROP SCHEMA … CASCADE` and `DROP EXTENSION … CASCADE`); renames and `SET SCHEMA` of a parser or dictionary follow into the configurations. A built-in configuration is copied, never altered or dropped (Decision 14.4). `fromDatabaseSchema` writes `CREATE … (PARSER = p)`, then `ADD MAPPING FOR t, … WITH d, …` for each run of consecutive tokens with the same dictionaries, then `OWNER TO`. `schemaDependencies`: kind `textSearchConfiguration`; a configuration needs its parser and source, a mapping its configuration and dictionaries. `extract` writes a configuration after a late parser, and a mapping after a late dictionary.

**Known limits.** (1) Options of a built-in template are checked by name only: values and files (`StopWords = nosuchfile`, `Accept = 'maybe'`) and a repeated option (`multiple Accept parameters`) are accepted where the engine refuses (shown in the native test). (2) The options of a declared template with an `INIT` function, or of an extension template, are not checked (Decision 7.6). (3) The functions of a template are not run. (4) Built-in and extension objects cannot be altered or dropped (Decision 14.4). (5) The error order of several faults in one `CREATE PARSER | TEMPLATE` follows the order of the parameters in the AST, not the written order. (6) `ALTER TEXT SEARCH DICTIONARY … OWNER TO` stores the role as written (roles are a later roadmap). (7) A parser or template that names a late function (one written after the views) is written before it by `fromDatabaseSchema`. (8) The engine does not pin the built-in configurations: it drops `english` and the others (it refuses the built-in dictionaries, templates and parser), and it alters them; replay refuses both (Decision 14.4), shown in the native test. (9) A parser whose `LEXTYPES` function is not `prsd_lextype` has token types recorded as written, so a misspelt one is not caught and the mappings keep the written order. (10) A configuration that names a dictionary an extension provides is not a dependency of that extension: `DROP EXTENSION` does not see it. (11) `COPY` of a configuration when an extension the catalog does not list is declared is refused (`IncompatibleChange`), as its parser and mappings are unknown. (12) A constant passed by name (`config => 'x'`) or through `VARIADIC` is not read; nor is an implicit conversion of a text value other than a constant. (13) A dependency of a call that several overloads take differently is counted without the types (over-reported); the same call blocks a rename or move (`NotModelledYet`). (14) A routine body in another language is not read.

**Breaking changes.** `CREATE | ALTER | DROP TEXT SEARCH PARSER | TEMPLATE | DICTIONARY | CONFIGURATION` parse and replay (they were `Expected …` parse errors); `FunctionDependentKind` gains `text search parser` and `text search template` and `FunctionDependent` gains `textSearch`; `Structure` gains `textSearch`; `LanguageFunctionShape` is used for the parser and template signatures; the `Expected …` list of unsupported statements names `TEXT`. `AlterTextSearchOwner` gains `kind`; `TextSearchKind` gains `configuration`; the codes `UndeclaredTextSearchConfiguration` and `DuplicateTextSearchConfiguration` are emitted by PostgreSQL replay, the first and `UndeclaredTextSearchDictionary` also for an unknown `regconfig` or `regdictionary` constant; `ExpressionProblem` has those two codes; `functionResult` takes a callback for the resolved parameters.

**Constants and dependencies** (PGC-05-5; `model/text-search-uses.ts`, checked natively on 18.7). A string constant names a configuration or dictionary when it is cast to `regconfig` or `regdictionary` (`::`, `CAST`, `regconfig 'x'`) or is an unnamed argument of a call where the resolved parameter is one (`to_tsvector`, `ts_lexize`, `json(b)_to_tsvector`, built-in or declared functions). `queryResultTypes` checks it (`checkTextSearchName`; `functionResult` reports the resolved parameter types, and where the viable candidates agree when it cannot pick one), so every stored expression, view and default is checked: the name is read as `regconfigin` does (`writtenTextSearchName`: folded unless quoted, optional schema, a number or a name of another catalog is not read) and resolves as `textSearchSource` does (`pg_catalog` then `public`; built-in, declared, catalog extension); otherwise `UndeclaredTextSearchConfiguration | Dictionary` 42704 `text search configuration "nocfg" does not exist`, also for a schema that does not exist (the engine's message). Not checked: a computed value, the one-argument forms that read `default_text_search_config`, an unlisted extension (Decision 15.2 b). Dependencies: `textSearchDependents` (`model/function-calls.ts`) walks the stored expressions of `storedExpressions`, without typing the call, so an argument counts when a candidate of the name takes the type there (sound before exact). `DROP TEXT SEARCH CONFIGURATION | DICTIONARY` (and a template or parser that takes them along) is `DependentObject` 2BP01 `cannot drop text search configuration c because other objects depend on it (view public.v depends on text search configuration c)`; `CASCADE` drops the view, index, default, check, generated column and the routines whose body names it (`dropTextSearchUses`, as `dropOperators`); a domain's constraint or default and a partition key refuse and say so. `RENAME TO` and `SET SCHEMA` rewrite the constants (`followTextSearchUses`) to the text the engine prints: the name, qualified (`s.d`) unless its schema is `public` or `pg_catalog`; a call whose candidates differ at that argument is `NotModelledYet`. `schemaDependencies` has a need for the key of every non-built-in name a statement's expressions spell in a cast or in a call of a built-in function (a call of a declared function is not read). Built-in names add no need, no dependency and no change to the model.

**Generate and driver** (PGC-05-6; ADR 0073 Decisions 2.5 and 7; `migration/text-search.ts`, `textSearchOperations`; fixtures `text-search-{create,alter,drop}`; `tests/text-search-migrations.test.ts`; driver `tests/text-search.native.test.ts`). The operations `CreateTextSearch`, `AlterTextSearch` and `DropTextSearch` of `plan.ts` are made from the `textSearch` lists of the two models. Creates follow the functions (so a parser or template function is created first), in the order parsers, templates, dictionaries, configurations with their mappings, and precede the views, defaults, generated columns, indexes and `CHECK`s that name them; drops are the reverse and follow those dependents. A text search drop goes after phase 7 `DropTables` (a dropped table's generated column, index or default may name the object) and before the function drops of phase 7c (review fix PGC-05-7; fixtures `text-search-drop-table` and `text-search-recreate-drop-table`). In place: dictionary options (`ALTER TEXT SEARCH DICTIONARY (name = value | name)`: what follows the common start of the two lists is removed by name and set again, as `AlterTSDictionary` removes the first option of a name and appends the new one), configuration mappings (`DROP`, then `ALTER`, then `ADD MAPPING`, tokens with the same dictionaries in one statement) and the owner of a dictionary or configuration (`CURRENT_USER` when removed). Any other change (functions of a parser or template, the template of a dictionary, the parser of a configuration, a rename, a schema move) is a drop and a create, which takes along what is built on the object: the dictionaries of a template, the configurations of a parser, and the configurations whose mappings name a dictionary that goes (PostgreSQL refuses `DROP` without `CASCADE`, and the migration never writes it). A mapping change that cannot be reached in place (a parser whose token order is unknown would place an added token last) is a drop and a create too. A configuration or dictionary that goes is "gone" like a recreated function: the views, indexes, `CHECK`s, defaults and generated columns whose `regconfig` or `regdictionary` constants name it (`textSearchDependents`, `namedTextSearchKeys`) are dropped before and written again after, with the `FunctionDependentsRebuilt` warning; a domain constraint or default, a function body or argument default and a partition key that name it are `UnsupportedFunction` (`… change them in separate migrations`), as is a kept parser or template whose function the migration recreates. Never `IF EXISTS` or `CASCADE`. `CreateTextSearch` is a created comment slot (`COMMENT ON` is PGC-09); `canonicalDatabaseSchema` keeps `textSearch` without owners; `extract` writes the objects after their functions. Driver: see `libs/postgresql-driver/DEVELOPMENT.md`. Models without text search objects give the same output as before.

Tests: `tests/text-search.test.ts`, `tests/text-search-migrations.test.ts` and `tests/native/text-search.ts`.

## Foreign data (ADR 0073 Decision 8; PGC-06-2 to PGC-06-4)

Wrappers, servers and user mappings, then `diff`, `generate` and the driver ("Generate and driver"). Foreign tables are in "Foreign tables".

**Parse** (`codecs/foreign-data.ts`; tags `CreateForeignDataWrapper` under the key `FOREIGN`, `AlterForeignDataWrapper | Owner | Rename` under `ALTER_FOREIGN`, `DropForeignDataWrapper` under `DROP_FOREIGN`, `CreateServer`, `AlterServer | Owner | Rename`, `DropServer` under `SERVER`, `ALTER_SERVER`, `DROP_SERVER`). `HANDLER h | NO HANDLER` and `VALIDATOR v | NO VALIDATOR` are read in either order, each pair once, and written handler first; `ALTER` needs at least one clause, `OPTIONS`, `OWNER TO` or `RENAME TO`, and `ALTER SERVER` one of `VERSION`, `OPTIONS`, `OWNER TO` or `RENAME TO`. `VERSION NULL` is kept (`versionNull`) and clears the version. `DROP` takes a name list; `RESTRICT` is read and not kept. The option lists are `codecs/options.ts`, the one copy that user mappings and foreign tables reuse: a create list is `OPTIONS (name 'value', …)` (`CreateOption`), an alter list `OPTIONS ([ADD | SET | DROP] name ['value'], …)` (`AlterOption`; `DROP` has no value, a bare `name 'value'` is read as and written `ADD`; `add`, `set` and `drop` are actions only before a name, so `set 'x'` is an option named `set`). Names are `ColLabel`.

**Model** (`model/foreign-data.ts`; core `foreignData`, wrappers then servers, each by name). Wrapper: `postgresql:handler` and `postgresql:validator` as `{ name, schema }` when set, `postgresql:owner`. Server: `postgresql:wrapper` as `{ name }`, `postgresql:type` and `postgresql:version` when written, `postgresql:owner`. The core `options` are in written order (absent when empty); `SET` keeps an option's place, `DROP` then `ADD` moves it last. The wrappers of catalog extensions (`ExtensionEntry.foreignDataWrappers`) are not in the model. `fromDatabaseSchema` writes wrappers after the functions they name (after the late functions when one of them is late), then servers, each with its `OWNER TO` (`foreignDataStatements`); `sameModel` compares them; `canonicalDatabaseSchema` keeps them without owners.

**Replay** (`createWrapper`, `alterWrapper`, `dropWrappers`, `createForeignServer`, `alterForeignServer`, `dropServers` in `database.ts`; checked in `tests/native/foreign-data.ts`, PostgreSQL 18.7, the order of `foreigncmds.c`). `CREATE FOREIGN DATA WRAPPER`: the name (`DuplicateForeignDataWrapper` 42710), the handler (`resolveLanguageFunction` with `fdw_handler` and no argument: `UndeclaredFunction` 42883 `function h() does not exist`, `IncompatibleChange` 42809 `function h must return type fdw_handler`), the validator (`(text[], oid)`, any result), the options. `CREATE SERVER`: the name (`DuplicateServer`; under `IF NOT EXISTS` an existing server is skipped, `IgnoredIfNotExists` when the new one differs, nothing when it is the same), then the wrapper (`serverWrapper`: declared, a declared catalog extension's, recorded as written while an extension the catalog does not list is declared (Decision 15.2 (b)), else `UndeclaredForeignDataWrapper` 42704), the options. Options (`applyOptions`, `transformGenericOptions`): a name twice in a create list and `ADD` of a present name are `IncompatibleChange` 42710 `option "a" provided more than once`; `SET` and `DROP` of a missing name are `IncompatibleChange` 42704 `option "a" not found`; the actions apply in order. `ALTER`: the object (`UndeclaredForeignDataWrapper | UndeclaredServer`), the functions, the options. `RENAME TO` is a duplicate when the new name exists, the servers of a renamed wrapper follow. `DROP` takes a name list, all or none; a missing name is `Undeclared…` (none under `IF EXISTS`); a wrapper with servers is `DependentObject` 2BP01 `server s depends on foreign-data wrapper w`, `CASCADE` drops them (`removeWrapper`, `removeServer`: the hooks for user mappings and foreign tables).

**External publications, wrappers and servers** (PGC-11-3, ADR 0073 Decision 17.2; `DeclareExternalPublication`, `DeclareExternalForeignDataWrapper` and `DeclareExternalServer` in `codecs/declare-external.ts`, dispatched by `DECLARE_PUBLICATION`, `DECLARE_FOREIGN` and `DECLARE_SERVER`; `DECLARE EXTERNAL FOREIGN TABLE` keeps `… is not supported yet`). The AST is `{ _tag, name }`. Replay (`declareExternalPublication`, `declareExternalForeignData`, `refuseExternal` in `database.ts`): the replay's `externalPublications` and `externalForeignData` lists, seeded like the other externals (`model/seeded-externals.ts`: a managed object of the name hides the seeded one, a declaration of the document shadows it) and written to `externals.publications` and `externals.foreignData`. A declaration of a name that a managed object or a catalog extension's wrapper already provides is `Duplicate<Kind>` with PostgreSQL's message and is not recorded, so `validateDatabase` never sees both; a `CREATE` of a declared name gets the same, and `CREATE SERVER IF NOT EXISTS` of one is `IgnoredIfNotExists` (nothing of the external is known, so it cannot be the same). Two declarations of one name stay in the lists for `DuplicateExternal`. `wrapperSource` has the source `external`, so `CREATE SERVER … FOREIGN DATA WRAPPER`, and `serverKnown` for `CREATE FOREIGN TABLE`, the user mappings and `IMPORT FOREIGN SCHEMA`, resolve to them; each reports the use (`uses.foreignData`). Every other statement is refused with the `Undeclared<Kind>` code and `<verb>: <kind> "<name>" is external, which another tool owns` (`ALTER`, `DROP` also under `IF EXISTS`, every `ALTER PUBLICATION` form but the table ones (PGC-11-4), a rename onto the name is a duplicate); `COMMENT ON` and `SECURITY LABEL ON` give `ExternalObjectComment` (`model/comments.ts`, which `ALTER EXTENSION … ADD | DROP` reads, `model/extension-members.ts`). `externalStatements` writes wrappers, then servers, then publications, each by name, after the other externals. Native: `valid-external/external-foreign-data` (setup creates the wrapper, server and publication; not run in the sandbox of PGC-11-3, which cannot start the embedded server).

Decision 14.4: a wrapper of a declared catalog extension (`file_fdw`, `postgres_fdw`) is not an object of a schema file. `CREATE FOREIGN DATA WRAPPER` of its name is a duplicate; `ALTER` is `UndeclaredForeignDataWrapper` `… is provided by extension file_fdw, which no schema file declares`; `DROP` is `DependentObject` `cannot drop foreign-data wrapper file_fdw because extension file_fdw requires it`, also under `IF EXISTS` and `CASCADE`. A server on such a wrapper makes `DROP EXTENSION` `DependentObject` (`server s depends on foreign-data wrapper file_fdw`) and `CASCADE` drops it (`extensionServers`).

Dependencies. `functionDependents` has the kind `foreign-data wrapper` (the overload without arguments for the handler, `(text[], oid)` for the validator; `isWrapperFunction`): `DROP FUNCTION` is `DependentObject` (`foreign-data wrapper w depends on function …`), `CASCADE` drops the wrapper and its servers; `ALTER FUNCTION … RENAME | SET SCHEMA` follow. `sameTypes` reads `text[]` for a declared array, an extension signature and the catalog's `_text`. `schemaDependencies` has the kinds `foreignDataWrapper` and `server`, declared by `CREATE` and `RENAME TO`, a server needing its wrapper. Script diagnostics treat `UndeclaredForeignDataWrapper | UndeclaredServer` as external when another document declares the name. `extract` puts a wrapper after its functions and a server with its wrapper. No effect in the data-flow model yet: these objects hold no rows (foreign tables are PGC-07).

**User mappings** (PGC-06-3; `CreateUserMapping`, `AlterUserMapping`, `DropUserMapping` under the keys `USER`, `ALTER_USER`, `DROP_USER`). `FOR` takes a role name or `USER`, `CURRENT_ROLE`, `CURRENT_USER`, `SESSION_USER` or `PUBLIC`, kept as words in the AST (the name `public` reads as `PUBLIC`, as in PostgreSQL); `ALTER` needs `OPTIONS`; `DROP` has no `CASCADE`. Model: core `foreignData` entries of kind `userMapping`, after the servers, with `role`, `server`, `options` and an empty `definition`. `role` is `PUBLIC`, `CURRENT_USER` for the four words (replay models no `SET ROLE`: one identity, the migration role), or the name as written, so a mapping for a named role that is the migration role is not seen as a duplicate (Decision 8.3, a known limit); owners are not checked. Replay (`createUserMapping`, `alterUserMapping`, `dropUserMapping`): the server first (`UndeclaredServer` 42704; `DROP … IF EXISTS` is then silent), `DuplicateUserMapping` 42710 `user mapping for "r" already exists for server "s"` (the message says `public` for `PUBLIC`, `CURRENT_USER` for the words), `IgnoredIfNotExists` when `IF NOT EXISTS` meets a different mapping, `UndeclaredUserMapping` 42704 `user mapping for "r" does not exist for server "s"` for `ALTER` and `DROP` (silent under `IF EXISTS`), and the option rules above. `DROP SERVER` is `DependentObject` 2BP01 `user mapping for public on server s depends on server s` while mappings exist, `CASCADE` (and `DROP FOREIGN DATA WRAPPER … CASCADE`, `DROP EXTENSION … CASCADE`) drops them through `removeServer`; `ALTER SERVER … RENAME TO` moves them to the new name. `fromDatabaseSchema` writes each mapping after its server (late with it). `schemaDependencies` has the kind `userMapping` (a mapping needs its server; `ALTER` needs the mapping); script diagnostics treat `UndeclaredUserMapping` as external when another document declares it, and `UndeclaredServer` of a mapping by its server. Passwords in options are part of the SQL, as PostgreSQL stores them. Native tests compare `pg_user_mappings` rows and the messages above on PostgreSQL 18.7.

**Known limits.** (1) The wrapper's validator, which PostgreSQL runs on the options of a wrapper, server, user mapping or foreign table, is C code that replay does not run: `OPTIONS (host 'h')` on a wrapper with `postgresql_fdw_validator`, or an option `file_fdw` rejects, is accepted (shown in the native test). (2) A declared wrapper that names a function of a catalog extension does not make `DROP EXTENSION` refuse. (3) `OWNER TO` stores the role as written (roles are a later roadmap). (4) A wrapper of an extension cannot be altered or dropped (Decision 14.4). (5) `ALTER FOREIGN DATA WRAPPER … VALIDATOR` does not warn that the options of dependent objects may become invalid.

**Breaking changes.** `CREATE | ALTER | DROP FOREIGN DATA WRAPPER | SERVER | USER MAPPING` parse and replay (they were `Expected …` parse errors); `Statement` gains their nodes; `FunctionDependentKind` gains `foreign-data wrapper` and `FunctionDependent` gains `foreignData`; `Structure` gains `foreignData`; `sameTypes` compares array types by their written text; `ReplayCopy` gains `foreignData`.

**Generate and driver** (PGC-06-4; `migration/foreign-data.ts`, `foreignDataOperations`; operations `CreateForeignData`, `AlterForeignData`, `DropForeignData` of `plan.ts`; fixtures `foreign-data-{create,alter,drop}`; `tests/foreign-data-migrations.test.ts`; driver `tests/foreign-data.native.test.ts`). Creates follow the functions (a wrapper whose handler or validator reads a relation is written with the late creates, with its servers and mappings), then wrapper, server, mapping in model order; drops are the reverse (mappings, servers, wrappers) and come before the functions the wrapper names. In place: `ALTER FOREIGN DATA WRAPPER` for `HANDLER`/`NO HANDLER`, `VALIDATOR`/`NO VALIDATOR`, `OPTIONS` and `OWNER TO`; `ALTER SERVER` for `VERSION` (`VERSION NULL` when removed), `OPTIONS` and `OWNER TO`; `ALTER USER MAPPING … OPTIONS`. Options are written as `DROP`, then `SET`, then `ADD`, from the names of the two lists (their order is not semantic). A removed owner is `CURRENT_USER`. A server's `TYPE` or wrapper and a mapping's role (a mapping is keyed by role and server) are another object: a drop and a create, and a server that is dropped takes the user mappings on it down and gets those of the after model back. A kept wrapper whose handler or validator the migration recreates is `UnsupportedFunction` (`… change them in separate migrations`). Never `IF EXISTS` or `CASCADE`. `CreateForeignData` of a wrapper or server is a created comment slot (`COMMENT ON` them is PGC-09); `canonicalDatabaseSchema` keeps `foreignData` without owners; `extract` (already) writes wrappers after their functions, servers and mappings after them. Driver: see `libs/postgresql-driver/DEVELOPMENT.md`. Models without foreign data give the same output as before.

Tests: `tests/foreign-data.test.ts`, `tests/foreign-data-migrations.test.ts` and `tests/native/foreign-data.ts`.

## Foreign tables (ADR 0073 Decisions 9, 10; PGC-07-1 to PGC-07-4)

`CREATE`, `ALTER` and `DROP FOREIGN TABLE`, and `IMPORT FOREIGN SCHEMA`, then `diff` and `generate` ("Generate and driver").

**Parse** (`codecs/create-foreign-table.ts`, `codecs/import-foreign-schema.ts`; tags `CreateForeignTable | DropForeignTable`, `ImportForeignSchema`). `FOREIGN` and `DROP_FOREIGN` are one codec each (`eitherRule` in `codecs/schema.ts`) for the table and the wrapper; `IMPORT` is a leading key. The elements are those of `CREATE TABLE` (`tableElementRule`, `typedElementRule`), so keys, `EXCLUDE` and `LIKE` parse; the column codec `columnDefinitionRule({ foreign: true })` takes `OPTIONS (…)` between `COMPRESSION` and `COLLATE` (`ColumnDefinition.options`; `CREATE TABLE` refuses them). After the elements come `INHERITS`, then `SERVER s [OPTIONS (…)]`; `PARTITION OF parent [(…)] bound SERVER …` has no `INHERITS`; `PARTITION BY` is a parse error. `DROP FOREIGN TABLE` has the lists and `CASCADE` of `DROP TABLE`.

**Model.** A foreign table is a `tables` entry with `postgresql:server` `{ name }` (`serverOf`, `isForeignTable` in `model/foreign-tables.ts`) and `postgresql:options`, an ordered `{ name, value }` list, absent when empty. The `OPTIONS` of a column are a leading column entry `FdwOptions` `{ options }` after `Compression` (`fdwOptionsKind`), as `Collate` is stored. `NOT NULL` and `CHECK` are recorded as on a table. `tableStatements` writes a foreign table with `foreignTableSyntax` (after its server, with the tables; a partition with column `OPTIONS` is refused, as `CREATE` cannot say them), `tableSyntax` refuses one (`generate` calls `foreignTableSyntax`). `schemaDependencies`: a foreign table needs its server; `extract` places it with the tables.

**Replay** (`createForeignTable` calls `createTable(…, foreign)` in `database.ts`; checked in `tests/native/foreign-tables.ts`, PostgreSQL 18.7). After `IF NOT EXISTS` skips an existing relation: primary, unique and foreign keys and `EXCLUDE`, column or table, are `IncompatibleChange` (0A000) `primary key constraints are not supported on foreign tables`; a duplicate option in a column or table list is 42710; the server is `UndeclaredServer` 42704; the name is `RelationNameCollision` (`IgnoredIfNotExists` under `IF NOT EXISTS` over a different table; the task text names `DuplicateTable`, the code `CREATE TABLE` uses is kept). The indexes a `LIKE` copies are left out (PostgreSQL accepts `INCLUDING INDEXES` and builds none). A foreign partition gets no index clone and no key clone (`ensureIndex`, `cloneKeys`). Refused (`WrongObjectKind` 42809): `CREATE INDEX` on a foreign table (`cannot create index on relation "ft"`, with the detail); a foreign partition of a table with unique indexes or keys (`foreignPartitionRefusal`), a parent with a foreign key (`foreign key constraints are not supported on foreign tables`); `ALTER TABLE … ATTACH PARTITION` of a foreign table to a parent with a unique index or key (`foreignAttachIndexRefusal`, `cannot attach foreign table "ft" as partition of partitioned table "p". Partitioned table "p" contains unique indexes.`, checked before the triggers are cloned) or a foreign key (`foreignAttachKeyRefusal`, the same foreign key message, checked before the indexes are inherited); a unique index or key on a partitioned table with a foreign partition (`uniqueOnForeignPartitionRefusal`, also `ALTER TABLE … ADD PRIMARY KEY | UNIQUE`). `DROP TABLE`, `DROP VIEW` and the like on a foreign table are `WrongObjectKind` `"ft" is not a table. Use DROP FOREIGN TABLE to remove a foreign table.`, and `DROP FOREIGN TABLE` on another relation `"t" is not a foreign table. Use DROP TABLE to remove a table.`, also under `IF EXISTS`; otherwise `DROP FOREIGN TABLE` is `dropTables` (messages say `foreign table` through `tableWord`). `DROP SERVER` is `DependentObject` `foreign table ft depends on server s` (a server with a user mapping and a foreign table reports the mapping first; PostgreSQL lists them in creation order), `CASCADE` and `DROP FOREIGN DATA WRAPPER … CASCADE` drop the tables and their dependents (`removeServer`); `ALTER SERVER … RENAME` rewrites `postgresql:server`.

**`IMPORT FOREIGN SCHEMA`** (`importForeignSchema`): the server (`UndeclaredServer`), the local schema (`UndeclaredNamespace`), then `OpaqueStatement` with the message "write `CREATE FOREIGN TABLE` for each table instead" (Decision 10.1). Its 3 forms (6 probes) are blocked by setup (Decision 10.3);`tests/foreign-tables.test.ts` covers every form.

**`ALTER FOREIGN TABLE`** (PGC-07-2; `codecs/alter-foreign-table.ts`, checked in `tests/native/foreign-tables.ts`). It is the `AlterTable` node with `foreign: true`, read by `alterTableRule` with its own column definition (a column may carry `OPTIONS`); `ALTER_TABLE` writes both (`anyAlterTableRule`) and `ALTER_FOREIGN` reads the table before the wrapper. As in PostgreSQL's grammar it takes every `alter_table_cmd` but `ATTACH` and `DETACH PARTITION` and `RENAME CONSTRAINT` (parse errors); a rename and `SET SCHEMA` stay alone in their statement. The new actions are table `OPTIONS` (`SetOptions`) and `ALTER [COLUMN] c OPTIONS` (`AlterColumnOptions`), in the last pass; `ALTER TABLE` reads them too. Replay (`refusedAsForeign`, `alterOptions` in `database.ts`; `foreignActionRefusal` in `model/foreign-tables.ts`), checked before anything applies, in written order, for `ALTER FOREIGN TABLE` and `ALTER TABLE` alike:

- `ALTER FOREIGN TABLE` on a table, view or sequence is `WrongObjectKind` 42809 `"t" is not a foreign table`, also with `IF EXISTS`; `OPTIONS` of `ALTER TABLE` on a table is 42809 `ALTER action OPTIONS | ALTER COLUMN ... OPTIONS cannot be performed on relation "t". This operation is not supported for tables | partitioned tables.`
- On a foreign table: keys and `EXCLUDE` (`ADD`, column definition, `USING INDEX`) are `IncompatibleChange` 0A000; `TYPE … USING` is 42809 `"ft" is not a table`; `SET TABLESPACE`, `SET (…)`, `RESET (…)`, `SET LOGGED | UNLOGGED`, `CLUSTER ON`, `SET WITHOUT CLUSTER`, `REPLICA IDENTITY`, the four row-security forms, `SET ACCESS METHOD`, `SET COMPRESSION`, the four rule forms, `ALTER CONSTRAINT`, `OF`, `NOT OF`, `ATTACH` and `DETACH PARTITION` are 42809 `ALTER action <word> cannot be performed on relation "ft". This operation is not supported for foreign tables.` The other actions are those of a table (ADR 0056), and a retype converts no local data.
- `OPTIONS` apply with `applyOptions` one element at a time, the actions of a statement in order: `ADD` of a present option is 42710, `SET` and `DROP` of a missing one 42704 (`IncompatibleChange`); an unknown column is `UndeclaredColumn`. An empty list leaves the property absent.
- `OWNER TO` is replayed as for a table (roles are not modelled: the probes are blocked by setup).

**Known limits.** `ALTER TABLE … ADD COLUMN … OPTIONS` is not read (`ALTER FOREIGN TABLE` reads it); a foreign table whose server is written with the late functions is placed with the tables, before it.

**Data flow** (PGC-07-3; `model/data-flow.ts`, tests in `tests/data-flow.test.ts`). A read of a foreign table, directly or through a view, CTE, join or subquery, has `opaque` rows and `Opaque` values over the declared columns, with or without `ONLY` and after any earlier write: `descendsIn` and `fromSources` treat it as a derived source, and its `NOT NULL` and `CHECK` are never used. A write is a flow with the foreign table (or the foreign partition, one flow per leaf as ADR 0056 Decision 5.4) as target, `mayAbort: true` and no side write but its local triggers (`sideWrites`, `TriggersFire`). Dropping a foreign table, with `DROP SERVER | FOREIGN DATA WRAPPER | SCHEMA … CASCADE` or its partitioned parent, gives no `TableDropped`; a dropped, added, retyped or recomputed column gives no `ColumnDropped`, `ColumnAdded`, `ColumnConverted` or `ColumnRecomputed`; renames stay. `TypeChangeSupport.holdsNoData` (`isForeignTable`) makes `prepareMigrationDecisions` ask no drop-table (without rename candidates), drop-column or type-change question for a foreign table. A local table that becomes foreign is the exception (Decision 9.6): core's `splitDataLoss` turns that `TableChanged` into a removed and an added table in every decision diff, so it asks `Drop table … and its data?` with no candidates (a removed and an added table are rename candidates only when `holdsNoData` agrees on both), `drop_if_empty` writes the drop guard and `migrate` the rename-aside. The down of a foreign → local change guards the drop of the local table (`planDownMigration`), and down's decisions pre-fill `drop_if_empty` for it; the down of local → foreign answered `drop` is unavailable (`The up migration removed table t.`). `CREATE FOREIGN TABLE` gives no `TableCreated`.

**Generate and driver** (PGC-07-4; `migration/foreign-tables.ts`, `lower.ts`; fixtures `foreign-tables-{create,alter,drop,drop-child,server-change}`; `tests/foreign-table-migrations.test.ts`; driver `tests/foreign-tables.native.test.ts`). A new foreign table is the operation `CreateForeignTable` (`CREATE FOREIGN TABLE`: columns with their `OPTIONS`, `NOT NULL` and `CHECK`, `INHERITS` or `PARTITION OF … FOR VALUES`, `SERVER`, `OPTIONS`), written with the tables, after the servers (a phased plan does not relax its columns: it holds no rows to fill). Dropped foreign tables are one `DropTables` with `foreign: true` (`DROP FOREIGN TABLE`) before the servers, mappings and wrappers go; a local child of a dropped foreign table (`INHERITS`) is first detached from it with `ALTER TABLE … NO INHERIT` (PostgreSQL refuses the drop with 2BP01; fixture `foreign-tables-drop-child`), one per dropped parent; they give no `TableDataLoss` or `ColumnDataLoss` warning and no drop guard (a foreign table cannot be locked). In place, every `AlterTable` operation on a foreign table carries `foreign: true` and is written `ALTER FOREIGN TABLE` (a final pass over the plan keyed by the foreign tables of the after model and the surviving ones of the before model): added and dropped columns, a retype (no `USING`, no type-change guard and no `UnresolvedTypeChange`: nothing to convert), constraints, the owner, table `OPTIONS` and `ALTER COLUMN … OPTIONS` (`SetOptions`, `AlterColumnOptions`; `alterOptionList` writes `DROP`, then `SET`, then `ADD` from the names of the two lists, as for wrappers: the order of the options is not state, so `canonicalDatabaseSchema` and the driver sort `postgresql:options` and `FdwOptions` by name). A server change, and a change between a table and a foreign table, is a drop and a create of the table (`withRecreatedForeignTables` turns the `AlterTable` or `RenameTable` procedure into `DropTable` and `CreateTable` before lowering): it asks no question and gives no loss warning for the foreign side, and the dependents the plan already rebuilds for a dropped table that the after model holds (views, triggers, rules, policies, statistics, comments) are rebuilt; a table that becomes foreign keeps the `TableDataLoss` warning, as its local rows go, and, with the decisions of Decision 9.6, its drop guard (the local table is locked and checked before the `DROP TABLE`). A rename of a foreign table has no candidate pair (`holdsNoData`): it is a drop and a create. Never `IF EXISTS` or `CASCADE`. Replay fix of this task: an inheritance child no longer takes the column `OPTIONS` of its parent (PostgreSQL copies none, checked on 18.7). Codegen: `tests/semantic-schema.test.ts` shows that a foreign table resolves to the same semantic schema as a table with its columns, the only input of the TypeScript mapper and the Zod generator (generator-zod cannot import this package), and `tests/schema.test.ts` of `generator-query` shows the same graph schema and module; no generator filters on table options. Known limits: children or partitions of a recreated foreign table are not rebuilt (PostgreSQL refuses the drop). Models without foreign tables give the same output as before.

**Breaking changes.** `Statement` gains `CreateForeignTable`, `DropForeignTable` and `ImportForeignSchema`; `ColumnDefinition` gains `options`; table options gain `postgresql:server` and `postgresql:options`, column entries `FdwOptions`; `FOREIGN` and `DROP_FOREIGN` take two statements; `AlterTable` gains `foreign` and the actions `SetOptions` and `AlterColumnOptions`, `ALTER_FOREIGN` reads `ALTER FOREIGN TABLE` and `ALTER FOREIGN DATA WRAPPER`. `MigrationOperation` gains `CreateForeignTable`, `DropTables` and `AlterTable` gain `foreign`; `AlterTableAction` gains `SetOptions` and `AlterColumnOptions`; `canonicalTableOptions` sorts `postgresql:options` by name.

Tests: `tests/foreign-tables.test.ts`, `tests/foreign-table-migrations.test.ts` and `tests/native/foreign-tables.ts`.

## Publications (ADR 0073 Decision 11; PGC-08-3, PGC-08-4)

`CREATE`, `ALTER` and `DROP PUBLICATION`, replayed against the structure, and the data statements they refuse (Decision 11.4, below). `diff` and `generate` are PGC-08-6 (below, "Generate and driver").

**Parse** (`codecs/publication.ts`; tags `CreatePublication`, `AlterPublicationObjects | AlterPublicationParameters | AlterPublicationOwner | AlterPublicationRename`, `DropPublication`; keys `PUBLICATION`, `ALTER_PUBLICATION`, `DROP_PUBLICATION`). An object is `PublicationTable { schema?, table, only?, columns?, where? }` or `PublicationSchema { schema | current }`; a bare name after a table (a schema) continues the list, as in PostgreSQL's grammar, and `*` is read and not kept. `WITH`/`SET` parameters are typed (`publish` as the deduplicated actions in PostgreSQL's order, `viaRoot`, `generatedColumns`); an unknown or repeated one, a bad value and `DROP TABLE t (cols)` or `… WHERE` are 42601 parse errors with PostgreSQL's messages (`publicationMessages`).

**Model** (`model/publications.ts`). `publications` entries with `postgresql:allTables`, `postgresql:tables` (`{ schema, name, columns?, where? }`: the members of `pg_publication_rel`, sorted; `columns` in table order, as `prattrs` stores them; `where` the resolved filter), `postgresql:schemas`, `postgresql:publish` (when not all four), `postgresql:viaRoot`, `postgresql:generatedColumns` (`stored`) and `postgresql:owner`; defaults absent. `FOR TABLE par` records `par` and its inheritance descendants (each its own member, with the same list and filter); `ONLY` does not; a partitioned table is one member.

**Replay** (`createPublication`, `alterPublication`, `dropPublication` in `database.ts`; `changeObjects` applies `ADD | SET | DROP` and holds the checks that need only the publication; checked in `tests/native/publications.ts`, PostgreSQL 18.7). Tables and schemas must exist (`UndeclaredTable`, `UndeclaredNamespace`, `CURRENT_SCHEMA` is `public`). Everything else is `IncompatibleChange` with the engine's message and detail: a view, materialized view, sequence, foreign, unlogged or temporary table (also an inheritance descendant) or system schema `cannot add relation "x" to publication`; a table named twice is one member, refused (42710) only when either occurrence has a filter or list, `ADD` of a member is 42710, `DROP` of a non-member 42704, a table or schema change on `FOR ALL TABLES` 55000; a missing column is `UndeclaredColumn`, a repeated or system or virtual generated one is refused (42710, 42P10, a stored generated column is accepted); a column list with `TABLES IN SCHEMA` (either order, `ADD` of a schema to a list too) and a list or filter on a partitioned table without `publish_via_partition_root` (also `SET (publish_via_partition_root = false)`) are 22023. `SET` replaces tables and schemas together. The row filter is resolved by the policy path (`policyExpression`), typed by the one helper (`argument of PUBLICATION WHERE must be type boolean, not type …`, 42804) and checked by `filterProblem` (0A000): a subquery, a system column, a column of a user-defined type, a user-defined function, or a built-in with no immutable overload of that name and arity.

**Dependencies** (`model/alterations.ts`, `model/namespace-changes.ts`). `DROP COLUMN` of a column a list or filter uses is `DependentObject` `publication of table t in publication p depends on column c`; `CASCADE` removes the table from that publication only. `ALTER COLUMN … TYPE` of such a column (list or filter) is `IncompatibleChange` 0A000. A renamed column follows in the list and the filter, a renamed or moved table in the member (`carryPublications`), a renamed schema in `postgresql:schemas`; `DROP TABLE` and `DROP SCHEMA` remove the membership, without `CASCADE`. `ALTER TABLE … SET UNLOGGED` of an explicit member is 55000 (a schema or `ALL TABLES` member is not refused). Comments (`COMMENT ON PUBLICATION`) attach to the publication.

**Write-back.** `publicationStatements` writes `CREATE PUBLICATION` per publication after the tables and views (`ONLY` only where the member table has descendants in the model), then `ALTER PUBLICATION … OWNER TO`; `canonical.ts` keeps publications without owners; `sameModel` compares them; `schemaDependencies` needs the tables and schemas named; `declaredNames` gives `UndeclaredPublication` its cross-document exemption; `extract` places publications with the late functions.

**Data statements** (PGC-08-4; `replicaWriteRefusal` in `model/publications.ts`, `replicaIdentityColumns` in `model/index-properties.ts`, `replicaWritesOf` in `model/rule-rewrite.ts`). `resolveDataStatement` lists the updates and deletes a statement runs (`replicaWrites`: `UPDATE`, `DELETE`, a `MERGE` action of either kind, `INSERT … ON CONFLICT DO UPDATE` as an update, data-modifying CTEs first; written leaves, a partitioned table holds no row; the base table of a view). `data()` in `database.ts` takes them after the rules (the queries a rule rewrites the statement into replace its own) and after the bodies of the declared functions it calls, where replay holds them (`BEGIN ATOMIC`, recursively), and refuses the first that PostgreSQL's `CheckCmdReplicaIdentity` refuses: `IncompatibleChange` with the engine's message (`cannot update table "t" because it does not have a replica identity and publishes updates`, `cannot delete from table …`, plus its hint) for 55000, or `cannot update table "t". Column used in the publication WHERE expression …` / `Column list used by the publication does not cover the replica identity.` for 42P10. Run even for `WHERE false`; not run for `INSERT`, `ON CONFLICT DO NOTHING`, `MERGE` with only `INSERT`, `TRUNCATE`, `SELECT … FOR UPDATE`. A table is covered by the publications that name it, its schema, `FOR ALL TABLES` (logged tables only) and the same for its partition ancestors, whatever `publish_via_partition_root`; the actions are those of any covering publication, a filter or column list is checked per publication that publishes the action, and with `publish_via_partition_root` it is the one of the topmost published ancestor. The replica identity is the `postgresql:replicaIdentity` index, `FULL` (every column; a column list is then always refused), or the primary key when `DEFAULT` and immediate; none for `NOTHING`. All checked natively (`tests/native/publications.ts`). The flows need no change: a refused statement fails the replay and drops them.

**Known limits.** A call whose written tables are unknown (a function whose body is not analysed, a trigger) keeps `mayAbort` and is not refused; a function call that runs no row is refused all the same; the unpublished generated columns of the replica identity (`publish_generated_columns`) are not checked. A filter's casts are not checked for the I/O conversions PostgreSQL refuses (`a::text`); a built-in operator that is not immutable (`timestamp < timestamptz`) is accepted; `ALTER TABLE … SET UNLOGGED`, a detach or an attach is not checked against the publications of the partitioned parent; owners are recorded, not checked.

**Members of external publications** (PGC-11-4, ADR 0073 Decision 17.3). `alterExternalPublication` in `database.ts` replays `ALTER PUBLICATION <external> ADD | DROP | SET TABLE` with `publicationObjects` and `changeObjects` on a state that holds only the members (`externalPublicationMembers`, a map of name to `{ definition }` in the managed layout, `viaRoot` false: a partitioned member with a column list or filter is refused as `publish_via_partition_root = false` refuses it). `TABLES IN SCHEMA` forms, alone or mixed, are `UndeclaredPublication` with `…; only its TABLE members among managed tables are managed`; the other forms stay refused as external. The map is in `Structure.externalPublicationMembers` and in the replay copy, so `dropPublicationMembers`, `carryPublications`, `publicationsUsingColumn`, `dropMemberFrom` and `renamePublicationSchema` (`model/alterations.ts`, `namespace-changes.ts`) act on it as on `publications`: drops, renames, `SET SCHEMA` and `CASCADE`. `externalMembersOf` builds the model's `publicationMembers` (`definition` has `postgresql:columns` and `postgresql:where`, `externalMemberDefinition`). `replicaWriteRefusal` checks the members as a publication that publishes every action, under `viaRoot` false and true, and refuses when either does, with the managed messages (views, rules, CTEs and function bodies go through the same call). `uses.publication` reports the publication. Write-back: `publicationMemberStatements` writes one `ALTER PUBLICATION p ADD TABLE …` per member after the publications (`ONLY` where the table has descendants); `canonical.ts` keeps `publicationMembers` with sorted column lists and the filter reduced to its presence. Native: `tests/native/publications.ts` ("the members of an external publication", against a publication a setup script creates); unit: `tests/external-publication-members.test.ts`.

**Generate: members of external publications** (PGC-11-5). `publicationOperations` (`migration/publications.ts`) reads `publicationMembers` of the before and after models next to the managed publications and shares `memberChanges` with them: a removed member of a kept table is `ALTER PUBLICATION p DROP TABLE`, an added one `ALTER PUBLICATION p ADD TABLE` (`ONLY`, column list and filter as a managed member), a changed one a drop then an add, in the same phase as the managed members (after the tables and columns). A member whose column list or filter uses a column the migration drops or retypes is detached first (`detaches`, before the column changes) and added again. A member of a dropped table has no statement, one of a recreated table is added again after it, a renamed table keeps its member. The publication is never created, dropped, set, owned or renamed. The procedures `CreatePublicationMember`, `DropPublicationMember` and `AlterPublicationMember` are not lowered one by one: the models carry the same facts, with renames and recreates applied, and a down is the same lowering with the models swapped. `ONLY` is read from the declared tables (`afterModel`), since the lowered `after` has no inheritance (which also fixes `ONLY` of managed members). Native pair fixtures with a `setup.sql` (run before `before.sql`, `DECLARE` lines not run): `publication-members-create | alter | drop | swap` (`swap`: a listed column dropped, a table dropped, a table created and added; it has no down since removals have none); unit: `tests/external-publication-migrations.test.ts`. No single migration drops and creates the same table without a fill, so the recreate is tested on `publicationOperations` directly.

**Breaking changes.** `Statement` gains `CreatePublication`, `AlterPublicationObjects`, `AlterPublicationOwner`, `AlterPublicationParameters`, `AlterPublicationRename` and `DropPublication`; `DatabaseSchema.publications` is written and read by this dialect; `COMMENT ON PUBLICATION` is modelled.

**Generate and driver** (PGC-08-6; `migration/publications.ts`, hooked into `lower.ts` after the policies and statistics; operations `CreatePublication`, `AlterPublication`, `DropPublication` in `plan.ts` and `encode.ts`). Creates are written after the tables and the columns they list (phase 12a, with the comment slot of the publication); drops go with the policies, before the tables. A publication whose `FOR ALL TABLES` flips, or whose name changes, is dropped and created. Otherwise the members of the before model are first reduced to what the engine still holds: a member whose table the migration drops is gone (so a table dropped and created again is added back), and a member whose column list or row filter uses a column the migration drops, rewrites or retypes is dropped from the publication before the change (`ALTER PUBLICATION p DROP TABLE t`, never `CASCADE`) and added again after it; renames of tables and columns are applied to the members first. The rest is a difference: `DROP` (members and schemas that left or changed), then `ADD` (members and schemas that came or changed, with column lists and filters), `SET (…)` for the parameters that differ (a parameter back at its default is written with its default value), and `OWNER TO` (`CURRENT_USER` when the owner left the model). `SET (publish_via_partition_root = true)` goes before the member changes, the other parameters after. `ONLY` is written where the table has descendants in the model, as `publicationStatements` does. `canonicalDatabaseSchema` keeps a column list sorted and reduces a row filter to its presence (the catalog deparses filters in its own spelling, as for a check constraint); the owner is not state. The driver (`libs/postgresql-driver/DEVELOPMENT.md`) reads `pg_publication`, `pg_publication_rel` and `pg_publication_namespace`, fingerprints them and allows the three statements and `COMMENT ON PUBLICATION`; `extract` restores each row filter from `pg_get_expr` (`definitions.publications`) and puts the comment of a publication with its statements. Known limits: a publication's `TABLES IN SCHEMA` is not followed by a schema rename of the same migration, and a column that a tail re-creation rebuilds is listed again with the other publication writes, before the tail drops.

Tests: `tests/publications.test.ts` and `tests/native/publications.ts`; `tests/publication-migrations.test.ts` and the `publications-create | alter | drop | recreate` fixtures (`catalogSnapshot` reads `pg_publication`, `pg_publication_rel` and `pg_publication_namespace`); the driver: `libs/postgresql-driver/tests/publications.native.test.ts`.

## Subscriptions (ADR 0073 Decision 12; PGC-08-5)

`CREATE`, `ALTER` and `DROP SUBSCRIPTION`, replayed against the structure; subscriptions move from the environment to the structural class (amends ADR 0053 Decision 2). `diff`, `generate` and the driver follow ("Generate and driver", below).

**Parse** (`codecs/subscription.ts`; tags `CreateSubscription`, `AlterSubscription{Connection,Publications,Refresh,State,Parameters,Skip,Owner,Rename}`, `DropSubscription`; keys `SUBSCRIPTION`, `ALTER_SUBSCRIPTION`, `DROP_SUBSCRIPTION`). The connection string and the publication names are kept as written. The parameters are a closed set per form, read as `parse_subscription_options` does: `CREATE` takes the fourteen of Decision 12.1, `SET (…)` ten of them (`slot_name`, `binary`, `streaming`, `synchronous_commit`, `two_phase`, `disable_on_error`, `password_required`, `run_as_owner`, `origin`, `failover`), `SET | ADD | DROP PUBLICATION … WITH` `refresh` and `copy_data`, `REFRESH PUBLICATION WITH` `copy_data`, `SKIP` `lsn`. A Boolean is `true`, `false`, `on`, `off` or the integers 0 and 1 (`defGetBoolean`: `'tr'`, `'1'` and `yes` are refused); a bare name is `true` (`streaming`: `on`); `slot_name`, `synchronous_commit`, `origin` and `lsn` need a value; `slot_name = NONE` and `'none'` are `null`. An unknown or repeated parameter, a bad Boolean and the combinations of `subscriptionCombination` are 42601 parse errors with the engine's messages: `connect = false` with `enabled`, `create_slot` or `copy_data` true, and `slot_name = NONE` with `enabled` or `create_slot` true (written, or implied by the defaults).

**Model** (`model/subscriptions.ts`; core `subscriptions`). `definition` keys, defaults absent: `postgresql:connection`, `postgresql:publications` (in order), `postgresql:enabled` (`false`; a `CREATE` enables unless `connect = false`), `postgresql:slotName` (a name other than the subscription's own, `null` for `NONE`), `postgresql:binary`, `postgresql:streaming` (`off` or `on`: PostgreSQL 18 creates `parallel`), `postgresql:synchronousCommit` (not `off`), `postgresql:twoPhase`, `postgresql:disableOnError`, `postgresql:passwordRequired` (`false`), `postgresql:runAsOwner`, `postgresql:origin` (`none`), `postgresql:failover`, `postgresql:owner`. `connect`, `create_slot` and `copy_data` are not stored. `synchronous_commit` and `origin` hold the value the GUC reads (`false` and `'OFF'` are `off`, `'ANY'` is the default): the engine keeps the text as written, the model the value. A rename keeps the slot: the replay holds the slot name resolved, so a subscription created with the default slot has `slotName` equal to its old name once renamed.

**Replay** (`createSubscription`, `alterSubscription`, `dropSubscription` in `database.ts`; checked in `tests/native/subscriptions.ts`, PostgreSQL 18.7, each statement in a rolled-back transaction block). `DuplicateSubscription` (a rename to the own name too) and `UndeclaredSubscription` (no effect under `DROP … IF EXISTS`); `COMMENT ON SUBSCRIPTION` attaches to the subscription. `IncompatibleChange` with the engine's message: `origin` and `synchronous_commit` values (22023) and a slot name that is empty, too long or has a character outside `[a-z0-9_]` (42602, 42622); a publication named twice or `ADD` of a present one (42710); `DROP` of a missing one or of all (42P17); `ENABLE` and `SET (failover)` without a slot name, `SET (failover | two_phase)` and `SET (slot_name = NONE)` on an enabled subscription, `REFRESH PUBLICATION` and the publication forms that refresh (the default) on a disabled one (55000); a `SKIP` lsn that is not `pg_lsn` input or is `0/0`. The checks read the subscription as it was before the statement, and the publication list is checked before the state, as the engine does. `REFRESH` and `SKIP` change no structure; the connection and the remote publications are not checked (Decision 16.3). No data-flow effect (Decision 12.3, a known limit).

**Write-back.** `subscriptionStatements` writes `CREATE SUBSCRIPTION … WITH (connect = false, <recorded properties>)`, then `ENABLE` when the model is enabled (a model that is enabled without a slot name is refused), then `OWNER TO`; after the publications, before the event triggers. `canonical.ts` keeps subscriptions without owners; `sameModel` compares them; `declaredNames` gives `UndeclaredSubscription` its cross-document exemption; `extract` places them with the late functions.

**Generate and driver** (PGC-08-7; `migration/subscriptions.ts`, `tests/subscription-migrations.test.ts`, fixtures `subscriptions-create` and `subscriptions-alter`). Subscriptions are the last objects of the structure (after the event triggers, before the comments). A new one is `CREATE SUBSCRIPTION … WITH (connect = false, <recorded properties>)` then `ENABLE` when the model is enabled (Decision 12.4 as amended), then `OWNER TO`, and warns `SubscriptionNotConnected` (ADR 0073 Decision 14.2): the slot and the first `REFRESH PUBLICATION` happen outside the migration, and an enabled subscription's worker waits for the slot. The up replays to the model. A kept one changes in place: `DISABLE` first, `CONNECTION`, `SET PUBLICATION … WITH (refresh = false)`, `SET (…)` of the stored parameters (a parameter back to its default is set to it), a second `SET (failover, two_phase)` that the driver refuses by name, `ENABLE`, `OWNER TO` (`CURRENT_USER` when removed). A removed subscription is `DROP SUBSCRIPTION`, which the driver refuses (Decision 12.5), and a rename is a drop and a create. `canonicalDatabaseSchema` keeps subscriptions without owners, creates are comment slots, and `extract` writes them in the last category file (`9-subscriptions`). The native fixtures use `connect = false, slot_name = NONE` so that nothing connects and the probe database can be dropped; they hold no `DROP SUBSCRIPTION` (the driver's protocol test reads every `expected.sql`), which the unit tests cover. Engine fact (18.7): `DROP SUBSCRIPTION` leaves the `COMMENT` row of the subscription in `pg_description`; generate does not clear it. The driver is in `libs/postgresql-driver/DEVELOPMENT.md`. Output for models without subscriptions is unchanged.

**Known limits.** `REFRESH PUBLICATION WITH (refresh = …)` is a parse error here and 55000 on a disabled subscription there. `two_phase` is recorded as asked: the engine's later states (pending, enabled) and the refusals that depend on them are not modelled. A malformed connection string, a role that does not exist and a publication missing on the publisher are not checked. PostgreSQL also refuses in a transaction block (25001, checked natively) `SET (failover)`, `SET (two_phase = false)`, `REFRESH`, the refreshing publication forms and `DROP` with a slot; replay accepts them and the driver refuses them (Decision 12.5).

**Coverage.** `SUBSCRIPTION` is covered 49/49 and modelled 47/49 (the two `OWNER TO` probes, whose setup creates a role). The setups of the subscription catalog items now end with a semicolon, because the probe is appended to the setup text for the one-document replay of ADR 0055 (re-checked with `pnpm coverage:syntax --native`).

**Breaking changes.** `Statement` gains `CreateSubscription`, `AlterSubscriptionConnection`, `AlterSubscriptionOwner`, `AlterSubscriptionParameters`, `AlterSubscriptionPublications`, `AlterSubscriptionRefresh`, `AlterSubscriptionRename`, `AlterSubscriptionSkip`, `AlterSubscriptionState` and `DropSubscription`; `DatabaseSchema.subscriptions` is written and read by this dialect; `COMMENT ON SUBSCRIPTION` is modelled; the `Expected …` list of unsupported statements names `SUBSCRIPTION`.

Tests: `tests/subscriptions.test.ts` and `tests/native/subscriptions.ts`.

## Casts (ADR 0073 Decision 5.1; PGC-03-5)

**Parse** (`codecs/cast.ts`; tags `CreateCast`, `DropCast`, under the keys `CAST` and `DROP_CAST`). `CREATE CAST (source AS target) WITH FUNCTION f[(argtypes)] | WITHOUT FUNCTION | WITH INOUT [AS ASSIGNMENT | AS IMPLICIT]`: the node keeps `method` (`function`, `binary`, `inout`) and `function`, the `RoutineReference` of transforms, exactly for `WITH FUNCTION`. `DROP CAST [IF EXISTS] (source AS target) [CASCADE | RESTRICT]` (`RESTRICT` is not kept).

**Model** (`model/declared-casts.ts`; core `casts`, sorted by key). `{ source, target, definition }` with the types as model type values. Definition, defaults absent: `postgresql:function` `{ schema, name, arguments }` (the model types of the function's input arguments) for `WITH FUNCTION`; `postgresql:method` `"binary"` or `"inout"` otherwise; `postgresql:context` `"assignment"` or `"implicit"` only when the cast is not explicit-only. Casts have no owner and no schema. Built-in casts and those of declared catalog extensions are not in the model. `fromDatabaseSchema` writes the casts after the functions and types (`castStatements`), and `sameModel` compares the list. `castKey` is local to the module: core does not export its own.

**Replay** (`createCast`, `dropCast` in `database.ts`; checked in `tests/native/casts.ts`, PostgreSQL 18.7), in the order of `CreateCast` and `CastCreate`:

- Types resolve (`UndeclaredType`). A pseudo-type is `IncompatibleChange` 42809 `source | target data type x is a pseudo-type`. A domain source or target is accepted, as PostgreSQL only warns.
- `WITH FUNCTION`: the lookup is the one of transforms (`resolveTransformFunction`: the written arguments or the only function of the name, among built-in, catalog-extension and declared functions; `UndeclaredFunction` 42883, a procedure `f(e) is not a function`). Then, `IncompatibleChange` 42P17: one to three arguments, the first binary-coercible from the source (PostgreSQL's `IsBinaryCoercible`: equal, polymorphic target, a domain through its base, a binary cast built in or declared), `integer` then `boolean`, a result binary-coercible to the target, a normal function (PostgreSQL 18 words aggregates and window functions as `cast function must be a normal function`), not set-returning.
- Source equal to target is `IncompatibleChange` 42P17 `source data type and target data type are the same`, after the function's checks, unless the function takes more than one argument (a length coercion).
- `WITHOUT FUNCTION`: equal `typlen`, `typbyval` and `typalign` (`source and target data types are not physically compatible`), then composite, enum, array and domain refusals with PostgreSQL's messages. The properties come from the built-in catalog, from declared enums, composites and ranges (variable length, double alignment; an enum is four bytes by value), from declared base types (`model/base-types.ts`, `LIKE` resolved through the liked type) and from domains through their base type.
- `WITH INOUT` needs no function.
- A cast that exists is `DuplicateCast` 42710 `cast from type s to type t already exists`: built in (`builtinCasts()`), from a declared catalog extension (`ExtensionCast`) or declared.
- `DROP CAST`: a missing cast is `UndeclaredCast` 42704 `cast from type s to type t does not exist`, no effect with `IF EXISTS`, which also skips a type that does not resolve, as PostgreSQL does. A built-in cast is `DependentObject` 2BP01 `cannot drop cast from integer to bigint because it is required by the database system`, an extension's `… because extension x requires it`, also under `IF EXISTS` and `CASCADE`.
- Dependencies. `functionDependents` has the kind `cast`: `DROP FUNCTION` of the function is `DependentObject` without `CASCADE`, which drops the cast (`removeCaller`); `ALTER FUNCTION … RENAME | SET SCHEMA` follows (`followCallers`). `typeUsers` lists casts by source and target: `DROP TYPE` is `DependentObject`, `CASCADE` drops the cast, and `ALTER TYPE … RENAME | SET SCHEMA` renames the types of the cast and of its function's arguments (`carry`). `DROP SCHEMA` reaches casts through its types and functions.
- `schemaDependencies`: the kind `cast`, declared by `CREATE CAST` and needed by `DROP CAST`. `UndeclaredCast` is treated like `UndeclaredLanguage` in script diagnostics (another document may declare the cast). `extract` puts casts with the functions.

**Planner decision (physical properties).** When the model does not hold a type's physical properties (an extension or external type, or `LIKE` of one), the `WITHOUT FUNCTION` check is not made, and nor is the binary-coercibility check of a function's argument or result involving it. This is the rule `model/base-types.ts` applies to `LIKE`.

**Typing** (PGC-03-6; ADR 0073 Decision 5.2). `declaredCastsOf(structure)` (`model/query-result-types.ts`) builds the declared casts and those of declared catalog extensions (`ExtensionCast`, types read by `extensionTypeOf`) as sets of `from>to` resolution types by context: explicit (every cast), assignment (assignment and implicit), implicit, and the ones that run a function. `withDeclaredCasts` (`model/type-resolution.ts`) scopes them over one synchronous typing, as `analyseQuery` and the `RETURN` checks of `database.ts` do. The helper reads them next to the lazy built-in sets, so `implicit()` (operator and function resolution, the common type), `lacksCastTy` (`lacksAssignment`, `castRefusal`) and `castIsFunction` see them, and a declared cast takes precedence over the I/O conversion as in `find_coercion_pathway`. A pair of label types (enums, composites, user base types) is castable in the context the cast declares. Types the helper does not know are never refused, as before.

**Retypes.** `castable`, `migrationCastable`, `retypableWithoutUsing` and `assignable` (`migration/casts.ts`) take the model's casts; `declaredAssignment` matches an assignment or implicit cast by base types (modifiers ignored, same array dimension count, arrays element by element). Replay's `ALTER COLUMN … TYPE` without `USING` accepts such a retype, and `generate` does not refuse it (`conversionOf` in `migration/lower.ts`). `typeConversion` (`migration/type-change.ts`) gives it `{ assignment: true, classification: "both" }` with no guard predicate: never lossless, so the fit check asks (ADR 0073 Decision 5.3; ADR 0048 Decision 7). The casts are read from `TypeChange.after.schema`.

**Data flow.** `converted` (`model/data-flow-values.ts`) returns `Opaque` over the reads of its input when a declared cast converts the types (any declared cast for an explicit `CAST`, `::` or `type 'text'`; an assignment or implicit one for an assignment, as `INSERT … SELECT` does): no fit is proven through it, so the fit checks ask. The column of an `ALTER COLUMN … TYPE` through a cast is a `ColumnConverted` with an `Opaque` value and the classification `both`.

**Planner decision (volatile-call rule).** A cast `WITH FUNCTION` is a call of its function for `runCalls` (ADR 0061 Decision 8), as Decision 3.4 gives operators: `callsVolatileDeclared` counts the function of every declared cast whose context is assignment or implicit in any data statement (no typing says it does not run), and that of an explicit-only cast in a statement that writes a cast (`CAST`, `::`, `type 'text'`, or any function call, since `type(value)` is one). `WITHOUT FUNCTION` and `WITH INOUT` run no declared function. A volatile one (no volatility stored) gives `sideWrites: "every table"`.

**Dependencies** (checked on PostgreSQL 18.7, `tests/native/casts.ts`). A stored expression that casts through a cast function depends on the function, not on `pg_cast`: `DROP CAST` leaves the view or constraint, `DROP FUNCTION` lists the cast and the expression (`cast from e to integer depends on function ef(e)`, then `view v depends on function ef(e)`), and `CASCADE` drops both. `calledCastFunctionKeys` (`model/function-calls.ts`) adds to `functionDependents` the function of every declared cast whose target type a `CAST`, `::` or `type 'text'` under the expression names (the operand is not typed: sound before exact). A cast applied without being written (implicit, assignment, `type(value)`) is not seen as a dependency, which PostgreSQL records: a known limit.

**Generate and driver** (PGC-03-8; `migration/cast-objects.ts`, fixtures `casts-{create,change,drop,retype}`, `tests/cast-migrations.test.ts`, driver `tests/casts.native.test.ts`). PostgreSQL has no `ALTER CAST`: a cast the after model adds is `CreateCast`, one it removes is `DropCast`, and any change of method, function or context is a drop and a create. The drops go with the operator drops, before the function and type drops of phase 7c, and the creates after the functions and types and before the column work of phase 9 (so before an `ALTER COLUMN … TYPE` through the cast; after the late functions when the cast's function is one). The statements are never `IF EXISTS` or `CASCADE`. Stored expressions depend on the function, so none is rebuilt (checked natively by the fixtures). A kept cast whose function the migration recreates before the cast can change is `UnsupportedFunction` (`… change them in separate migrations`). `canonicalDatabaseSchema` keeps `casts`, `CreateCast` is a created comment slot, and models without casts give the same output as before. The driver allows `CREATE CAST` and `DROP CAST`; `inspect` reads the `pg_cast` rows of OID 16384 and above that no extension owns (the function with the types of its input arguments, the method, the context); the fingerprint has a `casts` entry (`laterEntries`); `extract` writes a cast in the part of its function, or, without a function, in the types part when the source type is declared by a type statement and the target is a declared type or a built-in, otherwise after the functions. Units and omissions follow `pg_depend` (`pg_cast` is an own unit). `COMMENT ON CAST` is not part of the fingerprint's comments, as for transforms.

**Known limits.** (1) A cast comment is not fingerprinted. (2) `COMMENT ON CAST` and `ALTER EXTENSION … ADD | DROP CAST` are modelled (PGC-09-3, PGC-09-5). (3) A function that is a built-in or extension function is recorded with the model types of its catalog arguments; one whose argument type the model cannot write (`bpchar`) is not written back by `fromDatabaseSchema`. (4) A domain over an extension type, a table's row type and external enums have no physical properties here, so a `WITHOUT FUNCTION` between them is not checked. (5) `ALTER TYPE … RENAME` of a type follows into casts, not into the operators and transforms that name it (as before).

**Breaking changes.** `CREATE | DROP CAST` parse and replay; `Structure` gains `casts`; `FunctionDependentKind` and `FunctionDependent` gain `cast`; `TypeUser` gains `cast`; `TransformFunction` gains `types`; `BuiltinType` gains `typlen`, `typbyval` and `typalign`; the `Expected …` list of unsupported statements names `CAST`.

Tests: `tests/casts.test.ts`, `tests/native/casts.ts`, the `declared casts` group of `tests/fixtures/query-result-cases.ts`, `tests/fit-guard.test.ts`, `tests/data-flow.test.ts`, `tests/migration.test.ts`.

## Event triggers (ADR 0061 Decision 10.3, PGO-08-3)

`CREATE EVENT TRIGGER name ON event [WHEN tag IN ('…', …)] EXECUTE { FUNCTION | PROCEDURE } f()`, `ALTER EVENT TRIGGER name { DISABLE | ENABLE [REPLICA | ALWAYS] | OWNER TO role | RENAME TO new }` and `DROP EVENT TRIGGER [IF EXISTS] name [CASCADE | RESTRICT]` (`codecs/event-trigger.ts`, tags `CreateEventTrigger`, `AlterEventTrigger{State,Owner,Rename}`, `DropEventTrigger`). The parser refuses an unknown event, an unknown filter variable and a repeated `tag` filter with PostgreSQL's messages (PGO-13-2); replay refuses the rest. The command tag is `CREATE | ALTER | DROP EVENT TRIGGER`, so `BEGIN ATOMIC` refuses them as utility commands.

**Model** (`model/event-triggers.ts`; core `eventTriggers`, `{ name, definition }`, sorted by name). `event`; `tags`, as `pg_event_trigger.evttags` stores them (upper-cased, in written order, repeats kept; absent without `WHEN`); `function: { schema, name }` (the overload without parameters; a rename or a move of the function, and an `ALTER SCHEMA … RENAME`, follows); `enabled`: `disabled`, `replica` or `always`, absent for the default `ENABLE` (`origin`); `postgresql:owner` (absent for `CURRENT_USER` and the like, Decision 2.3). Names are unique per database.

**Checks** (PostgreSQL 18.7, native test `tests/native/event-triggers.ts`), in the order of `CreateEventTrigger`, the first one reported, all `IncompatibleChange` but the last two; the first three are parse errors (`eventTriggerMessages`), not replay refusals:

- 42601 `unrecognized event name "x"` (the event folds like an identifier: `DDL_COMMAND_END` is fine, quoted it is not), 42601 `unrecognized filter variable "x"`, 42601 `filter variable "tag" specified more than once`;
- `login` with a tag filter: 0A000 `tag filtering is not supported for login event triggers`; the tags of the other events are checked one by one, in written order, ignoring case: 42601 `filter value "x" not recognized for filter variable "tag"` for an unknown tag, 0A000 `event triggers are not supported for X` for a tag without `event_trigger_ok`, and for `table_rewrite` every tag but `ALTER MATERIALIZED VIEW`, `ALTER TABLE` and `ALTER TYPE` (the message names the tag as written);
- `DuplicateEventTrigger` (42710 `event trigger "x" already exists`, also for a `RENAME` to the trigger's own name), then the function: `UndeclaredFunction` (42883) when no function of that name without parameters is declared, `IncompatibleChange` (42P17 `function f must return type event_trigger`) for another result. `UndeclaredEventTrigger` (42704) for `ALTER` and for `DROP` without `IF EXISTS`; `IF EXISTS` on a missing one has no effect.

The tags are `model/event-trigger-tags.ts`: `eventTriggerTags` (`event_trigger_ok`, 124 tags), `unsupportedEventTriggerTags` and `tableRewriteTags`. They were generated from the embedded server (every uppercase phrase of the `postgres` binary offered to `CREATE EVENT TRIGGER … WHEN TAG IN (…)`), and the native test asserts every entry against it; a new PostgreSQL version needs the generation again.

**Function dependency.** `functionDependents` gains the kind `event trigger`: `DROP FUNCTION` is `DependentObject` (`event trigger a depends on function …`) without `CASCADE`, and `CASCADE` (also `DROP SCHEMA … CASCADE` and the type changes that drop functions) drops the event trigger. `ALTER FUNCTION … RENAME TO | SET SCHEMA` rewrites `function` (`followCallers`).

**Write-back.** `fromDatabaseSchema` writes `CREATE EVENT TRIGGER` for each, by name, after everything else (an event trigger fires on the statements after it), each followed by `ALTER EVENT TRIGGER … DISABLE | ENABLE REPLICA | ENABLE ALWAYS` and `OWNER TO` when set. `canonicalDatabaseSchema` keeps them without the owner. `extract` puts an event trigger in the part of its function. The editor lists it as a `trigger` symbol with the detail `event trigger`. `generate` and `diff`: see "Generate (PGO-08-4)".

**Known limits.** (1) Event triggers fire nothing in replay (Decision 10.4): a structural statement may fire one whose function writes tables or refuses the statement, which the model does not see; they are database-wide, often installed outside the schema, and modelling them would make every structural statement "may write anything". (2) `ALTER EVENT TRIGGER … OWNER TO` takes a role the replay cannot check; PostgreSQL requires a superuser, 42501 otherwise. (3) `DECLARE EXTERNAL EVENT TRIGGER` stays unsupported. (4) A function provided by an extension is not tracked as a dependency.

**Breaking changes.** `rejectedCreateForms` is gone (`CREATE EVENT TRIGGER` parses); `PostgresqlStatementMembers` gains `ALTER_EVENT`, `DROP_EVENT` and `EVENT`, and `Statement` the event trigger statements; `fromDatabaseSchema` no longer refuses `eventTriggers`; `FunctionDependentKind` gains `event trigger`, `FunctionDependent` gains `eventTrigger`; `Structure` gains `eventTriggers`; `resolveTriggerFunction` takes the result it wants.

### Generate (PGO-08-4)

`migration/event-triggers.ts` turns the core `EventTrigger*` procedures into operations `DropEventTrigger`, `CreateEventTrigger` and `AlterEventTrigger` (`migration/lower.ts`, `plan.ts`, `encode.ts`).

**Order (planner decision).** A removed or rebuilt event trigger is dropped first, before any other statement (before the schema rename and the drop guards). An added or rebuilt one is created at the end of the structure work, after functions, tables, views and triggers (after phase 12a) and before the comments (12c), followed by its `ALTER EVENT TRIGGER` state and `OWNER TO`. Reason: an event trigger fires on the DDL that follows it in the same migration, and its function may write tables or refuse a statement, which replay does not model (Decision 10.4); creating it last and dropping it first keeps the migration's own DDL out of its reach, and still puts it after the functions it runs (Decision 10.3). The same rules apply to a down. Schemas without event triggers are unchanged.

**Changes.** Only `enabled` changed: `ALTER EVENT TRIGGER … ENABLE [REPLICA | ALWAYS] | DISABLE` (a removed state is `ENABLE`). Only the owner changed: `OWNER TO`, or `CURRENT_USER` when removed. Any other difference (event, tags, function): drop and create, with the state and owner of the new definition. An event trigger that runs a function the migration drops (`earlyFunctionDrops` or `lateFunctionDrops`) and that the after model keeps is dropped and created again. PostgreSQL never refuses the drop, since it comes before the function's. Fixtures (in `tests/fixtures/migrations-driver-pending/`, because the driver does not read or run event triggers yet): `event-trigger-create`, `event-trigger-state`, `event-trigger-recreate-function` (the function is replaced by another one under the same event trigger; a function that cannot be replaced in place cannot be written as SQL for `RETURNS event_trigger`, so the `ReplaceFunction` path is a unit test in `tests/migration.test.ts`), applied up and down as superuser; the native catalog snapshot reads `pg_event_trigger`. `UnsupportedEventTrigger` is gone. `ALTER EVENT TRIGGER … OWNER TO` stays "not modelled" in the report: its probe setup needs `CREATE ROLE`.

## Rules (ADR 0061 Decision 11, PGO-09-2)

`CREATE [OR REPLACE] RULE name AS ON { SELECT | INSERT | UPDATE | DELETE } TO [schema.]relation [WHERE condition] DO [ALSO | INSTEAD] { NOTHING | action | (action; …) }`, `ALTER RULE name ON relation RENAME TO new` and `DROP RULE [IF EXISTS] name ON relation [CASCADE | RESTRICT]` (`codecs/rule.ts`, tags `CreateRule`, `AlterRuleRename`, `DropRule`). An action is `SELECT`, `INSERT`, `UPDATE` or `DELETE`, read by the dialect's statement codecs (`WITH` and `RETURNING` included), or `NOTIFY channel [, 'payload']`: the `Notify` node is read only here, a top-level `NOTIFY` stays unparsed. Printing is canonical: `DO ALSO` is written, `NOTHING` is `actions: []`, a single action has no parentheses, the empty items and the trailing `;` of PostgreSQL's `RuleActionMulti` are not kept, `RESTRICT` is read and not kept. The command tag is `CREATE | ALTER | DROP RULE`.

**Model** (`model/rules.ts`; core `rules`, sorted by target then name, names unique per target). `identity` is `{ schema of the target, name }`. `definition` keys: `event` (`insert`, `update`, `delete`), `instead: true` (absent for `ALSO`), `where` (absent without a condition), `actions` (in written order, `[]` for `NOTHING`), `enabled` (`disabled`, `replica` or `always`; absent for `origin`, as for triggers, `withTriggerState`). `where` and the actions are resolved as a view query or a `BEGIN ATOMIC` body is (`calls`, `resolveQuery`, `resolveWrites`), `NOTIFY` as `{ _tag: "Notify", channel, payload? }`. `OLD` and `NEW` are stored as written (`old.a`, folded). Names resolve with `OLD` and `NEW` as an outermost scope level (`NameReads.rows`): the condition sees `NEW` for `INSERT`, `OLD` for `DELETE` and `SELECT`, both for `UPDATE`, qualified or not (PostgreSQL's `transformRuleStmt`); an action sees both, qualified only. Typed with `analyseQuery` (`outer` takes several relations). The `"_RETURN"` rule is never listed: it is the query of its view.

**Checks** (PostgreSQL 18.7, native test `tests/native/rules.ts`), the first one reported. Parse analysis: names and columns (`UndeclaredColumn`, 42702 as `IncompatibleChange`), `ON SELECT rule cannot use OLD | NEW`, `ON INSERT rule cannot use OLD`, `ON DELETE rule cannot use NEW`, `cannot refer to OLD | NEW within WITH query` (0A000), `rules with WHERE conditions can only have SELECT, INSERT, UPDATE, or DELETE actions` (a `NOTIFY` with a condition), `conditional UNION/INTERSECT/EXCEPT statements are not implemented`, `SELECT ... INTO is not allowed here`. `DefineQueryRewrite`: `WrongObjectKind` (42809) for an index or composite type (`cannot open relation "x"`), a sequence (`relation "x" cannot have rules`) and `ON SELECT` on a table; `IncompatibleChange` for a materialized view (0A000); for `ON SELECT` on a view: `rules on SELECT must have action INSTEAD SELECT`, `multiple actions for rules on SELECT are not implemented`, `rules on SELECT must not contain data-modifying statements in WITH`, `event qualifications are not implemented for rules on SELECT`, then `checkRuleResultList` (`SELECT rule's target list has too few | many entries`, `SELECT rule's target entry N has different column name | type | size from column "c"`, in column order, the size being the type modifier), then `"v" is already a view` (55000, without `OR REPLACE`), then `view rule for "v" must be named "_RETURN"`; for another event: `non-view rule for "t" must not be named "_RETURN"`, the `RETURNING` checks (`cannot have multiple RETURNING lists in a rule`, `RETURNING lists are not supported in conditional rules | non-INSTEAD rules`, `RETURNING list has too few | many entries`, `RETURNING list's entry N has different type | size from column "c"`), then `DuplicateRule` (42710) without `OR REPLACE`. `OR REPLACE` replaces in every document and keeps the state of the rule. `ALTER RULE`: `UndeclaredRule` (42704), `DuplicateRule` (also for the rule's own name), `renaming an ON SELECT rule is not allowed` and `non-view rule … must not be named "_RETURN"` (42P17). `DROP RULE`: `UndeclaredRule` unless `IF EXISTS` (also for a missing relation), `DependentObject` for `"_RETURN"` of a view (2BP01, even with `IF EXISTS` and `CASCADE`). `ALTER TABLE … ENABLE | DISABLE RULE` takes tables, partitioned tables and (not modelled) temporary ones; a view, a materialized view and a foreign table are 42809 (the dialect words it `AlterTableTargetNotTable`, as for every `ALTER TABLE` on a view), a missing rule is `UndeclaredRule`.

**The `"_RETURN"` rule** replaces the view's query and keeps its options, comments and column list; the target list must match the view's columns exactly, as `checkRuleResultList` checks them. `RETURNING` is checked against the columns of the rule's relation, a view's as `analyseQuery` types them.

**Follows its relation.** `DROP TABLE`, `DROP VIEW` and their `CASCADE` paths, `DROP SCHEMA … CASCADE` and `ALTER … SET SCHEMA` / `RENAME` of a table or view (`dropRulesOn`, `retargetRules` in `model/rules.ts`, called by `dropTables`, `removeViews` and the carry functions of `model/alterations.ts`), and `ALTER SCHEMA … RENAME` (`renameNamespace`) drop or move the rules of the relation (`Structure.rules`).

**Refusals on data statements.** See "Rule refusals" below (PGO-09-5); no data statement on a relation with rules is `NotModelledYet` except through a view's automatic update ("Rule rewrite in data flows", limit 1).

**Write-back.** `fromDatabaseSchema` writes `CREATE RULE` for each rule after the triggers and their states, so after every relation, function and type it reads, then `ALTER TABLE … ENABLE | DISABLE RULE` when `enabled` is set. `canonicalDatabaseSchema` keeps the rules sorted. `extract` puts a rule in the part of its relation. `lowerMigration` writes them ("Rules in a migration").

**Known limits.** (1) The enum literals of a rule do not follow `ALTER TYPE … RENAME VALUE` ("Rule dependencies"). (2) A rule on a temporary table is `NotModelledYet`, on an external table `ExternalTriggerTarget`. (3) `OLD` and `NEW` are found by name, so a `FROM` alias named `old` or `new` counts as a use. (4) The type of the condition is not checked to be `boolean`. (5) `applyRenames` retargets the rules of a renamed table but does not rewrite their text (the diff then replaces them). (6) PostgreSQL's `rule WHERE condition cannot contain references to other relations` is not reached by any form (a subquery is a sublink); no check is made for it.

### Rule dependencies (PGO-09-3)

PostgreSQL records a normal dependency of a rule on every relation, column, function and type its condition and actions read or write, the columns of its own relation (`OLD`, `NEW`) included. The model has the same dependencies, through the walks views and `BEGIN ATOMIC` bodies use; no second walk exists.

- **Drops.** `DROP TABLE | VIEW | MATERIALIZED VIEW | SEQUENCE | FUNCTION | AGGREGATE | TYPE | DOMAIN` and `ALTER TABLE … DROP COLUMN` of what a rule reads or writes are `DependentObject` (2BP01) with PostgreSQL's wording, `rule r on table public.t depends on table public.x`. `CASCADE` (and `DROP SCHEMA … CASCADE`) drops the rule only. A rule on a relation that goes in the same statement does not hold it back. Code: `ruleReadersOf`, `removeRules`, `ruleLabel` in `model/alterations.ts` (`dropTables`, `dropViews`, `removeViews`, `releaseSequence`, `dropColumn`); `functionDependents` has a `rule` kind (`FunctionDependent.rule`, `.on`) that `dropFunctions` refuses or removes (`removeCaller`); `typeUsers` yields the rules, so `dropTypes` (DROP TYPE and DOMAIN, and what uses an extension's types) refuses or removes them.
- **Retype.** `ALTER COLUMN … TYPE` of a column a rule reads is `IncompatibleChange` (0A000), `cannot alter type of a column used by a view or rule: rule r on table public.t depends on column a` (`ATExecAlterColumnType`, checked natively on 18.7). A view in the same place still gives `DependentObject`; PostgreSQL's SQLSTATE for both is 0A000.
- **Renames and moves.** `rewriteRule` (`model/rules.ts`) applies a `RelationChange` to the condition and actions with `rewriteRelation`, as for view queries, with `OLD` and `NEW` of the rule's relation as entries (the condition of an `INSERT` rule sees `NEW`, of a `DELETE` rule `OLD`, so bare column names resolve). `carryRules` calls it from the table, view and sequence carries (`carry`, `carryView`, `relocateSequence`): table, view and sequence rename and move, `RENAME COLUMN` (of the rule's own relation too). A column rename keeps the output name as PostgreSQL does (`x.c AS a`). Function renames and moves go through `followCallers` (`model/alter-function.ts`); type and domain renames and moves through `carry` of `model/type-changes.ts` (`renameEnums`); schema renames through `requalified` (`model/namespace-changes.ts`). `"_RETURN"` is the view's query, so it keeps what a view query keeps.
- **Not covered.** `ALTER TYPE … RENAME VALUE` does not rewrite the enum literals of rules. A `nextval('seq')` call in a rule is no sequence dependency, as in a view.
- **Tests.** `tests/rules.test.ts` (each dependent kind, retype, renames against the script that wrote the result directly) and `tests/native/rules.ts` (per dependent kind: the 2BP01 message and detail, then `CASCADE`; the retype refusal; scripts whose `pg_rewrite`, `pg_get_ruledef` and `pg_depend` after renames, moves and cascades match the written-back replay).

### Rule rewrite in data flows (PGO-09-4)

ADR 0061 Decisions 11.3, 11.4, 4.1 and 8.2. `ruleRewrite` (`model/rule-rewrite.ts`) builds the queries PostgreSQL runs for an `INSERT`, `UPDATE` or `DELETE` on a relation with rules (`RewriteQuery`, `fireRules`, `rewriteRuleAction`, rewriteHandler.c, REL_18_7); `writeFlows` (`model/data-flow.ts`) lowers each with `dataFlow`, the lowering of its statement kind, and replay checks the same rewrite (`ruleRewriteRefusal` in `database.ts`).

- **Which rules.** `firingRules` (`model/rules.ts`): those of the event on the written relation, in name order; `disabled` and `replica` do not fire under `origin` (`firesOnlyOutsideOrigin`).
- **Building an action.** `OLD` and `NEW` become derived tables joined to the action, as `rewriteRuleAction` adds the statement's join tree: an `INSERT`'s `NEW` is its rows, omitted columns holding their default (a view's own column default, else `NULL`); a one-row `VALUES` joins nothing and `NEW` is replaced by its values. An `UPDATE` or `DELETE`'s `OLD` is `SELECT <target columns> FROM <target>, <FROM | USING> WHERE <statement's WHERE>`, an `UPDATE`'s `NEW` being extra columns `new.<c>` of the same derived table (the `SET` value, else the old value). The target is joined only when the action, the condition or the statement's `WHERE` reads it (`keeporig`); otherwise the `FROM | USING` items are. The action's `WHERE` takes the rule's condition; it takes the statement's CTEs; its `RETURNING` is dropped. `NOTIFY` gives no flow, `SELECT` a `write: "none"` flow.
- **Order.** `ALSO` adds actions; an unconditional `INSTEAD` drops the statement; a conditional `INSTEAD` adds its actions under the condition and keeps the statement under `(condition) IS NOT TRUE` (`AddInvertedQual`); `NOTHING` adds nothing. An `INSERT` runs before its actions, an `UPDATE` or `DELETE` after. Actions are rewritten again by the rules of what they write; an event already on the stack for the same relation is `IncompatibleChange` (42P17) `infinite recursion detected in rules for relation "t"`.
- **Opacity.** All flows carry the statement's index and compose on one snapshot (`composeFlows`). A query that reads a table an earlier query of the rewrite writes (its target or side writes, or "every table") gets rows `Opaque` and values `Opaque` over their reads (`rewrittenFlows`); so does a query that could not be built exactly (a partial or `= (query)` assignment, a whole-row `OLD | NEW` of an `UPDATE`, an omitted identity or domain column read through `NEW`, `DEFAULT` in an action's `VALUES`).
- **Views.** `viewPath` (`model/view-writes.ts`) takes rules first: an unconditional `INSTEAD` rule for each operation gives the `Rule` path (the view is writable); without one or an `INSTEAD OF` trigger, a conditional `INSTEAD` rule refuses the write with PostgreSQL's `Views with conditional DO INSTEAD rules are not automatically updatable.` (55000, native); an automatically updatable view with `ALSO` rules keeps the write.
- **Calls and facts.** Each query's calls are its own `runCalls`, rule conditions and actions included, so a volatile call in a fired action gives that flow `sideWrites: "every table"`. `rewrittenFacts` gives `onDataStatement` the reads and writes of every query, the writes of the other relations as `parts`.
- **Refusals.** `RETURNING`, `ON CONFLICT`, `MERGE` and data-modifying `WITH` parts are no longer waiting: see "Rule refusals".
- **Limits.** (1) A firing rule of any kind (`ALSO`, conditional or unconditional `INSTEAD`) on a relation an automatic view update reaches (a lower view or the base table) is `NotModelledYet`: the rewrite applies the rules of the relation a query names only. It applies to the statement's own queries, to its data-modifying `WITH` parts and to the queries a part is rewritten into. `ruleRewriteRefusal` (`database.ts`) checks it after the 0A000, 42P17 and `viewPath` refusals, on the levels `resolveDataStatement` returns as `view`; `onDataStatement` surfaces the same refusal, so no such statement is lowered. Tests: `tests/rule-flows.test.ts` ("not modelled yet", "refused, not lowered"). (2) `INSERT … SELECT` and multi-row `VALUES` reach the action through a derived table, and the kept statement under a conditional `INSTEAD` through `SELECT … WHERE … IS NOT TRUE`; the lowering gives their values, and `IS NOT TRUE`, as opaque, which is sound but not exact. (3) A `FROM` alias `old` or `new` in an action is read as the rule's row.
- **Changed.** `INSERT`, `UPDATE` and `DELETE` on relations with rules are no longer `NotModelledYet`. `ViewPath` gains `Rule`; `firingRules`, `insteadRule` and `ruleDefinitionOf` are in `model/rules.ts`.
- **Tests.** `tests/rule-flows.test.ts`; `tests/native/rule-flows.ts` compares the rows PostgreSQL writes with the flows (`ALSO` on `INSERT` and `DELETE`, conditional `INSTEAD`, `INSTEAD` on a view) and the 42P17 and 55000 refusals.

### Rule refusals (PGO-09-5)

ADR 0061 Decision 11.5. PostgreSQL 18.7's refusals (`RewriteQuery`, rewriteHandler.c), all 0A000, reported as `IncompatibleChange` with PostgreSQL's message, its detail or hint after a period (`rulesRefusal`, `ruleRewrite`, `partsRewrite` in `model/rule-rewrite.ts`; `ruleRewriteRefusal` in `database.ts`). Checked natively (`tests/native/rule-flows.ts`, `decision115`):

- **`RETURNING`.** A fired `INSTEAD` rule, conditional or not, drops the statement, so the statement needs an unconditional `INSTEAD` rule with a `RETURNING` in one of its actions: `cannot perform INSERT | UPDATE | DELETE RETURNING on relation "t". You need an unconditional ON INSERT | UPDATE | DELETE DO INSTEAD rule with a RETURNING clause.` `ALSO` rules never refuse it; an `INSTEAD NOTHING` or `INSTEAD NOTIFY` rule does. The first such action replaces the statement and keeps its own `RETURNING`. It is checked before `ON CONFLICT`.
- **`ON CONFLICT`.** `INSERT with ON CONFLICT clause cannot be used with table that has INSERT or UPDATE rules` when a fired `INSERT` rule has an action (`NOTIFY` too; `NOTHING` has none, so `DO INSTEAD NOTHING` is accepted) or the table has any `UPDATE` rule, in any state (`hasUpdate` of `matchLocks`). A view with rules that do not act is updated automatically and is accepted.
- **`MERGE`.** `cannot execute MERGE on relation "t". MERGE is not supported for relations with rules.` for a table or view with a rule of any event that fires; `DISABLE` and `ENABLE REPLICA` rules do not count. A `MERGE` in a `WITH` counts.
- **Data-modifying `WITH` parts.** Each part is rewritten as a statement of its own, then must be one query: none is `DO INSTEAD NOTHING rules are not supported for data-modifying statements in WITH`; one `NOTIFY`, `DO INSTEAD NOTIFY rules …` (a fifth message beyond the four of the task); several are the first of `conditional DO INSTEAD rules …`, `DO ALSO rules …` by rule name order, else `multi-statement DO INSTEAD rules …` (each action carries the kind of rule that made it: `Origin`, `querySource`). Nested rewrites count (`INSTEAD` into a table with an `ALSO` rule). One query replaces the part: a single unconditional `INSTEAD` action (a `SELECT` too), or the part itself when a conditional `INSTEAD NOTHING` or `ALSO NOTHING` rule keeps it.
- **`WITH` on the statement.** `WITH cannot be used in a query that is rewritten by rules into multiple queries` when the statement or an action has CTEs (any kind) and its rewrite gives more than one non-`NOTIFY` query. With one it keeps them (`withCtes`).
- **Disabled and replica rules** do not fire (`firingRules`), except as `hasUpdate` above.
- **Flows and facts.** A replaced part's flows are those of its action (`partsRewrite`, `writeFlows`); when the part had a `RETURNING`, the statement's own flows are opaque, because the rows it reads come from the rule's `RETURNING`, substituted into the statement's by PostgreSQL. `rewrittenFacts` adds the reads, writes and parts of the replacing queries to the part's own (the writes of the replaced table stay, a sound superset).
- **Limit.** `RETURNING` of a rule action reached through a view's automatic update is not modelled (limit 1 of "Rule rewrite in data flows").

**Breaking changes.** `PostgresqlStatementMembers` gains `ALTER_RULE`, `DROP_RULE` and `RULE`, and `Statement` the rule statements; `ENABLE | DISABLE RULE` no longer gives `NotModelledYet`; `fromDatabaseSchema` no longer refuses `rules`; `Structure` and `State` gain `rules`; `analyseQuery` takes one or several outer relations, `resolveDataStatement` takes the rows of a rule; `withTriggerState` and `triggerStateOf` take any object with a `definition`.

### Rules in a migration (PGO-09-6)

ADR 0061 Decision 2.5. `ruleOperations` (`migration/rules.ts`, called by `lowerMigration`) works on the `rules` procedures and writes:

- **Phases.** Drops go in phase 2c with the triggers, before any statement that could change what the rule reads, writes or is on; writes go in phase 12a after the triggers and before the event triggers, once every relation, column, function and view is in its final form. Reason: a rule is a leaf (nothing depends on it), PostgreSQL refuses to drop or retype what a rule uses (2BP01, 0A000), and a rule is never needed by another statement of the migration.
- **Statements.** `CreateRule` is `CREATE RULE`; `DropRule` is `DROP RULE name ON t` (never `IF EXISTS` or `CASCADE`), none when its relation is dropped in the migration (the relation takes it); `ReplaceRule` is `CREATE OR REPLACE RULE` when the definition differs, `ALTER TABLE … ENABLE [REPLICA | ALWAYS] | DISABLE RULE` when only `enabled` does (`ENABLE` for a removed state). `OR REPLACE` keeps the state of the rule, so a replaced rule whose state differs is followed by the state. A created rule is followed by its state. `"_RETURN"` is never listed.
- **Recreated rules.** A kept or replaced rule is dropped before and created again after when its relation, or a relation it reads or writes, is dropped, recreated (a view in `viewDrops`) or changed in a way that seeds the view closure (`viewSeeds`: rename, move, column removal or retype), or when it calls a function the migration drops or recreates (`dependents` of kind `rule`). A rule that stays but uses a rebuilt enum is `UnsatisfiableOrder`, as for triggers.
- **Changed.** `UnsupportedRule` is gone; `MigrationOperation` gains `CreateRule` and `DropRule`, and `ENABLE | DISABLE RULE` joins the `ALTER TABLE` actions it writes; `applyRenames` retargets rules; the native catalog snapshot gains `rules` (`pg_rewrite` but `"_RETURN"`: name, relation, event, `is_instead`, `ev_enabled`, `pg_get_ruledef`).
- **Tests.** `tests/rule-migrations.test.ts`; fixtures `migrations-driver-pending/rule-create`, `rule-replace`, `rule-state` and `rule-recreate-dependency` (the driver still refuses rules) run natively up and down.

## Policies (ADR 0061 Decision 12.1, PGO-10-2)

`CREATE POLICY name ON [schema.]table [AS PERMISSIVE | RESTRICTIVE] [FOR ALL | SELECT | INSERT | UPDATE | DELETE] [TO role [, …]] [USING (expr)] [WITH CHECK (expr)]`, `ALTER POLICY name ON table RENAME TO new`, `ALTER POLICY name ON table [TO …] [USING (…)] [WITH CHECK (…)]` and `DROP POLICY [IF EXISTS] name ON table [CASCADE | RESTRICT]` (`codecs/policy.ts`, tags `CreatePolicy`, `AlterPolicyChange`, `AlterPolicyRename`, `DropPolicy`; `ALTER POLICY` is one codec returning either). Roles are `Grantee` nodes read by `publicOrRole` of `codecs/grant.ts` (`PUBLIC` or `roleSpec`; `GRANT` reads its list with the same reader). Printing is canonical: `PERMISSIVE` and `FOR ALL` are read and not kept, `RESTRICT` too. `FOR INSERT … USING` and `FOR SELECT | DELETE … WITH CHECK` are parse errors with PostgreSQL's 42601 messages (`only WITH CHECK expression allowed for INSERT`, `WITH CHECK cannot be applied to SELECT or DELETE`); the encoder refuses them too. The command tag is `CREATE | ALTER | DROP POLICY`.

**Model** (`model/policies.ts`; core `policies`, sorted by table then name, names unique per table). `identity` is `{ schema of the table, name }`, `target` the table. `definition` keys: `command` (`select`, `insert`, `update`, `delete`; absent for `ALL`), `restrictive: true` (absent for `PERMISSIVE`), `roles` (absent for `PUBLIC`), `using` and `check` (absent when not written). The expressions are resolved as a table `CHECK` is (`calls` at the `check` position, typed by the ADR 0057 helper over the table) and then `resolveQuery`, so subqueries and calls are stored qualified; the names resolve over `SELECT expr FROM table`, so the table is in scope bare or qualified and a subquery sees it. Enum labels in the expressions follow `ALTER TYPE … RENAME VALUE` (`mapEnumLiterals`).

**Planner decision: `roles` as written** (Decisions 2.3 and 15.1). Role names are folded unless quoted; `CURRENT_ROLE` and `CURRENT_USER` are both recorded as `CURRENT_USER` (PostgreSQL resolves both to the current role, so the model does not tell them apart); `SESSION_USER` as `SESSION_USER`; the list is deduplicated and sorted, because PostgreSQL uses `polroles` as a set; a list that holds `PUBLIC` is `PUBLIC`, so `roles` is absent (the engine ignores the other roles with a warning), and so is a role written `"public"`, which the engine reads as `PUBLIC` too (checked natively). Unlike `OWNER TO CURRENT_USER`, which leaves the owner absent because the creating role is the default owner, a policy's role word is no default (absent means `PUBLIC`), and replay does not know the running role, so the word is the faithful record. Roles are never checked: a role that does not exist is not refused.

**Checks** (PostgreSQL 18.7, native test `tests/native/policies.ts`), the first one reported. The table must be a table or a partitioned table: a view, a materialized view or a sequence is `WrongObjectKind` (42809, `"v" is not a table`), a missing table `UndeclaredTable`, an external table `ExternalTriggerTarget` and a temporary one `NotModelledYet` (as for rules). `DuplicatePolicy` (42710, `policy "p" for table "t" already exists`), also for a `RENAME` onto a taken name or its own; `UndeclaredPolicy` (42704, `policy "p" for table "t" does not exist`) for `ALTER` and for `DROP` without `IF EXISTS`, which has no effect on a missing policy and on a missing table. `ALTER POLICY` with `USING` on an `INSERT` policy, or `WITH CHECK` on a `SELECT` or `DELETE` one, is `IncompatibleChange` (a replay refusal, since the command comes from the model) with the 42601 words of `AlterPolicy`: `only WITH CHECK expression allowed for INSERT`, `only USING expression allowed for SELECT, DELETE` (not the `CREATE` wording). Aggregates and window functions are `IncompatibleChange` (`… are not allowed in policy expressions`, `callPlacementProblem`); a set-returning function outside a subquery is `SetReturningFunctionCall` (a built-in one whose overloads all return sets, `setReturningCall`, or a declared one). `ALTER POLICY` replaces the parts it names only; `TO PUBLIC` removes `roles`. Names are checked by `resolveDataStatement`, the types by `analyseQuery`.

**Dependencies** (Decision 2.6; `model/alterations.ts`, the helpers that views and rules use: `ruleReadersOf`, `removeRules`, `carryRules` and `columnDependents` now take policies too). Dropping the table drops its policies; renaming or moving it, its columns, or its schema rewrites the stored expressions and moves the policy (`retargetPolicies`, `dropPoliciesOn`). The relations, columns (the table's own included), functions and types the expressions read are dependencies: a drop without `CASCADE` is `DependentObject` (`policy p on table t depends on table u | view v | sequence q | function f(integer) | column c of table u`), `CASCADE` drops the policy only (`dropTables`, `removeViews`, `releaseSequence`, `dropFunctions`, `dropColumn`, `dropTypes`). A type change of a column a policy reads is `IncompatibleChange` with PostgreSQL's 0A000 `cannot alter type of a column used in a policy definition` (any policy that reads the column, on its table or another). Renames and moves of tables, views, sequences, functions, types, domains and schemas follow (`rewritePolicy`, `rewriteRule`'s twin; `FunctionDependent` and `TypeUser` gain `policy`).

**Write-back.** `fromDatabaseSchema` writes `CREATE POLICY` after the rules, so after its table and every relation, function and type its expressions read; the roles are written as recorded, `CURRENT_USER` and `SESSION_USER` as the keywords. `canonicalDatabaseSchema` keeps the policies sorted; `extract` puts a policy with its table.

**Known limits.** (1) The type of an expression is not checked to be `boolean` (PostgreSQL: 42804 `argument of POLICY must be type boolean`). (2) `nextval` in an expression is refused as in every declaration expression (`UnsupportedSequenceFunction`), though PostgreSQL accepts it. (3) `ALTER TABLE … OWNER TO`, roles and `COMMENT ON POLICY` belong to other roadmaps; the two `TO` forms and the `ALTER POLICY` probes that need a policy with a role stay blocked by their `cov_obj_pol` setup in the coverage report. (4) A set-returning built-in is found by name: an overload of the same name declared in a schema off the search path is not told apart.

**Breaking changes.** `PostgresqlStatementMembers` gains `ALTER_POLICY`, `DROP_POLICY` and `POLICY`, and `Statement` the policy statements; `fromDatabaseSchema` and `lowerMigration` no longer refuse `policies` (`UnsupportedPolicy` is gone); `Structure`, `TypeStructure` and the replay state gain `policies`; `FunctionDependentKind` gains `policy`; `GRANT` and `CREATE POLICY` share `publicOrRole` and `encodeGrantee`; `retargetRules` and `dropRulesOn` are generic over rules and policies.

## Policies in a migration (PGO-10-4)

ADR 0061 Decision 2.5. `policyOperations` (`migration/policies.ts`, called by `lowerMigration`) works on the `policies` procedures, as `ruleOperations` does for rules:

- **Phases.** Drops go in phase 2c with the rules, before anything that could change what the policy reads or is on; writes go in phase 12a after the rules, so after the table, its row-security properties (phase 9d, `SetRowSecurity`, `SetForceRowSecurity`), and every relation, column and function the expressions read. Row security needs no order of its own: PostgreSQL accepts a policy on a table without it.
- **Statements.** `CreatePolicy` is `CREATE POLICY`; `DropPolicy` is `DROP POLICY name ON t` (never `IF EXISTS` or `CASCADE`), none when its table is dropped in the migration; `AlterPolicy` is `ALTER POLICY` with only what changed: `TO` (a removed list is `TO PUBLIC`), and a new or changed `USING` or `WITH CHECK`.
- **Drop and create.** What `ALTER POLICY` cannot do (`AlterPolicy`, policy.c): a changed command or `PERMISSIVE`/`RESTRICTIVE`, and a removed `USING` or `WITH CHECK`. The same applies when the policy's table is dropped and created again, a relation it reads is dropped, recreated or seeds the view closure (`viewDrops`, `viewSeeds`), a function it calls is dropped or recreated, or it names (by column name, conservatively) a column of its table that the migration drops or retypes.
- **Enum rebuilds.** A kept policy that reads a rebuilt enum is refused as a rule is.
- **Changed.** `UnsupportedPolicy` is gone from PostgreSQL's lowering (its fixture `unsupported/unsupported-policy` with it); `MigrationOperation` gains `CreatePolicy`, `AlterPolicy` and `DropPolicy`; the native catalog snapshot gains `policies` (`pg_policies`).
- **Tests.** `tests/policy-migrations.test.ts`; fixtures `migrations-driver-pending/policy-create`, `policy-alter`, `policy-recreate` and `policy-with-row-security` (the driver still refuses policies and row-level security) run natively up and down.

## Extended statistics (ADR 0061 Decision 14.2, PGO-12-2, PGO-12-2-b)

Codec `codecs/statistics.ts` (`CreateStatistics`, `AlterStatistics*`, `DropStatistics`), model `model/statistics.ts` (core `statistics`, sorted by schema then name), replay in `database.ts` (`createStatistics`, `alterStatistics`, `dropStatistics`), tests `tests/statistics.test.ts` and `tests/native/statistics.ts` (names, `pg_statistic_ext` and `pg_get_statisticsobjdef` compared with the written-back replay, every message below).

**Syntax.** `CREATE STATISTICS [IF NOT EXISTS] [[schema.]name] [(kind, …)] ON term, … FROM [ONLY] table`: a term is `stats_param` of `gram.y`, as for an index (`index_elem`): a column, an expression in parentheses or a `func_expr_windowless` without them (`lower(c)`, `COALESCE(…)`, `CAST(…)`, `CURRENT_DATE`, `TRIM(…)`, the XML and JSON constructors). `bareTerm` (`codecs/expression/bare-term.ts`) is the one predicate of both readers; the encoder writes a bare form without parentheses and any other expression with them, so each node has one written form. A call with `OVER`, `FILTER` or `WITHIN GROUP`, a `::` cast and an operator are not bare. `ONLY`, `*` and an alias are read and not kept (the engine ignores the alias, and an expression reads the table by its own name). A kind other than `ndistinct`, `dependencies` and `mcv` is a parse error (42601, `unrecognized statistics kind "x"`). `ALTER STATISTICS` has `IF EXISTS` only before `SET STATISTICS`, as `gram.y` does; `ALTER … OWNER TO` takes a role as `ALTER SEQUENCE` does.

**Model.** `identity` is `{ schema, name }` (names are unique per schema, whatever the table), `target` the table. `definition` keys: `columns` (column names in the order of the table, `stxkeys`; a column in parentheses is a column), `expressions` (resolved by `calls` at the `check` position, in written order, the table's qualifier taken off so that `t.a + 1` and `a + 1` are one expression), `postgresql:kinds` (a subset in the order `ndistinct`, `dependencies`, `mcv`; absent when all three apply, which is the default), `postgresql:owner` (ADR 0061 Decision 2.3) and `postgresql:statisticsTarget` (0 to 10000, as `statisticsEntry` clamps; absent at `DEFAULT` and -1). Both keys are absent from the comparison of `CREATE STATISTICS IF NOT EXISTS` with an existing object.

**Names.** A given unqualified name goes to `public` (the first schema of the search path), whatever the table's schema; an omitted name to the table's schema, derived as `ChooseExtendedStatisticName` does: `table_term_term_stat`, a term being the column or `expr` (also for `(a)`), the terms stopping at 63 bytes (`columnsAddition`), `makeObjectName`, and `stat1`, `stat2`… while the name is taken by statistics of that schema (`derivedStatisticsName`). `ALTER STATISTICS` and `DROP STATISTICS` find unqualified names in `public`.

**Checks** (PostgreSQL 18.7, `statscmds.c`; the first one reported). The table is a table, a partitioned table or a materialized view (typed as `CREATE INDEX` types it): a view, sequence or index is `WrongObjectKind` (42809, `cannot define statistics for relation "v"`), a missing one `UndeclaredTable`, an external one `ExternalTriggerTarget`, a temporary one `NotModelledYet` (as for policies). A named statistics in a missing schema is `UndeclaredNamespace`; an existing name is `DuplicateStatistics` (42710), or with `IF NOT EXISTS` no effect when the object is the same (same table, columns, expressions and kinds) and `IgnoredIfNotExists` otherwise (the engine skips the statement before it reads the terms, so one that would be refused also gives `IgnoredIfNotExists`). More than 8 terms, columns and expressions together, is refused first: `IncompatibleChange` with PostgreSQL's 54011 message (`cannot have more than 8 columns in statistics`; a program limit has no code of its own, ADR 0061 Decision 14.2 (a)). Then in order, per term: a system column is `IncompatibleChange` (0A000), an unknown column `UndeclaredColumn`, a column whose type has no default btree operator class `IncompatibleChange` (0A000, `column "j" cannot be used in statistics because its type json has no default btree operator class`), a repeated column or expression `DuplicateColumn` (42701), a qualifier of another table `UndeclaredTable` (42P01), a subquery `IncompatibleChange` (0A000), an aggregate or window function `IncompatibleChange` (`callPlacementProblem`, `… are not allowed in statistics expressions`), a set-returning function `SetReturningFunctionCall`, an expression of such a type among several terms `IncompatibleChange` (0A000, `expression cannot be used in multivariate statistics because its type json has no default btree operator class`; a single expression needs none). `hasDefaultBtreeClass` (`model/operator-classes.ts`) decides it as `lookup_type_cache` does: a domain follows its base type, an array its element type, enums, ranges and composite types have a class, a base type declared with `INPUT` none; `cidr` and the `reg*` types use `inet` and `oid`; an extension type is taken to have one, and a composite type is not searched for fields without one (PostgreSQL's `record_cmp` check). The engine takes volatile and stable functions (`random()`, `now()`, `CURRENT_DATE`) in statistics expressions, so no immutability check is made (native tests). Fewer than two columns with no expression, and kinds on a single expression, are `IncompatibleChange` (42P17, 0A000). `ALTER`: a missing object is `UndeclaredStatistics` (42704, `statistics object "s.x" does not exist`, as written), a missing schema `UndeclaredNamespace` (3F000); `IF EXISTS` (only `SET STATISTICS`, and `DROP`) skips both. A target below -1 is `IncompatibleChange` (22023); above 10000 it is 10000. `RENAME TO` and `SET SCHEMA` onto a taken name are `DuplicateStatistics` (a rename onto its own name too); a move to the schema it is in has no effect. A `DROP` list drops all of its objects or none.

**Lifecycle** (native tests). Dropping a table, partition or materialized view drops its statistics; dropping a column that a statistics object reads (as a column or in an expression) drops the whole object, `CASCADE` or not. Table, column and schema renames follow (`rewriteStatistics`, `retargetStatistics`, `carryRules`); a table that moves schema leaves its statistics in their schema; `ALTER SCHEMA … RENAME TO` renames the schema of the statistics too; `DROP SCHEMA` refuses a schema that holds statistics (`statistics object s.x`) and `CASCADE` drops them with the tables, even those of another schema. A retyped column keeps its statistics, whose expressions are not typed again (as for index expressions).

**Write-back.** `fromDatabaseSchema` writes `CREATE STATISTICS schema.name [(kinds)] ON columns, (expressions) FROM schema.table` after the policies, then `ALTER STATISTICS … SET STATISTICS n` and `OWNER TO` when recorded. `diff` and `generate`: see "Statistics in a migration".

**Dependencies of expressions.** The functions, types and enum labels an expression names are dependencies, through the walkers of policies: `functionDependents` has a `statistics` kind (`statisticsExpressions`), `typeUsers` a `statistics` owner, and `mapEnumLiterals` maps the expressions as it does policies. `DROP FUNCTION`, `DROP ROUTINE`, `DROP TYPE`, `DROP SCHEMA` and `DROP EXTENSION` without `CASCADE` are `DependentObject` (2BP01, `statistics object public.st depends on …`; the engine's detail leaves the schema off when it is on the search path), and with it drop the statistics. `ALTER FUNCTION`/`ROUTINE` and `ALTER TYPE` rename and move rewrite the expression, `RENAME VALUE` the labels, and `ALTER SCHEMA … RENAME` the schema in it (native tests).

**Open.** Comments on statistics are PGO-12-5 and PGO-12-6.

**Breaking changes.** `PostgresqlStatementMembers` gains `ALTER_STATISTICS`, `DROP_STATISTICS` and `STATISTICS`, and `Statement` the statistics statements; `fromDatabaseSchema` no longer refuses `statistics`; `Structure` and the replay state gain `statistics`.

**Driver** (PGO-12-7). `canonicalDatabaseSchema` keeps `statistics`, sorted, without `postgresql:owner` and with each expression reduced to `null` (presence only, as a check's). `restoreDefinitions` takes `ExtractDefinitions.statistics` (`pg_get_statisticsobjdef`) and restores the expressions; `schemaParts` puts `ALTER STATISTICS` in the part of the `CREATE STATISTICS` it follows. See the driver's DEVELOPMENT.md, "Statistics".

## Statistics in a migration (PGO-12-4)

ADR 0061 Decisions 2.5 and 14.2. `statisticsOperations` (`migration/statistics.ts`, called by `lowerMigration`) works on the `statistics` procedures as `policyOperations` does for policies:

- **Phases.** Drops go in phase 2c after the policies, before anything they read can go or change; writes go in phase 12a after the policies, so after the table, its columns, the functions and the types the expressions use.
- **Statements.** `CreateStatistics` is `CREATE STATISTICS` followed by `SET STATISTICS n` and `OWNER TO` when recorded (`statisticsSyntax`, the write-back's own); `DropStatistics` is `DROP STATISTICS s.n` (never `IF EXISTS` or `CASCADE`), none when the table is dropped in the migration; `AlterStatistics` is `SET STATISTICS n | DEFAULT` for a changed or removed target and `OWNER TO role | CURRENT_USER` for a changed or removed owner.
- **In place or not.** Only the target and the owner are in place. Terms, kinds, or another table are a drop and a create (the object keeps its name). So is a statistics object whose table is dropped or created again (also a materialized view rebuilt), that reads a column the migration drops (PostgreSQL drops the whole object with the column), or that calls a function the migration drops or creates again (`DROP FUNCTION` is `RESTRICT`).
- **Renames follow.** `applyRenames` (`renameStatistics`) gives statistics the renamed table and column names; a table that changes schema leaves them in theirs; `ALTER SCHEMA … RENAME` pairs them with the objects of the schema (`schema-renames.ts`). Nothing is written for them.
- **Retype.** `ALTER COLUMN TYPE` rebuilds statistics that read the column and keeps their owner and terms, not their target (PostgreSQL 18.7, native fixture `statistics-retype`); a recorded target is written again right after.
- **Enum rebuilds.** A kept statistics object that reads a rebuilt enum is refused as a policy is.
- **Changed.** `UnsupportedStatistics` is gone from PostgreSQL's lowering (its fixture `unsupported/unsupported-statistics` with it); `MigrationOperation` gains `CreateStatistics`, `AlterStatistics` and `DropStatistics`; the native catalog snapshot gains `statistics` (`pg_statistic_ext`: definition, target, owner).
- **Tests.** `tests/statistics-migrations.test.ts`; fixtures `migrations/statistics-create`, `-alter`, `-recreate`, `-function`, `-matview`, `-retype`, `-rename`, `-move` and `-schema-rename` (moved from `migrations-driver-pending` by PGO-12-7: they apply through the driver too).

## Row security in data flows (PGO-10-3)

ADR 0061 Decisions 12.2, 12.3 and 8.2; tests in `tests/row-security-flows.test.ts`.

**Which tables.** A table with `postgresql:rowSecurity` (forced or not, same flows). `resolveDataStatement` finds them among the tables a statement reads and the one it writes, through views, subqueries and the policies' own reads (`DataResolution.rowSecurity`, by table key; descendants and partitions of a secured table get its entry). A statement on no such table runs the old path: `dataFlow` returns `unsecuredFlow`'s flows untouched.

**Policies that apply** (`policiesFor`, roles ignored, `PERMISSIVE` and `RESTRICTIVE` alike, those for `ALL` included). A table read as a source or in a subquery: `SELECT` policies. The written table: those of the command (`UPDATE`, `DELETE`; `INSERT` for its checks; each action's command for `MERGE`, which also reads its target), plus `SELECT` as in rowsecurity.c when the statement reads existing rows (a column of the target in its reads, `RETURNING`, `ON CONFLICT`, `MERGE`). `ON CONFLICT DO UPDATE` adds `UPDATE`. A subquery that reads the target without naming a column of it (`count(*)`) does not add `SELECT` policies to the matched rows: the command's policies and default deny still filter them.

**Flows.** `secured` (`model/data-flow.ts`) wraps each flow whose `rows.sources` has a secured table: `Total` becomes `Filtered` by an `OpaqueCondition` over the reads of the `USING` of the applicable policies (none for default deny), `Filtered` gets it `And`ed, other shapes become `Opaque`, except `MayMultiply` on an `UPDATE` or `DELETE`, which keeps its own question. The matched target of an `UPDATE` or `DELETE` uses the policies of its command, every other source those of `SELECT`. A read through a view is already `Opaque`. `TRUNCATE` flows are not touched; foreign-key checks and actions add no flow of their own, so none is filtered. `INSERT`, `UPDATE` and `MERGE` writes keep `mayAbort: true` (a row failing `WITH CHECK` is 42501 at run time).

**Reads and calls.** The `USING` and `WITH CHECK` of the applicable policies are read as part of the statement (columns of the table and relations their subqueries read, recursively, so a secured table read by a policy brings its own) and join `runCalls`: a volatile function in a policy gives `sideWrites: "every table"`.

**Limit (Decision 12.3).** Replay does not know the role that runs a migration. A superuser, a `BYPASSRLS` role or, without `FORCE`, the table's owner sees every row, so the checks may ask an extra question (rows treated as filtered that are all written) but never miss one. Only the rows and reads are modelled: the `WITH CHECK` result is never decided statically.

## Extensions: CASCADE, UPDATE, SET SCHEMA, DROP (PGO-11-2)

ADR 0061 Decisions 13.1, 13.2, 13.5, 13.6 and the planner decisions 2 to 7; members are PGO-11-3.

- **Catalog.** `ExtensionEntry` has `relocatable` and `defaultVersion` (PostgreSQL 18.7 control files; `vector` by hand, with the rest of its entry). `tests/native/…` `the extension catalog entry of X matches the server` asserts both against `pg_available_extensions` and `pg_available_extension_versions`. Every catalog extension is relocatable, so the 0A000 refusal of `SET SCHEMA` is tested with an injected `lookup` (`setExtensionSchema`).
- **Codecs.** `CreateExtension.cascade` (any position among `SCHEMA`/`VERSION`, printed last; a repeat is a redundant option). `DECLARE EXTERNAL EXTENSION … CASCADE` is still refused. `ALTER EXTENSION` is one codec returning `AlterExtensionUpdate` (`version` absent without `TO`) or `AlterExtensionSetSchema`; `ADD` and `DROP` are `AlterExtensionMember` (PGO-11-3, below). `DropExtension` is `{ extensions: { name, quoted? }[], ifExists?, cascade? }`. `FROM old_version` stays a parse error.
- **Unlisted extensions** are accepted and recorded; `UnknownExtension` is gone. They provide nothing (`extensionByName(...)?` everywhere), so `DROP EXTENSION` of one cannot see dependents (Decision 15.3).
- **CASCADE on create** declares the catalog's required extensions (`requiredExtensions`) not yet declared, in the same schema, unpinned; `extensionPositions` counts them as declared at that statement. No catalog entry requires another, so only unit tests with an injected lookup reach the closure.
- **UPDATE without TO** pins `defaultVersion` (catalog) or removes the pin (unlisted).
- **SET SCHEMA** (`setExtensionSchema`) follows PostgreSQL's order, checked natively: extension (42704), schema (3F000), already there (no change, even when not relocatable), then relocatability (0A000 `extension "x" does not support SET SCHEMA`). The model's types, calls and function keys named through the extension are requalified (`movedTo`, only those of the extension, not every name in the schema). Limits: `DECLARE EXTERNAL` objects that use its types keep the old schema (Decision 13, planner item 6); members are PGO-11-3.
- **DROP EXTENSION** (`dropExtensions`): a list drops all or none (`saved` restores the structure, now shared in `alterations.ts`); `IF EXISTS` skips a name no statement declares, not an external one. Listed extensions may require one another. `CASCADE` also drops the managed extensions that require a dropped one, the indexes that use its access methods or operator classes, the **columns** of its types (not their tables), the functions that name its types, the views that use it, and the policies and rules that use it, each through the helper of its own `CASCADE` (`dropIndexes`, `dropColumn`, `removeViews`, `dropFunctions`). Any other user (a constraint, a default, a trigger, a domain, an external object) is `DependentObject` "…and DROP EXTENSION … CASCADE does not drop it in this model": PostgreSQL drops those, the model does not yet. A cascade that would leave a table without columns is `IncompatibleChange` (the model has no zero-column table). Data flow: `ColumnDropped` and `TableDropped` steps (`extensionDropLosses`, from `ReplayState.extensions`).
- **Tests.** `tests/extensions.test.ts`, `tests/schema-extension-changes.test.ts`; native `tests/native/extensions.ts` compares the catalog and `pg_extension` of the replay written back, for CASCADE, lists, `IF EXISTS`, `RESTRICT`, `SET SCHEMA` and `UPDATE`.
- **Breaking changes.** `UnknownExtension` is gone. `CreateExtension` gains `cascade`. `DropExtension` has `extensions` instead of `name`. `AlterExtensionUpdate.version` is optional; `AlterExtensionSetSchema` is new and `alterExtension` is `Codec<AlterExtension>`. `ExtensionEntry` gains `relocatable` and `defaultVersion`. `updateExtension` takes an optional version; `TypeUser` gains `view`; `ReplayState` gains `extensions`.

### Extension members (PGO-11-3)

ADR 0061 Decisions 13.3, 13.6, 13.7 and 15.2; code in `model/extension-members.ts`. Checked natively on PostgreSQL 18.7 (`tests/native/extension-members.ts`, `tests/extension-members.test.ts`).

- **Codec.** `AlterExtensionMember { action: "ADD" | "DROP", name, member }`, with `member` one of the 29 member kinds of PostgreSQL 18's `ALTER EXTENSION` grammar (`ExtensionMember`). It reuses `routineReferenceCodec` (functions, procedures, routines and the aggregate signature) and the type codec.
- **Key.** `postgresql:memberOf` (`memberOfKey`, `model/identity.ts`) holds the extension's name: in the `options` of schemas, tables, views (materialized ones included) and enums, in the `definition` of sequences, functions (procedures and aggregates), types, domains, collations and event triggers. It is absent for a free object, and `DROP` removes it (an empty `options` of a view or enum goes too). The writers of every kind accept it; renames and moves keep it (`enum-renames.ts` now keeps the other fields of an enum).
- **Checks** (`changeMember`), in PostgreSQL's order: the extension (`UndeclaredExtension`, also when external), the object (`Undeclared<Kind>`; `WrongObjectKind` for a table that is a view and the like; an external table is `Undeclared…` because the model cannot make it a member), `ADD SCHEMA` of the extension's own schema, then `ADD` of a member of any extension and `DROP` of a non-member of this one, both `IncompatibleChange` (55000). A type or function that the catalog provides for a declared extension in that schema is a member of it: `ADD` is 55000. **Limit:** `DROP` of such a catalog member is `NotModelledYet`; a limit of the model (no external type other than enums), not a PostgreSQL refusal; the message says so (ADR 0061 Decisions 13.3 and 15.3, decided 2026-12-18). A later fix would likely add a dialect bag to core `DatabaseExtension`. The kinds of Decision 15.2 are modelled by PGC-09-5 ([below](#extension-members-of-the-catalog-kinds-pgc-09-5)).
- **Effects.** `DROP EXTENSION` drops the members first (`dropMembers`, through the helpers of each kind's `DROP … CASCADE`, in the order event triggers, views, functions, tables, sequences, types, collations, schemas), so a user that is itself a member does not hold the extension back; a non-member that depends on one refuses (`DependentObject`) or, with `CASCADE`, goes. `SET SCHEMA` moves the members in the old schema (`moveMembers`, through `moveTable`, `moveView`, `moveSequence`, `relocate`, `relocateType` and `movedCollation`); a member in another schema is `IncompatibleChange` (0A000, as PostgreSQL), and so is moving into a member schema (55000). A statement that **names** a member in a `DROP` is `DependentObject` (2BP01, `cannot drop table t because extension e requires it`); a `CASCADE` that only reaches a member drops the whole extension and its members, as PostgreSQL does (`lostMembers`, run after each statement only once a member exists, so schemas without members pay nothing). `DROP SCHEMA … CASCADE` drops the extensions in the schema with `CASCADE`. Data flow: `DropExtension` now reports the member tables as dropped, `AlterExtensionSetSchema` renames the member tables.
- **OR REPLACE.** `CREATE OR REPLACE FUNCTION | PROCEDURE | AGGREGATE` keeps `postgresql:memberOf` (`keptByReplace`), as PostgreSQL does; views keep it through `viewOptionKeys`.
- **Cascade rule.** `lostMembers` cascades to an extension only when a lost member's object is gone from the state; a member still present without the key is a replay bug and does not drop the extension.
- **Write-back.** `fromDatabaseSchema` writes `ALTER EXTENSION e ADD kind object` for every member after all the objects (`memberStatements`), by extension and kind; a member of an extension the model does not declare fails with `EncodeError`. A relation or type member also makes its row type and array type members in PostgreSQL (`pg_depend` rows `type t`, `type t[]`); the model keeps one key on the relation or type.
- **Messages.** Objects are described as PostgreSQL does (`table t`, `function f(integer,text)` for procedures and aggregates too; `public` is left out).
- **Breaking changes.** `ExtensionStructure` gains optional `collations` and `namespaces`; `ReplayState` gains `collations` and `namespaces`; `ExtensionDrop` gains `collationUsers`; `dropExtension` takes `collationUsers` and cascades; `setExtensionSchema` takes an out list of moved relations; `relocate` and `notManaged` are exported. `DROP EXTENSION` without `CASCADE` reports its member tables as dropped in the data flow.

### Extension members of the catalog kinds (PGC-09-5)

ADR 0073 Decision 2.7 on ADR 0061 Decision 13.3; code in `model/extension-members.ts`, `extension-member-drops.ts`, `extension-member-moves.ts` and `extension-structure.ts` (the slots). Checked natively on PostgreSQL 18.7 (`tests/native/extension-members.ts`: `pg_depend` rows of deptype `e`, SQLSTATE and message of each refusal, and the catalog written back), unit tests in `tests/extension-members.test.ts`. The 32 `ALTER EXTENSION … ADD | DROP` forms of the roadmap read modelled in the coverage report.

- **Key.** `postgresql:memberOf` in the `definition` of an access method, cast, conversion, operator, operator family, operator class (inside its family), language, text search object, transform, wrapper and server, and in the table `options` of a foreign table. `CREATE OR REPLACE LANGUAGE | TRANSFORM` keep it, renames and moves keep it (the model values are spread), a `DROP` removes the object with it. The slots of `extension-structure.ts` (`Slot`, `mapOf`) read the operator classes out of their families (key: family key, `\u0001`, class key) and `setItem` writes them back.
- **Locate.** The kinds are found by `resolveComment` (PGC-09-3), the same lookups `COMMENT ON` uses, through the `resolve` callback of `changeMember`: a missing object is its `Undeclared<Kind>` code; a built-in one is the same code with "<object> is built in, which no schema file declares" (Decision 14.4, a known limit: PostgreSQL accepts it); an object that a declared catalog extension provides is a member of it (`ADD` is `IncompatibleChange` "already a member", `DROP` the `NotModelledYet` limit of Decision 13.3). `TABLE` naming a foreign table and `FOREIGN TABLE` naming a table are `WrongObjectKind` (42809). Labels are `getObjectDescription`'s, checked natively: `operator ===(integer,integer)`, `access method am`, `cast from obj_enum to integer`, `text search configuration c`, `operator class c for access method btree`, `foreign-data wrapper w`, `transform for integer language plpgsql`; a name in the default schema is left unqualified.
- **Lost members.** The `DROP` statements of the kinds are in `dropTags`: a statement that names a member is `DependentObject` (2BP01, `cannot drop <label> because extension e requires it`); a cast or transform is named by its statement tag alone. A cascade that only reaches a member drops the extension.
- **DROP EXTENSION** (`dropMembers`) drops the members in this order, each through the helper of its kind's `DROP … CASCADE`: event triggers; casts, transforms and conversions; views; foreign tables, servers, wrappers (`removeServer`, `removeWrapper`); text search objects (`dropTextSearchUses`); operator classes and families (`dropClassUses`), operators (`dropOperators`), access methods (`dropAccessMethodDependents`); languages with the functions written in them; then functions, tables, sequences, types, collations and schemas as before. A non-member that depends on a member refuses (`DependentObject`) or, with `CASCADE`, goes. The comments and security labels of a dropped member go through `forgetSlot`. A member foreign table reports no `TableDropped` step: a foreign table holds no local data (ADR 0073 Decision 9.5), as for `DROP SCHEMA`.
- **SET SCHEMA** (`moveMembers`) moves the schema-qualified members in the old schema: conversions, operators (with the uses and the family members that name them), operator families and classes, text search objects (`moveTextSearchObject`, shared with `ALTER TEXT SEARCH … SET SCHEMA`) and foreign tables (as tables). Casts, transforms, languages, access methods, wrappers and servers live in no schema and stay. A member in another schema is refused as before.
- **Write-back.** `modelObjects` lists the kinds after the objects (order key `8`); `withoutMembership` lowers them too (the classes through their family).
- **Breaking changes.** `ExtensionStructure` gains `accessMethods` (a mutable `Map`, also in `Structure`) and `languages`; `changeMember` takes a `resolve` callback; `memberOf` and `bagName` moved to `extension-structure.ts`; `moveTextSearchObject` replaces the inline move of `alterTextSearch`.

### Generate for extension members and moves (PGO-11-4)

- **Membership** (`migration/extension-members.ts`, `planMembers`). `diff` sees `postgresql:memberOf` as a change of the object. The lowering reads the models and procedures without it (`withoutMembership`), drops the procedures that then change nothing (`ReplaceFunction`, `ReplaceView`, `AlterCollation`, `AlterNamespace`, …), and `finish` adds `AlterExtensionMember` operations: releases (`DROP`) first, additions last. A release is written for a kept object that stops being a member, a removed member of a kept extension, a member kept free when its extension is dropped, and a member the plan drops and creates again (which is then added again). A member that the after model removes with its dropped extension loses its own drop operation: only `DROP EXTENSION` removes it (PostgreSQL refuses the drop, 2BP01). Models without members take the unchanged path.
- **Moves.** `MoveExtension` is `SetExtensionSchema`, after creates and updates (phase 2b). Before lowering, the members in the old schema and the catalog types, functions and operator classes are read as moved (`followed`), and the drop and create (or rename) procedures that then match are removed. A catalog extension with `relocatable: false` is `UnsupportedExtensionChange` (`extensionMoveDiagnostics`); an unlisted one is written and PostgreSQL decides. The down migration is the reverse move. Known gap: an index on a catalog operator class of a moved extension fails in `fromDatabaseSchema` (the operator class is written without its schema), as before this task.
- **Tests.** `tests/extension-migrations.test.ts`; fixtures `migrations-driver-pending/extension-{member-add,member-drop,drop-with-members,set-schema}`, applied up and down natively; the catalog snapshot gains `extensionMembers` (`pg_depend`, deptype `e`).
- **Breaking changes.** `MigrationOperation` gains `SetExtensionSchema` and `AlterExtensionMember`; the `UnsupportedExtensionChange` message of a move changed; `memberStatements` is built on `modelObjects`.

### Generate for catalog members (PGC-09-6)

`planMembers` covers the kinds of PGC-09-5 (languages, access methods, transforms, conversions, operators, families and classes, casts, text search objects, wrappers, servers, foreign tables) with the rules above.

- **Alter procedures.** `AlterLanguage`, `AlterOperator`, `AlterConversion`, `AlterTextSearchObject`, `AlterForeignData`, `AlterCast`, `AlterAccessMethod`, `AlterTransform`, `AlterOperatorFamily` and `AlterOperatorClass` join `pairedTags`: a change of membership alone leaves them equal and they are dropped.
- **Drops.** A lowered drop names the object by its syntax, so `catalogDrop` finds the member of the before model it removes (`DropOperator` by name and operand types when the name is overloaded). A member removed with its dropped extension loses that drop; a member the plan drops and creates again (rebuilt access method, text search object or class) is released first and added last.
- **Tests.** `tests/extension-migrations.test.ts` (one pair of cases per kind); fixtures `migrations-driver-pending/extension-member-catalog-{add,drop}` and `extension-drop-with-catalog-members`, applied up and down natively; the driver's `ALTER EXTENSION` allowlist test in `libs/postgresql-driver/tests/script.test.ts` (no change to `script.ts`: the leading key words already allow every form).

### plpgsql present by default (PGO-11-5)

ADR 0061 Decision 13.4; messages checked natively on PostgreSQL 18.7 (`tests/native/extensions.ts`, fixture `migrations-driver-pending/extension-plpgsql-drop`, `tests/extensions.test.ts`).

- **Model.** `defaultExtension` (`model/extensions/declarations.ts`) is `{ name: "plpgsql" }`, with no schema, because core `validateDatabase` refuses an extension in an undeclared namespace and `pg_catalog` never is; `extensionSchema` reads it as `pg_catalog`. Replay's initial state and `emptyDatabaseSchema` hold it; a dropped `plpgsql` is absent. No core change.
- **Replay.** `CREATE EXTENSION plpgsql` while present is `DuplicateExtension` (`IF NOT EXISTS`: no effect); after a drop it records the default entry, and with a `SCHEMA` other than `pg_catalog` it is `IncompatibleChange` (0A000). `ALTER EXTENSION plpgsql SET SCHEMA pg_catalog` is a no-op, any other schema `does not support SET SCHEMA`. `DROP EXTENSION plpgsql` is `DependentObject` (2BP01, `function f() depends on language plpgsql`) while a `plpgsql` function or procedure exists; `CASCADE` drops them. `isDeclaredExtension` looks `plpgsql` up like any extension.
- **Planner decision (do not reinterpret).** `CREATE [OR REPLACE] FUNCTION | PROCEDURE … LANGUAGE plpgsql` while `plpgsql` is absent is `UndeclaredExtension` (`missing` `["extension","plpgsql"]`), with PostgreSQL's 42704 `language "plpgsql" does not exist` and hint `Use CREATE EXTENSION to load the language into the database.`. Other language names stay as written (Decision 7.4); `DO` stays `OpaqueStatement`.
- **Generate and write-back.** `extensionOperations` writes nothing while the default entry is on both sides; a drop is `DROP EXTENSION plpgsql` after what uses it, a return is `CREATE EXTENSION plpgsql` before it. `SCHEMA` is left out by name, with or without a pinned `VERSION` (PostgreSQL refuses `SCHEMA public`, 0A000); other extensions keep `SCHEMA schema ?? public`. Language users are labelled as `getObjectDescription` does (`functionLabel` in `model/extension-members.ts`: `function f() depends on language plpgsql`, `function s.f()` outside `public`, procedures too). Native test: "plpgsql is refused as PostgreSQL refuses it (Decision 13.4)" (drop with a routine, `SCHEMA public`, a routine after the drop). `fromDatabaseSchema` never writes the entry, writes `DROP EXTENSION plpgsql` first when the model lacks it, and writes a comment on it.
- **Breaking changes.** Every PostgreSQL model's JSON, snapshot and fingerprint holds the default entry. `BuiltinExtension` is gone; `builtinExtension` is `defaultExtension`.

## External roles, databases and tablespaces (ADR 0074, PGP-02)

`DECLARE EXTERNAL ROLE | DATABASE | TABLESPACE name` (ADR 0074 Decisions 3.1, 8.1, 8.2): `DeclareExternalRole`, `DeclareExternalDatabase` and `DeclareExternalTablespace`, `{ _tag, name }`, built by `nameDeclarationRule` in `codecs/declare-external.ts` under the keys `DECLARE_ROLE`, `DECLARE_DATABASE` and `DECLARE_TABLESPACE`. Rejected clauses (`… in an external declaration is not supported yet`): ROLE `WITH`, `IN ROLE`, `IN GROUP`, `LOGIN`, `PASSWORD`; DATABASE `WITH`, `OWNER`, `TEMPLATE`, `ENCODING`; TABLESPACE `OWNER`, `LOCATION`, `WITH`; `IF NOT EXISTS` for all. The statements are outside the syntax coverage count.

Replay (`declareExternalCluster` in `database.ts`): every declaration is written to `externals.roles | databases | tablespaces` as `{ name }`, so `validateDatabase` reports `DuplicateExternal` for a name declared twice. They count for the whole replay wherever they are declared; role references resolve against them (below), tablespace references do not yet (PGP-02-4). Seeded externals (`model/seeded-externals.ts`) work as for publications: a declaration of the document shadows the seeded name. Reserved names are `IncompatibleChange` with PostgreSQL 18.7's messages (42939) and are not recorded: a role `public`, `none` (`role name "public" is reserved`) or `pg_…` (the same, then `Role names starting with "pg_" are reserved.`); a tablespace `pg_…` (`unacceptable tablespace name "pg_x"`, then `The prefix "pg_" is reserved for system tablespaces.`). A database has no reserved name. `DuplicateRole | Database | Tablespace` (declared and created) come with the `CREATE` statements (PGP-03, PGP-04). `externalStatements` writes them after the other externals: roles, databases, tablespaces, each by name. Tests: `tests/declare-external-cluster.test.ts`.

## Role references (ADR 0074 Decision 3.2, PGP-02-3)

One resolver, `resolveRole` in `model/roles.ts`, and one list of the references of each statement, `roleReferences` (same file): every `OWNER TO` (tables and foreign tables, views, materialized views, sequences, schemas, routines, types, domains, collations, event triggers, statistics, operators, operator classes and families, conversions, languages, text search configurations and dictionaries, wrappers, servers, publications, subscriptions), `CREATE SCHEMA … AUTHORIZATION`, the `OWNED BY` of `ALL IN TABLESPACE`, the roles of `CREATE | ALTER POLICY … TO` and the role of `CREATE | ALTER | DROP USER MAPPING FOR`. `checkRoles` in `database.ts` runs after each statement and reports `UndeclaredRole` (`<verb>: role "x" does not exist`, the verb as the sibling `UndeclaredServer` messages build it) or, for `none`, `IncompatibleChange` (`role name "none" is reserved`). Resolution order: `CURRENT_USER`, `CURRENT_ROLE`, `SESSION_USER`, `USER` (the migration role, as recorded today); `public` (accepted for a policy and a user mapping, `role "public" does not exist` elsewhere); `none`; a predefined role (`builtinRoles()`); an external role (seeded, or declared anywhere in the replayed statements); a role of `environment.roles` (replay builds none until PGP-03). The model keeps what it kept (owners, policy roles, user mapping keys), so generated migrations do not change. An external role is a use (`uses.role`, `ExternalUse.externals.roles`); predefined roles, `PUBLIC` and the role words are not. The language service hides an `UndeclaredRole` whose role the document does not declare (`declaredNames().roles`).

**Order and limits.** A statement already refused is not checked for its roles (PostgreSQL looks the object up first); a user mapping statement is checked first (it reads its role before its server), and `DROP USER MAPPING IF EXISTS` skips a missing role. `ALTER … IF EXISTS` on a missing object with an undeclared role is refused although PostgreSQL skips it (sound before exact). Tests: `tests/role-references.test.ts`; the other tests declare their roles with `withRoles` (`tests/declared-roles.ts`, which declares the roles a text names), and `workflow.ts` `modelOf` does the same for the migration fixtures. A schema file written back by `fromDatabaseSchema` carries the `DECLARE EXTERNAL ROLE` lines of the model's externals; native tests strip them before the engine runs the text (`withoutDeclarations`).

**Breaking changes.** An undeclared named role in the places above was recorded as written and is now `UndeclaredRole`; `builtinCatalog` has `rolesRows`. The real-world corpus report counts 85 more statements as `UndeclaredRole`: dumps name their owners and declare none.

## Tablespace references (ADR 0074 Decision 8.3, PGP-02-4)

One resolver, `resolveTablespaces` in `model/tablespaces.ts`, and one list of the references of each statement, `tablespaceReferences` (same file): the `TABLESPACE` of `CREATE TABLE` (temporary, `AS` and partition forms included), `CREATE INDEX` and `CREATE MATERIALIZED VIEW`; the `USING INDEX TABLESPACE` of column and table `PRIMARY KEY`, `UNIQUE` and `EXCLUDE` constraints, in `CREATE TABLE` and `ALTER TABLE ADD`; `SET TABLESPACE` of `ALTER TABLE | INDEX | MATERIALIZED VIEW`; and both names of `ALL IN TABLESPACE`. `checkTablespaces` in `database.ts` runs after each statement, before `checkRoles`, and reports the first reference that fails. Order: every name is looked up (`pg_default` and `pg_global`, an external tablespace seeded or declared anywhere in the replayed statements, then `environment.tablespaces`, empty until PGP-04), `UndeclaredTablespace` is `<verb>: tablespace "x" does not exist`; then `pg_global` is `IncompatibleChange`: `only shared relations can be placed in pg_global tablespace`, or `cannot move relations in to or out of pg_global tablespace` for `ALL IN TABLESPACE` (both without a verb, as PostgreSQL words them). A statement already refused is not checked. The model keeps what it kept (`pg_default` absent), so generated migrations do not change. An external tablespace is a use (`uses.tablespace`, `ExternalUse.externals.tablespaces`); `pg_default` and `pg_global` are not. The language service hides an `UndeclaredTablespace` whose tablespace the document does not declare (`declaredNames().tablespaces`). Tests: `tests/tablespace-references.test.ts`; `tests/declared-roles.ts` (`withRoles`) declares the tablespaces of a replay test's statements.

### Diagnostic codes of Decision 13.1 and the driver preflight (PGP-02-5)

Planner decision: "The codes of ADR 0074 Decision 13.1 are replay diagnostics (`DiffDiagnostic.code`), not lowering codes: `MigrationDiagnosticCode` (`migration/plan.ts`) lists the codes lowering raises, and lowering raises none of them, so it is unchanged. PGP-02 raises `UndeclaredRole`, `UndeclaredTablespace` and `UnmanagedClusterObject` (core); `DuplicateRole` and `UndeclaredParameter` arrive with PGP-03, `UndeclaredDatabase`, `DuplicateDatabase` and `DuplicateTablespace` with PGP-04, `ExternalObjectPrivilege` with PGP-05, with the statements that raise them, so no code exists that nothing raises. The language service's precondition pattern already matches `Undeclared…` and `Duplicate…`." Amended at PGP-03-1: UndeclaredDatabase arrives with PGP-03 (ALTER ROLE … IN DATABASE, decision D5 of "Roles and membership"), DuplicateDatabase and DuplicateTablespace with PGP-04.

The driver (`libs/postgresql-driver/src/externals.ts`) checks external roles, databases and tablespaces by name (`pg_roles.rolname`, `pg_database.datname`, `pg_tablespace.spcname`; `role r is missing`), after publications in `inOrder`.

**Breaking changes.** A tablespace other than `pg_default` was recorded as written and is now `UndeclaredTablespace` unless declared; `pg_global` is `IncompatibleChange`.

## Roles and membership (ADR 0074 Decision 4, PGP-03)

### Planner decisions (PGP-03-1)

D1. Targets that replay did not create. `ALTER ROLE | USER | GROUP` (attributes, `SET`, `RESET`, `RENAME TO`), `DROP ROLE | USER | GROUP`, membership `GRANT` and `REVOKE`, `ALTER GROUP … ADD | DROP USER`, `COMMENT ON ROLE` and `SECURITY LABEL ON ROLE` resolve their target with `resolveRole` (`model/roles.ts`) like any role reference. They make only the refusals PostgreSQL makes: a missing role is 42704 `UndeclaredRole`; a predefined role, `public`, `none` and the role words follow ADR 0074's refusal table. So an external role, a predefined role where PostgreSQL accepts it, and the migration role (`CURRENT_USER`, `CURRENT_ROLE`, `SESSION_USER`, `USER`) are accepted targets. Their attributes, settings and comments are not known and are not kept. The statement records its `environment.changes` entry and what later checks need: memberships (D3), and for `DROP` and `RENAME TO`, that the old name no longer resolves after the statement while the new name does. An external declaration counts for the whole replay, so the cluster state records an external role dropped or renamed away and `resolveRole` refuses it after that statement, as the engine would. A `CREATE ROLE` of that name afterwards is not `DuplicateRole`. `DuplicateRole` (Decision 13.3) is for a name that resolves at the statement. Reason: ADR 0074's refusal table lists only a missing role for `ALTER` and `DROP ROLE`, and invariant 1 makes refusals mirror PostgreSQL's. The "is external, which another tool owns" rule of ADR 0073 Decision 17 and `ExternalObjectComment` guard objects of the managed database. Roles are cluster objects outside it, and `UnmanagedClusterObject` already refuses these statements in schema files.

D2. Cluster state. `environment.roles` holds the roles the cluster state has at the end of replay: roles created by replay, and the new name of a renamed external role, with an empty definition. Each definition holds the attributes PostgreSQL stores (`postgresql:` keys: superuser, createdb, createrole, inherit, login, replication, bypassrls, connection limit, valid until as written). A password is `"set"` or `"null"` and its text is never kept. The definition also holds settings per database (D5), the comment and security labels (D9). Attributes not known are never invented. `resolveRole`'s `environment` scope reads this state at the statement instead of today's empty `environmentRoles` in `database.ts`. Every environment statement records one `environment.changes` entry. The kind is `role` and the action is `create`, `alter` or `drop`. The name is the role as the model records it: a folded name, or `CURRENT_USER` for the role words. A rename is `alter` of the old name. Membership `GRANT` and `REVOKE`, `ALTER GROUP` and `COMMENT` or `SECURITY LABEL ON ROLE` are `alter` of the granted role, group or target. `ALTER ROLE ALL … SET | RESET` records `{ kind: "parameter", action: "alter", name }`, with the parameter as stored, or `ALL` for `RESET ALL`. The new replay state joins `ReplayCopy` in `database.ts`.

D3. Memberships. Replay keeps every membership in its state, whatever the roles' origin (created, external, predefined, or the migration role as `CURRENT_USER`), as `pg_auth_members` does: role, member, grantor, admin, inherit and set. Created roles show theirs in their `environment.roles` definition. Defaults: `ADMIN` false, `SET` true, `INHERIT` the member's `INHERIT` attribute when the member is a role replay created, otherwise recorded as unknown. The grantor is the resolved `GRANTED BY` role, otherwise the migration role. `REVOKE` without `GRANTED BY` matches the migration role's grants. A `REVOKE` that matches no membership is accepted with no change, since PostgreSQL only warns. The migration role is one node (`CURRENT_USER`) of the membership graph for cycle checks. A named role is never assumed to be it (ADR 0074 Decision 3.3, known limit). `DROP ROLE` removes the dropped role's memberships silently, as PostgreSQL does.

D4. Implicit `ADMIN` membership (Decision 4.1). A role that the migration role creates gets no implicit membership in replay. Whether the migration role is a superuser (no membership) or a `CREATEROLE` role (an `ADMIN` membership granted by the bootstrap superuser) is not known (Decision 12.1). No check of replay depends on it: a cycle needs a named member, and a `REVOKE` of a missing membership only warns. A role created after a switch to a role of the cluster state known not to be a superuser gets the membership PostgreSQL records (admin true, inherit and set false, grantor the bootstrap superuser recorded as the migration role; PGP-07-4).

D5. `IN DATABASE`. A database name resolves through one resolver, `resolveDatabase` in a new `model/databases.ts`, which PGP-04 reuses. The order is `template0`, `template1`, `postgres`, an external database (seeded or declared anywhere in the replayed statements), then `environment.databases` (empty until PGP-04). Otherwise it is `UndeclaredDatabase`: `<verb>: database "x" does not exist` (3D000), with the verb as the role and tablespace messages build it. An external database is recorded as a use (`uses.database`, which `model/external-uses.ts` gains as it has `role` and `tablespace`). The migration's own database has no known name: name it with `DECLARE EXTERNAL DATABASE`.

D6. Role settings (Decision 4.2). The parameter name goes through `resolveSetting` (`model/function-settings.ts`, the one copy). An unknown name is `UndeclaredParameter` (42704 `unrecognized configuration parameter "x"`). An invalid custom name keeps PostgreSQL's message as `IncompatibleChange`. A dotted name is accepted as written. `role` and `session_authorization` are accepted. The function `SET` keeps its own code: ADR 0061 is unchanged. The refusal by the parameter's context (55P02 messages of ADR 0074's refusal table: `internal`, `postmaster`, `sighup`, `backend`, `superuser-backend`) needs each setting's `pg_settings.context`. The generated built-in catalog gains it, regenerated from PostgreSQL 18.7 and checked by `tests/native/builtin-catalog.ts`. `SET transaction_deferrable` is refused with PostgreSQL's 25001 message (`IncompatibleChange`), whatever the value. Whether `RESET` is checked by context is checked natively and mirrored. Values are recorded as written, and `FROM CURRENT` as from-current (its value is not known). `RESET ALL` removes the settings of that role and database scope. Settings are kept for roles replay created, per database or none. For other targets only the change is recorded. `ALTER ROLE ALL` takes settings and never attributes, as PostgreSQL's grammar has it.

D7. `DROP ROLE` dependents (Decision 4.4). One helper in `model/roles.ts` lists a role's dependents. In PGP-03 these are the owners of every model object that keeps `postgresql:owner` (schemas included) and policy targets. User mappings count if PostgreSQL 18.7 lists them as dependents: check natively and mirror. PGP-04 adds database and tablespace owners, PGP-05 privileges and PGP-06 default privileges, through the same helper. The message is the package's `DependentObject` form: `<verb>: role "x" cannot be dropped because some objects depend on it (<first dependent as PostgreSQL's detail line words it, e.g. owner of table t>)`. A list drops all or none.

D8. Renames follow (Decision 3.4). One helper in `model/roles.ts` renames every reference to a role: owners of every kind, schema owners, policy roles, user mapping keys, memberships (roles, members and grantors) and the cluster-state entry. A schema model that never renames a role is unchanged, so generated migrations do not change.

D9. `COMMENT ON ROLE` and `SECURITY LABEL ON ROLE` (Decision 4.5). They resolve their role (D1). They are kept in the created role's `environment.roles` definition; `COMMENT … IS NULL` or `''` removes the comment. For other roles only the change is recorded. The provider rule of `SECURITY LABEL` is the one the other kinds use (`model/security-labels.ts`). `DATABASE`, `TABLESPACE` and `LARGE OBJECT` keep their `NotModelledYet` until PGP-04 and PGP-05.

D10. Parse scope and interim state. PGP-03-2 parses every PGP-03 form. Statement-level `GRANT` and `REVOKE` parse only role membership in PGP-03. Forms with `ON …` stay unparsed until PGP-04 and PGP-05, and the `CREATE SCHEMA` element `grantRule` is unchanged. Membership grantees take no `GROUP`: the engine refuses `GRANT r TO GROUP g`, and PGP-09 adds its rejection probe. `PUBLIC` parses as the role name `public`, which replay refuses with `UndeclaredRole` (`role "public" does not exist`). Until the PGP-03 task that models a form lands, replay answers `NotModelledYet` for it with `<statement>: … is not modelled yet`. Each of PGP-03-3, PGP-03-4, PGP-03-5 and PGP-03-6 removes the interim refusal of its forms, and none is left when PGP-03 closes. The driver allows the leading words `GRANT` and `REVOKE` as a whole (Decision 11.1), because finalize's parse is the full check.

### Parse (PGP-03-2)

Codecs: `codecs/role.ts` (`CreateRole`, `AlterRole`, `AlterRoleRename`, `AlterRoleSetting`, `AlterGroupMembers`, `DropRole`) and `codecs/grant.ts` (`GrantRole`, `RevokeRole`). Keys: `ROLE`, `USER`, `GROUP` under `CREATE`, `ALTER` and `DROP`, and `STATEMENT_GRANT`, `STATEMENT_REVOKE`. `USER` is shared with the user mappings: one codec per verb reads the mapping when it reads, else the role. Kept fields: the written `kind` (`ROLE`, `USER`, `GROUP`), `WITH`, the options in written order (conflicting or repeated ones are read; replay refuses them), `ENCRYPTED`, `IN ROLE` vs `IN GROUP`, `ROLE` vs `USER`, `TO` vs `=` of `SET` (the function `SET` value type), the membership `WITH` options as written. `RESTRICT` is read and not kept. A password is kept as written in the AST and never in the model. `ALTER ROLE ALL` is `all: true` with no `role`. A membership role list reads `SELECT`, `REFERENCES` and `CREATE` as role names, as PostgreSQL's `privilege_list` does; grantees are `role_spec` and `PUBLIC` is the role `public`. Rejected: `ALTER ROLE IF EXISTS`, `SYSID`, `IN ROLE`, `ROLE`, `ADMIN` and `USER` options of `ALTER ROLE`, `ALTER ROLE ALL` and `IN DATABASE` without `SET` or `RESET`, `SET` and options of `ALTER GROUP`, `GRANT r TO GROUP g`, and every `GRANT` and `REVOKE` with `ON` (a named "not supported" parse error). Replay: `roleNotModelled` in `database.ts` reports `NotModelledYet` (`<statement>: role statements are not modelled yet`) and changes nothing. Breaking changes: the `CREATE`, `ALTER` and `DROP` "expected" lists name `GROUP` and `ROLE`; `ROLE` statements no longer fail to parse.

### Role objects (PGP-03-3)

`CREATE ROLE | USER | GROUP`, `ALTER` with attributes and `RENAME TO`, and `DROP … [IF EXISTS]` are modelled. `model/role-statements.ts` holds the cluster state (`ClusterState`, part of `ReplayCopy`: changes, memberships, removed external names, roles) and `createRole`, `alterRole`, `renameRole`, `dropRole`; `environmentOf` writes `environment.changes` and `environment.roles` (`postgresql:` keys; memberships of a created role, on either side, under `postgresql:memberships`). `roleScope` is what `resolveRole` reads. `model/roles.ts` holds `roleDependents` (D7) and `renameRoleReferences` (D8); user mappings are dependents, as on 18.7. `addMembership` (cycles, `pg_database_owner`) is shared with PGP-03-4. A refused statement changes nothing.

Order of checks, as PostgreSQL 18.7 (`tests/native/roles.ts`):

- `CREATE`: `public`, `none`; conflicting options; connection limit; `pg_` prefix; duplicate; `IN ROLE`, then `ADMIN`, then `ROLE` lists.
- `ALTER`: `pg_` target; conflicting options; connection limit; missing role.
- `RENAME TO`: role word, `public` or `none`; missing role; `pg_` old, then new name; duplicate.
- `DROP`: per role, role word or missing role; then per role, predefined or first dependent.

`CREATE ROLE … IN ROLE | ROLE pg_database_owner` is `IncompatibleChange` (0A000, `cannot have explicit members`, `cannot be a member of any role`). `VALID UNTIL` text is not checked.
The coverage report moved from 2986 to 3178 modelled probes and from 221 to 24 blocked by setup: 77 role probes, and 115 probes of earlier roadmaps (the rest is PGP-07's).

**Breaking changes.** These statements no longer answer `NotModelledYet`; `environment` is now written.

### Membership (PGP-03-4)

`GRANT`, `REVOKE` and `ALTER GROUP … ADD | DROP USER` are modelled (`changeRoleMembership` and `alterGroupMembers` in `model/role-statements.ts`), all or none. As on PostgreSQL 18.7 (`tests/native/roles.ts`):

- Resolution order: `GRANTED BY`, members, then each granted role. `ALTER GROUP` resolves the group first and refuses a predefined one, as `ALTER ROLE` does.
- A re-grant changes only the options written; a repeated option takes its last value.
- A cycle check also sees the built-in memberships of `pg_monitor`.
- `REVOKE` and `DROP USER` without `CASCADE` answer `dependent privileges exist` when the member, left without admin option, is the grantor of other grants of the role.
- A role that is the grantor of a membership between other roles cannot be dropped (`privileges for membership of role m in role r`).

**Known limits.** The grantor's right to grant or revoke is not checked (`permission denied to grant privileges as role`, `ADMIN option cannot be granted back to your own grantor`): it depends on superuser status, which replay does not know. A grant without `GRANTED BY` records the migration role as grantor (D3), while PostgreSQL records the bootstrap superuser for a superuser; so revoking the migration role's own admin membership can be `DependentObject` here and accepted there.

**Breaking changes.** These statements no longer answer `NotModelledYet`.

### Role settings (PGP-03-5)

`ALTER ROLE | USER … SET | RESET` is modelled: `alterRoleSetting` (`model/role-statements.ts`), with the parameter rules in `model/role-settings.ts` and `IN DATABASE` through `model/databases.ts`. A created role keeps `postgresql:settings`, a list of `{ database?, name, value }` sorted by database and name; a value is the text `pg_db_role_setting` holds or `{ fromCurrent: true }`. As on PostgreSQL 18.7 (`tests/native/roles.ts`):

- Order: role, database, value count, name, context.
- `RESET` and `TO DEFAULT` are checked by context, and `seed`, `transaction_deferrable`, `transaction_isolation` and `transaction_read_only` "cannot be reset", only when the role has settings in that scope. For other targets replay does not know, and accepts.
- `seed`, `ssl_renegotiation_limit` and `is_superuser` are hidden from `pg_settings` and known here only; a function `SET` is unchanged.

**Known limits.** An unknown name in `RESET` is refused (ADR 0074's refusal table), while PostgreSQL accepts it when the role has no setting in that scope. Values are not checked.

**Breaking changes.** These statements no longer answer `NotModelledYet`. `settingsRows` holds `name\tcontext`.

### Comments, labels and driver (PGP-03-6)

`COMMENT ON ROLE` and `SECURITY LABEL ON ROLE` are modelled (D9): `resolveComment` resolves the role, and `commentOnRole` and `labelRole` (`model/role-statements.ts`) write `postgresql:comment` and `postgresql:securityLabels` (`{ provider?, label }` sorted by provider) on a created role. PostgreSQL reads a plain name there, so `none`, `public` and a quoted word for the running role are missing roles. The driver allowlist takes `CREATE|ALTER|DROP ROLE|USER|GROUP`, `GRANT`, `REVOKE` and both statements on roles (`tests/allowlist-forms.native.test.ts`).

**Breaking changes of PGP-03.**

- Role and membership statements parse, and are replayed instead of failing to parse; `CREATE`, `ALTER` and `DROP` "expected" lists name `GROUP` and `ROLE`.
- Replay writes `environment.changes` and `environment.roles`.
- `settingsRows` of the built-in catalog holds `name\tcontext`.
- `COMMENT ON ROLE` and `SECURITY LABEL ON ROLE` no longer answer `NotModelledYet`, and `COMMENT ON ROLE … IS ''` parses, encoding as `IS NULL`.
- The driver runs the role statements, leading `GRANT` and `REVOKE`, and comments and labels on roles, which it refused.

## Databases, tablespaces, ALTER SYSTEM and cluster privileges (ADR 0074 Decisions 8 and 9, PGP-04)

### Planner decisions (PGP-04-1)

E1. Targets that replay did not create. `ALTER` and `DROP DATABASE`, `ALTER` and `DROP TABLESPACE`, `GRANT` and `REVOKE` on them, `COMMENT ON` and `SECURITY LABEL ON` them follow D1 of the roles section. An external database or tablespace, the cluster's own databases (`postgres`, `template0`, `template1`), `pg_default` and `pg_global` are accepted targets wherever PostgreSQL accepts them. Their attributes, settings, comments and labels are not known and not kept; the statement records its `environment.changes` entry and what later checks need (E3, E4, E8). The cluster state records a name dropped or renamed away, per kind, and the resolver refuses it after that statement; a later `CREATE` of that name is not a duplicate. `DuplicateDatabase` and `DuplicateTablespace` are for a name that resolves at the statement (`postgres` and a declared external included). Reason: the same rule as roles; the refusal table of ADR 0074 lists only a missing name, and invariant 1 makes refusals mirror PostgreSQL's.

E2. Cluster state. `environment.databases` and `environment.tablespaces` hold what replay created, the new name of a renamed object it did not create (empty definition), and an object it did not create on which it knows privileges (E8; the definition holds only those). `environment.parameters` holds one entry per parameter with an `ALTER SYSTEM` value or known privileges. Definitions use `postgresql:` keys; what is not known is absent, never invented. The owner is under `postgresql:owner`, absent for the migration role. Every statement records one `environment.changes` entry per named object: kind `database`, `tablespace` or `parameter`, action `create`, `alter` or `drop`; a rename is `alter` of the old name; `GRANT`, `REVOKE`, `COMMENT` and `SECURITY LABEL` are `alter`; `ALTER SYSTEM RESET ALL` is `alter` of parameter `ALL`. The new state joins `ClusterState`, so `ReplayCopy` copies it.

E3. System tablespaces and their rename. PostgreSQL accepts `ALTER TABLESPACE pg_default RENAME TO x` (native check 12), and the tablespace stays the default one. Replay keeps the current name of `pg_default` and of `pg_global`. After the rename, `pg_default` no longer resolves (`UndeclaredTablespace`) and `x` names the default tablespace. When a system tablespace has been renamed, replay applies a statement with each tablespace name that denotes it read as `pg_default` or `pg_global`, so a relation placed in `x` records no tablespace, as today, and `ALL IN TABLESPACE x` moves the relations that record none. Names are resolved on the statement as written. The schema model is therefore the same with and without the rename. Reason: PostgreSQL stores the tablespace by OID, and the model's absent value means that OID, not the name.

E4. `DROP TABLESPACE`. `pg_default` and `pg_global`, under any name, are refused (42501, `permission denied for tablespace x`). A tablespace used by an object of the model (table, index, constraint index, materialized view, index of a materialized view) or by a database of the cluster state is refused with PostgreSQL's message, `IncompatibleChange` for 55000 (`tablespace "x" is not empty`), `DependentObject` for 2BP01 (what PostgreSQL answers when a relation without storage, a partitioned table or index, names it; checked natively). This applies to an external tablespace too. Objects of other databases are not known.

E5. Databases. A created database keeps its owner, tablespace, connection limit, allow-connections and template flags (with PostgreSQL's defaults), and the encoding (canonical name), strategy, locale, provider, rules, collation version and OID as written when written. A tablespace not written is the template's when replay knows it, otherwise absent. Refusals that the text of the statement alone decides are mirrored (`IncompatibleChange` with PostgreSQL's message, each checked natively): repeated options, connection limit, OID, unknown encoding, strategy or locale provider, and options that contradict the written provider. What depends on the template's contents or on the host (locale names, encoding and locale agreement, databases in use, the current database) is not mirrored. The owner in `CREATE DATABASE` is a plain name to PostgreSQL, not a role specification. `REFRESH COLLATION VERSION` removes a recorded version: the new one is the host's. `DROP DATABASE` refuses a template: a created one with `IS_TEMPLATE true`, and `template0` and `template1` until `IS_TEMPLATE false`; an external database's flag is not known and it is accepted.

E6. Database settings. `ALTER DATABASE d SET | RESET` uses `roleSetting` (`model/role-settings.ts`), the one copy of the parameter rules (D6). PostgreSQL stores `ALTER ROLE ALL IN DATABASE d SET` and `ALTER DATABASE d SET` in the same row, so both write the settings of the created database `d`. A rename of a database renames it in the settings of roles (`IN DATABASE`), and a drop removes those settings.

E7. `ALTER SYSTEM`. The name is checked as D6 checks it (`UndeclaredParameter`, also for `RESET` of an unknown name). The parameters it cannot take (context `internal` and those PostgreSQL keeps out of its configuration file) are one curated list, checked natively over every setting of the built-in catalog; the message is `parameter "x" cannot be changed`. The value is recorded as written in the parameter's entry; `TO DEFAULT` and `RESET` remove it, `RESET ALL` removes all. `FROM CURRENT` and `TIME ZONE` are not part of its grammar.

E8. Privileges on databases, tablespaces and parameters (Decision 8.4). One access-list helper, `model/access-lists.ts`, holds the rules of Decision 5.3 (items `(grantee, privilege, grantable, grantor)`, defaults per kind and owner, grant, revoke with `CASCADE`, grant options, owner change); PGP-05 reuses it for the objects of the database. A created object's list is complete: it starts from PostgreSQL's default, a list equal to the default is absent, and an empty list is kept. For an object replay did not create, and for a parameter, only the items replay granted are known: `GRANT` adds them, `REVOKE` removes them, and a `REVOKE` that matches none changes nothing, as in PostgreSQL. The known items are what `DROP ROLE` needs. Lists compare as sets and are stored sorted. `PUBLIC` is recorded as `public`. The grantor is the owner of a created object, whoever runs the statement (native check 6: PostgreSQL records the owner for the owner, a superuser and a member of the owner), and the migration role for other targets; the case where the migration role holds only a grant option is a known limit. `GRANTED BY` accepts the words for the running role and refuses a named role (0A000 `grantor must be current user`): a named role is never assumed to be the migration role. After a role switch, the grantor and `GRANTED BY` follow H5.

E9. Stricter than PostgreSQL. `REVOKE … ON PARAMETER` of an unknown name and `COMMENT ON DATABASE` of a missing database only do nothing or warn in PostgreSQL. Replay refuses them (`UndeclaredParameter`, `UndeclaredDatabase`), because Decision 1.4 refuses a name the model cannot resolve. Known limits, like `RESET` of an unknown name.

E10. Parse scope and interim state. PGP-04-3 parses every PGP-04 form. The object privilege statements are `GrantPrivileges` and `RevokePrivileges`, whose target union holds DATABASE, TABLESPACE and PARAMETER in PGP-04; every other `ON` target stays a named rejection until PGP-05 extends the union. The `Grant` schema element of `CREATE SCHEMA` is unchanged until PGP-05. `ALTER DATABASE d [WITH] TABLESPACE t` is another spelling of `SET TABLESPACE` and reads to the same node. Until the task that models a form lands, replay answers `NotModelledYet` for it; none is left when PGP-04 closes. The refusals of the driver (Decisions 8.5 and 9.2) are read from the parsed statement, as `transactionRefusal` does.

### Parse (PGP-04-3)

Codecs and nodes (keys):

- `codecs/database.ts`: `CreateDatabase` (`DATABASE`); `AlterDatabase`, `AlterDatabaseRename | Owner | Tablespace | RefreshCollationVersion | Setting` (`ALTER_DATABASE`); `DropDatabase` (`DROP_DATABASE`).
- `codecs/tablespace.ts`: `CreateTablespace` (`TABLESPACE`); `AlterTablespaceRename | Owner | Options` (`ALTER_TABLESPACE`); `DropTablespace` (`DROP_TABLESPACE`).
- `codecs/alter-system.ts`: `AlterSystem` (`ALTER_SYSTEM`).
- `codecs/grant.ts`: `GrantPrivileges`, `RevokePrivileges`, read under `STATEMENT_GRANT` and `STATEMENT_REVOKE` when `ON` follows the list, else role membership. `target` is `{ kind: DATABASE | TABLESPACE | PARAMETER, names }`.

`codecs/settings.ts` holds the setting clause of `ALTER ROLE`, `ALTER DATABASE` and `ALTER SYSTEM`.

Kept: database options in written order with repeats, each value as `number`, `string`, `identifier` (boolean words included) or `default`; `GROUP role`; every privilege word on any target. Dropped: `=` and `WITH` of database options, `WITH` and repeats of `(FORCE)`, `RESTRICT`; `TEMP` is `TEMPORARY`; `[WITH] TABLESPACE t` is `SET TABLESPACE t`.

Rejected: an unknown database option, by name (`LOCATION` included, which PostgreSQL accepts and ignores with a warning); `ALTER SYSTEM SET … FROM CURRENT` and `TIME ZONE`; column privileges and every other `ON` target, by name. `ALTER DATABASE d SET tablespace = x`, which PostgreSQL reads as an unknown setting, is a parse error.

Replay: `NotModelledYet` (`<statement> <name>: the statement is not modelled yet`), nothing changes.

Breaking changes: these statements no longer fail to parse; the `CREATE`, `ALTER` and `DROP` "expected" lists name `DATABASE` and `TABLESPACE`, `ALTER` also `SYSTEM`; a `GRANT` or `REVOKE` with another `ON` target now names that target; `RoleSetting` moved to `codecs/settings.ts` (same export).

### Tablespaces (PGP-04-4)

`CREATE`, `ALTER` and `DROP TABLESPACE` are modelled: `model/tablespace-statements.ts`, checked natively by `tests/native/tablespaces.ts`. A refused statement changes nothing.

State, in `ClusterState`: `tablespaces` (a created one with `postgresql:owner`, `postgresql:location` and `postgresql:options`; a renamed one replay did not create with an empty definition), `removedTablespaces` (external names dropped or renamed away) and `systemTablespaces` (current names of `pg_default` and `pg_global`). `environment.tablespaces` lists the first. `model/tablespaces.ts` holds the resolver, `visitTablespaces` (every place the model holds a tablespace: renames and `DROP` use it) and `withSystemNames` (after a system tablespace is renamed, statements apply with its new name read as the system name; names resolve as written).

Order of checks:

- `CREATE`: owner; `pg_` prefix; duplicate; options.
- `OWNER TO`: role; missing tablespace. `SET`, `RESET`: missing; options.
- `RENAME TO`: missing; `pg_` new name; duplicate.
- `DROP`: missing (`IF EXISTS` skips it); system tablespace; a partitioned table or index in it (`DependentObject`); any other use (`is not empty`).

`RESET` checks no name and refuses a value, as PostgreSQL does.

Limits: the location is not checked; a use by another database is known only for databases of the cluster state and those a statement moved.

Breaking changes: these statements no longer answer `NotModelledYet`; `environment.tablespaces` is written; a real storage parameter of `nan` (tables and columns too) is now refused.

### Databases (PGP-04-5)

`CREATE`, `ALTER` and `DROP DATABASE` are modelled: `model/database-statements.ts`, checked natively by `tests/native/databases.ts`. A refused statement changes nothing.

State, in `ClusterState`: `databases` (a created one with `postgresql:allowConnections`, `connectionLimit`, `isTemplate`, `owner`, `tablespace`, `settings`, and as written `encoding` (canonical), `strategy`, `locale`, `lcCollate`, `lcCtype`, `builtinLocale`, `icuLocale`, `icuRules`, `localeProvider`, `collationVersion`, `oid`; a renamed one replay did not create with an empty definition), `removedDatabases`, and `databaseFacts`, outside `environment`: the template flag and tablespace that statements set on a database replay did not create, for `DROP DATABASE` and `DROP TABLESPACE`. `environment.databases` lists the first. `ALTER DATABASE d SET` and `ALTER ROLE ALL IN DATABASE d SET` write the same `postgresql:settings` (E6).

Order of checks:

- `CREATE`: each option in written order (repeated; `OID`); encoding; locale provider; `IS_TEMPLATE`, `ALLOW_CONNECTIONS`, `CONNECTION LIMIT`; owner; template; strategy; `BUILTIN_LOCALE`, `ICU_LOCALE`, `ICU_RULES` against a written provider; tablespace; duplicate name; `OID` in use.
- `ALTER` options: repeated; the three values; missing database. `DEFAULT` sets the default. In `CREATE` it is as if not written, except `OID DEFAULT`, which PostgreSQL refuses.
- `OWNER TO`: role; database. `SET TABLESPACE`: database; missing tablespace; `pg_global`. `SET | RESET`: database, then as for a role. `RENAME TO`: missing; duplicate.
- `DROP`: missing (`IF EXISTS` records the change); template.

`OID` in use is refused although ADR 0074's refusal table does not list it: the cluster state decides it.

Limits: locale names, encoding and locale agreement, a missing locale of a provider, a provider not written, databases in use and the current database are not checked. An `OID` of a database replay did not create is not known. The owner of such a database is not kept, so `DROP ROLE` accepts its role.

Breaking changes: these statements no longer answer `NotModelledYet`; `environment.databases` is written; `ALTER ROLE ALL IN DATABASE` on a created database changes its definition.

### ALTER SYSTEM (PGP-04-5)

Modelled in `model/system-settings.ts`. State: `ClusterState.parameters`, listed in `environment.parameters` with `postgresql:value`, the text `postgresql.auto.conf` holds. `TO DEFAULT` and `RESET` remove it, `RESET ALL` all of them.

Order of checks: value count; name (`UndeclaredParameter`, also for `RESET`); whether the configuration file can hold it (context `internal` and one list, checked natively over every built-in setting).

Limits: values are not checked, nor rewritten as some check hooks rewrite them; a value with a newline is accepted.

Breaking changes: no longer `NotModelledYet`; `environment.parameters` is written.

### Privileges on databases, tablespaces and parameters (PGP-04-6)

`GRANT` and `REVOKE ON DATABASE`, `TABLESPACE` and `PARAMETER` are modelled, checked natively by `tests/native/cluster-privileges.ts`. A refused statement changes nothing.

- `model/access-lists.ts`: PostgreSQL's rules over items `{ grantee, privilege, grantable, grantor }`, with no knowledge of replay. Its `kinds` table holds per kind the privileges in PostgreSQL's order, what `PUBLIC` holds by default (absent: no default known) and the noun of the message; PGP-05 adds rows.
- `model/cluster-privileges.ts`: `postgresql:privileges` of a cluster definition. `model/privilege-statements.ts`: the statements.

Lists (E8): of a created database or tablespace, complete (absent is the default, `[]` is nothing granted); of anything else and of parameters, only what replay granted, absent when empty. `OWNER TO` of a created object moves the old owner's items. A role rename follows, and `DROP ROLE` names `privileges for database d`, `tablespace t` or `parameter p`.

A parameter has one entry, named as `ALTER SYSTEM` names it while it has a value, else in lower case as `pg_parameter_acl` holds it.

Order of checks: `GRANTED BY` (role; current user), every target, every grantee, the privileges, then each list (grant option to `PUBLIC`; dependents).

Limits (E8, E9):

- The grantor is the owner of a created object, else the migration role, also where the migration role only holds a grant option. Dependent grants, and so `dependent privileges exist`, come from a switched role only (PGP-07-4).
- A grant option held through a membership does not keep dependent grants.
- `REVOKE` on an unknown parameter is refused, though PostgreSQL ignores it.

Breaking changes: these statements no longer answer `NotModelledYet`; `environment.databases`, `tablespaces` and `parameters` can hold objects with only `postgresql:privileges`.

### Comments, labels and driver (PGP-04-7)

`COMMENT ON` and `SECURITY LABEL ON DATABASE | TABLESPACE` are modelled as on roles: `model/cluster-annotations.ts` writes `postgresql:comment` and `postgresql:securityLabels` on a created role, database or tablespace; for another target only the change is recorded (E1). A missing name is `UndeclaredDatabase` (E9) or `UndeclaredTablespace`. `LARGE OBJECT` stays `NotModelledYet` until PGP-05. Driver allowlist and refusals: [driver record](../postgresql-driver/DEVELOPMENT.md#databases-tablespaces-and-alter-system-pgp-04-7).

Coverage at close (2026-12-23): 0 defects; `pnpm coverage:syntax --check` took 3.56 s at load 16 to 18, over the 3 s budget on a loaded machine (not measured idle).

**Breaking changes of PGP-04.**

- The database, tablespace, `ALTER SYSTEM` and cluster privilege statements parse; `CREATE`, `ALTER` and `DROP` expected lists name `DATABASE` and `TABLESPACE`, `ALTER` also `SYSTEM`; a `GRANT` or `REVOKE` with another `ON` target names that target.
- Replay writes `environment.databases`, `tablespaces` and `parameters`.
- `COMMENT ON` and `SECURITY LABEL ON DATABASE | TABLESPACE` no longer answer `NotModelledYet`, and `COMMENT ON DATABASE | TABLESPACE … IS ''` parses, encoding as `IS NULL`.
- A real storage parameter of `nan` is refused.
- The driver runs the forms it newly allows and names the reason when it refuses the others.

## Privileges and large objects (ADR 0074 Decisions 5 and 10, PGP-05)

### Planner decisions (PGP-05-1)

F1. Core list. `DatabaseSchema.privileges` holds `DatabasePrivileges { target, items }`, one per target whose access list is not PostgreSQL's default. `target` is a `CommentTarget` of kind `table`, `view`, `column`, `viewColumn`, `sequence`, `enum`, `type`, `domain`, `function`, `language`, `foreignDataWrapper`, `server` or `namespace`. An item is `{ grantee, privilege, grantable, grantor }`, the shape of `AccessItem` in `model/access-lists.ts`, with one definition, in core. `items: []` is kept: everything was revoked, which is not the default (native check 1 of ADR 0074). An absent entry is the default. The list is absent when it has no entry. Items compare as sets. The change is added, removed or changed per target, paired across renames as security labels are, and gives one procedure, `SetPrivileges { target, before?, after? }`, where an absent side is the default. Core never interprets a role or a privilege.

F2. No new code. ADR 0074 Decision 13 lists every new code. SQLite, MySQL, MariaDB and DuckDB refuse a model with `privileges` and a `SetPrivileges` procedure with `EncodeError`, as SQLite refuses the cluster state. The only new replay code is `ExternalObjectPrivilege`.

F3. Replay state. An access list is an entry of the replay's `comments` map, as a security label is (`model/label-slots.ts`): slot `["privileges", ...slot of the object]`, value the JSON of the items. It then follows renames, moves, drops, snapshots and rollbacks through the helpers that already move comments and labels (`moveSlot`, `forgetSlot`, `moveComments`, `forgetProvided`, `pruneLabels`). Kinds that labels do not have (wrappers, servers, identity sequences, the row types of relations, built-in objects) are added to those helpers. Reason: one mechanism, already exercised by every statement that moves or drops an object.

F4. Targets. A name resolves in this order: an object of the model; an object that a managed extension provides, as for labels (ADR 0073 Decision 13.5), relations included; a built-in function, type or language of the generated catalog. Identity sequences and the row type of a table or view are accepted, as PostgreSQL accepts them; they go and move with their column or relation. An external object, an object of an external extension, an object in an unmanaged schema and a system relation of `pg_catalog` or `information_schema` are `ExternalObjectPrivilege`: the managed scope does not hold them (ADR 0024). An index or a composite type `ON TABLE`, and a name of another kind, are `WrongObjectKind`; an array or multirange type is `IncompatibleChange` with PostgreSQL's message; a missing name is the `Undeclared<Kind>` of ADR 0074's refusal table. A temporary relation is treated as `COMMENT ON` treats it.

F5. Owner and grantor. The owner of an access list is the object's recorded owner, `CURRENT_USER` when none is recorded, `pg_database_owner` for the `public` schema when none is recorded. The bootstrap superuser, who owns built-in objects, is recorded as the migration role, as in D4. The grantor is the owner (native check 6: PostgreSQL records the owner for the owner, a superuser and a member of the owner), except under a switched role (H5); the case where the migration role holds only a grant option is a known limit. `GRANTED BY` follows E8. Only a switched role makes a grant that depends on another (PGP-07-4). A grant option held through a membership does not keep dependent grants: a known limit.

F6. Defaults. `model/access-lists.ts` gains one row per kind, from native check 1 of ADR 0074. A column's default is the empty list, for the owner too. A built-in or extension object whose initial list differs (`pg_init_privs`) has that list as its default, generated from PostgreSQL 18.7 in the built-in catalog and in the extension catalog, with the bootstrap superuser as the owner. An extension's tables, views and sequences are listed in its entry, for privileges only. For an extension the catalog does not list, the built-in default is assumed (Decision 5.4). A `public` schema dropped and created again keeps the default of the predefined `public`, because the model marks it predefined by its name: a known limit.

F7. Relations and columns. `ON [TABLE]` takes tables, partitions, foreign tables, views, materialized views and, as PostgreSQL does, sequences. A column privilege is an entry of its column. A table-level `REVOKE` also revokes the same privileges on the relation's columns; a column-level `REVOKE` leaves the table-level privilege (native check 7).

F8. `ALL … IN SCHEMA` is expanded at the statement to what the schema holds then: the kinds of native check 8, identity sequences, and the relations and routines that the catalog lists for the managed extensions installed in the schema. What the catalog does not list (type input and output functions, the objects of an unlisted extension) is a known limit. `FUNCTIONS`, `PROCEDURES` and `ROUTINES IN SCHEMA pg_catalog` expand to the built-in catalog. `TABLES` and `SEQUENCES` of `pg_catalog`, anything of `information_schema`, and an unmanaged schema are `ExternalObjectPrivilege`.

F9. Schema element. PostgreSQL's `CREATE SCHEMA` takes the whole object-privilege `GRANT`, so the element is `GrantPrivileges` and the separate `Grant` node goes. Elements run last, after the triggers, in written order. A name written without schema that the elements create is qualified by the new schema.

F10. Lifecycle. `CREATE OR REPLACE` keeps the list; a drop removes it, a dropped column its entry. After each statement, a target whose owner changed gets its list rewritten as `aclnewowner` does (`replaceAccessRole`), in one place, whatever statement changed the owner; a default list stays the default. `ALTER ROLE … RENAME TO` renames grantees and grantors, and `DROP ROLE` names `privileges for <object>` as PostgreSQL does.

F11. Generate. Phase 12e, after the security labels and before `DROP SCHEMA`. For each target of either model, lowering computes the list that the migration leaves (the before list, moved by an `OWNER TO` of the plan; the default of the after owner for an object the plan creates, or drops and creates again) and writes the statements that turn it into the wanted one: `REVOKE`, `REVOKE GRANT OPTION FOR`, then `GRANT` and `GRANT … WITH GRANT OPTION`, one statement per grantee, privileges in PostgreSQL's order. So an owner change that already gives the wanted list writes nothing, and a list that is equal on both sides is still corrected after an owner change. A list with a grantor other than the owner cannot be written, because a migration grants as the owner: `EncodeError`, naming the object. `fromDatabaseSchema` writes the same statements from the default, last. `FunctionRecreated` no longer says that privileges and ownership are lost: with Decision 5.6 it is the one text that changes in migrations that use no privilege.

F12. Driver. As for owners, privileges are not live state the driver reads until PGP-08: `canonicalDatabaseSchema` drops `privileges`, and the fingerprint does not cover them. Fixtures that change only privileges stay in `migrations-driver-pending` until then. Ended by PGP-08-3.

F13. Large objects. Role names are checked first, then `ALTER LARGE OBJECT`, `GRANT` and `REVOKE ON LARGE OBJECT`, `COMMENT ON` and `SECURITY LABEL ON LARGE OBJECT` answer `OpaqueStatement` with the message of Decision 10.2. The OID is kept as text.

F14. Load order. `GRANT` and `REVOKE` need the relation, type or schema they name (`schema-dependencies.ts`, ADR 0062 invariant 12). `ALL … IN SCHEMA` needs its schema only: it covers the objects of the documents loaded before it, a limit the README states.

### Parse and large objects (PGP-05-3)

Nodes:

- `codecs/grant.ts`: `GrantPrivileges`, `RevokePrivileges`, now also the `GRANT` element of `CREATE SCHEMA` (F9). `target.kind` is a word of PostgreSQL's `privilege_target`, with `names`, `schemas` (`ALL …`), qualified `objects` (`TABLE`, `SEQUENCE`, `DOMAIN`, `TYPE`), `routines` or `oids`. `privileges` is `"ALL"`, `{ columns }` for `ALL (…)`, or a list.
- `codecs/large-object.ts`: `AlterLargeObject { oid, role }` (`ALTER_LARGE`).

Kept: whether `TABLE` was written (`tableKeyword`); routine argument lists, modes and names; a column list on every privilege word but `ALTER SYSTEM`, on every target, as PostgreSQL's grammar takes it. An unreserved target word followed by `TO`, `FROM`, `,` or `.` is a relation name. Dropped: `PRIVILEGES`, `RESTRICT`, the `+` of an OID; `TEMP` is `TEMPORARY`.

Rejected (checked natively, `tests/native/cluster-privileges.ts`): an empty column list, `ALTER SYSTEM (…)`, `ALL TYPES IN SCHEMA`, a membership or `REVOKE` as a schema element.

Replay: large objects answer `OpaqueStatement` after their roles (F13, `model/large-objects.ts`). Every other target but `DATABASE`, `TABLESPACE` and `PARAMETER`, and the schema element, is `NotModelledYet`. A column list on a cluster object is `IncompatibleChange`, `column privileges are only valid for relations`. Load order follows F14.

**Breaking changes.**

- The `Grant` node and `grantRule` are gone; `privileges` and `PrivilegeTarget` changed shape.
- Column lists on `DATABASE`, `TABLESPACE` and `PARAMETER`, and every other target, parse instead of failing by name; `ALTER` expected lists name `LARGE`.
- `COMMENT ON` and `SECURITY LABEL ON LARGE OBJECT` answer `OpaqueStatement`, not `NotModelledYet`.
- The command tag of an object privilege statement is `GRANT` or `REVOKE` (was `GRANT PRIVILEGES`).

### GRANT and REVOKE on objects (PGP-05-5)

Modelled on every named target but those of the cluster and large objects; `ALL … IN SCHEMA` and the
`CREATE SCHEMA` element stay `NotModelledYet` (PGP-05-6). Checked natively by
`tests/native/object-privileges.ts`.

- `model/object-privileges.ts`: target resolution (F4), the column rules (F7) and the change of each
  list. It shares `GRANTED BY`, grantees and the list change with `model/privilege-statements.ts`.
- `model/object-access.ts`: owner and default list per object (F5, F6), built-in and extension
  routines by signature.
- A list is the slot `["privileges", ...object]` of the replay's `comments` map (F3,
  `model/label-slots.ts`). Slot kinds that comments do not have: `rowType`, `identitySequence`,
  `sequenceColumn`, `builtin`, and `table`, `view`, `sequence`, `column` and `foreignDataWrapper` under
  `provided`. What no drop removes by slot is pruned after each statement.
- `model/privilege-writing.ts`: the fold into `privileges` and `accessStatements(model, target,
  before, after)`, for PGP-05-7 to export and reuse. `fromDatabaseSchema` writes column lists last.

Order of checks: `GRANTED BY`, every target's existence, every grantee, the privileges of the target
kind, then each object in turn: its kind (not a sequence, an index, array type, untrusted language),
its privileges and columns. This is where PostgreSQL raises each.

Limits:

- The grantor is the owner (F5); a role holding only a grant option is recorded as the owner too,
  except a switched role (PGP-07-4).
- `OWNER TO`, role renames and drops do not move or check these lists yet (PGP-05-6). Until then a
  list changed before `OWNER TO` keeps the old owner as grantor, and writing that model is an
  `EncodeError`.
- Column privileges on an identity column's sequence are `NotModelledYet`: the model has no place for
  them.
- A missing relation in a schema no statement creates is `ExternalObjectPrivilege` (F4), where
  PostgreSQL says the schema does not exist.
- Replay runs no `ROLLBACK` or `SAVEPOINT`; lists are restored with comments where replay undoes a
  refused action.

Breaking changes: these statements no longer answer `NotModelledYet`; `fromDatabaseSchema` writes
`privileges` instead of refusing them; `label-slots.ts` exports `readAttachedSlot` and
`pruneAttached` in place of `pruneLabels`.

### Expansions, owners and roles (PGP-05-6)

Every privilege statement is modelled. Checked natively by `tests/native/object-privileges.ts`.

- `ALL … IN SCHEMA` (F8) is expanded in `model/object-privileges.ts` into the subjects of named
  targets. In `pg_catalog`, routines are the built-in catalog's plus those of extensions installed
  there; `pg_temp` expands to nothing.
- Schema elements (F9): `GRANT`s run last. A relation or row type written without schema is
  qualified when an element creates it (serial and identity sequences included), else it is
  `public`'s.
- Owners (F10): `listOwners` and `followOwners` compare each list's owner before and after a
  statement, only when a list is recorded. An owned sequence has its table's owner
  (`sequenceOwner`). `ALTER TABLE … OWNER TO` rewrites a recorded sequence owner, and lowering no
  longer writes `ALTER SEQUENCE … OWNER TO` for it. `ALTER SEQUENCE … OWNED BY NONE` records the
  table's recorded owner on the released sequence.
- Roles: a rename renames grantees and grantors; `DROP ROLE` adds `privileges for …` lines.
- Column privileges on identity sequences are modelled (slot kind `identitySequence:<column>`).

Limits:

- `ALL … IN SCHEMA` misses what the extension catalog does not list (type input and output
  functions, unlisted extensions), and external and temporary objects.
- `ALTER SCHEMA public OWNER TO CURRENT_USER` records no owner, which reads as
  `pg_database_owner`.
- `DROP ROLE` names owners first, then lists by object kind and order in the replay. PostgreSQL
  orders by OID, so with several dependents its first line may differ.

Breaking changes: `GRANT` schema elements, `ALL … IN SCHEMA` and identity sequence column
privileges no longer answer `NotModelledYet`; `DROP ROLE` is refused for a role these lists name.

### Generate (PGP-05-7)

Phase 12e (`migration/privileges.ts`, F11) writes `GRANT` and `REVOKE` from the two models, not from
`SetPrivileges`: before lists are renamed with the plan, moved by owner changes, and replaced by the
default for created and recreated objects. The statements of a relation come first, and the column
grants a table-level `REVOKE` takes away are written again. A `GRANT` on an identity sequence that
the tail re-creation adds again follows its `ADD GENERATED` (PGP-06-6). Every drop-and-create path already wrote
`OWNER TO` for a recorded owner. Fixtures `migrations/privileges-*` (moved by PGP-08-3) apply up and down
natively; the catalog snapshot compares the access lists (`accessLists`). The before lists of a
dropped table, view or sequence are discarded, because another relation may take its name (PGP-05-8).

Coverage at close: 89.9%, modelled 89.4%. `GRANT` 94 of 94 probes modelled (4 refused by design),
`REVOKE` 64 of 64 (3 refused), `ALTER LARGE OBJECT` and the `LARGE OBJECT` forms of `COMMENT ON` and
`SECURITY LABEL` refused by design, the `GRANT` schema element modelled.

**Breaking changes of PGP-05.**

- Core has the `privileges` list, its changes and `SetPrivileges`; other dialects refuse them.
- The `Grant` node is gone; `privileges` and `PrivilegeTarget` changed shape, and every `GRANT` and
  `REVOKE` target parses and is modelled or, for large objects, refused with `OpaqueStatement`.
- `fromDatabaseSchema` writes the lists and migrations grant and revoke to reach them
  (`MigrationOperation` gains `GrantPrivileges` and `RevokePrivileges`).
- `DROP ROLE` is refused for a role a list names.
- Changed message: `FunctionRecreated` ends "its owner and privileges are written again as the schema
  files declare them".

## Default privileges (ADR 0074 Decision 6, PGP-06)

### Planner decisions (PGP-06-1)

G1. Core list. `DatabaseSchema.defaultPrivileges` holds `DatabaseDefaultPrivileges { role, schema?, objects, items }`, one per role, schema (absent: every schema) and object kind. `objects` is `tables`, `sequences`, `functions`, `types`, `schemas` or `largeObjects`. `items` are `DatabasePrivilegeItem`s, compared as a set. `role` is a role as access items name it: `CURRENT_USER` is the migration role. An entry holds what `pg_default_acl` holds (native check 3 of ADR 0074): without `schema`, the whole list, the role's own items included; with `schema`, only the added items. An entry without `schema` that equals the built-in default, and one with `schema` that is empty, are absent; `items: []` without `schema` is kept (everything was revoked). The list is absent when it has no entry. A change is added, removed or changed per entry and gives one procedure, `SetDefaultPrivileges { role, schema?, objects, before?, after? }`, where an absent side is the default. Core interprets no role and no privilege.

G2. No new code. SQLite, MySQL, MariaDB and DuckDB refuse a model with `defaultPrivileges` and a `SetDefaultPrivileges` procedure with `EncodeError`, as they refuse `privileges` (F2).

G3. Replay state. The entries are a map of the replay state of their own, keyed by role, schema and kind, copied and restored with the other maps. They are not slots of `comments`: they are attached to no object. Dropping a schema removes its entries, without `CASCADE`, and renaming it renames them. `ALTER ROLE … RENAME TO` renames the role, the grantees and the grantors. `DROP ROLE` is refused for a role that an entry belongs to (`owner of default privileges on new relations belonging to role r`) or names (`privileges for default privileges on new relations belonging to role r`), with ` in schema s` added for an entry of a schema.

G4. The statement. The grantor of every item is the target role, so no dependent grant exists and `CASCADE` changes nothing. Checks run in PostgreSQL's order, checked natively. A schema resolves as `GRANT … ON SCHEMA` resolves it (F4): a missing one is `UndeclaredNamespace`, an external, unmanaged or system one is `ExternalObjectPrivilege`. Column lists, a repeated `FOR ROLE` or `IN SCHEMA`, and `IN SCHEMA` with `ON SCHEMAS` are `IncompatibleChange` with PostgreSQL's messages.

G5. Which entries apply. PostgreSQL selects them by the owner of the new object at its creation (native check 3). Replay does the same with the owner it records at the creation: the migration role for every creation, the named role for `CREATE SCHEMA … AUTHORIZATION r`. The list is the entry without schema, or the built-in default when there is none, merged with the entry of the object's schema; it is recorded when it is not the default (F1). A later `OWNER TO` moves it (F10).

G6. Which objects. What PostgreSQL gives default privileges, checked natively per creation: tables, partitions, views, materialized views, foreign tables and `CREATE TABLE AS` (`tables`); sequences, serial and identity sequences included (`sequences`); functions, procedures and aggregates (`functions`); enum, composite, range and base types and domains (`types`); schemas (`schemas`). A row type, a shell type and a multirange type take none; the type that completes a shell takes the entries in effect then, and loses what was granted on the shell. `CREATE OR REPLACE` of an existing object keeps its list. Objects that `CREATE EXTENSION` creates are a known limit: replay gives them their initial privileges only, because whether the migration role or the bootstrap superuser owns them depends on the extension and on the role's attributes, which only the server knows.

G7. Generate. The changed entries are written before every creation of the plan: those without `schema` before `CREATE SCHEMA`, those with `schema` just after the schemas exist. An entry of a schema that the plan drops gets no statement. Phase 12e then starts, for each object that the plan creates or creates again, from the list that the after entries of the role owning it at its creation give it (G5), moved to its after owner: the migration role, except for the identity sequence of a kept table, which the table's owner at that moment owns (the before owner in phase 9, the after owner in the tail re-creation). It visits every such object when the after model has entries: an object whose wanted list is the default then gets `REVOKE`s. `FOR ROLE` is written for a named role only.

G8. Writing a model. `fromDatabaseSchema` writes the entries last, after the access lists, so they affect no object it writes. `schemaParts` puts them in a last part of their own, `99-default-privileges`.

G9. Load order and driver. `ALTER DEFAULT PRIVILEGES` needs only the schemas it names (`schema-dependencies.ts`, as F14). It affects the objects of the documents loaded after it: a limit the README states. `canonicalDatabaseSchema` drops `defaultPrivileges` until PGP-08, as it drops `privileges` (F12), and fixtures of default privileges stay in `migrations-driver-pending`.

### ALTER DEFAULT PRIVILEGES (PGP-06-3)

- Node `AlterDefaultPrivileges { clauses, action, objects }` (`codecs/default-privileges.ts`).
  `clauses` are `ForRoles` and `InSchemas` as written; `action` is a `GrantPrivileges` or
  `RevokePrivileges` without target. `USER` reads as `ROLE` and `ROUTINES` as `FUNCTIONS`.
- State: the entries, a map of their own (`model/default-privilege-entries.ts`); the statement is
  `model/default-privileges.ts`. Checked natively by `tests/native/default-privileges.ts`.
- Checks, per PostgreSQL: repeated clause, grantees, privileges, then for each role: the role, and
  for each schema its existence, `IN SCHEMA` against the kind, and the grant option.
- Write-back: `defaultPrivilegeEntryStatements` (`model/privilege-writing.ts`) turns one entry from
  one list into another, for PGP-06-5.

Limits:

- A `DROP ROLE` detail line names the migration role `CURRENT_USER`.

Breaking changes: `ALTER DEFAULT PRIVILEGES` parses; `ALTER` expected lists name `DEFAULT`;
`fromDatabaseSchema` writes `defaultPrivileges` instead of refusing them; the `AccessKind` list
gains `LARGE OBJECT`; `schemaParts` has a `99-default-privileges` part.

### Applied at creation (PGP-06-4)

- `creationAccess` (`model/default-privileges.ts`) computes the list of a new object, for PGP-06-5
  too.
- Replay, only when entries exist: around a statement that can create an object, the objects that did
  not exist before take that list (`beforeCreation`, `applyAtCreation`). `ALTER TABLE` counts when it
  adds a column or an identity; a sequence of a column it drops and adds again is new.
- Engine facts, checked natively by `tests/native/default-privileges.ts`: partitions, materialized
  views, `CREATE TABLE AS`, aggregates, procedures, composite, range and base types, and serial and
  identity sequences (also of a partitioned table) take the entries; row and shell types do not. The
  base type that completes a shell takes them then.

Limits:

- The constructor functions of a range type take the entries for functions, but the model has no
  object for them.
- Without entries, a `GRANT` on a shell type stays after the type is completed; PostgreSQL drops it.

### Generate (PGP-06-5)

- `MigrationOperation` gains `AlterDefaultPrivileges`. `defaultPrivilegeOperations`
  (`migration/privileges.ts`) writes it from the two models, ordered by `defaultPrivilegesKey`:
  entries without schema after the drop guards, before `CREATE SCHEMA`, those of a schema right after.
  A renamed schema keeps its entries; a dropped one takes them along.
- Phase 12e starts each created object from `creationAccess` of the after entries of its creating
  role (G7), moved to its owner, and visits every such object when the after model has entries. Row
  and shell types and extension objects are left as before.
- Statements on identity sequences that the tail re-creation creates follow its `ADD GENERATED` and
  precede the drop of the old columns (PGP-06-6).
- Fixtures `migrations-driver-pending/default-privileges-*` apply up and down natively; the catalog
  snapshot compares `pg_default_acl` (`defaultAccessLists`).

Limit: an entry `IN SCHEMA` of a schema that only `CREATE EXTENSION` creates is written before the
extension.

Coverage at close: 90.5%, modelled 90.0%. `ALTER DEFAULT PRIVILEGES` 40 of 40 probes modelled.

**Breaking changes of PGP-06.**

- Core has the `defaultPrivileges` list, its changes and `SetDefaultPrivileges`; other dialects refuse
  them.
- `ALTER DEFAULT PRIVILEGES` parses (`ALTER` expected lists name `DEFAULT`), and `AccessKind` gains
  `LARGE OBJECT`.
- `fromDatabaseSchema` writes the entries, `schemaParts` has a `99-default-privileges` part, and
  migrations write them (`MigrationOperation` gains `AlterDefaultPrivileges`); they were refused.
- The driver allowlist accepts `ALTER DEFAULT PRIVILEGES`, which older drivers refuse.

## Owners, OWNED statements and role switches (ADR 0074 Decisions 3.2, 7 and 12, PGP-07)

### Planner decisions (PGP-07-1)

H1. Where the current role comes from. The role a statement runs as depends only on the text before it in its document: the role switches and `BEGIN` / `COMMIT`. Each document (a schema file, a migration) starts as the migration role. Replay therefore computes it from the statements, not from its mutable state: one module, `model/current-role.ts`, replaces the words for the running role by the name they denote, at every place where a statement names a role, before `CREATE SCHEMA` elements are expanded, and gives the role each statement runs as. A document without a switch is left as it is, the same array. Expressions (`CURRENT_USER` in a default or a policy) are values read at run time and are not touched. The migration role stays `CURRENT_USER` in the model.

H2. Switches. Two values are kept, the session user and the role. `SET SESSION AUTHORIZATION r` sets the session user and clears the role; `DEFAULT` and `RESET SESSION AUTHORIZATION` restore the migration role and clear the role. `SET ROLE r` sets the role; `NONE` and `RESET ROLE` clear it. `CURRENT_USER`, `CURRENT_ROLE` and `USER` denote the role, or the session user when there is none. `SESSION_USER` denotes the session user, not the role. `LOCAL` lasts until `COMMIT`; outside `BEGIN … COMMIT` it has no effect, as PostgreSQL warns. The role is a plain name to PostgreSQL: it resolves as `resolvePlainRole` does, `UndeclaredRole` when it does not (PostgreSQL gives the message `role "x" does not exist` with 22023). An external role is recorded as a use. Whether the session may switch to the role is a privilege check, not mirrored (ADR 0074 Decision 12.1). A switch records no `environment.changes` entry: it changes no cluster object.

H3. Owner at creation. An object with an owner that a statement creates while a named role is current records that role as its owner: every kind that `OWNER TO` takes, schemas without `AUTHORIZATION`, databases and tablespaces without `OWNER`. A sequence that a column owns has its table's owner. `CREATE OR REPLACE` and `IF NOT EXISTS` of an existing object keep its owner. The elements of `CREATE SCHEMA … AUTHORIZATION r` run as `r` (native check 9 of ADR 0074). Default privileges are then selected by that owner (G5), and `ALTER DEFAULT PRIVILEGES` without `FOR ROLE` is for the current role. The owner of an extension is kept in the cluster state, outside the model, because the model has no place for it; the default `plpgsql` belongs to the bootstrap superuser. Temporary relations are no objects of the model: they record no owner, and the OWNED statements do not reach them, a known limit.

H4. `CREATE SCHEMA AUTHORIZATION` with a role word and no name is `OpaqueStatement` when the word denotes the migration role, and names the schema after the role when it denotes a named one (after a switch), as ADR 0074 Decision 3.2 says that a switched role has a name.

H5. Grants under a switch. `GRANTED BY` accepts the current role, by name or by word, and refuses any other. The grantor of an object privilege stays the owner (F5), except when the current role is a role replay created, without `SUPERUSER`, that neither owns the object nor is a member of its owner, and holds a grant option of the list for the privilege: the grantor is then that role, as PostgreSQL records it, and dependent grants exist. For any other role, attributes are not known and the owner is recorded: a known limit. The grantor of a membership without `GRANTED BY` is the current role. A role created while a created role without `SUPERUSER` is current gets the implicit membership of D4.

H6. The current role and session user cannot be dropped or renamed: `IncompatibleChange` with PostgreSQL's messages (`current user cannot be dropped`, `session user cannot be dropped`, 55006; `session user cannot be renamed`, `current user cannot be renamed`, 0A000). They apply to a named role after a switch only.

H7. `REASSIGN OWNED`. Every object of the model that the listed roles own gets the new owner, as its `OWNER TO` does, access lists included (F10). The listed word for the migration role takes the objects without recorded owner, except the `public` schema without a recorded owner (its owner is `pg_database_owner`) and the default `plpgsql`. Databases and tablespaces that replay created follow in the cluster state, each with an `environment.changes` entry, so a schema file that reaches one is `UnmanagedClusterObject`; the owner of one that replay did not create is not known. Extensions follow. User mappings, policies, granted privileges and default privileges stay.

H8. `DROP OWNED`. As PostgreSQL does (`shdepDropOwned`): it drops the objects of the database that the listed roles own, extensions and user mappings included, all together; it revokes with `CASCADE` every privilege granted to them, on objects of the database, databases, tablespaces and parameters; it deletes their default privileges and their items in the entries of others; it takes them out of the policies that target them and drops a policy left without role; and it drops the memberships that PostgreSQL 18.7 drops for them: those they granted, and those that name them as member or as granted role if the native check shows it (PGP-07-6: it drops only those they granted). Databases, tablespaces and what else lives in a shared catalog are not dropped. Without `CASCADE` it is refused, `DependentObject`, when an object outside the set depends on one of it (`cannot drop desired object(s) because other objects depend on them`). A change to a cluster object records its `environment.changes` entry. It gives a `TableDropped` step for each table and a `ColumnDropped` step for each column of a table that stays. `DROP OWNED BY CURRENT_USER` as the migration role takes the objects without recorded owner, as H7; replay does not refuse it although PostgreSQL refuses the bootstrap superuser (ADR 0074 Decision 7.5).

H9. Both OWNED statements. Roles resolve first, each in written order (`UndeclaredRole`; `PUBLIC` is the missing role `public`); then a predefined role in the `BY` list is `DependentObject` with PostgreSQL's message. In load order they name no object, so they need none: they act on the documents loaded before them, a limit the README states.

H10. Coverage harness. Setup and probe are two documents for replay, so a probe starts as the migration role even when its setup switched. `CURRENT_USER` probes of the `OWNED` forms are therefore replayed for the migration role, which is modelled too; the switched case is covered by unit and native tests in one document. No setup or probe changes.

H11. Driver. `REASSIGN OWNED` and `DROP OWNED` join the allowlist. The role switches are refused before any statement runs, naming the reason: a migration runs as one role (ADR 0074 Decision 12.1).

H12. Interim state. Until the task that models a form lands, replay answers `NotModelledYet` for it; none is left when PGP-07 closes.

### Parse (PGP-07-2)

- `codecs/session-role.ts`: `SetRole { scope?, role? }` (absent `role` is `NONE`),
  `SetSessionAuthorization { scope?, role? }` (absent is `DEFAULT`), `ResetRole` and
  `ResetSessionAuthorization`. `scope` is `LOCAL` or `SESSION` as written.
- `codecs/owned.ts`: `ReassignOwned { roles, target }` and `DropOwned { roles, cascade? }`.

Kept: role specifications as written words or folded names (`PUBLIC` as `public`). Dropped:
`RESTRICT`; the string form of a switched role, written back as an identifier; `'none'` and
`"none"` of `SET ROLE`, which are `NONE`.

Rejected: every other `SET` and `RESET`, as `The SET <word> statement … is not supported yet`
(`SET role TO x` included); a reserved word or an empty string as the role of a switch.

Replay: `NotModelledYet` (`<statement>: the statement is not modelled yet`), nothing changes. The
unnamed `CREATE SCHEMA AUTHORIZATION CURRENT_USER | CURRENT_ROLE | SESSION_USER` is
`OpaqueStatement` (H4). In the coverage report the `OWNED` probes are blocked by their setup's
`SET SESSION AUTHORIZATION` until replay models the switches. The driver's allowlist refuses all
six statements.

Breaking changes: these statements no longer fail to parse; the message of another `SET` or
`RESET` names the word that follows; the unnamed `CREATE SCHEMA AUTHORIZATION` message and code
changed.

### Current role and owners at creation (PGP-07-3)

- `model/current-role.ts` reads the switches and `BEGIN` / `COMMIT` of each document, names the role
  words at every position that names a role, and keeps each statement's role beside the array
  (`runningRole` in `documents.ts`). It runs before `CREATE SCHEMA` elements are expanded; elements
  run as `AUTHORIZATION`'s role. `replayAfter` replays the statements as written when it falls back
  to the combined replay, so the switches are applied once.
- Replay only checks a switch's role. While a named role is current, what a `CREATE` statement adds
  and leaves without owner gets that role (`ownCreated`, `model/roles.ts`), before default
  privileges are applied. An object that completes a shell keeps the shell's key, so it records the
  current role where it is completed (`createType`, `createOperator`; PGP-07-8). `CREATE … IF NOT
  EXISTS` compares without that owner.
- Extension owners are `ClusterState.extensionOwners`, outside the model's `environment`.
- Engine facts, checked natively by `tests/native/current-role.ts`: H2 and H6 hold as written
  (`LOCAL` and `SET SESSION AUTHORIZATION` clearing the role included, messages and order too); a
  serial or identity sequence added to another role's table is the table owner's and takes that
  role's default privileges.

Limits:

- `DROP ROLE` names extensions after the other owned objects.
- Completing another role's shell type (`CREATE TYPE` of a base, range or composite type over a
  shell) is PostgreSQL's 42501 `must be owner of type …` (`TypeCreate`); replay does not check the
  ownership (ADR 0074 Decision 12.1), so it is not refused.

Breaking changes: the role switches no longer answer `NotModelledYet`; `CREATE SCHEMA …
AUTHORIZATION r` elements record `r` as owner and read `CURRENT_USER` as `r`; `DROP ROLE` and
`ALTER ROLE … RENAME TO` are refused for the current role and session user.

### Grants under a switched role (PGP-07-4)

H5, checked natively by `tests/native/current-role.ts`.

- Object, column, cluster and `ALL … IN SCHEMA` grants: `selectGrantor`
  (`model/privilege-statements.ts`). A current role that replay created without `SUPERUSER`, not a
  member of the owner, is the grantor of the privileges it holds a grant option for (the relation's
  options count for its columns); the others are left, as `select_best_grantor` does. Holding none,
  the statement is recorded with the owner.
- A holder cannot get its own grant option back: `grant options cannot be granted back to your own
  grantor` (`check_circularity`).
- `GRANTED BY` after a switch accepts the current role only.
- Memberships without `GRANTED BY`, per granted role: the current role, or the nearest role it
  inherits an admin option from (`select_best_admin`); the migration role (the bootstrap superuser)
  for a created superuser.
- `CREATE ROLE` by a created role without `SUPERUSER` adds the implicit membership of D4.
- A list with a grantor other than the owner is still an `EncodeError` to write.

Limits:

- Grant options held through a membership are not used, where PostgreSQL records the role that holds
  them. A member of the owner is recorded as the owner, also where it holds a direct option, which
  PostgreSQL would use.
- A current role without any grant option, which PostgreSQL only warns or refuses, changes the list
  as the owner (ADR 0074 Decision 12.1).
- `createrole_self_grant` is not read.
- `ADMIN option cannot be granted back to your own grantor` stays unchecked (PGP-03-4).

Breaking changes: `GRANTED BY` the switched role is accepted, and `GRANTED BY` the migration role's
words is refused after a switch.

### REASSIGN OWNED (PGP-07-5)

`model/owned.ts` (H7, H9), for `DROP OWNED` too: role resolution, the predefined-role refusal and
the objects a set of roles owns (`ownedObjects` of `model/roles.ts`). Checked natively by
`tests/native/owned.ts`.

- Follows: the recorded and default owner of every object that has one, recorded sequence owners (as
  `ALTER TABLE … OWNER TO`), managed extensions, the access lists of these objects (F10), and the
  owner and list of the databases and tablespaces replay created, each changed one with an
  `environment.changes` entry.
- Stays: user mappings, policy roles, items granted to the old role on others' objects, default
  privileges, memberships and the default `plpgsql`.
- `diff` and `generate` are unchanged: they write the `OWNER TO` statements.

Limits:

- Objects the model does not hold are not seen: members of extensions (their lists keep their
  grantor), temporary and external objects, large objects, and databases and tablespaces replay did
  not create.
- The `public` schema given to the migration role records no owner, which reads as
  `pg_database_owner`, as after `ALTER SCHEMA public OWNER TO CURRENT_USER`.
- The bootstrap superuser is not refused (ADR 0074 Decision 7.5).

Breaking changes: `REASSIGN OWNED` no longer answers `NotModelledYet`.

### DROP OWNED (PGP-07-6)

`dropOwned` in `model/owned.ts` (H8, H9), all or none. Checked natively by `tests/native/owned.ts`.

- **Goes:** the objects of the database the listed roles own, their extensions and user mappings,
  with what depends on them as PostgreSQL drops it silently (indexes, constraints, triggers, rules,
  policies and statistics of a dropped table, partitions, owned sequences). Schemas and extensions
  go as their own `DROP … CASCADE`; `cascadeResidents` takes a predicate that `DROP SCHEMA` shares.
- **Then, per role:** the privileges the owner of the target granted it, with what depends on them
  (objects, columns, databases, tablespaces, parameters); its default privileges and its items in
  those of others; its place in policies (a policy left without role goes); the memberships it
  granted. Changed databases, tablespaces, parameters and granted roles record an
  `environment.changes` entry.
- **Stays:** databases, tablespaces and subscriptions (shared catalogs).
- **Engine facts (18.7), following H8:** memberships that name the role as member or as granted role
  stay; a privilege granted to it by a role other than the owner of the target stays, unless that
  grantor is listed too; a partition of another role goes with its parent without `CASCADE`.
- **Refusals:** an undeclared role; a predefined role; a member of an extension that stays
  (`cannot drop … because extension … requires it`, also with `CASCADE`); without `CASCADE`, a
  dependent outside the set (`cannot drop desired object(s) because other objects depend on them`,
  naming the first).
- **Flows:** `TableDropped` per table (foreign tables excepted) and `ColumnDropped` per column of a
  table that stays (`dropOwnedLosses`; `dropLosses` in `model/alterations.ts` is shared with
  `DROP SCHEMA` and `DROP EXTENSION`). Locks are those of `DROP TABLE` of the same tables.

Limits:

- What the cascade cannot drop (a domain constraint that calls a dropped function, a used
  collation) refuses, with `CASCADE` too, as for `DROP SCHEMA`.
- Objects the model does not hold are not seen, as for `REASSIGN OWNED`; the bootstrap superuser is
  not refused (ADR 0074 Decision 7.5).

Breaking changes: `DROP OWNED` no longer answers `NotModelledYet`.

### Close (PGP-07-7)

The driver allowlist takes `REASSIGN OWNED` and `DROP OWNED` and refuses the four role switches ([driver](../postgresql-driver/DEVELOPMENT.md#owned-statements-and-role-switches-pgp-07-7)). Fixed at close: `OWNER TO` an owner word on a domain, operator class or operator family recorded the word as the owner (Decision 7.1); `REASSIGN OWNED` to the migration role removed the empty `options` of a table or schema, which the model writer refuses.

Coverage at close: 90.5% modelled; 3516 of 3989 probes modelled, 15 refused by design, 2 not modelled (`CREATE TABLE … AS EXECUTE`), 9 blocked by setup (`DETACH PARTITION … FINALIZE`, `IMPORT FOREIGN SCHEMA`, `WHERE CURRENT OF`), 0 defects. `OWNED, ALTER SYSTEM, LARGE OBJECT` (27 / 27), the six role-switch forms (15 / 15) and the 47 earlier-roadmap forms are modelled.

**Breaking changes of PGP-07.**

- `SET ROLE`, `SET SESSION AUTHORIZATION`, their `RESET` forms, `REASSIGN OWNED` and `DROP OWNED` parse and are replayed; the message of another `SET` or `RESET` names the word that follows.
- `CREATE SCHEMA AUTHORIZATION` with a role word and no name is `OpaqueStatement` for the migration role.
- The elements of `CREATE SCHEMA … AUTHORIZATION r` record `r` as their owner.
- After a switch, `GRANTED BY` accepts the current role only, and the current role and session user cannot be dropped or renamed.
- The driver allowlist takes `REASSIGN OWNED` and `DROP OWNED`, and refuses the role switches with their own reason.
- `OWNER TO` an owner word on a domain, operator class or operator family records no owner.

## Introspection, extract, drift and replay databases (ADR 0074 Decisions 3.1, 3.3 and 11, PGP-08)

### Planner decisions (PGP-08-1)

J1. Live state. Owners, access lists and default privileges become state the driver reads. `canonicalDatabaseSchema` keeps `postgresql:owner` on every kind, `privileges` and `defaultPrivileges`; `inspectDatabase` gives the same values. This ends the interim of F12 and G9.

J2. The migration role. A live role name equal to `current_user` reads as `CURRENT_USER`: an owner is then absent, a grantee, grantor or default privileges role is `CURRENT_USER`. PUBLIC is `public`, as replay writes it. The model and the fingerprint never hold the name of the connected role, so two sessions with different migration roles read the same snapshot.

J3. Derived owners. A sequence that a column owns has its table's owner: neither the canonical model nor `inspect` records an owner on it. When `OWNED BY NONE` releases it, replay records the table's recorded owner, with or without an access list (this removes the limit of PGP-05-6 and PGP-07-3). The owner of the `public` schema is absent when it is `pg_database_owner` or the migration role, as the fingerprint already reads it. The owner of an extension is not in the model and is not read.

J4. Access lists. A NULL list is the default and gives no entry. A stored list is compared as a set with the default of its kind and owner (`acldefault`), or with `pg_init_privs` for a built-in object or an extension member that has a row there; an equal list gives no entry, an empty stored list that is not the default gives `items: []`. The default of `public` is `pg_database_owner=UC, PUBLIC=U`; when the migration role owns `public`, its items read as those of `pg_database_owner`. Built-in objects and extension members have their live owner read as `CURRENT_USER`, as F5 and F6 record it. Read: tables, partitioned tables, foreign tables, views, materialized views, their columns, sequences (owned and identity ones included), schemas, routines, types and domains, row types of relations, languages, wrappers and servers.

J5. The migration role on `public`. An item of the `public` schema whose grantee is the migration role is not state: `canonicalDatabaseSchema` and `inspect` both leave it out, then compare the rest with the default. Reason: a migration role that does not own the database needs `CREATE` on `public` before the first migration, which the environment gives it (`GRANT CREATE ON SCHEMA public TO app`), while an owner or a superuser needs nothing. Reading the item would make the snapshot differ between environments (ADR 0074 Decision 11.3, roadmap invariant 5) and would make `apply` refuse every such database before its first migration. Known limit: a `GRANT … ON SCHEMA public TO CURRENT_USER` written in the schema files runs but is not compared.

J6. Scope. Objects of managed schemas, and database-wide objects the scope holds, are read with their owner and list (ADR 0073 Decision 17.1). Members of an extension are read when the model holds the extension, as security labels are. Default privileges `IN SCHEMA` of a managed schema are read for every role, and entries without schema for the migration role, since they decide the lists of what migrations create. Two things outside the managed schemas are read only when the model holds them or the script changed them: lists of built-in objects, and entries without schema of other roles. `HeldObjects` holds their keys; `executeUp` compares their key and list before and after the script, so a changed list enters the scope even when the object already had a list. After the last migration of a run the scope also takes the keys the desired model holds, because a list the database already had is not changed by the script that sets it (`withHeldLists`); so "the model" here covers the snapshot and, after the last migration, the desired model. `extract` reads all of them.

J7. Fingerprint. The entries that have `role` keep it. A new entry `owners` (kind, schema, name, role) covers the kinds without one: tables, foreign tables, plain views, enums, other types, domains, collations. New entries `privileges` (one row per object or column whose list J4 reads) and `defaultPrivileges` (one row per entry), with the items as one canonical sorted text, no OID and no name of the connected role. All are in `laterEntries` and have their shape in `differences.ts`.

J8. Extract. It writes the owners, lists and entries with the existing writers, and `DECLARE EXTERNAL ROLE` for each named role that owners, items, default privileges and user mappings name, except the predefined roles and the extracting role; `DECLARE EXTERNAL TABLESPACE` for each tablespace other than `pg_default`. An item whose grantor is not the owner of its object cannot be written (F11): it is an `unsupported` omission of kind `privileges granted by <grantor>` naming the object, the object and its other items are written. So `compact` refuses such a list through its existing omission rule. The read-back check compares external roles, external tablespaces, lists and entries.

J9. Tablespaces. The tablespace of tables, partitions and plain indexes is read into the model, as that of materialized views and key indexes already is, absent for `pg_default`; the fingerprint shows it; `extract` no longer lists it as an omission.

Breaking change (PGP-08-5): replay gives a partition that writes no `TABLESPACE` its parent's, and a new partition in the default tablespace under such a parent is written with `TABLESPACE pg_default` ([driver record](../postgresql-driver/DEVELOPMENT.md#tablespaces-adr-0074-pgp-08)).

J10. Replay databases. `replay` creates each external role that the replay server lacks with `CREATE ROLE`, inside the rolled-back transaction; when the session is not a superuser it also runs `GRANT r TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`, because PostgreSQL gives the creator only the admin option and `OWNER TO r` needs `SET`. A role that cannot be created is refused by the existing stand-in message, naming it. An external tablespace or database that the replay server lacks is refused, naming it, because neither can be created in a transaction block. A supplied replay database that holds a default privileges entry or a list on `public` that J4 and J5 read is not empty and is refused.

J11. Cluster statements in a prefix. `adopt` runs them in the replay transaction. On the target's own server a `CREATE ROLE` that the target already ran fails with 42710: the message then says that the role belongs to the server and that `--replay-database` on another server replays it. `compact` refuses, before it connects, a range whose replayed model has `environment.changes`, naming each object, its action and its migration (ADR 0074 Decision 11.5).

J12. Known limits, for the README. Objects that `CREATE EXTENSION` creates while default privileges are in effect get items replay does not record (G6): verification reports them, and a `REVOKE` in the same migration settles it. A named role that is in fact the migration role reads as the migration role (ADR 0074 Decision 3.3). Changing the migration role of an existing database makes the objects of the former one read as owned by a named role.

### Owners (PGP-08-2)

J1 to J3, J7 and J8 for owners; how the driver reads them is in [the driver's DEVELOPMENT.md](../postgresql-driver/DEVELOPMENT.md#owners-and-privileges-adr-0074-decision-113-pgp-08). `canonicalDatabaseSchema` keeps every owner but that of a sequence a column owns, and drops `pg_database_owner` from `public`. `ALTER SEQUENCE … OWNED BY NONE` records the table's recorded owner with or without an access list. `@uncutsql/postgresql` exports `builtinRoles`. Checked natively by `libs/postgresql-driver/tests/owners.native.test.ts`; the fixture `types-owner` is applied by the driver.

### Access lists (PGP-08-3)

J1, J2, J4 to J8 for access lists; F12's interim is over. `canonicalDatabaseSchema` keeps `privileges` (J5 on `public`); `defaultPrivileges` is still dropped. `@uncutsql/postgresql` exports `sortAccessItems`, `sameAccess`, `builtinSignature`, `typeOfLabel` and `extensionRelation`. How the driver reads them: [the driver's DEVELOPMENT.md](../postgresql-driver/DEVELOPMENT.md#owners-and-privileges-adr-0074-decision-113-pgp-08). Checked natively by `libs/postgresql-driver/tests/privileges.native.test.ts`; every `privileges-*` fixture moved to `migrations`.

### Default privileges (PGP-08-4)

J1, J2, J6 to J8 and J12; G9's interim is over. `canonicalDatabaseSchema` keeps `defaultPrivileges`, ordered by key with sorted items. How the driver reads them: [the driver's DEVELOPMENT.md](../postgresql-driver/DEVELOPMENT.md#owners-and-privileges-adr-0074-decision-113-pgp-08). Checked natively by `libs/postgresql-driver/tests/default-privileges.native.test.ts`; every `default-privileges-*` fixture moved to `migrations`.

Engine fact: `DROP OWNED BY` several roles in one statement can fail with `could not find tuple for default ACL` when two of them appear in one entry; one statement per role works.

### Close (PGP-08-6)

J10 and J11 are in [the driver's Replay and Compact](../postgresql-driver/DEVELOPMENT.md#replay-adr-0032-decisions-1-and-2). Native tests of the acceptance criteria:

- Extract round trip: "extract writes each named owner's declaration once and reads back" (`owners`), "extract writes GRANT and REVOKE and reads back" (`privileges`), "extract writes default privileges, reads back and is adopted" (`default-privileges`).
- Drift: "apply reports a grant added by hand as drift, naming the object" (`privileges`).
- Two migration roles: "two sessions with different migration roles read the same snapshot" (`default-privileges`).
- Replay and compact: `libs/postgresql-driver/tests/replay-roles.native.test.ts`.

Breaking changes of PGP-08, besides PGP-08-5 above:

- Owners, access lists and default privileges are state: models, fingerprints and drift checks differ from earlier ones, `extract` writes them and `adopt` compares them ([driver record](../postgresql-driver/DEVELOPMENT.md#owners-and-privileges-adr-0074-decision-113-pgp-08)).
- `compact` refuses a range with environment statements, and `adopt` and `compact` refuse missing external tablespaces and databases and a supplied database with privileges of its own.

## Ordering speed budget (schema load order roadmap, ADR 0062)

Baseline of the [schema load order roadmap](../../docs/roadmaps/schema-load-order.md), from
`pnpm bench:dialects` (default parameters), at SLO-01:

- command: `pnpm bench:dialects --runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --postgresql-tables 25`
- commit: 05162f22 (SLO-01 base; only documentation changes after it)
- node: v24.22.3
- os: darwin 25.6.0 arm64
- cpu: Apple M1 Pro (10 logical cores)

| Measure (ms, median)                                      | Baseline |
| --------------------------------------------------------- | -------- |
| PostgreSQL synthetic (25 tables), parse                   | 67.752   |
| PostgreSQL synthetic (25 tables), languageService.analyze | 101.071  |
| PostgreSQL synthetic (25 tables), toDatabaseSchema        | 20.342   |
| Sum of `parse` over the 33 fixtures                       | 64.800   |

The fixtures are the 33 files of `tests/fixtures/schema/valid`, which stand for the demo files. The
machine was not idle (load average 5 to 10 from other processes), so these numbers are higher than the
earlier baselines (48 to 54 ms for the synthetic `parse`); a second run gave 79.588, 97.286, 19.578 and
66.103 ms. Only a comparison of two commits in one session is meaningful.

Budget: the ordering median (`schemaDependencies` on every document plus `orderSchemaDocuments`, a case
SLO-02 adds to `scripts/bench/dialect-baseline.ts`) is at most 5% of the sum of the same documents'
`parse` medians; ten times the documents take at most twenty times as long (raised from twelve at
SLO-05, decided by the user: the decided `O((D + E) log D)` sort predicts about 15.5 for 51 to 501
documents, so twelve could not hold; twenty still rejects a quadratic sort, about 96 at these sizes);
the existing `parse`, `languageService.analyze` and fixture medians may not rise (no parser change;
at most 5% noise; both commits measured in one session at SLO-05).

### Measured at SLO-05

One `pnpm bench:dialects` run per commit, default parameters, in one session on one machine (node
v24.22.3, darwin 25.6.0 arm64, Apple M1 Pro). The SLO-01 run used a detached worktree of 05162f22 with
its own `pnpm install`; the final run used the code of 3de5a426, where SLO-05 changes no code.

| Measure (ms, median)                                      | SLO-01 (05162f22) | Final (3de5a426) | Ratio | Budget       |
| --------------------------------------------------------- | ----------------- | ---------------- | ----- | ------------ |
| PostgreSQL synthetic (25 tables), parse                   | 70.936            | 70.812           | 1.00  | at most 1.05 |
| PostgreSQL synthetic (25 tables), languageService.analyze | 113.657           | 109.162          | 0.96  | at most 1.05 |
| Sum of `parse` over the 33 fixtures                       | 65.357            | 67.422           | 1.03  | at most 1.05 |

Ordering case, final commit:

| Tables | Documents | Ordering median ms | Ordering / parse sum | Budget           |
| ------ | --------- | ------------------ | -------------------- | ---------------- |
| 25     | 51        | 1.374              | 1.99 %               | at most 5 %: met |
| 250    | 501       | 20.529             | 2.85 %               | at most 5 %: met |

| Ordering ratio, 10× documents (51 to 501, 9.82×) | Measured | Budget (raised from 12× at SLO-05) |
| ------------------------------------------------ | -------- | ---------------------------------- |
| Ordering median, 501 / 51 documents              | 14.94×   | at most 20×: met                   |

The measured 14.94× is above the original 12× bound and within the raised 20×. The sort is
`O((D + E) log D)`, and `D log D` alone predicts about 15.5 for these sizes
(`501 · ln 501 / (51 · ln 51)`), so the measured value fits the design's cost. SLO-02 recorded a ratio
above 12 on each of its two runs, and this run agrees. The existing medians are within budget.
