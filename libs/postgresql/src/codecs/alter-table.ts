import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError } from "@uncutsql/codec";

import { scanWord } from "../lexer/identifier.ts";
import { trivia } from "../lexer/trivia.ts";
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
import type { ColumnDefinition, TableConstraint } from "./create-table/types.ts";
import { encodeError, rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword, operator } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** The one action of an `ALTER TABLE` statement. */
export interface AlterTableAddConstraint {
  readonly _tag: "AddConstraint";
  readonly constraint: TableConstraint;
}

/** `ALTER [COLUMN] column SET DEFAULT expression`; `columnKeyword` is present when `COLUMN` was written. */
export interface AlterTableSetDefault {
  readonly _tag: "SetDefault";
  readonly column: string;
  readonly columnKeyword?: true;
  readonly expression: Expression;
}

/** `ADD [COLUMN] column_definition`. */
export interface AlterTableAddColumn {
  readonly _tag: "AddColumn";
  readonly column: ColumnDefinition;
  readonly columnKeyword?: true;
}

/** `DROP [COLUMN] column`. */
export interface AlterTableDropColumn {
  readonly _tag: "DropColumn";
  readonly column: string;
  readonly columnKeyword?: true;
}

/** `RENAME [COLUMN] column TO target`. */
export interface AlterTableRenameColumn {
  readonly _tag: "RenameColumn";
  readonly column: string;
  readonly columnKeyword?: true;
  readonly target: string;
}

/** `DROP CONSTRAINT name`. */
export interface AlterTableDropConstraint {
  readonly _tag: "DropConstraint";
  readonly name: string;
}

/** `RENAME CONSTRAINT name TO target`. */
export interface AlterTableRenameConstraint {
  readonly _tag: "RenameConstraint";
  readonly name: string;
  readonly target: string;
}

/** `RENAME TO target`. */
export interface AlterTableRenameTable {
  readonly _tag: "RenameTable";
  readonly target: string;
}

/** The `ALTER TABLE` actions the dialect accepts. */
export type AlterTableStatementAction =
  | AlterTableAddColumn
  | AlterTableAddConstraint
  | AlterTableDropColumn
  | AlterTableDropConstraint
  | AlterTableRenameColumn
  | AlterTableRenameConstraint
  | AlterTableRenameTable
  | AlterTableSetDefault;

/**
 * `ALTER TABLE [ONLY] [schema.]table action` (ADR 0019 Decision 3, ADR 0036). `only` is present
 * exactly when `ONLY` was written, so formatting keeps it. Exactly one action.
 */
export interface AlterTable {
  readonly _tag: "AlterTable";
  readonly action: AlterTableStatementAction;
  readonly only?: true;
  readonly schema?: string;
  readonly table: string;
}

/** The codecs ALTER TABLE is built from. */
export interface AlterTableRules {
  /** A column definition, as in `CREATE TABLE`. */
  readonly columnDefinition: Codec<ColumnDefinition>;
  readonly names: PostgresNames;
  /** The full expression (`a_expr`) of `SET DEFAULT`, without subqueries. */
  readonly setDefaultExpression: Codec<Expression>;
  /** A table constraint with its optional `CONSTRAINT name`. */
  readonly tableConstraint: Codec<TableConstraint>;
}

const words = {
  add: keyword("ADD"),
  alter: keyword("ALTER"),
  cascade: keyword("CASCADE"),
  column: keyword("COLUMN"),
  constraint: keyword("CONSTRAINT"),
  default: keyword("DEFAULT"),
  drop: keyword("DROP"),
  ifExists: phrase("IF EXISTS"),
  ifNotExists: phrase("IF NOT EXISTS"),
  only: keyword("ONLY"),
  primaryKey: phrase("PRIMARY KEY"),
  rename: keyword("RENAME"),
  restrict: keyword("RESTRICT"),
  set: keyword("SET"),
  star: operator("*"),
  table: keyword("TABLE"),
  to: keyword("TO"),
  unique: keyword("UNIQUE"),
  usingIndex: phrase("USING INDEX"),
};

const notYet = (what: string): string => `supported syntax (${what} is not supported yet)`;

