// The session, transaction and data statements that generated migrations write (ADR 0036). Only
// the written forms are read; their variants are committed "not supported yet" errors.
import { Effect } from "effect";

import { encodeError, located, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { trivia } from "../lexer/trivia.ts";
import { parseRegclass, regclassLiteral } from "../model/sequences.ts";
import type { IndexTerm } from "./create-index.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  sequence,
  take,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import {
  assignmentsRule,
  defaultRefusal,
  encodeReturning,
  notYet,
  onConflictRule,
  optionalReturning,
  rejectWords,
  targetListRule,
  valueRule,
  valuesRule,
} from "./data-statements.ts";
import type { OnConflict, Returning, SetTarget, Value } from "./data-statements.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { Query } from "./query/types.ts";

/** `BEGIN`. */
export interface Begin {
  readonly _tag: "Begin";
}

/** `COMMIT`. */
export interface Commit {
  readonly _tag: "Commit";
}

/** A query as a statement: `SELECT`, `VALUES`, `TABLE`, `WITH …` or a parenthesized query. */
export interface QueryStatement {
  readonly _tag: "QueryStatement";
  readonly query: Query;
}

/** `LOCK TABLE [schema.]name IN ACCESS EXCLUSIVE MODE`. */
export interface LockTable {
  readonly _tag: "LockTable";
  readonly name: string;
  readonly schema?: string;
}

/**
 * `SELECT setval('[schema.]target', last_value, is_called) FROM [schema.]source`: the identity
 * position copy (ADR 0047 Decision 6 (j)), the only top-level `SELECT` of the subset.
 */
export interface SequencePositionCopy {
  readonly _tag: "SequencePositionCopy";
  readonly source: QualifiedName;
  /** The sequence the string literal names. */
  readonly target: QualifiedName;
}

/**
 * `INSERT INTO [schema.]name [AS alias] [(target, …)] [OVERRIDING { SYSTEM | USER } VALUE] source
 * [ON CONFLICT …]`, where the source is a query, `VALUES (…), …` or `DEFAULT VALUES`. Exactly one of
 * `query`, `values` and `defaultValues` is present. As in PostgreSQL, `OVERRIDING` does not go with
 * `DEFAULT VALUES`.
 */
export interface Insert {
  readonly _tag: "Insert";
  readonly alias?: string;
  /** At least one target when present. */
  readonly columns?: readonly SetTarget[];
  readonly defaultValues?: true;
  readonly name: string;
  readonly onConflict?: OnConflict;
  readonly overriding?: "system" | "user";
  readonly query?: Query;
  readonly returning?: Returning;
  readonly schema?: string;
  /** At least one row, each with at least one value. */
  readonly values?: readonly (readonly Value[])[];
}

/** A statement of one key word, refusing the clauses that PostgreSQL accepts after it. */
const bare = <Tag extends "Begin" | "Commit">(
  tag: Tag,
  written: string,
  clauses: readonly string[],
): Codec<{ readonly _tag: Tag }> => {
  const word = keyword(written);
  return located(
    tag,
    make<{ readonly _tag: Tag }>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, word)) === undefined) {
            return yield* Effect.fail(parseError(cursor, written));
          }
          yield* rejectWords(state, written, clauses);
          return finish(state, { _tag: tag });
        }),
      encode: (value) =>
        value._tag === tag ? Effect.succeed(written) : encodeError(`Expected ${written}`),
    }),
  );
};

export const beginRule = (): Codec<Begin> =>
  bare("Begin", "BEGIN", [
    "ATOMIC",
    "DEFERRABLE",
    "ISOLATION",
    "NOT",
    "READ",
    "TRANSACTION",
    "WORK",
  ]);

export const commitRule = (): Codec<Commit> =>
  bare("Commit", "COMMIT", ["AND", "PREPARED", "TRANSACTION", "WORK"]);

const words = {
  as: keyword("AS"),
  copied: [comma, keyword("last_value"), comma, keyword("is_called"), closeParen, keyword("FROM")],
  defaultValues: phrase("DEFAULT VALUES"),
  insert: keyword("INSERT"),
  into: keyword("INTO"),
  lock: keyword("LOCK"),
  mode: phrase("IN ACCESS EXCLUSIVE MODE"),
  nowait: keyword("NOWAIT"),
  on: keyword("ON"),
  only: keyword("ONLY"),
  overriding: keyword("OVERRIDING"),
  /** What starts a parenthesized query, not a column list: `values` alone is a column name. */
  parenthesizedQuery: [
    ...["SELECT", "WITH", "TABLE"].map((word) => sequence(`(${word}`, [openParen, keyword(word)])),
    sequence("(VALUES (", [openParen, keyword("VALUES"), openParen]),
    sequence("((", [openParen, openParen]),
  ],
  queryContinuations: [
    "UNION",
    "INTERSECT",
    "EXCEPT",
    "ORDER",
    "LIMIT",
    "OFFSET",
    "FETCH",
    "FOR",
  ].map((word) => keyword(word)),
  select: keyword("SELECT"),
  setval: keyword("setval"),
  systemValue: phrase("SYSTEM VALUE"),
  table: keyword("TABLE"),
  userValue: phrase("USER VALUE"),
  values: keyword("VALUES"),
};

