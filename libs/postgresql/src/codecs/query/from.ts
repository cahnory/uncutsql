import { Effect, Result } from "effect";

import { encodeError, lazy, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  decodeQualifiedName,
  decodeRelationExpr,
  encodeQualifiedName,
  finish,
  need,
  nonEmpty,
  openParen,
  peek,
  phrase,
  reader,
  take,
  unsupported,
  wrapped,
} from "../create-table/clauses.ts";
import type { Reader } from "../create-table/clauses.ts";
import { rejectAt } from "../expression/members.ts";
import type { Expression } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type {
  DerivedTable,
  FromItem,
  Join,
  JoinKind,
  Query,
  TableExpression,
  TableReference,
  TableSample,
} from "./types.ts";

/** The codecs FROM is built from. */
export interface FromRules {
  /** The expression of `ON` and `TABLESAMPLE`. */
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  /** The query of a derived table. It holds this FROM, so it is read lazily. */
  readonly query: () => Codec<Query>;
}

const words = {
  as: keyword("AS"),
  join: keyword("JOIN"),
  lateral: keyword("LATERAL"),
  natural: keyword("NATURAL"),
  on: keyword("ON"),
  only: keyword("ONLY"),
  outer: keyword("OUTER"),
  repeatable: keyword("REPEATABLE"),
  tablesample: keyword("TABLESAMPLE"),
  using: keyword("USING"),
};

/** The starts of a query, which make `( … )` in FROM a derived table. */
const queryStarts: readonly Codec<void>[] = [
  keyword("SELECT"),
  keyword("VALUES"),
  keyword("WITH"),
  keyword("TABLE"),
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

/** `( column [, …] )`: the columns of `USING` and of an alias. */
const decodeNameList = (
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

const encodeNameList = (
  names: PostgresNames,
  columns: readonly string[],
  what: string,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const printed: string[] = [];
    for (const column of yield* nonEmpty(columns, what)) {
      printed.push(yield* names.columnId.encode(column));
    }
    return `(${printed.join(", ")})`;
  });

interface Alias {
  readonly alias?: string;
  readonly columnAliases?: readonly string[];
}

/** `[[AS] alias [(column [, …])]]`, PostgreSQL's `alias_clause`. */
const decodeAlias = (names: PostgresNames, state: Reader): Effect.Effect<Alias, ParseError> =>
  Effect.gen(function* () {
    const alias =
      (yield* take(state, words.as)) !== undefined
        ? yield* need(state, names.columnId)
        : (yield* take(state, names.columnId))?.value;
    if (alias === undefined) {
      return {};
    }
    return (yield* peek(state, openParen))
      ? { alias, columnAliases: yield* decodeNameList(names, state) }
      : { alias };
  });

const encodeAlias = (
  names: PostgresNames,
  { alias, columnAliases }: Alias,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (alias === undefined) {
      return columnAliases === undefined ? "" : yield* encodeError("Column aliases need an alias");
    }
    const columns =
      columnAliases === undefined
        ? ""
        : ` ${yield* encodeNameList(names, columnAliases, "column alias")}`;
    return ` AS ${yield* names.columnId.encode(alias)}${columns}`;
  });

/** `method (argument [, …]) [REPEATABLE (seed)]` after `TABLESAMPLE`. */
const decodeSample = (
  { expression, names }: Pick<FromRules, "expression" | "names">,
  state: Reader,
): Effect.Effect<TableSample, ParseError> =>
  Effect.gen(function* () {
    const method = yield* decodeQualifiedName(names, state);
    yield* need(state, openParen);
    const values: Expression[] = [];
    do {
      values.push(yield* need(state, expression));
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    let repeatable: Expression | undefined;
    if ((yield* take(state, words.repeatable)) !== undefined) {
      yield* need(state, openParen);
      repeatable = yield* need(state, expression);
      yield* need(state, closeParen);
    }
    return {
      arguments: values,
      method: method.name,
      ...(repeatable === undefined ? {} : { repeatable }),
      ...(method.schema === undefined ? {} : { schema: method.schema }),
    };
  });

const encodeSample = (
  { expression, names }: Pick<FromRules, "expression" | "names">,
  { arguments: values, method, repeatable, schema }: TableSample,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const name = yield* encodeQualifiedName(
      names,
      schema === undefined ? { name: method } : { name: method, schema },
    );
    const printed: string[] = [];
    for (const value of yield* nonEmpty(values, "TABLESAMPLE argument")) {
      printed.push(yield* expression.encode(value));
    }
    const seed =
      repeatable === undefined ? "" : ` REPEATABLE (${yield* expression.encode(repeatable)})`;
    return ` TABLESAMPLE ${name} (${printed.join(", ")})${seed}`;
  });

