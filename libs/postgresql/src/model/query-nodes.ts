import { isRecord } from "@uncutsql/core/utils";

import type {
  CommonTableExpression,
  CteBody,
  CteWrite,
  Query,
  TableBody,
  ValuesBody,
  WithClause,
} from "../codecs/query/types.ts";

// Generic walks over decoded query nodes, shared by the column-use and enum-literal rewrites.

/** `value` with `map` applied to each item or property, and the same object if none changed. */
export const mapChildren = (
  value: unknown,
  map: (item: unknown, key?: string) => unknown,
): unknown => {
  if (Array.isArray(value)) {
    const items = value.map((item) => map(item));
    return items.some((item, at) => item !== value[at]) ? items : value;
  }
  if (!isRecord(value)) {
    return value;
  }
  const entries = Object.entries(value).map(([key, item]) => [key, map(item, key)] as const);
  return entries.some(([key, item]) => item !== value[key]) ? Object.fromEntries(entries) : value;
};

/** The SELECT core a `TABLE` body stands for: `SELECT * FROM name`. */
export const tableBodyCore = (body: unknown) => ({
  _tag: "SelectCore" as const,
  columns: [{ _tag: "AllColumns" as const }],
  distinct: false,
  from: (body as TableBody).relation,
});

/** `column1`, `column2`, …: the columns of a `VALUES` body. */
export const valuesColumns = (body: unknown): readonly string[] =>
  (body as ValuesBody).rows[0]!.map((_, at) => `column${at + 1}`);

/**
 * The scope entries `*` or `[schema.]table.*` covers: every entry of the innermost level for `*`,
 * else the items of that name at the innermost level that has one. An aliased item has no schema.
 */
export const starEntries = <E extends { readonly name: string; readonly schema?: string }>(
  star: unknown,
  levels: readonly (readonly E[])[],
): readonly E[] => {
  const { schema, table } = star as { readonly schema?: string; readonly table?: string };
  if (table === undefined) {
    return levels[0] ?? [];
  }
  for (const level of levels) {
    const named = level.filter(
      (entry) => entry.name === table && (schema === undefined || entry.schema === schema),
    );
    if (named.length > 0) {
      return named;
    }
  }
  return [];
};

/** The expressions of a `GROUP BY` element, at any depth. */
export const groupingExpressions = (element: unknown): readonly Record<string, unknown>[] => {
  const node = element as Record<string, unknown>;
  switch (node["_tag"]) {
    case "EmptyGroupingSet":
      return [];
    case "GroupingList":
      return node["expressions"] as readonly Record<string, unknown>[];
    case "GroupingSets":
      return (node["elements"] as readonly unknown[]).flatMap(groupingExpressions);
    case "Cube":
    case "Rollup":
      return (node["items"] as readonly unknown[]).flatMap(groupingExpressions);
    default:
      return [node];
  }
};

/** The locking clauses of a query with the `OF` name `from` written `to`. */
export const renameLocked = (locking: unknown, from: string, to: string): unknown =>
  mapChildren(locking, (clause) =>
    mapChildren(clause, (names, key) =>
      key === "of" ? mapChildren(names, (name) => (name === from ? to : name)) : names,
    ),
  );

/**
 * The names of `names` that `node` reads in a `FROM` without a schema, once per reference; a `WITH`
 * inside `node` hides the names it declares again.
 */
export const cteReferences = (node: unknown, names: ReadonlySet<string>): readonly string[] => {
  if (names.size === 0) {
    return [];
  }
  if (Array.isArray(node)) {
    return node.flatMap((item) => cteReferences(item, names));
  }
  if (!isRecord(node)) {
    return [];
  }
  const { schema, table } = node;
  const own =
    node["_tag"] === "TableReference" && schema === undefined && names.has(table as string)
      ? [table as string]
      : [];
  const { recursive, with: ctes } = node as WithClause;
  if (!Array.isArray(ctes)) {
    return [...own, ...Object.values(node).flatMap((item) => cteReferences(item, names))];
  }
  let visible = new Set(names);
  if (recursive) {
    ctes.forEach((cte) => visible.delete(cte.name));
  }
  const found = ctes.flatMap((cte) => {
    const inside = cteReferences(cte, visible);
    visible = new Set([...visible].filter((name) => name !== cte.name));
    return inside;
  });
  return [
    ...found,
    ...Object.entries(node).flatMap(([key, item]) =>
      key === "with" ? [] : cteReferences(item, visible),
    ),
  ];
};