export const lockTableRule = (names: PostgresNames): Codec<LockTable> =>
  located(
    "LockTable",
    make<LockTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.lock)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "LOCK TABLE"));
          }
          if ((yield* take(state, words.table)) === undefined) {
            return yield* rejectAt(state.cursor, notYet("LOCK without TABLE"));
          }
          if (yield* peek(state, words.only)) {
            return yield* rejectAt(state.cursor, notYet("LOCK TABLE ONLY"));
          }
          const target = yield* decodeQualifiedName(names, state);
          if ((yield* take(state, words.mode)) === undefined) {
            return yield* rejectAt(
              state.cursor,
              notYet("LOCK TABLE other than of one table IN ACCESS EXCLUSIVE MODE"),
            );
          }
          if (yield* peek(state, words.nowait)) {
            return yield* rejectAt(state.cursor, notYet("LOCK TABLE … NOWAIT"));
          }
          return finish(state, { _tag: "LockTable" as const, ...target });
        }),
      encode: (value) =>
        Effect.map(
          encodeQualifiedName(names, value),
          (target) => `LOCK TABLE ${target} IN ACCESS EXCLUSIVE MODE`,
        ),
    }),
  );

/**
 * Reads exactly the shape of {@link SequencePositionCopy}. Any other `SELECT` fails, and
 * `statementRule` reads it as a query.
 */
export const sequencePositionCopyRule = ({
  expression,
  names,
}: {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
}): Codec<SequencePositionCopy> =>
  located(
    "SequencePositionCopy",
    make<SequencePositionCopy>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const mismatch = Effect.fail(parseError(cursor, "the identity position copy"));
          for (const word of [words.select, words.setval, openParen]) {
            if ((yield* take(state, word)) === undefined) {
              return yield* mismatch;
            }
          }
          const literal = yield* need(state, expression);
          const target =
            literal._tag === "StringLiteral" ? parseRegclass(literal.value) : undefined;
          if (target === undefined) {
            return yield* mismatch;
          }
          for (const word of words.copied) {
            if ((yield* take(state, word)) === undefined) {
              return yield* mismatch;
            }
          }
          const source = yield* decodeQualifiedName(names, state);
          // A clause after the source is another SELECT.
          const { next } = yield* trivia.decode(state.cursor);
          if (next.offset < next.source.length && next.source[next.offset] !== ";") {
            return yield* mismatch;
          }
          return finish(state, { _tag: "SequencePositionCopy" as const, source, target });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const target = yield* expression.encode({
            _tag: "StringLiteral",
            value: regclassLiteral(value.target),
          });
          const source = yield* encodeQualifiedName(names, value.source);
          return `SELECT setval(${target}, last_value, is_called) FROM ${source}`;
        }),
    }),
  );

/** The identity position copy as the ordinary query it is outside a migration. */
export const positionCopyQuery = ({ source, target }: SequencePositionCopy): QueryStatement => ({
  _tag: "QueryStatement",
  query: {
    _tag: "Query",
    body: {
      _tag: "SelectCore",
      columns: [
        {
          _tag: "ExpressionColumn",
          expression: {
            _tag: "FunctionCall",
            arguments: [
              { _tag: "StringLiteral", value: regclassLiteral(target) },
              { _tag: "ColumnReference", column: "last_value" },
              { _tag: "ColumnReference", column: "is_called" },
            ],
            name: "setval",
          },
        },
      ],
      distinct: false,
      from: {
        _tag: "TableReference",
        ...(source.schema === undefined ? {} : { schema: source.schema }),
        table: source.name,
      },
    },
  },
});

/** A query as a top-level statement. */
export const queryStatementRule = (query: Codec<Query>): Codec<QueryStatement> =>
  located(
    "QueryStatement",
    make<QueryStatement>({
      decode: (cursor) =>
        Effect.map(query.decode(cursor), (found) =>
          read({ _tag: "QueryStatement" as const, query: found.value }, found.next, found.nodes),
        ),
      encode: (value) => query.encode(value.query),
    }),
  );

