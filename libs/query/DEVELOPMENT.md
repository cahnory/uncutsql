# @uncutsql/query — development notes

The prototype of the graph grammar v1: four operations (select, create with upsert, update,
delete) over a graph of rows, checked by the types and again at runtime, compiled to SQL for
SQLite and PostgreSQL.

## Layout

| File               | Role                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `src/schema.ts`    | The model of the graph schema: the input `@uncutsql/generator-query` writes, never derived here.       |
| `src/ast.ts`       | The canonical form.                                                                                    |
| `src/normalize.ts` | Sugar → canonical form; only the shape is checked.                                                     |
| `src/check.ts`     | The checker: path walk, expression typing, validation, write rules, params. Runtime twin of the types. |
| `src/compile.ts`   | Canonical form → SQL.                                                                                  |
| `src/execute.ts`   | Executors, transactions, param checks, decoding, mutation runs.                                        |
| `src/typing/*.ts`  | The types: `read.ts` (walk, typing, mirror, results), `write.ts` (mutations), `params.ts`.             |
| `src/database.ts`  | `database(schema)` and `run`.                                                                          |
| `src/connect.ts`   | `connect` (Promises) and `connectEffect` (Effects): a database bound to an executor.                   |

## Grammar

- **A string is always a path.** Literals are numbers, booleans, `null` and `{ value: "..." }`; a
  value given at run time is `{ param: "name" }`.
- **An object holds one operator key**, except a node
  (`{ from, select, where, orderBy, after, limit, offset, lock, onLocked }`).
- A node's `from` takes a path or an inline node (ADR 0063), at any depth: an aggregate of
  aggregates, a correlated source, a source of a source, a create's `from`. The source's `select`
  supplies its columns, which are values (a field that gives a set is refused). Inside the source,
  `..` reads the row around the node that takes the source. A derived row keeps the keys and
  relations its fields copy (see Types and checker: the copy rule); a source is never a
  non-head segment of a path, and takes no `lock` or `onMissing`.
- A query is an object of fields read from the root: nodes, or single values
  (`nbPosts: { count: "posts" }`).
- A field may be a set of values: a path across a `many` relation (`"comments/id"`) is an array,
  in the order of the walk (the key of each row it goes through, first hop first; the value itself
  for rows without a key), so the same on both engines whatever their collations.
- **Locks.** `lock: "update" | "noKeyUpdate" | "share" | "keyShare"` locks the rows of a node until
  the transaction ends; `onLocked: "wait" | "skip" | "fail"` (default `wait`) says what to do with
  a row another transaction holds. Only a node selected as a field locks: one only counted or
  tested (`count`, `exists`) is refused, and a query that locks runs in a transaction (refused
  outside one: the lock would end with the statement). PostgreSQL compiles it as
  `FOR <strength> OF <alias> [SKIP LOCKED | NOWAIT]` on the node's own select: the node's table
  only, not the tables its path walks through. SQLite has no row locks: before the query, a write
  that touches no row (`DELETE FROM <table> WHERE 0`) takes the database's write lock, which holds
  every row, stronger than any strength. `fail` sets the busy timeout to 0 while it takes it. On
  SQLite, `skip` has nothing to skip: no one else can hold a row, and it waits as `wait` does. A
  transaction that has read before it locks fails at once when another holds the write lock (SQLite
  refuses to wait there, a deadlock could follow): lock first, or open with `mode: "immediate"`.
  The rows a mutation writes are already locked; its `select` may lock the rows it reads back.
- **Order and pages.** `orderBy` lists `{ asc: expr }` or `{ desc: expr }`: a single value of the
  node's row (a column, a `$alias`, an expression), never json. NULL sorts last in both directions
  on both databases (written `NULLS LAST`: SQLite puts it first by default). The key of the
  node's table always comes after the written keys: rows the orderBy leaves equal, or all of them
  without an orderBy, come in key order on every database (a key-less table keeps the engine's
  order). Strings sort by the database's collation (SQLite `BINARY`, PostgreSQL the column's), as
  ranges and min/max do; a definition that targets several dialects sorts and compares them by
  their bytes instead (see Dialects and targets).
  `limit` and `offset` are non-negative integers or params; a count param is refused when negative
  (SQLite reads it as no limit, PostgreSQL fails). `offset` needs an `orderBy` that sorts on every
  column of a key of the node's table, written as columns (`"id"`, `"./id"`; an expression or an
  alias does not count): rows with equal sort keys have no order between them, and would move
  between pages (on PostgreSQL the order of ties follows the plan; SQLite's rowid order hides it in
  tests). `limit` alone needs nothing: "the first N by this order", ties included, or one row, any
  row, are legitimate reads.
- **Pages by cursor.** `after` lists the sort keys of the last row read, one per `orderBy` item, each
  a literal or a param typed by its item (nullable when the item is): the node's rows are those that
  come after it in that order (keyset pagination), with the same `orderBy` covering a key as
  `offset` needs, so no row ties with the cursor. It compiles to `(k1 > c1) OR (k1 = c1 AND k2 > c2)
  ...` (`<` for `desc`), where a nullable key follows NULLS LAST: nothing comes after a NULL
  cursor on that key, NULL comes after any value, and its equality is NULL-safe. A literal item of
  the orderBy sorts nothing and is skipped. `after` replaces `offset` (both are refused together).
  To page backwards, reverse the orderBy and the page.
- **Groups.** `groupBy` lists paths (columns, or columns through `one` relations, not json): the
  node's rows are then its groups, one per distinct value of those paths (NULL is one value, as in
  SQL), always a list. In a grouped node, a path its `groupBy` lists is that value; `.` is the
  group's rows (`{ count: "." }`); any other column of the rows is the set of the group's values, to
  aggregate (`{ max: "likes" }`), and selecting it alone is refused. A `many` relation is refused
  there: aggregated per group, a row would count once per related row. `where` keeps rows before
  they are grouped, `having` keeps groups (it reads keys and aggregates). The groups come in the
  order of the keys unless an orderBy says otherwise, and the keys break its ties; `offset` and
  `after` need an orderBy that covers every key, as a key for rows. A group has no key and no
  relation: a node in its `select` starts from the root and reads the group's keys with `..`
  (`{ from: "/posts", where: { eq: ["user_id", "../user_id"] } }`). A grouped node is selected as a
  field only (not counted, tested, walked through by `$alias`, nor locked). `groupBy: []` is
  refused: the aggregates of every row are root fields (`{ count: "posts" }`).
