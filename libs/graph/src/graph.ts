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
 * what it takes: a where what gives a boolean, an operand of add what gives a number, a node its keys
 * once `from` is written (an expression declares no `from`, which tells them apart), a field all.
 * The index signatures take every other key and every declared key takes a single value as well as a
 * list: every value fits, so the constraint never refuses a definition itself (the mirror does, with
 * its messages).
 */
type SugarScalar = boolean | null | number | string;
/** Any value a definition holds. */
type SugarValue = SugarScalar | object | readonly SugarValue[];
type Open = { readonly [key: string]: SugarValue | undefined };
type List<T> = T | readonly T[];

type SugarBoolean = SugarScalar | SugarBooleanObject;
type SugarNumber = SugarScalar | SugarNumberObject;
type SugarString = SugarScalar | SugarStringObject;
type SugarOperand = SugarScalar | SugarOperandObject;
/** The argument of count and exists: a path, or rows. */
type SugarRows = SugarNode | SugarScalar;
/** The argument of sum, min, max: a path. */
type SugarValues = Open | SugarScalar;
/** A field: a node, or any expression. */
type SugarField =
  | SugarNode
  | SugarScalar
  | (SugarBooleanObject & SugarOperandObject & { readonly from?: undefined });
type SugarFields = { readonly [field: string]: SugarField };
type SugarExprs = { readonly [column: string]: SugarBoolean | SugarOperand };

/** What gives a boolean: a where, the operands of and, or, not. */
interface SugarBooleanObject {
  readonly and?: List<SugarBoolean>;
  readonly coalesce?: List<SugarBoolean>;
  readonly contains?: List<SugarString>;
  readonly endsWith?: List<SugarString>;
  readonly eq?: List<SugarOperand>;
  readonly exists?: SugarRows;
  readonly gt?: List<SugarOperand>;
  readonly gte?: List<SugarOperand>;
  readonly in?: List<SugarOperand | readonly SugarOperand[]>;
  readonly isDistinct?: List<SugarOperand>;
  readonly isNotDistinct?: List<SugarOperand>;
  readonly isNull?: List<SugarOperand>;
  readonly lt?: List<SugarOperand>;
  readonly lte?: List<SugarOperand>;
  readonly neq?: List<SugarOperand>;
  readonly not?: List<SugarBoolean>;
  readonly or?: List<SugarBoolean>;
  readonly param?: SugarValue;
  readonly [key: string]: SugarValue | undefined;
  readonly required?: List<SugarBoolean>;
  readonly startsWith?: List<SugarString>;
  readonly value?: SugarValue;
}

/** What gives a number: the operands of add, sub, mul, div. */
interface SugarNumberObject {
  readonly add?: List<SugarNumber>;
  readonly coalesce?: List<SugarNumber>;
  readonly count?: SugarRows;
  readonly div?: List<SugarNumber>;
  readonly max?: SugarValues;
  readonly min?: SugarValues;
  readonly mul?: List<SugarNumber>;
  readonly param?: SugarValue;
  readonly [key: string]: SugarValue | undefined;
  readonly required?: List<SugarNumber>;
  readonly sub?: List<SugarNumber>;
  readonly sum?: SugarValues;
  readonly value?: SugarValue;
}

/** What gives a string: the operands of concat and of the text tests. */
interface SugarStringObject {
  readonly coalesce?: List<SugarString>;
  readonly concat?: List<SugarString>;
  readonly max?: SugarValues;
  readonly min?: SugarValues;
  readonly param?: SugarValue;
  readonly [key: string]: SugarValue | undefined;
  readonly required?: List<SugarString>;
  readonly value?: SugarValue;
}

/** A single value to compare or sort: a number or a string. */
interface SugarOperandObject {
  readonly add?: List<SugarNumber>;
  readonly coalesce?: List<SugarOperand>;
  readonly concat?: List<SugarOperand>;
  readonly count?: SugarRows;
  readonly div?: List<SugarNumber>;
  readonly max?: SugarValues;
  readonly min?: SugarValues;
  readonly mul?: List<SugarNumber>;
  readonly param?: SugarValue;
  readonly [key: string]: SugarValue | undefined;
  readonly required?: List<SugarOperand>;
  readonly sub?: List<SugarNumber>;
  readonly sum?: SugarValues;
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
  readonly where?: SugarBoolean;
}

/** A sort key of an orderBy. */
interface SugarOrder {
  readonly asc?: SugarOperand;
  readonly desc?: SugarOperand;
  readonly [key: string]: SugarValue | undefined;
}

type SugarMutation =
  | {
      readonly create: string;
      readonly onConflict?: { readonly on?: unknown; readonly set?: SugarExprs | SugarScalar };
      readonly select?: SugarFields;
      readonly values: unknown;
    }
  | { readonly delete: string; readonly select?: SugarFields; readonly where?: SugarBoolean }
  | {
      readonly select?: SugarFields;
      readonly set: SugarExprs;
      readonly update: string;
      readonly where?: SugarBoolean;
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
