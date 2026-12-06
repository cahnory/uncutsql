import { Effect, Result } from "effect";

import { EncodeError, read } from "./model.ts";
import type { Codec, Cursor, ParseError, Read, SourceNode } from "./model.ts";

/** Writes nothing: the encoder of a form that has no node of its own. */
export const absurd = (value: never): never => value;

export const encodeError = (message: string): Effect.Effect<never, EncodeError> =>
  Effect.fail(new EncodeError({ message }));

/** Runs `codec`; an uncommitted failure gives `undefined`, a committed one propagates. */
export const attempt = <A>(
  codec: Codec<A>,
  cursor: Cursor,
): Effect.Effect<Read<A> | undefined, ParseError> =>
  Effect.flatMap(Effect.result(codec.decode(cursor)), (result) =>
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
