// `fts5`, whose arguments are read as `fts5ConfigParse` of SQLite 3.54.1 reads them: each one is a
// column, `name [UNINDEXED]`, or an option, `name = value`, in FTS5's own quoting.
import type { ModuleArgument } from "../codecs/create-virtual-table.ts";
import { foldIdentifier } from "../schema-identity.ts";
import {
  argumentsOf,
  argumentText,
  columnName,
  dequoted,
  isModuleRefusal,
  literal,
  passed,
  refuse,
  untyped,
} from "./shared.ts";
import type { KnownModule, ModuleContext, ModuleRefusal } from "./shared.ts";

export interface Fts5Column {
  readonly name: string;
  readonly unindexed?: true;
}

/** An option at its default is absent. */
export interface Fts5Definition {
  readonly columns: readonly Fts5Column[];
  readonly columnsize?: false;
  /**
   * Absent when the table stores its text, empty for a contentless table, and otherwise the folded
   * name of the external source.
   */
  readonly content?: string;
  readonly contentlessDelete?: true;
  readonly contentlessUnindexed?: true;
  /** The folded column, when it is not `rowid`. */
  readonly contentRowid?: string;
  readonly detail?: "columns" | "none";
  readonly locale?: true;
  /** The prefix lengths as given: their order is that of the indexes. */
  readonly prefix?: readonly number[];
  readonly tokendata?: true;
  /** The tokenizer and its arguments, when they are not `unicode61` alone. */
  readonly tokenize?: readonly string[];
}

/** The option names in the order in which SQLite matches a prefix of one. */
const options = [
  "prefix",
  "tokenize",
  "content",
  "contentless_delete",
  "contentless_unindexed",
  "content_rowid",
  "columnsize",
  "locale",
  "detail",
  "tokendata",
] as const;

