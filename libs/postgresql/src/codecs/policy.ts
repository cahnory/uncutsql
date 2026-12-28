// `CREATE POLICY`, `ALTER POLICY` and `DROP POLICY` (ADR 0061 Decision 12.1). The expressions are
// read by the dialect's own expression codec; the roles by the readers of `GRANT`.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  closeParen,
  comma,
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
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { encodeGrantee, publicOrRole } from "./grant.ts";
import type { Grantee } from "./grant.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** What a policy applies to; `FOR ALL` is the default and is not kept. */
export type PolicyCommand = "DELETE" | "INSERT" | "SELECT" | "UPDATE";

/**
 * `CREATE POLICY name ON [schema.]table [AS PERMISSIVE | RESTRICTIVE] [FOR command] [TO role [, …]]
 * [USING (expression)] [WITH CHECK (expression)]`. `PERMISSIVE` and `FOR ALL` are not kept.
 */
export interface CreatePolicy {
  readonly _tag: "CreatePolicy";
  /** The `WITH CHECK` expression; never with `FOR SELECT` or `FOR DELETE`. */
  readonly check?: Expression;
  readonly command?: PolicyCommand;
  readonly name: string;
  readonly restrictive?: true;
  /** As written, in order; absent without `TO`. */
  readonly roles?: readonly Grantee[];
  readonly schema?: string;
  readonly table: string;
  /** The `USING` expression; never with `FOR INSERT`. */
  readonly using?: Expression;
}

/** `ALTER POLICY name ON table [TO role [, …]] [USING (expression)] [WITH CHECK (expression)]`. */
export interface AlterPolicyChange {
  readonly _tag: "AlterPolicyChange";
  readonly check?: Expression;
  readonly name: string;
  readonly roles?: readonly Grantee[];
  readonly schema?: string;
  readonly table: string;
  readonly using?: Expression;
}

/** `ALTER POLICY name ON table RENAME TO new`. */
export interface AlterPolicyRename {
  readonly _tag: "AlterPolicyRename";
  readonly name: string;
  readonly schema?: string;
  readonly table: string;
  readonly to: string;
}

export type AlterPolicy = AlterPolicyChange | AlterPolicyRename;

/** `DROP POLICY [IF EXISTS] name ON [schema.]table [CASCADE | RESTRICT]`; `RESTRICT` is not kept. */
export interface DropPolicy {
  readonly _tag: "DropPolicy";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly name: string;
  readonly schema?: string;
  readonly table: string;
}

const words = {
  all: keyword("ALL"),
  alter: keyword("ALTER"),
  as: keyword("AS"),
  check: phrase("WITH CHECK"),
  create: keyword("CREATE"),
  drop: keyword("DROP"),
  for: keyword("FOR"),
  ifExists: phrase("IF EXISTS"),
  on: keyword("ON"),
  permissive: keyword("PERMISSIVE"),
  policy: keyword("POLICY"),
  renameTo: phrase("RENAME TO"),
  restrictive: keyword("RESTRICTIVE"),
  to: keyword("TO"),
  using: keyword("USING"),
};

const commands: readonly PolicyCommand[] = ["SELECT", "INSERT", "UPDATE", "DELETE"];
const commandWords = commands.map((command) => [command, keyword(command)] as const);

/** PostgreSQL's messages (`CreatePolicy` and `AlterPolicy`, policy.c), SQLSTATE 42601. */
export const policyMessages = {
  insertUsing: "only WITH CHECK expression allowed for INSERT",
  selectCheck: "WITH CHECK cannot be applied to SELECT or DELETE",
  selectCheckAlter: "only USING expression allowed for SELECT, DELETE",
};

type State = ReturnType<typeof reader>;

const target = (name: string, schema: string | undefined) =>
  schema === undefined ? { name } : { name, schema };

/** The `TO`, `USING` and `WITH CHECK` clauses, in that order, of the two statements that have them. */
const clauses = (names: PostgresNames, expression: Codec<Expression>) => {
  /** `word (expression)`, when `word` is next. */
  const readExpression = (state: State, word: Codec<void>) =>
    Effect.gen(function* () {
      if ((yield* take(state, word)) === undefined) {
        return undefined;
      }
      yield* need(state, openParen);
      const read = yield* need(state, expression);
      yield* need(state, closeParen);
      return read;
    });
  return {
    read: (state: State) =>
      Effect.gen(function* () {
        let roles: Grantee[] | undefined;
        if ((yield* take(state, words.to)) !== undefined) {
          roles = [];
          do {
            roles.push(yield* publicOrRole(names, state));
          } while ((yield* take(state, comma)) !== undefined);
        }
        const usingAt = state.cursor;
        const using = yield* readExpression(state, words.using);
        const checkAt = state.cursor;
        const check = yield* readExpression(state, words.check);
        return { check, checkAt, roles, using, usingAt };
      }),
    write: (value: {
      readonly check?: Expression;
      readonly roles?: readonly Grantee[];
      readonly using?: Expression;
    }) =>
      Effect.gen(function* () {
        const parts: string[] = [];
        if (value.roles !== undefined) {
          if (!Array.isArray(value.roles) || value.roles.length === 0) {
            return yield* encodeError("A policy's TO clause names at least one role");
          }
          const written: string[] = [];
          for (const role of value.roles) {
            written.push(yield* encodeGrantee(names, role));
          }
          parts.push(`TO ${written.join(", ")}`);
        }
        if (value.using !== undefined) {
          parts.push(`USING (${yield* expression.encode(value.using)})`);
        }
        if (value.check !== undefined) {
          parts.push(`WITH CHECK (${yield* expression.encode(value.check)})`);
        }
        return parts;
      }),
  };
};

