import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { DatabaseView, SchemaValue, TableIdentity } from "@uncutsql/core";

import type { CreateView } from "../codecs/create-view.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type {
  FromItem,
  OrderTerm,
  Query,
  QueryBody,
  ResultColumn,
  TableReference,
} from "../codecs/query/types.ts";
import { expressionModel } from "./constraints.ts";
import { relationIdentity } from "./identity.ts";
import { foldKey } from "./names.ts";

/*
 * Views of ADR 0013 Decisions 4 and 6. A view lives in its schema and shares the table name space
 * (P14). `query` is the semantic value of its query: names that DuckDB resolves
 * case-insensitively (tables, schemas, table aliases, USING columns, column references and
 * function names) are folded, as in expressions. Spellings that name the view's columns are kept:
 * result-column aliases, the column list, and an unaliased result column other than a column
 * reference, which DuckDB names after its text ("(A + 1)"). An unaliased column reference takes
 * the referenced column's catalog name, so it folds.
 */

/** Only function names folded: DuckDB writes them in lower case in a derived column name. */
const spelledModel = (value: unknown): SchemaValue => {
  if (Array.isArray(value)) {
    return value.map(spelledModel);
  }
  if (typeof value !== "object" || value === null) {
    return value as SchemaValue;
  }
  const node = value as Readonly<Record<string, unknown>>;
  const result: Record<string, SchemaValue> = {};
  for (const [key, item] of Object.entries(node)) {
    result[key] = spelledModel(item);
  }
  if (node["_tag"] === "FunctionCall") {
    result["name"] = foldKey(node["name"] as string);
  }
  return result;
};

const optional = <A>(value: A | undefined, map: (value: A) => SchemaValue) =>
  value === undefined ? undefined : map(value);

/** Drops `undefined` fields, so the model survives a JSON round trip unchanged. */
const record = (fields: Readonly<Record<string, SchemaValue | undefined>>): SchemaValue =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    readonly [key: string]: SchemaValue;
  };

const columnModel = (column: ResultColumn): SchemaValue =>
  column._tag === "AllColumns"
    ? record({ _tag: column._tag, table: optional(column.table, foldKey) })
    : record({
        _tag: column._tag,
        alias: column.alias,
        expression:
          column.alias === undefined && column.expression._tag !== "ColumnReference"
            ? spelledModel(column.expression)
            : expressionModel(column.expression),
      });

const tableModel = (table: TableReference): SchemaValue =>
  record({
    _tag: table._tag,
    alias: optional(table.alias, foldKey),
    schema: optional(table.schema, foldKey),
    table: foldKey(table.table),
  });

const fromModel = (item: FromItem): SchemaValue =>
  item._tag === "Join"
    ? record({
        _tag: item._tag,
        kind: item.kind,
        left: fromModel(item.left),
        on: optional(item.on, expressionModel),
        right: tableModel(item.right),
        using: optional(item.using, (columns) => columns.map(foldKey)),
      })
    : tableModel(item);

const bodyModel = (body: QueryBody): SchemaValue =>
  body._tag === "CompoundSelect"
    ? record({
        _tag: body._tag,
        all: body.all,
        left: bodyModel(body.left),
        operator: body.operator,
        right: bodyModel(body.right),
      })
    : record({
        _tag: body._tag,
        columns: body.columns.map(columnModel),
        distinct: body.distinct,
        from: fromModel(body.from),
        groupBy: optional(body.groupBy, (items: readonly Expression[]) =>
          items.map(expressionModel),
        ),
        having: optional(body.having, expressionModel),
        where: optional(body.where, expressionModel),
      });

const orderModel = (term: OrderTerm): SchemaValue =>
  record({
    expression: expressionModel(term.expression),
    nulls: term.nulls,
    order: term.order,
  });

/** The semantic value of a query (see above). Folding is idempotent. */
export const queryModel = (query: Query): SchemaValue =>
  record({
    _tag: query._tag,
    body: bodyModel(query.body),
    limit: query.limit,
    offset: query.offset,
    orderBy: optional(query.orderBy, (terms: readonly OrderTerm[]) => terms.map(orderModel)),
  });

const fromTables = (item: FromItem): readonly TableReference[] =>
  item._tag === "Join" ? [...fromTables(item.left), item.right] : [item];

const bodyTables = (body: QueryBody): readonly TableReference[] =>
  body._tag === "CompoundSelect"
    ? [...bodyTables(body.left), ...bodyTables(body.right)]
    : fromTables(body.from);

/** The tables and views a query reads in FROM, in source order, as written. */
export const queryRelations = (query: Query): readonly TableReference[] => bodyTables(query.body);

/**
 * The identities a FROM table may resolve to, in lookup order: a qualified name is in its schema;
 * an unqualified one is looked up in the view's schema, then in `main` (P12).
 */
