import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError } from "@uncutsql/codec";

import { lowercaseAscii } from "../lexer/characters.ts";
import { finish, need, phrase, reader, take } from "./create-table/clauses.ts";
import type { DdlSyntax, QualifiedName, Reader } from "./create-table/clauses.ts";
import { encodeError } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword, numberValue, punctuation, stringValue } from "./lexical.ts";
import type { DuckdbNames } from "./lexical.ts";
import { notSupportedYet } from "./unsupported.ts";

/*
 * The statements of a rebuild through a temporary copy and of a drop guard (ADR 0036 slice
 * S7-3): `CREATE TEMPORARY TABLE … AS SELECT`, `INSERT INTO … SELECT` and `SELECT error(…)`.
 * The select lists hold column references and casts of them; every other form is not supported
 * yet. Names in `temp` are written quoted, as migration scripts and their driver expect.
 */

/** `CREATE TEMPORARY TABLE name AS SELECT item [, …] FROM [schema.]table`. */
export interface CreateTemporaryTable {
  readonly _tag: "CreateTemporaryTable";
  /** Column references and casts of column references. */
  readonly columns: readonly Expression[];
  readonly name: string;
  readonly source: QualifiedName;
}

/** `INSERT INTO [schema.]name (column, …) SELECT item [, …] FROM [schema.]table`. */
export interface Insert {
  readonly _tag: "Insert";
  readonly columns: readonly string[];
  readonly name: string;
  readonly schema?: string;
  readonly source: QualifiedName;
  /** Column references and casts of column references. */
  readonly values: readonly Expression[];
}

/** `SELECT error('message') FROM [schema.]name [WHERE column IS NOT NULL] LIMIT 1`. */
export interface Guard {
  readonly _tag: "Guard";
  readonly column?: string;
  readonly message: string;
  readonly name: string;
  readonly schema?: string;
}

/** The codecs these statements are built from. */
export interface DataRules {
  readonly expression: Codec<Expression>;
  readonly names: DuckdbNames;
  readonly syntax: DdlSyntax;
}

/** Whether a written schema name is DuckDB's `temp`. */
export const isTemporarySchema = (schema: string | undefined): boolean =>
  schema !== undefined && lowercaseAscii(schema) === "temp";

/** A name in `temp`, always quoted. */
export const quotedName = (names: DuckdbNames, value: string) =>
  Effect.map(names.columnId.encode(value), (text) => (text.startsWith('"') ? text : `"${text}"`));

/** `[schema.]name`, with the name quoted in `temp`. */
export const encodeRelation = (names: DuckdbNames, syntax: DdlSyntax, value: QualifiedName) =>
  isTemporarySchema(value.schema)
    ? Effect.gen(function* () {
        const schema = yield* names.columnId.encode(value.schema!);
        return `${schema}.${yield* quotedName(names, value.name)}`;
      })
    : syntax.encodeQualifiedName(names, value);

const isItem = (value: Expression): boolean =>
  value._tag === "ColumnReference" ||
  (value._tag === "CastExpression" && value.expression._tag === "ColumnReference");

/** Whether an item reads `column` or `table.column`: any other path may name a struct field. */
const readsColumn = (item: Expression, table: string): boolean => {
  const reference = item._tag === "CastExpression" ? item.expression : item;
  if (reference._tag !== "ColumnReference") {
    return false;
  }
  const { path } = reference;
  return (
    path.length === 1 || (path.length === 2 && lowercaseAscii(path[0]!) === lowercaseAscii(table))
  );
};

const itemMessage = "A select item other than a column or a CAST of a column";

const relation = (value: QualifiedName): QualifiedName =>
  value.schema === undefined ? { name: value.name } : { name: value.name, schema: value.schema };

