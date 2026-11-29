// A test-only dialect derived from SQLite through the public composition API.
// It adds a primary expression `ARRAY[<expr>, …]` whose elements are the derived
// expression, adds a column constraint `COMMENT '<text>'`, and removes the
// `COLLATE` column constraint, and reserves `ARRAY` through the lexicon hook.
import { prefixed, repeat, transform, tuple } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { primaryMember, sqliteGrammar, stringValue } from "@uncutsql/sqlite";
import type {
  BetweenExpression,
  BinaryExpression,
  BindParameter,
  BlobLiteral,
  CaseExpression,
  CastExpression,
  CollateExpression,
  ColumnReference,
  Constancy,
  ExistsExpression,
  ExpressionMember,
  ExpressionNode,
  FunctionCall,
  InExpression,
  InQueryExpression,
  InTableExpression,
  KeywordLiteral,
  LexiconOverride,
  NullLiteral,
  NullTestExpression,
  NumericLiteral,
  PatternExpression,
  PrimaryExpressionsOverride,
  RaiseIgnoreExpression,
  RaiseMessageExpression,
  RowValueExpression,
  StringLiteral,
  SubqueryExpression,
  UnaryExpression,
} from "@uncutsql/sqlite";
import { keyword, punctuation } from "@uncutsql/sqlite/tokens";

/** `ARRAY[<expr>, …]`: a list of expressions of the dialect. */
export interface ArrayExpression<Self> {
  readonly _tag: "ArrayExpression";
  readonly elements: readonly Self[];
}

/** The mini-dialect's expression: the SQLite node kinds over itself, plus ARRAY. */
export type MiniExpression =
  | RaiseIgnoreExpression
  | RaiseMessageExpression<MiniExpression>
  | RowValueExpression<MiniExpression>
  | BindParameter
  | PatternExpression<MiniExpression>
  | CaseExpression<MiniExpression>
  | CastExpression<MiniExpression>
  | CollateExpression<MiniExpression>
  | InExpression<MiniExpression>
  | InTableExpression<MiniExpression>
  | InQueryExpression<MiniExpression>
  | SubqueryExpression<MiniExpression>
  | ExistsExpression<MiniExpression>
  | BetweenExpression<MiniExpression>
  | FunctionCall<MiniExpression>
  | BlobLiteral
  | KeywordLiteral
  | NullLiteral
  | NumericLiteral
  | StringLiteral
  | ColumnReference
  | UnaryExpression<MiniExpression>
  | BinaryExpression<MiniExpression>
  | NullTestExpression<MiniExpression>
  | ArrayExpression<MiniExpression>;

/** Reads and writes `ARRAY[...]` over an element expression. */
export const arrayExpression = <Self>(element: Codec<Self>): Codec<ArrayExpression<Self>> =>
  transform(
    tuple([
      keyword("ARRAY"),
      punctuation("["),
      repeat(element, { min: 1, separator: punctuation(",", ", ") }),
      punctuation("]"),
    ]),
    {
      decode: ([, , elements]): ArrayExpression<Self> => ({ _tag: "ArrayExpression", elements }),
      encode: (value: ArrayExpression<Self>): readonly [void, void, readonly Self[], void] => [
        undefined,
        undefined,
        value.elements,
        undefined,
      ],
    },
  );

/**
 * The ARRAY member: a primary form, and a constant when every element is one,
 * so DEFAULT writes it in parentheses.
 */
export const arrayMember = <Self extends ExpressionNode>(
  element: Codec<Self>,
  constancy: (value: Self) => Constancy,
): ExpressionMember<ArrayExpression<Self>> =>
  primaryMember(arrayExpression(element), (value) =>
    value.elements.every((item) => constancy(item) !== false) ? "grouped" : false,
  );

/** `COMMENT '<text>'`. */
export interface CommentConstraint {
  readonly _tag: "Comment";
  readonly text: string;
}

export const commentConstraint: Codec<CommentConstraint> = transform(
  prefixed(keyword("COMMENT"), stringValue, " "),
  {
    decode: (text): CommentConstraint => ({ _tag: "Comment", text }),
    encode: (value: CommentConstraint) => value.text,
  },
);

/**
 * The SQLite expression forms plus ARRAY. Its annotation is the recursion knot:
 * `MiniExpression` is the only explicit type argument of the dialect, and the
 * grammar infers everything else, including the column constraint type.
 *
 * ARRAY is tried before the base forms: the column reference form would
 * otherwise read `ARRAY` as a column name.
 */
export const miniExpressions: PrimaryExpressionsOverride<MiniExpression> = (
  base,
  self,
  context,
) => ({ ArrayExpression: arrayMember(self, context.constancy), ...base });

/**
 * Reserves ARRAY: a bare `array` names nothing in the mini-dialect, so every
 * name position rejects it, and a quoted `"array"` still reads.
 */
export const miniLexicon: LexiconOverride = (base) => ({
  ...base,
  reservedWords: new Set([...base.reservedWords, "ARRAY"]),
});

/**
 * Builds the mini-dialect: ARRAY and COMMENT added, the COLLATE column
 * constraint removed, ARRAY reserved.
 */
export const makeMini = () =>
  sqliteGrammar({
    columnConstraints: ({ Collate: _removed, ...base }) => ({
      ...base,
      Comment: commentConstraint,
    }),
    lexicon: miniLexicon,
    primaryExpressions: miniExpressions,
  });

export const mini = makeMini();
