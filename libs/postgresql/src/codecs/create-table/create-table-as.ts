import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError } from "@uncutsql/codec";

import type { Expression } from "../expression/types.ts";
import { keyword, numberValue, operator, stringValue } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { Query } from "../query/types.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  dot,
  encodeQualifiedName,
  finish,
  need,
  nonEmpty,
  openParen,
  peek,
  phrase,
  reader,
  take,
} from "./clauses.ts";
import type { Reader } from "./clauses.ts";
import type { CreateTableAs, StorageParameter, StorageValue } from "./types.ts";

/** The codecs `CREATE TABLE … AS` is built from. */
export interface CreateTableAsRules {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly query: Codec<Query>;
}

const words = {
  as: keyword("AS"),
  create: keyword("CREATE"),
  equals: operator("="),
  execute: keyword("EXECUTE"),
  global: keyword("GLOBAL"),
  ifNotExists: phrase("IF NOT EXISTS"),
  local: keyword("LOCAL"),
  noData: phrase("WITH NO DATA"),
  onCommit: phrase("ON COMMIT"),
  onCommitDelete: phrase("DELETE ROWS"),
  onCommitDrop: keyword("DROP"),
  onCommitPreserve: phrase("PRESERVE ROWS"),
  table: keyword("TABLE"),
  tablespace: keyword("TABLESPACE"),
  temp: keyword("TEMP"),
  temporary: keyword("TEMPORARY"),
  unlogged: keyword("UNLOGGED"),
  using: keyword("USING"),
  withData: phrase("WITH DATA"),
  withOptions: keyword("WITH"),
  without: keyword("WITHOUT"),
  withoutOids: phrase("WITHOUT OIDS"),
};

/** A word PostgreSQL reads as a name or a value without quoting it. */
const bareWord = /^[a-z_][a-z0-9_$]*$/;

const storageValue = (names: PostgresNames): Codec<StorageValue> =>
  make<StorageValue>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const text = yield* take(state, stringValue);
        if (text !== undefined) {
          return finish(state, { _tag: "String" as const, value: text.value });
        }
        const number = yield* take(state, numberValue);
        if (number !== undefined) {
          return finish(state, { _tag: "Number" as const, value: number.value });
        }
        return finish(state, {
          _tag: "Word" as const,
          value: yield* need(state, names.columnLabel),
        });
      }),
    encode: (value) =>
      value._tag === "String"
        ? stringValue.encode(value.value)
        : value._tag === "Number"
          ? Effect.succeed(value.value)
          : bareWord.test(value.value)
            ? Effect.succeed(value.value)
            : names.columnLabel.encode(value.value),
  });

/** `WITH ( parameter [, …] )`'s list, from the parenthesis. */
const readParameters = (
  names: PostgresNames,
  value: Codec<StorageValue>,
  state: Reader,
): Effect.Effect<readonly StorageParameter[], ParseError> =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const parameters: StorageParameter[] = [];
    do {
      const first = yield* need(state, names.columnLabel);
      const second =
        (yield* take(state, dot)) === undefined ? undefined : yield* need(state, names.columnLabel);
      const assigned =
        (yield* take(state, words.equals)) === undefined ? undefined : yield* need(state, value);
      parameters.push({
        name: second ?? first,
        ...(second === undefined ? {} : { namespace: first }),
        ...(assigned === undefined ? {} : { value: assigned }),
      });
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return parameters;
  });

/**
 * `CREATE [[GLOBAL | LOCAL] {TEMPORARY | TEMP} | UNLOGGED] TABLE [IF NOT EXISTS] name [(column, …)]
 * [USING method] [WITH (parameter [= value], …) | WITHOUT OIDS] [ON COMMIT …] [TABLESPACE name]
 * AS query [WITH [NO] DATA]`, or `AS EXECUTE name [(argument, …)]`. A text that is no `CREATE TABLE
 * AS` fails uncommitted before its first option or `AS`, so that `CREATE TABLE (element, …)` reads
 * elsewhere.
 */
