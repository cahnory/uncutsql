// The `DROP` statements of every object but tables, as migrations write them (ADR 0036). Triggers
// and extensions are dropped one at a time, without a drop behavior; functions in lists that end
// with `RESTRICT`; views, indexes, sequences, schemas and types in lists, with `IF EXISTS` and an
// optional `CASCADE` or `RESTRICT` (ADR 0056 Decision 9, ADR 0057 Decision 5.9, ADR 0061 Decision
// 3.5). Elsewhere `CASCADE` is a committed error.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { encodeExtensionName, readExtensionName } from "./create-extension.ts";
import { functionType } from "./create-function.ts";
import type { FunctionType } from "./create-function.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { TypeName } from "./type-name.ts";

/** `[schema.]name` of a dropped index. */
export interface DroppedIndex {
  readonly name: string;
  readonly schema?: string;
}

/** `DROP INDEX [CONCURRENTLY] [IF EXISTS] [schema.]name [, …] [CASCADE | RESTRICT]`. */
export interface DropIndex {
  readonly _tag: "DropIndex";
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  /** `CONCURRENTLY`, written. */
  readonly concurrently?: true;
  /** `IF EXISTS`, written: a missing index is skipped. */
  readonly ifExists?: true;
  /** At least one index, in written order. */
  readonly indexes: readonly DroppedIndex[];
}

/** `[schema.]name` of a dropped view. */
export interface DroppedView {
  readonly name: string;
  readonly schema?: string;
}

/** `DROP [MATERIALIZED] VIEW [IF EXISTS] [schema.]name [, …] [CASCADE | RESTRICT]`. */
export interface DropView {
  readonly _tag: "DropView";
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  /** `IF EXISTS`, written: a missing view is skipped. */
  readonly ifExists?: true;
  /** `MATERIALIZED`, written. */
  readonly materialized?: true;
  /** At least one view, in written order. */
  readonly views: readonly DroppedView[];
}

/** `DROP TRIGGER name ON [schema.]relation`. `schema` and `table` name the relation. */
export interface DropTrigger {
  readonly _tag: "DropTrigger";
  readonly name: string;
  readonly schema?: string;
  readonly table: string;
}

/** `[schema.]name` of a dropped type. */
export interface DroppedType {
  readonly name: string;
  readonly schema?: string;
}

/** `DROP TYPE [IF EXISTS] [schema.]name [, …] [CASCADE | RESTRICT]`. */
export interface DropType {
  readonly _tag: "DropType";
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  /** `IF EXISTS`, written: a missing type is skipped. */
  readonly ifExists?: true;
  /** At least one type, in written order. */
  readonly types: readonly DroppedType[];
}

/** `DROP SEQUENCE [IF EXISTS] [schema.]name [, …] [CASCADE | RESTRICT]`. */
export interface DropSequence {
  readonly _tag: "DropSequence";
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  /** `IF EXISTS`, written: a missing sequence is skipped. */
  readonly ifExists?: true;
  /** At least one sequence, in written order. */
  readonly sequences: readonly { readonly name: string; readonly schema?: string }[];
}

/** `[schema.]name(type, …)` of a dropped function: its input argument types. */
export interface DroppedFunction {
  readonly arguments: readonly { readonly type: FunctionType }[];
  readonly name: string;
  readonly schema?: string;
}

/** `DROP FUNCTION [schema.]name(types) [, …] RESTRICT`. */
export interface DropFunction {
  readonly _tag: "DropFunction";
  /** At least one function, in written order. */
  readonly functions: readonly DroppedFunction[];
}

/** `DROP SCHEMA [IF EXISTS] name [, …] [CASCADE | RESTRICT]`. */
export interface DropSchema {
  readonly _tag: "DropSchema";
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  /** `IF EXISTS`, written: a missing schema is skipped. */
  readonly ifExists?: true;
  /** At least one schema, in written order. */
  readonly schemas: readonly string[];
}

/** `DROP EXTENSION name`. */
export interface DropExtension {
  readonly _tag: "DropExtension";
  readonly name: string;
  /** The name was written in quotes that it does not need. */
  readonly quoted?: true;
}

