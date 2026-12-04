import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { dot, finish, need, phrase, reader, take } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { encodeError, rejectAt, tokenStart } from "./expression/members.ts";
import { keyword, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** The `VERSION` of an extension as written: a string literal or an identifier. */
export interface ExtensionVersion {
  readonly kind: "identifier" | "string";
  /** An identifier was written in quotes that it does not need. */
  readonly quoted?: true;
  readonly value: string;
}

/**
 * `CREATE EXTENSION [IF NOT EXISTS] name [WITH] [SCHEMA schema] [VERSION version]` (ADR 0026
 * Decision 1). The AST keeps the written form, so formatting is a fixed point. The diagnostics
 * about the name belong to the model.
 */
export interface CreateExtension {
  readonly _tag: "CreateExtension";
  readonly ifNotExists: boolean;
  readonly name: string;
  /** The name was written in quotes that it does not need. */
  readonly quoted?: true;
  readonly schema?: string;
  readonly version?: ExtensionVersion;
  /** `VERSION` was written before `SCHEMA`. */
  readonly versionFirst?: true;
  readonly with?: true;
}

/** `ALTER EXTENSION name UPDATE TO version` (ADR 0036). */
export interface AlterExtensionUpdate {
  readonly _tag: "AlterExtensionUpdate";
  readonly name: string;
  /** The name was written in quotes that it does not need. */
  readonly quoted?: true;
  readonly version: ExtensionVersion;
}

const words = {
  alter: keyword("ALTER"),
  cascade: keyword("CASCADE"),
  create: keyword("CREATE"),
  extension: keyword("EXTENSION"),
  from: keyword("FROM"),
  ifNotExists: phrase("IF NOT EXISTS"),
  schema: keyword("SCHEMA"),
  to: keyword("TO"),
  update: keyword("UPDATE"),
  version: keyword("VERSION"),
  with: keyword("WITH"),
};

export const redundantOptions = "supported syntax (conflicting or redundant options)";

/** Rejects `CASCADE` and `FROM old_version` by name. */
export const rejectExtensionForms = (state: Reader): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    const at = state.cursor;
    if ((yield* take(state, words.cascade)) !== undefined) {
      return yield* rejectAt(
        at,
        "supported syntax (CASCADE is not supported yet: declare each required extension with its own CREATE EXTENSION)",
      );
    }
    if ((yield* take(state, words.from)) !== undefined) {
      return yield* rejectAt(at, "supported syntax (FROM old_version is not supported yet)");
    }
  });

/** An identifier, with whether it was written in quotes that canonical text leaves out. */
const readIdentifier = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<{ readonly quoted?: true; readonly value: string }, ParseError> =>
  Effect.gen(function* () {
    const at = yield* tokenStart(state.cursor);
    const value = yield* need(state, names.columnId);
    const bare = yield* Effect.map(
      names.columnId.encode(value),
      (text) => !text.startsWith('"'),
    ).pipe(Effect.orElseSucceed(() => false));
    return at.source[at.offset] === '"' && bare ? { quoted: true, value } : { value };
  });

const encodeIdentifier = (names: PostgresNames, value: string, quoted: true | undefined) =>
  Effect.map(names.columnId.encode(value), (text) =>
    quoted === true && !text.startsWith('"') ? `"${text}"` : text,
  );

const rejectQualified = (state: Reader, what: string): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    const at = state.cursor;
    if ((yield* take(state, dot)) !== undefined) {
      return yield* rejectAt(at, `supported syntax (a qualified ${what} is not supported)`);
    }
  });

/** The extension name, which is never schema-qualified. */
export const readExtensionName = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    const { quoted, value } = yield* readIdentifier(names, state);
    yield* rejectQualified(state, "extension name");
    return { name: value, ...(quoted === undefined ? {} : { quoted }) };
  });

export const encodeExtensionName = (
  names: PostgresNames,
  value: { readonly name: string; readonly quoted?: true },
) => encodeIdentifier(names, value.name, value.quoted);

/** The schema after `SCHEMA`. */
export const readExtensionSchema = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    const schema = yield* need(state, names.columnId);
    yield* rejectQualified(state, "schema name");
    return schema;
  });

