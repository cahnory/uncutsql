import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  encodeTableName,
  finish,
  need,
  nonEmpty,
  outOfScope,
  peek,
  reader,
  take,
  unsupported,
  wrapNodes,
} from "../create-table/clauses.ts";
import type { Reader, RejectedForm } from "../create-table/clauses.ts";
import type { Expression } from "../expression/types.ts";
import type { MysqlNames } from "../lexical.ts";
import type { MysqlSyntax } from "../syntax.ts";
import type { FromItem, Join, JoinKind, TableReference } from "./types.ts";

/** The codecs FROM is built from. */
export interface FromRules {
  /** The expression of `ON`. */
  readonly expression: Codec<Expression>;
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/** What follows a join head: nothing, `JOIN`, or `[OUTER] JOIN`. */
type JoinRest = "join" | "none" | "outer join";

/** The keywords and rejected forms of FROM, built once per syntax record. */
const fromTokens = ({ comma, keyword, openParen }: MysqlSyntax) => ({
  /** The join heads, in the order they are tried. */
  joinHeads: [
    [keyword("JOIN"), "INNER", "none"],
    [keyword("INNER"), "INNER", "join"],
    [keyword("CROSS"), "CROSS", "join"],
    [keyword("LEFT"), "LEFT", "outer join"],
    [keyword("RIGHT"), "RIGHT", "outer join"],
  ] satisfies readonly (readonly [Codec<void>, JoinKind, JoinRest])[] as readonly (readonly [
    Codec<void>,
    JoinKind,
    JoinRest,
  ])[],
  /** The starts of a parenthesized query, which makes `( … )` in FROM a derived table. */
  queryStarts: [
    keyword("SELECT"),
    keyword("VALUES"),
    keyword("WITH"),
    keyword("TABLE"),
    openParen,
  ] as readonly Codec<void>[],
  /** Forms after a table and its alias, outside the subset. */
  rejectedItemEnds: [
    outOfScope(keyword("USE"), "an index hint"),
    outOfScope(keyword("FORCE"), "an index hint"),
    outOfScope(keyword("IGNORE"), "an index hint"),
  ] as readonly RejectedForm[],
  /** Forms at the start of a FROM item, outside the subset. */
  rejectedItemStarts: [
    outOfScope(keyword("LATERAL"), "LATERAL"),
    outOfScope(keyword("DUAL"), "FROM DUAL"),
    outOfScope(keyword("JSON_TABLE"), "JSON_TABLE"),
  ] as readonly RejectedForm[],
  /** Forms between FROM items, outside the subset. */
  rejectedJoins: [
    outOfScope(keyword("NATURAL"), "NATURAL JOIN"),
    outOfScope(keyword("STRAIGHT_JOIN"), "STRAIGHT_JOIN"),
    outOfScope(comma, "a comma-separated FROM list"),
  ] as readonly RejectedForm[],
  /** Forms after a table name, outside the subset. */
  rejectedPartitions: [
    outOfScope(keyword("PARTITION"), "PARTITION selection"),
  ] as readonly RejectedForm[],
  words: {
    as: keyword("AS"),
    join: keyword("JOIN"),
    on: keyword("ON"),
    outer: keyword("OUTER"),
    using: keyword("USING"),
  },
});

type FromTokens = ReturnType<typeof fromTokens>;

const joinText: Readonly<Record<JoinKind, string>> = {
  CROSS: "CROSS JOIN",
  INNER: "JOIN",
  LEFT: "LEFT JOIN",
  RIGHT: "RIGHT JOIN",
};

/** Whether a join of `kind` may omit `ON` and `USING`. */
const conditionless = (kind: JoinKind): boolean => kind === "INNER" || kind === "CROSS";

/** The error text of a join after a join without `ON` or `USING`. */
const nestedJoin = unsupported("a join after a JOIN without ON or USING");

/**
 * Builds `[db.]table [[AS] alias]`. Derived tables, parenthesized joins, `LATERAL`, `DUAL`,
 * `JSON_TABLE`, partition selection and index hints are committed errors; anything else that is
 * not a name fails uncommitted.
 */
export const tableReferenceRule = (
  names: MysqlNames,
  syntax: MysqlSyntax,
): Codec<TableReference> => {
  const { dot, openParen, rejectAt, rejectForms, tokenStart } = syntax;
  const { queryStarts, rejectedItemEnds, rejectedItemStarts, rejectedPartitions, words } =
    fromTokens(syntax);
  return located(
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
            return yield* rejectAt(start, unsupported("a parenthesized join"));
          }
          const from = state.nodes.length;
          // The name's first token, captured before the identifier read rather than taken from a
          // node the read pushed: a custom name codec may emit no source node of its own.
          const nameStart = (yield* tokenStart(state.cursor)).offset;
          const first = yield* take(state, names.identifier);
          if (first === undefined) {
            return yield* Effect.fail(parseError(start, "a table name"));
          }
          let database: string | undefined;
          let table = first.value;
          if ((yield* take(state, dot)) !== undefined) {
            database = table;
            table = yield* need(state, names.memberIdentifier);
            if (yield* peek(state, dot)) {
              return yield* rejectAt(state.cursor, "a one- or two-part table name");
            }
          }
          // The `[db.]table` name alone, as one `QualifiedName` node: the alias, read next, stays
          // outside it. Source maps only; the value is unchanged.
          wrapNodes(state, from, "QualifiedName", nameStart);
          yield* rejectForms(state, rejectedPartitions);
          const alias =
            (yield* take(state, words.as)) !== undefined
              ? yield* need(state, names.identifier)
              : (yield* take(state, names.identifier))?.value;
          yield* rejectForms(state, rejectedItemEnds);
          return finish(state, {
            _tag: "TableReference" as const,
            ...(alias === undefined ? {} : { alias }),
            ...(database === undefined ? {} : { database }),
            table,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value !== "object" || value === null || value._tag !== "TableReference") {
            return yield* encodeError("Expected a table reference");
          }
          const target = yield* encodeTableName(
            names,
            value.database === undefined
              ? { name: value.table }
              : { database: value.database, name: value.table },
          );
          return value.alias === undefined
            ? target
            : `${target} AS ${yield* names.identifier.encode(value.alias)}`;
        }),
    }),
  );
};

