import type { BlobLiteral } from "../blob-literal.ts";
import { blobLiteral } from "../blob-literal.ts";
import type { KeywordLiteral } from "../keyword-literal.ts";
import { keywordLiteral } from "../keyword-literal.ts";
import type { NullLiteral } from "../null-literal.ts";
import { nullLiteral } from "../null-literal.ts";
import type { NumericLiteral } from "../numeric-literal.ts";
import { numericLiteral } from "../numeric-literal.ts";
import type { StringLiteral } from "../string-literal.ts";
import { stringLiteral } from "../string-literal.ts";
import { betweenExpression } from "./between-expression.ts";
import { binaryExpression } from "./binary-expression.ts";
import { bindParameter } from "./bind-parameter.ts";
import { caseExpression } from "./case-expression.ts";
import { castExpression } from "./cast-expression.ts";
import { collateExpression } from "./collate-expression.ts";
import { columnReference } from "./column-reference.ts";
import { functionCall } from "./function-call.ts";
import { inExpression, inPrecedence } from "./in-expression.ts";
import { primaryMember } from "./members.ts";
import type { ExpressionContext, ExpressionMember, InfixMember } from "./members.ts";
import { nullTestExpression } from "./null-test-expression.ts";
import { primaryPrecedence, unaryPrecedence } from "./operators.ts";
import type { BinaryOperator } from "./operators.ts";
import { parenthesizedExpression } from "./parenthesized-expression.ts";
import { patternExpression } from "./pattern-expression.ts";
import { raiseExpression } from "./raise-expression.ts";
import { rowValueExpression } from "./row-value-expression.ts";
import { existsExpression, subqueryExpression } from "./subquery-expression.ts";
import type {
  BetweenExpression,
  BinaryExpression,
  BindParameter,
  CaseExpression,
  CastExpression,
  CollateExpression,
  ColumnReference,
  ExistsExpression,
  ExpressionNode,
  FunctionCall,
  InExpression,
  InQueryExpression,
  InTableExpression,
  NullTestExpression,
  PatternExpression,
  RaiseExpression,
  RowValueExpression,
  SubqueryExpression,
  UnaryExpression,
} from "./types.ts";
import { unaryExpression } from "./unary-expression.ts";

/**
 * The SQLite expression forms over an expression type `Self`, one per node kind.
 *
 * Members keep their own node types. Assigning the record to
 * `ExpressionMembers<Self>` is what proves that these nodes belong to `Self`.
 * It is a type alias, not an interface, so that it stays assignable to a record
 * type that also constrains unknown keys.
 */
export type SqliteExpressionMembers<Self> = {
  readonly BetweenExpression: InfixMember<
    Self,
    BetweenExpression<Self>,
    BetweenExpression["operator"]
  >;
  readonly BinaryExpression: InfixMember<Self, BinaryExpression<Self>, BinaryOperator>;
  readonly BindParameter: ExpressionMember<BindParameter>;
  readonly BlobLiteral: ExpressionMember<BlobLiteral>;
  readonly CaseExpression: ExpressionMember<CaseExpression<Self>>;
  readonly CastExpression: ExpressionMember<CastExpression<Self>>;
  readonly CollateExpression: InfixMember<Self, CollateExpression<Self>, true>;
  readonly ColumnReference: ExpressionMember<ColumnReference>;
  readonly ExistsExpression: ExpressionMember<ExistsExpression<Self>>;
  readonly FunctionCall: ExpressionMember<FunctionCall<Self>>;
  /** Its continuation reads all three IN forms. */
  readonly InExpression: InfixMember<
    Self,
    InExpression<Self>,
    InExpression["operator"],
    InExpression<Self> | InQueryExpression<Self> | InTableExpression<Self>
  >;
  readonly InQueryExpression: ExpressionMember<InQueryExpression<Self>, never>;
  readonly InTableExpression: ExpressionMember<InTableExpression<Self>, never>;
  readonly KeywordLiteral: ExpressionMember<KeywordLiteral>;
  readonly NullLiteral: ExpressionMember<NullLiteral>;
  readonly NullTestExpression: InfixMember<
    Self,
    NullTestExpression<Self>,
    NullTestExpression["operator"]
  >;
  readonly NumericLiteral: ExpressionMember<NumericLiteral>;
  readonly PatternExpression: InfixMember<
    Self,
    PatternExpression<Self>,
    PatternExpression["operator"]
  >;
  readonly RaiseExpression: ExpressionMember<RaiseExpression<Self>>;
  /** Its decoder reads every parenthesized form: a group, a row value or a subquery. */
  readonly RowValueExpression: ExpressionMember<
    RowValueExpression<Self>,
    RowValueExpression<Self> | Self | SubqueryExpression<Self>
  >;
  readonly StringLiteral: ExpressionMember<StringLiteral>;
  readonly SubqueryExpression: ExpressionMember<SubqueryExpression<Self>, never>;
  readonly UnaryExpression: ExpressionMember<UnaryExpression<Self>>;
};

