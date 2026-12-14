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
import { keyword, lexeme, operator } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { ResultColumn } from "./types.ts";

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
  Effect.gen(function* () {
    const parts: string[] = [];
    let next = cursor;
    while (parts.length < 2) {
      const part = yield* attempt(parts.length === 0 ? names.columnId : names.columnLabel, next);
      const separator = part && (yield* attempt(dot, part.next));
      if (part === undefined || separator === undefined) {
        return undefined;
      }
      parts.push(part.value);
      const found = yield* attempt(star, separator.next);
      if (found !== undefined) {
        return read(parts, found.next);
      }
      next = separator.next;
    }
    return undefined;
  });

/** Builds one result column: `*`, `[schema.]table.*` or `expr [[AS] label]`. */
export const resultColumnRule = ({
  bareLabel,
  expression,
  names,
}: ResultColumnRules): Codec<ResultColumn> => {
  const operand = expressionOrLabel(expression);
  return located(
    "ResultColumn",
    make<ResultColumn>({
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
