import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import {
  anyOf,
  ddlMessages,
  finish,
  need,
  nonEmpty,
  peek,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { DdlSyntax, Reader, RejectedForm } from "./create-table/clauses.ts";
import { encodeError } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword } from "./lexical.ts";
import type { DuckdbNames } from "./lexical.ts";

/** A column term: `name`. */
export interface ColumnIndexTerm {
  readonly column: string;
}

/** An expression term: `(expr)`. Parentheses are not kept, and always written. */
export interface ExpressionIndexTerm {
  readonly expression: Expression;
}

export type IndexTerm = ColumnIndexTerm | ExpressionIndexTerm;

/** `CREATE [UNIQUE] INDEX name ON [schema.]table (term, …)`. The index is in the table's schema. */
export interface CreateIndex {
  readonly _tag: "CreateIndex";
  readonly name: string;
  /** The table's schema qualifier. */
  readonly schema?: string;
  readonly table: string;
  readonly terms: readonly IndexTerm[];
  readonly unique: boolean;
}

/** The codecs CREATE INDEX is built from. */
export interface CreateIndexRules {
  readonly expression: Codec<Expression>;
  readonly names: DuckdbNames;
  readonly syntax: DdlSyntax;
}

/** The committed errors of the CREATE INDEX forms outside the subset (ADR 0013 Decision 4). */
export const indexMessages = Object.freeze({
  ifNotExists: "IF NOT EXISTS is not supported on CREATE INDEX",
  options: "WITH (options) is not supported on CREATE INDEX",
  order: "ASC, DESC and NULLS FIRST/LAST are not supported in index terms",
  term: "an index term is a column name or a parenthesized expression: write (expression)",
  using: "USING index types are not supported",
  where: "WHERE is not supported: DuckDB has no partial indexes",
} as const);

/**
 * Builds `CREATE [UNIQUE] INDEX name ON [schema.]table (term, …)`, where a term is a column name
 * or `(expr)`. `OR REPLACE`, `IF NOT EXISTS`, `USING`, `WITH`, `ASC`/`DESC`, `NULLS`, `COLLATE`,
 * unparenthesized expression terms (function calls included) and `WHERE` are committed errors.
 */
export const createIndexRule = ({
  expression,
  names,
  syntax,
}: CreateIndexRules): Codec<CreateIndex> => {
  const {
    closeParen,
    comma,
    decodeQualifiedName,
    encodeQualifiedName,
    openParen,
    rejectAt,
    rejectForms,
  } = syntax;
  const words = {
    create: keyword("CREATE"),
    ifNotExists: phrase("IF NOT EXISTS"),
    index: keyword("INDEX"),
    on: keyword("ON"),
    unique: keyword("UNIQUE"),
  };
  /** Between CREATE and INDEX. */
  const rejectedModifiers: readonly RejectedForm[] = [
    [phrase("OR REPLACE"), ddlMessages.orReplace],
  ];
  /** Between INDEX and the name. */
  const rejectedNames: readonly RejectedForm[] = [[words.ifNotExists, indexMessages.ifNotExists]];
  /** Between the table and the term list. */
  const rejectedHeads: readonly RejectedForm[] = [[keyword("USING"), indexMessages.using]];
  /** After a term. */
  const rejectedSuffixes: readonly RejectedForm[] = [
    [anyOf(keyword("ASC"), keyword("DESC"), keyword("NULLS")), indexMessages.order],
    [keyword("COLLATE"), ddlMessages.collate],
  ];
  /** After the term list. */
  const rejectedTails: readonly RejectedForm[] = [
    [keyword("WITH"), indexMessages.options],
    [keyword("WHERE"), indexMessages.where],
  ];

  const term = (state: Reader): Effect.Effect<IndexTerm, ParseError> =>
    Effect.gen(function* () {
      let value: IndexTerm;
      if ((yield* take(state, openParen)) !== undefined) {
        value = { expression: yield* need(state, expression) };
        yield* need(state, closeParen);
      } else {
        const column = yield* take(state, names.columnId);
        if (column === undefined) {
          return yield* rejectAt(state.cursor, indexMessages.term);
        }
        value = { column: column.value };
      }
      yield* rejectForms(state, rejectedSuffixes);
      if (!(yield* peek(state, comma)) && !(yield* peek(state, closeParen))) {
        return yield* rejectAt(state.cursor, indexMessages.term);
      }
      return value;
    });

  const encodeTerm = (value: IndexTerm) =>
    typeof value !== "object" || value === null
      ? encodeError("An index term needs an object")
      : "expression" in value
        ? Effect.map(expression.encode(value.expression), (text) => `(${text})`)
        : names.columnId.encode(value.column);

  return located(
    "CreateIndex",
    make<CreateIndex>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE INDEX"));
          }
          yield* rejectForms(state, rejectedModifiers);
          const unique = (yield* take(state, words.unique)) !== undefined;
          if ((yield* take(state, words.index)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE INDEX"));
          }
          yield* rejectForms(state, rejectedNames);
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          const { name: table, schema } = yield* decodeQualifiedName(names, state);
          yield* rejectForms(state, rejectedHeads);
          yield* need(state, openParen);
          const terms: IndexTerm[] = [];
          do {
            terms.push(yield* term(state));
          } while ((yield* take(state, comma)) !== undefined);
          yield* need(state, closeParen);
          yield* rejectForms(state, rejectedTails);
          return finish(state, {
            _tag: "CreateIndex" as const,
            name,
            ...(schema === undefined ? {} : { schema }),
            table,
            terms,
            unique,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value !== "object" || value === null || typeof value.unique !== "boolean") {
            return yield* encodeError("CREATE INDEX needs an object with a unique flag");
          }
          const name = yield* names.columnId.encode(value.name);
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.table }
              : { name: value.table, schema: value.schema },
          );
          const terms: string[] = [];
          for (const item of yield* nonEmpty<IndexTerm>(value.terms, "index term")) {
            terms.push(yield* encodeTerm(item));
          }
          return `CREATE ${value.unique ? "UNIQUE " : ""}INDEX ${name} ON ${target} (${terms.join(", ")})`;
        }),
    }),
  );
};
