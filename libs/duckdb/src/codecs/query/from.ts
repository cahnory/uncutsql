import { Effect } from "effect";

import { located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  anyOf,
  finish,
  need,
  nonEmpty,
  peek,
  phrase,
  reader,
  take,
} from "../create-table/clauses.ts";
import type { DdlSyntax, Reader, RejectedForm } from "../create-table/clauses.ts";
import { attempt, encodeError } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword, stringValue } from "../lexical.ts";
import type { DuckdbNames } from "../lexical.ts";
import { queryMessages } from "./types.ts";
import type { FromItem, Join, JoinKind, TableReference } from "./types.ts";

/** The codecs FROM is built from. */
export interface FromRules {
  /** The expression of `ON`. */
  readonly expression: Codec<Expression>;
  readonly names: DuckdbNames;
  readonly syntax: DdlSyntax;
}

/**
 * The tokens of `parts` read in sequence without keeping a value: it matches only when every part
 * does, and a partial match fails uncommitted.
 */
export const tokensOf = (...parts: readonly Pick<Codec<unknown>, "decode">[]): Codec<void> =>
  make<void>({
    decode: (cursor) =>
      Effect.gen(function* () {
        let next = cursor;
        for (const part of parts) {
          const found = yield* attempt(part as Codec<unknown>, next);
          if (found === undefined) {
            return yield* Effect.fail(parseError(cursor, "token"));
          }
          next = found.next;
        }
        return read(undefined, next);
      }),
    encode: () => Effect.succeed(""),
  });

/** What follows a join head: nothing, `JOIN`, or `[OUTER] JOIN`. */
type JoinRest = "join" | "none" | "outer join";

/** The keywords and rejected forms of FROM, built once per rule. */
const fromTokens = ({ comma, dot, openParen }: DdlSyntax, names: DuckdbNames) => {
  const functionName = anyOf(tokensOf(names.columnId), tokensOf(names.typeFunctionName));
  return {
    joinHeads: [
      [keyword("JOIN"), "INNER", "none"],
      [keyword("INNER"), "INNER", "join"],
      [keyword("CROSS"), "CROSS", "join"],
      [keyword("LEFT"), "LEFT", "outer join"],
      [keyword("RIGHT"), "RIGHT", "outer join"],
      [keyword("FULL"), "FULL", "outer join"],
    ] as readonly (readonly [Codec<void>, JoinKind, JoinRest])[],
    /** The starts of a parenthesized query, which makes `( … )` in FROM a derived table. */
    queryStarts: ["SELECT", "FROM", "WITH", "VALUES", "TABLE", "PIVOT", "UNPIVOT"].map(keyword),
    /** Forms after a table and its alias, outside the subset. */
    rejectedItemEnds: [
      [openParen, queryMessages.tableColumnAliases],
      [anyOf(phrase("USING SAMPLE"), keyword("TABLESAMPLE")), queryMessages.sample],
      [anyOf(keyword("PIVOT"), keyword("UNPIVOT")), queryMessages.pivot],
    ] as readonly RejectedForm[],
    /** Forms at the start of a FROM item, outside the subset. */
    rejectedItemStarts: [
      [keyword("LATERAL"), queryMessages.lateral],
      [anyOf(keyword("PIVOT"), keyword("UNPIVOT")), queryMessages.pivot],
      [tokensOf(stringValue), queryMessages.filePath],
      [
        anyOf(
          tokensOf(functionName, openParen),
          tokensOf(names.columnId, dot, functionName, openParen),
        ),
        queryMessages.tableFunction,
      ],
    ] as readonly RejectedForm[],
    /** Forms between FROM items, outside the subset. */
    rejectedJoins: [
      [comma, queryMessages.commaJoin],
      [keyword("NATURAL"), queryMessages.natural],
      [keyword("ASOF"), queryMessages.asof],
      [keyword("POSITIONAL"), queryMessages.positional],
      [keyword("SEMI"), queryMessages.semi],
      [keyword("ANTI"), queryMessages.anti],
    ] as readonly RejectedForm[],
    words: {
      as: keyword("AS"),
      join: keyword("JOIN"),
      on: keyword("ON"),
      outer: keyword("OUTER"),
      using: keyword("USING"),
    },
  };
};

