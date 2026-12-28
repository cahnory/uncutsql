// Text search parsers, templates, dictionaries and configurations (ADR 0073 Decisions 7.1 to 7.3 and 7.6), as
// PostgreSQL 18's `DefineStmt`, `AlterTSDictionaryStmt`, `RenameStmt`, `AlterObjectSchemaStmt`,
// `AlterOwnerStmt` and `DropStmt` read them. The parameter names of a parser and a template are a
// closed set, each at most once: an unknown or repeated name is a parse error, as no generic option
// list is read (ADR 0073 Decision 7.6). Dictionary options are kept as written, in order.
import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  dot,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  tagged,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, numberValue, operator, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** The kinds of text search object this module reads. */
export type TextSearchKind = "configuration" | "dictionary" | "parser" | "template";

/** `CREATE TEXT SEARCH CONFIGURATION name (PARSER = p | COPY = c)`; a missing one is refused by replay. */
export interface CreateTextSearchConfiguration extends QualifiedName {
  readonly _tag: "CreateTextSearchConfiguration";
  readonly copy?: QualifiedName;
  readonly parser?: QualifiedName;
}

/** `ALTER TEXT SEARCH CONFIGURATION name ADD | ALTER MAPPING FOR token, … WITH dictionary, …`. */
export interface AlterTextSearchMappingSet extends QualifiedName {
  readonly _tag: "AlterTextSearchMapping";
  /** `ADD` (`add`) or `ALTER` (`alter`): the latter replaces the mappings of the tokens. */
  readonly action: "add" | "alter";
  /** At least one, in written order. */
  readonly dictionaries: readonly QualifiedName[];
  /** At least one token type name, in written order. */
  readonly tokens: readonly string[];
}

/** `ALTER TEXT SEARCH CONFIGURATION name ALTER MAPPING [FOR token, …] REPLACE old WITH new`. */
export interface AlterTextSearchMappingReplace extends QualifiedName {
  readonly _tag: "AlterTextSearchMapping";
  readonly action: "replace";
  readonly new: QualifiedName;
  readonly old: QualifiedName;
  /** Empty without `FOR`: every token of the configuration. */
  readonly tokens: readonly string[];
}

/** `ALTER TEXT SEARCH CONFIGURATION name DROP MAPPING [IF EXISTS] FOR token, …`. */
export interface AlterTextSearchMappingDrop extends QualifiedName {
  readonly _tag: "AlterTextSearchMapping";
  readonly action: "drop";
  readonly ifExists?: true;
  readonly tokens: readonly string[];
}

export type AlterTextSearchMapping =
  | AlterTextSearchMappingDrop
  | AlterTextSearchMappingReplace
  | AlterTextSearchMappingSet;

/** `CREATE TEXT SEARCH PARSER name (START = f, GETTOKEN = f, END = f, LEXTYPES = f [, HEADLINE = f])`. */
export interface CreateTextSearchParser extends QualifiedName {
  readonly _tag: "CreateTextSearchParser";
  readonly end?: QualifiedName;
  readonly gettoken?: QualifiedName;
  readonly headline?: QualifiedName;
  readonly lextypes?: QualifiedName;
  readonly start?: QualifiedName;
}

/** `CREATE TEXT SEARCH TEMPLATE name ([INIT = f,] LEXIZE = f)`. */
export interface CreateTextSearchTemplate extends QualifiedName {
  readonly _tag: "CreateTextSearchTemplate";
  readonly init?: QualifiedName;
  readonly lexize?: QualifiedName;
}

/** The value of a dictionary option, as written: a string constant, a number or a (qualified) name. */
export type TextSearchValue =
  | { readonly kind: "name"; readonly parts: readonly string[] }
  | { readonly kind: "number"; readonly text: string }
  | { readonly kind: "string"; readonly text: string };

/** `name = value` in `CREATE TEXT SEARCH DICTIONARY`. */
export interface TextSearchOption {
  readonly name: string;
  readonly value: TextSearchValue;
}

/** `CREATE TEXT SEARCH DICTIONARY name (TEMPLATE = t [, option = value, …])`; the options in written order. */
export interface CreateTextSearchDictionary extends QualifiedName {
  readonly _tag: "CreateTextSearchDictionary";
  readonly options: readonly TextSearchOption[];
  /** Absent when no `TEMPLATE` is written (the replay refuses it, as PostgreSQL does). */
  readonly template?: QualifiedName;
}

