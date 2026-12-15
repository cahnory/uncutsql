// Checking a definition at runtime: normalize the sugar, then check it against the schema. The
// types check literal definitions as they are written; this is what checks the others.
import type { GraphIssue, Mutation, Query } from "./ast.ts";
import { Checker } from "./check.ts";
import type { ParamType } from "./check.ts";
import { normalizeMutation, normalizeQuery } from "./normalize.ts";
import type { GraphSchema, SqlDialect } from "./schema.ts";

export interface CheckedQuery {
  readonly issues: readonly GraphIssue[];
  readonly kind: "query";
  readonly params: ReadonlyMap<string, ParamType>;
  readonly query: Query;
  readonly schema: GraphSchema;
  /** The dialects it may run on. */
  readonly targets: readonly SqlDialect[];
}

export interface CheckedMutation {
  readonly issues: readonly GraphIssue[];
  readonly kind: "mutation";
  readonly mutation: Mutation | undefined;
  readonly params: ReadonlyMap<string, ParamType>;
  readonly schema: GraphSchema;
  /** The dialects it may run on. */
  readonly targets: readonly SqlDialect[];
}

/**
 * The dialects a definition may run on: the schema's, unless more are named. The schema is replayed
 * from its dialect's SQL: a set of targets without it is refused.
 */
const targetsOf = (schema: GraphSchema, targets: readonly SqlDialect[] | undefined) =>
  targets === undefined
    ? { issues: [], targets: [schema.dialect] }
    : {
        issues: targets.includes(schema.dialect)
          ? []
          : [
              {
                location: [],
                message: `✗ the targets must include ${schema.dialect}, the dialect of the schema`,
              },
            ],
        targets,
      };

export type Checked = CheckedMutation | CheckedQuery;

export const checkQuery = (
  schema: GraphSchema,
  definition: unknown,
  targets?: readonly SqlDialect[],
): CheckedQuery => {
  const { issues, query } = normalizeQuery(definition);
  const dialects = targetsOf(schema, targets);
  const checker = new Checker(schema, dialects.targets);
  if (issues.length === 0) {
    checker.checkQuery(query);
  }
  return {
    issues: [...dialects.issues, ...issues, ...checker.issues],
    kind: "query",
    params: checker.params,
    query,
    schema,
    targets: dialects.targets,
  };
};

export const checkMutation = (
  schema: GraphSchema,
  definition: unknown,
  targets?: readonly SqlDialect[],
): CheckedMutation => {
  const { issues, mutation } = normalizeMutation(definition, schema);
  const dialects = targetsOf(schema, targets);
  const checker = new Checker(schema, dialects.targets);
  if (issues.length === 0 && mutation !== undefined) {
    checker.checkMutation(mutation);
  }
  return {
    issues: [...dialects.issues, ...issues, ...checker.issues],
    kind: "mutation",
    mutation,
    params: checker.params,
    schema,
    targets: dialects.targets,
  };
};
