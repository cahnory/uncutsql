import { prefixed, taggedUnion, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordSequence } from "../../operators/keyword-sequence.ts";
import type { SqliteNames } from "../identifier.ts";
import type { IndexHint } from "./types.ts";

const notIndexed = transform(keywordSequence(["NOT", "INDEXED"]), {
  decode: () => ({ _tag: "NotIndexed" as const }),
  encode: (_value: { readonly _tag: "NotIndexed" }) => undefined,
});

/** `INDEXED BY name` or `NOT INDEXED`, over the names of one lexicon. */
export const indexHintRule = ({ nameIdentifier }: SqliteNames): Codec<IndexHint> =>
  taggedUnion({
    IndexedBy: transform(prefixed(keywordSequence(["INDEXED", "BY"]), nameIdentifier, " "), {
      decode: (name) => ({ _tag: "IndexedBy" as const, name }),
      encode: (value: { readonly _tag: "IndexedBy"; readonly name: string }) => value.name,
    }),
    NotIndexed: notIndexed,
  });
