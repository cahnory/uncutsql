import { tableKey, textSearchKey } from "@uncutsql/core";
import type {
  DatabaseExtension,
  DatabaseTextSearchObject,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { Statement } from "../codecs/schema.ts";
import type {
  AlterTextSearchDictionary,
  TextSearchChange,
  TextSearchKind,
  TextSearchOption,
  TextSearchValue,
} from "../codecs/text-search.ts";
import {
  builtinTextSearchConfigurations,
  builtinTextSearchDictionaries,
  builtinTextSearchParsers,
  builtinTextSearchTemplates,
  builtinTextSearchTokenTypes,
} from "./builtin-catalog.ts";
import { extensionByName } from "./extensions/catalog.ts";
import { extensionSchema } from "./extensions/declarations.ts";
import type { LanguageFunctionShape } from "./function-calls.ts";
import { defaultNamespace, memberOfKey, ownerOption } from "./identity.ts";

/*
 * Text search parsers, templates and dictionaries (ADR 0073 Decisions 7.1, 7.3 and 7.6). Defaults
 * are absent. A parser holds `postgresql:start`, `:gettoken`, `:end`, `:lextypes` and, when written,
 * `:headline`; a template `postgresql:init`, when written, and `:lexize`; each a `{ name, schema }`
 * reference. A dictionary holds `postgresql:template`, `postgresql:options` (absent when empty) as an
 * ordered list of `{ name, value }`, and the owner under `postgresql:owner`. An option value is the
 * text of a string constant or of a name (so `english` and `'english'` are one value), and a number
 * is `{ number: text }`. The built-in objects (`builtinTextSearch*()`) are all in `pg_catalog` and are
 * not in the model.
 */

/** A function a parser or template names, or the template of a dictionary, as the model records it. */
export type TextSearchReference = { readonly name: string; readonly schema: string };

const referenceKeys = {
  end: "postgresql:end",
  gettoken: "postgresql:gettoken",
  headline: "postgresql:headline",
  init: "postgresql:init",
  lexize: "postgresql:lexize",
  lextypes: "postgresql:lextypes",
  start: "postgresql:start",
} as const;
const templateKey = "postgresql:template";
const optionsKey = "postgresql:options";

/** What a parser or template function must be: its arguments and result, as `LookupFuncName` checks. */
const functionShape = (
  args: readonly string[],
  display: readonly string[],
  result: string,
): LanguageFunctionShape => ({
  arguments: args,
  display,
  result,
  resultMessage: (name) =>
    `function ${name}(${display.join(", ")}) should return type ${result === "int4" ? "integer" : result}`,
});

/** The signature PostgreSQL requires of each function parameter (`get_ts_parser_func`, `get_ts_template_func`). */
export const textSearchFunctionShapes = {
  end: functionShape(["internal"], ["internal"], "void"),
  gettoken: functionShape(
    ["internal", "internal", "internal"],
    ["internal", "internal", "internal"],
    "internal",
  ),
  headline: functionShape(
    ["internal", "internal", "tsquery"],
    ["internal", "internal", "tsquery"],
    "internal",
  ),
  init: functionShape(["internal"], ["internal"], "internal"),
  lexize: functionShape(
    ["internal", "internal", "internal", "internal"],
    ["internal", "internal", "internal", "internal"],
    "internal",
  ),
  lextypes: functionShape(["internal"], ["internal"], "internal"),
  start: functionShape(["internal", "int4"], ["internal", "integer"], "internal"),
} as const satisfies Readonly<Record<keyof typeof referenceKeys, LanguageFunctionShape>>;

/** The function parameters of a parser, in the order PostgreSQL's `DefineTSParser` reports their absence. */
export const parserFunctions = ["start", "gettoken", "end", "lextypes", "headline"] as const;
/** The function parameters of a template. */
export const templateFunctions = ["init", "lexize"] as const;

const isText = (value: unknown): value is string => typeof value === "string";

const reference = (value: unknown): TextSearchReference | undefined =>
  isRecord(value) && isText(value["name"]) && isText(value["schema"])
    ? { name: value["name"], schema: value["schema"] }
    : undefined;

/** Where a text search object comes from. */
export type TextSearchSource =
  | { readonly item: DatabaseTextSearchObject; readonly kind: "declared" }
  | { readonly kind: "builtin" }
  | { readonly extension: string; readonly kind: "extension"; readonly schema: string };

/** What the replay holds that names text search objects. */
export interface TextSearchScope {
  /** Every declared extension, managed or external. */
  readonly extensions: readonly DatabaseExtension[];
  /** By `textSearchKey`. */
  readonly objects: ReadonlyMap<string, DatabaseTextSearchObject>;
}

const builtinNames = (kind: TextSearchKind): readonly string[] =>
  kind === "parser"
    ? builtinTextSearchParsers().map((item) => item.name)
    : kind === "template"
      ? builtinTextSearchTemplates().map((item) => item.name)
      : kind === "configuration"
        ? builtinTextSearchConfigurations().map((item) => item.name)
        : builtinTextSearchDictionaries().map((item) => item.name);

/**
 * Resolves the object a name reaches, as PostgreSQL's `get_ts_*_oid` do: a qualified name in its
 * schema, an unqualified one in `pg_catalog` first (implicitly), then in the default schema of the
 * search path. `undefined` when no statement before declares it.
 */
export const textSearchSource = (
  kind: TextSearchKind,
  written: { readonly name: string; readonly schema?: string },
  scope: TextSearchScope,
): TextSearchSource | undefined => {
  const schemas =
    written.schema === undefined ? ["pg_catalog", defaultNamespace] : [written.schema];
  for (const schema of schemas) {
    if (schema === "pg_catalog" && builtinNames(kind).includes(written.name)) {
      return { kind: "builtin" };
    }
    const declared = scope.objects.get(
      textSearchKey({ identity: { name: written.name, schema }, kind }),
    );
    if (declared !== undefined) {
      return { item: declared, kind: "declared" };
    }
    const provider = scope.extensions.find(
      (extension) =>
        extensionSchema(extension) === schema &&
        extensionByName(extension.name)?.textSearch.some(
          (item) => item.kind === kind && item.name === written.name,
        ) === true,
    );
    if (provider !== undefined) {
      return { extension: provider.name, kind: "extension", schema };
    }
  }
  return undefined;
};

/** `name` as PostgreSQL's `quote_identifier` writes it, for messages. */
export const quotedName = (name: string): string =>
  /^[a-z_][a-z0-9_$]*$/.test(name) && name !== "default" ? name : `"${name.replaceAll('"', '""')}"`;

/** The model of a parser. */
export const parserModel = (
  identity: TableIdentity,
  functions: Readonly<Record<(typeof parserFunctions)[number], TextSearchReference | undefined>>,
): DatabaseTextSearchObject => ({
  definition: Object.fromEntries(
    parserFunctions.flatMap((key) =>
      functions[key] === undefined ? [] : [[referenceKeys[key], functions[key]]],
    ),
  ),
  identity,
  kind: "parser",
});

/** The model of a template. */
export const templateModel = (
  identity: TableIdentity,
  functions: Readonly<Record<(typeof templateFunctions)[number], TextSearchReference | undefined>>,
): DatabaseTextSearchObject => ({
  definition: Object.fromEntries(
    templateFunctions.flatMap((key) =>
      functions[key] === undefined ? [] : [[referenceKeys[key], functions[key]]],
    ),
  ),
  identity,
  kind: "template",
});

/** The text a value is recorded as: names and strings alike, a number as `{ number }`. */
const valueText = (value: TextSearchValue): SchemaValue => {
  switch (value.kind) {
    case "number":
      return { number: value.text };
    case "string":
      return value.text;
    case "name":
      return value.parts.map(quotedName).join(".");
  }
};

/** The value of a dictionary option back as a statement writes it. */
const textValue = (value: unknown): TextSearchValue | undefined =>
  isText(value)
    ? { kind: "string", text: value }
    : isRecord(value) && isText(value["number"])
      ? { kind: "number", text: value["number"] }
      : undefined;

interface RecordedOption {
  readonly name: string;
  readonly value: SchemaValue;
}

/** The options of a dictionary, as recorded; `undefined` for a list that is not ours. */
export const dictionaryOptions = (
  item: DatabaseTextSearchObject,
): readonly RecordedOption[] | undefined => {
  const value = item.definition[optionsKey];
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) &&
    value.every(
      (option) =>
        isRecord(option) && isText(option["name"]) && textValue(option["value"]) !== undefined,
    )
    ? (value as readonly RecordedOption[])
    : undefined;
};

