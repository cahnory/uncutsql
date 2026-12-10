import { fromTriviaStep, parseError } from "@uncutsql/codec";
import type { Codec, TriviaStep } from "@uncutsql/codec";

import { isLineEnd, isWhitespace } from "./characters.ts";

/** Returns the offset just after the block comment opened at `start`, or `undefined` if it is unterminated. */
const blockCommentEnd = (source: string, start: number): number | undefined => {
  let depth = 0;
  let offset = start;
  while (offset < source.length) {
    if (source.startsWith("/*", offset)) {
      depth++;
      offset += 2;
    } else if (source.startsWith("*/", offset)) {
      depth--;
      offset += 2;
      if (depth === 0) {
        return offset;
      }
    } else {
      offset++;
    }
  }
  return undefined;
};

/**
 * Skips whitespace and comments starting at `offset` and returns the offset of the first
 * character that is not trivia. Block comments nest. An unterminated block comment is not
 * consumed: the returned offset is its opening `/*`, which the trivia codec rejects.
 */
export const skipPostgresTrivia = (source: string, offset: number): number => {
  let position = offset;
  while (position < source.length) {
    if (isWhitespace(source[position])) {
      position++;
    } else if (source.startsWith("--", position)) {
      position += 2;
      while (position < source.length && !isLineEnd(source[position])) {
        position++;
      }
    } else if (source.startsWith("/*", position)) {
      const end = blockCommentEnd(source, position);
      if (end === undefined) {
        break;
      }
      position = end;
    } else {
      break;
    }
  }
  return position;
};

/** Skips trivia, then fails committed at an unterminated block comment, at its opening. */
export const triviaStep: TriviaStep = ({ offset, source }) => {
  const next = skipPostgresTrivia(source, offset);
  return source.startsWith("/*", next)
    ? parseError({ offset: next, source }, '"*/"', true)
    : { offset: next, source };
};

export const trivia: Codec<void> = fromTriviaStep(triviaStep);
