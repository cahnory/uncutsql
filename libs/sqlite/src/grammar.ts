import { lazy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { expressionRule } from "./codecs/expression/expression-rule.ts";
import type { ExpressionMembers } from "./codecs/expression/members.ts";
import { sqliteExpressionMembers } from "./codecs/expression/sqlite-members.ts";
import type { SqliteExpressionMembers } from "./codecs/expression/sqlite-members.ts";
import type { Expression, ExpressionNode } from "./codecs/expression/types.ts";
import { query } from "./codecs/query/query.ts";
import type { ResultColumnContext } from "./codecs/query/result-column.ts";
import type { Query } from "./codecs/query/types.ts";

/**
 * Replaces the expression forms of a grammar.
 *
 * `base` holds the SQLite forms built for this grammar, one per node kind: the
 * primary forms in the order they are tried, then the infix forms. `self` is the
 * assembled expression, for forms that contain expressions. Spread `base` to
 * keep its forms. Keys placed before the spread are tried first, keys placed
 * after it last.
 *
 * The result is checked against `Self`: every node kind needs a member, and
 * every member must read and write nodes of `Self`.
 */
export type PrimaryExpressionsOverride<Self extends ExpressionNode = Expression> = (
  base: SqliteExpressionMembers<Self>,
  self: Codec<Self>,
) => ExpressionMembers<Self>;

export interface SqliteGrammarOverrides<Self extends ExpressionNode = Expression> {
  readonly primaryExpressions?: PrimaryExpressionsOverride<Self>;
}

/** Overrides of a grammar whose expression type is not the SQLite `Expression`. */
export interface DerivedSqliteGrammarOverrides<
  Self extends ExpressionNode,
> extends SqliteGrammarOverrides<Self> {
  /** Required: its result is what relates the SQLite nodes to `Self`. */
  readonly primaryExpressions: PrimaryExpressionsOverride<Self>;
}

/** The codecs of one grammar. Every field is built from the same expression. */
export interface SqliteGrammar<Self = Expression> {
  readonly expression: Codec<Self>;
  /** The query for each context in which result columns are named. */
  readonly queries: Readonly<Record<ResultColumnContext, Codec<Query<Self>>>>;
}

const assemble = <Self extends ExpressionNode>(
  primaryExpressions: PrimaryExpressionsOverride<Self>,
): SqliteGrammar<Self> => {
  // Expressions contain queries and queries contain expressions. `lazy` ties
  // that knot inside this call, so the memo belongs to this grammar alone.
  const expression: Codec<Self> = lazy(() =>
    expressionRule({
      members: (context) => primaryExpressions(sqliteExpressionMembers(context), expression),
      query: queries.result,
    }),
  );
  const queryIn = (context: ResultColumnContext): Codec<Query<Self>> =>
    lazy(() => query(expression, context));
  const queries = Object.freeze({
    cte: queryIn("cte"),
    "from-subquery": queryIn("from-subquery"),
    result: queryIn("result"),
    schema: queryIn("schema"),
  });
  return Object.freeze({ expression, queries });
};

// SQLite's own forms cover `Expression` exactly, so the default keeps them all.
const sqliteExpressions: PrimaryExpressionsOverride = (base) => base;

/**
 * Assembles a SQLite grammar: the composition root of the dialect.
 *
 * Each call builds an independent, frozen record of codecs. Nothing is
 * registered or mutated, so grammars with different overrides coexist.
 *
 * A grammar with another expression type passes that type as `Self`, the only
 * explicit type argument, and must override `primaryExpressions`.
 */
export function sqliteGrammar(overrides?: SqliteGrammarOverrides): SqliteGrammar;
export function sqliteGrammar<Self extends ExpressionNode>(
  overrides: DerivedSqliteGrammarOverrides<Self>,
): SqliteGrammar<Self>;
export function sqliteGrammar<Self extends ExpressionNode>(
  overrides?: SqliteGrammarOverrides<Self>,
): SqliteGrammar | SqliteGrammar<Self> {
  const primaryExpressions = overrides?.primaryExpressions;
  return primaryExpressions === undefined
    ? assemble(sqliteExpressions)
    : assemble(primaryExpressions);
}

/** The default grammar. The published SQLite codecs are its fields. */
export const grammar = sqliteGrammar();
