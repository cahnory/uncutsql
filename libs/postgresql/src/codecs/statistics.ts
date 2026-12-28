// `CREATE STATISTICS`, `ALTER STATISTICS` and `DROP STATISTICS` (ADR 0061 Decision 14.2). The
// expressions are read by the dialect's own expression codec.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  decodeRelationExpr,
  dot,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  statisticsTarget,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import { bareTerm } from "./expression/bare-term.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** The kinds `CREATE STATISTICS` names (`statscmds.c`). */
export type StatisticsKind = "dependencies" | "mcv" | "ndistinct";

export const statisticsKinds: readonly StatisticsKind[] = ["ndistinct", "dependencies", "mcv"];

/** A column of the table, bare. */
export interface StatisticsColumn {
  readonly _tag: "StatisticsColumn";
  readonly column: string;
}

/** An expression: in parentheses, or bare when it is a `func_expr_windowless`. */
export interface StatisticsExpression {
  readonly _tag: "StatisticsExpression";
  readonly expression: Expression;
}

export type StatisticsTerm = StatisticsColumn | StatisticsExpression;

/**
 * `CREATE STATISTICS [IF NOT EXISTS] [[schema.]name] [(kind [, …])] ON term [, …] FROM [ONLY]
 * table`. The table is a plain name: `ONLY`, `*` and an alias have no effect and are not kept
 * (PostgreSQL ignores the alias, and reads qualified columns through the table's own name).
 */
export interface CreateStatistics {
  readonly _tag: "CreateStatistics";
  readonly ifNotExists?: true;
  /** The kinds as written; absent without a list. */
  readonly kinds?: readonly StatisticsKind[];
  readonly name?: string;
  readonly schema?: string;
  readonly table: string;
  readonly tableSchema?: string;
  /** As written, in order; at least one. */
  readonly terms: readonly StatisticsTerm[];
}

interface StatisticsName {
  readonly name: string;
  readonly schema?: string;
}

/** `ALTER STATISTICS name OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterStatisticsOwner extends StatisticsName {
  readonly _tag: "AlterStatisticsOwner";
  readonly role: string;
}

/** `ALTER STATISTICS name RENAME TO new`. */
export interface AlterStatisticsRename extends StatisticsName {
  readonly _tag: "AlterStatisticsRename";
  readonly to: string;
}

/** `ALTER STATISTICS name SET SCHEMA schema`. */
export interface AlterStatisticsSetSchema extends StatisticsName {
  readonly _tag: "AlterStatisticsSetSchema";
  readonly target: string;
}

/**
 * `ALTER STATISTICS [IF EXISTS] name SET STATISTICS target | DEFAULT`; `target` is the canonical
 * text of a signed integer of 32 bits and is absent for `DEFAULT`.
 */
export interface AlterStatisticsSetTarget extends StatisticsName {
  readonly _tag: "AlterStatisticsSetTarget";
  readonly ifExists?: true;
  readonly target?: string;
}

export type AlterStatistics =
  | AlterStatisticsOwner
  | AlterStatisticsRename
  | AlterStatisticsSetSchema
  | AlterStatisticsSetTarget;

/** `DROP STATISTICS [IF EXISTS] name [, …] [CASCADE | RESTRICT]`; `RESTRICT` is not kept. */
export interface DropStatistics {
  readonly _tag: "DropStatistics";
  readonly cascade?: true;
  readonly ifExists?: true;
  /** At least one. */
  readonly names: readonly StatisticsName[];
}

const words = {
  alter: keyword("ALTER"),
  create: keyword("CREATE"),
  defaultWord: keyword("DEFAULT"),
  drop: keyword("DROP"),
  from: keyword("FROM"),
  ifExists: phrase("IF EXISTS"),
  ifNotExists: phrase("IF NOT EXISTS"),
  on: keyword("ON"),
  ownerTo: phrase("OWNER TO"),
  renameTo: phrase("RENAME TO"),
  setSchema: phrase("SET SCHEMA"),
  setStatistics: phrase("SET STATISTICS"),
  statistics: keyword("STATISTICS"),
};