/** The version after `VERSION`. */
export const readExtensionVersion = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<ExtensionVersion, ParseError> =>
  Effect.gen(function* () {
    const string = yield* take(state, stringValue);
    if (string !== undefined) {
      return { kind: "string", value: string.value };
    }
    return { kind: "identifier", ...(yield* readIdentifier(names, state)) };
  });

export const encodeExtensionVersion = (
  names: PostgresNames,
  version: ExtensionVersion,
): Effect.Effect<string, EncodeError> =>
  Effect.suspend((): Effect.Effect<string, EncodeError> => {
    switch (version.kind) {
      case "string":
        return stringValue.encode(version.value) as Effect.Effect<string, EncodeError>;
      case "identifier":
        return encodeIdentifier(names, version.value, version.quoted) as Effect.Effect<
          string,
          EncodeError
        >;
      default:
        return encodeError("An extension version is a string or an identifier");
    }
  });

/** Builds `CREATE EXTENSION`; `CASCADE`, `FROM` and repeated clauses are rejected. */
export const createExtensionRule = (names: PostgresNames): Codec<CreateExtension> =>
  located(
    "CreateExtension",
    make<CreateExtension>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.extension)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE EXTENSION"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const name = yield* readExtensionName(names, state);
          const withWord = (yield* take(state, words.with)) !== undefined;
          let schema: string | undefined;
          let version: ExtensionVersion | undefined;
          let versionFirst = false;
          for (;;) {
            yield* rejectExtensionForms(state);
            const at = state.cursor;
            if ((yield* take(state, words.schema)) !== undefined) {
              if (schema !== undefined) {
                return yield* rejectAt(at, redundantOptions);
              }
              versionFirst = version !== undefined;
              schema = yield* readExtensionSchema(names, state);
            } else if ((yield* take(state, words.version)) !== undefined) {
              if (version !== undefined) {
                return yield* rejectAt(at, redundantOptions);
              }
              version = yield* readExtensionVersion(names, state);
            } else {
              break;
            }
          }
          return finish(state, {
            _tag: "CreateExtension" as const,
            ifNotExists,
            ...name,
            ...(schema === undefined ? {} : { schema }),
            ...(version === undefined ? {} : { version }),
            ...(versionFirst ? { versionFirst: true as const } : {}),
            ...(withWord ? { with: true as const } : {}),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const name = yield* encodeExtensionName(names, value);
          const schema =
            value.schema === undefined
              ? []
              : [`SCHEMA ${yield* names.columnId.encode(value.schema)}`];
          const version =
            value.version === undefined
              ? []
              : [`VERSION ${yield* encodeExtensionVersion(names, value.version)}`];
          return [
            `CREATE EXTENSION ${value.ifNotExists === true ? "IF NOT EXISTS " : ""}${name}`,
            ...(value.with === true ? ["WITH"] : []),
            ...(value.versionFirst === true ? [...version, ...schema] : [...schema, ...version]),
          ].join(" ");
        }),
    }),
  );

/** Builds `ALTER EXTENSION … UPDATE TO`; every other action is rejected by name. */
export const alterExtensionRule = (names: PostgresNames): Codec<AlterExtensionUpdate> =>
  located(
    "AlterExtensionUpdate",
    make<AlterExtensionUpdate>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.extension)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER EXTENSION"));
          }
          const name = yield* readExtensionName(names, state);
          const action = yield* tokenStart(state.cursor);
          if ((yield* take(state, words.update)) === undefined) {
            return yield* rejectAt(
              action,
              "supported syntax (ALTER EXTENSION actions other than UPDATE TO are not supported yet)",
            );
          }
          if ((yield* take(state, words.to)) === undefined) {
            return yield* rejectAt(
              action,
              "supported syntax (ALTER EXTENSION … UPDATE without TO is not supported yet: write the version)",
            );
          }
          const version = yield* readExtensionVersion(names, state);
          return finish(state, { _tag: "AlterExtensionUpdate" as const, ...name, version });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.version === undefined) {
            return yield* encodeError("An extension update names a version");
          }
          const name = yield* encodeExtensionName(names, value);
          const version = yield* encodeExtensionVersion(names, value.version);
          return `ALTER EXTENSION ${name} UPDATE TO ${version}`;
        }),
    }),
  );