/** The template a dictionary names, as recorded. */
export const dictionaryTemplate = (
  item: DatabaseTextSearchObject,
): TextSearchReference | undefined => reference(item.definition[templateKey]);

/** The model of a dictionary. */
export const dictionaryModel = (
  identity: TableIdentity,
  template: TextSearchReference,
  options: readonly RecordedOption[],
): DatabaseTextSearchObject => ({
  definition: {
    [templateKey]: template,
    ...(options.length === 0 ? {} : { [optionsKey]: options as unknown as SchemaValue }),
  },
  identity,
  kind: "dictionary",
});

/** The options a `CREATE TEXT SEARCH DICTIONARY` writes, as recorded. */
export const recordedOptions = (options: readonly TextSearchOption[]): readonly RecordedOption[] =>
  options.map((option) => ({ name: option.name, value: valueText(option.value) }));

/**
 * The options after `ALTER TEXT SEARCH DICTIONARY`, as `AlterTSDictionary` applies them in order: the
 * first option of the name goes, and the new one, when it has a value, is appended.
 */
export const alteredOptions = (
  current: readonly RecordedOption[],
  changes: AlterTextSearchDictionary["options"],
): readonly RecordedOption[] => {
  let options = [...current];
  for (const change of changes as readonly TextSearchChange[]) {
    const at = options.findIndex((option) => option.name === change.name);
    if (at >= 0) {
      options = options.filter((_, index) => index !== at);
    }
    if (change.value !== undefined) {
      options.push({ name: change.name, value: valueText(change.value) });
    }
  }
  return options;
};

