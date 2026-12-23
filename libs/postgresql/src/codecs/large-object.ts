import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import { encodeOid } from "./comment.ts";
import { decodeSigned } from "./create-aggregate.ts";
import { finish, need, phrase, reader, take } from "./create-table/clauses.ts";
import type { PostgresNames } from "./lexical.ts";

/** `ALTER LARGE OBJECT oid OWNER TO role_spec`. */
export interface AlterLargeObject {
  readonly _tag: "AlterLargeObject";
  /** As text. */
  readonly oid: string;
  /** A folded role name or one of `CURRENT_ROLE`, `CURRENT_USER`, `SESSION_USER`. */
  readonly role: string;
}

const words = { alterLargeObject: phrase("ALTER LARGE OBJECT"), ownerTo: phrase("OWNER TO") };

/** Builds `ALTER LARGE OBJECT`. */
export const alterLargeObjectRule = (names: PostgresNames): Codec<AlterLargeObject> =>
  located(
    "AlterLargeObject",
    make<AlterLargeObject>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.alterLargeObject)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER LARGE OBJECT"));
          }
          const oid = yield* decodeSigned(state);
          yield* need(state, words.ownerTo);
          const role = yield* roleSpec(names, state);
          return finish(state, { _tag: "AlterLargeObject" as const, oid, role });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return `ALTER LARGE OBJECT ${yield* encodeOid(value.oid)} OWNER TO ${yield* encodeRole(names, value.role)}`;
        }),
    }),
  );
