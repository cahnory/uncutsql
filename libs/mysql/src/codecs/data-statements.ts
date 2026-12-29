import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import {
  encodeTableName,
  finish,
  need,
  nonEmpty,
  peek,
  reader,
  take,
  wrapNodes,
} from "./create-table/clauses.ts";
import type { Reader, TableName } from "./create-table/clauses.ts";
import type { Expression } from "./expression/types.ts";
import type { MysqlNames } from "./lexical.ts";
import type { MysqlSyntax } from "./syntax.ts";
import { notSupportedYet, refuseUnread } from "./unsupported.ts";

/** `[[database.]table.]column = value` of `UPDATE … SET`. `database` requires `table`. */
export interface Assignment {
  readonly column: string;
  readonly database?: string;
  readonly table?: string;
  readonly value: Expression;
}

/** `UPDATE [db.]name [AS alias] SET assignment, … [WHERE condition]`. */
export interface Update {
  readonly _tag: "Update";
  readonly alias?: string;
  readonly assignments: readonly Assignment[];
  readonly table: TableName;
  readonly where?: Expression;
}

/** `DELETE FROM [db.]name [WHERE condition]`. */
export interface Delete {
  readonly _tag: "Delete";
  readonly table: TableName;
  readonly where?: Expression;
}

/** `INSERT INTO [db.]name [(column, …)] VALUES (value, …), …`, in written order. */
export interface Insert {
  readonly _tag: "Insert";
  readonly columns?: readonly string[];
  readonly table: TableName;
  readonly values: readonly (readonly Expression[])[];
}

/** `TRUNCATE [TABLE] [db.]name`. */
export interface Truncate {
  readonly _tag: "Truncate";
  readonly table: TableName;
}

/** The data statements (ADR 0046 Decision 1). */
export type DataStatement = Delete | Insert | Truncate | Update;

/** The codecs of the data statements, each reading from its verb. */
export interface MysqlDataStatementCodecs {
  readonly delete: Codec<Delete>;
  readonly insert: Codec<Insert>;
  readonly truncate: Codec<Truncate>;
  readonly update: Codec<Update>;
}

