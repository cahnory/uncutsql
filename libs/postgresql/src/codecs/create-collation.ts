// `CREATE COLLATION`, `ALTER COLLATION` and `DROP COLLATION` (ADR 0057 Decision 8). The options
// of a definition keep their written order; the model, not the parser, judges what a provider
// accepts, as PostgreSQL does at execution.
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  phrase,
  reader,
  tagged,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt, tokenStart } from "./expression/members.ts";
import { keyword, operator, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** `[schema.]name`, as written. */
export interface CollationName {
  readonly name: string;
  readonly schema?: string;
}

/** The options of `CREATE COLLATION name (…)`, spelled as PostgreSQL's catalog names them. */
export type CollationOptionName =
  | "DETERMINISTIC"
  | "LC_COLLATE"
  | "LC_CTYPE"
  | "LOCALE"
  | "PROVIDER"
  | "RULES"
  | "VERSION";

/** One option: a boolean for `DETERMINISTIC`, a string for the others. */
export interface CollationOption {
  readonly name: CollationOptionName;
  readonly value: boolean | string;
}

/** `CREATE COLLATION [IF NOT EXISTS] [schema.]name ( option = value [, …] )`. */
export interface CreateCollation extends CollationName {
  readonly _tag: "CreateCollation";
  readonly ifNotExists: boolean;
  readonly options: readonly CollationOption[];
}

/** `CREATE COLLATION [IF NOT EXISTS] [schema.]name FROM [schema.]existing`. */
export interface CreateCollationFrom extends CollationName {
  readonly _tag: "CreateCollationFrom";
  readonly from: CollationName;
  readonly ifNotExists: boolean;
}

/** The `CREATE COLLATION` statements. */
export type CreateCollationStatement = CreateCollation | CreateCollationFrom;

/** `ALTER COLLATION [schema.]name REFRESH VERSION`. */
export interface AlterCollationRefreshVersion extends CollationName {
  readonly _tag: "AlterCollationRefreshVersion";
}

/** `ALTER COLLATION [schema.]name RENAME TO new_name`. */
export interface AlterCollationRename extends CollationName {
  readonly _tag: "AlterCollationRename";
  readonly target: string;
}

/** `ALTER COLLATION [schema.]name OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterCollationOwner extends CollationName {
  readonly _tag: "AlterCollationOwner";
  readonly role: string;
}

/** `ALTER COLLATION [schema.]name SET SCHEMA schema`. */
export interface AlterCollationSetSchema extends CollationName {
  readonly _tag: "AlterCollationSetSchema";
  readonly target: string;
}

/** The `ALTER COLLATION` statements. */
export type AlterCollation =
  | AlterCollationOwner
  | AlterCollationRefreshVersion
  | AlterCollationRename
  | AlterCollationSetSchema;

/** `DROP COLLATION [IF EXISTS] [schema.]name [, …] [CASCADE | RESTRICT]`. */
export interface DropCollation {
  readonly _tag: "DropCollation";
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  /** At least one collation, in written order. */
  readonly collations: readonly CollationName[];
  /** `IF EXISTS`, written: a missing collation is skipped. */
  readonly ifExists?: true;
}

const words = {
  alter: keyword("ALTER"),
  collation: keyword("COLLATION"),
  create: keyword("CREATE"),
  drop: keyword("DROP"),
  false: keyword("FALSE"),
  from: keyword("FROM"),
  ifExists: phrase("IF EXISTS"),
  ifNotExists: phrase("IF NOT EXISTS"),
  ownerTo: phrase("OWNER TO"),
  refreshVersion: phrase("REFRESH VERSION"),
  renameTo: phrase("RENAME TO"),
  setSchema: phrase("SET SCHEMA"),
  true: keyword("TRUE"),
};

const optionNames: Readonly<Record<string, CollationOptionName>> = {
  deterministic: "DETERMINISTIC",
  lc_collate: "LC_COLLATE",
  lc_ctype: "LC_CTYPE",
  locale: "LOCALE",
  provider: "PROVIDER",
  rules: "RULES",
  version: "VERSION",
};

const asBoolean = (text: string): boolean | undefined => {
  switch (text.toLowerCase()) {
    case "true":
    case "on":
      return true;
    case "false":
    case "off":
      return false;
    default:
      return undefined;
  }
};

const target = ({ name, schema }: CollationName): CollationName =>
  schema === undefined ? { name } : { name, schema };

/** One `name = value`: the name is one of `optionNames`, the value a string, a word or a boolean. */
const readOption = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<CollationOption, ParseError> =>
  Effect.gen(function* () {
    const at = yield* tokenStart(state.cursor);
    const written = yield* need(state, names.columnId);
    const name = Object.hasOwn(optionNames, written) ? optionNames[written] : undefined;
    if (name === undefined) {
      return yield* rejectAt(
        at,
        `collation option (collation attribute ${JSON.stringify(written)} is not recognized)`,
      );
    }
    yield* need(state, operator("="));
    const valueAt = yield* tokenStart(state.cursor);
    const text =
      (yield* take(state, words.true)) !== undefined
        ? "true"
        : (yield* take(state, words.false)) !== undefined
          ? "false"
          : ((yield* take(state, stringValue))?.value ?? (yield* need(state, names.columnId)));
    if (name !== "DETERMINISTIC") {
      return { name, value: text };
    }
    const value = asBoolean(text);
    return value === undefined
      ? yield* rejectAt(valueAt, "boolean value (DETERMINISTIC takes true, false, on or off)")
      : { name, value };
  });

const encodeOption = (option: CollationOption): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (!Object.values(optionNames).includes(option.name)) {
      return yield* encodeError(
        "A collation option is LOCALE, LC_COLLATE, LC_CTYPE, PROVIDER, ...",
      );
    }
    if (option.name === "DETERMINISTIC") {
      return typeof option.value === "boolean"
        ? `DETERMINISTIC = ${option.value}`
        : yield* encodeError("DETERMINISTIC is a boolean");
    }
    return typeof option.value === "string"
      ? `${option.name} = ${yield* stringValue.encode(option.value)}`
      : yield* encodeError(`${option.name} is a string`);
  });

