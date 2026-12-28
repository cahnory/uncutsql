// MySQL name keys for the language service (ADR 0009 Decision 3, ADR 0065), and its
// `name(input, previousNameKey?)` (ADR 0018 Decision 4). A name key is a JSON array naming its
// family: `preserve` for database, table and view names, `foldAscii` for column, index and
// constraint names. The validity rule is the one every declared name must pass before it receives
// a key.

import { Effect } from "effect";

import type { SchemaName } from "@uncutsql/core";

import { identifier } from "./codecs/lexical.ts";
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

/** The key builder of a canonical key's family; `undefined` for any other string. */
const familyOf = (key: string): ((name: string) => string) | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  const [family, name]: readonly unknown[] = parsed;
  const build =
    family === "preserve" ? preserveNameKey : family === "foldAscii" ? foldAsciiNameKey : undefined;
  // Only the builder's own serialization is canonical.
  return build !== undefined && typeof name === "string" && isValidName(name) && build(name) === key
    ? build
    : undefined;
};

/** The semantic name of `input` when it is exactly one complete identifier token. */
const identifierToken = (input: string): string | undefined => {
  const result = Effect.runSync(Effect.result(identifier.decode({ offset: 0, source: input })));
  if (result._tag === "Failure") {
    return undefined;
  }
  const node = result.success.nodes[0];
  return node?.start === 0 && node.end === input.length ? result.success.value : undefined;
};

/**
 * Reads a new table or column name (ADR 0018 Decision 4). Surrounding whitespace is ignored; one
 * identifier token is kept as written, and any other input is the name itself, in backticks. The
 * key takes the family of `previousNameKey`. `undefined` when that context is missing, unknown or
 * malformed, or the name is not valid.
 */
export const name = (input: string, previousNameKey?: string): SchemaName | undefined => {
  const written = input.trim();
  const build = previousNameKey === undefined ? undefined : familyOf(previousNameKey);
  const token = identifierToken(written);
  const semantic = token ?? written;
  return build === undefined || !isValidName(semantic)
    ? undefined
    : {
        nameKey: build(semantic),
        text: token === undefined ? `\`${written.replaceAll("`", "``")}\`` : written,
      };
};
