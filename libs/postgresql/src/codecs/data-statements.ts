// The data statements of migrations (ADR 0046 Decision 1): UPDATE, DELETE, TRUNCATE, the VALUES and
// ON CONFLICT parts of INSERT, and the refusal of DO. Only the written forms are read; their
// variants are committed "not supported yet" errors.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import {
  closeParen,
  columnList,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword, operator } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { FromItem } from "./query/types.ts";

/** `DEFAULT` where a value is written: a `VALUES` cell or the right side of an assignment. */
export interface DefaultValue {
  readonly _tag: "DefaultValue";
}

/** A written value: an expression, or `DEFAULT`. */
export type Value = DefaultValue | Expression;

/** `column = value`. */
export interface Assignment {
  readonly column: string;
  readonly value: Value;
}

/**
 * `ON CONFLICT [(column, …) [WHERE predicate]] DO NOTHING | DO UPDATE SET … [WHERE condition]`.
 * `update` is absent for `DO NOTHING`; `DO UPDATE` always has a target.
 */
export interface OnConflict {
  readonly target?: {
    /** At least one column. */
    readonly columns: readonly string[];
    readonly where?: Expression;
  };
  readonly update?: {
    /** At least one assignment. */
    readonly assignments: readonly Assignment[];
    readonly where?: Expression;
  };
}

/** `UPDATE [ONLY] [schema.]name [[AS] alias] SET column = value, … [FROM item] [WHERE condition]`. */
export interface Update {
  readonly _tag: "Update";
  readonly alias?: string;
  /** At least one assignment. */
  readonly assignments: readonly Assignment[];
  readonly from?: FromItem;
  readonly name: string;
  readonly only?: true;
  readonly schema?: string;
  readonly where?: Expression;
}

/** `DELETE FROM [ONLY] [schema.]name [[AS] alias] [USING item] [WHERE condition]`. */
export interface Delete {
  readonly _tag: "Delete";
  readonly alias?: string;
  readonly name: string;
  readonly only?: true;
  readonly schema?: string;
  readonly using?: FromItem;
  readonly where?: Expression;
}

/**
 * `TRUNCATE [TABLE] [ONLY] name [*] [, …] [RESTART IDENTITY | CONTINUE IDENTITY] [CASCADE | RESTRICT]`.
 * The noise and the defaults are not kept: `TABLE`, `*`, `CONTINUE IDENTITY` and `RESTRICT`.
 */
export interface Truncate {
  readonly _tag: "Truncate";
  readonly cascade?: true;
  readonly restartIdentity?: true;
  /** At least one table. */
  readonly tables: readonly (QualifiedName & { readonly only?: true })[];
}

export const notYet = (what: string): string => `supported syntax (${what} is not supported yet)`;

/** A committed error at the first of `words` that follows, as "not supported yet". */
export const rejectWords = (
  state: Reader,
  statement: string,
  words: readonly string[],
): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    for (const word of words) {
      if (yield* peek(state, keyword(word))) {
        return yield* rejectAt(state.cursor, notYet(`${statement} ${word}`));
      }
    }
  });

const words = {
  as: keyword("AS"),
  cascade: keyword("CASCADE"),
  conflict: keyword("CONFLICT"),
  continueIdentity: phrase("CONTINUE IDENTITY"),
  default: keyword("DEFAULT"),
  delete: keyword("DELETE"),
  doNothing: phrase("DO NOTHING"),
  doUpdate: phrase("DO UPDATE"),
  from: keyword("FROM"),
  on: keyword("ON"),
  only: keyword("ONLY"),
  restartIdentity: phrase("RESTART IDENTITY"),
  restrict: keyword("RESTRICT"),
  set: keyword("SET"),
  table: keyword("TABLE"),
  truncate: keyword("TRUNCATE"),
  update: keyword("UPDATE"),
  using: keyword("USING"),
  values: keyword("VALUES"),
  where: keyword("WHERE"),
};

const equals = operator("=");
const star = operator("*");

/** What the data statements are built from. */
export interface DataRules {
  readonly expression: Codec<Expression>;
  /** The FROM item read after `UPDATE … FROM` and `DELETE … USING`. */
  readonly from: Codec<FromItem>;
  readonly names: PostgresNames;
}

/** `DEFAULT` or an expression. */
export const valueRule = (expression: Codec<Expression>): Codec<Value> =>
  make<Value>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        if ((yield* take(state, words.default)) !== undefined) {
          return finish(state, { _tag: "DefaultValue" as const });
        }
        return finish(state, yield* need(state, expression));
      }),
    encode: (value) =>
      value._tag === "DefaultValue" ? Effect.succeed("DEFAULT") : expression.encode(value),
  });

