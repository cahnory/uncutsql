import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseView, SchemaValue, TableIdentity } from "@uncutsql/core";

import type { CreateView } from "../codecs/create-view.ts";
import type { Query } from "../codecs/query/types.ts";
import { defaultNamespace } from "./identity.ts";

/*
 * Views of ADR 0003 Decision 5. `query` is the semantic value of the query AST, which holds no
 * source positions. As for referenced tables of constraints, a table read in FROM (of the query or
 * of a subquery in its expressions) always carries
 * its schema: an unqualified reference resolves to `public`, so the qualified output of
 * `fromDatabaseSchema` maps back to an equal model. Column qualifiers and aliases stay as written.
 */

/**
 * The node with every `TableReference` qualified, at any depth: FROM items of the query, of its
 * compound operands, and of the subqueries in its expressions. Only FROM reads a
 * `TableReference`.
 */
const resolve = (node: unknown): unknown => {
  if (Array.isArray(node)) {
    return node.map(resolve);
  }
  if (typeof node !== "object" || node === null) {
    return node;
  }
  const entries = Object.entries(node).map(([key, value]) => [key, resolve(value)] as const);
  const record = Object.fromEntries(entries) as Record<string, unknown>;
  return record["_tag"] === "TableReference" && record["schema"] === undefined
    ? { ...record, schema: defaultNamespace }
    : record;
};

/** The query with every FROM table reference qualified, subqueries included. */
export const resolveQuery = (query: Query): Query => resolve(query) as Query;

/** The model of a `CREATE VIEW` statement with its resolved identity. */
export const viewModel = (statement: CreateView, identity: TableIdentity): DatabaseView => ({
  ...(statement.columns === undefined ? {} : { columns: statement.columns }),
  identity,
  name: identity.name,
  query: resolveQuery(statement.query) as unknown as SchemaValue,
});

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const isRecord = (item: unknown): item is Readonly<Record<string, unknown>> =>
  typeof item === "object" && item !== null && !Array.isArray(item);

const viewKeys = new Set(["columns", "identity", "name", "query"]);

/**
 * The `CREATE VIEW` statement of a view, with a qualified name. Unsupported values fail with
 * `EncodeError`; the caller checks that the written statements map back to the model, which
 * refuses unqualified FROM references and any query the codec normalizes.
 */
export const viewSyntax = (
  view: DatabaseView,
  declared: ReadonlySet<string>,
): Effect.Effect<CreateView, EncodeError> =>
  Effect.gen(function* () {
    const identity = isRecord(view) && isRecord(view.identity) ? view.identity : undefined;
    if (
      identity === undefined ||
      Object.keys(view).some((key) => !viewKeys.has(key)) ||
      identity.catalog !== undefined ||
      typeof identity.schema !== "string" ||
      identity.name !== view.name ||
      typeof view.name !== "string"
    ) {
      return yield* refuse(
        "Database model contains a view identity unsupported by PostgreSQL: no catalog, a schema and a name equal to the view name",
      );
    }
    const label = `View ${identity.schema}.${view.name}`;
    if (!declared.has(identity.schema)) {
      return yield* refuse(`${label} is in an undeclared namespace ${identity.schema}`);
    }
    if (
      view.columns !== undefined &&
      (!Array.isArray(view.columns) ||
        view.columns.length === 0 ||
        view.columns.some((column) => typeof column !== "string"))
    ) {
      return yield* refuse(`${label} has a column list unsupported by PostgreSQL`);
    }
    if (!isRecord(view.query) || view.query["_tag"] !== "Query") {
      return yield* refuse(`${label} has a query unsupported by PostgreSQL`);
    }
    return {
      _tag: "CreateView" as const,
      ...(view.columns === undefined ? {} : { columns: view.columns }),
      name: view.name,
      query: view.query as unknown as Query,
      schema: identity.schema,
    };
  });
