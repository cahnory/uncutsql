// `CREATE | ALTER | DROP DATABASE` (ADR 0074 Decision 8.1), as PostgreSQL 18's `CreatedbStmt`,
// `AlterDatabaseStmt`, `AlterDatabaseRefreshCollStmt`, `AlterDatabaseSetStmt`, `RenameStmt`,
// `AlterOwnerStmt` and `DropdbStmt`. Options stay in the order written, with their values as
// written: a repeated option or a bad value is a replay refusal, not a parse error.
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import { commonOptionCodecs } from "./create-function.ts";
import type { FunctionSettingValue } from "./create-function.ts";
import {
  closeParen,
  comma,
  dot,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  tagged,
  take,
  unsupported,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, operator } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { settingCodecs } from "./settings.ts";
import type { RoleSetting } from "./settings.ts";

const optionNames = [
  "ALLOW_CONNECTIONS",
  "BUILTIN_LOCALE",
  "COLLATION_VERSION",
  "CONNECTION LIMIT",
  "ENCODING",
  "ICU_LOCALE",
  "ICU_RULES",
  "IS_TEMPLATE",
  "LC_COLLATE",
  "LC_CTYPE",
  "LOCALE",
  "LOCALE_PROVIDER",
  "OID",
  "OWNER",
  "STRATEGY",
  "TABLESPACE",
  "TEMPLATE",
] as const;

export type DatabaseOptionName = (typeof optionNames)[number];

/** The options `ALTER DATABASE` takes. */
const alterOptionNames: readonly DatabaseOptionName[] = [
  "ALLOW_CONNECTIONS",
  "CONNECTION LIMIT",
  "IS_TEMPLATE",
];

/** The value of an option: a number, a string, a word (boolean words included) or `DEFAULT`. */
export type DatabaseValue = FunctionSettingValue | { readonly kind: "default" };

/** `name [=] value`, as written. */
export interface DatabaseOption {
  readonly name: DatabaseOptionName;
  readonly value: DatabaseValue;
}

/** `CREATE DATABASE name [[WITH] option …]`. */
export interface CreateDatabase {
  readonly _tag: "CreateDatabase";
  readonly name: string;
  readonly options: readonly DatabaseOption[];
}

/** `ALTER DATABASE name [[WITH] option …]`: the list may be empty. */
export interface AlterDatabase {
  readonly _tag: "AlterDatabase";
  readonly name: string;
  readonly options: readonly DatabaseOption[];
}

export interface AlterDatabaseRename {
  readonly _tag: "AlterDatabaseRename";
  readonly name: string;
  readonly newName: string;
}

export interface AlterDatabaseOwner {
  readonly _tag: "AlterDatabaseOwner";
  readonly name: string;
  /** A folded name, or `CURRENT_ROLE`, `CURRENT_USER`, `SESSION_USER`. */
  readonly owner: string;
}

/** `SET TABLESPACE t`, also written `[WITH] TABLESPACE [=] t`. */
export interface AlterDatabaseTablespace {
  readonly _tag: "AlterDatabaseTablespace";
  readonly name: string;
  readonly tablespace: string;
}

export interface AlterDatabaseRefreshCollationVersion {
  readonly _tag: "AlterDatabaseRefreshCollationVersion";
  readonly name: string;
}

/** `ALTER DATABASE name SET … | RESET …`. */
export interface AlterDatabaseSetting {
  readonly _tag: "AlterDatabaseSetting";
  readonly name: string;
  readonly setting: RoleSetting;
}

export type AlterDatabaseStatement =
  | AlterDatabase
  | AlterDatabaseOwner
  | AlterDatabaseRefreshCollationVersion
  | AlterDatabaseRename
  | AlterDatabaseSetting
  | AlterDatabaseTablespace;

/** `DROP DATABASE [IF EXISTS] name [[WITH] (FORCE [, …])]`: `WITH` and repeats are not kept. */
export interface DropDatabase {
  readonly _tag: "DropDatabase";
  readonly force?: true;
  readonly ifExists?: true;
  readonly name: string;
}

const words = {
  alter: keyword("ALTER"),
  create: keyword("CREATE"),
  database: keyword("DATABASE"),
  default: keyword("DEFAULT"),
  drop: keyword("DROP"),
  equals: operator("="),
  force: keyword("FORCE"),
  ifExists: phrase("IF EXISTS"),
  ownerTo: phrase("OWNER TO"),
  refresh: phrase("REFRESH COLLATION VERSION"),
  renameTo: phrase("RENAME TO"),
  setTablespace: phrase("SET TABLESPACE"),
  tablespace: keyword("TABLESPACE"),
  with: keyword("WITH"),
};

const optionWords = optionNames.map((name) => [name, phrase(name)] as const);

/** The options up to the end of the statement; any other word is a named rejection. */
const readOptions = (
  names: PostgresNames,
  state: Reader,
  allowed: readonly DatabaseOptionName[],
) => {
  const { decodeSettingValue } = commonOptionCodecs(names);
  return Effect.gen(function* () {
    const options: DatabaseOption[] = [];
    for (;;) {
      let name: DatabaseOptionName | undefined;
      for (const [word, codec] of optionWords) {
        if (allowed.includes(word) && (yield* take(state, codec)) !== undefined) {
          name = word;
          break;
        }
      }
      if (name === undefined) {
        const probe = reader(state.cursor);
        const other = yield* take(probe, names.columnLabel);
        return other === undefined
          ? options
          : yield* rejectAt(state.cursor, unsupported(`the database option ${other.value}`));
      }
      yield* take(state, words.equals);
      const value: DatabaseValue =
        (yield* take(state, words.default)) !== undefined
          ? { kind: "default" }
          : yield* decodeSettingValue(state);
      options.push({ name, value });
    }
  });
};

