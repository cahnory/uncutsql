// Writes through views (ADR 0054 Decision 5.2, amended by ADR 0061 Decision 4), in PostgreSQL's
// order (`RewriteQuery`, rewriteHandler.c), one view at a time:
//
// 1. Rules of the view rewrite the write first (ADR 0061 Decision 11, `model/rule-rewrite.ts`): an
//    enabled unconditional `INSTEAD` rule for each operation replaces it (`Rule`); `ALSO` rules add
//    their actions and leave the write to the next steps. A `MERGE` on a view with rules waits for
//    PGO-09-5.
// 2. Else an `INSTEAD OF` trigger for each operation writes.
// 3. Else a view with a conditional `INSTEAD` rule is refused; an automatically updatable view
//    writes the relation it selects from, which is a table or the next view, taken again from step
//    1; anything else is refused.
//
// An automatic update checks the `WHERE` of the views with a check option, and of every view under
// a `CASCADED` one, on each row it inserts or updates (`ViewLevel.checked`). An `INSERT` fills each
// column it omits with the view column's default, then the default of the views under it, then the
// base column's (`viewDefaults`).
import { tableKey } from "@uncutsql/core";
import type { DatabaseTable, DatabaseView, TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { subqueryTags } from "../codecs/expression/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { Query, ResultColumn, SelectColumn, TableReference } from "../codecs/query/types.ts";
import { viewColumnRefusal, viewMergeRefusal, viewRefusal } from "./alterations.ts";
import type { Refusal, Structure } from "./alterations.ts";
import { builtinAggregateNames, builtinSetReturningNames } from "./builtin-functions.ts";
import { dataTypeOf } from "./data-flow-values.ts";
import { selectBody } from "./derived-tables.ts";
import { returnsSet } from "./function-calls.ts";
import { insteadRule } from "./rules.ts";
import { namingColumn, systemColumns } from "./scopes.ts";
import { externalTable } from "./temporary-tables.ts";
import { checkOptionKey, isMaterialized, viewDefaults } from "./views.ts";

export type ViewOperation = "delete" | "insert" | "update";

/** One result column of an updatable view. */
export interface ViewOutput {
  /** The column of the `FROM` relation it is, by position; absent for any other expression. */
  readonly at?: number;
  /** PostgreSQL's detail for a column that cannot be written. */
  readonly detail?: string;
  readonly expression: Expression;
  readonly name: string;
}

/** One automatically updatable view on the way to the base table. */
export interface ViewLevel {
  /**
   * Whether an inserted or updated row must satisfy this view's `WHERE` (44000 otherwise): the
   * view has a check option, or a view above it has a `CASCADED` one (ADR 0061 Decision 4.2).
   */
  readonly checked?: true;
  readonly from: TableReference;
  readonly identity: TableIdentity;
  /** The names `from` exposes, its alias column list applied. */
  readonly names: readonly string[];
  readonly outputs: readonly ViewOutput[];
  readonly where?: Expression;
}

export type ViewPath =
  /** `on` is the view whose unconditional `INSTEAD` rules replace the write. */
  | { readonly _tag: "Rule"; readonly on: TableIdentity }
  /** `on` is the view whose `INSTEAD OF` trigger writes. */
  | { readonly _tag: "Trigger"; readonly on: TableIdentity }
  | { readonly _tag: "Refused"; readonly refusal: Refusal }
  /** `levels` go from the written view down; `columns` are the written base columns. */
  | {
      readonly _tag: "Table";
      readonly columns: readonly string[];
      readonly levels: readonly ViewLevel[];
      readonly table: DatabaseTable;
    };

/** Whether the columns or `ORDER BY` of a query call a function `matches`, outside subqueries. */
const calls = (
  node: unknown,
  matches: (name: string, schema: string | undefined, call: Record<string, unknown>) => boolean,
): boolean => {
  if (Array.isArray(node)) {
    return node.some((item) => calls(item, matches));
  }
  if (!isRecord(node) || subqueryTags.has(node["_tag"] as string)) {
    return false;
  }
  return (
    (node["_tag"] === "FunctionCall" &&
      matches(node["name"] as string, node["schema"] as string | undefined, node)) ||
    Object.values(node).some((item) => calls(item, matches))
  );
};

const single =
  "Views that do not select from a single table or view are not automatically updatable.";

/** Why a view's query is not automatically updatable, in PostgreSQL's words and order. */
const notUpdatable = (state: Structure, query: Query): string | undefined => {
  const why = (what: string) => `Views ${what} are not automatically updatable.`;
  const core = selectBody(query);
  if (core?.distinct) {
    return why("containing DISTINCT");
  }
  // The columns of `(c).*` are the fields of a type: the outputs are not the ones written.
  if (core?.columns.some((item) => item._tag === "FieldExpansion") === true) {
    return why("containing a field expansion");
  }
  if (core?.groupBy !== undefined) {
    return why("containing GROUP BY");
  }
  if (core?.having !== undefined) {
    return why("containing HAVING");
  }
  if (query.body._tag === "CompoundSelect") {
    return why("containing UNION, INTERSECT, or EXCEPT");
  }
  if (query.with !== undefined) {
    return why("containing WITH");
  }
  if (query.limit !== undefined || query.offset !== undefined) {
    return why("containing LIMIT or OFFSET");
  }
  const outputs = [core?.columns, query.orderBy];
  const builtin = (schema?: string) => schema === undefined || schema === "pg_catalog";
  const windowed = (call: Record<string, unknown>) =>
    call["over"] !== undefined || call["window"] !== undefined;
  if (
    calls(
      outputs,
      (name, schema, call) =>
        builtin(schema) && builtinAggregateNames().has(name) && !windowed(call),
    )
  ) {
    return why("that return aggregate functions");
  }
  if (calls(outputs, (_name, _schema, call) => windowed(call))) {
    return why("that return window functions");
  }
  const declared = [...state.functions.values(), ...state.declaredExternalFunctions];
  const sets = (name: string, schema?: string) =>
    (builtin(schema) && builtinSetReturningNames.has(name)) ||
    declared.some(
      (fn) => fn.name === name && fn.identity.schema === (schema ?? "public") && returnsSet(fn),
    );
  if (calls(outputs, sets)) {
    return why("that return set-returning functions");
  }
  if (core?.from?._tag !== "TableReference") {
    return single;
  }
  return core.from.sample === undefined ? undefined : why("containing TABLESAMPLE");
};

const renamed = (
  names: readonly string[],
  aliases: readonly string[] | undefined,
): readonly string[] => names.map((name, at) => aliases?.[at] ?? name);

/** The relation a view selects from, and its table when it is one. */
const baseOf = (
  state: Structure,
  from: TableReference,
): { readonly base: TableIdentity; readonly table: DatabaseTable | undefined } => {
  const base = { name: from.table, schema: from.schema! };
  const key = tableKey(base);
  return { base, table: state.relations.get(key) ?? externalTable(state, key) };
};

/** The columns of a view that is not refused for a field expansion. */
const plainColumns = (columns: readonly SelectColumn[]): readonly ResultColumn[] =>
  columns.filter((item): item is ResultColumn => item._tag !== "FieldExpansion");

/** The result columns of an updatable view over `from`, whose relation has `table` if a table. */
const outputsOf = (
  view: Pick<DatabaseView, "columns">,
  columns: readonly ResultColumn[],
  from: TableReference,
  names: readonly string[],
  table: DatabaseTable | undefined,
): readonly ViewOutput[] => {
  const relation = from.alias ?? from.table;
  /** The column a reference is; a cast to the column's own type is the column. */
  const plain = (expression: Expression): Omit<ViewOutput, "expression" | "name"> => {
    if (expression._tag === "CastExpression") {
      const inner = plain(expression.expression);
      const type = inner.at === undefined ? undefined : table?.columns[inner.at]?.dataType;
      return type !== undefined &&
        JSON.stringify(dataTypeOf(expression.type)) === JSON.stringify(type)
        ? inner
        : {};
    }
    if (expression._tag !== "ColumnReference") {
      return {};
    }
    const at = names.indexOf(expression.column);
    if (at >= 0) {
      return { at };
    }
    return systemColumns.has(expression.column)
      ? { detail: "View columns that refer to system columns are not updatable." }
      : expression.table === undefined && expression.column === relation
        ? { detail: "View columns that return whole-row references are not updatable." }
        : {};
  };
  const outputs = columns.flatMap((item): readonly ViewOutput[] => {
    if (item._tag === "AllColumns") {
      return names.map((column, at) => ({
        at,
        expression: { _tag: "ColumnReference", column },
        name: column,
      }));
    }
    const { expression, label } = item;
    const name =
      label ??
      namingColumn(expression) ??
      (expression._tag === "FunctionCall" ? expression.name : "?column?");
    return [{ ...plain(expression), expression, name }];
  });
  return outputs.map((output, at) => {
    const name = view.columns?.[at];
    return name === undefined ? output : { ...output, name };
  });
};

/**
 * The output names of a view as PostgreSQL names them: column list, label, column, function name,
 * else `?column?`. `undefined` when a view that is not automatically updatable has an unknown one.
 */
const viewNames = (
  state: Structure,
  columnsOf: (schema: string, name: string) => readonly string[] | undefined,
  identity: TableIdentity,
): readonly string[] | undefined => {
  const view = state.views.get(tableKey(identity))!;
  const query = view.query as unknown as Query;
  const core = selectBody(query);
  const from = core?.from;
  if (from?._tag === "TableReference" && notUpdatable(state, query) === undefined) {
    const { base, table } = baseOf(state, from);
    const below =
      table === undefined
        ? state.views.has(tableKey(base))
          ? viewNames(state, columnsOf, base)
          : undefined
        : table.columns.map((column) => column.name);
    if (below !== undefined) {
      const names = renamed(below, from.columnAliases);
      return outputsOf(view, plainColumns(core!.columns), from, names, table).map(
        (output) => output.name,
      );
    }
  }
  return columnsOf(identity.schema!, identity.name);
};

/**
 * Where a write of the columns `written` of a view goes. `operations` are the write of the
 * statement, or with `merge` the actions of a `MERGE` in clause order. `columnsOf` reads the names
 * of a relation the view selects from. `inserts` are the columns each `INSERT` lists, when known:
 * the view defaults of the others are written too. `cascaded` says a view above has a `CASCADED`
 * check option.
 */
export const viewPath = (
  state: Structure,
  columnsOf: (schema: string, name: string) => readonly string[] | undefined,
  identity: TableIdentity,
  operations: readonly ViewOperation[],
  written: readonly string[],
  merge: boolean,
  {
    cascaded = false,
    inserts = [],
  }: { readonly cascaded?: boolean; readonly inserts?: readonly (readonly string[])[] } = {},
): ViewPath => {
  const key = tableKey(identity);
  const view = state.views.get(key)!;
  if (!merge && operations.every((operation) => insteadRule(state.rules, identity, operation))) {
    return { _tag: "Rule", on: identity };
  }
  const triggered = new Set(
    [...state.triggers.values()].flatMap(({ definition, target }) => {
      const { events, timing } = definition as {
        readonly events: readonly string[];
        readonly timing: string;
      };
      return tableKey(target) === key && timing === "instead of" ? events : [];
    }),
  );
  const missing = operations.find((operation) => !triggered.has(operation));
  if (missing === undefined) {
    return { _tag: "Trigger", on: identity };
  }
  const query = view.query as unknown as Query;
  const refused = (detail: string): ViewPath => ({
    _tag: "Refused",
    refusal: viewRefusal(missing, identity.name, detail, merge),
  });
  // Without an unconditional `INSTEAD` rule or a trigger, a conditional one forbids the update.
  if (!merge && insteadRule(state.rules, identity, missing, true)) {
    return refused("Views with conditional DO INSTEAD rules are not automatically updatable.");
  }
  const detail = notUpdatable(state, query);
  if (detail !== undefined) {
    return refused(detail);
  }
  if (operations.some((operation) => triggered.has(operation))) {
    return { _tag: "Refused", refusal: viewMergeRefusal(identity.name) };
  }
  const core = selectBody(query)!;
  const from = core.from as TableReference;
  const { base, table } = baseOf(state, from);
  const below = table === undefined ? state.views.get(tableKey(base)) : undefined;
  if (table === undefined && (below === undefined || isMaterialized(below))) {
    return refused(single);
  }
  const names = renamed(
    table?.columns.map((column) => column.name) ?? viewNames(state, columnsOf, base) ?? [],
    from.columnAliases,
  );
  const outputs = outputsOf(view, plainColumns(core.columns), from, names, table);
  // An `INSERT` fills each column it omits that has a view default (`rewriteTargetListIU`), so the
  // view writes that column too: one that is not a column of the relation is refused.
  const defaults = viewDefaults(view);
  const lists = inserts.map((list) => [
    ...list,
    ...outputs.flatMap(({ name }) =>
      defaults[name] !== undefined && !list.includes(name) ? [name] : [],
    ),
  ]);
  const positions: number[] = [];
  for (const column of new Set([...written, ...lists.flat()])) {
    const found = outputs.find((output) => output.name === column);
    if (found?.at === undefined) {
      return {
        _tag: "Refused",
        refusal: viewColumnRefusal(
          merge ? "merge" : missing,
          identity.name,
          column,
          found?.detail ??
            "View columns that are not columns of their base relation are not updatable.",
        ),
      };
    }
    positions.push(found.at);
  }
  // `rewriteTargetView`: a `DELETE` checks nothing.
  const option = isRecord(view.options) ? view.options[checkOptionKey] : undefined;
  const checked =
    operations.some((operation) => operation !== "delete") && (option !== undefined || cascaded);
  const level: ViewLevel = {
    ...(checked ? { checked: true as const } : {}),
    from,
    identity,
    names,
    outputs,
    ...(core.where === undefined ? {} : { where: core.where }),
  };
  if (table !== undefined) {
    return {
      _tag: "Table",
      columns: positions.map((at) => table.columns[at]!.name),
      levels: [level],
      table,
    };
  }
  const columns = viewNames(state, columnsOf, base) ?? [];
  const lower = (name: string) => columns[outputs.find((output) => output.name === name)!.at!]!;
  const next = viewPath(
    state,
    columnsOf,
    base,
    operations,
    positions.map((at) => columns[at]!),
    merge,
    {
      cascaded: cascaded || option === "cascaded",
      inserts: lists.map((list) => list.map(lower)),
    },
  );
  return next._tag === "Table" ? { ...next, levels: [level, ...next.levels] } : next;
};

/**
 * Why `WITH CHECK OPTION` is refused on a view over `query`, in PostgreSQL's words (0A000, the
 * hint of `view_query_is_auto_updatable` with `check_cols`): the query is not automatically
 * updatable, or no output is a column of its relation. `undefined` when it is, or when the relation
 * is not known yet. `temporary` reads the temporary table a name holds.
 */
export const checkOptionRefusal = (
  state: Structure,
  columnsOf: (schema: string, name: string) => readonly string[] | undefined,
  temporary: (schema: string, name: string) => DatabaseTable | undefined,
  columns: readonly string[] | undefined,
  query: Query,
): string | undefined => {
  const detail = notUpdatable(state, query);
  if (detail !== undefined) {
    return detail;
  }
  const core = selectBody(query)!;
  const from = core.from as TableReference;
  const { base, table: known } = baseOf(state, from);
  const table = known ?? temporary(base.schema!, base.name);
  const below = table === undefined ? state.views.get(tableKey(base)) : undefined;
  if (below !== undefined && isMaterialized(below)) {
    return single;
  }
  const names =
    table === undefined
      ? below === undefined
        ? undefined
        : viewNames(state, columnsOf, base)
      : table.columns.map((column) => column.name);
  if (names === undefined) {
    return undefined;
  }
  const outputs = outputsOf(
    columns === undefined ? {} : { columns },
    plainColumns(core.columns),
    from,
    renamed(names, from.columnAliases),
    table,
  );
  return outputs.some((output) => output.at !== undefined)
    ? undefined
    : "Views that have no updatable columns are not automatically updatable.";
};

/**
 * The output names of a view as a write names them, `undefined` when one is not known. A view that
 * is not automatically updatable reads them as a query does.
 */
export const writtenViewColumns = viewNames;
