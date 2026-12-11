import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import type { DatabaseView, SchemaValue, TableIdentity } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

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
 * The node with every `TableReference` replaced by `rewrite(reference, cte)`, at any depth: FROM
 * items of the query, of its compound operands, and of the subqueries in its expressions. Only
 * FROM reads a `TableReference`. `cte` is true for a reference without a schema to a name that a
 * `WITH` in scope declares: a CTE sees the CTEs before it (with `RECURSIVE`, all of them), and the
 * query or data statement that holds the `WITH` sees them all. `scope` are names already in scope.
 */
export const rewriteReferences = (
  node: unknown,
  rewrite: (reference: Record<string, unknown>, cte: boolean) => unknown,
  scope: ReadonlySet<string> = new Set(),
): unknown => {
  if (Array.isArray(node)) {
    return node.map((item) => rewriteReferences(item, rewrite, scope));
  }
  if (typeof node !== "object" || node === null) {
    return node;
  }
  const record = node as Record<string, unknown>;
  if (record["_tag"] === "TableReference") {
    return rewrite(
      // `TABLESAMPLE` takes expressions, which may hold subqueries.
      record["sample"] === undefined
        ? record
        : { ...record, sample: rewriteReferences(record["sample"], rewrite, scope) },
      record["schema"] === undefined && typeof record["table"] === "string"
        ? scope.has(record["table"])
        : false,
    );
  }
  const ctes = record["with"];
  if (!Array.isArray(ctes)) {
    return Object.fromEntries(
      Object.entries(record).map(([key, value]) => [key, rewriteReferences(value, rewrite, scope)]),
    );
  }
  const nameOf = (cte: unknown) => (isRecord(cte) ? cte["name"] : undefined);
  const recursive = record["recursive"] === true;
  let inner: ReadonlySet<string> = recursive
    ? new Set([...scope, ...ctes.map(nameOf).filter((name) => typeof name === "string")])
    : scope;
  const rewritten: unknown[] = [];
  for (const cte of ctes) {
    // Without RECURSIVE, a CTE reads the ones before it, not itself.
    rewritten.push(rewriteReferences(cte, rewrite, inner));
    const name = nameOf(cte);
    inner = typeof name === "string" ? new Set([...inner, name]) : inner;
  }
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key,
      key === "with" ? rewritten : rewriteReferences(value, rewrite, inner),
    ]),
  );
};

/**
 * The query with every FROM table reference qualified, subqueries included. A reference to a CTE
 * stays as written: it names no table.
 */
export const resolveQuery = <Node>(query: Node, ctes?: ReadonlySet<string>): Node =>
  rewriteReferences(
    query,
    (reference, cte) =>
      cte || reference["schema"] !== undefined
        ? reference
        : { ...reference, schema: defaultNamespace },
    ctes,
  ) as Node;

/**
 * The relations a resolved query reads in FROM, at any depth, each once in order of appearance.
 * CTE names are not relations.
 */
export const queryRelations = (
  query: unknown,
): readonly { readonly name: string; readonly schema: string }[] => {
  const found = new Map<string, { readonly name: string; readonly schema: string }>();
  rewriteReferences(query, (reference, cte) => {
    if (!cte) {
      const relation = { name: String(reference["table"]), schema: String(reference["schema"]) };
      found.set(JSON.stringify(relation), relation);
    }
    return reference;
  });
  return [...found.values()];
};

/**
 * The option of a materialized view (ADR 0020 Decision 6). `IF NOT EXISTS` and `WITH [NO] DATA`
 * have no model value.
 */
export const materializedOption = "postgresql:materialized";

/** The model of a `CREATE VIEW` statement with its resolved identity. */
export const viewModel = (statement: CreateView, identity: TableIdentity): DatabaseView => ({
  ...(statement.columns === undefined ? {} : { columns: statement.columns }),
  identity,
  name: identity.name,
  ...(statement.materialized === true ? { options: { [materializedOption]: true } } : {}),
  query: resolveQuery(statement.query) as unknown as SchemaValue,
});

/** Whether a view of a model is materialized. */
export const isMaterialized = (view: DatabaseView): boolean =>
  isRecord(view.options) && view.options[materializedOption] === true;

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const viewKeys = new Set([
  "columnComments",
  "columns",
  "comment",
  "identity",
  "name",
  "options",
  "query",
]);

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
    const options: unknown = view.options;
    let materialized = false;
    if (options !== undefined) {
      if (!isRecord(options)) {
        return yield* refuse(`${label} has malformed options`);
      }
      for (const option of Object.keys(options).sort(compareCodePoints)) {
        if (option !== materializedOption) {
          // Invariant 2: an option PostgreSQL cannot write is refused, never dropped.
          return yield* refuse(`${label} has option ${option}, which PostgreSQL cannot write`);
        }
        if (options[option] !== true) {
          return yield* refuse(
            `${label} has option ${option} set to ${JSON.stringify(options[option])}; a materialized view has true, and a plain view omits it`,
          );
        }
        materialized = true;
      }
    }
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
    const comments: unknown = view.columnComments;
    if (
      comments !== undefined &&
      (!isRecord(comments) || Object.values(comments).some((text) => typeof text !== "string"))
    ) {
      return yield* refuse(`${label} has malformed column comments`);
    }
    if (!isRecord(view.query) || view.query["_tag"] !== "Query") {
      return yield* refuse(`${label} has a query unsupported by PostgreSQL`);
    }
    return {
      _tag: "CreateView" as const,
      ...(view.columns === undefined ? {} : { columns: view.columns }),
      ...(materialized ? { materialized: true as const } : {}),
      name: view.name,
      query: view.query as unknown as Query,
      schema: identity.schema,
    };
  });
