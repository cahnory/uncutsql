import { isRecord } from "@uncutsql/core/utils";

import type { TableBody, ValuesBody } from "../codecs/query/types.ts";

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
