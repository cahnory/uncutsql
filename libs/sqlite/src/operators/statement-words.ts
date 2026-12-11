// What the statements built from optional words share.
import { Effect, Result } from "effect";

import { EncodeError, make } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

/** Whether `word` is next, and the cursor after it when it is. */
export const accept = <A>(word: Codec<A>, cursor: Cursor) =>
  Effect.map(Effect.result(word.decode(cursor)), (result) =>
    Result.isSuccess(result)
      ? { found: true, next: result.success.next }
      : { found: false, next: cursor },
  );

/** The words that are present, as the statement is written. */
export const words = (...items: readonly (string | false | undefined)[]) =>
  items.filter(Boolean).join(" ");

/** `codec`, which fails to write a value of another statement. */
export const statement = <A extends { readonly _tag: string }>(
  tag: A["_tag"],
  decode: Codec<A>["decode"],
  encode: (value: A) => Effect.Effect<string, EncodeError>,
): Codec<A> =>
  make<A>({
    decode,
    encode: (value) =>
      value._tag === tag
        ? encode(value)
        : Effect.fail(new EncodeError({ message: `Expected a ${tag} statement` })),
  });