- Path segments: `name` (column or relation), `$alias` (a field of the selection), `.` (current
  row, optional), `..` (parent row, only at the start), leading `/` (the root: tables), `~new` (the
  row proposed to an upsert, only in `onConflict.set` and `onConflict.where`). `..` and a `one`
  relation give one value, nullable if the relation is; a `many` relation or `/` give a set.
- Operators: comparisons `eq neq lt lte gt gte`, NULL-safe `isDistinct isNotDistinct`, logic
  `isNull and or not`, values `concat add sub mul div coalesce required` (`div` gives NULL by
  zero, so it is nullable unless every divisor is a number other than zero; integers divide
  whole; a boolean reads `true`/`false` in a `concat`, which refuses reals and decimals
  across several targets),
  aggregates
  `count sum min max`, `avg` (`sum` and `avg` take numbers; `avg` is an approximate `number`, NULL
  over no value: SQLite computes a double, PostgreSQL a `numeric` that the JSON parser reads as a
  double), `countDistinct` (the distinct values that are not NULL, `COUNT(DISTINCT ...)`; json has
  no equality, it is refused), `exists` (rows: compiled `EXISTS`, never unknown),
  membership `in`, text tests `startsWith endsWith contains`.
- `in: [value, set]`: the set is a list (`[1, { param: "a" }]`, empty is false, `null` refused as in
  a comparison), a list param (`{ param: "ids" }`, typed `readonly T[]` from the value; PostgreSQL
  `= ANY($1::type[])`, SQLite `json_each`), or a path giving a set of values
  (`"comments/user_id"`). It is unknown when the value or an element may be NULL.
- **No `like`.** Its case folding (SQLite ignores ASCII case, PostgreSQL does not) and its escapes
  differ between engines. `startsWith`, `endsWith` and `contains` are exact and case-sensitive on
  both, with no pattern characters; a case-insensitive variant waits for a defined case folding.
- NULL: a comparison with a nullable operand is `boolean | null`; `where` keeps only `true`; `not`
  requires a boolean that is never unknown; `neq` refuses a nullable operand; comparing with `null`
  is refused except with the NULL-safe comparisons. `required` asserts a value is there: if not,
  the NOT NULL constraint fails the write. It compiles to nothing.
- **No read feeds a write.** `values` reads literals, params and `..` (the parent row, created
  before, as the database returned it); `set` also reads the columns of the row before the update;
  `onConflict.set` and `onConflict.where` also read `~new`. A path that crosses a relation there is
  refused. `where`
  (update, delete) and the `select` of a write use the whole read grammar; a delete's `select`
  reads the deleted row's columns only, and so does the `select` of a create or an update of a
  table without a key.
- **Nested rows.** A relation in `values` takes the mutations of its table without naming it:
  `{ create, onConflict }`, as at the root `{ create: table, values, onConflict }` with the values
  in place of the table. `create` takes a list through a `many` relation, one row through a `one`
  relation. Always this object, never rows given as they are: in the `set` of an update, rows given
  as they are would read as an assignment of the relation, where they add rows; one form in both
  places keeps one rule for the types and the checker, and no column name (`create`, `update`) can
  be taken for an operation. Rows given as they are are refused with what to write
  (`'comments' is a 'many' relation: write its rows as { create: [...] }`). The schema says which
  key is which: a column takes a value, and an object of one key given to it is an expression, so a
  misspelled operator (`{ addd: [...] }`) is reported as an unknown operator, not as a row; a list,
  or an object of several keys, is refused as a row. A key of neither is read by the shape of what
  it is given. A `one` relation whose
  foreign key the row holds creates its row first: its key fills those columns (writing them too is
  refused, `'user_id' is filled from the row of 'author'`), and its row cannot read `..`, created
  after it. When its `onConflict` leaves the existing row as it is (`DO NOTHING`, a `where` that
  keeps it), no row comes back: the row is read back by the conflict's key, which its values must
  give (`existingRow`, one more statement; a `set` takes it in the same one, but as an `UPDATE`:
  update triggers run, PostgreSQL writes a new row version). The other relations create
  their rows after the row, their foreign key filled from it. Through a `one` relation and an
  `onConflict` that keeps the existing row, a create takes an existing row by a key or creates it, in
  one statement and without a race (`ON CONFLICT` is atomic on both databases).
- **Reading through the row's relations in an update's `set`.** A path through a `one` relation or
  an aggregate of a `many` one compiles to a correlated subquery in the `UPDATE` itself (scope
  `setRead`). A relation is joined on the foreign key the `set` writes, compiled again in place
  (`RowRef.written`): the relation as the update leaves the row, its own columns as they were. A
  root table (`/posts`) stays out: what a write reads hangs off the written row.
- **`connect` of a `one` relation whose foreign key the row holds.** Its row is read before the row
  is written, by a `where` that fixes a key of its table (one row; `..` is out: the row is not
  written yet), and its key fills the foreign key like a row created first (`referredRow`). No row:
  `GraphMissingError`, the default, since leaving the foreign key NULL or as it was would be
  silent; `onMissing: { create }` creates it instead (the value `onMissing` takes was chosen for
  this). It counts as one `connect`, created or not. A root update takes it too, and `create`:
  the row is written first, and its key fills the foreign key through `fill` slots, bound at the
  run (`Execution.fills`), so the update's plan stays compiled once. A path through that relation
  in the same `set` reads the new row (the foreign key is substituted by the slot).
- **Reading through the row's relations in a create's `values`.** Only `one` relations: the row
  reaches them through the foreign key it is given, compiled in place (`creatingEnv`: its own
  value, or the value its parent row or a relation's row created first gives). A path whose
  relation's foreign key it is not given is refused, from its syntax (`unreachedRelation`,
  `Unreached`: the first segment of each path that starts at the row). Values are read as the row
  is inserted: what is written through its relations after it does not reach the rows of its `one`
  relations, so nothing is written last.
