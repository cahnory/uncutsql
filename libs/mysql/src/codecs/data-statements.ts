import { Effect } from "effect";

import { attempt, encodeError, located, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  encodeTableName,
  finish,
  need,
  nonEmpty,
  peek,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { TableName } from "./create-table/clauses.ts";
import type { MysqlNames } from "./lexical.ts";
import type { MysqlSyntax } from "./syntax.ts";
import { notSupportedYet, refuseUnread } from "./unsupported.ts";

/**
 * `TRUNCATE [TABLE] name` — a data statement of the restricted internal MYF-05 slice. It is not
 * part of the public `Statement` union: the public grammar keeps rejecting TRUNCATE, and only the
 * internal replay of `data-replay.ts` reads this codec.
 */
export interface Truncate {
  readonly _tag: "Truncate";
  readonly table: TableName;
}

/**
 * `DELETE FROM name` — the unfiltered single-table delete of the same restricted internal slice,
 * with the same relation to the public grammar: the public grammar keeps rejecting DELETE, and
 * only the internal replay reads this codec.
 */
export interface Delete {
  readonly _tag: "Delete";
  readonly table: TableName;
}

/**
 * One VALUES cell of the restricted internal INSERT: the NULL keyword or a canonical integer kept
 * as its exact text (magnitude `0|[1-9][0-9]*` with at most one direct unary minus on a nonzero
 * magnitude), so the AST is JSON-restorable and the resolution proof can re-check it exactly.
 */
export type InsertValue =
  | { readonly _tag: "Null" }
  | { readonly _tag: "Integer"; readonly text: string };

/**
 * `INSERT INTO name [(column, …)] VALUES (value, …)` — the single-row, full-coverage literal
 * insert of the same restricted internal MYF-05 slice. The optional `columns` preserves the
 * presence or absence of the written column list and, when present, its written order; `values`
 * is the single row in written order. Only the internal replay reads this codec.
 */
export interface Insert {
  readonly _tag: "Insert";
  readonly columns?: readonly string[];
  readonly table: TableName;
  readonly values: readonly InsertValue[];
}

/** The internal data statements, disjoint from the public `Statement` union. */
export type DataStatement = Truncate | Delete | Insert;

/** The codecs the data statement rules are built from. */
export interface DataStatementRules {
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/**
 * Any unquoted word after a target, detected only for a refusal: a refused trailing form is never
 * written, so its encoder fails rather than inventing a spelling.
 */
const trailingWord = (syntax: MysqlSyntax, what: string): Codec<void> =>
  make<void>({
    decode: (cursor) =>
      Effect.map(syntax.word.decode(cursor), (found) => read(undefined, found.next, found.nodes)),
    encode: () => encodeError(`${what} is not supported yet`),
  });

/**
 * Builds `TRUNCATE [TABLE] [db.]name`, written canonically as `TRUNCATE TABLE [db.]name`. The verb
 * not matching fails uncommitted and reads nothing, so the internal wrapper of `data-replay.ts`
 * delegates to the public grammar from the original cursor; once the verb matches, a missing name,
 * a list of targets and any trailing form are committed refusals.
 */
export const truncateRule = ({ names, syntax }: DataStatementRules): Codec<Truncate> => {
  const verb = syntax.keyword("TRUNCATE");
  const object = syntax.keyword("TABLE");
  return located(
    "Truncate",
    make<Truncate>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const start = state.cursor;
          if ((yield* take(state, verb)) === undefined) {
            return yield* Effect.fail(parseError(start, "TRUNCATE"));
          }
          yield* take(state, object);
          const table = yield* syntax.decodeTableName(names, state);
          yield* refuseUnread(syntax, state, [
            [syntax.comma, "TRUNCATE with several tables"],
            [
              trailingWord(syntax, "TRUNCATE with a trailing form"),
              "TRUNCATE with a trailing form",
            ],
          ]);
          return finish(state, { _tag: "Truncate", table });
        }),
      encode: (value) =>
        Effect.map(encodeTableName(names, value.table), (name) => `TRUNCATE TABLE ${name}`),
    }),
  );
};

/**
 * Builds `DELETE FROM [db.]name`, written canonically as `DELETE FROM [db.]name` — the only delete
 * form of the slice: unfiltered, single-table, without alias. The verb not matching fails
 * uncommitted and reads nothing; once DELETE matches, a missing FROM or name, a modifier, an
 * alias or several tables, and every trailing form — WHERE, ORDER BY, LIMIT, USING, PARTITION
 * included — are committed refusals that never fall back to the public grammar, so a filtered
 * delete never parses as a prefix emitting a Total flow.
 */
