import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type { DatabaseView, SchemaValue, TableIdentity } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { CreateView } from "../codecs/create-view.ts";
import type { FromItem, Query, QueryBody } from "../codecs/query/types.ts";
import { mapColumnReferences } from "./column-references.ts";
import { modelIdentity, relationIdentity, relationLabel } from "./identity.ts";

/*
 * Views of ADR 0009 Decisions 4 and 6. A view lives in its database's namespace and shares the
 * table name space. `query` is the query AST, which holds no source positions, kept as written:
 * an unqualified table in FROM is in the database the migration targets, as an unqualified view
 * is, whatever the view's own database. `DEFINER` is server-derived and not modeled. The
 * characteristics of ADR 0021 Decision 4 are `options`, defaults omitted: `SQL SECURITY INVOKER`
 * is `mysql:sqlSecurity: "INVOKER"`, `WITH [CASCADED] CHECK OPTION` is `mysql:checkOption:
 * "CASCADED"` and `WITH LOCAL CHECK OPTION` is `mysql:checkOption: "LOCAL"`.
 */

/** The view option keys this family writes (ADR 0021 Decision 4). */
const viewOptionKeys = Object.freeze({
  checkOption: "mysql:checkOption",
  sqlSecurity: "mysql:sqlSecurity",
});

const fromTables = (item: FromItem): readonly TableIdentity[] =>
  item._tag === "Join"
    ? [...fromTables(item.left), ...fromTables(item.right)]
    : [relationIdentity(item.database, item.table)];

const bodyTables = (body: QueryBody): readonly TableIdentity[] =>
  body._tag === "CompoundSelect"
    ? [...bodyTables(body.left), ...bodyTables(body.right)]
    : body.from === undefined
      ? []
      : fromTables(body.from);

/** The identities of the tables and views a query reads in FROM, in source order. */
export const queryRelations = (query: Query): readonly TableIdentity[] => bodyTables(query.body);

const unqualified = <T extends { readonly database?: string }>(node: T, database: string): T => {
  if (node.database !== database) {
    return node;
  }
  const { database: _database, ...rest } = node;
  return rest as T;
};

const fromWithout = (item: FromItem, database: string): FromItem =>
  item._tag === "Join"
    ? {
        ...item,
        left: fromWithout(item.left, database),
        right: unqualified(item.right, database),
      }
    : unqualified(item, database);

const bodyWithout = (body: QueryBody, database: string): QueryBody =>
  body._tag === "CompoundSelect"
    ? {
        ...body,
        left: bodyWithout(body.left, database),
        right: bodyWithout(body.right, database),
      }
    : body.from === undefined
      ? body
      : { ...body, from: fromWithout(body.from, database) };

/** The query without `database` as the qualifier of its tables and column references. */
export const withoutDatabase = (query: Query, database: string): Query =>
  mapColumnReferences({ ...query, body: bodyWithout(query.body, database) }, (reference) =>
    unqualified(reference, database),
  );

/** The model of a `CREATE VIEW` statement with its identity. */
export const viewModel = (statement: CreateView, identity: TableIdentity): DatabaseView => {
  const options = {
    ...(statement.checkOption === undefined
      ? {}
      : { [viewOptionKeys.checkOption]: statement.checkOption.level ?? "CASCADED" }),
    ...(statement.security === "INVOKER" ? { [viewOptionKeys.sqlSecurity]: "INVOKER" } : {}),
  };
  return {
    ...(statement.columns === undefined ? {} : { columns: statement.columns }),
    identity,
    name: identity.name,
    ...(Object.keys(options).length ? { options } : {}),
    query: statement.query as unknown as SchemaValue,
  };
};

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const viewKeys = new Set(["columns", "identity", "name", "options", "query"]);

/**
 * The `CREATE VIEW` statement of a view. Unsupported values fail with `EncodeError`; the caller
 * checks that the written statements map back to the model, which refuses any query the codec
 * does not write as given.
 */
export const viewSyntax = (
  view: DatabaseView,
  declared: ReadonlySet<string>,
): Effect.Effect<CreateView, EncodeError> =>
  Effect.gen(function* () {
    const identity = modelIdentity(view);
    if (
      identity === undefined ||
      Object.keys(view).some((key) => !viewKeys.has(key)) ||
      Object.keys(view.identity).some((key) => key !== "name" && key !== "schema")
    ) {
      return yield* refuse(
        "Database model contains a view identity unsupported by the subset: no catalog, an optional database and a name equal to the view name",
      );
    }
    const database = identity.schema;
    const label = `View ${relationLabel(view.identity)}`;
    const options: unknown = view.options ?? {};
    if (!isRecord(options)) {
      return yield* refuse(`${label} has malformed options`);
    }
    const known: ReadonlySet<string> = new Set(Object.values(viewOptionKeys));
    const [option] = Object.keys(options)
      .filter((key) => !known.has(key))
      .sort(compareCodePoints);
    if (option !== undefined) {
      // ADR 0020 Decision 6: an option this subset cannot write is refused, never dropped.
      return yield* refuse(`${label} has option ${option}, which the subset cannot write`);
    }
    const security = options[viewOptionKeys.sqlSecurity];
    if (security !== undefined && security !== "INVOKER") {
      return yield* refuse(
        `${label} has ${viewOptionKeys.sqlSecurity} ${JSON.stringify(security)}; the subset writes only "INVOKER"`,
      );
    }
    const level = options[viewOptionKeys.checkOption];
    if (level !== undefined && level !== "CASCADED" && level !== "LOCAL") {
      return yield* refuse(
        `${label} has ${viewOptionKeys.checkOption} ${JSON.stringify(level)}; the subset writes only "CASCADED" or "LOCAL"`,
      );
    }
    if (database !== undefined && !declared.has(database)) {
      return yield* refuse(`${label} is in an undeclared database ${database}`);
    }
    if (
      view.columns !== undefined &&
      (!Array.isArray(view.columns) ||
        view.columns.length === 0 ||
        view.columns.some((column) => typeof column !== "string"))
    ) {
      return yield* refuse(`${label} has a column list unsupported by the subset`);
    }
    if (!isRecord(view.query) || view.query["_tag"] !== "Query") {
      return yield* refuse(`${label} has a query unsupported by the subset`);
    }
    // ADR 0021 Decision 4: the level is always written, as SHOW CREATE VIEW does.
    return {
      _tag: "CreateView" as const,
      ...(level === undefined ? {} : { checkOption: { level } }),
      ...(view.columns === undefined ? {} : { columns: view.columns }),
      ...(database === undefined ? {} : { database }),
      name: view.name,
      query: view.query as unknown as Query,
      ...(security === undefined ? {} : { security }),
    };
  });

/** `queryRelations` over an asserted query: a malformed one reads nothing, left to the encoder. */
const queryRelationsOf = (query: Query): readonly TableIdentity[] => {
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
      views.map((view) => [tableKey(relationIdentity(view.database, view.name)), view] as const),
    );
    const state = new Map<string, "done" | "visiting">();
    const ordered: CreateView[] = [];
    const visit = (key: string, view: CreateView): string | undefined => {
      const seen = state.get(key);
      if (seen === "done") {
        return undefined;
      }
      if (seen === "visiting") {
        return relationLabel(relationIdentity(view.database, view.name));
      }
      state.set(key, "visiting");
      for (const target of queryRelationsOf(view.query)) {
        const targetKey = tableKey(target);
        const dependency = byKey.get(targetKey);
        if (dependency !== undefined) {
          const cycle = visit(targetKey, dependency);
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