/** `item` owned by `role`; the words that denote the running role clear it. */
export const withTextSearchOwner = (
  item: DatabaseTextSearchObject,
  role: string | undefined,
): DatabaseTextSearchObject => {
  const { [ownerOption]: _owner, ...rest } = item.definition as Record<string, SchemaValue>;
  return { ...item, definition: role === undefined ? rest : { ...rest, [ownerOption]: role } };
};

/** The object moved or renamed to `identity`; its comment goes with it. */
export const movedTextSearch = (
  item: DatabaseTextSearchObject,
  identity: TableIdentity,
): DatabaseTextSearchObject => ({ ...item, identity });

/** The functions a parser or template runs, with the parameter that names each. */
export const textSearchFunctionUses = (
  item: DatabaseTextSearchObject,
): readonly { readonly function: TextSearchReference; readonly parameter: string }[] =>
  item.kind === "dictionary"
    ? []
    : (Object.keys(referenceKeys) as (keyof typeof referenceKeys)[]).flatMap((parameter) => {
        const found = reference(item.definition[referenceKeys[parameter]]);
        return found === undefined ? [] : [{ function: found, parameter }];
      });

/** `item` with the function `from` of its parameters replaced by `to`. */
export const withFunction = (
  item: DatabaseTextSearchObject,
  from: TextSearchReference,
  to: TextSearchReference,
): DatabaseTextSearchObject => ({
  ...item,
  definition: Object.fromEntries(
    Object.entries(item.definition).map(([key, value]) => {
      const found = reference(value);
      return Object.values(referenceKeys).includes(key as never) &&
        found?.name === from.name &&
        found.schema === from.schema
        ? [key, to]
        : [key, value];
    }),
  ),
});

