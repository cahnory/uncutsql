import { fromTriviaStep } from "@uncutsql/codec";
import type { Codec, TriviaStep } from "@uncutsql/codec";

export const skipSqliteTrivia = (source: string, start: number): number => {
  let offset = start;
  while (offset < source.length) {
    if (/[\t\n\f\r ]/.test(source[offset]!)) {
      // A vertical tab can continue a SQLite whitespace token but cannot start one.
      do {
        offset++;
      } while (/[\t\n\v\f\r ]/.test(source[offset] ?? ""));
    } else if (source[offset] === "\uFEFF") {
      offset++;
    } else if (source.startsWith("--", offset)) {
      const end = source.indexOf("\n", offset + 2);
      offset = end < 0 ? source.length : end;
    } else if (offset + 2 < source.length && source.startsWith("/*", offset)) {
      const end = source.indexOf("*/", offset + 2);
      offset = end < 0 ? source.length : end + 2;
    } else {
      break;
    }
  }
  return offset;
};

/** SQLite trivia never fails: an unclosed block comment runs to the end of the source. */
export const triviaStep: TriviaStep = ({ offset, source }) => ({
  offset: skipSqliteTrivia(source, offset),
  source,
});

export const trivia: Codec<void> = fromTriviaStep(triviaStep);
