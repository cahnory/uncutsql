import { Effect } from "effect";

import { encodeError, located, make, parseError, read } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeTableName, finish, reader, take } from "./create-table/clauses.ts";
import type { TableName } from "./create-table/clauses.ts";
import type { MysqlNames } from "./lexical.ts";
import type { MysqlSyntax } from "./syntax.ts";
import { refuseUnread } from "./unsupported.ts";

/**
 * `TRUNCATE [TABLE] name` — the one data statement of the restricted internal MYF-05 slice. It is
 * not part of the public `Statement` union: the public grammar keeps rejecting TRUNCATE, and only
 * the internal replay of `data-replay.ts` reads this codec.
 */
export interface Truncate {
  readonly _tag: "Truncate";
  readonly table: TableName;
}

/** The codecs the TRUNCATE rule is built from. */
export interface TruncateRules {
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/**
 * Builds `TRUNCATE [TABLE] [db.]name`, written canonically as `TRUNCATE TABLE [db.]name`. The verb
 * not matching fails uncommitted and reads nothing, so the internal wrapper of `data-replay.ts`
 * delegates to the public grammar from the original cursor; once the verb matches, a missing name,
 * a list of targets and any trailing form are committed refusals.
 */
export const truncateRule = ({ names, syntax }: TruncateRules): Codec<Truncate> => {
  const verb = syntax.keyword("TRUNCATE");
  const object = syntax.keyword("TABLE");
  /**
   * Any unquoted word after the target, detected only for the refusal below: a refused trailing
   * form is never written, so its encoder fails rather than inventing a spelling.
   */
  const trailing: Codec<void> = make<void>({
    decode: (cursor) =>
      Effect.map(syntax.word.decode(cursor), (found) => read(undefined, found.next, found.nodes)),
    encode: () => encodeError("TRUNCATE with a trailing form is not supported yet"),
  });
  return located(
    "Truncate",
    make<Truncate>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const start = state.cursor;
          if ((yield* take(state, verb)) === undefined) {
            return yield* Effect.fail(parseError(start, "TRUNCATE"));
          }
          yield* take(state, object);
          const table = yield* syntax.decodeTableName(names, state);
          yield* refuseUnread(syntax, state, [
            [syntax.comma, "TRUNCATE with several tables"],
            [trailing, "TRUNCATE with a trailing form"],
          ]);
          return finish(state, { _tag: "Truncate", table });
        }),
      encode: (value) =>
        Effect.map(encodeTableName(names, value.table), (name) => `TRUNCATE TABLE ${name}`),
    }),
  );
};
