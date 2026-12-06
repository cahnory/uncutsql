import { lowercaseAscii } from "@uncutsql/core/utils";

/*
 * Name comparison of ADR 0013 Decision 6. DuckDB compares every identifier case-insensitively
 * under ASCII rules (fact 12), so model keys and identities fold, and `name` fields keep the
 * declared spelling. A dialect cannot import SQLite's fold, so DuckDB has its own.
 */

/** The model key of a name: ASCII letters folded to lower case, every other character kept. */
export const foldKey = (name: string): string => lowercaseAscii(name);
