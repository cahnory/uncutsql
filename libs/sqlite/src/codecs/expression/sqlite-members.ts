import { refusalOf } from "@uncutsql/codec";

import { frozen } from "../../lexer/frozen.ts";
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
import type { Constancy, ExpressionContext, ExpressionMember, InfixMember } from "./members.ts";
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

export const subqueryRules: SubqueryRules = frozen({
  existsExpression,
  inExpression,
  parenthesizedExpression,
  subqueryExpression,
});

/**
 * Builds the SQLite expression forms. Every sub-rule codec is built here, once
 * per call, from the expression and query codecs of `context`. Column
 * references, function names, COLLATE, CAST, IN tables and OVER read their
 * names from `context.lexical`. `rules` builds the forms that contain a query.
 */
export const sqliteExpressionMembers = <Self extends ExpressionNode>(
  { at, constancy, lexical, query }: ExpressionContext<Self>,
  rules: SubqueryRules = subqueryRules,
): SqliteExpressionMembers<Self> => {
  const expression = at(0);
  const unary = unaryExpression(at);
  const parenthesized = rules.parenthesizedExpression(expression, query);
  const membership = rules.inExpression(at, query, lexical);
  // A node built from expressions is a constant when its children are, and
  // DEFAULT writes it in parentheses.
  const grouped = (...children: readonly (Self | undefined)[]): Constancy =>
    children.every((child) => child === undefined || constancy(child) !== false)
      ? "grouped"
      : false;
  return {
    // Primary forms, in the order they are tried. Object keys are sorted within a
    // group, so each blank line below fixes a position: keep them.
    RowValueExpression: {
      constant: (value) => grouped(...value.values),
      decode: parenthesized.decode,
      ...refusalOf(parenthesized),
      encode: rowValueExpression(expression).encode,
      precedence: primaryPrecedence,
    },

    UnaryExpression: {
      // DEFAULT writes a signed number as is.
      constant: (value) =>
        constancy(value.operand) === false
          ? false
          : (value.operator === "+" || value.operator === "-") &&
              value.operand._tag === "NumericLiteral"
            ? "bare"
            : "grouped",
      decode: unary.decode,
      encode: unary.encode,
      ...refusalOf(unary),
      precedence: (value) => unaryPrecedence[value.operator],
    },

    RaiseExpression: primaryMember(raiseExpression(expression), false),

    ExistsExpression: primaryMember(rules.existsExpression(query), false),
    // A subquery is read by the parenthesized form above.
    SubqueryExpression: {
      constant: false,
      decode: undefined,
      encode: rules.subqueryExpression(query).encode,
      precedence: primaryPrecedence,
    },

    CaseExpression: primaryMember(caseExpression(expression), (value) =>
      grouped(
        value.base,
        ...value.branches.flatMap((branch) => [branch.condition, branch.result]),
        value.else,
      ),
    ),
    CastExpression: primaryMember(castExpression(expression, lexical), (value) =>
      grouped(value.operand),
    ),
    // A window function reads other rows, so it is not a constant.
    FunctionCall: primaryMember(functionCall(expression, lexical), (value) =>
      value.over === undefined
        ? grouped(
            ...value.arguments,
            ...(value.orderBy ?? []).map((term) => term.expression),
            value.filter,
          )
        : false,
    ),

    BindParameter: primaryMember(bindParameter, false),
    ColumnReference: primaryMember(columnReference(lexical), false),

    BlobLiteral: primaryMember(blobLiteral, "bare"),
    NumericLiteral: primaryMember(numericLiteral, "bare"),
    StringLiteral: primaryMember(stringLiteral, "bare"),

    NullLiteral: primaryMember(nullLiteral, "bare"),

    KeywordLiteral: primaryMember(keywordLiteral, "bare"),

    // Infix forms. The factory fixes the order in which their operators are tried.
    BetweenExpression: {
      ...betweenExpression(at),
      constant: (value) => grouped(value.operand, value.lower, value.upper),
    },
    BinaryExpression: {
      ...binaryExpression(at),
      constant: (value) => grouped(value.left, value.right),
    },
    CollateExpression: {
      ...collateExpression(at, lexical),
      constant: (value) => grouped(value.operand),
    },
    InExpression: {
      ...membership,
      constant: (value) => grouped(value.operand, ...value.values),
    },
    InQueryExpression: {
      constant: false,
      decode: undefined,
      encode: membership.encode,
      precedence: inPrecedence,
    },
    InTableExpression: {
      constant: false,
      decode: undefined,
      encode: membership.encode,
      precedence: inPrecedence,
    },
    NullTestExpression: {
      ...nullTestExpression(at),
      constant: (value) => grouped(value.operand),
    },
    PatternExpression: {
      ...patternExpression(at),
      constant: (value) => grouped(value.left, value.right, value.escape),
    },
  };
};