/** Whether a CTE of a `WITH RECURSIVE` reads itself, which makes it a recursive one. */
export const selfReferencing = (clause: WithClause, cte: CommonTableExpression): boolean =>
  clause.recursive === true && cteReferences(cte.query, new Set([cte.name])).length > 0;

/**
 * The CTEs a data-modifying CTE `cte`, at position `at` of `holder`, can read: the ones before it,
 * or every other one under `WITH RECURSIVE`.
 */
export const partCtes = (
  holder: WithClause,
  cte: CommonTableExpression,
  at: number,
): readonly CommonTableExpression[] =>
  holder.recursive
    ? (holder.with ?? []).filter((item) => item !== cte)
    : (holder.with ?? []).slice(0, at);

/** The other CTEs of a `WITH RECURSIVE` that `cte` reads. */
export const cteDependencies = (
  clause: WithClause,
  cte: CommonTableExpression,
): readonly string[] =>
  cteReferences(
    cte.query,
    new Set((clause.with ?? []).flatMap(({ name }) => (name === cte.name ? [] : [name]))),
  );

/**
 * The CTEs of a `WITH`, each after those it reads: as written, but with `RECURSIVE`, where a CTE
 * may read a later one.
 */
export const orderedCtes = (clause: WithClause): readonly CommonTableExpression[] => {
  const items = clause.with ?? [];
  if (clause.recursive !== true) {
    return items;
  }
  const ordered: CommonTableExpression[] = [];
  const seen = new Set<string>();
  const visit = (cte: CommonTableExpression) => {
    if (seen.has(cte.name)) {
      return;
    }
    seen.add(cte.name);
    for (const name of cteDependencies(clause, cte)) {
      visit(items.find((item) => item.name === name)!);
    }
    ordered.push(cte);
  };
  items.forEach(visit);
  return ordered;
};

/** The columns `SEARCH` and `CYCLE` add to a CTE, in order. */
export const addedColumns = ({ cycle, search }: CommonTableExpression): readonly string[] => [
  ...(search === undefined ? [] : [search.set]),
  ...(cycle === undefined ? [] : [cycle.set, cycle.using]),
];

/** The items a join or a comma list is made of; `undefined` for a table or a derived table. */
export const fromOperands = (item: Readonly<Record<string, unknown>>) =>
  item["_tag"] === "Join"
    ? [item["left"], item["right"]]
    : item["_tag"] === "FromList"
      ? (item["items"] as readonly unknown[])
      : undefined;

/** Whether a `FROM` item is or contains a `USING` or `NATURAL` join, which merges columns. */
export const hasUsing = (item: unknown): boolean =>
  isRecord(item) &&
  (item["using"] !== undefined ||
    item["natural"] === true ||
    (fromOperands(item)?.some(hasUsing) ?? false));

/**
 * The query a data-modifying CTE reads as: `SELECT <returning> FROM <target> [, <from>]`, a
 * `MERGE` with its source first, as `RETURNING *` lists them. `old` and `new` stand for the
 * target. A write without `RETURNING` gives no columns; it cannot be read.
 */
export const writeOutputs = (write: CteWrite): Query => {
  const target = {
    _tag: "TableReference" as const,
    ...(write.alias === undefined ? {} : { alias: write.alias }),
    ...(write.schema === undefined ? {} : { schema: write.schema }),
    table: write.name,
  };
  const other =
    write._tag === "Merge"
      ? write.source
      : write._tag === "Update"
        ? write.from
        : write._tag === "Delete"
          ? write.using
          : undefined;
  const items =
    other === undefined ? [target] : write._tag === "Merge" ? [other, target] : [target, other];
  const returning = write.returning;
  const names = new Set(["old", "new", returning?.oldAlias, returning?.newAlias]);
  const columns = (returning?.outputs ?? []).map((output) =>
    output._tag === "AllColumns" && output.table !== undefined && names.has(output.table)
      ? { _tag: "AllColumns" as const, table: target.alias ?? target.table }
      : output,
  );
  return {
    _tag: "Query",
    body: {
      _tag: "SelectCore",
      columns,
      distinct: false,
      from: items.length === 1 ? items[0]! : { _tag: "FromList", items: items as never },
    },
  };
};

/** What a CTE body reads as: itself, or the output of a data-modifying statement. */
export const cteQuery = (body: CteBody): Query =>
  body._tag === "Query" ? body : writeOutputs(body);
