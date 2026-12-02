import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeTableName, finish, need, outOfScope, reader, take } from "./create-table/clauses.ts";
import type { RejectedForm } from "./create-table/clauses.ts";
import { indexForms, mysqlIndexTypes } from "./create-table/table-elements.ts";
import type { MysqlIndexTypes } from "./create-table/table-elements.ts";
import type { IndexUsing, KeyPart } from "./create-table/types.ts";
import { encodeError } from "./expression/members.ts";
import type { MysqlNames } from "./lexical.ts";
import type { MysqlSyntax } from "./syntax.ts";

/**
 * `CREATE [UNIQUE] INDEX name [USING …] ON [db.]table (key_part, …) [USING …]`. The index lives
 * in its table's database and maps to the same model as a table-level index.
 */
export interface CreateIndex {
  readonly _tag: "CreateIndex";
  /** The table's database qualifier. */
  readonly database?: string;
  readonly keyParts: readonly KeyPart[];
  readonly name: string;
  readonly table: string;
  readonly unique: boolean;
  /** `USING BTREE | HASH` as written: `before` is between the name and `ON`. */
  readonly using?: IndexUsing;
}

/** The codecs CREATE INDEX is built from. */
export interface CreateIndexRules {
  /** The index types of `USING`, MySQL's by default. */
  readonly indexTypes?: MysqlIndexTypes;
  /** `( key_part [, …] )`, as in CREATE TABLE. */
  readonly keyParts: Codec<readonly KeyPart[]>;
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/**
 * Builds `CREATE [UNIQUE] INDEX name [USING …] ON [db.]table (key_part, …) [USING …]`.
 * `FULLTEXT`, `SPATIAL`, a refused index type, a second `USING`, other index options and
 * `ALGORITHM`/`LOCK` are committed errors naming them.
 */
export const createIndexRule = ({
  indexTypes = mysqlIndexTypes(),
  keyParts,
  names,
  syntax,
}: CreateIndexRules): Codec<CreateIndex> => {
  const { decodeTableName, keyword, rejectForms } = syntax;
  const { decodeKeysWithUsing, decodeUsing, encodeUsing, rejectedIndexOptions } = indexForms(
    syntax,
    indexTypes,
  );
  const words = {
    create: keyword("CREATE"),
    index: keyword("INDEX"),
    on: keyword("ON"),
    unique: keyword("UNIQUE"),
  };
  /** Between CREATE and INDEX. */
  const rejectedKinds: readonly RejectedForm[] = [
    outOfScope(keyword("FULLTEXT"), "FULLTEXT"),
    outOfScope(keyword("SPATIAL"), "SPATIAL"),
  ];
  /** After the key parts: index options, then the ALTER-style algorithm and lock options. */
  const rejectedTails: readonly RejectedForm[] = [
    ...rejectedIndexOptions,
    outOfScope(keyword("ALGORITHM"), "ALGORITHM"),
    outOfScope(keyword("LOCK"), "LOCK"),
  ];
  return located(
    "CreateIndex",
    make<CreateIndex>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE INDEX"));
          }
          const unique = (yield* take(state, words.unique)) !== undefined;
          yield* rejectForms(state, rejectedKinds);
          if ((yield* take(state, words.index)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE INDEX"));
          }
          const name = yield* need(state, names.identifier);
          const before = yield* decodeUsing(state, "before");
          yield* need(state, words.on);
          const { database, name: table } = yield* decodeTableName(names, state);
          const { parts, using } = yield* decodeKeysWithUsing(state, keyParts, before);
          yield* rejectForms(state, rejectedTails);
          return finish(state, {
            _tag: "CreateIndex" as const,
            ...(database === undefined ? {} : { database }),
            keyParts: parts,
            name,
            table,
            unique,
            ...(using === undefined ? {} : { using }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value.unique !== "boolean") {
            return yield* encodeError("CREATE INDEX needs a unique flag");
          }
          const name = yield* names.identifier.encode(value.name);
          const target = yield* encodeTableName(
            names,
            value.database === undefined
              ? { name: value.table }
              : { database: value.database, name: value.table },
          );
          const before = yield* encodeUsing(value.using, "before");
          const parts = yield* keyParts.encode(value.keyParts);
          const after = yield* encodeUsing(value.using, "after");
          return `CREATE ${value.unique ? "UNIQUE " : ""}INDEX ${name}${before} ON ${target} ${parts}${after}`;
        }),
    }),
  );
};
