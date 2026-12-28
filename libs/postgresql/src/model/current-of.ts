// `WHERE CURRENT OF` against the query of its cursor (ADR 0075 Decision 7.4, planner decision E11
// of PGS-04): the tables PostgreSQL may find the current row in, and its refusals. Where the plan
// decides (a join, `ORDER BY`, `UNION ALL`, a pruned partition) replay accepts.
import { tableKey } from "@uncutsql/core";
import type { DatabaseFunction, DatabaseTable, DatabaseView } from "@uncutsql/core";
import { isRecord, taggedNodes } from "@uncutsql/core/utils";

import type {
  CommonTableExpression,
  Query,
  QueryOperand,
  TableExpression,
} from "../codecs/query/types.ts";
import { callPlacementProblem } from "./call-placement.ts";
import type { CursorRefusal, OpenCursor } from "./cursors.ts";
import { identityOfKey, relationIdentity } from "./identity.ts";
import { writtenKeys } from "./partition-tree.ts";
import { setReturningCall } from "./policies.ts";
import { isMaterialized } from "./views.ts";

/** The tables of a cursor's query, by `tableKey`, each partition and child as its own. */
export interface CursorScan {
  /** How many references to each table the locking clauses lock; empty without any. */
  readonly locked: ReadonlyMap<string, number>;
  /** The tables that a simply updatable scan of the plan may read. */
  readonly scanned: ReadonlySet<string>;
}

export interface ScanScope {
  readonly aggregates: readonly DatabaseFunction[];
  readonly declaresFunction: (name: string) => boolean;
  /** The partition and inheritance trees, temporary tables included. */
  readonly relations: ReadonlyMap<string, DatabaseTable>;
  readonly returnsSet: (schema: string | undefined, name: string) => boolean;
  readonly views: ReadonlyMap<string, DatabaseView>;
}

interface Visit {
  readonly ctes: ReadonlyMap<string, { readonly inlined: boolean; readonly query: Query }>;
  readonly locked: boolean;
  /** Whether the rows of this level may still come from a simply updatable scan. */
  readonly scans: boolean;
}

