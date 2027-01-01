import { Effect } from "effect";

import {
  absurd,
  alternatives,
  attempt,
  built,
  encodeError,
  expect,
  infix,
  located,
  make,
  parseError,
  read,
  rejectedOperator,
  transform,
} from "@uncutsql/codec";
import type {
  Codec,
  Cursor,
  EncodeError,
  ExpressionContext,
  ExpressionForm,
  ExpressionMember,
  ExpressionMembers,
  InfixMember,
  ParseError,
  Read,
  SourceNode,
  SubqueryMembers,
} from "@uncutsql/codec";

import { identifierCharacter } from "../../lexer/characters.ts";
import { nameToken } from "../../lexer/identifier.ts";
import type { MysqlLexicon } from "../../lexer/lexicon.ts";
import type { MysqlNames } from "../lexical.ts";
import type { MysqlSyntax } from "../syntax.ts";
import type { CastType } from "./cast-type.ts";
import { binaryPrecedence, logicalPrecedence, precedence } from "./precedence.ts";
import type { BinaryOperator, LogicalOperator } from "./precedence.ts";
import { fspKeywordFunctions, keywordFunctions, typedLiteralTypes } from "./types.ts";
import type {
  BetweenExpression,
  BinaryExpression,
  BooleanLiteral,
  CaseBranch,
  CaseExpression,
  CastExpression,
  CollateExpression,
  ColumnReference,
  Expression,
  FunctionCall,
  InExpression,
  IsExpression,
  KeywordFunction,
  LikeExpression,
  LogicalExpression,
  NotExpression,
  NullLiteral,
  NumericLiteral,
  StringLiteral,
  TypedLiteral,
  UnaryExpression,
} from "./types.ts";