export const deleteRule = ({ names, syntax }: DataStatementRules): Codec<Delete> => {
  const verb = syntax.keyword("DELETE");
  const from = syntax.keyword("FROM");
  return located(
    "Delete",
    make<Delete>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const start = state.cursor;
          if ((yield* take(state, verb)) === undefined) {
            return yield* Effect.fail(parseError(start, "DELETE"));
          }
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("IGNORE"), "DELETE IGNORE"],
            [syntax.keyword("LOW_PRIORITY"), "DELETE LOW_PRIORITY"],
            [syntax.keyword("QUICK"), "DELETE QUICK"],
          ]);
          if ((yield* take(state, from)) === undefined) {
            // No FROM where the single-table target must follow: an alias or multi-table list,
            // or nothing at all.
            const at = (yield* syntax.trivia.decode(state.cursor)).next;
            return yield* Effect.fail(
              notSupportedYet(at, "DELETE with an alias, several tables or no FROM"),
            );
          }
          const table = yield* syntax.decodeTableName(names, state);
          yield* refuseUnread(syntax, state, [
            [syntax.comma, "DELETE with several tables"],
            [trailingWord(syntax, "DELETE with a trailing form"), "DELETE with a trailing form"],
          ]);
          return finish(state, { _tag: "Delete", table });
        }),
      encode: (value) =>
        Effect.map(encodeTableName(names, value.table), (name) => `DELETE FROM ${name}`),
    }),
  );
};

/**
 * The canonical integer cell text — magnitude `0|[1-9][0-9]*` with at most one direct unary minus
 * on a nonzero magnitude — shared by the cell decode, the cell encode and the resolution proof of
 * `model/data-resolution.ts`, so the three cannot drift apart.
 */
export const canonicalIntegerText = (text: string): boolean =>
  /^-?(0|[1-9][0-9]*)$/.test(text) && text !== "-0";

/**
 * The restricted internal `INSERT INTO name [(column, …)] VALUES (value, …)` codec. INTO and
 * VALUES are required and one nonempty row is read; the optional INTO, the singular VALUE, a
 * second row, aliases, modifiers, PARTITION, SELECT/SET/TABLE/WITH sources, ON DUPLICATE KEY
 * UPDATE, RETURNING and every trailing form are committed refusals, so a matched INSERT never
 * falls back to the unchanged public grammar. Cells are the NULL keyword or a canonical integer;
 * any other expression is a committed refusal. The canonical print keeps the presence or absence
 * and the written order of the column list and of the values.
 */