/** PostgreSQL's message for a kind it does not know (`CreateStatistics`, statscmds.c), 42601. */
const unknownKindMessage = (kind: string): string =>
  `unrecognized statistics kind ${JSON.stringify(kind)}`;

const target = (name: string, schema: string | undefined) =>
  schema === undefined ? { name } : { name, schema };

const encodeStatisticsName = (names: PostgresNames, value: StatisticsName) =>
  encodeQualifiedName(names, target(value.name, value.schema));

/** Builds `CREATE STATISTICS`. */
export const createStatisticsRule = (
  names: PostgresNames,
  expression: Codec<Expression>,
): Codec<CreateStatistics> =>
  located(
    "CreateStatistics",
    make<CreateStatistics>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.statistics)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE STATISTICS"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          let given: { readonly name: string; readonly schema?: string } | undefined;
          if (!(yield* peek(state, words.on)) && !(yield* peek(state, openParen))) {
            given = yield* decodeQualifiedName(names, state);
          }
          let kinds: StatisticsKind[] | undefined;
          if ((yield* take(state, openParen)) !== undefined) {
            kinds = [];
            do {
              const at = state.cursor;
              const kind = yield* need(state, names.columnId);
              if (!(statisticsKinds as readonly string[]).includes(kind)) {
                return yield* rejectAt(at, unknownKindMessage(kind));
              }
              kinds.push(kind as StatisticsKind);
            } while ((yield* take(state, comma)) !== undefined);
            yield* need(state, closeParen);
          }
          yield* need(state, words.on);
          const terms: StatisticsTerm[] = [];
          do {
            if ((yield* take(state, openParen)) !== undefined) {
              const read = yield* need(state, expression);
              yield* need(state, closeParen);
              terms.push({ _tag: "StatisticsExpression", expression: read });
              continue;
            }
            const at = state.cursor;
            const count = state.nodes.length;
            const column = yield* take(state, names.columnId);
            if (
              column !== undefined &&
              !(yield* peek(state, openParen)) &&
              !(yield* peek(state, dot))
            ) {
              terms.push({ _tag: "StatisticsColumn", column: column.value });
              continue;
            }
            // A `func_expr_windowless` written without parentheses around it (`stats_param`).
            state.cursor = at;
            state.nodes.length = count;
            const call = yield* need(state, expression);
            if (call._tag === "ColumnReference" || !bareTerm(call)) {
              return yield* rejectAt(
                at,
                "a column, a function call or an expression in parentheses",
              );
            }
            terms.push({ _tag: "StatisticsExpression", expression: call });
          } while ((yield* take(state, comma)) !== undefined);
          yield* need(state, words.from);
          const relation = yield* decodeRelationExpr(state, decodeQualifiedName(names, state));
          return finish(state, {
            _tag: "CreateStatistics" as const,
            ...(ifNotExists ? { ifNotExists: true as const } : {}),
            ...(kinds === undefined ? {} : { kinds }),
            ...(given === undefined ? {} : { name: given.name }),
            ...(given?.schema === undefined ? {} : { schema: given.schema }),
            table: relation.value.name,
            ...(relation.value.schema === undefined ? {} : { tableSchema: relation.value.schema }),
            terms,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.ifNotExists !== undefined && value.ifNotExists !== true) {
            return yield* encodeError(
              "A statistics object's ifNotExists flag is true when present",
            );
          }
          if (value.name === undefined && value.schema !== undefined) {
            return yield* encodeError("Statistics with a schema need a name");
          }
          if (!Array.isArray(value.terms) || value.terms.length === 0) {
            return yield* encodeError("Statistics need at least one column or expression");
          }
          const parts = ["CREATE STATISTICS"];
          if (value.ifNotExists === true) {
            parts.push("IF NOT EXISTS");
          }
          if (value.name !== undefined) {
            parts.push(yield* encodeStatisticsName(names, target(value.name, value.schema)));
          }
          if (value.kinds !== undefined) {
            if (
              !Array.isArray(value.kinds) ||
              value.kinds.length === 0 ||
              value.kinds.some((kind) => !statisticsKinds.includes(kind))
            ) {
              return yield* encodeError("Statistics kinds are ndistinct, dependencies or mcv");
            }
            parts.push(`(${value.kinds.join(", ")})`);
          }
          const terms: string[] = [];
          for (const term of value.terms) {
            terms.push(
              term._tag === "StatisticsColumn"
                ? yield* names.columnId.encode(term.column)
                : term.expression._tag !== "ColumnReference" && bareTerm(term.expression)
                  ? yield* expression.encode(term.expression)
                  : `(${yield* expression.encode(term.expression)})`,
            );
          }
          parts.push(
            `ON ${terms.join(", ")} FROM ${yield* encodeQualifiedName(names, target(value.table, value.tableSchema))}`,
          );
          return parts.join(" ");
        }),
    }),
  );