const bareword = /^[A-Za-z0-9_\u0080-￿]+/;
const quoted = /^(?:'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\])/;

/** FTS5 skips spaces only: a line break or a comment is part of the word that follows. */
const skipSpaces = (text: string) => text.replace(/^ +/, "");

/** The word at the start of `text`, quoted or bare, and what follows it. */
const word = (text: string) => {
  const inQuotes = quoted.exec(text)?.[0];
  const found = inQuotes ?? bareword.exec(text)?.[0];
  return found === undefined
    ? undefined
    : {
        quoted: inQuotes !== undefined,
        rest: text.slice(found.length),
        value: dequoted(found),
      };
};

/** One argument as `[name, value]` of an option, or `[name, option?]` of a column. */
const parts = (source: string) => {
  const first = word(source);
  if (!first) {
    return undefined;
  }
  let rest = skipSpaces(first.rest);
  const option = rest.startsWith("=");
  if (option) {
    if (first.quoted) {
      return undefined;
    }
    rest = skipSpaces(rest.slice(1));
  }
  const second = rest ? word(rest) : undefined;
  return rest && second?.rest !== ""
    ? undefined
    : { name: first.value, option, value: second?.value };
};

const malformed = (option: string) => refuse(`malformed ${option}=... directive`);
const repeated = (option: string) => refuse(`multiple ${option}=... directives`);

const readPrefix = (value: string, found: number[]): ModuleRefusal | undefined => {
  let at = 0;
  const skip = () => {
    while (value[at] === " ") {
      at += 1;
    }
  };
  for (let first = true; ; first = false) {
    skip();
    if (!first && value[at] === ",") {
      at += 1;
      skip();
    } else if (at >= value.length) {
      return undefined;
    }
    const digits = /^\d+/.exec(value.slice(at))?.[0];
    if (digits === undefined) {
      return malformed("prefix");
    }
    if (found.length === 31) {
      return refuse("too many prefix indexes (max 31)");
    }
    const length = Number(digits);
    if (length <= 0 || length >= 1000) {
      return refuse("prefix length out of range (max 999)");
    }
    found.push(length);
    at += digits.length;
  }
};

/** The tokenizer and its arguments: barewords and `'…'` literals. */
const tokenizerWords = (value: string): string[] | ModuleRefusal => {
  const found: string[] = [];
  let rest = value;
  while (rest) {
    const start = skipSpaces(rest);
    const next = start.startsWith("'") || bareword.test(start) ? word(start) : undefined;
    if (!next) {
      return refuse("parse error in tokenize directive");
    }
    found.push(next.value);
    rest = skipSpaces(next.rest);
  }
  return found;
};

const categories: Readonly<Record<string, string>> = {
  C: "*cfnos",
  L: "*lmotuC",
  M: "*cen",
  N: "*dlo",
  P: "*cdefios",
  S: "*ckmo",
  Z: "*lps",
};

/** Only the first two characters of a category are read. */
const validCategories = (value: string) =>
  value
    .split(/[ \t]+/)
    .filter(Boolean)
    .every(
      ([major = "", minor]) =>
        Object.hasOwn(categories, major) &&
        minor !== undefined &&
        categories[major]!.includes(minor),
    );

const flag = (value: string) => value === "0" || value === "1";
const diacritics = (value: string) => flag(value) || value === "2";
const anyText = () => true;

/** The arguments of each tokenizer of SQLite's build that takes `name value` pairs. */
const tokenizerArguments: Readonly<
  Record<string, Readonly<Record<string, (value: string) => boolean>>>
> = {
  ascii: { separators: anyText, tokenchars: anyText },
  trigram: { case_sensitive: flag, remove_diacritics: diacritics },
  unicode61: {
    categories: validCategories,
    remove_diacritics: diacritics,
    separators: anyText,
    tokenchars: anyText,
  },
};

const pairs = (list: readonly string[]) =>
  Array.from(
    { length: Math.ceil(list.length / 2) },
    (_, index) => [foldIdentifier(list[index * 2]!), list[index * 2 + 1]] as const,
  );

const isTokenizer = (name: string) => name === "porter" || Object.hasOwn(tokenizerArguments, name);

/** Whether the constructor of the tokenizer takes the arguments. */
const constructs = (name: string, args: readonly string[]): boolean => {
  if (name === "porter") {
    const [base = "unicode61", ...rest] = args;
    const folded = foldIdentifier(base);
    return isTokenizer(folded) && constructs(folded, rest);
  }
  const known = tokenizerArguments[name]!;
  const given = pairs(args);
  // `case_sensitive` and `remove_diacritics` of `trigram` exclude each other; the last one wins.
  const last = new Map(given);
  return (
    given.every(
      ([key, value]) => value !== undefined && Object.hasOwn(known, key) && known[key]!(value),
    ) &&
    !(
      name === "trigram" &&
      last.get("case_sensitive") === "1" &&
      (last.get("remove_diacritics") ?? "0") !== "0"
    )
  );
};

/** Names are case-insensitive; `porter` alone is `porter unicode61`. */
const canonicalTokenizer = ([name, ...args]: readonly string[]): string[] => {
  const folded = foldIdentifier(name!);
  if (folded !== "porter") {
    return [folded, ...args.map((item, index) => (index % 2 ? item : foldIdentifier(item)))];
  }
  const base = args.length ? canonicalTokenizer(args) : [];
  return ["porter", ...(base.length === 1 && base[0] === "unicode61" ? [] : base)];
};

interface State {
  readonly columns: Fts5Column[];
  columnsize?: boolean;
  content?: string;
  contentlessDelete?: boolean;
  contentlessUnindexed?: boolean;
  contentRowid?: string;
  detail?: "columns" | "full" | "none";
  locale?: boolean;
  readonly prefix: number[];
  tokendata?: boolean;
  tokenize?: readonly string[];
}

/** The options that are `0` or `1`, of which the last one given wins. */
const switches = {
  columnsize: "columnsize",
  contentless_delete: "contentlessDelete",
  // SQLite's message for a bad `contentless_unindexed` names `contentless_delete`.
  contentless_unindexed: "contentlessUnindexed",
  locale: "locale",
  tokendata: "tokendata",
} as const;

const readOption = (state: State, name: string, value: string): ModuleRefusal | undefined => {
  const written = foldIdentifier(name);
  const option = options.find((item) => item.startsWith(written));
  switch (option) {
    case undefined: {
      return refuse(`unrecognized option: "${name}"`);
    }
    case "prefix": {
      return readPrefix(value, state.prefix);
    }
    case "tokenize": {
      if (state.tokenize !== undefined) {
        return repeated(option);
      }
      const list = tokenizerWords(value);
      if (isModuleRefusal(list)) {
        return list;
      }
      state.tokenize = list;
      return undefined;
    }
    case "content": {
      if (state.content !== undefined) {
        return repeated(option);
      }
      state.content = foldIdentifier(value);
      return undefined;
    }
    case "content_rowid": {
      if (state.contentRowid !== undefined) {
        return repeated(option);
      }
      state.contentRowid = foldIdentifier(value);
      return undefined;
    }
    case "detail": {
      const start = foldIdentifier(value);
      const matches = (["none", "full", "columns"] as const).filter((item) =>
        item.startsWith(start),
      );
      if (matches.length !== 1) {
        return malformed(option);
      }
      state.detail = matches[0]!;
      return undefined;
    }
    default: {
      if (!flag(value)) {
        return malformed(option === "contentless_unindexed" ? "contentless_delete" : option);
      }
      state[switches[option]] = value === "1";
      return undefined;
    }
  }
};

const readColumn = (
  state: State,
  name: string,
  option: string | undefined,
): ModuleRefusal | undefined => {
  const folded = foldIdentifier(name);
  if (folded === "rank" || folded === "rowid") {
    return refuse(`reserved fts5 column name: ${name}`);
  }
  if (option !== undefined && foldIdentifier(option) !== "unindexed") {
    return refuse(`unrecognized column option: ${option}`);
  }
  state.columns.push({ name, ...(option === undefined ? {} : { unindexed: true }) });
  return undefined;
};

/** The checks of the options together, then of the tokenizer and of the declared table. */
const checked = (state: State, table: string): ModuleRefusal | undefined => {
  const contentless = state.content === "";
  if (state.contentlessDelete && !contentless) {
    return refuse("contentless_delete=1 requires a contentless table");
  }
  if (state.contentlessDelete && state.columnsize === false) {
    return refuse("contentless_delete=1 is incompatible with columnsize=0");
  }
  if (state.contentlessUnindexed && !contentless) {
    return refuse("contentless_unindexed=1 requires a contentless table");
  }
  const [tokenizer, ...args] = state.tokenize ?? [];
  if (tokenizer !== undefined) {
    const folded = foldIdentifier(tokenizer);
    if (!isTokenizer(folded)) {
      return refuse(`no such tokenizer: ${tokenizer}`);
    }
    if (!constructs(folded, args)) {
      return refuse("error in tokenizer constructor");
    }
  }
  const names = [table, ...state.columns.map((column) => column.name)].map(foldIdentifier);
  return state.columns.length && new Set(names).size === names.length
    ? undefined
    : refuse(`vtable constructor failed: ${table}`);
};

const definitionOf = (state: State): Fts5Definition => {
  const tokenize = state.tokenize?.length ? canonicalTokenizer(state.tokenize) : ["unicode61"];
  return {
    columns: state.columns,
    ...(state.columnsize === false ? { columnsize: false as const } : {}),
    ...(state.content === undefined ? {} : { content: state.content }),
    ...(state.contentlessDelete ? { contentlessDelete: true as const } : {}),
    ...(state.contentlessUnindexed ? { contentlessUnindexed: true as const } : {}),
    ...(state.contentRowid === undefined || state.contentRowid === "rowid"
      ? {}
      : { contentRowid: state.contentRowid }),
    ...(state.detail === undefined || state.detail === "full" ? {} : { detail: state.detail }),
    ...(state.locale ? { locale: true as const } : {}),
    ...(state.prefix.length ? { prefix: state.prefix } : {}),
    ...(state.tokendata ? { tokendata: true as const } : {}),
    ...(tokenize.length === 1 && tokenize[0] === "unicode61" ? {} : { tokenize }),
  };
};

const read = (
  args: readonly ModuleArgument[],
  { name: table }: ModuleContext,
): Fts5Definition | ModuleRefusal => {
  if (foldIdentifier(table) === "rank") {
    return refuse(`reserved fts5 table name: ${table}`);
  }
  const state: State = { columns: [], prefix: [] };
  for (const argument of passed(args)) {
    const source = argumentText(argument);
    const found = parts(source);
    if (!found) {
      return refuse(`parse error in "${source}"`);
    }
    const refusal = found.option
      ? readOption(state, found.name, found.value ?? "")
      : readColumn(state, found.name, found.value);
    if (refusal) {
      return refusal;
    }
  }
  return checked(state, table) ?? definitionOf(state);
};

const tokenizerText = (words: readonly string[]) =>
  words.map((item) => (bareword.exec(item)?.[0] === item ? item : literal(item))).join(" ");

/** Columns, then the options in the order of `Fts5Definition`'s canonical text. */
const write = (definition: Fts5Definition) => {
  const { columns, content, contentRowid, detail, prefix, tokenize } = definition;
  return argumentsOf(
    [
      ...columns.map(
        ({ name, unindexed }) => `${columnName(name)}${unindexed ? " UNINDEXED" : ""}`,
      ),
      tokenize && `tokenize=${literal(tokenizerText(tokenize))}`,
      prefix && `prefix=${literal(prefix.join(" "))}`,
      content !== undefined && `content=${literal(content)}`,
      contentRowid !== undefined && `content_rowid=${literal(contentRowid)}`,
      definition.contentlessDelete && "contentless_delete=1",
      definition.contentlessUnindexed && "contentless_unindexed=1",
      definition.columnsize === false && "columnsize=0",
      detail && `detail=${detail}`,
      definition.locale && "locale=1",
      definition.tokendata && "tokendata=1",
    ].filter((item): item is string => typeof item === "string"),
  );
};

export const fts5: KnownModule<Fts5Definition> = {
  columns: ({ columns }, table) => [
    ...columns.map(({ name }) => untyped(name)),
    untyped(table, true),
    untyped("rank", true),
  ],
  read,
  readOnly: false,
  // External content is read from another table.
  readsAnyTable: ({ content }) => Boolean(content),
  rowid: true,
  write,
};
