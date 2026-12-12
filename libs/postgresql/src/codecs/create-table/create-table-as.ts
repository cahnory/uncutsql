import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { Query } from "../query/types.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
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
import { storageClauseCodecs } from "./storage-clauses.ts";
import type { CreateTableAs } from "./types.ts";

/** The codecs `CREATE TABLE … AS` is built from. */
export interface CreateTableAsRules {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly query: Codec<Query>;
}

const words = {
  as: keyword("AS"),
  create: keyword("CREATE"),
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
  const storage = storageClauseCodecs(names);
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
          const { parameters, using, withoutOids } = yield* storage.read(state);
          let onCommit: CreateTableAs["onCommit"];
          if ((yield* take(state, words.onCommit)) !== undefined) {
            onCommit =
              (yield* take(state, words.onCommitDrop)) !== undefined
                ? "DROP"
                : (yield* take(state, words.onCommitDelete)) !== undefined
                  ? "DELETE ROWS"
                  : (yield* need(state, words.onCommitPreserve), "PRESERVE ROWS");
          }
          const tablespace = yield* storage.readTablespace(state);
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
            ...(withoutOids === true ? { withoutOids: true as const } : {}),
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
          parts.push(...(yield* storage.encode(statement)));
          if (statement.onCommit !== undefined) {
            parts.push(`ON COMMIT ${statement.onCommit}`);
          }
          if (statement.tablespace !== undefined) {
            parts.push(yield* storage.encodeTablespace(statement.tablespace));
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
