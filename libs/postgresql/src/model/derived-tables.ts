// A query as the data flow lowering reads it where another query reads its rows (ADR 0054
// Decisions 3.3 and 4.1): a derived table, or a CTE, which is the derived table of its query. The
// query is placed there, and today's lowering reads the result; what it cannot place is `opaque`.
import { isRecord, taggedNodes } from "@uncutsql/core/utils";

import { subqueryTags } from "../codecs/expression/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type {
  CommonTableExpression,
  DerivedTable,
  FromItem,
  Query,
  ResultColumn,
  SelectColumn,
  SelectCore,
  TableReference,
  ValuesBody,
  WithClause,
} from "../codecs/query/types.ts";
import { isCteWrite } from "../codecs/query/types.ts";
import { readsOneRow, scalarFunctions } from "./data-flow-values.ts";
import {
  mapChildren,
  orderedCtes,
  selfReferencing,
  tableBodyCore,
  writeOutputs,
} from "./query-nodes.ts";
import { namingColumn } from "./scopes.ts";

/** The column names of the table a reference reads; `undefined` when not known. */
export type NamesOf = (reference: TableReference) => readonly string[] | undefined;

/** Whether a table reference has inheritance descendants, which it reads without `ONLY`. */
export type Descends = (reference: TableReference) => boolean;

/** What another query reads by name: a derived table, or a CTE. */
export interface Source {
  readonly alias?: string;
  readonly columnAliases?: readonly string[];
  readonly lateral?: true;
  readonly query: Query;
}

/** Whether `node` or anything in it has a `WITH`. */
export const hasWith = (node: unknown): boolean =>
  Array.isArray(node)
    ? node.some(hasWith)
    : isRecord(node) && (Array.isArray(node["with"]) || Object.values(node).some(hasWith));

/** What a CTE name reads: its derived table, without a name. */
type Cte = Pick<DerivedTable, "columnAliases" | "query">;

/**
 * The derived table a recursive CTE is read as. It keeps its `WITH`, which nothing places, so its
 * rows are `opaque`.
 */
const recursiveSource = (cte: CommonTableExpression): Cte => ({
  query: {
    _tag: "Query",
    body: {
      _tag: "SelectCore",
      columns: [{ _tag: "AllColumns" }],
      distinct: false,
      from: { _tag: "TableReference", table: cte.name },
    },
    recursive: true,
    with: [cte],
  },
});

/**
 * `node` with no `WITH` left (ADR 0054 Decision 4.1): each reference to a CTE is the derived table
 * of its query, a recursive one as `recursiveSource`. `node` has its tables qualified, so a name
 * without a schema is a CTE and nothing inside a CTE is captured where it is placed.
 */
export const inlinedCtes = <Node>(
  node: Node,
  ctes: ReadonlyMap<string, Cte> = new Map(),
  /** The query a data-modifying CTE reads as, when its written values are known (Decision 4.3). */
  carried: (cte: CommonTableExpression) => Query | undefined = () => undefined,
): Node => {
  const walk = (value: unknown, scope: ReadonlyMap<string, Cte>): unknown => {
    if (!isRecord(value)) {
      return mapChildren(value, (item) => walk(item, scope));
    }
    const placed = (reference: TableReference): DerivedTable | undefined => {
      const cte = reference.schema === undefined ? scope.get(reference.table) : undefined;
      if (cte === undefined) {
        return undefined;
      }
      const own = cte.columnAliases ?? [];
      const read = reference.columnAliases ?? [];
      const columnAliases = [...read, ...own.slice(read.length)];
      return {
        _tag: "DerivedTable",
        alias: reference.alias ?? reference.table,
        ...(columnAliases.length ? { columnAliases } : {}),
        query: cte.query,
      };
    };
    if (value["_tag"] === "TableReference") {
      return (
        placed(value as unknown as TableReference) ??
        mapChildren(value, (item) => walk(item, scope))
      );
    }
    if (value["_tag"] === "TableBody") {
      const derived = placed(value["relation"] as TableReference);
      return derived ? { ...tableBodyCore(value), from: derived } : value;
    }
    const clause = value as WithClause;
    if (!Array.isArray(clause.with)) {
      return mapChildren(value, (item) => walk(item, scope));
    }
    const inner = new Map(scope);
    if (clause.recursive) {
      clause.with.forEach((cte) => inner.delete(cte.name));
    }
    for (const cte of orderedCtes(clause)) {
      const recursive = selfReferencing(clause, cte);
      const visible = new Map(inner);
      if (recursive) {
        visible.delete(cte.name);
      }
      if (isCteWrite(cte.query)) {
        const rows = carried(cte);
        const query = walk(rows ?? writeOutputs(cte.query), visible) as Query;
        inner.set(
          cte.name,
          rows === undefined
            ? recursiveSource({ ...cte, query })
            : { ...(cte.columns ? { columnAliases: cte.columns } : {}), query },
        );
        continue;
      }
      const query = walk(cte.query, visible) as Query;
      inner.set(
        cte.name,
        recursive
          ? recursiveSource({ ...cte, query })
          : { ...(cte.columns ? { columnAliases: cte.columns } : {}), query },
      );
    }
    const { recursive: _, with: __, ...rest } = value;
    return mapChildren(rest, (item) => walk(item, inner));
  };
  return walk(node, ctes) as Node;
};

