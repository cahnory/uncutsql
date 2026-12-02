import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { isKeyword, tokensAt } from "./alter-table.ts";
import { decodeSequenceOwner, encodeSequenceOwner } from "./create-sequence.ts";
import type { SequenceOwnerName } from "./create-sequence.ts";
import {
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  phrase,
  reader,
  take,
  unsupported,
} from "./create-table/clauses.ts";
import { encodeError, rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/**
 * `ALTER SEQUENCE [schema.]name OWNED BY [schema.]table.column` (ADR 0022 Decision 2). It is the
 * only action of `ALTER SEQUENCE` the dialect accepts.
 */
export interface AlterSequence {
  readonly _tag: "AlterSequence";
  readonly name: string;
  readonly owner: SequenceOwnerName;
  readonly schema?: string;
}

const words = {
  alter: keyword("ALTER"),
  ifExists: phrase("IF EXISTS"),
  ownedBy: phrase("OWNED BY"),
  sequence: keyword("SEQUENCE"),
};

/** The action at the cursor as the corpus classifier's key names it, without operands. */
const actionKey = (tokens: readonly string[]): string => {
  const [first, second] = tokens;
  if (first === undefined) {
    return "ALTER SEQUENCE";
  }
  const named =
    first === "RENAME" || first === "OWNER"
      ? [first, "TO"]
      : first === "SET" || first === "NO"
        ? [first, second]
        : [first];
  return `ALTER SEQUENCE … ${named.filter((token) => token !== undefined && isKeyword(token)).join(" ")}`;
};

/** Builds `ALTER SEQUENCE … OWNED BY`; every other action is a committed error that names it. */
export const alterSequenceRule = (names: PostgresNames): Codec<AlterSequence> =>
  located(
    "AlterSequence",
    make<AlterSequence>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.sequence)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER SEQUENCE"));
          }
          const ifExists = state.cursor;
          const hasIfExists = (yield* take(state, words.ifExists)) !== undefined;
          const { name, schema } = yield* decodeQualifiedName(names, state);
          const [first, second] = yield* tokensAt(state.cursor, 2);
          if (first !== "OWNED" || second !== "BY") {
            return yield* rejectAt(
              state.cursor,
              unsupported(actionKey(yield* tokensAt(state.cursor, 2))),
            );
          }
          if (hasIfExists) {
            return yield* rejectAt(ifExists, unsupported("ALTER SEQUENCE IF EXISTS"));
          }
          yield* take(state, words.ownedBy);
          const ownerAt = state.cursor;
          const owner = yield* decodeSequenceOwner(names, state);
          if (owner === "NONE") {
            return yield* rejectAt(ownerAt, unsupported("OWNED BY NONE"));
          }
          const [next] = yield* tokensAt(state.cursor, 1);
          if (next !== undefined && isKeyword(next)) {
            return yield* rejectAt(state.cursor, unsupported("multiple ALTER SEQUENCE options"));
          }
          return finish(state, {
            _tag: "AlterSequence" as const,
            name,
            owner,
            ...(schema === undefined ? {} : { schema }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value.owner !== "object" || value.owner === null) {
            return yield* encodeError("An ALTER SEQUENCE needs an OWNED BY owner");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          return `ALTER SEQUENCE ${target} OWNED BY ${yield* encodeSequenceOwner(names, value.owner)}`;
        }),
    }),
  );