/** The codecs the data statement rules are built from. */
export interface DataStatementRules {
  readonly expression: Codec<Expression>;
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/** Fails when `word` is not at the reader: the verb, uncommitted. */
const verb = (state: Reader, codec: Codec<void>, word: string): Effect.Effect<void, ParseError> => {
  const start = state.cursor;
  return Effect.flatMap(take(state, codec), (found) =>
    found === undefined ? Effect.fail(parseError(start, word)) : Effect.void,
  );
};

/** A committed refusal at the next token. */
const refuse = (syntax: MysqlSyntax, state: Reader, what: string) =>
  Effect.flatMap(syntax.trivia.decode(state.cursor), ({ next }) =>
    Effect.fail(notSupportedYet(next, what)),
  );

/**
 * Only the statement terminator or the end of input may follow, so a direct decode refuses every
 * trailing form too. The reader is left before the trivia, so the document loop still reads its
 * own separator.
 */
const endOfStatement = (syntax: MysqlSyntax, state: Reader, what: string) =>
  Effect.flatMap(syntax.trivia.decode(state.cursor), ({ next }) =>
    next.offset < next.source.length && next.source[next.offset] !== ";"
      ? Effect.fail(notSupportedYet(next, `${what} with a trailing form`))
      : Effect.void,
  );

/** One expression used as a value; `DEFAULT` is refused. */
const value = ({ expression, syntax }: DataStatementRules, state: Reader, what: string) =>
  Effect.gen(function* () {
    yield* refuseUnread(syntax, state, [
      [syntax.keyword("DEFAULT"), `${what} with DEFAULT as a value`],
    ]);
    return yield* need(state, expression);
  });

/** `[WHERE condition]`, under a `Condition` node. */
const condition = ({ expression, syntax }: DataStatementRules, state: Reader) =>
  Effect.gen(function* () {
    if ((yield* take(state, syntax.keyword("WHERE"))) === undefined) {
      return undefined;
    }
    const from = state.nodes.length;
    const start = (yield* syntax.trivia.decode(state.cursor)).next.offset;
    const where = yield* need(state, expression);
    wrapNodes(state, from, "Condition", start);
    return where;
  });

const encodeCondition = (expression: Codec<Expression>, where: Expression | undefined) =>
  where === undefined
    ? Effect.succeed("")
    : Effect.map(expression.encode(where), (text) => ` WHERE ${text}`);

/** The words that start a join after the first table. */
const joinWords = ["CROSS", "INNER", "JOIN", "LEFT", "NATURAL", "RIGHT", "STRAIGHT_JOIN"] as const;

/** `UPDATE [db.]name [AS alias] SET assignment, … [WHERE condition]`, single-table. */
export const updateRule = (rules: DataStatementRules): Codec<Update> => {
  const { expression, names, syntax } = rules;
  const keyword = syntax.keyword("UPDATE");
  /** The assignment target, `[[database.]table.]column`. */
  const target = (state: Reader) =>
    Effect.gen(function* () {
      const parts = [yield* need(state, names.identifier)];
      while (parts.length < 3 && (yield* take(state, syntax.dot)) !== undefined) {
        parts.push(yield* need(state, names.memberIdentifier));
      }
      const [column, table, database] = parts.reverse() as [string, string?, string?];
      return {
        column,
        ...(database === undefined ? {} : { database }),
        ...(table === undefined ? {} : { table }),
      };
    });
  const assignment = (state: Reader) =>
    Effect.gen(function* () {
      const from = state.nodes.length;
      const start = (yield* syntax.trivia.decode(state.cursor)).next.offset;
      const written = yield* target(state);
      yield* need(state, syntax.equals);
      const valueFrom = state.nodes.length;
      const valueStart = (yield* syntax.trivia.decode(state.cursor)).next.offset;
      const assigned = yield* value(rules, state, "UPDATE");
      wrapNodes(state, valueFrom, "AssignedValue", valueStart);
      wrapNodes(state, from, "Assignment", start);
      return { ...written, value: assigned };
    });
  return located(
    "Update",
    make<Update>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* verb(state, keyword, "UPDATE");
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("IGNORE"), "UPDATE IGNORE"],
            [syntax.keyword("LOW_PRIORITY"), "UPDATE LOW_PRIORITY"],
          ]);
          const table = yield* syntax.decodeTableName(names, state);
          let alias: string | undefined;
          if ((yield* take(state, syntax.keyword("AS"))) !== undefined) {
            const from = state.nodes.length;
            const start = (yield* syntax.trivia.decode(state.cursor)).next.offset;
            alias = yield* need(state, names.identifier);
            wrapNodes(state, from, "Alias", start);
          }
          yield* refuseUnread(syntax, state, [
            [syntax.comma, "UPDATE with several tables"],
            ...joinWords.map(
              (word) => [syntax.keyword(word), "UPDATE with several tables"] as const,
            ),
            [syntax.keyword("PARTITION"), "UPDATE with PARTITION"],
          ]);
          if ((yield* take(state, syntax.keyword("SET"))) === undefined) {
            if (yield* peek(state, names.identifier)) {
              return yield* refuse(syntax, state, "UPDATE with an alias without AS");
            }
            yield* need(state, syntax.keyword("SET"));
          }
          const assignments = [yield* assignment(state)];
          while ((yield* take(state, syntax.comma)) !== undefined) {
            assignments.push(yield* assignment(state));
          }
          const where = yield* condition(rules, state);
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("ORDER"), "UPDATE with ORDER BY"],
            [syntax.keyword("LIMIT"), "UPDATE with LIMIT"],
            [syntax.keyword("RETURNING"), "UPDATE with RETURNING"],
          ]);
          yield* endOfStatement(syntax, state, "UPDATE");
          return finish(state, {
            _tag: "Update",
            assignments,
            table,
            ...(alias === undefined ? {} : { alias }),
            ...(where === undefined ? {} : { where }),
          });
        }),
      encode: (update) =>
        Effect.gen(function* () {
          const table = yield* encodeTableName(names, update.table);
          const alias =
            update.alias === undefined ? "" : ` AS ${yield* names.identifier.encode(update.alias)}`;
          const list = yield* nonEmpty(update.assignments, "assignment");
          const assignments = yield* Effect.forEach(list, ({ value: assigned, ...column }) =>
            Effect.gen(function* () {
              const written = yield* expression.encode({ _tag: "ColumnReference", ...column });
              return `${written} = ${yield* expression.encode(assigned)}`;
            }),
          );
          const where = yield* encodeCondition(expression, update.where);
          return `UPDATE ${table}${alias} SET ${assignments.join(", ")}${where}`;
        }),
    }),
  );
};

