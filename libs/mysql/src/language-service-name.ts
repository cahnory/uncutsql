// The bounded MYF-02 `name` slice: the internal MySQL `name(input, previousNameKey?)` only
// (ADR 0018 Decision 4, ADR 0009 Decision 3). No `complete`, no occurrence or resolved-name APIs,
// no package export, and no wiring into `language-service.ts`, which another slice owns. Pure,
// synchronous and total: it never throws.
//
// The user-settled rename-context contract (MYF-02 roadmap): the extension forwards the selected
// declaration's opaque `nameKey` as `previousNameKey`. MySQL's normalization of the new name needs
// that target context, because its two name-comparison rules mint different keys (ADR 0009):
// database, table and view names keep their declared spelling — the `preserve` family — while
// column, index and constraint keys fold ASCII letters to lower case — the `foldAscii` family,
// `foldKey`. Name keys are self-describing — a JSON array whose first element names the family,
// like the analyzer's other JSON keys — so `name` reads the family from `previousNameKey` and
// mints the new key in the same family, keeping the extension's `===` comparisons valid across
// re-analysis. The builders are exported so the analyzer slice mints declaration `nameKey`s in
// the same families.
//
// Fail closed: an unknown `previousNameKey` — anything that is not exactly the canonical
// single-family key this module's builders produce, carrying a semantic name that passes the
// same nonempty/NUL/non-BMP/64-code-point rules as new input — returns `undefined`. A missing
// `previousNameKey` also returns `undefined`: the token's family is unresolved, and emitting
// either family's key would guess it. Emitting both applicable family keys for unresolved
// tokens is settled for the later occurrence/unresolved-use wiring, as separate single-family
// entries — never a composite `SchemaName.nameKey`, which this slice does not issue.
//
// The new name follows ADR 0018 Decision 4 with MySQL's quoting (ADR 0009): surrounding
// whitespace is ignored; an input that is exactly one complete name token reads as its semantic
// name, and anything else is taken verbatim as the name; `text` is the semantic name written with
// conditional backticks only when required — bare iff plain ASCII and no keyword of any category,
// else backticked with inner backticks doubled — which is the name codec's own encoding.
// `undefined` when the result is empty, contains U+0000 or a non-BMP character (the lexer's
// committed rejection, retained), or exceeds 64 code points per identifier part, measured with
// `[...name].length` (ADR 0065: identifiers are at most 64 characters).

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
 * measured with `[...name].length`. Exported within the internal module for the analyzer slice,
 * which applies the same rules before minting declaration metadata, so a parser-accepted invalid
 * name never receives a `nameKey` or completion-candidate metadata. Not exported from the package
 * root.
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
 * Reads a new table or column name (ADR 0018 Decision 4) under the user-settled MySQL
 * rename-context contract. `undefined` when no identifier denotes the input, when the context is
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