/** `column = value, …`, at least one. A parenthesized column list is "not supported yet". */
export const assignmentsRule = (
  names: PostgresNames,
  value: Codec<Value>,
): Codec<readonly Assignment[]> =>
  make<readonly Assignment[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const assignments: Assignment[] = [];
        while (true) {
          if (yield* peek(state, openParen)) {
            return yield* rejectAt(state.cursor, notYet("SET (columns) = …"));
          }
          const column = yield* need(state, names.columnId);
          yield* need(state, equals);
          assignments.push({ column, value: yield* need(state, value) });
          if ((yield* take(state, comma)) === undefined) {
            break;
          }
        }
        return finish(state, assignments);
      }),
    encode: (assignments) =>
      Effect.gen(function* () {
        if (assignments.length === 0) {
          return yield* encodeError("Expected at least one assignment");
        }
        const printed: string[] = [];
        for (const { column, value: item } of assignments) {
          printed.push(`${yield* names.columnId.encode(column)} = ${yield* value.encode(item)}`);
        }
        return printed.join(", ");
      }),
  });

/** `VALUES (value, …), …`: the rows of an INSERT. */
export const valuesRule = (value: Codec<Value>): Codec<readonly (readonly Value[])[]> =>
  make<readonly (readonly Value[])[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        yield* need(state, words.values);
        const rows: Value[][] = [];
        do {
          yield* need(state, openParen);
          const row: Value[] = [];
          do {
            row.push(yield* need(state, value));
          } while ((yield* take(state, comma)) !== undefined);
          yield* need(state, closeParen);
          rows.push(row);
        } while ((yield* take(state, comma)) !== undefined);
        return finish(state, rows);
      }),
    encode: (rows) =>
      Effect.gen(function* () {
        if (rows.length === 0 || rows.some((row) => row.length === 0)) {
          return yield* encodeError("Expected at least one value in each row");
        }
        const printed: string[] = [];
        for (const row of rows) {
          const cells: string[] = [];
          for (const cell of row) {
            cells.push(yield* value.encode(cell));
          }
          printed.push(`(${cells.join(", ")})`);
        }
        return `VALUES ${printed.join(", ")}`;
      }),
  });

/** The `ON CONFLICT` clause, read after the `ON`'s key word is peeked by the caller. */
export const onConflictRule = ({
  assignments,
  expression,
  names,
}: {
  readonly assignments: Codec<readonly Assignment[]>;
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
}): Codec<OnConflict> => {
  const columns = columnList(names);
  return make<OnConflict>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        yield* need(state, words.on);
        yield* need(state, words.conflict);
        yield* rejectWords(state, "ON CONFLICT", ["ON"]);
        let target: OnConflict["target"];
        if (yield* peek(state, openParen)) {
          const list = yield* need(state, columns);
          const where =
            (yield* take(state, words.where)) === undefined
              ? undefined
              : yield* need(state, expression);
          target = { columns: list, ...(where === undefined ? {} : { where }) };
        }
        if ((yield* take(state, words.doNothing)) !== undefined) {
          return finish(state, target === undefined ? {} : { target });
        }
        if ((yield* take(state, words.doUpdate)) === undefined) {
          return yield* rejectAt(state.cursor, "DO NOTHING or DO UPDATE");
        }
        if (target === undefined) {
          return yield* rejectAt(state.cursor, "a conflict target before DO UPDATE");
        }
        yield* need(state, words.set);
        const set = yield* need(state, assignments);
        const where =
          (yield* take(state, words.where)) === undefined
            ? undefined
            : yield* need(state, expression);
        return finish(state, {
          target,
          update: { assignments: set, ...(where === undefined ? {} : { where }) },
        });
      }),
    encode: (value) =>
      Effect.gen(function* () {
        let text = "ON CONFLICT";
        if (value.target !== undefined) {
          text += ` ${yield* columns.encode(value.target.columns)}`;
          if (value.target.where !== undefined) {
            text += ` WHERE ${yield* expression.encode(value.target.where)}`;
          }
        }
        if (value.update === undefined) {
          return `${text} DO NOTHING`;
        }
        text += ` DO UPDATE SET ${yield* assignments.encode(value.update.assignments)}`;
        if (value.update.where !== undefined) {
          text += ` WHERE ${yield* expression.encode(value.update.where)}`;
        }
        return text;
      }),
  });
};

/** `[ONLY] [schema.]name [[AS] alias]`, with the key word `stop` ending the name. */
const decodeTarget = (
  names: PostgresNames,
  state: Reader,
  statement: string,
  stop: Codec<void> | undefined,
) =>
  Effect.gen(function* () {
    const only = (yield* take(state, words.only)) !== undefined;
    const target = yield* decodeQualifiedName(names, state);
    if (yield* peek(state, star)) {
      return yield* rejectAt(state.cursor, notYet(`${statement} … *`));
    }
    let alias: string | undefined;
    if (stop === undefined || !(yield* peek(state, stop))) {
      alias =
        (yield* take(state, words.as)) !== undefined
          ? yield* need(state, names.columnId)
          : (yield* take(state, names.columnId))?.value;
    }
    return { ...target, ...(only ? { only: true as const } : {}), ...(alias ? { alias } : {}) };
  });

