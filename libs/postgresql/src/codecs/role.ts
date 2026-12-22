// `CREATE | ALTER | DROP ROLE | USER | GROUP` and `ALTER GROUP … ADD | DROP USER` (ADR 0074
// Decision 4), as PostgreSQL 18's `CreateRoleStmt`, `CreateUserStmt`, `CreateGroupStmt`,
// `AlterRoleStmt`, `AlterRoleSetStmt`, `AlterGroupStmt`, `RenameStmt` and `DropRoleStmt`. Options
// stay in the order written: a conflicting or repeated option is a replay refusal, not a parse error.
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import { commonOptionCodecs } from "./create-function.ts";
import type { CommonFunctionOption, SetDefaultOption } from "./create-function.ts";
import {
  comma,
  finish,
  need,
  peek,
  phrase,
  reader,
  signedInteger,
  tagged,
  take,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, numberValue, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** The word that names the statement: `CREATE USER` implies `LOGIN`, so the word is kept. */
export type RoleKind = "GROUP" | "ROLE" | "USER";

/** The attribute words, each written as one word, `NO` forms included. */
const roleAttributes = [
  "BYPASSRLS",
  "CREATEDB",
  "CREATEROLE",
  "INHERIT",
  "LOGIN",
  "NOBYPASSRLS",
  "NOCREATEDB",
  "NOCREATEROLE",
  "NOINHERIT",
  "NOLOGIN",
  "NOREPLICATION",
  "NOSUPERUSER",
  "REPLICATION",
  "SUPERUSER",
] as const;

export type RoleAttribute = (typeof roleAttributes)[number];

/** One option of `CREATE ROLE` or `ALTER ROLE`, as written. */
export type RoleOption =
  /** `ADMIN role, …` (`CREATE` only). */
  | { readonly _tag: "Admin"; readonly roles: readonly string[] }
  | { readonly _tag: "Attribute"; readonly name: RoleAttribute }
  /** `CONNECTION LIMIT n`: the signed integer text. */
  | { readonly _tag: "ConnectionLimit"; readonly limit: string }
  /** `IN ROLE | IN GROUP role, …` (`CREATE` only). */
  | { readonly _tag: "InRole"; readonly group?: true; readonly roles: readonly string[] }
  /** `ROLE | USER role, …` (`CREATE` only): the members of the new role. */
  | { readonly _tag: "Members"; readonly roles: readonly string[]; readonly user?: true }
  /** `[ENCRYPTED] PASSWORD 'p' | PASSWORD NULL`: `password` is absent for `NULL`. */
  | {
      readonly _tag: "Password";
      readonly encrypted?: true;
      readonly password?: string;
    }
  /** `SYSID n` (`CREATE` only), accepted with no effect. */
  | { readonly _tag: "SysId"; readonly value: string }
  | { readonly _tag: "ValidUntil"; readonly value: string };

/** `CREATE ROLE | USER | GROUP name [[WITH] option …]`. */
export interface CreateRole {
  readonly _tag: "CreateRole";
  readonly kind: RoleKind;
  readonly name: string;
  readonly options: readonly RoleOption[];
  /** `WITH` was written. */
  readonly with?: true;
}

/** `ALTER ROLE | USER role_spec [[WITH] option …]`. */
export interface AlterRole {
  readonly _tag: "AlterRole";
  readonly kind: "ROLE" | "USER";
  readonly options: readonly RoleOption[];
  /** A folded name, or `CURRENT_ROLE`, `CURRENT_USER`, `SESSION_USER`. */
  readonly role: string;
  readonly with?: true;
}

/** `ALTER ROLE | USER | GROUP role_spec RENAME TO name`. */
export interface AlterRoleRename {
  readonly _tag: "AlterRoleRename";
  readonly kind: RoleKind;
  readonly newName: string;
  readonly role: string;
}

/** The `SET` of a role setting, as the function `SET` reads and writes it. */
export type RoleSet =
  | Extract<CommonFunctionOption, { readonly _tag: "Set" | "SetFromCurrent" }>
  | SetDefaultOption;

/** `SET …`, `RESET name` or `RESET ALL`. */
export type RoleSetting =
  | RoleSet
  | { readonly _tag: "Reset"; readonly name: string }
  | { readonly _tag: "ResetAll" };

/**
 * `ALTER ROLE | USER { role_spec | ALL } [IN DATABASE database] { SET … | RESET … }`. `role` is
 * absent for `ALL`.
 */
export interface AlterRoleSetting {
  readonly _tag: "AlterRoleSetting";
  readonly all?: true;
  readonly database?: string;
  readonly kind: "ROLE" | "USER";
  readonly role?: string;
  readonly setting: RoleSetting;
}

/** `ALTER GROUP role_spec { ADD | DROP } USER role_spec, …`. */
export interface AlterGroupMembers {
  readonly _tag: "AlterGroupMembers";
  readonly action: "ADD" | "DROP";
  readonly group: string;
  readonly roles: readonly string[];
}

/** `DROP ROLE | USER | GROUP [IF EXISTS] role_spec, …`. */
export interface DropRole {
  readonly _tag: "DropRole";
  readonly ifExists?: true;
  readonly kind: RoleKind;
  readonly roles: readonly string[];
}

/** The role statements of the `ALTER` keys. */
export type AlterRoleStatement = AlterGroupMembers | AlterRole | AlterRoleRename | AlterRoleSetting;

const words = {
  add: keyword("ADD"),
  admin: keyword("ADMIN"),
  all: keyword("ALL"),
  alter: keyword("ALTER"),
  connectionLimit: phrase("CONNECTION LIMIT"),
  create: keyword("CREATE"),
  drop: keyword("DROP"),
  encrypted: keyword("ENCRYPTED"),
  group: keyword("GROUP"),
  ifExists: phrase("IF EXISTS"),
  in: keyword("IN"),
  inDatabase: phrase("IN DATABASE"),
  inGroup: phrase("IN GROUP"),
  inRole: phrase("IN ROLE"),
  null: keyword("NULL"),
  password: keyword("PASSWORD"),
  renameTo: phrase("RENAME TO"),
  reset: keyword("RESET"),
  role: keyword("ROLE"),
  set: keyword("SET"),
  sysid: keyword("SYSID"),
  user: keyword("USER"),
  validUntil: phrase("VALID UNTIL"),
};

const attributeWords = roleAttributes.map((word) => [word, keyword(word)] as const);
const kindWords = [
  ["ROLE", words.role],
  ["USER", words.user],
  ["GROUP", words.group],
] as const;

/** `role_spec [, …]`. */
export const roleList = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    const roles: string[] = [];
    do {
      roles.push(yield* roleSpec(names, state));
    } while ((yield* take(state, comma)) !== undefined);
    return roles;
  });

