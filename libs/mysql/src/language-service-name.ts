// MySQL's `name(input, previousNameKey?)` (ADR 0018 Decision 4, ADR 0009 Decision 3), pure and
// total. A name key is a JSON array naming its family: `preserve` for database, table and view
// names, `foldAscii` for column, index and constraint names. The new name takes the family of
// `previousNameKey`, and the result is `undefined` without a canonical one, or for an invalid
// name. An input that is one complete name token reads as its semantic name, anything else
// verbatim.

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
 * The semantic-name rules new input and previous context share: nonempty, no NUL, no non-BMP
 * character (the lexer's committed rejection), and at most 64 code points per identifier part,
 * measured with `[...name].length`. The analyzer applies the same rules, so a parser-accepted
 * invalid name gets no `nameKey` or completion metadata.
 */
export const isValidName = (name: string): boolean =>
  name !== "" &&
  !name.includes("\u0000") &&
  !/[\ud800-\udfff]/.test(name) &&
  [...name].length <= maxNameCodePoints;

/**
 * The family of a previous-name key, or `undefined` when `key` is not exactly the canonical
 * single-family key this module's builders produce. The key must re-serialize to itself through
 * its builder — which also forces a `foldAscii` key to carry its folded semantic value — and the
 * parsed semantic name must pass the same rules as new input.
 */
const familyOf = (key: string): "foldAscii" | "preserve" | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) {
    return undefined;
  }
  const family: unknown = parsed[0];
  const semantic: unknown = parsed[1];
  if (typeof semantic !== "string" || !isValidName(semantic)) {
    return undefined;
  }
  if (family === "preserve") {
    return key === preserveNameKey(semantic) ? "preserve" : undefined;
  }
  if (family === "foldAscii") {
    return key === foldAsciiNameKey(semantic) ? "foldAscii" : undefined;
  }
  return undefined;
};

/** The semantic name of `input` when it is exactly one complete name token, else `undefined`. */
const identifierToken = (input: string): string | undefined => {
  const result = Effect.runSync(Effect.result(identifier.decode({ offset: 0, source: input })));
  if (result._tag === "Failure") {
    return undefined;
  }
  const node = result.success.nodes[0];
  return node?.kind === "Identifier" && node.start === 0 && node.end === input.length
    ? result.success.value
    : undefined;
};

/**
 * Reads a new table or column name (ADR 0018 Decision 4). `undefined` when no identifier denotes the input, when the context is
 * missing — the token's family is unresolved, and emitting either family's key would guess it —
 * or when the context is not exactly a canonical single-family key.
 */
export const name = (raw: string, previousNameKey?: string): SchemaName | undefined => {
  try {
    const input = raw.trim();
    if (input === "") {
      return undefined;
    }
    // Exactly one complete name token reads as its semantic name; anything else is verbatim.
    const semantic = identifierToken(input) ?? input;
    if (!isValidName(semantic)) {
      return undefined;
    }
    // Conditional backticks only when required: the name codec's own encoding, which also
    // refuses empty, NUL and non-BMP names.
    const encoded = Effect.runSync(Effect.result(identifier.encode(semantic)));
    if (encoded._tag === "Failure") {
      return undefined;
    }
    const text = encoded.success;
    // Missing context fails closed: the token's family is unresolved, and emitting either
    // family's key would guess it. Both families' keys for unresolved tokens belong to the
    // later occurrence/unresolved-use wiring, as separate single-family entries.
    if (previousNameKey === undefined) {
      return undefined;
    }
    const family = familyOf(previousNameKey);
    if (family === undefined) {
      return undefined;
    }
    return {
      nameKey: family === "preserve" ? preserveNameKey(semantic) : foldAsciiNameKey(semantic),
      text,
    };
  } catch {
    return undefined;
  }
};