/** Words that start a table constraint after `ADD`; the corpus classifier reads the same list. */
const constraintStarts = ["CHECK", "CONSTRAINT", "EXCLUDE", "FOREIGN", "PRIMARY", "UNIQUE"];

/** Up to `count` tokens from `cursor`: a bare word upper-cased, anything else one character. */
export const tokensAt = (
  cursor: Cursor,
  count: number,
): Effect.Effect<readonly string[], ParseError> =>
  Effect.gen(function* () {
    const found: string[] = [];
    let at = cursor;
    while (found.length < count) {
      at = (yield* trivia.decode(at)).next;
      if (at.offset >= at.source.length) {
        break;
      }
      const end = scanWord(at.source, at.offset);
      const next = end ?? at.offset + 1;
      found.push(at.source.slice(at.offset, next).toUpperCase());
      at = { ...at, offset: next };
    }
    return found;
  });

export const isKeyword = (token: string): boolean => /^[A-Z_][A-Z0-9_$]*$/.test(token);

/** The `ALTER COLUMN` action as the corpus classifier names it, without operands. */
const alterColumnAction = (rest: readonly string[]): string => {
  const [first, second] = rest;
  if (first === "TYPE") {
    return "TYPE";
  }
  if (first === "SET" && second === "DATA") {
    return "SET DATA TYPE";
  }
  if ((first === "SET" || first === "DROP") && second === "NOT") {
    return `${first} NOT NULL`;
  }
  return rest.slice(0, 2).filter(isKeyword).join(" ");
};

/**
 * Rejects the action at the reader, which is not `ADD CONSTRAINT`-like, naming it as the corpus
 * classifier does (`ALTER TABLE … ADD COLUMN`), so report keys stay stable.
 */
const rejectAction = (names: PostgresNames, state: Reader): Effect.Effect<never, ParseError> =>
  Effect.gen(function* () {
    const [action, second] = yield* tokensAt(state.cursor, 2);
    if (action === "OWNER" && second === "TO") {
      return yield* rejectAt(state.cursor, unsupported("ALTER TABLE … OWNER TO"));
    }
    if (action === "ENABLE" || action === "DISABLE") {
      const [, next, third] = yield* tokensAt(state.cursor, 3);
      const firing = next === "REPLICA" || next === "ALWAYS" ? `${next} ` : "";
      if ((firing === "" ? next : third) === "TRIGGER") {
        return yield* rejectAt(
          state.cursor,
          `supported syntax (ALTER TABLE … ${action} ${firing}TRIGGER is not supported yet)`,
        );
      }
    }
    if (action === "ADD") {
      const probe = reader(state.cursor);
      yield* take(probe, words.add);
      const next = (yield* tokensAt(probe.cursor, 1))[0];
      const form = next !== undefined && constraintStarts.includes(next) ? next : "COLUMN";
      return yield* rejectAt(state.cursor, unsupported(`ALTER TABLE … ADD ${form}`));
    }
    if (action === "ALTER") {
      const probe = reader(state.cursor);
      yield* take(probe, words.alter);
      if ((yield* tokensAt(probe.cursor, 1))[0] === "COLUMN") {
        yield* take(probe, keyword("COLUMN"));
      }
      // Without a readable column name, the action is named from the words that follow.
      yield* take(probe, names.columnId);
      const rest = yield* tokensAt(probe.cursor, 2);
      const form = `ALTER TABLE … ALTER COLUMN … ${alterColumnAction(rest)}`.trimEnd();
      return yield* rejectAt(state.cursor, unsupported(form));
    }
    const form = `ALTER TABLE … ${[action, second].filter((token) => token !== undefined && isKeyword(token)).join(" ")}`;
    return yield* rejectAt(state.cursor, unsupported(form.trimEnd()));
  });

const actionTags: ReadonlySet<string> = new Set<AlterTableStatementAction["_tag"]>([
  "AddColumn",
  "AddConstraint",
  "DropColumn",
  "DropConstraint",
  "RenameColumn",
  "RenameConstraint",
  "RenameTable",
  "SetDefault",
]);

