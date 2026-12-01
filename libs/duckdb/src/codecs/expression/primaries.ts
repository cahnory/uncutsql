import { Effect } from "effect";

import { located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, SourceNode } from "@uncutsql/codec";

import { lowercaseAscii, uppercaseAscii } from "../../lexer/characters.ts";
import { nameToken, quotedIdentifier } from "../../lexer/identifier.ts";
import type { DuckdbLexicon } from "../../lexer/lexicon.ts";
import { lexeme, numberValue, stringValue } from "../lexical.ts";
import { absurd, attempt, built, encodeError, expect } from "./members.ts";
import type { ExpressionContext, ExpressionForm, ExpressionMember } from "./members.ts";
import { precedence } from "./precedence.ts";
import {
  decodeExpressions,
  decodeList,
  encodeList,
  firstOf,
  isBoolean,
  unsupportedMessages,
} from "./syntax.ts";
import type { ExpressionLexical, ExpressionTokens } from "./syntax.ts";
import { keywordFunctions, typedLiteralTypes } from "./types.ts";
import type {
  BooleanLiteral,
  CaseBranch,
  CaseExpression,
  ColumnReference,
  Expression,
  FunctionCall,
  KeywordFunction,
  ListConstructor,
  MapConstructor,
  MapEntry,
  NullLiteral,
  NumericLiteral,
  StringLiteral,
  StructConstructor,
  StructEntry,
  TypedLiteral,
} from "./types.ts";

/** The primary members: literals, constructors, references, calls and `CASE`. */
export interface DuckdbPrimaryMembers {
  readonly BooleanLiteral: ExpressionMember<BooleanLiteral, Expression>;
  readonly CaseExpression: ExpressionMember<CaseExpression, Expression>;
  readonly ColumnReference: ExpressionMember<ColumnReference, Expression>;
  readonly FunctionCall: ExpressionMember<FunctionCall, Expression>;
  readonly KeywordFunction: ExpressionMember<KeywordFunction, Expression>;
  readonly ListConstructor: ExpressionMember<ListConstructor, Expression>;
  readonly MapConstructor: ExpressionMember<MapConstructor, Expression>;
  readonly NullLiteral: ExpressionMember<NullLiteral, Expression>;
  readonly NumericLiteral: ExpressionMember<NumericLiteral, Expression>;
  readonly ParenthesizedExpression: ExpressionForm<Expression>;
  readonly StringLiteral: ExpressionMember<StringLiteral, Expression>;
  readonly StructConstructor: ExpressionMember<StructConstructor, Expression>;
  readonly TypedLiteral: ExpressionMember<TypedLiteral, Expression>;
}

const plainWord = /^[A-Za-z_][A-Za-z0-9_]*$/;

const allKeywords = (lexicon: DuckdbLexicon): ReadonlySet<string> =>
  new Set([
    ...lexicon.reserved,
    ...lexicon.unreserved,
    ...lexicon.columnName,
    ...lexicon.typeFunction,
  ]);

/**
 * The function-name codec of a lexicon: a bare word that is not reserved, or a quoted name. A
 * quoted keyword before `(` is a committed error: DuckDB looks it up in the catalog, where
 * `"coalesce"` does not exist, so the formatter, writing names bare, would change the call. A
 * name is written bare when it is a plain word.
 */
const functionName = (lexicon: DuckdbLexicon, lexical: ExpressionLexical): Codec<string> => {
  const keywords = allKeywords(lexicon);
  const token = lexeme(located("Identifier", nameToken(lexicon.reserved, keywords)));
  return make<string>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const start = yield* lexical.tokens.tokenStart(cursor);
        const name = yield* token.decode(cursor);
        const quoted = cursor.source[start.offset] === '"' || cursor.source[start.offset] === "`";
        if (quoted && keywords.has(lowercaseAscii(name.value))) {
          const after = yield* lexical.tokens.tokenStart(name.next);
          return yield* Effect.fail(
            after.source[after.offset] === "("
              ? parseError(start, "a function name without quotes (a quoted keyword)", true)
              : parseError(start, "function name"),
          );
        }
        return name;
      }),
    encode: (value) => {
      if (typeof value === "string" && plainWord.test(value)) {
        return lexicon.reserved.has(lowercaseAscii(value))
          ? encodeError(`${value} is a reserved word, not a function name`)
          : Effect.succeed(value);
      }
      return token.encode(value);
    },
  });
};

