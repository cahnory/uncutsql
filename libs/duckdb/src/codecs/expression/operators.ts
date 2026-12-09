import { Effect } from "effect";

import {
  alternatives,
  attempt,
  built,
  encodeError,
  expect,
  infix,
  make,
  read,
  transform,
} from "@uncutsql/codec";
import type { Codec, ExpressionContext, ExpressionMember, InfixMember } from "@uncutsql/codec";

import { operator, operatorOf } from "../lexical.ts";
import { binaryPrecedence, logicalPrecedence, precedence } from "./precedence.ts";
import type { BinaryOperator, LogicalOperator } from "./precedence.ts";
import {
  decodeExpressions,
  encodeList,
  isBoolean,
  negatable,
  not,
  unsupportedMessages,
  unwritten,
  valued,
} from "./syntax.ts";
import type { ExpressionLexical, ExpressionTokens, Negated } from "./syntax.ts";
import type {
  BetweenExpression,
  BinaryExpression,
  CastExpression,
  Expression,
  InExpression,
  IsDistinctExpression,
  IsNullExpression,
  LikeExpression,
  LogicalExpression,
  NotExpression,
  SubscriptExpression,
  UnaryExpression,
} from "./types.ts";

/** The operator members: casts, subscripts, prefix and infix operators, and predicates. */
export interface DuckdbOperatorMembers {
  readonly BetweenExpression: InfixMember<BetweenExpression, Expression>;
  readonly BinaryExpression: InfixMember<BinaryExpression, Expression>;
  readonly CastExpression: InfixMember<CastExpression, Expression>;
  readonly InExpression: InfixMember<InExpression, Expression>;
  readonly IsDistinctExpression: InfixMember<IsDistinctExpression, Expression>;
  readonly IsNullExpression: InfixMember<IsNullExpression, Expression>;
  readonly LikeExpression: InfixMember<LikeExpression, Expression>;
  readonly LogicalExpression: InfixMember<LogicalExpression, Expression>;
  readonly NotExpression: ExpressionMember<NotExpression, Expression>;
  readonly SubscriptExpression: InfixMember<SubscriptExpression, Expression>;
  readonly UnaryExpression: ExpressionMember<UnaryExpression, Expression>;
}

/** The shape of a left-associative operator at `level`. */
const leftAssociative = (level: number) => ({ left: level, level, result: level });

/** A sign before an operand that starts with one: `- -1` must not become the comment `--1`. */
const signed = (sign: string, operand: string) =>
  /^[+-]/.test(operand) ? `${sign} ${operand}` : `${sign}${operand}`;

/**
 * Builds the operator members over a context, the grammar's lexical codecs and the expression's
 * tokens. Every operand codec is requested here, while the record is built.
 */
