import { lowercaseAscii } from "@uncutsql/core/utils";

/*
 * Name comparison rules of ADR 0009 Decision 3. The model keeps the declared spelling of
 * databases, tables and views; column, index and constraint keys fold ASCII letters to lower
 * case, since MySQL compares those names case-insensitively on every platform.
 */

/** The model key of a column, index or constraint name: ASCII letters folded to lower case. */
export const foldKey = (name: string): string => lowercaseAscii(name);

/**
 * The comparison key of a database, table or view name under `lower_case_table_names` 1 or 2.
 * Two names with equal keys and different spellings mean different objects only under 0.
 *
 * This is the managed fold and it is deliberately left as the platform fold: changing it would
 * change every managed name comparison. External reference resolution does not use it — see
 * `referencePartKey` below (fail-closed non-ASCII, decision 2026-12-25 item 11).
 */
export const caseKey = (name: string): string => name.toLowerCase();

/**
 * Whether a name part is pure ASCII — the only part a proven fold may change. Iterates code
 * points, as the driver does: a non-BMP character is non-ASCII through its surrogate pair.
 */
export const isAsciiName = (name: string): boolean => {
  for (const character of name) {
    if ((character.codePointAt(0) ?? 0) > 0x7f) {
      return false;
    }
  }
  return true;
};

/**
 * The reference comparison key of one database or table name part (fail-closed non-ASCII,
 * decision 2026-12-25 item 11): an ASCII part folds with the proven ASCII fold, and a part
 * carrying any non-ASCII character keeps its exact spelling, because no non-ASCII fold is
 * proven. The native evidence: under `lower_case_table_names` 1 MySQL stored ΟΣ as οσ where
 * JavaScript folds to ος (final sigma), and stored İ as i where JavaScript produces i+U+0307.
 * Exact non-ASCII spellings therefore match, unproven non-ASCII aliases do not, and no Unicode
 * mapping is invented. Managed name comparison keeps `caseKey` above, unchanged.
 */
export const referencePartKey = (name: string): string =>
  isAsciiName(name) ? lowercaseAscii(name) : name;

/** The proven relation between two spellings of one name part (fail-closed non-ASCII, decision 2026-12-25 item 11). */
export type NamePartRelation = "case-variant" | "distinct" | "exact" | "unproven";

const alphabetic = /\p{Alphabetic}/u;

/**
 * Whether two spellings of one name part can be case variants. A server fold maps one code point
 * to one and only changes letters, so the spellings must have as many code points and, at each
 * position, hold equal characters, two ASCII characters with equal ASCII folds, or two letters of
 * which at least one is non-ASCII (no fold of those is proven). It decides candidacy only, never
 * resolution: a pair it accepts is refused, not resolved. The driver applies the same rule.
 */
const possibleCaseVariant = (left: string, right: string): boolean => {
  const characters = [...left];
  const others = [...right];
  return (
    characters.length === others.length &&
    characters.every((character, index) => {
      const other = others[index] ?? "";
      if (character === other) {
        return true;
      }
      return isAsciiName(character) && isAsciiName(other)
        ? lowercaseAscii(character) === lowercaseAscii(other)
        : alphabetic.test(character) && alphabetic.test(other);
    })
  );
};

/**
 * The proven relation between two spellings of one database, table or view name part:
 * - `exact` — the spellings are identical;
 * - `case-variant` — the part keys are equal but the spellings differ. A non-ASCII part keys
 *   exactly, so both spellings are all-ASCII: the case difference is proven by the ASCII fold,
 *   whatever the setting;
 * - `distinct` — the spellings cannot be case variants (see `possibleCaseVariant`);
 * - `unproven` — the spellings differ in non-ASCII letters, whose folds are not proven (MySQL
 *   stored ΟΣ as οσ where JavaScript folds to ος, and İ as i where JavaScript produces
 *   i+U+0307), so the pair may alias: callers refuse it with the dedicated diagnostic instead of
 *   asserting a case relation or reporting an ordinary absence. No Unicode mapping is invented.
 *
 * Managed name comparison keeps `caseKey` above, unchanged; this relation serves the external
 * declaration, namespace, seed and reference paths only.
 */
export const compareNameParts = (left: string, right: string): NamePartRelation => {
  if (left === right) {
    return "exact";
  }
  if (referencePartKey(left) === referencePartKey(right)) {
    return "case-variant";
  }
  if (!possibleCaseVariant(left, right)) {
    return "distinct";
  }
  return "unproven";
};

/** The system databases every server has, which a schema document must not create. */
export const systemDatabases: readonly string[] = Object.freeze([
  "information_schema",
  "mysql",
  "performance_schema",
  "sys",
]);

/** Whether a database name is a system database's, compared case-insensitively. */
export const isSystemDatabase = (name: string): boolean => systemDatabases.includes(caseKey(name));