- **Columns written last.** In a mutation that writes through relations, such a column would read
  the related rows before those writes, while the common need (recount after adding, removing) is
  after them; a second mutation would have to find the same rows again, which a changed `where` or
  a `limit` makes hard. So it is left out of the row's statement and written last: one `UPDATE` by
  the written rows' keys (`writeLast`), once every write through relations is done, the deepest
  level first, before the select reads the rows back (no direct `RETURNING` then). A `set` with
  only such columns reads its rows first: the row is written once. Whether a column reads through
  a relation is decided from its syntax (`readsRelation`, `ReadsRelation`): a path with a `/`, an
  aggregate, a node. It reads the row's columns as they were, so it cannot read one the first
  statement writes (`lastIssue`): it would read it as written. The rows below read it with `..` as
  it was: they run before it, and refusing it would cost the types a walk of every level below.
  The "before" value stays easy: a mutation or a query before it, with the same `where`.
- **Rows created by an update.** In the `set` of an update, the relations that take the row's key
  (a `many` relation, a `one` relation whose foreign key is the target's) take `{ create,
  onConflict }` as in `values`. They are created for each updated row, after the `UPDATE`,
  their foreign key filled from the row as updated, which `..` reads. A `one` relation whose
  foreign key the row holds is refused (`'author' gives its key to the updated row: write its
  foreign key 'user_id'`): its row would be shared by every updated row, and writing the key says
  which. A `set` writes at least one column or relation.
- **Related rows updated and deleted.** In the `set` of an update, a relation that takes the
  row's key also takes `update: { set, where }` and `delete: { where }`, of the related rows
  `where` keeps (all when left out: bounded by the updated rows). Per relation, `delete`, then
  `update`, then `create`, a fixed order. A `delete` or an `update` is one statement for all the
  updated rows, cut in chunks: `WHERE fk IN (their keys)`. `..` reads the row they belong to, as
  updated: a value that reads it is a subquery that joins it (`(SELECT ... FROM posts AS
  "~parent" WHERE "~parent".id = comments.post_id)`), a where that reads it an `EXISTS` on the
  same join; a correlated subquery runs the same on both databases, where `UPDATE ... FROM` and
  `DELETE ... USING` differ, and a `RETURNING *` beside a `FROM` would give the joined table's
  columns too. Their scope is `relatedScope`: its parent is the row, whose own parents stay, so
  `../..` reads the row above it, and so on up to the updated row at the root. A related row's
  foreign key cannot be written by an update that writes through the related rows' own relations:
  they are matched to their row by that key, as written (`connect`/`disconnect` move them); the
  match compares the values as text, so an `int4` key and an `int8` foreign key (pg: `1` and `"1"`)
  match. The statement joins
  the rows above as far as the value or the where reads (`JOIN users AS "~parent_1" ON
  "~parent_1".id = "~parent".user_id`, `"~parent_2"`, ...), through the relations that reached
  each level (`Up`), only when it reads them. An updated related row writes through its own
  relations the same way (`RETURNING *` gives its keys and its columns to them); each one keeps
  the rows above it (`WrittenRow.env`, matched to its row by the foreign key), which the rows
  created under it read with `..` and `../..`, as in a create. A delete has no nested operations: the `ON DELETE` of
  the schema says what happens to the rows of a deleted row.
- **connect and disconnect.** Through a `many` relation (the foreign key on its rows): `connect:
  { where }` writes the key of the row into the rows of the relation's table its `where` keeps,
  among all of them (`UPDATE comments SET parent_id = $1 WHERE ...`, `..` reads the row, its
  values inline); it needs one row to give the key of, an update whose `where` fixes a key or a
  create of one row, and a `where` (`true` for every row). `disconnect: { where }` sets the foreign
  key of the related rows to NULL, one statement for all the rows like `update`; a foreign key
  that cannot be NULL is refused (`delete` its rows instead). No `set` (replace the related rows):
  `disconnect` then `connect` in one relation writes it, in that order. A `one` relation whose
  foreign key the row holds is connected by writing that key; a `one` relation on the other side
  (1–1) would need its old row disconnected first: later, with `set`.
- **Updates through relations only.** An update whose `set` writes no column, only through its
  relations, reads its rows (`SELECT t.*`, not named: a `*`) instead of updating them: no
  `UPDATE`, so no update trigger, no row version, no lock (`lock` is for that). Its result is the
  number of rows found, or their `select` read back; `onMissing` counts them. The rows found are
  needed for that count, so the `SELECT` stays even when the where fixes a key. A related row that
  writes through its own relations only is read the same way.
- **limit on updates and deletes.** `orderBy` and `limit` keep the first rows of the `where`:
  `WHERE <where> AND key IN (SELECT key FROM t AS "~limited" WHERE <where> ORDER BY ... LIMIT
  n)`, a row value for a key of several columns. The where again outside: PostgreSQL checks the
  outer condition again on a row it waited for, not the subquery, so a concurrent transaction that
  took a kept row first makes the second write nothing, rather than write it again. PostgreSQL has no `UPDATE ... LIMIT`, SQLite only with a compile-time
  option. The `orderBy` covers a key, as for `offset`: rows with equal sort keys would make the
  rows written depend on the database. `orderBy` without `limit` orders nothing and is refused.
- **Counts per operation.** Without `select`, a mutation that writes through relations gives `{
  count, set }` (an update) or `{ count, values }` (a create): the paths of its definition, each
  operation's number where it is written, `{ count, set }` / `{ count, values }` again for an
  operation that writes through relations itself. Relations live under `set` / `values`, beside
  `count`: a relation named `count` (or after its own table, `users.users`) cannot clash. The
  object is built from the definition, every operation at 0 (`countsOf`; a list's rows merged),
  then counted as the statements run: totals over the rows above, not one per row. A statement
  whose rows are not read runs with `executor.run`, which gives the number of rows it changed
  (node:sqlite `run().changes`, pg `rowCount`), so a delete of 100,000 rows sends no row back;
  one whose rows are read (`RETURNING *` for the level below) counts them. `connect` skips the rows
  already connected (`IS DISTINCT FROM` the key, `IS NOT` on SQLite): not written again, not
  counted. `create` counts the rows an upsert returns, created or taken (SQLite cannot tell them
  apart). Cascades are the database's, not counted. With `select`, no counts: the select opts out
  of the default result.
- An optional key written `undefined` is absent, in the checker and in the types. A key whose type
  may be `undefined` is validated for the rest of its type, and the result types take both cases:
  a `where` that may be absent fixes no key, a `select` that may be absent adds `number`, and the
  params of such a key are optional. The `where` of an update or a delete may not be absent.
- `update` and `delete` need a `where`; `where: true` writes every row on purpose.
- A param's type comes from its position (the column written, the other operand of a comparison,
  an arithmetic or logical operand). Two params face to face are refused; a param used with two
  scalars is refused; a param is nullable only if every position takes NULL.

## Results

A `many` node gives `Row[]`; a `one` node `Row`, or `Row | null` when its relation is nullable or
it has a `where`; `count` a number; `sum`, `min`, `max` a nullable value. A `many` node whose
`where` fixes every column of a key of its table is a `one` node, `Row | null`: `eq` between a
column of the row (`"id"`, `"./id"`) and a fixed value (a literal, a param, a `../` path), alone or
under `and`. `or` fixes nothing, nor does `isNotDistinct` (a unique key may hold several NULLs).
Such a node is no longer a set: `count` refuses it. A create of one row gives
`Row` (`Row | null` with `set: "nothing"` or an `onConflict.where`), of a list `Row[]`; update and delete give `Row[]`, or
`Row | null` when their `where` fixes a key by the same rule (`null`: no row matched, nothing was
written); without `select`, every mutation gives the number of rows written.

`onMissing: "fail"` (a node of the query's root, an update, a delete) takes the `null` out: no row
fails the run with a `GraphMissingError`, after the statement, so a mutation's transaction rolls
back with it. A list is typed non-empty, `[Row, ...Row[]]`: the run already guarantees it, and the
type lets `rows[0]` be a row without a check.
The name follows `onConflict` and `onLocked`: it says what happens when no row matches, and the
`where` already says whether one row or several were expected, so no `"one"` / `"some"` count is
needed. A value rather than a boolean: `connect` may take `{ create }` later (connectOrCreate).
Refused on a nested node, where one missing row would fail every other row of the result. The
error holds the table and the node's path, never the values searched for (they end up in logs).
A root node whose `from` is a source (ADR 0063) takes `onMissing` like one that reads a table. Its `GraphMissingError` names in `table` the table its innermost source reads (through sources of sources, the one whose `from` is a path), by its name in the schema, and its message keeps the form `no row of '<table>' for '<path>' (onMissing: "fail")`. `table` stays the name of a schema table, so the error's public type does not change (an optional or nullable `table` would change the API of `@uncutsql/query`), and refusing `onMissing` there would refuse a root node that ADR 0063 Decision 1 accepts. `onMissing` written on the source itself stays refused (`onMissing takes a node selected at the query's root, not a source`).

