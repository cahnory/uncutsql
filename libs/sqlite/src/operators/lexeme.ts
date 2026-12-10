import { make } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { skipSqliteTrivia } from "./trivia.ts";

/**
 * Skip leading trivia outside the located codec, keeping spans on actual tokens. The skip is a
 * direct call rather than a decode of `trivia`: every token attempt pays it, and trivia never
 * fails in SQLite.
 */
export const lexeme = <A, E, R>(codec: Codec<A, E, R>): Codec<A, E, R> =>
  make({
    decode: ({ offset, source }) =>
      codec.decode({ offset: skipSqliteTrivia(source, offset), source }),
    encode: codec.encode,
  });
