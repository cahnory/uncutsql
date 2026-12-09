import { Effect } from "effect";

import { EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { isDigit } from "./characters.ts";

/** The operator tokens of the subset (ADR 0013, Decision 4). */
const supportedOperators: readonly string[] = Object.freeze([
  "::",
  "//",
  "<=",
  ">=",
  "<>",
  "!=",
  "==",
  "||",
  "+",
  "-",
  "*",
  "/",
  "%",
  "<",
  ">",
  "=",
]);

/** DuckDB operators outside the subset: each is a committed error that names it. */
const rejectedOperators: readonly string[] = Object.freeze([
  "**",
  "^",
  "!",
  "~",
  "!~",
  "~~",
  "!~~",
  "~~*",
  "^@",
  "@",
  "&",
  "|",
  "#",
  "<<",
  ">>",
  "&&",
  "<@",
  "@>",
  "->",
  "->>",
  ":=",
  "=>",
  "?",
]);

const parameterMessage = "positional parameters ($n) are not supported";

const unsupportedOperatorMessage = (token: string): string => `operator ${token} is not supported`;

/** Every token, longest first, so that `->>` is read before `->` and `||` before `|`. */
const tokens: readonly string[] = [...supportedOperators, ...rejectedOperators].sort(
  (left, right) => right.length - left.length,
);
const rejected: ReadonlySet<string> = new Set(rejectedOperators);
const operatorCharacters: ReadonlySet<string> = new Set(tokens.join(""));

/** Whether `char` appears in an operator token, so it is not punctuation. */
export const isOperatorCharacter = (char: string | undefined): boolean =>
  char !== undefined && operatorCharacters.has(char);

/** The operator token at `offset`, longest match first, or `undefined`. */
const scanOperator = (source: string, offset: number): string | undefined =>
  tokens.find((token) => source.startsWith(token, offset));

/** The message of a rejected operator or `$n` parameter at `offset`, or `undefined`. */
export const unsupportedOperatorStart = (source: string, offset: number): string | undefined => {
  if (source[offset] === "$" && isDigit(source[offset + 1])) {
    return parameterMessage;
  }
  const token = scanOperator(source, offset);
  return token !== undefined && rejected.has(token) ? unsupportedOperatorMessage(token) : undefined;
};

/** One supported operator token from `table`, returned as its text; any other token fails uncommitted. */
export const operatorToken = (table: readonly string[]): Codec<string> => {
  for (const text of table) {
    if (!supportedOperators.includes(text)) {
      // oxlint-disable-next-line workspace/no-throw -- grammar construction from code-authored tokens; a bad token is a bug in our grammar
      throw new TypeError(`${JSON.stringify(text)} is not a supported operator`);
    }
  }
  const known = new Set(table);
  const expected = table.map((text) => JSON.stringify(text));
  return make({
    decode: (cursor) => {
      const token = scanOperator(cursor.source, cursor.offset);
      return token !== undefined && known.has(token)
        ? Effect.succeed(read(token, { ...cursor, offset: cursor.offset + token.length }))
        : Effect.fail(parseError(cursor, expected));
    },
    encode: (value) =>
      known.has(value)
        ? Effect.succeed(value)
        : Effect.fail(new EncodeError({ message: `Unsupported operator: ${String(value)}` })),
  });
};

/**
 * Exactly the operator token `text`. Another token at the position, such as `<=` for `<`, fails
 * uncommitted, so alternatives can try other operators.
 */
export const exactOperator = (text: string): Codec<void> => {
  const token = operatorToken([text]);
  return make<void>({
    decode: (cursor) =>
      Effect.map(token.decode(cursor), (result) => read(undefined, result.next, result.nodes)),
    encode: () => Effect.succeed(text),
  });
};
