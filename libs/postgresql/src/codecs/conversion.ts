// `CREATE [DEFAULT] CONVERSION`, `ALTER CONVERSION` and `DROP CONVERSION` (ADR 0073 Decisions 5.4 to
// 5.6), as PostgreSQL 18's `CreateConversionStmt` and the object forms of `ALTER` and `DROP` read
// them. The encodings are the written string constants: the model, not the parser, resolves them.
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  phrase,
  reader,
  tagged,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { QualifiedName } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** `CREATE [DEFAULT] CONVERSION [schema.]name FOR 'source' TO 'destination' FROM [schema.]function`. */
export interface CreateConversion extends QualifiedName {
  readonly _tag: "CreateConversion";
  readonly default?: true;
  /** The destination encoding, as written. */
  readonly destination: string;
  readonly function: QualifiedName;
  /** The source encoding, as written. */
  readonly source: string;
}

/** `ALTER CONVERSION [schema.]name OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterConversionOwner extends QualifiedName {
  readonly _tag: "AlterConversionOwner";
  readonly role: string;
}

/** `ALTER CONVERSION [schema.]name RENAME TO new_name`. */
export interface AlterConversionRename extends QualifiedName {
  readonly _tag: "AlterConversionRename";
  readonly target: string;
}

/** `ALTER CONVERSION [schema.]name SET SCHEMA schema`. */
export interface AlterConversionSetSchema extends QualifiedName {
  readonly _tag: "AlterConversionSetSchema";
  readonly target: string;
}

export type AlterConversion =
  | AlterConversionOwner
  | AlterConversionRename
  | AlterConversionSetSchema;

/** `DROP CONVERSION [IF EXISTS] [schema.]name [CASCADE | RESTRICT]`; `RESTRICT` is read and not kept. */
export interface DropConversion extends QualifiedName {
  readonly _tag: "DropConversion";
  readonly cascade?: true;
  readonly ifExists?: true;
}

const words = {
  alter: keyword("ALTER"),
  conversion: keyword("CONVERSION"),
  create: keyword("CREATE"),
  default: keyword("DEFAULT"),
  drop: keyword("DROP"),
  for: keyword("FOR"),
  from: keyword("FROM"),
  ifExists: phrase("IF EXISTS"),
  ownerTo: phrase("OWNER TO"),
  renameTo: phrase("RENAME TO"),
  setSchema: phrase("SET SCHEMA"),
  to: keyword("TO"),
};

const target = ({ name, schema }: QualifiedName): QualifiedName =>
  schema === undefined ? { name } : { name, schema };

/** Builds `CREATE [DEFAULT] CONVERSION`. */
export const createConversionRule = (names: PostgresNames): Codec<CreateConversion> =>
  tagged(
    make<CreateConversion>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE CONVERSION"));
          }
          const isDefault = (yield* take(state, words.default)) !== undefined;
          if ((yield* take(state, words.conversion)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE CONVERSION"));
          }
          const name = target(yield* decodeQualifiedName(names, state));
          yield* need(state, words.for);
          const source = yield* need(state, stringValue);
          yield* need(state, words.to);
          const destination = yield* need(state, stringValue);
          yield* need(state, words.from);
          const fn = target(yield* decodeQualifiedName(names, state));
          return finish(state, {
            _tag: "CreateConversion" as const,
            ...(isDefault ? { default: true as const } : {}),
            destination,
            function: fn,
            ...name,
            source,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.default !== undefined && value.default !== true) {
            return yield* encodeError("A conversion's default flag is true when present");
          }
          return `CREATE ${value.default === true ? "DEFAULT " : ""}CONVERSION ${yield* encodeQualifiedName(names, value)} FOR ${yield* stringValue.encode(value.source)} TO ${yield* stringValue.encode(value.destination)} FROM ${yield* encodeQualifiedName(names, value.function)}`;
        }),
    }),
  );

/** Builds `ALTER CONVERSION`. */
export const alterConversionRule = (names: PostgresNames): Codec<AlterConversion> =>
  tagged(
    make<AlterConversion>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.conversion)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER CONVERSION"));
          }
          const name = target(yield* decodeQualifiedName(names, state));
          if ((yield* take(state, words.renameTo)) !== undefined) {
            const to = yield* need(state, names.columnId);
            return finish(state, { _tag: "AlterConversionRename" as const, ...name, target: to });
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterConversionOwner" as const, ...name, role });
          }
          if ((yield* take(state, words.setSchema)) !== undefined) {
            const to = yield* need(state, names.columnId);
            return finish(state, {
              _tag: "AlterConversionSetSchema" as const,
              ...name,
              target: to,
            });
          }
          return yield* rejectAt(state.cursor, "RENAME TO, OWNER TO or SET SCHEMA");
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER CONVERSION ${yield* encodeQualifiedName(names, value)}`;
          switch (value._tag) {
            case "AlterConversionRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.target)}`;
            case "AlterConversionOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
            case "AlterConversionSetSchema":
              return `${head} SET SCHEMA ${yield* names.columnId.encode(value.target)}`;
          }
        }),
    }),
  );

/** Builds `DROP CONVERSION`. */
export const dropConversionRule = (names: PostgresNames): Codec<DropConversion> =>
  tagged(
    make<DropConversion>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.conversion)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP CONVERSION"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const name = target(yield* decodeQualifiedName(names, state));
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropConversion" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            ...name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (
            (value.ifExists !== undefined && value.ifExists !== true) ||
            (value.cascade !== undefined && value.cascade !== true)
          ) {
            return yield* encodeError("A conversion drop's flags are true when present");
          }
          return `DROP CONVERSION ${value.ifExists === true ? "IF EXISTS " : ""}${yield* encodeQualifiedName(names, value)}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
