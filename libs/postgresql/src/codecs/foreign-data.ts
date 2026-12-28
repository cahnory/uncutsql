// `CREATE FOREIGN DATA WRAPPER`, `CREATE SERVER` and their `ALTER` and `DROP` forms (ADR 0073
// Decisions 8.1, 8.2 and 8.4), as PostgreSQL 18's `CreateFdwStmt`, `CreateForeignServerStmt` and the
// object forms of `ALTER` and `DROP` read them. The option lists are those of `./options.ts`.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  flag,
  isFlag,
  need,
  phrase,
  reader,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import {
  encodeAlterOptions,
  encodeCreateOptions,
  takeAlterOptions,
  takeCreateOptions,
} from "./options.ts";
import type { AlterOption, CreateOption } from "./options.ts";

/** The handler and validator clauses of a wrapper, which `HANDLER` and `NO HANDLER` exclude each other. */
interface WrapperFunctions {
  readonly handler?: QualifiedName;
  /** `NO HANDLER`, which `handler` excludes. */
  readonly noHandler?: true;
  /** `NO VALIDATOR`, which `validator` excludes. */
  readonly noValidator?: true;
  readonly validator?: QualifiedName;
}

/**
 * `CREATE FOREIGN DATA WRAPPER name [HANDLER h | NO HANDLER] [VALIDATOR v | NO VALIDATOR] [OPTIONS
 * (name 'value', …)]`. The clauses are read in either order and written handler first.
 */
export interface CreateForeignDataWrapper extends WrapperFunctions {
  readonly _tag: "CreateForeignDataWrapper";
  readonly name: string;
  readonly options?: readonly CreateOption[];
}

/**
 * `ALTER FOREIGN DATA WRAPPER name` with at least one of its handler and validator clauses and
 * `OPTIONS ([ADD | SET | DROP] name ['value'], …)`.
 */
export interface AlterForeignDataWrapper extends WrapperFunctions {
  readonly _tag: "AlterForeignDataWrapper";
  readonly name: string;
  readonly options?: readonly AlterOption[];
}

/** `ALTER FOREIGN DATA WRAPPER name OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterForeignDataWrapperOwner {
  readonly _tag: "AlterForeignDataWrapperOwner";
  readonly name: string;
  readonly role: string;
}

/** `ALTER FOREIGN DATA WRAPPER name RENAME TO new`. */
export interface AlterForeignDataWrapperRename {
  readonly _tag: "AlterForeignDataWrapperRename";
  readonly name: string;
  readonly to: string;
}

export type AlterForeignDataWrapperStatement =
  | AlterForeignDataWrapper
  | AlterForeignDataWrapperOwner
  | AlterForeignDataWrapperRename;

/** `DROP FOREIGN DATA WRAPPER [IF EXISTS] name [, …] [CASCADE | RESTRICT]`; `RESTRICT` is not kept. */
export interface DropForeignDataWrapper {
  readonly _tag: "DropForeignDataWrapper";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly names: readonly string[];
}

/**
 * `CREATE SERVER [IF NOT EXISTS] name [TYPE 't'] [VERSION 'v' | VERSION NULL] FOREIGN DATA WRAPPER w
 * [OPTIONS (name 'value', …)]`.
 */
export interface CreateServer {
  readonly _tag: "CreateServer";
  readonly ifNotExists?: true;
  readonly name: string;
  readonly options?: readonly CreateOption[];
  /** `TYPE 't'`. */
  readonly type?: string;
  readonly version?: string;
  /** `VERSION NULL`, which `version` excludes. */
  readonly versionNull?: true;
  readonly wrapper: string;
}

/** `ALTER SERVER name [VERSION 'v' | VERSION NULL] [OPTIONS (…)]`, with at least one of them. */
export interface AlterServer {
  readonly _tag: "AlterServer";
  readonly name: string;
  readonly options?: readonly AlterOption[];
  readonly version?: string;
  /** `VERSION NULL`, which `version` excludes. */
  readonly versionNull?: true;
}

