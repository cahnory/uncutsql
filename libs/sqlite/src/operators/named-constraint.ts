import { Effect, Result } from "effect";

import { commit, make, ParseError, prefixed, read, repeat } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { frozen } from "../lexer/frozen.ts";
import { keyword } from "./keyword.ts";
import { skipSqliteTrivia } from "./trivia.ts";

export type Named<A> = A & { readonly name?: string };

export interface NamedConstraintRules {
  /** A label at the end of a definition item contributes no constraint to the schema. */
  readonly constraintEntry: <A extends Named<{ readonly _tag: string }>, E = never, R = never>(
    constraint: Codec<A, E, R>,
  ) => Codec<A | string, E, R>;
  /** `CONSTRAINT name`. */
  readonly constraintLabel: Codec<string>;
  /** A constraint body preceded by optional labels; the last one names it. */
  readonly namedConstraint: <A extends { readonly _tag: string }, E = never, R = never>(
    body: Codec<A, E, R>,
  ) => Codec<Named<A>, E, R>;
}

/** Constraint labels over the name codec that spells them. */
export const namedConstraintRules = (name: Codec<string>): NamedConstraintRules => {
  const constraintLabel: Codec<string> = prefixed(keyword("CONSTRAINT"), name, " ");
  const labels = repeat(constraintLabel);

  const namedConstraint = <A extends { readonly _tag: string }, E = never, R = never>(
    body: Codec<A, E, R>,
  ): Codec<Named<A>, E, R> =>
    make<Named<A>, E, R>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const parsed = yield* labels.decode(cursor);
          const name = parsed.value.at(-1);
          const result = yield* (name === undefined ? body : commit(body)).decode(parsed.next);
          const value = name === undefined ? result.value : { ...result.value, name };
          return read(value, result.next, [...parsed.nodes, ...result.nodes]);
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const sql = yield* body.encode(value);
          if (value.name === undefined) {
            return sql;
          }
          return `${yield* constraintLabel.encode(value.name)} ${sql}`;
        }),
    });

  const constraintEntry = <A extends Named<{ readonly _tag: string }>, E = never, R = never>(
    constraint: Codec<A, E, R>,
  ): Codec<A | string, E, R> =>
    make<A | string, E, R>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const parsed = yield* Effect.result(constraint.decode(cursor));
          if (Result.isSuccess(parsed)) {
            return parsed.success;
          }
          if (parsed.failure instanceof ParseError && parsed.failure.committed) {
            const prefix = yield* Effect.result(labels.decode(cursor));
            if (Result.isSuccess(prefix) && prefix.success.value.length > 0) {
              const { next, nodes } = prefix.success;
              const delimiter = next.source[skipSqliteTrivia(next.source, next.offset)];
              if (delimiter === "," || delimiter === ")") {
                return read(prefix.success.value.at(-1)!, next, nodes);
              }
            }
          }
          return yield* Effect.fail(parsed.failure);
        }),
      encode: (value) =>
        typeof value === "string" ? constraintLabel.encode(value) : constraint.encode(value),
    });

  return frozen({ constraintEntry, constraintLabel, namedConstraint });
};
