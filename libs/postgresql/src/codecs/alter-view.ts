// `ALTER VIEW` (ADR 0061 Decision 3.5): one action per statement, `IF EXISTS` on each. The actions
// are PostgreSQL's for a view, with the tags and shapes of the `ALTER TABLE` actions they share.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import type {
  AlterTableRenameColumn,
  AlterTableRenameTable,
  AlterTableSetDefault,
  AlterTableSetSchema,
} from "./alter-table.ts";
import {
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  peek,
  phrase,
  reader,
  take,
  unsupported,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { storageClauseCodecs } from "./create-table/storage-clauses.ts";
import type { StorageParameter } from "./create-table/types.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** `ALTER [COLUMN] column DROP DEFAULT`. */
export interface AlterViewDropDefault {
  readonly _tag: "DropDefault";
  readonly column: string;
  readonly columnKeyword?: true;
}

/** `OWNER TO role`: a folded name, or one of the words that denote the running role. */
export interface AlterViewOwnerTo {
  readonly _tag: "OwnerTo";
  readonly role: string;
}

/** `SET (option [= value], …)`. */
export interface AlterViewSetParameters {
  readonly _tag: "SetParameters";
  readonly parameters: readonly StorageParameter[];
}

/** `RESET (option, …)`. A value is parsed, and replay refuses it as PostgreSQL does. */
export interface AlterViewResetParameters {
  readonly _tag: "ResetParameters";
  readonly parameters: readonly StorageParameter[];
}

export type AlterViewAction =
  | AlterTableRenameColumn
  | AlterTableRenameTable
  | AlterTableSetDefault
  | AlterTableSetSchema
  | AlterViewDropDefault
  | AlterViewOwnerTo
  | AlterViewResetParameters
  | AlterViewSetParameters;

/** `ALTER VIEW [IF EXISTS] [schema.]name action`. */
export interface AlterView {
  readonly _tag: "AlterView";
  readonly action: AlterViewAction;
  /** `IF EXISTS`, written: a missing view has no effect. */
  readonly ifExists?: true;
  readonly name: string;
  readonly schema?: string;
}

/** The codecs `ALTER VIEW` is built from. */
export interface AlterViewRules {
  readonly names: PostgresNames;
  /** The full expression of `SET DEFAULT`, without subqueries. */
  readonly setDefaultExpression: Codec<Expression>;
}

const words = {
  alter: keyword("ALTER"),
  column: keyword("COLUMN"),
  default: keyword("DEFAULT"),
  drop: keyword("DROP"),
  ifExists: phrase("IF EXISTS"),
  ownerTo: phrase("OWNER TO"),
  rename: keyword("RENAME"),
  reset: keyword("RESET"),
  set: keyword("SET"),
  setSchema: phrase("SET SCHEMA"),
  to: keyword("TO"),
  view: keyword("VIEW"),
};

const columnKeyword = (written: boolean) => (written ? { columnKeyword: true as const } : {});

/** Builds `ALTER VIEW`; a second action after the first is a committed error. */
export const alterViewRule = ({
  names,
  setDefaultExpression,
}: AlterViewRules): Codec<AlterView> => {
  const storage = storageClauseCodecs(names);
  const decodeAction = (state: Reader): Effect.Effect<AlterViewAction, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.alter)) !== undefined) {
        const written = columnKeyword((yield* take(state, words.column)) !== undefined);
        const column = yield* need(state, names.columnId);
        if ((yield* take(state, words.drop)) !== undefined) {
          yield* need(state, words.default);
          return { _tag: "DropDefault" as const, column, ...written };
        }
        yield* need(state, words.set);
        yield* need(state, words.default);
        const expression = yield* need(state, setDefaultExpression);
        return { _tag: "SetDefault" as const, column, ...written, expression };
      }
      if ((yield* take(state, words.ownerTo)) !== undefined) {
        return { _tag: "OwnerTo" as const, role: yield* roleSpec(names, state) };
      }
      if ((yield* take(state, words.rename)) !== undefined) {
        if ((yield* take(state, words.to)) !== undefined) {
          return { _tag: "RenameTable" as const, target: yield* need(state, names.columnId) };
        }
        const written = columnKeyword((yield* take(state, words.column)) !== undefined);
        const column = yield* need(state, names.columnId);
        yield* need(state, words.to);
        return {
          _tag: "RenameColumn" as const,
          column,
          ...written,
          target: yield* need(state, names.columnId),
        };
      }
      if ((yield* take(state, words.setSchema)) !== undefined) {
        return { _tag: "SetSchema" as const, schema: yield* need(state, names.columnId) };
      }
      if ((yield* take(state, words.set)) !== undefined) {
        return { _tag: "SetParameters" as const, parameters: yield* storage.readParameters(state) };
      }
      if ((yield* take(state, words.reset)) !== undefined) {
        return {
          _tag: "ResetParameters" as const,
          parameters: yield* storage.readParameters(state),
        };
      }
      return yield* rejectAt(state.cursor, "an ALTER VIEW action");
    });
  const encodeAction = (action: AlterViewAction) =>
    Effect.gen(function* () {
      switch (action._tag) {
        case "SetDefault":
          return `ALTER ${action.columnKeyword === true ? "COLUMN " : ""}${yield* names.columnId.encode(action.column)} SET DEFAULT ${yield* setDefaultExpression.encode(action.expression)}`;
        case "DropDefault":
          return `ALTER ${action.columnKeyword === true ? "COLUMN " : ""}${yield* names.columnId.encode(action.column)} DROP DEFAULT`;
        case "OwnerTo":
          return `OWNER TO ${yield* encodeRole(names, action.role)}`;
        case "RenameColumn":
          return `RENAME ${action.columnKeyword === true ? "COLUMN " : ""}${yield* names.columnId.encode(action.column)} TO ${yield* names.columnId.encode(action.target)}`;
        case "RenameTable":
          return `RENAME TO ${yield* names.columnId.encode(action.target)}`;
        case "SetSchema":
          return `SET SCHEMA ${yield* names.columnId.encode(action.schema)}`;
        case "SetParameters":
          return `SET ${yield* storage.encodeParameters(action.parameters)}`;
        case "ResetParameters":
          return `RESET ${yield* storage.encodeParameters(action.parameters)}`;
        default:
          return yield* encodeError("An ALTER VIEW needs a supported action");
      }
    });
  return located(
    "AlterView",
    make<AlterView>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.view)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER VIEW"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const target = yield* decodeQualifiedName(names, state);
          const action = yield* decodeAction(state);
          // PostgreSQL reads a list of actions; this subset reads one.
          if (yield* peek(state, comma)) {
            return yield* rejectAt(state.cursor, unsupported("multiple ALTER VIEW actions"));
          }
          return finish(state, {
            _tag: "AlterView" as const,
            action,
            ...(ifExists ? { ifExists: true as const } : {}),
            ...target,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A view alteration's ifExists flag is true when present");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          return `ALTER VIEW ${value.ifExists === true ? "IF EXISTS " : ""}${target} ${yield* encodeAction(value.action)}`;
        }),
    }),
  );
};
