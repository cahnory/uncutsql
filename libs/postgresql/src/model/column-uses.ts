// The names a model expression or query uses of one table, resolved by scope, so that a rename
// carries into them and `DROP COLUMN` finds what depends on a column (ADR 0036 Decision 3). Scopes
// are those of `scopes.ts`.
import { tableKey } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { isCteWrite } from "../codecs/query/types.ts";
import type { CommonTableExpression, LockingClause, WithClause } from "../codecs/query/types.ts";
import {
  addedColumns,
  groupingExpressions,
  mapChildren,
  renameLocked,
  tableBodyCore,
  valuesColumns,
} from "./query-nodes.ts";
import { recursionProblem } from "./recursion.ts";
import {
  concealedReference,
  cteScopes,
  emptyScope,
  fromLevel,
  knownCount,
  lookupColumn,
  namingColumn,
  originsOf,
  outputNames,
  plainLevel,
  positionOrigins,
  rowOrigins,
  starItems,
  systemColumns,
  withCtes,
} from "./scopes.ts";
import type { ColumnsOf, Entry, Level, Origin, Resolver, Scope, UnresolvedName } from "./scopes.ts";

/** A change of one relation: its new name, or one of its columns. */
export interface RelationChange {
  /** The column to rename. To only find its uses, give any `to` and ignore the node. */
  readonly column?: { readonly from: string; readonly to: string };
  /** `tableKey` of the changed table. */
  readonly relation: string;
  /** The schema the table moves to. */
  readonly schema?: string;
  /** The new name of the table. */
  readonly table?: string;
}

export interface Rewritten<T> {
  /** The node with the change applied, and the same object where nothing changes. */
  readonly node: T;
  /** Why the change cannot be written into the node. */
  readonly unsupported?: string;
  /** Whether the node uses the changed column. */
  readonly used: boolean;
}

type Record_ = Readonly<Record<string, unknown>>;

/** The scope of a SELECT core's own clauses, its FROM read without telling anything. */
const coreScope = (core: Record_, scope: Scope, columnsOf: ColumnsOf): Scope => ({
  ctes: scope.ctes,
  levels: [fromLevel(core["from"], scope, { columnsOf }).level, ...scope.levels],
});

/** The SELECT core of a body that reads relations of its own; `undefined` for other bodies. */
const coreOf = (body: Record_): Record_ | undefined =>
  body["_tag"] === "SelectCore"
    ? body
    : body["_tag"] === "TableBody"
      ? tableBodyCore(body)
      : undefined;

/** The output columns of a SELECT core, and whether all their names are known. */
interface Outputs {
  readonly complete: boolean;
  /** `key` tells two outputs apart for certain: the one relation column each reads. */
  readonly list: readonly { readonly key?: string; readonly name: string }[];
}

/** The outputs of `core`; `scope` has the core's own level first. */
const outputsOf = (core: Record_, scope: Scope): Outputs => {
  const ids = new Map<Entry, number>();
  const keyOf = (origins: readonly Origin[]): string | undefined => {
    const [only, ...others] = origins;
    if (only?.column === undefined || others.length) {
      return undefined;
    }
    ids.set(only.entry, ids.get(only.entry) ?? ids.size);
    return `${ids.get(only.entry)}.${only.column}`;
  };
  let complete = true;
  const list: { readonly key?: string; readonly name: string }[] = [];
  for (const item of core["columns"] as readonly Record_[]) {
    if (item["_tag"] === "AllColumns") {
      for (const entry of starItems(item, scope).entries) {
        complete &&= entry.columns !== undefined;
        for (const [at, name] of (entry.columns ?? []).entries()) {
          const key = keyOf(positionOrigins(entry, at));
          list.push(key === undefined ? { name } : { key, name });
        }
      }
      continue;
    }
    const expression = item["expression"] as Record_;
    const name =
      item["_tag"] === "FieldExpansion"
        ? undefined
        : ((item["label"] as string | undefined) ?? namingColumn(expression));
    if (name === undefined) {
      complete = false;
      continue;
    }
    const key =
      expression["_tag"] === "ColumnReference"
        ? keyOf(lookupColumn(expression, scope).origins)
        : undefined;
    list.push(key === undefined ? { name } : { key, name });
  }
  return { complete, list };
};

