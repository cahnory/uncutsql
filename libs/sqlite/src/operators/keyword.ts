import { Effect } from "effect";

import { make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { uppercaseAscii } from "@uncutsql/core/utils";

import { identifierPart } from "../lexer/characters.ts";
import { lexeme } from "./lexeme.ts";

export const keyword = (text: string): Codec<void> => {
  const canonical = uppercaseAscii(text);
  if (!/^[A-Z_]+$/.test(canonical)) {
    // oxlint-disable-next-line workspace/no-throw -- grammar construction from code-authored words; a bad word is a bug in our grammar
    throw new TypeError("keyword requires one word");
  }
  return lexeme(
    make<void>({
      decode: (cursor) => {
        const end = cursor.offset + canonical.length;
        const matches = uppercaseAscii(cursor.source.slice(cursor.offset, end)) === canonical;
        const boundary = !identifierPart.test(cursor.source[end] ?? "");
        return matches && boundary
          ? Effect.succeed(read(undefined, { ...cursor, offset: end }))
          : Effect.fail(parseError(cursor, canonical));
      },
      encode: () => Effect.succeed(canonical),
    }),
  );
};
