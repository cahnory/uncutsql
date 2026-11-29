import { document } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { grammar } from "../grammar.ts";
import { trivia } from "../operators/trivia.ts";
import type { Expression } from "./expression/types.ts";

/*
 * The published expression codecs are fields of the default grammar. The rule
 * itself is `expressionRule`; `sqliteGrammar` assembles it with the query.
 * Rules that the grammar assembles must not import this module: it imports the
 * grammar, and the cycle would read `grammar` before it is initialized.
 */
export const expression: Codec<Expression> = grammar.expression;
export const sqlExpression = document(expression, trivia);
export { expressionFamily, expressionRule } from "./expression/expression-rule.ts";
export type {
  ExpressionFamily,
  ExpressionGrammar,
  ExpressionRules,
} from "./expression/expression-rule.ts";
export { primaryMember } from "./expression/members.ts";
export type {
  Constancy,
  ExpressionContext,
  ExpressionDecoder,
  ExpressionForm,
  ExpressionMember,
  ExpressionMembers,
  InfixContinuation,
  InfixExpressionMembers,
  InfixForm,
  InfixMember,
  TaggedExpressionMembers,
} from "./expression/members.ts";
export { sqliteExpressionMembers } from "./expression/sqlite-members.ts";
export type { SqliteExpressionMembers } from "./expression/sqlite-members.ts";
export type {
  BetweenExpression,
  BinaryExpression,
  BindParameter,
  CaseExpression,
  CastExpression,
  CollateExpression,
  ColumnReference,
  ExistsExpression,
  Expression,
  ExpressionAt,
  ExpressionNode,
  FrameBoundary,
  FunctionCall,
  InExpression,
  InQueryExpression,
  InTableExpression,
  InTableTarget,
  NullTestExpression,
  OrderingTerm,
  PatternExpression,
  RaiseExpression,
  RaiseIgnoreExpression,
  RaiseMessageExpression,
  RowValueExpression,
  SqliteExpressionNode,
  SubqueryExpression,
  UnaryExpression,
  WindowDefinition,
  WindowFrame,
  WindowReference,
} from "./expression/types.ts";
export type { BinaryOperator, UnaryOperator } from "./expression/operators.ts";
