// `EXECUTE` and `DEALLOCATE` (ADR 0075 Decision 6), as PostgreSQL 18's `ExecuteStmt` and
// `DeallocateStmt`. `PREPARE` is in `session-data.ts`.
import { Effect } from "effect";

import { parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  need,
  nonEmpty,
  openParen,
  statementCodec,
  take,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import type { Expression } from "./expression/types.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** A prepared statement and its arguments, as `EXECUTE` names them. */
export interface PreparedCall {
  /** At least one argument when present. */
  readonly arguments?: readonly Expression[];
  readonly name: string;
}

/** `EXECUTE name [(argument, …)]`. */
export interface Execute extends PreparedCall {
  readonly _tag: "Execute";
}

/** `DEALLOCATE [PREPARE] name`. */
export interface Deallocate {
  readonly _tag: "Deallocate";
  readonly name: string;
}

/** `DEALLOCATE [PREPARE] ALL`. */
export interface DeallocateAll {
  readonly _tag: "DeallocateAll";
}

export type DeallocateStatement = Deallocate | DeallocateAll;

const words = {
  all: keyword("ALL"),
  deallocate: keyword("DEALLOCATE"),
  execute: keyword("EXECUTE"),
  prepare: keyword("PREPARE"),
};

/** What follows `EXECUTE`: `name [(argument, …)]`. */
export const readPreparedCall = (
  { expression, names }: { expression: Codec<Expression>; names: PostgresNames },
  state: Reader,
) =>
  Effect.gen(function* () {
    const name = yield* need(state, names.columnId);
    const args: Expression[] = [];
    if ((yield* take(state, openParen)) !== undefined) {
      do {
        args.push(yield* need(state, expression));
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
    }
    return { ...(args.length ? { arguments: args } : {}), name };
  });

export const encodePreparedCall = (
  { expression, names }: { expression: Codec<Expression>; names: PostgresNames },
  value: PreparedCall,
) =>
  Effect.gen(function* () {
    const name = yield* names.columnId.encode(value.name);
    if (value.arguments === undefined) {
      return name;
    }
    const args: string[] = [];
    for (const item of yield* nonEmpty(value.arguments, "argument")) {
      args.push(yield* expression.encode(item));
    }
    return `${name}(${args.join(", ")})`;
  });

export const executeRule = (rules: {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
}): Codec<Execute> =>
  statementCodec<Execute>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.execute)) === undefined) {
          return yield* Effect.fail(parseError(start, "EXECUTE"));
        }
        return { _tag: "Execute" as const, ...(yield* readPreparedCall(rules, state)) };
      }),
    (value) => Effect.map(encodePreparedCall(rules, value), (call) => `EXECUTE ${call}`),
  );

export const deallocateRule = (names: PostgresNames): Codec<DeallocateStatement> =>
  statementCodec<DeallocateStatement>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.deallocate)) === undefined) {
          return yield* Effect.fail(parseError(start, "DEALLOCATE"));
        }
        const named = state.cursor;
        const read = state.nodes.length;
        const prefixed = (yield* take(state, words.prepare)) !== undefined;
        if ((yield* take(state, words.all)) !== undefined) {
          return { _tag: "DeallocateAll" as const };
        }
        const name = yield* take(state, names.columnId);
        if (name !== undefined) {
          return { _tag: "Deallocate" as const, name: name.value };
        }
        // `DEALLOCATE prepare`: the word is the name.
        if (prefixed) {
          state.cursor = named;
          state.nodes.length = read;
        }
        return { _tag: "Deallocate" as const, name: yield* need(state, names.columnId) };
      }),
    (value) =>
      value._tag === "DeallocateAll"
        ? Effect.succeed("DEALLOCATE ALL")
        : Effect.map(names.columnId.encode(value.name), (name) => `DEALLOCATE ${name}`),
  );
