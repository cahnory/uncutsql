// `WITH [RECURSIVE] cte, …` (ADR 0054 Decision 4), before a query or a data statement.
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { word } from "../../lexer/identifier.ts";
import { trivia } from "../../lexer/trivia.ts";
import {
  closeParen,
  columnList,
  comma,
  finish,
  need,
  nonEmpty,
  openParen,
  peek,
  phrase,
  reader,
  take,
} from "../create-table/clauses.ts";
import type { Reader } from "../create-table/clauses.ts";
import { rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import { resultCount } from "./result-count.ts";
import type {
  CommonTableExpression,
  CteBody,
  CteWrite,
  CycleClause,
  Query,
  SearchClause,
  WithClause,
} from "./types.ts";
import { isCteWrite } from "./types.ts";

const words = {
  as: keyword("AS"),
  by: keyword("BY"),
  cycle: keyword("CYCLE"),
  default: keyword("DEFAULT"),
  materialized: keyword("MATERIALIZED"),
  notMaterialized: phrase("NOT MATERIALIZED"),
  recursive: keyword("RECURSIVE"),
  search: keyword("SEARCH"),
  set: keyword("SET"),
  to: keyword("TO"),
  using: keyword("USING"),
  with: keyword("WITH"),
};

const orders = [
  [phrase("DEPTH FIRST"), "DEPTH"],
  [phrase("BREADTH FIRST"), "BREADTH"],
] as const;

/** The first words of a data-modifying CTE body. */
const writeWords: ReadonlySet<string> = new Set(["delete", "insert", "merge", "update"]);

/** What PostgreSQL reads as a constant, which `TO` and `DEFAULT` of `CYCLE` take. */
const constants: ReadonlySet<string> = new Set([
  "BitStringLiteral",
  "BooleanLiteral",
  "NullLiteral",
  "NumericLiteral",
  "StringLiteral",
  "TypedLiteral",
]);

/** The `WITH` clause of a statement or query, over the query its CTEs hold. */
export const withRule = ({
  expression,
  names,
  query,
  write,
}: {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly query: Codec<Query>;
  /** The data-modifying statements a CTE may hold, read through a `lazy` knot. */
  readonly write: Codec<CteWrite>;
}): Codec<WithClause> => {
  const columns = columnList(names);

  /** `column, …` without parentheses, as `SEARCH` and `CYCLE` write it. */
  const decodeNames = (state: Reader) =>
    Effect.gen(function* () {
      const found: string[] = [];
      do {
        found.push(yield* need(state, names.columnId));
      } while ((yield* take(state, comma)) !== undefined);
      return found;
    });

  const decodeSearch = (state: Reader) =>
    Effect.gen(function* () {
      if ((yield* take(state, words.search)) === undefined) {
        return {};
      }
      let order: SearchClause["order"] | undefined;
      for (const [codec, value] of orders) {
        if ((yield* take(state, codec)) !== undefined) {
          order = value;
          break;
        }
      }
      if (order === undefined) {
        return yield* rejectAt(state.cursor, "DEPTH FIRST or BREADTH FIRST");
      }
      yield* need(state, words.by);
      const by = yield* decodeNames(state);
      yield* need(state, words.set);
      return { search: { by, order, set: yield* need(state, names.columnId) } };
    });

  const decodeConstant = (state: Reader) =>
    Effect.gen(function* () {
      const start = state.cursor;
      const value = yield* need(state, expression);
      return constants.has(value._tag) ? value : yield* rejectAt(start, "a constant");
    });

  const decodeCycle = (state: Reader) =>
    Effect.gen(function* () {
      if ((yield* take(state, words.cycle)) === undefined) {
        return {};
      }
      const listed = yield* decodeNames(state);
      yield* need(state, words.set);
      const set = yield* need(state, names.columnId);
      let mark: CycleClause["mark"];
      if ((yield* take(state, words.to)) !== undefined) {
        const to = yield* decodeConstant(state);
        yield* need(state, words.default);
        mark = { default: yield* decodeConstant(state), to };
      }
      yield* need(state, words.using);
      const using = yield* need(state, names.columnId);
      return { cycle: { columns: listed, ...(mark === undefined ? {} : { mark }), set, using } };
    });

  /** A CTE body: after an optional `WITH`, a data-modifying statement or a query. */
  const decodeBody = (state: Reader): Effect.Effect<CteBody, ParseError> =>
    Effect.gen(function* () {
      let ahead = state.cursor;
      if (word(ahead)?.word === "with") {
        ahead = yield* Effect.orElseSucceed(
          Effect.map(self.decode(ahead), (clause) => clause.next),
          () => ahead,
        );
        ahead = (yield* trivia.decode(ahead)).next;
      }
      const first = word(ahead)?.word;
      return first !== undefined && writeWords.has(first)
        ? yield* need(state, write)
        : yield* need(state, query);
    });

  const decodeItem = (state: Reader, before: readonly CommonTableExpression[]) =>
    Effect.gen(function* () {
      const start = state.cursor;
      const name = yield* need(state, names.columnId);
      if (before.some((item) => item.name === name)) {
        return yield* rejectAt(
          start,
          `a WITH query name other than ${name}, which is already used`,
        );
      }
      const columnsAt = state.cursor;
      const renamed = (yield* peek(state, openParen)) ? yield* need(state, columns) : undefined;
      yield* need(state, words.as);
      const materialized =
        (yield* take(state, words.notMaterialized)) !== undefined
          ? false
          : (yield* take(state, words.materialized)) !== undefined
            ? true
            : undefined;
      yield* need(state, openParen);
      const body: CteBody = yield* decodeBody(state);
      yield* need(state, closeParen);
      const search = yield* decodeSearch(state);
      const cycle = yield* decodeCycle(state);
      const count = resultCount(body);
      if (renamed !== undefined && count !== undefined && renamed.length > count) {
        return yield* rejectAt(
          columnsAt,
          `at most ${count} column name${count === 1 ? "" : "s"} for WITH query ${name} (the query has ${count} column${count === 1 ? "" : "s"})`,
        );
      }
      return {
        _tag: "CommonTableExpression" as const,
        ...(renamed === undefined ? {} : { columns: renamed }),
        ...(materialized === undefined ? {} : { materialized }),
        name,
        query: body,
        ...search,
        ...cycle,
      } satisfies CommonTableExpression;
    });

  const encodeSearch = ({ by, order, set }: SearchClause) =>
    Effect.gen(function* () {
      const listed: string[] = [];
      for (const name of yield* nonEmpty(by, "SEARCH column")) {
        listed.push(yield* names.columnId.encode(name));
      }
      return ` SEARCH ${order} FIRST BY ${listed.join(", ")} SET ${yield* names.columnId.encode(set)}`;
    });

  const encodeCycle = ({ columns: by, mark, set, using }: CycleClause) =>
    Effect.gen(function* () {
      const listed: string[] = [];
      for (const name of yield* nonEmpty(by, "CYCLE column")) {
        listed.push(yield* names.columnId.encode(name));
      }
      let marked = "";
      if (mark !== undefined) {
        if (!constants.has(mark.to._tag) || !constants.has(mark.default._tag)) {
          return yield* encodeError("The TO and DEFAULT values of CYCLE must be constants");
        }
        marked = ` TO ${yield* expression.encode(mark.to)} DEFAULT ${yield* expression.encode(mark.default)}`;
      }
      return ` CYCLE ${listed.join(", ")} SET ${yield* names.columnId.encode(set)}${marked} USING ${yield* names.columnId.encode(using)}`;
    });

  const self = make<WithClause>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        if ((yield* take(state, words.with)) === undefined) {
          return yield* Effect.fail(parseError(cursor, "WITH"));
        }
        const recursive = (yield* take(state, words.recursive)) !== undefined;
        const found: CommonTableExpression[] = [];
        do {
          found.push(yield* decodeItem(state, found));
        } while ((yield* take(state, comma)) !== undefined);
        return finish(state, { ...(recursive ? { recursive } : {}), with: found });
      }),
    encode: (clause) =>
      Effect.gen(function* () {
        const items: string[] = [];
        const seen = new Set<string>();
        for (const item of yield* nonEmpty(clause.with ?? [], "WITH query")) {
          if (typeof item !== "object" || item === null || item._tag !== "CommonTableExpression") {
            return yield* encodeError("Expected a common table expression");
          }
          if (seen.has(item.name)) {
            return yield* encodeError(`Duplicate WITH query name ${item.name}`);
          }
          seen.add(item.name);
          const renamed = item.columns === undefined ? "" : yield* columns.encode(item.columns);
          const body = yield* isCteWrite(item.query)
            ? write.encode(item.query)
            : query.encode(item.query);
          const count = resultCount(item.query);
          if (item.columns !== undefined && count !== undefined && item.columns.length > count) {
            return yield* encodeError(`WITH query ${item.name} has more column names than columns`);
          }
          const materialized =
            item.materialized === undefined
              ? ""
              : item.materialized
                ? " MATERIALIZED"
                : " NOT MATERIALIZED";
          const search = item.search === undefined ? "" : yield* encodeSearch(item.search);
          const cycle = item.cycle === undefined ? "" : yield* encodeCycle(item.cycle);
          items.push(
            `${yield* names.columnId.encode(item.name)}${renamed === "" ? "" : ` ${renamed}`} AS${materialized} (${body})${search}${cycle}`,
          );
        }
        return `WITH ${clause.recursive === true ? "RECURSIVE " : ""}${items.join(", ")}`;
      }),
  });
  return self;
};

/** The optional `WITH` of a data statement. */
export const optionalWith = (state: Reader, clause: Codec<WithClause>) =>
  Effect.map(take(state, clause), (found) => found?.value ?? {});

/** The `WITH` of a data statement and the space after it; empty without one. */
export const encodeWith = (clause: Codec<WithClause>, { recursive, with: items }: WithClause) =>
  items === undefined && recursive === undefined
    ? Effect.succeed("")
    : Effect.map(
        clause.encode({
          ...(recursive === undefined ? {} : { recursive }),
          ...(items === undefined ? {} : { with: items }),
        }),
        (text) => `${text} `,
      );
