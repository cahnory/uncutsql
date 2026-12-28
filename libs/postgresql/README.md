# @uncutsql/postgresql

The PostgreSQL dialect for [UncutSQL](../../README.md). It reads your PostgreSQL schema files and
writes the migrations that take a database from one schema to the next. It targets
**PostgreSQL 18**.

To apply those migrations, also install
[@uncutsql/postgresql-driver](../postgresql-driver/README.md).

## Setup

```json
{
  "dialect": "@uncutsql/postgresql",
  "driver": "@uncutsql/postgresql-driver"
}
```

`npx uncutsql init` offers both packages.

## What you can write in a schema

- **`CREATE SCHEMA name`.** `public` always exists and must not be declared.
- **`CREATE EXTENSION [IF NOT EXISTS] name [WITH] [SCHEMA schema] [VERSION version]`** and
  **`DECLARE EXTERNAL EXTENSION name [WITH] SCHEMA schema [VERSION version]`**. See
  [Extensions](#extensions): their types and functions are usable, and migrations create, update
  and drop the managed ones.
- **`CREATE TABLE`** with columns and the constraints `NOT NULL`, `CHECK`, `DEFAULT`,
  `UNIQUE [NULLS [NOT] DISTINCT]`, `PRIMARY KEY` (both with `INCLUDE (…)` at table level, `WITH (…)` and
  `USING INDEX TABLESPACE`, which UncutSQL checks as PostgreSQL does, and `col WITHOUT OVERLAPS` as the
  last column of a table-level key, which needs a range or multirange column and `btree_gist` for the
  others), `REFERENCES` / `FOREIGN KEY` (with `MATCH FULL | SIMPLE`, actions, deferrability,
  `ON DELETE SET NULL | SET DEFAULT (columns)` and `PERIOD col` as the last column of a table-level key
  that references a `WITHOUT OVERLAPS` key, which takes no action but `NO ACTION`), table-level
  `EXCLUDE [USING method] (element WITH operator, …)` with the index clauses, `WHERE (…)` and
  deferrability (the operators are recorded as written and PostgreSQL checks them when the migration
  runs; access methods without exclusion support are refused as PostgreSQL refuses them), `NO INHERIT` on `CHECK` and `NOT NULL`,
  `[NOT] ENFORCED` on `CHECK` and foreign keys, table-level `NOT NULL column`, `COLLATE`, identity columns
  (`GENERATED ALWAYS | BY DEFAULT AS IDENTITY`, with sequence options and an unqualified
  `SEQUENCE NAME name`) and generated columns
  (`GENERATED ALWAYS AS (…) STORED | VIRTUAL`), then `[USING method] [WITH (parameter [= value], …) |
  WITHOUT OIDS] [TABLESPACE name]` and `CREATE UNLOGGED TABLE`. These properties are part of the
  table in the model, with PostgreSQL's storage parameter names, bounds and messages; `WITH (oids =
  true)` and a foreign key from a logged table to an unlogged one are refused as PostgreSQL refuses
  them. `generate` writes them: a new table carries them in its `CREATE TABLE`, and a changed
  table gets the `ALTER TABLE` actions below. Tablespaces and roles must be declared or predefined; access methods
  are recorded, not checked against a server; `pg_default` and `heap` are the defaults, so a table that names them
  has no such property. An owner of `CURRENT_USER`, `CURRENT_ROLE` or `SESSION_USER` is the
  default owner too.
- **Table inheritance**: `CREATE TABLE … INHERITS (parent, …)`, `ALTER TABLE … INHERIT parent` and
  `NO INHERIT parent`. A child has its parents' columns first, merged with its own by PostgreSQL's
  rules (same type and collation, `NOT NULL` and `DEFAULT` combined), and their `CHECK` and
  `NOT NULL` constraints except the `NO INHERIT` ones; keys, indexes and foreign keys are not
  inherited. PostgreSQL's refusals are mirrored with its messages. `ALTER TABLE` on a parent reaches
  every descendant, action by action as PostgreSQL does, and `ONLY` stops at the named table. A
  parent without `ONLY` in a query, a view or a data statement reads and writes its descendants:
  `UPDATE`, `DELETE`, `MERGE` and `TRUNCATE` give one data flow per table, and `INSERT` writes the
  named table only. `DROP TABLE` of a parent needs `CASCADE`, which drops its descendants. A
  temporary table cannot inherit. `generate` writes a new child as `CREATE TABLE … INHERITS (…)`
  after its parents with its own columns and constraints only, and a change of a parent's columns,
  `NOT NULL` or `CHECK` on the parent only. A kept table whose parents change gets `NO INHERIT`
  and `INHERIT` from the first parent that differs, after the columns and constraints that `INHERIT`
  requires are added to it as its own. PostgreSQL never makes a column or constraint that a table
  declares inherited only again, so a schema that asks for that is refused with
  `UnsupportedTableOption`, naming the table, the column or constraint and the property `local`;
  re-create the table and migrate its data. A column order that adding a column to a parent cannot
  give is refused too.
- **Partitioned tables**: `CREATE TABLE … PARTITION BY RANGE | LIST | HASH (key, …)`, also temporary,
  where a key element is a column, an expression or a function call, with `COLLATE` and an operator
  class. PostgreSQL's checks are mirrored with its messages: a key on a missing, generated or
  system column, a constant or a non-immutable expression, a `PRIMARY KEY`, `UNIQUE` or `EXCLUDE`
  constraint that lacks a key column (or whose key has an expression), `ADD … USING INDEX`,
  `DROP COLUMN` or `ALTER COLUMN TYPE` of a key column, `INHERITS` with `PARTITION BY`, a
  partitioned parent, and the properties a partitioned table cannot have (`UNLOGGED`,
  `SET LOGGED`, storage parameters, `CLUSTER ON`, `NO INHERIT` constraints). `generate` writes a
  new partitioned table with its key in `CREATE TABLE`; a changed strategy or key, or a table that
  becomes partitioned or stops being, is refused with `UnsupportedTableOption`, naming the table
  and the property `postgresql:partitionBy`.
- **Partitions**: `CREATE [TEMP | UNLOGGED] TABLE name PARTITION OF parent [(column WITH OPTIONS …,
  constraint, …)] FOR VALUES IN (…) | FROM (…) TO (…) | WITH (MODULUS m, REMAINDER r) | DEFAULT`,
  with the trailing clauses and `PARTITION BY` for a sub-partition; a temporary partition needs a
  temporary parent. A partition has its parent's columns, `NOT NULL` and `CHECK` constraints.
  PostgreSQL's checks are mirrored with its messages: a parent that is missing or not partitioned,
  a bound of another strategy, a datum that does not fit the key column, an empty or unordered
  range, hash moduli that do not divide each other, a second `DEFAULT`, and a partition that
  overlaps another (a bound that is not a literal, or a key of another type than integer, text or
  boolean, is not compared). `DROP TABLE` of a partitioned table drops its partitions. `generate` writes partitions as
  described in [Partitions](#partitions).
- **`ALTER TABLE [IF EXISTS] [ONLY] parent ATTACH PARTITION table { FOR VALUES … | DEFAULT }`**
  and **`DETACH PARTITION table [CONCURRENTLY | FINALIZE]`**, each alone in its statement. `ATTACH`
  checks the table's columns and constraints against the parent's and the bound as PostgreSQL does,
  with its messages, and costs a check scan of the table and of the `DEFAULT` partition. A foreign
  table cannot be attached to a parent with a unique index or key, or with a foreign key. `DETACH`
  makes the columns and constraints the table's own; `CONCURRENTLY` also leaves the partition
  constraint as a `CHECK`. The rows are not checked against the bound. The driver refuses `CONCURRENTLY` and
  `FINALIZE` before running, naming the statement.
- **Partitioned indexes and keys**: `CREATE INDEX` on a partitioned table builds an index on every
  partition, named as PostgreSQL names it, and attaches it; `CREATE INDEX … ON ONLY` builds the
  parent index alone, and `ALTER INDEX parent ATTACH PARTITION index` attaches a partition's index
  (the parent index is complete when every partition has one). A partition created or attached
  later gets an index for each parent index, adopting an equal one it has. `PRIMARY KEY`,
  `UNIQUE` and `EXCLUDE` constraints of a partitioned table are cloned onto its partitions the same
  way; `DROP CONSTRAINT` of the parent drops the clones. `DETACH` keeps the indexes and
  constraints, which become the table's own. PostgreSQL's refusals are mirrored with its messages:
  `CREATE INDEX CONCURRENTLY` on a partitioned table, an `ATTACH PARTITION` of an index that does
  not match or is attached already, `DROP INDEX` of an attached index, `SET (…)` on a partitioned
  index, `DROP CONSTRAINT` of a clone. Attaching the index of a constraint to a plain index is
  refused with `NotModelledYet`. `generate` writes them as described in [Partitions](#partitions).
- **Foreign keys and triggers on partitions**: a foreign key of a partitioned table is cloned onto
  each partition, with the parent's name, and a foreign key that references a partitioned table gets
  one constraint per referenced partition, as PostgreSQL 18 creates them; an equal foreign key of an
  attached table is adopted, a partition created or attached later gets them, and `DETACH` keeps
  the clones as the table's own. A row-level trigger of a partitioned table, a constraint trigger
  included, is cloned onto each partition with its state; a statement trigger is not. A delete on a
  referenced partition runs the cascade of its constraint. `ENABLE | DISABLE TRIGGER` on a
  partitioned table or a partition reaches the clones as PostgreSQL's does, unless `ONLY` is
  written. Refused with PostgreSQL's messages: `DROP TRIGGER` of a cloned trigger, `DROP CONSTRAINT`
  of a cloned foreign key, a trigger of the same name on a partition at `CREATE TRIGGER` or
  `ATTACH`, a constraint of the name of a clone at `PARTITION OF`, and a row trigger with a
  transition table on a partitioned table.
- **Data statements on a partitioned table**: a query reads every partition (`ONLY` reads none),
  and `INSERT`, `UPDATE`, `DELETE`, `MERGE` and `TRUNCATE` write each leaf partition, as one write
  per leaf for the fit and cost checks. An `UPDATE` of a key column may move rows between
  partitions, so its result is not assumed. `UPDATE` and `DELETE` with `ONLY` write nothing, and
  `TRUNCATE ONLY` of a partitioned table is refused with PostgreSQL's message.
- **`CREATE TABLE … LIKE source [{ INCLUDING | EXCLUDING } option …]`**, anywhere among the columns
  and constraints, with every option (`COMMENTS`, `COMPRESSION`, `CONSTRAINTS`, `DEFAULTS`,
  `GENERATED`, `IDENTITY`, `INDEXES`, `STATISTICS`, `STORAGE`, `ALL`). The copy is what PostgreSQL
  gives: names, types, collations and `NOT NULL` always, the rest by option, a new identity sequence
  and new index and key names for the new table. It is a plain table afterwards, with no link to
  the source, and `generate` writes it as one. The source may be a table, an external or
  temporary table, or a view (its result columns). A missing source, an index or sequence, a column
  written twice and a second primary key are refused as PostgreSQL refuses them. The source's
  collation is not kept for a view column.
- **Typed tables** (`CREATE TABLE … OF type` with `column WITH OPTIONS`, constraints, trailing clauses and `PARTITION BY`, `ALTER TABLE … OF`, `NOT OF`) replay as tables whose columns are the composite type's; PostgreSQL's refusals are kept. The explicit row constructor `ROW(…)` parses, and `INSERT` and `UPDATE` subfield targets (`p.x`) are checked against the column's composite type.
- **Column `STORAGE` and `COMPRESSION`** in `CREATE TABLE` and `ADD COLUMN`, and
  `ALTER COLUMN … SET STORAGE | SET COMPRESSION | SET STATISTICS | SET (n_distinct …) | RESET (…)`.
  They are part of the column in the model and are checked as PostgreSQL checks them (a storage the
  type does not allow, an unknown method, a statistics target below -1, an unknown option). A value
  equal to the default is no property. `generate` writes new and changed properties.
- **Row-level security as table properties**: `ENABLE | DISABLE ROW LEVEL SECURITY` and
  `[NO] FORCE ROW LEVEL SECURITY`, written by `generate` like the other table properties.
  `ENABLE [REPLICA | ALWAYS] RULE` and `DISABLE RULE` set the state of a rule (see the next item).
- **Rules**: `CREATE [OR REPLACE] RULE` for every event, with `WHERE`, `ALSO`, `INSTEAD`, `NOTHING`,
  several actions and `NOTIFY`, `ALTER RULE … RENAME TO` and `DROP RULE [IF EXISTS]`, replayed with
  PostgreSQL's checks and kept with their table or view when it is renamed, moved or dropped. The
  `"_RETURN"` rule of a view replaces its query when the columns match exactly. Rules are written
  back by `fromDatabaseSchema`. Data statements on a relation with rules are rewritten as PostgreSQL rewrites
  them, and refused as it refuses them (`RETURNING`, `ON CONFLICT`, `MERGE`, data-modifying `WITH`).
  `diff` and `generate` write rules after their relations and what they read (`CREATE RULE`,
  `CREATE OR REPLACE RULE`, `DROP RULE`, `ALTER TABLE … ENABLE | DISABLE RULE` for their state),
  dropping and recreating a rule around a dependency the migration rebuilds. A rule of a
  relation reached through an automatically updatable view is not modelled (a data statement
  reaching one is refused with `NotModelledYet`), and the driver does not manage rules: `extract`
  lists them as unmanaged, and `apply` and `adopt` refuse a database that has them. Data flow: the
  queries a rule makes of a statement read the state before it, and one that reads what an earlier
  query of the rewrite writes sees opaque rows and values, so a fit check never passes it. See
  [Known limits](#known-limits).
- **Row-level security policies**: `CREATE POLICY` with `AS`, `FOR`, `TO`, `USING` and `WITH CHECK`,
  `ALTER POLICY` (every form) and `DROP POLICY [IF EXISTS]`, replayed with PostgreSQL's checks and kept
  with their table: dropped with it, moved when it is renamed or moved, and a dependency of what their
  expressions read. Roles are checked (see "Roles, owners and privileges");
  `CURRENT_ROLE` is `CURRENT_USER`, and a list with `PUBLIC` is `PUBLIC`. Policies are written back by `fromDatabaseSchema`.
  `diff` and `generate` write them after the rules (`CREATE POLICY`, `DROP POLICY`, and `ALTER
  POLICY` for a changed `TO`, `USING` or `WITH CHECK`); a changed command, a changed `PERMISSIVE` or
  `RESTRICTIVE`, or a removed `USING` or `WITH CHECK` drops and creates the policy, as does a rebuilt
  table, relation or function it reads. The driver does not manage policies or row security.
  Data statements treat a table with row-level
  security enabled (forced or not) as filtered: its rows, read or matched, are filtered by an opaque
  condition over its policies, with none a default deny, and the calls in the policies count as calls
  of the statement. Checks assume the migration does not bypass row
  security (see [Known limits](#known-limits)).
- **Extended statistics**: `CREATE STATISTICS [IF NOT EXISTS]` with a name or without (derived as
  PostgreSQL derives it), kinds, columns and expressions; `ALTER STATISTICS` (`RENAME TO`,
  `SET SCHEMA`, `OWNER TO`, `SET STATISTICS`) and `DROP STATISTICS [IF EXISTS]` lists, replayed with
  PostgreSQL's checks and dropped with their table or column. Statistics are written back by
  `fromDatabaseSchema`. Refused as PostgreSQL refuses: more than 8 columns and expressions, a type
  with no default btree operator class (`json`, `point`) in a column or among several terms. The
  functions and types an expression uses are dependencies: dropping one is refused (`DependentObject`)
  until the statistics go. `diff` and `generate` write `CREATE STATISTICS`, `DROP STATISTICS` and
  `ALTER STATISTICS` (`SET STATISTICS` and `OWNER TO` in place; changed terms, kinds or table drop and
  create, as does a rebuilt table or a column the migration drops). The driver reads, fingerprints and
  applies statistics and their comments.
- **Triggers**: `CREATE CONSTRAINT TRIGGER … FROM table` (the trigger goes with that table when it
  is dropped, as in PostgreSQL), every deferral spelling, `OLD`, `NEW`, `OLD.*` and `NEW.*` in
  `WHEN`, `ALTER TRIGGER … RENAME TO`, `ALTER TRIGGER … [NO] DEPENDS ON EXTENSION` and
  `DROP TRIGGER [IF EXISTS] … [CASCADE | RESTRICT]`. `CREATE OR REPLACE TRIGGER` replaces a
  trigger in any file, as PostgreSQL does, and refuses a constraint trigger and a trigger a
  partitioned table gave. `generate` writes the dependency on an extension after the trigger. The
  constraint of a renamed constraint trigger keeps its old name in PostgreSQL; the model does not
  track that name.
- **Trigger states**: `ALTER TABLE … ENABLE | DISABLE [REPLICA | ALWAYS] TRIGGER name` and
  `ENABLE | DISABLE TRIGGER ALL | USER` (there is no `SYSTEM`). A foreign key keeps the state of
  its two internal triggers (on the referencing and on the referenced table) and a deferrable
  key the state of its recheck trigger, so `DISABLE TRIGGER ALL` is modelled; naming an internal
  trigger (`RI_ConstraintTrigger_…`) is refused, as its name changes between databases. A trigger
  that is disabled, or enabled only for replication, does not fire in checks of data changes.
  `generate` changes a state in place and never rebuilds a trigger or key for it; after a
  migration adds or rebuilds a foreign key or deferrable key, it writes `TRIGGER ALL` for the table,
  then `USER` or the triggers by name. A table whose internal triggers need more than one mode, or
  `REPLICA` or `ALWAYS`, cannot be written as static SQL: `generate` refuses it with
  `UnreproducibleTriggerState`, naming the table and the constraints; write those statements in
  a hand-written migration.
- **`CREATE TABLE … AS query`** and **`SELECT … INTO [TEMPORARY | TEMP | UNLOGGED] [TABLE] name`**
  (also `IF NOT EXISTS`, a column list, `USING`, `WITH (…)`, `WITHOUT OIDS`, `ON COMMIT`,
  `TABLESPACE`, `WITH [NO] DATA`). The table has the query's columns, nullable, with no default or
  constraint. A column whose type UncutSQL cannot infer is reported as not supported yet: add a cast,
  such as `x::text`.
- **`ALTER TABLE [ONLY] table ADD [CONSTRAINT name] constraint`** for `PRIMARY KEY`, `UNIQUE`,
  `FOREIGN KEY`, `CHECK` and `NOT NULL column`, as `pg_dump` writes them. `NOT VALID` on `CHECK`,
  `FOREIGN KEY` and `NOT NULL` records a constraint that existing rows may break (`CREATE TABLE`
  makes it valid, as PostgreSQL does); `VALIDATE CONSTRAINT name` makes it valid, `NOT ENFORCED`
  constraints are stored as not valid and cannot be validated, and `ALTER CONSTRAINT name` changes
  the deferrability and enforcement of a foreign key or the `INHERIT` of a `NOT NULL`, refused where
  PostgreSQL refuses it. A `NOT ENFORCED` foreign key has no internal triggers, so
  `DISABLE TRIGGER ALL` skips it; `generate` writes a constraint that is not valid as an `ALTER TABLE`
  after its table, and changes a kept constraint in place where PostgreSQL allows it: `VALIDATE
  CONSTRAINT` (with a `RowsMayFail` warning) when a `CHECK`, foreign key or `NOT NULL` becomes valid,
  `ALTER CONSTRAINT … [NOT] DEFERRABLE | [NOT] ENFORCED` on a foreign key, and `ALTER CONSTRAINT …
  [NO] INHERIT` on a `NOT NULL`. A valid constraint that becomes `NOT VALID`, and a `CHECK` whose
  enforcement changes, are dropped and added again. It must follow the `CREATE TABLE` it targets
  and gives the same schema as writing the constraint inside the table; a constraint name already
  on the table is an error. `ALTER TABLE [ONLY] table ALTER [COLUMN] column SET DEFAULT expression`
  is accepted the same way: it sets or replaces the column default, and is an error on an identity
  or generated column.
- **`ALTER TABLE … ALTER [COLUMN] column`** (the table as in the next bullet) with `DROP DEFAULT`,
  `SET NOT NULL`, `DROP NOT NULL`, `TYPE type [COLLATE collation] [USING expression]` (`SET DATA TYPE`
  is the same),
  `ADD GENERATED ALWAYS | BY DEFAULT AS IDENTITY [(…)]`, `SET GENERATED …`, `SET` identity
  sequence options and `RESTART [[WITH] n]` (any number of them in one action, each kind once),
  `DROP IDENTITY`, `SET EXPRESSION AS (…)` or `DROP EXPRESSION`. They fail where
  PostgreSQL refuses them: identity actions on the wrong kind of column (adding one also needs a
  `NOT NULL` integer column without a default), expression actions on a column that is not
  generated (`DROP EXPRESSION` needs a stored one), `DROP NOT NULL` on a primary key or identity
  column, and `TYPE` without `USING` when PostgreSQL has no cast (casts of extension types are not
  known yet) or while a view, generated column or trigger uses the column. Existing rows are not
  checked. `RESTART` changes the sequence's position, which is data: nothing in the schema changes.
  `SET SEQUENCE NAME` fails as in PostgreSQL. The identity options also take `LOGGED` and `UNLOGGED`
  (the sequence's persistence, the table's when omitted) and a `SEQUENCE NAME` qualified with the
  table's schema (another schema fails as in PostgreSQL). A table or column rename keeps the identity
  sequence's name, as PostgreSQL does, and a generated rename of either also renames the sequence
  (`ALTER SEQUENCE … RENAME TO`) to the name the schema declares. Other `ALTER COLUMN` actions are
  not supported yet. `DROP EXPRESSION IF
  EXISTS` and `DROP IDENTITY IF EXISTS` have no effect when there is nothing to drop.
- **`DROP TABLE [IF EXISTS] a [, …] [CASCADE | RESTRICT]`** and
  **`ALTER TABLE [IF EXISTS] { [ONLY] name [*] | ONLY (name) } action [, …]`**, with `RENAME TO`,
  `ADD [COLUMN] [IF NOT EXISTS]`, `DROP [COLUMN] [IF EXISTS] … [CASCADE | RESTRICT]`,
  `RENAME [COLUMN] a TO b`, `DROP CONSTRAINT [IF EXISTS] … [CASCADE | RESTRICT]` or
  `RENAME CONSTRAINT a TO b`, `SET LOGGED | UNLOGGED`, `SET ACCESS METHOD`, `SET TABLESPACE`,
  `SET (parameter [= value], …)`, `RESET (parameter, …)`, `SET WITHOUT OIDS`, `OWNER TO`,
  `CLUSTER ON index`, `SET WITHOUT CLUSTER` and `REPLICA IDENTITY`, which change the
  properties above and are refused as PostgreSQL refuses them; `RESTRICT` is the default. A role of
  `OWNER TO` must be declared or predefined; `CURRENT_USER`, `CURRENT_ROLE` and `SESSION_USER` mean the
  role that creates the tables. The clustering and replica identity index follow its rename and go
  with it when it is dropped. `SET SCHEMA name` (the table keeps its columns, indexes, constraints, triggers and owned sequences; a name already taken in the target is refused, as PostgreSQL does; `generate` writes a table that changes schema as `SET SCHEMA` when you answer `rename`) and **`ALTER TABLE ALL IN TABLESPACE a [OWNED BY role, …] SET TABLESPACE b
  [NOWAIT]`** moves the tables declared in `a`. They apply where they are written, to what
  the statements before them declare, and fail at that statement when PostgreSQL would refuse them.
  Several actions apply all or none, in PostgreSQL's order: at the first refusal the statement
  changes nothing. `IF EXISTS` skips a name that nothing declares; another kind of relation, or an
  external table, is still refused. `ADD [COLUMN] IF NOT EXISTS` skips a column that exists, and
  reports an `IgnoredIfNotExists` diagnostic only when the existing column differs from the one
  added. `DROP TABLE` also removes
  the table's indexes, constraints, triggers, owned sequences and comments; a view reading it or
  another table's foreign key refuses it (a list may drop both), unless the statement ends with
  `CASCADE`: then the views that read it (and their readers) and the foreign keys of other tables go
  with it, the tables of those keys stay. `DROP COLUMN` and `DROP CONSTRAINT` take `CASCADE` the
  same way, also for generated columns, triggers and defaults that use what they drop.
  `DROP COLUMN` removes every index
  and constraint that involves the column, and is refused while a view, a foreign key, a generated
  column, a trigger or another default uses it, or when it is the last column. A rename carries
  into foreign keys, views, indexes, triggers, sequences, checks and comments, and constraints keep
  their names. A column or constraint added by `ALTER TABLE` can only reference what is declared
  before it. `ADD UNIQUE | PRIMARY KEY USING INDEX index [deferrability]` turns an existing plain
  index into the constraint, with PostgreSQL's refusals. Every other `ALTER TABLE` action is not
  supported yet, and rejected with a message naming them.
- **`DROP SCHEMA [IF EXISTS] schema [, …] [CASCADE | RESTRICT]`**, **`ALTER EXTENSION name UPDATE [TO version]`**,
  **`ALTER EXTENSION name SET SCHEMA schema`** and
  **`DROP EXTENSION [IF EXISTS] name [, …] [CASCADE | RESTRICT]`**, on what an earlier statement
  creates; external extensions cannot be changed. Without `CASCADE`, a dropped schema must be empty (`DependentObject`); with it, the
  schema's objects go with what depends on them elsewhere (views, foreign keys, defaults, columns
  of its types, triggers, checks and indexes that call its functions). A domain constraint that
  calls its function, or a column that uses its collation, is still refused. `public` drops like
  any schema; until it is created again, an unqualified `CREATE` is refused with
  `no schema has been selected to create in`. The PostgreSQL driver refuses to run a migration that drops or renames `public`, where it keeps
  its migration history.
  `ALTER SCHEMA schema RENAME TO name` moves every object of the schema, and every reference to
  them follows (foreign keys, views, defaults, function calls, types, collations, triggers,
  comments); a taken name is refused with `schema "name" already exists`. Renaming `public` leaves
  no `public`. `ALTER SCHEMA schema OWNER TO role` records the owner, as `AUTHORIZATION` does.
  The version is taken as written; without `TO` it is the extension's default version, or, for an
  extension the catalog does not list, left to the server. `SET SCHEMA` of an extension the catalog
  marks not relocatable is refused (`IncompatibleChange`). `DROP EXTENSION` is refused
  (`DependentObject`) while a column, constraint, index, view, trigger or function, external ones
  included, uses a type, function, access method or operator class of the extension; uses of its
  operators and inside function bodies are not seen. With `CASCADE` the columns of its types
  (not their tables), the functions that name them, and the views, indexes and extensions that
  use it go too; another user is still refused.
  `ALTER EXTENSION name ADD | DROP member` takes a schema, table, view, materialized view,
  sequence, function, procedure, routine, aggregate, type, domain, collation, event trigger, access method,
  cast, conversion, foreign data wrapper, foreign table, language, operator, operator class or family,
  server, text search object, transform, publication or subscription:
  the object becomes a member (`generate` writes the `ADD` after it), `DROP EXTENSION` drops its
  members, and `SET SCHEMA` moves those in the extension's schema. As in PostgreSQL, an object that
  is a member of an extension cannot be added again (`IncompatibleChange`) or dropped by name
  (`DependentObject`), and an object that is no member cannot be dropped from the extension; a
  `CASCADE` that reaches a member drops the extension. A type or function that the catalog
  provides is already a member of its extension; dropping it from the extension is a limit of the model (`NotModelledYet`), not a PostgreSQL refusal.
  See [Catalog objects](#catalog-objects) for the other kinds.
- **`ALTER INDEX [IF EXISTS] index`** with `RENAME TO name`, one or more of `SET TABLESPACE`,
  `SET (parameter [= value], …)`, `RESET (parameter, …)` and `ALTER [COLUMN] n SET STATISTICS target`,
  or `[NO] DEPENDS ON EXTENSION extension`; and **`ALTER INDEX ALL IN TABLESPACE a [OWNED BY role, …]
  SET TABLESPACE b [NOWAIT]`**. They apply where they are written and fail at that statement, as
  PostgreSQL does: an index that nothing declares (`IF EXISTS` skips it), another kind of relation,
  a parameter the index method does not have, a statistics target below -1, a column that is not an
  expression column (statistics need an expression, not a plain or included column), an extension
  that is not declared (`plpgsql` is, unless dropped). Several actions apply all or none. The index of a
  `PRIMARY KEY` or `UNIQUE` constraint takes parameters, tablespace and an extension dependency;
  renaming it renames the constraint. `DROP EXTENSION` drops the indexes that depend on it, and is
  refused while a constraint's index does. `ALTER COLUMN … TYPE` rebuilds the indexes of the column:
  their statistics targets and extension dependencies are gone, as in PostgreSQL. `generate` writes
  statistics targets and extension dependencies with `ALTER INDEX` after the index, and a change of
  an index's parameters, tablespace, statistics targets or extension dependencies (also those of a
  `PRIMARY KEY` or `UNIQUE` constraint's index) with `ALTER INDEX SET`, `RESET`, `SET TABLESPACE`,
  `ALTER COLUMN n SET STATISTICS` and `[NO] DEPENDS ON EXTENSION`, without rebuilding it; any other
  change still rebuilds. A property of an index built after `COMMIT` with `CONCURRENTLY` is refused
  (`UnsatisfiableOrder`): make the two changes in separate migrations.
  `ALTER INDEX … ATTACH PARTITION` is described under **Partitioned indexes and keys**. Renaming a
  table, view or sequence with `ALTER INDEX`, which PostgreSQL runs, is refused.
- **`DROP INDEX [CONCURRENTLY] [IF EXISTS] index [, …] [CASCADE | RESTRICT]`**. It applies where it
  is written and fails at that statement when an index is not declared or is of another kind; a list
  is all or none, and `IF EXISTS` skips a name that nothing declares. An index of a `PRIMARY KEY` or
  `UNIQUE` constraint is dropped with its constraint only, and a unique index is kept while a foreign
  key needs it, unless the statement ends with `CASCADE`, which drops that foreign key.
  `CONCURRENTLY` refuses a list and `CASCADE`, as PostgreSQL does.
- **Views** with `WITH (security_barrier, security_invoker, check_option)`, `WITH [CASCADED | LOCAL]
  CHECK OPTION`, `RECURSIVE`, `OR REPLACE` (the new query keeps the old columns and may append
  some) and `ALTER VIEW` in every form, column defaults included. `generate` writes the options,
  check option, column defaults and owner of a new view, and changes them in place with `ALTER VIEW
  … SET | RESET (…)`, `SET | DROP DEFAULT` and `OWNER TO`. A query that keeps its columns and
  appends some becomes `CREATE OR REPLACE VIEW` and leaves the views that read it alone; any other
  change drops and creates the view and the views that read it. Temporary views are outside the
  schema. `ALTER VIEW … OWNER TO` records the owner.
- **`DROP [MATERIALIZED] VIEW [IF EXISTS] a, b [CASCADE | RESTRICT]`** and **`DROP TRIGGER name ON
  table`**. They apply where they are written and fail at that statement when the object is not
  declared or is of another kind. A dropped view takes its triggers and comments with it, and is
  refused while a view outside the list reads it, unless `CASCADE` drops the readers too.
- **`DROP TYPE [IF EXISTS] a, b [CASCADE | RESTRICT]`** on enum, composite, range, shell and base
  types that an earlier `CREATE TYPE` declares. `DROP TYPE` is refused (`DependentObject`) while a
  column, composite attribute, constraint, index, view, trigger, default or function uses the type,
  external ones included; `CASCADE` drops the uses that PostgreSQL drops with it.
- **`ALTER TYPE type`** with `RENAME TO`, `RENAME VALUE 'a' TO 'b'`, `ADD VALUE [IF NOT EXISTS]`,
  `ADD`, `DROP`, `ALTER` and `RENAME ATTRIBUTE` (composite types), `OWNER TO`, `SET SCHEMA` and
  `SET (…)` (base types), each on the kinds PostgreSQL allows. A renamed type is renamed wherever it
  is used; a renamed label is renamed in the type and in every literal listed under **Enums** below.
  So to remove a value, create a new type, run
  `ALTER TABLE t ALTER COLUMN c TYPE new USING c::text::new` (dropping a default that uses the old
  type first), then `DROP TYPE old`.
- **`ALTER SEQUENCE [schema.]name OWNED BY [schema.]table.column`**, as `pg_dump` writes it. It
  must follow the `CREATE SEQUENCE` and the `CREATE TABLE` it names and gives the same schema as
  `CREATE SEQUENCE … OWNED BY`. The table must be in the sequence's schema. A sequence that
  already has an owner (from `OWNED BY`, an earlier `ALTER SEQUENCE` or a `serial` column) is an
  error: an owner is never replaced; write `OWNED BY NONE` first.
- **`ALTER SEQUENCE [IF EXISTS] sequence`** with `RENAME TO name`, `OWNER TO role`, or any options of
  `CREATE SEQUENCE` plus `OWNED BY` and `RESTART [[WITH] n]`, in any order, each once, and
  **`DROP SEQUENCE [IF EXISTS] a [, …] [CASCADE | RESTRICT]`**. They apply where they are written.
  Options apply together, change the sequence as PostgreSQL does and are checked as in
  `CREATE SEQUENCE`; `RESTART` changes the position, which is data, so only its value is checked,
  against the new bounds. A renamed sequence is renamed in the defaults and views that use it.
  `IF EXISTS` on a missing sequence does nothing. A drop is refused (`DependentObject`) while a
  default or a view uses the sequence, unless `CASCADE` drops them with it (the default only, not
  its column), and a list applies whole or not at all. `OWNER TO` is refused for a sequence that a
  column owns, as PostgreSQL does; a role name is kept as `postgresql:owner` of the sequence and
  `CURRENT_ROLE`, `CURRENT_USER` and `SESSION_USER` leave it out, and `generate` writes a changed
  owner (a sequence that a column owns has its table's owner). `SET LOGGED | UNLOGGED` and `SET SCHEMA` are accepted too; `SET SCHEMA` only for a
  sequence no column owns (an identity or owned sequence stays in its table's schema, as PostgreSQL
  requires). `generate` writes a persistence change in place (`ALTER SEQUENCE … SET LOGGED |
  UNLOGGED`), and drops and re-creates an unowned sequence that moved schema, with the
  `SequenceDataLoss` warning.
- **`DROP FUNCTION f(type, …) [, …] RESTRICT`**, each function named by its input argument types.
  It is refused (`DependentObject`) while a trigger, default, check, generated column, index or view
  uses the function, unless the dependent is an argument default of a function dropped with it.
  Function bodies are not read. Argument names and modes, `IF EXISTS`, `CASCADE`, and omitting the
  argument types or `RESTRICT` are not supported yet.
- **Session and data statements**, as generated migrations write them, are accepted with no effect
  on the schema: `BEGIN`, `COMMIT`, `LOCK [TABLE] [ONLY] name [*], … [IN mode MODE] [NOWAIT]` (tables and
  views; the cost preview names each relation locked in `SHARE` mode or stronger),
  `CREATE [GLOBAL | LOCAL] TEMPORARY | TEMP TABLE … [ON COMMIT PRESERVE ROWS | DELETE ROWS | DROP]`,
  with the same `USING`, `WITH` and `TABLESPACE` clauses as `CREATE TABLE` (the table lasts until its
  `DROP TABLE`, the `COMMIT` for `ON COMMIT DROP`, or the end of the schema, and is never part of the
  schema; `ON COMMIT DELETE ROWS` empties it at each `COMMIT`), and
  these data statements:
  - `UPDATE [ONLY] t [*] [[AS] a] SET … [FROM item, …] [WHERE …]`;
  - `DELETE FROM [ONLY] t [*] [[AS] a] [USING item, …] [WHERE …]`;
  - `INSERT INTO t [AS a] [(columns)] <query> | VALUES (…), … | DEFAULT VALUES`, with an optional
    `OVERRIDING { SYSTEM | USER } VALUE` before a query or `VALUES`, an optional
    `ON CONFLICT [target] DO NOTHING | DO UPDATE SET … [WHERE …]`, and `DEFAULT` allowed as a value.
    The target is `(column or expression [COLLATE c] [opclass], …) [WHERE …]` or
    `ON CONSTRAINT name`. As in PostgreSQL, a target that no primary key, unique constraint or
    unique index of the table matches is refused;
  - in `SET` and in an `INSERT` column list, a subfield or element (`c.f`, `c[1]`, `c[1:2]`); in
    `SET`, `(a, b) = (…)` and `(a, b) = (SELECT …)`;
  - on `INSERT`, `UPDATE` and `DELETE`, `RETURNING [WITH (OLD AS a, NEW AS b)]` followed by `*`,
    `table.*` or expressions with optional aliases. Its names are the written table (by its alias),
    the `FROM` or `USING` items, and `old` and `new` or their aliases;
  - `MERGE INTO [ONLY] t [[AS] alias] USING source ON condition` with `WHEN MATCHED`,
    `WHEN NOT MATCHED [BY TARGET]` and `WHEN NOT MATCHED BY SOURCE` clauses, their `AND` conditions
    and `UPDATE SET`, `DELETE`, `INSERT` or `DO NOTHING` actions, then `RETURNING`, which also
    reads `merge_action()`. As in PostgreSQL, a `NOT MATCHED` clause sees the source only and a
    `NOT MATCHED BY SOURCE` clause the target only, and a clause after an unconditional one of its
    kind is refused. A `MERGE` with a `DELETE` action is asked about as a statement that deletes
    rows;
  - `UPDATE` and `DELETE … WHERE CURRENT OF cursor` write the current row of a cursor that the
    same file declared and positioned with `FETCH` or `MOVE`. A cursor that is not declared is
    refused (`UndeclaredCursor`). These are refused too (`IncompatibleChange`): a cursor that is
    not on a row or was held from an earlier transaction, a query that cannot update the table,
    and a view as the target;
  - `TRUNCATE [TABLE] [ONLY] t [*] [, …] [RESTART IDENTITY | CONTINUE IDENTITY]
    [CASCADE | RESTRICT]`. As in PostgreSQL, it is refused (`DependentObject`) without `CASCADE`
    when a table outside the list references a listed one.

  Data statements must sit between `BEGIN` and `COMMIT`. The tables and columns they name must
  resolve in the schema at that statement. A view is written as in PostgreSQL: by its
  `INSTEAD OF` trigger, or into its base table when it is automatically updatable; any other write
  to it is refused. An insert through a view fills an omitted column with the view column's
  default first, then the base column's, and is refused, as PostgreSQL refuses it, when that
  default is on a column the view cannot write. A row that fails a view's check option aborts the
  statement when it runs. A `TRUNCATE` of several tables writes each one, a `MERGE` writes by action kind,
  and every flow of a statement, including those of its `WITH` parts, reads the state before the
  statement. Where two flows of one statement can write the same row, the rows and values they
  write are unknown, and fit checks do not pass them. `finalize`,
  `generate` and `rebase` refuse an authored write whose value can never fit its column, such as a
  string longer than its `varchar(n)`, or may be altered without an error, such as a `varchar(255)`
  written into a `varchar(50)`; write the conversion with `CAST` to accept it.
  `PREPARE name [(type, …)] AS statement` (a query or an `INSERT`, `UPDATE`, `DELETE` or
  `MERGE`) checks the names of its statement and has no other effect; `$n` is read only there and
  in a SQL-standard function body, and is refused elsewhere with PostgreSQL's `there is no parameter $n`.
  Array subscripts and slices (`a[1]`, `a[1:2]`, `m[1][2]`) and composite field selection
  (`(expr).field`) are read and typed; a subscript of a type that has none or a field the composite
  type lacks is refused with PostgreSQL's message.
  `EXECUTE` and `CREATE TABLE … AS EXECUTE` of a statement prepared in the same file are read as
  that statement, and `DEALLOCATE` removes its name. A name the file did not prepare or prepared
  twice, wrong arguments and a changed result type are refused as PostgreSQL refuses them. A
  migration may run these statements
  ([What a migration may run](../postgresql-driver/README.md#what-a-migration-may-run)).

- **Cursors** (`DECLARE`, `FETCH`, `MOVE`, `CLOSE`) are followed within a file. A cursor without
  `WITH HOLD` ends with its transaction; a rollback closes the cursors declared in what it undoes.
  Refused as PostgreSQL refuses them: a name already open (`DuplicateCursor`), a name not open
  (`UndeclaredCursor`), a backward direction on a `NO SCROLL` cursor, the locking clauses a
  cursor's options exclude, `DECLARE` without `WITH HOLD` outside a transaction, and `PREPARE
  TRANSACTION` with a `WITH HOLD` cursor declared in it. A migration may run them, except
  `DECLARE … WITH HOLD`. See [Known limits](#known-limits) for cursor positions.

- **`COPY`**, every form, is read by replay, with PostgreSQL's refusals. `COPY … TO` is the query
  it runs. `COPY … FROM` is an insert of values and rows that are not known into the table, or the
  view with an `INSTEAD OF INSERT` trigger: listed columns get a value of their type, the others
  their default, and no rewrite rule applies. `FREEZE` needs a table created, truncated or
  rewritten in the current transaction or savepoint; every `ALTER COLUMN … TYPE` counts as a
  rewrite. The migration driver refuses every `COPY`.

- **Queries** (`SELECT`, with or without a select list or `FROM`; `VALUES`; `TABLE [ONLY] t`; set
  operations and parenthesized queries), in the forms of view queries below. They change nothing: the
  names they read must resolve, and in a migration they sit between `BEGIN` and `COMMIT`.
- **Identity position copy**: generated downs that re-create an identity column
  rename its sequence (`ALTER SEQUENCE table_column_seq RENAME TO name`) and copy its position with
  `SELECT setval('sequence', last_value, is_called) FROM sequence`, between `BEGIN` and `COMMIT`.
  `ALTER SEQUENCE … RENAME TO` of an identity sequence is accepted in any document.

- **Transactions**: `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `ROLLBACK TO` and
  `AND CHAIN`. What a rollback undoes leaves no trace in the schema and has no effect on data. Each
  file has its own transaction. A statement that matches no transaction or savepoint, and a `BEGIN`
  inside a transaction, are refused (`UnmatchedTransaction`). So are `LOCK TABLE`, `SAVEPOINT`, `RELEASE`,
  `ROLLBACK TO` and `AND CHAIN` outside one. What PostgreSQL refuses inside a transaction block
  (`CREATE INDEX CONCURRENTLY`, `CREATE DATABASE`, `ALTER SYSTEM` and the like) is refused there
  (`InTransactionBlock`). After the first transaction that commits, a file holds only concurrent
  index statements, `COMMENT ON INDEX`, `VACUUM`, `ANALYZE`, `CLUSTER`, `REINDEX` and
  `DETACH PARTITION … CONCURRENTLY`
  (`StatementAfterCommit`). Transaction modes are followed: `BEGIN` with modes, `SET TRANSACTION`
  and `SET SESSION CHARACTERISTICS` (for later transactions of the file). A read-only transaction
  refuses structural statements and writes to tables that are not temporary
  (`ReadOnlyTransaction`). `SET TRANSACTION` after a query is refused where PostgreSQL refuses it
  (`InTransactionBlock`). `SET CONSTRAINTS` refuses a constraint that is not declared
  (`UndeclaredConstraint`) or, with `DEFERRED`, not deferrable. `PREPARE TRANSACTION` hides what
  its transaction did until `COMMIT PREPARED` of the same file applies it; `ROLLBACK PREPARED`
  drops it. A transaction that used temporary objects cannot be prepared, and a gid cannot be
  prepared twice (`IncompatibleChange`). Some gids cannot be ended: see
  [Known limits](#known-limits). Limit: in the editor, the names of
  objects (temporary tables excepted) declared in a rolled back part may stay known.
- **Session settings**: `SET`, `RESET` and `SHOW` are checked against PostgreSQL's parameters: an
  unknown name (`UndeclaredParameter`), a value of the wrong type or out of range, and a parameter
  that cannot be changed in a session (`IncompatibleChange`) are refused with PostgreSQL's message.
  `SET standard_conforming_strings` off and `SET transform_null_equals` on are refused
  (`OpaqueStatement`). `SET` lasts to the end of the file, `SET LOCAL` to the end of its
  transaction, and a rollback undoes both. The default transaction modes are followed
  (`default_transaction_read_only` and the like), and `SET transaction_read_only` and the like act
  as `SET TRANSACTION`. `session_replication_role` decides which triggers, rules and foreign-key
  actions fire in data flows and fit checks: under `replica`, only those enabled `REPLICA` or
  `ALWAYS` do, so no foreign key with default triggers is enforced and it runs no action.
  `row_security = off` is accepted; a statement on a table with row security may fail under it.
  `default_tablespace` and `default_table_access_method` apply to later tables, indexes and
  materialized views that write no clause, as PostgreSQL applies them; `SET` of them, of
  `temp_tablespaces` and of `default_text_search_config` refuses a name that does not exist.
  `TimeZone`, `DateStyle` and the like change how values are read and printed: see
  [Session settings](#session-settings). A migration may run `SET LOCAL` and `SHOW`; the driver
  refuses a session `SET` or `RESET`
  ([What a migration may run](../postgresql-driver/README.md#what-a-migration-may-run)).
- **`search_path`** is followed: under `SET search_path TO app, public`, names written without
  schema (relations, types, functions, operators and every other object that lives in a schema) are
  found, and objects created, where PostgreSQL finds and creates them. A name that no schema of the
  path has is undeclared, even when `public` has it; a creation without an existing schema in the
  path is refused (`UndeclaredNamespace`). The editor and the ordering of a schema directory follow
  the path too. Functions and operators are chosen by their number of arguments or the signature
  written; when only the argument types would choose between two schemas, the use is refused
  (`AmbiguousFunctionCall`): write the schema. Its limits are in [Known limits](#known-limits).
- **`set_config`** with constant arguments is `SET` or `SET LOCAL`, the role included. It is refused
  (`OpaqueStatement`, write `SET` instead) with a computed setting name, and, for a setting replay
  reads (the role, `search_path`, the transaction modes and the like), with a computed argument or
  where it may not run exactly once: it must be in the output list of a `SELECT` (or of
  `CREATE TABLE … AS`) without `FROM`, `WHERE`, grouping, `LIMIT`, `OFFSET` or set operation.
- **Maintenance, `DISCARD`, `LOAD` and notifications** are replayed with PostgreSQL's refusals.
  A migration runs `NOTIFY`, `ANALYZE`, `CLUSTER table` and `REINDEX INDEX | TABLE` (not
  `CONCURRENTLY`) in its transaction, and every form of `VACUUM`, `ANALYZE`, `CLUSTER` and
  `REINDEX` after `COMMIT` (except `REINDEX SYSTEM CONCURRENTLY`, which PostgreSQL refuses).
  The driver refuses `CHECKPOINT`, `DISCARD`, `LOAD`, `LISTEN` and `UNLISTEN`
  ([Statements after `COMMIT`](../postgresql-driver/README.md#statements-after-commit)).
  - `VACUUM`, `ANALYZE` and `CHECKPOINT` change nothing. `CLUSTER … USING` sets the clustering
    index (on each partition of a partitioned table), `CLUSTER table` needs one, and
    `REINDEX (TABLESPACE …)` moves the indexes it rebuilds. The cost preview reports `VACUUM FULL`,
    `CLUSTER` and `REINDEX`. The forms PostgreSQL refuses in a transaction block are refused
    there.
  - `DISCARD ALL` closes the cursors, removes the prepared statements, gives every setting and the
    role their start value and drops the temporary objects; in a transaction block it is refused.
    `DISCARD TEMP` drops the temporary objects, which a rollback brings back.
  - `LOAD`, `LISTEN`, `NOTIFY` and `UNLISTEN` change nothing. A `NOTIFY` payload of 8000 bytes
    or more is refused, and so is `PREPARE TRANSACTION` after `LISTEN` or `NOTIFY`, or after
    `UNLISTEN` when the script ran a `LISTEN` before it that was not rolled back. A `pg_notify`
    call or a rule's `NOTIFY` is not seen there.
- `DO` and `CALL` are checked (the language of `DO`; the procedure of `CALL` and its arguments), then
  refused with `OpaqueStatement`: replay cannot read a `DO` body or see a commit inside a procedure.
  Write the statements directly.
- `EXPLAIN`, with every option, is checked as PostgreSQL checks it. Without `ANALYZE` it has no
  effect, except that the arguments of `EXPLAIN EXECUTE` run. With `ANALYZE` it has the effect of
  its statement (`EXPLAIN ANALYZE DECLARE` runs the query and opens no cursor;
  `REFRESH MATERIALIZED VIEW` runs nothing). A migration may run `EXPLAIN` of a statement it may
  run.
- **Not supported yet**: other statements on a temporary table and its foreign keys.
- **`CREATE [UNIQUE] INDEX [CONCURRENTLY] [[IF NOT EXISTS] name] ON table [USING method] (…) [INCLUDE (…)] [NULLS [NOT] DISTINCT] [WITH (…)] [TABLESPACE name] [WHERE …]`**
  on columns or expressions, with `COLLATE`, an operator class with parameters
  (`(col opclass (param = value))`), `ASC | DESC` and `NULLS FIRST | LAST`. Without a name the
  index takes the one PostgreSQL derives (`table_columns_idx`, with its counters and collision
  suffixes), and it is written back named. `NULLS NOT DISTINCT` is kept and written back; `WITH (…)`
  storage parameters are checked against the access method as PostgreSQL does (`fillfactor`,
  `deduplicate_items`, `buffering`, `fastupdate`, `pages_per_range`, …) and those of an extension
  method are recorded as written. A tablespace must be `pg_default` or declared (see "Roles, owners and
  privileges"; `pg_default` is the default and is not kept), and the parameters of an operator class are recorded as written. `ALTER INDEX`
  forms are listed above.
  `method` is one of the built-in access methods `btree` (the default: `USING btree` and no
  `USING` are the same index), `hash`, `gin`, `gist`, `spgist` and `brin`, or `hnsw` and `ivfflat`
  with a declared `vector` extension (see [Extensions](#extensions)). A changed method
  recreates the index. `UNIQUE`, several columns or an ordering that the method does not support
  (for example `UNIQUE` with `hash`) are reported before any migration runs. A term can name a
  built-in operator class after its `COLLATE`, optionally qualified by `pg_catalog`, such as
  `(name text_pattern_ops)` or `USING gin (data jsonb_path_ops)`. A class that PostgreSQL picks
  anyway (`uuid_ops` on a `uuid` column) is the same index as no class. A changed class recreates
  the index, and a class that does not belong to the method is reported. `INCLUDE (column, …)`
  adds plain columns to the index, in the order written; the index stays unique on its terms only.
  Renaming an included column keeps the index, other changes to the list recreate it, and
  `INCLUDE` with `hash`, `gin` or `brin` is reported.
  `CREATE [UNIQUE] INDEX CONCURRENTLY [IF NOT EXISTS] name ON …` builds and drops the index without
  blocking writes (see [Concurrent indexes](#concurrent-indexes)).
- **`CREATE SEQUENCE [IF NOT EXISTS] [schema.]name [option …]`** with `AS smallint | integer | bigint`,
  `INCREMENT [BY]`, `MINVALUE` / `NO MINVALUE`, `MAXVALUE` / `NO MAXVALUE`, `START [WITH]`, `CACHE`,
  `[NO] CYCLE` and `OWNED BY [schema.]table.column | NONE`, in any order, each at most once. The
  owner table must be declared earlier, in the same schema, and be a table. Options that equal
  PostgreSQL's defaults change nothing (`NO MINVALUE NO MAXVALUE CACHE 1`, as `pg_dump` writes
  them, is the same sequence as none). Values PostgreSQL rejects (another `AS` type, `INCREMENT 0`,
  `MINVALUE` not below `MAXVALUE`, a bound outside the type, `START` outside the bounds,
  `CACHE` below 1) are errors naming the option. `CREATE UNLOGGED SEQUENCE` is an unlogged
  sequence, as `SET UNLOGGED` makes it. `CREATE [LOCAL | GLOBAL] TEMPORARY | TEMP SEQUENCE` is kept
  outside the schema, with the temporary tables: the name is read in `pg_temp` first, `DROP SEQUENCE`
  drops it, and it goes with the temporary table that owns it; `ALTER SEQUENCE` on it is refused
  (`UnsupportedTemporaryTable`). `SEQUENCE NAME`, `RESTART` and `LOGGED` are not accepted here, as in PostgreSQL.
  A sequence shares its name space with tables, views and indexes.
- **`DEFAULT nextval('name')`** (also `nextval('name'::regclass)`, `nextval(CAST('name' AS
  regclass))` and `pg_catalog.nextval(…)`, in `CREATE TABLE` and `ALTER TABLE … SET DEFAULT`)
  when the whole default is the call. The sequence must be declared earlier; all spellings are the
  same default. `regclass` is accepted only as the cast of a string literal. `nextval` inside a
  larger expression, a `CHECK`, an index, a generated column or a view, and `currval`, `lastval`
  and `setval` in an expression, are not supported yet.
- **`smallserial`, `serial` and `bigserial`** (also `serial2`, `serial4`, `serial8`) as the type of
  a `CREATE TABLE` column. Each means what PostgreSQL makes of it: a `smallint`, `integer` or
  `bigint` column that is `NOT NULL`, has a `nextval` default, and owns a sequence named
  `<table>_<column>_seq` in the table's schema (shortened as PostgreSQL does; mixed case is kept).
  The model does not record the spelling, so the explicit `CREATE SEQUENCE … OWNED BY` form is the
  same schema. Formatting keeps the spelling you wrote. They are rejected in arrays, casts, other
  type positions and as `pg_catalog.serial`, and with `DEFAULT`, `NULL`, `GENERATED … AS IDENTITY`,
  `GENERATED ALWAYS AS (…)` or a later `ALTER TABLE … SET DEFAULT`. If the derived name equals a
  table, view, index or sequence of the same schema, or another serial column's, the schema is
  refused (`SerialSequenceNameCollision`): declare the sequence and the default explicitly.
- **`CREATE VIEW`** with `SELECT`, `VALUES` and `TABLE` queries: `[schema.]table.*`, `DISTINCT [ON (…)]`,
  joins, `GROUP BY` (with `GROUPING SETS`, `ROLLUP`, `CUBE`) / `HAVING`, `WINDOW` (calls with `OVER` are
  not supported yet), `UNION` / `INTERSECT` / `EXCEPT [ALL | DISTINCT]`, `ORDER BY` (with `USING operator`), `LIMIT` / `OFFSET` / `FETCH`, locking clauses (`FOR UPDATE` and
  the like; `FOR READ ONLY` is not supported yet). `FETCH … ONLY` is written back as `LIMIT`. Joins and compound operands can be parenthesized, as
  `pg_dump` writes them (`FROM (a JOIN b ON …)`, `… UNION (SELECT … LIMIT 1)`); formatting keeps
  only the parentheses that change the meaning. Expressions in view queries can use subqueries:
  scalar `(SELECT …)`, `[NOT] EXISTS (SELECT …)`, `ARRAY(SELECT …)`, `x [NOT] IN (SELECT …)` and `x op ANY | SOME | ALL (SELECT …)`. The
  quantified form with an array, `x = ANY (ARRAY[…])`, works anywhere an expression does (`op` is
  `=`, `<>`, `<`, `<=`, `>` or `>=`); `SOME` is kept as written.
  As in PostgreSQL, subqueries are rejected in `CHECK`, `DEFAULT`, generated columns and index
  expressions and predicates, with a message naming the position. In views, queries and data
  statements (`UPDATE … FROM`, `DELETE … USING`), `FROM` takes `ONLY`, column alias lists,
  `TABLESAMPLE SYSTEM | BERNOULLI`, derived tables (`LATERAL` too, `VALUES` included),
  comma-separated lists, `NATURAL` joins, `USING (…) AS alias`, an alias on a parenthesized join, and
  table functions and `ROWS FROM` (`LATERAL`, `WITH ORDINALITY`, column definition lists),
  with PostgreSQL's names and scopes. What PostgreSQL refuses there is refused with its message: a
  duplicate `FROM` name (`DuplicateRelation`); too many column aliases, a `LATERAL` reference across
  a `RIGHT` or `FULL` join, or an ambiguous reference (`IncompatibleChange`, ambiguity only when
  certain); a name that part of the query cannot see (`UndeclaredTable`). Data checks read `ONLY`,
  alias column lists and derived tables as the tables and queries they stand for; a comma list or
  join may repeat rows unless keys show that each updated row matches once; the rows of
  `TABLESAMPLE`, `LATERAL` and of a derived table that is grouped, limited, compound or a `VALUES`
  list (except `INSERT … SELECT *` from it), of table functions and of `ROWS FROM` are unknown. A
  function's columns come from its definition list, its declared result or a short list of built-ins
  (`generate_series`, `unnest`, `json_each` …); for any other function every column name is accepted.
  A query can start with `WITH [RECURSIVE] name [(column, …)] AS [[NOT] MATERIALIZED] (query)
  [SEARCH …] [CYCLE …] [, …]`, also inside a parenthesized operand or a subquery, and so can
  `INSERT`, `UPDATE`, `DELETE` and `MERGE` (without `RECURSIVE` for `MERGE`, as in PostgreSQL). A
  `FROM` reference to a CTE name reads the CTE, never a table of that name, and adds no dependency;
  the tables read in the CTE bodies do. A CTE sees the ones before it, and all of them with
  `RECURSIVE`. In data migrations, a CTE that is not recursive is read as a derived table of its
  query; the rows and values of a recursive one are unknown. An `INSERT`, `UPDATE`, `DELETE` or
  `MERGE` in a `WITH` writes on the statement's snapshot: the main statement and the later CTEs read
  the state before it. Each such write that deletes, truncates or overwrites is asked about by
  `finalize`, naming its table. A reference to a data-modifying CTE reads its `RETURNING` columns:
  an `UPDATE` or `DELETE` carries the values it writes (`new` in a `DELETE` is NULL), while those of
  an `INSERT` or `MERGE` are unknown. Duplicate CTE names, a column list longer than the query's
  columns, a data-modifying `WITH` in a view or materialized view, a nested one, a CTE read without
  `RETURNING`, and the recursion PostgreSQL refuses are refused with its words.
- **`CREATE MATERIALIZED VIEW [IF NOT EXISTS] name [(…)] AS query [WITH [NO] DATA]`**, with the
  queries of `CREATE VIEW`. Schema files, formatting and code generation accept it (generated code
  reads it as a view). Replay tracks whether the view is populated: `WITH NO DATA` leaves it
  unpopulated, `REFRESH MATERIALIZED VIEW … WITH DATA` populates it, and `REFRESH … WITH NO DATA`
  empties it. A read of an unpopulated view is refused as PostgreSQL refuses it (55000). `diff` and
  `generate` ignore population, as it is data, not schema (`pg_dump` writes `WITH NO DATA`): they
  always create materialized views `WITH DATA`, so they can be read right after a migration, and
  drift checks compare them. `REFRESH MATERIALIZED VIEW [CONCURRENTLY] … [WITH [NO] DATA]` is read as
  a data statement: its names are checked, and `CONCURRENTLY` needs data and a unique index. Schema
  files also take `USING`, `WITH (…)` storage parameters and `TABLESPACE`, and
  `ALTER MATERIALIZED VIEW` (`SET (…)`, `CLUSTER ON`, `SET ACCESS METHOD`, `SET TABLESPACE`,
  `OWNER TO`, `[NO] DEPENDS ON EXTENSION`, the column `SET STATISTICS | STORAGE | COMPRESSION | (…)`,
  `RENAME`, `SET SCHEMA`, `ALL IN TABLESPACE`), checked as PostgreSQL checks them. `generate` writes
  the properties and indexes of a materialized view. When only they change, it changes them in place
  with `ALTER MATERIALIZED VIEW`, `CREATE INDEX`, `DROP INDEX`, `ALTER INDEX` and `COMMENT ON INDEX`;
  after a recreate it writes them again. The PostgreSQL driver reads them from a live database and
  compares them in drift checks. A live index with storage parameters is refused by name, as for
  tables.

**Functions.** `CREATE [OR REPLACE] FUNCTION` in `sql` and `plpgsql`, with `IN`, `OUT` and `INOUT`
arguments and their defaults, `RETURNS` a type, `SETOF` or `TABLE (…)` (or the `OUT` arguments),
`IMMUTABLE`/`STABLE`, `STRICT`, `SECURITY DEFINER`, `[NOT] LEAKPROOF`, `WINDOW`, `SUPPORT`,
`PARALLEL`, `COST`, `ROWS` and `SET` of any parameter (`TO`, `=` or `FROM CURRENT`), in any order.
A parameter name that PostgreSQL does not know is refused with its message; a name with a dot is
accepted. `SET … FROM CURRENT` records the intent, not the session value. `TRANSFORM FOR TYPE` is
checked against the declared transforms (see [Languages, transforms and access methods](#languages-transforms-and-access-methods)). Bodies can be written with dollar quotes, `'…'` or `E'…'`. A function is
identified by its schema, name and input argument types, so overloads coexist. A text body is opaque:
it is compared exactly, whitespace and comments included, and UncutSQL never reads it, so it does not
know which tables or functions a body uses. `VARIADIC` parameters and SQL-standard `RETURN expr` bodies
are read: a `RETURN` body is typed against `RETURNS` (no assignment cast to it is `IncompatibleChange`),
and the objects it uses are tracked as dependents of the function. Renames and `SET SCHEMA` are carried
into the body, and `DROP COLUMN` and `ALTER COLUMN … TYPE` see it. [@uncutsql/postgresql-driver](../postgresql-driver/README.md)
reads them back, with procedures, every option above, `LANGUAGE internal` and `c`, and `BEGIN ATOMIC` bodies. Each function is declared once, with a
signature that no other declaration shares; a later `CREATE OR REPLACE` of the same signature replaces it,
as in PostgreSQL, unless PostgreSQL refuses the replacement (a changed result, input names or routine
kind, or a lost default). Argument and result types are the
built-in types below, [extension types](#extensions), the types you declare, and the pseudo-types where
PostgreSQL accepts them (`void`, `trigger`, `event_trigger`, `record`, `internal`, `cstring`, `any*`);
PostgreSQL ignores modifiers there (`varchar(10)` is `character varying`). Migrations handle functions and procedures (see below), and
a live database with them is read, checked and extracted.

**Procedures.** `CREATE [OR REPLACE] PROCEDURE` takes the arguments (`IN`, `OUT`, `INOUT`, `VARIADIC`, defaults),
`LANGUAGE`, `[EXTERNAL] SECURITY`, `SET`, `TRANSFORM FOR TYPE` and a string body, in any
order, and no `RETURNS`; the options that only make sense for a function (`STRICT`, volatility, `PARALLEL`,
`COST`, `ROWS`, `WINDOW`, `LEAKPROOF`, `SUPPORT`) are refused as PostgreSQL refuses them. A procedure shares its
name space with functions: the same schema, name and input argument types is `DuplicateFunction`, and
`CREATE OR REPLACE` cannot change a function into a procedure or the reverse (`WrongObjectKind`). A call in a
query, or `DROP FUNCTION` of a procedure, is `WrongObjectKind` too. `BEGIN ATOMIC` bodies, `ALTER FUNCTION`,
`ALTER PROCEDURE`, `ALTER ROUTINE` and `DROP FUNCTION | PROCEDURE | ROUTINE` are supported, and migrations
generate and apply them. `CALL`, `DO` and `EXECUTE` are not allowed in a migration.

**Triggers.** `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER` on declared tables and views, with
`BEFORE`, `AFTER` or `INSTEAD OF`, `INSERT`, `UPDATE [OF …]`, `DELETE` and `TRUNCATE`, transition
tables, `FOR EACH ROW` or `STATEMENT`, `WHEN` on `OLD.column` and `NEW.column`, deferral of
constraint triggers, and `EXECUTE FUNCTION` of an earlier declared or external function returning
`trigger`, or of `suppress_redundant_updates_trigger`, `tsvector_update_trigger` or
`tsvector_update_trigger_column`. Combinations PostgreSQL refuses are errors (`InvalidTrigger`).
A trigger name is unique per table or view. Limits:

- a `WHEN` condition changed in the database is found by `@uncutsql/postgresql-driver` through its
  catalog fingerprint, not by comparing it with the schema files;
- function bodies are opaque: the tables a trigger function reads or writes are not tracked, so a
  write that fires an enabled trigger may write every table;
- code generation ignores triggers: a required column that a trigger fills is still required on
  insert unless it declares a default.

`ALTER TRIGGER … RENAME TO`, `[NO] DEPENDS ON EXTENSION`, `DROP TRIGGER`, constraint triggers
`FROM` a table and whole-row `OLD` and `NEW` in `WHEN` are supported (see the list above).

**Aggregates.** `CREATE [OR REPLACE] AGGREGATE` in both syntaxes (the `BASETYPE` form included) with
`SFUNC`, `STYPE`, `FINALFUNC`, `COMBINEFUNC`, serialization, moving-aggregate and `SORTOP` options,
`(*)`, ordered-set (`ORDER BY`) and `HYPOTHETICAL` aggregates, `ALTER AGGREGATE` (`RENAME TO`,
`OWNER TO`, `SET SCHEMA`) and `DROP AGGREGATE`. Each support function must exist with the signature
PostgreSQL requires, and PostgreSQL's option rules are checked. A call of a declared aggregate is
typed by its signature, state type and final function. An aggregate depends on its support functions
and types: dropping one is refused (`DependentObject`) unless `CASCADE` drops the aggregate. In a
data statement a call counts as calls of its support functions, not of the aggregate itself. `diff`
and `generate` create aggregates after their support functions, drop them before, and replace a
changed one with `CREATE OR REPLACE`; only `OWNER TO` is changed in place. The driver does not
manage aggregates.

**Event triggers.** `CREATE EVENT TRIGGER name ON event [WHEN TAG IN (…)] EXECUTE FUNCTION f()`,
`ALTER EVENT TRIGGER` (`ENABLE [REPLICA | ALWAYS]`, `DISABLE`, `OWNER TO`, `RENAME TO`) and
`DROP EVENT TRIGGER [IF EXISTS]`. The event (`ddl_command_start`, `ddl_command_end`, `sql_drop`,
`table_rewrite`, `login`) and the tags are checked as PostgreSQL 18 checks them, and the function
must return `event_trigger`. A function an event trigger runs cannot be dropped without `CASCADE`.
`generate` drops event triggers first and creates them last, so the migration's own statements do not
fire them. Event triggers have no effect on data statements. The driver does not manage them.

**Calls in data statements.** A data statement that runs a routine that is `VOLATILE` (the default)
may write every table. The calls looked at are all the statement runs, not only those it contains:
the queries of the views it reads or writes through, the defaults it fills, the generated columns,
`CHECK` constraints and domain `CHECK` constraints it evaluates, foreign-key actions, the policies
that apply, the rule actions, and the support functions of an aggregate. This holds for a string
body and a `BEGIN ATOMIC` body alike. `IMMUTABLE` and `STABLE` routines keep the narrower flows.
`CALL` and `DO` stay opaque statements, and migrations refuse them.

**Types.** The built-in types `smallint`, `integer`, `bigint`, `real`, `double precision`,
`numeric`, `boolean`, `text`, `character varying`, `character`, `bytea`, `uuid`, `json`,
`jsonb`, `date`, `time`, `timestamp` (with or without time zone), `interval`, `tsvector`, the six
range types (`int4range`, `int8range`, `numrange`, `tsrange`, `tstzrange`, `daterange`) and the six
multirange types (`int4multirange`, …), under their usual aliases (`int`, `int8`, `varchar`,
`timestamptz`, …), and arrays of them. Every other type that PostgreSQL 18 accepts as a column
type is read too: `interval` with fields and precision, `numeric` with a negative scale,
`national character`, `bpchar`, `"char"`, `name`, `money`, `bit` and `bit varying`, the geometric,
network and text search types, `xml`, `jsonpath`, `oid` and the `reg*` types, `xid`, `xid8`,
`cid`, `tid`, `pg_lsn`, the snapshot types and the row types of the system catalogs, in their
`pg_catalog`-qualified and quoted spellings (`"int4"`). Pseudo-types (`record`, `cstring`, …) are
refused as column types (`InvalidDataType`), as PostgreSQL refuses them. `CREATE FUNCTION`
parameters and results may be written `table.column%TYPE`. Range, multirange and `tsvector`
columns generate as `string`, as do the other new types except `interval`, `oid`, `point`, `circle` and
arrays, which `pg` returns as numbers or objects and which need a column override. Their values are
not interpreted, so a data migration that writes them asks for a decision. Typed constants
(`interval '1 day'`, `date '2024-01-01'`, `point '(1,2)'`) and casts to every one of these types
are read; a cast PostgreSQL has no entry for is `IncompatibleChange`. The types of a declared extension, such as `citext`,
`hstore` or `vector(1536)`, are described under [Extensions](#extensions).

**Enums.** `CREATE TYPE … AS ENUM`, `ALTER TYPE … ADD VALUE [BEFORE | AFTER]` after it, and
`DECLARE EXTERNAL TYPE schema.name AS ENUM (…)` for an enum that another tool owns. Columns, casts,
function signatures and external columns can use them and their arrays; a type must be declared
before the statements that use it (external ones in any order). Migrations are described under
[Enum migrations](#enum-migrations). Errors: `UndeclaredType`, `DuplicateType` (also an enum
named like a table or view of its schema, or like a type of an extension in it), `ShadowedTypeName`
(an unqualified enum named like a `pg_catalog` type), `DuplicateEnumValue`, `InvalidEnumValue` (a
label over 63 bytes) and `UnknownEnumValue`.

**Composite and shell types.** `CREATE TYPE name AS (attribute type [COLLATE c], …)` (the empty list
included) and `CREATE TYPE name` (a shell type) are read and replayed. A composite type can be the
type of a column, an attribute, a cast or a function signature, alone or as an array; a type must be
declared before the statements that use it, and a shell type is not a complete type
(`UndeclaredType`: `type "s" is only a shell`). `DROP TYPE [IF EXISTS] a, b [CASCADE | RESTRICT]`
drops enums, composite and shell types; a column, a composite type's attribute or a function that
uses the type is `DependentObject`, and `CASCADE` drops the columns, functions and attributes that do.
A name that a type, a table or a view already holds is `DuplicateType`, with PostgreSQL's message.
`generate` creates composite and shell types before the tables, after the types they use, and drops
removed ones after the tables. Typed tables (`CREATE TABLE … OF type`) are written too. A changed
composite type is written in place with `ALTER TYPE` (attributes, owner, schema); a type or attribute
rename is asked as a decision; any other change is `UnsupportedTypeChange`.

**Range types.** `CREATE TYPE name AS RANGE (SUBTYPE = …, SUBTYPE_OPCLASS = …, COLLATION = …,
CANONICAL = …, SUBTYPE_DIFF = …, MULTIRANGE_TYPE_NAME = …)` completes a shell type of the name, with
PostgreSQL's checks and messages. Its multirange type is named as PostgreSQL derives it: the first
`range` in the name becomes `multirange`, or `_multirange` is appended when there is none, unless
`MULTIRANGE_TYPE_NAME` names it. The range has the constructors `range(low, high)`,
`range(low, high, flags)`, `multirange()`, `multirange(range)` and `multirange(VARIADIC range[])`.
`DROP TYPE` of a range drops its multirange type, which cannot be dropped alone. `generate` writes range
types after the types they use; a `CANONICAL` or `SUBTYPE_DIFF` function outside `pg_catalog` is refused
at write time. A change to an existing range type's subtype, options or name is `UnsupportedTypeChange`.

**Base types.** `CREATE TYPE name (INPUT = f, OUTPUT = g, …)` completes the shell type `CREATE TYPE name`
with any property PostgreSQL 18 accepts (`RECEIVE`, `SEND`, `TYPMOD_IN`, `TYPMOD_OUT`, `ANALYZE`,
`SUBSCRIPT`, `INTERNALLENGTH`, `PASSEDBYVALUE`, `ALIGNMENT`, `STORAGE`, `LIKE`, `CATEGORY`,
`PREFERRED`, `DEFAULT`, `ELEMENT`, `DELIMITER`, `COLLATABLE`). The functions must exist with the
signatures PostgreSQL requires: declare them with `DECLARE EXTERNAL FUNCTION`, which accepts
pseudo-types such as `cstring` and `internal`, and keep them in a schema the document does not
manage. An unknown or repeated property is a syntax error (PostgreSQL ignores an unknown one with a
warning), and the checks of PostgreSQL's `DefineType` are replayed, with its messages. `generate`
writes the shell type, the external declarations, then the type. A change to an existing base type is
`UnsupportedTypeChange` for now.

**Collations.** `CREATE COLLATION [IF NOT EXISTS] name (LOCALE | LC_COLLATE | LC_CTYPE | PROVIDER |
DETERMINISTIC | RULES | VERSION = …)`, `CREATE COLLATION … FROM existing`, `ALTER COLLATION … REFRESH
VERSION | RENAME TO | OWNER TO | SET SCHEMA` and `DROP COLLATION [IF EXISTS] … [CASCADE | RESTRICT]` are
read and replayed. A `COLLATE` name in a column, a composite attribute, an index term or an expression
is a collation you declared, a predefined one (`default`, `C`, `POSIX`, `ucs_basic`, `unicode`,
`pg_c_utf8`, `pg_unicode_fast`) or one the host provides (`en_US`, `und-x-icu`), which is kept as
written and not checked. A name qualified with a schema you manage must be declared first
(`UndeclaredCollation`); `COLLATE` on a type that takes none is `InvalidDataType`. Other errors:
`DuplicateCollation`, and `DependentObject` for a collation that a column, attribute, index, domain, range type or
expression uses when you drop, rename or move it. `generate` creates collations first and drops them
last. An owner change, and a rename or schema change of an unused collation, is `ALTER COLLATION`. Any other change (provider, locale,
`LC_COLLATE`, `LC_CTYPE`, determinism, rules, version, source) is `UnsupportedCollationChange` when the
before model has a user of the collation; otherwise the collation is dropped and created again.

**Domains.** `CREATE DOMAIN name [AS] type [COLLATE c] [DEFAULT expr] [[CONSTRAINT n] CHECK (…) | NOT NULL | NULL …]`,
`ALTER DOMAIN … SET | DROP DEFAULT | SET | DROP NOT NULL | ADD [CONSTRAINT n] CHECK (…) [NOT VALID] | ADD NOT NULL |
DROP CONSTRAINT [IF EXISTS] n [CASCADE | RESTRICT] | RENAME CONSTRAINT | VALIDATE CONSTRAINT | OWNER TO | RENAME TO |
SET SCHEMA` and `DROP DOMAIN [IF EXISTS] … [CASCADE | RESTRICT]` are read and replayed, with the constraint names
PostgreSQL derives (`d_check`, `d_check1`, `d_not_null`). A domain is a column, attribute, cast and function
signature type; it is typed as its base type, and a column default wins over the domain default. Errors:
`IncompatibleChange` for what PostgreSQL refuses in a definition (`NULL` with `NOT NULL`, two defaults, a column
reference), `DuplicateConstraintName`, `UndeclaredConstraint`, `DuplicateType`, `WrongObjectKind` and
`DependentObject`. `diff` and `generate` write domains: created after the types they use and before the tables,
dropped after the tables, and changed with `ALTER DOMAIN` (default, `NOT NULL`, constraints, `NOT VALID` and
`VALIDATE`, owner). A changed base type, or a changed collation of a domain that a column or another object uses, is
`UnsupportedTypeChange`; a domain that nothing uses is dropped and created again. Code generation types a domain
column as its base type; the domain's `CHECK` is not translated.

`UnknownEnumValue` reports a string that PostgreSQL would read as a label and refuse: after `BEFORE`
or `AFTER`; in a column default; in a cast to the enum or its array (`'a'::status`,
`'{a,b}'::status[]`, `ARRAY['a']::status[]`); and compared with a column of the enum by `=`, `<>`,
`<`, `<=`, `>`, `>=`, `IN (…)` or `= ANY (ARRAY[…])` in a `CHECK` constraint, an index, a view query
or a trigger `WHEN` condition. An index on an enum column can name `enum_ops` with `btree` or `hash`.

Limits:

- Code generation types enum columns as the union of their labels. Enum arrays have no semantic
  domain yet: they are opaque and need a column override.
- Literals in other positions are not checked, nor are function bodies.
- Comparing two different enums, or an enum with `text`, is not reported: the migration fails in
  PostgreSQL. This includes `column = ANY (ARRAY['a'])`, which needs casts
  (`ARRAY['a'::status]`) even with known labels.

**Expressions.** Every PostgreSQL 18 expression form is read, typed as PostgreSQL types it and
written back canonically, wherever an expression is allowed: the lexical forms (`U&'…'` with
`UESCAPE`, `E'…'`, `B'…'`, `X'…'`, dollar quotes, digit separators, `0x`, `0o` and `0b` numbers),
every operator (arithmetic, comparison, string and pattern matching, bit string, geometric,
network address, text search, JSON, array and range, `OPERATOR(schema.op)`), `ROW(…)`, array
constructors and subscripts, field selection, `AT TIME ZONE`, `COLLATE`, row and array comparisons,
the special-syntax functions (`EXTRACT`, `SUBSTRING`, `OVERLAY`, `POSITION`, `TRIM`, `NORMALIZE`,
`COALESCE`, `GREATEST`, `CURRENT_*` and the like), aggregate and window calls with `FILTER`, `OVER`
and `WITHIN GROUP`, SQL/JSON (`JSON_OBJECT`, `JSON_ARRAY`, `JSON_VALUE`, `JSON_QUERY`,
`JSON_EXISTS`, `JSON_TABLE`, `IS JSON`, and the others) and XML (`XMLELEMENT`, `XMLTABLE`,
`XMLEXISTS`, `IS DOCUMENT`, and the others). Signatures come from PostgreSQL 18.7's `pg_catalog`.
A call or operator with no matching signature is `UndeclaredFunction`, an ambiguous one
`AmbiguousFunctionCall`, and `COLLATE` on a type that is not collatable `InvalidDataType`, with
PostgreSQL's messages. A view or materialized view column is typed, so its type is no longer
unknown; one that cannot be typed is not supported yet, with the hint to add a cast. In a data
migration a value that cannot be computed statically is opaque, and a fit check never passes
because a form is unknown.

Known limit: host collations, such as the ICU and libc locales `initdb` imports (`en_US`,
`und-x-icu`), are kept as written and not checked against the server.

**Not supported yet** (rejected with a message naming the form): other forms of temporary tables
(see **Session and data statements** above), access methods and operator classes that no extension of
the list or declaration of yours provides (such as `rum` without `CREATE ACCESS METHOD`). The
statements that replay refuses on purpose and the limits of the model are in
[Known limits](#known-limits).

Unquoted names are folded to lower case, as PostgreSQL does. Unqualified names belong to
`public`.

**Changes that can break existing schema files.** A named role in an owner, `AUTHORIZATION`, a
policy or a user mapping, and a tablespace other than `pg_default`, were recorded as written and must
now be declared (`UndeclaredRole`, `UndeclaredTablespace`). Owners and privileges set outside the
files are now differences: `apply` reports them as drift and `adopt` compares them. See
[Roles, owners and privileges](#roles-owners-and-privileges).

`DEFAULT nextval('s')` without an earlier
`CREATE SEQUENCE s` was accepted and is now an error (`UndeclaredSequence`): declare the sequence
before the table. `DEFAULT currval(…)`, `lastval()` and `setval(…)` were accepted and are now
errors (`UnsupportedSequenceFunction`). Migrations handle sequences; checking a live database
against a schema with sequences does not yet.

Function calls in defaults, `CHECK` constraints, generated columns, index expressions and
predicates, views and argument defaults now resolve. An unqualified call to a name that is neither
built-in nor declared (for example `DEFAULT uuid_generate_v4()` without a declared extension), and a
qualified call to an undeclared function (`DEFAULT app.f()`), were accepted and are now errors
(`UndeclaredFunction`): declare the function before the object that calls it. A call to a name
that is both built-in and declared in `public` is an `AmbiguousFunctionCall`: write
`public.f(…)` or `pg_catalog.f(…)`. Functions called from an index expression, an index predicate
or a stored generated column must be `IMMUTABLE` (`FunctionNotImmutable`); a virtual generated
column cannot call a user function (`UserFunctionInVirtualColumn`); a set-returning function
(`SetReturningFunctionCall`) or a trigger function (`TriggerFunctionCall`) cannot be called in
these expressions.

Foreign key targets and the relations that views read now resolve. A `REFERENCES` to a table
that no `CREATE TABLE` or `DECLARE EXTERNAL TABLE` declares, or a `FROM` item that names no
declared table, view, sequence or external table, was accepted and is now an error
(`UndeclaredTable`). A listed referenced column that the target does not declare is
`UndeclaredColumn`. Declare the target, or declare it as external; this includes system catalogs
that a view reads (`DECLARE EXTERNAL TABLE pg_catalog.pg_class (…)`). Declaration order does not
matter, and column references inside view queries are not checked. If a migration lock written by
an earlier version holds such a reference, the next `generate` fails with the same error, even
after the files declare the target.

An index on a column whose default operator class comes from an extension, such as
`USING gist (id)` on an `integer` column without `btree_gist`, was accepted and is now an error
(`UndeclaredOperatorClass`): declare the extension. `enum_ops` on a `btree` or `hash` index of a
column that is not an enum was accepted and is now an error.

An index on a column that its table does not have was accepted and is now an error
(`UndeclaredColumn`), as in PostgreSQL.

### Roles, owners and privileges

Your schema describes one database. Owners, privileges and default privileges of its objects are part
of it: `generate` writes their changes. Roles, databases and tablespaces belong to the server, around
the database: UncutSQL checks them, and `generate` never creates, changes or drops them. What is not
checked is in [Known limits](#known-limits).

#### External roles, databases and tablespaces

```sql
DECLARE EXTERNAL ROLE app_owner;
DECLARE EXTERNAL DATABASE app;
DECLARE EXTERNAL TABLESPACE fast_disk;

CREATE TABLE events (id bigint PRIMARY KEY) TABLESPACE fast_disk;
ALTER TABLE events OWNER TO app_owner;
```

A declaration names a role, a database or a tablespace that each environment provides before the
first migration. `apply` checks that each exists, by name. A declaration carries only the name:
`WITH`, `LOGIN`, `PASSWORD`, `IN ROLE`, `OWNER`, `TEMPLATE`, `ENCODING`, `LOCATION` and
`IF NOT EXISTS` are refused. A role cannot be named `public` or `none` or start with `pg_`, and a
tablespace cannot start with `pg_`, as in PostgreSQL. Declaring a name twice is `DuplicateExternal`.

A named role must be declared, or be one of PostgreSQL 18.7's predefined roles
(`pg_database_owner`, `pg_read_all_data`, `pg_monitor`, …), or be created by an earlier statement of
the migrations. Schema files are replayed alone, so a role they name must be predefined or declared;
a role that a migration creates can be named only by the migrations. This holds
wherever a role is named: owners, `AUTHORIZATION`, `ALL IN TABLESPACE … OWNED BY`, grantees,
`FOR ROLE`, `REASSIGN OWNED`, `DROP OWNED`, membership, a policy `TO` list and a user mapping `FOR`.
Otherwise it is `UndeclaredRole` (`role "x" does not exist`). `CURRENT_USER`, `CURRENT_ROLE`,
`SESSION_USER` and `USER` need no declaration. `PUBLIC` is accepted as a grantee, in a policy and in
a user mapping. `none` is refused (`role name "none" is reserved`). A role declared in another file of
the project is not reported while you edit one file.

A tablespace other than `pg_default` and `pg_global`, in `CREATE TABLE`, `CREATE INDEX`,
`CREATE MATERIALIZED VIEW`, `USING INDEX TABLESPACE`, `SET TABLESPACE`, `ALL IN TABLESPACE` or
`CREATE DATABASE`, must be declared, or be created by an earlier statement of the migrations. A schema
file cannot create one, so it must be declared. Otherwise it is
`UndeclaredTablespace` (`tablespace "x" does not exist`), also not reported while you edit one file
when another file may declare it. `pg_global` is refused for a table, an index or a materialized view
(`only shared relations can be placed in pg_global tablespace`) and for `ALL IN TABLESPACE`, in or
out (`cannot move relations in to or out of pg_global tablespace`). A partition written without
`TABLESPACE` takes the tablespace of its parent, as in PostgreSQL.

#### Owners

```sql
DECLARE EXTERNAL ROLE app_owner;
DECLARE EXTERNAL ROLE former_owner;

CREATE SCHEMA billing AUTHORIZATION app_owner;
CREATE TABLE billing.invoices (id bigint PRIMARY KEY);
ALTER TABLE billing.invoices OWNER TO former_owner;
REASSIGN OWNED BY former_owner TO app_owner;
```

`OWNER TO` of every kind that PostgreSQL gives an owner, and `CREATE SCHEMA … AUTHORIZATION`, record
the owner. An object without a written owner, or owned by `CURRENT_USER`, belongs to the role that
runs the migrations. `generate` writes `OWNER TO` for a changed owner (`CURRENT_USER` when you remove
it) and again for an object it drops and creates.

`CREATE SCHEMA AUTHORIZATION role` without a name names the schema after the role. With
`CURRENT_USER`, `CURRENT_ROLE` or `SESSION_USER` it is `OpaqueStatement`, because the name differs by
environment: write `CREATE SCHEMA name AUTHORIZATION CURRENT_USER`.

`REASSIGN OWNED BY role, … TO role` gives the new role everything the listed roles own, with the owned
sequences, extensions and access lists following. Privileges granted to the old roles, default
privileges, policies, user mappings and memberships stay. `REASSIGN OWNED BY CURRENT_USER` also takes
the objects without a written owner (not the `public` schema).

`DROP OWNED BY role, … [CASCADE | RESTRICT]` drops the objects, extensions and user mappings the
listed roles own. It then removes the privileges and default privileges granted to them, takes them
out of policies (a policy left without role goes) and drops the memberships they granted. Databases,
tablespaces and subscriptions stay, as do privileges granted by a role other than the object's owner.
Without `CASCADE` it is refused when something else depends on what goes. Dropped tables and columns
ask the loss questions of `DROP TABLE`.

Both act on the files loaded before them. `generate` writes their result as `OWNER TO`, `REVOKE` and
`DROP` statements, and a migration you write may run them itself. A schema file where one reaches a
database or tablespace is `UnmanagedClusterObject`.

#### Privileges

```sql
DECLARE EXTERNAL ROLE app_reader;

CREATE TABLE accounts (id bigint PRIMARY KEY, email text, secret text);
GRANT SELECT (id, email) ON accounts TO app_reader;
GRANT INSERT ON accounts TO app_reader WITH GRANT OPTION;
REVOKE GRANT OPTION FOR INSERT ON accounts FROM app_reader;
GRANT USAGE ON SCHEMA public TO app_reader;
```

`GRANT` and `REVOKE` are checked, with PostgreSQL's refusals, on tables, views, materialized views,
foreign tables and their columns, sequences, functions, procedures, routines, types, domains,
schemas, languages, foreign data wrappers, servers and `ALL … IN SCHEMA`, with `ALL PRIVILEGES`,
`WITH GRANT OPTION`, `GRANT OPTION FOR`, `GRANTED BY`, `CASCADE` and `RESTRICT`. `GRANT` as a
`CREATE SCHEMA` element is applied after the other elements. Built-in objects and those of a declared
extension are accepted. An external or unmanaged object is `ExternalObjectPrivilege`.
`ALL … IN SCHEMA` covers what the schema holds at that statement: with several documents, those
loaded before it.

The model lists each object whose privileges are not PostgreSQL's default, so a `GRANT` then a
`REVOKE` back to the default leaves nothing. Renames and owner changes move the privileges, and
`DROP ROLE` is refused for a role they name. `generate` writes the `REVOKE` and `GRANT` statements
that reach the wanted lists, after the objects and their comments. An object it drops and creates
again (a recreated function, view or table, a column added again) gets its owner and privileges again.
It refuses a list that holds a grant made by a role other than the owner (after a
[role switch](#roles-databases-and-tablespaces-in-migrations)), because a migration grants as the
owner.

`GRANT` and `REVOKE ON DATABASE`, `TABLESPACE` and `PARAMETER` are about the server: see
[below](#roles-databases-and-tablespaces-in-migrations).

#### Default privileges

```sql
DECLARE EXTERNAL ROLE app_reader;

CREATE SCHEMA app;
ALTER DEFAULT PRIVILEGES FOR ROLE CURRENT_USER IN SCHEMA app GRANT SELECT ON TABLES TO app_reader;
CREATE TABLE app.products (id bigint PRIMARY KEY);
```

`ALTER DEFAULT PRIVILEGES` is checked, with PostgreSQL's refusals, on `TABLES`, `SEQUENCES`,
`FUNCTIONS`, `ROUTINES`, `TYPES`, `SCHEMAS` and `LARGE OBJECTS`. The model holds one entry per role,
schema and object kind, as `pg_default_acl` does. Objects created afterwards get these privileges:
those of the entries of the role that owns them at their creation. In a schema split over several
documents, the statement applies to the objects of the documents loaded after it.

A migration that `generate` writes changes default privileges before the objects they affect, then
writes the `GRANT` and `REVOKE` a new object needs to reach its declared privileges. Write
`FOR ROLE CURRENT_USER`, or no `FOR ROLE`, for what the migrations create.

#### Roles, databases and tablespaces in migrations

```sql
CREATE ROLE reporting NOLOGIN;
CREATE ROLE analyst LOGIN;
GRANT reporting TO analyst;
ALTER ROLE analyst SET statement_timeout = '30s';
COMMENT ON ROLE reporting IS 'Read-only access';
CREATE DATABASE archive;
GRANT CONNECT ON DATABASE archive TO reporting;
```

These statements change the server around your database. They go in a migration you write: a schema
file that holds one is refused (`UnmanagedClusterObject`). Replay checks them with PostgreSQL's
refusals, such as `DuplicateRole`, `DuplicateDatabase`, `DependentObject` for a role that still owns
something or holds a privilege, `cannot drop a template database`,
`parameter "x" cannot be changed` or `grantor must be current user`.

- `CREATE`, `ALTER`, `RENAME` and `DROP ROLE | USER | GROUP`, membership `GRANT` and `REVOKE`, and
  `ALTER GROUP`. In the migrations, a created role needs no declaration. A rename follows every
  reference. Passwords are never kept in the model.
  - A role that the schema files name (an owner, a grantee, a policy or default privileges) is
    created outside the migrations and declared with `DECLARE EXTERNAL ROLE`. Declaring a role that a
    migration creates is `DuplicateRole`, because the declaration is also in force when the
    migrations are replayed. `generate` writes the `REVOKE` of a grant that the schema files do not
    hold, so a grant made by hand-written SQL to a role the migrations create does not last.
- `ALTER ROLE … SET | RESET`, also `ALL` and `IN DATABASE`. An unknown parameter is
  `UndeclaredParameter`. `IN DATABASE` accepts `postgres`, `template0`, `template1`, created and
  declared databases (declare the one you migrate); otherwise it is `UndeclaredDatabase`.
- `CREATE`, `ALTER` and `DROP DATABASE` and `TABLESPACE`, and `ALTER SYSTEM SET | RESET`.
- `GRANT` and `REVOKE ON DATABASE`, `TABLESPACE` and `PARAMETER`. Of a database or tablespace your
  statements did not create, and of a parameter, only what they grant is known.
- `COMMENT ON` and `SECURITY LABEL ON` roles, databases and tablespaces. `IS NULL`, or `''` for a
  comment, removes it.

`apply` runs role statements and membership, `ALTER DATABASE` except `SET TABLESPACE`,
`ALTER TABLESPACE`, and grants and comments on these objects. It refuses, before running anything,
`CREATE` and `DROP DATABASE`, `ALTER DATABASE … SET TABLESPACE`, `CREATE` and `DROP TABLESPACE` and
`ALTER SYSTEM`. `compact` refuses a range of migrations that holds any of these statements.

**Role switches.** `SET [SESSION | LOCAL] ROLE`, `SET [SESSION | LOCAL] SESSION AUTHORIZATION` and
their `RESET` forms, also written through the parameters `role` and `session_authorization`, are
followed within each file, as PostgreSQL does: `CURRENT_USER` and
`SESSION_USER` then name the switched role, and it owns what is created afterwards, as do the
elements of `CREATE SCHEMA … AUTHORIZATION`. `LOCAL` lasts until `COMMIT` and has no effect outside
`BEGIN`. The role must exist, and the current role and session user cannot be dropped or renamed.
After a switch, `GRANTED BY` accepts the current role only. A role that the migrations created without
`SUPERUSER` grants and revokes as itself where it holds a grant option and is not a member of the
owner; revoking that option then needs `CASCADE`. It is also the grantor of the memberships it writes
and the admin member of the roles it creates. `apply` refuses role switches: a migration runs as one
role.

#### Large objects

```sql
ALTER DEFAULT PRIVILEGES REVOKE ALL ON LARGE OBJECTS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES GRANT SELECT ON LARGE OBJECTS TO pg_read_all_data;
```

Large objects are data. `ALTER LARGE OBJECT`, and `GRANT`, `REVOKE`, `COMMENT ON` and
`SECURITY LABEL ON LARGE OBJECT`, are refused with `OpaqueStatement` (`large objects are data: change
them from the application, not from a migration`), after their role names are checked. Default
privileges on large objects name no object: they are recorded, compared and written like the others.

### Extensions

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
CREATE EXTENSION "uuid-ossp";
DECLARE EXTERNAL EXTENSION citext WITH SCHEMA extensions;
```

Schema files can declare extensions, and formatting keeps them as written. A declared extension
makes its types, functions, index access methods and operator classes usable (see below).

Migrations handle extensions declared with `CREATE EXTENSION`, and never touch external ones:

- A new extension is created with `CREATE EXTENSION name SCHEMA s [VERSION 'v']`, after new
  schemas and before everything else. A removed one is dropped with `DROP EXTENSION name`, after
  all other drops. Neither uses `IF NOT EXISTS` or `CASCADE`, so the migration fails if the server
  disagrees. A down migration recreates an unpinned extension at the server's default version.
- A changed or newly pinned `VERSION` runs `ALTER EXTENSION name UPDATE TO 'v'`. It has no down
  migration. Removing a pin changes nothing.
- Moving an extension to another schema runs `ALTER EXTENSION name SET SCHEMA schema`; its members
  and what its catalog provides follow without statements of their own. A catalog extension known
  not to be relocatable is refused when planning (`UnsupportedExtensionChange`); for one the catalog
  does not list, PostgreSQL decides at run time.
- Membership (`ALTER EXTENSION name ADD | DROP object`) is written after the object and the
  extension exist, and a change of it never rebuilds the object. A removed extension with its
  members is only `DROP EXTENSION`; a member kept free is released with `ALTER EXTENSION … DROP`
  first. `CASCADE` is never written.

- Supported extensions: `btree_gin`, `btree_gist`, `citext`, `fuzzystrmatch`, `hstore`,
  `pg_stat_statements`, `pg_trgm`, `pgcrypto`, `pgstattuple`, `uuid-ossp` and `vector`. Any other
  extension is accepted and recorded, and provides nothing: declare its objects with
  `DECLARE EXTERNAL`. `CREATE EXTENSION … CASCADE` declares the required extensions of a listed
  one. `plpgsql` is present by default and can be dropped
  with `DROP EXTENSION plpgsql`; `CREATE EXTENSION plpgsql` while it is present is refused.
- The procedural languages `plperl`, `plperlu`, `plpython3u`, `pltcl` and `pltclu` are supported.
  Like `plpgsql` they are installed in `pg_catalog`, recorded and generated without `SCHEMA`, and
  `CREATE EXTENSION … SCHEMA s` naming another schema is refused as PostgreSQL refuses it (with
  `CASCADE` PostgreSQL ignores the schema, and so does UncutSQL).
- `CREATE EXTENSION` without `SCHEMA` puts the extension in `public`. Its schema must be `public`
  or created earlier (`UndeclaredNamespace`). For an extension that another tool installs, use
  `DECLARE EXTERNAL EXTENSION`, whose schema is required (except for the extensions installed in
  `pg_catalog`) and must not be `public` or a schema the
  files create (`ExternalInManagedNamespace`).
- Each extension is declared once (`DuplicateExtension`, `DuplicateExternal`).
- `CREATE EXTENSION … CASCADE` declares the catalog's required extensions in the same schema, and
  `DROP EXTENSION … CASCADE` drops what depends on it. `FROM old_version` is a parse error, as in
  PostgreSQL 18. For an extension the catalog does not list, declare each required extension with its
  own `CREATE EXTENSION`: the server refuses the migration otherwise.

**Extension indexes.** Indexes can use the access methods `hnsw` and `ivfflat` of `vector` and the
operator classes of the supported extensions.

```sql
CREATE EXTENSION pg_trgm;
CREATE EXTENSION btree_gist;
CREATE EXTENSION vector;
CREATE TABLE posts (id integer, title text, embedding vector(1536));
CREATE INDEX posts_title ON posts USING gin (title gin_trgm_ops);
CREATE INDEX posts_id ON posts USING gist (id);
CREATE INDEX posts_embedding ON posts USING hnsw (embedding vector_cosine_ops);
```

- The extension must be declared before the index. Otherwise you get `UndeclaredIndexMethod`
  ("USING hnsw requires extension vector; declare it with CREATE EXTENSION vector") or
  `UndeclaredOperatorClass`.
- An unqualified class needs its extension in `public`. Otherwise qualify it with the extension's
  schema (`extensions.gin_trgm_ops`). A class must belong to the index's access method.
- The default class of a declared extension applies without being written, as `btree_gist` does for
  `integer` under `gist`. Writing it on a column gives the same index.
- Class parameters (`gist_trgm_ops(siglen = 32)`) are not supported yet.
- `UNIQUE`, several columns, ordering and `INCLUDE` are not checked for `hnsw` and `ivfflat`: the
  server reports them when it runs the statement. The `vector` entries have not been checked
  against a server with pgvector.

**Extension types.** The types of the supported extensions can be used anywhere a type goes:
columns, arrays (`citext[]`), casts (`'x'::citext`), function arguments and results, and external
declarations.

```sql
CREATE EXTENSION citext;
CREATE EXTENSION vector;
DECLARE EXTERNAL EXTENSION hstore SCHEMA extensions;
CREATE TABLE documents (
  email citext NOT NULL,
  tags public.citext[],
  attributes extensions.hstore,
  embedding vector(1536)
);
```

- The extension must be declared before the statement that uses its type, by `CREATE EXTENSION`
  or `DECLARE EXTERNAL EXTENSION`. Otherwise you get `UndeclaredType`, for example "Type citext is
  provided by extension citext, which no CREATE EXTENSION or DECLARE EXTERNAL EXTENSION declares".
- An unqualified type needs its extension in `public`. Otherwise qualify it with the extension's
  schema: "Type citext: extension citext is in schema extensions; write extensions.citext".
  `public.citext` and `citext` are the same type. Generated files write the qualifier only
  outside `public`, as `pg_dump` does.
- Modifiers follow the extension. `citext` and `hstore` take none ("citext without type
  modifiers"). `vector`, `halfvec` and `sparsevec` take an optional dimension count ("vector with
  one positive integer modifier"), up to 16,000 for `vector` and `halfvec`. `vector(1536)` and
  `vector(768)` are different types.
- Code generation sees these columns as opaque, with the warning `postgresql.type.opaque` naming
  the type (`public.citext`). Map them with a per-column override in the mapper profile.
- Adding or changing a pgvector dimension modifier asks how to handle values that do not fit.
  For scalar columns, you can accept failure or supply a fallback. A fallback can be `null` or a
  JSON string in canonical pgvector form, for example `"[1,2,3]"` for `vector(3)` or `halfvec(3)`
  and `"{2:1}/3"` for `sparsevec(3)`. Use no spaces, match the target dimension, and use finite
  JSON numbers exactly representable by the target type. Negative zero is refused. Sparse
  indices must be strictly increasing in `1..d`, with no leading zeros, and listed values must
  be nonzero. Use `"{}/3"` for a zero sparse vector of dimension 3. For array columns,
  **Accept failure** is the only answer. The guard checks every non-NULL element before changing
  the column type.
- Changing between an extension type and another type, such as `text` to `citext`, raises
  `UnsupportedTypeChange`. Add a new column and copy the data yourself.
- `tsvector`, other quoted or qualified type names, and the types of other extensions stay
  rejected.

**Extension functions.** Defaults, `CHECK` constraints, generated columns, indexes, views and
argument defaults can call the functions of the supported extensions.

```sql
CREATE EXTENSION "uuid-ossp";
DECLARE EXTERNAL EXTENSION pgcrypto SCHEMA extensions;
CREATE TABLE tokens (
  id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  salt text NOT NULL DEFAULT extensions.gen_salt('bf')
);
```

- The extension must be declared before the statement that calls it. An unqualified call needs
  its extension in `public`. Otherwise qualify the call with the extension's schema.
- A call that resolves to nothing is `UndeclaredFunction`, which names the extension to declare:
  "uuid_generate_v4 is provided by extension uuid-ossp; declare it with CREATE EXTENSION
  "uuid-ossp"". Arity is checked; argument types are not.
- The rules for [declared functions](#what-you-can-write-in-a-schema) apply: for example, an index expression
  cannot call `uuid_generate_v4()`, which is not `IMMUTABLE` (`FunctionNotImmutable`).
- A built-in name stays built-in when an extension overloads it, such as `gen_random_uuid()` with
  `pgcrypto` or `replace` with `citext`; it is not ambiguous.
- For code generation, a `NOT NULL` column whose default is `uuid_generate_v1()`,
  `uuid_generate_v1mc()`, `uuid_generate_v4()`, a `uuid-ossp` constant such as `uuid_nil()`, or
  `gen_random_uuid()` can be omitted on insert. Other extension calls leave omission conditional.

### Comments

`COMMENT ON … IS 'text'` documents these objects, and `IS NULL` removes the comment:

```sql
COMMENT ON SCHEMA app IS 'Application data';
COMMENT ON TABLE app.users IS 'People who can sign in';
COMMENT ON COLUMN app.users.email IS E'Unique.\nStored in lower case.';
COMMENT ON CONSTRAINT users_pkey ON app.users IS $$The primary key$$;
COMMENT ON FUNCTION app.normalize(text) IS 'Lower case, trimmed';
```

- Targets: `SCHEMA`, `TABLE`, `VIEW`, `MATERIALIZED VIEW`, `COLUMN` (of tables and views),
  `SEQUENCE`, `INDEX`, `CONSTRAINT … ON` (primary key, unique, foreign key and check),
  `TRIGGER … ON`, `TYPE` (enums), `FUNCTION`, `PROCEDURE` and `ROUTINE` (with their argument types,
  or by name alone when it is unique), `AGGREGATE` (with its signature), `EXTENSION`,
  `EVENT TRIGGER`, `RULE … ON`, `POLICY … ON`, `STATISTICS`, `DOMAIN`, `COLLATION` and
  `CONSTRAINT … ON DOMAIN`, and the objects of the catalog statements: `ACCESS METHOD`, `CAST`,
  `CONVERSION`, `FOREIGN DATA WRAPPER`, `FOREIGN TABLE`, `LANGUAGE`, `OPERATOR`, `OPERATOR CLASS | FAMILY … USING`,
  `SERVER`, `TEXT SEARCH CONFIGURATION | DICTIONARY | PARSER | TEMPLATE`, `TRANSFORM`, `PUBLICATION` and
  `SUBSCRIPTION`. Objects PostgreSQL or an extension provides (the `sql` language, the `btree` method, `plpgsql`)
  take no comment in a schema file. A comment follows its object through renames and moves, and is lost
  when the object is dropped and created again.
- Write the statement after the object it names. Constraints and indexes are named by their
  written name or the name PostgreSQL gives them (`t_pkey`, `t_a_check`). The index of a primary
  key or unique constraint takes no comment of its own: comment on the constraint.
- The text is a `'…'`, `E'…'`, `U&'…'` or dollar-quoted string, compared exactly. Formatting and canonical
  output write a standard string; a carriage return in it does not survive a line-ending
  conversion of the file.
- A later comment on an object replaces the earlier one. External objects, objects in schemas the
  files do not create and objects an extension provides take none.
- `standard public schema` on `public`, and an extension's own comment on that extension, are
  what the database already has: they are accepted and count as no comment.
- Not supported yet: `IS ''` (write `IS NULL`; on a role, database or tablespace `''` is accepted)
  and `NOT NULL` constraints of tables. Comments on roles, databases and tablespaces go in
  [migrations](#roles-databases-and-tablespaces-in-migrations).
- Migrations write the comments of every kind above. The driver accepts them, but a database that
  holds aggregates, event triggers, rules or policies is not managed by it (see
  [Known limits](#known-limits)).

Migrations write comments near the end of the script, once every object has its final shape:

- a created object gets its comment;
- a changed comment on an object that stays is one `COMMENT ON … IS '…'` statement, and a removed
  one is `COMMENT ON … IS NULL`. Removing your comment from `public` or from an extension gives it
  its default text back;
- an object the migration drops and creates again (for example a rebuilt view, a recreated function
  or trigger, or a changed index) gets its comment again;
- down migrations restore the previous comments.

### Catalog objects

These kinds are parsed, replayed with PostgreSQL's messages, and written by `generate` in
dependency order: creates after the functions and types they name, drops before them. A change
PostgreSQL cannot make in place is a drop and a create. Where a function, type or object they name
is dropped and created again, the migration refuses with `UnsupportedFunction` and asks for two
migrations. A schema that uses none of them generates the same migrations as before. Each takes
`COMMENT ON` and `SECURITY LABEL` (see below). Roles written in these statements are checked (see
[Roles, owners and privileges](#roles-owners-and-privileges)).

#### Operators and casts

```sql
CREATE FUNCTION add_point(point, point) RETURNS point LANGUAGE sql IMMUTABLE
  RETURN $1;
CREATE OPERATOR +++ (FUNCTION = add_point, LEFTARG = point, RIGHTARG = point, COMMUTATOR = +++);
CREATE CAST (text AS point) WITH INOUT AS ASSIGNMENT;
CREATE VIEW doubled AS SELECT p OPERATOR(public.+++) p AS p2 FROM points;
```

- `CREATE | ALTER | DROP OPERATOR` and `CREATE | DROP CAST` (`WITH FUNCTION`, `WITHOUT FUNCTION`,
  `WITH INOUT`, `AS ASSIGNMENT | IMPLICIT`). Replay checks in PostgreSQL's order and with its
  messages: the function and its signature, the estimator functions, which attributes a unary or
  non-boolean operator may have, duplicates, and for casts the argument and result types and the
  physical compatibility `WITHOUT FUNCTION` needs. `CREATE OPERATOR` with `LEFTARG` only
  (a postfix operator) is refused as PostgreSQL 18 refuses it.
- A declared operator or cast joins resolution in every query, default, `CHECK`, view and index
  expression, next to the built-in ones and those of the declared extensions. A call is typed by the
  operator's function; an operator that is only a shell is `UndeclaredOperator`. `OPERATOR(schema.op)`
  looks in that schema alone. A declared operator of a name makes every use of that name and arity
  possible, so a check that cannot tell which one runs asks, never passes.
- Dropping an operator, a cast function or a type they use is `DependentObject` while a view,
  default, `CHECK`, index, generated column, routine or cast depends on it. `CASCADE` drops the
  dependents. `generate` rebuilds the dependents of an operator it recreates and warns with
  `FunctionDependentsRebuilt`.
- An `ALTER COLUMN … TYPE` without `USING` is accepted when an assignment or implicit cast joins the
  two types, as in PostgreSQL. A value converted through a declared cast is opaque, so the fit
  check asks how to handle values that do not fit; it never proves a fit.
- A declared operator or cast whose function is volatile, called in a data statement, makes the
  statement's side writes "every table".

#### Operator classes and families

```sql
CREATE OPERATOR FAMILY point_ops USING btree;
CREATE OPERATOR CLASS point_class DEFAULT FOR TYPE point USING btree FAMILY point_ops AS
  OPERATOR 1 <<, OPERATOR 3 ~=, FUNCTION 1 point_cmp(point, point);
CREATE INDEX points_p ON points USING btree (p point_class);
```

- `CREATE | ALTER | DROP OPERATOR CLASS | FAMILY`, with `ADD` and `DROP` of members. Replay checks
  the access method, strategy and support numbers, operators, functions, `FOR ORDER BY` families and
  duplicates as PostgreSQL does.
- Index checks use them: a written class resolves among the built-in, extension and declared
  classes (`UndeclaredOperatorClass` otherwise), a class that does not take the column type is
  refused, and a declared `DEFAULT` class applies without being written. Indexes, exclusion
  constraints, partition keys and range types depend on their class: `DROP OPERATOR CLASS` is
  `DependentObject` while one uses it, and `CASCADE` drops them.
- A built-in or extension class or family cannot be altered or extended.

#### Languages, transforms and access methods

```sql
CREATE LANGUAGE plmine HANDLER plmine_call VALIDATOR plmine_check;
CREATE TRANSFORM FOR hstore LANGUAGE plmine (FROM SQL WITH FUNCTION hstore_to_plmine(internal));
CREATE ACCESS METHOD heap2 TYPE TABLE HANDLER heap_tableam_handler;
CREATE TABLE logs (id integer) USING heap2;
```

- `CREATE [OR REPLACE] LANGUAGE` checks the handler, inline handler and validator signatures.
  Without `HANDLER` it is `CREATE EXTENSION name`. A routine's `LANGUAGE` is checked: `sql`,
  `internal`, `c`, a declared language, or one a declared extension provides; any other name is
  `UndeclaredLanguage`. A language of an extension the catalog does not list is recorded as written.
  Dropping a language drops its routines only with `CASCADE`.
- `CREATE | DROP TRANSFORM` check the type, language and functions. `TRANSFORM FOR TYPE` in a
  routine needs the transform (`UndeclaredTransform`) and makes the routine depend on it.
- `CREATE | DROP ACCESS METHOD` check the handler's result type (`index_am_handler` or
  `table_am_handler`). `CREATE INDEX … USING` and `EXCLUDE USING` accept the built-in methods, those of
  declared extensions and declared index methods; a declared method whose handler is a built-in
  one has that method's capabilities. `USING m` on a table, materialized view or `SET ACCESS METHOD`
  needs a declared table method. A written `rtree` is `gist` when no method of that name exists, as
  in PostgreSQL. Dropping a method is `DependentObject` while an index or table uses it.
- PostgreSQL has no `ALTER ACCESS METHOD`: a change of handler or a table method that is dropped
  and created again moves its tables to `heap` first and back after.

#### Conversions

```sql
CREATE CONVERSION utf8_to_latin1_mine FOR 'UTF8' TO 'LATIN1' FROM utf8_to_iso8859_1;
```

`CREATE [DEFAULT] | ALTER | DROP CONVERSION`. Replay checks the encodings (with their aliases),
`SQL_ASCII`, the function signature and the one default per pair, as PostgreSQL does. Dropping the
conversion's function is `DependentObject`; `CASCADE` drops the conversion. A conversion has no
effect on data statements.

#### Text search

```sql
CREATE TEXT SEARCH DICTIONARY my_english (TEMPLATE = snowball, Language = english);
CREATE TEXT SEARCH CONFIGURATION my_config (COPY = english);
ALTER TEXT SEARCH CONFIGURATION my_config ALTER MAPPING FOR asciiword WITH my_english;
CREATE INDEX docs_fts ON docs USING gin (to_tsvector('my_config', body));
```

- Parsers, templates, dictionaries and configurations (`CREATE`, `ALTER`, `DROP`, mappings).
  Replay checks the functions' signatures, required parameters, the parser, and the dictionaries a
  mapping names.
- A string constant that is cast to `regconfig` or `regdictionary`, or passed where a function takes
  one (`to_tsvector('my_config', …)`), names a configuration or dictionary: it must exist
  (`UndeclaredTextSearchConfiguration | Dictionary`), and dropping it is `DependentObject` while a
  view, default, `CHECK`, index or routine uses it. `CASCADE` drops those.

#### Foreign data wrappers, servers and user mappings

```sql
CREATE EXTENSION postgres_fdw;
CREATE SERVER remote FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'db.example.com', dbname 'app');
CREATE USER MAPPING FOR PUBLIC SERVER remote OPTIONS (user 'reader', password 'secret');
```

- `CREATE | ALTER | DROP FOREIGN DATA WRAPPER | SERVER | USER MAPPING`. Replay checks the handler
  and validator signatures, the wrapper of a server and the server of a mapping, duplicates and the
  `OPTIONS` actions (`ADD` of a present option, `SET` or `DROP` of a missing one). A wrapper that
  `postgres_fdw` or `file_fdw` provides is not declared by you: it cannot be altered or dropped.
- Options are recorded as written, in order. They are not checked against the wrapper's validator.
- `generate` creates wrappers, servers and mappings after the functions, and drops them in the reverse order.

#### Foreign tables

```sql
CREATE FOREIGN TABLE remote_users (id integer NOT NULL, email text OPTIONS (column_name 'mail'))
  SERVER remote OPTIONS (schema_name 'public', table_name 'users');
```

- A foreign table is a table with a server and options. `ALTER FOREIGN TABLE` and `OPTIONS` actions
  are replayed. Primary, unique and foreign keys, `EXCLUDE`, `CREATE INDEX`, `PARTITION BY` and the table
  actions PostgreSQL refuses on a foreign table are refused with its messages.
  A foreign table can be a partition or inherit.
- A read of a foreign table, through a view, CTE or join too, has opaque rows and values. Fit checks
  that need them ask. A write changes no local table; its local triggers still fire. Dropping a
  foreign table, or retyping, adding or dropping a column, asks no loss question: no local row is
  lost. `NOT NULL` and `CHECK` are never used to prove a fit.
- A change of server is a drop and a create of the foreign table.
- `IMPORT FOREIGN SCHEMA` is refused with `OpaqueStatement`: it creates tables from remote
  information that no file shows. Write `CREATE FOREIGN TABLE` for each table.

#### Publications

```sql
CREATE PUBLICATION app_pub FOR TABLE users (id, email) WHERE (id > 0), TABLES IN SCHEMA audit
  WITH (publish = 'insert, update');
```

- `CREATE | ALTER | DROP PUBLICATION` with tables, column lists, row filters, `TABLES IN SCHEMA`,
  `FOR ALL TABLES` and the parameters. Replay refuses with PostgreSQL's messages a view, sequence,
  foreign, unlogged or temporary table, and a system schema. A column list or row filter on
  `TABLES IN SCHEMA` is a parse error, as in PostgreSQL.
- `DROP COLUMN` of a column a list or filter uses is `DependentObject`; `CASCADE` removes the table
  from that publication. `ALTER COLUMN … TYPE` of such a column is refused.
- A data statement on a published table that does not have a usable replica identity is refused
  where PostgreSQL refuses it: `UPDATE`, `DELETE`, `MERGE` with such an action, and
  `INSERT … ON CONFLICT DO UPDATE`, when the publication publishes updates or deletes. Give the
  table a primary key or `REPLICA IDENTITY`.

#### Subscriptions

```sql
CREATE SUBSCRIPTION app_sub CONNECTION 'host=primary dbname=app' PUBLICATION app_pub
  WITH (slot_name = 'app_sub');
```

- `CREATE | ALTER | DROP SUBSCRIPTION` with every parameter. Subscriptions are structural: replay
  checks the values, duplicates and publication lists, and `diff` compares them.
- `generate` writes `CREATE SUBSCRIPTION … WITH (connect = false, …)`, then `ALTER SUBSCRIPTION …
  ENABLE` when the schema file enables it, and warns with `SubscriptionNotConnected`: the slot
  and the first `REFRESH PUBLICATION` happen outside the migration.
- PostgreSQL refuses some forms in a transaction block. The driver refuses them before running
  anything, naming the statement: a `CREATE SUBSCRIPTION` that creates a slot (without
  `connect = false` or `create_slot = false`), `REFRESH PUBLICATION`, `SET | ADD | DROP PUBLICATION`
  without `refresh = false`, `SET (failover = …)`, `SET (two_phase = false)`, and every
  `DROP SUBSCRIPTION`. Run these outside a migration.
- Rows a subscription applies are not part of data flows: a data check cannot see them.

#### Security labels

```sql
SECURITY LABEL FOR selinux ON TABLE users IS 'system_u:object_r:sepgsql_table_t:s0';
```

`SECURITY LABEL [FOR provider] ON … IS 'label' | NULL` is recorded per object and provider, and the
object must exist. The label and the provider are not checked: no provider ships with PostgreSQL.
A label follows its object through renames and is written again when the object is recreated.
`generate` writes labels after the comments; a removed label is `IS NULL`. A label on a large object
is refused.

#### Comments and extension members

`COMMENT ON` of every kind above, and `ALTER EXTENSION … ADD | DROP` of every kind above, are
replayed and generated, with the same checks as for tables. An object that a catalog extension
provides (such as the `btree` method or a `file_fdw` wrapper) is a member already: it takes no
comment and cannot be altered or dropped in a schema file.

### Session settings

`SET`, `RESET`, `SHOW` and `set_config` are read with PostgreSQL's names, values and refusals. A
setting lasts to the end of its file, `SET LOCAL` to the end of its transaction, and a rollback
undoes both. In a migration the driver runs `SET LOCAL` and `SHOW` and refuses a session `SET` or
`RESET` ([What a migration may run](../postgresql-driver/README.md#what-a-migration-may-run)).

These change what replay does:

- `search_path`: how unqualified names resolve and where objects are created.
- `session_replication_role` (which triggers, rules and foreign keys fire) and `row_security`.
- `default_tablespace`, `default_table_access_method`, `default_text_search_config` and the
  `default_transaction_*` modes.
- `DateStyle`, `IntervalStyle`, `TimeZone`, `extra_float_digits`, `bytea_output`, `xmloption`,
  `lc_monetary` and `array_nulls`: a value that follows one of them, such as `date_column::text`
  or `'01/02/2020'::date`, is no longer exact once the setting differs from PostgreSQL's built-in
  value (any `SET` of `TimeZone` or `lc_monetary` counts), so a data check can ask more or refuse.
  An ISO date or a timestamp with its offset stays exact.

Refused: `standard_conforming_strings = off` and `transform_null_equals = on`, which change how
later text is read, and `set_config` whose setting or value replay cannot know.

Limits:

- Time zone names and locales are not checked: they depend on the server.
- A literal default is read when the column's default is stored. Once a file has set one of the
  settings it follows, a later insert does not take it as exact.
- Under a changed setting, a literal of an array, range or composite type may be treated as
  inexact even when it is not.
- A setting changed in the body of a routine is not seen.

### Known limits

What the model records without checking, and what it does not model. Each is a limit, not a
PostgreSQL refusal. Where a check cannot know, it asks more or refuses; it never passes.

- **The role that runs the migrations has no name** in the model. A named role is never taken to be
  that role, even where it is: an object the model gives to the migration role is not seen as the
  named role's (by `DROP OWNED`, for example).
- **Its privileges are never checked.** `OWNER TO`, `GRANT`, `CREATE ROLE`, role switches and forms
  that need a superuser (`LEAKPROOF`, `LANGUAGE c` and `internal` functions, event triggers) are
  accepted; PostgreSQL may refuse them when the migration runs.
- **`REASSIGN OWNED` and `DROP OWNED`** do not see objects outside the managed scope: external and
  temporary objects, large objects, databases and tablespaces the migrations did not create (nor does
  `DROP ROLE` see their owners), and, for `REASSIGN OWNED`, members of extensions. The bootstrap
  superuser is not refused.
- **Grants.** The grantor is the object's owner, except for a created role you switch to: also where
  the migration role, or a role you only declare, holds just a grant option, or a created role holds
  it through a membership. `ALL … IN SCHEMA` does not cover external or temporary objects, type input
  and output functions of extensions, or extensions the catalog does not list.
- **Extension objects.** For an extension the catalog does not list, PostgreSQL's default privileges
  are assumed as its objects' initial ones. Objects that `CREATE EXTENSION` creates while default
  privileges are in effect get grants the model does not record.
- **Default privileges `FOR ROLE`** a named role that is in fact the migration role are not applied
  to what the migrations create.
- **Roles and tablespaces created by a migration** can be named only by the migrations. A schema
  file that names one is refused (`UndeclaredRole`, `UndeclaredTablespace`). A role that schema files
  name must be created outside the migrations and declared with `DECLARE EXTERNAL ROLE`; declaring a
  name that a migration creates is `DuplicateRole` or `DuplicateTablespace`.
- **Server values** are not checked: values of settings (`ALTER ROLE … SET`, `ALTER SYSTEM`), locale
  and time zone names, tablespace locations, the template's contents and databases in use.
- **Stricter than PostgreSQL.** `RESET` and `REVOKE … ON PARAMETER` of an unknown parameter, and
  `COMMENT ON DATABASE` of a missing database, are refused.
- **Options and providers are recorded, not checked.** Wrapper, server, user mapping and foreign
  table options (the wrapper's validator is not run), dictionary options and files, subscription
  connection strings and remote publications, and security label providers and labels. Operator
  functions, text search and handler functions are never called.
- **Remote data.** The rows of a foreign table are opaque in data flows, and so are the rows a
  subscription applies after a migration commits: a check cannot see them.
- **Secrets in options.** A password in `CREATE USER MAPPING … OPTIONS` or in a subscription's
  connection string is part of your schema files and of the generated migrations and their
  history. Keep such files out of public repositories, or leave the secret to a tool that sets it
  after the migration. A role password written in a migration (`CREATE` or
  `ALTER ROLE … PASSWORD`) stays in the migration file.
- **Languages.** String bodies are never read, in any language. A language of an extension the catalog
  does not list is recorded as written and not checked.
- **Extension members.** Dropping a member that the catalog provides for a listed extension is
  `NotModelledYet`. For an
  extension the catalog does not list, `DROP EXTENSION` cannot see its members' dependents. After
  `ALTER EXTENSION … SET SCHEMA` of an extension the catalog does not list, declare its
  `DECLARE EXTERNAL` objects again in the new schema.
- **Event triggers** have no effect on data statements or on later statements of a migration: replay
  does not fire them.
- **Row security** is assumed not to be bypassed. A migration run by a superuser, a `BYPASSRLS` role
  or the table's owner without `FORCE` sees every row, so checks may ask a question that is not
  needed, never miss one.
- **Side writes of routines and trigger functions** are "every table": their bodies are not read.
- **Rules.** A rule of a relation reached through an automatically updatable view is
  `NotModelledYet`. A later query of a rule's rewrite that reads an earlier one's writes sees opaque
  rows and values.
- **`CALL` and `DO`** are refused (`OpaqueStatement`): replay cannot see what they run.
- **Untyped columns.** A view or materialized view column whose type cannot be inferred, and what
  needs it (`%TYPE`, `LIKE`, an index, a rule, statistics, `CREATE TABLE … AS`, a column change
  of the view), is `NotModelledYet`: add a cast.
- **Temporary and system objects** are `NotModelledYet` for: a rule, policy or statistics on a
  temporary relation, a write through a temporary view, and creating through `search_path` in
  `pg_temp`, `pg_catalog` or `information_schema` what the model cannot hold there. So is a
  built-in type name when a schema listed before `pg_catalog` has a type of that name.
- **Uses that replay cannot tell** make these `NotModelledYet`: moving an operator or a text search
  object, renaming or moving a routine whose callers also reach other overloads, dropping or
  retyping a column that a `MERGE` in a `BEGIN ATOMIC` body writes, altering a publication or
  subscription whose definition cannot be read, attaching a constraint's index to a plain index,
  and an extension operator as an aggregate's sort operator.
- **`search_path`.** `"$user"` names no schema, since the migration role has no name. The string
  body of a routine is not read, and `DECLARE EXTERNAL` ignores the path.
- **Settings** such as `TimeZone` or `DateStyle` can make values inexact: see the limits under
  [Session settings](#session-settings).
- **Cursors.** A position past the last row, or a partition that PostgreSQL leaves out of the
  cursor's plan, fails only when the migration runs. So do `ALTER`, `DROP` and `TRUNCATE` of a
  table that an open cursor reads.
- **Two-phase commit across files.** Ending a gid the file did not prepare, or one prepared before
  a later structural statement, is `OpaqueStatement`: write the statements in a plain transaction.
- **`COPY`.** No file is read and row security is not checked, so PostgreSQL may still refuse the
  statement when it runs.
- **The driver** does not manage rules, policies, row security, aggregates or event triggers:
  `inspect` refuses rules, policies, row security and event-trigger functions, and has no reader
  for aggregates.

### Objects that another tool owns

Declare a table or function that UncutSQL must not manage, such as Supabase's `auth` objects, to
reference it:

```sql
DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY, email text UNIQUE);
DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid STABLE;

CREATE TABLE profiles (
  id uuid PRIMARY KEY REFERENCES auth.users,
  created_by uuid DEFAULT auth.uid()
);
```

- The object must be in a schema that the files do not create, and not in `public`
  (`ExternalInManagedNamespace`). Declaring it twice is `DuplicateExternal`.
- A table lists only what you rely on: columns (name, type, `NOT NULL`), `PRIMARY KEY` and
  `UNIQUE`. A function lists its argument types, result and optional volatility; without one it
  is `VOLATILE`, so it cannot be used in indexes or stored generated columns.
- A function must be declared before its first call, and called with its schema and every
  argument.
- Migrations never create, alter or drop these objects. Changing only declarations generates no
  migration.
- `DECLARE` is not PostgreSQL: do not run schema files with `psql`.

Generated code has no types for external tables. A foreign key to one is accepted, and its column
takes no branded type from it.

A platform can also own a publication, a foreign data wrapper or a server (Supabase's
`supabase_realtime`, or the wrappers and servers of its integrations). Declare the ones your files
name by their name alone:

```sql
DECLARE EXTERNAL FOREIGN DATA WRAPPER stripe_wrapper;
DECLARE EXTERNAL SERVER stripe_server;
DECLARE EXTERNAL PUBLICATION supabase_realtime;

CREATE FOREIGN TABLE stripe_customers (id text, email text) SERVER stripe_server;
CREATE USER MAPPING FOR CURRENT_USER SERVER stripe_server OPTIONS (api_key_id 'vault-id');
```

- A declaration carries only the name, which is never schema-qualified. `IF NOT EXISTS`, a
  publication's `FOR …` and `WITH (…)`, a wrapper's `HANDLER`, `VALIDATOR` and `OPTIONS` and a
  server's `TYPE`, `VERSION`, `FOREIGN DATA WRAPPER` and `OPTIONS` are rejected by name.
- A foreign table, a user mapping, `CREATE SERVER … FOREIGN DATA WRAPPER` and
  `IMPORT FOREIGN SCHEMA` can name a declared server or wrapper. They are managed, and the
  external is reported as used.
- Every other statement on a declared object is refused, `DROP … IF EXISTS` included: `ALTER` and
  `DROP` (`UndeclaredPublication`, `UndeclaredForeignDataWrapper`, `UndeclaredServer`),
  `COMMENT ON` and `SECURITY LABEL ON` (`ExternalObjectComment`), `ALTER EXTENSION … ADD | DROP`.
  Of `ALTER PUBLICATION`, only the table forms are accepted (next item).
- `ALTER PUBLICATION supabase_realtime ADD | DROP | SET TABLE …` of managed tables is managed, and
  the publication is reported as used. The checks and messages are those of a publication the files
  create (relation kinds, column lists, row filters, `already member`). `SET TABLE` makes the
  managed members exactly its list. `TABLES IN SCHEMA` forms are refused
  (`UndeclaredPublication`). A dropped table loses its membership, a rename keeps it, and dropping
  a column that a member's list or filter uses needs `CASCADE`, which removes the member. The
  publication's parameters are unknown, so `UPDATE`, `DELETE`, `MERGE` and `INSERT … ON CONFLICT DO
  UPDATE` on a member are checked as if it published every action, with and without
  `publish_via_partition_root`, and are refused if either refuses. A partitioned member with a
  column list or row filter is refused as when `publish_via_partition_root` is false. `generate`
  writes `ALTER PUBLICATION p ADD TABLE …` for an added member and `ALTER PUBLICATION p DROP TABLE
  …` for a removed one (dropped then added when its column list or filter changes; nothing for a
  dropped or renamed table), and the driver reports a member added or removed by hand as drift.
- Creating an object of a declared name is `DuplicatePublication`, `DuplicateForeignDataWrapper` or
  `DuplicateServer`, in either order, as is declaring the name of an object that the files create.
- `extract` writes every wrapper, server and publication that no extension owns, since it has no
  schema files. Delete the ones another tool owns from the extracted files, and declare external
  the ones the files reference.

Not supported yet: external views, types other than enums, sequences, subscriptions, languages,
access methods, casts, transforms and other kinds; checking column references
inside view queries. Migrations also refuse a view that reads a sequence.

### Schema directories and extracted files

A schema directory loads in dependency order, not in file-name order: a file that declares a
table, type or schema loads before the files that need it, and two files that need each other are
refused. Which statements order files, and what does not, is in
[Schema files](../cli/README.md#schema-files).

`extract` writes the schema as parts in load order, one part per table: each table, an inheritance
child and a partition included, has its own file (`6-tables/<schema>/<table>`). The `late` and `only`
indexes of a partitioned table, their comments and the `ALTER INDEX … ATTACH PARTITION` statements
that attach its partitions' indexes are in `7-partition-indexes/<schema>/<root>`, one per partition
tree, after every partition. Views are in `8-views`, and functions whose `RETURN` body reads a table
or view in `9-late-functions`. A single file or `-` (stdout) holds the same parts joined in that
order, so it reads back as one document.

## How migrations are generated

Table properties are lowered one by one: `SET LOGGED | UNLOGGED`, `SET ACCESS METHOD m` (`DEFAULT`
when removed), one `SET (…)` for added and changed storage parameters and one `RESET (…)` for
removed ones, `SET TABLESPACE` (`pg_default` when removed), `OWNER TO` (`CURRENT_USER` when
removed), `REPLICA IDENTITY` (`DEFAULT` when removed) and `CLUSTER ON` (`SET WITHOUT CLUSTER`
when removed). A property that names an index is changed before the migration drops the index and
after it creates the index; an index that is dropped and created again gets the property back.
Tables that a foreign key links change persistence in the order PostgreSQL accepts (referencing
tables become unlogged first, referenced tables become logged first); foreign keys in a cycle are
dropped and added again around the change. A table option that PostgreSQL tables do not have is
refused with `UnsupportedTableOption`, naming the key.

Changes are applied in place with `ALTER TABLE` wherever PostgreSQL allows it: adding,
dropping and renaming columns, changing a type when PostgreSQL has an implicit or assignment
cast, setting or dropping `NOT NULL`, defaults, identity and generated expressions, and adding
or dropping constraints and indexes. Constraint names are always written explicitly, so that
they stay stable. Views that depend on a changed table are dropped and recreated.
A materialized view has no `CREATE OR REPLACE`: a changed query, or a switch between plain and
materialized, drops and creates it. Each create recomputes its contents inside the migration
transaction, which takes as long as its query; the script says so in a `-- WARNING:` line.

Conversions between integer, floating-point and `numeric` types, including `numeric` modifier
changes and arrays of the same declared rank, ask how to handle any possible loss or failure. A
guard aborts the migration and reports the affected column and row count. A failure fallback
replaces the whole value in each failing row and preserves source NULLs. A fallback must fit the
target type and constraints without rounding. Integers in fallback literals must be safe JSON
integers. Stored generated columns require guards for possible conversion failures. Virtual
generated columns are recomputed without a decision.

Date, time, timestamp and interval conversions ask the same questions when applicable.
Casts that depend on the session treat affected values as failures. Temporal fallbacks use
ISO strings, such as `"2024-01-02"`, `"12:34:56.123"`, `"2024-01-02T12:34:56Z"` and
`"P1DT2.345S"`. Use positive calendar years for dates and timestamps and an explicit
`Z` or numeric offset for types with a time zone. The destination must hold the value at
its declared precision. Types with infinities also accept
`"infinity"` and `"-infinity"`.

Sequences are created, renamed (when their owner table or column is renamed), altered and dropped
in place. A sequence owned by a dropped table or column goes with it. Changing `serial` to
`bigserial` changes both the column and its sequence. Switching a column between `serial` and an
identity works in either direction within one migration. The script never resets a sequence's
current value, and its `-- WARNING:` lines say:

- that a dropped sequence loses its current value;
- that numbering restarts at `START` after a switch between `serial` and identity, or after
  moving a sequence to another schema (which drops and creates it). Declare `START WITH` above
  the current maximum, in the identity options or the `CREATE SEQUENCE`, to continue numbering;
- that a changed `START WITH` sets the value a restart would use, not the next value.

PostgreSQL refuses a new `MINVALUE` or `MAXVALUE` that excludes the sequence's current value, so
such a migration fails and changes nothing.

Functions are created before the tables, defaults and generated columns that call them, and
dropped after their last caller. A changed function is replaced with `CREATE OR REPLACE FUNCTION`
when PostgreSQL allows it: the same result (type, `SETOF`, and the names and types of two or more
`OUT` or `TABLE` columns), the same input argument names, and no input argument that loses its
default. The statement always states every attribute, because `CREATE OR REPLACE` resets the
ones it leaves out. Any other change drops and creates the function, together with the views,
indexes, `CHECK` constraints, defaults and generated columns that call it, and the functions whose
argument defaults call it. The script's `-- WARNING:` lines say:

- that a function is dropped and created (`FunctionRecreated`): its owner and privileges are
  written again as the schema files declare them;
- which indexes, `CHECK` constraints and stored generated columns are rebuilt (`FunctionDependentsRebuilt`).
  PostgreSQL does not rebuild them when a body changes, so any change except `COST`, `ROWS` or
  `PARALLEL` alone drops and recreates the indexes, re-adds the `CHECK` constraints and recomputes
  the stored generated columns, which rewrites their table. A row that violates a re-added `CHECK`
  fails the migration, which then changes nothing.

A new subscription is written `CREATE SUBSCRIPTION … WITH (connect = false, …)` so that it runs in the
migration transaction, then `ENABLE` when the schema declares it enabled. The warning
`SubscriptionNotConnected` says that the replication slot and the first `REFRESH PUBLICATION`
happen outside the migration, and that an enabled subscription's worker waits for the slot.

Bodies are not checked when the migration creates a function, as with pg_dump: an `sql` body may
read a table the same migration creates later. A body error appears at the function's first call.

Triggers are never altered in place: a changed one is dropped early in the script and created at
its end. A trigger that is only carried through a table or column rename stays. An unchanged one is
also dropped and created when the migration changes the type of, or drops, a column its
`UPDATE OF` or `WHEN` names, drops or recreates a function it executes or calls, or recreates its
view. A recreated trigger gets its declared state again after its creation.
The triggers of a dropped table are dropped explicitly. A rebuilt table or a function changed in
place leaves other triggers as they are.

Scripts that create, alter, refresh or drop materialized views, or create, alter or drop sequences,
functions, triggers, enum types, domains or collations, need `@uncutsql/postgresql-driver` of the same
release or later: older drivers refuse the `CREATE MATERIALIZED VIEW`, `ALTER MATERIALIZED VIEW`,
`REFRESH MATERIALIZED VIEW`, `DROP MATERIALIZED VIEW`, `CREATE SEQUENCE`, `ALTER SEQUENCE`,
`DROP SEQUENCE`, `CREATE [OR REPLACE] FUNCTION`, `DROP FUNCTION`, `CREATE [CONSTRAINT] TRIGGER`,
`DROP TRIGGER`, `CREATE TYPE`, `ALTER TYPE`, `DROP TYPE`, `CREATE DOMAIN`, `ALTER DOMAIN`,
`DROP DOMAIN`, `CREATE COLLATION`, `ALTER COLLATION` and `DROP COLLATION` statements. The same
holds for `CREATE [OR REPLACE] AGGREGATE`, `ALTER AGGREGATE`, `DROP AGGREGATE`, `CREATE EVENT
TRIGGER`, `ALTER EVENT TRIGGER`, `DROP EVENT TRIGGER`, `CREATE [OR REPLACE] RULE`, `ALTER RULE`,
`DROP RULE`, `CREATE POLICY`, `ALTER POLICY`, `DROP POLICY`, `CREATE OR REPLACE TRIGGER` and
`CREATE TEMPORARY SEQUENCE`.

Each migration runs in one transaction, so a failure leaves the database unchanged. The only
exception is [concurrent indexes](#concurrent-indexes).

Some changes are refused with an explanation and a way forward, before any SQL is written:

| Change                                                             | What to do instead                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Add a column anywhere but at the end of a table                    | Declare the new column last.                                       |
| Reorder existing columns                                           | Keep the existing order.                                           |
| Change a type with no assignment cast (for example text → integer) | Add a new column, copy the data yourself, then remove the old one. |
| Make an existing column generated, or switch `STORED` / `VIRTUAL`  | Add a new generated column at the end of the table.                |
| Drop `public`                                                      | Keep `public`.                                                     |
| Keep a sequence named like an identity column's (`t_id_seq`)       | Drop or rename the sequence.                                       |
| Remove or reorder enum labels                                      | Answer `migrate`, or declare the values under a new type name.     |

As with every dialect, removing or renaming a table or column needs your
[explicit decision](../cli/README.md#review-removals-and-renames).

When you answer `migrate` to the removal of a table, column or enum label, or to a type change, the
draft is split into `-- Expand`, a `-- Fill: write the data step here.` slot and `-- Contract`:

- before your statements, new columns and tables exist without `NOT NULL`, `CHECK`, keys or foreign
  keys (defaults are kept), and the removed data is still there;
- after them, the restrictions are added and the old objects dropped, so a `NOT NULL` column you did
  not fill rolls the whole migration back;
- a removed table whose name the new schema reuses, and a retyped column, are named
  `__uncutsql_old_<name>` during the fill; your statements convert the old values into the new
  column;
- a retyped column keeps its declared position. PostgreSQL only appends columns, so when it is not
  last, every column from it on is added again with its values, without firing triggers: the table is
  rewritten under an exclusive lock until commit. The effects on grants, policies and column numbers
  described for down below apply;
- a removed enum label rebuilds its type: the old type is renamed to `__uncutsql_old_<type>`, the
  type is created with the desired labels, and each column of it is added again, as a retyped one.
  Your statements convert the old values, for example
  `SET mood = (CASE __uncutsql_old_mood::text WHEN 'sad' THEN 'meh' ELSE __uncutsql_old_mood::text END)::public.mood`;
- `generate` refuses the rebuild, naming the object to change in a separate migration, for: a function
  taking or returning the type or naming it in its body (a column of the same name counts); a default
  or `CHECK` using a removed label; a generated column reading a column of the type; an external
  table, or another object that casts to the type and does not read such a column;
- `generate` refuses a column that changes type or stops being generated when it follows a retyped or
  rebuilt column that is not last (make two migrations);
- `generate` refuses `migrate` for a retype of a column that owns a kept sequence, or that becomes an
  identity column which is `GENERATED ALWAYS` or replaces a `NOT NULL` column;
- `generate` fails when the temporary name already exists or exceeds 63 bytes, or when a change
  needed before the fill depends on one that can only run after it (make two migrations).

The down file of such a migration is split the same way: what up removed comes back empty, and a
retype or removed label is reverted with your own fill. Down also restores the column order.
PostgreSQL only appends columns, so every column from the first misplaced one is added again, with
its values, identity position and attached objects, without firing triggers. Grants on those columns
are written again, and a row-level security policy naming one makes the migration fail without
changing anything.
PostgreSQL never reuses column numbers and stops at 1600 per table; from 1400 the script warns.

`finalize` does not check the fill of a column that is both renamed and retyped: an empty fill loses
its values.

### Concurrent indexes

Write `CONCURRENTLY` on an index of a large table. When a migration creates or drops it and the
table exists both before and after, the script runs `CREATE INDEX CONCURRENTLY` (followed by the
index's comment) or `DROP INDEX CONCURRENTLY` after `COMMIT`, drops first. Adding or removing the
keyword alone generates a migration with an empty transaction.

- An index of a table that the migration creates is built in the transaction: the table is empty.
- A changed index is dropped, then built: the table has neither in between. For a unique index,
  the script warns that uniqueness is not enforced during that interval.
- A step that the transaction depends on stays in it, with the line
  `-- WARNING: index <schema>.<table>.<name> is built in the migration transaction: <reason>`
  (also for a drop):
  - a new unique index is the only key for a foreign key that the migration adds: add the foreign
    key in a later migration to build the index concurrently;
  - a dropped or changed index uses a column that the migration drops or retypes, a function it
    drops or recreates, or an extension it drops;
  - a foreign key added by the migration could depend on the unique index being dropped;
  - the migration creates another table, view, index or constraint with the index's name.

### Partitions

A partitioned table is `PARTITION BY RANGE | LIST | HASH`; a partition is `CREATE TABLE … PARTITION OF`
with its bound, or an existing table attached with `ALTER TABLE … ATTACH PARTITION` and released with
`DETACH PARTITION` (see **What you can write**). A partition gets its columns, `NOT NULL` and `CHECK`
constraints, indexes, keys, foreign keys and row triggers from its parent, as in PostgreSQL 18. A read
of a partitioned table reads every partition, and a write goes to each leaf partition for the fit and
cost checks.

`generate` writes:

- a new partitioned table with its key, and a new partition with `PARTITION OF` after its parent,
  with only what it declares itself: what the parent gives is not repeated;
- a change to the parent (a column, a `CHECK`, a key) on the parent only, where PostgreSQL carries
  it to the partitions;
- a changed bound or parent, a regular table that becomes a partition and the reverse, as `DETACH
  PARTITION` then `ATTACH PARTITION … FOR VALUES …`, with a `RowsMayFail` warning: PostgreSQL scans
  the table (and the parent's `DEFAULT` partition) and the migration fails if a row is outside the
  bound;
- a new index on a partitioned table as one `CREATE INDEX … ON parent` when every partition index has
  the name PostgreSQL gives it; otherwise `CREATE INDEX … ON ONLY parent`, a `CREATE INDEX` for each
  partition index and `ALTER INDEX parent ATTACH PARTITION index`. A kept partition index that
  becomes attached is attached; a dropped or rebuilt parent index is dropped and built through the
  parent, which takes its partition indexes with it. A key constraint of a partitioned table is
  written on the parent, never on its partitions.

`generate` refuses, with `UnsupportedTableOption`, a changed partition strategy or key (`postgresql:partitionBy`), a
table that becomes partitioned or stops being, an attached index that the migration drops or detaches
while its parent stays (PostgreSQL cannot), and an index on a new partition that is attached to a
parent index under a name other than the one PostgreSQL gives. A column order that `ATTACH` cannot
give is `UnsupportedColumnPosition`.

Known limits: a partition bound that is not a literal (a function call or an expression) is kept as
written and is not checked against other bounds, and the driver reads the constant PostgreSQL
computed, so such a bound shows as changed after `inspect`; replay has no pending-detach
state, so `DETACH … FINALIZE` is checked as a detach of an attached partition, and the driver refuses it and `CONCURRENTLY`.

### Limits of tables, indexes and partitions

What UncutSQL records but does not check, and what the driver reads from a live database. These
are current limits.

- **Recorded as written, not checked.** Table access methods are kept as you write them; a
  misspelled or missing one fails only when the migration runs. Tablespaces and roles are checked
  by name only: `apply` checks that the declared ones exist. `pg_default` and `heap` are taken as the database defaults, so naming them is the
  same as naming nothing, even where a database has other defaults. `EXCLUDE` operators are
  recorded as written, and PostgreSQL checks them when the migration runs.
- **Roles.** Outside a role switch, `CURRENT_USER`, `CURRENT_ROLE` and `SESSION_USER` mean the one
  role that runs the migrations and creates the tables; a table owned by it has no owner property.
  Migrations run by different roles are not modelled, and a named role that is the running role is
  still recorded as a different owner.
- **Partition bounds and keys.** A bound that is not a literal, or whose key has another type than
  integer, text or boolean, is kept as written and not compared with other bounds, so an overlap is
  found by PostgreSQL when the migration runs. PostgreSQL stores such a bound as the constant it
  computes, so it differs from the text after `inspect`. A key that is an expression, a `DEFAULT`
  partition and `DETACH … FINALIZE` follow [Partitions](#partitions).
- **The driver, `drift` and `extract`.** `inspectDatabase` of `@uncutsql/postgresql-driver` refuses
  unlogged and temporary tables, row-level security (enabled or forced), triggers that are disabled
  or enabled only for replication, and constraints it cannot model: `EXCLUDE`, `PERIOD`, and a
  `NO INHERIT` `CHECK`. It reads column `STORAGE`, `COMPRESSION` and statistics targets, and the
  included columns, parameters and tablespace of a key's index, the tablespace of tables and indexes, and
  every object's owner, and a table's access method other than the built-in `heap`, which it
  compares. It does not read the storage parameters, replica identity or clustering index of a
  table. `extract` lists the storage parameters, replica identity and clustering it finds as
  unsupported and writes their object without them.
  - Clustering index: `apply` and `adopt` leave it out of the comparison, so a migration or schema
    file that sets it applies, and a change made by hand is not reported.
  - Storage parameters and replica identity: they are still expected from the schema files, so
    `apply` cannot verify a last migration that leaves one set; it fails and rolls back. `drift`
    does not see a change of them made by hand.

  `apply` also cannot verify a migration that leaves a table the driver refuses. `DETACH PARTITION … CONCURRENTLY` and `FINALIZE` are refused by the
  script check before anything runs, and `CREATE INDEX CONCURRENTLY` stays a step after `COMMIT`.

### Enum migrations

Enum types are created, dropped and renamed, and their labels renamed and added, in place. A
rename is your answer to the migration's rename question. PostgreSQL carries it into everything
that uses the type or label, so columns, defaults, constraints, indexes, views, triggers and
function signatures that differ only by the rename are left alone. Function bodies are text:
update the names in them yourself, which replaces the function. Added labels take their declared
positions. An enum is dropped after the columns and functions that use it. External enums are
never changed.

**A new label needs two migrations.** PostgreSQL does not let a transaction use a label that it
adds, so a migration that adds one and writes it in a default, `CHECK` constraint, index, view,
trigger `WHEN` condition, function argument default or generation expression is refused
(`NewEnumValueUsed`). This also applies to an existing object that the migration has to create
again. An index [built concurrently](#concurrent-indexes), after `COMMIT`, is the exception. Add
the label in one migration, then use it in the next. A use inside a `LANGUAGE sql`
function body is not detected: such a migration fails when applied and changes nothing, and the
same two steps solve it. Existing labels, renamed labels and the labels of a new type can be used
at once.

PostgreSQL cannot remove or reorder labels. Answering `migrate` to a removed label
[rebuilds the type](#how-migrations-are-generated); otherwise both are refused
(`UnsupportedEnumValueRemoval`, `UnsupportedEnumValueOrder`). The other way forward: declare the wanted values under a new type name,
so that the migration creates it, converts the columns through text and drops the old type.
The failure question covers rows holding removed labels. A later migration can rename the new
type back. A migration that adds a label has no down migration because PostgreSQL cannot remove it.

**Changing a column to or from an enum.** A column, or an array column with the same number of
dimensions, can change from one enum to another, from `text`, `varchar` or `char` to an enum, and
from an enum to one of those. The migration drops and restores what PostgreSQL cannot convert:
the default, the `CHECK` constraints, index predicates and index expressions that read the column,
and the views and triggers that depend on it. Restored `CHECK` constraints check every row again.

- **To an enum.** If the source can hold values that do not exactly match a target label,
  choose `accept_failure` to abort if a stored value has no match, or provide a fallback label.
  For an array, a single nonmatching element triggers the guard or replaces the whole array
  with the supplied fallback. PostgreSQL rewrites the table and its indexes under an
  `ACCESS EXCLUSIVE` lock. The script warns about the lock and rewrite. Retyping to an enum that
  gains a label in the same migration is refused (`NewEnumValueUsed`).
- **From an enum to a text type.** If any label would be truncated or lose trailing spaces,
  choose `guard` to abort if a stored label would change, or `accept_loss` to allow the cast.
  The same lock and rewrite apply. Both conversions use label names after any renames in
  the migration.

Text narrowing can ask a loss question for truncation and, on STORED generated columns,
a failure question for assignment overflow. Only the guard answer `accept_failure` is available
for possible failures on generated columns. Converting `json` to `jsonb` asks both questions
because some JSON inputs are rejected and conversion can change whitespace, key order or
duplicate keys.

Other changes involving an enum, and changing a generated column to an enum or from one, are
refused (`UnsupportedTypeChange`). As for any type change, there is no down migration.

- When using the dialect API, pass `dialect.typeChange` to `resolveMigrationDecisions`.
  Lowering rejects migrations with missing type-change answers.

## Editor support

Statements are read in order: a statement that cannot apply (for example a second `DROP TABLE`)
is reported in Problems, and completion, go to definition and rename follow `ALTER TABLE`,
`ALTER TYPE` and `DROP`. Renaming edits one name of an object: after `ALTER TABLE a RENAME TO b`,
renaming `a` leaves the uses of `b`. Statements on objects that the file never declares are only
checked by the CLI. Constraint, index, view and sequence names are not renamed.

The [UncutSQL VS Code extension](../../apps/vscode/README.md) uses this dialect when your
configuration selects it: syntax errors, an Outline of schemas, tables, indexes, views, functions,
triggers, extensions and external declarations, and go to definition from `REFERENCES`, from the
tables a view reads, from the table and columns a trigger names and from function calls in the file
that declares the function. Extension types, functions, index methods and operator classes go to
the extension's declaration, and find references lists them; without a declaration they are
reported as unresolved references. Renaming a table or column updates the triggers that name it,
and a trigger can be renamed, but not to the name of a column of its table. Extensions, tables that
a view reads, and names used as a trigger's word arguments cannot be renamed.

Enum types are in the Outline, and a type name used as a column, cast, argument or result type, or
in `ALTER TYPE`, goes to its declaration and is renamed with it. This works within one file: a type
declared in another file has no definition from its uses and cannot be renamed. Labels are not
names: renaming one is a text edit.

In `COMMENT ON`, tables, views, table columns, types, functions, triggers and extensions go to
their declarations, and renaming a table, column, type or trigger updates the target. Index,
constraint, sequence and schema names there are neither followed nor renamed. A name that a
`COMMENT ON TYPE` or `FUNCTION` target uses without a declaration in the same file cannot be
renamed.

## Code generation

`uncutsql codegen` works with this dialect. Match the mapper profile to what `pg`
(node-postgres) returns: `bigint` as a string, `numeric` as a string, dates and timestamps as
`Date`. The [code generation guide](../../docs/codegen.md#postgresql) has the settings to
copy.

## Use as a library

The package exports the codecs (`schema`, `createTable`, `createIndex`, `createView`,
`expression`, …), the `dialect` object used by the CLI and the `languageService` used by the
editor. All operations return [Effect](https://effect.website) values. See
[DEVELOPMENT.md](DEVELOPMENT.md) for the exact grammar and the migration script format.