/** The optional `OVERRIDING { SYSTEM | USER } VALUE` of an `INSERT`. */
const decodeOverriding = (state: Reader) =>
  Effect.gen(function* () {
    if ((yield* take(state, words.overriding)) === undefined) {
      return undefined;
    }
    if ((yield* take(state, words.systemValue)) !== undefined) {
      return "system" as const;
    }
    if ((yield* take(state, words.userValue)) !== undefined) {
      return "user" as const;
    }
    return yield* rejectAt(state.cursor, "SYSTEM VALUE or USER VALUE");
  });

export const insertRule = ({
  expression,
  names,
  query,
  returning,
  term,
}: {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly query: Codec<Query>;
  readonly returning: Codec<Returning>;
  /** An index term, as `ON CONFLICT` names it. */
  readonly term: Codec<IndexTerm>;
}): Codec<Insert> => {
  const columns = targetListRule(names, expression);
  const rows = valuesRule(valueRule(expression));
  const conflict = onConflictRule({
    assignments: assignmentsRule(names, expression),
    expression,
    names,
    term,
  });
  /**
   * A bare `VALUES` list, which may hold `DEFAULT`, is `values`; every other source is `query`,
   * `VALUES` with clauses or set operators included.
   */
  const decodeSource = (state: Reader) =>
    Effect.gen(function* () {
      const { cursor } = state;
      const read = state.nodes.length;
      if (yield* peek(state, words.values)) {
        const found = yield* need(state, rows);
        let continued = false;
        for (const word of words.queryContinuations) {
          continued ||= yield* peek(state, word);
        }
        if (!continued) {
          return { values: found };
        }
        state.cursor = cursor;
        state.nodes.length = read;
      }
      const found = yield* need(state, query);
      // Parentheses around a bare VALUES list change nothing.
      return found.body._tag === "ValuesBody" && Object.keys(found).length === 2
        ? { values: found.body.rows }
        : { query: found };
    });
  return located(
    "Insert",
    make<Insert>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.insert)) === undefined ||
            (yield* take(state, words.into)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "INSERT INTO"));
          }
          const target = yield* decodeQualifiedName(names, state);
          const alias =
            (yield* take(state, words.as)) === undefined
              ? undefined
              : yield* need(state, names.columnId);
          // A parenthesis starts the column list unless it starts the query.
          let queryNext = false;
          for (const start of words.parenthesizedQuery) {
            queryNext ||= yield* peek(state, start);
          }
          const listStart = state.cursor;
          const list =
            !queryNext && (yield* peek(state, openParen)) ? yield* need(state, columns) : undefined;
          const overriding = yield* decodeOverriding(state);
          if (overriding !== undefined && (yield* peek(state, words.defaultValues))) {
            return yield* rejectAt(state.cursor, "VALUES or a query after OVERRIDING … VALUE");
          }
          const source =
            (yield* take(state, words.defaultValues)) !== undefined
              ? { defaultValues: true as const }
              : yield* decodeSource(state);
          const onConflict = (yield* peek(state, words.on))
            ? { onConflict: yield* need(state, conflict) }
            : {};
          const output = yield* optionalReturning(state, returning);
          for (const row of "values" in source ? source.values : []) {
            for (const [at, item] of (list ?? []).entries()) {
              const refused = defaultRefusal(item, row[at]);
              if (refused !== undefined) {
                return yield* rejectAt(listStart, refused);
              }
            }
          }
          return finish(state, {
            _tag: "Insert" as const,
            ...target,
            ...(alias === undefined ? {} : { alias }),
            ...(list === undefined ? {} : { columns: list }),
            ...(overriding === undefined ? {} : { overriding }),
            ...source,
            ...onConflict,
            ...output,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const alias =
            value.alias === undefined ? "" : ` AS ${yield* names.columnId.encode(value.alias)}`;
          const target = `${yield* encodeQualifiedName(names, value)}${alias}`;
          const list =
            value.columns === undefined ? "" : ` ${yield* columns.encode(value.columns)}`;
          const sources = [value.defaultValues, value.query, value.values].filter(
            (item) => item !== undefined,
          );
          if (sources.length !== 1) {
            return yield* encodeError("Expected exactly one of query, values and defaultValues");
          }
          if (value.overriding !== undefined && value.defaultValues === true) {
            return yield* encodeError("OVERRIDING does not go with DEFAULT VALUES");
          }
          const overriding =
            value.overriding === undefined
              ? ""
              : ` OVERRIDING ${value.overriding.toUpperCase()} VALUE`;
          const source =
            value.defaultValues === true
              ? "DEFAULT VALUES"
              : value.values !== undefined
                ? yield* rows.encode(value.values)
                : yield* query.encode(value.query!);
          const onConflict =
            value.onConflict === undefined ? "" : ` ${yield* conflict.encode(value.onConflict)}`;
          const output = yield* encodeReturning(returning, value.returning);
          return `INSERT INTO ${target}${list}${overriding} ${source}${onConflict}${output}`;
        }),
    }),
  );
};