/** A role list as written; `encodeOne` writes a role that is a plain name, not a `role_spec`. */
export const encodeRoles = (
  names: PostgresNames,
  roles: readonly string[],
  encodeOne: (role: string) => Effect.Effect<string, EncodeError> = (role) =>
    encodeRole(names, role),
) =>
  Effect.gen(function* () {
    if (!Array.isArray(roles) || roles.length === 0) {
      return yield* encodeError("A role list needs at least one role");
    }
    const written: string[] = [];
    for (const role of roles) {
      written.push(yield* encodeOne(role));
    }
    return written.join(", ");
  });

/** The kind word after `CREATE`, `ALTER` or `DROP`, among `allowed`. */
const readKind = <K extends RoleKind>(state: Reader, allowed: readonly K[]) =>
  Effect.gen(function* () {
    for (const [kind, codec] of kindWords) {
      if (
        (allowed as readonly string[]).includes(kind) &&
        (yield* take(state, codec)) !== undefined
      ) {
        return kind as K;
      }
    }
    return yield* Effect.fail(parseError(state.cursor, allowed.join(", ")));
  });

const isKind = (kind: unknown, allowed: readonly RoleKind[]): kind is RoleKind =>
  (allowed as readonly unknown[]).includes(kind);

/** An option of `CREATE ROLE` (`create`) or `ALTER ROLE`; `undefined` when none starts here. */
const readOption = (
  names: PostgresNames,
  state: Reader,
  create: boolean,
): Effect.Effect<RoleOption | undefined, ParseError> =>
  Effect.gen(function* () {
    for (const [name, codec] of attributeWords) {
      if ((yield* take(state, codec)) !== undefined) {
        return { _tag: "Attribute" as const, name };
      }
    }
    if ((yield* take(state, words.connectionLimit)) !== undefined) {
      return { _tag: "ConnectionLimit" as const, limit: yield* need(state, signedInteger) };
    }
    const encrypted = (yield* take(state, words.encrypted)) !== undefined;
    if (encrypted || (yield* peek(state, words.password))) {
      yield* need(state, words.password);
      if (!encrypted && (yield* take(state, words.null)) !== undefined) {
        return { _tag: "Password" as const };
      }
      const password = yield* need(state, stringValue);
      return {
        _tag: "Password" as const,
        ...(encrypted ? { encrypted: true as const } : {}),
        password,
      };
    }
    if ((yield* take(state, words.validUntil)) !== undefined) {
      return { _tag: "ValidUntil" as const, value: yield* need(state, stringValue) };
    }
    if (!create) {
      return undefined;
    }
    if ((yield* take(state, words.sysid)) !== undefined) {
      const value = yield* need(state, numberValue);
      return /^[0-9]+$/.test(value)
        ? { _tag: "SysId" as const, value }
        : yield* rejectAt(state.cursor, "an integer");
    }
    if ((yield* take(state, words.admin)) !== undefined) {
      return { _tag: "Admin" as const, roles: yield* roleList(names, state) };
    }
    const inGroup = yield* peek(state, words.inGroup);
    if (inGroup || (yield* peek(state, words.inRole))) {
      yield* need(state, words.in);
      yield* need(state, inGroup ? words.group : words.role);
      return {
        _tag: "InRole" as const,
        ...(inGroup ? { group: true as const } : {}),
        roles: yield* roleList(names, state),
      };
    }
    const member = (yield* take(state, words.role)) !== undefined;
    if (member || (yield* take(state, words.user)) !== undefined) {
      return {
        _tag: "Members" as const,
        roles: yield* roleList(names, state),
        ...(member ? {} : { user: true as const }),
      };
    }
    return undefined;
  });