/** The bare column name of `expression`, `undefined` for any other expression. */
const bareName = (expression: Record_): string | undefined =>
  expression["_tag"] === "ColumnReference" && expression["table"] === undefined
    ? (expression["column"] as string)
    : undefined;

const namesOutput = (expression: Record_, outputs: Outputs): boolean => {
  const name = bareName(expression);
  return name !== undefined && outputs.list.some((output) => output.name === name);
};

/** The output column names of a query, after the CTEs of `outer`. */
export const queryColumns = (
  query: unknown,
  columnsOf: ColumnsOf,
  outer: WithClause = {},
): readonly string[] | undefined =>
  outputNames(query as Record_, withCtes(outer, emptyScope, columnsOf), columnsOf);

/** What `unresolvedNames` also tells about the names it resolves. */
export interface NameReads {
  /**
   * The relations of the first scope level, for a node that is not a query (the parts of a data
   * statement): the written table, and `excluded` of an upsert.
   */
  readonly entries?: readonly Entry[];
  /** A `FROM` item resolved after `entries`, in the same level: `UPDATE … FROM`, `DELETE … USING`. */
  readonly from?: unknown;
  /** Whether a relation is a view that is not materialized, for `TABLESAMPLE`. */
  readonly isView?: (schema: string, name: string) => boolean;
  /**
   * The `from` level only gives names, and a part of it is read only when the node reads a column
   * of the item it makes (`ON` conditions and `TABLESAMPLE` arguments never are). For the reads of
   * one node of a data statement.
   */
  readonly lazyFrom?: true;
  /** For `MERGE`, whose target is `entries` and source `from`: which of them the node sees. */
  readonly merge?: MergeSides;
  /** A column of a relation that a reference or a `*` reads; `undefined` stands for every column. */
  readonly onColumn?: (entry: Entry, column: string | undefined) => void;
  /** A relation read in `FROM`, at any depth, as written (qualified). */
  readonly onTable?: (
    relation: { readonly name: string; readonly schema: string },
    only: boolean,
  ) => void;
  /** The `RETURNING` of a data statement, resolved after the node, in the same first level. */
  readonly returning?: ReturningReads;
  /** The `WITH` of a data statement, whose CTEs the node sees. It is not itself checked. */
  readonly with?: WithClause;
}

/** `ON`, `WHEN MATCHED` and `RETURNING` see both; each `NOT MATCHED` kind sees one side. */
export type MergeSides = "both" | "source" | "target";

export interface ReturningReads {
  readonly newAlias?: string;
  readonly oldAlias?: string;
  readonly outputs: unknown;
  /** The written table, whose columns the old and new rows have. */
  readonly row: Entry;
}

/**
 * `level` with the old and new rows of `RETURNING`, reached by qualified names only, as PostgreSQL
 * adds them: an alias of `WITH` must not be a name of the level, and `old` or `new` without one is
 * left out when the name is taken.
 */
const withReturnedRows = (
  level: Level,
  { newAlias, oldAlias, row }: ReturningReads,
  report: (problem: UnresolvedName) => void,
): Level => {
  const named = [...level.named];
  const taken = (name: string) => named.some((entry) => entry.name === name);
  const add = (name: string) => named.push({ columns: row.columns, name, relation: row.relation! });
  for (const alias of [oldAlias, newAlias]) {
    if (alias === undefined) {
      continue;
    }
    if (taken(alias)) {
      report({
        code: "DuplicateRelation",
        name: alias,
        reason: `table name "${alias}" specified more than once`,
      });
    } else {
      add(alias);
    }
  }
  for (const [alias, name] of [
    [oldAlias, "old"],
    [newAlias, "new"],
  ] as const) {
    if (alias === undefined && !taken(name)) {
      add(name);
    }
  }
  return { ...level, named };
};

/**
 * The relations and columns that a resolved query reads and that are not declared, and the
 * references PostgreSQL refuses (ADR 0036 Decision 3, ADR 0054 Decision 3.2). A column of a
 * relation whose columns are not all known is taken as declared, and ambiguity is refused only when
 * certain. `reads` also tells the relations and columns that resolve (ADR 0046 Decision 1.4).
 */
