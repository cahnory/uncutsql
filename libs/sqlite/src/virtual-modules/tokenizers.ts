// The tokenizers of FTS3, FTS4 and `fts3tokenize` in SQLite's build; their names are
// case-sensitive.
const tokenizers: ReadonlySet<string> = new Set(["porter", "simple", "unicode61"]);

export const isFtsTokenizer = (name: string) => tokenizers.has(name);

const unicodeOption = /^(?:remove_diacritics=[012]$|tokenchars=|separators=)/;

/** Whether the tokenizer takes the arguments. The second one of `simple` must be ASCII. */
export const constructsTokenizer = (name: string, args: readonly string[]): boolean =>
  name === "unicode61"
    ? args.every((item) => unicodeOption.test(item))
    : name !== "simple" || [...(args[1] ?? "")].every((item) => item.codePointAt(0)! < 0x80);
