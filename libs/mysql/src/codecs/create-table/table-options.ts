import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import type { MysqlSyntax } from "../syntax.ts";
import {
  anyOf,
  finish,
  member,
  memberUnion,
  need,
  outOfScope,
  reader,
  take,
  unsupported,
} from "./clauses.ts";
import type { Reader, RejectedForm } from "./clauses.ts";
import type { CharacterSetOption, CollateOption, EngineOption, TableOption } from "./types.ts";

/** The MySQL table option forms, each under the `_tag` it reads and writes. */
export interface MysqlTableOptionMembers {
  readonly CharacterSet: Codec<CharacterSetOption>;
  readonly Collate: Codec<CollateOption>;
  readonly Engine: Codec<EngineOption>;
}

/** `[=] name`, lower-cased. */
const optionValue =
  <A>({ equals, optionName }: MysqlSyntax, build: (value: string) => A) =>
  (state: Reader) =>
    Effect.gen(function* () {
      yield* take(state, equals);
      return build(yield* need(state, optionName));
    });

/** `[DEFAULT] {CHARACTER SET | CHARSET} [=] charset`. Shared with CREATE DATABASE. */
export const characterSetOption = (syntax: MysqlSyntax): Codec<CharacterSetOption> => {
  const { keyword, optionName, phrase } = syntax;
  return member(
    "CHARACTER SET",
    anyOf(
      phrase("DEFAULT CHARACTER SET"),
      phrase("DEFAULT CHARSET"),
      phrase("CHARACTER SET"),
      keyword("CHARSET"),
    ),
    optionValue(syntax, (charset) => ({ _tag: "CharacterSet" as const, charset })),
    (value: CharacterSetOption) =>
      Effect.map(optionName.encode(value.charset), (text) => `CHARACTER SET = ${text}`),
  );
};

/** `[DEFAULT] COLLATE [=] collation`. Shared with CREATE DATABASE. */
export const collateOption = (syntax: MysqlSyntax): Codec<CollateOption> => {
  const { keyword, optionName, phrase } = syntax;
  return member(
    "COLLATE",
    anyOf(phrase("DEFAULT COLLATE"), keyword("COLLATE")),
    optionValue(syntax, (collation) => ({ _tag: "Collate" as const, collation })),
    (value: CollateOption) =>
      Effect.map(optionName.encode(value.collation), (text) => `COLLATE = ${text}`),
  );
};

/** Builds the table option forms. Forms are tried in record order. */
export const mysqlTableOptionMembers = (syntax: MysqlSyntax): MysqlTableOptionMembers => {
  const { equals, keyword, optionName, rejectAt } = syntax;
  return {
    CharacterSet: characterSetOption(syntax),
    Collate: collateOption(syntax),
    Engine: member(
      "ENGINE",
      keyword("ENGINE"),
      (state) =>
        Effect.gen(function* () {
          yield* take(state, equals);
          const at = state.cursor;
          const engine = yield* need(state, optionName);
          if (engine !== "innodb") {
            return yield* rejectAt(
              at,
              unsupported(`ENGINE ${engine} (only InnoDB is in the subset)`),
            );
          }
          return { _tag: "Engine" as const };
        }),
      () => Effect.succeed("ENGINE = InnoDB"),
    ),
  };
};

/** Table options outside the subset. */
const rejectedOptionWords: readonly string[] = [
  "AUTO_INCREMENT",
  "AUTOEXTEND_SIZE",
  "AVG_ROW_LENGTH",
  "CHECKSUM",
  "COMMENT",
  "COMPRESSION",
  "CONNECTION",
  "DELAY_KEY_WRITE",
  "ENCRYPTION",
  "ENGINE_ATTRIBUTE",
  "INSERT_METHOD",
  "KEY_BLOCK_SIZE",
  "MAX_ROWS",
  "MIN_ROWS",
  "PACK_KEYS",
  "PASSWORD",
  "ROW_FORMAT",
  "SECONDARY_ENGINE",
  "SECONDARY_ENGINE_ATTRIBUTE",
  "STATS_AUTO_RECALC",
  "STATS_PERSISTENT",
  "STATS_SAMPLE_PAGES",
  "STORAGE",
  "TABLE_CHECKSUM",
  "TABLESPACE",
  "UNION",
];

/** Builds the table option codec over a member record; other options are committed errors. */
export const tableOptionRule = (
  members: MysqlTableOptionMembers,
  { keyword, phrase, rejectForms }: MysqlSyntax,
): Codec<TableOption> => {
  const rejected: readonly RejectedForm[] = [
    ...rejectedOptionWords.map((word) => outOfScope(keyword(word), `the ${word} table option`)),
    outOfScope(phrase("DATA DIRECTORY"), "the DATA DIRECTORY table option"),
    outOfScope(phrase("INDEX DIRECTORY"), "the INDEX DIRECTORY table option"),
  ];
  const union = memberUnion<TableOption>(
    members as unknown as Readonly<Record<string, Codec<never>>>,
    "table option",
  );
  return located(
    "TableOption",
    make<TableOption>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* rejectForms(state, rejected);
          const found = yield* take(state, union);
          return found === undefined
            ? yield* Effect.fail(parseError(cursor, "table option"))
            : finish(state, found.value);
        }),
      encode: union.encode,
    }),
  );
};
