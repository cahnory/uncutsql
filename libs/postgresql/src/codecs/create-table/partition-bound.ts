import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import type { Expression } from "../expression/types.ts";
import { keyword, numberValue } from "../lexical.ts";
import { closeParen, comma, finish, need, openParen, phrase, reader, take } from "./clauses.ts";
import type { Reader } from "./clauses.ts";
import type { PartitionBound, PartitionDatum } from "./types.ts";

/*
 * The bound of a partition (ADR 0056 Decisions 5.2 and 5.3): `FOR VALUES IN (…)`, `FOR VALUES FROM
 * (…) TO (…)`, `FOR VALUES WITH (MODULUS m, REMAINDER r)` or `DEFAULT`. One codec serves `CREATE
 * TABLE … PARTITION OF` and `ALTER TABLE … ATTACH PARTITION`.
 */

const words = {
  default: keyword("DEFAULT"),
  forValues: phrase("FOR VALUES"),
  from: keyword("FROM"),
  in: keyword("IN"),
  maxValue: keyword("MAXVALUE"),
  minValue: keyword("MINVALUE"),
  modulus: keyword("MODULUS"),
  remainder: keyword("REMAINDER"),
  to: keyword("TO"),
  with: keyword("WITH"),
};

/** An unsigned integer constant of PostgreSQL's `Iconst`: digits only, at most 2^31 - 1. */
const integerConstant = (state: Reader, what: string) =>
  Effect.gen(function* () {
    const found = yield* take(state, numberValue);
    if (found === undefined || !/^[0-9]+$/.test(found.value) || BigInt(found.value) > 2147483647n) {
      return yield* Effect.fail(parseError(state.cursor, what).with({ committed: true }));
    }
    return Number(found.value);
  });

/** `( datum [, …] )`, a datum being `read`. */
const list = <A>(state: Reader, item: () => Effect.Effect<A, ParseError>) =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const values: A[] = [yield* item()];
    while ((yield* take(state, comma)) !== undefined) {
      values.push(yield* item());
    }
    yield* need(state, closeParen);
    return values;
  });

/** The bound of a partition, its expressions read by `expression`. */
export const partitionBoundRule = (expression: Codec<Expression>): Codec<PartitionBound> => {
  const datum = (state: Reader) =>
    Effect.gen(function* () {
      if ((yield* take(state, words.minValue)) !== undefined) {
        return { _tag: "MinValue" } as PartitionDatum;
      }
      if ((yield* take(state, words.maxValue)) !== undefined) {
        return { _tag: "MaxValue" } as PartitionDatum;
      }
      return (yield* need(state, expression)) as PartitionDatum;
    });
  const encodeDatum = (value: PartitionDatum) =>
    value._tag === "MinValue"
      ? Effect.succeed("MINVALUE")
      : value._tag === "MaxValue"
        ? Effect.succeed("MAXVALUE")
        : expression.encode(value);
  const encodeList = (values: readonly PartitionDatum[], what: string) =>
    Effect.gen(function* () {
      if (!Array.isArray(values) || values.length === 0) {
        return yield* encodeError(`${what} needs at least one value`);
      }
      const parts: string[] = [];
      for (const value of values) {
        parts.push(yield* encodeDatum(value));
      }
      return `(${parts.join(", ")})`;
    });
  return located(
    "PartitionBound",
    make<PartitionBound>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.default)) !== undefined) {
            return finish(state, { _tag: "Default" as const });
          }
          if ((yield* take(state, words.forValues)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "FOR VALUES or DEFAULT"));
          }
          if ((yield* take(state, words.in)) !== undefined) {
            const values = yield* list(state, () => need(state, expression));
            return finish(state, { _tag: "In" as const, values });
          }
          if ((yield* take(state, words.from)) !== undefined) {
            const from = yield* list(state, () => datum(state));
            yield* need(state, words.to);
            const to = yield* list(state, () => datum(state));
            return finish(state, { _tag: "Range" as const, from, to });
          }
          if ((yield* take(state, words.with)) !== undefined) {
            yield* need(state, openParen);
            let modulus: number | undefined;
            let remainder: number | undefined;
            do {
              const start = state.cursor;
              if ((yield* take(state, words.modulus)) !== undefined) {
                modulus = yield* integerConstant(state, "a modulus");
              } else if ((yield* take(state, words.remainder)) !== undefined) {
                remainder = yield* integerConstant(state, "a remainder");
              } else {
                return yield* Effect.fail(
                  parseError(start, "MODULUS or REMAINDER").with({ committed: true }),
                );
              }
            } while ((yield* take(state, comma)) !== undefined);
            if (modulus === undefined || remainder === undefined) {
              return yield* Effect.fail(
                parseError(state.cursor, "MODULUS and REMAINDER").with({ committed: true }),
              );
            }
            yield* need(state, closeParen);
            return finish(state, { _tag: "Hash" as const, modulus, remainder });
          }
          return yield* Effect.fail(
            parseError(state.cursor, "IN, FROM or WITH").with({ committed: true }),
          );
        }),
      encode: (value) =>
        Effect.gen(function* () {
          switch (value._tag) {
            case "Default":
              return "DEFAULT";
            case "In":
              return `FOR VALUES IN ${yield* encodeList(value.values, "IN")}`;
            case "Range":
              return `FOR VALUES FROM ${yield* encodeList(value.from, "FROM")} TO ${yield* encodeList(value.to, "TO")}`;
            case "Hash":
              if (
                !Number.isInteger(value.modulus) ||
                !Number.isInteger(value.remainder) ||
                value.modulus < 0 ||
                value.remainder < 0
              ) {
                return yield* encodeError("A hash bound needs a modulus and a remainder");
              }
              return `FOR VALUES WITH (MODULUS ${value.modulus}, REMAINDER ${value.remainder})`;
            default:
              return yield* encodeError("Unknown partition bound");
          }
        }),
    }),
  );
};