/**
 * Builds `ALTER TABLE [ONLY] [schema.]table action`, with one action: `ADD [CONSTRAINT name]
 * table_constraint`, `ADD [COLUMN]`, `DROP [COLUMN]`, `RENAME [COLUMN] … TO`, `DROP CONSTRAINT`,
 * `RENAME CONSTRAINT … TO`, `RENAME TO` and `ALTER [COLUMN] … SET DEFAULT`. Every other form is a
 * committed error that names it.
 */
export const alterTableRule = ({
  columnDefinition,
  names,
  setDefaultExpression,
  tableConstraint,
}: AlterTableRules): Codec<AlterTable> =>
  located(
    "AlterTable",
    make<AlterTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.table)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER TABLE"));
          }
          // IF EXISTS and `*` are named only for an action that is otherwise accepted: any other
          // action is named by itself, as the corpus classifier does.
          const ifExists = state.cursor;
          const hasIfExists = (yield* take(state, words.ifExists)) !== undefined;
          const only = (yield* take(state, words.only)) !== undefined;
          const target = yield* decodeQualifiedName(names, state);
          const star = state.cursor;
          const hasStar = (yield* take(state, words.star)) !== undefined;
          const [action, next] = yield* tokensAt(state.cursor, 2);
          let setDefault: { column: string; columnKeyword: boolean } | undefined;
          if (action === "ALTER") {
            const probe = reader(state.cursor);
            yield* take(probe, words.alter);
            const columnKeyword = (yield* take(probe, words.column)) !== undefined;
            const column = (yield* take(probe, names.columnId))?.value;
            const rest = column === undefined ? [] : yield* tokensAt(probe.cursor, 2);
            if (column !== undefined && rest[0] === "SET" && rest[1] === "DEFAULT") {
              setDefault = { column, columnKeyword };
            }
          }
          if (
            setDefault === undefined &&
            action !== "DROP" &&
            action !== "RENAME" &&
            (action !== "ADD" || next === undefined || next === "EXCLUDE")
          ) {
            return yield* rejectAction(names, state);
          }
          if (hasIfExists) {
            return yield* rejectAt(ifExists, unsupported("ALTER TABLE IF EXISTS"));
          }
          if (hasStar) {
            return yield* rejectAt(star, unsupported("ALTER TABLE … *"));
          }
          /** The statement with `parsed`, which must be its only action. */
          const complete = (parsed: AlterTableStatementAction) =>
            Effect.gen(function* () {
              if (yield* peek(state, comma)) {
                return yield* rejectAt(state.cursor, unsupported("multiple ALTER TABLE actions"));
              }
              return finish(state, {
                _tag: "AlterTable" as const,
                action: parsed,
                ...(only ? { only: true as const } : {}),
                ...(target.schema === undefined ? {} : { schema: target.schema }),
                table: target.name,
              });
            });
          /** Rejects `RESTRICT` and `CASCADE` after a `DROP` action. */
          const behavior = (form: string) =>
            Effect.gen(function* () {
              for (const [word, name] of [
                [words.cascade, "CASCADE"],
                [words.restrict, "RESTRICT"],
              ] as const) {
                if (yield* peek(state, word)) {
                  return yield* rejectAt(state.cursor, notYet(`ALTER TABLE … ${form} … ${name}`));
                }
              }
            });
          const ifExistsOf = (form: string) =>
            Effect.gen(function* () {
              if (yield* peek(state, words.ifExists)) {
                return yield* rejectAt(state.cursor, notYet(`ALTER TABLE … ${form} IF EXISTS`));
              }
            });
          const columnKeyword = Effect.gen(function* () {
            return (yield* take(state, words.column)) === undefined
              ? {}
              : { columnKeyword: true as const };
          });
          if (setDefault !== undefined) {
            yield* take(state, words.alter);
            yield* take(state, words.column);
            yield* take(state, names.columnId);
            yield* take(state, words.set);
            yield* take(state, words.default);
            const expression = yield* need(state, setDefaultExpression);
            return yield* complete({
              _tag: "SetDefault",
              column: setDefault.column,
              ...(setDefault.columnKeyword ? { columnKeyword: true as const } : {}),
              expression,
            });
          }
          if (action === "DROP") {
            yield* take(state, words.drop);
            if (next === "CONSTRAINT") {
              yield* take(state, words.constraint);
              yield* ifExistsOf("DROP CONSTRAINT");
              const name = yield* need(state, names.columnId);
              yield* behavior("DROP CONSTRAINT");
              return yield* complete({ _tag: "DropConstraint", name });
            }
            const keywordWritten = yield* columnKeyword;
            yield* ifExistsOf("DROP COLUMN");
            const column = yield* need(state, names.columnId);
            yield* behavior("DROP COLUMN");
            return yield* complete({ _tag: "DropColumn", column, ...keywordWritten });
          }
          if (action === "RENAME") {
            yield* take(state, words.rename);
            if ((yield* take(state, words.to)) !== undefined) {
              const renamed = yield* need(state, names.columnId);
              return yield* complete({ _tag: "RenameTable", target: renamed });
            }
            if ((yield* take(state, words.constraint)) !== undefined) {
              const name = yield* need(state, names.columnId);
              yield* need(state, words.to);
              const renamed = yield* need(state, names.columnId);
              return yield* complete({ _tag: "RenameConstraint", name, target: renamed });
            }
            const keywordWritten = yield* columnKeyword;
            const column = yield* need(state, names.columnId);
            yield* need(state, words.to);
            const renamed = yield* need(state, names.columnId);
            return yield* complete({
              _tag: "RenameColumn",
              column,
              ...keywordWritten,
              target: renamed,
            });
          }
          yield* take(state, words.add);
          if (!constraintStarts.includes(next!)) {
            const keywordWritten = yield* columnKeyword;
            if (yield* peek(state, words.ifNotExists)) {
              return yield* rejectAt(
                state.cursor,
                notYet("ALTER TABLE … ADD COLUMN IF NOT EXISTS"),
              );
            }
            const column = yield* need(state, columnDefinition);
            return yield* complete({ _tag: "AddColumn", column, ...keywordWritten });
          }
          // `UNIQUE USING INDEX idx` and `PRIMARY KEY USING INDEX idx` adopt an existing index.
          const probe = reader(state.cursor);
          if ((yield* take(probe, words.constraint)) !== undefined) {
            yield* take(probe, names.columnId);
          }
          if (
            (yield* take(probe, words.unique)) !== undefined ||
            (yield* take(probe, words.primaryKey)) !== undefined
          ) {
            if (yield* peek(probe, words.usingIndex)) {
              return yield* rejectAt(probe.cursor, unsupported("USING INDEX"));
            }
          }
          const constraint = yield* need(state, tableConstraint);
          return yield* complete({ _tag: "AddConstraint", constraint });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const action = value.action;
          if (typeof action !== "object" || action === null || !actionTags.has(action._tag)) {
            return yield* encodeError("An ALTER TABLE needs a supported action");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.table }
              : { name: value.table, schema: value.schema },
          );
          const head = `ALTER TABLE ${value.only === true ? "ONLY " : ""}${target}`;
          const written = (keywordWritten: true | undefined) =>
            keywordWritten === true ? "COLUMN " : "";
          const name = (item: string) => names.columnId.encode(item);
          switch (action._tag) {
            case "SetDefault": {
              const column = yield* name(action.column);
              const text = yield* setDefaultExpression.encode(action.expression);
              return `${head} ALTER ${written(action.columnKeyword)}${column} SET DEFAULT ${text}`;
            }
            case "AddConstraint":
              return `${head} ADD ${yield* tableConstraint.encode(action.constraint)}`;
            case "AddColumn": {
              const column = yield* columnDefinition.encode(action.column);
              return `${head} ADD ${written(action.columnKeyword)}${column}`;
            }
            case "DropColumn":
              return `${head} DROP ${written(action.columnKeyword)}${yield* name(action.column)}`;
            case "DropConstraint":
              return `${head} DROP CONSTRAINT ${yield* name(action.name)}`;
            case "RenameColumn":
              return `${head} RENAME ${written(action.columnKeyword)}${yield* name(action.column)} TO ${yield* name(action.target)}`;
            case "RenameConstraint":
              return `${head} RENAME CONSTRAINT ${yield* name(action.name)} TO ${yield* name(action.target)}`;
            case "RenameTable":
              return `${head} RENAME TO ${yield* name(action.target)}`;
          }
        }),
    }),
  );