const encodeOptions = (
  names: PostgresNames,
  options: readonly DatabaseOption[],
  allowed: readonly DatabaseOptionName[],
) => {
  const { encodeSettingValue } = commonOptionCodecs(names);
  return Effect.gen(function* () {
    if (!Array.isArray(options)) {
      return yield* encodeError("A database statement has a list of options");
    }
    const written: string[] = [];
    for (const option of options as readonly DatabaseOption[]) {
      if (!allowed.includes(option.name)) {
        return yield* encodeError(`Unknown database option ${String(option.name)}`);
      }
      const value =
        option.value.kind === "default" ? "DEFAULT" : yield* encodeSettingValue(option.value);
      written.push(`${option.name} ${value}`);
    }
    return written;
  });
};

/** Builds `CREATE DATABASE`. */
export const createDatabaseRule = (names: PostgresNames): Codec<CreateDatabase> =>
  tagged(
    make<CreateDatabase>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE"));
          }
          yield* need(state, words.database);
          const name = yield* need(state, names.columnId);
          yield* take(state, words.with);
          const options = yield* readOptions(names, state, optionNames);
          return finish(state, { _tag: "CreateDatabase" as const, name, options });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return [
            `CREATE DATABASE ${yield* names.columnId.encode(value.name)}`,
            ...(yield* encodeOptions(names, value.options, optionNames)),
          ].join(" ");
        }),
    }),
  );

/** Builds the `ALTER DATABASE` statements. */
export const alterDatabaseRule = (names: PostgresNames): Codec<AlterDatabaseStatement> => {
  const { encodeSetting, readSetting } = settingCodecs(names);
  const { decodeSettingValue } = commonOptionCodecs(names);
  return tagged(
    make<AlterDatabaseStatement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.alter)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER"));
          }
          yield* need(state, words.database);
          const name = yield* need(state, names.columnId);
          if ((yield* take(state, words.renameTo)) !== undefined) {
            const newName = yield* need(state, names.columnId);
            return finish(state, { _tag: "AlterDatabaseRename" as const, name, newName });
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const owner = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterDatabaseOwner" as const, name, owner });
          }
          if ((yield* take(state, words.refresh)) !== undefined) {
            return finish(state, { _tag: "AlterDatabaseRefreshCollationVersion" as const, name });
          }
          // The clause, unless a dot makes `tablespace` the prefix of a setting's name.
          const beforeSet = state.cursor;
          if ((yield* take(state, words.setTablespace)) !== undefined) {
            if (!(yield* peek(state, dot))) {
              const tablespace = yield* need(state, names.columnId);
              return finish(state, { _tag: "AlterDatabaseTablespace" as const, name, tablespace });
            }
            state.cursor = beforeSet;
          }
          const setting = yield* readSetting(state);
          if (setting !== undefined) {
            return finish(state, { _tag: "AlterDatabaseSetting" as const, name, setting });
          }
          yield* take(state, words.with);
          if ((yield* take(state, words.tablespace)) !== undefined) {
            yield* take(state, words.equals);
            // An option value, so a string constant names the tablespace too.
            const at = state.cursor;
            const { kind, value: tablespace } = yield* decodeSettingValue(state);
            if (kind === "number") {
              return yield* rejectAt(at, "a tablespace name");
            }
            return finish(state, { _tag: "AlterDatabaseTablespace" as const, name, tablespace });
          }
          const options = yield* readOptions(names, state, alterOptionNames);
          return finish(state, { _tag: "AlterDatabase" as const, name, options });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER DATABASE ${yield* names.columnId.encode(value.name)}`;
          switch (value._tag) {
            case "AlterDatabase":
              return [head, ...(yield* encodeOptions(names, value.options, alterOptionNames))].join(
                " ",
              );
            case "AlterDatabaseOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.owner)}`;
            case "AlterDatabaseRefreshCollationVersion":
              return `${head} REFRESH COLLATION VERSION`;
            case "AlterDatabaseRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.newName)}`;
            case "AlterDatabaseSetting":
              return `${head} ${yield* encodeSetting(value.setting)}`;
            case "AlterDatabaseTablespace":
              return `${head} SET TABLESPACE ${yield* names.columnId.encode(value.tablespace)}`;
            default:
              return yield* encodeError(
                `Unknown database statement ${String((value as { _tag?: unknown })._tag)}`,
              );
          }
        }),
    }),
  );
};

/** `[WITH] (FORCE [, …])`, when written. */
const readForce = (state: Reader): Effect.Effect<boolean, ParseError> =>
  Effect.gen(function* () {
    const withWritten = (yield* take(state, words.with)) !== undefined;
    if (!withWritten && !(yield* peek(state, openParen))) {
      return false;
    }
    yield* need(state, openParen);
    do {
      yield* need(state, words.force);
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return true;
  });

/** Builds `DROP DATABASE`. */
export const dropDatabaseRule = (names: PostgresNames): Codec<DropDatabase> =>
  tagged(
    make<DropDatabase>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.drop)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP"));
          }
          yield* need(state, words.database);
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const name = yield* need(state, names.columnId);
          const force = yield* readForce(state);
          return finish(state, {
            _tag: "DropDatabase" as const,
            ...(force ? { force: true as const } : {}),
            ...(ifExists ? { ifExists: true as const } : {}),
            name,
          });
        }),
      encode: (value): Effect.Effect<string, EncodeError> =>
        Effect.gen(function* () {
          return `DROP DATABASE ${value.ifExists === true ? "IF EXISTS " : ""}${yield* names.columnId.encode(value.name)}${value.force === true ? " WITH (FORCE)" : ""}`;
        }),
    }),
  );
