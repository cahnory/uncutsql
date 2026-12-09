import { Effect } from "effect";

import { make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { isControlCharacter, isLineEnd, isWhitespace } from "./characters.ts";

/** A comment opening that trivia does not skip, with the committed error that rejects it. */
export interface MysqlTriviaRejection {
  /** The expected-text of the committed error at the opening. */
  readonly message: string;
  /** The opening, matched case-sensitively: `/*!`. */
  readonly prefix: string;
}

/**
 * The comment rules of one grammar, as data. `#`, `-- ` and non-nesting block comments are
 * always trivia; an opening listed in `rejected` is not skipped but rejected with its message,
 * checked in order before any other rule. An unterminated block comment is always rejected.
 */
export interface MysqlTrivia {
  readonly rejected: readonly MysqlTriviaRejection[];
}

/** MySQL 8.4's comment rules: version comments and optimizer hints are rejected. */
export const mysqlTrivia: MysqlTrivia = Object.freeze({
  rejected: Object.freeze([
    Object.freeze({
      message: "version comments are not supported: the server executes their content",
      prefix: "/*!",
    }),
    Object.freeze({
      message: "optimizer hints are not supported: the server applies their content",
      prefix: "/*+",
    }),
  ]),
});

/** A frozen copy of `trivia`, so that later changes to the caller's arrays have no effect. */
export const copyTrivia = (trivia: MysqlTrivia): MysqlTrivia =>
  Object.freeze({
    rejected: Object.freeze(
      trivia.rejected.map(({ message, prefix }) => {
        if (typeof prefix !== "string" || prefix === "") {
          // oxlint-disable-next-line workspace/no-throw -- grammar construction from a code-authored trivia override; an empty prefix is a bug in the dialect
          throw new TypeError("A rejected trivia prefix is a non-empty string");
        }
        return Object.freeze({ message, prefix });
      }),
    ),
  });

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

/** The rejection whose prefix starts at `position`, if any. */
const rejectionAt = (
  rejected: readonly MysqlTriviaRejection[],
  source: string,
  position: number,
): MysqlTriviaRejection | undefined =>
  rejected.find((rejection) => source.startsWith(rejection.prefix, position));

/**
 * Builds the skipper of a trivia record: it skips whitespace and comments starting at `offset`
 * and returns the offset of the first character that is not trivia. `#` and `--` start line
 * comments; `--` must be followed by whitespace, a control character or the end of input. Block
 * comments do not nest. An unterminated block comment and a rejected opening are not consumed:
 * the returned offset is their start, which the trivia codec rejects.
 */
export const triviaSkipper = (
  trivia: MysqlTrivia,
): ((source: string, offset: number) => number) => {
  const { rejected } = copyTrivia(trivia);
  return (source, offset) => {
    let position = offset;
    while (position < source.length) {
      const char = source[position];
      if (rejectionAt(rejected, source, position) !== undefined) {
        break;
      }
      if (isWhitespace(char)) {
        position++;
      } else if (char === "#") {
        position = lineCommentEnd(source, position);
      } else if (source.startsWith("--", position) && isDashDashComment(source, position)) {
        position = lineCommentEnd(source, position + 2);
      } else if (source.startsWith("/*", position)) {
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
};

/**
 * Builds the trivia codec of a trivia record: it skips trivia, then fails committed at a rejected
 * opening (with its message) or an unterminated block comment. It writes nothing.
 */
export const triviaCodec = (trivia: MysqlTrivia): Codec<void> => {
  const { rejected } = copyTrivia(trivia);
  const skip = triviaSkipper(trivia);
  return Object.freeze(
    make<void>({
      decode: ({ offset, source }) => {
        const next = skip(source, offset);
        const rejection = rejectionAt(rejected, source, next);
        if (rejection !== undefined) {
          return Effect.fail(parseError({ offset: next, source }, rejection.message, true));
        }
        if (source.startsWith("/*", next)) {
          return Effect.fail(parseError({ offset: next, source }, '"*/"', true));
        }
        return Effect.succeed(read(undefined, { offset: next, source }));
      },
      encode: () => Effect.succeed(""),
    }),
  );
};

/** The skipper of MySQL's comment rules. */
export const skipMysqlTrivia: (source: string, offset: number) => number =
  triviaSkipper(mysqlTrivia);

/** The trivia codec of MySQL's comment rules. */
export const trivia: Codec<void> = triviaCodec(mysqlTrivia);