export const candidateIdentities = (
  reference: Pick<TableReference, "schema" | "table">,
  viewSchema: string,
): readonly TableIdentity[] =>
  reference.schema !== undefined
    ? [relationIdentity(reference.schema, reference.table)]
    : [...new Set([viewSchema, relationIdentity(undefined, reference.table).schema!])].map(
        (schema) => relationIdentity(schema, reference.table),
      );

/** The model of a `CREATE VIEW` statement with its identity. */
export const viewModel = (statement: CreateView, identity: TableIdentity): DatabaseView => ({
  ...(statement.columns === undefined ? {} : { columns: statement.columns }),
  identity,
  name: statement.name,
  query: queryModel(statement.query),
});

// From the model back to the AST.

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const isRecord = (item: unknown): item is Readonly<Record<string, unknown>> =>
  typeof item === "object" && item !== null && !Array.isArray(item);

const viewKeys = new Set(["columns", "identity", "name", "options", "query"]);

/**
 * The `CREATE VIEW` statement of a view, qualified with its schema's declared name. Unsupported
 * values fail with `EncodeError`; the caller checks that the written statements map back to the
 * model, which refuses any query the codec does not write as given.
 */
export const viewSyntax = (
  view: DatabaseView,
  namespace: (key: string) => string | undefined,
): Effect.Effect<CreateView, EncodeError> =>
  Effect.gen(function* () {
    const identity = isRecord(view) && isRecord(view.identity) ? view.identity : undefined;
    if (
      identity === undefined ||
      Object.keys(view).some((key) => !viewKeys.has(key)) ||
      Object.keys(identity).some((key) => key !== "name" && key !== "schema") ||
      typeof identity.schema !== "string" ||
      typeof view.name !== "string" ||
      identity.name !== foldKey(view.name)
    ) {
      return yield* refuse(
        "Database model contains a view identity unsupported by DuckDB: no catalog, a schema and the folded view name",
      );
    }
    const schema = namespace(identity.schema);
    const label = `View ${identity.schema}.${view.name}`;
    const options: unknown = view.options;
    if (options !== undefined) {
      if (!isRecord(options)) {
        return yield* refuse(`${label} has malformed options`);
      }
      const [option] = Object.keys(options).sort();
      if (option !== undefined) {
        // ADR 0020 Decision 6: an option DuckDB cannot write is refused, never dropped.
        return yield* refuse(`${label} has option ${option}, which DuckDB cannot write`);
      }
    }
    if (schema === undefined) {
      return yield* refuse(`${label} is in an undeclared schema`);
    }
    if (
      view.columns !== undefined &&
      (!Array.isArray(view.columns) ||
        view.columns.length === 0 ||
        view.columns.some((column) => typeof column !== "string"))
    ) {
      return yield* refuse(`${label} has a column list unsupported by DuckDB`);
    }
    if (!isRecord(view.query) || view.query["_tag"] !== "Query") {
      return yield* refuse(`${label} has a query unsupported by DuckDB`);
    }
    return {
      _tag: "CreateView" as const,
      ...(view.columns === undefined ? {} : { columns: view.columns }),
      name: view.name,
      // Asserted here; fromDatabaseSchema encodes, reparses and remaps the result.
      query: view.query as unknown as Query,
      schema,
    };
  });

/** `queryRelations` over an asserted query: a malformed one reads nothing, left to the encoder. */
const queryRelationsOf = (query: Query): readonly TableReference[] => {
  try {
    return queryRelations(query);
  } catch {
    return [];
  }
};

/**
 * The views in dependency order: each after the views its FROM clauses read, otherwise in model
 * order. A cycle fails with `EncodeError`.
 */
export const viewsInDependencyOrder = (
  views: readonly CreateView[],
): Effect.Effect<readonly CreateView[], EncodeError> =>
  Effect.gen(function* () {
    const byKey = new Map(
      views.map((view) => [tableKey(relationIdentity(view.schema, view.name)), view] as const),
    );
    const state = new Map<string, "done" | "visiting">();
    const ordered: CreateView[] = [];
    const visit = (key: string, view: CreateView): string | undefined => {
      const seen = state.get(key);
      if (seen === "done") {
        return undefined;
      }
      if (seen === "visiting") {
        return `${view.schema ?? "main"}.${view.name}`;
      }
      state.set(key, "visiting");
      const own = relationIdentity(view.schema, view.name).schema!;
      for (const target of queryRelationsOf(view.query)) {
        const found = candidateIdentities(target, own)
          .map(tableKey)
          .find((candidate) => byKey.has(candidate));
        if (found !== undefined) {
          const cycle = visit(found, byKey.get(found)!);
          if (cycle !== undefined) {
            return cycle;
          }
        }
      }
      state.set(key, "done");
      ordered.push(view);
      return undefined;
    };
    for (const [key, view] of byKey) {
      const cycle = visit(key, view);
      if (cycle !== undefined) {
        return yield* refuse(`Database model contains a view cycle through ${cycle}`);
      }
    }
    return ordered;
  });
