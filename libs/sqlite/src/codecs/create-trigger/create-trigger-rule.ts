import {
  followedBy,
  optional,
  prefixed,
  repeat,
  struct,
  taggedUnion,
  transform,
} from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { flag } from "../../operators/flag.ts";
import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keywordSequence } from "../../operators/keyword-sequence.ts";
import { keyword } from "../../operators/keyword.ts";
import { punctuation } from "../../operators/punctuation.ts";
import { createRelationHeader } from "../create-table-header.ts";
import type { CreateTableHeader } from "../create-table-header.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";
import { nameIdentifier } from "../identifier.ts";
import type { TableReference } from "../table-reference.ts";
import { tableReference } from "../table-reference.ts";
import type { TriggerAction } from "./trigger-action-rule.ts";

export type { TriggerAction } from "./trigger-action-rule.ts";

/** The event that fires a trigger. */
export type TriggerEvent =
  | { readonly _tag: "INSERT" }
  | { readonly _tag: "DELETE" }
  | { readonly _tag: "UPDATE"; readonly columns: readonly string[] | undefined };

/** CREATE TRIGGER over the expression type `Self` of its WHEN clause and actions. */
export interface CreateTrigger<Self extends ExpressionNode = Expression> extends CreateTableHeader {
  readonly _tag: "CreateTrigger";
  readonly actions: readonly TriggerAction<Self>[];
  readonly event: TriggerEvent;
  readonly forEachRow: boolean;
  readonly target: TableReference;
  readonly timing: "BEFORE" | "AFTER" | "INSTEAD OF" | undefined;
  readonly when: Self | undefined;
}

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
export const createTriggerBodyRule = <Self extends ExpressionNode>(
  expression: Codec<Self>,
  triggerAction: Codec<TriggerAction<Self>>,
): Codec<CreateTrigger<Self>> => {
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
    decode: ({ header, ...body }): CreateTrigger<Self> => ({
      _tag: "CreateTrigger",
      ...header,
      ...body,
    }),
    encode: (value: CreateTrigger<Self>) => ({ header: value, ...value }),
  });
};