export const duckdbOperatorMembers = (
  context: ExpressionContext<Expression>,
  lexical: ExpressionLexical,
  tokens: ExpressionTokens,
): DuckdbOperatorMembers => {
  const { at, expression } = context;
  const { typeName } = lexical;
  const positions = lexical.tokens;
  const { rejectAt } = positions;
  const { closeBracket, closeParen, colon, comma, openBracket, openParen, words } = tokens;
  const operands = new Map<number, Codec<Expression>>();
  for (const level of [
    precedence.subscript,
    precedence.cast,
    precedence.unary,
    precedence.multiplicative,
    precedence.additive,
    precedence.concatenation,
    precedence.inChain,
    precedence.between,
    precedence.isNullChain,
    precedence.comparison,
    precedence.is,
    precedence.not,
    precedence.and,
    precedence.or,
  ]) {
    operands.set(level, at(level));
  }
  const operandAt = (level: number): Codec<Expression> => {
    const codec = operands.get(level);
    if (codec === undefined) {
      // oxlint-disable-next-line workspace/no-throw -- grammar construction: levels come from the fixed precedence table, a miss is a bug in our grammar
      throw new TypeError(`No operand codec at level ${level}`);
    }
    return codec;
  };
  /** The right operand of a left-associative operator: one level tighter. */
  const rightOperand = (level: number): Codec<Expression> => operandAt(level - 1);
  // The operands of BETWEEN bounds and LIKE patterns: `||` and tighter (P11).
  const atConcatenation = operandAt(precedence.concatenation);
  // The left operand of IN, LIKE and BETWEEN: an IN chain or tighter.
  const atInChain = operandAt(precedence.inChain);

  const CastExpression: InfixMember<CastExpression, Expression> = {
    continuation: infix<Expression, void>(positions, {
      operator: operator("::"),
      read: (start, left, found) =>
        Effect.map(expect(typeName, found.next), (type) =>
          built(
            "CastExpression",
            { _tag: "CastExpression", expression: left.value, syntax: "::", type: type.value },
            start,
            type.next,
            [...left.nodes, ...type.nodes],
          ),
        ),
      shape: () => leftAssociative(precedence.cast),
    }),
    decode: (cursor) =>
      Effect.gen(function* () {
        const cast = yield* words.cast.decode(cursor);
        const open = yield* expect(openParen, cast.next);
        const operand = yield* expect(expression, open.next);
        const as = yield* expect(words.as, operand.next);
        const type = yield* expect(typeName, as.next);
        const close = yield* expect(closeParen, type.next);
        return built(
          "CastExpression",
          { _tag: "CastExpression", expression: operand.value, syntax: "CAST", type: type.value },
          cursor,
          close.next,
          [...operand.nodes, ...type.nodes],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const type = yield* typeName.encode(value.type);
        switch (value.syntax) {
          case "CAST":
            return `CAST(${yield* expression.encode(value.expression)} AS ${type})`;
          case "::":
            return `${yield* operandAt(precedence.cast).encode(value.expression)}::${type}`;
          default:
            return yield* encodeError(`Unknown cast syntax: ${String(value.syntax)}`);
        }
      }),
    precedence: (value) => (value.syntax === "::" ? precedence.cast : precedence.primary),
  };

  const SubscriptExpression: InfixMember<SubscriptExpression, Expression> = {
    continuation: infix<Expression, void>(positions, {
      operator: openBracket,
      read: (start, left, found) =>
        Effect.gen(function* () {
          if ((yield* attempt(colon, found.next)) !== undefined) {
            return yield* rejectAt(found.next, unsupportedMessages.slice);
          }
          const index = yield* expect(expression, found.next);
          if ((yield* attempt(colon, index.next)) !== undefined) {
            return yield* rejectAt(index.next, unsupportedMessages.slice);
          }
          const close = yield* expect(closeBracket, index.next);
          return built(
            "SubscriptExpression",
            { _tag: "SubscriptExpression", expression: left.value, index: index.value },
            start,
            close.next,
            [...left.nodes, ...index.nodes],
          );
        }),
      shape: () => leftAssociative(precedence.subscript),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operand = yield* operandAt(precedence.subscript).encode(value.expression);
        return `${operand}[${yield* expression.encode(value.index)}]`;
      }),
    precedence: precedence.subscript,
  };

  const atUnary = operandAt(precedence.unary);
  const sign = alternatives(
    valued<"+" | "-">(operator("-"), "-"),
    valued<"+" | "-">(operator("+"), "+"),
  );
  const UnaryExpression: ExpressionMember<UnaryExpression, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const found = yield* sign.decode(cursor);
        const operand = yield* expect(atUnary, found.next);
        return built(
          "UnaryExpression",
          { _tag: "UnaryExpression", operand: operand.value, operator: found.value },
          cursor,
          operand.next,
          operand.nodes,
        );
      }),
    encode: (value) =>
      value.operator !== "+" && value.operator !== "-"
        ? encodeError(`Unknown unary operator: ${String(value.operator)}`)
        : Effect.map(atUnary.encode(value.operand), (operand) => signed(value.operator, operand)),
    precedence: precedence.unary,
  };

  const atNot = operandAt(precedence.not);
  const NotExpression: ExpressionMember<NotExpression, Expression> = {
    // DuckDB reads `a = NOT b` and `a IN (NOT b)`, never `a || NOT b` or `a LIKE NOT b` (P11).
    admitted: precedence.between,
    decode: (cursor) =>
      Effect.gen(function* () {
        const notWord = yield* words.not.decode(cursor);
        const operand = yield* expect(atNot, notWord.next);
        return built(
          "NotExpression",
          { _tag: "NotExpression", operand: operand.value },
          cursor,
          operand.next,
          operand.nodes,
        );
      }),
    encode: (value) => Effect.map(atNot.encode(value.operand), (sql) => `NOT ${sql}`),
    precedence: precedence.not,
  };

  const canonical: Readonly<Record<string, BinaryOperator>> = { "!=": "<>", "==": "=" };
  const binaryOperator = transform(
    operatorOf(["<=", ">=", "<>", "!=", "==", "||", "//", "<", ">", "=", "+", "-", "*", "/", "%"]),
    {
      decode: (text): BinaryOperator => canonical[text] ?? (text as BinaryOperator),
      encode: (value) => value,
    },
  );
  /** Comparisons never chain (DuckDB refuses `a = b = c`): both operands are tighter. */
  const binaryShape = (value: BinaryOperator) => {
    const level = binaryPrecedence[value];
    return level === precedence.comparison
      ? { left: level - 1, level, result: level }
      : leftAssociative(level);
  };
  const BinaryExpression: InfixMember<BinaryExpression, Expression> = {
    continuation: infix<Expression, BinaryOperator>(positions, {
      operator: binaryOperator,
      read: (start, left, found) =>
        Effect.map(expect(rightOperand(binaryPrecedence[found.value]), found.next), (right) =>
          built(
            "BinaryExpression",
            {
              _tag: "BinaryExpression",
              left: left.value,
              operator: found.value,
              right: right.value,
            },
            start,
            right.next,
            [...left.nodes, ...right.nodes],
          ),
        ),
      shape: binaryShape,
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (!Object.hasOwn(binaryPrecedence, value.operator)) {
          return yield* encodeError(`Unsupported binary operator: ${String(value.operator)}`);
        }
        const shape = binaryShape(value.operator);
        const left = yield* operandAt(shape.left).encode(value.left);
        const right = yield* rightOperand(shape.level).encode(value.right);
        return `${left} ${value.operator} ${right}`;
      }),
    precedence: (value) => binaryPrecedence[value.operator],
  };

  const logicalOperator = alternatives(
    valued<LogicalOperator>(words.and, "AND"),
    valued<LogicalOperator>(words.or, "OR"),
  );
  const LogicalExpression: InfixMember<LogicalExpression, Expression> = {
    continuation: infix<Expression, LogicalOperator>(positions, {
      operator: logicalOperator,
      read: (start, left, found) =>
        Effect.map(expect(rightOperand(logicalPrecedence[found.value]), found.next), (right) =>
          built(
            "LogicalExpression",
            {
              _tag: "LogicalExpression",
              left: left.value,
              operator: found.value,
              right: right.value,
            },
            start,
            right.next,
            [...left.nodes, ...right.nodes],
          ),
        ),
      shape: (value) => leftAssociative(logicalPrecedence[value]),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (!Object.hasOwn(logicalPrecedence, value.operator)) {
          return yield* encodeError(`Unsupported logical operator: ${String(value.operator)}`);
        }
        const level = logicalPrecedence[value.operator];
        const left = yield* operandAt(level).encode(value.left);
        const right = yield* rightOperand(level).encode(value.right);
        return `${left} ${value.operator} ${right}`;
      }),
    precedence: (value) => logicalPrecedence[value.operator],
  };

  // `IS [NOT] NULL`: a partial match (`IS DISTINCT`) fails uncommitted for the next member.
  const isNull = make<boolean>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const is = yield* words.is.decode(cursor);
        const notWord = yield* attempt(words.not, is.next);
        const found = yield* words.null.decode(notWord?.next ?? is.next);
        return read(notWord !== undefined, found.next);
      }),
    encode: unwritten,
  });
  const atIs = operandAt(precedence.is);
  const IsNullExpression: InfixMember<IsNullExpression, Expression> = {
    continuation: infix<Expression, boolean>(positions, {
      operator: isNull,
      read: (start, left, found) =>
        Effect.succeed(
          built(
            "IsNullExpression",
            { _tag: "IsNullExpression", expression: left.value, negated: found.value },
            start,
            found.next,
            left.nodes,
          ),
        ),
      shape: () => ({ left: precedence.is, level: precedence.is, result: precedence.isNullChain }),
    }),
    decode: undefined,
    encode: (value) =>
      isBoolean(value.negated)
        ? Effect.map(
            atIs.encode(value.expression),
            (operand) => `${operand} IS ${not(value.negated)}NULL`,
          )
        : encodeError("IS NULL needs a boolean negated"),
    precedence: precedence.isNullChain,
  };

  const isDistinct = make<boolean>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const is = yield* words.is.decode(cursor);
        const notWord = yield* attempt(words.not, is.next);
        const distinct = yield* words.distinct.decode(notWord?.next ?? is.next);
        const from = yield* expect(words.from, distinct.next);
        return read(notWord !== undefined, from.next);
      }),
    encode: unwritten,
  });
  const atIsNullChain = operandAt(precedence.isNullChain);
  const atComparison = operandAt(precedence.comparison);
  const IsDistinctExpression: InfixMember<IsDistinctExpression, Expression> = {
    continuation: infix<Expression, boolean>(positions, {
      operator: isDistinct,
      read: (start, left, found) =>
        Effect.map(expect(atComparison, found.next), (right) =>
          built(
            "IsDistinctExpression",
            {
              _tag: "IsDistinctExpression",
              left: left.value,
              negated: found.value,
              right: right.value,
            },
            start,
            right.next,
            [...left.nodes, ...right.nodes],
          ),
        ),
      // DuckDB refuses `a IS DISTINCT FROM b IS DISTINCT FROM c` as a chained comparison.
      shape: () => ({ left: precedence.isNullChain, level: precedence.is, result: precedence.is }),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (!isBoolean(value.negated)) {
          return yield* encodeError("IS DISTINCT FROM needs a boolean negated");
        }
        const left = yield* atIsNullChain.encode(value.left);
        const right = yield* atComparison.encode(value.right);
        return `${left} IS ${not(value.negated)}DISTINCT FROM ${right}`;
      }),
    precedence: precedence.is,
  };

  const InExpression: InfixMember<InExpression, Expression> = {
    continuation: infix<Expression, Negated<"IN">>(positions, {
      operator: negatable(words.not, [[words.in, "IN"]]),
      read: (start, left, found) =>
        Effect.gen(function* () {
          const open = yield* expect(openParen, found.next);
          const list = yield* decodeExpressions(comma, expression, open.next);
          const close = yield* expect(closeParen, list.next);
          return built(
            "InExpression",
            {
              _tag: "InExpression",
              expression: left.value,
              list: list.value,
              negated: found.value.negated,
            },
            start,
            close.next,
            [...left.nodes, ...list.nodes],
          );
        }),
      shape: () => ({
        left: precedence.inChain,
        level: precedence.between,
        result: precedence.inChain,
      }),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (!isBoolean(value.negated)) {
          return yield* encodeError("IN needs a boolean negated");
        }
        const operand = yield* atInChain.encode(value.expression);
        const list = yield* encodeList(value.list, 1, expression.encode);
        return `${operand} ${not(value.negated)}IN (${list})`;
      }),
    precedence: precedence.inChain,
  };

  /** LIKE and BETWEEN take an IN chain or tighter on their left, and never chain. */
  const predicateShape = () => ({
    left: precedence.inChain,
    level: precedence.between,
    result: precedence.between,
  });

  const LikeExpression: InfixMember<LikeExpression, Expression> = {
    continuation: infix<Expression, Negated<"ILIKE" | "LIKE">>(positions, {
      operator: negatable(words.not, [
        [words.like, "LIKE"],
        [words.ilike, "ILIKE"],
      ]),
      read: (start, left, found) =>
        Effect.gen(function* () {
          const pattern = yield* expect(atConcatenation, found.next);
          const escapeWord = yield* attempt(words.escape, pattern.next);
          const escape = escapeWord && (yield* expect(atConcatenation, escapeWord.next));
          const end = escape ?? pattern;
          return built(
            "LikeExpression",
            {
              _tag: "LikeExpression",
              ...(escape === undefined ? {} : { escape: escape.value }),
              expression: left.value,
              negated: found.value.negated,
              operator: found.value.value,
              pattern: pattern.value,
            },
            start,
            end.next,
            [...left.nodes, ...pattern.nodes, ...(escape?.nodes ?? [])],
          );
        }),
      shape: predicateShape,
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (
          !isBoolean(value.negated) ||
          (value.operator !== "LIKE" && value.operator !== "ILIKE")
        ) {
          return yield* encodeError("LIKE needs an operator and a boolean negated");
        }
        const operand = yield* atInChain.encode(value.expression);
        const pattern = yield* atConcatenation.encode(value.pattern);
        const escape =
          value.escape === undefined
            ? ""
            : ` ESCAPE ${yield* atConcatenation.encode(value.escape)}`;
        return `${operand} ${not(value.negated)}${value.operator} ${pattern}${escape}`;
      }),
    precedence: precedence.between,
  };

  const BetweenExpression: InfixMember<BetweenExpression, Expression> = {
    continuation: infix<Expression, Negated<"BETWEEN">>(positions, {
      operator: negatable(words.not, [[words.between, "BETWEEN"]]),
      read: (start, left, found) =>
        Effect.gen(function* () {
          const low = yield* expect(atConcatenation, found.next);
          const and = yield* expect(words.and, low.next);
          const high = yield* expect(atConcatenation, and.next);
          return built(
            "BetweenExpression",
            {
              _tag: "BetweenExpression",
              expression: left.value,
              high: high.value,
              low: low.value,
              negated: found.value.negated,
            },
            start,
            high.next,
            [...left.nodes, ...low.nodes, ...high.nodes],
          );
        }),
      shape: predicateShape,
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (!isBoolean(value.negated)) {
          return yield* encodeError("BETWEEN needs a boolean negated");
        }
        const operand = yield* atInChain.encode(value.expression);
        const low = yield* atConcatenation.encode(value.low);
        const high = yield* atConcatenation.encode(value.high);
        return `${operand} ${not(value.negated)}BETWEEN ${low} AND ${high}`;
      }),
    precedence: precedence.between,
  };

  return {
    BetweenExpression,
    BinaryExpression,
    CastExpression,
    InExpression,
    IsDistinctExpression,
    IsNullExpression,
    LikeExpression,
    LogicalExpression,
    NotExpression,
    SubscriptExpression,
    UnaryExpression,
  };
};