export type CreateTextSearch =
  | CreateTextSearchConfiguration
  | CreateTextSearchDictionary
  | CreateTextSearchParser
  | CreateTextSearchTemplate;

/** `name [= value]` in `ALTER TEXT SEARCH DICTIONARY`: without a value, the option is removed. */
export interface TextSearchChange {
  readonly name: string;
  readonly value?: TextSearchValue;
}

/** `ALTER TEXT SEARCH DICTIONARY name (option [= value], …)`. */
export interface AlterTextSearchDictionary extends QualifiedName {
  readonly _tag: "AlterTextSearchDictionary";
  readonly options: readonly TextSearchChange[];
}

/** `ALTER TEXT SEARCH DICTIONARY | CONFIGURATION name OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterTextSearchOwner extends QualifiedName {
  readonly _tag: "AlterTextSearchOwner";
  readonly kind: "configuration" | "dictionary";
  readonly role: string;
}

/** `ALTER TEXT SEARCH PARSER | TEMPLATE | DICTIONARY | CONFIGURATION name RENAME TO new_name`. */
export interface AlterTextSearchRename extends QualifiedName {
  readonly _tag: "AlterTextSearchRename";
  readonly kind: TextSearchKind;
  readonly target: string;
}

/** `ALTER TEXT SEARCH PARSER | TEMPLATE | DICTIONARY | CONFIGURATION name SET SCHEMA schema`. */
export interface AlterTextSearchSetSchema extends QualifiedName {
  readonly _tag: "AlterTextSearchSetSchema";
  readonly kind: TextSearchKind;
  readonly target: string;
}

export type AlterTextSearch =
  | AlterTextSearchDictionary
  | AlterTextSearchMapping
  | AlterTextSearchOwner
  | AlterTextSearchRename
  | AlterTextSearchSetSchema;

/** `DROP TEXT SEARCH PARSER | TEMPLATE | DICTIONARY | CONFIGURATION [IF EXISTS] name [, …] [CASCADE | RESTRICT]`. */
export interface DropTextSearch {
  readonly _tag: "DropTextSearch";
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  /** `IF EXISTS`, written. */
  readonly ifExists?: true;
  readonly kind: TextSearchKind;
  /** At least one name, in written order. */
  readonly names: readonly QualifiedName[];
}

const words = {
  add: keyword("ADD"),
  alter: keyword("ALTER"),
  configuration: keyword("CONFIGURATION"),
  create: keyword("CREATE"),
  dictionary: keyword("DICTIONARY"),
  drop: keyword("DROP"),
  equals: operator("="),
  for: keyword("FOR"),
  ifExists: phrase("IF EXISTS"),
  mapping: keyword("MAPPING"),
  minus: operator("-"),
  ownerTo: phrase("OWNER TO"),
  parser: keyword("PARSER"),
  plus: operator("+"),
  renameTo: phrase("RENAME TO"),
  replace: keyword("REPLACE"),
  setSchema: phrase("SET SCHEMA"),
  template: keyword("TEMPLATE"),
  textSearch: phrase("TEXT SEARCH"),
  with: keyword("WITH"),
};

const kinds: readonly (readonly [TextSearchKind, Codec<void>])[] = [
  ["parser", words.parser],
  ["template", words.template],
  ["dictionary", words.dictionary],
  ["configuration", words.configuration],
];

const parserParameters = ["start", "gettoken", "end", "lextypes", "headline"] as const;
const templateParameters = ["init", "lexize"] as const;
const configurationParameters = ["parser", "copy"] as const;

const target = ({ name, schema }: QualifiedName): QualifiedName =>
  schema === undefined ? { name } : { name, schema };

/** `TEXT SEARCH` and the kind word. */
const decodeKind = (state: Reader): Effect.Effect<TextSearchKind, ParseError> =>
  Effect.gen(function* () {
    yield* need(state, words.textSearch);
    for (const [kind, word] of kinds) {
      if ((yield* take(state, word)) !== undefined) {
        return kind;
      }
    }
    return yield* rejectAt(state.cursor, "PARSER, TEMPLATE, DICTIONARY or CONFIGURATION");
  });

