import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { encodeTableName, finish, need, nonEmpty, reader, take } from "./create-table/clauses.ts";
import type { Reader, TableName } from "./create-table/clauses.ts";
import type { MysqlNames } from "./lexical.ts";
import type { MysqlSyntax } from "./syntax.ts";
import { refuseUnread } from "./unsupported.ts";
import type { Unread } from "./unsupported.ts";

/** `DROP TABLE [db.]name [, …]`. */
export interface DropTable {
  readonly _tag: "DropTable";
  /** At least one. */
  readonly tables: readonly TableName[];
}

/** `DROP VIEW [db.]name [, …]`. */
export interface DropView {
  readonly _tag: "DropView";
  /** At least one. */
  readonly views: readonly TableName[];
}

/** One `a TO b` pair of `RENAME TABLE`. */
export interface TableRename {
  readonly from: TableName;
  readonly to: TableName;
}

/** `RENAME TABLE [db.]a TO [db.]b [, …]`. */
export interface RenameTable {
  readonly _tag: "RenameTable";
  /** At least one, applied left to right. */
  readonly renames: readonly TableRename[];
}

/** The codecs DROP TABLE, DROP VIEW and RENAME TABLE are built from. */
export interface TableChangeRules {
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
}

/** Reads `<first> <second>`; anything else fails uncommitted. */
const head = (syntax: MysqlSyntax, first: string, modifier: string | undefined, second: string) => {
  const verb = syntax.keyword(first);
  const object = syntax.keyword(second);
  const skipped = modifier === undefined ? undefined : syntax.keyword(modifier);
  return (state: Reader): Effect.Effect<void, ParseError> =>
    Effect.gen(function* () {
      const start = state.cursor;
      if ((yield* take(state, verb)) !== undefined) {
        if (skipped !== undefined) {
          yield* refuseUnread(syntax, state, [[skipped, `${first} ${modifier} ${second}`]]);
        }
        if ((yield* take(state, object)) !== undefined) {
          return;
        }
      }
      return yield* Effect.fail(parseError(start, `${first} ${second}`));
    });
};

/** `item [, …]`, at least one. */
const list = <A>(
  syntax: MysqlSyntax,
  state: Reader,
  item: () => Effect.Effect<A, ParseError>,
): Effect.Effect<readonly A[], ParseError> =>
  Effect.gen(function* () {
    const items = [yield* item()];
    while ((yield* take(state, syntax.comma)) !== undefined) {
      items.push(yield* item());
    }
    return items;
  });

const encodeList = <A>(
  values: readonly A[],
  what: string,
  item: (value: A) => Effect.Effect<string, EncodeError>,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const parts: string[] = [];
    for (const value of yield* nonEmpty(values, what)) {
      parts.push(yield* item(value));
    }
    return parts.join(", ");
  });

/** `DROP TABLE` or `DROP VIEW` with its name list. */
const dropRule = <A extends DropTable | DropView>(
  { names, syntax }: TableChangeRules,
  tag: A["_tag"],
  object: "TABLE" | "VIEW",
  read: (value: A) => readonly TableName[],
  build: (items: readonly TableName[]) => A,
): Codec<A> => {
  const readHead = head(syntax, "DROP", object === "TABLE" ? "TEMPORARY" : undefined, object);
  const exists: readonly Unread[] = [[syntax.phrase("IF EXISTS"), `DROP ${object} IF EXISTS`]];
  const behaviour: readonly Unread[] = ["RESTRICT", "CASCADE"].map(
    (word) => [syntax.keyword(word), `DROP ${object} … ${word}`] as const,
  );
  return located(
    tag,
    make<A>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* readHead(state);
          yield* refuseUnread(syntax, state, exists);
          const items = yield* list(syntax, state, () => syntax.decodeTableName(names, state));
          yield* refuseUnread(syntax, state, behaviour);
          return finish(state, build(items));
        }),
      encode: (value) =>
        Effect.map(
          encodeList(read(value), object.toLowerCase(), (item) => encodeTableName(names, item)),
          (items) => `DROP ${object} ${items}`,
        ),
    }),
  );
};

/** Builds `DROP TABLE [db.]name [, …]`. */
export const dropTableRule = (rules: TableChangeRules): Codec<DropTable> =>
  dropRule<DropTable>(
    rules,
    "DropTable",
    "TABLE",
    (value) => value.tables,
    (tables) => ({ _tag: "DropTable", tables }),
  );

/** Builds `DROP VIEW [db.]name [, …]`. */
export const dropViewRule = (rules: TableChangeRules): Codec<DropView> =>
  dropRule<DropView>(
    rules,
    "DropView",
    "VIEW",
    (value) => value.views,
    (views) => ({ _tag: "DropView", views }),
  );

/** Builds `RENAME TABLE [db.]a TO [db.]b [, …]`. */
export const renameTableRule = ({ names, syntax }: TableChangeRules): Codec<RenameTable> => {
  const readHead = head(syntax, "RENAME", undefined, "TABLE");
  const to = syntax.keyword("TO");
  return located(
    "RenameTable",
    make<RenameTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* readHead(state);
          const renames = yield* list(syntax, state, () =>
            Effect.gen(function* () {
              const from = yield* syntax.decodeTableName(names, state);
              yield* need(state, to);
              return { from, to: yield* syntax.decodeTableName(names, state) };
            }),
          );
          return finish(state, { _tag: "RenameTable" as const, renames });
        }),
      encode: (value) =>
        Effect.map(
          encodeList(value.renames, "rename", (item) =>
            Effect.gen(function* () {
              const from = yield* encodeTableName(names, item.from);
              return `${from} TO ${yield* encodeTableName(names, item.to)}`;
            }),
          ),
          (renames) => `RENAME TABLE ${renames}`,
        ),
    }),
  );
};