/** The dictionaries that name the template `template` (as an identity). */
export const dictionariesOf = (
  objects: Iterable<DatabaseTextSearchObject>,
  template: TableIdentity,
): readonly DatabaseTextSearchObject[] =>
  [...objects].filter((item) => {
    const named = item.kind === "dictionary" ? dictionaryTemplate(item) : undefined;
    return named !== undefined && named.name === template.name && named.schema === template.schema;
  });

/** `item` with the template of a dictionary replaced by `to`. */
export const withTemplate = (
  item: DatabaseTextSearchObject,
  to: TextSearchReference,
): DatabaseTextSearchObject => ({ ...item, definition: { ...item.definition, [templateKey]: to } });

/** A built-in template's option rules, from `dsimple_init` and the other `init` functions of 18.7. */
interface TemplateRules {
  readonly names: readonly string[];
  /** The options the template requires, in the order its `init` function checks them. */
  readonly required: readonly (readonly [name: string, message: string])[];
  readonly unrecognized: (name: string) => string;
}

const builtinTemplateRules: Readonly<Record<string, TemplateRules>> = {
  ispell: {
    names: ["dictfile", "afffile", "stopwords"],
    required: [
      ["afffile", "missing AffFile parameter"],
      ["dictfile", "missing DictFile parameter"],
    ],
    unrecognized: (name) => `unrecognized Ispell parameter: "${name}"`,
  },
  simple: {
    names: ["stopwords", "accept"],
    required: [],
    unrecognized: (name) => `unrecognized simple dictionary parameter: "${name}"`,
  },
  snowball: {
    names: ["language", "stopwords"],
    required: [["language", "missing Language parameter"]],
    unrecognized: (name) => `unrecognized Snowball parameter: "${name}"`,
  },
  synonym: {
    names: ["synonyms", "casesensitive"],
    required: [["synonyms", "missing Synonyms parameter"]],
    unrecognized: (name) => `unrecognized synonym parameter: "${name}"`,
  },
  thesaurus: {
    names: ["dictfile", "dictionary"],
    required: [
      ["dictfile", "missing DictFile parameter"],
      ["dictionary", "missing Dictionary parameter"],
    ],
    unrecognized: (name) => `unrecognized Thesaurus parameter: "${name}"`,
  },
};

/**
 * Why the options of a dictionary of `template` are refused (ADR 0073 Decision 7.6), or `undefined`.
 * A built-in template refuses an unknown name or a missing required option (22023); a declared
 * template without an `INIT` function accepts none (42601). Values and files are not checked, nor
 * the options of a template that is declared with an `INIT` function or comes from an extension.
 */
export const optionsProblem = (
  template:
    | { readonly kind: "builtin"; readonly name: string }
    | { readonly item: DatabaseTextSearchObject; readonly kind: "declared" }
    | undefined,
  options: readonly RecordedOption[],
): string | undefined => {
  if (template === undefined) {
    return undefined;
  }
  if (template.kind === "declared") {
    return options.length > 0 &&
      reference(template.item.definition[referenceKeys.init]) === undefined
      ? `text search template ${JSON.stringify(template.item.identity.name)} does not accept options`
      : undefined;
  }
  const rules = builtinTemplateRules[template.name];
  if (rules === undefined) {
    return undefined;
  }
  const unknown = options.find((option) => !rules.names.includes(option.name));
  if (unknown !== undefined) {
    return rules.unrecognized(unknown.name);
  }
  return rules.required.find(([name]) => !options.some((option) => option.name === name))?.[1];
};

