# ADR 0060 — `@uncutsql/query`: a graph grammar over the SQL schema

**Accepted (2026-12-16).** This ADR records the decisions that shape `@uncutsql/query` before its
first publication: what a definition is, where its rules live, what it compiles to, and the
guarantees it gives on SQLite and PostgreSQL. The details, measurements and the list of what is
left out are in [`libs/query/DEVELOPMENT.md`](../../libs/query/DEVELOPMENT.md); the grammar is in
[`libs/query/docs/`](../../libs/query/docs/README.md). Paths are relative to the repository
root.

## Context

- **SQL is the source of truth.** The schema of an UncutSQL project is its SQL, replayed by a
  dialect into a semantic model ([ADR 0001](0001-schema-code-generation.md)). The generators render
  what the mapper decides from it ([ADR 0059](0059-database-facts-in-the-application-contract.md)).
  An application still writes its queries by hand, or through a query builder (Kysely, Effect SQL)
  that knows the columns but not the relations, the keys or what a write does to related rows.
- **What an ORM brings and what it costs.** Prisma and Drizzle give nested reads, writes through
  relations and inferred result types, from a schema declared beside the SQL. That second schema is
  what UncutSQL refuses: nothing is declared beside the SQL.
- **What the engines give.** SQLite and PostgreSQL both build JSON in a statement, run correlated
  subqueries, `RETURNING`, `ON CONFLICT`. They differ in collations, integer width, NULL ordering,
  division by zero, row locks.

## Decision 1 — A definition is a value over the graph of the schema

The graph schema is derived from the application contract (tables, columns with the
representations the mapper decided, keys, foreign keys named by their constraint, the dialect). A
`one` or `many` relation is a foreign key read in either direction. A definition is a plain object
(`db.query({...})`, `db.mutation({...})`) whose paths walk that graph (`"author/first_name"`,
`{ count: "comments" }`, `..` for the row around). It is written once, typed where it is written,
and run with params: no builder, no chained calls.

## Decision 2 — One set of rules, in two places

The types and the runtime checker apply the same rules and give the same messages at the same
locations. The types check a literal where it is written; the checker checks every definition,
including one built dynamically, and returns its issues rather than throwing. A parity test compiles
every refused definition and expects the checker's message from the types. The types carry the
checker's scalars, not TypeScript types, until the result.

Parity is not traded for type cost. Cost is measured and budgeted instead
([`libs/query/tests/type-cost.test.ts`](../../libs/query/tests/type-cost.test.ts)):

- **Budgets, not a ceiling.** The library and a few definitions as an application writes them each
  have a budget, in instantiations, about 25% above what was measured. A change that exceeds one is
  weighed in its pull request. No fixed ceiling decides whether a feature may exist.
- **Depth is not bounded by the types.** A walk over a definition's tree must not nest TypeScript's
  instantiations once per level: it runs as a tail-recursive loop (as the collection of params
  does), or through mapped types that TypeScript evaluates lazily (as validation does). A chain of
  nested nodes is part of the budgets.
- **Splitting, if a feature cannot fit.** The answer is to let the application type a definition in
  pieces (a helper whose result is a summary computed once), not to check that feature at runtime
  only. No such helper is built until a feature needs it.

## Decision 3 — A read is one statement

A query compiles to one statement whose rows are JSON built by the database: nested nodes are
correlated subqueries, grouped nodes a derived table. Results are decoded by the column
representations of the contract; a value its type cannot hold exactly (an integer beyond 2^53
without `bigint`) is refused, never rounded.

## Decision 4 — A write is ordered, and says what it wrote

A mutation writes its row, then through its relations in a fixed order: `delete`, `update`,
`disconnect`, `connect`, `create`; a relation whose foreign key the row holds is written first and
fills that key. An update or a delete of related rows is one statement for all the rows above it.
A column of an update that reads through a relation sees the related rows as the mutation leaves
them: beside writes through relations, it is written last, by the written rows' keys. Without a
`select`, a mutation gives the count of what it wrote, shaped like its definition. `onMissing:
"fail"` turns "no row" into an error; `limit` needs an order that covers a key.

## Decision 5 — Portable or refused

Everything a definition does gives the same result on SQLite and PostgreSQL, or is refused:
NULLs sort last, division by zero gives NULL, a key breaks ties, text tests are exact. What differs
by collation or by number format is refused only when a definition targets several dialects.
Dialect-specific operators (JSON, arrays, full-text search) and raw SQL fragments are out of scope:
a definition that compiles is a definition both engines agree on. Moving a database from one
dialect to the other is a migration, not a query concern.

## Decision 6 — No silent coercion

A value is written only if its column holds it as given: a number that may not be whole is refused
in an integer column, a nullable value in a `NOT NULL` one (with `coalesce` or `required` offered),
a `connect` that finds no row fails rather than leave a foreign key NULL. This follows the
project's rule that the database never decides silently what a write means.

## Decision 7 — Packages and surface

`@uncutsql/query` holds the runtime: definitions, the checker and compiler (not exported),
executors for `node:sqlite` and `pg` and any driver through `graphExecutor`, transactions, locks.
It exposes a Promise API (`connect`) and an Effect API (`connectEffect`), and `effect` is a peer
dependency: the Effects and tagged errors it gives cross into the application. The model keeps the
`Graph` prefix (`GraphSchema`, `GraphCheckError`): queries and mutations are two operations on one
graph.

`@uncutsql/generator-query` derives the graph schema: `uncutsql codegen`, or `graphSchemaFromSql`
without the CLI. The runtime never derives it and depends neither on the generator nor on the
mapper: it receives the module the generator writes, checked with `satisfies GraphSchema` where
the application compiles it. The generator does not depend on the runtime either, so neither
package reaches the other. The module declares the TypeScript type the mapper gives each column
(`Columns`, with `Brand` and the mapper's named types), and the types of the runtime take them as
they are instead of building them: a key a query reads is the key the other generators type.

## Consequences

- The grammar grows by refusals turned into acceptances: what is refused in v1 (derived sources,
  `INSERT ... SELECT`, views, partial unique indexes as conflict targets) can be added without
  changing what an accepted definition means.
- A dialect beyond SQLite and PostgreSQL needs its semantic model, its compiler and the portability
  suite before the graph accepts it.
- Each grammar change costs work in two places (types and checker) and is guarded by the parity
  test and the type-cost budgets. A change whose types cost more than its budgets is weighed, not
  refused, and never checked at runtime only.