const readOptions = (names: PostgresNames, state: Reader, create: boolean) =>
  Effect.gen(function* () {
    const withWritten = (yield* take(state, keyword("WITH"))) !== undefined;
    const options: RoleOption[] = [];
    for (;;) {
      const option = yield* readOption(names, state, create);
      if (option === undefined) {
        return { options, ...(withWritten ? { with: true as const } : {}) };
      }
      options.push(option);
    }
  });

const encodeOption = (
  names: PostgresNames,
  option: RoleOption,
  create: boolean,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    switch (option._tag) {
      case "Attribute":
        return (roleAttributes as readonly string[]).includes(option.name)
          ? option.name
          : yield* encodeError(`Unknown role attribute ${String(option.name)}`);
      case "ConnectionLimit":
        return `CONNECTION LIMIT ${yield* signedInteger.encode(option.limit)}`;
      case "Password":
        return option.password === undefined
          ? option.encrypted === true
            ? yield* encodeError("ENCRYPTED PASSWORD needs a password")
            : "PASSWORD NULL"
          : `${option.encrypted === true ? "ENCRYPTED " : ""}PASSWORD ${yield* stringValue.encode(option.password)}`;
      case "ValidUntil":
        return `VALID UNTIL ${yield* stringValue.encode(option.value)}`;
      default:
        if (!create) {
          return yield* encodeError(`ALTER ROLE has no ${String(option._tag)} option`);
        }
    }
    switch (option._tag) {
      case "Admin":
        return `ADMIN ${yield* encodeRoles(names, option.roles)}`;
      case "InRole":
        return `IN ${option.group === true ? "GROUP" : "ROLE"} ${yield* encodeRoles(names, option.roles)}`;
      case "Members":
        return `${option.user === true ? "USER" : "ROLE"} ${yield* encodeRoles(names, option.roles)}`;
      case "SysId":
        return /^[0-9]+$/.test(option.value)
          ? `SYSID ${option.value}`
          : yield* encodeError("SYSID is an integer");
      default:
        return yield* encodeError(
          `Unknown role option ${String((option as { _tag?: unknown })._tag)}`,
        );
    }
  });

