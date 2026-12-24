// `REASSIGN OWNED` and `DROP OWNED` (ADR 0074 Decision 7), as PostgreSQL 18's `ReassignOwnedStmt`
// and `DropOwnedStmt`.
import { Effect } from "effect";

import { make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  finish,
  need,
  phrase,
  reader,
  tagged,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { encodeRoles, roleList } from "./role.ts";

/** `REASSIGN OWNED BY role_spec, … TO role_spec`. */
export interface ReassignOwned {
  readonly _tag: "ReassignOwned";
  /** Folded names, or `CURRENT_ROLE`, `CURRENT_USER`, `SESSION_USER`. */
  readonly roles: readonly string[];
  readonly target: string;
}

/** `DROP OWNED BY role_spec, … [CASCADE | RESTRICT]`; `RESTRICT`, the default, is not kept. */
export interface DropOwned {
  readonly _tag: "DropOwned";
  readonly cascade?: true;
  readonly roles: readonly string[];
}

const words = {
  by: keyword("BY"),
  dropOwned: phrase("DROP OWNED"),
  owned: keyword("OWNED"),
  reassign: keyword("REASSIGN"),
  to: keyword("TO"),
};

/** Builds `REASSIGN OWNED`. */
export const reassignOwnedRule = (names: PostgresNames): Codec<ReassignOwned> =>
  tagged(
    make<ReassignOwned>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.reassign)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "REASSIGN"));
          }
          yield* need(state, words.owned);
          yield* need(state, words.by);
          const roles = yield* roleList(names, state);
          yield* need(state, words.to);
          const target = yield* roleSpec(names, state);
          return finish(state, { _tag: "ReassignOwned" as const, roles, target });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return `REASSIGN OWNED BY ${yield* encodeRoles(names, value.roles)} TO ${yield* encodeRole(names, value.target)}`;
        }),
    }),
  );

/** Builds `DROP OWNED`. */
export const dropOwnedRule = (names: PostgresNames): Codec<DropOwned> =>
  tagged(
    make<DropOwned>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.dropOwned)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP OWNED"));
          }
          yield* need(state, words.by);
          const roles = yield* roleList(names, state);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, { _tag: "DropOwned" as const, ...behavior, roles });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return `DROP OWNED BY ${yield* encodeRoles(names, value.roles)}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
