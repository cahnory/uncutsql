// `CREATE CAST` and `DROP CAST` (ADR 0073 Decision 5.1), as PostgreSQL 18's `CreateCastStmt` and the
// object form of `DROP` read them.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { routineReferenceCodec } from "./alter-function.ts";
import type { RoutineReference } from "./alter-function.ts";
import {
  closeParen,
  finish,
  need,
  openParen,
  phrase,
  reader,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { TypeName } from "./type-name.ts";

/** How a cast converts: through a function, as the same bytes, or through the text forms. */
export type CreateCastMethod = "binary" | "function" | "inout";

/**
 * `CREATE CAST (source AS target) WITH FUNCTION f [(args)] | WITHOUT FUNCTION | WITH INOUT
 * [AS ASSIGNMENT | AS IMPLICIT]`. `function` is present exactly for `WITH FUNCTION`.
 */
export interface CreateCast {
  readonly _tag: "CreateCast";
  readonly context?: "ASSIGNMENT" | "IMPLICIT";
  readonly function?: RoutineReference;
  readonly method: CreateCastMethod;
  readonly source: TypeName;
  readonly target: TypeName;
}

/** `DROP CAST [IF EXISTS] (source AS target) [CASCADE | RESTRICT]`; `RESTRICT` is read and not kept. */
export interface DropCast {
  readonly _tag: "DropCast";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly source: TypeName;
  readonly target: TypeName;
}

const words = {
  as: keyword("AS"),
  assignment: phrase("AS ASSIGNMENT"),
  cast: keyword("CAST"),
  create: keyword("CREATE"),
  drop: keyword("DROP"),
  ifExists: phrase("IF EXISTS"),
  implicit: phrase("AS IMPLICIT"),
  withFunction: phrase("WITH FUNCTION"),
  withInout: phrase("WITH INOUT"),
  withoutFunction: phrase("WITHOUT FUNCTION"),
};

const pair = (state: Reader, typeName: Codec<TypeName>) =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const source = yield* need(state, typeName);
    yield* need(state, words.as);
    const target = yield* need(state, typeName);
    yield* need(state, closeParen);
    return { source, target };
  });

/** Builds `CREATE CAST`. */
export const createCastRule = ({
  names,
  typeName,
}: {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}): Codec<CreateCast> => {
  const reference = routineReferenceCodec(names, typeName);
  return located(
    "CreateCast",
    make<CreateCast>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE CAST"));
          }
          if ((yield* take(state, words.cast)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE CAST"));
          }
          const { source, target } = yield* pair(state, typeName);
          let method: CreateCastMethod = "function";
          let routine: RoutineReference | undefined;
          if ((yield* take(state, words.withFunction)) !== undefined) {
            routine = yield* reference.decode(state);
          } else if ((yield* take(state, words.withoutFunction)) !== undefined) {
            method = "binary";
          } else {
            yield* need(state, words.withInout);
            method = "inout";
          }
          const context =
            (yield* take(state, words.assignment)) !== undefined
              ? ("ASSIGNMENT" as const)
              : (yield* take(state, words.implicit)) !== undefined
                ? ("IMPLICIT" as const)
                : undefined;
          return finish(state, {
            _tag: "CreateCast" as const,
            ...(context === undefined ? {} : { context }),
            ...(routine === undefined ? {} : { function: routine }),
            method,
            source,
            target,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if ((value.method === "function") !== (value.function !== undefined)) {
            return yield* encodeError("A cast has a function exactly when its method is function");
          }
          const how =
            value.function !== undefined
              ? `WITH FUNCTION ${yield* reference.encode(value.function)}`
              : value.method === "binary"
                ? "WITHOUT FUNCTION"
                : "WITH INOUT";
          return `CREATE CAST (${yield* typeName.encode(value.source)} AS ${yield* typeName.encode(value.target)}) ${how}${value.context === undefined ? "" : ` AS ${value.context}`}`;
        }),
    }),
  );
};

/** Builds `DROP CAST`. */
export const dropCastRule = ({
  typeName,
}: {
  readonly typeName: Codec<TypeName>;
}): Codec<DropCast> =>
  located(
    "DropCast",
    make<DropCast>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.drop)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP CAST"));
          }
          yield* need(state, words.cast);
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const { source, target } = yield* pair(state, typeName);
          return finish(state, {
            _tag: "DropCast" as const,
            ...(yield* takeDropBehavior(state)),
            ...(ifExists ? { ifExists: true as const } : {}),
            source,
            target,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (
            (value.ifExists !== undefined && value.ifExists !== true) ||
            (value.cascade !== undefined && value.cascade !== true)
          ) {
            return yield* encodeError("A cast drop's flags are true when present");
          }
          return `DROP CAST ${value.ifExists === true ? "IF EXISTS " : ""}(${yield* typeName.encode(value.source)} AS ${yield* typeName.encode(value.target)})${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