const words = {
  cascade: keyword("CASCADE"),
  concurrently: keyword("CONCURRENTLY"),
  drop: keyword("DROP"),
  extension: keyword("EXTENSION"),
  function: keyword("FUNCTION"),
  ifExists: phrase("IF EXISTS"),
  in: keyword("IN"),
  index: keyword("INDEX"),
  inout: keyword("INOUT"),
  materialized: keyword("MATERIALIZED"),
  on: keyword("ON"),
  out: keyword("OUT"),
  restrict: keyword("RESTRICT"),
  schema: keyword("SCHEMA"),
  sequence: keyword("SEQUENCE"),
  trigger: keyword("TRIGGER"),
  type: keyword("TYPE"),
  variadic: keyword("VARIADIC"),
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
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const types: DroppedType[] = [yield* decodeQualifiedName(names, state)];
          while ((yield* take(state, comma)) !== undefined) {
            types.push(yield* decodeQualifiedName(names, state));
          }
          // RESTRICT is the default behavior: it is read and not kept.
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropType" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            types,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A type drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("A type drop's cascade flag is true when present");
          }
          if (!Array.isArray(value.types) || value.types.length === 0) {
            return yield* encodeError("A DROP TYPE names at least one type");
          }
          const written = yield* Effect.forEach(value.types as readonly DroppedType[], (item) =>
            encodeQualifiedName(names, target(item.name, item.schema)),
          );
          return `DROP TYPE ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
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
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const indexes: DroppedIndex[] = [yield* decodeQualifiedName(names, state)];
          while ((yield* take(state, comma)) !== undefined) {
            indexes.push(yield* decodeQualifiedName(names, state));
          }
          // RESTRICT is the default behavior: it is read and not kept.
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropIndex" as const,
            ...behavior,
            ...(concurrently ? { concurrently: true as const } : {}),
            ...(ifExists ? { ifExists: true as const } : {}),
            indexes,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.concurrently !== undefined && value.concurrently !== true) {
            return yield* encodeError("An index drop's concurrently flag is true when present");
          }
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("An index drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("An index drop's cascade flag is true when present");
          }
          if (!Array.isArray(value.indexes) || value.indexes.length === 0) {
            return yield* encodeError("A DROP INDEX names at least one index");
          }
          const written = yield* Effect.forEach(value.indexes as readonly DroppedIndex[], (item) =>
            encodeQualifiedName(names, target(item.name, item.schema)),
          );
          return `DROP INDEX ${value.concurrently === true ? "CONCURRENTLY " : ""}${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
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
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const views: DroppedView[] = [yield* decodeQualifiedName(names, state)];
          while ((yield* take(state, comma)) !== undefined) {
            views.push(yield* decodeQualifiedName(names, state));
          }
          // RESTRICT is the default behavior: it is read and not kept.
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropView" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            ...(materialized ? { materialized: true as const } : {}),
            views,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.materialized !== undefined && value.materialized !== true) {
            return yield* encodeError("A view drop's materialized flag is true when present");
          }
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A view drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("A view drop's cascade flag is true when present");
          }
          if (!Array.isArray(value.views) || value.views.length === 0) {
            return yield* encodeError("A DROP VIEW names at least one view");
          }
          const written = yield* Effect.forEach(value.views as readonly DroppedView[], (item) =>
            encodeQualifiedName(names, target(item.name, item.schema)),
          );
          return `DROP ${value.materialized === true ? "MATERIALIZED VIEW" : "VIEW"} ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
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

/** Reads the `RESTRICT` that ends a drop of a list. */
const readRestrict = (state: Reader, statement: string): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    if (yield* peek(state, words.cascade)) {
      return yield* rejectAt(state.cursor, notYet(`${statement} … CASCADE`));
    }
    if ((yield* take(state, words.restrict)) === undefined) {
      return yield* rejectAt(state.cursor, notYet(`${statement} without RESTRICT`));
    }
  });

/** Builds `DROP SEQUENCE`. */
export const dropSequenceRule = (names: PostgresNames): Codec<DropSequence> =>
  located(
    "DropSequence",
    make<DropSequence>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.sequence)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP SEQUENCE"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const sequences = [yield* decodeQualifiedName(names, state)];
          while ((yield* take(state, comma)) !== undefined) {
            sequences.push(yield* decodeQualifiedName(names, state));
          }
          // RESTRICT is the default behavior: it is read and not kept.
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropSequence" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            sequences,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A sequence drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("A sequence drop's cascade flag is true when present");
          }
          if (!Array.isArray(value.sequences) || value.sequences.length === 0) {
            return yield* encodeError("A DROP SEQUENCE names at least one sequence");
          }
          const written = yield* Effect.forEach(
            value.sequences as DropSequence["sequences"],
            (item) => encodeQualifiedName(names, item),
          );
          return `DROP SEQUENCE ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );

