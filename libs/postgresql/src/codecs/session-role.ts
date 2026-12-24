// `SET ROLE`, `RESET ROLE`, `SET SESSION AUTHORIZATION` and `RESET SESSION AUTHORIZATION` (ADR
// 0074 Decision 12), as PostgreSQL 18's `VariableSetStmt` and `VariableResetStmt`. Every other
// `SET` and `RESET` is an operational statement, refused by name.
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError } from "@uncutsql/codec";

import { isKeyword, tokensAt } from "./alter-table.ts";
import { finish, need, peek, phrase, reader, tagged, take } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, operator, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { UnsupportedStatementError } from "./unsupported-statement.ts";

/** How long a switch lasts, as written; without it, as `SESSION`. */
export type RoleSwitchScope = "LOCAL" | "SESSION";

/** `SET [SESSION | LOCAL] ROLE { name | 'name' | NONE }`. */
export interface SetRole {
  readonly _tag: "SetRole";
  /** Absent for `NONE`, which PostgreSQL also reads from `none` as a name or a string. */
  readonly role?: string;
  readonly scope?: RoleSwitchScope;
}

/** `SET [SESSION | LOCAL] SESSION AUTHORIZATION { name | 'name' | DEFAULT }`. */
export interface SetSessionAuthorization {
  readonly _tag: "SetSessionAuthorization";
  /** Absent for `DEFAULT`. */
  readonly role?: string;
  readonly scope?: RoleSwitchScope;
}

/** `RESET ROLE`. */
export interface ResetRole {
  readonly _tag: "ResetRole";
}

/** `RESET SESSION AUTHORIZATION`. */
export interface ResetSessionAuthorization {
  readonly _tag: "ResetSessionAuthorization";
}

export type SetRoleStatement = SetRole | SetSessionAuthorization;
export type ResetRoleStatement = ResetRole | ResetSessionAuthorization;

const words = {
  default: keyword("DEFAULT"),
  local: keyword("LOCAL"),
  none: keyword("NONE"),
  reset: keyword("RESET"),
  role: keyword("ROLE"),
  session: keyword("SESSION"),
  sessionAuthorization: phrase("SESSION AUTHORIZATION"),
  set: keyword("SET"),
  to: keyword("TO"),
};
const equals = operator("=");

/** The refusal of the statement that starts at `start`, naming it. */
const refuse = (start: Cursor, subject: string) =>
  Effect.fail(
    new UnsupportedStatementError(
      {
        committed: true,
        expected: ["ROLE or SESSION AUTHORIZATION"],
        offset: start.offset,
        source: start.source,
      },
      subject,
    ),
  );

/** Refuses another `SET` or `RESET`, naming the word after `verb` where there is one. */
const rejectOther = (start: Cursor, state: Reader, verb: "RESET" | "SET") =>
  Effect.gen(function* () {
    const [token] = yield* tokensAt(state.cursor, 1);
    const named = token !== undefined && isKeyword(token) ? ` ${token}` : "";
    return yield* refuse(start, `The ${verb}${named} statement`);
  });

/** PostgreSQL's `NonReservedWord_or_Sconst`: any name but a reserved word, or a string. */
const readRoleName = (names: PostgresNames, state: Reader, expected: string) =>
  Effect.gen(function* () {
    const found =
      (yield* take(state, stringValue)) ??
      (yield* take(state, names.columnId)) ??
      (yield* take(state, names.typeFunctionName));
    return found === undefined || found.value === ""
      ? yield* rejectAt(state.cursor, expected)
      : found.value;
  });

const encodeScope = (scope: unknown): Effect.Effect<readonly string[], EncodeError> =>
  scope === undefined
    ? Effect.succeed(["SET"])
    : scope === "LOCAL" || scope === "SESSION"
      ? Effect.succeed(["SET", scope])
      : encodeError(`Unknown SET scope ${String(scope)}`);

/** Builds `SET ROLE` and `SET SESSION AUTHORIZATION`. */
export const setRoleRule = (names: PostgresNames): Codec<SetRoleStatement> =>
  tagged(
    make<SetRoleStatement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.set)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "SET"));
          }
          // `SESSION` is the scope unless it starts `SESSION AUTHORIZATION`.
          const scope =
            (yield* take(state, words.local)) !== undefined
              ? ("LOCAL" as const)
              : !(yield* peek(state, words.sessionAuthorization)) &&
                  (yield* take(state, words.session)) !== undefined
                ? ("SESSION" as const)
                : undefined;
          const scoped = scope === undefined ? {} : { scope };
          if ((yield* take(state, words.sessionAuthorization)) !== undefined) {
            if ((yield* take(state, words.default)) !== undefined) {
              return finish(state, { _tag: "SetSessionAuthorization" as const, ...scoped });
            }
            const role = yield* readRoleName(names, state, "a role name or DEFAULT");
            return finish(state, { _tag: "SetSessionAuthorization" as const, ...scoped, role });
          }
          if ((yield* take(state, words.role)) === undefined) {
            return yield* rejectOther(cursor, state, "SET");
          }
          // `SET role TO x` and `SET role = x` set the parameter `role`.
          if ((yield* peek(state, words.to)) || (yield* peek(state, equals))) {
            return yield* refuse(cursor, "The SET role TO statement");
          }
          const role = yield* readRoleName(names, state, "a role name or NONE");
          return finish(state, {
            _tag: "SetRole" as const,
            ...scoped,
            ...(role === "none" ? {} : { role }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const start = yield* encodeScope(value.scope);
          const role =
            value.role === undefined ? undefined : yield* names.columnId.encode(value.role);
          switch (value._tag) {
            case "SetRole":
              if (value.role === "none") {
                return yield* encodeError("SET ROLE none is SET ROLE NONE: leave the role out");
              }
              return [...start, "ROLE", role ?? "NONE"].join(" ");
            case "SetSessionAuthorization":
              return [...start, "SESSION AUTHORIZATION", role ?? "DEFAULT"].join(" ");
            default:
              return yield* encodeError(
                `Unknown SET statement ${String((value as { _tag?: unknown })._tag)}`,
              );
          }
        }),
    }),
  );

/** Builds `RESET ROLE` and `RESET SESSION AUTHORIZATION`. */
export const resetRoleRule = (): Codec<ResetRoleStatement> =>
  tagged(
    make<ResetRoleStatement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* need(state, words.reset);
          if ((yield* take(state, words.role)) !== undefined) {
            return finish(state, { _tag: "ResetRole" as const });
          }
          if ((yield* take(state, words.sessionAuthorization)) !== undefined) {
            return finish(state, { _tag: "ResetSessionAuthorization" as const });
          }
          return yield* rejectOther(cursor, state, "RESET");
        }),
      encode: (value) =>
        value._tag === "ResetRole"
          ? Effect.succeed("RESET ROLE")
          : value._tag === "ResetSessionAuthorization"
            ? Effect.succeed("RESET SESSION AUTHORIZATION")
            : encodeError(`Unknown RESET statement ${String((value as { _tag?: unknown })._tag)}`),
    }),
  );
