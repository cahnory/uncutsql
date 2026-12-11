// The names a model expression or query uses of one table, resolved by scope, so that a rename
// carries into them and `DROP COLUMN` finds what depends on a column (ADR 0036 Decision 3).
import { tableKey } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { LockingClause } from "../codecs/query/types.ts";
import {
  fromOperands,
  groupingExpressions,
  hasUsing,
  mapChildren,
  renameLocked,
  starEntries,
  tableBodyCore,
  valuesColumns,
} from "./query-nodes.ts";

/** A change of one relation: its new name, or one of its columns. */
export interface RelationChange {
  /** The column to rename. To only find its uses, give any `to` and ignore the node. */
  readonly column?: { readonly from: string; readonly to: string };
  /** `tableKey` of the changed table. */
  readonly relation: string;
  /** The new name of the table. */
  readonly table?: string;
}

/** The column names of a table or view, `undefined` when they are not all known. */
export type ColumnsOf = (schema: string, name: string) => readonly string[] | undefined;

/** A relation an expression reads columns from. */
export interface Entry {
  readonly columns: readonly string[] | undefined;
  readonly name: string;
  /** `tableKey` of the relation read; absent for a CTE. */
  readonly relation?: string;
  /** Present when the entry goes by the relation's own name, which a rename then changes. */
  readonly schema?: string;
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

interface Scope {
  readonly ctes: ReadonlyMap<string, readonly string[] | undefined>;
  /** Innermost first. */
  readonly levels: readonly (readonly Entry[])[];
}

/** The relations a resolved `FROM` item reads columns from, as data statements scope them. */
export const fromItemEntries = (item: unknown, columnsOf: ColumnsOf): readonly Entry[] =>
  fromEntries(item, { ctes: new Map(), levels: [] }, columnsOf);

const fromEntries = (item: unknown, scope: Scope, columnsOf: ColumnsOf): readonly Entry[] => {
  if (!isRecord(item)) {
    return [];
  }
  const operands = fromOperands(item);
  if (operands !== undefined) {
    return operands.flatMap((operand) => fromEntries(operand, scope, columnsOf));
  }
  const { alias, schema, table } = item as { alias?: string; schema?: string; table: string };
  if (item["_tag"] === "DerivedTable") {
    return [{ columns: undefined, name: alias ?? "" }];
  }
  return [
    schema === undefined
      ? { columns: scope.ctes.get(table), name: alias ?? table }
      : {
          columns: columnsOf(schema, table),
          name: alias ?? table,
          relation: tableKey({ name: table, schema }),
          ...(alias === undefined ? { schema } : {}),
        },
  ];
};

/** The column an unlabelled result column is named after: a column reference or a cast of one. */
const namingColumn = (expression: unknown): string | undefined => {
  if (!isRecord(expression)) {
    return undefined;
  }
  return expression["_tag"] === "CastExpression"
    ? namingColumn(expression["expression"])
    : expression["_tag"] === "ColumnReference"
      ? (expression["column"] as string)
      : undefined;
};

const coreScope = (core: Record_, scope: Scope, columnsOf: ColumnsOf): Scope => ({
  ctes: scope.ctes,
  levels: [fromEntries(core["from"], scope, columnsOf), ...scope.levels],
});

/** The SELECT core of a body that reads relations of its own; `undefined` for other bodies. */
const coreOf = (body: Record_): Record_ | undefined =>
  body["_tag"] === "SelectCore"
    ? body
    : body["_tag"] === "TableBody"
      ? tableBodyCore(body)
      : undefined;

const withCtes = (query: Record_, scope: Scope, columnsOf: ColumnsOf): Scope =>
  ((query["with"] ?? []) as readonly Record_[]).reduce<Scope>((inner, cte) => {
    const names = outputNames(cte["query"] as Record_, inner, columnsOf);
    const listed = (cte["columns"] ?? []) as readonly string[];
    return {
      ctes: new Map([
        ...inner.ctes,
        [cte["name"] as string, names?.map((name, at) => listed[at] ?? name)],
      ]),
      levels: inner.levels,
    };
  }, scope);

/** The output column names of a query, `undefined` when one is not stated. */
const outputNames = (
  query: Record_,
  scope: Scope,
  columnsOf: ColumnsOf,
): readonly string[] | undefined => {
  const inner = withCtes(query, scope, columnsOf);
  let body = query["body"] as Record_;
  while (body["_tag"] === "CompoundSelect") {
    const left = body["left"] as Record_;
    if (left["_tag"] === "Query") {
      return outputNames(left, inner, columnsOf);
    }
    body = left;
  }
  if (body["_tag"] === "ValuesBody") {
    return valuesColumns(body);
  }
  if (body["_tag"] === "TableBody") {
    body = tableBodyCore(body);
  }
  const entries = fromEntries(body["from"], inner, columnsOf);
  const names: string[] = [];
  for (const item of body["columns"] as readonly Record_[]) {
    if (item["_tag"] === "AllColumns") {
      const covered = starEntries(item, [entries, ...inner.levels]);
      if (
        covered.some((entry) => entry.columns === undefined) ||
        (item["table"] === undefined && hasUsing(body["from"]))
      ) {
        return undefined;
      }
      names.push(...covered.flatMap((entry) => entry.columns!));
      continue;
    }
    const name = (item["label"] as string | undefined) ?? namingColumn(item["expression"]);
    if (name === undefined) {
      return undefined;
    }
    names.push(name);
  }
  return names;
};

/** The output column names of a view's query. */
export const queryColumns = (query: unknown, columnsOf: ColumnsOf): readonly string[] | undefined =>
  outputNames(query as Record_, { ctes: new Map(), levels: [] }, columnsOf);

/** The relation a `tableKey` names. */
export const relationOfKey = (key: string): { readonly name: string; readonly schema: string } => {
  const [, schema, name] = JSON.parse(key) as [null, string, string];
  return { name, schema };
};

/** A name of a query that nothing in scope declares. */
export interface UnresolvedName {
  readonly code: "UndeclaredColumn" | "UndeclaredTable";
  readonly column?: string;
  /** What is not declared, as messages write it. */
  readonly name: string;
  /** The message, when it is not the one of the code. */
  readonly reason?: string;
  /** The missing table, or the one that misses the column when the reference tells which. */
  readonly relation?: { readonly name: string; readonly schema: string };
}

/** The columns every table has without declaring them. */
export const systemColumns: ReadonlySet<string> = new Set([
  "cmax",
  "cmin",
  "ctid",
  "tableoid",
  "xmax",
  "xmin",
]);

/** What `unresolvedNames` also tells about the names it resolves. */
export interface NameReads {
  /**
   * The relations of the first scope level, for a node that is not a query (the parts of a data
   * statement): the written table and its `FROM` item.
   */
  readonly entries?: readonly Entry[];
  /** A column of a relation that a reference or a `*` reads; `undefined` stands for every column. */
  readonly onColumn?: (entry: Entry, column: string | undefined) => void;
  /** A relation read in `FROM`, at any depth, as written (qualified). */
  readonly onTable?: (relation: { readonly name: string; readonly schema: string }) => void;
}

/**
 * The relations and columns that a resolved query reads and that are not declared (ADR 0036
 * Decision 3). A column of a relation whose columns are not all known is taken as declared.
 * `reads` also tells the relations and columns that resolve (ADR 0046 Decision 1.4).
 */
export const unresolvedNames = (
  query: unknown,
  relationExists: (schema: string, name: string) => boolean,
  columnsOf: ColumnsOf,
  reads: NameReads = {},
): readonly UnresolvedName[] => {
  const found = new Map<string, UnresolvedName>();
  const add = (item: UnresolvedName) =>
    found.set(JSON.stringify([item.code, item.name, item.reason]), item);

  const columnReference = (reference: Record_, scope: Scope): void => {
    const name = reference["column"] as string;
    const qualifier = reference["table"] as string | undefined;
    const schema = reference["schema"] as string | undefined;
    const declares = (entry: Entry) =>
      entry.columns === undefined || entry.columns.includes(name) || systemColumns.has(name);
    const written = [schema, qualifier, name].filter((part) => part !== undefined).join(".");
    const missing = (entries: readonly Entry[]) => {
      const [only, ...others] = entries;
      const key = others.length ? undefined : only?.relation;
      if (key !== undefined) {
        add({
          code: "UndeclaredColumn",
          column: name,
          name: written,
          relation: relationOfKey(key),
        });
      } else {
        add({ code: "UndeclaredColumn", column: name, name: written });
      }
    };
    const read = (entries: readonly Entry[], column: string | undefined) => {
      if (column === undefined || !systemColumns.has(column)) {
        entries.forEach((entry) => reads.onColumn?.(entry, column));
      }
    };
    for (const level of scope.levels) {
      if (qualifier === undefined) {
        // A bare name can also be a whole row.
        const declaring = level.filter(declares);
        const row = level.filter((entry) => entry.name === name);
        if (declaring.length || row.length) {
          read(declaring.length ? declaring : row, declaring.length ? name : undefined);
          return;
        }
        continue;
      }
      const named = level.filter(
        (entry) => entry.name === qualifier && (schema === undefined || entry.schema === schema),
      );
      if (named.length) {
        if (!named.some(declares)) {
          missing(named);
        } else {
          read(named.filter(declares), name);
        }
        return;
      }
    }
    missing(scope.levels.find((level) => level.length) ?? []);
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
      case "ColumnReference":
        columnReference(value, scope);
        return;
      case "TableReference": {
        const { schema, table } = value as { schema?: string; table: string };
        if (schema !== undefined) {
          reads.onTable?.({ name: table, schema });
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
      case "AllColumns": {
        const covered = starEntries(value, scope.levels);
        const table = value["table"] as string | undefined;
        if (table !== undefined && covered.length === 0) {
          const schema = value["schema"] as string | undefined;
          add({
            code: "UndeclaredTable",
            name: schema === undefined ? table : `${schema}.${table}`,
          });
        }
        covered.forEach((entry) => reads.onColumn?.(entry, undefined));
        return;
      }
      case "SelectCore": {
        const inner = coreScope(value, scope, columnsOf);
        const labels = outputLabels(value);
        // A bare name in GROUP BY is an input column first, else an output column; in DISTINCT ON
        // it is an output column first.
        const input = (term: Record_) =>
          inner.levels[0]!.some((entry) => entry.columns?.includes(term["column"] as string));
        for (const [key, item] of Object.entries(value)) {
          const read =
            key === "groupBy"
              ? (item as readonly unknown[])
                  .flatMap(groupingExpressions)
                  .filter((term) => !namesOutput(term, labels) || input(term))
              : key === "distinctOn"
                ? (item as readonly Record_[]).filter((term) => !namesOutput(term, labels))
                : item;
          walk(read, inner);
        }
        return;
      }
      case "TableBody":
        walk(tableBodyCore(value), scope);
        return;
      case "Query": {
        const inner = withCtes(value, scope, columnsOf);
        const body = value["body"] as Record_;
        const core = coreOf(body);
        // `ORDER BY` of `VALUES` reads its columns.
        const rows =
          body["_tag"] === "ValuesBody"
            ? { columns: valuesColumns(body), name: "*VALUES*" }
            : undefined;
        const order =
          core !== undefined
            ? coreScope(core, inner, columnsOf)
            : rows === undefined
              ? inner
              : { ctes: inner.ctes, levels: [[rows], ...inner.levels] };
        const labels = core === undefined ? new Set<string>() : outputLabels(core);
        let before = scope;
        for (const cte of (value["with"] ?? []) as readonly Record_[]) {
          walk(cte, before);
          before = withCtes({ with: [cte] }, before, columnsOf);
        }
        walk(body, inner);
        // `LIMIT` and `OFFSET` do not see the columns of their own query.
        walk(value["limit"], inner);
        walk(value["offset"], inner);
        for (const { of = [], strength } of (value["locking"] ?? []) as readonly LockingClause[]) {
          for (const name of of) {
            if (!order.levels[0]?.some((entry) => entry.name === name)) {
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
          if (!namesOutput(term["expression"] as Record_, labels)) {
            walk(term, order);
          }
        }
        return;
      }
    }
    Object.values(value).forEach((item) => walk(item, scope));
  };

  walk(query, { ctes: new Map(), levels: reads.entries?.length ? [reads.entries] : [] });
  return [...found.values()];
};

/** The names the result columns of a SELECT core give their outputs. */
const outputLabels = (core: Record_): ReadonlySet<string> =>
  new Set(
    (core["columns"] as readonly Record_[]).flatMap((item) => {
      const name = (item["label"] as string | undefined) ?? namingColumn(item["expression"]);
      return name === undefined ? [] : [name];
    }),
  );

const namesOutput = (expression: Record_, labels: ReadonlySet<string>): boolean =>
  expression["_tag"] === "ColumnReference" &&
  expression["table"] === undefined &&
  labels.has(expression["column"] as string);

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

  const resolve = (reference: Record_, scope: Scope): readonly Entry[] => {
    const name = reference["column"] as string;
    const qualifier = reference["table"];
    for (const level of scope.levels) {
      if (qualifier === undefined) {
        const found = level.filter((entry) => entry.columns?.includes(name));
        if (found.length || level.some((entry) => entry.columns === undefined)) {
          return found;
        }
        continue;
      }
      const named = level.filter(
        (entry) =>
          entry.name === qualifier &&
          (reference["schema"] === undefined || entry.schema === reference["schema"]),
      );
      if (named.length) {
        return named;
      }
    }
    return [];
  };

  const columnReference = (reference: Record_, scope: Scope): unknown => {
    const found = resolve(reference, scope);
    const hit = found.find((entry) => entry.relation === relation);
    if (hit === undefined) {
      // A whole-row reference names the relation itself.
      const row =
        table !== undefined && reference["table"] === undefined && found.length === 0
          ? scope.levels
              .flat()
              .find((entry) => entry.name === reference["column"] && entry.relation === relation)
          : undefined;
      return row?.schema === undefined ? reference : { ...reference, column: table };
    }
    let result = reference;
    if (column !== undefined && reference["column"] === column.from) {
      used = true;
      result = column.from === column.to ? result : { ...result, column: column.to };
    }
    if (table !== undefined && reference["table"] !== undefined && hit.schema !== undefined) {
      result = { ...result, table };
    }
    return result;
  };

  const allColumns = (item: Record_, core: Record_, scope: Scope): readonly unknown[] => {
    const covered = starEntries(item, scope.levels);
    const hit = covered.find((entry) => entry.relation === relation);
    if (hit === undefined) {
      return [item];
    }
    if (column === undefined) {
      return item["table"] !== undefined && hit.schema !== undefined && table !== undefined
        ? [{ ...item, table }]
        : [item];
    }
    used = true;
    if (
      covered.some((entry) => entry.columns === undefined) ||
      (item["table"] === undefined && hasUsing(core["from"]))
    ) {
      unsupported = "a * over a USING join or over columns that are not all known";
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

  const walk = (value: unknown, scope: Scope): unknown => {
    const plain = (item: unknown) => walk(item, scope);
    if (!isRecord(value)) {
      return mapChildren(value, plain);
    }
    switch (value["_tag"]) {
      case "ColumnReference":
        return columnReference(value, scope);
      case "TableReference":
        return table !== undefined &&
          value["schema"] !== undefined &&
          tableKey({ name: value["table"] as string, schema: value["schema"] as string }) ===
            relation
          ? { ...value, table }
          : value;
      case "Join": {
        if (
          column !== undefined &&
          (value["using"] as readonly string[] | undefined)?.includes(column.from) &&
          fromEntries(value, scope, columnsOf).some((entry) => entry.relation === relation)
        ) {
          used = true;
          unsupported = "a USING join on the column";
        }
        break;
      }
      case "SelectCore": {
        const inner = coreScope(value, scope, columnsOf);
        const labels = outputLabels(value);
        return mapChildren(value, (item, key) => {
          if (key === "distinctOn") {
            // A bare name of an output column reads the output, whose name does not change.
            return mapChildren(item, (term) =>
              namesOutput(term as Record_, labels) ? term : walk(term, inner),
            );
          }
          if (key !== "columns") {
            return walk(item, inner);
          }
          const columns = item as readonly Record_[];
          const next = columns.flatMap((entry): readonly unknown[] => {
            if (entry["_tag"] === "AllColumns") {
              return allColumns(entry, value, inner);
            }
            const written = walk(entry, inner) as Record_;
            const before = namingColumn(entry["expression"]);
            return entry["label"] === undefined && before !== namingColumn(written["expression"])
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
        const inner = withCtes(value, scope, columnsOf);
        const outputs = outputNames(value, scope, columnsOf) ?? [];
        const core = coreOf(value["body"] as Record_);
        const order = core === undefined ? inner : coreScope(core, inner, columnsOf);
        return mapChildren(value, (item, key) => {
          if (key === "locking") {
            // `OF` names a table by its own name where its `FROM` item has no alias.
            const renamed = order.levels[0]?.find(
              (entry) => entry.relation === relation && entry.schema !== undefined,
            )?.name;
            return table === undefined || core === undefined || renamed === undefined
              ? item
              : renameLocked(item, renamed, table);
          }
          if (key === "with") {
            let before = scope;
            return mapChildren(item, (cte) => {
              const result = walk(cte, before);
              before = withCtes({ with: [cte] }, before, columnsOf);
              return result;
            });
          }
          if (key === "orderBy") {
            // A bare name of an output column reads the output, whose name does not change.
            return mapChildren(item, (term) => {
              const expression = (term as Record_)["expression"] as Record_;
              return expression["_tag"] === "ColumnReference" &&
                expression["table"] === undefined &&
                outputs.includes(expression["column"] as string)
                ? term
                : walk(term, order);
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
    levels: entries.length ? [entries] : [],
  }) as T;
  return { node: result, used, ...(unsupported === undefined ? {} : { unsupported }) };
};