const encodeOptions = (
  names: PostgresNames,
  value: { readonly options: readonly RoleOption[]; readonly with?: true },
  create: boolean,
) =>
  Effect.gen(function* () {
    if (!Array.isArray(value.options)) {
      return yield* encodeError("A role statement has a list of options");
    }
    const written: string[] = [];
    for (const option of value.options) {
      written.push(yield* encodeOption(names, option, create));
    }
    return [...(value.with === true ? ["WITH"] : []), ...written];
  });

const kindError = (kind: unknown) => encodeError(`Unknown role kind ${String(kind)}`);

/** Builds `CREATE ROLE | USER | GROUP`. */
export const createRoleRule = (names: PostgresNames): Codec<CreateRole> =>
  tagged(
    make<CreateRole>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE"));
          }
          const kind = yield* readKind(state, ["ROLE", "USER", "GROUP"] as const);
          const name = yield* need(state, names.columnId);
          const { options, ...rest } = yield* readOptions(names, state, true);
          return finish(state, { _tag: "CreateRole" as const, kind, name, options, ...rest });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!isKind(value.kind, ["ROLE", "USER", "GROUP"])) {
            return yield* kindError(value.kind);
          }
          const options = yield* encodeOptions(names, value, true);
          return [
            `CREATE ${value.kind} ${yield* names.columnId.encode(value.name)}`,
            ...options,
          ].join(" ");
        }),
    }),
  );