/**
 * Builds `[ONLY] [schema.]table [*] [[AS] alias [(column, …)]] [TABLESAMPLE …]`, also `ONLY (name)`.
 * An alias is a `ColId`, as PostgreSQL's `alias_clause`, so join key words never read as aliases.
 * A table function is a committed error; anything else that is not a name fails uncommitted.
 */
export const tableReferenceRule = (
  rules: Pick<FromRules, "expression" | "names">,
): Codec<TableReference> => {
  const { names } = rules;
  return located(
    "TableReference",
    make<TableReference>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (!(yield* peek(state, words.only)) && !(yield* peek(state, names.columnId))) {
            return yield* Effect.fail(parseError(cursor, "a table name"));
          }
          const { only, value: target } = yield* decodeRelationExpr(
            state,
            decodeQualifiedName(names, state),
          );
          if (yield* peek(state, openParen)) {
            return yield* rejectAt(state.cursor, unsupported("a table function"));
          }
          const alias = yield* decodeAlias(names, state);
          const sample =
            (yield* take(state, words.tablesample)) === undefined
              ? undefined
              : yield* wrapped(state, "TableSample", decodeSample(rules, state));
          return finish(state, {
            _tag: "TableReference" as const,
            ...alias,
            ...(only ? { only: true as const } : {}),
            ...(sample === undefined ? {} : { sample }),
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
          const only = value.only ? "ONLY " : "";
          const sample = value.sample === undefined ? "" : yield* encodeSample(rules, value.sample);
          return `${only}${target}${yield* encodeAlias(names, value)}${sample}`;
        }),
    }),
  );
};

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

/**
 * Builds the FROM clause: table expressions separated by commas, each a table, a derived table or
 * a parenthesized join followed by joins, read left associatively. `( join )` nests to any depth;
 * without an alias it keeps no node of its own, and it must hold a join, as PostgreSQL's
 * `joined_table`. `ON` reads the full expression. A comma binds looser than `JOIN`.
 */
