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
 * it from the constraint (it does not infer from the object under the cursor). Every value fits it,
 * so it never refuses a definition itself: the checks are the mirror's, with their messages.
 */
type SugarField = SugarObject | boolean | null | number | string;
type SugarList = SugarField | readonly SugarField[];
/** Any value a definition holds: a field, or lists of them (`in` nests one). */
type SugarValue = SugarField | readonly SugarValue[];
/** Node keys, operators, `value` and `param`, `asc` and `desc` (sort keys): all optional. */
interface SugarObject {
  readonly add?: SugarList;
  readonly and?: SugarList;
  readonly asc?: SugarField;
  readonly coalesce?: SugarList;
  readonly concat?: SugarList;
  readonly contains?: SugarList;
  readonly count?: SugarField;
  readonly desc?: SugarField;
  readonly div?: SugarList;
  readonly endsWith?: SugarList;
  readonly eq?: SugarList;
  readonly exists?: SugarField;
  readonly from?: SugarField;
  readonly gt?: SugarList;
  readonly gte?: SugarList;
  readonly in?: SugarList | readonly SugarList[];
  readonly isDistinct?: SugarList;
  readonly isNotDistinct?: SugarList;
  readonly isNull?: SugarList;
  readonly limit?: SugarField;
  readonly lt?: SugarList;
  readonly lte?: SugarList;
  readonly max?: SugarField;
  readonly min?: SugarField;
  readonly mul?: SugarList;
  readonly neq?: SugarList;
  readonly not?: SugarList;
  readonly offset?: SugarField;
  readonly or?: SugarList;
  readonly orderBy?: SugarList;
  readonly param?: SugarField;
  readonly [key: string]: SugarValue | undefined;
  readonly required?: SugarList;
  readonly select?: SugarFields;
  readonly startsWith?: SugarList;
  readonly sub?: SugarList;
  readonly sum?: SugarField;
  readonly value?: SugarField;
  readonly where?: SugarField;
}
type SugarFields = { readonly [field: string]: SugarField };

type SugarMutation =
  | {
      readonly create: string;
      readonly onConflict?: { readonly on?: unknown; readonly set?: SugarFields | SugarField };
      readonly select?: SugarFields;
      readonly values: unknown;
    }
  | { readonly delete: string; readonly select?: SugarFields; readonly where?: SugarField }
  | {
      readonly select?: SugarFields;
      readonly set: SugarFields;
      readonly update: string;
      readonly where?: SugarField;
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
