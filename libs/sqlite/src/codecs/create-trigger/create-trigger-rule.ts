import {
  followedBy,
  optional,
  prefixed,
  repeat,
  struct,
  taggedUnion,
  transform,
} from "@uncutsql/codec";
import type { Codec, Value } from "@uncutsql/codec";

import { flag } from "../../operators/flag.ts";
import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keywordSequence } from "../../operators/keyword-sequence.ts";
import { keyword } from "../../operators/keyword.ts";
import { punctuation } from "../../operators/punctuation.ts";
import { createRelationHeader } from "../create-table-header.ts";
import type { Expression } from "../expression/types.ts";
import { nameIdentifier } from "../identifier.ts";
import { tableReference } from "../table-reference.ts";
import type { triggerActionRule } from "./trigger-action-rule.ts";

export type TriggerAction = Value<ReturnType<typeof triggerActionRule>>;

const simpleEvent = <const Tag extends "INSERT" | "DELETE">(tag: Tag) =>
  transform(keyword(tag), {
    decode: () => ({ _tag: tag }),
    encode: (_event: { readonly _tag: Tag }) => undefined,
  });
const event = taggedUnion({
  INSERT: simpleEvent("INSERT"),
  DELETE: simpleEvent("DELETE"),
  UPDATE: transform(
    prefixed(
      keyword("UPDATE"),
      optional(
        prefixed(
          keyword("OF"),
          repeat(nameIdentifier, { min: 1, separator: punctuation(",", ", ") }),
          " ",
        ),
      ),
      " ",
    ),
    {
      decode: (columns) => ({ _tag: "UPDATE" as const, columns }),
      encode: (value) => value.columns,
    },
  ),
});

/** Builds CREATE TRIGGER without its terminator, over its WHEN expression and actions. */
export const createTriggerBodyRule = (
  expression: Codec<Expression>,
  triggerAction: Codec<TriggerAction>,
) => {
  const syntax = struct(
    {
      header: createRelationHeader("TRIGGER"),
      timing: optional(keywordChoice(["BEFORE", "AFTER", "INSTEAD OF"])),
      event,
      target: prefixed(keyword("ON"), tableReference, " "),
      forEachRow: flag(keywordSequence(["FOR", "EACH", "ROW"])),
      when: optional(prefixed(keyword("WHEN"), expression, " ")),
      actions: prefixed(
        keyword("BEGIN"),
        followedBy(
          repeat(followedBy(triggerAction, punctuation(";")), { join: " ", min: 1 }),
          keyword("END"),
          " ",
        ),
        " ",
      ),
    },
    " ",
  );
  return transform(syntax, {
    decode: ({ header, ...body }) => ({ _tag: "CreateTrigger" as const, ...header, ...body }),
    encode: (value) => ({ header: value, ...value }),
  });
};
export type CreateTrigger = Value<ReturnType<typeof createTriggerBodyRule>>;
