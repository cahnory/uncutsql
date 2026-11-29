import { lazy } from "@uncutsql/codec";
import type { Codec, Errors, Requirements } from "@uncutsql/codec";

import {
  columnConstraintRule,
  sqliteColumnConstraintMembers,
} from "./codecs/column-constraint/column-constraint-rule.ts";
import type {
  ColumnConstraintCodec,
  ColumnConstraintMembers,
  ColumnConstraintOf,
  SqliteColumnConstraintMembers,
  TaggedColumnConstraintMembers,
} from "./codecs/column-constraint/column-constraint-rule.ts";
import { columnDefinitionRule } from "./codecs/column-definition/column-definition-rule.ts";
import type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
import { expressionFamily } from "./codecs/expression/expression-rule.ts";
import type { ExpressionGrammar } from "./codecs/expression/expression-rule.ts";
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
 * every member must read and write nodes of `Self`, and classify them as
 * constants or not.
 */
export type PrimaryExpressionsOverride<Self extends ExpressionNode = Expression> = (
  base: SqliteExpressionMembers<Self>,
  self: Codec<Self>,
) => ExpressionMembers<Self>;

/**
 * Replaces the column constraint forms of a grammar.
 *
 * `base` holds the SQLite forms, built over the grammar's expression. Spread it
 * to keep them, and leave a key out to remove a form: `({ Collate, ...base }) =>
 * base`. Forms are tried in the record's order. Each key must be the `_tag` of
 * the constraint its member reads, and the grammar's constraint type is the
 * union of the members' values.
 */
export type ColumnConstraintsOverride<
  Self extends ExpressionNode = Expression,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
> = (base: SqliteColumnConstraintMembers<Self>) => TaggedColumnConstraintMembers<Members>;

/** The rule factories that a grammar calls on its recursive chain. */
export interface SqliteGrammarRules extends QueryRules, SubqueryRules {
  readonly expressionFamily: typeof expressionFamily;
}

const sqliteGrammarRules: SqliteGrammarRules = Object.freeze({
  ...queryRules,
  ...subqueryRules,
  expressionFamily,
});

export interface SqliteGrammarOverrides<
  Self extends ExpressionNode = Expression,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
> {
  readonly columnConstraints?: ColumnConstraintsOverride<Self, Members>;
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
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
> extends SqliteGrammarOverrides<Self, Members> {
  /** Required: its result is what relates the SQLite nodes to `Self`. */
  readonly primaryExpressions: PrimaryExpressionsOverride<Self>;
}

/**
 * The codecs of one grammar. Every field is built from the same expression,
 * and the column codecs from the same constraint members.
 */
export interface SqliteGrammar<
  Self extends ExpressionNode = Expression,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
> extends ExpressionGrammar<Self> {
  readonly columnConstraint: ColumnConstraintCodec<Members>;
  /** The column constraint forms, after the `columnConstraints` override. */
  readonly columnConstraints: Members;
  readonly columnDefinition: Codec<
    ColumnDefinition<ColumnConstraintOf<Members>>,
    Errors<Members[keyof Members]>,
    Requirements<Members[keyof Members]>
  >;
  /** The query for each context in which result columns are named. */
  readonly queries: Readonly<Record<ResultColumnContext, Codec<Query<Self>>>>;
}

/** Builds a value on the first call, and returns it on every call. */
const once = <A>(build: () => A): (() => A) => {
  let built: { readonly value: A } | undefined;
  return () => {
    built ??= { value: build() };
    return built.value;
  };
};

const assemble = <Self extends ExpressionNode, Members extends ColumnConstraintMembers>(
  primaryExpressions: PrimaryExpressionsOverride<Self>,
  columnConstraints: ColumnConstraintsOverride<Self, Members>,
  rules: SqliteGrammarRules,
): SqliteGrammar<Self, Members> => {
  // Expressions contain queries and queries contain expressions. The expression
  // family is built on first use, inside this call, so its memo belongs to this
  // grammar alone. The queries, their FROM clause and the column codecs are
  // built now, and reading or writing builds nothing.
  const family = once(() =>
    rules.expressionFamily({
      members: (context) => primaryExpressions(sqliteExpressionMembers(context, rules), expression),
      query: queries.result,
    }),
  );
  const expression: Codec<Self> = lazy(() => family().expression);
  const { queries } = queryFamily(expression, rules);
  const expressions: ExpressionGrammar<Self> = {
    constancy: (value) => family().constancy(value),
    expression,
    isExpression: (node): node is Self => family().isExpression(node),
    query: queries.result,
  };
  const members = columnConstraints(sqliteColumnConstraintMembers(expressions));
  Object.freeze(members);
  const columnConstraint = columnConstraintRule<Members>(members);
  return Object.freeze({
    ...expressions,
    columnConstraint,
    columnConstraints: members,
    columnDefinition: columnDefinitionRule({ constraint: columnConstraint }),
    queries,
  });
};

// SQLite's own forms cover `Expression` exactly, so the default keeps them all.
const sqliteExpressions: PrimaryExpressionsOverride = (base) => base;
const sqliteColumnConstraints = <Self extends ExpressionNode>(
  base: SqliteColumnConstraintMembers<Self>,
): TaggedColumnConstraintMembers<SqliteColumnConstraintMembers<Self>> => base;

/** True for overrides that bring their own expression forms, and so their own `Self`. */
const isDerived = <Self extends ExpressionNode, Members extends ColumnConstraintMembers>(
  overrides:
    | SqliteGrammarOverrides<Expression, Members>
    | DerivedSqliteGrammarOverrides<Self, Members>,
): overrides is DerivedSqliteGrammarOverrides<Self, Members> =>
  overrides.primaryExpressions !== undefined;

/**
 * Assembles a SQLite grammar: the composition root of the dialect.
 *
 * Each call builds an independent, frozen record of codecs. Nothing is
 * registered or mutated, so grammars with different overrides coexist.
 *
 * A grammar with another expression type passes that type as `Self`, the only
 * explicit type argument, and must override `primaryExpressions`. The column
 * constraint type is inferred from the `columnConstraints` override.
 */
export function sqliteGrammar<
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers,
>(overrides?: SqliteGrammarOverrides<Expression, Members>): SqliteGrammar<Expression, Members>;
export function sqliteGrammar<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
>(overrides: DerivedSqliteGrammarOverrides<Self, Members>): SqliteGrammar<Self, Members>;
export function sqliteGrammar<Self extends ExpressionNode, Members extends ColumnConstraintMembers>(
  overrides?:
    | SqliteGrammarOverrides<Expression, Members>
    | DerivedSqliteGrammarOverrides<Self, Members>,
):
  | SqliteGrammar
  | SqliteGrammar<Expression, Members>
  | SqliteGrammar<Self>
  | SqliteGrammar<Self, Members> {
  if (overrides === undefined) {
    return assemble(sqliteExpressions, sqliteColumnConstraints, sqliteGrammarRules);
  }
  const rules = overrides.instrumentRules?.(sqliteGrammarRules) ?? sqliteGrammarRules;
  if (isDerived(overrides)) {
    const { columnConstraints, primaryExpressions } = overrides;
    return columnConstraints === undefined
      ? assemble(primaryExpressions, sqliteColumnConstraints, rules)
      : assemble(primaryExpressions, columnConstraints, rules);
  }
  const { columnConstraints } = overrides;
  return columnConstraints === undefined
    ? assemble(sqliteExpressions, sqliteColumnConstraints, rules)
    : assemble(sqliteExpressions, columnConstraints, rules);
}

/** The default grammar. The published SQLite codecs are its fields. */
export const grammar = sqliteGrammar();
