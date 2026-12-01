import { Effect } from "effect";

import { make, parseError, read, transform } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, Read, SourceNode } from "@uncutsql/codec";

import type { DuckdbLexicon } from "../../lexer/lexicon.ts";
import type { DuckdbNames } from "../lexical.ts";
import { keyword, lexeme, operator, punctuation } from "../lexical.ts";
import type { TypeName } from "../type-name.ts";
import { attempt, encodeError, expect } from "./members.ts";
import type { TokenPositions } from "./members.ts";
import { keywordFunctions, typedLiteralTypes } from "./types.ts";
import type { Expression } from "./types.ts";

/** What the members read names and types with: the grammar's own codecs and lexicon. */
export interface ExpressionLexical {
  readonly lexicon: DuckdbLexicon;
  readonly names: DuckdbNames;
  /** Locates tokens after the assembly's trivia. */
  readonly tokens: TokenPositions;
  /** The grammar's type-name knot, read by `CAST`, `::` and typed literals. */
  readonly typeName: Codec<TypeName>;
}

/** The committed errors of the out-of-scope expression forms of ADR 0013 Decision 4. */
export const unsupportedMessages = Object.freeze({
  array: "ARRAY[…] is not supported: write […]",
  collate: "COLLATE is not supported",
  columns: "COLUMNS(…) is not supported",
  comprehension: "list comprehensions ([… FOR … IN …]) are not supported",
  emptyStruct: "the empty struct {} is not supported",
  exists: "subqueries (EXISTS) are not supported",
  fieldAccess:
    "field access after a subscript, call or parentheses is not supported: write ['field']",
  filter: "FILTER is not supported",
  glob: "GLOB is not supported",
  interval: "INTERVAL literals and arithmetic forms (INTERVAL 1 DAY) are not supported",
  isNull: "ISNULL and NOTNULL are not supported: write IS [NOT] NULL",
  lambda: "lambdas are not supported",
  methodCall: "method-call chains (x.len()) and qualified function names are not supported",
  row: "row(…) and tuples are not supported",
  similar: "SIMILAR TO is not supported",
  slice: "slices (e[a:b]) are not supported",
  starModifier: "* modifiers (EXCLUDE, REPLACE, RENAME) are not supported",
  structKey: "struct keys are string literals: write {'key': …}",
  subquery: "subqueries are not supported",
  tryCast: "TRY_CAST is not supported: use CAST",
  window: "window functions are not supported",
} as const);

/** The tokens and keywords of the expression, built once per member record. */
export const expressionTokens = () => ({
  closeBrace: punctuation("}"),
  closeBracket: punctuation("]"),
  closeParen: punctuation(")"),
  colon: colon(),
  comma: punctuation(","),
  dot: punctuation("."),
  keywordFunctionWords: wordsOf(keywordFunctions),
  openBrace: punctuation("{"),
  openBracket: punctuation("["),
  openParen: punctuation("("),
  star: operator("*"),
  typedWords: wordsOf(typedLiteralTypes),
  words: expressionWords(),
});

/** One keyword codec per word, by the word. */
const wordsOf = <W extends string>(list: readonly W[]): Readonly<Record<W, Codec<void>>> =>
  Object.fromEntries(list.map((word) => [word, keyword(word)])) as Record<W, Codec<void>>;

export type ExpressionTokens = ReturnType<typeof expressionTokens>;

