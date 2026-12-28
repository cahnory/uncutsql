// `CREATE | ALTER | DROP TABLESPACE` (ADR 0074 Decision 8.2), as PostgreSQL 18's
// `CreateTableSpaceStmt`, `AlterTblSpaceStmt`, `RenameStmt`, `AlterOwnerStmt` and
// `DropTableSpaceStmt`. The options are a `reloptions` list: unknown ones are replay refusals.
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import { finish, need, peek, phrase, reader, tagged, take } from "./create-table/clauses.ts";
import { storageClauseCodecs } from "./create-table/storage-clauses.ts";
import type { StorageParameter } from "./create-table/types.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** `CREATE TABLESPACE name [OWNER role_spec] LOCATION 'directory' [WITH (…)]`. */
export interface CreateTablespace {
  readonly _tag: "CreateTablespace";
  readonly location: string;
  readonly name: string;
  readonly owner?: string;
  readonly parameters?: readonly StorageParameter[];
}

export interface AlterTablespaceRename {
  readonly _tag: "AlterTablespaceRename";
  readonly name: string;
  readonly newName: string;
}

export interface AlterTablespaceOwner {
  readonly _tag: "AlterTablespaceOwner";
  readonly name: string;
  readonly owner: string;
}

/** `ALTER TABLESPACE name SET | RESET (…)`. */
export interface AlterTablespaceOptions {
  readonly _tag: "AlterTablespaceOptions";
  readonly action: "RESET" | "SET";
  readonly name: string;
  readonly parameters: readonly StorageParameter[];
}

export type AlterTablespaceStatement =
  | AlterTablespaceOptions
  | AlterTablespaceOwner
  | AlterTablespaceRename;

/** `DROP TABLESPACE [IF EXISTS] name`. */
export interface DropTablespace {
  readonly _tag: "DropTablespace";
  readonly ifExists?: true;
  readonly name: string;
}

const words = {
  alter: keyword("ALTER"),
  create: keyword("CREATE"),
  drop: keyword("DROP"),
  ifExists: phrase("IF EXISTS"),
  location: keyword("LOCATION"),
  owner: keyword("OWNER"),
  ownerTo: phrase("OWNER TO"),
  renameTo: phrase("RENAME TO"),
  reset: keyword("RESET"),
  set: keyword("SET"),
  tablespace: keyword("TABLESPACE"),
  with: keyword("WITH"),
};

/** Builds `CREATE TABLESPACE`. */
export const createTablespaceRule = (names: PostgresNames): Codec<CreateTablespace> => {
  const storage = storageClauseCodecs(names);
  return tagged(
    make<CreateTablespace>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE"));
          }
          yield* need(state, words.tablespace);
          const name = yield* need(state, names.columnId);
          const owner =
            (yield* take(state, words.owner)) === undefined
              ? undefined
              : yield* roleSpec(names, state);
          yield* need(state, words.location);
          const location = (yield* need(state, stringValue)) as string;
          const parameters =
            (yield* take(state, words.with)) === undefined
              ? undefined
              : yield* storage.readParameters(state);
          return finish(state, {
            _tag: "CreateTablespace" as const,
            location,
            name,
            ...(owner === undefined ? {} : { owner }),
            ...(parameters === undefined ? {} : { parameters }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return [
            `CREATE TABLESPACE ${yield* names.columnId.encode(value.name)}`,
            ...(value.owner === undefined
              ? []
              : [`OWNER ${yield* encodeRole(names, value.owner)}`]),
            `LOCATION ${yield* stringValue.encode(value.location)}`,
            ...(value.parameters === undefined
              ? []
              : [`WITH ${yield* storage.encodeParameters(value.parameters)}`]),
          ].join(" ");
        }),
    }),
  );
};

/** Builds the `ALTER TABLESPACE` statements. */
export const alterTablespaceRule = (names: PostgresNames): Codec<AlterTablespaceStatement> => {
  const storage = storageClauseCodecs(names);
  return tagged(
    make<AlterTablespaceStatement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.alter)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER"));
          }
          yield* need(state, words.tablespace);
          const name = yield* need(state, names.columnId);
          if ((yield* take(state, words.renameTo)) !== undefined) {
            const newName = yield* need(state, names.columnId);
            return finish(state, { _tag: "AlterTablespaceRename" as const, name, newName });
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const owner = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterTablespaceOwner" as const, name, owner });
          }
          const action = (yield* peek(state, words.set))
            ? ("SET" as const)
            : (yield* peek(state, words.reset))
              ? ("RESET" as const)
              : undefined;
          if (action === undefined) {
            return yield* rejectAt(state.cursor, "SET, RESET, RENAME TO or OWNER TO");
          }
          yield* need(state, action === "SET" ? words.set : words.reset);
          const parameters = yield* storage.readParameters(state);
          return finish(state, {
            _tag: "AlterTablespaceOptions" as const,
            action,
            name,
            parameters,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER TABLESPACE ${yield* names.columnId.encode(value.name)}`;
          switch (value._tag) {
            case "AlterTablespaceOptions":
              return `${head} ${value.action === "SET" ? "SET" : "RESET"} ${yield* storage.encodeParameters(value.parameters)}`;
            case "AlterTablespaceOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.owner)}`;
            case "AlterTablespaceRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.newName)}`;
            default:
              return yield* encodeError(
                `Unknown tablespace statement ${String((value as { _tag?: unknown })._tag)}`,
              );
          }
        }),
    }),
  );
};

/** Builds `DROP TABLESPACE`. */
export const dropTablespaceRule = (names: PostgresNames): Codec<DropTablespace> =>
  tagged(
    make<DropTablespace>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.drop)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP"));
          }
          yield* need(state, words.tablespace);
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const name = yield* need(state, names.columnId);
          return finish(state, {
            _tag: "DropTablespace" as const,
            ...(ifExists ? { ifExists: true as const } : {}),
            name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return `DROP TABLESPACE ${value.ifExists === true ? "IF EXISTS " : ""}${yield* names.columnId.encode(value.name)}`;
        }),
    }),
  );
