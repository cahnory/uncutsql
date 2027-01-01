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
 * The fold of managed names; external references use `referencePartKey`.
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
 * The reference comparison key of one database or table name part (ADR 0065 Decision 10.4): an
 * ASCII part folds, and a part with any non-ASCII character keeps its spelling, since no
 * non-ASCII fold is proven (MySQL stores İ as i where JavaScript gives i+U+0307).
 */
export const referencePartKey = (name: string): string =>
  isAsciiName(name) ? lowercaseAscii(name) : name;

/** The proven relation between two spellings of one name part. */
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
 * The relation between two spellings of one database, table or view name part, for external
 * names:
 * - `exact`: identical;
 * - `case-variant`: ASCII spellings that differ only by case;
 * - `distinct`: cannot be case variants (see `possibleCaseVariant`);
 * - `unproven`: differ in non-ASCII letters and may alias, so callers refuse the pair.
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
