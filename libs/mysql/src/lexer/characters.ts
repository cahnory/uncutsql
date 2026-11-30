/** MySQL whitespace: space, tab, line feed, carriage return, vertical tab and form feed. */
export const isWhitespace = (char: string | undefined): boolean =>
  char !== undefined && /^[ \t\n\r\v\f]$/.test(char);

/** Line comments end at a line feed or a carriage return, which is left for the whitespace rule. */
export const isLineEnd = (char: string | undefined): boolean => char === "\n" || char === "\r";

/** ASCII control characters (U+0000–U+001F and U+007F), which may follow `--` to start a comment. */
export const isControlCharacter = (char: string | undefined): boolean => {
  const code = char?.charCodeAt(0);
  return code !== undefined && (code <= 0x1f || code === 0x7f);
};

/** Bare identifier characters: `[0-9A-Za-z$_]` and U+0080–U+FFFF. */
export const identifierCharacter = /^[0-9A-Za-z$_\u0080-￿]$/;
