import { Effect } from "effect";

import { attempt, encodeError, located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read } from "@uncutsql/codec";

import { nameToken } from "../../lexer/identifier.ts";
import { asLabelOnlyKeywords } from "../../lexer/keywords.ts";
import { quotedOnEncode } from "../../lexer/lexicon.ts";
import type { PostgresLexicon } from "../../lexer/lexicon.ts";
import { skipPostgresTrivia } from "../../lexer/trivia.ts";
import { dot, encodeQualifiedName, finish, need, reader, take } from "../create-table/clauses.ts";
import type { Expression } from "../expression/types.ts";
import { decodeQualifiedStar, keyword, lexeme, operator } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { ResultColumn, SelectColumn } from "./types.ts";

/** The codecs a result column is built from. */
export interface ResultColumnRules {
  /** A label written without AS: see `bareLabel`. */
  readonly bareLabel: Codec<string>;
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
}

/**
 * The label of a result column written without `AS`: an identifier or a `BARE_LABEL` key word,
 * which is every key word but the `AS_LABEL` ones (`FROM`, `DAY`, `OVER`, …). Those need `AS`,
 * after which every key word is accepted (`ColLabel`). Built once per assembly from its lexicon.
 */
export const bareLabelRule = (lexicon: PostgresLexicon): Codec<string> =>
  lexeme(located("Identifier", nameToken(new Set(asLabelOnlyKeywords), quotedOnEncode(lexicon))));

/**
 * The expression of a result column, giving way to a label that PostgreSQL's LALR parser reads
 * where an operator keyword has no operand: `SELECT 1 between` and `SELECT 1 and FROM t` label
 * the column `between` and `and`. When the expression fails right after a bare-label word, the
 * expression is read again up to that word, which is left for the label.
 */
const expressionOrLabel = (expression: Codec<Expression>): Codec<Expression> =>
  make<Expression>({
    decode: (cursor) =>
      Effect.catch(expression.decode(cursor), (error: ParseError) => {
        const before = cursor.source.slice(cursor.offset, error.offset);
        const word = /[A-Za-z_]+(?=\s*$)/.exec(before);
        if (
          word === null ||
          error.offset <= cursor.offset ||
          asLabelOnlyKeywords.includes(word[0].toLowerCase())
        ) {
          return Effect.fail(error);
        }
        const end = cursor.offset + word.index;
        const shorter = { ...cursor, source: cursor.source.slice(0, end) };
        return Effect.matchEffect(expression.decode(shorter), {
          onFailure: () => Effect.fail(error),
          onSuccess: (found) =>
            skipPostgresTrivia(shorter.source, found.next.offset) === end
              ? Effect.succeed({ ...found, next: { ...found.next, source: cursor.source } })
              : Effect.fail(error),
        });
      }),
    encode: expression.encode,
    ...(expression.refuse === undefined ? {} : { refuse: expression.refuse }),
  });

const star = operator("*");
const as = keyword("AS");

/**
 * `[schema.]table.*` read without committing: the table parts when the star follows them.
 * The names are tried before the expression, which leaves `t.*` to the result column.
 */
const decodeTableStar = (
  names: PostgresNames,
  cursor: Cursor,
): Effect.Effect<Read<readonly string[]> | undefined, ParseError> =>
  decodeQualifiedStar(names, cursor, 2);

/** `.*` after a parenthesized operand: what makes a result column a field expansion. */
const expansionSuffix = make<void>({
  decode: (cursor) =>
    Effect.gen(function* () {
      const separator = yield* attempt(dot, cursor);
      const found = separator && (yield* attempt(star, separator.next));
      return found === undefined
        ? yield* Effect.fail(parseError(cursor, "a result column"))
        : read(undefined, found.next);
    }),
  encode: () => Effect.succeed(".*"),
});

/** The nodes `(…).*` expands: PostgreSQL's `c_expr` forms that take an indirection. */
const expandable: ReadonlySet<string> = new Set([
  "ColumnReference",
  "FieldSelection",
  "FunctionCall",
  "ParameterReference",
  "ScalarSubquery",
  "SubscriptExpression",
]);

/**
 * Builds one result column of a `SELECT`: `*`, `[schema.]table.*`, `(expr).*` or
 * `expr [[AS] label]`.
 */
export const selectColumnRule = (rules: ResultColumnRules): Codec<SelectColumn> =>
  columnRule(rules, true);

/** Builds one result column: `*`, `[schema.]table.*` or `expr [[AS] label]`. */
export const resultColumnRule = (rules: ResultColumnRules): Codec<ResultColumn> =>
  columnRule(rules, false) as Codec<ResultColumn>;

const columnRule = (
  { bareLabel, expression, names }: ResultColumnRules,
  expansion: boolean,
): Codec<SelectColumn> => {
  const operand = expressionOrLabel(expression);
  return located(
    "ResultColumn",
    make<SelectColumn>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, star)) !== undefined) {
            return finish(state, { _tag: "AllColumns" as const });
          }
          const tableStar = yield* decodeTableStar(names, cursor);
          if (tableStar !== undefined) {
            const [first, second] = tableStar.value as readonly [string, string?];
            const star = second === undefined ? { table: first } : { schema: first, table: second };
            return read({ _tag: "AllColumns" as const, ...star }, tableStar.next);
          }
          const value = yield* take(state, operand);
          if (value === undefined) {
            return yield* Effect.fail(parseError(cursor, "a result column"));
          }
          if (expansion && (yield* take(state, expansionSuffix)) !== undefined) {
            // `(c).*`: the operand is parenthesized, so it is one of the forms that take `.*`.
            const start = skipPostgresTrivia(cursor.source, cursor.offset);
            return cursor.source[start] === "(" && expandable.has(value.value._tag)
              ? finish(state, { _tag: "FieldExpansion" as const, expression: value.value })
              : yield* Effect.fail(parseError(cursor, "a result column"));
          }
          const label =
            (yield* take(state, as)) !== undefined
              ? yield* need(state, names.columnLabel)
              : (yield* take(state, bareLabel))?.value;
          return finish(state, {
            _tag: "ExpressionColumn" as const,
            expression: value.value,
            ...(label === undefined ? {} : { label }),
          });
        }),
      encode: (column) =>
        Effect.gen(function* () {
          if (typeof column !== "object" || column === null) {
            return yield* encodeError("A result column must be an object");
          }
          switch (column._tag) {
            case "AllColumns": {
              const { schema, table } = column;
              if (table === undefined) {
                return schema === undefined ? "*" : yield* encodeError("schema.* needs a table");
              }
              const name = yield* encodeQualifiedName(
                names,
                schema === undefined ? { name: table } : { name: table, schema },
              );
              return `${name}.*`;
            }
            case "FieldExpansion": {
              const value = yield* expression.encode(column.expression);
              return column.expression._tag === "ScalarSubquery" ? `${value}.*` : `(${value}).*`;
            }
            case "ExpressionColumn": {
              const value = yield* expression.encode(column.expression);
              return column.label === undefined
                ? value
                : `${value} AS ${yield* names.columnLabel.encode(column.label)}`;
            }
            default:
              return yield* encodeError(
                `Unknown result column ${String((column as { _tag?: unknown })._tag)}`,
              );
          }
        }),
    }),
  );
};
