/** DuckDB whitespace: space, tab, line feed, carriage return, vertical tab and form feed. */
export const isWhitespace = (char: string | undefined): boolean =>
  char !== undefined && /^[ \t\n\r\v\f]$/.test(char);

/** Line comments end at a line feed or a carriage return, which is left for the whitespace rule. */
export const isLineEnd = (char: string | undefined): boolean => char === "\n" || char === "\r";

/** ASCII decimal digit. */
export const isDigit = (char: string | undefined): boolean =>
  char !== undefined && /^[0-9]$/.test(char);

/** The first character of a bare identifier: `[A-Za-z_]`. */
export const isBareIdentifierStart = (char: string | undefined): boolean =>
  char !== undefined && /^[A-Za-z_]$/.test(char);

/** A later character of a bare identifier: `[A-Za-z0-9_]`. */
export const isBareIdentifierPart = (char: string | undefined): boolean =>
  isBareIdentifierStart(char) || isDigit(char);

/** A character outside ASCII. */
export const isNonAscii = (char: string | undefined): boolean =>
  char !== undefined && char.charCodeAt(0) > 0x7f;

/**
 * A character that would continue a word in DuckDB: a bare identifier part, `$` or a non-ASCII
 * character. A keyword or number directly followed by one is not a complete token.
 */
export const isWordCharacter = (char: string | undefined): boolean =>
  isBareIdentifierPart(char) || char === "$" || isNonAscii(char);

/** Folds ASCII letters to lower case and leaves every other character unchanged. */
export const lowercaseAscii = (text: string): string =>
  text.replace(/[A-Z]/g, (char) => char.toLowerCase());

/** Folds ASCII letters to upper case and leaves every other character unchanged. */
export const uppercaseAscii = (text: string): string =>
  text.replace(/[a-z]/g, (char) => char.toUpperCase());