const kindOrder = { configuration: 3, dictionary: 2, parser: 0, template: 1 } as const;

/** The objects in model order: parsers, templates, dictionaries, then configurations, each by identity. */
export const orderTextSearch = (
  items: readonly DatabaseTextSearchObject[],
): readonly DatabaseTextSearchObject[] =>
  items.toSorted((left, right) =>
    left.kind === right.kind
      ? compareCodePoints(tableKey(left.identity), tableKey(right.identity))
      : (kindOrder as Record<string, number>)[left.kind]! -
        (kindOrder as Record<string, number>)[right.kind]!,
  );

/**
 * The statements that write `items`, in model order (ADR 0073 Decision 2.5): the `CREATE`, then the
 * owner of a dictionary when it has one. A definition that is not the model of this dialect is
 * `{ error }`.
 */
export const textSearchStatements = (
  items: readonly DatabaseTextSearchObject[],
): { readonly error: string } | { readonly statements: readonly Statement[] } => {
  const statements: Statement[] = [];
  for (const item of orderTextSearch(items)) {
    const { definition, identity } = item;
    const problem = {
      error: `Text search ${item.kind} ${item.identity.name} has a definition PostgreSQL does not represent`,
    };
    if (identity.schema === undefined) {
      return problem;
    }
    const target = { name: identity.name, schema: identity.schema };
    const owner = definition[ownerOption];
    if (
      owner !== undefined &&
      (!isText(owner) || (item.kind !== "dictionary" && item.kind !== "configuration"))
    ) {
      return problem;
    }
    if (item.kind === "configuration") {
      const parser = configurationParser(item);
      const mappings = configurationMappings(item);
      const known = new Set([parserKey, mappingsKey, ownerOption, memberOfKey]);
      if (
        parser === undefined ||
        mappings === undefined ||
        mappings.some((mapping) => mapping.dictionaries.length === 0) ||
        Object.keys(definition).some((key) => !known.has(key))
      ) {
        return problem;
      }
      statements.push({ _tag: "CreateTextSearchConfiguration", ...target, parser });
      // Consecutive tokens with the same dictionaries are one statement, so the order survives a parser
      // whose token ids are not known.
      const runs: { dictionaries: readonly TextSearchReference[]; tokens: string[] }[] = [];
      for (const mapping of mappings) {
        const last = runs.at(-1);
        if (
          last !== undefined &&
          last.dictionaries.length === mapping.dictionaries.length &&
          last.dictionaries.every((dictionary, index) =>
            sameReference(dictionary, mapping.dictionaries[index]!),
          )
        ) {
          last.tokens.push(mapping.token);
        } else {
          runs.push({ dictionaries: mapping.dictionaries, tokens: [mapping.token] });
        }
      }
      for (const run of runs) {
        statements.push({
          _tag: "AlterTextSearchMapping",
          action: "add",
          dictionaries: run.dictionaries,
          ...target,
          tokens: run.tokens,
        });
      }
      if (isText(owner)) {
        statements.push({
          _tag: "AlterTextSearchOwner",
          kind: "configuration",
          ...target,
          role: owner,
        });
      }
      continue;
    }
    if (item.kind === "dictionary") {
      const template = dictionaryTemplate(item);
      const options = dictionaryOptions(item);
      if (template === undefined || options === undefined) {
        return problem;
      }
      statements.push({
        _tag: "CreateTextSearchDictionary",
        ...target,
        options: options.map((option) => ({
          name: option.name,
          value: textValue(option.value)!,
        })),
        template,
      });
      if (isText(owner)) {
        statements.push({
          _tag: "AlterTextSearchOwner",
          kind: "dictionary",
          ...target,
          role: owner,
        });
      }
      continue;
    }
    const names = item.kind === "parser" ? parserFunctions : templateFunctions;
    const functions: Record<string, TextSearchReference> = {};
    for (const [key, name] of Object.entries(referenceKeys)) {
      if (!(names as readonly string[]).includes(key)) {
        continue;
      }
      const found = definition[name];
      if (found !== undefined) {
        const written = reference(found);
        if (written === undefined) {
          return problem;
        }
        functions[key] = written;
      }
    }
    const required = item.kind === "parser" ? ["start", "gettoken", "end", "lextypes"] : ["lexize"];
    const known = new Set<string>(Object.values(referenceKeys));
    if (
      required.some((key) => functions[key] === undefined) ||
      Object.keys(definition).some(
        (key) => key !== ownerOption && key !== memberOfKey && !known.has(key),
      )
    ) {
      return problem;
    }
    statements.push(
      item.kind === "parser"
        ? { _tag: "CreateTextSearchParser", ...target, ...functions }
        : { _tag: "CreateTextSearchTemplate", ...target, ...functions },
    );
  }
  return { statements };
};

