// `ALTER INDEX` (ADR 0056 Decisions 2, 3 and 3.4): `RENAME TO`, the property actions `SET
// TABLESPACE`, `SET (…)`, `RESET (…)` and `ALTER [COLUMN] n SET STATISTICS`, `[NO] DEPENDS ON
// EXTENSION`, `ALL IN TABLESPACE` and `ATTACH PARTITION`.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { decodeMoveAll, encodeMoveAll, tokensAt } from "./alter-table.ts";
import {
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  nonEmpty,
  phrase,
  reader,
  statisticsTarget,
  take,
  unsupported,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { storageClauseCodecs } from "./create-table/storage-clauses.ts";
import type { StorageParameter } from "./create-table/types.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, numberValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** The index a statement names: `ifExists` is present exactly when written. */
interface IndexTarget {
  readonly ifExists?: true;
  readonly name: string;
  readonly schema?: string;
}

/** One property action of `ALTER INDEX`, in written order. */
export type AlterIndexAction =
  | { readonly _tag: "SetTablespace"; readonly tablespace: string }
  | { readonly _tag: "SetParameters"; readonly parameters: readonly StorageParameter[] }
  /** A value is parsed; replay refuses it, as PostgreSQL does. */
  | { readonly _tag: "ResetParameters"; readonly parameters: readonly StorageParameter[] }
  /**
   * `ALTER [COLUMN] column SET STATISTICS target`: `column` is the index column's number, `target`
   * the integer as written and absent for `DEFAULT`; `columnKeyword` is present when `COLUMN` was
   * written.
   */
  | {
      readonly _tag: "SetStatistics";
      readonly column: number;
      readonly columnKeyword?: true;
      readonly target?: string;
    };

/** `ALTER INDEX [IF EXISTS] [schema.]name action [, …]`; at least one action. */
export interface AlterIndex extends IndexTarget {
  readonly _tag: "AlterIndex";
  readonly actions: readonly AlterIndexAction[];
}

/** `ALTER INDEX [IF EXISTS] [schema.]name RENAME TO target`. */
export interface AlterIndexRename extends IndexTarget {
  readonly _tag: "AlterIndexRename";
  readonly target: string;
}

/**
 * `ALTER INDEX [schema.]name [NO] DEPENDS ON EXTENSION extension`: `depends` is false for `NO`.
 * PostgreSQL has no `IF EXISTS` here.
 */
export interface AlterIndexDependsOn {
  readonly _tag: "AlterIndexDependsOn";
  readonly depends: boolean;
  readonly extension: string;
  readonly name: string;
  readonly schema?: string;
}

/**
 * `ALTER INDEX ALL IN TABLESPACE tablespace [OWNED BY role [, …]] SET TABLESPACE target [NOWAIT]`.
 * A role is a folded name or one of the words that denote the running role.
 */
export interface AlterIndexMoveAll {
  readonly _tag: "AlterIndexMoveAll";
  readonly nowait?: true;
  readonly owners?: readonly string[];
  readonly tablespace: string;
  readonly target: string;
}

/**
 * `ALTER INDEX [schema.]name ATTACH PARTITION [schema.]partition` (ADR 0056 Decision 5.5): alone in
 * its statement, and with no `IF EXISTS`, as PostgreSQL's grammar takes it.
 */
export interface AlterIndexAttach {
  readonly _tag: "AlterIndexAttach";
  readonly name: string;
  readonly partition: { readonly name: string; readonly schema?: string };
  readonly schema?: string;
}

export type AlterIndexStatement =
  | AlterIndex
  | AlterIndexAttach
  | AlterIndexDependsOn
  | AlterIndexMoveAll
  | AlterIndexRename;

const words = {
  all: phrase("ALL IN TABLESPACE"),
  alter: keyword("ALTER"),
  attach: phrase("ATTACH PARTITION"),
  column: keyword("COLUMN"),
  default: keyword("DEFAULT"),
  dependsOn: phrase("DEPENDS ON EXTENSION"),
  ifExists: phrase("IF EXISTS"),
  index: keyword("INDEX"),
  noDependsOn: phrase("NO DEPENDS ON EXTENSION"),
  nowait: keyword("NOWAIT"),
  ownedBy: phrase("OWNED BY"),
  renameTo: phrase("RENAME TO"),
  reset: keyword("RESET"),
  set: keyword("SET"),
  setStatistics: phrase("SET STATISTICS"),
  setTablespace: phrase("SET TABLESPACE"),
};

/** The largest integer constant: PostgreSQL's `Iconst` is a 32-bit integer. */
const int32Max = 2147483647n;

/** Builds `ALTER INDEX`: each form to its own node. */
export const alterIndexRule = (names: PostgresNames): Codec<AlterIndexStatement> => {
  const storage = storageClauseCodecs(names);
  /** The column number of `ALTER [COLUMN] n`. */
  const columnNumber = (state: Reader) =>
    Effect.gen(function* () {
      const start = state.cursor;
      const digits = yield* need(state, numberValue);
      if (!/^[0-9]+$/.test(digits) || BigInt(digits) > int32Max) {
        return yield* rejectAt(start, "an integer column number of 32 bits");
      }
      return Number(digits);
    });
  const decodeAction = (state: Reader): Effect.Effect<AlterIndexAction, never | never> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.setTablespace)) !== undefined) {
        return { _tag: "SetTablespace" as const, tablespace: yield* need(state, names.columnId) };
      }
      if ((yield* take(state, words.set)) !== undefined) {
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
      if ((yield* take(state, words.alter)) !== undefined) {
        const columnKeyword = (yield* take(state, words.column)) !== undefined;
        const column = yield* columnNumber(state);
        yield* need(state, words.setStatistics);
        const target =
          (yield* take(state, words.default)) === undefined
            ? yield* need(state, statisticsTarget)
            : undefined;
        return {
          _tag: "SetStatistics" as const,
          column,
          ...(columnKeyword ? { columnKeyword: true as const } : {}),
          ...(target === undefined ? {} : { target }),
        };
      }
      const found = yield* tokensAt(state.cursor, 2);
      return yield* rejectAt(
        state.cursor,
        unsupported(`ALTER INDEX … ${found.join(" ")}`.trimEnd()),
      );
    }) as Effect.Effect<AlterIndexAction, never>;
  return located(
    "AlterIndex",
    make<AlterIndexStatement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.index)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER INDEX"));
          }
          if ((yield* take(state, words.all)) !== undefined) {
            return finish(state, {
              _tag: "AlterIndexMoveAll" as const,
              ...(yield* decodeMoveAll(names, state)),
            });
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const index = yield* decodeQualifiedName(names, state);
          const written = ifExists ? { ifExists: true as const } : {};
          if ((yield* take(state, words.renameTo)) !== undefined) {
            const target = yield* need(state, names.columnId);
            return finish(state, {
              _tag: "AlterIndexRename" as const,
              ...written,
              ...index,
              target,
            });
          }
          const no = (yield* take(state, words.noDependsOn)) !== undefined;
          if (no || (yield* take(state, words.dependsOn)) !== undefined) {
            if (ifExists) {
              return yield* rejectAt(state.cursor, "ALTER INDEX without IF EXISTS");
            }
            const extension = yield* need(state, names.columnId);
            return finish(state, {
              _tag: "AlterIndexDependsOn" as const,
              depends: !no,
              extension,
              ...index,
            });
          }
          if ((yield* take(state, words.attach)) !== undefined) {
            // PostgreSQL's grammar has no IF EXISTS before ATTACH PARTITION (checked natively).
            if (ifExists) {
              return yield* rejectAt(state.cursor, "ALTER INDEX without IF EXISTS");
            }
            const partition = yield* decodeQualifiedName(names, state);
            return finish(state, { _tag: "AlterIndexAttach" as const, partition, ...index });
          }
          const actions: AlterIndexAction[] = [yield* decodeAction(state)];
          while ((yield* take(state, comma)) !== undefined) {
            actions.push(yield* decodeAction(state));
          }
          return finish(state, { _tag: "AlterIndex" as const, ...written, ...index, actions });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value._tag === "AlterIndexMoveAll") {
            return yield* encodeMoveAll(names, "ALTER INDEX ALL IN TABLESPACE", value);
          }
          const index = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          if (value._tag === "AlterIndexAttach") {
            return `ALTER INDEX ${index} ATTACH PARTITION ${yield* encodeQualifiedName(names, value.partition)}`;
          }
          if (value._tag === "AlterIndexDependsOn") {
            return `ALTER INDEX ${index} ${value.depends ? "" : "NO "}DEPENDS ON EXTENSION ${yield* names.columnId.encode(value.extension)}`;
          }
          const head = `ALTER INDEX ${value.ifExists === true ? "IF EXISTS " : ""}${index}`;
          if (value._tag === "AlterIndexRename") {
            return `${head} RENAME TO ${yield* names.columnId.encode(value.target)}`;
          }
          const actions = yield* nonEmpty(value.actions, "ALTER INDEX action");
          const written: string[] = [];
          for (const action of actions) {
            switch (action._tag) {
              case "SetTablespace":
                written.push(`SET TABLESPACE ${yield* names.columnId.encode(action.tablespace)}`);
                break;
              case "SetParameters":
                written.push(`SET ${yield* storage.encodeParameters(action.parameters)}`);
                break;
              case "ResetParameters":
                written.push(`RESET ${yield* storage.encodeParameters(action.parameters)}`);
                break;
              case "SetStatistics":
                written.push(
                  `ALTER ${action.columnKeyword === true ? "COLUMN " : ""}${action.column} SET STATISTICS ${action.target === undefined ? "DEFAULT" : yield* statisticsTarget.encode(action.target)}`,
                );
                break;
              default:
                return yield* encodeError(
                  `Unknown ALTER INDEX action ${String((action as { _tag?: unknown })._tag)}`,
                );
            }
          }
          return `${head} ${written.join(", ")}`;
        }),
    }),
  );
};
