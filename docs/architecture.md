# Architecture decisions

## Decision records

Decisions that span several packages are recorded as standalone ADRs:

- [ADR 0001 — Schema-driven TypeScript and Kysely generation](adr/0001-schema-code-generation.md)
- [ADR 0002 — Multi-dialect grammar composition](adr/0002-multi-dialect-grammar-composition.md)
- [ADR 0003 — PostgreSQL schema subset](adr/0003-postgresql-schema-subset.md)
- [ADR 0004 — PostgreSQL migration lowering, transactional execution and driver package](adr/0004-postgresql-migrations-and-driver.md)
- [ADR 0005 — PostgreSQL semantic resolution and the PostgreSQL codegen demo](adr/0005-postgresql-semantic-resolution.md)
- [ADR 0006 — Language service contract and dialect selection in the VS Code extension](adr/0006-language-service-dialect-selection.md)
- [ADR 0009 — MySQL schema subset](adr/0009-mysql-schema-subset.md)
- [ADR 0012 — MariaDB as a composed MySQL-family target](adr/0012-mariadb-target.md)
- [ADR 0013 — DuckDB schema subset](adr/0013-duckdb-schema-subset.md)
- [ADR 0018 — Safe rename in the language service contract](adr/0018-language-service-rename.md)

## What carries forward

The earlier `libs/codec/src2` separates generic codecs, syntax nodes and
whole-string entry points. This implementation retains that separation. The
`src`/`src2` operator implementations mainly compose decoding; the new operators
compose both directions. In particular, a transform requires an inverse and a
tagged union selects its encoder by semantic tag.

The `new-codecs/_internal/rule-codec.ts` adapter in the previous implementation
bridges the separate parser and serializer, copies remaining input, strips runtime
metadata, and uses broad casts. It is useful migration scaffolding, but is not a
dependency of this implementation. The old grammar and fixtures remain references.

## The codec boundary

```ts
interface Codec<A, E = never, R = never> {
  readonly decode: (cursor: Cursor) => Effect<Read<A>, ParseError | E, R>;
  readonly encode: (value: A) => Effect<string, EncodeError | E, R>;
}
```

`E` describes additional failures and `R` describes service requirements. This
first API conservatively unions requirements/errors across both directions;
a service used only by decoding is also present on the codec's encode type.
Direction-specific parameters can be added if actual usage warrants them.
When implementing a primitive with `make`, explicit type parameters are useful
to establish that primitive's contract. Composition preserves the inferred
value, additional errors and requirements; compile-only tests guard this.

`make` suspends callbacks. Constructing a codec or calling its methods does not
execute user code. There are no internal `runSync`/`runPromise` calls. Use
`transformEffect` for conversions that need services or can fail; ordinary
`transform` callbacks must be total over their declared domain. Unexpected
exceptions remain Effect defects.

Grammar decoding returns `{ value, next, nodes }`. `document` supplies the initial
cursor, handles optional outer trivia, and rejects leftover input. Its ordinary
`decode` returns only the semantic value. `decodeWithSourceMap` retains locations.
Document APIs are typed boundaries; `encode` does not validate arbitrary unknown
JSON. A future Effect Schema adapter can perform that validation.

## Composition contracts

| Combinator                | Decode                                         | Encode                               |
| ------------------------- | ---------------------------------------------- | ------------------------------------ |
| `literal`                 | Match exact text                               | Check the literal value and print it |
| `tuple` / `struct`        | Parse members sequentially                     | Print the same members in order      |
| `transform`               | Apply the forward mapping                      | Apply the supplied inverse           |
| `transformEffect`         | Effectful forward mapping                      | Effectful inverse mapping            |
| `taggedUnion`             | Try members until one matches                  | Select the member using `_tag`       |
| `alternatives`            | Try equivalent spellings                       | Use the first, canonical spelling    |
| `optional`                | Recover an uncommitted mismatch                | Omit `undefined`                     |
| `repeat`                  | Parse items, optionally with syntax separators | Print items and separators           |
| `prefixed` / `followedBy` | Parse fixed syntax and commit the remainder    | Print fixed syntax around the value  |
| `located`                 | Wrap child spans in a named source node        | Forward the semantic value           |
| `observe`                 | Add a span and a success debug event           | Add a span and a success debug event |

`alternatives` is for branches with the same semantic domain, such as `TEMP` and
`TEMPORARY`, or identifier quote styles. It does not try encoders until one works.
Use `taggedUnion` for different semantic variants.

The string join argument to `tuple`/`struct`, and `repeat`'s `join` option, control
formatting only. The child grammars must accept that formatting. SQLite lexemes
consume leading trivia, so spaces between keywords are accepted in both
directions. Actual separators such as commas are codecs supplied to `repeat`'s
`separator` option; their syntax is defined once for both directions.

Fixed syntax has `void` semantics. To distinguish an optional keyword's presence,
map it to a value (the SQLite `flag` helper maps it to `true`) before applying
`optional`. An optional `Codec<void>` alone cannot retain presence information.

## Backtracking and effects

Cursors are immutable `{ source, offset }` values. Alternatives always receive
the original cursor. Source nodes are returned from successful branches, so a
failed branch cannot leak source metadata. Effects can be rerun or executed
concurrently without shared parser state. Primitive character scanning stays
synchronous inside an Effect callback.

An uncommitted `ParseError` means the caller may try another branch. `commit`
marks parse errors as final. `prefixed` commits the body only after the prefix
matches; a consumed comma similarly commits to another list item. A missing
closing quote commits once its opening quote has been read. Alternatives retain
the furthest error and merge expectations at equal offsets. Optional/repeated
uncommitted failures are treated as normal absence/list termination.

Recovery checks the error class and commitment flag. Unrelated service failures,
defects and interruption are not converted into grammar mismatches. Repetition
rejects an item that succeeds without advancing, and rejects empty encoded items.

**Backtracking only rolls back parser results, not external effects.** Keep
external mutations out of speculative grammar branches. Debug events from a
successful nested rule can belong to a larger branch that is later rejected.
Prefer observing whole documents unless debugging individual grammar decisions.

## AST and source representation

The semantic AST contains only the values needed to re-encode the supported SQL.
Constraints are an ordered array, rather than being grouped by kind during
parsing. A later virtual-database transformation can group them for analysis.

The source map is a separate nested tree. Offsets are zero-based UTF-16 code units
with an exclusive end; diagnostic line/column values are one-based, also counting
UTF-16 code units. CRLF is treated as one newline. Nodes are emitted only for
named rules, not every punctuation or trivia token. There are no cyclic parent
references. Original source is retained once by `decodeWithSourceMap`.

Canonical output is intentional. Exact source-preserving editing would require
a richer concrete syntax model and an explicit policy for modified subtrees.
An AST generally does not retain comments or formatting. Type declarations are
an exception: their retained spelling carries SQLite semantics (see below).

## SQLite expressions