/** The select core of a body: its own, or the one `TABLE` stands for. */
export const selectBody = ({ body }: Query): SelectCore | undefined =>
  body._tag === "SelectCore" ? body : body._tag === "TableBody" ? tableBodyCore(body) : undefined;

/** The select core of a query without `WITH`, `LIMIT`, `OFFSET` or a set operator. */
export const plainCore = (query: Query) =>
  query.with === undefined && query.limit === undefined && query.offset === undefined
    ? selectBody(query)
    : undefined;

const groups = (core: SelectCore) =>
  core.distinct ||
  core.groupBy !== undefined ||
  core.having !== undefined ||
  core.windows !== undefined;

/** Whether the rows of `core` are not those of its `FROM` that its `WHERE` keeps. */
export const reshapesRows = (query: Query, core: SelectCore): boolean =>
  groups(core) ||
  query.locking?.some((clause) => clause.wait === "SKIP LOCKED") === true ||
  taggedNodes(core.columns, "FunctionCall").some(
    (call) =>
      call["schema"] !== undefined ||
      !scalarFunctions.has(call["name"] as string) ||
      !readsOneRow(call),
  );

/** Both conditions; either may be absent. */
export const conjunction = (
  left: Expression | undefined,
  right: Expression | undefined,
): Expression | undefined =>
  left && right ? { _tag: "LogicalExpression", left, operator: "AND", right } : (left ?? right);

type ColumnReference = Extract<Expression, { readonly _tag: "ColumnReference" }>;

/** `node` with `map` applied to its column references, and `nested` to its subqueries. */
export const mapReferences = (
  node: unknown,
  map: (reference: ColumnReference) => unknown,
  nested: (subquery: unknown) => unknown,
): unknown => {
  if (isRecord(node)) {
    if (node["_tag"] === "ColumnReference") {
      return map(node as unknown as ColumnReference);
    }
    if (subqueryTags.has(node["_tag"] as string)) {
      return nested(node);
    }
  }
  return mapChildren(node, (item) => mapReferences(item, map, nested));
};

type Exposed = readonly (readonly [string | undefined, Expression])[];

/** A source placed where it is read. */
export type Placed =
  | { readonly _tag: "Values"; readonly rows: ValuesBody["rows"] }
  | {
      readonly _tag: "Select";
      /** Its columns by position, over its own `FROM`; `undefined` when not all known. */
      readonly columns: () => Exposed | undefined;
      readonly core: SelectCore;
      /** Its `WHERE`, over its own `FROM`. */
      readonly where: Expression | undefined;
    };

/**
 * `source` where it is read: its `VALUES` rows, or its select core when that keeps the rows of its
 * `FROM` that its `WHERE` keeps. `undefined` for any other shape and for `LATERAL`.
 */
export const placedSource = (source: Source, namesOf: NamesOf): Placed | undefined => {
  const query = source.lateral ? undefined : placedQuery(source.query, namesOf);
  if (!query || query.with || query.limit || query.offset) {
    return undefined;
  }
  if (query.body._tag === "ValuesBody") {
    return { _tag: "Values", rows: query.body.rows };
  }
  const core = selectBody(query);
  if (!core || reshapesRows(query, core)) {
    return undefined;
  }
  const table = core.from?._tag === "TableReference" ? core.from : undefined;
  const own = table && namesOf(table);
  const names = own?.map((name, at) => table!.columnAliases?.[at] ?? name);
  const qualifier = table && (table.alias ?? table.table);
  // Where it is placed, another item may hold a column of the same name.
  const qualified = (node: Expression) =>
    mapReferences(
      node,
      (reference) =>
        reference.table === undefined && names?.includes(reference.column)
          ? { ...reference, table: qualifier }
          : reference,
      (subquery) => subquery,
    ) as Expression;
  const columns = (): Exposed | undefined => {
    const items = core.columns.map((item): Exposed | undefined => {
      if (item._tag === "ExpressionColumn") {
        return [[item.label ?? namingColumn(item.expression), qualified(item.expression)]];
      }
      return item._tag === "AllColumns" &&
        names &&
        (item.table === undefined || item.table === qualifier)
        ? names.map((column) => [column, { _tag: "ColumnReference", column, table: qualifier! }])
        : undefined;
    });
    return items.every((item) => item !== undefined)
      ? items.flat().map(([name, value], at) => [source.columnAliases?.[at] ?? name, value])
      : undefined;
  };
  return { _tag: "Select", columns, core, where: core.where && qualified(core.where) };
};

