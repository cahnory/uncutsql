// `ALTER TRIGGER name ON [schema.]table RENAME TO new` and `ALTER TRIGGER name ON table [NO]
// DEPENDS ON EXTENSION extension` (ADR 0061 Decision 10.1).
import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

interface TriggerOn {
  /** The trigger. */
  readonly name: string;
  readonly schema?: string;
  /** The table or view it is on. */
  readonly table: string;
}

/** `ALTER TRIGGER name ON relation RENAME TO new`. */
export interface AlterTriggerRename extends TriggerOn {
  readonly _tag: "AlterTriggerRename";
  readonly to: string;
}

/** `ALTER TRIGGER name ON relation [NO] DEPENDS ON EXTENSION extension`: `depends` is false for `NO`. */
export interface AlterTriggerDependsOn extends TriggerOn {
  readonly _tag: "AlterTriggerDependsOn";
  readonly depends: boolean;
  readonly extension: string;
}

export type AlterTrigger = AlterTriggerDependsOn | AlterTriggerRename;

const words = {
  alter: keyword("ALTER"),
  dependsOn: phrase("DEPENDS ON EXTENSION"),
  noDependsOn: phrase("NO DEPENDS ON EXTENSION"),
  on: keyword("ON"),
  renameTo: phrase("RENAME TO"),
  trigger: keyword("TRIGGER"),
};

/** Builds `ALTER TRIGGER`. */
export const alterTriggerRule = (names: PostgresNames): Codec<AlterTrigger> =>
  located(
    "AlterTrigger",
    make<AlterTrigger>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.trigger)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER TRIGGER"));
          }
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          const relation = yield* decodeQualifiedName(names, state);
          const target = {
            name,
            ...(relation.schema === undefined ? {} : { schema: relation.schema }),
            table: relation.name,
          };
          if ((yield* take(state, words.renameTo)) !== undefined) {
            return finish(state, {
              _tag: "AlterTriggerRename" as const,
              ...target,
              to: yield* need(state, names.columnId),
            });
          }
          const no = (yield* take(state, words.noDependsOn)) !== undefined;
          if (no || (yield* take(state, words.dependsOn)) !== undefined) {
            return finish(state, {
              _tag: "AlterTriggerDependsOn" as const,
              ...target,
              depends: !no,
              extension: yield* need(state, names.columnId),
            });
          }
          return yield* rejectAt(state.cursor, "RENAME TO or [NO] DEPENDS ON EXTENSION");
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER TRIGGER ${yield* names.columnId.encode(value.name)} ON ${yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.table }
              : { name: value.table, schema: value.schema },
          )}`;
          return value._tag === "AlterTriggerRename"
            ? `${head} RENAME TO ${yield* names.columnId.encode(value.to)}`
            : `${head} ${value.depends ? "" : "NO "}DEPENDS ON EXTENSION ${yield* names.columnId.encode(value.extension)}`;
        }),
    }),
  );
