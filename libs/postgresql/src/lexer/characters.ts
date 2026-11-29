/** PostgreSQL whitespace: space, tab, line feed, carriage return, form feed and vertical tab. */
export const isWhitespace = (char: string | undefined): boolean =>
  char !== undefined && /^[ \t\n\r\f\v]$/.test(char);

/** Line comments end at a line feed or a carriage return, which is left for the whitespace rule. */
export const isLineEnd = (char: string | undefined): boolean => char === "\n" || char === "\r";

/** PostgreSQL treats every non-ASCII character as a letter. Surrogate halves are code units in that range. */
export const identifierStart = /^[A-Za-z_\u0080-￿]$/;

export const identifierPart = /^[A-Za-z0-9_$\u0080-￿]$/;

export const isDigit = (char: string | undefined): boolean =>
  char !== undefined && char >= "0" && char <= "9";

/** Folds ASCII letters only, like PostgreSQL's `downcase_identifier` under UTF-8. */
export const lowercaseAscii = (text: string): string =>
  text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

export const uppercaseAscii = (text: string): string =>
  text.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
