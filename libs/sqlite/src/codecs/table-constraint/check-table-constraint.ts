import { optional, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { checkColumnConstraint } from "../column-constraint/check-column-constraint.ts";
import type { CheckColumnConstraint } from "../column-constraint/check-column-constraint.ts";
import { conflictClause } from "../conflict-clause.ts";
import type { ConflictAction } from "../conflict-clause.ts";
import type { ExpressionGrammar } from "../expression/expression-rule.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";

export interface CheckTableConstraint<Self = Expression> extends CheckColumnConstraint<Self> {
  /** SQLite reads the clause of a table CHECK and ignores it. */
  readonly onConflict?: ConflictAction;
}

/** `CHECK (expr) [ON CONFLICT action]`, over the expression of `grammar`. */
export const checkTableConstraint = <Self extends ExpressionNode>(
  grammar: Pick<ExpressionGrammar<Self>, "expression" | "isExpression" | "query">,
): Codec<CheckTableConstraint<Self>> =>
  transform(
    struct({ check: checkColumnConstraint(grammar), onConflict: optional(conflictClause) }, " "),
    {
      decode: ({ check, onConflict }): CheckTableConstraint<Self> => ({
        ...check,
        ...(onConflict === undefined ? {} : { onConflict }),
      }),
      encode: ({ expression, onConflict }: CheckTableConstraint<Self>) => ({
        check: { _tag: "Check" as const, expression },
        onConflict,
      }),
    },
  );
