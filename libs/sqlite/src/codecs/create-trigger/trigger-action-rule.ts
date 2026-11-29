import { optional, prefixed, repeat, struct, taggedUnion, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keywordSequence } from "../../operators/keyword-sequence.ts";
import { keyword } from "../../operators/keyword.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { Query } from "../query/types.ts";

/** The rules a trigger body is built from, over the expression type `Self`. */
export interface TriggerRules<Self extends ExpressionNode = Expression> {
  readonly expression: Codec<Self>;
  /** The lexical record that table and column names are read from. */
  readonly lexical: SqliteLexical;
  /** The query of a SELECT action, and of the source of an INSERT action. */
  readonly select: Codec<Query<Self>>;
}

/** The conflict resolution of an INSERT or UPDATE trigger action. */
export type TriggerConflict = "ROLLBACK" | "ABORT" | "FAIL" | "IGNORE" | "REPLACE";

/** A SELECT statement of a trigger body. */
export interface TriggerSelect<Self extends ExpressionNode = Expression> {
  readonly _tag: "TriggerSelect";
  readonly value: Query<Self>;
}

/** An INSERT statement of a trigger body. */
export interface TriggerInsert<Self extends ExpressionNode = Expression> {
  readonly _tag: "TriggerInsert";
  readonly value: {
    readonly columns: readonly string[] | undefined;
    readonly conflict: TriggerConflict | undefined;
    readonly source: Query<Self>;
    readonly table: string;
  };
}

/** An UPDATE statement of a trigger body. */
export interface TriggerUpdate<Self extends ExpressionNode = Expression> {
  readonly _tag: "TriggerUpdate";
  readonly value: {
    readonly assignments: readonly { readonly column: string; readonly value: Self }[];
    readonly conflict: TriggerConflict | undefined;
    readonly table: string;
    readonly where: Self | undefined;
  };
}

/** A DELETE statement of a trigger body. */
export interface TriggerDelete<Self extends ExpressionNode = Expression> {
  readonly _tag: "TriggerDelete";
  readonly value: {
    readonly table: string;
    readonly where: Self | undefined;
  };
}

/** A statement of a trigger body, over the expression type `Self`. */
export type TriggerAction<Self extends ExpressionNode = Expression> =
  | TriggerSelect<Self>
  | TriggerInsert<Self>
  | TriggerUpdate<Self>
  | TriggerDelete<Self>;

const list = <A>(codec: Codec<A>) => repeat(codec, { min: 1, separator: punctuation(",", ", ") });
const onConflict = optional(
  prefixed(keyword("OR"), keywordChoice(["ROLLBACK", "ABORT", "FAIL", "IGNORE", "REPLACE"]), " "),
);
const action = <const Tag extends string, A>(tag: Tag, syntax: Codec<A>) =>
  transform(syntax, {
    decode: (value) => ({ _tag: tag, value }),
    encode: (action: { readonly _tag: Tag; readonly value: A }) => action.value,
  });

/** Builds a statement of a trigger body. */
export const triggerActionRule = <Self extends ExpressionNode>({
  expression,
  lexical: {
    names: { nameIdentifier },
  },
  select,
}: TriggerRules<Self>): Codec<TriggerAction<Self>> => {
  const where = optional(prefixed(keyword("WHERE"), expression, " "));
  const insert = struct(
    {
      conflict: onConflict,
      table: prefixed(keyword("INTO"), nameIdentifier, " "),
      columns: optional(parenthesized(list(nameIdentifier))),
      source: select,
    },
    " ",
  );
  const update = struct(
    {
      conflict: onConflict,
      table: nameIdentifier,
      assignments: prefixed(
        keyword("SET"),
        list(
          struct(
            { column: nameIdentifier, value: prefixed(punctuation("="), expression, " ") },
            " ",
          ),
        ),
        " ",
      ),
      where,
    },
    " ",
  );
  const remove = struct({ table: nameIdentifier, where }, " ");
  return taggedUnion({
    TriggerSelect: action("TriggerSelect", select),
    TriggerInsert: action("TriggerInsert", prefixed(keyword("INSERT"), insert, " ")),
    TriggerUpdate: action("TriggerUpdate", prefixed(keyword("UPDATE"), update, " ")),
    TriggerDelete: action(
      "TriggerDelete",
      prefixed(keywordSequence(["DELETE", "FROM"]), remove, " "),
    ),
  });
};
