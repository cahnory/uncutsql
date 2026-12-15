// `JSON_TABLE(…)` of FROM (ADR 0057 Decision 9.1, `gram.y`'s `json_table`): the document, the path,
// the `PASSING` values and the `COLUMNS` of every kind, each a typed node that encodes back
// canonically. The alias, `LATERAL` and the join around it are `from.ts`'s.
import { Effect } from "effect";

import { encodeError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError, Read } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  need,
  nonEmpty,
  openParen,
  peek,
  phrase,
  reader,
  take,
} from "../create-table/clauses.ts";
import type { Reader } from "../create-table/clauses.ts";
import { jsonClauses } from "../expression/json-clauses.ts";
import type { Expression } from "../expression/types.ts";
import { jsonWrappers } from "../expression/types.ts";
import { keyword, stringValue } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { TypeName } from "../type-name.ts";
import type { JsonTable, JsonTableColumn } from "./types.ts";

/** What the table is read with: the expression of its document, path and defaults. */
export interface JsonTableRules {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

/** A `JSON_TABLE` without the alias and `LATERAL` of its `FROM` item. */
export type JsonTableBody = Omit<JsonTable, "_tag" | "alias" | "columnAliases" | "lateral">;

const words = {
  as: keyword("AS"),
  columns: keyword("COLUMNS"),
  exists: keyword("EXISTS"),
  jsonTable: keyword("JSON_TABLE"),
  nested: keyword("NESTED"),
  ordinality: phrase("FOR ORDINALITY"),
  path: keyword("PATH"),
};

/** The value of a read, advancing the reader past it; `undefined` for no read. */
const adopt = <A>(state: Reader, found: Read<A> | undefined): A | undefined => {
  if (found === undefined) {
    return undefined;
  }
  state.cursor = found.next;
  state.nodes.push(...found.nodes);
  return found.value;
};

const present = <K extends string, A>(key: K, value: A | undefined) =>
  value === undefined ? {} : ({ [key]: value } as { readonly [P in K]: A });

/** Whether `JSON_TABLE (` starts at the reader. */
export const startsJsonTable = (state: Reader): Effect.Effect<boolean, ParseError> =>
  Effect.gen(function* () {
    const probe = reader(state.cursor);
    return (yield* take(probe, words.jsonTable)) !== undefined && (yield* peek(probe, openParen));
  });

export const jsonTableRule = (rules: JsonTableRules) => {
  const { expression, names, typeName } = rules;
  const clauses = jsonClauses({ expression, names });

  /** Whether `NESTED [PATH] 'path'` starts here; `nested` alone is a column name. */
  const startsNested = (state: Reader): Effect.Effect<boolean, ParseError> =>
    Effect.gen(function* () {
      const probe = reader(state.cursor);
      if ((yield* take(probe, words.nested)) === undefined) {
        return false;
      }
      return (yield* peek(probe, words.path)) || (yield* peek(probe, stringValue));
    });

  /** `PATH 'path'`, or `undefined` without `PATH`. */
  const takePath = (state: Reader): Effect.Effect<string | undefined, ParseError> =>
    Effect.gen(function* () {
      return (yield* take(state, words.path)) === undefined
        ? undefined
        : yield* need(state, stringValue);
    });

  const decodeColumns = (state: Reader): Effect.Effect<readonly JsonTableColumn[], ParseError> =>
    Effect.gen(function* () {
      yield* need(state, openParen);
      const columns: JsonTableColumn[] = [];
      do {
        columns.push(yield* decodeColumn(state));
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
      return columns;
    });

  const decodeColumn = (state: Reader): Effect.Effect<JsonTableColumn, ParseError> =>
    Effect.gen(function* () {
      if (yield* startsNested(state)) {
        yield* need(state, words.nested);
        yield* take(state, words.path);
        const path = yield* need(state, stringValue);
        const pathName =
          (yield* take(state, words.as)) === undefined
            ? undefined
            : yield* need(state, names.columnId);
        yield* need(state, words.columns);
        return {
          _tag: "JsonTableNestedPath",
          columns: yield* decodeColumns(state),
          path,
          ...present("pathName", pathName),
        };
      }
      const name = yield* need(state, names.columnId);
      if ((yield* take(state, words.ordinality)) !== undefined) {
        return { _tag: "JsonTableOrdinalityColumn", name };
      }
      const type = yield* need(state, typeName);
      if ((yield* take(state, words.exists)) !== undefined) {
        const path = yield* takePath(state);
        const found = yield* clauses.behaviors(state.cursor, false);
        state.cursor = found.next;
        state.nodes.push(...found.nodes);
        return {
          _tag: "JsonTableExistsColumn",
          name,
          ...present("onError", found.onError),
          ...present("path", path),
          type,
        };
      }
      const format = adopt(state, yield* clauses.formatClause(state.cursor));
      const path = yield* takePath(state);
      const wrapper = adopt(state, yield* clauses.wrapperClause(state.cursor));
      const quotes = adopt(state, yield* clauses.quotesClause(state.cursor));
      const found = yield* clauses.behaviors(state.cursor, true);
      state.cursor = found.next;
      state.nodes.push(...found.nodes);
      return {
        _tag: "JsonTableValueColumn",
        ...present("format", format),
        name,
        ...present("onEmpty", found.onEmpty),
        ...present("onError", found.onError),
        ...present("path", path),
        ...present("quotes", quotes),
        type,
        ...present("wrapper", wrapper),
      };
    });

  /** `JSON_TABLE ( … )`, from the word. */
  const decode = (state: Reader): Effect.Effect<JsonTableBody, ParseError> =>
    Effect.gen(function* () {
      yield* need(state, words.jsonTable);
      yield* need(state, openParen);
      const context = adopt(state, yield* clauses.jsonValue(state.cursor))!;
      yield* need(state, comma);
      const path = yield* need(state, expression);
      const pathName =
        (yield* take(state, words.as)) === undefined
          ? undefined
          : yield* need(state, names.columnId);
      const passing = adopt(state, yield* clauses.passingClause(state.cursor));
      yield* need(state, words.columns);
      const columns = yield* decodeColumns(state);
      const found = yield* clauses.behaviors(state.cursor, false);
      state.cursor = found.next;
      state.nodes.push(...found.nodes);
      yield* need(state, closeParen);
      return {
        columns,
        context,
        ...present("onError", found.onError),
        ...present("passing", passing),
        path,
        ...present("pathName", pathName),
      };
    });

  const encodePath = (path: string | undefined, lead: string) =>
    Effect.gen(function* () {
      if (path === undefined) {
        return "";
      }
      return typeof path === "string"
        ? `${lead}${yield* stringValue.encode(path)}`
        : yield* encodeError("A JSON_TABLE path is a string");
    });

  const encodeColumns = (columns: readonly JsonTableColumn[]): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const printed: string[] = [];
      for (const column of yield* nonEmpty(columns, "JSON_TABLE column")) {
        printed.push(yield* encodeColumn(column));
      }
      return `(${printed.join(", ")})`;
    });

