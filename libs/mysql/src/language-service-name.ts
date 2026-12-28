// MySQL name keys for the language service (ADR 0009 Decision 3, ADR 0065). A name key is a JSON
// array naming its family: `preserve` for database, table and view names, `foldAscii` for column,
// index and constraint names. The validity rule is the one every declared name must pass before it
// receives a key.

import { foldKey } from "./model/names.ts";

/** ADR 0065: an identifier part is at most 64 characters, counted in code points. */
const maxNameCodePoints = 64;

/**
 * The `preserve` family key of `name`: database, table and view names keep their declared
 * spelling (ADR 0009), so the key carries the exact semantic name. Self-describing: a JSON array
 * whose first element is the family.
 */
export const preserveNameKey = (name: string): string => JSON.stringify(["preserve", name]);

/**
 * The `foldAscii` family key of `name`: column, index and constraint keys fold ASCII letters to
 * lower case (ADR 0009, `foldKey`), so the key carries the folded semantic name.
 */
export const foldAsciiNameKey = (name: string): string =>
  JSON.stringify(["foldAscii", foldKey(name)]);

/**
 * The semantic-name rules: nonempty, no NUL, no non-BMP character (the lexer's committed
 * rejection), and at most 64 code points per identifier part, measured with `[...name].length`.
 * A parser-accepted name that fails them gets no `nameKey` or completion metadata.
 */
export const isValidName = (name: string): boolean =>
  name !== "" &&
  !name.includes("\u0000") &&
  !/[\ud800-\udfff]/.test(name) &&
  [...name].length <= maxNameCodePoints;