/** What the members read tokens, names and cast types with: the grammar's own codecs and lexicon. */
export interface ExpressionLexical {
  readonly castType: Codec<CastType>;
  readonly lexicon: MysqlLexicon;
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/** The members of MySQL's expression, under the tag of the node each one writes. */
export interface MysqlExpressionMembers {
  readonly BetweenExpression: InfixMember<BetweenExpression, Expression>;
  readonly BinaryExpression: InfixMember<BinaryExpression, Expression>;
  readonly BooleanLiteral: ExpressionMember<BooleanLiteral, Expression>;
  readonly CaseExpression: ExpressionMember<CaseExpression, Expression>;
  readonly CastExpression: ExpressionMember<CastExpression, Expression>;
  readonly CollateExpression: InfixMember<CollateExpression, Expression>;
  readonly ColumnReference: ExpressionMember<ColumnReference, Expression>;
  readonly FunctionCall: ExpressionMember<FunctionCall, Expression>;
  readonly InExpression: InfixMember<InExpression, Expression>;
  readonly IsExpression: InfixMember<IsExpression, Expression>;
  readonly KeywordFunction: ExpressionMember<KeywordFunction, Expression>;
  readonly LikeExpression: InfixMember<LikeExpression, Expression>;
  readonly LogicalExpression: InfixMember<LogicalExpression, Expression>;
  readonly NotExpression: ExpressionMember<NotExpression, Expression>;
  readonly NullLiteral: ExpressionMember<NullLiteral, Expression>;
  readonly NumericLiteral: ExpressionMember<NumericLiteral, Expression>;
  readonly ParenthesizedExpression: ExpressionForm<Expression>;
  readonly StringLiteral: ExpressionMember<StringLiteral, Expression>;
  readonly TypedLiteral: ExpressionMember<TypedLiteral, Expression>;
  readonly UnaryExpression: ExpressionMember<UnaryExpression, Expression>;
}

/** The committed errors of the out-of-scope expression forms. */
const unsupportedMessages = Object.freeze({
  binary: "the BINARY operator is not supported: use CAST(… AS BINARY)",
  convert: "CONVERT is not supported: use CAST(… AS …)",
  exists: "subqueries (EXISTS) are not supported",
  extract: "EXTRACT is not supported",
  interval: "INTERVAL expressions are not supported",
  match: "MATCH … AGAINST is not supported",
  memberOf: "MEMBER OF is not supported",
  parameter: "parameters (?) are not supported",
  position: "POSITION … IN is not supported: use LOCATE(substring, string)",
  regexp: "REGEXP and RLIKE are not supported",
  row: "row constructors are not supported",
  soundsLike: "SOUNDS LIKE is not supported",
  subquery: "subqueries are not supported",
  window: "window functions are not supported",
} as const);

const from = (name: string) => `${name}(… FROM …) is not supported`;
const using = (name: string) => `${name}(… USING …) is not supported`;

/**
 * Reserved words that name built-in functions: `IF(a, b, c)`, `LEFT(s, 2)`. Other reserved words
 * never start a call.
 */
const reservedFunctionNames: ReadonlySet<string> = new Set([
  "CHAR",
  "DATABASE",
  "IF",
  "INSERT",
  "LEFT",
  "MOD",
  "REPEAT",
  "REPLACE",
  "RIGHT",
  "SCHEMA",
]);

/** Reserved window function names: `name(` is rejected. */
const windowFunctionNames: ReadonlySet<string> = new Set([
  "CUME_DIST",
  "DENSE_RANK",
  "FIRST_VALUE",
  "LAG",
  "LAST_VALUE",
  "LEAD",
  "NTH_VALUE",
  "NTILE",
  "PERCENT_RANK",
  "RANK",
  "ROW_NUMBER",
]);

/** Words that start an out-of-scope form, whether `(` follows (`true`) or not (`false`). */
const rejectedWords: ReadonlyMap<string, readonly [boolean, string]> = new Map([
  ["BINARY", [false, unsupportedMessages.binary]],
  ["CONVERT", [false, unsupportedMessages.convert]],
  ["EXTRACT", [true, unsupportedMessages.extract]],
  ["INTERVAL", [false, unsupportedMessages.interval]],
  ["MATCH", [false, unsupportedMessages.match]],
  ["POSITION", [true, unsupportedMessages.position]],
  ["ROW", [true, unsupportedMessages.row]],
  ...[...windowFunctionNames].map(
    (name) => [name, [true, unsupportedMessages.window]] as [string, readonly [boolean, string]],
  ),
]);

/** The tokens and keywords of the expression, built once per syntax record. */
const expressionTokens = ({ keyword, operator, punctuation }: MysqlSyntax) => ({
  closeParen: punctuation(")"),
  comma: punctuation(","),
  dot: punctuation("."),
  openParen: punctuation("("),
  star: operator("*"),
  words: expressionWords(keyword),
});

const expressionWords = (keyword: MysqlSyntax["keyword"]) => ({
  and: keyword("AND"),
  as: keyword("AS"),
  between: keyword("BETWEEN"),
  both: keyword("BOTH"),
  case: keyword("CASE"),
  collate: keyword("COLLATE"),
  distinct: keyword("DISTINCT"),
  else: keyword("ELSE"),
  end: keyword("END"),
  escape: keyword("ESCAPE"),
  exists: keyword("EXISTS"),
  false: keyword("FALSE"),
  from: keyword("FROM"),
  in: keyword("IN"),
  is: keyword("IS"),
  leading: keyword("LEADING"),
  like: keyword("LIKE"),
  member: keyword("MEMBER"),
  not: keyword("NOT"),
  null: keyword("NULL"),
  over: keyword("OVER"),
  regexp: keyword("REGEXP"),
  rlike: keyword("RLIKE"),
  select: keyword("SELECT"),
  sounds: keyword("SOUNDS"),
  table: keyword("TABLE"),
  thenKeyword: keyword("THEN"),
  trailing: keyword("TRAILING"),
  true: keyword("TRUE"),
  unknown: keyword("UNKNOWN"),
  using: keyword("USING"),
  values: keyword("VALUES"),
  when: keyword("WHEN"),
  with: keyword("WITH"),
});

/** One of `codecs`, tried in order; `undefined` when none matches. */
const firstOf = <A extends string>(
  codecs: readonly (readonly [Codec<void>, A])[],
  cursor: Cursor,
): Effect.Effect<Read<A> | undefined, ParseError> =>
  Effect.gen(function* () {
    for (const [codec, value] of codecs) {
      const found = yield* attempt(codec, cursor);
      if (found !== undefined) {
        return read(value, found.next, found.nodes);
      }
    }
    return undefined;
  });

/** A keyword codec whose value is `value`, written as the keyword. */
const word = <A extends string>(keyword: MysqlSyntax["keyword"], value: A): Codec<A> =>
  transform(keyword(value), { decode: () => value, encode: () => undefined });

/** Expressions separated by commas, at least one; every item after a comma is required. */
const decodeList = (
  comma: Codec<void>,
  item: Codec<Expression>,
  cursor: Cursor,
): Effect.Effect<Read<readonly Expression[]>, ParseError> =>
  Effect.gen(function* () {
    const values: Expression[] = [];
    const nodes: SourceNode[] = [];
    let next = cursor;
    while (true) {
      const value = yield* expect(item, next);
      values.push(value.value);
      nodes.push(...value.nodes);
      next = value.next;
      const separator = yield* attempt(comma, next);
      if (separator === undefined) {
        return read(values, next, nodes);
      }
      next = separator.next;
    }
  });

const encodeList = (
  item: Codec<Expression>,
  values: unknown,
  minimum: number,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (!Array.isArray(values) || values.length < minimum) {
      return yield* encodeError(`Expected at least ${minimum} expressions`);
    }
    const parts: string[] = [];
    for (const value of values as readonly Expression[]) {
      parts.push(yield* item.encode(value));
    }
    return parts.join(", ");
  });

