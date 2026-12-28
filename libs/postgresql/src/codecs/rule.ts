// `CREATE [OR REPLACE] RULE`, `ALTER RULE … RENAME TO` and `DROP RULE` (ADR 0061 Decision 11.1).
// The condition and the actions are read by the dialect's own expression and statement codecs;
// `NOTIFY` by the codec of the statement (`session-commands.ts`).
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  closeParen,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  phrase,
  reader,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { Delete, Update } from "./data-statements.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword, punctuation } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { notifyRule } from "./session-commands.ts";
import type { Notify } from "./session-commands.ts";
import type { Insert, QueryStatement } from "./session-data.ts";

/** An action of a rule: `SELECT`, `INSERT`, `UPDATE`, `DELETE` or `NOTIFY`. */
export type RuleAction = Delete | Insert | Notify | QueryStatement | Update;

export type RuleEvent = "DELETE" | "INSERT" | "SELECT" | "UPDATE";

/**
 * `CREATE [OR REPLACE] RULE name AS ON event TO [schema.]table [WHERE condition] DO [ALSO | INSTEAD]
 * NOTHING | action | (action; …)`. `NOTHING` is no action; `ALSO` is `instead: false`, written
 * `DO ALSO` when printed.
 */
export interface CreateRule {
  readonly _tag: "CreateRule";
  /** In written order; none for `NOTHING`. */
  readonly actions: readonly RuleAction[];
  readonly event: RuleEvent;
  readonly instead: boolean;
  readonly name: string;
  readonly orReplace: boolean;
  readonly schema?: string;
  readonly table: string;
  /** The condition, as written; absent without `WHERE`. */
  readonly where?: Expression;
}

/** `ALTER RULE name ON [schema.]table RENAME TO new`. */
export interface AlterRuleRename {
  readonly _tag: "AlterRuleRename";
  readonly name: string;
  readonly schema?: string;
  readonly table: string;
  readonly to: string;
}

/** `DROP RULE [IF EXISTS] name ON [schema.]table [CASCADE | RESTRICT]`; `RESTRICT` is not kept. */
export interface DropRule {
  readonly _tag: "DropRule";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly name: string;
  readonly schema?: string;
  readonly table: string;
}

/** The codecs `CREATE RULE` is built from. */
export interface CreateRuleRules {
  readonly delete: Codec<Delete>;
  readonly expression: Codec<Expression>;
  readonly insert: Codec<Insert>;
  readonly names: PostgresNames;
  readonly queryStatement: Codec<QueryStatement>;
  readonly update: Codec<Update>;
}

const events: readonly RuleEvent[] = ["SELECT", "INSERT", "UPDATE", "DELETE"];

const words = {
  also: keyword("ALSO"),
  alter: keyword("ALTER"),
  as: keyword("AS"),
  create: keyword("CREATE"),
  do: keyword("DO"),
  drop: keyword("DROP"),
  ifExists: phrase("IF EXISTS"),
  instead: keyword("INSTEAD"),
  nothing: keyword("NOTHING"),
  on: keyword("ON"),
  orReplace: phrase("OR REPLACE"),
  renameTo: phrase("RENAME TO"),
  rule: keyword("RULE"),
  to: keyword("TO"),
  where: keyword("WHERE"),
};

const eventWords = events.map((event) => [event, keyword(event)] as const);
const semicolon = punctuation(";");

const target = (name: string, schema: string | undefined) =>
  schema === undefined ? { name } : { name, schema };

