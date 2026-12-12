// Checking a definition at runtime: normalize the sugar, then check it against the schema. The
// types check literal definitions as they are written; this is what checks the others.
import type { GraphIssue, Mutation, Query } from "./ast.ts";
import { Checker } from "./check.ts";
import type { ParamType } from "./check.ts";
import { normalizeMutation, normalizeQuery } from "./normalize.ts";
import type { GraphSchema } from "./schema.ts";

export interface CheckedQuery {
  readonly issues: readonly GraphIssue[];
  readonly kind: "query";
  readonly params: ReadonlyMap<string, ParamType>;
  readonly query: Query;
  readonly schema: GraphSchema;
}

export interface CheckedMutation {
  readonly issues: readonly GraphIssue[];
  readonly kind: "mutation";
  readonly mutation: Mutation | undefined;
  readonly params: ReadonlyMap<string, ParamType>;
  readonly schema: GraphSchema;
}

export type Checked = CheckedMutation | CheckedQuery;

export const checkQuery = (schema: GraphSchema, definition: unknown): CheckedQuery => {
  const { issues, query } = normalizeQuery(definition);
  const checker = new Checker(schema);
  if (issues.length === 0) {
    checker.checkQuery(query);
  }
  return {
    issues: [...issues, ...checker.issues],
    kind: "query",
    params: checker.params,
    query,
    schema,
  };
};

export const checkMutation = (schema: GraphSchema, definition: unknown): CheckedMutation => {
  const { issues, mutation } = normalizeMutation(definition);
  const checker = new Checker(schema);
  if (issues.length === 0 && mutation !== undefined) {
    checker.checkMutation(mutation);
  }
  return {
    issues: [...issues, ...checker.issues],
    kind: "mutation",
    mutation,
    params: checker.params,
    schema,
  };
};
