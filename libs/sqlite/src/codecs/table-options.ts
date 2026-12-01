import { repeat } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { frozen } from "../lexer/frozen.ts";
import { keywordChoice } from "../operators/keyword-choice.ts";
import { punctuation } from "../operators/punctuation.ts";

/**
 * The table options of a grammar, as uppercase word sequences separated by
 * single spaces, in the order they are tried.
 */
export type TableOptionWords<Option extends string = string> = readonly [Option, ...Option[]];

/** SQLite's table options: the `base` that the `tableOptions` hook receives. */
export const sqliteTableOptions = frozen(["WITHOUT ROWID", "STRICT"] as const);
export type SqliteTableOptions = typeof sqliteTableOptions;
export type TableOption = SqliteTableOptions[number];

/**
 * Builds the option list that follows a CREATE TABLE definition. SQLite
 * accepts either order and repeated options: the explicit sequence is kept.
 * The words are copied, so changing them afterwards changes no codec.
 */
export const tableOptionsRule = <Option extends string>(
  words: TableOptionWords<Option>,
): Codec<readonly Option[]> =>
  repeat(keywordChoice<TableOptionWords<Option>>(frozen([...words])), {
    min: 1,
    separator: punctuation(",", ", "),
  });
