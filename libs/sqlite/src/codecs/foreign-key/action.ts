import { prefixed, taggedUnion, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keywordSequence } from "../../operators/keyword-sequence.ts";
import { keyword } from "../../operators/keyword.ts";
import type { SqliteNames } from "../identifier.ts";

const action = keywordChoice(["SET NULL", "SET DEFAULT", "CASCADE", "RESTRICT", "NO ACTION"]);
export type ForeignKeyAction = "SET NULL" | "SET DEFAULT" | "CASCADE" | "RESTRICT" | "NO ACTION";

export type ForeignKeyOption =
  | { readonly _tag: "OnDelete"; readonly action: ForeignKeyAction }
  | { readonly _tag: "OnUpdate"; readonly action: ForeignKeyAction }
  | { readonly _tag: "Match"; readonly name: string };

const on = <const Tag extends "OnDelete" | "OnUpdate">(tag: Tag, word: string) =>
  transform(prefixed(keywordSequence(["ON", word]), action, " "), {
    decode: (action) => ({ _tag: tag, action }),
    encode: (value: { readonly _tag: Tag; readonly action: ForeignKeyAction }) => value.action,
  });
// ON DELETE and ON UPDATE read no name: they are built once for every lexicon.
const onDelete = on("OnDelete", "DELETE");
const onUpdate = on("OnUpdate", "UPDATE");

/** `ON DELETE`, `ON UPDATE` or `MATCH name`, over the names of one lexicon. */
export const foreignKeyOptionRule = ({ nameIdentifier }: SqliteNames): Codec<ForeignKeyOption> =>
  taggedUnion({
    OnDelete: onDelete,
    OnUpdate: onUpdate,
    Match: transform(prefixed(keyword("MATCH"), nameIdentifier, " "), {
      decode: (name) => ({ _tag: "Match" as const, name }),
      encode: (value: { readonly _tag: "Match"; readonly name: string }) => value.name,
    }),
  });