/** `DELETE FROM [db.]name [WHERE condition]`, single-table and without alias. */
export const deleteRule = (rules: DataStatementRules): Codec<Delete> => {
  const { expression, names, syntax } = rules;
  const keyword = syntax.keyword("DELETE");
  return located(
    "Delete",
    make<Delete>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* verb(state, keyword, "DELETE");
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("IGNORE"), "DELETE IGNORE"],
            [syntax.keyword("LOW_PRIORITY"), "DELETE LOW_PRIORITY"],
            [syntax.keyword("QUICK"), "DELETE QUICK"],
          ]);
          if ((yield* take(state, syntax.keyword("FROM"))) === undefined) {
            // An alias or table list where the single-table target must follow.
            return yield* refuse(syntax, state, "DELETE with an alias, several tables or no FROM");
          }
          const table = yield* syntax.decodeTableName(names, state);
          yield* refuseUnread(syntax, state, [
            [syntax.comma, "DELETE with several tables"],
            [syntax.keyword("AS"), "DELETE with an alias"],
            [syntax.keyword("PARTITION"), "DELETE with PARTITION"],
            [syntax.keyword("USING"), "DELETE with USING"],
          ]);
          const where = yield* condition(rules, state);
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("ORDER"), "DELETE with ORDER BY"],
            [syntax.keyword("LIMIT"), "DELETE with LIMIT"],
            [syntax.keyword("RETURNING"), "DELETE with RETURNING"],
          ]);
          yield* endOfStatement(syntax, state, "DELETE");
          return finish(state, {
            _tag: "Delete",
            table,
            ...(where === undefined ? {} : { where }),
          });
        }),
      encode: (statement) =>
        Effect.gen(function* () {
          const table = yield* encodeTableName(names, statement.table);
          const where = yield* encodeCondition(expression, statement.where);
          return `DELETE FROM ${table}${where}`;
        }),
    }),
  );
};

