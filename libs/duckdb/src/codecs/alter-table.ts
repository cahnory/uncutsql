import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { ddlMessages, finish, need, peek, phrase, reader, take } from "./create-table/clauses.ts";
import type { DdlSyntax, Reader } from "./create-table/clauses.ts";
import type { ColumnDefinition } from "./create-table/types.ts";
import { encodeError } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword } from "./lexical.ts";
import type { DuckdbNames } from "./lexical.ts";
import type { TypeName } from "./type-name.ts";
import { notSupportedYet } from "./unsupported.ts";

/*
 * `ALTER TABLE [schema.]name action`, one action per statement as DuckDB requires (ADR 0036
 * slice S7-2). Struct field actions, `IF [NOT] EXISTS`, `CASCADE`, `RESTRICT`, `TYPE … USING` and
 * every other action are not supported yet. Which columns an action may change belongs to the
 * model.
 */

/** An action on the columns or keys of a table. */
export type AlterAction =
  | { readonly _tag: "AddColumn"; readonly column: ColumnDefinition }
  | {
      readonly _tag: "DropColumn" | "DropDefault" | "DropNotNull" | "SetNotNull";
      readonly column: string;
    }
  | { readonly _tag: "RenameColumn"; readonly column: string; readonly target: string }
  | { readonly _tag: "SetDataType"; readonly column: string; readonly type: TypeName }
  | { readonly _tag: "SetDefault"; readonly column: string; readonly value: Expression }
  | { readonly _tag: "AddPrimaryKey" | "AddUnique"; readonly columns: readonly string[] };

/** `RENAME TO name`: the table stays in its schema. */
export interface RenameTo {
  readonly _tag: "RenameTo";
  readonly target: string;
}

export type AlterTableAction = AlterAction | RenameTo;

/** `ALTER TABLE [schema.]name action`. */
export interface AlterTable {
  readonly _tag: "AlterTable";
  readonly action: AlterTableAction;
  readonly name: string;
  readonly schema?: string;
}

/** The codecs ALTER TABLE is built from. */
export interface AlterTableRules {
  readonly columnDefinition: Codec<ColumnDefinition>;
  readonly expression: Codec<Expression>;
  readonly names: DuckdbNames;
  readonly syntax: DdlSyntax;
  readonly typeName: Codec<TypeName>;
}

