import { Effect } from "effect";

import { attempt, encodeError, located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read, SourceNode } from "@uncutsql/codec";

import { finish, need, peek, reader, take, unsupported } from "../create-table/clauses.ts";
import type { Expression } from "../expression/types.ts";
import type { MysqlNames } from "../lexical.ts";
import type { MysqlSyntax } from "../syntax.ts";
import type { ResultColumn } from "./types.ts";

/** The codecs a result column is built from. */
export interface ResultColumnRules {
  readonly expression: Codec<Expression>;
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/**
 * MySQL names a result column without alias after its source text (`a+1`), which formatting
 * would change, and records that name in the view definition. Only column references keep their
 * name without an alias.
 */
const unaliased = unsupported(
  "an expression column without AS alias (the server names it after its source text)",
);

/**
 * `[db.]table.*` read without committing: the qualifier parts when the star follows them. The
 * names are tried before the expression, which leaves `t.*` to the result column.
 */
const decodeTableStar = (
  dot: Codec<void>,
  star: Codec<void>,
  names: MysqlNames,
  cursor: Cursor,
): Effect.Effect<Read<readonly string[]> | undefined, ParseError> =>
  Effect.gen(function* () {
    const parts: string[] = [];
    // Source-map only: the qualifier keeps its Identifier nodes.
    const nodes: SourceNode[] = [];
    let next = cursor;
    while (parts.length < 2) {
      const part = yield* attempt(
        parts.length === 0 ? names.identifier : names.memberIdentifier,
        next,
      );
      const separator = part && (yield* attempt(dot, part.next));
      if (part === undefined || separator === undefined) {
        return undefined;
      }
      parts.push(part.value);
      nodes.push(...part.nodes);
      const found = yield* attempt(star, separator.next);
      if (found !== undefined) {
        return read(parts, found.next, nodes);
      }
      next = separator.next;
    }
    return undefined;
  });

/**
 * Builds one result column: `*`, `table.*` or `expr [[AS] alias]`. `db.table.*`, string aliases
 * and an expression other than a column reference without alias are committed errors.
 */
export const resultColumnRule = ({
  expression,
  names,
  syntax: { dot, keyword, operator, rejectAt, stringValue },
}: ResultColumnRules): Codec<ResultColumn> => {
  const star = operator("*");
  const as = keyword("AS");
  return located(
    "ResultColumn",
    make<ResultColumn>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, star)) !== undefined) {
            return finish(state, { _tag: "AllColumns" as const });
          }
          const tableStar = yield* decodeTableStar(dot, star, names, cursor);
          if (tableStar !== undefined) {
            const [table, other] = tableStar.value;
            if (other !== undefined || table === undefined) {
              return yield* rejectAt(cursor, unsupported("db.table.*"));
            }
            return read({ _tag: "AllColumns" as const, table }, tableStar.next, tableStar.nodes);
          }
          const value = yield* take(state, expression);
          if (value === undefined) {
            return yield* Effect.fail(parseError(cursor, "a result column"));
          }
          const hasAs = (yield* take(state, as)) !== undefined;
          if (yield* peek(state, stringValue)) {
            return yield* rejectAt(state.cursor, unsupported("a string alias"));
          }
          const alias = hasAs
            ? yield* need(state, names.identifier)
            : (yield* take(state, names.identifier))?.value;
          if (alias === undefined && value.value._tag !== "ColumnReference") {
            return yield* rejectAt(cursor, unaliased);
          }
          return finish(state, {
            _tag: "ExpressionColumn" as const,
            ...(alias === undefined ? {} : { alias }),
            expression: value.value,
          });
        }),
      encode: (column) =>
        Effect.gen(function* () {
          if (typeof column !== "object" || column === null) {
            return yield* encodeError("A result column must be an object");
          }
          switch (column._tag) {
            case "AllColumns":
              return column.table === undefined
                ? "*"
                : `${yield* names.identifier.encode(column.table)}.*`;
            case "ExpressionColumn": {
              const value = yield* expression.encode(column.expression);
              if (column.alias !== undefined) {
                return `${value} AS ${yield* names.identifier.encode(column.alias)}`;
              }
              return column.expression?._tag === "ColumnReference"
                ? value
                : yield* encodeError(
                    "An expression column needs an alias: the server names it after its source text",
                  );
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