/** `ALTER SERVER name OWNER TO role`. */
export interface AlterServerOwner {
  readonly _tag: "AlterServerOwner";
  readonly name: string;
  readonly role: string;
}

/** `ALTER SERVER name RENAME TO new`. */
export interface AlterServerRename {
  readonly _tag: "AlterServerRename";
  readonly name: string;
  readonly to: string;
}

export type AlterServerStatement = AlterServer | AlterServerOwner | AlterServerRename;

/** `DROP SERVER [IF EXISTS] name [, …] [CASCADE | RESTRICT]`; `RESTRICT` is not kept. */
export interface DropServer {
  readonly _tag: "DropServer";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly names: readonly string[];
}

const words = {
  alter: keyword("ALTER"),
  create: keyword("CREATE"),
  drop: keyword("DROP"),
  foreignDataWrapper: phrase("FOREIGN DATA WRAPPER"),
  handler: keyword("HANDLER"),
  ifExists: phrase("IF EXISTS"),
  ifNotExists: phrase("IF NOT EXISTS"),
  noHandler: phrase("NO HANDLER"),
  noValidator: phrase("NO VALIDATOR"),
  null: keyword("NULL"),
  ownerTo: phrase("OWNER TO"),
  renameTo: phrase("RENAME TO"),
  server: keyword("SERVER"),
  type: keyword("TYPE"),
  validator: keyword("VALIDATOR"),
  version: keyword("VERSION"),
};

/** Reads `VERSION 'v' | VERSION NULL` when it is next. */
const takeVersion = (
  state: Reader,
): Effect.Effect<{ readonly version?: string; readonly versionNull?: true }, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.version)) === undefined) {
      return {};
    }
    return (yield* take(state, words.null)) === undefined
      ? { version: yield* need(state, stringValue) }
      : { versionNull: true as const };
  });

/** Reads `ALTER`, `CREATE` or `DROP` and the words of the object. */
const head = (
  state: Reader,
  verb: keyof Pick<typeof words, "alter" | "create" | "drop">,
  object: "foreignDataWrapper" | "server",
  what: string,
): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    if (
      (yield* take(state, words[verb])) === undefined ||
      (yield* take(state, words[object])) === undefined
    ) {
      return yield* Effect.fail(parseError(state.cursor, what));
    }
  });

/** Reads the handler and validator clauses, in either order, each at most once. */
const takeFunctions = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<WrapperFunctions, ParseError> =>
  Effect.gen(function* () {
    let handler: QualifiedName | undefined;
    let validator: QualifiedName | undefined;
    let noHandler = false;
    let noValidator = false;
    for (;;) {
      if ((yield* take(state, words.handler)) !== undefined) {
        if (handler !== undefined || noHandler) {
          return yield* rejectAt(state.cursor, "at most one HANDLER clause");
        }
        handler = yield* decodeQualifiedName(names, state);
      } else if ((yield* take(state, words.noHandler)) !== undefined) {
        if (handler !== undefined || noHandler) {
          return yield* rejectAt(state.cursor, "at most one HANDLER clause");
        }
        noHandler = true;
      } else if ((yield* take(state, words.validator)) !== undefined) {
        if (validator !== undefined || noValidator) {
          return yield* rejectAt(state.cursor, "at most one VALIDATOR clause");
        }
        validator = yield* decodeQualifiedName(names, state);
      } else if ((yield* take(state, words.noValidator)) !== undefined) {
        if (validator !== undefined || noValidator) {
          return yield* rejectAt(state.cursor, "at most one VALIDATOR clause");
        }
        noValidator = true;
      } else {
        return {
          ...(handler === undefined ? {} : { handler }),
          ...flag("noHandler", noHandler),
          ...flag("noValidator", noValidator),
          ...(validator === undefined ? {} : { validator }),
        };
      }
    }
  });