/** Builds `ALTER TABLE`. */
export const alterTableRule = ({
  columnDefinition,
  expression,
  names,
  syntax,
  typeName,
}: AlterTableRules): Codec<AlterTable> => {
  const { comma, dot, nameList, rejectForms } = syntax;
  const words = {
    addColumn: phrase("ADD COLUMN"),
    addPrimaryKey: phrase("ADD PRIMARY KEY"),
    addUnique: phrase("ADD UNIQUE"),
    alterColumn: phrase("ALTER COLUMN"),
    alterTable: phrase("ALTER TABLE"),
    cascade: keyword("CASCADE"),
    dropColumn: phrase("DROP COLUMN"),
    dropDefault: phrase("DROP DEFAULT"),
    dropNotNull: phrase("DROP NOT NULL"),
    ifExists: phrase("IF EXISTS"),
    ifNotExists: phrase("IF NOT EXISTS"),
    renameColumn: phrase("RENAME COLUMN"),
    renameTo: phrase("RENAME TO"),
    restrict: keyword("RESTRICT"),
    setDataType: phrase("SET DATA TYPE"),
    setDefault: phrase("SET DEFAULT"),
    setNotNull: phrase("SET NOT NULL"),
    to: keyword("TO"),
    using: keyword("USING"),
  };
  const list = nameList(names);

  const unread = (
    state: Reader,
    form: Codec<void>,
    subject: string,
  ): Effect.Effect<void, ParseError> =>
    Effect.gen(function* () {
      if (yield* peek(state, form)) {
        return yield* Effect.fail(notSupportedYet(yield* syntax.tokenStart(state.cursor), subject));
      }
    });

  /** A column of the table: a dotted path names a struct field. */
  const column = (state: Reader): Effect.Effect<string, ParseError> =>
    Effect.gen(function* () {
      const name = yield* need(state, names.columnId);
      yield* unread(state, dot, "An ALTER TABLE action on a struct field");
      return name;
    });

  const alterColumn = (state: Reader): Effect.Effect<AlterAction, ParseError> =>
    Effect.gen(function* () {
      const name = yield* column(state);
      if ((yield* take(state, words.setDefault)) !== undefined) {
        const value = yield* need(state, expression);
        return { _tag: "SetDefault", column: name, value };
      }
      if ((yield* take(state, words.dropDefault)) !== undefined) {
        return { _tag: "DropDefault", column: name };
      }
      if ((yield* take(state, words.setNotNull)) !== undefined) {
        return { _tag: "SetNotNull", column: name };
      }
      if ((yield* take(state, words.dropNotNull)) !== undefined) {
        return { _tag: "DropNotNull", column: name };
      }
      if ((yield* take(state, words.setDataType)) !== undefined) {
        const type = yield* need(state, typeName);
        yield* unread(state, words.using, "SET DATA TYPE … USING");
        return { _tag: "SetDataType", column: name, type };
      }
      return yield* Effect.fail(
        notSupportedYet(yield* syntax.tokenStart(state.cursor), "This ALTER COLUMN action"),
      );
    });

  const action = (state: Reader): Effect.Effect<AlterTableAction, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.renameTo)) !== undefined) {
        const target = yield* need(state, names.columnId);
        yield* rejectForms(state, [[dot, ddlMessages.qualifiedName]]);
        return { _tag: "RenameTo", target };
      }
      if ((yield* take(state, words.renameColumn)) !== undefined) {
        const name = yield* column(state);
        yield* need(state, words.to);
        return { _tag: "RenameColumn", column: name, target: yield* need(state, names.columnId) };
      }
      if ((yield* take(state, words.addColumn)) !== undefined) {
        yield* unread(state, words.ifNotExists, "ADD COLUMN IF NOT EXISTS");
        const field = reader(state.cursor);
        if ((yield* take(field, names.columnId)) !== undefined) {
          yield* unread(field, dot, "An ALTER TABLE action on a struct field");
        }
        return { _tag: "AddColumn", column: yield* need(state, columnDefinition) };
      }
      if ((yield* take(state, words.addPrimaryKey)) !== undefined) {
        return { _tag: "AddPrimaryKey", columns: yield* need(state, list) };
      }
      if ((yield* take(state, words.addUnique)) !== undefined) {
        return { _tag: "AddUnique", columns: yield* need(state, list) };
      }
      if ((yield* take(state, words.dropColumn)) !== undefined) {
        yield* unread(state, words.ifExists, "DROP COLUMN IF EXISTS");
        const name = yield* column(state);
        yield* unread(state, words.cascade, "DROP COLUMN … CASCADE");
        yield* unread(state, words.restrict, "DROP COLUMN … RESTRICT");
        return { _tag: "DropColumn", column: name };
      }
      if ((yield* take(state, words.alterColumn)) !== undefined) {
        return yield* alterColumn(state);
      }
      return yield* Effect.fail(
        notSupportedYet(yield* syntax.tokenStart(state.cursor), "This ALTER TABLE action"),
      );
    });

  const encodeAction = (value: AlterTableAction) =>
    Effect.gen(function* () {
      const name = (text: string) => names.columnId.encode(text);
      switch (value._tag) {
        case "RenameTo":
          return `RENAME TO ${yield* name(value.target)}`;
        case "AddColumn":
          return `ADD COLUMN ${yield* columnDefinition.encode(value.column)}`;
        case "AddPrimaryKey":
          return `ADD PRIMARY KEY ${yield* list.encode(value.columns)}`;
        case "AddUnique":
          return `ADD UNIQUE ${yield* list.encode(value.columns)}`;
        case "DropColumn":
          return `DROP COLUMN ${yield* name(value.column)}`;
        case "RenameColumn":
          return `RENAME COLUMN ${yield* name(value.column)} TO ${yield* name(value.target)}`;
        case "DropDefault":
          return `ALTER COLUMN ${yield* name(value.column)} DROP DEFAULT`;
        case "SetNotNull":
          return `ALTER COLUMN ${yield* name(value.column)} SET NOT NULL`;
        case "DropNotNull":
          return `ALTER COLUMN ${yield* name(value.column)} DROP NOT NULL`;
        case "SetDataType":
          return `ALTER COLUMN ${yield* name(value.column)} SET DATA TYPE ${yield* typeName.encode(value.type)}`;
        case "SetDefault":
          return `ALTER COLUMN ${yield* name(value.column)} SET DEFAULT ${yield* expression.encode(value.value)}`;
        default:
          return yield* encodeError("Unknown ALTER TABLE action");
      }
    });

  return located(
    "AlterTable",
    make<AlterTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.alterTable)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER TABLE"));
          }
          yield* unread(state, words.ifExists, "ALTER TABLE IF EXISTS");
          const table = yield* syntax.decodeQualifiedName(names, state);
          const found = yield* action(state);
          yield* unread(state, comma, "Several actions in one ALTER TABLE statement");
          return finish(state, {
            _tag: "AlterTable" as const,
            action: found,
            name: table.name,
            ...(table.schema === undefined ? {} : { schema: table.schema }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value !== "object" || value === null || value._tag !== "AlterTable") {
            return yield* encodeError("Expected an ALTER TABLE statement");
          }
          if (typeof value.action !== "object" || value.action === null) {
            return yield* encodeError("ALTER TABLE needs an action");
          }
          const table = yield* syntax.encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          return `ALTER TABLE ${table} ${yield* encodeAction(value.action)}`;
        }),
    }),
  );
};