/**
 * Builds the primary members over a context, the grammar's lexical codecs and the expression's
 * tokens. Every operand codec is requested here, while the record is built.
 */
export const duckdbPrimaryMembers = (
  context: ExpressionContext<Expression>,
  lexical: ExpressionLexical,
  tokens: ExpressionTokens,
): DuckdbPrimaryMembers => {
  const { expression } = context;
  const { names, typeName } = lexical;
  const { rejectAt, tokenStart } = lexical.tokens;
  const {
    closeBrace,
    closeBracket,
    closeParen,
    colon,
    comma,
    dot,
    openBrace,
    openBracket,
    openParen,
    star,
    words,
  } = tokens;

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
  // `date(x)` a call). `TIMESTAMP WITH TIME ZONE '…'` is read by the type codec.
  const typedWords = typedLiteralTypes.map((type) => [tokens.typedWords[type], type] as const);
  const TypedLiteral: ExpressionMember<TypedLiteral, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const word = yield* firstOf(typedWords, cursor);
        if (word === undefined) {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        let type: TypedLiteral["type"] = { name: word.value };
        let next = word.next;
        const zone =
          word.value === "time" || word.value === "timestamp"
            ? ((yield* attempt(words.with, next)) ?? (yield* attempt(words.without, next)))
            : undefined;
        if (zone !== undefined) {
          const zoned = yield* expect(typeName, cursor);
          if (zoned.value.name !== "timestamptz") {
            return yield* rejectAt(cursor, "a typed literal type");
          }
          type = { name: "timestamptz" };
          next = zoned.next;
        }
        const text = yield* attempt(stringValue, next);
        if (text === undefined) {
          return zone === undefined
            ? yield* Effect.fail(parseError(cursor, "expression"))
            : yield* rejectAt(next, "a string after the type");
        }
        return built(
          "TypedLiteral",
          { _tag: "TypedLiteral", type, value: text.value },
          cursor,
          text.next,
          [],
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (
          typeof value.type !== "object" ||
          value.type === null ||
          !typedLiteralTypes.includes(value.type.name)
        ) {
          return yield* encodeError(`Invalid typed literal type: ${JSON.stringify(value.type)}`);
        }
        const type = yield* typeName.encode({ name: value.type.name });
        return `${type} ${yield* stringValue.encode(value.value)}`;
      }),
    precedence: precedence.primary,
  };

  // A keyword function is not a DuckDB keyword: the bare word reads as the function unless `(`
  // (a call) or `.` (a path) follows. A one-part reference with that name is written quoted.
  const keywordFunctionWords = keywordFunctions.map(
    (name) => [tokens.keywordFunctionWords[name], name] as const,
  );
  const KeywordFunction: ExpressionMember<KeywordFunction, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const found = yield* firstOf(keywordFunctionWords, cursor);
        const after = found && (yield* tokenStart(found.next));
        const following = after?.source[after.offset];
        if (found === undefined || following === "(" || following === ".") {
          return yield* Effect.fail(parseError(cursor, "expression"));
        }
        return built(
          "KeywordFunction",
          { _tag: "KeywordFunction", name: found.value },
          cursor,
          found.next,
          [],
        );
      }),
    encode: (value) =>
      keywordFunctions.includes(value.name)
        ? Effect.succeed(value.name)
        : encodeError(`Unknown keyword function: ${String(value.name)}`),
    precedence: precedence.primary,
  };

  const callee = functionName(lexical.lexicon, lexical);
  const isCount = (name: string) => lowercaseAscii(name) === "count";

  const FunctionCall: ExpressionMember<FunctionCall, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const name = yield* attempt(callee, cursor);
        const open = name && (yield* attempt(openParen, name.next));
        if (name === undefined || open === undefined) {
          return yield* Effect.fail(parseError(cursor, "function call"));
        }
        let args: FunctionCall["arguments"] = [];
        let distinct = false;
        let nodes: readonly SourceNode[] = [];
        let next = open.next;
        const all = isCount(name.value) ? yield* attempt(star, next) : undefined;
        if (all !== undefined) {
          args = "*";
          next = all.next;
          for (const modifier of [words.exclude, words.replace, words.rename]) {
            if ((yield* attempt(modifier, next)) !== undefined) {
              return yield* rejectAt(next, unsupportedMessages.starModifier);
            }
          }
        } else if ((yield* attempt(closeParen, next)) === undefined) {
          const distinctWord = yield* attempt(words.distinct, next);
          distinct = distinctWord !== undefined;
          const list = yield* decodeExpressions(comma, expression, distinctWord?.next ?? next);
          args = list.value;
          nodes = list.nodes;
          next = list.next;
        }
        const close = yield* expect(closeParen, next);
        if ((yield* attempt(words.over, close.next)) !== undefined) {
          return yield* rejectAt(close.next, unsupportedMessages.window);
        }
        const filter = yield* attempt(words.filter, close.next);
        if (filter !== undefined && (yield* attempt(openParen, filter.next)) !== undefined) {
          return yield* rejectAt(close.next, unsupportedMessages.filter);
        }
        return built(
          "FunctionCall",
          {
            _tag: "FunctionCall",
            arguments: args,
            ...(distinct ? { distinct: true as const } : {}),
            name: name.value,
          },
          cursor,
          close.next,
          nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const name = yield* callee.encode(value.name);
        if (value.arguments === "*") {
          return isCount(value.name) && value.distinct === undefined
            ? `${name}(*)`
            : yield* encodeError("Only count takes *, without DISTINCT");
        }
        const args = yield* encodeList(
          value.arguments,
          value.distinct === undefined ? 0 : 1,
          expression.encode,
        );
        return `${name}(${value.distinct === undefined ? "" : "DISTINCT "}${args})`;
      }),
    precedence: precedence.primary,
  };

  const ListConstructor: ExpressionMember<ListConstructor, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* openBracket.decode(cursor);
        const empty = yield* attempt(closeBracket, open.next);
        if (empty !== undefined) {
          return built(
            "ListConstructor",
            { _tag: "ListConstructor", items: [] },
            cursor,
            empty.next,
            [],
          );
        }
        const items = yield* decodeList(
          comma,
          (at) =>
            Effect.gen(function* () {
              const item = yield* expect(expression, at);
              if ((yield* attempt(words.for, item.next)) !== undefined) {
                return yield* rejectAt(item.next, unsupportedMessages.comprehension);
              }
              return item;
            }),
          open.next,
        );
        const close = yield* expect(closeBracket, items.next);
        return built(
          "ListConstructor",
          { _tag: "ListConstructor", items: items.value },
          cursor,
          close.next,
          items.nodes,
        );
      }),
    encode: (value) =>
      Effect.map(encodeList(value.items, 0, expression.encode), (items) => `[${items}]`),
    precedence: precedence.primary,
  };

  const structKey = (cursor: Cursor) =>
    Effect.gen(function* () {
      const key = yield* attempt(stringValue, cursor);
      return key ?? (yield* rejectAt(cursor, unsupportedMessages.structKey));
    });
  const duplicateKey = (key: string) =>
    `distinct struct keys ('${key.replaceAll("'", "''")}' repeats; keys compare case-insensitively)`;

  const StructConstructor: ExpressionMember<StructConstructor, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const open = yield* openBrace.decode(cursor);
        if ((yield* attempt(closeBrace, open.next)) !== undefined) {
          return yield* rejectAt(cursor, unsupportedMessages.emptyStruct);
        }
        const seen = new Set<string>();
        const entries = yield* decodeList<StructEntry>(
          comma,
          (at) =>
            Effect.gen(function* () {
              const key = yield* structKey(at);
              const folded = lowercaseAscii(key.value);
              if (seen.has(folded)) {
                return yield* rejectAt(at, duplicateKey(key.value));
              }
              seen.add(folded);
              const separator = yield* expect(colon, key.next);
              const value = yield* expect(expression, separator.next);
              return read({ key: key.value, value: value.value }, value.next, value.nodes);
            }),
          open.next,
        );
        const close = yield* expect(closeBrace, entries.next);
        return built(
          "StructConstructor",
          { _tag: "StructConstructor", entries: entries.value },
          cursor,
          close.next,
          entries.nodes,
        );
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const seen = new Set<string>();
        const entries = yield* encodeList<StructEntry>(value.entries, 1, (entry) =>
          Effect.gen(function* () {
            if (typeof entry !== "object" || entry === null || typeof entry.key !== "string") {
              return yield* encodeError("A struct entry needs a string key");
            }
            const folded = lowercaseAscii(entry.key);
            if (seen.has(folded)) {
              return yield* encodeError(`Duplicate struct key: ${entry.key}`);
            }
            seen.add(folded);
            return `${yield* stringValue.encode(entry.key)}: ${yield* expression.encode(entry.value)}`;
          }),
        );
        return `{${entries}}`;
      }),
    precedence: precedence.primary,
  };

  const MapConstructor: ExpressionMember<MapConstructor, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const map = yield* words.map.decode(cursor);
        const open = yield* openBrace.decode(map.next);
        const empty = yield* attempt(closeBrace, open.next);
        if (empty !== undefined) {
          return built(
            "MapConstructor",
            { _tag: "MapConstructor", entries: [] },
            cursor,
            empty.next,
            [],
          );
        }
        const entries = yield* decodeList<MapEntry>(
          comma,
          (at) =>
            Effect.gen(function* () {
              const key = yield* expect(expression, at);
              const separator = yield* expect(colon, key.next);
              const value = yield* expect(expression, separator.next);
              return read({ key: key.value, value: value.value }, value.next, [
                ...key.nodes,
                ...value.nodes,
              ]);
            }),
          open.next,
        );
        const close = yield* expect(closeBrace, entries.next);
        return built(
          "MapConstructor",
          { _tag: "MapConstructor", entries: entries.value },
          cursor,
          close.next,
          entries.nodes,
        );
      }),
    encode: (value) =>
      Effect.map(
        encodeList<MapEntry>(value.entries, 0, (entry) =>
          Effect.gen(function* () {
            if (typeof entry !== "object" || entry === null) {
              return yield* encodeError("A map entry needs a key and a value");
            }
            return `${yield* expression.encode(entry.key)}: ${yield* expression.encode(entry.value)}`;
          }),
        ),
        (entries) => `MAP {${entries}}`,
      ),
    precedence: precedence.primary,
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
    precedence: precedence.primary,
  };

  const keywordFunctionNames: ReadonlySet<string> = new Set(keywordFunctions);
  const ColumnReference: ExpressionMember<ColumnReference, Expression> = {
    decode: (cursor) =>
      Effect.gen(function* () {
        const first = yield* names.columnId.decode(cursor);
        const path = [first.value];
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
          const part = yield* expect(names.columnLabel, separator.next);
          path.push(part.value);
          next = part.next;
        }
        if (path.length > 1 && (yield* attempt(openParen, next)) !== undefined) {
          return yield* rejectAt(cursor, unsupportedMessages.methodCall);
        }
        return built("ColumnReference", { _tag: "ColumnReference", path }, cursor, next, []);
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (!Array.isArray(value.path) || value.path.length === 0) {
          return yield* encodeError("A column reference needs a non-empty path");
        }
        const [first = "", ...rest]: readonly string[] = value.path;
        // A bare `current_date` alone would read back as the keyword function.
        const head =
          rest.length === 0 &&
          typeof first === "string" &&
          keywordFunctionNames.has(uppercaseAscii(first))
            ? yield* quotedIdentifier.encode(first)
            : yield* names.columnId.encode(first);
        const parts = [head];
        for (const part of rest) {
          parts.push(yield* names.columnLabel.encode(part));
        }
        return parts.join(".");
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

  return {
    BooleanLiteral,
    CaseExpression,
    ColumnReference,
    FunctionCall,
    KeywordFunction,
    ListConstructor,
    MapConstructor,
    NullLiteral,
    NumericLiteral,
    ParenthesizedExpression,
    StringLiteral,
    StructConstructor,
    TypedLiteral,
  };
};