/*
 * Configurations (ADR 0073 Decisions 7.1 and 7.2). `postgresql:parser` is the `{ name, schema }` of the
 * parser, `postgresql:mappings` (absent when empty) the mappings in token order, each
 * `{ token, dictionaries }` with the dictionaries as `{ name, schema }` in sequence, and the owner is
 * `postgresql:owner`. Built-in parsers and dictionaries are in `pg_catalog`.
 */

const parserKey = "postgresql:parser";
const mappingsKey = "postgresql:mappings";

/** One token type of a configuration and the dictionaries that read it, in order. */
export interface TextSearchMapping {
  readonly dictionaries: readonly TextSearchReference[];
  readonly token: string;
}

const sameReference = (left: TextSearchReference, right: TextSearchReference): boolean =>
  left.name === right.name && left.schema === right.schema;

/** The parser a configuration names, as recorded. */
export const configurationParser = (
  item: DatabaseTextSearchObject,
): TextSearchReference | undefined => reference(item.definition[parserKey]);

/** The mappings of a configuration, as recorded; `undefined` for a list that is not ours. */
export const configurationMappings = (
  item: DatabaseTextSearchObject,
): readonly TextSearchMapping[] | undefined => {
  const value = item.definition[mappingsKey];
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const found: TextSearchMapping[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || !isText(entry["token"]) || !Array.isArray(entry["dictionaries"])) {
      return undefined;
    }
    const dictionaries = entry["dictionaries"].map(reference);
    if (dictionaries.some((dictionary) => dictionary === undefined)) {
      return undefined;
    }
    found.push({ dictionaries: dictionaries as TextSearchReference[], token: entry["token"] });
  }
  return found;
};

/** The model of a configuration. */
export const configurationModel = (
  identity: TableIdentity,
  parser: TextSearchReference,
  mappings: readonly TextSearchMapping[],
): DatabaseTextSearchObject => ({
  definition: {
    [parserKey]: parser,
    ...(mappings.length === 0 ? {} : { [mappingsKey]: mappings as unknown as SchemaValue }),
  },
  identity,
  kind: "configuration",
});

/** `item` (a configuration) with other mappings; the owner and the comment stay. */
export const withMappings = (
  item: DatabaseTextSearchObject,
  mappings: readonly TextSearchMapping[],
): DatabaseTextSearchObject => {
  const { [mappingsKey]: _mappings, ...rest } = item.definition as Record<string, SchemaValue>;
  return {
    ...item,
    definition: {
      ...rest,
      ...(mappings.length === 0 ? {} : { [mappingsKey]: mappings as unknown as SchemaValue }),
    },
  };
};

