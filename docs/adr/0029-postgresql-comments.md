# ADR 0029 — PostgreSQL comments in syntax, model, migrations, introspection, semantic contract and slices

**Accepted (PGA-09-1, 2026-12-02).** This ADR decides how PGA-09 adds `COMMENT ON` to PostgreSQL schema files: the accepted targets and their rejections, a general comment field in the core model, migrations that change a comment in one statement and restore comments after drop-and-recreate paths, introspection and drift, table and column comments in the semantic contract, documentation comments in generated Kysely and Effect SQL code, the demo and the implementation slices. Statements marked P*n* come from the native probes on PostgreSQL 18.7 recorded in [Native probes](#native-probes). Others are hypotheses that the slice implementing them confirms natively.

## Context

- **Scope today.** [ADR 0003](0003-postgresql-schema-subset.md) rejects every `COMMENT ON` statement (`docs/adr/0003-postgresql-schema-subset.md:164`). Source comments (`--`, `/* … */`) are trivia and are not preserved (`0003…:61`). [ADR 0027](0027-postgresql-triggers.md) defers `COMMENT ON TRIGGER` to PGA-09 (`0027…:81`) and leaves open whether a recreated trigger keeps its comment (`0027…:190`). [ADR 0023](0023-postgresql-functions.md)'s `FunctionRecreated` warns that comments set outside UncutSQL are lost (`0023…:283`).
- **Core.**
  - No core object has a comment. Tables and namespaces have required namespaced `options`, views and indexes optional ones. Sequences, functions and triggers have an opaque `definition`. Columns, enums and extensions have neither (`libs/core/src/model.ts:22-161`).
  - A constraint is `{ kind, properties }`. Its name is a dialect property, and PostgreSQL also stores `Default` and `NotNull` as constraints (`libs/postgresql/src/model/constraints.ts:50-70`). Unnamed constraints get PostgreSQL 18's derived names when lowered (`libs/postgresql/src/migration/names.ts:7-12`).
  - A view's `columns` is a list of names (`model.ts:53-63`), so nothing can be attached to a view column today.
- **Other dialects.** MySQL and MariaDB reject `COMMENT` on columns, tables and indexes as out of scope (`libs/mysql/src/codecs/create-table/column-attributes.ts:92`, `table-options.ts:99`, `table-elements.ts:137`; [ADR 0009](0009-mysql-schema-subset.md)). DuckDB rejects `COMMENT ON` ([ADR 0013](0013-duckdb-schema-subset.md), `0013…:275`). SQLite, D1 and libSQL have no comments.
- **Strings.** The PostgreSQL string codec accepts `'…'` and `E'…'` and writes a standard string. It rejects adjacent strings ("adjacent string literals are not supported") and `U&'…'` by name. Dollar quotes are accepted only in function bodies (`libs/postgresql/src/codecs/lexical.ts:16-29`, `:79-94`; `libs/postgresql/src/lexer/strings.ts:14`, `:46-52`).
- **Semantic contract and code generation.** `SemanticRelation` and `SemanticColumn` carry no documentation (`libs/core/src/semantic.ts:95-158`). The application contract (`@uncutsql/typescript`, version 2) has none either (`libs/typescript/src/schema.ts:76-92`). Kysely prints one interface per table and one property signature per column (`libs/generator-kysely/src/database-module.ts:71-98`). Effect SQL prints one `Model.Class` per table with one property assignment per column (`libs/generator-effect/src/effect-module.ts:322-345`).
- **Language service.** Tables, columns, types, functions, triggers and extensions have declarations. Indexes, constraints, sequences and schema names have none (`libs/postgresql/src/language-service.ts:334-570`). `SchemaNameContext` has no context for comments (`libs/core/src/language-service.ts:53-63`).
- **Driver.** Introspection reads no `pg_description` row. The script protocol accepts no `COMMENT` statement (`libs/postgresql/DEVELOPMENT.md`, "Migration script format").
- **Corpus** (`rg` over `apps/postgresql-corpus/corpus`; [report](../postgresql-corpus-report.md)). `COMMENT ON` blocks all 5 `pg_dump` entries with 64 occurrences, and no `ddl` entry ([ADR 0019](0019-postgresql-adoption-priorities.md), rank 8). Every occurrence is on one line, ends with `';` and uses a standard string with doubled quotes (`'(or ''handle'')'`). By object kind:

  | Kind        | Occurrences | Entries                                                                            | Forms                                                                                                                                                                                                                                                                |
  | ----------- | ----------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `FUNCTION`  | 24          | `graphile-starter` 20, `supabase-postgres` 4                                       | `app_private.login(username public.citext, password text)`, with argument names and qualified extension types, as `pg_get_function_identity_arguments` writes them (P1); `app_public."current_user"()` quoted; `extensions.grant_pg_cron_access()` without arguments |
  | `EXTENSION` | 16          | `danbooru` 5, `supabase-postgres` 4, `feedbin` 3, `graphile-starter` 3, `pagila` 1 | `COMMENT ON EXTENSION "uuid-ossp" IS 'generate universally unique identifiers (UUIDs)'`: the extension's own comment. `feedbin`'s `pg_stat_statements` text is an older release's, which differs from 18.7's (P5)                                                    |
  | `COLUMN`    | 13          | `graphile-starter`                                                                 | `app_public.users.username`, qualified table columns                                                                                                                                                                                                                 |
  | `TABLE`     | 11          | `graphile-starter` 6, `supabase-postgres` 5                                        | `app_public.users`, `auth.audit_log_entries`, qualified                                                                                                                                                                                                              |
  | Other kinds | 0           | —                                                                                  | No `SCHEMA`, `VIEW`, `MATERIALIZED VIEW`, `SEQUENCE`, `TYPE`, `INDEX`, `CONSTRAINT`, `TRIGGER` or shared object, no `IS NULL`, no `E'…'` or dollar quote, no multi-line text                                                                                         |

  Every entry has other blockers ([report](../postgresql-corpus-report.md), pg_dump section: `model: UndeclaredTable` in 3 entries, `CREATE POLICY`, partitions, `inet`, …), so accepting `COMMENT ON` alone accepts no further entry.

## Decision 1 — Syntax

**Accepted subset.**

```
COMMENT ON target IS string

target:  SCHEMA name
       | TABLE [schema.]name
       | VIEW [schema.]name
       | MATERIALIZED VIEW [schema.]name
       | COLUMN [schema.]relation.column
       | SEQUENCE [schema.]name
       | INDEX [schema.]name
       | CONSTRAINT name ON [schema.]table
       | TRIGGER name ON [schema.]relation
       | TYPE [schema.]name
       | FUNCTION [schema.]name ( [ [ argmode ] [ argname ] argtype [, …] ] )
       | EXTENSION name

string:  '…' | E'…' | $$…$$ | $tag$…$tag$
```

- **Names** are identifiers like everywhere else: unquoted names fold, quoted names keep their case and may be reserved words (`"current_user"`), and an unqualified name means `public`. `COLUMN` takes `relation.column` or `schema.relation.column`.
- **Kinds must match.** `TABLE` names a table, `VIEW` a view and `MATERIALIZED VIEW` a materialized view. PostgreSQL refuses the other pairings (P1: `COMMENT ON TABLE app.v` "is not a table"). `COLUMN` accepts a column of a table, a view or a materialized view (P1).
- **Function signatures** follow `pg_get_function_identity_arguments`, which pg_dump writes (P1: `x integer, y text`): an optional `IN`, `INOUT` or `VARIADIC` mode, an optional argument name, and a type, quoted, qualified or array as in `CREATE FUNCTION`. Names and modes do not take part in resolution: the types resolve against the declared overloads with ADR 0023's signature normalization. The empty list `()` is accepted.
- **Constraints and indexes** resolve by name on their table: the written name, or, for an unnamed constraint or index, the derived name of `migration/names.ts` that lowering writes (P1: `t_pkey`, `t_a_check`, `u_t_id_fkey`, `u_t_id_key` are commentable). `TRIGGER name ON relation` resolves like `DROP TRIGGER` targets in ADR 0027.
- **Strings.**
  - Accepted: `'…'` and `E'…'` through the existing string codec, and dollar quotes (`$$…$$`, `$tag$…$tag$`) through the function-body lexer, decoded to their text. Multi-line text is accepted in every form (P1: `E'line1\nline2 */ end'`).
  - Rejected by the existing lexer, by name: adjacent strings (PostgreSQL joins them across a newline, P1) and `U&'…'`.
  - The text is compared exactly: case, spaces and line endings count, and `' '` is a comment (P2). It has no length limit (P7: 100,000 characters).
- **Rejected forms that PostgreSQL accepts, as scope limits ("… is not supported yet"), each by name:**
  - `IS NULL` and `IS ''`. Both remove the comment (P2: `IS ''` deletes the `pg_description` row). They are migration operations: "a schema file declares the end state; remove the COMMENT ON statement instead".
  - `FUNCTION name` without parentheses, which PostgreSQL accepts for a unique name (P1): "write the argument types".
  - `PROCEDURE`, `ROUTINE` and `AGGREGATE`, whose objects are outside the subset.
  - Shared objects (`DATABASE`, `ROLE`, `TABLESPACE`) and every other kind PostgreSQL knows (`DOMAIN`, `COLLATION`, `POLICY`, `RULE`, `CAST`, `OPERATOR`, `LANGUAGE`, `PUBLICATION`, `EVENT TRIGGER`, `FOREIGN TABLE`, `LARGE OBJECT`, `STATISTICS`, `TEXT SEARCH …`, …). Shared objects are outside the managed scope (invariant 3). The other objects are outside the subset, so a comment on them is too.
- **Accepted targets by kind.** The roadmap's list (schemas, tables, columns, views, types, functions, indexes, constraints) plus sequences, materialized views, triggers and extensions:
  - `TYPE` accepts an enum (ADR 0028), the only user type in the model;
  - `SEQUENCE` accepts a sequence of the model, including the one that `serial` declares (ADR 0022);
  - `CONSTRAINT` accepts primary key, unique, foreign key and check constraints.
- **Rejected targets, by name** (`InvalidCommentTarget`, at the name):
  - the `NOT NULL` constraints of PostgreSQL 18 (P1: `t_a_not_null` is commentable), which the model does not name as objects;
  - the index of a primary key or unique constraint (P1: `COMMENT ON INDEX t_pkey` and `COMMENT ON CONSTRAINT t_pkey` are two comments): "t_pkey is the index of constraint t_pkey; comment on the constraint";
  - the internal sequence of an identity column;
  - built-in types, which no schema file declares.
- **Folding.** Like ADR 0019 Decision 3's out-of-line forms (PGA-03-1, -2, -6), the statement folds into the declared object:
  - it must follow the object's declaration in document order, as `ALTER TABLE … ADD CONSTRAINT` must (the undeclared diagnostic, with "… is declared later");
  - `toDatabaseSchema` sets the object's comment (Decision 2);
  - the formatter keeps the statement where it is and writes the string in the codec's standard form.
- **Diagnostics**, each located at the target name:
  - an unknown object: `UndeclaredTable`, `UndeclaredColumn`, `UndeclaredFunction`, `UndeclaredType`, `UndeclaredNamespace` and `UndeclaredExtension` where those exist, and a new `UndeclaredCommentTarget` for indexes, constraints, triggers and sequences;
  - `DuplicateComment`: a second comment on the same object. PostgreSQL keeps the last one (P2), but a schema file declares one end state, so a repeat is a diagnostic, not an override, as for a second out-of-line default;
  - `ExternalObjectComment`: a comment on an object declared with `DECLARE EXTERNAL`, or on an object in an unmanaged schema. Its comment belongs to the tool that owns it (invariant 3);
  - `ExtensionObjectComment`: a comment on a type, function, index method or operator class of the extension catalog (ADR 0026). PostgreSQL accepts it (P5), but the object belongs to the extension, and its comment is lost when the extension is dropped and created (P5);
  - `InvalidCommentTarget`: the kind mismatches and targets above.
- **Default comments.** PostgreSQL gives `public` the comment `standard public schema` and each extension its control file's comment (P1, P5). A `COMMENT ON SCHEMA public` or `COMMENT ON EXTENSION` whose text equals that default folds to no comment, since it describes the state that `CREATE EXTENSION` or the cluster already gives. The extension catalog gains each entry's default comment: generated from `pg_available_extensions` for contrib (P5), and taken from pgvector's control file for `vector` (`vector data type and ivfflat and hnsw access methods`, the text `pagila` holds). Any other text is the object's comment. `feedbin`'s older `pg_stat_statements` text is therefore a comment that migrations set.
- **Canonical output.** `fromDatabaseSchema` writes each comment as `COMMENT ON <kind> <qualified target> IS '<text>';` with a standard string, functions with argument types only, and constraints and indexes by their written or derived name. Each statement comes right after the statement that declares its object, as pg_dump places them:
  - a table's comment, then its columns' comments in column order, then its constraints' comments in constraint order, after the table's last declaring statement (its `CREATE TABLE`, or the last out-of-line `ALTER TABLE … ADD CONSTRAINT` the canonical output writes for it);
  - a view's or materialized view's comment, then its columns' comments, after its `CREATE`;
  - the others after their `CREATE SCHEMA`, `CREATE EXTENSION`, `CREATE TYPE`, `CREATE SEQUENCE`, `CREATE FUNCTION`, `CREATE INDEX` or `CREATE TRIGGER`. A comment on `public`, which has no `CREATE SCHEMA`, comes first.

  A comment containing a carriage return is written as is in the standard string. Line-ending conversion of the file would change it, which is a documented limit.

- **Language service (invariant 8).** Each name in a target is reported as the statements that declare the object report it:
  - references: the relation in `TABLE`, `VIEW`, `MATERIALIZED VIEW`, `COLUMN`, `CONSTRAINT … ON` and `TRIGGER … ON`; the table column in `COLUMN`; the type in `TYPE` and in signature types; the function name in `FUNCTION` (every overload, as calls are); the trigger in `TRIGGER`; the extension in `EXTENSION`;
  - occurrences, as in `CREATE VIEW` column lists: a view's or materialized view's column in `COLUMN`;
  - unresolved names: a `SchemaNameUse` with the new context `comment`, so rename refuses them;
  - no report: index, constraint, sequence and schema names, which have no declarations today, as in their other positions.

  Renaming a table, column, function, type or trigger rewrites the `COMMENT ON` target. `COMMENT ON` adds no outline symbol. Completion in comment targets belongs to the editor autocomplete roadmap.

## Decision 2 — Core model

```ts
/** Documentation text: non-empty, compared exactly. Absent: no comment. */
readonly comment?: string;
```

- **A general core field**, not a namespaced dialect `options` key. It is on `DatabaseTable`, `DatabaseColumn`, `DatabaseView` (materialized views included), `DatabaseIndex`, `Constraint`, `DatabaseSequence`, `DatabaseFunction`, `DatabaseEnum`, `DatabaseNamespace`, `DatabaseTrigger` and `DatabaseExtension`. `DatabaseView` also gains `columnComments?: { readonly [column: string]: string }`, keyed by output column name, since view columns are names. Writers omit both when empty.
  - Several kinds have no `options`, and a comment inside `options` or `definition` would make a changed comment a changed object, which core cannot lower to one statement.
  - Text is not syntax, so core still never interprets PostgreSQL (invariant 1). MySQL, MariaDB and DuckDB comments have the same shape, so the field can carry them later without a format change.
- **Decoding** is strict: a non-empty string. The empty string is refused, because PostgreSQL treats `IS ''` as removal (P2). Existing models, snapshots and locks decode unchanged, and the lock keeps `formatVersion: 2`. A CLI older than this change rejects a lock that holds comments. This is a recorded breaking change in `libs/core/DEVELOPMENT.md`.
- **Validation** (`validateDatabase`):
  - `ExternalComment`: a comment on an external object (ADR 0024). Migrations never alter externals, so the comment could never be applied;
  - core does not check `columnComments` keys against a view's columns, because a view without a column list has its names only in the dialect's query. The dialect checks them.
- **Comparison.** Every existing equality used by the diff (tables, columns, constraints, indexes, views, sequences, functions, enums, triggers, namespaces, extensions) ignores `comment` and `columnComments`. Comments are compared separately, after renames are paired, so a changed comment never makes an object changed, rebuilt or replaced.
- **Diff.** A new change `CommentChanged { target, before?, after? }` for each paired object whose comment differs, managed only. `target` names the object in the after model:

  ```ts
  type CommentTarget =
    | { kind: "enum" | "sequence" | "table" | "view"; identity: TableIdentity }
    | { kind: "column"; table: TableIdentity; column: string } // column key
    | { kind: "viewColumn"; view: TableIdentity; column: string } // output column name
    | { kind: "index"; table: TableIdentity; index: string } // index key
    | { kind: "constraint"; table: TableIdentity; constraint: Constraint } // without its comment
    | { kind: "function"; identity: TableIdentity; signature: readonly SchemaValue[] }
    | { kind: "trigger"; target: TableIdentity; name: string }
    | { kind: "namespace"; identity: NamespaceIdentity }
    | { kind: "extension"; name: string };
  ```

  A constraint is named by its value, since core does not know constraint names. The dialect maps it to the written or derived name. Added and removed objects produce no `CommentChanged`: their comments travel with the create procedure, or disappear with the drop.

- **Procedure** `SetComment { target, before?, after? }`, one per `CommentChanged`. The down plan swaps `before` and `after`. The decision file is unchanged: a comment holds no data, so no question is asked.
- **Other dialects.** SQLite (and through it D1 and libSQL), MySQL, MariaDB and DuckDB refuse by name a model with any comment in `fromDatabaseSchema`, `canonicalDatabaseSchema` and lowering: "comments are not supported in <dialect> yet". MySQL and MariaDB `COMMENT` and DuckDB `COMMENT ON` stay rejected in their syntax, as scope limits ("not yet"). They can join later through the same field and semantic contract (Decision 5). No task is planned here.

## Decision 3 — Migrations

**Statements.** `COMMENT ON <kind> <qualified target> IS '<text>'` and `COMMENT ON <kind> <target> IS NULL`, with the canonical target forms of Decision 1. Lowering never writes `IS ''`.

**Phase 12c (new): comments**, after phase 12b (drop extensions) and before phase 13 (drop namespaces). ADR 0004 Decision 2, as amended by ADRs 0022, 0023, 0026, 0027 and 0028, gains it. Every object exists in its after state by then, so one rule covers every create path. `COMMENT ON` takes a `ShareUpdateExclusiveLock` on a relation, or an object lock on a schema or function (P6), which never exceeds the locks the earlier phases hold. In model order, per object, the phase writes at most one statement:

1. **Created objects** with a comment in the after model: tables (phase 10) with their columns and constraints, added columns (phase 9), added constraints (phase 11), indexes and views (phase 12), triggers (phase 12a), and sequences, functions, enums, namespaces and extensions from their create phases.
2. **Recreated objects** with a comment in the after model. PostgreSQL drops a comment with its object (P3, P4), so every path that drops and creates a kept object writes its comment again:
   - columns dropped and added again (P3);
   - constraints dropped in phases 5 and 6 and added in phase 11, including foreign keys dropped temporarily (P3);
   - indexes dropped in phase 4 and created in phase 12;
   - views and materialized views of the phase 3 closure, with their column comments (P4);
   - functions that are dropped and created (ADR 0023's "gone" and "rebuilding" functions; P4);
   - triggers dropped in phase 2c and created in phase 12a (ADR 0027 rules 3 to 5; P4);
   - sequences dropped and created (ADR 0022).

   Paths that keep the object's identity keep its comment, and the phase writes nothing for them unless it changed: `ALTER COLUMN … TYPE`, including the rebuilt indexes and constraints of the rewritten table (P3); `CREATE OR REPLACE FUNCTION` and `CREATE OR REPLACE VIEW` (P4); renames and `SET SCHEMA` (P3); `ALTER TYPE … ADD VALUE` and `RENAME` (P4); `REINDEX` (P4). This answers ADR 0027's open question: a recreated trigger gets its comment back from the model.

3. **`SetComment`** on a kept object: `IS '<after>'`, or `IS NULL` when the comment is removed (P2). An extension or `public` whose explicit comment is removed gets its default text back (Decision 1), so the database matches a fresh `CREATE EXTENSION`.

A changed comment on an object that nothing else touches is therefore exactly one statement, which is the milestone's acceptance.

**Transactions.** `COMMENT ON` runs in the migration's transaction and rolls back (P6), including on an object created in the same transaction. No opt-in is needed (invariant 4).

**Down migrations** use the same rules on the reversed models. `SetComment` swaps its texts, and a dropped object's comment comes back with its create.

**Warnings.** `FunctionRecreated`'s message no longer lists comments: "… privileges and ownership set outside uncutsql are lost". A comment set outside the model is drift (Decision 4).

**Script format.** The driver accepts `COMMENT ON` followed by one of the target kinds of Decision 1. `COMMENT ON DATABASE`, `ROLE` and the other kinds stay refused. This contract change is recorded under the migration script format and breaking changes of `libs/postgresql/DEVELOPMENT.md`.

## Decision 4 — Driver: introspection, comparison and drift

- **Rows read.** `pg_description` rows of the managed scope only: managed namespaces; tables, views, materialized views, sequences and indexes (`objsubid = 0`); table, view and materialized view columns (`objsubid > 0`); constraints, functions, enum types, triggers and extensions. Each row is attached to the object that introspection already builds.
- **`pg_shdescription`** holds the comments of databases, roles and tablespaces (P7), which are outside the managed scope. It is not read.
- **Excluded:**
  - objects owned by an extension (`pg_depend.deptype = 'e'`). Introspection already leaves them out, and their comments belong to the extension (P5);
  - objects outside the managed scope, including external objects. Their comments belong to their owner, and ADR 0024's apply-time check does not compare comments.
- **Refused by name** (invariant 2): a comment on an object of the managed scope that the model cannot hold it for, namely a `NOT NULL` constraint, the index of a primary key or unique constraint, or an identity column's sequence ("comment on index public.t_pkey cannot be represented: …").
- **Default comments.** An extension comment equal to `pg_available_extension_versions.comment` for the installed version, and `public`'s `standard public schema`, read as no comment. A missing comment on them also reads as no comment (P5, P7: `IS NULL` removes it). This is the same normalization as Decision 1, so a pg_dump file and the database it came from model the same comments.
- **Canonical form.** `canonicalDatabaseSchema` keeps comments and `columnComments` as they are.
- **Fingerprint.** A new `comments` entry has one row per managed comment: the target kind, schema, object name, sub-object (column, constraint, trigger or signature) and text. It holds no OIDs.
- **History rows.** `laterEntries` gains `comments`, and a row without the entry decodes it as empty. Before PGA-09 no schema file could declare a comment, so a comment in a database with older history was set outside UncutSQL, and it is reported as drift. The remedy is to declare it with `COMMENT ON` or remove it. The fingerprint format change and this effect are recorded under breaking changes in `libs/postgresql-driver/DEVELOPMENT.md`.
- **Drift** reports a comment added, changed or removed outside UncutSQL in the `comments` entry. `isNonempty` is unchanged, because a comment is on an object that it already counts.
- **Invariant 7.** Extract (PGA-11) writes comments through `fromDatabaseSchema` (Decision 1). Default comments are not written. Text is exact, and the formatter writes the same standard string, so formatting an extracted file changes nothing.

## Decision 5 — Semantic contract and code generation

**The addition.** Relations and columns gain optional documentation:

```ts
interface SemanticRelationIdentity {
  /** The relation's comment: non-empty, as the database stores it. */
  readonly comment?: string;
  // …
}

export interface SemanticColumn {
  /** The column's comment: non-empty, as the database stores it. */
  readonly comment?: string;
  // …
}
```

- **General-purpose (invariant 6).** The field is plain text on a relation or a column, with no dialect tag, and no consumer branches on a dialect.
  - **Consumers:** the Kysely and Effect SQL generators both read it, through the TypeScript mapper. That is two consumers.
  - **Producers:** PostgreSQL alone fills it in PGA-09: the resolver copies table, view and materialized view comments and table column comments. A view's `columnComments` reach `SemanticColumn.comment` once a dialect resolves view columns. Until then, views stay `unsupported`, without `SemanticColumn`s. Generators omit unsupported views, so no field is added for them. SQLite has no comments. MySQL, MariaDB and DuckDB stay rejected (Decision 2), and their resolvers fill the same field when those dialects add comments.
  - ADR 0028 counted producing dialects as consumers, because a value set is only general if two type systems agree on it. Documentation text has no semantics to agree on, so the readers are the consumers that count here.
- **Decoding** is strict in the mapper: a non-empty string when present. Equality of semantic schemas includes comments, since the generated code changes with them.
- **Mapper.**
  - `TypeScriptTable` and `TypeScriptColumn` gain `comment?: string`, copied from the semantic contract. The application contract stays at version 2. The fields are optional and additive, and the mapper and the generators ship together.
  - A new profile option `comments: boolean` (default `true`). `false` drops every comment in the mapper, so generators need no option of their own.
- **Rendering.** `@uncutsql/typescript` exports one helper that both generators use to attach a JSDoc comment through `ts.addSyntheticLeadingComment`:
  - line endings (`\r\n`, `\r`) become `\n`, trailing spaces on each line and leading and trailing blank lines are removed;
  - `*/` becomes `*\/`, so the text cannot end the comment;
  - one line gives `/** text */`, and several lines give a block with `*` before each line;
  - nothing else is escaped. A comment that starts a line with `@deprecated` marks the property as deprecated in editors, which the documentation states.
- **Generators.**
  - Kysely: the table comment goes on the table's interface (`AccountsTable`) and the `DB` property, and each column comment on its property signature.
  - Effect SQL: the table comment goes on the model class (`Accounts`) and the `tables` entry, and each column comment on its field's property assignment. Whether editors show a field's comment through `Model.Class`'s inferred types is a hypothesis that the generator slice checks. The source carries the comment either way.
- **Compatibility.** Generated code of schemas without comments is unchanged. Schemas with comments gain documentation comments only. Types and runtime values do not change.

## Decision 6 — Demo and closure

- **Schema.** `apps/demo/examples/codegen-postgresql/schema/accounts.uncut.sql` gains `COMMENT ON TABLE accounts IS 'Customer accounts.';` and `COMMENT ON COLUMN accounts.plan IS 'Billing plan: ''free'' until upgraded.';`. The checked-in `generated/database.ts` and `generated/models.ts` then carry both comments. The cross-dialect test of ADR 0028 compares only `plan` property lines, so it still passes. The MySQL and DuckDB demos do not change.
- **Native acceptance test** in `apps/demo/tests/postgresql.test.ts`, through the CLI:
  1. Generate and apply the schema. `col_description` returns the plan comment.
  2. Change the plan comment. The generated migration has exactly one body statement, `COMMENT ON COLUMN public.accounts.plan IS '…'`. Apply it.
  3. Remove the table comment. The migration is `COMMENT ON TABLE public.accounts IS NULL`.
  4. Set a comment by hand, then run `apply`. It reports drift in `comments`.
  5. The generated Kysely and Effect SQL code carries the column comment as `/** … */` on `plan`.
- **Corpus acceptance** is recorded per ADR 0019 Decision 4. All 64 occurrences use accepted forms, so `COMMENT ON` should leave the blocking list. Every `pg_dump` entry keeps other blockers, so the rate should stay at 1 of 15.

## Decision 7 — Implementation slices

Each slice is one session with green validation. A slice that changes what the PostgreSQL parser accepts regenerates the [corpus report](../postgresql-corpus-report.md), which `pnpm check` verifies.

| Slice     | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Tests                                                                                                                                                                                                                                                                                                                                | Documentation                                                                                                                                               | Depends on                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| PGA-09-2  | Core (Decision 2): `comment` on the eleven kinds and `columnComments` on views, strict decoding, `ExternalComment`, equalities that ignore comments, `CommentChanged` after rename pairing, `SetComment` and its reversal. Named refusals in SQLite (D1, libSQL), MySQL (MariaDB) and DuckDB. PostgreSQL refuses comments by name until PGA-09-4. `libs/core/src/model.ts`, `decode.ts`, `diff.ts`, `migration.ts`, `index.ts`; the other dialects' `database.ts` and lowering | Core unit tests: decoding (empty string refused), validation, a comment-only change giving one `SetComment` and no other change, comments across table, column and function renames, constraint targets by value, down reversal. Refusal tests in each dialect. Existing suites pass unchanged                                       | `libs/core/DEVELOPMENT.md` (model, procedures, breaking changes)                                                                                            | —                            |
| PGA-09-3  | Syntax (Decision 1, without the model): `COMMENT ON` codec for the twelve targets, function signatures with modes and names, `'…'`, `E'…'` and dollar-quoted text; fixed-point formatting; named rejections (`IS NULL`, `IS ''`, no parentheses, `PROCEDURE`, `ROUTINE`, `AGGREGATE`, shared and other kinds). `toDatabaseSchema` refuses comments by name until PGA-09-4. New `libs/postgresql/src/codecs/comment.ts`, `schema.ts`                                            | Codec tests for each target and the corpus spellings (pg_dump signatures with names and `public.citext`, `"current_user"()`, `"uuid-ossp"`, doubled quotes); multi-line `E'…'` and dollar quotes; each rejection with its message and location                                                                                       | `libs/postgresql/DEVELOPMENT.md` (syntax, rejections); corpus report                                                                                        | —                            |
| PGA-09-4  | Model (Decision 1): folding into each kind, derived constraint and index names, view `columnComments`, every diagnostic, the default comments of `public` and the extension catalog (generated contrib comments, `vector`), `fromDatabaseSchema` placement, `canonicalDatabaseSchema`                                                                                                                                                                                          | Model tests per target and diagnostic, unnamed constraints, default-comment folding, canonical placement and a parse-format-parse fixed point. A native test that the canonical output of commented fixtures, applied, gives the same `pg_description` rows, and that the catalog's default comments equal `pg_available_extensions` | `libs/postgresql/README.md` (comments accepted, limits), `DEVELOPMENT.md`; [adoption record](../postgresql-adoption.md) with the corpus rate; corpus report | PGA-09-2, PGA-09-3           |
| PGA-09-5  | Language service (Decision 1): references, occurrences and `comment` unresolved names in `COMMENT ON` targets; the core `comment` name context                                                                                                                                                                                                                                                                                                                                 | `libs/postgresql/tests/language-service*.test.ts`: definition, references and rename through `COMMENT ON` for tables, columns, functions, types and triggers; unresolved targets refusing rename                                                                                                                                     | `libs/postgresql/DEVELOPMENT.md` (language service)                                                                                                         | PGA-09-4                     |
| PGA-09-6  | Migrations (Decision 3): phase 12c, comments of created and recreated objects on every path listed, `SetComment` with `IS NULL` and default restore, down plans, the `FunctionRecreated` message; driver script keywords. `libs/postgresql/src/migration/*.ts`, `libs/postgresql-driver/src/script.ts`                                                                                                                                                                         | Plan tests per path. Native pairs: a changed comment is one statement; a removed comment; a retyped column keeps its comment without a statement; a rebuilt view, a recreated function, trigger, constraint and index get theirs back; an extension's default restored; rollback                                                     | `libs/postgresql/DEVELOPMENT.md` (phases, script format, breaking changes), `README.md` (comment migrations)                                                | PGA-09-4                     |
| PGA-09-7  | Driver (Decision 4): `pg_description` introspection of the managed scope, exclusions, named refusals, default-comment normalization, `comments` fingerprint entry, `laterEntries`. `libs/postgresql-driver/src/inspect.ts`, `catalog.ts`, `history.ts`                                                                                                                                                                                                                         | Native round trips for each kind, quoted and multi-line text; extension-owned and external comments ignored; each refusal; drift on a comment added, changed and removed by hand; an older history row                                                                                                                               | `libs/postgresql-driver/README.md` (comments introspected), `DEVELOPMENT.md` (fingerprint, breaking changes)                                                | PGA-09-6                     |
| PGA-09-8  | Semantic contract and generators (Decision 5): `comment` on `SemanticRelationIdentity` and `SemanticColumn`; mapper decoding, `TypeScriptTable` and `TypeScriptColumn` comments, the `comments` profile option, the rendering helper; Kysely and Effect SQL emission                                                                                                                                                                                                           | Mapper tests (copying, `comments: false`, empty string refused); helper tests (`*/`, CRLF, multi-line, blank lines); Kysely and Effect output tests on a synthetic semantic schema; unchanged output without comments                                                                                                                | `docs/codegen.md` (documentation comments, opt-out), `libs/typescript/README.md`, `DEVELOPMENT.md`                                                          | —                            |
| PGA-09-9  | PostgreSQL semantic resolution (Decision 5): relation comments and table column comments copied into the semantic contract; view `columnComments` wait for resolved view columns                                                                                                                                                                                                                                                                                               | Resolver tests for tables, views and materialized views                                                                                                                                                                                                                                                                              | `libs/postgresql/DEVELOPMENT.md` (semantic resolution)                                                                                                      | PGA-09-4, PGA-09-8           |
| PGA-09-10 | Demo and closure (Decision 6): demo schema, regenerated outputs, the native acceptance test; corpus acceptance per [ADR 0019](0019-postgresql-adoption-priorities.md) Decision 4                                                                                                                                                                                                                                                                                               | `apps/demo/tests/postgresql.test.ts` acceptance; `apps/demo/tests/codegen-postgresql.test.ts` outputs current                                                                                                                                                                                                                        | `apps/demo/README.md` (comments); `docs/postgresql-adoption.md` milestone record; roadmap ticks                                                             | PGA-09-5, PGA-09-7, PGA-09-9 |

PGA-09-2, PGA-09-3 and PGA-09-8 can run in parallel. After PGA-09-4, so can PGA-09-5, PGA-09-6 and PGA-09-9. Extract (PGA-11) relies on Decision 1's canonical output and Decision 4's default normalization, and is not planned here. MySQL, MariaDB and DuckDB comments are not planned.

## Native probes

PostgreSQL 18.7 (`aarch64-apple-darwin`) was probed through the native harness that the driver tests use (`libs/postgresql/tests/native/server.ts`, embedded `embedded-postgres` 18.7). Each probe ran in a fresh database created from `template0`, as superuser. The probe script is not part of the repository. Its catalog queries read `pg_description` through `pg_describe_object`, `obj_description` and `col_description`, and also `pg_constraint`, `pg_available_extensions`, `pg_available_extension_versions`, `pg_depend`, `pg_locks` and `pg_relation_filenode`.

`pg_dump --schema-only` could not be run: the embedded package ships only `initdb`, `pg_ctl` and `postgres`, and the only local `pg_dump` is version 15, which refuses newer servers. The forms pg_dump writes are taken from the corpus, which has output of pg_dump 13.4, 15beta2 and 17.12 ([Context](#context)). The signature form was checked against `pg_get_function_identity_arguments`, which pg_dump uses (P1).

| #   | Probe                                    | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Targets and string forms                 | Accepted: `SCHEMA`, `TABLE`, `COLUMN` on a table, a view and a materialized view, quoted `"Mixed"`, `VIEW`, `MATERIALIZED VIEW`, `SEQUENCE`, `TYPE` (enum), `INDEX` (including the primary key's index `t_pkey`, separately from the constraint), `CONSTRAINT … ON` for the automatically named `t_pkey`, `t_a_check`, `t_a_not_null`, `u_t_id_fkey` and `u_t_id_key`, `FUNCTION app.f(integer, text)`, `app.f(x integer, y text)` and `app.tg` without parentheses (unique name), `TRIGGER … ON`. Errors: `COMMENT ON TABLE` on a view "is not a table", `VIEW` on a table "is not a view", an unknown constraint, column, relation or signature ("does not exist"). `E'line1\nline2 */ end'`, `$$…$$`, `$tag$…$tag$` and `U&'…'` are accepted. `'a' 'b'` on one line is a syntax error, and across a newline gives `ab`. `public` has the comment `standard public schema`. `pg_get_function_identity_arguments` gives `x integer, y text`. |
| P2  | Removal, empty string, repeats           | A second comment replaces the first. `IS ''` removes the comment and its `pg_description` row. `IS NULL` removes it, and is accepted when there is none. `' '` is kept as a comment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| P3  | Rewrites, renames, dropped and added     | With 100 rows, `ALTER COLUMN … TYPE bigint` on a commented column, an indexed column, a `CHECK` column and the primary key rewrites the table (file node changes) and keeps the column, index, primary key index, `CHECK` and primary key comments. `RENAME TO`, `RENAME COLUMN`, `ALTER INDEX … RENAME`, `RENAME CONSTRAINT` and `SET SCHEMA` keep every comment. A column dropped and added again, and a constraint dropped and added again, have no comment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| P4  | `OR REPLACE` against `DROP` and `CREATE` | `CREATE OR REPLACE FUNCTION` and `CREATE OR REPLACE VIEW` (adding a column) keep the function, view and view column comments. `ALTER TYPE … ADD VALUE` and `RENAME TO` keep the type comment. `DROP` and `CREATE` of a function, view, materialized view and trigger lose their comments. `CREATE OR REPLACE TRIGGER` keeps the trigger comment. `REINDEX` keeps an index comment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| P5  | Extensions and extension-owned objects   | `CREATE EXTENSION` sets the control file's comment (`pgcrypto`: `cryptographic functions`; `citext`: `data type for case-insensitive character strings`), equal to `pg_available_extensions.comment`. Every listed version of `pg_stat_statements` has 18.7's text (`track planning and execution statistics of all SQL statements executed`). `COMMENT ON EXTENSION` replaces it, `IS NULL` removes it, and `DROP` then `CREATE EXTENSION` restores the default. As superuser, `COMMENT ON FUNCTION public.gen_random_bytes(integer)` and `COMMENT ON TYPE public.citext` succeed on extension members (`deptype 'e'`), and are lost when the extension is dropped and created. `plpgsql`'s comment is also on an extension.                                                                                                                                                                                                                 |
| P6  | Transactions and locks                   | `COMMENT ON` rolls back with its transaction, and applies to a table created in the same transaction. `COMMENT ON TABLE`, `COLUMN` and `INDEX` take `ShareUpdateExclusiveLock` on the relation. `FUNCTION` and `SCHEMA` take `ShareUpdateExclusiveLock` object locks. Each takes `RowExclusiveLock` on `pg_description`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| P7  | Shared objects, `public` and limits      | `pg_shdescription` holds 3 rows in a fresh cluster (shared objects). `COMMENT ON SCHEMA public IS NULL` removes the default comment. A 100,000-character comment is stored whole. `é ☃ \r\n` is stored byte for byte. Under `search_path = pg_catalog`, `pg_describe_object` qualifies `public.big`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Rejected alternatives

- **Comments as namespaced `options` or `definition` keys.** Columns, enums and extensions have neither field. A changed comment would make the object changed, which lowers to a replacement or a rebuild, not one statement.
- **Last comment wins in schema files**, as in PostgreSQL. A file then holds two end states for one object. Out-of-line defaults already refuse repeats.
- **Accepting `IS NULL` and `IS ''` as "no comment".** They describe a removal, which is history, and pairing them with an earlier `COMMENT ON` makes the result depend on order.
- **Recording extension and `public` default comments in the model.** Every `CREATE EXTENSION` without a `COMMENT ON` would then differ from its database, and pg_dump files and plain schemas would model the same database differently.
- **Rejecting `COMMENT ON EXTENSION`.** Four of the five `pg_dump` entries would stay blocked by the text pg_dump writes for every extension.
- **Accepting comments on extension-owned or external objects.** Migrations would alter objects outside the managed scope (invariant 3), and the comments are lost when the extension is recreated (P5).
- **Writing every comment again after each migration.** That is simpler, but adds statements to migrations that change nothing, against the one-statement acceptance.
- **Effect Schema `description` annotations** instead of documentation comments. They change runtime values and schema identity. A documentation comment changes neither.
- **A version bump of the application contract.** The fields are optional, and the mapper and its generators ship together.
- **Adding MySQL, MariaDB and DuckDB comments now.** That is a syntax, model, migration and introspection change in three more dialects, outside this milestone. The core field and semantic contract are ready for them.

## Consequences

- PostgreSQL schema files gain `COMMENT ON` for schemas, tables, columns (of tables, views and materialized views), views, materialized views, sequences, indexes, constraints, triggers, enum types, functions and extensions. `IS NULL`, `IS ''`, functions without parentheses, procedures, routines, aggregates, shared objects and every other kind stay rejected by name.
- Core gains a `comment` field on eleven kinds, view `columnComments`, `CommentChanged` and `SetComment`, and the name context `comment`. Locks with comments cannot be read by older CLIs. SQLite, D1, libSQL, MySQL, MariaDB and DuckDB refuse comment models by name.
- Migrations write comments in phase 12c: once for each created or recreated object, and one statement for a changed comment. A recreated trigger, function, view, index, constraint or column gets its comment back. `FunctionRecreated` no longer mentions comments.
- The script format gains `COMMENT ON` and the fingerprint a `comments` entry. Both are recorded breaking changes. A comment set by hand before PGA-09 is reported as drift.
- The semantic contract gains `comment` on relations and columns, and generated Kysely and Effect SQL code carries them as JSDoc, with the profile option `comments: false` as the opt-out.
- New diagnostics:
  - core: `ExternalComment`;
  - PostgreSQL dialect: `UndeclaredCommentTarget`, `DuplicateComment`, `ExternalObjectComment`, `ExtensionObjectComment` and `InvalidCommentTarget`;
  - driver: the refusal of comments the model cannot hold.
- Limits:
  - comments on `NOT NULL` constraints, constraint indexes and identity sequences are refused;
  - a comment containing a carriage return is sensitive to line-ending conversion;
  - only PostgreSQL fills the semantic field until other dialects add comments.
