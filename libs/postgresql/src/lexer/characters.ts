/** PostgreSQL whitespace: space, tab, line feed, carriage return, form feed and vertical tab. */
export const isWhitespace = (char: string | undefined): boolean =>
  char !== undefined && /^[ \t\n\r\f\v]$/.test(char);

/** Line comments end at a line feed or a carriage return, which is left for the whitespace rule. */
export const isLineEnd = (char: string | undefined): boolean => char === "\n" || char === "\r";
