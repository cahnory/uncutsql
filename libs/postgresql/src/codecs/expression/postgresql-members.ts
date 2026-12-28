import { Effect, Result } from "effect";

import {
  absurd,
  alternatives,
  attempt,
  built,
  encodeError,
  exactToken,
  expect,
  guarded,
  make,
  ParseError,
  parseError,
  read,
  refusalOf,
  transform,
} from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, Read, Refusal, SourceNode } from "@uncutsql/codec";
import { lowercaseAscii, uppercaseAscii } from "@uncutsql/core/utils";

import { scanWord } from "../../lexer/identifier.ts";
import { postgresLexicon } from "../../lexer/lexicon.ts";
import { isOperatorCharacter } from "../../lexer/operators.ts";
import { triviaStep } from "../../lexer/trivia.ts";
import {
  anyOperator,
  bitStringValue,
  decodeQualifiedStar,
  keyword,
  lexeme,
  numberValue,
  operator,
  parameterValue,
  punctuation,
  stringValue,
} from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import { orderTermRule } from "../query/order-limit.ts";
import type { OrderTerm, Query, WindowDefinition } from "../query/types.ts";
import { windowDefinitionRule } from "../query/window.ts";
import {
  castTarget,
  decodeIntervalFields,
  encodeIntervalFields,
  isRegclass,
  isUserTypeName,
} from "../type-name.ts";
import type { TypeName } from "../type-name.ts";
import {
  closed,
  closeParen,
  comma,
  decodeList,
  encodeList,
  firstOf,
  opened,
  openParen,
  startsQuery,
} from "./call-helpers.ts";
import { jsonMembers } from "./json-members.ts";
import type { JsonMembers } from "./json-members.ts";
import { infix, rejectAt, tokenStart } from "./members.ts";
import type {
  ExpressionContext,
  ExpressionForm,
  ExpressionMember,
  ExpressionMembers,
  InfixContinuation,
  InfixMember,
} from "./members.ts";
import {
  binaryBinding,
  binaryPrecedence,
  isPrefixOperator,
  leftOperand,
  logicalPrecedence,
  precedence,
} from "./precedence.ts";
import type { LogicalOperator } from "./precedence.ts";
import {
  conditionalFunctions,
  normalForms,
  sqlValueFunctions,
  subqueryTags,
  timeValueFunctions,
  trimSides,
} from "./types.ts";
import type {
  ArrayExpression,
  ArraySubquery,
  AtLocal,
  AtTimeZone,
  BetweenExpression,
  BinaryExpression,
  BitStringLiteral,
  BooleanLiteral,
  CallArgument,
  CaseBranch,
  CaseExpression,
  CastExpression,
  CollateExpression,
  CollationFor,
  ColumnReference,
  ConditionalExpression,
  DistinctExpression,
  ExistsExpression,
  Expression,
  ExtractCall,
  FieldSelection,
  FunctionCall,
  GroupingCall,
  InExpression,
  InSubquery,
  IsExpression,
  LogicalExpression,
  MergeActionCall,
  NormalForm,
  NormalizeCall,
  NormalizedExpression,
  NotExpression,
  NullLiteral,
  NumericLiteral,
  OverlapsExpression,
  OverlayCall,
  ParameterReference,
  PatternExpression,
  PositionCall,
  QuantifiedComparison,
  QuantifiedSubquery,
  Quantifier,
  RowExpression,
  ScalarSubquery,
  SqlValueFunction,
  StringLiteral,
  Subscript,
  SubscriptExpression,
  SubstringCall,
  TreatExpression,
  TrimCall,
  TypedLiteral,
  UnaryExpression,
  WholeRowReference,
} from "./types.ts";
import { xmlMembers } from "./xml-members.ts";

/** What the members read their names and types with: the grammar's own codecs. */
export interface ExpressionLexical {
  /** COL_NAME_KEYWORD words: `word(` with one of them is special syntax, rejected unless known. */
  readonly columnNameKeywords: ReadonlySet<string>;
  /** Set for the `RETURNING` list of `MERGE`, the one place that reads `merge_action()`. */
  readonly mergeAction?: true;
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

/** The members of PostgreSQL's expression, under the tag of the node each one writes. */
export interface PostgresqlExpressionMembers extends JsonMembers {
  readonly ArrayExpression: ExpressionMember<ArrayExpression, Expression>;
  readonly AtLocal: InfixMember<AtLocal, Expression>;
  readonly AtTimeZone: InfixMember<AtTimeZone, Expression>;
  readonly BetweenExpression: InfixMember<BetweenExpression, Expression>;
  readonly BinaryExpression: InfixMember<BinaryExpression, Expression>;
  readonly BitStringLiteral: ExpressionMember<BitStringLiteral, Expression>;
  readonly BooleanLiteral: ExpressionMember<BooleanLiteral, Expression>;
  readonly CallArgument: ExpressionMember<CallArgument, Expression>;
  readonly CaseExpression: ExpressionMember<CaseExpression, Expression>;
  readonly CastExpression: InfixMember<CastExpression, Expression>;
  readonly CollateExpression: InfixMember<CollateExpression, Expression>;
  readonly CollationFor: ExpressionMember<CollationFor, Expression>;
  readonly ColumnReference: ExpressionMember<ColumnReference, Expression>;
  readonly ConditionalExpression: ExpressionMember<ConditionalExpression, Expression>;
  readonly DistinctExpression: InfixMember<DistinctExpression, Expression>;
  readonly ExtractCall: ExpressionMember<ExtractCall, Expression>;
  readonly FieldSelection: ExpressionMember<FieldSelection, Expression>;
  readonly FunctionCall: ExpressionMember<FunctionCall, Expression>;
  readonly GroupingCall: ExpressionMember<GroupingCall, Expression>;
  readonly InExpression: InfixMember<InExpression, Expression>;
  readonly IsExpression: InfixMember<IsExpression, Expression>;
  readonly LogicalExpression: InfixMember<LogicalExpression, Expression>;
  readonly MergeActionCall: ExpressionMember<MergeActionCall, Expression>;
  readonly NotExpression: ExpressionMember<NotExpression, Expression>;
  readonly NullLiteral: ExpressionMember<NullLiteral, Expression>;
  readonly NumericLiteral: ExpressionMember<NumericLiteral, Expression>;
  readonly OverlapsExpression: InfixMember<OverlapsExpression, Expression>;
  readonly OverlayCall: ExpressionMember<OverlayCall, Expression>;
  readonly ParameterReference: ExpressionMember<ParameterReference, Expression>;
  readonly ParenthesizedExpression: ExpressionForm<Expression>;
  readonly PatternExpression: InfixMember<PatternExpression, Expression>;
  readonly PositionCall: ExpressionMember<PositionCall, Expression>;
  readonly RowExpression: ExpressionMember<RowExpression, Expression>;
  readonly SqlValueFunction: ExpressionMember<SqlValueFunction, Expression>;
  readonly StringLiteral: ExpressionMember<StringLiteral, Expression>;
  readonly SubscriptExpression: ExpressionMember<SubscriptExpression, Expression>;
  readonly SubstringCall: ExpressionMember<SubstringCall, Expression>;
  readonly TreatExpression: ExpressionMember<TreatExpression, Expression>;
  readonly TrimCall: ExpressionMember<TrimCall, Expression>;
  readonly TypedLiteral: ExpressionMember<TypedLiteral, Expression>;
  readonly UnaryExpression: ExpressionMember<UnaryExpression, Expression>;
  readonly WholeRowReference: ExpressionMember<WholeRowReference, Expression>;
}

const openBracket = punctuation("[");
const closeBracket = punctuation("]");
const namedArrow = operator("=>");
const namedColon = lexeme(exactToken(":="));
const dot = punctuation(".");
const doubleColon = punctuation("::");
const star = operator("*");
const words = {
  all: keyword("ALL"),
  and: keyword("AND"),
  any: keyword("ANY"),
  array: keyword("ARRAY"),
  as: keyword("AS"),
  asymmetric: keyword("ASYMMETRIC"),
  at: keyword("AT"),
  between: keyword("BETWEEN"),
  both: keyword("BOTH"),
  by: keyword("BY"),
  case: keyword("CASE"),
  cast: keyword("CAST"),
  collate: keyword("COLLATE"),
  collation: keyword("COLLATION"),
  distinct: keyword("DISTINCT"),
  else: keyword("ELSE"),
  end: keyword("END"),
  escape: keyword("ESCAPE"),
  exists: keyword("EXISTS"),
  extract: keyword("EXTRACT"),
  false: keyword("FALSE"),
  filter: keyword("FILTER"),
  for: keyword("FOR"),
  from: keyword("FROM"),
  group: keyword("GROUP"),
  grouping: keyword("GROUPING"),
  ilike: keyword("ILIKE"),
  in: keyword("IN"),
  is: keyword("IS"),
  isnull: keyword("ISNULL"),
  leading: keyword("LEADING"),
  like: keyword("LIKE"),
  local: keyword("LOCAL"),
  normalize: keyword("NORMALIZE"),
  normalized: keyword("NORMALIZED"),
  not: keyword("NOT"),
  notnull: keyword("NOTNULL"),
  null: keyword("NULL"),
  operator: keyword("OPERATOR"),
  or: keyword("OR"),
  order: keyword("ORDER"),
  over: keyword("OVER"),
  overlaps: keyword("OVERLAPS"),
  overlay: keyword("OVERLAY"),
  placing: keyword("PLACING"),
  position: keyword("POSITION"),
  row: keyword("ROW"),
  similar: keyword("SIMILAR"),
  some: keyword("SOME"),
  substring: keyword("SUBSTRING"),
  symmetric: keyword("SYMMETRIC"),
  thenKeyword: keyword("THEN"),
  time: keyword("TIME"),
  to: keyword("TO"),
  trailing: keyword("TRAILING"),
  treat: keyword("TREAT"),
  trim: keyword("TRIM"),
  true: keyword("TRUE"),
  unknown: keyword("UNKNOWN"),
  variadic: keyword("VARIADIC"),
  when: keyword("WHEN"),
  where: keyword("WHERE"),
  within: keyword("WITHIN"),
  zone: keyword("ZONE"),
};

/** The fields `EXTRACT` reads as key words; every other field is a bare word or a string. */
const extractKeywords: readonly string[] = ["YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND"];

const regclassOnly =
  "supported syntax (regclass is not supported except as the cast of a string literal)";

const unsupported = (what: string) => `supported syntax (${what} is not supported)`;

/**
 * The refusal of a form that reads the first of `codecs` with `firstOf` and otherwise fails,
 * uncommitted, expecting `expected`: what it does when every codec refuses. A committed refusal
 * stops it, as `attempt` would.
 */
const firstOfRefusal = (
  codecs: readonly { readonly refuse?: Refusal }[],
  expected: string | readonly string[],
): { readonly refuse?: Refusal } => {
  const refusals = codecs.map((codec) => codec.refuse);
  if (refusals.some((refuse) => refuse === undefined)) {
    return {};
  }
  return {
    refuse: (cursor) => {
      for (const refuse of refusals) {
        const refused = refuse!(cursor);
        if (refused === undefined || refused.committed) {
          return refused;
        }
      }
      return parseError(cursor, expected);
    },
  };
};

/** A keyword codec whose value is `value`, written as the keyword. */
const word = <A extends string>(value: A): Codec<A> =>
  transform(keyword(value), { decode: () => value, encode: () => undefined });

/** The encoder of an operator codec: operators are written by the member of their node. */
const unwritten = (): Effect.Effect<never, EncodeError> =>
  encodeError("An operator is written by the member of its node");

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";

/** An operator as written: its token, and `OPERATOR(schema.op)` when explicit. */
interface OperatorUse {
  readonly explicit?: true;
  readonly operator: string;
  readonly schema?: string;
}

/**
 * An operator as written: a token, or `OPERATOR([schema.]op)`, which binds at the `other` level
 * whatever the operator is.
 */
const operatorCodecs = (names: PostgresNames) => {
  const operatorUse = make<OperatorUse>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const explicit = yield* attempt(words.operator, cursor);
        if (explicit === undefined) {
          const token = yield* anyOperator.decode(cursor);
          return read({ operator: token.value }, token.next);
        }
        const open = yield* attempt(openParen, explicit.next);
        if (open === undefined) {
          return yield* Effect.fail(parseError(cursor, "operator"));
        }
        const qualifier = yield* attempt(names.columnId, open.next);
        const dotted = qualifier && (yield* attempt(dot, qualifier.next));
        const token = yield* expect(anyOperator, dotted?.next ?? open.next);
        const close = yield* expect(closeParen, token.next);
        return read(
          {
            explicit: true,
            operator: token.value,
            ...(dotted === undefined ? {} : { schema: qualifier!.value }),
          },
          close.next,
        );
      }),
    encode: unwritten,
  });
  const encodeOperator = (value: OperatorUse): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const token = yield* anyOperator.encode(value.operator);
      if (value.explicit !== true) {
        return token;
      }
      const schema =
        value.schema === undefined ? "" : `${yield* names.columnId.encode(value.schema)}.`;
      return `OPERATOR(${schema}${token})`;
    });
  return { encodeOperator, operatorUse };
};