/**
 * `node`, read where `source` is, with each reference to a column of it replaced by what the column
 * holds. `undefined` when it cannot be: it has a subquery, or, unless `others` keeps them, a
 * reference to anything else.
 */
export const substituted = (
  node: Expression,
  columns: Exposed,
  alias: string | undefined,
  others: "kept" | "refused",
): Expression | undefined => {
  let refused = false;
  const refuse = (kept: unknown) => {
    refused = true;
    return kept;
  };
  const result = mapReferences(
    node,
    (reference) => {
      const found =
        reference.schema === undefined &&
        (reference.table === undefined || reference.table === alias)
          ? columns.find(([name]) => name === reference.column)
          : undefined;
      return found ? found[1] : others === "kept" ? reference : refuse(reference);
    },
    refuse,
  ) as Expression;
  return refused ? undefined : result;
};

/**
 * `query` with the derived table it selects from placed in it: `query` itself when it selects from
 * none, a `VALUES` query for `SELECT *` over one, and `undefined` when it cannot be placed.
 */
export const placedQuery = (query: Query, namesOf: NamesOf): Query | undefined => {
  const { body } = query;
  if (body._tag !== "SelectCore" || body.from?._tag !== "DerivedTable") {
    return query;
  }
  const { alias } = body.from;
  const placed = placedSource(body.from, namesOf);
  if (!placed || query.with || groups(body)) {
    return undefined;
  }
  const own = (item: SelectColumn) =>
    item._tag === "AllColumns" && (item.table === undefined || item.table === alias);
  const whole = body.columns.length === 1 && own(body.columns[0]!) && body.where === undefined;
  if (placed._tag === "Values") {
    return whole && !query.limit && !query.offset
      ? { _tag: "Query", body: { _tag: "ValuesBody", rows: placed.rows } }
      : undefined;
  }
  if (whole) {
    return { ...query, body: placed.core };
  }
  const exposed = placed.columns();
  if (!exposed) {
    return undefined;
  }
  const read = (node: Expression) => substituted(node, exposed, alias, "refused");
  // A column keeps the name it has before its value replaces it: a query around may read it.
  const named = (name: string | undefined, expression: Expression): ResultColumn => ({
    _tag: "ExpressionColumn",
    expression,
    ...(name === undefined || name === namingColumn(expression) ? {} : { label: name }),
  });
  const columns = body.columns.flatMap((item): readonly (ResultColumn | undefined)[] => {
    if (item._tag === "FieldExpansion") {
      return [undefined];
    }
    if (item._tag === "AllColumns") {
      return own(item) ? exposed.map(([name, expression]) => named(name, expression)) : [undefined];
    }
    const expression = read(item.expression);
    return [expression && named(item.label ?? namingColumn(item.expression), expression)];
  });
  const condition = body.where && read(body.where);
  if (!columns.every((item) => item !== undefined) || (body.where && !condition)) {
    return undefined;
  }
  const where = conjunction(placed.where, condition);
  const { where: _, ...core } = placed.core;
  return { ...query, body: { ...core, columns, ...(where ? { where } : {}) } };
};

/**
 * Whether a `FROM` item makes rows `opaque`: `TABLESAMPLE`, a table function or `ROWS FROM`,
 * `LATERAL` (a scalar subquery is an expression, not a `FROM` item), or a derived table whose
 * query does not lower.
 */
export const opaqueSource = (
  item: FromItem | undefined,
  namesOf: NamesOf,
  descends: Descends = () => false,
): boolean => {
  switch (item?._tag) {
    case "TableReference": {
      return item.sample !== undefined || (item.only !== true && descends(item));
    }
    case "JsonTable":
    case "TableFunction":
    case "XmlTable": {
      return true;
    }
    case "Join": {
      return (
        opaqueSource(item.left, namesOf, descends) || opaqueSource(item.right, namesOf, descends)
      );
    }
    case "FromList": {
      return item.items.some((element) => opaqueSource(element, namesOf, descends));
    }
    case "DerivedTable": {
      const query = item.lateral ? undefined : placedQuery(item.query, namesOf);
      const core = query && plainCore(query);
      return !core || reshapesRows(query, core) || opaqueSource(core.from, namesOf, descends);
    }
    default: {
      return false;
    }
  }
};
