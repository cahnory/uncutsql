import type { Codec } from "@uncutsql/codec";

import type { ColumnType } from "./codecs/type-name.ts";
import { grammar } from "./grammar.ts";

// Lexical exports retained for callers of the initial foundation.
export { skipSqliteTrivia, trivia } from "./operators/trivia.ts";
export { lexeme } from "./operators/lexeme.ts";
export { keyword } from "./operators/keyword.ts";
export { punctuation } from "./operators/punctuation.ts";
export { stringValue } from "./codecs/string-literal.ts";
export { columnTypes } from "./codecs/type-name.ts";
export type { ColumnType } from "./codecs/type-name.ts";

/** A bare or quoted identifier of the default grammar. */
export const identifier: Codec<string> = grammar.lexical.names.identifier;
/** A CAST type name of the default grammar. */
export const columnType: Codec<ColumnType> = grammar.lexical.typeNames.cast;