/** An operator word, and whether NOT came before it. */
interface Negated<A extends string> {
  readonly negated: boolean;
  readonly value: A;
}

/** The first source node of a query read inside an expression, depth first. */
const firstQueryNode = (nodes: readonly SourceNode[]): SourceNode | undefined => {
  for (const node of nodes) {
    const found = node.kind === "Query" ? node : firstQueryNode(node.children);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
};

/** Whether a value holds a subquery node anywhere. */
const holdsSubquery = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some(holdsSubquery)
    : typeof value === "object" &&
      value !== null &&
      (subqueryTags.has(String((value as { _tag?: unknown })._tag)) ||
        Object.values(value).some(holdsSubquery));

/**
 * `codec` in a position where PostgreSQL forbids subqueries: CHECK, DEFAULT, generated columns
 * and index expressions and predicates. A subquery it reads is a committed error at the query,
 * naming `position`; a subquery node is an encoding error.
 */
export const withoutSubqueries = (
  codec: Codec<Expression>,
  position: string,
): Codec<Expression> => {
  const message = `PostgreSQL does not allow subqueries in ${position}`;
  return make<Expression>({
    decode: (cursor) =>
      Effect.flatMap(codec.decode(cursor), (result) => {
        const query = firstQueryNode(result.nodes);
        return query === undefined
          ? Effect.succeed(result)
          : Effect.fail(
              parseError(
                { ...cursor, offset: query.start },
                `an expression without a subquery (${message})`,
                true,
              ),
            );
      }),
    encode: (value) => (holdsSubquery(value) ? encodeError(message) : codec.encode(value)),
  });
};

/** The members of the forms that read a query. */
export interface PostgresqlSubqueryMembers {
  readonly ArraySubquery: ExpressionMember<ArraySubquery, Expression>;
  readonly ExistsExpression: ExpressionMember<ExistsExpression, Expression>;
  readonly InSubquery: InfixMember<InSubquery, Expression>;
  readonly QuantifiedComparison: InfixMember<QuantifiedComparison, Expression>;
  readonly QuantifiedSubquery: InfixMember<QuantifiedSubquery, Expression>;
  readonly ScalarSubquery: ExpressionMember<ScalarSubquery, Expression>;
}

/**
 * Builds the subquery members: `(query)`, `EXISTS (query)`, `ARRAY(query)` and
 * `expr [NOT] IN (query)`. `query` is the grammar's `lazy` query, so building them reads nothing;
 * the assembly ties the knot. `EXISTS (` and `ARRAY(` commit to a query; `(` and `IN (` commit
 * only before a query start, and are otherwise left to the parenthesized form and `InExpression`.
 */
const postgresqlSubqueryMembers = (
  context: ExpressionContext<Expression>,
  query: Codec<Query>,
  indirect: (start: Cursor, first: Read<Expression>) => Effect.Effect<Read<Expression>, ParseError>,
  names: PostgresNames,
): PostgresqlSubqueryMembers => {
  const atAbovePredicate = context.at(precedence.predicate + 1);
  /** `( query )` at `cursor`, committed. */
  const parenthesized = (cursor: Cursor): Effect.Effect<Read<Query>, ParseError> =>
    Effect.gen(function* () {
      const open = yield* expect(openParen, cursor);
      const inner = yield* expect(query, open.next);
      const close = yield* expect(closeParen, inner.next);
      return read(inner.value, close.next, inner.nodes);
    });
  /** `(` after `cursor` followed by a query start. */
  const opensQuery = (cursor: Cursor): Effect.Effect<boolean, ParseError> =>
    Effect.gen(function* () {
      const open = yield* attempt(openParen, cursor);
      return open !== undefined && (yield* startsQuery(open.next));
    });
  const encodeQuery = (value: unknown): Effect.Effect<string, EncodeError> =>
    typeof value === "object" && value !== null && (value as { _tag?: unknown })._tag === "Query"
      ? Effect.map(query.encode(value as Query), (sql) => `(${sql})`)
      : encodeError("A subquery needs a query");
  /** A primary form: `lead (query)`, or `(query)` without a lead. */
  const primary = <Tag extends "ArraySubquery" | "ExistsExpression" | "ScalarSubquery">(
    tag: Tag,
    lead: Codec<void> | undefined,
    prefix: string,
  ): ExpressionMember<Extract<Expression, { readonly _tag: Tag }>, Expression> => ({
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        // `EXISTS (` and `ARRAY(` always read a query; a bare `(` only before a query start.
        const after = lead === undefined ? cursor : (yield* attempt(lead, cursor))?.next;
        const opens =
          after !== undefined &&
          (lead === undefined
            ? yield* opensQuery(after)
            : (yield* attempt(openParen, after)) !== undefined);
        if (after === undefined || !opens) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        const body = yield* parenthesized(after);
        const node = built(
          tag,
          { _tag: tag, query: body.value } as Expression,
          cursor,
          body.next,
          body.nodes,
        );
        // `(query)` takes subscripts and field selections, as a parenthesized expression does.
        return tag === "ScalarSubquery" ? yield* indirect(cursor, node) : node;
      }),
    encode: (value) =>
      Effect.map(
        encodeQuery((value as { readonly query?: unknown }).query),
        (sql) => `${prefix}${sql}`,
      ),
    precedence: precedence.primary,
    // Without its lead, or `(` for a bare subquery, the form gives way to the others.
    ...firstOfRefusal([lead ?? openParen], "expression"),
  });
  const inOperator = make<boolean>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const not = yield* attempt(words.not, cursor);
        const found = yield* words.in.decode(not?.next ?? cursor);
        return read(not !== undefined, found.next);
      }),
    encode: unwritten,
  });
  const atAboveComparison = context.at(precedence.comparison + 1);
  const { encodeOperator, operatorUse } = operatorCodecs(names);
  const keywordOperators = ["ILIKE", "LIKE", "NOT ILIKE", "NOT LIKE"];
  // `LIKE`, `ILIKE` and their negations, or any operator as written, `OPERATOR(…)` included.
  const quantifiedOperator = make<OperatorUse>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const negation = yield* attempt(words.not, cursor);
        const after = negation?.next ?? cursor;
        const like = yield* firstOf(
          [
            [words.like, "LIKE"],
            [words.ilike, "ILIKE"],
          ],
          after,
        );
        if (like !== undefined) {
          return read(
            { operator: `${negation === undefined ? "" : "NOT "}${like.value}` },
            like.next,
          );
        }
        return negation === undefined
          ? yield* operatorUse.decode(cursor)
          : yield* Effect.fail(parseError(cursor, "operator"));
      }),
    encode: unwritten,
  });
  /**
   * `op ANY | SOME | ALL (` after a left operand: an array expression, or a query when `query`
   * says which of the two members reads it. It applies only once the parenthesis is read, so
   * other uses of the operator are left to `BinaryExpression`.
   */
  const quantified = <Node extends QuantifiedComparison | QuantifiedSubquery>(
    query: boolean,
    build: (
      left: Read<Expression>,
      operator: OperatorUse,
      quantifier: Quantifier,
      body: Read<Expression | Query>,
    ) => Node,
  ): InfixContinuation<Expression> => ({
    match: (left) =>
      Effect.gen(function* () {
        const operator = yield* attempt(quantifiedOperator, left.next);
        if (operator === undefined) {
          return undefined;
        }
        const found = yield* firstOf(
          [
            [words.any, "ANY"],
            [words.some, "SOME"],
            [words.all, "ALL"],
          ],
          operator.next,
        );
        const open = found && (yield* attempt(openParen, found.next));
        if (found === undefined || open === undefined) {
          return undefined;
        }
        if ((yield* startsQuery(open.next)) !== query) {
          return undefined;
        }
        return {
          binding: precedence.comparison,
          operatorStart: yield* tokenStart(left.next),
          postfix: true,
          read: (start: Cursor) =>
            Effect.gen(function* () {
              const body: Read<Expression | Query> = query
                ? yield* parenthesized(found.next)
                : yield* Effect.gen(function* () {
                    const inner = yield* expect(context.expression, open.next);
                    const close = yield* expect(closeParen, inner.next);
                    return read<Expression | Query>(inner.value, close.next, inner.nodes);
                  });
              const value = build(left, operator.value, found.value as Quantifier, body);
              return built(value._tag, value as Expression, start, body.next, [
                ...left.nodes,
                ...body.nodes,
              ]);
            }),
        };
      }),
  });
  const encodeQuantified = (
    value: QuantifiedComparison | QuantifiedSubquery,
    operand: Effect.Effect<string, EncodeError>,
  ) =>
    Effect.gen(function* () {
      if (!["ALL", "ANY", "SOME"].includes(value.quantifier)) {
        return yield* encodeError(`Unknown quantifier: ${String(value.quantifier)}`);
      }
      const written = keywordOperators.includes(value.operator)
        ? value.operator
        : yield* encodeOperator(value);
      const left = yield* atAboveComparison.encode(value.expression);
      return `${left} ${written} ${value.quantifier} ${yield* operand}`;
    });
  const QuantifiedComparison: InfixMember<QuantifiedComparison, Expression> = {
    bExpr: false,
    continuation: quantified(
      false,
      (left, operator, quantifier, body) =>
        ({
          _tag: "QuantifiedComparison",
          array: body.value as Expression,
          expression: left.value,
          ...operator,
          quantifier,
        }) satisfies QuantifiedComparison,
    ),
    decode: undefined,
    encode: (value) =>
      encodeQuantified(
        value,
        Effect.map(context.expression.encode(value.array), (sql) => `(${sql})`),
      ),
    precedence: precedence.comparison,
  };
  const QuantifiedSubquery: InfixMember<QuantifiedSubquery, Expression> = {
    bExpr: false,
    continuation: quantified(
      true,
      (left, operator, quantifier, body) =>
        ({
          _tag: "QuantifiedSubquery",
          expression: left.value,
          ...operator,
          quantifier,
          query: body.value as Query,
        }) satisfies QuantifiedSubquery,
    ),
    decode: undefined,
    encode: (value) => encodeQuantified(value, encodeQuery(value.query)),
    precedence: precedence.comparison,
  };
  return {
    ArraySubquery: primary("ArraySubquery", words.array, "ARRAY"),
    ExistsExpression: primary("ExistsExpression", words.exists, "EXISTS "),
    InSubquery: {
      bExpr: false,
      continuation: {
        match: (left) =>
          Effect.gen(function* () {
            const operator = yield* attempt(inOperator, left.next);
            if (operator === undefined || !(yield* opensQuery(operator.next))) {
              return undefined;
            }
            return {
              binding: precedence.predicate,
              operatorStart: yield* tokenStart(left.next),
              postfix: true,
              read: (start: Cursor) =>
                Effect.map(parenthesized(operator.next), (body) =>
                  built(
                    "InSubquery",
                    {
                      _tag: "InSubquery",
                      expression: left.value,
                      negated: operator.value,
                      query: body.value,
                    },
                    start,
                    body.next,
                    [...left.nodes, ...body.nodes],
                  ),
                ),
            };
          }),
      },
      decode: undefined,
      encode: (value) =>
        Effect.gen(function* () {
          const operand = yield* atAbovePredicate.encode(value.expression);
          const sql = yield* encodeQuery(value.query);
          return `${operand} ${value.negated === true ? "NOT " : ""}IN ${sql}`;
        }),
      precedence: precedence.predicate,
    },
    QuantifiedComparison,
    QuantifiedSubquery,
    ScalarSubquery: primary("ScalarSubquery", undefined, ""),
  };
};

/**
 * Builds PostgreSQL's expression members over a context (the expression at each precedence and
 * the whole expression), the grammar's lexical codecs and its query. The subquery members are
 * tried first.
 *
 * Every operand codec is requested from `context.at` here, while the record is built.
 */
