// The typed entry point: `graph(schema)` binds the types to a schema written as a literal (the
// module `renderGraphSchemaModule` generates from the SQL). A definition written as a literal is
// checked by the types, where it is written; every definition is checked again at runtime.
import type { Effect } from "effect";

import { checkMutation, checkQuery } from "./define.ts";
import type { CheckedMutation, CheckedQuery } from "./define.ts";
import { runMutation, runQuery } from "./execute.ts";
import type {
  GraphCheckError,
  GraphDecodeError,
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

/**
 * The shape of the grammar, for the editor: while an object is being written, TypeScript completes
 * it from the constraint (it does not infer from the object under the cursor). Each position offers
 * its own keys: an expression its operators, a node its keys once `from` is written (`from` tells
 * them apart: an expression has none), a field both. Every value fits it, so it never refuses a
 * definition itself: the checks are the mirror's, with their messages.
 */
type SugarScalar = boolean | null | number | string;
/** Any value a definition holds (the index signatures take the keys the grammar does not have). */
type SugarValue = SugarScalar | object | readonly SugarValue[];
type SugarExpr = SugarExprObject | SugarScalar;
/** Where a node is allowed too: an expression has no `from`, which tells the two apart. */
type SugarField = SugarNode | SugarScalar | (SugarExprObject & { readonly from?: undefined });
type SugarOperands = readonly SugarExpr[] | SugarExpr;
type SugarSet = SugarField;
type SugarFields = { readonly [field: string]: SugarField };
type SugarExprs = { readonly [column: string]: SugarExpr };

/** Operators, and `value` / `param`: one of them per object. */
interface SugarExprObject {
  readonly add?: SugarOperands;
  readonly and?: SugarOperands;
  readonly coalesce?: SugarOperands;
  readonly concat?: SugarOperands;
  readonly contains?: SugarOperands;
  readonly count?: SugarSet;
  readonly div?: SugarOperands;
  readonly endsWith?: SugarOperands;
  readonly eq?: SugarOperands;
  readonly exists?: SugarSet;
  readonly gt?: SugarOperands;
  readonly gte?: SugarOperands;
  readonly in?: readonly (SugarExpr | readonly SugarExpr[])[] | SugarExpr;
  readonly isDistinct?: SugarOperands;
  readonly isNotDistinct?: SugarOperands;
  readonly isNull?: SugarOperands;
  readonly lt?: SugarOperands;
  readonly lte?: SugarOperands;
  readonly max?: SugarSet;
  readonly min?: SugarSet;
  readonly mul?: SugarOperands;
  readonly neq?: SugarOperands;
  readonly not?: SugarOperands;
  readonly or?: SugarOperands;
  readonly param?: SugarValue;
  readonly [key: string]: SugarValue | undefined;
  readonly required?: SugarOperands;
  readonly startsWith?: SugarOperands;
  readonly sub?: SugarOperands;
  readonly sum?: SugarSet;
  readonly value?: SugarValue;
}

/** A node: rows from a path, their fields, filter, order and page. */
interface SugarNode {
  readonly from: SugarValue;
  readonly limit?: SugarValue;
  readonly offset?: SugarValue;
  readonly orderBy?: readonly SugarOrder[] | SugarOrder | SugarScalar;
  readonly [key: string]: SugarValue | undefined;
  readonly select?: SugarFields;
  readonly where?: SugarExpr;
}

/** A sort key of an orderBy. */
interface SugarOrder {
  readonly asc?: SugarExpr;
  readonly desc?: SugarExpr;
  readonly [key: string]: SugarValue | undefined;
}

type SugarMutation =
  | {
      readonly create: string;
      readonly onConflict?: { readonly on?: unknown; readonly set?: SugarExprs | SugarScalar };
      readonly select?: SugarFields;
      readonly values: unknown;
    }
  | { readonly delete: string; readonly select?: SugarFields; readonly where?: SugarExpr }
  | {
      readonly select?: SugarFields;
      readonly set: SugarExprs;
      readonly update: string;
      readonly where?: SugarExpr;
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
  readonly query: <const Q extends SugarFields & ValidateQuery<DB, Q>>(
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
): Effect.Effect<
  ResultOf<D>,
  GraphCheckError | GraphDecodeError | GraphExecutionError | GraphParamError
> =>
  (definition.kind === "query"
    ? runQuery(executor, definition.checked, (params ?? {}) as Readonly<Record<string, unknown>>)
    : runMutation(
        executor,
        definition.checked as CheckedMutation,
        (params ?? {}) as Readonly<Record<string, unknown>>,
      )) as Effect.Effect<
    ResultOf<D>,
    GraphCheckError | GraphDecodeError | GraphExecutionError | GraphParamError
  >;
