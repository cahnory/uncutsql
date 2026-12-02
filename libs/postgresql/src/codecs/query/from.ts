import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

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
  rejectForms,
  take,
  unsupported,
} from "../create-table/clauses.ts";
import type { Reader } from "../create-table/clauses.ts";
import { encodeError, rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { FromItem, Join, JoinKind, TableReference } from "./types.ts";

/** The codecs FROM is built from. */
export interface FromRules {
  /** The expression of `ON`. */
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
}

const words = {
  as: keyword("AS"),
  join: keyword("JOIN"),
  on: keyword("ON"),
  outer: keyword("OUTER"),
  using: keyword("USING"),
};

/** The starts of a parenthesized query, which makes `( … )` in FROM a derived table. */
const queryStarts: readonly Codec<void>[] = [
  keyword("SELECT"),
  keyword("VALUES"),
  keyword("WITH"),
  keyword("TABLE"),
];

/** Forms at the start of a FROM item, outside the subset. */
const rejectedItemStarts: readonly (readonly [Codec<void>, string])[] = [
  [keyword("LATERAL"), "LATERAL"],
  [keyword("ONLY"), "ONLY"],
];

/** Forms after a table and its alias, outside the subset. */
const rejectedItemEnds: readonly (readonly [Codec<void>, string])[] = [
  [keyword("TABLESAMPLE"), "TABLESAMPLE"],
];

/** Forms between FROM items, outside the subset. */
const rejectedJoins: readonly (readonly [Codec<void>, string])[] = [
  [keyword("NATURAL"), "NATURAL JOIN"],
  [comma, "a comma-separated FROM list"],
];

/** What follows a join head: nothing, `JOIN`, or `[OUTER] JOIN`. */
type JoinRest = "join" | "none" | "outer join";

/** The join heads, in the order they are tried. */
const joinHeads: readonly (readonly [Codec<void>, JoinKind, JoinRest])[] = [
  [phrase("CROSS JOIN"), "CROSS", "none"],
  [keyword("JOIN"), "INNER", "none"],
  [keyword("INNER"), "INNER", "join"],
  [keyword("LEFT"), "LEFT", "outer join"],
  [keyword("RIGHT"), "RIGHT", "outer join"],
  [keyword("FULL"), "FULL", "outer join"],
];

const joinText: Readonly<Record<JoinKind, string>> = {
  CROSS: "CROSS JOIN",
  FULL: "FULL JOIN",
  INNER: "JOIN",
  LEFT: "LEFT JOIN",
  RIGHT: "RIGHT JOIN",
};

/**
 * Builds `[schema.]table [[AS] alias]`. An alias is a `ColId`, as PostgreSQL's `alias_clause`,
 * so join key words never read as aliases. Derived tables, table functions, column alias lists
 * and the Out forms of ADR 0003 Decision 4 are committed errors; anything else that is not a name,
 * a parenthesized join included, fails uncommitted.
 */
export const tableReferenceRule = (names: PostgresNames): Codec<TableReference> =>
  located(
    "TableReference",
    make<TableReference>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* rejectForms(state, rejectedItemStarts);
          const start = state.cursor;
          if ((yield* take(state, openParen)) !== undefined) {
            for (const codec of queryStarts) {
              if (yield* peek(state, codec)) {
                return yield* rejectAt(start, unsupported("a derived table"));
              }
            }
            return yield* Effect.fail(parseError(start, "a table name"));
          }
          if (!(yield* peek(state, names.columnId))) {
            return yield* Effect.fail(parseError(start, "a table name"));
          }
          const target = yield* decodeQualifiedName(names, state);
          if (yield* peek(state, openParen)) {
            return yield* rejectAt(state.cursor, unsupported("a table function"));
          }
          const alias =
            (yield* take(state, words.as)) !== undefined
              ? yield* need(state, names.columnId)
              : (yield* take(state, names.columnId))?.value;
          if (alias !== undefined && (yield* peek(state, openParen))) {
            return yield* rejectAt(state.cursor, unsupported("a column alias list"));
          }
          yield* rejectForms(state, rejectedItemEnds);
          return finish(state, {
            _tag: "TableReference" as const,
            ...(alias === undefined ? {} : { alias }),
            ...(target.schema === undefined ? {} : { schema: target.schema }),
            table: target.name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value !== "object" || value === null || value._tag !== "TableReference") {
            return yield* encodeError("Expected a table reference");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.table }
              : { name: value.table, schema: value.schema },
          );
          return value.alias === undefined
            ? target
            : `${target} AS ${yield* names.columnId.encode(value.alias)}`;
        }),
    }),
  );

/** `( column [, …] )` after USING. */
const decodeUsing = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<readonly string[], ParseError> =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const columns: string[] = [];
    do {
      columns.push(yield* need(state, names.columnId));
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return columns;
  });