The SQLite files follow the previous project's separation into lexical helpers,
operators and grammar codecs. Literals, column constraints and expression variants
have individual modules; the public entry points from the initial foundation are
retained as re-exports.

The recursive expression grammar uses precedence climbing rather than a separate
parser for every precedence level. `expression/operators.ts` defines the precedence
and canonical spelling for both directions. A binary operator parses its right
operand at one level above its own precedence, making operators left-associative.
Printing uses the same rule to retain right-nested trees. `NOT` is below comparisons
but above `AND`, while symbolic unary operators bind above concatenation.
Equality, IN, BETWEEN and postfix null tests share a left-associative precedence
level above unary `NOT`; `NOT NULL` normalizes to `NOTNULL`.

Parentheses have source-map nodes but do not add semantic AST variants. The printer
adds grouping where required; it never algebraically reassociates expressions.
Unary printing separates nested signs so negation cannot become a line comment.
No expression is evaluated by the codec.

Numeric values retain unsigned SQL spelling in a string. Converting to a JS number
would lose integers above 2^53 and distinctions such as INTEGER `1` versus REAL
`1.0`. Hexadecimal literals are limited to SQLite's 64-bit range of significant
digits. Blob values are hex byte pairs. Keyword literals retain TRUE/FALSE spellings
instead of converting them to 1/0, because SQLite may resolve those words to columns
and gives them special behavior on the right side of `IS`.

The DEFAULT codec follows the restricted SQLite production: a literal, a signed
numeric literal, or a parenthesized constant expression. It does not accept an
unparenthesized `DEFAULT 1 + 2`. Column references are rejected when decoding or
encoding defaults. The CHECK codec requires parentheses but permits column references.
Parameters, subqueries and additional operator families are not yet
part of the expression grammar.

Tests compare original and encoded SQL against SQLite, including INTEGER/REAL
results, every supported binary precedence pair, unary/binary interactions, default
evaluation and CHECK enforcement. The expanded fixture set includes the earlier
implementation's literal defaults, expression defaults and column checks.

## Table constraints and references

`CreateTable` now has a required `tableConstraints` array alongside `columns`.
This is a small intentional change to constructed ASTs: callers without table
constraints should supply `[]`. Both arrays preserve source order. The table-body
codec requires a first column and rejects columns after table constraints.

Column and table constraint codecs share `namedConstraint`, which adds an optional
`name` field without changing the semantic tag. Table PRIMARY KEY and UNIQUE
codecs share indexed-column syntax (identifier, optional collation, optional order)
and conflict-clause syntax. They do not accept arbitrary expressions as key columns.
CHECK uses the same expression codec at both levels.

Column REFERENCES and table FOREIGN KEY share a `ForeignKeyClause` value: target
table, optional target columns, ordered MATCH/ON options and optional deferrability.
An omitted target column list is distinct from an empty list, which is rejected.
ON options are an array rather than a dictionary, so repeated clauses and source
ordering are not silently discarded. SQLite remains responsible for schema-aware
checks and for its interpretation of MATCH clauses and constraint conflicts.

Tests compare SQLite's column, index and foreign-key metadata before and after
encoding. Behavioral tests cover CHECK/UNIQUE enforcement, composite cascading
updates/deletes, SET DEFAULT and RESTRICT actions, and immediate versus deferred
foreign-key enforcement within transactions.

## Type declarations and remaining column features

The previous type-name rule used a list of recognized names and numeric parameters.
Ordinary SQLite tables also accept custom names. `typeName` remains a string, but
is now validated by a grammar for identifier words and up to two signed numeric
parameters. Encoding validates the complete declaration before emitting it, so a
constructed value cannot append constraints or statements.

Retaining the raw declaration is deliberate: quoted multiword names can produce
a different declared type than their unquoted equivalent, and comments inside a
type declaration can affect affinity. For example, `CUSTOM /* INT */ TYPE` has
integer affinity. Normalizing the words or dropping that comment changes behavior.
Numeric dimensions reject digit separators, which SQLite accepts in general
expressions but rejects in this production.

Column PRIMARY KEY retains optional sort order, conflict action and AUTOINCREMENT.
NOT NULL and UNIQUE share a conflict-clause helper. COLLATE and generated columns
have individual codecs. Generated columns retain their expression and optional
VIRTUAL/STORED mode; omitted mode stays absent in the AST. Encoding uses the full
GENERATED ALWAYS AS prefix.

Unlike the earlier column-definition transformation's last-value selection,
constraints remain ordered, including repeated defaults and collations. Table
options also remain an ordered array rather than the earlier pair of booleans:
SQLite accepts repeated STRICT and WITHOUT ROWID options. Absent new optional
fields are omitted so existing ASTs continue to round-trip unchanged.

The regression suite imports every column-constraint, type-name and table-options
fixture from the previous implementation, plus CREATE TABLE edge fixtures. Even
files named `.skip.sql` run; classification overrides are explicit in the tests.
Native SQLite tests verify generated values, rowid alias behavior, AUTOINCREMENT,
conflict actions, collation, STRICT coercion and WITHOUT ROWID metadata. Schema
checks such as conflicting primary keys or invalid STRICT types remain SQLite's
responsibility rather than becoming syntax errors in the codec.

## Schema-qualified table declarations

`table-reference.ts` composes an identifier with an optional dot and second
identifier, following the old table-reference rule. `CreateTable` keeps `name`
and adds optional `schema`; existing unqualified ASTs retain their shape. Dots
inside quoted identifiers are never split. Each identifier retains a separate
source span, and the dot commits parsing to a following table name.

The built-in `temp` schema is accepted unquoted before a dot, preserving its case.
Other reserved-word identifiers still require quoting. Qualification is specific
to table declarations: REFERENCES targets remain unqualified, as SQLite requires.
Schema existence and TEMP/schema conflicts are left to SQLite validation.

All previous table-reference fixtures run, with explicit corrections for unquoted
reserved words and the old doubled-bracket example (SQLite does not support that
escape). Native tests compare placement in main, temp and attached databases,
including quoted names containing dots and tables with namesakes in other schemas.

## Original implementation sequence

The following list records the plan at the table-reference milestone. For current priorities and dependencies, see the [workspace roadmap](roadmaps/workspace.md).

1. Extend expressions with the remaining SQLite operator families.
2. Add further DDL variants to the schema statement union.
3. Extend the structural schema diff into migration planning and SQL generation.
   Return schema warnings as structured diagnostics; logging can report them.
4. Add application services for configuration, filesystem access and database
   inspection. Keep ordinary AST transformations pure.

Effect Schema can validate incoming ASTs or expose a whole-document transformation
later. It does not replace this grammar's cursor, backtracking, precedence and
trivia responsibilities. Effect's standard logger and tracing mechanisms already
provide the observability boundary; no separate logging service is needed.