const encodeFunctions = (names: PostgresNames, value: WrapperFunctions) =>
  Effect.gen(function* () {
    if (!isFlag(value.noHandler) || !isFlag(value.noValidator)) {
      return yield* encodeError("A wrapper's NO HANDLER and NO VALIDATOR are true when present");
    }
    if (value.handler !== undefined && value.noHandler !== undefined) {
      return yield* encodeError("A wrapper names a handler or NO HANDLER, not both");
    }
    if (value.validator !== undefined && value.noValidator !== undefined) {
      return yield* encodeError("A wrapper names a validator or NO VALIDATOR, not both");
    }
    const parts: string[] = [];
    if (value.handler !== undefined) {
      parts.push(`HANDLER ${yield* encodeQualifiedName(names, value.handler)}`);
    }
    if (value.noHandler !== undefined) {
      parts.push("NO HANDLER");
    }
    if (value.validator !== undefined) {
      parts.push(`VALIDATOR ${yield* encodeQualifiedName(names, value.validator)}`);
    }
    if (value.noValidator !== undefined) {
      parts.push("NO VALIDATOR");
    }
    return parts;
  });

/** Builds `CREATE FOREIGN DATA WRAPPER`. */
export const createForeignDataWrapperRule = (
  names: PostgresNames,
): Codec<CreateForeignDataWrapper> =>
  located(
    "CreateForeignDataWrapper",
    make<CreateForeignDataWrapper>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE FOREIGN DATA WRAPPER"));
          }
          if ((yield* take(state, words.foreignDataWrapper)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE FOREIGN DATA WRAPPER"));
          }
          const name = yield* need(state, names.columnId);
          const functions = yield* takeFunctions(names, state);
          const options = yield* takeCreateOptions(names, state);
          return finish(state, {
            _tag: "CreateForeignDataWrapper" as const,
            ...functions,
            name,
            ...(options === undefined ? {} : { options }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const parts = [
            `CREATE FOREIGN DATA WRAPPER ${yield* names.columnId.encode(value.name)}`,
            ...(yield* encodeFunctions(names, value)),
          ];
          if (value.options !== undefined) {
            parts.push(yield* encodeCreateOptions(names, value.options));
          }
          return parts.join(" ");
        }),
    }),
  );

/** Builds `ALTER FOREIGN DATA WRAPPER`. */
export const alterForeignDataWrapperRule = (
  names: PostgresNames,
): Codec<AlterForeignDataWrapperStatement> =>
  located(
    "AlterForeignDataWrapper",
    make<AlterForeignDataWrapperStatement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* head(state, "alter", "foreignDataWrapper", "ALTER FOREIGN DATA WRAPPER");
          const name = yield* need(state, names.columnId);
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterForeignDataWrapperOwner" as const, name, role });
          }
          if ((yield* take(state, words.renameTo)) !== undefined) {
            return finish(state, {
              _tag: "AlterForeignDataWrapperRename" as const,
              name,
              to: yield* need(state, names.columnId),
            });
          }
          const functions = yield* takeFunctions(names, state);
          const options = yield* takeAlterOptions(names, state);
          if (Object.keys(functions).length === 0 && options === undefined) {
            return yield* rejectAt(
              state.cursor,
              "HANDLER, VALIDATOR, OPTIONS, OWNER TO or RENAME TO",
            );
          }
          return finish(state, {
            _tag: "AlterForeignDataWrapper" as const,
            ...functions,
            name,
            ...(options === undefined ? {} : { options }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER FOREIGN DATA WRAPPER ${yield* names.columnId.encode(value.name)}`;
          switch (value._tag) {
            case "AlterForeignDataWrapperOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
            case "AlterForeignDataWrapperRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.to)}`;
            case "AlterForeignDataWrapper": {
              const parts = [head, ...(yield* encodeFunctions(names, value))];
              if (value.options !== undefined) {
                parts.push(yield* encodeAlterOptions(names, value.options));
              }
              if (parts.length === 1) {
                return yield* encodeError("ALTER FOREIGN DATA WRAPPER changes something");
              }
              return parts.join(" ");
            }
          }
        }),
    }),
  );

