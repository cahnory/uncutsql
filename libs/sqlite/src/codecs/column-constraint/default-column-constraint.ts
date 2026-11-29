import { Effect, Result } from "effect";

import { EncodeError, make, parseError, prefixed, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";
import { mergeErrors } from "@uncutsql/codec";

import { keyword } from "../../operators/keyword.ts";
import type { ExpressionGrammar } from "../expression/expression-rule.ts";
import type { ExpressionDecoder } from "../expression/members.ts";
import { groupedExpression } from "../expression/parenthesized-expression.ts";
import type { Expression, ExpressionNode } from "../expression/types.ts";
import { literalValue } from "../literal-value.ts";
import { signedNumber } from "../signed-number.ts";

export interface DefaultColumnConstraint<Self = Expression> {
  readonly _tag: "Default";
  readonly value: Self;
}

/**
 * `DEFAULT value`, over the expression of `grammar`.
 *
 * The value must be a constant, as classified by the members of the grammar
 * (see `ExpressionMember.constant`). A `"bare"` constant is a literal or a
 * signed number, written as is. Any other constant is written in parentheses.
 */
export const defaultColumnConstraint = <Self extends ExpressionNode>(
  grammar: ExpressionGrammar<Self>,
): Codec<DefaultColumnConstraint<Self>> => {
  const { constancy, expression, isExpression } = grammar;
  const grouped = groupedExpression(grammar);
  // DEFAULT 1 + 2 is invalid, while DEFAULT (1 + 2) is valid.
  const choices: readonly ExpressionDecoder<ExpressionNode>[] = [
    grouped.decode,
    signedNumber.decode,
    literalValue.decode,
  ];
  const defaultValue = make<Self>({
    decode: (cursor) =>
      Effect.gen(function* () {
        let best = parseError(cursor, "default value");
        for (const decode of choices) {
          const result = yield* Effect.result(decode(cursor));
          if (Result.isSuccess(result)) {
            const { value } = result.success;
            if (!isExpression(value)) {
              return yield* Effect.fail(
                parseError(cursor, `a default value other than ${value._tag}`, true),
              );
            }
            if (constancy(value) === false) {
              return yield* Effect.fail(
                parseError(
                  cursor,
                  "constant default expression without column references, parameters or RAISE",
                  true,
                ),
              );
            }
            return { ...result.success, value };
          }
          if (result.failure.committed) {
            return yield* Effect.fail(result.failure);
          }
          best = mergeErrors(best, result.failure);
        }
        return yield* Effect.fail(best);
      }),
    encode: (value) => {
      const constant = constancy(value);
      if (constant === false) {
        return Effect.fail(
          new EncodeError({
            message: "A DEFAULT expression cannot contain column references, parameters or RAISE",
          }),
        );
      }
      return constant === "bare" ? expression.encode(value) : grouped.encode(value);
    },
  });
  return transform(prefixed(keyword("DEFAULT"), defaultValue, " "), {
    decode: (value): DefaultColumnConstraint<Self> => ({ _tag: "Default", value }),
    encode: (value: DefaultColumnConstraint<Self>) => value.value,
  });
};