/** `( column [, …] )` after USING. */
const decodeUsing = (
  { closeParen, comma, openParen }: MysqlSyntax,
  names: MysqlNames,
  state: Reader,
): Effect.Effect<readonly string[], ParseError> =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const columns: string[] = [];
    do {
      columns.push(yield* need(state, names.identifier));
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return columns;
  });

/** The join kind at the reader, with its `[OUTER] JOIN`; `undefined` when no join starts. */
const decodeJoinKind = (
  { joinHeads, words }: FromTokens,
  state: Reader,
): Effect.Effect<JoinKind | undefined, ParseError> =>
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
  last: boolean,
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
    const left = yield* encodeFromItem(table, rules, join.left, false);
    const right = yield* table.encode(join.right);
    const head = `${left} ${joinText[join.kind]} ${right}`;
    if (join.on !== undefined && join.using !== undefined) {
      return yield* encodeError(`A ${join.kind} join has at most one of ON and USING`);
    }
    if (join.on === undefined && join.using === undefined) {
      if (!conditionless(join.kind)) {
        return yield* encodeError(`A ${join.kind} join needs ON or USING`);
      }
      return last
        ? head
        : yield* encodeError(
            "A join without ON or USING must be the last join: the server nests a later join into it",
          );
    }
    if (join.on !== undefined) {
      return `${head} ON ${yield* rules.expression.encode(join.on)}`;
    }
    const columns: string[] = [];
    for (const column of yield* nonEmpty(join.using, "USING column")) {
      columns.push(yield* rules.names.identifier.encode(column));
    }
    return `${head} USING (${columns.join(", ")})`;
  });

/**
 * Builds the FROM item: a table followed by joins, read left associatively. `ON` reads the full
 * expression. A comma-separated list, `NATURAL JOIN`, `STRAIGHT_JOIN` and a join after an
 * `INNER` or `CROSS` join without `ON` or `USING` (which MySQL nests to the right) are committed
 * errors.
 */
export const fromItemRule = (rules: FromRules, table: Codec<TableReference>): Codec<FromItem> => {
  const { syntax } = rules;
  const { rejectAt, rejectForms } = syntax;
  const tokens = fromTokens(syntax);
  const { rejectedJoins, words } = tokens;
  return make<FromItem>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const first = yield* take(state, table);
        if (first === undefined) {
          return yield* Effect.fail(parseError(cursor, "a table name"));
        }
        let item: FromItem = first.value;
        let open = false;
        while (true) {
          yield* rejectForms(state, rejectedJoins);
          const start = state.cursor;
          const kind = yield* decodeJoinKind(tokens, state);
          if (kind === undefined) {
            break;
          }
          if (open) {
            return yield* rejectAt(start, nestedJoin);
          }
          const right = yield* need(state, table);
          if ((yield* take(state, words.on)) !== undefined) {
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
              using: yield* decodeUsing(syntax, rules.names, state),
            };
          } else if (conditionless(kind)) {
            item = { _tag: "Join", kind, left: item, right };
            open = true;
          } else {
            return yield* rejectAt(state.cursor, "ON or USING");
          }
        }
        return finish(state, item);
      }),
    encode: (value) => encodeFromItem(table, rules, value, true),
  });
};
