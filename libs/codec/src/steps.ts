import { Effect, Result } from "effect";

import { decodeOrRefuse, EncodeError, make, ParseError, read } from "./model.ts";
import type { Codec, Cursor, Read, Refusal, SourceNode } from "./model.ts";

/** Writes nothing: the encoder of a form that has no node of its own. */
export const absurd = (value: never): never => value;

export const encodeError = (message: string): Effect.Effect<never, EncodeError> =>
  Effect.fail(new EncodeError({ message }));

/** Runs `codec`; an uncommitted failure gives `undefined`, a committed one propagates. */
export const attempt = <A>(
  codec: Codec<A>,
  cursor: Cursor,
): Effect.Effect<Read<A> | undefined, ParseError> =>
  Effect.flatMap(decodeOrRefuse(codec, cursor), (result) =>
    Result.isSuccess(result)
      ? Effect.succeed(result.success)
      : result.failure.committed
        ? Effect.fail(result.failure)
        : Effect.succeed(undefined),
  );

/** `codec`, which must match: a failure is committed. */
export const expect = <A>(codec: Codec<A>, cursor: Cursor): Effect.Effect<Read<A>, ParseError> =>
  Effect.mapError(codec.decode(cursor), (error) => error.with({ committed: true }));

/** A read of `value` with one source node spanning `start` to `next`. */
export const built = <A>(
  kind: string,
  value: A,
  start: Cursor,
  next: Cursor,
  children: readonly SourceNode[],
): Read<A> => read(value, next, [{ children, end: next.offset, kind, start: start.offset }]);

/**
 * A dialect's trivia written once, as a plain step: the cursor after whitespace and comments, or
 * the committed error where trivia stops. A `lexeme` calls the step directly, because it runs
 * before every token attempt, and the trivia codec is built from the same step.
 */
export type TriviaStep = (cursor: Cursor) => Cursor | ParseError;

/** The trivia codec of `step`: it writes nothing, so it encodes to `""`. */
export const fromTriviaStep = (step: TriviaStep): Codec<void> =>
  Object.freeze(
    make<void>({
      decode: (cursor) => {
        const next = step(cursor);
        return next instanceof ParseError
          ? Effect.fail(next)
          : Effect.succeed(read(undefined, next));
      },
      encode: () => Effect.succeed(""),
    }),
  );

/**
 * `codec` behind the check `refuse`, which is also its refusal: decoding fails with the check's
 * error, and runs `codec` only when the check passes. A leaf writes its first-token check once.
 */
export const guarded = <A, E, R>(refuse: Refusal, codec: Codec<A, E, R>): Codec<A, E, R> =>
  make({
    decode: (cursor) => {
      const refused = refuse(cursor);
      return refused === undefined ? codec.decode(cursor) : Effect.fail(refused);
    },
    encode: codec.encode,
    refuse,
  });