/** Builds `CREATE [OR REPLACE] RULE`. */
export const createRuleRule = ({
  delete: deleteStatement,
  expression,
  insert,
  names,
  queryStatement,
  update,
}: CreateRuleRules): Codec<CreateRule> => {
  const notify = notifyRule(names);
  const readAction = (state: ReturnType<typeof reader>) =>
    Effect.gen(function* () {
      const attempts = [
        notify,
        insert,
        update,
        deleteStatement,
        queryStatement,
      ] as unknown as readonly Codec<RuleAction>[];
      for (const codec of attempts) {
        const found = yield* take(state, codec);
        if (found !== undefined) {
          return found.value;
        }
      }
      return yield* rejectAt(state.cursor, "SELECT, INSERT, UPDATE, DELETE or NOTIFY");
    });
  return located(
    "CreateRule",
    make<CreateRule>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE RULE"));
          }
          const orReplace = (yield* take(state, words.orReplace)) !== undefined;
          if ((yield* take(state, words.rule)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE RULE"));
          }
          const name = yield* need(state, names.columnId);
          yield* need(state, words.as);
          yield* need(state, words.on);
          let event: RuleEvent | undefined;
          for (const [candidate, word] of eventWords) {
            if (event === undefined && (yield* take(state, word)) !== undefined) {
              event = candidate;
            }
          }
          if (event === undefined) {
            return yield* rejectAt(state.cursor, "SELECT, INSERT, UPDATE or DELETE");
          }
          yield* need(state, words.to);
          const relation = yield* decodeQualifiedName(names, state);
          const where =
            (yield* take(state, words.where)) === undefined
              ? undefined
              : yield* need(state, expression);
          yield* need(state, words.do);
          let instead = false;
          if ((yield* take(state, words.instead)) !== undefined) {
            instead = true;
          } else {
            yield* take(state, words.also);
          }
          const actions: RuleAction[] = [];
          if ((yield* take(state, words.nothing)) === undefined) {
            if ((yield* take(state, openParen)) === undefined) {
              actions.push(yield* readAction(state));
            } else {
              // PostgreSQL's `RuleActionMulti` allows empty items and a trailing `;`.
              while ((yield* take(state, closeParen)) === undefined) {
                if ((yield* take(state, semicolon)) !== undefined) {
                  continue;
                }
                actions.push(yield* readAction(state));
                if ((yield* take(state, semicolon)) === undefined) {
                  yield* need(state, closeParen);
                  break;
                }
              }
            }
          }
          return finish(state, {
            _tag: "CreateRule" as const,
            actions,
            event,
            instead,
            name,
            orReplace,
            ...(relation.schema === undefined ? {} : { schema: relation.schema }),
            table: relation.name,
            ...(where === undefined ? {} : { where }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!events.includes(value.event)) {
            return yield* encodeError("A rule's event is SELECT, INSERT, UPDATE or DELETE");
          }
          const parts = [
            `CREATE ${value.orReplace ? "OR REPLACE " : ""}RULE ${yield* names.columnId.encode(value.name)} AS ON ${value.event} TO ${yield* encodeQualifiedName(names, target(value.table, value.schema))}`,
          ];
          if (value.where !== undefined) {
            parts.push(`WHERE ${yield* expression.encode(value.where)}`);
          }
          const written: string[] = [];
          for (const action of value.actions) {
            switch (action._tag) {
              case "Delete":
                written.push(yield* deleteStatement.encode(action));
                break;
              case "Insert":
                written.push(yield* insert.encode(action));
                break;
              case "Notify":
                written.push(yield* notify.encode(action));
                break;
              case "QueryStatement":
                written.push(yield* queryStatement.encode(action));
                break;
              case "Update":
                written.push(yield* update.encode(action));
                break;
            }
          }
          const body =
            written.length === 0
              ? "NOTHING"
              : written.length === 1
                ? written[0]!
                : `(${written.join("; ")})`;
          parts.push(`DO ${value.instead ? "INSTEAD" : "ALSO"} ${body}`);
          return parts.join(" ");
        }),
    }),
  );
};

/** Builds `ALTER RULE … RENAME TO`. */
export const alterRuleRule = (names: PostgresNames): Codec<AlterRuleRename> =>
  located(
    "AlterRuleRename",
    make<AlterRuleRename>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.rule)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER RULE"));
          }
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          const relation = yield* decodeQualifiedName(names, state);
          yield* need(state, words.renameTo);
          return finish(state, {
            _tag: "AlterRuleRename" as const,
            name,
            ...(relation.schema === undefined ? {} : { schema: relation.schema }),
            table: relation.name,
            to: yield* need(state, names.columnId),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return `ALTER RULE ${yield* names.columnId.encode(value.name)} ON ${yield* encodeQualifiedName(names, target(value.table, value.schema))} RENAME TO ${yield* names.columnId.encode(value.to)}`;
        }),
    }),
  );

/** Builds `DROP RULE`. */
export const dropRuleRule = (names: PostgresNames): Codec<DropRule> =>
  located(
    "DropRule",
    make<DropRule>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.rule)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP RULE"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          const relation = yield* decodeQualifiedName(names, state);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropRule" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            name,
            ...(relation.schema === undefined ? {} : { schema: relation.schema }),
            table: relation.name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A rule drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("A rule drop's cascade flag is true when present");
          }
          return `DROP RULE ${value.ifExists === true ? "IF EXISTS " : ""}${yield* names.columnId.encode(value.name)} ON ${yield* encodeQualifiedName(names, target(value.table, value.schema))}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