export const postgresqlExpressionMembers = (
  context: ExpressionContext<Expression>,
  lexical: ExpressionLexical,
  query: Codec<Query>,
): ExpressionMembers<Expression> & PostgresqlExpressionMembers & PostgresqlSubqueryMembers => {
  const { at, expression, restricted } = context;
  const { names, typeName } = lexical;
  const castType = castTarget(typeName);
  const atUnary = at(precedence.unary);
  const atNot = at(precedence.not);
  const atCast = at(precedence.cast);
  const atCollate = at(precedence.collate);
  const atAboveIs = at(precedence.is + 1);
  const atAbovePredicate = at(precedence.predicate + 1);
  const operands = new Map<number, Codec<Expression>>();
  for (const level of new Set<number>([
    ...Object.values(binaryPrecedence),
    precedence.other,
    ...Object.values(logicalPrecedence),
  ])) {
    operands.set(level, at(level));
    operands.set(level + 1, at(level + 1));
  }
  const operandAt = (level: number): Codec<Expression> => operands.get(level) ?? expression;
  const colon = punctuation(":");

  /** One `[…]` after its bracket: an element, or a slice with either bound left out. */
  const subscriptBody = (cursor: Cursor): Effect.Effect<Read<Subscript>, ParseError> =>
    Effect.gen(function* () {
      const nodes: SourceNode[] = [];
      let next = cursor;
      let lower: Expression | undefined;
      if ((yield* attempt(colon, next)) === undefined) {
        const bound = yield* expect(expression, next);
        lower = bound.value;
        nodes.push(...bound.nodes);
        next = bound.next;
      }
      const separator = yield* attempt(colon, next);
      if (separator === undefined) {
        return read({ index: lower!, kind: "index" as const }, next, nodes);
      }
      next = separator.next;
      let upper: Expression | undefined;
      if ((yield* attempt(closeBracket, next)) === undefined) {
        const bound = yield* expect(expression, next);
        upper = bound.value;
        nodes.push(...bound.nodes);
        next = bound.next;
      }
      return read(
        {
          kind: "slice" as const,
          ...(lower === undefined ? {} : { lower }),
          ...(upper === undefined ? {} : { upper }),
        },
        next,
        nodes,
      );
    });

  /**
   * The subscripts and field selections that follow a column, a parameter or a parenthesized
   * expression (PostgreSQL's `opt_indirection`); `.*` is left unread. A run of `[…]` is one node,
   * and one slice makes every subscript of the run a slice.
   */
  const indirection = (
    start: Cursor,
    first: Read<Expression>,
  ): Effect.Effect<Read<Expression>, ParseError> =>
    Effect.gen(function* () {
      let left = first;
      while (true) {
        if ((yield* attempt(openBracket, left.next)) !== undefined) {
          const subscripts: Subscript[] = [];
          const nodes: SourceNode[] = [...left.nodes];
          let next = left.next;
          while (true) {
            const open = yield* attempt(openBracket, next);
            if (open === undefined) {
              break;
            }
            const body = yield* subscriptBody(open.next);
            const close = yield* expect(closeBracket, body.next);
            subscripts.push(body.value);
            nodes.push(...body.nodes);
            next = close.next;
          }
          const sliced = subscripts.some((item) => item.kind === "slice");
          left = built(
            "SubscriptExpression",
            {
              _tag: "SubscriptExpression",
              expression: left.value,
              subscripts: sliced
                ? subscripts.map((item): Subscript =>
                    item.kind === "slice"
                      ? item
                      : {
                          kind: "slice",
                          lower: { _tag: "NumericLiteral", value: "1" },
                          upper: item.index,
                        },
                  )
                : subscripts,
            },
            start,
            next,
            nodes,
          );
          continue;
        }
        const separator = yield* attempt(dot, left.next);
        if (separator === undefined || (yield* attempt(star, separator.next)) !== undefined) {
          return left;
        }
        const field = yield* expect(names.columnLabel, separator.next);
        left = built(
          "FieldSelection",
          { _tag: "FieldSelection", expression: left.value, field: field.value },
          start,
          field.next,
          [...left.nodes, ...field.nodes],
        );
      }
    });

  const subqueries = postgresqlSubqueryMembers(context, query, indirection, names);

  /** The operand of an indirection as written: parenthesized unless it reads back as itself. */
  const indirected = (
    value: Expression,
    bare: readonly string[],
  ): Effect.Effect<string, EncodeError> =>
    Effect.map(expression.encode(value), (sql) => (bare.includes(value._tag) ? sql : `(${sql})`));

  const ParameterReference: ExpressionMember<ParameterReference, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const parameter = yield* parameterValue.decode(cursor);
        return yield* indirection(
          cursor,
          built(
            "ParameterReference",
            { _tag: "ParameterReference", index: parameter.value },
            cursor,
            parameter.next,
            [],
          ),
        );
      }),
    encode: (value) => parameterValue.encode(value.index),
    precedence: precedence.primary,
    ...refusalOf(parameterValue),
  };

  // A chain is written bare after a column, a parameter or another field; a slice chain after a
  // slice chain would read as one chain, so it is parenthesized.
  const SubscriptExpression: ExpressionMember<SubscriptExpression, Expression> = {
    bExpr: true,
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (!Array.isArray(value.subscripts) || value.subscripts.length === 0) {
          return yield* encodeError("A subscript needs at least one index");
        }
        const sliced = value.subscripts.some((item) => item.kind === "slice");
        if (sliced && value.subscripts.some((item) => item.kind !== "slice")) {
          return yield* encodeError("A subscript chain with a slice has only slices");
        }
        const operand = yield* indirected(value.expression, [
          "ColumnReference",
          "FieldSelection",
          "ParameterReference",
          "ScalarSubquery",
        ]);
        const parts: string[] = [];
        for (const item of value.subscripts) {
          if (item.kind === "index") {
            parts.push(`[${yield* expression.encode(item.index)}]`);
          } else if (item.kind === "slice") {
            const lower = item.lower === undefined ? "" : yield* expression.encode(item.lower);
            const upper = item.upper === undefined ? "" : yield* expression.encode(item.upper);
            parts.push(`[${lower}:${upper}]`);
          } else {
            return yield* encodeError("Unknown subscript kind");
          }
        }
        return `${operand}${parts.join("")}`;
      }),
    precedence: precedence.primary,
  };

  // `a.b` is a column of table `a`, so a column is parenthesized to select a field.
  const FieldSelection: ExpressionMember<FieldSelection, Expression> = {
    bExpr: true,
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operand = yield* indirected(value.expression, [
          "FieldSelection",
          "ScalarSubquery",
          "SubscriptExpression",
        ]);
        return `${operand}.${yield* names.columnLabel.encode(value.field)}`;
      }),
    precedence: precedence.primary,
  };

  const NumericLiteral: ExpressionMember<NumericLiteral, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.map(numberValue.decode(cursor), (result) =>
        built(
          "NumericLiteral",
          { _tag: "NumericLiteral", value: result.value },
          cursor,
          result.next,
          [],
        ),
      ),
    encode: (value) => numberValue.encode(value.value),
    precedence: precedence.primary,
    ...refusalOf(numberValue),
  };

  const BitStringLiteral: ExpressionMember<BitStringLiteral, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.map(bitStringValue.decode(cursor), (result) =>
        built(
          "BitStringLiteral",
          { _tag: "BitStringLiteral", value: result.value },
          cursor,
          result.next,
          [],
        ),
      ),
    encode: (value) => bitStringValue.encode(value.value),
    precedence: precedence.primary,
    ...refusalOf(bitStringValue),
  };

  const StringLiteral: ExpressionMember<StringLiteral, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.map(stringValue.decode(cursor), (result) =>
        built(
          "StringLiteral",
          { _tag: "StringLiteral", value: result.value },
          cursor,
          result.next,
          [],
        ),
      ),
    encode: (value) =>
      typeof value.value === "string"
        ? stringValue.encode(value.value)
        : encodeError("A string literal needs a string value"),
    precedence: precedence.primary,
    ...refusalOf(stringValue),
  };

  const BooleanLiteral: ExpressionMember<BooleanLiteral, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.flatMap(
        firstOf(
          [
            [words.true, "TRUE"],
            [words.false, "FALSE"],
          ],
          cursor,
        ),
        (found) =>
          found === undefined
            ? Effect.fail(parseError(cursor, ["TRUE", "FALSE"]))
            : Effect.succeed(
                built(
                  "BooleanLiteral",
                  { _tag: "BooleanLiteral", value: found.value === "TRUE" },
                  cursor,
                  found.next,
                  [],
                ),
              ),
      ),
    encode: (value) =>
      isBoolean(value.value)
        ? Effect.succeed(value.value ? "TRUE" : "FALSE")
        : encodeError("A boolean literal needs a boolean value"),
    precedence: precedence.primary,
    ...firstOfRefusal([words.true, words.false], ["TRUE", "FALSE"]),
  };

  const NullLiteral: ExpressionMember<NullLiteral, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.map(words.null.decode(cursor), (result) =>
        built("NullLiteral", { _tag: "NullLiteral" }, cursor, result.next, []),
      ),
    encode: () => Effect.succeed("NULL"),
    precedence: precedence.primary,
    ...refusalOf(words.null),
  };

  // `type 'text'`. The type name is tried first and gives way, uncommitted, to the other forms
  // when it fails or no string follows: `date` alone is a column, `date(x)` a function call.
  const TypedLiteral: ExpressionMember<TypedLiteral, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const type = yield* Effect.result(typeName.decode(cursor));
        // A user type has no `type 'text'` form (ADR 0028 Decision 1); casts are the spelling.
        if (Result.isFailure(type) || isUserTypeName(type.success.value)) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        const text = yield* attempt(stringValue, type.success.next);
        if (text === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        if (type.success.value.dimensions !== undefined) {
          return yield* Effect.fail(
            parseError(cursor, unsupported("an array type before a string constant"), true),
          );
        }
        // `interval 'text' DAY TO SECOND(p)`: the fields follow the string, never the word.
        const written = type.success.value;
        if (written.name === "interval" && written.modifiers?.length === 2) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        const fields =
          written.name === "interval" && written.modifiers === undefined
            ? yield* decodeIntervalFields(text.next)
            : undefined;
        return built(
          "TypedLiteral",
          {
            _tag: "TypedLiteral",
            type: fields?.value === undefined ? written : { ...written, modifiers: fields.value },
            value: text.value,
          },
          cursor,
          fields?.next ?? text.next,
          type.success.nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (value.type?.dimensions !== undefined) {
          return yield* encodeError("A typed literal cannot have an array type");
        }
        if (value.type !== undefined && isUserTypeName(value.type)) {
          return yield* encodeError("A typed literal cannot have a user type");
        }
        const text = yield* stringValue.encode(value.value);
        if (value.type?.name === "interval" && value.type.modifiers?.length === 2) {
          const { modifiers: _fields, ...rest } = value.type;
          const bare = yield* typeName.encode(rest);
          return `${bare} ${text} ${yield* encodeIntervalFields(value.type.modifiers)}`;
        }
        return `${yield* typeName.encode(value.type)} ${text}`;
      }),
    precedence: precedence.primary,
    // Any failure of the type name gives way to the other forms, and a type name needs a word or
    // a quoted name after trivia.
    refuse: (cursor) => {
      const start = triviaStep(cursor);
      return start instanceof ParseError ||
        (start.source[start.offset] !== '"' && scanWord(start.source, start.offset) === undefined)
        ? parseError(cursor, "expression")
        : undefined;
    },
  };

  const functionName = (cursor: Cursor) =>
    Effect.gen(function* () {
      const schema = yield* attempt(names.columnId, cursor);
      const separator = schema && (yield* attempt(dot, schema.next));
      if (schema !== undefined && separator !== undefined) {
        const name = yield* attempt(names.columnLabel, separator.next);
        const open = name && (yield* attempt(openParen, name.next));
        if (name !== undefined && open !== undefined) {
          return {
            name: name.value,
            names: [...schema.nodes, ...name.nodes],
            next: open.next,
            schema: schema.value,
          };
        }
        return undefined;
      }
      const name = yield* attempt(names.typeFunctionName, cursor);
      const open = name && (yield* attempt(openParen, name.next));
      return name === undefined || open === undefined
        ? undefined
        : {
            name: name.value,
            names: name.nodes,
            next: open.next,
            schema: undefined,
          };
    });

  /** The `FunctionName` node of a call: the name tokens, which the language service resolves. */
  const functionNameNode = (names: readonly SourceNode[]): readonly SourceNode[] =>
    names.length === 0
      ? []
      : [
          {
            children: names,
            end: names[names.length - 1]!.end,
            kind: "FunctionName",
            start: names[0]!.start,
          },
        ];

  /** `name =>` or `name :=` at the cursor: the parameter name and where the value starts. */
  const argumentLabel = (cursor: Cursor) =>
    Effect.gen(function* () {
      const name = yield* attempt(names.typeFunctionName, cursor);
      const arrow =
        name &&
        ((yield* attempt(namedArrow, name.next)) ?? (yield* attempt(namedColon, name.next)));
      return name === undefined || arrow === undefined
        ? undefined
        : { name: name.value, next: arrow.next };
    });

  /** An argument of a call: `VARIADIC`, `name => value`, a whole-row reference or an expression. */
  const callArgument: Codec<Expression> = make<Expression>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const variadic = yield* attempt(words.variadic, cursor);
        const label = yield* argumentLabel(variadic?.next ?? cursor);
        if (variadic === undefined && label === undefined) {
          return yield* rowItem.decode(cursor);
        }
        const value = yield* expect(expression, label?.next ?? variadic!.next);
        return built(
          "CallArgument",
          {
            _tag: "CallArgument",
            ...(label === undefined ? {} : { name: label.name }),
            value: value.value,
            ...(variadic === undefined ? {} : { variadic: true as const }),
          },
          cursor,
          value.next,
          value.nodes,
        );
      }),
    encode: expression.encode,
  });
  const isVariadic = (argument: Expression) =>
    argument._tag === "CallArgument" && argument.variadic === true;
  const isNamed = (argument: Expression) =>
    argument._tag === "CallArgument" && argument.name !== undefined;

  /**
   * `argument [, …]` of a call. PostgreSQL takes `VARIADIC` on the last argument only and never
   * after `DISTINCT` or `ALL`, and no positional argument after a named one (gram.y
   * `func_application`; ParseFuncOrColumn, 42601).
   */
  const callArguments = (
    cursor: Cursor,
    quantified: boolean,
  ): Effect.Effect<Read<readonly Expression[]>, ParseError> =>
    Effect.gen(function* () {
      const values: Expression[] = [];
      const nodes: SourceNode[] = [];
      let next = cursor;
      while (true) {
        const previous = values[values.length - 1];
        const item = yield* expect(callArgument, next);
        const variadic = isVariadic(item.value);
        if (previous !== undefined && isVariadic(previous)) {
          return yield* rejectAt(next, ")");
        }
        if (variadic && quantified) {
          return yield* rejectAt(next, "an argument without VARIADIC");
        }
        if (previous !== undefined && values.some(isNamed) && !isNamed(item.value)) {
          return yield* rejectAt(
            next,
            "an argument name (PostgreSQL: positional argument cannot follow named argument)",
          );
        }
        values.push(item.value);
        nodes.push(...item.nodes);
        next = item.next;
        const separator = yield* attempt(comma, next);
        if (separator === undefined) {
          return read(values, next, nodes);
        }
        next = separator.next;
      }
    });

  /** The reason a call's arguments could not be read back, or `undefined`. */
  const callArgumentsError = (
    values: readonly Expression[],
    quantified: boolean,
  ): string | undefined => {
    const last = values.length - 1;
    if (values.some((value, index) => isVariadic(value) && index !== last)) {
      return "A VARIADIC argument must be the last";
    }
    if (quantified && values.some(isVariadic)) {
      return "VARIADIC cannot follow DISTINCT or ALL";
    }
    const firstNamed = values.findIndex(isNamed);
    return firstNamed >= 0 && values.slice(firstNamed).some((value) => !isNamed(value))
      ? "A positional argument cannot follow a named argument"
      : undefined;
  };
  const CallArgument: ExpressionMember<CallArgument, Expression> = {
    bExpr: true,
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (value.name === undefined && value.variadic !== true) {
          return yield* encodeError("A call argument is named or variadic");
        }
        const label =
          value.name === undefined ? "" : `${yield* names.typeFunctionName.encode(value.name)} => `;
        return `${value.variadic === true ? "VARIADIC " : ""}${label}${yield* expression.encode(value.value)}`;
      }),
    precedence: precedence.primary,
  };

  /** `TREAT(expression AS type)`; without the `AS` it is a call of a function named `treat`. */
  const TreatExpression: ExpressionMember<TreatExpression, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const word = yield* words.treat.decode(cursor);
        const open = yield* attempt(openParen, word.next);
        const operand = open && (yield* attempt(expression, open.next));
        const as = operand && (yield* attempt(words.as, operand.next));
        if (operand === undefined || as === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        const type = yield* expect(castType, as.next);
        const close = yield* expect(closeParen, type.next);
        return built(
          "TreatExpression",
          { _tag: "TreatExpression", expression: operand.value, type: type.value },
          cursor,
          close.next,
          [...operand.nodes, ...type.nodes],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const type = yield* castType.encode(value.type);
        return `TREAT(${yield* expression.encode(value.expression)} AS ${type})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(words.treat),
  };

  const orderTerm = orderTermRule(expression, names);
  const windowDefinition = windowDefinitionRule({ expression, names, orderTerm });

  /** `term [, …]`, what `ORDER BY` lists. */
  const termList = (cursor: Cursor): Effect.Effect<Read<readonly OrderTerm[]>, ParseError> =>
    Effect.gen(function* () {
      const terms: OrderTerm[] = [];
      const nodes: SourceNode[] = [];
      let next = cursor;
      while (true) {
        const term = yield* expect(orderTerm, next);
        terms.push(term.value);
        nodes.push(...term.nodes);
        next = term.next;
        const separator = yield* attempt(comma, next);
        if (separator === undefined) {
          return read(terms, next, nodes);
        }
        next = separator.next;
      }
    });

  /** `ORDER BY term [, …]`, or `undefined` without `ORDER`. */
  const orderByClause = (
    cursor: Cursor,
  ): Effect.Effect<Read<readonly OrderTerm[]> | undefined, ParseError> =>
    Effect.gen(function* () {
      const order = yield* attempt(words.order, cursor);
      if (order === undefined) {
        return undefined;
      }
      const by = yield* expect(words.by, order.next);
      return yield* termList(by.next);
    });

  const encodeTerms = (terms: readonly OrderTerm[]): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (!Array.isArray(terms) || terms.length === 0) {
        return yield* encodeError("Expected at least one ORDER BY term");
      }
      const parts: string[] = [];
      for (const term of terms) {
        parts.push(yield* orderTerm.encode(term));
      }
      return `ORDER BY ${parts.join(", ")}`;
    });

  /** What follows the arguments of an aggregate or window call: `FILTER (WHERE …)`, then `OVER`. */
  const callTail = (
    cursor: Cursor,
  ): Effect.Effect<
    {
      readonly filter?: Expression;
      readonly next: Cursor;
      readonly nodes: readonly SourceNode[];
      readonly over?: WindowDefinition;
      readonly window?: string;
    },
    ParseError
  > =>
    Effect.gen(function* () {
      let next = cursor;
      let nodes: readonly SourceNode[] = [];
      let filter: Expression | undefined;
      const filterWord = yield* attempt(words.filter, next);
      const filterOpen = filterWord && (yield* attempt(openParen, filterWord.next));
      if (filterOpen !== undefined) {
        const where = yield* expect(words.where, filterOpen.next);
        const condition = yield* expect(expression, where.next);
        const end = yield* expect(closeParen, condition.next);
        filter = condition.value;
        nodes = [...nodes, ...condition.nodes];
        next = end.next;
      }
      let over: WindowDefinition | undefined;
      let window: string | undefined;
      const overWord = yield* attempt(words.over, next);
      if (overWord !== undefined) {
        if ((yield* attempt(openParen, overWord.next)) === undefined) {
          const named = yield* expect(names.columnId, overWord.next);
          window = named.value;
          next = named.next;
        } else {
          const definition = yield* expect(windowDefinition, overWord.next);
          over = definition.value;
          nodes = [...nodes, ...definition.nodes];
          next = definition.next;
        }
      }
      return {
        ...(filter === undefined ? {} : { filter }),
        next,
        nodes,
        ...(over === undefined ? {} : { over }),
        ...(window === undefined ? {} : { window }),
      };
    });

  /** The text of the clauses `callTail` reads. */
  const encodeCallTail = (value: {
    readonly filter?: Expression;
    readonly over?: WindowDefinition;
    readonly window?: string;
  }): Effect.Effect<readonly string[], EncodeError> =>
    Effect.gen(function* () {
      if (value.over !== undefined && value.window !== undefined) {
        return yield* encodeError("A call has OVER (definition) or OVER name, not both");
      }
      const parts: string[] = [];
      if (value.filter !== undefined) {
        parts.push(`FILTER (WHERE ${yield* expression.encode(value.filter)})`);
      }
      if (value.over !== undefined) {
        parts.push(`OVER ${yield* windowDefinition.encode(value.over)}`);
      }
      if (value.window !== undefined) {
        parts.push(`OVER ${yield* names.columnId.encode(value.window)}`);
      }
      return parts;
    });

  const FunctionCall: ExpressionMember<FunctionCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const head = yield* functionName(cursor);
        if (head === undefined) {
          return yield* Effect.fail(parseError(cursor, "function call"));
        }
        let args: FunctionCall["arguments"] = [];
        let distinct = false;
        let orderBy: readonly OrderTerm[] | undefined;
        let nodes: readonly SourceNode[] = functionNameNode(head.names);
        let next = head.next;
        const all = yield* attempt(star, next);
        if (all !== undefined) {
          args = "*";
          next = all.next;
        } else if ((yield* attempt(closeParen, next)) === undefined) {
          const distinctWord = yield* attempt(words.distinct, next);
          distinct = distinctWord !== undefined;
          const allWord = distinctWord === undefined ? yield* attempt(words.all, next) : undefined;
          const list = yield* callArguments(
            (distinctWord ?? allWord)?.next ?? next,
            (distinctWord ?? allWord) !== undefined,
          );
          args = list.value;
          nodes = [...nodes, ...list.nodes];
          next = list.next;
          const ordered = yield* orderByClause(next);
          if (ordered !== undefined) {
            orderBy = ordered.value;
            nodes = [...nodes, ...ordered.nodes];
            next = ordered.next;
          }
        }
        const close = yield* expect(closeParen, next);
        next = close.next;
        let withinGroup: readonly OrderTerm[] | undefined;
        const within = yield* attempt(words.within, next);
        if (within !== undefined) {
          const group = yield* expect(words.group, within.next);
          const open = yield* expect(openParen, group.next);
          const ordered = yield* orderByClause(open.next);
          if (ordered === undefined) {
            return yield* rejectAt(open.next, "ORDER BY");
          }
          const end = yield* expect(closeParen, ordered.next);
          withinGroup = ordered.value;
          nodes = [...nodes, ...ordered.nodes];
          next = end.next;
        }
        const tail = yield* callTail(next);
        const { filter, over, window } = tail;
        nodes = [...nodes, ...tail.nodes];
        next = tail.next;
        return built(
          "FunctionCall",
          {
            _tag: "FunctionCall",
            arguments: args,
            ...(distinct ? { distinct: true as const } : {}),
            ...(filter === undefined ? {} : { filter }),
            name: head.name,
            ...(orderBy === undefined ? {} : { orderBy }),
            ...(over === undefined ? {} : { over }),
            ...(head.schema === undefined ? {} : { schema: head.schema }),
            ...(window === undefined ? {} : { window }),
            ...(withinGroup === undefined ? {} : { withinGroup }),
          },
          cursor,
          next,
          nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        // `substring(…)` and `overlay(…)` are key words with a call form of their own, which takes
        // no aggregate or window clause; every other form of the name is quoted.
        const keywordCall =
          (value.name === "substring" || value.name === "overlay") &&
          value.schema === undefined &&
          value.arguments !== "*" &&
          [
            value.distinct,
            value.filter,
            value.orderBy,
            value.over,
            value.window,
            value.withinGroup,
          ].every((part) => part === undefined);
        const name = keywordCall
          ? value.name
          : value.schema === undefined
            ? yield* names.typeFunctionName.encode(value.name)
            : `${yield* names.columnId.encode(value.schema)}.${yield* names.columnLabel.encode(value.name)}`;
        let text: string;
        if (value.arguments === "*") {
          if (value.distinct !== undefined || value.orderBy !== undefined) {
            return yield* encodeError("DISTINCT and ORDER BY need arguments");
          }
          text = `${name}(*)`;
        } else {
          const problem = Array.isArray(value.arguments)
            ? callArgumentsError(value.arguments, value.distinct !== undefined)
            : undefined;
          if (problem !== undefined) {
            return yield* encodeError(problem);
          }
          const args = yield* encodeList(
            callArgument,
            value.arguments,
            value.distinct === undefined && value.orderBy === undefined ? 0 : 1,
          );
          const inside = value.orderBy === undefined ? "" : ` ${yield* encodeTerms(value.orderBy)}`;
          text = `${name}(${value.distinct === undefined ? "" : "DISTINCT "}${args}${inside})`;
        }
        const parts = [text];
        if (value.withinGroup !== undefined) {
          parts.push(`WITHIN GROUP (${yield* encodeTerms(value.withinGroup)})`);
        }
        parts.push(...(yield* encodeCallTail(value)));
        return parts.join(" ");
      }),
    precedence: precedence.primary,
    ...firstOfRefusal([names.columnId, names.typeFunctionName], "function call"),
  };

  const conditionalWords = conditionalFunctions.map((name) => [keyword(name), name] as const);
  const ConditionalExpression: ExpressionMember<ConditionalExpression, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const found = yield* firstOf(conditionalWords, cursor);
        const open = found && (yield* attempt(openParen, found.next));
        if (found === undefined || open === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        const list = yield* decodeList(expression, open.next);
        const name = found.value as ConditionalExpression["function"];
        if (name === "NULLIF" && list.value.length !== 2) {
          return yield* Effect.fail(parseError(open.next, "two arguments for NULLIF", true));
        }
        const close = yield* expect(closeParen, list.next);
        return built(
          "ConditionalExpression",
          { _tag: "ConditionalExpression", arguments: list.value, function: name },
          cursor,
          close.next,
          list.nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (!conditionalFunctions.includes(value.function)) {
          return yield* encodeError(`Unknown conditional function: ${String(value.function)}`);
        }
        if (value.function === "NULLIF" && value.arguments?.length !== 2) {
          return yield* encodeError("NULLIF takes two arguments");
        }
        return `${value.function}(${yield* encodeList(expression, value.arguments, 1)})`;
      }),
    precedence: precedence.primary,
    ...firstOfRefusal(
      conditionalWords.map(([codec]) => codec),
      "expression",
    ),
  };

  const valueFunctionWords = sqlValueFunctions.map((name) => [keyword(name), name] as const);
  const SqlValueFunction: ExpressionMember<SqlValueFunction, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const found = yield* firstOf(valueFunctionWords, cursor);
        if (found === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        // The time functions take an optional precision: `CURRENT_TIME(3)`.
        const open = timeValueFunctions.includes(found.value)
          ? yield* attempt(openParen, found.next)
          : undefined;
        let precision: Read<string> | undefined;
        if (open !== undefined) {
          precision = yield* expect(numberValue, open.next);
          if (!/^\d+$/.test(precision.value)) {
            return yield* rejectAt(open.next, "an integer precision");
          }
        }
        const close = precision && (yield* expect(closeParen, precision.next));
        return built(
          "SqlValueFunction",
          {
            _tag: "SqlValueFunction",
            name: found.value as SqlValueFunction["name"],
            ...(precision === undefined ? {} : { precision: Number(precision.value) }),
          },
          cursor,
          close?.next ?? found.next,
          [],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (!sqlValueFunctions.includes(value.name)) {
          return yield* encodeError(`Unknown SQL value function: ${String(value.name)}`);
        }
        if (value.precision === undefined) {
          return value.name;
        }
        if (!timeValueFunctions.includes(value.name) || !Number.isSafeInteger(value.precision)) {
          return yield* encodeError(`${value.name} takes no precision or an integer one`);
        }
        return value.precision < 0
          ? yield* encodeError("The precision of a time function is not negative")
          : `${value.name}(${value.precision})`;
      }),
    precedence: precedence.primary,
    ...firstOfRefusal(
      valueFunctionWords.map(([codec]) => codec),
      "expression",
    ),
  };

  const mergeActionWord = keyword("merge_action");
  /** `merge_action()` at the cursor, where this grammar reads it. */
  const MergeActionCall: ExpressionMember<MergeActionCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const word = lexical.mergeAction ? yield* attempt(mergeActionWord, cursor) : undefined;
        const open = word && (yield* attempt(openParen, word.next));
        if (open === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        const close = yield* expect(closeParen, open.next);
        return built("MergeActionCall", { _tag: "MergeActionCall" }, cursor, close.next, []);
      }),
    encode: () =>
      lexical.mergeAction
        ? Effect.succeed("merge_action()")
        : encodeError("merge_action() is written in the RETURNING list of a MERGE only"),
    precedence: precedence.primary,
    ...(lexical.mergeAction
      ? firstOfRefusal([mergeActionWord], "expression")
      : { refuse: (cursor: Cursor) => parseError(cursor, "expression") }),
  };

  const CastExpression: InfixMember<CastExpression, Expression> = {
    bExpr: true,
    continuation: infix<Expression, void>({
      binding: () => precedence.cast,
      operator: doubleColon,
      postfix: true,
      read: (start, left, operator) =>
        Effect.gen(function* () {
          const type = yield* expect(castType, operator.next);
          if (isRegclass(type.value) && left.value._tag !== "StringLiteral") {
            return yield* rejectAt(operator.next, regclassOnly);
          }
          return built(
            "CastExpression",
            { _tag: "CastExpression", expression: left.value, syntax: "::", type: type.value },
            start,
            type.next,
            [...left.nodes, ...type.nodes],
          );
        }),
    }),
    decode: (cursor) =>
      Effect.gen(function* () {
        const cast = yield* words.cast.decode(cursor);
        const open = yield* expect(openParen, cast.next);
        const operand = yield* expect(expression, open.next);
        const as = yield* expect(words.as, operand.next);
        const type = yield* expect(castType, as.next);
        if (isRegclass(type.value) && operand.value._tag !== "StringLiteral") {
          return yield* rejectAt(as.next, regclassOnly);
        }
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
        const type = yield* castType.encode(value.type);
        if (value.syntax === "CAST") {
          return `CAST(${yield* expression.encode(value.expression)} AS ${type})`;
        }
        if (value.syntax === "::") {
          return `${yield* atCast.encode(value.expression)}::${type}`;
        }
        return yield* encodeError(`Unknown cast syntax: ${String(value.syntax)}`);
      }),
    precedence: (value) => (value.syntax === "::" ? precedence.cast : precedence.primary),
    ...refusalOf(words.cast),
  };

  const { encodeOperator, operatorUse } = operatorCodecs(names);
  const operatorBinding = (value: OperatorUse): number =>
    value.explicit === true ? precedence.other : binaryBinding(value.operator);
  /** A prefix operator: the signs bind tight, every other operator at the `other` level. */
  const isSign = (value: OperatorUse): boolean =>
    value.explicit !== true && (value.operator === "+" || value.operator === "-");
  /** A prefix operator starts with an operator character or the word `OPERATOR`. */
  const prefixOperator = lexeme(
    guarded(
      (cursor) => {
        const end = scanWord(cursor.source, cursor.offset);
        return isOperatorCharacter(cursor.source[cursor.offset]) ||
          (end !== undefined &&
            lowercaseAscii(cursor.source.slice(cursor.offset, end)) === "operator")
          ? undefined
          : parseError(cursor, "expression");
      },
      make<OperatorUse>({
        decode: (cursor) =>
          Effect.gen(function* () {
            const found = yield* operatorUse.decode(cursor);
            return found.value.explicit !== true && !isPrefixOperator(found.value.operator)
              ? yield* Effect.fail(parseError(cursor, "expression"))
              : found;
          }),
        encode: unwritten,
      }),
    ),
  );
  const unaryOperand = (value: OperatorUse): Codec<Expression> =>
    isSign(value) ? atUnary : operandAt(precedence.other + 1);
  const UnaryExpression: ExpressionMember<UnaryExpression, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const found = yield* prefixOperator.decode(cursor);
        const operand = yield* expect(unaryOperand(found.value), found.next);
        return built(
          "UnaryExpression",
          { _tag: "UnaryExpression", operand: operand.value, ...found.value },
          cursor,
          operand.next,
          operand.nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const written = yield* encodeOperator(value);
        const operand = yield* unaryOperand(value).encode(value.operand);
        // `- -1` must not become the comment `--1`, nor `-+1` one operator token.
        return value.explicit === true || /^[+\-*/<>=~!@#%^&|`?]/.test(operand)
          ? `${written} ${operand}`
          : `${written}${operand}`;
      }),
    precedence: (value) => (isSign(value) ? precedence.unary : precedence.other),
    ...refusalOf(prefixOperator),
  };

  const NotExpression: ExpressionMember<NotExpression, Expression> = {
    bExpr: false,
    decode: (cursor) =>
      Effect.gen(function* () {
        const not = yield* words.not.decode(cursor);
        const operand = yield* expect(atNot, not.next);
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
    ...refusalOf(words.not),
  };

  const BinaryExpression: InfixMember<BinaryExpression, Expression> = {
    bExpr: true,
    continuation: infix<Expression, OperatorUse>({
      binding: operatorBinding,
      operator: operatorUse,
      postfix: false,
      read: (start, left, found) =>
        Effect.map(expect(operandAt(operatorBinding(found.value) + 1), found.next), (right) =>
          built(
            "BinaryExpression",
            {
              _tag: "BinaryExpression",
              left: left.value,
              right: right.value,
              ...found.value,
            },
            start,
            right.next,
            [...left.nodes, ...right.nodes],
          ),
        ),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const written = yield* encodeOperator(value);
        const binding = operatorBinding(value);
        const left = yield* operandAt(leftOperand(binding)).encode(value.left);
        const right = yield* operandAt(binding + 1).encode(value.right);
        return `${left} ${written} ${right}`;
      }),
    precedence: operatorBinding,
  };

  const logicalOperator = alternatives(word<LogicalOperator>("AND"), word<LogicalOperator>("OR"));
  const LogicalExpression: InfixMember<LogicalExpression, Expression> = {
    bExpr: false,
    continuation: infix<Expression, LogicalOperator>({
      binding: (value) => logicalPrecedence[value],
      operator: logicalOperator,
      postfix: false,
      read: (start, left, found) =>
        Effect.map(expect(operandAt(logicalPrecedence[found.value] + 1), found.next), (right) =>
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
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (!Object.hasOwn(logicalPrecedence, value.operator)) {
          return yield* encodeError(`Unsupported logical operator: ${String(value.operator)}`);
        }
        const binding = logicalPrecedence[value.operator];
        const left = yield* operandAt(binding).encode(value.left);
        const right = yield* operandAt(binding + 1).encode(value.right);
        return `${left} ${value.operator} ${right}`;
      }),
    precedence: (value) => logicalPrecedence[value.operator],
  };

  const isTest = make<{ readonly negated: boolean; readonly test: IsExpression["test"] }>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const is = yield* words.is.decode(cursor);
        const not = yield* attempt(words.not, is.next);
        const test = yield* firstOf(
          [
            [words.null, "NULL"],
            [words.true, "TRUE"],
            [words.false, "FALSE"],
            [words.unknown, "UNKNOWN"],
          ],
          not?.next ?? is.next,
        );
        return test === undefined
          ? yield* Effect.fail(parseError(cursor, "IS"))
          : read(
              { negated: not !== undefined, test: test.value as IsExpression["test"] },
              test.next,
            );
      }),
    encode: unwritten,
  });
  const IsExpression: InfixMember<IsExpression, Expression> = {
    bExpr: false,
    continuation: infix<
      Expression,
      { readonly negated: boolean; readonly test: IsExpression["test"] }
    >({
      binding: () => precedence.is,
      operator: isTest,
      postfix: true,
      read: (start, left, found) =>
        Effect.succeed(
          built(
            "IsExpression",
            {
              _tag: "IsExpression",
              expression: left.value,
              negated: found.value.negated,
              test: found.value.test,
            },
            start,
            found.next,
            left.nodes,
          ),
        ),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (
          !["NULL", "TRUE", "FALSE", "UNKNOWN"].includes(value.test) ||
          !isBoolean(value.negated)
        ) {
          return yield* encodeError("Invalid IS test");
        }
        const operand = yield* atAboveIs.encode(value.expression);
        return `${operand} IS ${value.negated ? "NOT " : ""}${value.test}`;
      }),
    precedence: precedence.is,
  };

  /** `ISNULL` and `NOTNULL`: `IS NULL` and `IS NOT NULL`, written in one word. */
  const nullShorthand = make<boolean>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const found = yield* firstOf(
          [
            [words.isnull, "ISNULL"],
            [words.notnull, "NOTNULL"],
          ],
          cursor,
        );
        return found === undefined
          ? yield* Effect.fail(parseError(cursor, ["ISNULL", "NOTNULL"]))
          : read(found.value === "NOTNULL", found.next);
      }),
    encode: unwritten,
  });
  const NullTestShorthand: ExpressionForm<Expression> = {
    bExpr: false,
    continuation: infix<Expression, boolean>({
      binding: () => precedence.is,
      operator: nullShorthand,
      postfix: true,
      read: (start, left, found) =>
        Effect.succeed(
          built(
            "IsExpression",
            {
              _tag: "IsExpression",
              expression: left.value,
              negated: found.value,
              test: "NULL",
            },
            start,
            found.next,
            left.nodes,
          ),
        ),
    }),
    decode: undefined,
    encode: absurd,
    precedence: precedence.is,
  };

  const normalFormWord = (cursor: Cursor) =>
    firstOf(
      normalForms.map((form) => [keyword(form), form] as const),
      cursor,
    );
  const isNormalized = make<{
    readonly form?: NormalForm;
    readonly negated: boolean;
  }>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const is = yield* words.is.decode(cursor);
        const not = yield* attempt(words.not, is.next);
        const form = yield* normalFormWord(not?.next ?? is.next);
        const normalized = yield* attempt(words.normalized, form?.next ?? not?.next ?? is.next);
        return normalized === undefined
          ? yield* Effect.fail(parseError(cursor, "IS"))
          : read(
              {
                negated: not !== undefined,
                ...(form === undefined ? {} : { form: form.value as NormalForm }),
              },
              normalized.next,
            );
      }),
    encode: unwritten,
  });
  const NormalizedExpression: InfixMember<NormalizedExpression, Expression> = {
    bExpr: false,
    continuation: infix<Expression, { readonly form?: NormalForm; readonly negated: boolean }>({
      binding: () => precedence.is,
      operator: isNormalized,
      postfix: true,
      read: (start, left, found) =>
        Effect.succeed(
          built(
            "NormalizedExpression",
            {
              _tag: "NormalizedExpression",
              expression: left.value,
              ...(found.value.form === undefined ? {} : { form: found.value.form }),
              negated: found.value.negated,
            },
            start,
            found.next,
            left.nodes,
          ),
        ),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (
          !isBoolean(value.negated) ||
          (value.form !== undefined && !normalForms.includes(value.form))
        ) {
          return yield* encodeError("Invalid IS NORMALIZED");
        }
        const operand = yield* atAboveIs.encode(value.expression);
        return `${operand} IS ${value.negated ? "NOT " : ""}${value.form === undefined ? "" : `${value.form} `}NORMALIZED`;
      }),
    precedence: precedence.is,
  };

  const NormalizeCall: ExpressionMember<NormalizeCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const word = yield* words.normalize.decode(cursor);
        const open = yield* attempt(openParen, word.next);
        if (open === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        const operand = yield* expect(expression, open.next);
        const comma = yield* attempt(punctuation(","), operand.next);
        let form: Read<string> | undefined;
        if (comma !== undefined) {
          form = yield* normalFormWord(comma.next);
          if (form === undefined) {
            return yield* rejectAt(comma.next, normalForms.join(" or "));
          }
        }
        const close = yield* expect(closeParen, form?.next ?? operand.next);
        return built(
          "NormalizeCall",
          {
            _tag: "NormalizeCall",
            expression: operand.value,
            ...(form === undefined ? {} : { form: form.value as NormalForm }),
          },
          cursor,
          close.next,
          operand.nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (value.form !== undefined && !normalForms.includes(value.form)) {
          return yield* encodeError("Invalid NORMALIZE form");
        }
        const operand = yield* expression.encode(value.expression);
        return `NORMALIZE(${operand}${value.form === undefined ? "" : `, ${value.form}`})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(words.normalize),
  };

  // Any other word after IS [NOT] is an error here, after IsExpression gave way.
  const isDistinct = make<boolean>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const is = yield* words.is.decode(cursor);
        const not = yield* attempt(words.not, is.next);
        const after = not?.next ?? is.next;
        const distinct = yield* attempt(words.distinct, after);
        if (distinct === undefined) {
          return yield* rejectAt(after, "NULL, TRUE, FALSE or DISTINCT FROM after IS");
        }
        const from = yield* expect(words.from, distinct.next);
        return read(not !== undefined, from.next);
      }),
    encode: unwritten,
  });
  const DistinctExpression: InfixMember<DistinctExpression, Expression> = {
    bExpr: false,
    continuation: infix<Expression, boolean>({
      binding: () => precedence.is,
      operator: isDistinct,
      postfix: false,
      read: (start, left, found) =>
        Effect.map(expect(atAboveIs, found.next), (right) =>
          built(
            "DistinctExpression",
            {
              _tag: "DistinctExpression",
              left: left.value,
              negated: found.value,
              right: right.value,
            },
            start,
            right.next,
            [...left.nodes, ...right.nodes],
          ),
        ),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (!isBoolean(value.negated)) {
          return yield* encodeError("Invalid IS DISTINCT FROM");
        }
        const left = yield* atAboveIs.encode(value.left);
        const right = yield* atAboveIs.encode(value.right);
        return `${left} IS ${value.negated ? "NOT " : ""}DISTINCT FROM ${right}`;
      }),
    precedence: precedence.is,
  };

  /** `[NOT] word`: the word's value and whether NOT came first; nothing when absent. */
  const negatable = <A extends string>(choices: readonly (readonly [Codec<void>, A])[]) =>
    make<Negated<A>>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const not = yield* attempt(words.not, cursor);
          const found = yield* firstOf(choices, not?.next ?? cursor);
          return found === undefined
            ? yield* Effect.fail(
                parseError(
                  cursor,
                  choices.map(([, value]) => value),
                ),
              )
            : read({ negated: not !== undefined, value: found.value as A }, found.next);
        }),
      encode: unwritten,
    });
  const not = (negated: boolean) => (negated ? "NOT " : "");

  const BetweenExpression: InfixMember<BetweenExpression, Expression> = {
    bExpr: false,
    continuation: infix<Expression, Negated<"BETWEEN">>({
      binding: () => precedence.predicate,
      operator: negatable([[words.between, "BETWEEN"]]),
      postfix: false,
      read: (start, left, found) =>
        Effect.gen(function* () {
          const symmetric = yield* attempt(words.symmetric, found.next);
          const asymmetric =
            symmetric === undefined ? yield* attempt(words.asymmetric, found.next) : undefined;
          const low = yield* expect(
            atAbovePredicate,
            (symmetric ?? asymmetric)?.next ?? found.next,
          );
          const and = yield* expect(words.and, low.next);
          const high = yield* expect(atAbovePredicate, and.next);
          return built(
            "BetweenExpression",
            {
              _tag: "BetweenExpression",
              expression: left.value,
              high: high.value,
              low: low.value,
              negated: found.value.negated,
              ...(symmetric === undefined ? {} : { symmetric: true }),
            },
            start,
            high.next,
            [...left.nodes, ...low.nodes, ...high.nodes],
          );
        }),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operand = yield* atAbovePredicate.encode(value.expression);
        const low = yield* atAbovePredicate.encode(value.low);
        const high = yield* atAbovePredicate.encode(value.high);
        return `${operand} ${not(value.negated === true)}BETWEEN ${value.symmetric === true ? "SYMMETRIC " : ""}${low} AND ${high}`;
      }),
    precedence: precedence.predicate,
  };

  const InExpression: InfixMember<InExpression, Expression> = {
    bExpr: false,
    continuation: infix<Expression, Negated<"IN">>({
      binding: () => precedence.predicate,
      operator: negatable([[words.in, "IN"]]),
      postfix: true,
      read: (start, left, found) =>
        Effect.gen(function* () {
          // `IN (query)` is `InSubquery`, matched first.
          const open = yield* expect(openParen, found.next);
          const list = yield* decodeList(expression, open.next);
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
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operand = yield* atAbovePredicate.encode(value.expression);
        const list = yield* encodeList(expression, value.list, 1);
        return `${operand} ${not(value.negated === true)}IN (${list})`;
      }),
    precedence: precedence.predicate,
  };

  const similarTo = make<void>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const similar = yield* words.similar.decode(cursor);
        // Uncommitted: `SUBSTRING(s SIMILAR p ESCAPE e)` reads `SIMILAR` without `TO`.
        const to = yield* words.to.decode(similar.next);
        return read(undefined, to.next);
      }),
    encode: unwritten,
  });
  const PatternExpression: InfixMember<PatternExpression, Expression> = {
    bExpr: false,
    continuation: infix<Expression, Negated<PatternExpression["operator"]>>({
      binding: () => precedence.predicate,
      operator: negatable<PatternExpression["operator"]>([
        [words.like, "LIKE"],
        [words.ilike, "ILIKE"],
        [similarTo, "SIMILAR TO"],
      ]),
      postfix: false,
      read: (start, left, found) =>
        Effect.gen(function* () {
          const pattern = yield* expect(atAbovePredicate, found.next);
          const escapeWord = yield* attempt(words.escape, pattern.next);
          const escape = escapeWord && (yield* expect(atAbovePredicate, escapeWord.next));
          const end = escape ?? pattern;
          return built(
            "PatternExpression",
            {
              _tag: "PatternExpression",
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
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (
          value.operator !== "LIKE" &&
          value.operator !== "ILIKE" &&
          value.operator !== "SIMILAR TO"
        ) {
          return yield* encodeError(`Unknown pattern operator: ${String(value.operator)}`);
        }
        const operand = yield* atAbovePredicate.encode(value.expression);
        const pattern = yield* atAbovePredicate.encode(value.pattern);
        const escape =
          value.escape === undefined
            ? ""
            : ` ESCAPE ${yield* atAbovePredicate.encode(value.escape)}`;
        return `${operand} ${not(value.negated === true)}${value.operator} ${pattern}${escape}`;
      }),
    precedence: precedence.predicate,
  };

  const collationName = (cursor: Cursor) =>
    Effect.gen(function* () {
      const first = yield* expect(names.columnId, cursor);
      const separator = yield* attempt(dot, first.next);
      if (separator === undefined) {
        return read({ collation: first.value }, first.next);
      }
      const second = yield* expect(names.columnLabel, separator.next);
      return read({ collation: second.value, schema: first.value }, second.next);
    });
  const CollateExpression: InfixMember<CollateExpression, Expression> = {
    // b_expr has no COLLATE: after DEFAULT, COLLATE starts a column constraint.
    bExpr: false,
    continuation: infix<Expression, void>({
      binding: () => precedence.collate,
      operator: words.collate,
      postfix: true,
      read: (start, left, found) =>
        Effect.map(collationName(found.next), (name) =>
          built(
            "CollateExpression",
            { _tag: "CollateExpression", expression: left.value, ...name.value },
            start,
            name.next,
            left.nodes,
          ),
        ),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operand = yield* atCollate.encode(value.expression);
        const collation =
          value.schema === undefined
            ? yield* names.columnId.encode(value.collation)
            : `${yield* names.columnId.encode(value.schema)}.${yield* names.columnLabel.encode(value.collation)}`;
        return `${operand} COLLATE ${collation}`;
      }),
    precedence: precedence.collate,
  };

  const CaseExpression: ExpressionMember<CaseExpression, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const caseWord = yield* words.case.decode(cursor);
        const nodes: SourceNode[] = [];
        let next = caseWord.next;
        let operand: Expression | undefined;
        if ((yield* attempt(words.when, next)) === undefined) {
          const value = yield* expect(expression, next);
          operand = value.value;
          nodes.push(...value.nodes);
          next = value.next;
        }
        const branches: CaseBranch[] = [];
        while (true) {
          const when =
            branches.length === 0
              ? yield* expect(words.when, next)
              : yield* attempt(words.when, next);
          if (when === undefined) {
            break;
          }
          const condition = yield* expect(expression, when.next);
          const thenWord = yield* expect(words.thenKeyword, condition.next);
          const result = yield* expect(expression, thenWord.next);
          branches.push({ condition: condition.value, result: result.value });
          nodes.push(...condition.nodes, ...result.nodes);
          next = result.next;
        }
        const elseWord = yield* attempt(words.else, next);
        const otherwise = elseWord && (yield* expect(expression, elseWord.next));
        if (otherwise !== undefined) {
          nodes.push(...otherwise.nodes);
        }
        const end = yield* expect(words.end, (otherwise ?? elseWord ?? { next }).next);
        return built(
          "CaseExpression",
          {
            _tag: "CaseExpression",
            branches,
            ...(otherwise === undefined ? {} : { else: otherwise.value }),
            ...(operand === undefined ? {} : { operand }),
          },
          cursor,
          end.next,
          nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (!Array.isArray(value.branches) || value.branches.length === 0) {
          return yield* encodeError("CASE needs at least one WHEN");
        }
        const parts = ["CASE"];
        if (value.operand !== undefined) {
          parts.push(yield* expression.encode(value.operand));
        }
        for (const branch of value.branches) {
          parts.push(
            `WHEN ${yield* expression.encode(branch.condition)} THEN ${yield* expression.encode(branch.result)}`,
          );
        }
        if (value.else !== undefined) {
          parts.push(`ELSE ${yield* expression.encode(value.else)}`);
        }
        parts.push("END");
        return parts.join(" ");
      }),
    precedence: precedence.primary,
    ...refusalOf(words.case),
  };

  /**
   * The elements of an array constructor after its `[`, through the `]`: expressions, or arrays
   * written `[…]` (a multidimensional constructor), never both.
   */
  const arrayElements = (cursor: Cursor): Effect.Effect<Read<readonly Expression[]>, ParseError> =>
    Effect.gen(function* () {
      const empty = yield* attempt(closeBracket, cursor);
      if (empty !== undefined) {
        return read([], empty.next, []);
      }
      if ((yield* attempt(openBracket, cursor)) === undefined) {
        const list = yield* decodeList(expression, cursor);
        const close = yield* expect(closeBracket, list.next);
        return read(list.value, close.next, list.nodes);
      }
      const elements: Expression[] = [];
      const nodes: SourceNode[] = [];
      let next = cursor;
      while (true) {
        const open = yield* expect(openBracket, next);
        const body = yield* arrayElements(open.next);
        elements.push({ _tag: "ArrayExpression", elements: body.value, nested: true });
        nodes.push(...body.nodes);
        next = body.next;
        const separator = yield* attempt(comma, next);
        if (separator === undefined) {
          break;
        }
        next = separator.next;
      }
      const close = yield* expect(closeBracket, next);
      return read(elements, close.next, nodes);
    });

  const ArrayExpression: ExpressionMember<ArrayExpression, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const array = yield* words.array.decode(cursor);
        const open = yield* expect(openBracket, array.next);
        const body = yield* arrayElements(open.next);
        return built(
          "ArrayExpression",
          { _tag: "ArrayExpression", elements: body.value },
          cursor,
          body.next,
          body.nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const nested = value.elements?.map(
          (item) => (item as { nested?: unknown } | null)?.nested === true,
        );
        if (nested !== undefined && nested.some(Boolean) && !nested.every(Boolean)) {
          return yield* encodeError("The elements of an array are all arrays or none is");
        }
        const list = yield* encodeList(expression, value.elements, 0);
        return value.nested === true ? `[${list}]` : `ARRAY[${list}]`;
      }),
    precedence: precedence.primary,
    ...refusalOf(words.array),
  };

  /** `ROW(expression, …)` and `ROW()`: the explicit row constructor. */
  const RowExpression: ExpressionMember<RowExpression, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const row = yield* words.row.decode(cursor);
        const open = yield* expect(openParen, row.next);
        const empty = yield* attempt(closeParen, open.next);
        if (empty !== undefined) {
          return built(
            "RowExpression",
            { _tag: "RowExpression", elements: [] },
            cursor,
            empty.next,
            [],
          );
        }
        const list = yield* decodeList(rowItem, open.next);
        const close = yield* expect(closeParen, list.next);
        return built(
          "RowExpression",
          { _tag: "RowExpression", elements: list.value },
          cursor,
          close.next,
          list.nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (value.implicit === true) {
          return `(${yield* encodeList(expression, value.elements, 2)})`;
        }
        const list =
          value.elements.length === 0 ? "" : yield* encodeList(expression, value.elements, 1);
        return `ROW(${list})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(words.row),
  };

  /** `[[database.]schema.]table` as written before a column or a star. */
  const qualifier = (value: {
    readonly database?: string;
    readonly schema?: string;
    readonly table?: string;
  }): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const parts: string[] = [];
      for (const part of [value.database, value.schema, value.table]) {
        if (part !== undefined) {
          parts.push(
            parts.length === 0
              ? yield* names.columnId.encode(part)
              : yield* names.columnLabel.encode(part),
          );
        }
      }
      return parts.join(".");
    });

  /** `[[database.]schema.]table.*` at the cursor, when it is one. */
  const wholeRow = (cursor: Cursor): Effect.Effect<Read<Expression> | undefined, ParseError> =>
    Effect.map(decodeQualifiedStar(names, cursor, 3), (found) => {
      if (found === undefined) {
        return undefined;
      }
      const [table, schema, database] = [...found.value].reverse() as [string, string?, string?];
      return built(
        "WholeRowReference",
        {
          _tag: "WholeRowReference",
          ...(database === undefined ? {} : { database }),
          ...(schema === undefined ? {} : { schema }),
          table,
        },
        cursor,
        found.next,
        found.nodes,
      );
    });

  /**
   * `table.*` is read where an argument or a row element is, and as an operand only for `OLD.*` and
   * `NEW.*`, the rows of a trigger's `WHEN` condition.
   */
  const WholeRowReference: ExpressionMember<WholeRowReference, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.flatMap(wholeRow(cursor), (found) => {
        const row = found?.value;
        return found !== undefined &&
          row?._tag === "WholeRowReference" &&
          row.schema === undefined &&
          (row.table === "old" || row.table === "new")
          ? Effect.succeed(found)
          : Effect.fail(parseError(cursor, "expression"));
      }),
    encode: (value) => Effect.map(qualifier(value), (name) => `${name}.*`),
    precedence: precedence.primary,
    // Only the words `OLD` and `NEW` start it; a quoted name and unreadable trivia are left to the
    // decoder, which judges them.
    refuse: (cursor) => {
      const start = triviaStep(cursor);
      if (start instanceof ParseError || start.source[start.offset] === '"') {
        return undefined;
      }
      const end = scanWord(start.source, start.offset);
      const word = end === undefined ? undefined : start.source.slice(start.offset, end);
      return word?.toLowerCase() === "old" || word?.toLowerCase() === "new"
        ? undefined
        : parseError(cursor, "expression");
    },
  };
  /** A list item: a whole-row reference, else an expression. */
  const rowItem: Codec<Expression> = make<Expression>({
    decode: (cursor) =>
      Effect.flatMap(wholeRow(cursor), (found) =>
        found === undefined ? expression.decode(cursor) : Effect.succeed(found),
      ),
    encode: expression.encode,
  });

  const ColumnReference: ExpressionMember<ColumnReference, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const first = yield* names.columnId.decode(cursor);
        const parts = [first.value];
        // The name tokens are the node's children, so rename can find every use of a name.
        const tokens: SourceNode[] = [...first.nodes];
        let next = first.next;
        while (true) {
          const separator = yield* attempt(dot, next);
          if (separator === undefined) {
            break;
          }
          // `t.*` is a result column, which the query reads.
          if ((yield* attempt(star, separator.next)) !== undefined) {
            return yield* Effect.fail(parseError(cursor, "expression"));
          }
          if (parts.length === 4) {
            return yield* rejectAt(
              next,
              "end of column reference (at most database.schema.table.column)",
            );
          }
          const part = yield* expect(names.columnLabel, separator.next);
          parts.push(part.value);
          tokens.push(...part.nodes);
          next = part.next;
        }
        const [column, table, schema, database] = parts.reverse() as [
          string,
          string?,
          string?,
          string?,
        ];
        return yield* indirection(
          cursor,
          built(
            "ColumnReference",
            {
              _tag: "ColumnReference",
              column,
              ...(database === undefined ? {} : { database }),
              ...(schema === undefined ? {} : { schema }),
              ...(table === undefined ? {} : { table }),
            },
            cursor,
            next,
            tokens,
          ),
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (value.schema !== undefined && value.table === undefined) {
          return yield* encodeError("A column reference with a schema needs a table");
        }
        if (value.database !== undefined && value.schema === undefined) {
          return yield* encodeError("A column reference with a database needs a schema");
        }
        if (value.table === undefined) {
          return yield* names.columnId.encode(value.column);
        }
        const prefix = yield* qualifier(value);
        return `${prefix}.${yield* names.columnLabel.encode(value.column)}`;
      }),
    precedence: precedence.primary,
    ...refusalOf(names.columnId),
  };

  const ParenthesizedExpression: ExpressionForm<Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* openParen.decode(cursor);
        const inner = yield* expect(rowItem, open.next);
        const separator = yield* attempt(comma, inner.next);
        if (separator === undefined && inner.value._tag === "WholeRowReference") {
          return yield* rejectAt(
            open.next,
            "an expression (t.* is read as an argument or a row element)",
          );
        }
        if (separator !== undefined) {
          // `(a, b)`: the implicit row constructor, which takes no indirection.
          const rest = yield* decodeList(rowItem, separator.next);
          const end = yield* expect(closeParen, rest.next);
          return built(
            "RowExpression",
            { _tag: "RowExpression", elements: [inner.value, ...rest.value], implicit: true },
            cursor,
            end.next,
            [...inner.nodes, ...rest.nodes],
          );
        }
        const close = yield* expect(closeParen, inner.next);
        return yield* indirection(cursor, read(inner.value, close.next, inner.nodes));
      }),
    encode: absurd,
    precedence: precedence.primary,
    ...refusalOf(openParen),
  };

  /** `SUBSTRING(a, b)` and `OVERLAY(a, b, c)`: a call of the function with that name. */
  const plainCall = (
    name: "overlay" | "substring",
    cursor: Cursor,
    open: Cursor,
  ): Effect.Effect<Read<Expression>, ParseError> =>
    Effect.gen(function* () {
      const empty = yield* attempt(closeParen, open);
      const list = empty === undefined ? yield* callArguments(open, false) : undefined;
      const close = list && (yield* expect(closeParen, list.next));
      return built(
        "FunctionCall",
        { _tag: "FunctionCall", arguments: list?.value ?? [], name },
        cursor,
        close?.next ?? empty!.next,
        list?.nodes ?? [],
      );
    });

  const PositionCall: ExpressionMember<PositionCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(words.position, cursor);
        const substring = yield* expect(restricted, open.next);
        const inWord = yield* expect(words.in, substring.next);
        const string = yield* expect(restricted, inWord.next);
        return yield* closed(
          { _tag: "PositionCall" as const, string: string.value, substring: substring.value },
          "PositionCall",
          cursor,
          string,
          [substring, string],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const substring = yield* restricted.encode(value.substring);
        return `POSITION(${substring} IN ${yield* restricted.encode(value.string)})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(words.position),
  };

  const SubstringCall: ExpressionMember<SubstringCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(words.substring, cursor);
        const string = yield* attempt(expression, open.next);
        const from = string && (yield* attempt(words.from, string.next));
        const length = string && (yield* attempt(words.for, string.next));
        const similar = string && (yield* attempt(words.similar, string.next));
        if (string === undefined || (from ?? length ?? similar) === undefined) {
          return yield* plainCall("substring", cursor, open.next);
        }
        if (similar !== undefined) {
          const pattern = yield* expect(expression, similar.next);
          const escape = yield* expect(words.escape, pattern.next);
          const escaped = yield* expect(expression, escape.next);
          return yield* closed(
            {
              _tag: "SubstringCall" as const,
              escape: escaped.value,
              pattern: pattern.value,
              string: string.value,
            },
            "SubstringCall",
            cursor,
            escaped,
            [string, pattern, escaped],
          );
        }
        // `FROM a [FOR b]` or `FOR b [FROM a]`: the second part is optional.
        const first = yield* expect(expression, (from ?? length)!.next);
        const otherWord = yield* attempt(from === undefined ? words.from : words.for, first.next);
        const second = otherWord && (yield* expect(expression, otherWord.next));
        const [start, count] = from === undefined ? [second, first] : [first, second];
        return yield* closed(
          {
            _tag: "SubstringCall" as const,
            ...(count === undefined ? {} : { for: count.value }),
            ...(from === undefined && second !== undefined ? { forFirst: true as const } : {}),
            ...(start === undefined ? {} : { from: start.value }),
            string: string.value,
          },
          "SubstringCall",
          cursor,
          second ?? first,
          [string, first, ...(second === undefined ? [] : [second])],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const string = yield* expression.encode(value.string);
        const part = (word: string, operand: Expression | undefined) =>
          operand === undefined
            ? Effect.succeed(undefined)
            : Effect.map(expression.encode(operand), (sql) => `${word} ${sql}`);
        if (value.pattern !== undefined || value.escape !== undefined) {
          if (
            value.pattern === undefined ||
            value.escape === undefined ||
            value.from !== undefined ||
            value.for !== undefined
          ) {
            return yield* encodeError("SUBSTRING SIMILAR takes a pattern and an escape only");
          }
          const pattern = yield* expression.encode(value.pattern);
          return `SUBSTRING(${string} SIMILAR ${pattern} ESCAPE ${yield* expression.encode(value.escape)})`;
        }
        if (value.from === undefined && value.for === undefined) {
          return yield* encodeError("SUBSTRING takes FROM, FOR or both");
        }
        const from = yield* part("FROM", value.from);
        const length = yield* part("FOR", value.for);
        const parts = value.forFirst === true ? [length, from] : [from, length];
        return `SUBSTRING(${[string, ...parts.filter((item) => item !== undefined)].join(" ")})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(words.substring),
  };

  const trimWords = trimSides.map((name) => [keyword(name), name] as const);
  const TrimCall: ExpressionMember<TrimCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(words.trim, cursor);
        const side = yield* firstOf(trimWords, open.next);
        const start = side?.next ?? open.next;
        const fromWord = yield* attempt(words.from, start);
        const head = fromWord === undefined ? yield* expect(expression, start) : undefined;
        const characters = head && (yield* attempt(words.from, head.next));
        const separator =
          head && characters === undefined ? yield* attempt(comma, head.next) : undefined;
        // The list follows `FROM` or the first argument's comma; `a FROM list` takes `a` as characters.
        const begin = fromWord ?? characters ?? separator;
        const list = begin && (yield* decodeList(expression, begin.next));
        const written = characters === undefined && fromWord === undefined;
        return yield* closed(
          {
            _tag: "TrimCall" as const,
            arguments: written ? [head!.value, ...(list?.value ?? [])] : list!.value,
            ...(characters === undefined ? {} : { characters: head!.value }),
            ...(fromWord === undefined ? {} : { from: true as const }),
            ...(side === undefined ? {} : { side: side.value as NonNullable<TrimCall["side"]> }),
          },
          "TrimCall",
          cursor,
          list ?? head!,
          [...(head === undefined ? [] : [head]), ...(list === undefined ? [] : [list])],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (value.side !== undefined && !trimSides.includes(value.side)) {
          return yield* encodeError(`Unknown TRIM side: ${String(value.side)}`);
        }
        if (value.characters !== undefined && value.from !== undefined) {
          return yield* encodeError("TRIM writes FROM after its characters, not twice");
        }
        const side = value.side === undefined ? "" : `${value.side} `;
        const list = yield* encodeList(expression, value.arguments, 1);
        if (value.characters !== undefined) {
          return `TRIM(${side}${yield* expression.encode(value.characters)} FROM ${list})`;
        }
        return `TRIM(${side}${value.from === undefined ? "" : "FROM "}${list})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(words.trim),
  };

  const OverlayCall: ExpressionMember<OverlayCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(words.overlay, cursor);
        const string = yield* attempt(expression, open.next);
        const placingWord = string && (yield* attempt(words.placing, string.next));
        if (string === undefined || placingWord === undefined) {
          return yield* plainCall("overlay", cursor, open.next);
        }
        const placing = yield* expect(expression, placingWord.next);
        const from = yield* expect(words.from, placing.next);
        const start = yield* expect(expression, from.next);
        const forWord = yield* attempt(words.for, start.next);
        const count = forWord && (yield* expect(expression, forWord.next));
        return yield* closed(
          {
            _tag: "OverlayCall" as const,
            ...(count === undefined ? {} : { for: count.value }),
            from: start.value,
            placing: placing.value,
            string: string.value,
          },
          "OverlayCall",
          cursor,
          count ?? start,
          [string, placing, start, ...(count === undefined ? [] : [count])],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const string = yield* expression.encode(value.string);
        const placing = yield* expression.encode(value.placing);
        const from = yield* expression.encode(value.from);
        const count = value.for === undefined ? "" : ` FOR ${yield* expression.encode(value.for)}`;
        return `OVERLAY(${string} PLACING ${placing} FROM ${from}${count})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(words.overlay),
  };

  const CollationFor: ExpressionMember<CollationFor, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const word = yield* words.collation.decode(cursor);
        const forWord = yield* attempt(words.for, word.next);
        const open = forWord && (yield* attempt(openParen, forWord.next));
        if (open === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        const operand = yield* expect(expression, open.next);
        return yield* closed(
          { _tag: "CollationFor" as const, expression: operand.value },
          "CollationFor",
          cursor,
          operand,
          [operand],
        );
      }),
    encode: (value) =>
      Effect.map(expression.encode(value.expression), (operand) => `COLLATION FOR (${operand})`),
    precedence: precedence.primary,
    ...refusalOf(words.collation),
  };

  /** An `EXTRACT` field: a key word, a bare name that is no key word, a quoted name or a string. */
  const extractField = (cursor: Cursor): Effect.Effect<Read<string>, ParseError> =>
    Effect.gen(function* () {
      const text = yield* attempt(stringValue, cursor);
      if (text !== undefined) {
        return text;
      }
      const start = yield* tokenStart(cursor);
      const name = yield* expect(names.columnLabel, cursor);
      const bare = start.source[start.offset] !== '"';
      const lower = lowercaseAscii(name.value);
      const keywordLike =
        postgresLexicon.reserved.has(lower) ||
        postgresLexicon.columnName.has(lower) ||
        postgresLexicon.typeFunctionName.has(lower) ||
        postgresLexicon.unreserved.has(lower);
      if (bare && keywordLike && !extractKeywords.includes(uppercaseAscii(lower))) {
        return yield* rejectAt(cursor, "a field name (EXTRACT takes a name that is no key word)");
      }
      return read(name.value, name.next, name.nodes);
    });
  const ExtractCall: ExpressionMember<ExtractCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(words.extract, cursor);
        const field = yield* extractField(open.next);
        const from = yield* expect(words.from, field.next);
        const source = yield* expect(expression, from.next);
        return yield* closed(
          { _tag: "ExtractCall" as const, field: field.value, source: source.value },
          "ExtractCall",
          cursor,
          source,
          [source],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (typeof value.field !== "string") {
          return yield* encodeError("An EXTRACT field is text");
        }
        const upper = uppercaseAscii(value.field);
        const field =
          extractKeywords.includes(upper) && value.field === lowercaseAscii(value.field)
            ? upper
            : yield* stringValue.encode(value.field);
        return `EXTRACT(${field} FROM ${yield* expression.encode(value.source)})`;
      }),
    precedence: precedence.primary,
    ...refusalOf(words.extract),
  };

  const GroupingCall: ExpressionMember<GroupingCall, Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* opened(words.grouping, cursor);
        const list = yield* decodeList(expression, open.next);
        return yield* closed(
          { _tag: "GroupingCall" as const, arguments: list.value },
          "GroupingCall",
          cursor,
          list,
          [list],
        );
      }),
    encode: (value) =>
      Effect.map(encodeList(expression, value.arguments, 1), (list) => `GROUPING(${list})`),
    precedence: precedence.primary,
    ...refusalOf(words.grouping),
  };

  // `word(` where `word` is a COL_NAME_KEYWORD with special syntax (EXTRACT, POSITION,
  // SUBSTRING, TRIM, ROW…), or ANY/ALL/SOME: rejected before the column reference reads the word.
  /** The special-syntax word at the cursor and where it ends, or `undefined`. */
  const specialWord = (
    cursor: Cursor,
  ): { readonly end: number; readonly name: string } | undefined => {
    const end = scanWord(cursor.source, cursor.offset);
    const name = end === undefined ? "" : lowercaseAscii(cursor.source.slice(cursor.offset, end));
    const special = lexical.columnNameKeywords.has(name) || ["all", "any", "some"].includes(name);
    return end === undefined || !special ? undefined : { end, name };
  };
  const SpecialSyntax: ExpressionForm<Expression> = {
    bExpr: true,
    decode: (cursor) =>
      Effect.gen(function* () {
        const word = specialWord(cursor);
        if (word === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        const { end, name } = word;
        const open = yield* attempt(openParen, { ...cursor, offset: end });
        if (open === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        const what = ["all", "any", "some"].includes(name)
          ? "ANY, ALL and SOME outside `expr op ANY | SOME | ALL (…)`"
          : `the ${uppercaseAscii(name)}(…) syntax`;
        const expected =
          name === "merge_action"
            ? "an expression (PostgreSQL: MERGE_ACTION() can only be used in the RETURNING list of a MERGE)"
            : name === "treat"
              ? "TREAT(expression AS type) (PostgreSQL: TREAT is not a function name)"
              : unsupported(what);
        return yield* Effect.fail(parseError(cursor, expected, true));
      }),
    encode: absurd,
    precedence: precedence.primary,
    refuse: (cursor) =>
      specialWord(cursor) === undefined ? parseError(cursor, "expression") : undefined,
  };

  // `AT TIME ZONE` and `AT LOCAL` bind at AT: the left operand is written at that level, the
  // right one above it (`gram.y`: `a_expr AT TIME ZONE a_expr %prec AT`).
  const atOperand = at(precedence.at);
  const aboveAt = at(precedence.at + 1);
  const atTimeZoneOperator = make<void>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const atWord = yield* words.at.decode(cursor);
        const time = yield* words.time.decode(atWord.next);
        const zone = yield* words.zone.decode(time.next);
        return read(undefined, zone.next);
      }),
    encode: unwritten,
  });
  const atLocalOperator = make<void>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const atWord = yield* words.at.decode(cursor);
        const local = yield* words.local.decode(atWord.next);
        return read(undefined, local.next);
      }),
    encode: unwritten,
  });
  const AtTimeZone: InfixMember<AtTimeZone, Expression> = {
    bExpr: false,
    continuation: infix<Expression, void>({
      binding: () => precedence.at,
      operator: atTimeZoneOperator,
      postfix: false,
      read: (start, left, found) =>
        Effect.map(expect(aboveAt, found.next), (zone) =>
          built(
            "AtTimeZone",
            { _tag: "AtTimeZone", expression: left.value, zone: zone.value },
            start,
            zone.next,
            [...left.nodes, ...zone.nodes],
          ),
        ),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operand = yield* atOperand.encode(value.expression);
        return `${operand} AT TIME ZONE ${yield* aboveAt.encode(value.zone)}`;
      }),
    precedence: precedence.at,
  };
  const AtLocal: InfixMember<AtLocal, Expression> = {
    bExpr: false,
    continuation: infix<Expression, void>({
      binding: () => precedence.at,
      operator: atLocalOperator,
      postfix: true,
      read: (start, left, found) =>
        Effect.succeed(
          built("AtLocal", { _tag: "AtLocal", expression: left.value }, start, found.next, [
            ...left.nodes,
          ]),
        ),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.map(atOperand.encode(value.expression), (operand) => `${operand} AT LOCAL`),
    precedence: precedence.at,
  };

  // `row OVERLAPS row`: each side is a row of two values, `ROW(a, b)` or `(a, b)`.
  const atPrimary = at(precedence.primary);
  const overlapsSide = (
    side: Read<Expression>,
    where: "left" | "right",
    position: Cursor,
  ): Effect.Effect<RowExpression, ParseError> =>
    side.value._tag === "RowExpression" && side.value.elements.length === 2
      ? Effect.succeed(side.value)
      : rejectAt(
          position,
          side.value._tag === "RowExpression"
            ? `two values on the ${where} side of OVERLAPS (PostgreSQL: wrong number of parameters on ${where} side of OVERLAPS expression)`
            : "a row constructor on both sides of OVERLAPS",
        );
  const OverlapsExpression: InfixMember<OverlapsExpression, Expression> = {
    bExpr: false,
    continuation: infix<Expression, void>({
      binding: () => precedence.predicate,
      operator: words.overlaps,
      postfix: true,
      read: (start, left, found) =>
        Effect.gen(function* () {
          const leftRow = yield* overlapsSide(left, "left", left.next);
          const right = yield* expect(atPrimary, found.next);
          const rightRow = yield* overlapsSide(right, "right", found.next);
          return built(
            "OverlapsExpression",
            { _tag: "OverlapsExpression", left: leftRow, right: rightRow },
            start,
            right.next,
            [...left.nodes, ...right.nodes],
          );
        }),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        for (const side of [value.left, value.right]) {
          if (side?._tag !== "RowExpression" || side.elements.length !== 2) {
            return yield* encodeError("OVERLAPS takes a row of two values on each side");
          }
        }
        const left = yield* atPrimary.encode(value.left);
        return `${left} OVERLAPS ${yield* atPrimary.encode(value.right)}`;
      }),
    precedence: precedence.predicate,
  };
  const json = jsonMembers({
    at,
    callArgument,
    callTail,
    encodeCallTail,
    encodeTerms,
    expression,
    names,
    orderByClause,
    query,
    typeName,
  });
  const xml = xmlMembers({ at, expression, names, typeName });
  // Key order is decoding order. Groups separated by a blank line are ordered; forms within a
  // group exclude one another, so their order does not matter.
  return {
    ...subqueries,

    BitStringLiteral,
    BooleanLiteral,
    NullLiteral,
    NumericLiteral,
    ParameterReference,
    StringLiteral,

    // Before the function call, the special syntax and the column reference that its type word
    // could start: `date '…'`, `numeric(10, 2) '…'`.
    TypedLiteral,

    ArrayExpression,
    CaseExpression,
    CastExpression,
    ConditionalExpression,

    // Before the function call, which would read `treat(` as a call.
    TreatExpression,

    // Before the function call and the special syntax, which refuse `normalize(`.
    NormalizeCall,

    // Before the function call and the special syntax, which refuse their key words.
    CollationFor,
    ExtractCall,
    GroupingCall,
    OverlayCall,
    PositionCall,
    SubstringCall,
    TrimCall,

    // Before the function call and the special syntax, which refuse their key words.
    JsonArrayAggCall: json.JsonArrayAggCall,
    JsonArrayCall: json.JsonArrayCall,
    JsonExistsCall: json.JsonExistsCall,
    JsonObjectAggCall: json.JsonObjectAggCall,
    JsonObjectCall: json.JsonObjectCall,
    JsonParseCall: json.JsonParseCall,
    JsonQueryCall: json.JsonQueryCall,
    JsonScalarCall: json.JsonScalarCall,
    JsonSerializeCall: json.JsonSerializeCall,
    JsonValueCall: json.JsonValueCall,

    // Before the function call and the special syntax, which refuse their key words.
    XmlConcatCall: xml.XmlConcatCall,
    XmlElementCall: xml.XmlElementCall,
    XmlExistsCall: xml.XmlExistsCall,
    XmlForestCall: xml.XmlForestCall,
    XmlParseCall: xml.XmlParseCall,
    XmlPiCall: xml.XmlPiCall,
    XmlRootCall: xml.XmlRootCall,
    XmlSerializeCall: xml.XmlSerializeCall,

    // Written only: the query form of `JSON_ARRAY` is read by `JsonArrayCall`.
    JsonArraySubquery: json.JsonArraySubquery,

    // Before the function call, which would read `OPERATOR(` as a call.
    UnaryExpression,

    FunctionCall,
    NotExpression,
    // Before the special syntax, which refuses the word `ROW`.
    RowExpression,

    // After the function call: `current_schema()` is a call.
    SqlValueFunction,

    // Before the special syntax, which refuses it.
    MergeActionCall,

    // After the forms that read `COALESCE(`… and before the column reference.
    SpecialSyntax,

    ColumnReference,
    ParenthesizedExpression,

    // Written only: a column, a parameter or a parenthesized expression reads its indirection, and
    // an argument or a row element reads a whole-row reference.
    CallArgument,
    FieldSelection,
    SubscriptExpression,
    WholeRowReference,

    // Infix continuations; `CastExpression` (`::`) is matched with the group above.
    AtLocal,
    AtTimeZone,
    CollateExpression,

    // `IS [NOT] NULL | TRUE | FALSE` gives way to DISTINCT FROM, which rejects any other word.
    IsDocumentExpression: xml.IsDocumentExpression,
    IsExpression,
    IsJsonExpression: json.IsJsonExpression,
    NormalizedExpression,

    DistinctExpression,
    NullTestShorthand,

    BetweenExpression,
    BinaryExpression,
    InExpression,
    LogicalExpression,
    OverlapsExpression,
    PatternExpression,
  };
};