type FromTokens = ReturnType<typeof fromTokens>;

const joinText: Readonly<Record<JoinKind, string>> = {
  CROSS: "CROSS JOIN",
  FULL: "FULL JOIN",
  INNER: "JOIN",
  LEFT: "LEFT JOIN",
  RIGHT: "RIGHT JOIN",
};

/**
 * Builds `[schema.]table [[AS] alias]`. Derived tables, parenthesized joins, `LATERAL`, table
 * functions, file paths, `PIVOT`/`UNPIVOT`, samples and column aliases after a table alias are
 * committed errors; anything else that is not a name fails uncommitted.
 */
export const tableReferenceRule = (
  names: DuckdbNames,
  syntax: DdlSyntax,
): Codec<TableReference> => {
  const { decodeQualifiedName, encodeQualifiedName, openParen, rejectAt, rejectForms } = syntax;
  const { queryStarts, rejectedItemEnds, rejectedItemStarts, words } = fromTokens(syntax, names);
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
                return yield* rejectAt(start, queryMessages.derivedTable);
              }
            }
            return yield* rejectAt(start, queryMessages.parenthesizedJoin);
          }
          if (!(yield* peek(state, names.columnId))) {
            return yield* Effect.fail(parseError(start, "a table name"));
          }
          const { name: table, schema } = yield* decodeQualifiedName(names, state);
          const alias =
            (yield* take(state, words.as)) !== undefined
              ? yield* need(state, names.columnId)
              : (yield* take(state, names.columnId))?.value;
          yield* rejectForms(state, rejectedItemEnds);
          return finish(state, {
            _tag: "TableReference" as const,
            ...(alias === undefined ? {} : { alias }),
            ...(schema === undefined ? {} : { schema }),
            table,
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
};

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
    const head = `${yield* encodeFromItem(table, rules, join.left)} ${joinText[join.kind]} ${yield* table.encode(join.right)}`;
    if (join.kind === "CROSS") {
      return join.on === undefined && join.using === undefined
        ? head
        : yield* encodeError("A CROSS join takes neither ON nor USING");
    }
    if ((join.on === undefined) === (join.using === undefined)) {
      return yield* encodeError(`A ${join.kind} join needs exactly one of ON and USING`);
    }
    if (join.on !== undefined) {
      return `${head} ON ${yield* rules.expression.encode(join.on)}`;
    }
    const columns: string[] = [];
    for (const column of yield* nonEmpty<string>(join.using, "USING column")) {
      columns.push(yield* rules.names.columnId.encode(column));
    }
    return `${head} USING (${columns.join(", ")})`;
  });

/**
 * Builds the FROM item: a table followed by joins, read left associatively. `ON` reads the full
 * expression. A comma-separated list and `NATURAL`, `ASOF`, `POSITIONAL`, `SEMI` and `ANTI` joins
 * are committed errors.
 */
export const fromItemRule = (rules: FromRules, table: Codec<TableReference>): Codec<FromItem> => {
  const { names, syntax } = rules;
  const { nameList, rejectAt, rejectForms } = syntax;
  const tokens = fromTokens(syntax, names);
  const { rejectedJoins, words } = tokens;
  const usingColumns = nameList(names);
  return make<FromItem>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const first = yield* take(state, table);
        if (first === undefined) {
          return yield* Effect.fail(parseError(cursor, "a table name"));
        }
        let item: FromItem = first.value;
        while (true) {
          yield* rejectForms(state, rejectedJoins);
          const kind = yield* decodeJoinKind(tokens, state);
          if (kind === undefined) {
            break;
          }
          const right = yield* need(state, table);
          if (kind === "CROSS") {
            if ((yield* peek(state, words.on)) || (yield* peek(state, words.using))) {
              return yield* rejectAt(state.cursor, "no ON or USING after CROSS JOIN");
            }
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
              using: yield* need(state, usingColumns),
            };
          } else {
            return yield* rejectAt(state.cursor, "ON or USING");
          }
        }
        return finish(state, item);
      }),
    encode: (value) => encodeFromItem(table, rules, value),
  });
};
