import { Effect } from "effect";

import { EncodeError, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

/** `codec` limited to the values `accepts`: it refuses the others, read or written. */
export const restricted = <A>(
  codec: Codec<A>,
  expected: string,
  accepts: (value: A) => boolean,
): Codec<A> =>
  make<A>({
    decode: (cursor) =>
      Effect.flatMap(codec.decode(cursor), (result) =>
        accepts(result.value)
          ? Effect.succeed(result)
          : Effect.fail(parseError(cursor, expected, true)),
      ),
    encode: (value) =>
      accepts(value)
        ? codec.encode(value)
        : Effect.fail(new EncodeError({ message: `Expected ${expected}` })),
    ...(codec.refuse === undefined ? {} : { refuse: codec.refuse }),
  });