/** Reads `[IF EXISTS] name [, …] [CASCADE | RESTRICT]` of a drop. */
const takeDropList = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    const ifExists = (yield* take(state, words.ifExists)) !== undefined;
    const list: string[] = [];
    do {
      list.push(yield* need(state, names.columnId));
    } while ((yield* take(state, comma)) !== undefined);
    const behavior = yield* takeDropBehavior(state);
    return { ...behavior, ...flag("ifExists", ifExists), names: list };
  });

const encodeDropList = (
  names: PostgresNames,
  noun: string,
  value: DropForeignDataWrapper | DropServer,
) =>
  Effect.gen(function* () {
    if (!isFlag(value.ifExists) || !isFlag(value.cascade)) {
      return yield* encodeError(`A ${noun} drop's flags are true when present`);
    }
    if (value.names.length === 0) {
      return yield* encodeError(`A ${noun} drop names at least one ${noun}`);
    }
    const list: string[] = [];
    for (const name of value.names) {
      list.push(yield* names.columnId.encode(name));
    }
    return `DROP ${noun === "server" ? "SERVER" : "FOREIGN DATA WRAPPER"} ${value.ifExists === true ? "IF EXISTS " : ""}${list.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
  });

/** Builds `DROP FOREIGN DATA WRAPPER`. */
export const dropForeignDataWrapperRule = (names: PostgresNames): Codec<DropForeignDataWrapper> =>
  located(
    "DropForeignDataWrapper",
    make<DropForeignDataWrapper>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* head(state, "drop", "foreignDataWrapper", "DROP FOREIGN DATA WRAPPER");
          const rest = yield* takeDropList(names, state);
          return finish(state, { _tag: "DropForeignDataWrapper" as const, ...rest });
        }),
      encode: (value) => encodeDropList(names, "foreign-data wrapper", value),
    }),
  );

/** Builds `CREATE SERVER`. */
export const createServerRule = (names: PostgresNames): Codec<CreateServer> =>
  located(
    "CreateServer",
    make<CreateServer>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* head(state, "create", "server", "CREATE SERVER");
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const name = yield* need(state, names.columnId);
          const type =
            (yield* take(state, words.type)) === undefined
              ? undefined
              : yield* need(state, stringValue);
          const version = yield* takeVersion(state);
          if ((yield* take(state, words.foreignDataWrapper)) === undefined) {
            return yield* rejectAt(state.cursor, "FOREIGN DATA WRAPPER");
          }
          const wrapper = yield* need(state, names.columnId);
          const options = yield* takeCreateOptions(names, state);
          return finish(state, {
            _tag: "CreateServer" as const,
            ...flag("ifNotExists", ifNotExists),
            name,
            ...(options === undefined ? {} : { options }),
            ...(type === undefined ? {} : { type }),
            ...version,
            wrapper,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!isFlag(value.ifNotExists) || !isFlag(value.versionNull)) {
            return yield* encodeError("A server's flags are true when present");
          }
          if (value.version !== undefined && value.versionNull !== undefined) {
            return yield* encodeError("A server names a version or VERSION NULL, not both");
          }
          const parts = [
            `CREATE SERVER ${value.ifNotExists === true ? "IF NOT EXISTS " : ""}${yield* names.columnId.encode(value.name)}`,
          ];
          if (value.type !== undefined) {
            parts.push(`TYPE ${yield* stringValue.encode(value.type)}`);
          }
          if (value.version !== undefined) {
            parts.push(`VERSION ${yield* stringValue.encode(value.version)}`);
          }
          if (value.versionNull !== undefined) {
            parts.push("VERSION NULL");
          }
          parts.push(`FOREIGN DATA WRAPPER ${yield* names.columnId.encode(value.wrapper)}`);
          if (value.options !== undefined) {
            parts.push(yield* encodeCreateOptions(names, value.options));
          }
          return parts.join(" ");
        }),
    }),
  );

/** Builds `ALTER SERVER`. */
export const alterServerRule = (names: PostgresNames): Codec<AlterServerStatement> =>
  located(
    "AlterServer",
    make<AlterServerStatement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* head(state, "alter", "server", "ALTER SERVER");
          const name = yield* need(state, names.columnId);
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterServerOwner" as const, name, role });
          }
          if ((yield* take(state, words.renameTo)) !== undefined) {
            return finish(state, {
              _tag: "AlterServerRename" as const,
              name,
              to: yield* need(state, names.columnId),
            });
          }
          const version = yield* takeVersion(state);
          const options = yield* takeAlterOptions(names, state);
          if (Object.keys(version).length === 0 && options === undefined) {
            return yield* rejectAt(state.cursor, "VERSION, OPTIONS, OWNER TO or RENAME TO");
          }
          return finish(state, {
            _tag: "AlterServer" as const,
            name,
            ...(options === undefined ? {} : { options }),
            ...version,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER SERVER ${yield* names.columnId.encode(value.name)}`;
          switch (value._tag) {
            case "AlterServerOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
            case "AlterServerRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.to)}`;
            case "AlterServer": {
              if (!isFlag(value.versionNull)) {
                return yield* encodeError("A server's VERSION NULL is true when present");
              }
              if (value.version !== undefined && value.versionNull !== undefined) {
                return yield* encodeError("A server names a version or VERSION NULL, not both");
              }
              const parts = [head];
              if (value.version !== undefined) {
                parts.push(`VERSION ${yield* stringValue.encode(value.version)}`);
              }
              if (value.versionNull !== undefined) {
                parts.push("VERSION NULL");
              }
              if (value.options !== undefined) {
                parts.push(yield* encodeAlterOptions(names, value.options));
              }
              if (parts.length === 1) {
                return yield* encodeError("ALTER SERVER changes something");
              }
              return parts.join(" ");
            }
          }
        }),
    }),
  );