/** The select list and `FROM` table shared by the copy statements. */
const selectRule = ({ expression, names, syntax }: DataRules) => {
  const words = { from: keyword("FROM") };
  const { comma, tokenStart } = syntax;
  const unsupported = (state: Reader, subject: string) =>
    Effect.flatMap(tokenStart(state.cursor), (next) => Effect.fail(notSupportedYet(next, subject)));
  const decode = (state: Reader) =>
    Effect.gen(function* () {
      const items: Expression[] = [];
      const starts: Cursor[] = [];
      do {
        const start = state.cursor;
        const item = yield* take(state, expression);
        if (item === undefined || !isItem(item.value)) {
          return yield* unsupported(reader(start), itemMessage);
        }
        starts.push(start);
        items.push(item.value);
      } while ((yield* take(state, comma)) !== undefined);
      if ((yield* take(state, words.from)) === undefined) {
        return yield* unsupported(state, "A column alias or a SELECT without FROM");
      }
      const source = yield* syntax.decodeQualifiedName(names, state);
      const field = items.findIndex((item) => !readsColumn(item, source.name));
      if (field >= 0) {
        return yield* unsupported(reader(starts[field]!), itemMessage);
      }
      const next = yield* tokenStart(state.cursor);
      if (next.offset < next.source.length && next.source[next.offset] !== ";") {
        return yield* unsupported(state, "A clause after the FROM table");
      }
      return { items, source: relation(source) };
    });
  const encode = (items: readonly Expression[], source: QualifiedName) =>
    Effect.gen(function* () {
      if (
        !Array.isArray(items) ||
        items.length === 0 ||
        !items.every((item: Expression) => isItem(item) && readsColumn(item, source.name))
      ) {
        return yield* encodeError("A select list holds columns and casts of columns");
      }
      const values = yield* Effect.forEach(items as readonly Expression[], (item) =>
        expression.encode(item),
      );
      return `SELECT ${values.join(", ")} FROM ${yield* encodeRelation(names, syntax, source)}`;
    });
  return { decode, encode };
};

/**
 * Builds `CREATE {TEMP | TEMPORARY} TABLE name AS SELECT …`, written with `TEMPORARY`. It fails
 * uncommitted before `AS`, so that `CREATE TABLE` judges every other temporary table.
 */
export const createTemporaryTableRule = (rules: DataRules): Codec<CreateTemporaryTable> => {
  const { names, syntax } = rules;
  const words = {
    as: keyword("AS"),
    create: keyword("CREATE"),
    select: keyword("SELECT"),
    table: keyword("TABLE"),
    temp: keyword("TEMP"),
    temporary: keyword("TEMPORARY"),
  };
  const select = selectRule(rules);
  return located(
    "CreateTemporaryTable",
    make<CreateTemporaryTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const miss = () => Effect.fail(parseError(cursor, "CREATE TEMPORARY TABLE … AS"));
          if (
            (yield* take(state, words.create)) === undefined ||
            ((yield* take(state, words.temporary)) === undefined &&
              (yield* take(state, words.temp)) === undefined) ||
            (yield* take(state, words.table)) === undefined
          ) {
            return yield* miss();
          }
          const name = yield* take(state, names.columnId);
          if (name === undefined || (yield* take(state, words.as)) === undefined) {
            return yield* miss();
          }
          if ((yield* take(state, words.select)) === undefined) {
            return yield* Effect.fail(
              notSupportedYet(yield* syntax.tokenStart(state.cursor), "This CREATE TABLE … AS"),
            );
          }
          const { items, source } = yield* select.decode(state);
          return finish(state, {
            _tag: "CreateTemporaryTable" as const,
            columns: items,
            name: name.value,
            source,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value?._tag !== "CreateTemporaryTable" || typeof value.source !== "object") {
            return yield* encodeError("Expected a CREATE TEMPORARY TABLE … AS statement");
          }
          const name = yield* quotedName(names, value.name);
          return `CREATE TEMPORARY TABLE ${name} AS ${yield* select.encode(value.columns, value.source)}`;
        }),
    }),
  );
};