## Profiles

The package receives its schema and never derives it: `@uncutsql/generator-query` does, from the
TypeScript application contract (version 4,
[ADR 0059](../../docs/adr/0059-database-facts-in-the-application-contract.md)), so the package
depends neither on the generator nor on the mapper (`scripts/check-codegen-boundaries.ts` holds it
to no project dependency; the dialects and the generator are edges of its tests alone). The
derivation, its naming of relations and its tests live in the generator.

Each column's select representation reaches the schema as `read`: `bigint`, `number`, `string`,
`boolean`, `date` (`Date`), `binary` (`Uint8Array`), with its literal values (an enum), which the
runtime checks. Its TypeScript type does not: the generated module declares it (`Columns`, with
`Brand` and the mapper's named types) and carries it in the type of `schema` alone, as
`"~columns"`. `ColumnTs` reads it there; a column without one is typed after its `type`. The
package never builds a brand, so it agrees with the other generators whatever `Brand` the mapper
chose (a string key by default, or the symbol of `@uncutsql/typescript`).

The tests take their schemas from the generator (`tests/fixtures.ts`), as an application does.

The decoder reads each value as its column's representation and refuses what does not fit (a date
that does not parse, a non-integer for a bigint) with `GraphDecodeError`; params are checked the
same way and encoded for the driver (a bigint as text for pg, a `Date` as ISO text for SQLite).
The types carry the column's TypeScript type in `Value` (`ts`), so a branded key keeps its brand in
results and in the params compared with it or written to it. That field costs about 16% more
instantiations on the test definitions (313k to 363k).

## Types and checker: one set of rules, two places

The types check a definition written as a literal, where it is written: the definition is
mirrored, and each wrong leaf is replaced by its message (`✗ ...`), which TypeScript shows on the
leaf. The checker (`check.ts`) applies the same rules at runtime, to every definition: one built
dynamically is only checked there, and its issues are returned, never thrown. `tests/check-cases.ts`
lists the negative cases with their locations; `tests/types.test.ts` compiles them and expects the
same messages from the types (the checker also lists the valid next segments).

Decisions that keep the types fast and correct:

- **Scopes carry their own columns, keys and relations.** A table scope uses the schema.
  A derived row uses its source (below). Type instantiations before → after were
  library 38,099 → 40,309, aliases 45,046 → 46,051, create 4,051 → 4,147, feed 11,329 → 11,951,
  grouped 6,458 → 6,851, nested 45,612 → 51,864 and update 5,409 → 5,426.
- The runtime derived-source change raised library instantiations from 40,309 to 40,501.
  Case costs stayed at aliases 46,051, create 4,147, feed 11,951, grouped 6,851, nested 51,864
  and update 5,426.
- **A derived row's scope comes from its source** (`DerivedRows`): its columns are the source's
  select fields, typed in the source's own scope (`..` reads the row around the node) and kept
  as `Value`s with their scalars and TypeScript types; its keys and relations are empty and its
  table is `null`. A field that gives a set is not a `Value` column and is refused. The params
  walk queues a source as one more node (`SourceWork`), so a source of a source adds a step,
  not a nested instantiation. The `derived` case (Decision 1's aggregate of aggregates and a
  correlated source) costs 15,550 instantiations. With derived sources typed: library 40,667,
  aliases 43,196, create 4,166, feed 12,390, grouped 7,027, nested 52,568, update 5,470.
- **A create with `from` in the types.** `ValidateRow` takes the source's row as a `Source` scope:
  the values are checked against the written table's columns but read in that scope
  (`FromScope`: the source node resolved at the root with `write: "values"`), its nested rows give
  one message. `from` is checked by `ValidateNode` on the bare node the checker builds
  (`FromNode`); the params walk queues it as a node, and the values are read in `FromScope`
  (`CollectFrom`). No new walk. Instantiations before → after: library 41,513 → 41,922, create
  4,166 → 4,195, update 5,470 → 5,483, the other cases unchanged (±1); `createFrom` costs 8,053.
  Every nested value under `from` (a column given a list or a row, a relation given rows or a
  write) gives the one `NestedFrom` message, as in the checker. `ValidateFrom` replaces the messages
  of `onMissing` and `lock` on a node `from`, which the checker validates without those keys. `checkFromSource` (checker) does this split for the root and under a relation.
