import { Effect } from "effect";

import { make, ParseError, parseError, read } from "./model.ts";
import type { Codec, Cursor, Read } from "./model.ts";
import { guarded } from "./steps.ts";
import type { TriviaStep } from "./steps.ts";

/** The message of a token start a dialect does not support, or `undefined`. */
export type UnsupportedStart = (source: string, offset: number) => string | undefined;

/**
 * The `lexeme` of a dialect: it skips `trivia`, fails committed at a token start `unsupported`
 * names, then runs `codec` at the token, so spans stay on the token. A refusal of `codec` is
 * forwarded past the same steps.
 */
export const lexemeOf =
  (trivia: TriviaStep, unsupported: UnsupportedStart = () => undefined) =>
  <A, E, R>(codec: Codec<A, E, R>): Codec<A, E, R> => {
    const tokenStart = (cursor: Cursor): Cursor | ParseError => {
      const next = trivia(cursor);
      if (next instanceof ParseError) {
        return next;
      }
      const problem = unsupported(next.source, next.offset);
      return problem === undefined ? next : parseError(next, problem, true);
    };
    const { refuse } = codec;
    return make({
      decode: (cursor) => {
        const next = tokenStart(cursor);
        return next instanceof ParseError ? Effect.fail(next) : codec.decode(next);
      },
      encode: codec.encode,
      ...(refuse === undefined
        ? {}
        : {
            refuse: (cursor: Cursor) => {
              const next = tokenStart(cursor);
              return next instanceof ParseError ? next : refuse(next);
            },
          }),
    });
  };

/** Exactly `text` at the cursor, written as `printed`; anything else fails uncommitted. */
export const exactToken = (text: string, printed = text): Codec<void> =>
  guarded(
    (cursor) =>
      cursor.source.startsWith(text, cursor.offset)
        ? undefined
        : parseError(cursor, JSON.stringify(text)),
    make<void>({
      decode: (cursor) =>
        Effect.succeed(read(undefined, { ...cursor, offset: cursor.offset + text.length })),
      encode: () => Effect.succeed(printed),
    }),
  );

/**
 * True when `source` holds `upper` at `offset`, ASCII letters compared without case. Nothing is
 * copied: keywords are matched this way at every attempt.
 */
const hasAsciiWordAt = (source: string, offset: number, upper: string): boolean => {
  if (offset + upper.length > source.length) {
    return false;
  }
  for (let index = 0; index < upper.length; index++) {
    const code = source.charCodeAt(offset + index);
    // a–z fold to A–Z; every other character compares as it is.
    const folded = code >= 97 && code <= 122 ? code - 32 : code;
    if (folded !== upper.charCodeAt(index)) {
      return false;
    }
  }
  return true;
};

/**
 * The keyword `printed` (upper case) at the cursor, ending where `continuesWord` rejects the next
 * character; it fails uncommitted, expecting `printed`. `matches` compares ASCII letters without
 * case unless a dialect folds case its own way.
 */
export const keywordToken = (
  printed: string,
  continuesWord: (char: string | undefined) => boolean,
  matches: (source: string, offset: number, printed: string) => boolean = hasAsciiWordAt,
): Codec<void> =>
  guarded(
    ({ offset, source }) =>
      matches(source, offset, printed) && !continuesWord(source[offset + printed.length])
        ? undefined
        : parseError({ offset, source }, printed),
    make<void>({
      decode: (cursor) =>
        Effect.succeed(read(undefined, { ...cursor, offset: cursor.offset + printed.length })),
      encode: () => Effect.succeed(printed),
    }),
  );

/**
 * A leaf whose whole decode is the plain `scan`: the read, or the error it fails with. The error
 * is also its refusal, so a choice can skip the leaf without decoding it.
 */
export const scanned = <A>(
  scan: (cursor: Cursor) => Read<A> | ParseError,
  encode: Codec<A>["encode"],
): Codec<A> =>
  make({
    decode: (cursor) => {
      const result = scan(cursor);
      return result instanceof ParseError ? Effect.fail(result) : Effect.succeed(result);
    },
    encode,
    refuse: (cursor) => {
      const result = scan(cursor);
      return result instanceof ParseError ? result : undefined;
    },
  });