/** `token, …` of a mapping: type names, folded as `name` reads them. */
const decodeTokens = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<readonly string[], ParseError> =>
  Effect.gen(function* () {
    const tokens: string[] = [];
    do {
      tokens.push(yield* need(state, names.columnId));
    } while ((yield* take(state, comma)) !== undefined);
    return tokens;
  });

/** `dictionary, …` of a mapping, at least one. */
const decodeDictionaries = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<readonly QualifiedName[], ParseError> =>
  Effect.gen(function* () {
    const found: QualifiedName[] = [];
    do {
      found.push(target(yield* decodeQualifiedName(names, state)));
    } while ((yield* take(state, comma)) !== undefined);
    return found;
  });

/** What follows `ALTER TEXT SEARCH CONFIGURATION name`: `ADD | ALTER | DROP MAPPING …`. */
const decodeMapping = (
  names: PostgresNames,
  state: Reader,
  name: QualifiedName,
): Effect.Effect<AlterTextSearchMapping, ParseError> =>
  Effect.gen(function* () {
    const tag = "AlterTextSearchMapping" as const;
    if ((yield* take(state, words.add)) !== undefined) {
      yield* need(state, words.mapping);
      yield* need(state, words.for);
      const tokens = yield* decodeTokens(names, state);
      yield* need(state, words.with);
      return {
        _tag: tag,
        action: "add",
        dictionaries: yield* decodeDictionaries(names, state),
        ...name,
        tokens,
      };
    }
    if ((yield* take(state, words.drop)) !== undefined) {
      yield* need(state, words.mapping);
      const ifExists = (yield* take(state, words.ifExists)) !== undefined;
      yield* need(state, words.for);
      return {
        _tag: tag,
        action: "drop",
        ...(ifExists ? { ifExists: true as const } : {}),
        ...name,
        tokens: yield* decodeTokens(names, state),
      };
    }
    if ((yield* take(state, words.alter)) === undefined) {
      return yield* rejectAt(
        state.cursor,
        "RENAME TO, SET SCHEMA, OWNER TO, ADD MAPPING, ALTER MAPPING or DROP MAPPING",
      );
    }
    yield* need(state, words.mapping);
    const tokens =
      (yield* take(state, words.for)) === undefined ? [] : yield* decodeTokens(names, state);
    if ((yield* take(state, words.replace)) !== undefined) {
      const old = target(yield* decodeQualifiedName(names, state));
      yield* need(state, words.with);
      return {
        _tag: tag,
        action: "replace",
        ...name,
        new: target(yield* decodeQualifiedName(names, state)),
        old,
        tokens,
      };
    }
    if (tokens.length === 0) {
      return yield* rejectAt(state.cursor, "FOR or REPLACE");
    }
    yield* need(state, words.with);
    return {
      _tag: tag,
      action: "alter",
      dictionaries: yield* decodeDictionaries(names, state),
      ...name,
      tokens,
    };
  });