export const createTableAsRule = ({
  expression,
  names,
  query,
}: CreateTableAsRules): Codec<CreateTableAs> => {
  const value = storageValue(names);
  const notThis = (cursor: Cursor) => Effect.fail(parseError(cursor, "CREATE TABLE AS"));
  return located(
    "CreateTableAs",
    make<CreateTableAs>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* notThis(cursor);
          }
          const scoped =
            (yield* take(state, words.global)) !== undefined ||
            (yield* take(state, words.local)) !== undefined;
          const temp = (yield* take(state, words.temp)) !== undefined;
          const temporary = !temp && (yield* take(state, words.temporary)) !== undefined;
          const unlogged =
            !scoped && !temp && !temporary && (yield* take(state, words.unlogged)) !== undefined;
          if ((scoped && !temp && !temporary) || (yield* take(state, words.table)) === undefined) {
            return yield* notThis(cursor);
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const target = yield* decodeQualifiedName(names, state);
          let columns: string[] | undefined;
          if ((yield* take(state, openParen)) !== undefined) {
            columns = [];
            do {
              const column = yield* take(state, names.columnId);
              if (column === undefined) {
                return yield* notThis(cursor);
              }
              columns.push(column.value);
            } while ((yield* take(state, comma)) !== undefined);
            if ((yield* take(state, closeParen)) === undefined) {
              return yield* notThis(cursor);
            }
          }
          if (
            !(yield* peek(state, words.as)) &&
            !(yield* peek(state, words.using)) &&
            !(yield* peek(state, words.withOptions)) &&
            !(yield* peek(state, words.without)) &&
            !(yield* peek(state, words.onCommit)) &&
            !(yield* peek(state, words.tablespace))
          ) {
            return yield* notThis(cursor);
          }
          const using =
            (yield* take(state, words.using)) === undefined
              ? undefined
              : yield* need(state, names.columnId);
          let parameters: readonly StorageParameter[] | undefined;
          let withoutOids = false;
          if ((yield* take(state, words.withOptions)) !== undefined) {
            parameters = yield* readParameters(names, value, state);
          } else {
            withoutOids = (yield* take(state, words.withoutOids)) !== undefined;
          }
          let onCommit: CreateTableAs["onCommit"];
          if ((yield* take(state, words.onCommit)) !== undefined) {
            onCommit =
              (yield* take(state, words.onCommitDrop)) !== undefined
                ? "DROP"
                : (yield* take(state, words.onCommitDelete)) !== undefined
                  ? "DELETE ROWS"
                  : (yield* need(state, words.onCommitPreserve), "PRESERVE ROWS");
          }
          const tablespace =
            (yield* take(state, words.tablespace)) === undefined
              ? undefined
              : yield* need(state, names.columnId);
          yield* need(state, words.as);
          let source: CreateTableAs["query"];
          if ((yield* take(state, words.execute)) === undefined) {
            source = yield* need(state, query);
          } else {
            const name = yield* need(state, names.columnId);
            const args: Expression[] = [];
            if ((yield* take(state, openParen)) !== undefined) {
              do {
                args.push(yield* need(state, expression));
              } while ((yield* take(state, comma)) !== undefined);
              yield* need(state, closeParen);
            }
            source = {
              _tag: "ExecutePrepared",
              ...(args.length ? { arguments: args } : {}),
              name,
            };
          }
          const noData = (yield* take(state, words.noData)) !== undefined;
          if (!noData) {
            yield* take(state, words.withData);
          }
          return finish(state, {
            _tag: "CreateTableAs" as const,
            ...(columns === undefined ? {} : { columns }),
            ifNotExists,
            name: target.name,
            ...(noData ? { noData: true as const } : {}),
            ...(onCommit === undefined ? {} : { onCommit }),
            ...(parameters === undefined ? {} : { parameters }),
            ...(temp
              ? { persistence: "TEMP" as const }
              : temporary
                ? { persistence: "TEMPORARY" as const }
                : unlogged
                  ? { persistence: "UNLOGGED" as const }
                  : {}),
            query: source,
            ...(target.schema === undefined ? {} : { schema: target.schema }),
            ...(tablespace === undefined ? {} : { tablespace }),
            ...(using === undefined ? {} : { using }),
            ...(withoutOids ? { withoutOids: true as const } : {}),
          });
        }),
      encode: (statement) =>
        Effect.gen(function* () {
          const parts = [
            "CREATE",
            ...(statement.persistence === undefined ? [] : [statement.persistence]),
            "TABLE",
            ...(statement.ifNotExists ? ["IF NOT EXISTS"] : []),
            yield* encodeQualifiedName(
              names,
              statement.schema === undefined
                ? { name: statement.name }
                : { name: statement.name, schema: statement.schema },
            ),
          ];
          if (statement.columns !== undefined) {
            const written: string[] = [];
            for (const column of yield* nonEmpty(statement.columns, "column")) {
              written.push(yield* names.columnId.encode(column));
            }
            parts.push(`(${written.join(", ")})`);
          }
          if (statement.using !== undefined) {
            parts.push(`USING ${yield* names.columnId.encode(statement.using)}`);
          }
          if (statement.parameters !== undefined) {
            if (statement.withoutOids === true) {
              return yield* encodeError("WITH (…) and WITHOUT OIDS are alternatives");
            }
            const written: string[] = [];
            for (const parameter of yield* nonEmpty(statement.parameters, "storage parameter")) {
              const name = yield* names.columnLabel.encode(parameter.name);
              const qualified =
                parameter.namespace === undefined
                  ? name
                  : `${yield* names.columnLabel.encode(parameter.namespace)}.${name}`;
              written.push(
                parameter.value === undefined
                  ? qualified
                  : `${qualified} = ${yield* value.encode(parameter.value)}`,
              );
            }
            parts.push(`WITH (${written.join(", ")})`);
          } else if (statement.withoutOids === true) {
            parts.push("WITHOUT OIDS");
          }
          if (statement.onCommit !== undefined) {
            parts.push(`ON COMMIT ${statement.onCommit}`);
          }
          if (statement.tablespace !== undefined) {
            parts.push(`TABLESPACE ${yield* names.columnId.encode(statement.tablespace)}`);
          }
          const { query: source } = statement;
          if (source._tag === "ExecutePrepared") {
            const call = yield* names.columnId.encode(source.name);
            const args: string[] = [];
            for (const item of source.arguments === undefined
              ? []
              : yield* nonEmpty(source.arguments, "argument")) {
              args.push(yield* expression.encode(item));
            }
            parts.push(`AS EXECUTE ${call}${args.length ? `(${args.join(", ")})` : ""}`);
          } else {
            parts.push(`AS ${yield* query.encode(source)}`);
          }
          if (statement.noData === true) {
            parts.push("WITH NO DATA");
          }
          return parts.join(" ");
        }),
    }),
  );
};
