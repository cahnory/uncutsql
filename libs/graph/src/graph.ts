// The typed entry point: `graph(schema)` binds the types to a schema written as a literal (the
// module `renderGraphSchemaModule` generates from the SQL). A definition written as a literal is
// checked by the types, where it is written; every definition is checked again at runtime.
import type { Effect } from "effect";

import { checkMutation, checkQuery } from "./define.ts";
import type { CheckedMutation, CheckedQuery } from "./define.ts";
import { runMutation, runQuery } from "./execute.ts";
import type {
  GraphCheckError,
  GraphExecutionError,
  GraphExecutor,
  GraphParamError,
} from "./execute.ts";
import type { GraphSchema } from "./schema.ts";
import type {
  MutationParamConflicts,
  MutationParams,
  QueryParamConflicts,
  QueryParams,
} from "./typing/params.ts";
import type { QueryResult, ValidateQuery } from "./typing/read.ts";
import type { MissingKeys, MutationResult, ValidateMutation } from "./typing/write.ts";

/** A checked query: its result type and its params travel with it. */
export interface GraphQuery<Result, Params> {
  readonly "~types"?: { readonly params: Params; readonly result: Result };
  readonly checked: CheckedQuery;
  readonly kind: "query";
}

/** A checked mutation: its result type and its params travel with it. */
export interface GraphMutation<Result, Params> {
  readonly "~types"?: { readonly params: Params; readonly result: Result };
  readonly checked: CheckedMutation;
  readonly kind: "mutation";
}

export type ResultOf<D> = D extends { readonly "~types"?: { readonly result: infer R } }
  ? R
  : never;
export type ParamsOf<D> = D extends { readonly "~types"?: { readonly params: infer P } }
  ? P
  : never;

interface SugarNode {
  readonly from: string;
  readonly limit?: number;
  readonly select?: object;
  readonly where?: unknown;
}

type SugarMutation =
  | {
      readonly create: string;
      readonly onConflict?: object;
      readonly select?: object;
      readonly values: unknown;
    }
  | { readonly delete: string; readonly select?: object; readonly where?: unknown }
  | {
      readonly select?: object;
      readonly set: object;
      readonly update: string;
      readonly where?: unknown;
    };

export interface Graph<DB extends GraphSchema> {
  /** A mutation built at runtime: checked at runtime only, its result and params are unknown. */
  readonly dynamicMutation: (
    definition: unknown,
  ) => GraphMutation<unknown, Readonly<Record<string, unknown>>>;
  /** A query built at runtime: checked at runtime only, its result and params are unknown. */
  readonly dynamicQuery: (
    definition: unknown,
  ) => GraphQuery<unknown, Readonly<Record<string, unknown>>>;
  readonly mutation: <const M extends SugarMutation & ValidateMutation<DB, M>>(
    mutation: M & MissingKeys<M> & MutationParamConflicts<DB, M>,
  ) => GraphMutation<MutationResult<DB, M>, MutationParams<DB, M>>;
  readonly query: <const Q extends Readonly<Record<string, SugarNode>> & ValidateQuery<DB, Q>>(
    query: Q & QueryParamConflicts<DB, Q>,
  ) => GraphQuery<QueryResult<DB, Q>, QueryParams<DB, Q>>;
  readonly schema: DB;
}

export const graph = <const DB extends GraphSchema>(schema: DB): Graph<DB> => ({
  dynamicMutation: (definition) => ({
    checked: checkMutation(schema, definition),
    kind: "mutation",
  }),
  dynamicQuery: (definition) => ({ checked: checkQuery(schema, definition), kind: "query" }),
  mutation: (mutation) => ({ checked: checkMutation(schema, mutation), kind: "mutation" }),
  query: (query) => ({ checked: checkQuery(schema, query), kind: "query" }),
  schema,
});

// No params: the argument may be left out. A dynamic definition's params are only known at runtime.
type ParamsArgument<P> = keyof P extends never
  ? [params?: P]
  : string extends keyof P
    ? [params?: P]
    : [params: P];

/** Runs a query, or a mutation in one transaction. */
export const run = <D extends GraphMutation<unknown, unknown> | GraphQuery<unknown, unknown>>(
  executor: GraphExecutor,
  definition: D,
  ...[params]: ParamsArgument<ParamsOf<D>>
): Effect.Effect<ResultOf<D>, GraphCheckError | GraphExecutionError | GraphParamError> =>
  (definition.kind === "query"
    ? runQuery(executor, definition.checked, (params ?? {}) as Readonly<Record<string, unknown>>)
    : runMutation(
        executor,
        definition.checked as CheckedMutation,
        (params ?? {}) as Readonly<Record<string, unknown>>,
      )) as Effect.Effect<ResultOf<D>, GraphCheckError | GraphExecutionError | GraphParamError>;