/** `( name = function [, …] )` over the closed set `allowed`, each name at most once. */
const decodeFunctionParameters = (
  names: PostgresNames,
  state: Reader,
  allowed: readonly string[],
  kind: string,
): Effect.Effect<Record<string, QualifiedName>, ParseError> =>
  Effect.gen(function* () {
    const found: Record<string, QualifiedName> = {};
    yield* need(state, openParen);
    do {
      const at = state.cursor;
      const label = yield* need(state, names.columnLabel);
      if (!allowed.includes(label)) {
        return yield* rejectAt(
          at,
          `a text search ${kind} parameter: ${allowed.map((item) => item.toUpperCase()).join(", ")}`,
        );
      }
      if (Object.hasOwn(found, label)) {
        return yield* rejectAt(at, `${label.toUpperCase()} at most once`);
      }
      yield* need(state, words.equals);
      // As `def_arg`: a qualified name, or a single word of any kind (`PARSER = default`).
      found[label] = (yield* peek(state, names.columnId))
        ? target(yield* decodeQualifiedName(names, state))
        : { name: yield* need(state, names.columnLabel) };
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return found;
  });

/** `= value`: a string constant, a number with an optional sign, or a (qualified) name or keyword. */
const decodeValue = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<TextSearchValue, ParseError> =>
  Effect.gen(function* () {
    const text = yield* take(state, stringValue);
    if (text !== undefined) {
      return { kind: "string" as const, text: text.value };
    }
    const negative = (yield* take(state, words.minus)) !== undefined;
    const positive = !negative && (yield* take(state, words.plus)) !== undefined;
    const number = yield* take(state, numberValue);
    if (number !== undefined) {
      return { kind: "number" as const, text: `${negative ? "-" : ""}${number.value}` };
    }
    if (negative || positive) {
      return yield* rejectAt(state.cursor, "a number");
    }
    const parts = [yield* need(state, names.columnLabel)];
    while ((yield* take(state, dot)) !== undefined) {
      parts.push(yield* need(state, names.columnLabel));
    }
    return { kind: "name" as const, parts };
  });

const encodeValue = (names: PostgresNames, value: TextSearchValue) =>
  Effect.gen(function* () {
    switch (value.kind) {
      case "string":
        return yield* stringValue.encode(value.text);
      case "number": {
        const negative = value.text.startsWith("-");
        const digits = yield* numberValue.encode(negative ? value.text.slice(1) : value.text);
        return `${negative ? "-" : ""}${digits}`;
      }
      case "name": {
        if (!Array.isArray(value.parts) || value.parts.length === 0) {
          return yield* encodeError("A text search option name has at least one part");
        }
        // A single word is written bare, whatever keyword it is: a reserved one is a valid value.
        if (value.parts.length === 1 && /^[a-z_][a-z0-9_$]*$/.test(value.parts[0]!)) {
          return value.parts[0]!;
        }
        const [first, ...rest] = value.parts;
        return [
          yield* names.typeFunctionName.encode(first!),
          ...(yield* Effect.forEach(rest, (part) => names.columnLabel.encode(part))),
        ].join(".");
      }
    }
  });

/** The dictionary parameters of `CREATE` (`template` set) or of `ALTER` (no `TEMPLATE`, values optional). */
const decodeDictionaryParameters = (
  names: PostgresNames,
  state: Reader,
  alter: boolean,
): Effect.Effect<
  { readonly options: TextSearchChange[]; readonly template?: QualifiedName },
  ParseError
> =>
  Effect.gen(function* () {
    const options: TextSearchChange[] = [];
    let template: QualifiedName | undefined;
    yield* need(state, openParen);
    do {
      const at = state.cursor;
      const label = yield* need(state, names.columnLabel);
      if (!alter && label === "template") {
        if (template !== undefined) {
          return yield* rejectAt(at, "TEMPLATE at most once");
        }
        yield* need(state, words.equals);
        template = target(yield* decodeQualifiedName(names, state));
      } else if (alter && (yield* take(state, words.equals)) === undefined) {
        options.push({ name: label });
      } else {
        if (!alter) {
          yield* need(state, words.equals);
        }
        options.push({ name: label, value: yield* decodeValue(names, state) });
      }
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return template === undefined ? { options } : { options, template };
  });

const encodeFunctions = (names: PostgresNames, value: object, order: readonly string[]) =>
  Effect.gen(function* () {
    const parts: string[] = [];
    for (const label of order) {
      const written = (value as Readonly<Record<string, QualifiedName | undefined>>)[label];
      if (written !== undefined) {
        parts.push(`${label.toUpperCase()} = ${yield* encodeQualifiedName(names, written)}`);
      }
    }
    if (parts.length === 0) {
      return yield* encodeError("A text search statement writes at least one parameter");
    }
    return `(${parts.join(", ")})`;
  });

const encodeOptions = (names: PostgresNames, options: readonly TextSearchChange[]) =>
  Effect.forEach(options, (option) =>
    Effect.gen(function* () {
      const name = yield* names.columnLabel.encode(option.name);
      return option.value === undefined
        ? name
        : `${name} = ${yield* encodeValue(names, option.value)}`;
    }),
  );

/** The part of `ALTER TEXT SEARCH CONFIGURATION` after the name, for a mapping. */
const encodeMapping = (names: PostgresNames, value: AlterTextSearchMapping) =>
  Effect.gen(function* () {
    if (!Array.isArray(value.tokens) || (value.action !== "replace" && value.tokens.length === 0)) {
      return yield* encodeError("A mapping change names at least one token type");
    }
    const tokens = yield* Effect.forEach(value.tokens, (token) => names.columnId.encode(token));
    const listed = (items: readonly QualifiedName[]) =>
      Effect.forEach(items, (item) => encodeQualifiedName(names, item));
    switch (value.action) {
      case "add":
      case "alter": {
        if (!Array.isArray(value.dictionaries) || value.dictionaries.length === 0) {
          return yield* encodeError("A mapping names at least one dictionary");
        }
        return `${value.action.toUpperCase()} MAPPING FOR ${tokens.join(", ")} WITH ${(yield* listed(value.dictionaries)).join(", ")}`;
      }
      case "drop":
        if (value.ifExists !== undefined && value.ifExists !== true) {
          return yield* encodeError("A mapping drop's IF EXISTS is true when present");
        }
        return `DROP MAPPING ${value.ifExists === true ? "IF EXISTS " : ""}FOR ${tokens.join(", ")}`;
      case "replace": {
        const [old, replacement] = yield* listed([value.old, value.new]);
        return `ALTER MAPPING ${tokens.length === 0 ? "" : `FOR ${tokens.join(", ")} `}REPLACE ${old} WITH ${replacement}`;
      }
    }
  });

/** Builds `CREATE TEXT SEARCH PARSER | TEMPLATE | DICTIONARY | CONFIGURATION`. */
export const createTextSearchRule = (names: PostgresNames): Codec<CreateTextSearch> =>
  tagged(
    make<CreateTextSearch>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TEXT SEARCH"));
          }
          const kind = yield* decodeKind(state);
          const name = target(yield* decodeQualifiedName(names, state));
          if (kind === "configuration") {
            const found = yield* decodeFunctionParameters(
              names,
              state,
              configurationParameters,
              "configuration",
            );
            return finish(state, {
              _tag: "CreateTextSearchConfiguration" as const,
              ...(found["copy"] === undefined ? {} : { copy: found["copy"] }),
              ...name,
              ...(found["parser"] === undefined ? {} : { parser: found["parser"] }),
            });
          }
          if (kind === "parser") {
            const found = yield* decodeFunctionParameters(names, state, parserParameters, "parser");
            return finish(state, {
              _tag: "CreateTextSearchParser" as const,
              ...(found["end"] === undefined ? {} : { end: found["end"] }),
              ...(found["gettoken"] === undefined ? {} : { gettoken: found["gettoken"] }),
              ...(found["headline"] === undefined ? {} : { headline: found["headline"] }),
              ...(found["lextypes"] === undefined ? {} : { lextypes: found["lextypes"] }),
              ...name,
              ...(found["start"] === undefined ? {} : { start: found["start"] }),
            });
          }
          if (kind === "template") {
            const found = yield* decodeFunctionParameters(
              names,
              state,
              templateParameters,
              "template",
            );
            return finish(state, {
              _tag: "CreateTextSearchTemplate" as const,
              ...(found["init"] === undefined ? {} : { init: found["init"] }),
              ...(found["lexize"] === undefined ? {} : { lexize: found["lexize"] }),
              ...name,
            });
          }
          const found = yield* decodeDictionaryParameters(names, state, false);
          return finish(state, {
            _tag: "CreateTextSearchDictionary" as const,
            ...name,
            options: found.options as readonly TextSearchOption[],
            ...(found.template === undefined ? {} : { template: found.template }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `CREATE TEXT SEARCH`;
          const written = yield* encodeQualifiedName(names, value);
          switch (value._tag) {
            case "CreateTextSearchConfiguration":
              return `${head} CONFIGURATION ${written} ${yield* encodeFunctions(names, value, configurationParameters)}`;
            case "CreateTextSearchParser":
              return `${head} PARSER ${written} ${yield* encodeFunctions(names, value, parserParameters)}`;
            case "CreateTextSearchTemplate":
              return `${head} TEMPLATE ${written} ${yield* encodeFunctions(names, value, templateParameters)}`;
            case "CreateTextSearchDictionary": {
              const parts: string[] = [];
              if (value.template !== undefined) {
                parts.push(`TEMPLATE = ${yield* encodeQualifiedName(names, value.template)}`);
              }
              parts.push(...(yield* encodeOptions(names, value.options)));
              if (parts.length === 0) {
                return yield* encodeError("A text search dictionary writes at least one parameter");
              }
              return `${head} DICTIONARY ${written} (${parts.join(", ")})`;
            }
          }
        }),
    }),
  );

