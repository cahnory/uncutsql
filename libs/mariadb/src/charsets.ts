import type { CharsetTable } from "@uncutsql/mysql";

/*
 * MariaDB 12.3.4's charset table for the subset's charsets (ADR 0012 rows 14 and 15, probe P9).
 * `INFORMATION_SCHEMA.COLLATIONS` lists 4, 10, 35 and 78 collations for them; the `uca1400`
 * collations, the utf8 defaults among them, appear only under their full names in
 * `COLLATION_CHARACTER_SET_APPLICABILITY`, which therefore defines the table. A `0900` name is an
 * alias the server reports as written, so it is a collation of its own here.
 */

/**
 * The default collation of each charset, from `CHARACTER_SETS` (the utf8 ones from
 * `character_set_collations`), in the order messages list the charsets.
 */
export const defaultCollations: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries([
    ["utf8mb4", "utf8mb4_uca1400_ai_ci"],
    ["utf8mb3", "utf8mb3_uca1400_ai_ci"],
    ["latin1", "latin1_swedish_ci"],
    ["ascii", "ascii_general_ci"],
  ]),
);

/** The language-specific `_ci` collations of the utf8 charsets, also the `uca1400` tailorings. */
const locales = [
  "icelandic",
  "latvian",
  "romanian",
  "slovenian",
  "polish",
  "estonian",
  "spanish",
  "swedish",
  "turkish",
  "czech",
  "danish",
  "lithuanian",
  "slovak",
  "spanish2",
  "roman",
  "persian",
  "esperanto",
  "hungarian",
  "sinhala",
  "german2",
  "croatian",
  "vietnamese",
];

/** The collations of a utf8 charset that `COLLATIONS` lists for both utf8mb3 and utf8mb4. */
const utf8Collations = (charset: string): readonly string[] =>
  [
    "general_ci",
    "general_nopad_ci",
    "bin",
    "nopad_bin",
    "unicode_ci",
    "unicode_nopad_ci",
    "unicode_520_ci",
    "unicode_520_nopad_ci",
    ...locales.map((locale) => `${locale}_ci`),
    "croatian_mysql561_ci",
    "myanmar_ci",
    "thai_520_w2",
    "general1400_as_ci",
  ].map((suffix) => `${charset}_${suffix}`);

/** The 8 variants of each `uca1400` tailoring: pad or not, accent and case sensitivity. */
const ucaVariants = ["", "nopad_"].flatMap((pad) =>
  ["ai_ci", "ai_cs", "as_ci", "as_cs"].map((sensitivity) => `${pad}${sensitivity}`),
);

/** The `uca1400` collations of a utf8 charset, listed only in the applicability view. */
const uca1400Collations = (charset: string): readonly string[] =>
  [null, ...locales].flatMap((locale) =>
    ucaVariants.map(
      (variant) => `${charset}_uca1400_${locale === null ? "" : `${locale}_`}${variant}`,
    ),
  );

/** The `0900` locales of utf8mb4's MySQL-compatible aliases. */
const aliasLocales = [
  "de_pb",
  "is",
  "lv",
  "ro",
  "sl",
  "pl",
  "et",
  "es",
  "sv",
  "tr",
  "cs",
  "da",
  "lt",
  "sk",
  "es_trad",
  "la",
  "eo",
  "hu",
  "hr",
  "vi",
];

const collationList: Readonly<Record<string, readonly string[]>> = {
  ascii: ["ascii_general_ci", "ascii_general_nopad_ci", "ascii_bin", "ascii_nopad_bin"],
  latin1: [
    "latin1_german1_ci",
    "latin1_swedish_ci",
    "latin1_swedish_nopad_ci",
    "latin1_danish_ci",
    "latin1_german2_ci",
    "latin1_bin",
    "latin1_nopad_bin",
    "latin1_general_ci",
    "latin1_general_cs",
    "latin1_spanish_ci",
  ],
  utf8mb3: [
    ...utf8Collations("utf8mb3"),
    "utf8mb3_general_mysql500_ci",
    ...uca1400Collations("utf8mb3"),
  ],
  utf8mb4: [
    ...utf8Collations("utf8mb4"),
    "utf8mb4_0900_ai_ci",
    "utf8mb4_0900_as_ci",
    "utf8mb4_0900_as_cs",
    "utf8mb4_0900_bin",
    ...aliasLocales.flatMap((locale) => [
      `utf8mb4_${locale}_0900_ai_ci`,
      `utf8mb4_${locale}_0900_as_cs`,
    ]),
    ...uca1400Collations("utf8mb4"),
  ],
};

/**
 * Each collation of the subset's charsets, by full name, mapped to its charset: the
 * `FULL_COLLATION_NAME`s of `COLLATION_CHARACTER_SET_APPLICABILITY` (4, 10, 219 and 262).
 */
export const collationCharsets: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    Object.entries(collationList).flatMap(([charset, collations]) =>
      collations.map((collation) => [collation, charset]),
    ),
  ),
);

/** MariaDB 12.3.4's charset table, the `charsets` field of its model profile. */
export const mariadbCharsets: CharsetTable = Object.freeze({
  collations: collationCharsets,
  defaults: defaultCollations,
});
