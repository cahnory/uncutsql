// `ALTER MATERIALIZED VIEW` (ADR 0061 Decision 5.1): a list of the table actions a materialized view
// takes, the single-action forms (`RENAME`, `SET SCHEMA`, `[NO] DEPENDS ON EXTENSION`) and `ALL IN
// TABLESPACE`. The actions have the tags and shapes of the `ALTER TABLE` actions they share.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { decodeMoveAll, encodeMoveAll, encodeRole, roleSpec, tokensAt } from "./alter-table.ts";
import type {
  AlterTableColumnOptions,
  AlterTablePropertyAction,
  AlterTableRenameColumn,
  AlterTableRenameTable,
  AlterTableSetCompression,
  AlterTableSetSchema,
  AlterTableSetStatistics,
  AlterTableSetStorage,
} from "./alter-table.ts";
import {
  comma,
  decodeColumnSetting,
  decodeQualifiedName,
  encodeColumnSetting,
  encodeQualifiedName,
  finish,
  need,
  nonEmpty,
  peek,
  phrase,
  reader,
  statisticsTarget,
  take,
  unsupported,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { storageClauseCodecs } from "./create-table/storage-clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** The table-level actions of `ALTER TABLE` a materialized view takes, with the same tags. */
export type AlterMaterializedViewProperty = Extract<
  AlterTablePropertyAction,
  {
    readonly _tag:
      | "ClusterOn"
      | "OwnerTo"
      | "ResetParameters"
      | "SetAccessMethod"
      | "SetParameters"
      | "SetTablespace"
      | "SetWithoutCluster";
  }
>;

/** The `ALTER [COLUMN]` actions of a materialized view: its statistics, options, storage and compression. */
export type AlterMaterializedViewColumnAction =
  | AlterTableColumnOptions
  | AlterTableSetCompression
  | AlterTableSetStatistics
  | AlterTableSetStorage;

/** An action of the list; a rename and `SET SCHEMA` are alone in their statement. */
export type AlterMaterializedViewAction =
  | AlterMaterializedViewColumnAction
  | AlterMaterializedViewProperty
  | AlterTableRenameColumn
  | AlterTableRenameTable
  | AlterTableSetSchema;

/**
 * `ALTER MATERIALIZED VIEW [IF EXISTS] [schema.]name action [, action …]`; `actions` holds at least
 * one action in written order, and exactly one when it is a rename or `SET SCHEMA`.
 */
export interface AlterMaterializedView {
  readonly _tag: "AlterMaterializedView";
  readonly actions: readonly AlterMaterializedViewAction[];
  readonly ifExists?: true;
  readonly name: string;
  readonly schema?: string;
}

/**
 * `ALTER MATERIALIZED VIEW [schema.]name [NO] DEPENDS ON EXTENSION extension`: `depends` is false
 * for `NO`. PostgreSQL has no `IF EXISTS` here (checked natively).
 */
export interface AlterMaterializedViewDependsOn {
  readonly _tag: "AlterMaterializedViewDependsOn";
  readonly depends: boolean;
  readonly extension: string;
  readonly name: string;
  readonly schema?: string;
}

/**
 * `ALTER MATERIALIZED VIEW ALL IN TABLESPACE tablespace [OWNED BY role [, …]] SET TABLESPACE target
 * [NOWAIT]`. A role is a folded name or one of the words that denote the running role.
 */
export interface AlterMaterializedViewMoveAll {
  readonly _tag: "AlterMaterializedViewMoveAll";
  readonly nowait?: true;
  readonly owners?: readonly string[];
  readonly tablespace: string;
  readonly target: string;
}

export type AlterMaterializedViewStatement =
  | AlterMaterializedView
  | AlterMaterializedViewDependsOn
  | AlterMaterializedViewMoveAll;

const words = {
  accessMethod: phrase("ACCESS METHOD"),
  all: phrase("ALL IN TABLESPACE"),
  alter: keyword("ALTER"),
  clusterOn: phrase("CLUSTER ON"),
  column: keyword("COLUMN"),
  compression: keyword("COMPRESSION"),
  default: keyword("DEFAULT"),
  dependsOn: phrase("DEPENDS ON EXTENSION"),
  ifExists: phrase("IF EXISTS"),
  materialized: keyword("MATERIALIZED"),
  noDependsOn: phrase("NO DEPENDS ON EXTENSION"),
  ownerTo: phrase("OWNER TO"),
  rename: keyword("RENAME"),
  reset: keyword("RESET"),
  set: keyword("SET"),
  setSchema: phrase("SET SCHEMA"),
  setTablespace: phrase("SET TABLESPACE"),
  statistics: keyword("STATISTICS"),
  storage: keyword("STORAGE"),
  to: keyword("TO"),
  view: keyword("VIEW"),
  withoutCluster: phrase("SET WITHOUT CLUSTER"),
};

/** Whether an action is alone in its statement. */
const isSingleAction = (action: AlterMaterializedViewAction): boolean =>
  action._tag === "RenameColumn" || action._tag === "RenameTable" || action._tag === "SetSchema";

/** Builds `ALTER MATERIALIZED VIEW`: each form to its own node. */
export const alterMaterializedViewRule = (
  names: PostgresNames,
): Codec<AlterMaterializedViewStatement> => {
  const storage = storageClauseCodecs(names);
  const decodeAction = (state: Reader): Effect.Effect<AlterMaterializedViewAction, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.alter)) !== undefined) {
        const columnKeyword = (yield* take(state, words.column)) !== undefined;
        const base = {
          column: yield* need(state, names.columnId),
          ...(columnKeyword ? { columnKeyword: true as const } : {}),
        };
        if ((yield* take(state, words.reset)) !== undefined) {
          return {
            _tag: "ResetColumnOptions" as const,
            ...base,
            parameters: yield* storage.readParameters(state),
          };
        }
        yield* need(state, words.set);
        if ((yield* take(state, words.statistics)) !== undefined) {
          const target =
            (yield* take(state, words.default)) === undefined
              ? yield* need(state, statisticsTarget)
              : undefined;
          return {
            _tag: "SetStatistics" as const,
            ...base,
            ...(target === undefined ? {} : { target }),
          };
        }
        if ((yield* take(state, words.storage)) !== undefined) {
          return {
            _tag: "SetStorage" as const,
            ...base,
            storage: yield* decodeColumnSetting(names, state),
          };
        }
        if ((yield* take(state, words.compression)) !== undefined) {
          return {
            _tag: "SetCompression" as const,
            ...base,
            compression: yield* decodeColumnSetting(names, state),
          };
        }
        return {
          _tag: "SetColumnOptions" as const,
          ...base,
          parameters: yield* storage.readParameters(state),
        };
      }
      if ((yield* take(state, words.clusterOn)) !== undefined) {
        return { _tag: "ClusterOn" as const, index: yield* need(state, names.columnId) };
      }
      if ((yield* take(state, words.withoutCluster)) !== undefined) {
        return { _tag: "SetWithoutCluster" as const };
      }
      if ((yield* take(state, words.ownerTo)) !== undefined) {
        return { _tag: "OwnerTo" as const, role: yield* roleSpec(names, state) };
      }
      if ((yield* take(state, words.setTablespace)) !== undefined) {
        return { _tag: "SetTablespace" as const, tablespace: yield* need(state, names.columnId) };
      }
      if ((yield* take(state, words.setSchema)) !== undefined) {
        return { _tag: "SetSchema" as const, schema: yield* need(state, names.columnId) };
      }
      if ((yield* take(state, words.rename)) !== undefined) {
        if ((yield* take(state, words.to)) !== undefined) {
          return { _tag: "RenameTable" as const, target: yield* need(state, names.columnId) };
        }
        const columnKeyword = (yield* take(state, words.column)) !== undefined;
        const column = yield* need(state, names.columnId);
        yield* need(state, words.to);
        return {
          _tag: "RenameColumn" as const,
          column,
          ...(columnKeyword ? { columnKeyword: true as const } : {}),
          target: yield* need(state, names.columnId),
        };
      }
      if ((yield* take(state, words.set)) !== undefined) {
        if ((yield* take(state, words.accessMethod)) !== undefined) {
          return (yield* take(state, words.default)) !== undefined
            ? { _tag: "SetAccessMethod" as const }
            : { _tag: "SetAccessMethod" as const, method: yield* need(state, names.columnId) };
        }
        return {
          _tag: "SetParameters" as const,
          parameters: yield* storage.readParameters(state),
        };
      }
      if ((yield* take(state, words.reset)) !== undefined) {
        return {
          _tag: "ResetParameters" as const,
          parameters: yield* storage.readParameters(state),
        };
      }
      const found = yield* tokensAt(state.cursor, 2);
      return yield* rejectAt(
        state.cursor,
        unsupported(`ALTER MATERIALIZED VIEW … ${found.join(" ")}`.trimEnd()),
      );
    });
  const encodeColumn = (action: AlterMaterializedViewColumnAction) =>
    Effect.gen(function* () {
      const head = `ALTER ${action.columnKeyword === true ? "COLUMN " : ""}${yield* names.columnId.encode(action.column)}`;
      switch (action._tag) {
        case "SetStatistics":
          return `${head} SET STATISTICS ${action.target === undefined ? "DEFAULT" : yield* statisticsTarget.encode(action.target)}`;
        case "SetStorage":
          return `${head} SET STORAGE ${yield* encodeColumnSetting(names, action.storage, false)}`;
        case "SetCompression":
          return `${head} SET COMPRESSION ${yield* encodeColumnSetting(names, action.compression, true)}`;
        case "SetColumnOptions":
          return `${head} SET ${yield* storage.encodeParameters(action.parameters)}`;
        case "ResetColumnOptions":
          return `${head} RESET ${yield* storage.encodeParameters(action.parameters)}`;
      }
    });
  const encodeAction = (action: AlterMaterializedViewAction) =>
    Effect.gen(function* () {
      switch (action._tag) {
        case "SetStatistics":
        case "SetStorage":
        case "SetCompression":
        case "SetColumnOptions":
        case "ResetColumnOptions":
          return yield* encodeColumn(action);
        case "ClusterOn":
          return `CLUSTER ON ${yield* names.columnId.encode(action.index)}`;
        case "SetWithoutCluster":
          return "SET WITHOUT CLUSTER";
        case "OwnerTo":
          return `OWNER TO ${yield* encodeRole(names, action.role)}`;
        case "SetAccessMethod":
          return `SET ACCESS METHOD ${action.method === undefined ? "DEFAULT" : yield* names.columnId.encode(action.method)}`;
        case "SetTablespace":
          return `SET TABLESPACE ${yield* names.columnId.encode(action.tablespace)}`;
        case "SetParameters":
          return `SET ${yield* storage.encodeParameters(action.parameters)}`;
        case "ResetParameters":
          return `RESET ${yield* storage.encodeParameters(action.parameters)}`;
        case "RenameColumn":
          return `RENAME ${action.columnKeyword === true ? "COLUMN " : ""}${yield* names.columnId.encode(action.column)} TO ${yield* names.columnId.encode(action.target)}`;
        case "RenameTable":
          return `RENAME TO ${yield* names.columnId.encode(action.target)}`;
        case "SetSchema":
          return `SET SCHEMA ${yield* names.columnId.encode(action.schema)}`;
        default:
          return yield* encodeError(
            `Unknown ALTER MATERIALIZED VIEW action ${String((action as { _tag?: unknown })._tag)}`,
          );
      }
    });
  return located(
    "AlterMaterializedView",
    make<AlterMaterializedViewStatement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.materialized)) === undefined ||
            (yield* take(state, words.view)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER MATERIALIZED VIEW"));
          }
          if ((yield* take(state, words.all)) !== undefined) {
            return finish(state, {
              _tag: "AlterMaterializedViewMoveAll" as const,
              ...(yield* decodeMoveAll(names, state)),
            });
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const view = yield* decodeQualifiedName(names, state);
          const no = (yield* take(state, words.noDependsOn)) !== undefined;
          if (no || (yield* take(state, words.dependsOn)) !== undefined) {
            if (ifExists) {
              return yield* rejectAt(state.cursor, "ALTER MATERIALIZED VIEW without IF EXISTS");
            }
            const extension = yield* need(state, names.columnId);
            return finish(state, {
              _tag: "AlterMaterializedViewDependsOn" as const,
              depends: !no,
              extension,
              ...view,
            });
          }
          const actions: AlterMaterializedViewAction[] = [yield* decodeAction(state)];
          while ((yield* take(state, comma)) !== undefined) {
            actions.push(yield* decodeAction(state));
          }
          // PostgreSQL's grammar reads a rename and `SET SCHEMA` as the only action.
          if (actions.length > 1 && actions.some(isSingleAction)) {
            return yield* rejectAt(
              cursor,
              "a single action (RENAME and SET SCHEMA are not in a list of actions)",
            );
          }
          if (yield* peek(state, comma)) {
            return yield* rejectAt(state.cursor, "the end of the statement");
          }
          return finish(state, {
            _tag: "AlterMaterializedView" as const,
            actions,
            ...(ifExists ? { ifExists: true as const } : {}),
            ...view,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value._tag === "AlterMaterializedViewMoveAll") {
            return yield* encodeMoveAll(names, "ALTER MATERIALIZED VIEW ALL IN TABLESPACE", value);
          }
          const view = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          if (value._tag === "AlterMaterializedViewDependsOn") {
            return `ALTER MATERIALIZED VIEW ${view} ${value.depends ? "" : "NO "}DEPENDS ON EXTENSION ${yield* names.columnId.encode(value.extension)}`;
          }
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError(
              "A materialized view alteration's ifExists flag is true when present",
            );
          }
          const actions = yield* nonEmpty(value.actions, "ALTER MATERIALIZED VIEW action");
          if (actions.length > 1 && actions.some(isSingleAction)) {
            return yield* encodeError(
              "A rename and SET SCHEMA are the only action of their statement",
            );
          }
          const written: string[] = [];
          for (const action of actions) {
            written.push(yield* encodeAction(action));
          }
          return `ALTER MATERIALIZED VIEW ${value.ifExists === true ? "IF EXISTS " : ""}${view} ${written.join(", ")}`;
        }),
    }),
  );
};