/** `query` is the `DECLARE`'s, its names resolved as there. */
export const cursorScan = (query: Query, scope: ScanScope): CursorScan => {
  const scanned = new Set<string>();
  const locked = new Map<string, number>();

  const visit = (node: Query, outer: Visit): void => {
    const ctes = new Map(outer.ctes);
    for (const cte of node.with ?? ([] as readonly CommonTableExpression[])) {
      const references = taggedNodes(node, "TableReference").filter(
        (item) => item["schema"] === undefined && item["table"] === cte.name,
      ).length;
      // A data-modifying `WITH` is refused in a `DECLARE`; a recursive one is never inlined.
      const recursive =
        node.recursive === true &&
        taggedNodes(cte.query, "TableReference").some((item) => item["table"] === cte.name);
      if (!recursive) {
        ctes.set(cte.name, {
          inlined:
            cte.materialized === false || (cte.materialized === undefined && references <= 1),
          query: cte.query as Query,
        });
      }
    }
    const inner: Visit = { ...outer, ctes };
    const isLocked = (name: string) =>
      outer.locked ||
      node.locking?.some(({ of }) => of === undefined || of.includes(name)) === true;
    body(node.body, node, inner, isLocked);
    subqueries([node.orderBy, node.limit, node.offset], inner);
  };

  /** A subquery in an expression is not a scan of the plan; its locking clauses still mark rows. */
  const subqueries = (node: unknown, at: Visit): void => {
    if (Array.isArray(node)) {
      node.forEach((item) => subqueries(item, at));
    } else if (isRecord(node)) {
      if (node["_tag"] === "Query") {
        visit(node as unknown as Query, { ctes: at.ctes, locked: false, scans: false });
      } else {
        Object.values(node).forEach((item) => subqueries(item, at));
      }
    }
  };

  const body = (
    node: QueryOperand,
    query_: Query,
    at: Visit,
    isLocked: (name: string) => boolean,
  ): void => {
    switch (node._tag) {
      case "Query": {
        visit(node, at);
        return;
      }
      case "CompoundSelect": {
        const appends = node.operator === "UNION" && node.all;
        for (const operand of [node.left, node.right]) {
          body(operand, query_, { ...at, scans: at.scans && appends }, isLocked);
        }
        return;
      }
      case "TableBody": {
        from({ ...node.relation, ...(node.only ? { only: true } : {}) }, at, isLocked);
        return;
      }
      case "SelectCore": {
        const grouped =
          node.distinct ||
          node.groupBy !== undefined ||
          node.having !== undefined ||
          callPlacementProblem([node.columns, query_.orderBy], scope.aggregates, "a cursor") !==
            undefined ||
          setReturningCall(node.columns, scope.declaresFunction) !== undefined ||
          taggedNodes(node.columns, "FunctionCall").some((call) =>
            scope.returnsSet(call["schema"] as string | undefined, call["name"] as string),
          );
        const own = { ...at, scans: at.scans && !grouped };
        if (node.from !== undefined) {
          from(node.from as TableExpression, own, isLocked);
        }
        const { from: _, ...rest } = node;
        subqueries(Object.values(rest), own);
        return;
      }
    }
  };

  const from = (node: unknown, at: Visit, isLocked: (name: string) => boolean): void => {
    const item = node as TableExpression | { readonly _tag: "FromList"; items: unknown[] };
    switch (item._tag) {
      case "FromList": {
        item.items.forEach((each) => from(each, at, isLocked));
        return;
      }
      case "Join": {
        from(item.left, at, isLocked);
        from(item.right, at, isLocked);
        return;
      }
      case "DerivedTable": {
        visit(item.query, {
          ...at,
          locked: item.alias === undefined ? at.locked : isLocked(item.alias),
        });
        return;
      }
      case "TableReference": {
        const { alias, only, schema, table } = item;
        const cte = schema === undefined ? at.ctes.get(table) : undefined;
        if (cte !== undefined) {
          // A locking clause does not reach into a CTE.
          const ctes = new Map(at.ctes);
          ctes.delete(table);
          visit(cte.query, { ctes, locked: false, scans: at.scans && cte.inlined });
          return;
        }
        const key = tableKey(relationIdentity(schema, table));
        const marked = isLocked(alias ?? table);
        const view = scope.views.get(key);
        if (view !== undefined && !isMaterialized(view)) {
          visit(view.query as unknown as Query, {
            ctes: new Map(),
            locked: marked,
            scans: at.scans,
          });
          return;
        }
        for (const found of writtenKeys(scope.relations, key, only === true)) {
          if (at.scans) {
            scanned.add(found);
          }
          if (marked) {
            locked.set(found, (locked.get(found) ?? 0) + 1);
          }
        }
        return;
      }
    }
  };

  visit(query, { ctes: new Map(), locked: false, scans: true });
  return { locked, scanned };
};

/**
 * Why PostgreSQL refuses to write the current row of the cursor `name` into `targets`, the tables
 * the statement scans (`writtenKeys` of its target): it looks the cursor up for each in turn.
 */
export const currentOfRefusal = (
  name: string,
  open: OpenCursor | undefined,
  scan: CursorScan | undefined,
  targets: readonly string[],
): CursorRefusal | undefined => {
  const state = (message: string): CursorRefusal => ({ code: "IncompatibleChange", message });
  for (const key of targets) {
    if (open === undefined) {
      return { code: "UndeclaredCursor", message: `cursor "${name}" does not exist` };
    }
    if (open.held) {
      return state(`cursor "${name}" is held from a previous transaction`);
    }
    // A refused `DECLARE` leaves no scan.
    if (scan !== undefined) {
      const table = identityOfKey(key).name;
      if (scan.locked.size > 0) {
        const count = scan.locked.get(key) ?? 0;
        if (count !== 1) {
          return state(
            count === 0
              ? `cursor "${name}" does not have a FOR UPDATE/SHARE reference to table "${table}"`
              : `cursor "${name}" has multiple FOR UPDATE/SHARE references to table "${table}"`,
          );
        }
      } else if (!scan.scanned.has(key)) {
        return state(`cursor "${name}" is not a simply updatable scan of table "${table}"`);
      }
    }
    if (!open.positioned) {
      return state(`cursor "${name}" is not positioned on a row`);
    }
  }
  return undefined;
};