  const joined = (parts: readonly string[]): string =>
    parts.filter((part) => part !== "").join(" ");

  const encodeColumn = (column: JsonTableColumn): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (column._tag) {
        case "JsonTableOrdinalityColumn": {
          return `${yield* names.columnId.encode(column.name)} FOR ORDINALITY`;
        }
        case "JsonTableNestedPath": {
          const name =
            column.pathName === undefined
              ? ""
              : `AS ${yield* names.columnId.encode(column.pathName)}`;
          return joined([
            `NESTED PATH ${yield* encodePath(column.path, "")}`,
            name,
            `COLUMNS ${yield* encodeColumns(column.columns)}`,
          ]);
        }
        case "JsonTableExistsColumn": {
          return joined([
            yield* names.columnId.encode(column.name),
            yield* typeName.encode(column.type),
            "EXISTS",
            yield* encodePath(column.path, "PATH "),
            yield* clauses.encodeBehavior(column.onError, "ERROR"),
          ]);
        }
        case "JsonTableValueColumn": {
          if (column.wrapper !== undefined && !jsonWrappers.includes(column.wrapper)) {
            return yield* encodeError(`Unknown JSON wrapper: ${String(column.wrapper)}`);
          }
          if (column.quotes !== undefined && column.quotes !== "KEEP" && column.quotes !== "OMIT") {
            return yield* encodeError(`Unknown JSON quotes: ${String(column.quotes)}`);
          }
          return joined([
            yield* names.columnId.encode(column.name),
            yield* typeName.encode(column.type),
            (yield* clauses.encodeFormat(column.format)).trim(),
            yield* encodePath(column.path, "PATH "),
            column.wrapper === undefined ? "" : `${column.wrapper} WRAPPER`,
            column.quotes === undefined ? "" : `${column.quotes} QUOTES`,
            yield* clauses.encodeBehavior(column.onEmpty, "EMPTY"),
            yield* clauses.encodeBehavior(column.onError, "ERROR"),
          ]);
        }
        default: {
          return yield* encodeError("Unknown JSON_TABLE column");
        }
      }
    });

  const encode = (value: JsonTableBody): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const name =
        value.pathName === undefined ? "" : `AS ${yield* names.columnId.encode(value.pathName)}`;
      return `JSON_TABLE(${joined([
        `${yield* clauses.encodeValue(value.context)}, ${yield* expression.encode(value.path)}`,
        name,
        yield* clauses.encodePassing(value.passing),
        `COLUMNS ${yield* encodeColumns(value.columns)}`,
        yield* clauses.encodeBehavior(value.onError, "ERROR"),
      ])})`;
    });

  return { decode, encode };
};