export const unresolvedNames = (
  query: unknown,
  relationExists: (schema: string, name: string) => boolean,
  columnsOf: ColumnsOf,
  reads: NameReads = {},
): readonly UnresolvedName[] => {
  const found = new Map<string, UnresolvedName>();
  let concealed: readonly Entry[] = [];
  const add = (problem: UnresolvedName) => {
    const item = concealedReference(problem, concealed);
    found.set(JSON.stringify([item.code, item.name, item.reason]), item);
  };
  let sources: ReadonlyMap<Entry, { readonly node: unknown; readonly scope: Scope }> = new Map();
  const sourced = new Set<Entry>();
  const read = (origins: readonly Origin[]) => {
    for (const { column, entry } of origins) {
      if (column === undefined || !systemColumns.has(column)) {
        reads.onColumn?.(entry, column);
      }
      const source = sources.get(entry);
      if (source !== undefined && !sourced.has(entry)) {
        sourced.add(entry);
        walk(source.node, source.scope);
      }
    }
  };
  const resolver: Resolver = {
    columnsOf,
    ...(reads.isView === undefined ? {} : { isView: reads.isView }),
    report: add,
    visit: (node, scope) => {
      walk(node, scope);
      return node;
    },
  };

  const walk = (value: unknown, scope: Scope): void => {
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, scope));
      return;
    }
    if (!isRecord(value)) {
      return;
    }
    switch (value["_tag"]) {
      case "ColumnReference": {
        const { origins, problem } = lookupColumn(value, scope);
        if (problem !== undefined) {
          add(problem);
        }
        read(origins);
        return;
      }
      case "TableReference": {
        const { only, schema, table } = value as {
          only?: boolean;
          schema?: string;
          table: string;
        };
        if (schema !== undefined) {
          reads.onTable?.({ name: table, schema }, only === true);
          if (!relationExists(schema, table)) {
            add({
              code: "UndeclaredTable",
              name: `${schema}.${table}`,
              relation: { name: table, schema },
            });
          }
        }
        return;
      }
      // `t.*` as an argument reads the whole row, as the star of a result column does.
      case "AllColumns":
      case "WholeRowReference": {
        const { entries, problem } = starItems(value, scope);
        const table = value["table"] as string | undefined;
        if (problem !== undefined) {
          add(problem);
        } else if (table !== undefined && entries.length === 0) {
          const schema = value["schema"] as string | undefined;
          add({
            code: "UndeclaredTable",
            name: schema === undefined ? table : `${schema}.${table}`,
          });
        }
        read(entries.flatMap(rowOrigins));
        return;
      }
      case "SelectCore": {
        const { level } = fromLevel(value["from"], scope, resolver);
        const inner: Scope = { ctes: scope.ctes, levels: [level, ...scope.levels] };
        const outputs = outputsOf(value, inner);
        // A bare name in GROUP BY is an input column first, else an output column; in DISTINCT ON
        // it is an output column first.
        const input = (term: Record_) =>
          level.items.some((entry) => knownCount(entry, term["column"] as string) > 0);
        for (const [key, item] of Object.entries(value)) {
          if (key === "from") {
            continue;
          }
          if (key === "groupBy") {
            walk(
              (item as readonly unknown[])
                .flatMap(groupingExpressions)
                .filter((term) => !namesOutput(term, outputs) || input(term)),
              inner,
            );
            continue;
          }
          if (key === "distinctOn") {
            walk(
              (item as readonly Record_[]).filter((term) => !namesOutput(term, outputs)),
              outputs.complete ? inner : { ...inner, uncertain: true },
            );
            continue;
          }
          walk(item, inner);
        }
        return;
      }
      case "TableBody":
        walk(tableBodyCore(value), scope);
        return;
      case "Query": {
        const clause = value as WithClause;
        const inner = withCtes(clause, scope, columnsOf);
        const body = value["body"] as Record_;
        const core = coreOf(body);
        // `ORDER BY` of `VALUES` reads its columns.
        const rows =
          body["_tag"] === "ValuesBody"
            ? { columns: valuesColumns(body), name: "*VALUES*" }
            : undefined;
        const order: Scope =
          core !== undefined
            ? coreScope(core, inner, columnsOf)
            : rows === undefined
              ? inner
              : { ctes: inner.ctes, levels: [plainLevel([rows]), ...inner.levels] };
        const outputs: Outputs =
          core === undefined ? { complete: true, list: [] } : outputsOf(core, order);
        const refused = recursionProblem(clause, (cte: CommonTableExpression) => {
          const names = inner.ctes.get(cte.name);
          const own = names?.slice(0, names.length - addedColumns(cte).length);
          return own?.every((name) => name !== undefined) === true ? (own as string[]) : undefined;
        });
        if (refused !== undefined) {
          add({ code: "IncompatibleChange", ...refused });
        }
        const seenBy = cteScopes(clause, scope, columnsOf);
        for (const cte of clause.with ?? []) {
          // A data-modifying CTE is resolved as the statement it is.
          if (!isCteWrite(cte.query)) {
            walk(cte, seenBy(cte));
          }
        }
        walk(body, inner);
        // `LIMIT` and `OFFSET` do not see the columns of their own query.
        walk(value["limit"], inner);
        walk(value["offset"], inner);
        // `OF` names any item of the FROM, one inside an aliased join too.
        const own: Level | undefined = order.levels[0];
        const lockable = own === undefined ? [] : [...own.named, ...own.hidden];
        for (const { of = [], strength } of (value["locking"] ?? []) as readonly LockingClause[]) {
          for (const name of of) {
            if (!lockable.some((entry) => entry.name === name)) {
              add({
                code: "UndeclaredTable",
                name,
                reason: `relation "${name}" in FOR ${strength} clause not found in FROM clause`,
              });
            }
          }
        }
        // The order of a compound query only names its outputs.
        for (const term of (core === undefined && rows === undefined
          ? []
          : (value["orderBy"] ?? [])) as readonly Record_[]) {
          const name = bareName(term["expression"] as Record_);
          const named = outputs.list.filter((output) => output.name === name);
          if (named.length) {
            // Two outputs of the name that read different columns.
            if (new Set(named.flatMap((output) => output.key ?? [])).size > 1) {
              add({
                code: "IncompatibleChange",
                name: name!,
                reason: `ORDER BY "${name}" is ambiguous`,
              });
            }
            continue;
          }
          walk(
            term,
            name === undefined || outputs.complete ? order : { ...order, uncertain: true },
          );
        }
        return;
      }
    }
    Object.values(value).forEach((item) => walk(item, scope));
  };

  const leading = reads.entries ?? [];
  const root = withCtes(reads.with ?? {}, emptyScope, columnsOf);
  const names =
    reads.lazyFrom === true
      ? { columnsOf, ...(reads.isView === undefined ? {} : { isView: reads.isView }) }
      : resolver;
  const built = fromLevel(
    reads.from,
    root,
    reads.merge === undefined ? names : { ...names, separateNames: true as const },
    leading,
  );
  const top = built.level;
  if (reads.lazyFrom === true) {
    sources = built.sources;
  }
  let visible = top;
  if (reads.merge !== undefined) {
    const target = leading[0]?.name;
    if (target !== undefined && top.items[leading.length]?.name === target) {
      add({
        code: "DuplicateRelation",
        name: target,
        reason: `name "${target}" specified more than once. The name is used both as MERGE target table and data source.`,
      });
    }
    if (reads.merge !== "both") {
      const sees = (entry: Entry) => leading.includes(entry) === (reads.merge === "target");
      concealed = [...new Set([...top.items, ...top.named])].filter((entry) => !sees(entry));
      visible = {
        ...top,
        hidden: [...top.hidden, ...concealed],
        items: top.items.filter(sees),
        named: top.named.filter(sees),
      };
    }
  }
  walk(query, { ctes: root.ctes, levels: [visible] });
  if (reads.returning !== undefined) {
    const level = withReturnedRows(top, reads.returning, add);
    walk(reads.returning.outputs, { ctes: root.ctes, levels: [level] });
  }
  return [...found.values()];
};