/** The encoder of an operator codec: operators are written by the member of their node. */
const unwritten = (): Effect.Effect<never, EncodeError> =>
  encodeError("An operator is written by the member of its node");

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";

/** The upper-case word at `offset`, or `undefined`. */
const wordAt = (source: string, offset: number): string | undefined => {
  if (!/^[A-Za-z_]$/.test(source[offset] ?? "")) {
    return undefined;
  }
  let end = offset + 1;
  while (identifierCharacter.test(source[end] ?? "")) {
    end++;
  }
  return source.slice(offset, end).toUpperCase();
};

/** An operator word, and whether NOT came before it. */
interface Negated<A extends string> {
  readonly negated: boolean;
  readonly value: A;
}

/** `[NOT] word`: the word's value and whether NOT came first; nothing when absent. */
const negatable = <A extends string>(
  notWord: Codec<void>,
  choices: readonly (readonly [Codec<void>, A])[],
) =>
  make<Negated<A>>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const not = yield* attempt(notWord, cursor);
        const found = yield* firstOf(choices, not?.next ?? cursor);
        return found === undefined
          ? yield* Effect.fail(
              parseError(
                cursor,
                choices.map(([, value]) => value),
              ),
            )
          : read({ negated: not !== undefined, value: found.value }, found.next);
      }),
    encode: unwritten,
  });

const not = (negated: boolean) => (negated ? "NOT " : "");

/** A primary form that only rejects: a committed error when `found` gives a message. */
const primaryRejection = (
  tokenStart: MysqlSyntax["tokenStart"],
  found: (cursor: Cursor) => Effect.Effect<string | undefined, ParseError>,
): ExpressionForm<Expression> => ({
  decode: (cursor) =>
    Effect.gen(function* () {
      const message = yield* found(cursor);
      return yield* Effect.fail(
        message === undefined
          ? parseError(cursor, "expression")
          : parseError(yield* tokenStart(cursor), message, true),
      );
    }),
  encode: absurd,
  precedence: precedence.primary,
});

/**
 * The default subquery record, read with the tokens of `syntax`: `EXISTS (…)` and every query
 * start are rejected.
 */
export const rejectedSubqueries = (syntax: MysqlSyntax): SubqueryMembers<Expression> => {
  const words = expressionWords(syntax.keyword);
  return {
    Exists: primaryRejection(syntax.tokenStart, (cursor) =>
      Effect.gen(function* () {
        const exists = yield* attempt(words.exists, cursor);
        return exists === undefined ? undefined : unsupportedMessages.exists;
      }),
    ),
    // `(SELECT …)` and `IN (SELECT …)` reach this form after their `(`.
    Subquery: primaryRejection(syntax.tokenStart, (cursor) =>
      Effect.map(
        firstOf(
          [
            [words.select, "SELECT"],
            [words.values, "VALUES"],
            [words.with, "WITH"],
            [words.table, "TABLE"],
          ],
          cursor,
        ),
        (found) => (found === undefined ? undefined : unsupportedMessages.subquery),
      ),
    ),
  };
};

/**
 * The function-name codec of a lexicon: a bare word that is not reserved (or one of
 * `reservedFunctionNames`), or a backticked name. A backticked keyword is a committed error: it
 * would name a stored function, which the formatter, writing names bare, would turn into the
 * built-in. A name is written bare when it is a plain word.
 */
const functionName = (
  lexicon: MysqlLexicon,
  { lexeme, tokenStart }: MysqlSyntax,
): Codec<string> => {
  const excluded = new Set(
    [...lexicon.reserved].filter((name) => !reservedFunctionNames.has(name)),
  );
  const keywords = new Set([...lexicon.keywords, ...lexicon.reserved]);
  const token = lexeme(located("Identifier", nameToken(excluded, keywords)));
  return make<string>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const start = yield* tokenStart(cursor);
        const name = yield* token.decode(cursor);
        if (cursor.source[start.offset] === "`" && keywords.has(name.value.toUpperCase())) {
          // Only a call: a quoted keyword without `(` is a column.
          const call = cursor.source[name.next.offset] === "(";
          return yield* Effect.fail(
            call
              ? parseError(start, "a function name without backticks (a quoted keyword)", true)
              : parseError(start, "function name"),
          );
        }
        return name;
      }),
    encode: (value) => {
      if (typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
        return excluded.has(value.toUpperCase())
          ? encodeError(`${value} is a reserved word, not a function name`)
          : Effect.succeed(value);
      }
      return token.encode(value);
    },
  });
};

