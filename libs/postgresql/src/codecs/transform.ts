import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { routineReferenceCodec } from "./alter-function.ts";
import type { RoutineReference } from "./alter-function.ts";
import {
  closeParen,
  comma,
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

/**
 * `CREATE [OR REPLACE] TRANSFORM FOR type LANGUAGE lang ( FROM SQL WITH FUNCTION f [(args)] [, TO SQL
 * WITH FUNCTION g [(args)]] )`, the elements in either order and either one alone. The node keeps
 * `FROM SQL` first, the canonical order.
 */
export interface CreateTransform {
  readonly _tag: "CreateTransform";
  readonly fromSql?: RoutineReference;
  readonly language: string;
  readonly orReplace?: true;
  readonly toSql?: RoutineReference;
  readonly type: TypeName;
}

/** `DROP TRANSFORM [IF EXISTS] FOR type LANGUAGE lang [CASCADE | RESTRICT]`; `RESTRICT` is read and not kept. */
export interface DropTransform {
  readonly _tag: "DropTransform";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly language: string;
  readonly type: TypeName;
}

const words = {
  create: keyword("CREATE"),
  drop: keyword("DROP"),
  for: keyword("FOR"),
  fromSql: phrase("FROM SQL WITH FUNCTION"),
  ifExists: phrase("IF EXISTS"),
  language: keyword("LANGUAGE"),
  orReplace: phrase("OR REPLACE"),
  toSql: phrase("TO SQL WITH FUNCTION"),
  transform: keyword("TRANSFORM"),
};

/** Builds `CREATE TRANSFORM`. */
export const createTransformRule = ({
  names,
  typeName,
}: {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}): Codec<CreateTransform> => {
  const reference = routineReferenceCodec(names, typeName);
  return located(
    "CreateTransform",
    make<CreateTransform>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TRANSFORM"));
          }
          const orReplace = (yield* take(state, words.orReplace)) !== undefined;
          if ((yield* take(state, words.transform)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TRANSFORM"));
          }
          yield* need(state, words.for);
          const type = yield* need(state, typeName);
          yield* need(state, words.language);
          const language = yield* need(state, names.columnId);
          yield* need(state, openParen);
          let fromSql: RoutineReference | undefined;
          let toSql: RoutineReference | undefined;
          // One element, or both in either order (PostgreSQL's `transform_element_list`).
          if ((yield* take(state, words.fromSql)) !== undefined) {
            fromSql = yield* reference.decode(state);
            if ((yield* take(state, comma)) !== undefined) {
              yield* need(state, words.toSql);
              toSql = yield* reference.decode(state);
            }
          } else {
            yield* need(state, words.toSql);
            toSql = yield* reference.decode(state);
            if ((yield* take(state, comma)) !== undefined) {
              yield* need(state, words.fromSql);
              fromSql = yield* reference.decode(state);
            }
          }
          yield* need(state, closeParen);
          return finish(state, {
            _tag: "CreateTransform" as const,
            ...(fromSql === undefined ? {} : { fromSql }),
            language,
            ...(orReplace ? { orReplace: true as const } : {}),
            ...(toSql === undefined ? {} : { toSql }),
            type,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.orReplace !== undefined && value.orReplace !== true) {
            return yield* encodeError("A transform's OR REPLACE is true when present");
          }
          if (value.fromSql === undefined && value.toSql === undefined) {
            return yield* encodeError("A transform has a FROM SQL or a TO SQL function");
          }
          const elements: string[] = [];
          if (value.fromSql !== undefined) {
            elements.push(`FROM SQL WITH FUNCTION ${yield* reference.encode(value.fromSql)}`);
          }
          if (value.toSql !== undefined) {
            elements.push(`TO SQL WITH FUNCTION ${yield* reference.encode(value.toSql)}`);
          }
          return `CREATE ${value.orReplace === true ? "OR REPLACE " : ""}TRANSFORM FOR ${yield* typeName.encode(value.type)} LANGUAGE ${yield* names.columnId.encode(value.language)} (${elements.join(", ")})`;
        }),
    }),
  );
};

/** Builds `DROP TRANSFORM`. */
export const dropTransformRule = ({
  names,
  typeName,
}: {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}): Codec<DropTransform> =>
  located(
    "DropTransform",
    make<DropTransform>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state: Reader = reader(cursor);
          if ((yield* take(state, words.drop)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP TRANSFORM"));
          }
          yield* need(state, words.transform);
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          yield* need(state, words.for);
          const type = yield* need(state, typeName);
          yield* need(state, words.language);
          const language = yield* need(state, names.columnId);
          return finish(state, {
            _tag: "DropTransform" as const,
            ...(yield* takeDropBehavior(state)),
            ...(ifExists ? { ifExists: true as const } : {}),
            language,
            type,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (
            (value.ifExists !== undefined && value.ifExists !== true) ||
            (value.cascade !== undefined && value.cascade !== true)
          ) {
            return yield* encodeError("A transform drop's flags are true when present");
          }
          return `DROP TRANSFORM ${value.ifExists === true ? "IF EXISTS " : ""}FOR ${yield* typeName.encode(value.type)} LANGUAGE ${yield* names.columnId.encode(value.language)}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
