import { Data, Result } from "effect";

/**
 * The charsets of ADR 0009 Decision 5 with their default collations, as in MySQL 8.4's
 * `INFORMATION_SCHEMA.CHARACTER_SETS` (with `default_collation_for_utf8mb4` at its default).
 */
export const defaultCollations: Readonly<Record<string, string>> = Object.freeze({
  ascii: "ascii_general_ci",
  latin1: "latin1_swedish_ci",
  utf8mb3: "utf8mb3_general_ci",
  utf8mb4: "utf8mb4_0900_ai_ci",
});

const utf8Locales = [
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

const utf8Collations = (charset: string): readonly string[] => [
  `${charset}_general_ci`,
  `${charset}_bin`,
  `${charset}_unicode_ci`,
  `${charset}_unicode_520_ci`,
  ...utf8Locales.map((locale) => `${charset}_${locale}_ci`),
];

const uca900Locales = [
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
  "ru",
  "nb",
  "nn",
  "sr_latn",
  "bs",
  "bg",
  "gl",
  "mn_cyrl",
];

const collationList: Readonly<Record<string, readonly string[]>> = {
  ascii: ["ascii_general_ci", "ascii_bin"],
  latin1: [
    "latin1_german1_ci",
    "latin1_swedish_ci",
    "latin1_danish_ci",
    "latin1_german2_ci",
    "latin1_bin",
    "latin1_general_ci",
    "latin1_general_cs",
    "latin1_spanish_ci",
  ],
  utf8mb3: [...utf8Collations("utf8mb3"), "utf8mb3_tolower_ci", "utf8mb3_general_mysql500_ci"],
  utf8mb4: [
    ...utf8Collations("utf8mb4"),
    "utf8mb4_0900_ai_ci",
    "utf8mb4_0900_as_ci",
    "utf8mb4_0900_as_cs",
    "utf8mb4_0900_bin",
    ...uca900Locales.flatMap((locale) => [
      `utf8mb4_${locale}_0900_ai_ci`,
      `utf8mb4_${locale}_0900_as_cs`,
    ]),
    "utf8mb4_ja_0900_as_cs",
    "utf8mb4_ja_0900_as_cs_ks",
    "utf8mb4_zh_0900_as_cs",
  ],
};

/**
 * Each collation of the subset's charsets, mapped to its charset, as in MySQL 8.4's
 * `INFORMATION_SCHEMA.COLLATIONS`. Written from the 8.4 manual; DIA-10-7's native test compares
 * it with the server.
 */
export const collationCharsets: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    Object.entries(collationList).flatMap(([charset, collations]) =>
      collations.map((collation) => [collation, charset]),
    ),
  ),
);

export class CharsetError extends Data.TaggedError("CharsetError")<{
  readonly message: string;
}> {}

/** A charset and its collation, both canonical. */
export interface CharsetPair {
  readonly charset: string;
  readonly collation: string;
}

/** Lower-cases a charset name and maps the deprecated alias `utf8` to `utf8mb3`. */
export const canonicalCharset = (name: string): string => {
  const lower = name.toLowerCase();
  return lower === "utf8" ? "utf8mb3" : lower;
};

/** Lower-cases a collation name and maps `utf8_…` to `utf8mb3_…`. */
export const canonicalCollation = (name: string): string => {
  const lower = name.toLowerCase();
  return lower.startsWith("utf8_") ? `utf8mb3_${lower.slice("utf8_".length)}` : lower;
};

const fail = (message: string) => Result.fail(new CharsetError({ message }));

export const binaryCharsetMessage =
  "CHARACTER SET binary turns a string type into a binary one: use BINARY, VARBINARY or BLOB";

/** The canonical name of a supported charset, or a diagnostic. */
export const resolveCharset = (name: string): Result.Result<string, CharsetError> => {
  const charset = canonicalCharset(name);
  if (charset === "binary") {
    return fail(binaryCharsetMessage);
  }
  return Object.hasOwn(defaultCollations, charset)
    ? Result.succeed(charset)
    : fail(`unsupported charset ${name}: use utf8mb4, utf8mb3, latin1 or ascii`);
};

