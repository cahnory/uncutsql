// `fts3` and `fts4`, whose arguments are read as `fts3InitVtab` of SQLite 3.54.1 reads them: a
// tokenizer, an `fts4` option, `name=value` without a space before `=`, or a column, whose name is
// the first word.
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
import type { ColumnsOf, KnownModule, ModuleContext, ModuleRefusal } from "./shared.ts";
import { constructsTokenizer, isFtsTokenizer } from "./tokenizers.ts";

/** An option at its default is absent. */
export interface Fts3Definition {
  /** Absent when an external source gives them. */
  readonly columns?: readonly string[];
  readonly compress?: string;
  /** As `Fts5Definition.content`. */
  readonly content?: string;
  readonly languageid?: string;
  readonly matchinfo?: "fts3";
  /** The folded columns, sorted. */
  readonly notindexed?: readonly string[];
  readonly order?: "desc";
  /** The prefix lengths as given: their order is that of the indexes. */
  readonly prefix?: readonly number[];
  /** The tokenizer and its arguments, when they are not `simple`'s defaults. */
  readonly tokenize?: readonly string[];
  readonly uncompress?: string;
}

const idCharacter = /[A-Za-z0-9_$\u0080-￿]/;
const ftsWord =
  /'(?:[^']|'')*'?|"(?:[^"]|"")*"?|`(?:[^`]|``)*`?|\[[^\]]*\]?|[A-Za-z0-9_$\u0080-￿]+/g;

/** The words of `text`, dequoted; SQLite skips the character that follows each one. */
const words = (text: string): string[] => {
  const found: string[] = [];
  for (let at = 0; ; at = ftsWord.lastIndex + 1) {
    ftsWord.lastIndex = at;
    const match = ftsWord.exec(text)?.[0];
    if (match === undefined) {
      ftsWord.lastIndex = 0;
      return found;
    }
    found.push(dequoted(match));
  }
};

const isTokenize = (text: string) =>
  text.length > 8 && foldIdentifier(text.slice(0, 8)) === "tokenize" && !idCharacter.test(text[8]!);

const readTokenizer = (text: string): readonly string[] | ModuleRefusal => {
  const [name = "", ...args] = words(text);
  if (!isFtsTokenizer(name)) {
    return refuse(`unknown tokenizer: ${name}`);
  }
  return constructsTokenizer(name, args) ? [name, ...args] : refuse("unknown tokenizer");
};

/** `porter` ignores its arguments, and `simple` its first one. */
const canonicalTokenizer = ([name, ...args]: readonly string[]): readonly string[] | undefined => {
  if (name === "porter") {
    return ["porter"];
  }
  if (name === "simple") {
    return args.length < 2 ? undefined : ["simple", ...args.slice(0, 2)];
  }
  return [name!, ...args];
};

/**
 * The lengths of `fts3PrefixParameter`: one per comma plus one, each followed by any character. A
 * zero, or a length over ten million, makes no index.
 */
const readPrefix = (value: string): readonly number[] | ModuleRefusal => {
  const found: number[] = [];
  let at = 0;
  for (let left = value ? value.split(",").length : 0; left > 0; left -= 1) {
    const start = at;
    let length = 0;
    while (/\d/.test(value[at] ?? "")) {
      length = length * 10 + Number(value[at]);
      if (length > 10_000_000) {
        length = 0;
        break;
      }
      at += 1;
    }
    if (at === start) {
      return refuse(`error parsing prefix parameter: ${value}`);
    }
    if (length) {
      found.push(length);
    }
    at += 1;
  }
  return found;
};

const options = [
  "matchinfo",
  "prefix",
  "compress",
  "uncompress",
  "order",
  "content",
  "languageid",
  "notindexed",
] as const;

interface State {
  readonly columns: string[];
  compress?: string;
  /** As written: SQLite names it so in its message. */
  content?: string;
  languageid?: string;
  matchinfo?: "fts3";
  readonly notindexed: string[];
  order?: string;
  prefix?: string;
  tokenize?: readonly string[];
  uncompress?: string;
}

const readOption = (state: State, source: string, at: number): ModuleRefusal | undefined => {
  const key = foldIdentifier(source.slice(0, at));
  const option = options.find((item) => item === key);
  const value = dequoted(source.slice(at + 1));
  const folded = foldIdentifier(value);
  switch (option) {
    case undefined: {
      return refuse(`unrecognized parameter: ${source}`);
    }
    case "matchinfo": {
      if (folded !== "fts3") {
        return refuse(`unrecognized matchinfo: ${value}`);
      }
      state.matchinfo = folded;
      return undefined;
    }
    case "order": {
      if (folded !== "asc" && folded !== "desc") {
        return refuse(`unrecognized order: ${value}`);
      }
      state.order = folded;
      return undefined;
    }
    case "notindexed": {
      state.notindexed.push(value);
      return undefined;
    }
    default: {
      state[option] = value;
      return undefined;
    }
  }
};

const readArgument = (state: State, source: string, four: boolean): ModuleRefusal | undefined => {
  if (!state.tokenize && isTokenize(source)) {
    const tokenizer = readTokenizer(source.slice(9));
    if (isModuleRefusal(tokenizer)) {
      return tokenizer;
    }
    state.tokenize = tokenizer;
    return undefined;
  }
  const at = four ? source.indexOf("=") : -1;
  if (at >= 0) {
    return readOption(state, source, at);
  }
  state.columns.push(words(source)[0] ?? "");
  return undefined;
};

