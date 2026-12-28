// `fts5vocab`, `fts4aux` and `fts3tokenize`, which are read-only. SQLite checks the FTS table that
// the first two name only when they are read.
import type { ModuleArgument } from "../codecs/create-virtual-table.ts";
import { foldIdentifier } from "../schema-identity.ts";
import {
  argumentsOf,
  argumentText,
  dequoted,
  passed,
  refuse,
  untyped,
  writtenName,
} from "./shared.ts";
import type { KnownModule, ModuleContext, ModuleRefusal } from "./shared.ts";
import { constructsTokenizer, isFtsTokenizer } from "./tokenizers.ts";

interface NamedTable {
  /** The schema of the FTS table, kept only where it is not that of the virtual table. */
  readonly schema?: string;
  readonly table: string;
}

/**
 * The `length` arguments that end with the table's, after its schema, which only a `temp` virtual
 * table may give.
 */
const named = (args: readonly ModuleArgument[], length: number, { schema }: ModuleContext) => {
  const list = passed(args).map((argument) => foldIdentifier(dequoted(argumentText(argument))));
  const qualified = schema === "temp" && list.length === length + 1;
  if (!qualified && list.length !== length) {
    return undefined;
  }
  const [holder, table, ...rest] = qualified ? list : [undefined, ...list];
  return {
    rest,
    target: {
      ...(holder === undefined || holder === "temp" ? {} : { schema: holder }),
      table: table!,
    },
  };
};

const writtenTarget = ({ schema, table }: NamedTable) => [
  // Only a `temp` virtual table keeps a schema.
  ...(schema === undefined ? [] : [writtenName(schema)]),
  writtenName(table),
];

const vocabularies = {
  col: ["term", "col", "doc", "cnt"],
  instance: ["term", "doc", "col", "offset"],
  row: ["term", "doc", "cnt"],
} as const;

export interface VocabularyDefinition extends NamedTable {
  readonly type: keyof typeof vocabularies;
}

const readOnly = { readOnly: true, rowid: true };

export const fts5vocab: KnownModule<VocabularyDefinition> = {
  ...readOnly,
  columns: ({ type }) => vocabularies[type].map((name) => untyped(name)),
  read: (args, context): ModuleRefusal | VocabularyDefinition => {
    const found = named(args, 2, context);
    if (!found) {
      return refuse("wrong number of vtable arguments");
    }
    const type = found.rest[0]!;
    if (!Object.hasOwn(vocabularies, type)) {
      // SQLite names the type as written, dequoted.
      const original = dequoted(argumentText(passed(args).at(-1)!));
      return refuse(`fts5vocab: unknown table type: '${original.replaceAll("'", "''")}'`);
    }
    return { ...found.target, type: type as VocabularyDefinition["type"] };
  },
  readsAnyTable: () => false,
  write: ({ type, ...target }) => argumentsOf([...writtenTarget(target), writtenName(type)]),
};

export const fts4aux: KnownModule<NamedTable> = {
  ...readOnly,
  columns: () => [
    ...["term", "col", "documents", "occurrences"].map((name) => untyped(name)),
    untyped("languageid", true),
  ],
  read: (args, context) =>
    named(args, 1, context)?.target ?? refuse("invalid arguments to fts4aux constructor"),
  readsAnyTable: () => false,
  write: (target) => argumentsOf(writtenTarget(target)),
};

export interface TokenizeDefinition {
  readonly arguments: readonly string[];
  readonly tokenizer: string;
}

export const fts3tokenize: KnownModule<TokenizeDefinition> = {
  ...readOnly,
  columns: () => ["input", "token", "start", "end", "position"].map((name) => untyped(name)),
  read: (args, { name }): ModuleRefusal | TokenizeDefinition => {
    const [tokenizer = "simple", ...rest] = passed(args).map((argument) =>
      dequoted(argumentText(argument)),
    );
    if (!isFtsTokenizer(tokenizer)) {
      return refuse(`unknown tokenizer: ${tokenizer}`);
    }
    return constructsTokenizer(tokenizer, rest)
      ? { arguments: rest, tokenizer }
      : refuse(`vtable constructor failed: ${name}`);
  },
  readsAnyTable: () => false,
  write: ({ arguments: rest, tokenizer }) =>
    tokenizer === "simple" && !rest.length
      ? []
      : argumentsOf([tokenizer, ...rest].map(writtenName)),
};