const expressionWords = () => ({
  and: keyword("AND"),
  array: keyword("ARRAY"),
  as: keyword("AS"),
  between: keyword("BETWEEN"),
  case: keyword("CASE"),
  cast: keyword("CAST"),
  collate: keyword("COLLATE"),
  columns: keyword("COLUMNS"),
  distinct: keyword("DISTINCT"),
  else: keyword("ELSE"),
  end: keyword("END"),
  escape: keyword("ESCAPE"),
  exclude: keyword("EXCLUDE"),
  exists: keyword("EXISTS"),
  false: keyword("FALSE"),
  filter: keyword("FILTER"),
  for: keyword("FOR"),
  from: keyword("FROM"),
  glob: keyword("GLOB"),
  ilike: keyword("ILIKE"),
  in: keyword("IN"),
  interval: keyword("INTERVAL"),
  is: keyword("IS"),
  isnull: keyword("ISNULL"),
  lambda: keyword("LAMBDA"),
  like: keyword("LIKE"),
  map: keyword("MAP"),
  not: keyword("NOT"),
  notnull: keyword("NOTNULL"),
  null: keyword("NULL"),
  or: keyword("OR"),
  over: keyword("OVER"),
  pivot: keyword("PIVOT"),
  rename: keyword("RENAME"),
  replace: keyword("REPLACE"),
  row: keyword("ROW"),
  select: keyword("SELECT"),
  similar: keyword("SIMILAR"),
  table: keyword("TABLE"),
  thenKeyword: keyword("THEN"),
  true: keyword("TRUE"),
  tryCast: keyword("TRY_CAST"),
  unpivot: keyword("UNPIVOT"),
  values: keyword("VALUES"),
  when: keyword("WHEN"),
  with: keyword("WITH"),
  without: keyword("WITHOUT"),
});

/**
 * A `:` that is not part of `::` or `:=`. `:` is an operator character, so `punctuation` cannot
 * read it; `:=` stays the lexer's committed error.
 */
const colon = (): Codec<void> =>
  lexeme(
    make<void>({
      decode: (cursor) => {
        const { offset, source } = cursor;
        return source[offset] === ":" && source[offset + 1] !== ":"
          ? Effect.succeed(read(undefined, { ...cursor, offset: offset + 1 }))
          : Effect.fail(parseError(cursor, '":"'));
      },
      encode: () => Effect.succeed(":"),
    }),
  );

/** One of `codecs`, tried in order; `undefined` when none matches. */
export const firstOf = <A extends string>(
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

/** A codec whose value is `value`, read and written as `codec`. */
export const valued = <A>(codec: Codec<void>, value: A): Codec<A> =>
  transform(codec, { decode: () => value, encode: () => undefined });

/** Items separated by commas, at least one; every item after a comma is required. */
export const decodeList = <A>(
  comma: Codec<void>,
  item: (cursor: Cursor) => Effect.Effect<Read<A>, ParseError>,
  cursor: Cursor,
): Effect.Effect<Read<readonly A[]>, ParseError> =>
  Effect.gen(function* () {
    const values: A[] = [];
    const nodes: SourceNode[] = [];
    let next = cursor;
    while (true) {
      const value = yield* item(next);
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

/** Expressions separated by commas, at least one. */
export const decodeExpressions = (
  comma: Codec<void>,
  item: Codec<Expression>,
  cursor: Cursor,
): Effect.Effect<Read<readonly Expression[]>, ParseError> =>
  decodeList(comma, (at) => expect(item, at), cursor);

/** Writes `values` with `item`, joined by `, `; at least `minimum` values. */
export const encodeList = <A>(
  values: unknown,
  minimum: number,
  item: (value: A) => Effect.Effect<string, EncodeError>,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (!Array.isArray(values) || values.length < minimum) {
      return yield* encodeError(`Expected at least ${minimum} items`);
    }
    const parts: string[] = [];
    for (const value of values as readonly A[]) {
      parts.push(yield* item(value));
    }
    return parts.join(", ");
  });

/** The encoder of an operator codec: operators are written by the member of their node. */
export const unwritten = (): Effect.Effect<never, EncodeError> =>
  encodeError("An operator is written by the member of its node");

export const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";

/** An operator word, and whether NOT came before it. */
export interface Negated<A extends string> {
  readonly negated: boolean;
  readonly value: A;
}

/** `[NOT] word`: the word's value and whether NOT came first; nothing when absent. */
export const negatable = <A extends string>(
  notWord: Codec<void>,
  choices: readonly (readonly [Codec<void>, A])[],
): Codec<Negated<A>> =>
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

export const not = (negated: boolean): string => (negated ? "NOT " : "");