/** `INSERT INTO [db.]name [(column, …)] VALUES (value, …), …`; INTO and VALUES are required. */
export const insertRule = (rules: DataStatementRules): Codec<Insert> => {
  const { expression, names, syntax } = rules;
  const keyword = syntax.keyword("INSERT");
  /** A query in parentheses where the column list would stand. */
  const parenthesizedSource = make<void>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        yield* verb(state, syntax.openParen, "(");
        for (const word of ["SELECT", "TABLE", "VALUES", "WITH"]) {
          const found = yield* take(state, syntax.keyword(word));
          if (found !== undefined) {
            return finish(state, undefined);
          }
        }
        return yield* Effect.fail(parseError(cursor, "query"));
      }),
    encode: () => Effect.succeed(""),
  });
  const row = (state: Reader) =>
    Effect.gen(function* () {
      // The MySQL 8.0.19 ROW() row constructor is not supported yet.
      yield* refuseUnread(syntax, state, [[syntax.keyword("ROW"), "INSERT with ROW"]]);
      const from = state.nodes.length;
      const start = (yield* syntax.trivia.decode(state.cursor)).next.offset;
      yield* need(state, syntax.openParen);
      if (yield* peek(state, syntax.closeParen)) {
        return yield* refuse(syntax, state, "INSERT with an empty VALUES row");
      }
      const cells = [yield* value(rules, state, "INSERT")];
      while ((yield* take(state, syntax.comma)) !== undefined) {
        cells.push(yield* value(rules, state, "INSERT"));
      }
      yield* need(state, syntax.closeParen);
      wrapNodes(state, from, "ValuesRow", start);
      return cells;
    });
  return located(
    "Insert",
    make<Insert>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* verb(state, keyword, "INSERT");
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("DELAYED"), "INSERT DELAYED"],
            [syntax.keyword("HIGH_PRIORITY"), "INSERT HIGH_PRIORITY"],
            [syntax.keyword("IGNORE"), "INSERT IGNORE"],
            [syntax.keyword("LOW_PRIORITY"), "INSERT LOW_PRIORITY"],
          ]);
          if ((yield* take(state, syntax.keyword("INTO"))) === undefined) {
            return yield* refuse(syntax, state, "INSERT without INTO");
          }
          const table = yield* syntax.decodeTableName(names, state);
          const sources = [
            [syntax.keyword("SELECT"), "INSERT with a SELECT source"],
            [syntax.keyword("SET"), "INSERT with SET"],
            [syntax.keyword("TABLE"), "INSERT with a TABLE source"],
            [syntax.keyword("WITH"), "INSERT with a WITH source"],
          ] as const;
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("AS"), "INSERT with an alias"],
            [syntax.keyword("PARTITION"), "INSERT with PARTITION"],
            [parenthesizedSource, "INSERT with a SELECT source"],
            ...sources,
          ]);
          const listed = yield* take(state, syntax.nameList(names, "InsertColumns"));
          yield* refuseUnread(syntax, state, [
            // The keyword boundary keeps VALUE from matching VALUES.
            [syntax.keyword("VALUE"), "INSERT with singular VALUE"],
            ...sources,
          ]);
          if ((yield* take(state, syntax.keyword("VALUES"))) === undefined) {
            return yield* refuse(syntax, state, "INSERT without VALUES");
          }
          const values = [yield* row(state)];
          while ((yield* take(state, syntax.comma)) !== undefined) {
            values.push(yield* row(state));
          }
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("AS"), "INSERT with a row alias"],
            [syntax.keyword("ON"), "INSERT with ON DUPLICATE KEY UPDATE"],
            [syntax.keyword("RETURNING"), "INSERT with RETURNING"],
          ]);
          yield* endOfStatement(syntax, state, "INSERT");
          return finish(state, {
            _tag: "Insert",
            table,
            values,
            ...(listed === undefined ? {} : { columns: listed.value }),
          });
        }),
      encode: (statement) =>
        Effect.gen(function* () {
          const table = yield* encodeTableName(names, statement.table);
          const columns =
            statement.columns === undefined
              ? ""
              : ` ${yield* syntax.nameList(names).encode(statement.columns)}`;
          const rows = yield* Effect.forEach(yield* nonEmpty(statement.values, "row"), (cells) =>
            Effect.gen(function* () {
              const written = yield* Effect.forEach(yield* nonEmpty(cells, "value"), (cell) =>
                expression.encode(cell),
              );
              return `(${written.join(", ")})`;
            }),
          );
          return `INSERT INTO ${table}${columns} VALUES ${rows.join(", ")}`;
        }),
    }),
  );
};

/** `TRUNCATE [TABLE] [db.]name`, written canonically as `TRUNCATE TABLE [db.]name`. */
export const truncateRule = ({ names, syntax }: DataStatementRules): Codec<Truncate> => {
  const keyword = syntax.keyword("TRUNCATE");
  return located(
    "Truncate",
    make<Truncate>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* verb(state, keyword, "TRUNCATE");
          yield* take(state, syntax.keyword("TABLE"));
          const table = yield* syntax.decodeTableName(names, state);
          yield* refuseUnread(syntax, state, [[syntax.comma, "TRUNCATE with several tables"]]);
          yield* endOfStatement(syntax, state, "TRUNCATE");
          return finish(state, { _tag: "Truncate", table });
        }),
      encode: (statement) =>
        Effect.map(encodeTableName(names, statement.table), (name) => `TRUNCATE TABLE ${name}`),
    }),
  );
};