/** The canonical name of a collation of a supported charset, or a diagnostic. */
export const resolveCollation = (name: string): Result.Result<string, CharsetError> => {
  const collation = canonicalCollation(name);
  if (collation === "binary") {
    return fail(binaryCharsetMessage);
  }
  return Object.hasOwn(collationCharsets, collation)
    ? Result.succeed(collation)
    : fail(
        `unknown collation ${name} (the supported charsets are utf8mb4, utf8mb3, latin1 and ascii)`,
      );
};

/**
 * The canonical pair of a declared charset and/or collation: a collation alone implies its
 * charset, a charset alone its default collation. Both absent gives `undefined`. An unknown
 * charset or collation, `binary`, and a collation of another charset are diagnostics.
 */
export const resolveCharsetPair = (declared: {
  readonly charset?: string | undefined;
  readonly collation?: string | undefined;
}): Result.Result<CharsetPair | undefined, CharsetError> => {
  const { charset, collation } = declared;
  if (charset === undefined && collation === undefined) {
    return Result.succeed(undefined);
  }
  if (collation === undefined) {
    return Result.map(resolveCharset(charset!), (name) => ({
      charset: name,
      collation: defaultCollations[name]!,
    }));
  }
  return Result.flatMap(resolveCollation(collation), (resolved) => {
    const owner = collationCharsets[resolved]!;
    if (charset === undefined) {
      return Result.succeed({ charset: owner, collation: resolved });
    }
    return Result.flatMap(resolveCharset(charset), (name) =>
      name === owner
        ? Result.succeed({ charset: name, collation: resolved })
        : fail(`COLLATION '${resolved}' is not valid for CHARACTER SET '${name}'`),
    );
  });
};

/** The diagnostic for `CHARACTER SET` or `COLLATE` on a type that has no charset. */
export const noCharsetMessage = (typeName: string): string =>
  `${typeName} has no charset: CHARACTER SET and COLLATE apply to char, varchar, the text types, enum and set`;

// Resolution across levels (Decision 5): a database's and a table's options, and inheritance.

/** A `CHARACTER SET` or `COLLATE` option of a database or a table. */
export type CharsetOption =
  | { readonly _tag: "CharacterSet"; readonly charset: string }
  | { readonly _tag: "Collate"; readonly collation: string };

/**
 * The canonical pair of a database's or table's options: the declared charset and collation,
 * resolved as `resolveCharsetPair` does, or `undefined` when neither is declared. Repeating an
 * option with another value is a diagnostic, as MySQL reports conflicting declarations.
 */
export const optionsCharsetPair = (
  options: readonly { readonly _tag: string }[],
): Result.Result<CharsetPair | undefined, CharsetError> => {
  let charset: string | undefined;
  let collation: string | undefined;
  for (const option of options as readonly CharsetOption[]) {
    if (option._tag === "CharacterSet") {
      if (charset !== undefined && canonicalCharset(charset) !== canonicalCharset(option.charset)) {
        return fail(`conflicting CHARACTER SET declarations '${charset}' and '${option.charset}'`);
      }
      charset = option.charset;
    } else if (option._tag === "Collate") {
      if (
        collation !== undefined &&
        canonicalCollation(collation) !== canonicalCollation(option.collation)
      ) {
        return fail(`conflicting COLLATE declarations '${collation}' and '${option.collation}'`);
      }
      collation = option.collation;
    }
  }
  return resolveCharsetPair({ charset, collation });
};

/**
 * Whether a model value is a canonical, supported pair: a known charset in its canonical
 * spelling and one of its collations.
 */
export const isCanonicalPair = (charset: unknown, collation: unknown): boolean =>
  typeof charset === "string" &&
  typeof collation === "string" &&
  Object.hasOwn(defaultCollations, charset) &&
  Object.hasOwn(collationCharsets, collation) &&
  collationCharsets[collation] === charset;

/**
 * A column data type with the inherited pair filled in: a charset type without its own charset
 * takes the table's resolved pair. Other types, and types with their own pair, are unchanged.
 */
export const inheritCharset = <T extends { readonly name: string }>(
  dataType: T,
  isCharsetType: boolean,
  inherited: CharsetPair | undefined,
): T =>
  !isCharsetType || inherited === undefined || Object.hasOwn(dataType, "charset")
    ? dataType
    : { ...dataType, charset: inherited.charset, collation: inherited.collation };