/** The items a `*` writes out one by one: a join without alias or merged columns is its sides. */
const starSides = (entry: Entry): readonly Entry[] =>
  entry.join !== undefined && entry.name === "" && entry.join.merged?.length === 0
    ? [...starSides(entry.join.left), ...starSides(entry.join.right)]
    : [entry];

/** The joined tables of an item, at any depth. */
const joinsOf = (entry: Entry): readonly Entry[] =>
  entry.renames !== undefined
    ? joinsOf(entry.renames.item)
    : entry.join === undefined
      ? []
      : [entry, ...joinsOf(entry.join.left), ...joinsOf(entry.join.right)];

/**
 * `node` (a query, an expression or a list of them) with `change` applied. `entries` are the
 * relations an expression outside a query reads: its table, or `old` and `new` of a trigger.
 */
export const rewriteRelation = <T>(
  node: T,
  change: RelationChange,
  columnsOf: ColumnsOf,
  entries: readonly Entry[] = [],
): Rewritten<T> => {
  const { column, relation, table } = change;
  let used = false;
  let unsupported: string | undefined;
  const reaches = (origins: readonly Origin[]) =>
    origins.some((origin) => origin.entry.relation === relation);

  const columnReference = (reference: Record_, scope: Scope): unknown => {
    const found = lookupColumn(reference, scope);
    const [entry] = found.entries;
    // A whole-row reference names the relation itself.
    if (found.row === true) {
      return table !== undefined && entry?.relation === relation && entry.schema !== undefined
        ? { ...reference, column: table }
        : reference;
    }
    if (!reaches(found.origins)) {
      return reference;
    }
    let result = reference;
    if (
      column !== undefined &&
      found.origins.some(
        (origin) => origin.entry.relation === relation && origin.column === column.from,
      )
    ) {
      used = true;
      // A name of an alias column list stays.
      if (reference["column"] === column.from && column.from !== column.to) {
        result = { ...result, column: column.to };
      }
    }
    if (
      table !== undefined &&
      reference["table"] !== undefined &&
      entry?.schema !== undefined &&
      entry.relation === relation
    ) {
      result = { ...result, table };
    }
    return result;
  };

  const allColumns = (item: Record_, scope: Scope): readonly unknown[] => {
    const covered = starItems(item, scope).entries.flatMap(starSides);
    const hit = covered.find((entry) => reaches(rowOrigins(entry)));
    if (hit === undefined) {
      return [item];
    }
    if (column === undefined) {
      return item["table"] !== undefined &&
        hit.schema !== undefined &&
        hit.relation === relation &&
        table !== undefined
        ? [{ ...item, table }]
        : [item];
    }
    used = true;
    if (
      covered.some(
        (entry) =>
          entry.columns === undefined ||
          entry.join !== undefined ||
          entry.renames !== undefined ||
          entry.name === "",
      )
    ) {
      unsupported =
        "a * over a USING or NATURAL join, an alias column list, an item without a name or columns that are not all known";
      return [item];
    }
    // PostgreSQL expanded the `*` when it created the view, so the output names stay.
    return covered.flatMap((entry) =>
      entry.columns!.map((name) => {
        const changed = entry.relation === relation && name === column.from;
        return {
          _tag: "ExpressionColumn",
          expression: {
            _tag: "ColumnReference",
            column: changed ? column.to : name,
            ...(covered.length > 1 ? { table: entry.name } : {}),
          },
          ...(changed ? { label: name } : {}),
        };
      }),
    );
  };

  /** A join that merges the column, or a NATURAL join over the table, cannot be rewritten. */
  const checkJoins = (level: Level) => {
    if (column === undefined) {
      return;
    }
    const all = [...level.items, ...level.named, ...level.hidden];
    for (const { join } of new Set(all.flatMap(joinsOf))) {
      const sides = [join!.left, join!.right];
      if (join!.natural === true && sides.some((side) => reaches(rowOrigins(side)))) {
        used ||= sides.some((side) => reaches(originsOf(side, column.from)));
        unsupported = "a NATURAL join over the table";
      } else if (
        join!.merged?.includes(column.from) === true &&
        sides.some((side) => reaches(originsOf(side, column.from)))
      ) {
        used = true;
        unsupported = "a USING join on the column";
      }
    }
  };

  const visit = (value: unknown, scope: Scope): unknown => walk(value, scope);

  const walk = (value: unknown, scope: Scope): unknown => {
    const plain = (item: unknown) => walk(item, scope);
    if (!isRecord(value)) {
      return mapChildren(value, plain);
    }
    switch (value["_tag"]) {
      case "ColumnReference":
        return columnReference(value, scope);
      case "WholeRowReference": {
        // A rename of the table changes the name; a column's change leaves the row reference as is.
        const hit = starItems(value, scope)
          .entries.flatMap(starSides)
          .find((entry) => reaches(rowOrigins(entry)));
        return column === undefined &&
          hit !== undefined &&
          hit.schema !== undefined &&
          hit.relation === relation &&
          table !== undefined
          ? { ...value, table }
          : value;
      }
      case "TableReference":
        return (table !== undefined || change.schema !== undefined) &&
          value["schema"] !== undefined &&
          tableKey({ name: value["table"] as string, schema: value["schema"] as string }) ===
            relation
          ? {
              ...value,
              ...(table === undefined ? {} : { table }),
              ...(change.schema === undefined ? {} : { schema: change.schema }),
            }
          : value;
      case "SelectCore": {
        const { level, node: from } = fromLevel(value["from"], scope, { columnsOf, visit });
        checkJoins(level);
        const inner: Scope = { ctes: scope.ctes, levels: [level, ...scope.levels] };
        const outputs = outputsOf(value, inner);
        return mapChildren(value, (item, key) => {
          if (key === "from") {
            return from;
          }
          if (key === "distinctOn") {
            // A bare name of an output column reads the output, whose name does not change.
            return mapChildren(item, (term) =>
              namesOutput(term as Record_, outputs) ? term : walk(term, inner),
            );
          }
          if (key !== "columns") {
            return walk(item, inner);
          }
          const columns = item as readonly Record_[];
          const next = columns.flatMap((entry): readonly unknown[] => {
            if (entry["_tag"] === "AllColumns") {
              return allColumns(entry, inner);
            }
            const written = walk(entry, inner) as Record_;
            const before = namingColumn(entry["expression"]);
            return entry["_tag"] === "ExpressionColumn" &&
              entry["label"] === undefined &&
              before !== namingColumn(written["expression"])
              ? [{ ...written, label: before }]
              : [written];
          });
          return next.length !== columns.length || next.some((entry, at) => entry !== columns[at])
            ? next
            : columns;
        });
      }
      case "TableBody": {
        const core = tableBodyCore(value);
        const next = walk(core, scope) as typeof core;
        // A rename that reaches the `*` writes the columns out, as a SELECT core.
        return next.columns !== core.columns
          ? next
          : next.from === core.from
            ? value
            : { ...value, relation: next.from };
      }
      case "Query": {
        const clause = value as WithClause;
        const inner = withCtes(clause, scope, columnsOf);
        const outputs = outputNames(value, scope, columnsOf) ?? [];
        const core = coreOf(value["body"] as Record_);
        const order = core === undefined ? inner : coreScope(core, inner, columnsOf);
        return mapChildren(value, (item, key) => {
          if (key === "locking") {
            // `OF` names a table by its own name where its `FROM` item has no alias.
            const own = order.levels[0];
            const renamed =
              own &&
              [...own.named, ...own.hidden].find(
                (entry) => entry.relation === relation && entry.schema !== undefined,
              )?.name;
            return table === undefined || core === undefined || renamed === undefined
              ? item
              : renameLocked(item, renamed, table);
          }
          if (key === "with") {
            const seenBy = cteScopes(clause, scope, columnsOf);
            return mapChildren(item, (cte) => walk(cte, seenBy(cte as CommonTableExpression)));
          }
          if (key === "orderBy") {
            // A bare name of an output column reads the output, whose name does not change.
            return mapChildren(item, (term) => {
              const name = bareName((term as Record_)["expression"] as Record_);
              return name !== undefined && outputs.includes(name) ? term : walk(term, order);
            });
          }
          return walk(item, inner);
        });
      }
    }
    return mapChildren(value, plain);
  };

  const result = walk(node, {
    ctes: new Map(),
    levels: entries.length ? [plainLevel(entries)] : [],
  }) as T;
  return { node: result, used, ...(unsupported === undefined ? {} : { unsupported }) };
};