/** The factories of the forms that contain a query. */
export interface SubqueryRules {
  readonly existsExpression: typeof existsExpression;
  readonly inExpression: typeof inExpression;
  readonly parenthesizedExpression: typeof parenthesizedExpression;
  readonly subqueryExpression: typeof subqueryExpression;
}

export const subqueryRules: SubqueryRules = Object.freeze({
  existsExpression,
  inExpression,
  parenthesizedExpression,
  subqueryExpression,
});

/**
 * Builds the SQLite expression forms. Every sub-rule codec is built here, once
 * per call, from the expression and query codecs of `context`. `rules` builds
 * the forms that contain a query.
 */
export const sqliteExpressionMembers = <Self extends ExpressionNode>(
  { at, query }: ExpressionContext<Self>,
  rules: SubqueryRules = subqueryRules,
): SqliteExpressionMembers<Self> => {
  const expression = at(0);
  const unary = unaryExpression(at);
  const membership = rules.inExpression(at, query);
  return {
    // Primary forms, in the order they are tried. Object keys are sorted within a
    // group, so each blank line below fixes a position: keep them.
    RowValueExpression: {
      decode: rules.parenthesizedExpression(expression, query).decode,
      encode: rowValueExpression(expression).encode,
      precedence: primaryPrecedence,
    },

    UnaryExpression: {
      decode: unary.decode,
      encode: unary.encode,
      precedence: (value) => unaryPrecedence[value.operator],
    },

    RaiseExpression: primaryMember(raiseExpression(expression)),

    ExistsExpression: primaryMember(rules.existsExpression(query)),
    // A subquery is read by the parenthesized form above.
    SubqueryExpression: {
      decode: undefined,
      encode: rules.subqueryExpression(query).encode,
      precedence: primaryPrecedence,
    },

    CaseExpression: primaryMember(caseExpression(expression)),
    CastExpression: primaryMember(castExpression(expression)),
    FunctionCall: primaryMember(functionCall(expression)),

    BindParameter: primaryMember(bindParameter),
    ColumnReference: primaryMember(columnReference),

    BlobLiteral: primaryMember(blobLiteral),
    NumericLiteral: primaryMember(numericLiteral),
    StringLiteral: primaryMember(stringLiteral),

    NullLiteral: primaryMember(nullLiteral),

    KeywordLiteral: primaryMember(keywordLiteral),

    // Infix forms. The factory fixes the order in which their operators are tried.
    BetweenExpression: betweenExpression(at),
    BinaryExpression: binaryExpression(at),
    CollateExpression: collateExpression(at),
    InExpression: membership,
    InQueryExpression: { decode: undefined, encode: membership.encode, precedence: inPrecedence },
    InTableExpression: { decode: undefined, encode: membership.encode, precedence: inPrecedence },
    NullTestExpression: nullTestExpression(at),
    PatternExpression: patternExpression(at),
  };
};