/** The join kind at the reader, with its `[OUTER] JOIN`; `undefined` when no join starts. */
const decodeJoinKind = (state: Reader): Effect.Effect<JoinKind | undefined, ParseError> =>
  Effect.gen(function* () {
    for (const [codec, kind, rest] of joinHeads) {
      if ((yield* take(state, codec)) === undefined) {
        continue;
      }
      if (rest === "outer join") {
        yield* take(state, words.outer);
      }
      if (rest !== "none") {
        yield* need(state, words.join);
      }
      return kind;
    }
    return undefined;
  });

const encodeFromItem = (
  table: Codec<TableReference>,
  rules: FromRules,
  value: FromItem,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (typeof value !== "object" || value === null) {
      return yield* encodeError("A FROM item must be an object");
    }
    if (value._tag !== "Join") {
      return yield* table.encode(value);
    }
    const join: Join = value;
    if (!Object.hasOwn(joinText, join.kind)) {
      return yield* encodeError(`Unknown join kind ${String(join.kind)}`);
    }
    // Left associative: a join on the left needs no parentheses, a join on the right does.
    const left = yield* encodeFromItem(table, rules, join.left);
    const right =
      typeof join.right === "object" && join.right !== null && join.right._tag === "Join"
        ? `(${yield* encodeFromItem(table, rules, join.right)})`
        : yield* table.encode(join.right);
    const head = `${left} ${joinText[join.kind]} ${right}`;
    if (join.kind === "CROSS") {
      return join.on === undefined && join.using === undefined
        ? head
        : yield* encodeError("A CROSS JOIN has no ON or USING");
    }
    if ((join.on === undefined) === (join.using === undefined)) {
      return yield* encodeError(`A ${join.kind} join needs exactly one of ON and USING`);
    }
    if (join.on !== undefined) {
      return `${head} ON ${yield* rules.expression.encode(join.on)}`;
    }
    const columns: string[] = [];
    for (const column of yield* nonEmpty(join.using, "USING column")) {
      columns.push(yield* rules.names.columnId.encode(column));
    }
    return `${head} USING (${columns.join(", ")})`;
  });

/**
 * Builds the FROM item: a table or a parenthesized join, followed by joins, read left
 * associatively. `( join )` nests to any depth and keeps no node of its own; it must hold a join,
 * as PostgreSQL's `joined_table`, and an alias after it is a committed error. `ON` reads the full
 * expression. A comma-separated list and `NATURAL JOIN` are committed errors: ADR 0003 Decision 4
 * lists only joins.
 */
export const fromItemRule = (rules: FromRules, table: Codec<TableReference>): Codec<FromItem> => {
  /** A table or `( join )`; `undefined` when neither starts and `required` is false. */
  const decodePrimary = (
    state: Reader,
    required: boolean,
  ): Effect.Effect<FromItem | undefined, ParseError> =>
    Effect.gen(function* () {
      const found = yield* take(state, table);
      if (found !== undefined) {
        return found.value;
      }
      const start = state.cursor;
      if ((yield* take(state, openParen)) === undefined) {
        return required ? yield* rejectAt(start, "a table name") : undefined;
      }
      const inner = yield* decodeTree(state, true);
      if (inner?._tag !== "Join") {
        return yield* rejectAt(state.cursor, "JOIN");
      }
      yield* need(state, closeParen);
      if ((yield* peek(state, words.as)) || (yield* peek(state, rules.names.columnId))) {
        return yield* rejectAt(state.cursor, unsupported("an alias of a parenthesized join"));
      }
      return inner;
    });

  const decodeTree = (
    state: Reader,
    required: boolean,
  ): Effect.Effect<FromItem | undefined, ParseError> =>
    Effect.gen(function* () {
      const first = yield* decodePrimary(state, required);
      if (first === undefined) {
        return undefined;
      }
      let item: FromItem = first;
      while (true) {
        yield* rejectForms(state, rejectedJoins);
        const kind = yield* decodeJoinKind(state);
        if (kind === undefined) {
          return item;
        }
        const right = (yield* decodePrimary(state, true)) as FromItem;
        if (kind === "CROSS") {
          item = { _tag: "Join", kind, left: item, right };
        } else if ((yield* take(state, words.on)) !== undefined) {
          item = {
            _tag: "Join",
            kind,
            left: item,
            on: yield* need(state, rules.expression),
            right,
          };
        } else if ((yield* take(state, words.using)) !== undefined) {
          item = {
            _tag: "Join",
            kind,
            left: item,
            right,
            using: yield* decodeUsing(rules.names, state),
          };
        } else {
          return yield* rejectAt(state.cursor, "ON or USING");
        }
      }
    });

  return make<FromItem>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const item = yield* decodeTree(state, false);
        return item === undefined
          ? yield* Effect.fail(parseError(cursor, "a table name"))
          : finish(state, item);
      }),
    encode: (value) => encodeFromItem(table, rules, value),
  });
};