/** Builds `INSERT INTO … (…) SELECT …`. */
export const insertRule = (rules: DataRules): Codec<Insert> => {
  const { names, syntax } = rules;
  const words = { insert: keyword("INSERT"), into: keyword("INTO"), select: keyword("SELECT") };
  const list = syntax.nameList(names);
  const select = selectRule(rules);
  return located(
    "Insert",
    make<Insert>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.insert)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "INSERT"));
          }
          const unsupported = () =>
            Effect.flatMap(syntax.tokenStart(cursor), (start) =>
              Effect.fail(notSupportedYet(start, "The INSERT statement")),
            );
          if ((yield* take(state, words.into)) === undefined) {
            return yield* unsupported();
          }
          const target = yield* syntax.decodeQualifiedName(names, state);
          const columns = yield* take(state, list);
          if (columns === undefined || (yield* take(state, words.select)) === undefined) {
            return yield* unsupported();
          }
          const { items, source } = yield* select.decode(state);
          return finish(state, {
            _tag: "Insert" as const,
            columns: columns.value,
            ...relation(target),
            source,
            values: items,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value?._tag !== "Insert" || typeof value.source !== "object") {
            return yield* encodeError("Expected an INSERT statement");
          }
          const target = yield* encodeRelation(names, syntax, relation(value));
          const columns = yield* list.encode(value.columns);
          return `INSERT INTO ${target} ${columns} ${yield* select.encode(value.values, value.source)}`;
        }),
    }),
  );
};

/** Builds the drop guard `SELECT error('…') FROM … [WHERE … IS NOT NULL] LIMIT 1`. */
export const guardRule = ({ expression, names, syntax }: DataRules): Codec<Guard> => {
  const words = {
    close: punctuation(")"),
    error: keyword("error"),
    from: keyword("FROM"),
    isNotNull: phrase("IS NOT NULL"),
    limit: keyword("LIMIT"),
    open: punctuation("("),
    select: keyword("SELECT"),
    where: keyword("WHERE"),
  };
  return located(
    "Guard",
    make<Guard>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.select)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "SELECT"));
          }
          const unsupported = (): Effect.Effect<never, ParseError> =>
            Effect.flatMap(syntax.tokenStart(cursor), (start) =>
              Effect.fail(notSupportedYet(start, "The SELECT statement")),
            );
          if (
            (yield* take(state, words.error)) === undefined ||
            (yield* take(state, words.open)) === undefined
          ) {
            return yield* unsupported();
          }
          const message = yield* take(state, stringValue);
          if (
            message === undefined ||
            (yield* take(state, words.close)) === undefined ||
            (yield* take(state, words.from)) === undefined
          ) {
            return yield* unsupported();
          }
          const target = yield* syntax.decodeQualifiedName(names, state);
          let column: string | undefined;
          if ((yield* take(state, words.where)) !== undefined) {
            const found = yield* take(state, names.columnId);
            if (found === undefined || (yield* take(state, words.isNotNull)) === undefined) {
              return yield* unsupported();
            }
            column = found.value;
          }
          if (
            (yield* take(state, words.limit)) === undefined ||
            (yield* need(state, numberValue)) !== "1"
          ) {
            return yield* unsupported();
          }
          return finish(state, {
            _tag: "Guard" as const,
            ...(column === undefined ? {} : { column }),
            message: message.value,
            ...relation(target),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value?._tag !== "Guard" || typeof value.message !== "string") {
            return yield* encodeError("Expected a drop guard");
          }
          const message = yield* expression.encode({ _tag: "StringLiteral", value: value.message });
          const target = yield* encodeRelation(names, syntax, relation(value));
          const where =
            value.column === undefined
              ? ""
              : ` WHERE ${yield* names.columnId.encode(value.column)} IS NOT NULL`;
          return `SELECT error(${message}) FROM ${target}${where} LIMIT 1`;
        }),
    }),
  );
};