const encodeTarget = (
  names: PostgresNames,
  value: QualifiedName & { readonly alias?: string; readonly only?: true },
) =>
  Effect.gen(function* () {
    const target = yield* encodeQualifiedName(names, value);
    const alias =
      value.alias === undefined ? "" : ` AS ${yield* names.columnId.encode(value.alias)}`;
    return `${value.only ? "ONLY " : ""}${target}${alias}`;
  });

const optionalWhere = (state: Reader, expression: Codec<Expression>) =>
  Effect.gen(function* () {
    return (yield* take(state, words.where)) === undefined
      ? {}
      : { where: yield* need(state, expression) };
  });

export const updateRule = ({ expression, from, names }: DataRules): Codec<Update> => {
  const assignments = assignmentsRule(names, valueRule(expression));
  return located(
    "Update",
    make<Update>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.update)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "UPDATE"));
          }
          const target = yield* decodeTarget(names, state, "UPDATE", words.set);
          yield* need(state, words.set);
          const set = yield* need(state, assignments);
          const source =
            (yield* take(state, words.from)) === undefined
              ? {}
              : { from: yield* need(state, from) };
          const where = yield* optionalWhere(state, expression);
          yield* rejectWords(state, "UPDATE …", ["RETURNING"]);
          return finish(state, {
            _tag: "Update" as const,
            ...target,
            assignments: set,
            ...source,
            ...where,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          let text = `UPDATE ${yield* encodeTarget(names, value)} SET ${yield* assignments.encode(value.assignments)}`;
          if (value.from !== undefined) {
            text += ` FROM ${yield* from.encode(value.from)}`;
          }
          if (value.where !== undefined) {
            text += ` WHERE ${yield* expression.encode(value.where)}`;
          }
          return text;
        }),
    }),
  );
};

export const deleteRule = ({ expression, from, names }: DataRules): Codec<Delete> =>
  located(
    "Delete",
    make<Delete>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.delete)) === undefined ||
            (yield* take(state, words.from)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DELETE FROM"));
          }
          const target = yield* decodeTarget(names, state, "DELETE FROM", undefined);
          const source =
            (yield* take(state, words.using)) === undefined
              ? {}
              : { using: yield* need(state, from) };
          const where = yield* optionalWhere(state, expression);
          yield* rejectWords(state, "DELETE …", ["RETURNING"]);
          return finish(state, { _tag: "Delete" as const, ...target, ...source, ...where });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          let text = `DELETE FROM ${yield* encodeTarget(names, value)}`;
          if (value.using !== undefined) {
            text += ` USING ${yield* from.encode(value.using)}`;
          }
          if (value.where !== undefined) {
            text += ` WHERE ${yield* expression.encode(value.where)}`;
          }
          return text;
        }),
    }),
  );

export const truncateRule = (names: PostgresNames): Codec<Truncate> =>
  located(
    "Truncate",
    make<Truncate>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.truncate)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "TRUNCATE"));
          }
          yield* take(state, words.table);
          const tables: Truncate["tables"][number][] = [];
          do {
            const only = (yield* take(state, words.only)) !== undefined;
            // PostgreSQL also reads `ONLY (name)`, and `*` only without `ONLY`.
            const parenthesized = only && (yield* take(state, openParen)) !== undefined;
            const table = yield* decodeQualifiedName(names, state);
            if (parenthesized) {
              yield* need(state, closeParen);
            } else if (!only) {
              yield* take(state, star);
            }
            tables.push(only ? { ...table, only: true } : table);
          } while ((yield* take(state, comma)) !== undefined);
          const restart = (yield* take(state, words.restartIdentity)) !== undefined;
          if (!restart) {
            yield* take(state, words.continueIdentity);
          }
          const cascade = (yield* take(state, words.cascade)) !== undefined;
          if (!cascade) {
            yield* take(state, words.restrict);
          }
          return finish(state, {
            _tag: "Truncate" as const,
            tables,
            ...(restart ? { restartIdentity: true as const } : {}),
            ...(cascade ? { cascade: true as const } : {}),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.tables.length === 0) {
            return yield* encodeError("Expected at least one table");
          }
          const printed: string[] = [];
          for (const table of value.tables) {
            printed.push(yield* encodeTarget(names, table));
          }
          const restart = value.restartIdentity ? " RESTART IDENTITY" : "";
          const cascade = value.cascade ? " CASCADE" : "";
          return `TRUNCATE TABLE ${printed.join(", ")}${restart}${cascade}`;
        }),
    }),
  );

/** The message of the `DO` refusal. */
export const doRefusal =
  "supported syntax (DO blocks are not supported yet: their body is PL/pgSQL, so write the statements directly)";