/** Builds `CREATE POLICY`. */
export const createPolicyRule = (
  names: PostgresNames,
  expression: Codec<Expression>,
): Codec<CreatePolicy> => {
  const shared = clauses(names, expression);
  return located(
    "CreatePolicy",
    make<CreatePolicy>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.policy)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE POLICY"));
          }
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          const relation = yield* decodeQualifiedName(names, state);
          let restrictive = false;
          if ((yield* take(state, words.as)) !== undefined) {
            if ((yield* take(state, words.restrictive)) !== undefined) {
              restrictive = true;
            } else if ((yield* take(state, words.permissive)) === undefined) {
              return yield* rejectAt(state.cursor, "PERMISSIVE or RESTRICTIVE");
            }
          }
          let command: PolicyCommand | undefined;
          if ((yield* take(state, words.for)) !== undefined) {
            if ((yield* take(state, words.all)) === undefined) {
              for (const [candidate, word] of commandWords) {
                if (command === undefined && (yield* take(state, word)) !== undefined) {
                  command = candidate;
                }
              }
              if (command === undefined) {
                return yield* rejectAt(state.cursor, "ALL, SELECT, INSERT, UPDATE or DELETE");
              }
            }
          }
          const read = yield* shared.read(state);
          if (command === "INSERT" && read.using !== undefined) {
            return yield* rejectAt(read.usingAt, policyMessages.insertUsing);
          }
          if ((command === "SELECT" || command === "DELETE") && read.check !== undefined) {
            return yield* rejectAt(read.checkAt, policyMessages.selectCheck);
          }
          return finish(state, {
            _tag: "CreatePolicy" as const,
            ...(read.check === undefined ? {} : { check: read.check }),
            ...(command === undefined ? {} : { command }),
            name,
            ...(restrictive ? { restrictive: true as const } : {}),
            ...(read.roles === undefined ? {} : { roles: read.roles }),
            ...(relation.schema === undefined ? {} : { schema: relation.schema }),
            table: relation.name,
            ...(read.using === undefined ? {} : { using: read.using }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.command !== undefined && !commands.includes(value.command)) {
            return yield* encodeError("A policy's command is SELECT, INSERT, UPDATE or DELETE");
          }
          if (value.restrictive !== undefined && value.restrictive !== true) {
            return yield* encodeError("A policy's restrictive flag is true when present");
          }
          if (value.command === "INSERT" && value.using !== undefined) {
            return yield* encodeError(policyMessages.insertUsing);
          }
          if (
            (value.command === "SELECT" || value.command === "DELETE") &&
            value.check !== undefined
          ) {
            return yield* encodeError(policyMessages.selectCheck);
          }
          const parts = [
            `CREATE POLICY ${yield* names.columnId.encode(value.name)} ON ${yield* encodeQualifiedName(names, target(value.table, value.schema))}`,
          ];
          if (value.restrictive === true) {
            parts.push("AS RESTRICTIVE");
          }
          if (value.command !== undefined) {
            parts.push(`FOR ${value.command}`);
          }
          parts.push(...(yield* shared.write(value)));
          return parts.join(" ");
        }),
    }),
  );
};

/** Builds `ALTER POLICY`, with `RENAME TO` or the clauses that change it. */
export const alterPolicyRule = (
  names: PostgresNames,
  expression: Codec<Expression>,
): Codec<AlterPolicy> => {
  const shared = clauses(names, expression);
  return located(
    "AlterPolicy",
    make<AlterPolicy>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.policy)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER POLICY"));
          }
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          const relation = yield* decodeQualifiedName(names, state);
          const on = {
            name,
            ...(relation.schema === undefined ? {} : { schema: relation.schema }),
            table: relation.name,
          };
          if ((yield* take(state, words.renameTo)) !== undefined) {
            return finish(state, {
              _tag: "AlterPolicyRename" as const,
              ...on,
              to: yield* need(state, names.columnId),
            });
          }
          const read = yield* shared.read(state);
          return finish(state, {
            _tag: "AlterPolicyChange" as const,
            ...(read.check === undefined ? {} : { check: read.check }),
            ...on,
            ...(read.roles === undefined ? {} : { roles: read.roles }),
            ...(read.using === undefined ? {} : { using: read.using }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER POLICY ${yield* names.columnId.encode(value.name)} ON ${yield* encodeQualifiedName(names, target(value.table, value.schema))}`;
          if (value._tag === "AlterPolicyRename") {
            return `${head} RENAME TO ${yield* names.columnId.encode(value.to)}`;
          }
          return [head, ...(yield* shared.write(value))].join(" ");
        }),
    }),
  );
};

/** Builds `DROP POLICY`. */
export const dropPolicyRule = (names: PostgresNames): Codec<DropPolicy> =>
  located(
    "DropPolicy",
    make<DropPolicy>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.policy)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP POLICY"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          const relation = yield* decodeQualifiedName(names, state);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropPolicy" as const,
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
            return yield* encodeError("A policy drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("A policy drop's cascade flag is true when present");
          }
          return `DROP POLICY ${value.ifExists === true ? "IF EXISTS " : ""}${yield* names.columnId.encode(value.name)} ON ${yield* encodeQualifiedName(names, target(value.table, value.schema))}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
