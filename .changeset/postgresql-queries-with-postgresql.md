---
"@uncutsql/postgresql": major
---

Queries and data statements parse and are modelled: `SELECT`, `VALUES`, `TABLE` and set operations; `INSERT`, `UPDATE`, `DELETE`, `MERGE` and `TRUNCATE` with `WITH` and `RETURNING`; writes to views that PostgreSQL treats as automatically updatable; `CREATE TABLE … AS` and `SELECT … INTO`, whose untyped columns ask for a cast. `UPDATE` and `DELETE … WHERE CURRENT OF` and `CREATE TABLE … AS EXECUTE` parse and are refused as not supported yet.

Data-modifying `WITH` (`INSERT`, `UPDATE`, `DELETE`, `MERGE` in a CTE) is modelled: each CTE gives its own data flows on the statement's snapshot, and its `RETURNING` carries the written values. PostgreSQL's placement refusals (views, nested `WITH`, a CTE read without `RETURNING`, recursion) are parse errors with its messages.

- Breaking: `Statement` gains `QueryStatement`, `Merge` and `CreateTableAs`; `QueryBody` gains `TableBody` and `ValuesBody`; `FromItem` is now `FromList | TableExpression`; `Query.limit` and `Query.offset` are expressions, not integer texts; `Query` gains `withTies` and `locking`; `OrderTerm` gains `using`; `AllColumns` gains `schema`; `SelectCore` gains `distinctOn`, `groupByDistinct` and `windows`, and `groupBy` holds `GroupingElement`s; `Expression` gains `MergeActionCall`; `TableReference` gains `only`, `columnAliases` and `sample`; `Join` gains `alias`, `columnAliases`, `natural` and `usingAlias`; the grammar gains `merge` and the `STATEMENT_MERGE` member. A `table.*` that names no `FROM` item is refused.
- Breaking: `model/column-uses.ts` no longer exports `fromItemEntries`, `ColumnsOf`, `Entry`, `UnresolvedName`, `relationOfKey` or `systemColumns` (internal; they are in `scopes.ts`).
- Breaking: a query in a schema file is no longer refused.
- Breaking: writes to views are refused with `IncompatibleChange` (`WrongObjectKind` for `TRUNCATE` of a view) instead of `UnsupportedStatement`, and writes to automatically updatable views are accepted.
- Breaking: `TRUNCATE` of several tables gives one data flow per table, each with its target.
- Breaking: `set_config('search_path', …)`, or `set_config` with a non-literal setting name, in a data statement is refused with `NotModelledYet`.
- Breaking: a data statement or query that calls a declared function with no volatility or `VOLATILE` now writes every table in the data-flow model and asks at finalize.