export const insertRule = ({ names, syntax }: DataStatementRules): Codec<Insert> => {
  const verb = syntax.keyword("INSERT");
  /**
   * One VALUES cell: NULL, or a canonical integer read directly from the source so that `+1`,
   * `-0`, `01`, `1.5`, `1e3`, quoted strings, keywords and every other expression are refused
   * committedly rather than misparsed. The integer keeps its canonical text.
   */
  const cell: Codec<InsertValue> = make<InsertValue>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const start = (yield* syntax.trivia.decode(cursor)).next;
        const nil = yield* attempt(syntax.keyword("NULL"), start);
        if (nil !== undefined) {
          return read({ _tag: "Null" }, nil.next, nil.nodes);
        }
        let offset = start.offset;
        const negative = start.source[offset] === "-";
        if (negative) {
          offset += 1;
        }
        const digitsStart = offset;
        while (/^[0-9]$/.test(start.source[offset] ?? "")) {
          offset += 1;
        }
        const digits = start.source.slice(digitsStart, offset);
        const next = { ...start, offset };
        const text = negative ? `-${digits}` : digits;
        if (!canonicalIntegerText(text)) {
          return yield* Effect.fail(notSupportedYet(start, "INSERT with an unsupported value"));
        }
        // The cell must end at the row's comma or close parenthesis, after trivia.
        const after = (yield* syntax.trivia.decode(next)).next;
        const following = after.source[after.offset];
        if (after.offset < after.source.length && following !== "," && following !== ")") {
          return yield* Effect.fail(notSupportedYet(after, "INSERT with an unsupported value"));
        }
        return read({ _tag: "Integer", text }, next, []);
      }),
    encode: (value) => {
      if (value._tag === "Null") {
        return Effect.succeed("NULL");
      }
      // The encoder refuses what the decoder never reads, so a hand-built cell cannot print a
      // noncanonical integer.
      return canonicalIntegerText(value.text)
        ? Effect.succeed(value.text)
        : encodeError(`INSERT with an unsupported value ${JSON.stringify(value.text)}`);
    },
  });
  return located(
    "Insert",
    make<Insert>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const start = state.cursor;
          if ((yield* take(state, verb)) === undefined) {
            return yield* Effect.fail(parseError(start, "INSERT"));
          }
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("DELAYED"), "INSERT DELAYED"],
            [syntax.keyword("HIGH_PRIORITY"), "INSERT HIGH_PRIORITY"],
            [syntax.keyword("IGNORE"), "INSERT IGNORE"],
            [syntax.keyword("LOW_PRIORITY"), "INSERT LOW_PRIORITY"],
          ]);
          if ((yield* take(state, syntax.keyword("INTO"))) === undefined) {
            // INTO is required in this slice; the optional-INTO spelling is a committed refusal.
            const at = (yield* syntax.trivia.decode(state.cursor)).next;
            return yield* Effect.fail(notSupportedYet(at, "INSERT without INTO"));
          }
          const table = yield* syntax.decodeTableName(names, state);
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("AS"), "INSERT with an alias"],
            [syntax.keyword("PARTITION"), "INSERT with PARTITION"],
            [syntax.keyword("SELECT"), "INSERT with a SELECT source"],
            [syntax.keyword("SET"), "INSERT with SET"],
            [syntax.keyword("TABLE"), "INSERT with a TABLE source"],
            [syntax.keyword("WITH"), "INSERT with a WITH source"],
          ]);
          const listed = yield* take(state, syntax.nameList(names, "InsertColumns"));
          // The keyword boundary keeps VALUES from matching the singular VALUE refusal.
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("VALUE"), "INSERT with singular VALUE"],
          ]);
          if ((yield* take(state, syntax.keyword("VALUES"))) === undefined) {
            const at = (yield* syntax.trivia.decode(state.cursor)).next;
            return yield* Effect.fail(notSupportedYet(at, "INSERT without VALUES"));
          }
          // The MySQL 8.0.19 ROW() row constructor is a later slice, refused committedly.
          yield* refuseUnread(syntax, state, [[syntax.keyword("ROW"), "INSERT with ROW"]]);
          yield* need(state, syntax.openParen);
          if (yield* peek(state, syntax.closeParen)) {
            const at = (yield* syntax.trivia.decode(state.cursor)).next;
            return yield* Effect.fail(notSupportedYet(at, "INSERT with an empty VALUES row"));
          }
          const cells: InsertValue[] = [yield* need(state, cell)];
          while ((yield* take(state, syntax.comma)) !== undefined) {
            cells.push(yield* need(state, cell));
          }
          yield* need(state, syntax.closeParen);
          if (yield* peek(state, syntax.comma)) {
            // Several rows are a later slice; a matched INSERT never falls back on them.
            const at = (yield* syntax.trivia.decode(state.cursor)).next;
            return yield* Effect.fail(notSupportedYet(at, "INSERT with several rows"));
          }
          yield* refuseUnread(syntax, state, [
            [syntax.keyword("ON"), "INSERT with ON DUPLICATE KEY UPDATE"],
            [syntax.keyword("RETURNING"), "INSERT with RETURNING"],
            [trailingWord(syntax, "INSERT with a trailing form"), "INSERT with a trailing form"],
          ]);
          // A direct decode refuses every trailing form committedly too, not only the document
          // loop: after trivia, only the statement terminator or the end of input may follow.
          // The reader is left before that trivia, so the document loop still reads its own
          // separator and multi-statement documents keep decoding.
          const at = (yield* syntax.trivia.decode(state.cursor)).next;
          if (at.offset < at.source.length && at.source[at.offset] !== ";") {
            return yield* Effect.fail(notSupportedYet(at, "INSERT with a trailing form"));
          }
          return finish(state, {
            _tag: "Insert",
            table,
            values: cells,
            ...(listed === undefined ? {} : { columns: listed.value }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const table = yield* encodeTableName(names, value.table);
          const columns =
            value.columns === undefined
              ? ""
              : ` ${yield* syntax.nameList(names).encode(value.columns)}`;
          // The encoder refuses what the decoder never reads: an empty row cannot print.
          const row = yield* nonEmpty(value.values, "value");
          const cells = yield* Effect.forEach(row, (item) => cell.encode(item));
          return `INSERT INTO ${table}${columns} VALUES (${cells.join(", ")})`;
        }),
    }),
  );
};