References: [Effect transformations](https://effect.website/docs/v4/schema/transformations),
[Effect logging](https://effect.website/docs/v4/observability/logging),
[SQLite identifier quoting](https://www.sqlite.org/lang_keywords.html),
[SQLite comments](https://www.sqlite.org/lang_comment.html),
[SQLite expression precedence](https://www.sqlite.org/lang_expr.html),
[SQLite DEFAULT and CHECK clauses](https://www.sqlite.org/lang_createtable.html).

## Workspace boundaries

The workspace separates reusable libraries in `libs/*`
from executable consumers in `apps/*`. `@uncutsql/codec` has no SQLite dependency;
`@uncutsql/sqlite` imports the codec through its package export. The demo imports
both packages rather than reaching into sibling source trees. All packages retain
Effect 4.1.4 and the existing TypeScript strictness settings.

Tests and compile-only inference checks belong to their library. The root runs
recursive package checks and shares the compact Node test reporter, formatting,
lint and TypeScript configuration. Library builds use tsdown with external
dependencies, source exports for workspace development, and ESM/CommonJS exports
for distribution. No release workflow is enabled while the packages are private.

`@uncutsql/conformance` (`libs/conformance`) is a private, unbuilt test suite shared by
the dialects: grammar and model checks, native migrations through a driver's executor,
and coexistence of several dialects in one process. It depends only on codec, core and
Effect, never names a dialect and imports no driver, `pg`, `embedded-postgres` or
`node:sqlite`. Its edges are test-only: dialects, drivers and the demo list it as a
devDependency and import it from `tests/`; the boundary script rejects any `src/` import
and any runtime or peer dependency on it. Each dialect exposes its schema corpus through
an unpublished `./conformance` export. See
[ADR 0008](adr/0008-shared-components-and-conformance-suite.md).

## Function calls

Ordinary calls are primary expressions with a name and ordered expression arguments.
The opening parenthesis commits parsing; a bare name can still fall back to a
column reference. Calls share the existing expression grammar for arguments,
including nested calls and source spans. Names encode as quoted identifiers.
DEFAULT validation recursively checks arguments for column references and wraps
calls in parentheses. Function lookup, arity and context restrictions remain
SQLite's responsibility. Aggregate modifiers, FILTER and OVER are supported (see the later aggregate and window sections).

## BETWEEN expressions

BETWEEN and NOT BETWEEN retain an operand and two bounds in a dedicated node.
They are never lowered to two comparisons, so SQLite evaluates the operand once.
The lower bound stops at the delimiter AND while allowing nested range expressions;
the upper bound uses the operator's precedence for left associativity. Encoding
preserves grouping in all three positions. DEFAULT validation visits each child.

## IN expression lists

IN and NOT IN retain their operand and ordered values in an InExpression node.
The list reuses the recursive expression grammar and comma-list combinator,
including SQLite's empty-list syntax. Parsing commits after the operator and
requires parentheses for list targets. Table and table-function targets are
handled separately (see IN table targets below); query targets use the shared query codec.
Encoding keeps membership syntax intact so SQLite handles NULL and empty-list
semantics. DEFAULT validation visits the operand and every item, even in cases
SQLite could simplify. Tests cover mixed operator precedence, nested membership,
range bounds, source spans and schema behavior.

## First application tooling

`libs/cli` consumes the public SQLite package through `schema`, a whole-file
entry point returning ordered statements. The existing single-table API retains
its behavior. A shared table body leaves terminator handling to each entry point:
the file parser requires a semicolon between statements and accepts an omitted
final terminator. It parses syntax directly rather than splitting strings on
semicolons, preserving quoted text, comments and file-level source locations.

The CLI owns argument parsing, file/stdin reads, diagnostics and process exit
codes. Effects run only at its executable boundary. Both check and format parse
the complete input before emitting success output. Format encodes all statements
before writing, so a later failure cannot emit a partial schema. Check reports
supported syntax only; neither command opens a database. Files are never modified.
The CLI has no new external dependencies and remains a private source executable.

## Structural schema diff

Core's `diffDatabases` builds indexes of table and column identities from each
shared schema model. Identity uses ASCII case folding and a tuple of effective schema and
name, so quoted dots and non-ASCII names cannot collide accidentally. Implicit
main and TEMP placement follow CREATE TABLE rules. The indexes reject duplicate
identities and contradictory temporary schema qualifiers with SchemaDiffError
diagnostics. They describe declarations rather than executing IF NOT EXISTS.

The reusable diff lives in @uncutsql/core and compares shared DatabaseSchema
models. SQLite converts supported CREATE TABLE ASTs to those models. The CLI
outputs the shared report directly; nested changes describe columns,
shared-column ordering, table constraints and option flags. Removed tables follow source order; additions
and edits follow target order. This order is deterministic reporting, not an
execution plan. Renames are deliberately represented by removal and addition.

Constraint comparison uses structured semantic values supplied by the adapter
rather than SQL encoders or object serialization. It ignores SQL trivia and property insertion order,
while preserving ordered constraints, expression shape and significant literal
spellings. Type declarations compare retained SQL text exactly. Effective table
option flags are compared as sets. Table/column identity spelling, declaration
order and IF NOT EXISTS do not create changes; this is not a general proof of
SQL semantic equivalence. Duplicate constraints and other database semantics remain
outside validation. All SQLite input tables are encoder-validated by the adapter before comparison.

The CLI reuses file parsing and diagnostics for `diff before.sql after.sql` and
prints JSON only after both inputs and the diff succeed. One side may read stdin.
The diff command performs no database access or schema application.

## Initial migration planner

The CLI adapts ASTs into shared models, invokes the core diff and logical
procedure planner, then passes those procedures to SQLite's `lowerMigration` for typed
CreateTable, DropTable and AddColumn operations, plus structured data-loss
warnings for removed tables. It reuses normalized identities. Drops are ordered
child-before-parent using column and table foreign keys in the same schema.
References retained in the desired schema to a removed table and cyclic/self
referential drops fail with diagnostics. CREATE statements may retain forward
references, which SQLite accepts; no data is inserted during creation.

Appended ordinary columns with literal/signed-numeric defaults, NOT NULL
(with a non-NULL default), and COLLATE use ADD COLUMN. Other changes use
RebuildTable operations when a copy mapping is available; unsupported mappings
produce MigrationPlanError. A successful partial plan is never returned.
The planner does not claim that all parsed schemas are semantically valid or that
existing data satisfies new declarations.

`encodeMigration` uses the existing identifier, column and table encoders and
wraps nonempty plans in BEGIN/COMMIT. It qualifies table targets, including main,
to avoid temporary-table shadowing. New CREATE operations discard IF NOT EXISTS
so a stale baseline cannot silently skip a table. The renderer expects to run outside an existing transaction. Simple migrations
leave foreign-key enforcement unchanged; rebuilds use the protocol below. It encodes the complete plan
before CLI stdout receives SQL. Native SQLite tests execute generated scripts
with populated tables and foreign-key enforcement and compare resulting schema
ASTs to the desired schema.

The old lock file stored a virtual database snapshot and lastMigrationId. The
consumer-owned versioned format below records the shared baseline for generation;
applied migration history remains a separate database concern.

## Table rebuilds

The planner allocates replacement names and a temporary validation table without
colliding with any names in either schema input. Rebuild operations retain old
and new definitions. Copy mappings use matching column identities; generated
target columns are omitted. For copies between rowid tables, a declared integer primary key that aliases the rowid supplies an explicit name for it. Otherwise the planner uses an unshadowed hidden alias. Planning fails if the rowid is inaccessible, a target integer primary key would receive two independent values, or no writable mapping exists. New columns evaluate their defaults during insertion. Retained
AUTOINCREMENT tables transfer the prior sqlite_sequence high-water mark before
the original is dropped, including when the original is empty.

The renderer follows SQLite's generalized ALTER TABLE procedure: disable foreign
keys outside the transaction, create the revised table, copy, drop the original,
rename, validate foreign keys and commit, then enable enforcement. Copy uses
INSERT OR ROLLBACK so ON CONFLICT IGNORE/REPLACE cannot silently discard rows.
A temporary CHECK-constrained guard turns nonzero foreign_key_check counts into
rollback failures. Checks run for each affected schema. Runtime preflight checks
reject unknown explicit indexes and triggers on rebuilt tables, undeclared views in
affected schemas (including temp), and triggers on views scheduled for removal.
Before a rebuild or rename, the planner drops declared views in the affected schema
and in temp. It recreates them after table and index operations and resolves each
retained view with a zero-row query before commit. Suspending all declared views
in those schemas covers dependencies through other views.

These remain generated scripts, not an application runner: execution must stop
on the first error, roll back if needed, and restore foreign_keys=ON after failure.
On successful rebuild execution enforcement ends enabled. No generated SQL can
provide try/finally cleanup for arbitrary callers or resolve live schema drift.
Native tests cover constraint failures, foreign-key violations, preservation of
rows and sequences, multiple schemas and refusal to lose unmodeled objects.

## Portable engine and dialect adapters

The dependency direction is now codec -> no dialect dependencies; core -> Effect
only; SQLite -> core + codec. Core exports DatabaseSchema, diffDatabases and
planDatabaseMigration. The model is immutable and serializable, with separate
catalog/schema namespaces, adapter-normalized identity keys, structured data types
and constraints, and namespaced options. Core never calls a parser, encoder,
identifier folder or database service. SQL semantic equivalence and vendor-specific
normalization remain adapter responsibilities; array order is retained.

Core procedures are CreateTable, DropTable and AlterTable. These describe desired
logical changes, not SQL statement order. SQLite selects ADD COLUMN or rebuild,
orders drops, preserves sequences and emits guarded transaction SQL. Those choices
cannot be made generically from an assumption that all dialects behave like SQLite.

DuckDB (`@uncutsql/duckdb`, with `@uncutsql/duckdb-driver`) follows the same boundary: its `dialect` record and `toDatabaseSchema`/`fromDatabaseSchema` map schemas, tables, indexes, views and nested types. Its migrations alter tables in place where DuckDB 2.0.1 allows it and otherwise rebuild them, each file runs in one transaction, and the driver relies on DuckDB's single-writer file lock. Core gains no DuckDB code.

SQLite exposes toDatabaseSchema and fromDatabaseSchema. Conversion retains type
spellings, structured constraint/expression values and effective option flags,
while removing creation guards and AST syntax tags. The materialization boundary
rejects unsupported model features and validates native values through encoding
and reparsing. Lowering accepts shared models and caller-supplied logical
procedures directly, so restored lock snapshots do not require parser AST
provenance. Native diff/planning convenience APIs have been removed. The internal
procedure projection resolves native definitions for physical operations; it
contains no comparison algorithm.

The engine, version and capability contracts are recorded in
[ADR 0007](adr/0007-engine-version-capability-contracts.md). Core adds no capability
profile and no version contract: `supportsDropGuards` remains a flag, and version checks stay in
drivers. Header comments (`-- ` lines) and the transaction envelope are documented conventions
of the migration scripts, not core types.

Cloudflare D1 is a provider target composed from SQLite ([ADR 0016](adr/0016-cloudflare-d1-target.md)).
`@uncutsql/sqlite` exports a flavor-free `sqliteLowering(profile)`; `@uncutsql/d1` (name `"d1"`)
reuses SQLite's grammar, models and conversion, and lowers with a profile that writes no
transaction envelope, uses `main` scratch tables and rebuilds a referenced table together with the
tables that reference it, plus D1's limit and reserved-name diagnostics. `@uncutsql/d1-driver`
runs each migration as one atomic batch through Miniflare (`d1-local://`) or the D1 REST API
(`d1://`), without Wrangler, after replaying it on `node:sqlite`, with a guard on the history tip.
SQLite and its driver never name D1, and core gains no D1 code.

libSQL is an engine target composed from SQLite ([ADR 0017](adr/0017-libsql-target.md)).
`@uncutsql/libsql` (name `"libsql"`) builds SQLite's grammar with a `tableOptions` hook that adds
`RANDOM ROWID` and with refusals of SQLite forms newer than libSQL's 3.45.1 base, and SQLite's
`sqliteModel(profile)` and `sqliteLowering(profile)` with vector column types (binary data),
vector indexes and their diagnostics. `@uncutsql/libsql-driver` runs the `libsql` package through
`sqliteExecutor(profile)` of `@uncutsql/sqlite-driver`, on local database files only. SQLite and
its driver never name libSQL, and core gains no libSQL code.

Tests exercise core without importing SQLite or codecs, including case-sensitive
keys, multiple namespace components, structured types and arbitrary vendor options.
SQLite adapter tests round-trip JSON models and execute migrations planned solely
from those models. These establish reusable boundaries, not support for a second
SQL parser or arbitrary cross-dialect semantic conversion. Standalone indexes belong to tables in the shared model. Views carry a namespace, name, optional column list and dialect-normalized query.

[ADR 0002](adr/0002-multi-dialect-grammar-composition.md) records how a second
or derived dialect composes grammar rules: typed factories with explicit
parameters, one assembly per dialect, and a go/no-go gate for the DIA-02 proof
of concept.

[ADR 0013](adr/0013-duckdb-schema-subset.md) bounds the DuckDB schema subset (`@uncutsql/duckdb`).
It reuses no PostgreSQL code and reads its own lexical layer. Its parser and model map the same
schema model, and its lowering and driver are follow-up ADRs.

`@uncutsql/postgresql` is the PostgreSQL dialect. It parses, formats and models a bounded
PostgreSQL 18 schema subset: schemas, CREATE TABLE with built-in types, column and table
constraints, identity and generated columns, CREATE INDEX and views. Its `dialect` record lowers
core migration procedures into PostgreSQL DDL: whole objects with explicit derived constraint
names and deferred foreign keys, granular ALTER statements with explicit diagnostics for
unsupported changes, and dependency-ordered phases for constraints, indexes and views inside one
transaction. Drop guards are encoded as SQL. The dialect exports the public-only empty baseline
used by the first `generate`, and it imports no driver. Its native tests run against PostgreSQL
18.7. Core gained only the general namespace object (model, JSON decoding, validation, diff
changes and procedures) and has no PostgreSQL-specific code. Execution lives in
`@uncutsql/postgresql-driver` (see Migration execution). The package layout, the exact subset
and the implementation slices are recorded in [ADR 0003](adr/0003-postgresql-schema-subset.md);
the migration lowering, the driver and the CLI connection are recorded in
[ADR 0004](adr/0004-postgresql-migrations-and-driver.md).

Editor support is dialect-neutral too. Core defines the language-service contract (diagnostics,
Outline symbols, declaration and reference keys) and compares keys exactly; each dialect exports
a `languageService` that parses its own SQL and folds names into those keys. The VS Code
extension loads the service from the project's configured `dialect`, with the bundled SQLite
service as the default when no dialect is configured. The contract, the loading rules and the
PostgreSQL service are recorded in
[ADR 0006](adr/0006-language-service-dialect-selection.md); the optional rename additions in
[ADR 0018](adr/0018-language-service-rename.md).

The MySQL 8.4 subset (`libs/mysql`) follows [ADR 0009](adr/0009-mysql-schema-subset.md): its own
lexer, databases as namespaces of the shared model, and charsets and collations in the existing
model fields. Its `dialect` record follows [ADR 0010](adr/0010-mysql-migrations-and-driver.md): it
lowers procedures with explicit derived constraint and supporting-index names, one `ALTER TABLE`
per table, `CHECK`-based drop guards, and no transaction envelope. Semantic resolution into the
unchanged vocabulary is recorded in [ADR 0011](adr/0011-mysql-semantic-resolution.md). Execution
with per-statement progress and resumption is in `@uncutsql/mysql-driver` (see Migration
execution). `libs/mysql` imports no driver. The dialect also has the language service, data flows, type-change
and fit guards, statement editing for rebase, schema dependencies, managed databases and external
tables ([ADR 0065](adr/0065-mysql-foundations.md)).

`@uncutsql/mariadb` and `@uncutsql/mariadb-driver` are the MariaDB target. They compose
`@uncutsql/mysql` and `@uncutsql/mysql-driver` through typed, flavor-free hooks, with no shared
family package ([ADR 0012](adr/0012-mariadb-target.md), Decision 4). Its `dialect` record lowers
core migrations into MariaDB DDL, and its driver runs them through the MySQL-family driver
profile. Native tests run against MariaDB 12.3.4. Semantic resolution, codegen and a language
service are follow-up work.

## Consumer-owned wiring

Core defines the Dialect capability interface with independent AST and physical
plan types and Effect error/service parameters. SQLite exports a conforming
`dialect` object and its individual conversion/lowering/rendering functions.
It does not import or export diffDatabases or planDatabaseMigration, and there
are no diffSchemas/planMigration/planMigrationFromDatabase facade functions.

The CLI composition root loads a configured adapter through libs/cli/src/plugins.ts. Its generic
workflow explicitly calls the chosen adapter for model conversion, core for diff
and logical planning, and the adapter for lowering/rendering. File I/O, source
excerpts, adapter selection and process output remain CLI concerns. Conversion
validation can use core's model validator without taking over comparison.

The CLI diff command now outputs the shared core report instead of a SQLite AST
projection. Tests replace the SQLite adapter with a fixture whose AST, plan and
case rules differ and exercise the same workflow. Compile-only tests guard the
absence of the removed dialect orchestration exports. This establishes the
swap boundary without adding runtime plugin discovery or another SQL parser.

## Lock-backed migration generation

The CLI owns versioned lock metadata and persistence in lock.ts/generate.ts. Core
only adds decodeDatabaseSchema for validating external shared models: recognized
shape fields, serializable semantic values, finite numbers and cycle rejection.
Dialect selection, files and IDs never enter core or SQLite. Core owns only the
migration pair checksum (`hashMigrationPair`): the CLI writes it, and `migrationRun`
checks it before a driver executes a run.

`generate desired.sql [directory]` converts the target through the chosen adapter,
acquires an exclusive writer file, reads and validates the lock, compares shared
models with core, then runs the same consumer-owned lowering/rendering workflow.
A missing lock is an empty baseline only if no numbered migrations exist. The
lock records formatVersion=3, dialect, lastMigrationId, lastMigrationSha256 and
database. History pairs must be contiguous and canonical from 000001.up.sql and
000001.down.sql; the pair checksum of the most recent pair must match the saved
checksum. No-op comparison leaves
the saved baseline and IDs untouched. Empty SQL for a nonempty diff is rejected.

The publisher writes and syncs exclusive staging files, hard-links each staged SQL
file to its final name without replacement, syncs the directory, then renames the staged
lock over the old lock. That rename commits the baseline only after complete SQL
is published. Pre-commit failures remove only owned staging/final SQL files;
existing files are never overwritten. Post-commit cleanup failures report the
committed state. The critical publication effect is uninterruptible so its cleanup
finishes before the writer file is released during cooperative cancellation.
A process kill can leave markers/artifacts, which are detected on the next run
and require explicit reconciliation; no automatic stale-lock deletion is attempted.

The workflow requires output-filesystem hard-link, rename and directory-sync
support. It is a two-file protocol with a clear commit point and interrupted-state
detection, not a claim of an atomic filesystem transaction across both paths.
Tests cover repeat/no-op generation, native SQLite execution of emitted history,
non-SQLite adapters, concurrent writers, malformed metadata/models, missing or
edited output, publication collisions and lock-replacement failure cleanup.
No database application state is recorded or inferred from the generated lock;
application history is stored separately as described below.

## Migration execution

Core defines the migration source, checkpoint, result and executor contracts.
The CLI dynamically loads the selected driver, reads the database checkpoint, verifies the
pending files against it and the lock tip under the generation directory lock,
and supplies a core-based schema verifier. The file lock is released after loading;
the SQLite database's writer transaction serializes actual execution. Generation
metadata is never changed by application.

The separate @uncutsql/postgresql-driver package executes PostgreSQL migrations
transactionally, because PostgreSQL DDL is transactional. Each migration file runs in its own
READ COMMITTED transaction on one `pg` connection, after `SET LOCAL` session settings and a
transaction-scoped advisory lock that serializes concurrent appliers. Under that lock the driver
creates or validates `public."__uncutsql_migrations"`, rechecks the checkpoint, verifies the live
model and the catalog fingerprint against the last applied state, executes the body statements
one at a time (the `BEGIN`/`COMMIT` envelope is never executed), verifies the desired model after
the last file, and inserts the history row before `COMMIT`. A failing statement rolls back its
whole migration; earlier files stay committed. Down runs the same way. `adopt`, `compact` and
`extract` are not available.

The separate @uncutsql/mysql-driver package executes MySQL migrations without a migration
transaction, because MySQL commits implicitly around each DDL statement. Under a `GET_LOCK` named
lock, it runs the body statements one at a time and records each completed statement in
`__uncutsql_progress`; the history row is inserted only after the last statement and the desired
model's verification. Consecutive `INSERT`, `UPDATE` and `DELETE` statements run as one transaction
together with their progress update, so a failed group rolls back and is rerun whole. The driver
also has `extract`, `adopt` and `compact`, the last two replaying migrations in a temporary or
supplied database ([ADR 0065](adr/0065-mysql-foundations.md) Decisions 4, 11 and 12); MariaDB's
driver has none of these. A failed or interrupted file therefore stays partly applied, and the error
names the statement and what is committed. The next run in the same direction resumes at the
recorded statement when the live catalog equals the expected partial state, and refuses changed
files, unrelated drift and the opposite direction. A failed drop guard removes the earlier guards
and records nothing. The CLI sees only the core executor contract, as for the other drivers; the
strategy is recorded in [ADR 0010](adr/0010-mysql-migrations-and-driver.md).

The separate @uncutsql/duckdb-driver package executes DuckDB migrations against a database file,
one transaction per migration file. DuckDB alters a table in place only for the changes 2.0.1
allows; the dialect lowers any other change to a rebuild of the table and of the tables that
reference it, copied through `temp` tables and recreated under their final names inside the same
transaction, so a failing statement rolls the whole file back. DuckDB's single-writer file lock
keeps other processes out while a run holds the file: the driver retries opening it for 5
seconds, then fails with a message naming the lock, and serializes runs on the same path within
its process. The CLI loads it like any other driver, with no DuckDB dependency; the design is
recorded in [ADR 0014](adr/0014-duckdb-migrations-and-driver.md).

The separate @uncutsql/sqlite-driver package implements execution with Node's
DatabaseSync. The regular syntax/model entry point does not import node:sqlite.
This first executor supports persistent main databases only and reserves
__uncutsql_migrations. It reads the latest history row by primary key for apply and the latest two for rollback,
validates their schema snapshots and rechecks the checkpoint inside the write transaction.
The database-free `verify` command checks every numbered file from the root to the lock tip. Apply
rejects untracked nonempty databases and unsupported live objects.

Each iteration starts BEGIN IMMEDIATE, inspects the live schema and lets the
consumer compare it against the last applied snapshot. It chooses the next ID
from the history read under that writer lock, preventing double application across
independent processes. With foreign keys disabled outside the transaction, it
executes one script body, checks foreign keys and inspects the updated schema.
For the last file, the consumer verifies the desired generation-lock model. It
then inserts the ID/checksum/dialect/version/snapshot/timestamp row and commits
DDL and history together. Earlier files remain committed if a later file fails.
Cleanup rolls back any open transaction, restores foreign_keys=ON and closes the
connection. There is no separate commit gap between DDL and its history record.

Script boundaries come from SQLite preparation and StatementSync.sourceSQL,
not semicolon splitting. An authorizer recognizes transaction control and limits
pre/post-envelope statements to the emitted foreign-key settings. BEGIN and COMMIT
are not executed by the script; the driver owns them. The entire tail is parsed
before committing. Scripts cannot access history metadata, attach databases,
change other PRAGMAs or start nested/savepoint transactions. This protocol targets
trusted generated migrations, not an arbitrary SQL shell or security sandbox.

Tests cover CLI generation/application/resume, typed execution failures, data-copy
rollback, checksum edits, live drift, final-model verification, unexpected SQL
after COMMIT, trigger-body/literal semicolons, non-SQLite executor substitution and
independent executor processes applying the same files without duplicate history.
The model/verifier boundary remains consumer-owned; no diff engine moves into the
runtime adapter. Down execution selects the latest applied file under the same writer
lock, verifies the result against the prior history snapshot (empty for ID 1),
and deletes its history row before commit. The explicit adopt command replays a verified prefix
in a scratch database, compares the live schema under a writer lock, and records
the replayed snapshots and logical checkpoints in one transaction. Extract reads
a consistent snapshot and groups schema declarations by owning table or view.

## Plugin loading and package independence

`libs/cli` is a distributable executable/library package. It depends on core,
codec, Effect and ESM module resolution, with no concrete dialect or driver
in either runtime or development dependencies. Its generic workflow tests use
fixture adapters. SQLite and PostgreSQL integration tests live in the demo consumer.
`libs/cli/src/official-plugins.json` offers `@uncutsql/postgresql` with
`@uncutsql/postgresql-driver` at init time as plugin selections, not as CLI dependencies.
The PostgreSQL driver is loaded only at apply, rollback and drift checks, and its end-to-end
CLI test runs against native PostgreSQL 18.7. The dialect and driver boundary is recorded in
[ADR 0004](adr/0004-postgresql-migrations-and-driver.md).

Config discovery carries forward the previous package.json/config-file precedence.
The loader resolves a package, file path or file URL relative to the selecting
project/config file, validates the exported capability, and reports load errors
through Effect. Explicit flags override discovered selections. The AST and physical
plan types are erased only at this plugin boundary; a single adapter produces and
consumes its own values. Exported plugins must provide their Effect requirements.

The entire native executor moved from the dialect into `libs/sqlite-driver`.
The dependency direction is driver → dialect → codec/core. Parsing and generation
never load a driver. Application loads the driver only, then verifies its dialect
identifier against the stored lock before executing migrations. Existing transaction,
locking, history and drift checks remain unchanged.

## Expression collation

`CollateExpression` retains an operand and collation identifier. A dedicated
postfix codec follows the earlier collate-expression rule; the complete expression
parser supplies its operand and precedence. COLLATE binds below symbolic unary
operators and above concatenation, per [SQLite's expression rules](https://www.sqlite.org/lang_expr.html).
The encoder groups lower-precedence operands and retains repeated clauses rather
than discarding one. It quotes collation names without changing their spelling.

Parenthesized defaults walk through the new operand when checking for column
references. An expression default such as `DEFAULT ('A' COLLATE NOCASE)` remains
distinct from `DEFAULT 'A' COLLATE NOCASE`, which has a separate column constraint.
Tests compare SQLite results, check source spans and run a rebuild migration with
collated CHECK/generated expressions. Custom collation registration remains an
execution concern; the dialect imports no database driver.

## JSON extraction operators

`->` and `->>` use the existing BinaryExpression variant, with the same precedence
as concatenation and left associativity. The shared scanner recognizes the longest
operator first; it never splits an arrow into subtraction and comparison. Right-nested
extraction and concatenation keep their required parentheses when printed.

The dialect retains both spellings because `->` returns JSON text while `->>`
returns SQL values. It does not evaluate JSON, validate paths or normalize extraction
into function calls. SQLite's JSON subtype behavior and path-error timing are left
unchanged. The regression suite imports the previous arrow edge fixture and checks
native values/types, chained paths, negative indexes, JSONB input, JSON function
composition and rebuild migrations containing extraction expressions.

Reference: [SQLite JSON extraction](https://www.sqlite.org/json1.html#the_and_operators).

## CAST expressions

`CastExpression` is a primary expression with an operand and retained `typeName`.
Its separate codec follows the previous implementation's CAST/parentheses/AS/type
production and reuses the bidirectional type-declaration codec. This preserves
quoted words, numeric dimensions and significant internal comments in custom types.
The parser commits after CAST; a quoted function named "CAST" remains a function.

DEFAULT traversal checks the operand for column references and always groups a
CAST default when printing. Native tests cover conversion values and types,
large integers, nested expressions, malformed syntax, source spans, constructed
type validation and rebuild migrations with CAST-based CHECK/generated columns.
Conversion and type-affinity behavior remain SQLite's responsibility.

## CASE expressions

`CaseExpression` retains an optional base, an ordered nonempty array of branches
(condition/result pairs), and an optional else expression. Its dedicated codec
follows the earlier CASE rule and commits after CASE, WHEN, THEN and ELSE prefixes.
Omitted ELSE remains distinct from an explicit NULL. CASE is a primary expression;
nesting is handled by the existing recursive expression grammar.

The encoder retains CASE itself instead of expanding comparisons, preserving
SQLite's short-circuit behavior and single evaluation of a simple CASE base.
DEFAULT validation visits the base, every branch condition/result and ELSE,
including unreachable branches, so a column reference cannot be hidden in a
constant default. Tests import the earlier valid/invalid CASE fixtures, check
native evaluation with instrumented functions, and execute a rebuild migration
with CASE-based CHECK and generated expressions.

## Pattern matching

`PatternExpression` keeps the exact LIKE/GLOB/REGEXP/MATCH operator (including NOT),
left/right operands and optional ESCAPE. Pattern operators share equality's
left-associative precedence. The ESCAPE operand binds above relational comparisons
and below bitwise operators. Printing keeps grouping around nested right operands.
SQLite's grammar admits ESCAPE for the entire pattern-operator family; function
arity and extension availability remain execution concerns. Native tests register
REGEXP/MATCH implementations and a three-argument GLOB to check argument ordering.
Default validation visits both operands and ESCAPE. Model/rebuild tests cover
pattern-based CHECK and generated expressions.

## Bind parameters

`BindParameter` retains its complete SQL token in `value`. The codec accepts
anonymous/numbered question marks and colon/at/dollar names, including SQLite's
namespace and parenthesized-suffix extensions. It does not assign parameter
numbers, strip sigils or convert indices to JavaScript numbers. These changes
could alter binding identity. Encoding validates the complete retained token.
The previous parser's simple name/index split served as the starting reference;
SQLite's tokenizer supplies the extended-name boundaries.

Native binding tests cover repeated indices, distinct names with the same suffix,
anonymous ordering and nested expressions. DEFAULT validation rejects parameters
through every expression variant. SQLite remains responsible for parameter limits
and statement-context restrictions (including CHECK and generated columns).

## Row values

Parenthesized decoding distinguishes one expression (grouping) from two or more
expressions (`RowValueExpression`). The separate row-value encoder requires at
least two elements. The previous implementation's parenthesized-expression rule
only retained one expression; the new rule adds comma-separated rows without
changing the semantic representation of scalar grouping.

Rows compose with the existing comparison, IN and BETWEEN codecs. Native tests
cover lexicographic ordering, NULL/IS behavior and collation. Default validation
recurses through all row elements, so scalar comparisons of constant rows work
without allowing hidden column references or parameters. SQLite validates row
cardinality and whether a context accepts a row rather than a scalar.

## RAISE expressions

The dedicated RAISE codec preserves the action and requires a message expression
for ROLLBACK/ABORT/FAIL while forbidding one for IGNORE. It follows the previous
rule and imports its valid/invalid/edge fixtures. Double-quoted messages remain
identifier expressions; this codec does not reinterpret them as string literals.
DEFAULT validation rejects RAISE. Native trigger tests embed the encoded expression
in hand-written trigger DDL to verify actions and dynamic messages; CREATE TRIGGER
itself remains outside the input statement grammar.

## Aggregate-call syntax

FunctionCall keeps its original arguments array and adds optional star, modifier,
orderBy and filter fields. Absent fields are omitted to retain existing AST shapes.
Star arguments exclude value arguments, modifiers and argument ordering. Function
arity and aggregate-versus-scalar capabilities are validated by SQLite.

A shared ordering-term codec retains optional direction and NULLS FIRST/LAST;
collation remains part of its expression. This corrects the previous rule's
normalization that discarded explicitly selected null ordering. Tests import the
old ordering/filter fixtures and compare aggregate results against SQLite.
Default validation traverses ordering and filter expressions as well as arguments.

## Window expressions

Function calls can carry an OVER clause, with either a named reference or an
inline window definition. Separate codecs handle window names, definitions and
frame bounds; ordering terms are shared with aggregate argument ordering.
ROWS, RANGE and GROUPS support single bounds, BETWEEN bounds and EXCLUDE.
The codec rejects UNBOUNDED FOLLOWING as a start and UNBOUNDED PRECEDING as an
end. Offset values, relative boundary ordering, function capabilities and window
inheritance are validated by SQLite. Window expressions are rejected in DEFAULT.

Window names retain the original identifier token, including quote delimiters:
native SQLite treats `w` and `"w"` as different window names. Normal identifier
quoting would silently change name resolution. Regression tests cover quoted
names, the previous frame/OVER fixtures and native SQLite query results.
Query-level WINDOW declarations are supported by the SELECT core codec.

## IN table targets

IN/NOT IN now distinguishes a value list from a table or table-valued function.
`InTableExpression` carries a qualified table reference and an optional argument
list: absence means a table, while an empty list means a zero-argument function.
Both forms share the existing IN precedence and source-node handling. DEFAULT
rejects these expressions because they read a database object, including when
nested inside another expression. Native tests cover NULL behavior, row-valued
membership, TEMP qualification and pragma table functions. This follows the
previous implementation's separate Table/TableFunction targets; query targets now use the shared query grammar.

## Query grammar foundation

`sqlQuery` is a separate query-document API. Its first core is `ValuesQuery`,
which holds nonempty rows of expressions. The VALUES codec takes an expression
codec rather than importing the recursive expression entry point, so the query
and expression grammars can later compose for subqueries. Query types live in a
separate module from schema statements; data queries do not enter schema lowering.
Native tests compare rows, mixed expression values and parameter bindings, with
an unchanged VALUES fixture from the previous select-core tests.

## SELECT cores

The query entry point accepts SELECT and VALUES. SELECT is split into result
column, alias, table-source and core codecs. It preserves explicit ALL/DISTINCT,
qualifiers, wildcard columns, expression aliases, filtering, grouping, HAVING,
window declarations and ordering. Aliases serialize with AS, avoiding accidental
clause ambiguity. A qualified-wildcard probe backtracks before ordinary expression
parsing so `table.column` and `table.*` remain distinct.

FROM currently supports tables and table functions, including comma-separated
sources. Unsupported trailing clauses fail. Window declarations use the same quote-preserving name
codec as references. All previous select-core fixtures are retained, and native
SQLite tests cover aggregation, aliases, qualified wildcards and window inheritance.

## LIMIT and OFFSET

A dedicated codec retains both `LIMIT count OFFSET offset` and `LIMIT offset, count`.
The AST exposes the semantic count and offset in either case, with distinct
CountLimit and CommaLimit tags. Keeping comma syntax preserves the left-to-right
numbering of anonymous parameters; merely swapping expressions during encoding
would change bindings. This also fixes the earlier implementation's treatment of
the first comma-form expression as the count. SQLite validates integer conversion
and runtime expression restrictions. Tests compare native results, including
zero/negative counts, negative offsets and anonymous parameters in both forms.

## Compound queries

Query cores are separate from query-level ORDER BY/LIMIT. CompoundQuery stores
an initial core and an ordered list of operator/core pairs, preserving SQLite's
left-to-right grouping across UNION, UNION ALL, INTERSECT and EXCEPT. SELECT and
VALUES can participate as cores. A final VALUES core disallows ORDER BY/LIMIT;
parsing and encoding enforce this. Encoding also rejects misplaced core-level
tails instead of silently dropping them. Existing standalone SELECT ASTs keep
their shape. All previous select-statement fixtures are reused, including WITH cases.

## Query expressions

Parenthesized SELECT/VALUES queries produce SubqueryExpression nodes; EXISTS has
its own node and NOT EXISTS uses ordinary unary NOT precedence. IN distinguishes
query targets from expression lists, including the meaningful difference between
`IN (SELECT 1)` and `IN ((SELECT 1))`. Expression and query factories compose
recursively without parsing SQL fragments as strings. Native tests exercise
correlation, empty-result NULL behavior, row subqueries, compounds and anonymous
binding order. DEFAULT rejects all query expressions recursively. CHECK and
generated-column codecs accept the syntax, with SQLite enforcing their context
restrictions; tests confirm native rejection before and after serialization.

## Derived tables

FROM sources now include SubquerySource alongside existing table/function sources.
A derived table holds a Query and an optional alias. Query construction is deferred
inside the source codec to avoid eager recursive grammar expansion. Native tests
cover nested derived tables, VALUES, compounds, inner and outer ordering/limits,
qualified wildcards and parameter order. The previous subquery-source fixtures
are retained unchanged. Parenthesized source groups are supported by the FROM codec.

## Table index hints

Named tables accept INDEXED BY and NOT INDEXED after their optional alias.
A separate codec preserves the hint, and source validation rejects hints on
table functions and derived tables in both directions. Native regression tests
compare query results and EXPLAIN QUERY PLAN output before and after encoding.

## Joins and grouped sources

FROM has a shared codec for comma-separated sources and explicit joins. Simple
comma lists retain their array representation; other join chains use JoinedSource
with a left source and ordered operator/right-source/constraint entries. The chain
is flat, preserving SQLite's left-to-right grouping even when comma and keyword
joins are mixed. GroupedSource preserves explicit parentheses and aliases.

CommaJoin remains distinct from KeywordJoin with CROSS: CROSS JOIN constrains
SQLite's planner, so rewriting a comma as CROSS JOIN would change behavior.
Keyword modifiers preserve their spelling order, including SQLite's compatible
nonstandard combinations such as LEFT RIGHT JOIN. Validation limits modifiers to
three, rejects incompatible inner/outer combinations, and forbids ON/USING with
NATURAL. ON remains valid on comma and CROSS joins, as SQLite permits.

Native tests compare both rows and EXPLAIN QUERY PLAN, including outer joins,
source grouping, derived tables and correlated ON expressions. All previous
join-operator, join-constraint, join-clause and table-or-subquery fixtures are used.

## Common table expressions

Query is a query body with an optional WithClause. CTE definitions are ordered,
with optional result-column names and an optional materialization hint. The WITH
codec takes a deferred query codec, permitting nested and recursive syntax without
eager grammar expansion. WITH belongs to the complete compound query, not to an
individual core. Both explicit RECURSIVE and SQLite's recursive queries without
the keyword are preserved as written; SQLite validates recursive dependencies.

Unlike the previous implementation, WITH accepts multiple comma-separated CTEs,
and an absent materialization hint stays absent rather than defaulting to
MATERIALIZED. Native tests compare results and query plans for both hints,
recursion, nesting, VALUES bodies and anonymous parameters. All previous WITH
fixtures are now exercised.

## CREATE TABLE AS and inferred result names

The shared CREATE TABLE header feeds either an explicit column definition or an
AS query. `createTableStatement` and `schema` accept both CreateTable and
CreateTableAs. The existing `createTable` API retains its explicit-column type for
migration rendering. CREATE TABLE with both a column definition and AS is rejected,
correcting an over-permissive path in the previous implementation.

Schema comparison returns NotModelledYet for CREATE TABLE AS rather than
guessing result columns or executing data queries. Reverse conversion from
core models therefore still produces only explicit CreateTable declarations.
The dialect remains independent of any driver.

Formatting query expressions can change their implicit result names, which would
change CTAS schemas and references from outer queries. Result-column parsing
normalizes computed names to explicit aliases based on their original expression
spans. Column references retain native name resolution. SQLite looks through
COLLATE around direct column references when naming columns in FROM subqueries,
CTEs and CREATE TABLE AS queries. Direct CREATE TABLE AS results also look
through likelihood calls around column references. FROM subqueries and CTEs
without declared column lists use the original expression text for those calls.
Tests compare native data, column names and type affinities, and cover nested
contexts, source comments, duplicate names and the previous CTAS fixture.

## Migration decisions before planning

Structural comparison does not decide whether a removal and addition represent
a rename. Core prepares structured questions and validates a versioned decision
document against both normalized schema snapshots. Every removed table/column
needs a reviewed drop, guarded drop or rename resolution. Added-column keys are offered
without ranking; a target can be mapped only once. The resolver recomputes the
diff and converts resolved pairs into ColumnRenamed changes, retaining type and
constraint differences. The low-level logical planner then consumes resolved
intent; direct callers remain responsible for using this decision boundary.

The CLI supports decision files and interactive review during generation. After
a table rename, it recomputes the column questions against the chosen target. It owns filesystem I/O,
prepares generation questions under the existing directory lock, and rechecks the
baseline when generating. A single JSON comment stores sanitized decisions and
snapshots inside the SQL, preserving the existing atomic publication protocol
and checksum protection. Apply never re-infers intent.

SQLite validates rename mappings against native definitions and supplies them to
the rebuild copy operation. Renames do not trigger removed-column data-loss
warnings; explicit drops do. Generated columns still recompute, rowid and sequence
handling remain in place, and incompatible data aborts the transaction. Custom
transformations and native ALTER COLUMN RENAME optimization remain future work.