/** Builds `ALTER STATISTICS`. */
export const alterStatisticsRule = (names: PostgresNames): Codec<AlterStatistics> =>
  located(
    "AlterStatistics",
    make<AlterStatistics>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.statistics)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER STATISTICS"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const found = yield* decodeQualifiedName(names, state);
          const on = target(found.name, found.schema);
          if (!ifExists) {
            if ((yield* take(state, words.renameTo)) !== undefined) {
              return finish(state, {
                _tag: "AlterStatisticsRename" as const,
                ...on,
                to: yield* need(state, names.columnId),
              });
            }
            if ((yield* take(state, words.setSchema)) !== undefined) {
              return finish(state, {
                _tag: "AlterStatisticsSetSchema" as const,
                ...on,
                target: yield* need(state, names.columnId),
              });
            }
            if ((yield* take(state, words.ownerTo)) !== undefined) {
              return finish(state, {
                _tag: "AlterStatisticsOwner" as const,
                ...on,
                role: yield* roleSpec(names, state),
              });
            }
          }
          if ((yield* take(state, words.setStatistics)) === undefined) {
            return yield* rejectAt(
              state.cursor,
              ifExists ? "SET STATISTICS" : "RENAME TO, SET SCHEMA, OWNER TO or SET STATISTICS",
            );
          }
          const level =
            (yield* take(state, words.defaultWord)) === undefined
              ? yield* need(state, statisticsTarget)
              : undefined;
          return finish(state, {
            _tag: "AlterStatisticsSetTarget" as const,
            ...(ifExists ? { ifExists: true as const } : {}),
            ...on,
            ...(level === undefined ? {} : { target: level }),
          });
        }),
      encode: (value): Effect.Effect<string, EncodeError> =>
        Effect.gen(function* () {
          const head = `ALTER STATISTICS ${value._tag === "AlterStatisticsSetTarget" && value.ifExists === true ? "IF EXISTS " : ""}${yield* encodeStatisticsName(names, value)}`;
          switch (value._tag) {
            case "AlterStatisticsOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
            case "AlterStatisticsRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.to)}`;
            case "AlterStatisticsSetSchema":
              return `${head} SET SCHEMA ${yield* names.columnId.encode(value.target)}`;
            case "AlterStatisticsSetTarget":
              return `${head} SET STATISTICS ${value.target === undefined ? "DEFAULT" : yield* statisticsTarget.encode(value.target)}`;
          }
        }),
    }),
  );

/** Builds `DROP STATISTICS`. */
export const dropStatisticsRule = (names: PostgresNames): Codec<DropStatistics> =>
  located(
    "DropStatistics",
    make<DropStatistics>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.statistics)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP STATISTICS"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const list: StatisticsName[] = [];
          do {
            const found = yield* decodeQualifiedName(names, state);
            list.push(target(found.name, found.schema));
          } while ((yield* take(state, comma)) !== undefined);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropStatistics" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            names: list,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A statistics drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("A statistics drop's cascade flag is true when present");
          }
          if (!Array.isArray(value.names) || value.names.length === 0) {
            return yield* encodeError("A statistics drop names at least one object");
          }
          const written = yield* Effect.forEach(value.names, (item) =>
            encodeStatisticsName(names, item),
          );
          return `DROP STATISTICS ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
