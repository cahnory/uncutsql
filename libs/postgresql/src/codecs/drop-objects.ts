// `DROP INDEX`, `DROP [MATERIALIZED] VIEW`, `DROP TRIGGER` and `DROP TYPE` of one object, as
// migrations write them (ADR 0036). `IF EXISTS`, `CASCADE`, `RESTRICT` and lists are committed
// errors.
import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import {
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  peek,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { encodeError, rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** `DROP INDEX [CONCURRENTLY] [schema.]name`. */
export interface DropIndex {
  readonly _tag: "DropIndex";
  /** `CONCURRENTLY`, written. */
  readonly concurrently?: true;
  readonly name: string;
  readonly schema?: string;
}

/** `DROP [MATERIALIZED] VIEW [schema.]name`. */
export interface DropView {
  readonly _tag: "DropView";
  /** `MATERIALIZED`, written. */
  readonly materialized?: true;
  readonly name: string;
  readonly schema?: string;
}

/** `DROP TRIGGER name ON [schema.]relation`. `schema` and `table` name the relation. */
export interface DropTrigger {
  readonly _tag: "DropTrigger";
  readonly name: string;
  readonly schema?: string;
  readonly table: string;
}

/** `DROP TYPE [schema.]name`. */
export interface DropType {
  readonly _tag: "DropType";
  readonly name: string;
  readonly schema?: string;
}

const words = {
  cascade: keyword("CASCADE"),
  concurrently: keyword("CONCURRENTLY"),
  drop: keyword("DROP"),
  ifExists: phrase("IF EXISTS"),
  index: keyword("INDEX"),
  materialized: keyword("MATERIALIZED"),
  on: keyword("ON"),
  restrict: keyword("RESTRICT"),
  trigger: keyword("TRIGGER"),
  type: keyword("TYPE"),
  view: keyword("VIEW"),
};

/** Builds `DROP TYPE`. */
export const dropTypeRule = (names: PostgresNames): Codec<DropType> =>
  located(
    "DropType",
    make<DropType>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.type)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP TYPE"));
          }
          yield* rejectIfExists(state, "DROP TYPE");
          const type = yield* decodeQualifiedName(names, state);
          yield* rejectTail(state, "DROP TYPE");
          return finish(state, { _tag: "DropType" as const, ...type });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const type = yield* encodeQualifiedName(names, target(value.name, value.schema));
          return `DROP TYPE ${type}`;
        }),
    }),
  );

const notYet = (what: string): string => `supported syntax (${what} is not supported yet)`;

const rejectIfExists = (state: Reader, statement: string): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    if (yield* peek(state, words.ifExists)) {
      return yield* rejectAt(state.cursor, notYet(`${statement} IF EXISTS`));
    }
  });

/** Rejects a list of objects and a drop behavior after the dropped one. */
const rejectTail = (state: Reader, statement: string): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    for (const [word, what] of [
      [comma, `${statement} of several objects`],
      [words.cascade, `${statement} … CASCADE`],
      [words.restrict, `${statement} … RESTRICT`],
    ] as const) {
      if (yield* peek(state, word)) {
        return yield* rejectAt(state.cursor, notYet(what));
      }
    }
  });

const target = (name: string, schema: string | undefined) =>
  schema === undefined ? { name } : { name, schema };

/** Builds `DROP INDEX`. */
export const dropIndexRule = (names: PostgresNames): Codec<DropIndex> =>
  located(
    "DropIndex",
    make<DropIndex>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.index)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP INDEX"));
          }
          const concurrently = (yield* take(state, words.concurrently)) !== undefined;
          yield* rejectIfExists(state, "DROP INDEX");
          const index = yield* decodeQualifiedName(names, state);
          yield* rejectTail(state, "DROP INDEX");
          return finish(state, {
            _tag: "DropIndex" as const,
            ...(concurrently ? { concurrently: true as const } : {}),
            ...index,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.concurrently !== undefined && value.concurrently !== true) {
            return yield* encodeError("An index drop's concurrently flag is true when present");
          }
          const index = yield* encodeQualifiedName(names, target(value.name, value.schema));
          return `DROP INDEX ${value.concurrently === true ? "CONCURRENTLY " : ""}${index}`;
        }),
    }),
  );

/** Builds `DROP [MATERIALIZED] VIEW`. */
export const dropViewRule = (names: PostgresNames): Codec<DropView> =>
  located(
    "DropView",
    make<DropView>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.drop)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP VIEW"));
          }
          const materialized = (yield* take(state, words.materialized)) !== undefined;
          if ((yield* take(state, words.view)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP VIEW"));
          }
          const statement = materialized ? "DROP MATERIALIZED VIEW" : "DROP VIEW";
          yield* rejectIfExists(state, statement);
          const view = yield* decodeQualifiedName(names, state);
          yield* rejectTail(state, statement);
          return finish(state, {
            _tag: "DropView" as const,
            ...(materialized ? { materialized: true as const } : {}),
            ...view,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.materialized !== undefined && value.materialized !== true) {
            return yield* encodeError("A view drop's materialized flag is true when present");
          }
          const view = yield* encodeQualifiedName(names, target(value.name, value.schema));
          return `DROP ${value.materialized === true ? "MATERIALIZED VIEW" : "VIEW"} ${view}`;
        }),
    }),
  );

/** Builds `DROP TRIGGER … ON`. */
export const dropTriggerRule = (names: PostgresNames): Codec<DropTrigger> =>
  located(
    "DropTrigger",
    make<DropTrigger>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.trigger)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP TRIGGER"));
          }
          yield* rejectIfExists(state, "DROP TRIGGER");
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          const relation = yield* decodeQualifiedName(names, state);
          yield* rejectTail(state, "DROP TRIGGER");
          return finish(state, {
            _tag: "DropTrigger" as const,
            name,
            ...(relation.schema === undefined ? {} : { schema: relation.schema }),
            table: relation.name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const name = yield* names.columnId.encode(value.name);
          const relation = yield* encodeQualifiedName(names, target(value.table, value.schema));
          return `DROP TRIGGER ${name} ON ${relation}`;
        }),
    }),
  );
