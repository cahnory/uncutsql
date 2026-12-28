// The session and data statements that generated migrations write (ADR 0036). Only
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
  nonEmpty,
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
  decodeOverriding,
  decodeRelationList,
  defaultRefusal,
  encodeOverriding,
  encodeReturning,
  encodeTarget,
  onConflictRule,
  optionalReturning,
  targetListRule,
  valueRule,
  valuesRule,
} from "./data-statements.ts";
import type { Delete, OnConflict, Returning, SetTarget, Update, Value } from "./data-statements.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { Merge } from "./merge.ts";
import type { Query, WithClause } from "./query/types.ts";
import { encodeWith, optionalWith } from "./query/with.ts";
import type { TypeName } from "./type-name.ts";

/** A query as a statement: `SELECT`, `VALUES`, `TABLE`, `WITH …` or a parenthesized query. */
export interface QueryStatement {
  readonly _tag: "QueryStatement";
  readonly query: Query;
}

/** The table lock modes, a mode that another one starts with after it. */
const lockModes = [
  "ACCESS SHARE",
  "ACCESS EXCLUSIVE",
  "ROW SHARE",
  "ROW EXCLUSIVE",
  "SHARE UPDATE EXCLUSIVE",
  "SHARE ROW EXCLUSIVE",
  "SHARE",
  "EXCLUSIVE",
] as const;

export type TableLockMode = (typeof lockModes)[number];

/**
 * `LOCK [TABLE] [ONLY] name [*], … [IN mode MODE] [NOWAIT]`. An omitted mode is
 * `ACCESS EXCLUSIVE`, as PostgreSQL's grammar makes it.
 */
export interface LockTable {
  readonly _tag: "LockTable";
  readonly mode: TableLockMode;
  readonly nowait?: true;
  /** At least one. */
  readonly tables: readonly (QualifiedName & { readonly only?: true })[];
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
 * `[WITH …] INSERT INTO [schema.]name [AS alias] [(target, …)] [OVERRIDING { SYSTEM | USER }
 * VALUE] source [ON CONFLICT …]`, where the source is a query, `VALUES (…), …` or `DEFAULT VALUES`. Exactly one of
 * `query`, `values` and `defaultValues` is present. As in PostgreSQL, `OVERRIDING` does not go with
 * `DEFAULT VALUES`.
 */
export interface Insert extends WithClause {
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

const words = {
  as: keyword("AS"),
  copied: [comma, keyword("last_value"), comma, keyword("is_called"), closeParen, keyword("FROM")],
  defaultValues: phrase("DEFAULT VALUES"),
  insert: keyword("INSERT"),
  into: keyword("INTO"),
  lock: keyword("LOCK"),
  modes: lockModes.map((mode) => [mode, phrase(`IN ${mode} MODE`)] as const),
  nowait: keyword("NOWAIT"),
  on: keyword("ON"),
  only: keyword("ONLY"),
  /** What starts a parenthesized query, not a column list: `values` alone is a column name. */
  parenthesizedQuery: [
    ...["SELECT", "WITH", "TABLE"].map((word) => sequence(`(${word}`, [openParen, keyword(word)])),
    sequence("(VALUES (", [openParen, keyword("VALUES"), openParen]),
    sequence("((", [openParen, openParen]),
  ],
  prepare: keyword("PREPARE"),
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
  table: keyword("TABLE"),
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
          yield* take(state, words.table);
          const tables = yield* decodeRelationList(names, state);
          let mode: TableLockMode = "ACCESS EXCLUSIVE";
          for (const [written, clause] of words.modes) {
            if ((yield* take(state, clause)) !== undefined) {
              mode = written;
              break;
            }
          }
          const nowait = (yield* take(state, words.nowait)) !== undefined;
          return finish(state, {
            _tag: "LockTable" as const,
            mode,
            tables,
            ...(nowait ? { nowait: true as const } : {}),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const printed: string[] = [];
          for (const table of yield* nonEmpty(value.tables, "table")) {
            printed.push(yield* encodeTarget(names, table));
          }
          const nowait = value.nowait ? " NOWAIT" : "";
          return `LOCK TABLE ${printed.join(", ")} IN ${value.mode} MODE${nowait}`;
        }),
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

export const insertRule = ({
  expression,
  names,
  query,
  returning,
  term,
  withClause,
}: {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly query: Codec<Query>;
  readonly returning: Codec<Returning>;
  /** An index term, as `ON CONFLICT` names it. */
  readonly term: Codec<IndexTerm>;
  readonly withClause: Codec<WithClause>;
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
          const prefix = yield* optionalWith(state, withClause);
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
            ...prefix,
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
          const overriding = encodeOverriding(value.overriding);
          const source =
            value.defaultValues === true
              ? "DEFAULT VALUES"
              : value.values !== undefined
                ? yield* rows.encode(value.values)
                : yield* query.encode(value.query!);
          const onConflict =
            value.onConflict === undefined ? "" : ` ${yield* conflict.encode(value.onConflict)}`;
          const output = yield* encodeReturning(returning, value.returning);
          return `${yield* encodeWith(withClause, value)}INSERT INTO ${target}${list}${overriding} ${source}${onConflict}${output}`;
        }),
    }),
  );
};

/** The statements PostgreSQL's `PreparableStmt` takes. */
export type Preparable = Delete | Insert | Merge | QueryStatement | Update;

/**
 * `PREPARE name [(type, …)] AS statement` (ADR 0057 Settled question 2): an operational statement
 * (ADR 0053 Decision 5). `$n` in the statement is typed by the n-th type, or is untyped.
 */
export interface Prepare {
  readonly _tag: "Prepare";
  readonly name: string;
  readonly statement: Preparable;
  /** At least one type when present. */
  readonly types?: readonly TypeName[];
}

export const prepareRule = ({
  names,
  statement,
  typeName,
}: {
  readonly names: PostgresNames;
  readonly statement: Codec<Preparable>;
  readonly typeName: Codec<TypeName>;
}): Codec<Prepare> =>
  located(
    "Prepare",
    make<Prepare>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.prepare)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "PREPARE"));
          }
          const name = yield* need(state, names.columnId);
          const types: TypeName[] = [];
          if ((yield* take(state, openParen)) !== undefined) {
            do {
              types.push(yield* need(state, typeName));
            } while ((yield* take(state, comma)) !== undefined);
            yield* need(state, closeParen);
          }
          yield* need(state, words.as);
          const prepared = yield* need(state, statement);
          return finish(state, {
            _tag: "Prepare" as const,
            name,
            statement: prepared,
            ...(types.length === 0 ? {} : { types }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const name = yield* names.columnId.encode(value.name);
          const types =
            value.types === undefined
              ? ""
              : ` (${(yield* Effect.forEach(yield* nonEmpty(value.types, "type"), (item) => typeName.encode(item))).join(", ")})`;
          return `PREPARE ${name}${types} AS ${yield* statement.encode(value.statement)}`;
        }),
    }),
  );