/** Builds `ALTER TEXT SEARCH PARSER | TEMPLATE | DICTIONARY | CONFIGURATION`. */
export const alterTextSearchRule = (names: PostgresNames): Codec<AlterTextSearch> =>
  tagged(
    make<AlterTextSearch>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.alter)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER TEXT SEARCH"));
          }
          const kind = yield* decodeKind(state);
          const name = target(yield* decodeQualifiedName(names, state));
          if (
            (kind === "dictionary" || kind === "configuration") &&
            (yield* take(state, words.ownerTo)) !== undefined
          ) {
            const role = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterTextSearchOwner" as const, kind, ...name, role });
          }
          if ((yield* take(state, words.renameTo)) !== undefined) {
            const to = yield* need(state, names.columnId);
            return finish(state, {
              _tag: "AlterTextSearchRename" as const,
              kind,
              ...name,
              target: to,
            });
          }
          if ((yield* take(state, words.setSchema)) !== undefined) {
            const to = yield* need(state, names.columnId);
            return finish(state, {
              _tag: "AlterTextSearchSetSchema" as const,
              kind,
              ...name,
              target: to,
            });
          }
          if (kind === "configuration") {
            return finish(state, yield* decodeMapping(names, state, name));
          }
          if (kind === "dictionary") {
            const found = yield* decodeDictionaryParameters(names, state, true);
            return finish(state, {
              _tag: "AlterTextSearchDictionary" as const,
              ...name,
              options: found.options,
            });
          }
          return yield* rejectAt(state.cursor, "RENAME TO or SET SCHEMA");
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const written = yield* encodeQualifiedName(names, value);
          switch (value._tag) {
            case "AlterTextSearchDictionary": {
              if (!Array.isArray(value.options) || value.options.length === 0) {
                return yield* encodeError("An ALTER TEXT SEARCH DICTIONARY changes an option");
              }
              const options = yield* encodeOptions(names, value.options);
              return `ALTER TEXT SEARCH DICTIONARY ${written} (${options.join(", ")})`;
            }
            case "AlterTextSearchMapping":
              return `ALTER TEXT SEARCH CONFIGURATION ${written} ${yield* encodeMapping(names, value)}`;
            case "AlterTextSearchOwner":
              return `ALTER TEXT SEARCH ${value.kind.toUpperCase()} ${written} OWNER TO ${yield* encodeRole(names, value.role)}`;
            case "AlterTextSearchRename":
              return `ALTER TEXT SEARCH ${value.kind.toUpperCase()} ${written} RENAME TO ${yield* names.columnId.encode(value.target)}`;
            case "AlterTextSearchSetSchema":
              return `ALTER TEXT SEARCH ${value.kind.toUpperCase()} ${written} SET SCHEMA ${yield* names.columnId.encode(value.target)}`;
          }
        }),
    }),
  );

/** Builds `DROP TEXT SEARCH PARSER | TEMPLATE | DICTIONARY | CONFIGURATION`. */
export const dropTextSearchRule = (names: PostgresNames): Codec<DropTextSearch> =>
  tagged(
    make<DropTextSearch>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.drop)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP TEXT SEARCH"));
          }
          const kind = yield* decodeKind(state);
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const found: QualifiedName[] = [];
          do {
            found.push(target(yield* decodeQualifiedName(names, state)));
          } while ((yield* take(state, comma)) !== undefined);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropTextSearch" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            kind,
            names: found,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (
            (value.ifExists !== undefined && value.ifExists !== true) ||
            (value.cascade !== undefined && value.cascade !== true)
          ) {
            return yield* encodeError("A text search drop's flags are true when present");
          }
          if (!Array.isArray(value.names) || value.names.length === 0) {
            return yield* encodeError("A DROP TEXT SEARCH names at least one object");
          }
          const written = yield* Effect.forEach(value.names, (item) =>
            encodeQualifiedName(names, item),
          );
          return `DROP TEXT SEARCH ${value.kind.toUpperCase()} ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