- **A create with `from` under a relation.** The types reuse the one-row check for `connect` and
  validate the values with the relation's foreign key filled. `FromParent` gives the source an
  existing parent row, and `CollectFrom` uses the same node walk for root and relation creates.
  Instantiations before → after: library 41,988 → 42,484, `create` 4,195 → 4,211, `createFrom`
  8,053 → 7,998. The new `nestedCreateFrom` case costs 8,170. Other cases were unchanged.
- **`ParamsOf` collects the params of every node's `orderBy`** (since QDS-02, f4267c75): before,
  a param in a sort key (`{ asc: { add: ["likes", { param: "shift" }] } }`) was missing from the
  published `ParamsOf`, though the run needs it. A fix users see: the QDS-06 changeset names it.
- **What a derived row keeps (one function, `Checker.copied`, used by keys and relations).** A
  field copies a column when it is a plain path (no `/`, no `..`, no `$alias`) naming a column of
  the source's own scope: its table, or the derived row of the source it reads, so a source of a
  source keeps what the inner row kept. An expression, an aggregate, a literal, a param or a path
  through a relation copies nothing.
  - Keys: a non-grouped source keeps each key of its scope whose columns it all copies, in its
    field names (a `limit` does not remove it). A grouped source's key is the fields copying every
    group key, when each is a plain column path; otherwise it has none. A key with a column copied
    by several fields is not kept (it would have several names; the types cannot see which field
    comes first): no `Row | null` by it, `offset` and `after` refused.
  - Relations: a `one` relation is kept when the columns it holds are all copied, by any field
    (`on` is rewritten to the first copying field); a `many` relation when those columns are a
    key the source keeps, so a key copied twice loses it, with the plain unknown-segment message. Any
    other relation is unknown, with `the source does not copy 'a', 'b'` (the missing columns of the
    scope it was read from, kept through a source of a source); the usual literal hint is dropped
    then. `Scope.lost` holds them.
  - A keyed source gets what a keyed table gets: `Row | null` by key, its key as default order and
    tie-breaker (the compiler reads it from the scope), `offset` and `after` (their messages name
    "the source"). Only a source without a key keeps the "has no key" refusals; a grouped node over
    it pages its groups by its `groupBy`, as over a table.
  - Its twin in the types is `Copied` (typing/read.ts), used by `Kept` to fill the derived row's
    `keys` (from the columns copied once, `Twice`), `relations` (`on` renamed: to every field
    copying a column twice, which no read sees) and `lost` (the message's column list, as text).
  - Cost (TypeScript 5.9): library 40,915 → 41,504 instantiations; `derived` 15,550 → 22,507
    (the keys and relations need the source's scope, which only the columns read lazily before;
    budget raised 19,500 → 24,000); new case `derivedRelations` 18,483; aliases 43,196 → 43,216,
    feed 12,390 → 12,476, grouped 7,027 → 7,050, nested 52,568 → 54,302, create 4,166 and update
    5,470 unchanged.
- **Resolution carries no alias trail.** TypeScript caches an instantiation by its arguments; a
  trail argument made every reference to an alias retype its whole definition (~1100
  instantiations per reference in the sketch, ~90 now). The trail lives in a syntactic cycle walk
  (`CyclePath`), which only runs to name a cycle once a path fails; resolution is guarded by
  `CycleAt`, keyed by scope and alias. The walk carries the aliases it already proved free of a
  cycle (`Done<visited>`), so an alias read through several paths is walked once: twelve aliases
  that each read every one before them cost 305k instantiations without it, 46k with it. A chain
  stays quadratic (32 aliases: 121k), and its depth is bounded by TypeScript's (about 40 aliases
  chained one after the other, 48 before the visited set). A set of safe aliases computed once per
  definition would make it linear; nothing has needed it.
- **Scalars, not TypeScript types, in the walk.** Values carry the checker's scalar (`string`,
  `number`, ...), so messages match; TypeScript types are only produced for results.
- **Mutations are validated through a homomorphic mirror** (`[K in keyof M]`): a conditional or
  non-homomorphic mapping in the constraint of `mutation(...)` makes it circular. Keys a mutation
  must have (`where`, `values`) are added on the parameter instead, where a missing key cannot
  intersect with a literal into `never`.
- Mapping over a tuple goes through a helper whose parameter is the tuple (`ValidateChildren`,
  `KeyMatches`): a mapping over `keyof X["prop"]` is not homomorphic and maps `length` too.

## Compilation

An inline source compiles to a derived table whose columns use the source's field aliases. Its
filters, grouping, order and pagination apply before the reader sees its rows. The reader uses
the source fields' scalar shapes to decode its result. Correlated sources are inside the reader's
subquery and can refer to the enclosing row on both engines in the same statement.