export const fromItemRule = (rules: FromRules, table: Codec<TableReference>): Codec<FromItem> => {
  const { expression, names } = rules;
  const query = lazy(rules.query);

  /** `[LATERAL] (query) [alias]`, from its parenthesis. */
  const decodeDerived = (state: Reader, lateral: boolean) =>
    Effect.gen(function* () {
      yield* need(state, openParen);
      const found = yield* need(state, query);
      yield* need(state, closeParen);
      const alias = yield* decodeAlias(names, state);
      const derived: DerivedTable = {
        _tag: "DerivedTable",
        ...alias,
        ...(lateral ? { lateral: true as const } : {}),
        query: found,
      };
      return derived;
    });

  /**
   * The derived table at a `(`, or `undefined` when the parentheses hold a join. Several `(` before
   * a query word may be either: a derived table exactly when a query fills the outer ones.
   */
  const takeDerived = (state: Reader): Effect.Effect<DerivedTable | undefined, ParseError> =>
    Effect.gen(function* () {
      const probe = reader(state.cursor);
      let depth = 0;
      while ((yield* take(probe, openParen)) !== undefined) {
        depth += 1;
      }
      let starts = false;
      for (const codec of queryStarts) {
        starts ||= yield* peek(probe, codec);
      }
      if (!starts) {
        return undefined;
      }
      const attempt = reader(state.cursor);
      const found = yield* Effect.result(
        wrapped(attempt, "DerivedTable", decodeDerived(attempt, false)),
      );
      if (Result.isFailure(found)) {
        return depth === 1 ? yield* Effect.fail(found.failure) : undefined;
      }
      state.cursor = attempt.cursor;
      state.nodes.push(...attempt.nodes);
      return found.success;
    });

  const decodePrimary = (state: Reader): Effect.Effect<TableExpression, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.lateral)) !== undefined) {
        return (yield* peek(state, openParen))
          ? yield* wrapped(state, "DerivedTable", decodeDerived(state, true))
          : yield* rejectAt(state.cursor, unsupported("a table function"));
      }
      const found = yield* take(state, table);
      if (found !== undefined) {
        return found.value;
      }
      if (!(yield* peek(state, openParen))) {
        return yield* rejectAt(state.cursor, "a table name");
      }
      const derived = yield* takeDerived(state);
      if (derived !== undefined) {
        return derived;
      }
      yield* need(state, openParen);
      const inner = yield* decodeTree(state);
      // An aliased join is not a `joined_table`: parentheses alone cannot wrap it.
      if (inner._tag !== "Join" || inner.alias !== undefined) {
        return yield* rejectAt(state.cursor, "JOIN");
      }
      yield* need(state, closeParen);
      return { ...inner, ...(yield* decodeAlias(names, state)) };
    });

  const decodeTree = (state: Reader): Effect.Effect<TableExpression, ParseError> =>
    Effect.gen(function* () {
      let item = yield* decodePrimary(state);
      while (true) {
        const natural = (yield* take(state, words.natural)) !== undefined;
        const kind = yield* decodeJoinKind(state);
        if (kind === undefined || (natural && kind === "CROSS")) {
          return natural || kind !== undefined
            ? yield* rejectAt(state.cursor, "INNER, LEFT, RIGHT, FULL or JOIN")
            : item;
        }
        const right = yield* decodePrimary(state);
        const join = { _tag: "Join" as const, kind, left: item, right };
        if (natural) {
          item = { ...join, natural: true };
        } else if (kind === "CROSS") {
          item = join;
        } else if ((yield* take(state, words.on)) !== undefined) {
          item = { ...join, on: yield* need(state, expression) };
        } else if ((yield* take(state, words.using)) !== undefined) {
          const using = yield* decodeNameList(names, state);
          item =
            (yield* take(state, words.as)) === undefined
              ? { ...join, using }
              : { ...join, using, usingAlias: yield* need(state, names.columnId) };
        } else {
          return yield* rejectAt(state.cursor, "ON or USING");
        }
      }
    });

  /** A join without its own parentheses and alias. */
  const encodeJoin = (join: Join): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (!Object.hasOwn(joinText, join.kind)) {
        return yield* encodeError(`Unknown join kind ${String(join.kind)}`);
      }
      // Left associative: a join on the left needs no parentheses, a join on the right does.
      const left = yield* encodeExpression(join.left);
      const printed = yield* encodeExpression(join.right);
      const nested = join.right._tag === "Join" && join.right.alias === undefined;
      const right = nested ? `(${printed})` : printed;
      const natural = join.natural === true ? "NATURAL " : "";
      const head = `${left} ${natural}${joinText[join.kind]} ${right}`;
      const qualified = join.on !== undefined || join.using !== undefined;
      if (join.usingAlias !== undefined && join.using === undefined) {
        return yield* encodeError("A join alias of USING needs USING");
      }
      if (join.natural === true || join.kind === "CROSS") {
        return qualified || (join.natural === true && join.kind === "CROSS")
          ? yield* encodeError("A CROSS or NATURAL join has no ON or USING, and never both")
          : head;
      }
      if ((join.on === undefined) === (join.using === undefined)) {
        return yield* encodeError(`A ${join.kind} join needs exactly one of ON and USING`);
      }
      if (join.on !== undefined) {
        return `${head} ON ${yield* expression.encode(join.on)}`;
      }
      const using = yield* encodeNameList(names, join.using!, "USING column");
      const alias =
        join.usingAlias === undefined ? "" : ` AS ${yield* names.columnId.encode(join.usingAlias)}`;
      return `${head} USING ${using}${alias}`;
    });

  const encodeExpression = (value: TableExpression): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (typeof value !== "object" || value === null) {
        return yield* encodeError("A FROM item must be an object");
      }
      switch (value._tag) {
        case "DerivedTable": {
          const lateral = value.lateral === true ? "LATERAL " : "";
          const inner = yield* query.encode(value.query);
          return `${lateral}(${inner})${yield* encodeAlias(names, value)}`;
        }
        case "Join": {
          const join = yield* encodeJoin(value);
          return value.alias === undefined && value.columnAliases === undefined
            ? join
            : `(${join})${yield* encodeAlias(names, value)}`;
        }
        default:
          return yield* table.encode(value);
      }
    });

  return make<FromItem>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        // Words only: peeking the table rule would read the first item twice.
        if (
          !(yield* peek(state, names.columnId)) &&
          !(yield* peek(state, openParen)) &&
          !(yield* peek(state, words.only)) &&
          !(yield* peek(state, words.lateral))
        ) {
          return yield* Effect.fail(parseError(cursor, "a table name"));
        }
        const first = yield* decodeTree(state);
        const items = [first];
        while ((yield* take(state, comma)) !== undefined) {
          items.push(yield* decodeTree(state));
        }
        return finish<FromItem>(state, items.length === 1 ? first : { _tag: "FromList", items });
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (typeof value !== "object" || value === null || value._tag !== "FromList") {
          return yield* encodeExpression(value as TableExpression);
        }
        if (value.items.length < 2) {
          return yield* encodeError("A FROM list needs at least two items");
        }
        const printed: string[] = [];
        for (const item of value.items) {
          printed.push(yield* encodeExpression(item));
        }
        return printed.join(", ");
      }),
  });
};
