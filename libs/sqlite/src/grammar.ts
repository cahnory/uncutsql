import { lazy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { expressionRule } from "./codecs/expression/expression-rule.ts";
import type { ExpressionMembers } from "./codecs/expression/members.ts";
import { sqliteExpressionMembers, subqueryRules } from "./codecs/expression/sqlite-members.ts";
import type { SqliteExpressionMembers, SubqueryRules } from "./codecs/expression/sqlite-members.ts";
import type { Expression, ExpressionNode } from "./codecs/expression/types.ts";
import { queryFamily, queryRules } from "./codecs/query/query.ts";
import type { QueryRules } from "./codecs/query/query.ts";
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

/** The rule factories that a grammar calls on its recursive chain. */
export interface SqliteGrammarRules extends QueryRules, SubqueryRules {
  readonly expressionRule: typeof expressionRule;
}

const sqliteGrammarRules: SqliteGrammarRules = Object.freeze({
  ...queryRules,
  ...subqueryRules,
  expressionRule,
});

export interface SqliteGrammarOverrides<Self extends ExpressionNode = Expression> {
  /**
   * Wraps the rule factories, to observe when they run. A wrapper must return
   * what the factory returns: this hook does not change the grammar.
   */
  readonly instrumentRules?: (rules: SqliteGrammarRules) => SqliteGrammarRules;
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
  rules: SqliteGrammarRules,
): SqliteGrammar<Self> => {
  // Expressions contain queries and queries contain expressions. `lazy` ties
  // that knot inside this call, so the memo belongs to this grammar alone. The
  // expression is built on first use; the queries and their FROM clause are
  // built now, and reading or writing builds nothing.
  const expression: Codec<Self> = lazy(() =>
    rules.expressionRule({
      members: (context) => primaryExpressions(sqliteExpressionMembers(context, rules), expression),
      query: queries.result,
    }),
  );
  const { queries } = queryFamily(expression, rules);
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
  const rules = overrides?.instrumentRules?.(sqliteGrammarRules) ?? sqliteGrammarRules;
  return primaryExpressions === undefined
    ? assemble(sqliteExpressions, rules)
    : assemble(primaryExpressions, rules);
}

/** The default grammar. The published SQLite codecs are its fields. */
export const grammar = sqliteGrammar();
