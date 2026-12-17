# Query derived sources roadmap

## Goal and scope

`@uncutsql/query` reads the rows of tables only, and writes rows from params and literals only
([ADR 0060](../adr/0060-query-graph-grammar.md)). This roadmap lets a node read the rows of another
node (a derived source), keeps the keys and relations a source copies unchanged, and lets a create
write the rows of a source (`INSERT ... SELECT`), at the root and under a relation with one parent
row. The many-to-many writes follow from it: link an article to a list of tags from a param, and
sync its links. The design is [ADR 0063](../adr/0063-query-derived-sources.md).

Targets are SQLite and PostgreSQL. Views (`GraphSchema.views`) wait for the dialects' views work
and are not part of this roadmap.

## Architectural invariants

1. **Parity.** Every refusal has its twin in the types, with the same message at the same location
   ([ADR 0060 Decision 2](../adr/0060-query-graph-grammar.md#decision-2--one-set-of-rules-in-two-places)).
   Each new refusal gets a case in `libs/query/tests/check-cases.ts`.
2. **Refusals turned into acceptances.** No accepted definition changes meaning: the existing tests
   pass unchanged, apart from the refusals this roadmap lifts.
3. **Portable or refused.** Each acceptance runs on SQLite and PostgreSQL with the same result
   (`definitions.test.ts`, the scenarios or the catalog).
4. **Type cost is measured.** Each milestone that touches the types adds a case to
   `libs/query/tests/type-cost.test.ts` and keeps the existing budgets, or raises one knowingly in
   its pull request. No walk nests instantiations once per level.
5. **One rule for keys and relations.** Whether a field copies a column is decided by one function
   in the checker and one type, used by both keys and relations
   ([ADR 0063 Decision 3](../adr/0063-query-derived-sources.md#decision-3--keys-and-relations-follow-the-columns-a-source-copies-unchanged)).
6. **A source's columns are values.** No set enters a column of a source.
7. **No silent coercion.** A value read from a source is checked against the written column like
   any other value.
8. **One statement per read, one `INSERT ... SELECT` per create from rows.**
9. **SQL is the source of truth.** Nothing is declared beside the SQL; the generated `GraphSchema`
   does not change.
10. **Clones.** Each task studies `fallow dupes --changed-since` and fixes only the justified
    clones; `fallow dead-code` stays blocking.

## Milestones

| ID     | Owner | Depends on     | Deliverable                                     | Relative effort | Status  |
| ------ | ----- | -------------- | ----------------------------------------------- | --------------- | ------- |
| QDS-01 | Docs  | —              | ADR 0063 accepted                               | Low             | ✅ Done |
| QDS-02 | query | QDS-01         | Derived sources in reads, the generalised scope | High            | ✅ Done |
| QDS-03 | query | QDS-02         | Keys and relations of derived rows              | Medium          | ✅ Done |
| QDS-04 | query | QDS-02         | `INSERT ... SELECT` at the root                 | Medium–high     | ✅ Done |
| QDS-05 | query | QDS-04         | A create from rows under a relation             | Medium          | ✅ Done |
| QDS-06 | query | QDS-03, QDS-05 | Many-to-many writes, docs and release           | Low–medium      | ✅ Done |

```mermaid
flowchart TD
    Q1[QDS-01 ADR 0063] --> Q2[QDS-02 Sources in reads]
    Q2 --> Q3[QDS-03 Keys and relations]
    Q2 --> Q4[QDS-04 INSERT ... SELECT]
    Q4 --> Q5[QDS-05 Under a relation]
    Q3 --> Q6[QDS-06 Many-to-many, docs, release]
    Q5 --> Q6
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    class Q1,Q2,Q3,Q4,Q5,Q6 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in
progress, and the task that ticks its last checklist item marks it done.

### QDS-01 — ADR 0063 accepted

- [x] Check ADR 0063 against the code (`libs/query/src/ast.ts`, `normalize.ts`, `check.ts`,
      `compile.ts`, `execute.ts`, `typing/*.ts`, `DEVELOPMENT.md`) and refresh every path and
      message it cites.
- [x] Probe on both databases, in a temporary test removed afterwards: a correlated derived table
      in a nested node and in an aggregate operand; `INSERT ... SELECT ... ON CONFLICT DO NOTHING
      RETURNING` with duplicates in the source; a table that reads itself. Record the results in
      the ADR. If one changes a decision, return rescope.
- [x] Confirm ADR number 0063 is free on `origin/main` and every `roadmap/*` branch; renumber here
      if not.
- [x] Mark ADR 0063 **Accepted** with the date.

Accepted on 2026-12-17 after the
[database probes](../adr/0063-query-derived-sources.md#probes-2026-12-16) passed and the operator
[verified the ADR number](../adr/0063-query-derived-sources.md#adr-number-verification-2026-12-17).

**Acceptance:** ADR 0063 is Accepted, cites existing paths and records the probes.

**Depends on:** —

**Design:** [ADR 0063](../adr/0063-query-derived-sources.md).

### QDS-02 — Derived sources in reads, the generalised scope

- [x] The type-level scope carries its own columns, keys and relations instead of reading
      `S["db"]["tables"][S["table"]]`; the budgets held ([measurements](../../libs/query/DEVELOPMENT.md#types-and-checker-one-set-of-rules-two-places)).
- [x] AST and normalisation: `from` is a path or a node, wherever `from` is accepted (root node,
      nested node, aggregate operand, source of a source).
- [x] Checker: a source's scope has the fields of its `select` as columns, with their scalars;
      `..` reads the row around the node; a field giving a set is refused ([Decision 2](../adr/0063-query-derived-sources.md#decision-2--a-sources-columns-are-values)); a derived row has no relation or key (QDS-03 adds them), so `offset` and `after` are refused.
- [x] A grouped node over a source is accepted; remove it from "Left out of v1".
- [x] Compiler: a source is a derived table whose columns are its field aliases, with its own
      `where`, grouping, `orderBy`, `limit` and `offset`; nested, correlated and grouped sources run on both engines ([Compilation](../../libs/query/DEVELOPMENT.md#compilation)).
- [x] Types: result types, validation and its messages, and params (the walk of
      `typing/params.ts` collects a source's params like a node's).
- [x] Tests: parity cases for each refusal; result and param types in `types.check.ts` (the
      ADR 0063 cases); runs on both databases; a `derived` type-cost case; budgets hold ([Types and checker](../../libs/query/DEVELOPMENT.md#types-and-checker-one-set-of-rules-two-places)).

Review fix QDS-02-4: a path reaching a source through an alias (`$posts/$wrap`) is refused in the checker and the types.

Planner decisions (2026-12-17, `libs/query/DEVELOPMENT.md`): a root node over a source keeps `onMissing`, its `GraphMissingError` naming the innermost source's table; a node whose `from` is a source only starts a path.

**Acceptance:** `pnpm verify` passes. The ADR's first example gives the same rows on SQLite and
PostgreSQL. The budgets hold, or the pull request raises one with its measurement.

**Depends on:** QDS-01

**Design:** [ADR 0063 Decisions 1 and 2](../adr/0063-query-derived-sources.md#decision-1--from-accepts-a-node).

### QDS-03 — Keys and relations of derived rows

A separate milestone so that its type cost is measured on its own.

- [x] One function in the checker and one type decide whether a field copies a column (a plain path
      to a column, renamed or not): `Checker.copied` and `Copied` (typing/read.ts).
- [x] Keys: a non-grouped source keeps each key whose columns it copies; a grouped source's key is
      the fields copying its group keys; a key gives `Row | null` by key, key order, `offset`, `after`.
- [x] Relations: a `one` relation whose foreign key columns are copied, joined on the copying
      fields; a `many` relation when its referenced key is kept; others name the missing column.
- [x] Compiler: joins and correlations on the copying fields' aliases. The checker and the types apply the same rule; [the copy rule](../../libs/query/DEVELOPMENT.md#types-and-checker-one-set-of-rules-two-places).
- [x] Tests: the table of [ADR 0063 Decision 3](../adr/0063-query-derived-sources.md#decision-3--keys-and-relations-follow-the-columns-a-source-copies-unchanged)
      as parity, result-type, runtime (both databases) and type-cost cases.

Type cost (instantiations): library 40,915 → 41,504, `derived` 15,550 → 22,507, `derivedRelations` 18,483.

**Acceptance:** `pnpm verify` passes; the pull request records the type cost of this milestone
alone.

**Depends on:** QDS-02

**Design:** [ADR 0063 Decision 3](../adr/0063-query-derived-sources.md#decision-3--keys-and-relations-follow-the-columns-a-source-copies-unchanged).

### QDS-04 — `INSERT ... SELECT` at the root

- [x] AST, normalisation and checker: `create` with `from` (a path or a node) and `values` reading
      the source's fields, checked against their columns; `onConflict` with `set: "nothing"` only;
      nested rows refused (refusals in `catalogMutationCases`).
- [x] Compiler and executor: one `INSERT ... SELECT`; without `select`, the count of rows written in
      the mutation's counts; with it, `RETURNING` or a read back by key (refused without one).
- [x] Types: validation, result (a plain array) and params. Done: `ValidateRow` takes the source's row as a value scope (see DEVELOPMENT.md); parity cases are in `catalogMutationCases`. QDS-04-3 (review fixes): every nested value under `from` gives `NestedFrom` in both; a node `from` refuses `onMissing` and `lock` in both.
- [x] Docs in `libs/query/docs/writes.md`: the order of returned rows is not guaranteed; a table
      that reads itself reads the rows as they were before the statement.
- [x] Tests: parity cases; result and param types; on both databases, a copy, an archive with
      `onConflict` and duplicates in the source, a table that reads itself; a type-cost case.
- [x] Operator decision (2026-12-17, QDS-04 review): a create with `from` and `onConflict` needs a
      source with a key, so the written duplicate does not depend on the database (ADR 0060
      Decision 5). Done: refused in the checker and the types, at the root and under a relation;
      rule in ADR 0063 Decision 4.
- [x] Operator follow-up (2026-12-17, second QDS-04 review, its blocking finding left as a note):
      under a relation, a node `from` with `lock` or `onMissing` breaks parity (the types refuse
      both through the shared `ValidateFrom`; the checker accepts `lock` and drops it, and gives
      another message for `onMissing`). Move the root's split in `checkCreateFrom` into one
      checker helper used by `checkCreateFrom` and `checkNestedFrom`, with the root's two messages
      at `set.<relation>.create.from.lock` / `.onMissing`, and two `catalogMutationCases`. In the
      same task: give at most one issue at `onConflict.on` on both sides when a keyless source
      also names a non-key `on` (parity case `from: "/readings"` with `on: ["body"]`); say in
      `libs/query/docs/writes.md` that a source's rows are read in its `orderBy`, then its key's
      order; and run, on both databases, a create from a derived source that keeps `id` with
      `onConflict` (accepted by the checker).
      Done (QDS-04-5): one checker helper for the `from` and one for `onConflict`, shared by the root
      and the relation; parity cases and a derived-source `onConflict` run in `tests/catalog.ts`.
- [x] Review fix (QDS-04-6, 2026-12-17): the row a source with a `select` writes under `onConflict`
      follows the key it keeps, not its `orderBy`. Done: the docs were fixed and a run was added on
      both databases (`tests/catalog.ts`); the compiled SQL is unchanged.

**Acceptance:** `pnpm verify` passes; the same mutation writes the same rows on SQLite and
PostgreSQL.

**Depends on:** QDS-02

**Design:** [ADR 0063 Decisions 4 and 5](../adr/0063-query-derived-sources.md#decision-4--create--from--values).

### QDS-05 — A create from rows under a relation

- [x] Checker and types: a create with `from` under a `many` relation when one parent row is fixed
      (an update whose `where` fixes a key, or a create of one row), the relation filling its
      foreign key.
- [x] Compiler and executor: in the mutation's write order (`create` last), one `INSERT ...
      SELECT` with the parent's key; `onConflict` with `set: "nothing"`.
- [x] Tests: the many-to-many example of ADR 0063 Decision 4 on the catalog (`article_tags`),
      under an update and under a create of one article, twice in a row (idempotent), on both
      databases; parity and type cases.
      Pass on both databases; all [type-cost budgets](../../libs/query/DEVELOPMENT.md#types-and-checker-one-set-of-rules-two-places) hold.

**Acceptance:** `pnpm verify` passes.

**Depends on:** QDS-04

**Design:** [ADR 0063 Decision 4](../adr/0063-query-derived-sources.md#decision-4--create--from--values).

### QDS-06 — Many-to-many writes, docs and release

- [x] The "Many-to-many" sections of `libs/query/docs/reads.md` and `writes.md`: link an article to
      a list of tags from a param; sync its links (delete those not in the list, create the
      missing ones) in one mutation; read the tags through `article_tags/tag`, from a table or a
      derived row. Each example runs in `definitions.test.ts`.
- [x] `libs/query/docs/grammar.md`, `reads.md`, `errors.md`: derived sources, their keys and
      relations, the new messages.
- [x] `libs/query/DEVELOPMENT.md`: the scope, the copy rule, compilation of sources and of
      `INSERT ... SELECT`, "Left out of v1" and "Later" updated.
- [x] A minor changeset for `@uncutsql/query`.

  Done: examples run on both databases, sync and derived-row read also on catalog rows in `tests/catalog.ts` (QDS-06-2); changeset `query-derived-sources.md`.

**Acceptance:** `pnpm verify` passes; every documentation example runs on both databases.

**Depends on:** QDS-03, QDS-05

**Design:** [ADR 0063](../adr/0063-query-derived-sources.md), [releasing](../releasing.md).

## Later, out of scope

- Writing identical uncorrelated sources once in a `WITH`, measured first, grouped sources first.
- `db.with({ ... })` named sources, with recursive queries.
- A source column holding a list.
- A create with `from` under several parent rows.
- Amend ADR 0060 Decision 5 so that a construct is refused only when one of the definition's
  targets cannot run it; then nested rows under a create with `from` on PostgreSQL alone, and an
  audit of every syntax refused for all dialects that only one of them needed.
- Views in `GraphSchema.views`, after the dialects' views work.
- `onConflict` on partial unique indexes.
- `union`, "first row per group".

## References

- [ADR 0060 — query graph grammar](../adr/0060-query-graph-grammar.md)
- [ADR 0063 — derived sources and `INSERT ... SELECT`](../adr/0063-query-derived-sources.md)
- [`libs/query/DEVELOPMENT.md`](../../libs/query/DEVELOPMENT.md)