/** Builds `CREATE COLLATION`. */
export const createCollationRule = (names: PostgresNames): Codec<CreateCollationStatement> =>
  tagged(
    make<CreateCollationStatement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.collation)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE COLLATION"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const name = target(yield* decodeQualifiedName(names, state));
          if ((yield* take(state, words.from)) !== undefined) {
            const from = target(yield* decodeQualifiedName(names, state));
            return finish(state, {
              _tag: "CreateCollationFrom" as const,
              from,
              ifNotExists,
              ...name,
            });
          }
          yield* need(state, openParen);
          const options: CollationOption[] = [];
          do {
            const at = yield* tokenStart(state.cursor);
            const option = yield* readOption(names, state);
            if (options.some((item) => item.name === option.name)) {
              return yield* rejectAt(at, "collation option (conflicting or redundant options)");
            }
            options.push(option);
          } while ((yield* take(state, comma)) !== undefined);
          yield* need(state, closeParen);
          return finish(state, { _tag: "CreateCollation" as const, ifNotExists, options, ...name });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `CREATE COLLATION ${value.ifNotExists ? "IF NOT EXISTS " : ""}${yield* encodeQualifiedName(names, value)}`;
          if (value._tag === "CreateCollationFrom") {
            return `${head} FROM ${yield* encodeQualifiedName(names, value.from)}`;
          }
          if (!Array.isArray(value.options) || value.options.length === 0) {
            return yield* encodeError("A CREATE COLLATION lists at least one option");
          }
          const written = yield* Effect.forEach(value.options, encodeOption);
          return `${head} (${written.join(", ")})`;
        }),
    }),
  );

/** Builds `ALTER COLLATION`. */
export const alterCollationRule = (names: PostgresNames): Codec<AlterCollation> =>
  tagged(
    make<AlterCollation>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.collation)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER COLLATION"));
          }
          const name = target(yield* decodeQualifiedName(names, state));
          if ((yield* take(state, words.refreshVersion)) !== undefined) {
            return finish(state, { _tag: "AlterCollationRefreshVersion" as const, ...name });
          }
          if ((yield* take(state, words.renameTo)) !== undefined) {
            const to = yield* need(state, names.columnId);
            return finish(state, { _tag: "AlterCollationRename" as const, ...name, target: to });
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterCollationOwner" as const, ...name, role });
          }
          if ((yield* take(state, words.setSchema)) !== undefined) {
            const to = yield* need(state, names.columnId);
            return finish(state, { _tag: "AlterCollationSetSchema" as const, ...name, target: to });
          }
          return yield* rejectAt(
            state.cursor,
            "REFRESH VERSION, RENAME TO, OWNER TO or SET SCHEMA",
          );
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER COLLATION ${yield* encodeQualifiedName(names, value)}`;
          switch (value._tag) {
            case "AlterCollationRefreshVersion":
              return `${head} REFRESH VERSION`;
            case "AlterCollationRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.target)}`;
            case "AlterCollationOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
            default:
              return `${head} SET SCHEMA ${yield* names.columnId.encode(value.target)}`;
          }
        }),
    }),
  );

/** Builds `DROP COLLATION`. */
export const dropCollationRule = (names: PostgresNames): Codec<DropCollation> =>
  tagged(
    make<DropCollation>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.collation)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP COLLATION"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const collations: CollationName[] = [];
          do {
            collations.push(target(yield* decodeQualifiedName(names, state)));
          } while ((yield* take(state, comma)) !== undefined);
          // RESTRICT is the default behavior: it is read and not kept.
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropCollation" as const,
            ...behavior,
            collations,
            ...(ifExists ? { ifExists: true as const } : {}),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.collations) || value.collations.length === 0) {
            return yield* encodeError("A DROP COLLATION names at least one collation");
          }
          const written = yield* Effect.forEach(value.collations, (item) =>
            encodeQualifiedName(names, item),
          );
          return `DROP COLLATION ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
