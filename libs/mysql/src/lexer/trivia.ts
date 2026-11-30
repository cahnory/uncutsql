import { Effect } from "effect";

import { make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { isControlCharacter, isLineEnd, isWhitespace } from "./characters.ts";

const versionCommentMessage = "version comments are not supported: MySQL executes their content";
const optimizerHintMessage = "optimizer hints are not supported: MySQL applies their content";

/** Returns the offset of the line end that ends the comment starting at `position`, or the end of input. */
const lineCommentEnd = (source: string, position: number): number => {
  let offset = position;
  while (offset < source.length && !isLineEnd(source[offset])) {
    offset++;
  }
  return offset;
};

/** `--` starts a comment only before whitespace, a control character or the end of input. */
const isDashDashComment = (source: string, position: number): boolean => {
  const next = source[position + 2];
  return next === undefined || isWhitespace(next) || isControlCharacter(next);
};

/**
 * Skips whitespace and comments starting at `offset` and returns the offset of the first
 * character that is not trivia. `#` and `--` start line comments; `--` must be followed by
 * whitespace, a control character or the end of input. Block comments do not nest. An
 * unterminated block comment, a version comment `/*!` and an optimizer hint `/*+` are not
 * consumed: the returned offset is their opening `/*`, which the trivia codec rejects.
 */
export const skipMysqlTrivia = (source: string, offset: number): number => {
  let position = offset;
  while (position < source.length) {
    const char = source[position];
    if (isWhitespace(char)) {
      position++;
    } else if (char === "#") {
      position = lineCommentEnd(source, position);
    } else if (source.startsWith("--", position) && isDashDashComment(source, position)) {
      position = lineCommentEnd(source, position + 2);
    } else if (source.startsWith("/*", position)) {
      if (source.startsWith("/*!", position) || source.startsWith("/*+", position)) {
        break;
      }
      const end = source.indexOf("*/", position + 2);
      if (end < 0) {
        break;
      }
      position = end + 2;
    } else {
      break;
    }
  }
  return position;
};

export const trivia: Codec<void> = make<void>({
  decode: ({ offset, source }) => {
    const next = skipMysqlTrivia(source, offset);
    if (source.startsWith("/*!", next)) {
      return Effect.fail(parseError({ offset: next, source }, versionCommentMessage, true));
    }
    if (source.startsWith("/*+", next)) {
      return Effect.fail(parseError({ offset: next, source }, optimizerHintMessage, true));
    }
    if (source.startsWith("/*", next)) {
      return Effect.fail(parseError({ offset: next, source }, '"*/"', true));
    }
    return Effect.succeed(read(undefined, { offset: next, source }));
  },
  encode: () => Effect.succeed(""),
});