/** The mappings of a built-in configuration, in token-id order. */
export const builtinMappings = (name: string): readonly TextSearchMapping[] => {
  const configuration = builtinTextSearchConfigurations().find((item) => item.name === name);
  const ids = new Map(builtinTextSearchTokenTypes().map((token) => [token.alias, token.id]));
  const grouped = new Map<string, TextSearchReference[]>();
  for (const mapping of configuration?.mappings ?? []) {
    const list = grouped.get(mapping.token) ?? [];
    list.push({ name: mapping.dictionary, schema: "pg_catalog" });
    grouped.set(mapping.token, list);
  }
  return [...grouped]
    .map(([token, dictionaries]) => ({ dictionaries, token }))
    .toSorted((left, right) => (ids.get(left.token) ?? 0) - (ids.get(right.token) ?? 0));
};

/** The parser of a built-in configuration. */
export const builtinConfigurationParser = (name: string): TextSearchReference => ({
  name: builtinTextSearchConfigurations().find((item) => item.name === name)?.parser ?? "default",
  schema: "pg_catalog",
});

/**
 * The token types of a parser, by alias with the token id: the built-in parser `default`, and a declared
 * parser whose `LEXTYPES` is `prsd_lextype`. `undefined` for any other parser (Decision 7.2): its types
 * are recorded as written.
 */
export const parserTokenTypes = (
  parser: TextSearchReference,
  objects: ReadonlyMap<string, DatabaseTextSearchObject>,
): ReadonlyMap<string, number> | undefined => {
  const builtin = new Map(builtinTextSearchTokenTypes().map((token) => [token.alias, token.id]));
  if (parser.schema === "pg_catalog") {
    return parser.name === "default" ? builtin : undefined;
  }
  const declared = objects.get(
    textSearchKey({ identity: { name: parser.name, schema: parser.schema }, kind: "parser" }),
  );
  const lextypes =
    declared === undefined ? undefined : reference(declared.definition[referenceKeys.lextypes]);
  return lextypes?.name === "prsd_lextype" && lextypes.schema === "pg_catalog"
    ? builtin
    : undefined;
};

/** Mappings in the order of `pg_ts_config_map`: by token id for a known parser, else as written. */
const orderedMappings = (
  mappings: readonly TextSearchMapping[],
  ids: ReadonlyMap<string, number> | undefined,
): readonly TextSearchMapping[] =>
  ids === undefined
    ? mappings
    : mappings.toSorted((left, right) => (ids.get(left.token) ?? 0) - (ids.get(right.token) ?? 0));

/** A refusal of a mapping change: PostgreSQL's SQLSTATE and message. */
export interface MappingRefusal {
  readonly message: string;
  readonly sqlstate: string;
}

/** The token that is not a type of the parser, as `getTokenTypes` reports it. */
export const unknownToken = (
  tokens: readonly string[],
  ids: ReadonlyMap<string, number> | undefined,
): MappingRefusal | undefined => {
  const unknown = ids === undefined ? undefined : tokens.find((token) => !ids.has(token));
  return unknown === undefined
    ? undefined
    : { message: `token type ${JSON.stringify(unknown)} does not exist`, sqlstate: "22023" };
};

/**
 * `ADD MAPPING` (`override` false) or `ALTER MAPPING` (`override` true) of `tokens` to `dictionaries`, as
 * `MakeConfigurationMapping` does: `ALTER` first removes the mappings of the tokens, then both insert; a
 * token that is mapped (or repeated) is a duplicate key.
 */
export const mappedTokens = (
  current: readonly TextSearchMapping[],
  tokens: readonly string[],
  dictionaries: readonly TextSearchReference[],
  override: boolean,
  ids: ReadonlyMap<string, number> | undefined,
): { readonly mappings: readonly TextSearchMapping[] } | MappingRefusal => {
  // A repeated token type of the list is mapped once, as PostgreSQL does.
  const mapped = new Set(override ? [] : current.map((mapping) => mapping.token));
  if (tokens.some((token) => mapped.has(token))) {
    return {
      message: `duplicate key value violates unique constraint "pg_ts_config_map_index"`,
      sqlstate: "23505",
    };
  }
  // An `ALTER` of a mapped token keeps its place; a new token goes by id (or last).
  const replaced = override
    ? current.map((mapping) =>
        tokens.includes(mapping.token) ? { ...mapping, dictionaries } : mapping,
      )
    : current;
  const added = [...new Set(tokens)]
    .filter((token) => !current.some((mapping) => mapping.token === token))
    .map((token) => ({ dictionaries, token }));
  return { mappings: orderedMappings([...replaced, ...added], ids) };
};