/** The source's columns without the language id one; `undefined` when they are not known. */
const externalColumns = (
  content: string,
  languageid: string | undefined,
  columnsOf: ColumnsOf | undefined,
): readonly string[] | "missing" | undefined => {
  const found = columnsOf?.(content);
  if (found === undefined || found === "missing" || languageid === undefined) {
    return found;
  }
  const at = found.findIndex((name) => foldIdentifier(name) === foldIdentifier(languageid));
  const rest = at < 0 ? found : found.toSpliced(at, 1);
  // A source that only has the language id column leaves the default one.
  return rest.length ? rest : ["content"];
};

/** The columns of the table: declared, those of the external source, or `content`. */
const tableColumns = (
  state: State,
  { columnsOf, name, schema }: ModuleContext,
): readonly string[] | ModuleRefusal | undefined => {
  if (state.columns.length) {
    return state.columns;
  }
  if (state.content === undefined) {
    return ["content"];
  }
  if (foldIdentifier(state.content) === foldIdentifier(name)) {
    return refuse(`vtable constructor called recursively: ${name}`);
  }
  const found = externalColumns(state.content, state.languageid, columnsOf);
  return found === "missing" ? refuse(`no such table: ${schema}.${state.content}`) : found;
};

/** The checks that follow the arguments, in SQLite's order. */
const checked = (state: State, context: ModuleContext): Fts3Definition | ModuleRefusal => {
  const columns = tableColumns(state, context);
  if (isModuleRefusal(columns)) {
    return columns;
  }
  const prefix = readPrefix(state.prefix ?? "");
  if (isModuleRefusal(prefix)) {
    return prefix;
  }
  const folded = columns?.map(foldIdentifier);
  const unknown = folded && state.notindexed.find((item) => !folded.includes(foldIdentifier(item)));
  if (unknown !== undefined) {
    return refuse(`no such column: ${unknown}`);
  }
  const external = state.content !== undefined;
  if (!external && (state.compress === undefined) !== (state.uncompress === undefined)) {
    const missing = state.compress === undefined ? "compress" : "uncompress";
    return refuse(`missing ${missing} parameter in fts4 constructor`);
  }
  const names = [context.name, ...(columns ?? []), "docid", state.languageid ?? "__langid"].map(
    foldIdentifier,
  );
  if (new Set(names).size !== names.length) {
    return refuse(`vtable constructor failed: ${context.name}`);
  }
  const tokenize = state.tokenize && canonicalTokenizer(state.tokenize);
  const notindexed = [...new Set(state.notindexed.map(foldIdentifier))].toSorted();
  return {
    ...(external && !state.columns.length ? {} : { columns: columns! }),
    ...(external || state.compress === undefined
      ? {}
      : {
          compress: foldIdentifier(state.compress),
          uncompress: foldIdentifier(state.uncompress!),
        }),
    ...(external ? { content: foldIdentifier(state.content!) } : {}),
    ...(state.languageid === undefined ? {} : { languageid: state.languageid }),
    ...(state.matchinfo ? { matchinfo: state.matchinfo } : {}),
    ...(notindexed.length ? { notindexed } : {}),
    ...(state.order === "desc" ? { order: state.order } : {}),
    ...(prefix.length ? { prefix } : {}),
    ...(tokenize ? { tokenize } : {}),
  };
};

const read =
  (four: boolean) =>
  (args: readonly ModuleArgument[], context: ModuleContext): Fts3Definition | ModuleRefusal => {
    const state: State = { columns: [], notindexed: [] };
    for (const argument of passed(args)) {
      const refusal = readArgument(state, argumentText(argument), four);
      if (refusal) {
        return refusal;
      }
    }
    return checked(state, context);
  };

const bareTokenizerWord = /^[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*$/;
const tokenizerWord = (word: string) =>
  bareTokenizerWord.test(word) ? word : `"${word.replaceAll('"', '""')}"`;

/** Columns, then the options in one order. */
const write = (definition: Fts3Definition) => {
  const { columns, compress, content, languageid, prefix, tokenize, uncompress } = definition;
  // A table without a column has `content`, unless an external source gives the columns.
  const implied = content === undefined && columns?.length === 1 && columns[0] === "content";
  return argumentsOf(
    [
      ...(implied ? [] : (columns ?? []).map(columnName)),
      tokenize && `tokenize=${tokenize.map(tokenizerWord).join(" ")}`,
      prefix && `prefix=${literal(prefix.join(","))}`,
      content !== undefined && `content=${literal(content)}`,
      compress !== undefined && `compress=${literal(compress)}`,
      uncompress !== undefined && `uncompress=${literal(uncompress)}`,
      languageid !== undefined && `languageid=${literal(languageid)}`,
      definition.matchinfo && `matchinfo=${definition.matchinfo}`,
      ...(definition.notindexed ?? []).map((name) => `notindexed=${literal(name)}`),
      definition.order && `order=${definition.order}`,
    ].filter((item): item is string => typeof item === "string"),
  );
};

const fullText = (four: boolean): KnownModule<Fts3Definition> => ({
  columns: ({ columns, content, languageid }, table, columnsOf) => {
    const found = columns ?? externalColumns(content!, languageid, columnsOf);
    return found === undefined || found === "missing"
      ? undefined
      : [
          ...found.map((name) => untyped(name)),
          untyped(table, true),
          untyped("docid", true),
          untyped(languageid ?? "__langid", true),
        ];
  },
  read: read(four),
  readOnly: false,
  // External content is read from another table.
  readsAnyTable: ({ content }) => Boolean(content),
  rowid: true,
  write,
});

export const fts3 = fullText(false);
export const fts4 = fullText(true);