/** Builds `DROP SERVER`. */
export const dropServerRule = (names: PostgresNames): Codec<DropServer> =>
  located(
    "DropServer",
    make<DropServer>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.server)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP SERVER"));
          }
          const rest = yield* takeDropList(names, state);
          return finish(state, { _tag: "DropServer" as const, ...rest });
        }),
      encode: (value) => encodeDropList(names, "server", value),
    }),
  );

/**
 * The role of a user mapping, as written: a word (`USER`, `CURRENT_ROLE`, `CURRENT_USER`,
 * `SESSION_USER`, `PUBLIC`) or a folded role name. PostgreSQL reads the name `public` as `PUBLIC`.
 */
const mappingRoleWords = [
  "USER",
  "CURRENT_ROLE",
  "CURRENT_USER",
  "SESSION_USER",
  "PUBLIC",
] as const;
const mappingRoleKeywords = mappingRoleWords.map((word) => [word, keyword(word)] as const);

/** `USER MAPPING FOR role SERVER s`, which every user mapping statement starts with after its verb. */
interface MappingTarget {
  readonly role: string;
  readonly server: string;
}

/** `CREATE USER MAPPING [IF NOT EXISTS] FOR role SERVER s [OPTIONS (name 'value', …)]`. */
export interface CreateUserMapping extends MappingTarget {
  readonly _tag: "CreateUserMapping";
  readonly ifNotExists?: true;
  readonly options?: readonly CreateOption[];
}

/** `ALTER USER MAPPING FOR role SERVER s OPTIONS ([ADD | SET | DROP] name ['value'], …)`. */
export interface AlterUserMapping extends MappingTarget {
  readonly _tag: "AlterUserMapping";
  readonly options: readonly AlterOption[];
}

/** `DROP USER MAPPING [IF EXISTS] FOR role SERVER s`. */
export interface DropUserMapping extends MappingTarget {
  readonly _tag: "DropUserMapping";
  readonly ifExists?: true;
}

const mappingWords = {
  for: keyword("FOR"),
  server: keyword("SERVER"),
  userMapping: phrase("USER MAPPING"),
};

const takeMappingRole = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    for (const [word, codec] of mappingRoleKeywords) {
      if ((yield* take(state, codec)) !== undefined) {
        return word as string;
      }
    }
    const name = yield* need(state, names.columnId);
    return name === "public" ? "PUBLIC" : name;
  });