/** Builds the `ALTER ROLE | USER | GROUP` statements. */
export const alterRoleRule = (names: PostgresNames): Codec<AlterRoleStatement> => {
  const common = commonOptionCodecs(names);

  const readSetting = (state: Reader): Effect.Effect<RoleSetting | undefined, ParseError> =>
    Effect.gen(function* () {
      if (yield* peek(state, words.set)) {
        const option = yield* common.decode(state, true);
        return option as RoleSet;
      }
      if ((yield* take(state, words.reset)) !== undefined) {
        if ((yield* take(state, words.all)) !== undefined) {
          return { _tag: "ResetAll" as const };
        }
        return { _tag: "Reset" as const, name: yield* common.decodeSettingName(state) };
      }
      return undefined;
    });

  const encodeSetting = (setting: RoleSetting): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (setting._tag) {
        case "Reset":
          return `RESET ${yield* common.encodeSettingName(setting.name)}`;
        case "ResetAll":
          return "RESET ALL";
        case "Set":
        case "SetDefault":
        case "SetFromCurrent":
          return (yield* common.encode(setting)) ?? (yield* encodeError("Unknown role setting"));
        default:
          return yield* encodeError("Unknown role setting");
      }
    });

  return tagged(
    make<AlterRoleStatement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.alter)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER"));
          }
          const kind = yield* readKind(state, ["ROLE", "USER", "GROUP"] as const);
          if (kind === "GROUP") {
            const group = yield* roleSpec(names, state);
            if ((yield* take(state, words.renameTo)) !== undefined) {
              const newName = yield* need(state, names.columnId);
              return finish(state, {
                _tag: "AlterRoleRename" as const,
                kind,
                newName,
                role: group,
              });
            }
            const action =
              (yield* take(state, words.add)) !== undefined
                ? ("ADD" as const)
                : (yield* take(state, words.drop)) !== undefined
                  ? ("DROP" as const)
                  : undefined;
            if (action === undefined) {
              return yield* rejectAt(state.cursor, "ADD USER, DROP USER or RENAME TO");
            }
            yield* need(state, words.user);
            return finish(state, {
              _tag: "AlterGroupMembers" as const,
              action,
              group,
              roles: yield* roleList(names, state),
            });
          }
          const all = (yield* take(state, words.all)) !== undefined;
          const role = all ? undefined : yield* roleSpec(names, state);
          const database =
            (yield* take(state, words.inDatabase)) === undefined
              ? undefined
              : yield* need(state, names.columnId);
          if (
            all ||
            database !== undefined ||
            (yield* peek(state, words.set)) ||
            (yield* peek(state, words.reset))
          ) {
            const setting = yield* readSetting(state);
            if (setting === undefined) {
              return yield* rejectAt(state.cursor, "SET or RESET");
            }
            return finish(state, {
              _tag: "AlterRoleSetting" as const,
              ...(all ? { all: true as const } : {}),
              ...(database === undefined ? {} : { database }),
              kind,
              ...(role === undefined ? {} : { role }),
              setting,
            });
          }
          if ((yield* take(state, words.renameTo)) !== undefined) {
            const newName = yield* need(state, names.columnId);
            return finish(state, { _tag: "AlterRoleRename" as const, kind, newName, role: role! });
          }
          const { options, ...rest } = yield* readOptions(names, state, false);
          return finish(state, { _tag: "AlterRole" as const, kind, options, role: role!, ...rest });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          switch (value._tag) {
            case "AlterGroupMembers":
              return `ALTER GROUP ${yield* encodeRole(names, value.group)} ${value.action === "ADD" ? "ADD" : "DROP"} USER ${yield* encodeRoles(names, value.roles)}`;
            case "AlterRoleRename":
              return `ALTER ${yield* kindOf(value.kind, ["ROLE", "USER", "GROUP"])} ${yield* encodeRole(names, value.role)} RENAME TO ${yield* names.columnId.encode(value.newName)}`;
            case "AlterRole":
              return [
                `ALTER ${yield* kindOf(value.kind, ["ROLE", "USER"])} ${yield* encodeRole(names, value.role)}`,
                ...(yield* encodeOptions(names, value, false)),
              ].join(" ");
            case "AlterRoleSetting": {
              if (value.all === true && value.role !== undefined) {
                return yield* encodeError("ALTER ROLE ALL names no role");
              }
              if (value.all !== true && value.role === undefined) {
                return yield* encodeError("ALTER ROLE needs a role or ALL");
              }
              return [
                `ALTER ${yield* kindOf(value.kind, ["ROLE", "USER"])}`,
                value.all === true ? "ALL" : yield* encodeRole(names, value.role!),
                ...(value.database === undefined
                  ? []
                  : [`IN DATABASE ${yield* names.columnId.encode(value.database)}`]),
                yield* encodeSetting(value.setting),
              ].join(" ");
            }
            default:
              return yield* encodeError(
                `Unknown role statement ${String((value as { _tag?: unknown })._tag)}`,
              );
          }
        }),
    }),
  );
};

const kindOf = (kind: unknown, allowed: readonly RoleKind[]) =>
  isKind(kind, allowed) ? Effect.succeed(kind) : kindError(kind);

/** Builds `DROP ROLE | USER | GROUP [IF EXISTS] role, …`. */
export const dropRoleRule = (names: PostgresNames): Codec<DropRole> =>
  tagged(
    make<DropRole>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.drop)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP"));
          }
          const kind = yield* readKind(state, ["ROLE", "USER", "GROUP"] as const);
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const roles = yield* roleList(names, state);
          return finish(state, {
            _tag: "DropRole" as const,
            ...(ifExists ? { ifExists: true as const } : {}),
            kind,
            roles,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return `DROP ${yield* kindOf(value.kind, ["ROLE", "USER", "GROUP"])} ${value.ifExists === true ? "IF EXISTS " : ""}${yield* encodeRoles(names, value.roles)}`;
        }),
    }),
  );
