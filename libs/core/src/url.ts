/**
 * `url` with its database replaced: the path of `scheme://authority/database`, keeping the query.
 * The drivers ignore a `database` option beside a URL.
 */
export const urlWithDatabase = (url: string, database: string): string =>
  url.replace(
    /^([^:]+:\/\/[^/?#]*)(?:\/[^?#]*)?/,
    (_, authority: string) => `${authority}/${encodeURIComponent(database)}`,
  );