/** `ALTER MAPPING [FOR tokens] REPLACE old WITH new`: `old` is replaced where it is mapped. */
export const replacedDictionary = (
  current: readonly TextSearchMapping[],
  tokens: readonly string[],
  old: TextSearchReference,
  replacement: TextSearchReference,
): readonly TextSearchMapping[] =>
  current.map((mapping) =>
    tokens.length === 0 || tokens.includes(mapping.token)
      ? {
          ...mapping,
          dictionaries: mapping.dictionaries.map((dictionary) =>
            sameReference(dictionary, old) ? replacement : dictionary,
          ),
        }
      : mapping,
  );

/** `DROP MAPPING [IF EXISTS] FOR tokens`: a token that is not mapped is refused unless `ifExists`. */
export const droppedTokens = (
  current: readonly TextSearchMapping[],
  tokens: readonly string[],
  ifExists: boolean,
): { readonly mappings: readonly TextSearchMapping[] } | MappingRefusal => {
  const absent = tokens.find((token) => !current.some((mapping) => mapping.token === token));
  return absent !== undefined && !ifExists
    ? {
        message: `mapping for token type ${JSON.stringify(absent)} does not exist`,
        sqlstate: "42704",
      }
    : { mappings: current.filter((mapping) => !tokens.includes(mapping.token)) };
};

/** The configurations that name `parser` or a dictionary `dictionary` in a mapping. */
export const configurationsOf = (
  objects: Iterable<DatabaseTextSearchObject>,
  used: { readonly identity: TableIdentity; readonly kind: "dictionary" | "parser" },
): readonly DatabaseTextSearchObject[] =>
  [...objects].filter((item) => {
    if (item.kind !== "configuration") {
      return false;
    }
    const named = { name: used.identity.name, schema: used.identity.schema! };
    return used.kind === "parser"
      ? (() => {
          const parser = configurationParser(item);
          return parser !== undefined && sameReference(parser, named);
        })()
      : (configurationMappings(item) ?? []).some((mapping) =>
          mapping.dictionaries.some((dictionary) => sameReference(dictionary, named)),
        );
  });

/** The objects that depend on `item`: dictionaries of a template, configurations of a parser or dictionary. */
export const textSearchUsers = (
  objects: Iterable<DatabaseTextSearchObject>,
  item: DatabaseTextSearchObject,
): readonly DatabaseTextSearchObject[] =>
  item.kind === "template"
    ? dictionariesOf(objects, item.identity)
    : item.kind === "parser" || item.kind === "dictionary"
      ? configurationsOf(objects, { identity: item.identity, kind: item.kind })
      : [];

/** `item` (a configuration) with the parser `from` replaced by `to`. */
export const withParser = (
  item: DatabaseTextSearchObject,
  to: TextSearchReference,
): DatabaseTextSearchObject => ({ ...item, definition: { ...item.definition, [parserKey]: to } });

/** `item` (a configuration) with the dictionary `from` of its mappings replaced by `to`. */
export const withDictionary = (
  item: DatabaseTextSearchObject,
  from: TextSearchReference,
  to: TextSearchReference,
): DatabaseTextSearchObject =>
  withMappings(
    item,
    (configurationMappings(item) ?? []).map((mapping) => ({
      ...mapping,
      dictionaries: mapping.dictionaries.map((dictionary) =>
        sameReference(dictionary, from) ? to : dictionary,
      ),
    })),
  );
