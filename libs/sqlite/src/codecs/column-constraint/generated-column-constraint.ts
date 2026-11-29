import { alternatives, optional, prefixed, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keywordChoice } from "../../operators/keyword-choice.ts";
import { keywordSequence } from "../../operators/keyword-sequence.ts";
import { keyword } from "../../operators/keyword.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import type { ExpressionGrammar } from "../expression/expression-rule.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";

export interface GeneratedColumnConstraint<Self = Expression> {
  readonly _tag: "Generated";
  readonly expression: Self;
  /** Omission means VIRTUAL in SQLite, but remains omitted in the AST. */
  readonly storage?: "VIRTUAL" | "STORED";
}

const prefix = alternatives(keywordSequence(["GENERATED", "ALWAYS", "AS"]), keyword("AS"));
const storage = optional(keywordChoice(["VIRTUAL", "STORED"]));

/** `[GENERATED ALWAYS] AS (expr) [VIRTUAL | STORED]`, over the expression of `grammar`. */
export const generatedColumnConstraint = <Self extends ExpressionNode>({
  expression,
}: Pick<ExpressionGrammar<Self>, "expression">): Codec<GeneratedColumnConstraint<Self>> =>
  transform(
    prefixed(prefix, struct({ expression: parenthesized(expression), storage }, " "), " "),
    {
      decode: ({ expression, storage }): GeneratedColumnConstraint<Self> => ({
        _tag: "Generated",
        expression,
        ...(storage === undefined ? {} : { storage }),
      }),
      encode: (value: GeneratedColumnConstraint<Self>) => ({
        expression: value.expression,
        storage: value.storage,
      }),
    },
  );