/** Builds `DROP FUNCTION`. Argument names and modes are committed errors. */
export const dropFunctionRule = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
): Codec<DropFunction> => {
  const argumentType = functionType(typeName, "argument");
  const unnamed = notYet("an argument name or mode in DROP FUNCTION");
  const decodeArgument = (state: Reader) =>
    Effect.gen(function* () {
      for (const mode of [words.in, words.inout, words.out, words.variadic]) {
        if (yield* peek(state, mode)) {
          return yield* rejectAt(state.cursor, unnamed);
        }
      }
      return { type: yield* need(state, argumentType) };
    });
  const decodeFunction = (state: Reader): Effect.Effect<DroppedFunction, ParseError> =>
    Effect.gen(function* () {
      const target = yield* decodeQualifiedName(names, state);
      if ((yield* take(state, openParen)) === undefined) {
        return yield* rejectAt(state.cursor, notYet("DROP FUNCTION without argument types"));
      }
      const types: { readonly type: FunctionType }[] = [];
      if ((yield* take(state, closeParen)) === undefined) {
        do {
          types.push(yield* decodeArgument(state));
        } while ((yield* take(state, comma)) !== undefined);
        if ((yield* take(state, closeParen)) === undefined) {
          return yield* rejectAt(state.cursor, unnamed);
        }
      }
      return { arguments: types, ...target };
    });
  const encodeFunction = (value: DroppedFunction) =>
    Effect.gen(function* () {
      if (!Array.isArray(value.arguments)) {
        return yield* encodeError("A dropped function needs an argument list");
      }
      const target_ = yield* encodeQualifiedName(names, target(value.name, value.schema));
      const types = yield* Effect.forEach(value.arguments as DroppedFunction["arguments"], (item) =>
        argumentType.encode(item.type),
      );
      return `${target_}(${types.join(", ")})`;
    });
  return located(
    "DropFunction",
    make<DropFunction>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.function)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP FUNCTION"));
          }
          yield* rejectIfExists(state, "DROP FUNCTION");
          const functions = [yield* decodeFunction(state)];
          while ((yield* take(state, comma)) !== undefined) {
            functions.push(yield* decodeFunction(state));
          }
          yield* readRestrict(state, "DROP FUNCTION");
          return finish(state, { _tag: "DropFunction" as const, functions });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.functions) || value.functions.length === 0) {
            return yield* encodeError("A DROP FUNCTION names at least one function");
          }
          const written = yield* Effect.forEach(
            value.functions as readonly DroppedFunction[],
            encodeFunction,
          );
          return `DROP FUNCTION ${written.join(", ")} RESTRICT`;
        }),
    }),
  );
};

/** Builds `DROP SCHEMA`. */
export const dropSchemaRule = (names: PostgresNames): Codec<DropSchema> =>
  located(
    "DropSchema",
    make<DropSchema>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.schema)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP SCHEMA"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const schemas: string[] = [yield* need(state, names.columnId)];
          while ((yield* take(state, comma)) !== undefined) {
            schemas.push(yield* need(state, names.columnId));
          }
          // RESTRICT is the default behavior: it is read and not kept.
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropSchema" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            schemas,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A schema drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("A schema drop's cascade flag is true when present");
          }
          if (!Array.isArray(value.schemas) || value.schemas.length === 0) {
            return yield* encodeError("A DROP SCHEMA names at least one schema");
          }
          const written = yield* Effect.forEach(value.schemas as readonly string[], (item) =>
            names.columnId.encode(item),
          );
          return `DROP SCHEMA ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );

/** Builds `DROP EXTENSION`. */
export const dropExtensionRule = (names: PostgresNames): Codec<DropExtension> =>
  located(
    "DropExtension",
    make<DropExtension>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.extension)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP EXTENSION"));
          }
          yield* rejectIfExists(state, "DROP EXTENSION");
          const name = yield* readExtensionName(names, state);
          yield* rejectTail(state, "DROP EXTENSION");
          return finish(state, { _tag: "DropExtension" as const, ...name });
        }),
      encode: (value) =>
        Effect.map(encodeExtensionName(names, value), (name) => `DROP EXTENSION ${name}`),
    }),
  );