A create with `from` compiles to one `INSERT INTO t (columns) SELECT values FROM source`, whatever
the number of rows (a source's rows are those of its node, with its `where`, `orderBy`, `limit`).
SQLite cannot parse `ON CONFLICT` right after a bare `FROM` (it reads `ON` as a join's), so a
create with an `onConflict` always has a `WHERE` (the source's own, else `WHERE TRUE`) and an
`ORDER BY` (a select-less node's orderBy then its key; for a source with a select, the key it keeps): the first row of a new key is the one written; the checker and the types require the source to have a key, so that this order is total. Without
`select` the statement returns the rows written, counted; a `select` of the written table's own
columns is its `RETURNING`; any other `select` reads the rows back by their first key.
Under a `many` relation of one parent row (`create: { from, values }`) the same statement runs in the
write order of the relation's other writes, `create` last, once per parent row, with its key bound as
the foreign key columns; its count goes into the mutation's counts.

A query is compiled once per definition and dialect it runs on, the first time it does (a `WeakMap`
on the checked definition, keyed by the executor's dialect; nothing is compiled ahead for the
targets), with
the shapes its result is decoded by: only its params change between runs. Its statement carries a
name, a hash of its text, which the PostgreSQL executor gives `pg` (a named statement, parsed and
planned once per client); `sqliteExecutor` keeps up to 256 prepared statements per connection,
by text. A mutation keeps a plan per definition and dialect, worked out on its first run: whether
it gives one row, whether its select comes back with the write, whether its list is created
several rows at a time; the shapes it decodes by; the statement of an update or a delete; its
select compiled once to read rows back (a `Fragment` that each chunk's statement starts with,
`Compiler.resuming`, so its placeholders keep their numbers). A create's statements depend on its
rows and are compiled at each run. An update's or a delete's statement is named like a query's,
unless it is a `RETURNING *`. On SQLite, in memory: an update 17 to 12 µs, with a read back 30 to
21 µs, a delete 10 to 8 µs; what is left is Effect, binding and decoding. A query built at
runtime writes its literals in its text, so naming those would leave a prepared statement per
text on each PostgreSQL client. A typed definition rebuilt per run with a value written in its
text (`limit: pageSize`) would too: an executor names 256 texts at most, then runs new ones unnamed.
The names are never given to a `RETURNING *`, whose columns would
change under a cached plan when the table does. A small query on the test data: 87 to 19 µs on
SQLite, 197 to 155 µs on PostgreSQL.

A grouped node compiles in two levels: a derived table of its rows (its `from` and `where`), whose
columns are the values it groups by (`k1`, ...) and the arguments of its aggregates (`a1`, ...),
each compiled as for a row; then `GROUP BY` on those columns, `HAVING` (with `after`), the order,
the bounds and the JSON aggregate of a node. Grouping by plain columns keeps a key through a `one`
relation (a correlated subquery per row) out of `GROUP BY`, where PostgreSQL would have to match
expressions.

A node is a correlated subquery that aggregates its rows as JSON (SQLite `json_group_array` /
`json_object`, PostgreSQL `json_agg` / `json_build_object`). A query of one root node reads that
node's rows as rows, one column per field holding what the JSON object would hold (PostgreSQL wraps
values in `to_json`, so dates and numbers read as in a nested node; SQLite gives nested nodes and
json values as text, parsed when decoded). Any other query is one `SELECT` of one JSON object. A path is a chain of `FROM` items from the row it starts at; a `$alias` that names a value is
inlined where it is defined, one that names a node gives its rows (its `from` and `where`; a node
cut by `limit` or `offset` becomes a derived table, sorted by its `orderBy`). A JSON aggregate keeps
no order from its subquery: the sort keys are selected next to each row object and read again by the
aggregate's own `ORDER BY` (`json_agg(o ORDER BY ...)`, SQLite 3.44+). A sort key is recomputed
there even when it names a selected `$alias`. SQLite loses the JSON subtype across a subquery, so nested
JSON is wrapped in `json(...)`; its booleans come back as 0 or 1 and are decoded from the result
shape. **No number is rounded silently.** A decimal travels as text and stays a string. An integer
column whose domain may go beyond 2^53 (`wide` in the schema: PostgreSQL `bigint`, SQLite
`INTEGER`), a sum of integers, and an integer computed from a wide one (`add`, `sub`, `mul`,
`div`), travel as text too: decoded as a number when it holds the value exactly, refused with
`GraphDecodeError` (and its path in the result) when it does not. `count` stays a number. The row a
write returns comes from the driver, not from JSON: `sqliteExecutor` reads its integers as bigints
and keeps those beyond 2^53 so, and pg gives a `bigint` as text, so a generated key fills the
foreign keys of nested rows exactly. Literals are written in the SQL (strings escaped, NUL
refused); params are placeholders, numbered in the order of the final text, and cast in
PostgreSQL only where nothing around them gives a type (arithmetic, concat).

Mutations run in one transaction. Transactions nest as savepoints (`graph_<depth>`). Which
transaction a fiber is in, and the connection it uses, is held in a `Context.Reference` keyed by
executor (inherited by forked fibers). Each level has a semaphore: the statements of a level take
its permit, and a nested transaction holds it until it commits or rolls back. The outermost
transaction holds a session: the connection's permit for one connection, or a client lent by the
pool, which has no permit outside transactions. A rollback that fails is ignored, and the body's
failure is kept. A commit that fails fails the transaction. `advisoryLock(executor, key)` takes a
PostgreSQL advisory lock for the transaction (`pg_[try_]advisory_xact_lock[_shared]`); only the
transaction-scoped ones: a session lock would stay with a pool's client after the transaction. The options are typed by the
executor's dialect (`TransactionOptions<D>`, the common ones for several), and checked again when
the transaction opens: only known values reach the `BEGIN`.

`connect` runs the same Effects and turns them into Promises: a failure rejects with the error
itself (`Cause.squash`), not a wrapper. A Promise body has no fiber to carry the transaction across
its awaits, so it gets a handle, `tx`, that holds the transaction's context, captured when the body
starts: what runs through it is provided that context. The body is an `Effect.promise` (a rejection
is a defect, which rolls back and comes out as the rejection). The transaction commits only once the
runs started through `tx` have settled, awaited or not: none can reach a connection after its
`COMMIT`, or a pool's client after it is released. After that, `tx` refuses to run. `safeRun`
resolves with the typed failure of the `Exit` (`Cause.findErrorOption`) and rejects only with a
defect or an interruption. A query in a transaction has no savepoint of its own: on PostgreSQL its
failure aborts the transaction, even through `safeRun`.

A create of a list without `select`, nested rows or `DO UPDATE` writes its rows several at a time:
consecutive rows that write the same columns share one `INSERT ... VALUES (...), (...)`, cut at 500
rows and at 32,766 placeholders (SQLite's limit, under PostgreSQL's). A list with a `select` whose
rows each give their key (a param or a literal for each column of the first key), without nested
rows or `onConflict`, is written the same way, then read back in one `SELECT` per 500 rows: the
database gives each row read its position in `values` (`CASE WHEN key = $1 THEN 0 ...`), so a key
is compared as its column compares it, not as JavaScript would. Any other create writes one
row at a time (`INSERT ... RETURNING *`). A `select` needs it: no dialect says in which order a
multi-row `RETURNING` gives its rows, so the result could not follow `values`. So does `DO UPDATE`:
it cannot meet one key twice in a statement (PostgreSQL refuses it), where one row at a time
updates the row the list created just before. The rows of the `one` relations whose foreign key the
row holds (`foreignKey: "local"` in the schema) come first: their returned key fills those columns.
Then the row, then the rows that hold its key (a `many` relation, or a `one` relation whose foreign
key is the target's): they get their foreign key from the returned row, and `..` reads it. Upserts
are `ON CONFLICT ... DO UPDATE / DO NOTHING`; `onConflict.where` is the `WHERE` of `DO UPDATE`
(both dialects have it): the existing row is updated, and returned, only when it holds, so a create
of one row gives `Row | null` with it, as with `"nothing"`, which it refuses (nothing to decide).
Update and delete use `RETURNING`; the rows an update creates are written after it, row by
updated row, as the nested rows of a create. The `select` of
a create or an update that reads only the written row's columns (columns, literals, params and what
is computed from them: no relation, alias, aggregate or node) comes back with the write, compiled
into its `RETURNING`: one statement per row written. Any other reads the written rows back by their
first key, with the read grammar, after the write (and after the nested rows of a create), in one
statement per thousand rows (`key IN (...)`, a row value for a key of several columns), and puts
them back in the order they were written: a `RETURNING` subquery would see the database as it was
before the statement. A table without a key
has nothing to read back by: its `select` reads the written row's columns only.

## Read strategies: measured

Benchmark of 2026-12-13 (script kept out of the repo in `.local/graph/bench/query/bench.ts`): the
test schema with indexed foreign keys, 1,000 users, 10,000 posts, 100,000 comments (10 per post),
SQLite in memory and the embedded PostgreSQL 18 on a Unix socket (no network round trip), medians of
30 interleaved runs on a loaded machine (load 7-8). Every strategy returns the same rows.

- **json**: the current compiler, one statement, one JSON value.
- **hybrid**: one statement, the root node's rows as native rows, its nested nodes as JSON columns
  (prototyped with the compiler's own pieces).
- **per level**: one statement per node level (`WHERE fk IN (...)`), assembled in JS.

| Shape                                      | SQLite hybrid | SQLite per level | PostgreSQL hybrid | PostgreSQL per level |
| ------------------------------------------ | ------------- | ---------------- | ----------------- | -------------------- |
| 1,000 posts, flat                          | 0.34x         | 0.33x            | 0.56x             | 0.52x                |
| 200 posts + comments                       | 0.72x         | 0.88x            | 0.76x             | 0.77x                |
| 2,000 posts + comments (20,000 rows)       | 0.67x         | 1.22x            | 0.77x             | 0.73x                |
| 200 posts + author + comments with authors | 0.73x         | 0.55x            | 0.82x             | 0.45x                |
| 200 posts + 3 latest comments each         | 0.69x         | 2.42x            | 0.92x             | 0.68x                |

Times relative to json (json: 1.0 to 33 ms). Per level takes 1 to 3 round trips where the others
take one; none is counted here.

- Hybrid beats json on every shape: the root aggregate (and, on SQLite, the `json(...)` that parses
  each nested value again) is pure overhead for the outer level.
- Per level wins where a `one` relation is read under a `many` one (an author per comment): json
  runs a correlated subquery per row, per level one `IN` lookup joined in JS. A `one` relation
  compiled as a join, in the single statement, would be the first thing to try against that.
- Per level loses on SQLite for large trees and for a limit per parent (window function), and
  would need a read transaction for a consistent snapshot, parent columns joined into child
  conditions (`../user_id`), and paths across levels: a planner of its own.
- Native rows bring native driver types back: pg gives `bigint` and `numeric` as strings, so the
  hybrid decodes by shape at the root as the JSON path must for nested values.

## Dialects and targets

The schema records the dialect it is replayed by (`GraphSchema.dialect`), and an executor its own
(`GraphExecutor<"sqlite">`). A database's targets are the schema's dialect, or those named with
`database(schema, { targets })`, which must include it. They travel in the type of each definition
(`TargetsOf`) and in `checked.targets`: `run`, `connect` and `connectEffect` take only an executor of a target, in
the types and at runtime. A definition stays a value, bound to no connection: the dialect is fixed
when the schema is generated, the connection when the definition runs.

Portability is only claimed between the dialects the graph compiles for, never for SQL at large.
The grammar was audited for parts that compile on both but give different results; each one found
is normalized, and `tests/portability.ts` runs them on both databases (PostgreSQL with an ICU
collation, as a database created with a locale has):

- the order of rows without an orderBy, and of ties: the key comes last (on every target);
- a division by zero: NULL on both (PostgreSQL fails the statement), typed nullable;
- a boolean in a `concat`: `true`/`false` (SQLite writes 1/0);
- a real or a decimal in a `concat` is refused across several targets: each engine writes it its own way
  (`1.0` and `1`, `0.33333333333333332` and `0.3333333333333333`, `1.0e+20` and `1e+20`), and SQL
  has no portable way to format it. The application formats it; one target writes it as its
  database does. Values carry whether they may not
  be whole: a `real` or `decimal` column, a number literal with a fraction, and what is computed
  from them (arithmetic, `sum`, `min`/`max`, `coalesce`); integers and their division stay whole;
- text order: sorts, ranges (`lt lte gt gte`), `min`/`max` and value sets follow each database's
  collation. Across several targets they use the bytes (`COLLATE BINARY`, `COLLATE "C"`): the same
  order everywhere, but a PostgreSQL index of the column's collation no longer serves them.
  Equality needs nothing: a deterministic collation compares bytes. One target keeps its
  database's order, the one its users expect.

Agreed as they are: integer division (truncated on both), text tests, `in`, `coalesce`, NULL in a
`concat`, sums and their empty sets, NULLS LAST.

Out of scope: the schema. The targets promise that the definitions work on each dialect, not that
a database moves from one dialect to another; that is a migration, outside the graph. The schema
stays the one replayed from its dialect, and a column can differ on another (an SQLite `INTEGER` is
64-bit where a product beyond PostgreSQL's `integer` fails; SQLite gives `BOOLEAN`, `TIMESTAMP`,
`DATE` and `NUMERIC` columns a number type, its affinity).

Out of scope too: parts specific to one dialect. The grammar is the part every dialect it compiles
for runs the same way.

## Tests

- `generated.test.ts`, `profile.test.ts`: the modules the type tests import are what the generator
  writes from the fixtures' SQL (`tests/generated/*.ts`, regenerate them with `moduleOf` of
  `tests/fixtures.ts`).
- `check.test.ts`: the checker's messages and locations (`check-cases.ts`), param positions.
- `types.test.ts`: parity of the types with the checker. `types.check.ts`: result and param types
  (compile-only, run by `check:types`).
- `sqlite.test.ts`, `postgresql.native.test.ts`: one scenario (`scenarios.ts`) on both databases;
  the native test uses the shared embedded server (`UNCUTSQL_POSTGRES=off` skips it).
- `portability.ts`: the parts of the grammar each database would run its own way give the same
  results on both (from `sqlite.test.ts` and `postgresql.native.test.ts`).
- `api.test.ts`: `database(schema)`, `run` and `connectEffect`, typed and dynamic; the targets.
- `transactions.ts`, `locks.ts`, `promises.ts`: transactions, locks, and `connect`'s Promises (from
  `sqlite.test.ts` and `postgresql.native.test.ts`).
- `catalog.ts`, `catalog.test.ts`: a second schema for what the first one does not hold (a table
  without a key, ...), its scenario on both databases; its generated module is
  `tests/generated/catalog.ts`.
- `definitions.test.ts`: every `db.query` / `db.mutation` of `types.check.ts`, of the README and
  of the documentation (`docs/*.md`), read with the TypeScript parser: the ones the types refuse (`@ts-expect-error`,
  a documentation line marked `✗`) the checker refuses, the others it accepts, and they run on
  SQLite and PostgreSQL in a rolled-back transaction with the same result. A documentation example
  writes for the main schema, or the catalog for the tables only it holds.
- `type-cost.test.ts`: the instantiations of the library alone and of a few typical definitions,
  each under a budget about 25% above what was measured. Lower a budget when a change makes it
  cheaper; raise it only knowingly.

## To optimize

- A sort key that names a selected `$alias` (`orderBy: [{ desc: "$nbComments" }]`) is compiled
  again next to the row object, so the value is written twice per row. Measured on 10k posts
  sorted by their comment count, top 50 (2026-12-15): computing it once as a column of a derived
  table gains nothing (SQLite 5.66 to 5.71 ms, PostgreSQL 44.7 to 44.2 ms: both flatten the derived
  table again), a fence (`OFFSET 0`) costs more on PostgreSQL (52 ms), and reading the key back
  from the object (`json_extract`) costs more on SQLite (9.2 ms). Left as it is.

## Left out of v1

- Later, recorded by ADR 0063 so that nothing accepted has to be undone (not planned): identical
  uncorrelated sources written once in a `WITH`, after a measurement on both databases (a CTE
  used twice is materialized, which loses each use's own filter), grouped sources first;
  `db.with({ ... }).query(...)` for named sources, with recursive queries (`WITH RECURSIVE`); a
  source column holding a list, readable only by `select`; a create with `from` under several
  parent rows (parents × source); nested rows under a create with `from` on PostgreSQL alone, once
  ADR 0060 Decision 5 refuses a construct only when one of the definition's targets cannot run
  it; `union` and "first row per group".
- Several steps in one mutation, a read that feeds a write (`$step` targets).
- A `many` relation or an aggregate in `values` or an `onConflict` (scopes `values`, `conflict`:
  `one` relations only).
- `..` in a column written last: its `UPDATE` by key joins no row above (writeRelated's
  subquery on `"~parent"` would do it). `~old/...` for the value before the writes through
  relations, in the same mutation.
- `~old` in the `select` of an update (needs PostgreSQL 18 `RETURNING old.*`).
- `connect` and `disconnect` of a `one` relation on the other side (1–1). `connect` and `create`
  of a `one` relation whose foreign key the row holds in a relation's update (its rows' keys would
  be filled per chunk); an `update` of that relation's row.
- Views. Both dialects' semantic models leave them out (`status: "unsupported"`, no column facts):
  the graph needs their columns, types and nullability from the replayed SQL first, a change of
  the dialects that the other generators would see too. Read only once they come: no key, so no
  `Row | null` by key, no `offset` or `after`, no relation.
- An `onConflict` on a partial unique index (`CREATE UNIQUE INDEX ... WHERE ...`): it is not a
  key of the table, so not a key of `onConflict.on`, and its predicate would have to be written in
  each target's SQL for `ON CONFLICT (...) WHERE ...`. A unique index without `WHERE` on columns
  is a key like a unique constraint.
- Several rows of one create with a `select` whose keys the database makes, or with nested rows,
  in one `INSERT`: no dialect orders a multi-row `RETURNING`, so each row is written alone (see
  Compilation). Rows that give their key are not.
- A node without `select` as a field.
- `distinct` on its own: a `groupBy` without aggregates gives the distinct values.
- Aggregates of a `many` relation per group, and a column of a group selected as the list of its
  values.
- SQLite integer arithmetic beyond 2^63 (`add`, `sub`, `mul`) gives a REAL, silently. A read
  refuses it (a wide integer travels as text, and that text is no integer), `sum` fails with
  `integer overflow`, and a STRICT table refuses to store it; a non-STRICT table stores the rounded
  REAL. SQLite raises no error from an expression outside a trigger, so the write is not guarded.
- Without a profile, a non-STRICT SQLite `BOOLEAN` is a number and a wide integer beyond 2^53 is
  refused (a profile with `runtime: "bigint"` reads it).
- Profile representations the graph cannot decode (external types such as `Buffer`, unions of
  several types, nested lists and structs) fall back to the JSON value, with a warning. A
  representation only follows a column read directly (a path, `min`, `max`, `required`):
  `coalesce` and arithmetic give the scalar's type.
- A row created under a relation in a table whose columns include both `from` and `values`: an
  object holding both is read as a create from rows (`from` + `values`), not as a row.
- A node with a `limit` or an `offset`, or one whose `from` is a source, only starts a path: reached
  after another hop (`$a/$limited`, `$posts/$recent`), its rows would depend on the row before it,
  which needs `LATERAL` (a derived table that reads an earlier item of the same `FROM` chain; a
  SQLite probe of `count: "$posts/$recent"` with `recent` reading a source failed on 2026-12-17).
  The rule also covers a node that reaches a source through an alias (`$posts/$wrap`, with `wrap`
  reading `$recent`): the checker and the types test whether the reached rows are derived, not
  only the `from` written on the node.
  Both are refused, a source with `'<path>': '<head>' reads a source, it can only start a path in
  v1`, and stay so until a case needs it: SQLite has no `LATERAL` (window functions would stand in
  for it), and the usual need, the last N rows per parent, is a nested node, which works. The rule
  holds for every source, correlated or not: a source in a selected node reads relative paths from
  the row around it, so nearly every one is correlated, and telling them apart would be a second
  syntactic rule for the checker and the types to keep in step. Its sort keys are part of its
  rows: a cycle through them is refused like one through a `where`.
