// `ALTER DEFAULT PRIVILEGES` (ADR 0074 Decision 6.1), as PostgreSQL 18's
// `AlterDefaultPrivilegesStmt`. Its privileges, grantees and drop behavior are those of `GRANT`.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError } from "@uncutsql/codec";

import {
  comma,
  finish,
  need,
  phrase,
  reader,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { encodeGrantees, encodePrivileges, readPrivileges, statementGrantees } from "./grant.ts";
import type { GrantPrivileges, RevokePrivileges } from "./grant.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { encodeRoles, roleList } from "./role.ts";

/** `FOR {ROLE | USER} role, …` or `IN SCHEMA name, …`. */
export type DefaultPrivilegesClause =
  | { readonly _tag: "ForRoles"; readonly roles: readonly string[] }
  | { readonly _tag: "InSchemas"; readonly schemas: readonly string[] };

/** What follows `ON`; `ROUTINES` is read as `FUNCTIONS`. */
export type DefaultPrivilegesTarget =
  | "FUNCTIONS"
  | "LARGE OBJECTS"
  | "SCHEMAS"
  | "SEQUENCES"
  | "TABLES"
  | "TYPES";

/** The `GRANT` or `REVOKE` of the statement, without the object it names. */
export type DefaultPrivilegesAction =
  | Omit<GrantPrivileges, "grantedBy" | "target">
  | Omit<RevokePrivileges, "grantedBy" | "target">;

/**
 * `ALTER DEFAULT PRIVILEGES [clause …] {GRANT … ON target TO … | REVOKE … ON target FROM …}`. The
 * clauses are as written: PostgreSQL takes them in any order and refuses a repeated one when it
 * runs the statement.
 */
export interface AlterDefaultPrivileges {
  readonly _tag: "AlterDefaultPrivileges";
  readonly action: DefaultPrivilegesAction;
  readonly clauses: readonly DefaultPrivilegesClause[];
  readonly objects: DefaultPrivilegesTarget;
}

const words = {
  alter: phrase("ALTER DEFAULT PRIVILEGES"),
  forRole: phrase("FOR ROLE"),
  forUser: phrase("FOR USER"),
  from: keyword("FROM"),
  grant: keyword("GRANT"),
  grantOption: phrase("WITH GRANT OPTION"),
  grantOptionFor: phrase("GRANT OPTION FOR"),
  inSchema: phrase("IN SCHEMA"),
  on: keyword("ON"),
  revoke: keyword("REVOKE"),
  to: keyword("TO"),
};

const targets = (
  ["TABLES", "SEQUENCES", "FUNCTIONS", "ROUTINES", "TYPES", "SCHEMAS", "LARGE OBJECTS"] as const
).map((word) => ({ codec: phrase(word), word }));

const readClauses = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    const clauses: DefaultPrivilegesClause[] = [];
    for (;;) {
      if (
        (yield* take(state, words.forRole)) !== undefined ||
        (yield* take(state, words.forUser)) !== undefined
      ) {
        clauses.push({ _tag: "ForRoles", roles: yield* roleList(names, state) });
      } else if ((yield* take(state, words.inSchema)) !== undefined) {
        const schemas: string[] = [];
        do {
          schemas.push(yield* need(state, names.columnId));
        } while ((yield* take(state, comma)) !== undefined);
        clauses.push({ _tag: "InSchemas", schemas });
      } else {
        return clauses;
      }
    }
  });

const readTarget = (state: Reader) =>
  Effect.gen(function* () {
    yield* need(state, words.on);
    for (const { codec, word } of targets) {
      if ((yield* take(state, codec)) !== undefined) {
        return word === "ROUTINES" ? "FUNCTIONS" : word;
      }
    }
    return yield* rejectAt(
      state.cursor,
      "TABLES, SEQUENCES, FUNCTIONS, ROUTINES, TYPES, SCHEMAS or LARGE OBJECTS",
    );
  });

const encodeClause = (
  names: PostgresNames,
  clause: DefaultPrivilegesClause,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (clause._tag === "ForRoles") {
      return `FOR ROLE ${yield* encodeRoles(names, clause.roles)}`;
    }
    if (clause.schemas.length === 0) {
      return yield* encodeError("IN SCHEMA needs at least one schema");
    }
    const written: string[] = [];
    for (const schema of clause.schemas) {
      written.push(yield* names.columnId.encode(schema));
    }
    return `IN SCHEMA ${written.join(", ")}`;
  });

/** Builds `ALTER DEFAULT PRIVILEGES`. */
export const alterDefaultPrivilegesRule = (names: PostgresNames): Codec<AlterDefaultPrivileges> =>
  located(
    "AlterDefaultPrivileges",
    make<AlterDefaultPrivileges>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.alter)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER DEFAULT PRIVILEGES"));
          }
          const clauses = yield* readClauses(names, state);
          const granted = (yield* take(state, words.grant)) !== undefined;
          if (!granted && (yield* take(state, words.revoke)) === undefined) {
            return yield* rejectAt(state.cursor, "FOR ROLE, IN SCHEMA, GRANT or REVOKE");
          }
          const grantOptionFor =
            !granted && (yield* take(state, words.grantOptionFor)) !== undefined;
          const privileges = yield* readPrivileges(names, state);
          const objects = yield* readTarget(state);
          yield* need(state, granted ? words.to : words.from);
          const grantees = yield* statementGrantees(names, state);
          const action: DefaultPrivilegesAction = granted
            ? {
                _tag: "GrantPrivileges",
                grantees,
                ...((yield* take(state, words.grantOption)) === undefined
                  ? {}
                  : { grantOption: true as const }),
                privileges,
              }
            : {
                _tag: "RevokePrivileges",
                ...(yield* takeDropBehavior(state)),
                grantees,
                ...(grantOptionFor ? { grantOptionFor: true as const } : {}),
                privileges,
              };
          return finish(state, {
            _tag: "AlterDefaultPrivileges" as const,
            action,
            clauses,
            objects,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const { action, objects } = value;
          if (!targets.some(({ word }) => word === objects)) {
            return yield* encodeError("Unknown default privileges target");
          }
          if (action.grantees.length === 0) {
            return yield* encodeError("GRANT and REVOKE need grantees");
          }
          const clauses: string[] = [];
          for (const clause of value.clauses) {
            clauses.push(yield* encodeClause(names, clause));
          }
          const privileges = `${yield* encodePrivileges(names, action.privileges)} ON ${objects}`;
          const grantees = yield* encodeGrantees(names, action.grantees);
          return [
            "ALTER DEFAULT PRIVILEGES",
            ...clauses,
            ...(action._tag === "GrantPrivileges"
              ? [
                  `GRANT ${privileges} TO ${grantees}`,
                  ...(action.grantOption === true ? ["WITH GRANT OPTION"] : []),
                ]
              : [
                  "REVOKE",
                  ...(action.grantOptionFor === true ? ["GRANT OPTION FOR"] : []),
                  `${privileges} FROM ${grantees}`,
                  ...(action.cascade === true ? ["CASCADE"] : []),
                ]),
          ].join(" ");
        }),
    }),
  );
