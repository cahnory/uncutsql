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

/**
 * Whether two spellings of one name part can be case variants under SOME identifier fold — the
 * fail-closed candidacy test (decision 2026-12-25 item 11, review turns 20-21). It decides only
 * what is PROVEN, and claims no universal fold property:
 * - two all-ASCII spellings are decided completely by the proven ASCII fold: equal folds can be
 *   case variants, different folds are proven distinct (the ASCII fold is proven and complete
 *   for ASCII letters);
 * - a pair with a non-ASCII character involved is NEVER proven distinct here: no code-point
 *   length preservation, position alignment or per-character mapping is claimed for every
 *   supported fold and setting — the native probes prove only the pairs they ran (İ stored as
 *   i, Σ stored as σ) — so the pair conservatively remains a possible alias and callers refuse
 *   it with the dedicated diagnostic instead of an ordinary absence.
 *
 * Exact spellings and proven ASCII case variants satisfy the test trivially. It is a superset
 * relation used only to decide candidacy, never to resolve: no Unicode mapping is invented, and
 * a pair it accepts is refused rather than resolved. The price is documented over-refusal: an
 * unresolved reference near a non-ASCII declaration — including a different-length true-missing
 * name — is refused rather than reported as ordinarily missing. Private to this module: the
 * relation callers read is `compareNameParts` below.
 */
const possibleCaseVariant = (left: string, right: string): boolean => {
  if (isAsciiName(left) && isAsciiName(right)) {
    return lowercaseAscii(left) === lowercaseAscii(right);
  }
  return true;
};

/**
 * The proven relation between two spellings of one database, table or view name part:
 * - `exact` — the spellings are identical;
 * - `case-variant` — the part keys are equal but the spellings differ. A non-ASCII part keys
 *   exactly, so the differing characters must be ASCII letters differing only in case: the case
 *   difference is PROVEN by the ASCII fold, whatever the setting;
 * - `distinct` — PROVEN distinct: both spellings are all-ASCII and their proven folds differ.
 *   No non-ASCII pair is ever called distinct — no length or position premise is claimed (review
 *   turn 21 blocker 3);
 * - `unproven` — a non-ASCII character is involved and the spellings are neither exact nor
 *   proven fold-equal. No fold is proven in either direction (MySQL stored ΟΣ as οσ where
 *   JavaScript folds to ος, and İ as i where JavaScript produces i+U+0307), so the pair may
 *   alias: callers refuse it with the dedicated diagnostic instead of asserting a case relation
 *   or reporting an ordinary absence. No Unicode mapping is invented to decide any of it.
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