const encodeMappingRole = (names: PostgresNames, role: string) =>
  (mappingRoleWords as readonly string[]).includes(role)
    ? Effect.succeed(role)
    : names.columnId.encode(role);

/** Reads `USER MAPPING` after the verb. */
const mappingHead = (state: Reader, verb: "alter" | "create" | "drop", what: string) =>
  Effect.gen(function* () {
    if (
      (yield* take(state, words[verb])) === undefined ||
      (yield* take(state, mappingWords.userMapping)) === undefined
    ) {
      return yield* Effect.fail(parseError(state.cursor, what));
    }
  });

/** Reads `FOR role SERVER s`. */
const takeMappingTarget = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    if ((yield* take(state, mappingWords.for)) === undefined) {
      return yield* rejectAt(state.cursor, "FOR");
    }
    const role = yield* takeMappingRole(names, state);
    if ((yield* take(state, mappingWords.server)) === undefined) {
      return yield* rejectAt(state.cursor, "SERVER");
    }
    return { role, server: yield* need(state, names.columnId) };
  });

const encodeMappingTarget = (names: PostgresNames, value: MappingTarget) =>
  Effect.gen(function* () {
    return `FOR ${yield* encodeMappingRole(names, value.role)} SERVER ${yield* names.columnId.encode(value.server)}`;
  });

/** Builds `CREATE USER MAPPING`. */
export const createUserMappingRule = (names: PostgresNames): Codec<CreateUserMapping> =>
  located(
    "CreateUserMapping",
    make<CreateUserMapping>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* mappingHead(state, "create", "CREATE USER MAPPING");
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const target = yield* takeMappingTarget(names, state);
          const options = yield* takeCreateOptions(names, state);
          return finish(state, {
            _tag: "CreateUserMapping" as const,
            ...flag("ifNotExists", ifNotExists),
            ...(options === undefined ? {} : { options }),
            ...target,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!isFlag(value.ifNotExists)) {
            return yield* encodeError("A user mapping's IF NOT EXISTS is true when present");
          }
          const parts = [
            `CREATE USER MAPPING ${value.ifNotExists === true ? "IF NOT EXISTS " : ""}${yield* encodeMappingTarget(names, value)}`,
          ];
          if (value.options !== undefined) {
            parts.push(yield* encodeCreateOptions(names, value.options));
          }
          return parts.join(" ");
        }),
    }),
  );

/** Builds `ALTER USER MAPPING`. */
export const alterUserMappingRule = (names: PostgresNames): Codec<AlterUserMapping> =>
  located(
    "AlterUserMapping",
    make<AlterUserMapping>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* mappingHead(state, "alter", "ALTER USER MAPPING");
          const target = yield* takeMappingTarget(names, state);
          const options = yield* takeAlterOptions(names, state);
          if (options === undefined) {
            return yield* rejectAt(state.cursor, "OPTIONS");
          }
          return finish(state, { _tag: "AlterUserMapping" as const, options, ...target });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return `ALTER USER MAPPING ${yield* encodeMappingTarget(names, value)} ${yield* encodeAlterOptions(names, value.options)}`;
        }),
    }),
  );

/** Builds `DROP USER MAPPING`. */
export const dropUserMappingRule = (names: PostgresNames): Codec<DropUserMapping> =>
  located(
    "DropUserMapping",
    make<DropUserMapping>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* mappingHead(state, "drop", "DROP USER MAPPING");
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const target = yield* takeMappingTarget(names, state);
          return finish(state, {
            _tag: "DropUserMapping" as const,
            ...flag("ifExists", ifExists),
            ...target,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!isFlag(value.ifExists)) {
            return yield* encodeError("A user mapping's IF EXISTS is true when present");
          }
          return `DROP USER MAPPING ${value.ifExists === true ? "IF EXISTS " : ""}${yield* encodeMappingTarget(names, value)}`;
        }),
    }),
  );
