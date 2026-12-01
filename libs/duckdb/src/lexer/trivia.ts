import { Effect } from "effect";

import { make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { isLineEnd, isWhitespace } from "./characters.ts";

const nestedMessage = "nested block comments are not supported";
const unterminatedMessage = '"*/"';

/** Returns the offset of the line end that ends the comment whose body starts at `position`, or the end of input. */
const lineCommentEnd = (source: string, position: number): number => {
  let offset = position;
  while (offset < source.length && !isLineEnd(source[offset])) {
    offset++;
  }
  return offset;
};

/**
 * The committed error that rejects the block comment opening at `position`, as its expected-text,
 * or `undefined` when the comment is closed and contains no `/*`. A `/*` inside the body is
 * rejected even when the comment is closed; an unclosed comment is rejected at its opening.
 */
const blockCommentProblem = (source: string, position: number): string | undefined => {
  const close = source.indexOf("*/", position + 2);
  const limit = close < 0 ? source.length : close;
  const inner = source.indexOf("/*", position + 2);
  if (inner >= 0 && inner < limit) {
    return nestedMessage;
  }
  return close < 0 ? unterminatedMessage : undefined;
};

/**
 * Skips DuckDB trivia starting at `offset` and returns the offset of the first character that is
 * not trivia. Whitespace is space, tab, line feed, carriage return, vertical tab and form feed.
 * `--` starts a line comment and `#` is not a comment. `/* … *\/` block comments do not nest: a
 * block comment that contains `/*`, or that is never closed, is not consumed, and the returned
 * offset is its opening.
 */
export const skipDuckdbTrivia = (source: string, offset: number): number => {
  let position = offset;
  while (position < source.length) {
    if (isWhitespace(source[position])) {
      position++;
    } else if (source.startsWith("--", position)) {
      position = lineCommentEnd(source, position + 2);
    } else if (source.startsWith("/*", position)) {
      if (blockCommentProblem(source, position) !== undefined) {
        break;
      }
      position = source.indexOf("*/", position + 2) + 2;
    } else {
      break;
    }
  }
  return position;
};

/**
 * DuckDB trivia: it skips whitespace and comments, then fails committed at a block comment that
 * is nested or unclosed, at the comment's opening. It writes nothing, so it encodes to `""`.
 */
export const trivia: Codec<void> = Object.freeze(
  make<void>({
    decode: ({ offset, source }) => {
      const next = skipDuckdbTrivia(source, offset);
      const problem = source.startsWith("/*", next) ? blockCommentProblem(source, next) : undefined;
      if (problem !== undefined) {
        return Effect.fail(parseError({ offset: next, source }, problem, true));
      }
      return Effect.succeed(read(undefined, { offset: next, source }));
    },
    encode: () => Effect.succeed(""),
  }),
);
