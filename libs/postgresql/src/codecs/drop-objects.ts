// The `DROP` statements of every object but tables, as migrations write them (ADR 0036). Triggers
// are dropped one at a time; views, functions, procedures, routines, indexes, sequences, schemas,
// extensions and types in lists, with `IF EXISTS` and an
// optional `CASCADE` or `RESTRICT` (ADR 0056 Decision 9, ADR 0057 Decision 5.9, ADR 0061 Decision
// 3.5). Elsewhere `CASCADE` is a committed error.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { routineReferenceCodec, routineWords } from "./alter-function.ts";
import type { RoutineReference, RoutineWord } from "./alter-function.ts";
import { encodeExtensionName, readExtensionName } from "./create-extension.ts";
import {
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  phrase,
  reader,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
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

/**
 * `DROP TRIGGER [IF EXISTS] name ON [schema.]relation [CASCADE | RESTRICT]`: one trigger.
 * `schema` and `table` name the relation; `RESTRICT`, the default, is read and not kept.
 */
export interface DropTrigger {
  readonly _tag: "DropTrigger";
  readonly cascade?: true;
  /** `IF EXISTS`, written: a missing trigger, or a missing relation, is skipped. */
  readonly ifExists?: true;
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

/** `[schema.]name [(args)]` of a dropped routine: no list is allowed when the name is unique. */
export type DroppedFunction = RoutineReference;

/** `DROP {FUNCTION | PROCEDURE | ROUTINE} [IF EXISTS] name [(args)] [, …] [CASCADE | RESTRICT]`. */
export interface DropFunction {
  readonly _tag: "DropFunction";
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  /** At least one routine, in written order. */
  readonly functions: readonly DroppedFunction[];
  /** `IF EXISTS`, written: a missing routine is skipped. */
  readonly ifExists?: true;
  /** The keyword after `DROP`. */
  readonly kind: RoutineWord;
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

/** One extension of a `DROP EXTENSION`. */
export interface DroppedExtension {
  readonly name: string;
  /** The name was written in quotes that it does not need. */
  readonly quoted?: true;
}

/** `DROP EXTENSION [IF EXISTS] name [, …] [CASCADE | RESTRICT]` (ADR 0061 Decision 13.6). */
export interface DropExtension {
  readonly _tag: "DropExtension";
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  /** At least one extension, in written order. */
  readonly extensions: readonly DroppedExtension[];
  /** `IF EXISTS`, written: a missing extension is skipped. */
  readonly ifExists?: true;
}

const words = {
  cascade: keyword("CASCADE"),
  concurrently: keyword("CONCURRENTLY"),
  drop: keyword("DROP"),
  extension: keyword("EXTENSION"),
  function: keyword("FUNCTION"),
  ifExists: phrase("IF EXISTS"),
  index: keyword("INDEX"),
  materialized: keyword("MATERIALIZED"),
  on: keyword("ON"),
  procedure: keyword("PROCEDURE"),
  restrict: keyword("RESTRICT"),
  routine: keyword("ROUTINE"),
  schema: keyword("SCHEMA"),
  sequence: keyword("SEQUENCE"),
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
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          const relation = yield* decodeQualifiedName(names, state);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropTrigger" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            name,
            ...(relation.schema === undefined ? {} : { schema: relation.schema }),
            table: relation.name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const name = yield* names.columnId.encode(value.name);
          const relation = yield* encodeQualifiedName(names, target(value.table, value.schema));
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A trigger drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("A trigger drop's cascade flag is true when present");
          }
          return `DROP TRIGGER ${value.ifExists === true ? "IF EXISTS " : ""}${name} ON ${relation}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );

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

/** Builds `DROP FUNCTION`, `DROP PROCEDURE` and `DROP ROUTINE`. */
export const dropFunctionRule = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
): Codec<DropFunction> => {
  const reference = routineReferenceCodec(names, typeName);
  return located(
    "DropFunction",
    make<DropFunction>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.drop)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP FUNCTION"));
          }
          let kind: RoutineWord | undefined;
          for (const [word, codec] of routineWords) {
            if (kind === undefined && (yield* take(state, codec)) !== undefined) {
              kind = word;
            }
          }
          if (kind === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP FUNCTION"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const functions = [yield* reference.decode(state, kind === "AGGREGATE")];
          while ((yield* take(state, comma)) !== undefined) {
            functions.push(yield* reference.decode(state, kind === "AGGREGATE"));
          }
          // RESTRICT is the default behavior: it is read and not kept.
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropFunction" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            functions,
            kind,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!routineWords.some(([word]) => word === value.kind)) {
            return yield* encodeError("Unknown routine word");
          }
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A routine drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("A routine drop's cascade flag is true when present");
          }
          if (!Array.isArray(value.functions) || value.functions.length === 0) {
            return yield* encodeError("A DROP FUNCTION names at least one routine");
          }
          const written = yield* Effect.forEach(
            value.functions as readonly DroppedFunction[],
            reference.encode,
          );
          if (value.kind === "AGGREGATE" && value.functions.some((item) => !item.signature)) {
            return yield* encodeError("An aggregate is dropped by its signature");
          }
          return `DROP ${value.kind} ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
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
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const extensions: DroppedExtension[] = [yield* readExtensionName(names, state)];
          while ((yield* take(state, comma)) !== undefined) {
            extensions.push(yield* readExtensionName(names, state));
          }
          // RESTRICT is the default behavior: it is read and not kept.
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropExtension" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            extensions,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("An extension drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("An extension drop's cascade flag is true when present");
          }
          if (!Array.isArray(value.extensions) || value.extensions.length === 0) {
            return yield* encodeError("A DROP EXTENSION names at least one extension");
          }
          const written = yield* Effect.forEach(
            value.extensions as readonly DroppedExtension[],
            (item) => encodeExtensionName(names, item),
          );
          return `DROP EXTENSION ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