/**
 * Builds MySQL's expression members over a context (the expression at each level and the whole
 * expression) and the grammar's lexical codecs. `subqueries` are tried first.
 *
 * Every operand codec is requested from `context.at` here, while the record is built.
 */
export const mysqlExpressionMembers = (
  context: ExpressionContext<Expression>,
  lexical: ExpressionLexical,
  subqueries: SubqueryMembers<Expression>,
): ExpressionMembers<Expression> & MysqlExpressionMembers => {
  const { at, expression } = context;
  const { castType, names, syntax } = lexical;
  const { callee, integer, keyword, numberValue, operator, rejectAt, stringValue, tokenStart } =
    syntax;
  const { closeParen, comma, dot, openParen, star, words } = expressionTokens(syntax);
  const atCollate = at(precedence.collate);
  const atUnary = at(precedence.unary);
  // The operands of comparisons, IS, IN, LIKE and BETWEEN: a `bit_expr`, tighter than level 11.
  const atBitExpression = at(precedence.comparison - 1);
  const atNot = at(precedence.not);
  const operands = new Map<number, Codec<Expression>>();
  for (const level of new Set<number>([
    ...Object.values(binaryPrecedence),
    ...Object.values(logicalPrecedence),
  ])) {
    operands.set(level, at(level));
    operands.set(level - 1, at(level - 1));
  }
  const operandAt = (level: number): Codec<Expression> => operands.get(level) ?? expression;

  const NumericLiteral: ExpressionMember<NumericLiteral, Expression> = {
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
  };

  const StringLiteral: ExpressionMember<StringLiteral, Expression> = {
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
    encode: (value) => stringValue.encode(value.value),
    precedence: precedence.primary,
  };

  const BooleanLiteral: ExpressionMember<BooleanLiteral, Expression> = {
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
  };

  const NullLiteral: ExpressionMember<NullLiteral, Expression> = {
    decode: (cursor) =>
      Effect.map(words.null.decode(cursor), (result) =>
        built("NullLiteral", { _tag: "NullLiteral" }, cursor, result.next, []),
      ),
    encode: () => Effect.succeed("NULL"),
    precedence: precedence.primary,
  };

  // `DATE '…'`: the word gives way, uncommitted, when no string follows (`date` is a column,
  // `date(x)` a call).
  const typedWords = typedLiteralTypes.map((type) => [keyword(type), type] as const);
  const TypedLiteral: ExpressionMember<TypedLiteral, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const type = yield* firstOf(typedWords, cursor);
        const text = type && (yield* attempt(stringValue, type.next));
        if (type === undefined || text === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        return built(
          "TypedLiteral",
          { _tag: "TypedLiteral", type: type.value, value: text.value },
          cursor,
          text.next,
          [],
        );
      }),
    encode: (value) =>
      typedLiteralTypes.includes(value.type)
        ? Effect.map(stringValue.encode(value.value), (text) => `${value.type} ${text}`)
        : encodeError(`Unknown typed literal: ${String(value.type)}`),
    precedence: precedence.primary,
  };

  const keywordWords = keywordFunctions.map((name) => [keyword(name), name] as const);
  const KeywordFunction: ExpressionMember<KeywordFunction, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const found = yield* firstOf(keywordWords, cursor);
        if (found === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        const open = yield* attempt(openParen, found.next);
        if (open === undefined) {
          return built(
            "KeywordFunction",
            { _tag: "KeywordFunction", name: found.value },
            cursor,
            found.next,
            [],
          );
        }
        const fsp = fspKeywordFunctions.has(found.value)
          ? yield* attempt(integer, open.next)
          : undefined;
        const close = yield* expect(closeParen, (fsp ?? open).next);
        return built(
          "KeywordFunction",
          {
            _tag: "KeywordFunction",
            ...(fsp === undefined ? {} : { fsp: fsp.value }),
            name: found.value,
          },
          cursor,
          close.next,
          [],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (!keywordFunctions.includes(value.name)) {
          return yield* encodeError(`Unknown keyword function: ${String(value.name)}`);
        }
        if (value.fsp === undefined) {
          return value.name;
        }
        if (!fspKeywordFunctions.has(value.name)) {
          return yield* encodeError(`${value.name} takes no precision`);
        }
        return `${value.name}(${yield* integer.encode(value.fsp)})`;
      }),
    precedence: precedence.primary,
  };

  const castCallee = callee(transform(keyword("CAST"), { decode: () => "CAST", encode: () => {} }));
  const CastExpression: ExpressionMember<CastExpression, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const cast = yield* castCallee.decode(cursor);
        const operand = yield* expect(expression, cast.next);
        const as = yield* expect(words.as, operand.next);
        const type = yield* expect(castType, as.next);
        const close = yield* expect(closeParen, type.next);
        return built(
          "CastExpression",
          { _tag: "CastExpression", expression: operand.value, type: type.value },
          cursor,
          close.next,
          [...operand.nodes, ...type.nodes],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const type = yield* castType.encode(value.type);
        return `CAST(${yield* expression.encode(value.expression)} AS ${type})`;
      }),
    precedence: precedence.primary,
  };

  const unqualifiedCallee = callee(functionName(lexical.lexicon, syntax));
  const qualifiedCallee = callee(names.memberIdentifier);
  const functionHead = (cursor: Cursor) =>
    Effect.gen(function* () {
      const database = yield* attempt(names.identifier, cursor);
      const separator = database && (yield* attempt(dot, database.next));
      if (database !== undefined && separator !== undefined) {
        const name = yield* attempt(qualifiedCallee, separator.next);
        return name === undefined
          ? undefined
          : { database: database.value, name: name.value, next: name.next };
      }
      const name = yield* attempt(unqualifiedCallee, cursor);
      return name === undefined
        ? undefined
        : { database: undefined, name: name.value, next: name.next };
    });
  const isCount = (value: { readonly database?: string | undefined; readonly name: string }) =>
    value.database === undefined && value.name.toUpperCase() === "COUNT";

  const FunctionCall: ExpressionMember<FunctionCall, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const head = yield* functionHead(cursor);
        if (head === undefined) {
          return yield* Effect.fail(parseError(cursor, "function call"));
        }
        const upper = head.name.toUpperCase();
        let args: FunctionCall["arguments"] = [];
        let distinct = false;
        let nodes: readonly SourceNode[] = [];
        let next = head.next;
        const all = isCount(head) ? yield* attempt(star, next) : undefined;
        if (all !== undefined) {
          args = "*";
          next = all.next;
        } else if ((yield* attempt(closeParen, next)) === undefined) {
          if (upper === "TRIM") {
            for (const side of [words.leading, words.trailing, words.both]) {
              if ((yield* attempt(side, next)) !== undefined) {
                return yield* rejectAt(next, from(upper));
              }
            }
          }
          const distinctWord = yield* attempt(words.distinct, next);
          distinct = distinctWord !== undefined;
          const list = yield* decodeList(comma, expression, distinctWord?.next ?? next);
          args = list.value;
          nodes = list.nodes;
          next = list.next;
          if ((yield* attempt(words.from, next)) !== undefined) {
            return yield* rejectAt(next, from(upper));
          }
          if ((yield* attempt(words.using, next)) !== undefined) {
            return yield* rejectAt(next, using(upper));
          }
        }
        const close = yield* expect(closeParen, next);
        if ((yield* attempt(words.over, close.next)) !== undefined) {
          return yield* rejectAt(close.next, unsupportedMessages.window);
        }
        return built(
          "FunctionCall",
          {
            _tag: "FunctionCall",
            arguments: args,
            ...(head.database === undefined ? {} : { database: head.database }),
            ...(distinct ? { distinct: true as const } : {}),
            name: head.name,
          },
          cursor,
          close.next,
          nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const name =
          value.database === undefined
            ? yield* unqualifiedCallee.encode(value.name)
            : `${yield* names.identifier.encode(value.database)}.${yield* qualifiedCallee.encode(value.name)}`;
        if (value.arguments === "*") {
          return isCount(value) && value.distinct === undefined
            ? `${name}*)`
            : yield* encodeError("Only COUNT takes *, without DISTINCT");
        }
        const args = yield* encodeList(
          expression,
          value.arguments,
          value.distinct === undefined ? 0 : 1,
        );
        return `${name}${value.distinct === undefined ? "" : "DISTINCT "}${args})`;
      }),
    precedence: precedence.primary,
  };

  const signOf = (text: "+" | "-"): Codec<"+" | "-"> =>
    transform(operator(text), { decode: () => text, encode: () => undefined });
  const sign = alternatives(signOf("-"), signOf("+"));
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
      Effect.gen(function* () {
        if (value.operator !== "+" && value.operator !== "-") {
          return yield* encodeError(`Unknown unary operator: ${String(value.operator)}`);
        }
        const operand = yield* atUnary.encode(value.operand);
        // `- -1` must not become `--1`, nor `-+1` read as one token.
        return /^[+-]/.test(operand)
          ? `${value.operator} ${operand}`
          : `${value.operator}${operand}`;
      }),
    precedence: precedence.unary,
  };

  const NotExpression: ExpressionMember<NotExpression, Expression> = {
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

  const binaryOperators: readonly Codec<BinaryOperator>[] = [
    ...(["<=>", "<=", ">=", "<>", "<", ">", "=", "+", "-", "*", "/", "%"] as const).map((text) =>
      transform(operator(text), { decode: (): BinaryOperator => text, encode: () => undefined }),
    ),
    transform(operator("!="), { decode: (): BinaryOperator => "<>", encode: () => undefined }),
    transform(keyword("DIV"), { decode: (): BinaryOperator => "DIV", encode: () => undefined }),
    transform(keyword("MOD"), { decode: (): BinaryOperator => "%", encode: () => undefined }),
  ];
  const binaryOperator = alternatives(binaryOperators[0]!, ...binaryOperators.slice(1));
  const BinaryExpression: InfixMember<BinaryExpression, Expression> = {
    continuation: infix<Expression, BinaryOperator>(syntax, {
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
      shape: (value) => {
        const level = binaryPrecedence[value];
        return { left: level, level, result: level };
      },
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (!Object.hasOwn(binaryPrecedence, value.operator)) {
          return yield* encodeError(`Unsupported binary operator: ${String(value.operator)}`);
        }
        const level = binaryPrecedence[value.operator];
        // Comparisons write both operands as `bit_expr`s: `(a = b) = c` stays valid MySQL.
        const leftLevel = level === precedence.comparison ? level - 1 : level;
        const left = yield* operandAt(leftLevel).encode(value.left);
        const right = yield* rightOperand(level).encode(value.right);
        return `${left} ${value.operator} ${right}`;
      }),
    precedence: (value) => binaryPrecedence[value.operator],
  };

  function rightOperand(level: number): Codec<Expression> {
    return operandAt(level - 1);
  }

  const logicalOperator = alternatives(
    word<LogicalOperator>(keyword, "AND"),
    word<LogicalOperator>(keyword, "XOR"),
    word<LogicalOperator>(keyword, "OR"),
  );
  const LogicalExpression: InfixMember<LogicalExpression, Expression> = {
    continuation: infix<Expression, LogicalOperator>(syntax, {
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
      shape: (value) => {
        const level = logicalPrecedence[value];
        return { left: level, level, result: level };
      },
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

  type IsTest = { readonly negated: boolean; readonly test: IsExpression["test"] };
  const isTest = make<IsTest>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const is = yield* words.is.decode(cursor);
        const notWord = yield* attempt(words.not, is.next);
        const after = notWord?.next ?? is.next;
        const test = yield* firstOf<IsExpression["test"]>(
          [
            [words.null, "NULL"],
            [words.true, "TRUE"],
            [words.false, "FALSE"],
            [words.unknown, "UNKNOWN"],
          ],
          after,
        );
        return test === undefined
          ? yield* rejectAt(after, "NULL, TRUE, FALSE or UNKNOWN after IS")
          : read({ negated: notWord !== undefined, test: test.value }, test.next);
      }),
    encode: unwritten,
  });
  const IsExpression: InfixMember<IsExpression, Expression> = {
    continuation: infix<Expression, IsTest>(syntax, {
      operator: isTest,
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
      // `IS NULL` is a `bool_pri`, which comparisons and IS may follow; `IS TRUE`, `FALSE` and
      // `UNKNOWN` test a whole `expr`, which only NOT, AND, XOR and OR may follow.
      shape: (value) => ({
        left: precedence.comparison,
        level: precedence.comparison,
        result: value.test === "NULL" ? precedence.comparison : precedence.between,
      }),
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
        const operand = yield* atBitExpression.encode(value.expression);
        return `${operand} IS ${not(value.negated)}${value.test}`;
      }),
    precedence: precedence.comparison,
  };

  // IN, LIKE and BETWEEN take a `bit_expr` on their left.
  const predicateShape = (level: number) => () => ({
    left: precedence.comparison - 1,
    level,
    result: level,
  });

  const InExpression: InfixMember<InExpression, Expression> = {
    continuation: infix<Expression, Negated<"IN">>(syntax, {
      operator: negatable(words.not, [[words.in, "IN"]]),
      read: (start, left, found) =>
        Effect.gen(function* () {
          const open = yield* expect(openParen, found.next);
          const list = yield* decodeList(comma, expression, open.next);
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
      shape: predicateShape(precedence.comparison),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operand = yield* atBitExpression.encode(value.expression);
        const list = yield* encodeList(expression, value.list, 1);
        return `${operand} ${not(value.negated === true)}IN (${list})`;
      }),
    precedence: precedence.comparison,
  };

  // The pattern and the escape are `simple_expr`s in MySQL: read and written at the unary level,
  // so `a LIKE b + c` is an error rather than `a LIKE (b + c)`.
  const LikeExpression: InfixMember<LikeExpression, Expression> = {
    continuation: infix<Expression, Negated<"LIKE">>(syntax, {
      operator: negatable(words.not, [[words.like, "LIKE"]]),
      read: (start, left, found) =>
        Effect.gen(function* () {
          const pattern = yield* expect(atUnary, found.next);
          const escapeWord = yield* attempt(words.escape, pattern.next);
          const escape = escapeWord && (yield* expect(atUnary, escapeWord.next));
          const end = escape ?? pattern;
          return built(
            "LikeExpression",
            {
              _tag: "LikeExpression",
              ...(escape === undefined ? {} : { escape: escape.value }),
              expression: left.value,
              negated: found.value.negated,
              pattern: pattern.value,
            },
            start,
            end.next,
            [...left.nodes, ...pattern.nodes, ...(escape?.nodes ?? [])],
          );
        }),
      shape: predicateShape(precedence.comparison),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operand = yield* atBitExpression.encode(value.expression);
        const pattern = yield* atUnary.encode(value.pattern);
        const escape =
          value.escape === undefined ? "" : ` ESCAPE ${yield* atUnary.encode(value.escape)}`;
        return `${operand} ${not(value.negated === true)}LIKE ${pattern}${escape}`;
      }),
    precedence: precedence.comparison,
  };

  const BetweenExpression: InfixMember<BetweenExpression, Expression> = {
    continuation: infix<Expression, Negated<"BETWEEN">>(syntax, {
      operator: negatable(words.not, [[words.between, "BETWEEN"]]),
      read: (start, left, found) =>
        Effect.gen(function* () {
          const low = yield* expect(atBitExpression, found.next);
          const and = yield* expect(words.and, low.next);
          const high = yield* expect(atBitExpression, and.next);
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
      shape: predicateShape(precedence.between),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        const operand = yield* atBitExpression.encode(value.expression);
        const low = yield* atBitExpression.encode(value.low);
        const high = yield* atBitExpression.encode(value.high);
        return `${operand} ${not(value.negated === true)}BETWEEN ${low} AND ${high}`;
      }),
    precedence: precedence.between,
  };

  // A collation is a name or a string, folded to lower case.
  const collationName = alternatives(names.memberIdentifier, stringValue);
  const CollateExpression: InfixMember<CollateExpression, Expression> = {
    continuation: infix<Expression, void>(syntax, {
      operator: words.collate,
      read: (start, left, found) =>
        Effect.gen(function* () {
          const name = yield* expect(collationName, found.next);
          if (name.value === "") {
            return yield* rejectAt(found.next, "non-empty collation name");
          }
          return built(
            "CollateExpression",
            {
              _tag: "CollateExpression",
              collation: name.value.toLowerCase(),
              expression: left.value,
            },
            start,
            name.next,
            left.nodes,
          );
        }),
      shape: () => ({
        left: precedence.collate,
        level: precedence.collate,
        result: precedence.collate,
      }),
    }),
    decode: undefined,
    encode: (value) =>
      Effect.gen(function* () {
        if (typeof value.collation !== "string" || value.collation === "") {
          return yield* encodeError("A collation needs a non-empty name");
        }
        const operand = yield* atCollate.encode(value.expression);
        return `${operand} COLLATE ${yield* names.memberIdentifier.encode(value.collation)}`;
      }),
    precedence: precedence.collate,
  };

  const CaseExpression: ExpressionMember<CaseExpression, Expression> = {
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
    // The manual's level for CASE: the encoder parenthesizes it as an operand of a tighter one.
    precedence: precedence.between,
  };

  const ColumnReference: ExpressionMember<ColumnReference, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const first = yield* names.identifier.decode(cursor);
        const parts = [first.value];
        // Source-map only: the reference keeps its Identifier children (one per name part);
        // the value and encoded bytes are unchanged.
        const nodes = [...first.nodes];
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
          if (parts.length === 3) {
            return yield* rejectAt(next, "end of column reference (at most database.table.column)");
          }
          const part = yield* expect(names.memberIdentifier, separator.next);
          parts.push(part.value);
          nodes.push(...part.nodes);
          next = part.next;
        }
        const [column, table, database] = parts.reverse() as [string, string?, string?];
        return built(
          "ColumnReference",
          {
            _tag: "ColumnReference",
            column,
            ...(database === undefined ? {} : { database }),
            ...(table === undefined ? {} : { table }),
          },
          cursor,
          next,
          nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (value.database !== undefined && value.table === undefined) {
          return yield* encodeError("A column reference with a database needs a table");
        }
        if (value.table === undefined) {
          return yield* names.identifier.encode(value.column);
        }
        const prefix =
          value.database === undefined
            ? yield* names.identifier.encode(value.table)
            : `${yield* names.identifier.encode(value.database)}.${yield* names.memberIdentifier.encode(value.table)}`;
        return `${prefix}.${yield* names.memberIdentifier.encode(value.column)}`;
      }),
    precedence: precedence.primary,
  };

  const ParenthesizedExpression: ExpressionForm<Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* openParen.decode(cursor);
        const inner = yield* expect(expression, open.next);
        if ((yield* attempt(comma, inner.next)) !== undefined) {
          return yield* rejectAt(inner.next, unsupportedMessages.row);
        }
        const close = yield* expect(closeParen, inner.next);
        return read(inner.value, close.next, inner.nodes);
      }),
    encode: absurd,
    precedence: precedence.primary,
  };

  // `?`, and the words that start an out-of-scope form (`INTERVAL`, `BINARY`, `EXTRACT(`…).
  const RejectedSyntax = primaryRejection(tokenStart, (cursor) =>
    Effect.gen(function* () {
      const start = yield* tokenStart(cursor);
      const { offset, source } = start;
      if (source[offset] === "?") {
        return unsupportedMessages.parameter;
      }
      const name = wordAt(source, offset);
      const rejected = name === undefined ? undefined : rejectedWords.get(name);
      if (name === undefined || rejected === undefined) {
        return undefined;
      }
      const [needsParen, message] = rejected;
      if (!needsParen) {
        return message;
      }
      const open = yield* attempt(openParen, { offset: offset + name.length, source });
      return open === undefined ? undefined : message;
    }),
  );

  const rejection = (operatorCodec: Codec<void>, expected: string): ExpressionForm<Expression> => ({
    continuation: rejectedOperator(syntax, operatorCodec, expected),
    decode: undefined,
    encode: absurd,
    precedence: precedence.primary,
  });
  const voided = <A>(codec: Codec<A>): Codec<void> =>
    make<void>({
      decode: (cursor) => Effect.map(codec.decode(cursor), (found) => read(undefined, found.next)),
      encode: unwritten,
    });
  const soundsLike = make<void>({
    decode: (cursor) =>
      Effect.flatMap(words.sounds.decode(cursor), (sounds) => words.like.decode(sounds.next)),
    encode: unwritten,
  });

  // Key order is decoding order. Groups separated by a blank line are ordered; forms within a
  // group exclude one another, so their order does not matter.
  return {
    ...subqueries,

    // Before the call and the column reference that `EXTRACT(` or `interval` would start.
    RejectedSyntax,

    BooleanLiteral,
    NullLiteral,
    NumericLiteral,
    StringLiteral,

    // Before the call and the column reference: `DATE '…'`.
    TypedLiteral,

    // Before the call: `CAST(` would read as one.
    CastExpression,

    CaseExpression,
    FunctionCall,
    KeywordFunction,
    NotExpression,
    UnaryExpression,

    ColumnReference,
    ParenthesizedExpression,

    // Infix continuations; their operators exclude one another.
    BetweenExpression,
    BinaryExpression,
    CollateExpression,
    InExpression,
    IsExpression,
    LikeExpression,
    LogicalExpression,
    MemberOf: rejection(voided(words.member), unsupportedMessages.memberOf),
    Regexp: rejection(
      voided(
        negatable(words.not, [
          [words.regexp, "REGEXP"],
          [words.rlike, "RLIKE"],
        ]),
      ),
      unsupportedMessages.regexp,
    ),
    SoundsLike: rejection(soundsLike, unsupportedMessages.soundsLike),
  };
};
