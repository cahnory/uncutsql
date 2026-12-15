import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  closeParen,
  comma,
  decodeCollationRef,
  decodeQualifiedName,
  encodeCollationRef,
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
import type { CollationRef, QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt, tokenStart } from "./expression/members.ts";
import { keyword, numberValue, operator, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { TypeName } from "./type-name.ts";

/** `CREATE TYPE [schema.]name AS ENUM ( [ 'label' [, …] ] )` (ADR 0028 Decision 1). */
export interface CreateEnumType {
  readonly _tag: "CreateEnumType";
  readonly labels: readonly string[];
  readonly name: string;
  readonly schema?: string;
}

/** `CREATE TYPE [schema.]name`: a shell type, which a later `CREATE TYPE` can complete. */
export interface CreateShellType {
  readonly _tag: "CreateShellType";
  readonly name: string;
  readonly schema?: string;
}

/** One attribute of a composite type: `name type [COLLATE collation]`, the name kept as written. */
export interface CompositeAttribute {
  readonly collation?: string;
  readonly collationSchema?: string;
  readonly name: string;
  readonly type: TypeName;
}

/** `CREATE TYPE [schema.]name AS ( [ attribute type [COLLATE collation] [, …] ] )`. */
export interface CreateCompositeType {
  readonly _tag: "CreateCompositeType";
  readonly attributes: readonly CompositeAttribute[];
  readonly name: string;
  readonly schema?: string;
}

/**
 * `CREATE TYPE [schema.]name AS RANGE ( SUBTYPE = type [, option = value …] )`. Each option is
 * absent unless written; `subtype` is absent when the statement lacks it, which replay refuses. A
 * repeated or unknown option is a syntax error of the parse.
 */
export interface CreateRangeType {
  readonly _tag: "CreateRangeType";
  readonly canonical?: QualifiedName;
  readonly collation?: CollationRef;
  readonly multirangeTypeName?: QualifiedName;
  readonly name: string;
  readonly schema?: string;
  readonly subtype?: TypeName;
  readonly subtypeDiff?: QualifiedName;
  readonly subtypeOpclass?: QualifiedName;
}

/**
 * `CREATE TYPE [schema.]name ( INPUT = function, OUTPUT = function [, property = value …] )`: a base
 * type. Each property is absent unless written; `input` and `output` are absent when the statement
 * lacks them, which replay refuses. An unknown or repeated property is a syntax error of the parse.
 * `alignment` and `storage` keep the word written, lower case, for replay to check; `category`,
 * `default` and `delimiter` keep the text of their constant.
 */
export interface CreateBaseType {
  readonly _tag: "CreateBaseType";
  readonly alignment?: string;
  readonly analyze?: QualifiedName;
  readonly category?: string;
  readonly collatable?: boolean;
  readonly default?: string;
  readonly delimiter?: string;
  readonly element?: TypeName;
  readonly input?: QualifiedName;
  /** The written length: a number, or `variable` for a variable-length type. */
  readonly internalLength?: number | "variable";
  readonly like?: TypeName;
  readonly name: string;
  readonly output?: QualifiedName;
  readonly passedByValue?: boolean;
  readonly preferred?: boolean;
  readonly receive?: QualifiedName;
  readonly schema?: string;
  readonly send?: QualifiedName;
  readonly storage?: string;
  readonly subscript?: QualifiedName;
  readonly typmodIn?: QualifiedName;
  readonly typmodOut?: QualifiedName;
}

/** The `CREATE TYPE` statements that are read. */
export type CreateType =
  | CreateBaseType
  | CreateCompositeType
  | CreateEnumType
  | CreateRangeType
  | CreateShellType;

/** `ALTER TYPE [schema.]name ADD VALUE [IF NOT EXISTS] 'label' [ {BEFORE | AFTER} 'label' ]`. */
export interface AlterTypeAddValue {
  readonly _tag: "AlterTypeAddValue";
  /** `IF NOT EXISTS`, written: a label the type has already is skipped. */
  readonly ifNotExists?: true;
  readonly label: string;
  readonly name: string;
  readonly position?: { readonly kind: "AFTER" | "BEFORE"; readonly label: string };
  readonly schema?: string;
}

/** `ALTER TYPE [schema.]name RENAME TO new_name`. */
export interface AlterTypeRename {
  readonly _tag: "AlterTypeRename";
  readonly name: string;
  readonly schema?: string;
  readonly target: string;
}

/** `ALTER TYPE [schema.]name RENAME VALUE 'label' TO 'new label'`. */
export interface AlterTypeRenameValue {
  readonly _tag: "AlterTypeRenameValue";
  readonly label: string;
  readonly name: string;
  readonly schema?: string;
  readonly target: string;
}

/** `ALTER TYPE [schema.]name OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterTypeOwner {
  readonly _tag: "AlterTypeOwner";
  readonly name: string;
  readonly role: string;
  readonly schema?: string;
}

/** `ALTER TYPE [schema.]name SET SCHEMA schema`. */
export interface AlterTypeSetSchema {
  readonly _tag: "AlterTypeSetSchema";
  readonly name: string;
  readonly schema?: string;
  readonly target: string;
}

/** `ALTER TYPE [schema.]name RENAME ATTRIBUTE attribute TO new_name [CASCADE | RESTRICT]`. */
export interface AlterTypeRenameAttribute {
  readonly _tag: "AlterTypeRenameAttribute";
  readonly attribute: string;
  /** `CASCADE`, written. `RESTRICT` is the default, not kept. */
  readonly cascade?: true;
  readonly name: string;
  readonly schema?: string;
  readonly target: string;
}

/** One action of `ALTER TYPE … action [, …]`; `cascade` is `CASCADE`, written (`RESTRICT` is the default). */
export type AlterTypeAction =
  | {
      readonly _tag: "AddAttribute";
      readonly attribute: CompositeAttribute;
      readonly cascade?: true;
    }
  | {
      readonly _tag: "AlterAttribute";
      readonly attribute: string;
      readonly cascade?: true;
      readonly collation?: string;
      readonly collationSchema?: string;
      readonly type: TypeName;
    }
  | {
      readonly _tag: "DropAttribute";
      readonly attribute: string;
      readonly cascade?: true;
      readonly ifExists?: true;
    };

/** `ALTER TYPE [schema.]name ADD | DROP | ALTER ATTRIBUTE … [, …]`: at least one action, in order. */
export interface AlterTypeAttributes {
  readonly _tag: "AlterTypeAttributes";
  readonly actions: readonly AlterTypeAction[];
  readonly name: string;
  readonly schema?: string;
}

/** The properties of a base type that `ALTER TYPE … SET ( … )` changes; `NONE` removes a function. */
export interface AlterTypeSet {
  readonly _tag: "AlterTypeSet";
  readonly analyze?: QualifiedName | "NONE";
  readonly name: string;
  readonly receive?: QualifiedName | "NONE";
  readonly schema?: string;
  readonly send?: QualifiedName | "NONE";
  readonly storage?: string;
  readonly subscript?: QualifiedName | "NONE";
  readonly typmodIn?: QualifiedName | "NONE";
  readonly typmodOut?: QualifiedName | "NONE";
}

/** The `ALTER TYPE` statements that are read. */
export type AlterType =
  | AlterTypeAddValue
  | AlterTypeAttributes
  | AlterTypeOwner
  | AlterTypeRename
  | AlterTypeRenameAttribute
  | AlterTypeRenameValue
  | AlterTypeSet
  | AlterTypeSetSchema;

/** PostgreSQL stores a label as a name: at most this many UTF-8 bytes. */
const maxLabelBytes = 63;

const words = {
  add: keyword("ADD"),
  addAttribute: phrase("ADD ATTRIBUTE"),
  addValue: phrase("ADD VALUE"),
  after: keyword("AFTER"),
  alter: keyword("ALTER"),
  alterAttribute: phrase("ALTER ATTRIBUTE"),
  as: keyword("AS"),
  attribute: keyword("ATTRIBUTE"),
  before: keyword("BEFORE"),
  collate: keyword("COLLATE"),
  create: keyword("CREATE"),
  dropAttribute: phrase("DROP ATTRIBUTE"),
  dropValue: phrase("DROP VALUE"),
  enum: keyword("ENUM"),
  ifExists: phrase("IF EXISTS"),
  ifNotExists: phrase("IF NOT EXISTS"),
  none: keyword("NONE"),
  ownerTo: phrase("OWNER TO"),
  range: keyword("RANGE"),
  rename: keyword("RENAME"),
  renameAttribute: phrase("RENAME ATTRIBUTE"),
  set: keyword("SET"),
  setData: phrase("SET DATA"),
  setSchema: phrase("SET SCHEMA"),
  to: keyword("TO"),
  type: keyword("TYPE"),
  value: keyword("VALUE"),
};

const labelTooLong = (label: string): boolean =>
  new TextEncoder().encode(label).length > maxLabelBytes;

const tooLong = `valid enum label (a label is at most ${maxLabelBytes} bytes)`;

const repeated = (label: string): string =>
  `valid enum label (label ${JSON.stringify(label)} is repeated)`;

/** One label: a string constant of at most 63 bytes. */
const readLabel = (state: Reader): Effect.Effect<string, ParseError> =>
  Effect.gen(function* () {
    const at = yield* tokenStart(state.cursor);
    const label = yield* need(state, stringValue);
    return labelTooLong(label) ? yield* rejectAt(at, tooLong) : label;
  });

const encodeLabel = (label: string): Effect.Effect<string, EncodeError> =>
  Effect.suspend((): Effect.Effect<string, EncodeError> => {
    if (typeof label !== "string") {
      return encodeError("An enum label is a string");
    }
    return labelTooLong(label)
      ? encodeError(`An enum label is at most ${maxLabelBytes} bytes`)
      : (stringValue.encode(label) as Effect.Effect<string, EncodeError>);
  });

/** The labels of an enum, after `AS ENUM (`. */
const readLabels = (state: Reader): Effect.Effect<readonly string[], ParseError> =>
  Effect.gen(function* () {
    const labels: string[] = [];
    if ((yield* take(state, closeParen)) === undefined) {
      do {
        const at = yield* tokenStart(state.cursor);
        const label = yield* readLabel(state);
        if (labels.includes(label)) {
          return yield* rejectAt(at, repeated(label));
        }
        labels.push(label);
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
    }
    return labels;
  });

/** `AS ENUM ( [ 'label' [, …] ] )` after the name of a type. */
export const readEnumDefinition = (state: Reader): Effect.Effect<readonly string[], ParseError> =>
  Effect.gen(function* () {
    yield* need(state, words.as);
    yield* need(state, words.enum);
    yield* need(state, openParen);
    return yield* readLabels(state);
  });

export const encodeEnumDefinition = (
  labels: readonly string[],
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (!Array.isArray(labels)) {
      return yield* encodeError("An enum type needs a label list");
    }
    if (new Set(labels).size !== labels.length) {
      return yield* encodeError("An enum label is repeated");
    }
    const written: string[] = [];
    for (const label of labels as readonly string[]) {
      written.push(yield* encodeLabel(label));
    }
    return `AS ENUM (${written.join(", ")})`;
  });

/** An optional `COLLATE collation`. */
const readCollate = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<CollationRef | undefined, ParseError> =>
  Effect.gen(function* () {
    return (yield* take(state, words.collate)) === undefined
      ? undefined
      : yield* decodeCollationRef(names, state);
  });

/** `name type [COLLATE collation]`. */
const readAttribute = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
  state: Reader,
): Effect.Effect<CompositeAttribute, ParseError> =>
  Effect.gen(function* () {
    const name = yield* need(state, names.columnId);
    const type = yield* need(state, typeName);
    return { name, type, ...(yield* readCollate(names, state)) };
  });

const encodeAttribute = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
  attribute: CompositeAttribute,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const parts = [
      yield* names.columnId.encode(attribute.name),
      yield* typeName.encode(attribute.type),
    ];
    if (attribute.collation !== undefined) {
      parts.push(`COLLATE ${yield* encodeCollationRef(names, attribute as CollationRef)}`);
    }
    return parts.join(" ");
  });

/** The attributes of a composite type, in order. */
const readAttributes = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
  state: Reader,
): Effect.Effect<readonly CompositeAttribute[], ParseError> =>
  Effect.gen(function* () {
    const attributes: CompositeAttribute[] = [];
    if ((yield* take(state, closeParen)) !== undefined) {
      return attributes;
    }
    do {
      attributes.push(yield* readAttribute(names, typeName, state));
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return attributes;
  });

const encodeAttributes = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
  attributes: readonly CompositeAttribute[],
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (!Array.isArray(attributes)) {
      return yield* encodeError("A composite type needs an attribute list");
    }
    const written: string[] = [];
    for (const attribute of attributes) {
      written.push(yield* encodeAttribute(names, typeName, attribute));
    }
    return `AS (${written.join(", ")})`;
  });

/** The options of a range type, by the name PostgreSQL gives them. */
const rangeOptionNames = [
  "subtype",
  "subtype_opclass",
  "collation",
  "canonical",
  "subtype_diff",
  "multirange_type_name",
] as const;

type RangeOptions = Omit<CreateRangeType, "_tag" | "name" | "schema">;

/** The options of `AS RANGE ( … )`, after the parenthesis. */
const readRangeOptions = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
  state: Reader,
): Effect.Effect<RangeOptions, ParseError> =>
  Effect.gen(function* () {
    const found: Record<string, unknown> = {};
    do {
      const at = yield* tokenStart(state.cursor);
      const written = yield* need(state, names.columnLabel);
      const option = rangeOptionNames.find((item) => item === written.toLowerCase());
      if (option === undefined) {
        return yield* rejectAt(
          at,
          `range option (type attribute ${JSON.stringify(written)} is not recognized)`,
        );
      }
      yield* need(state, operator("="));
      const key = {
        canonical: "canonical",
        collation: "collation",
        multirange_type_name: "multirangeTypeName",
        subtype: "subtype",
        subtype_diff: "subtypeDiff",
        subtype_opclass: "subtypeOpclass",
      }[option];
      if (found[key] !== undefined) {
        return yield* rejectAt(at, "range option (conflicting or redundant options)");
      }
      found[key] =
        option === "subtype"
          ? yield* need(state, typeName)
          : option === "collation"
            ? yield* decodeCollationRef(names, state)
            : yield* decodeQualifiedName(names, state);
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return found as RangeOptions;
  });

const encodeRangeOptions = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
  value: CreateRangeType,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const written: string[] = [];
    if (value.subtype !== undefined) {
      written.push(`SUBTYPE = ${yield* typeName.encode(value.subtype)}`);
    }
    if (value.subtypeOpclass !== undefined) {
      written.push(`SUBTYPE_OPCLASS = ${yield* encodeQualifiedName(names, value.subtypeOpclass)}`);
    }
    if (value.collation !== undefined) {
      written.push(`COLLATION = ${yield* encodeCollationRef(names, value.collation)}`);
    }
    if (value.canonical !== undefined) {
      written.push(`CANONICAL = ${yield* encodeQualifiedName(names, value.canonical)}`);
    }
    if (value.subtypeDiff !== undefined) {
      written.push(`SUBTYPE_DIFF = ${yield* encodeQualifiedName(names, value.subtypeDiff)}`);
    }
    if (value.multirangeTypeName !== undefined) {
      written.push(
        `MULTIRANGE_TYPE_NAME = ${yield* encodeQualifiedName(names, value.multirangeTypeName)}`,
      );
    }
    return `AS RANGE (${written.join(", ")})`;
  });

type BaseKind = "boolean" | "length" | "name" | "text" | "type" | "word";

type BaseOptions = Omit<CreateBaseType, "_tag" | "name" | "schema">;

/** The properties of a base type in canonical order: PostgreSQL's name, the AST field, the value. */
const baseProperties: readonly (readonly [string, keyof BaseOptions, BaseKind])[] = [
  ["input", "input", "name"],
  ["output", "output", "name"],
  ["receive", "receive", "name"],
  ["send", "send", "name"],
  ["typmod_in", "typmodIn", "name"],
  ["typmod_out", "typmodOut", "name"],
  ["analyze", "analyze", "name"],
  ["subscript", "subscript", "name"],
  ["internallength", "internalLength", "length"],
  ["passedbyvalue", "passedByValue", "boolean"],
  ["alignment", "alignment", "word"],
  ["storage", "storage", "word"],
  ["like", "like", "type"],
  ["category", "category", "text"],
  ["preferred", "preferred", "boolean"],
  ["default", "default", "text"],
  ["element", "element", "type"],
  ["delimiter", "delimiter", "text"],
  ["collatable", "collatable", "boolean"],
];

const booleanWords: Readonly<Record<string, boolean>> = {
  false: false,
  off: false,
  on: true,
  true: true,
};

const minus = operator("-");
const plus = operator("+");

/** A value of `def_arg` as text: a string constant, a signed number or a word. */
const readText = (names: PostgresNames, state: Reader): Effect.Effect<string, ParseError> =>
  Effect.gen(function* () {
    const text = yield* take(state, stringValue);
    if (text !== undefined) {
      return text.value;
    }
    const negative = (yield* take(state, minus)) !== undefined;
    const signed = negative || (yield* take(state, plus)) !== undefined;
    const number = yield* take(state, numberValue);
    if (number !== undefined) {
      return negative ? `-${number.value}` : number.value;
    }
    return signed
      ? yield* rejectAt(state.cursor, "a number")
      : yield* need(state, names.columnLabel);
  });

const readBaseValue = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
  state: Reader,
  option: string,
  kind: BaseKind,
): Effect.Effect<unknown, ParseError> =>
  Effect.gen(function* () {
    const at = yield* tokenStart(state.cursor);
    if ((yield* take(state, operator("="))) === undefined) {
      return kind === "boolean"
        ? true
        : yield* rejectAt(at, `= (type attribute ${option} requires a parameter)`);
    }
    switch (kind) {
      case "name": {
        const text = yield* take(state, stringValue);
        return text === undefined ? yield* decodeQualifiedName(names, state) : { name: text.value };
      }
      case "type":
        return yield* need(state, typeName);
      case "boolean": {
        const start = yield* tokenStart(state.cursor);
        const written = (yield* readText(names, state)).toLowerCase();
        const value = written === "0" ? false : written === "1" ? true : booleanWords[written];
        return (
          value ?? (yield* rejectAt(start, `a Boolean value (${option} requires a Boolean value)`))
        );
      }
      case "length": {
        const start = yield* tokenStart(state.cursor);
        const written = yield* readText(names, state);
        if (written.toLowerCase() === "variable") {
          return "variable";
        }
        if (/^-?[0-9]+$/.test(written)) {
          const number = Number(written);
          return Number.isSafeInteger(number) && Math.abs(number) <= 2147483647
            ? number
            : yield* rejectAt(start, "an integer of 32 bits");
        }
        return yield* rejectAt(
          start,
          /^-?[0-9.]+(?:[eE][-+]?[0-9]+)?$/.test(written)
            ? "an integer (internallength requires an integer value)"
            : `VARIABLE or an integer (invalid argument for internallength: ${JSON.stringify(written)})`,
        );
      }
      case "word":
        return (yield* readText(names, state)).toLowerCase();
      default:
        return yield* readText(names, state);
    }
  });

/** The properties of a base type, after the parenthesis. */
const readBaseOptions = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
  state: Reader,
): Effect.Effect<BaseOptions, ParseError> =>
  Effect.gen(function* () {
    const found: Record<string, unknown> = {};
    do {
      const at = yield* tokenStart(state.cursor);
      const written = yield* need(state, names.columnLabel);
      const property = baseProperties.find(
        ([option]) => option === (written === "analyse" ? "analyze" : written),
      );
      if (property === undefined) {
        return yield* rejectAt(
          at,
          `type attribute (type attribute ${JSON.stringify(written)} is not recognized)`,
        );
      }
      const [option, key, kind] = property;
      if (found[key] !== undefined) {
        return yield* rejectAt(at, "type attribute (conflicting or redundant options)");
      }
      found[key] = yield* readBaseValue(names, typeName, state, option, kind);
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return found as BaseOptions;
  });

/** A word that needs no quotes as the value of `ALIGNMENT` or `STORAGE`. */
const bareWord = /^[a-z][a-z0-9_]*$/;

const encodeBaseOptions = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
  value: CreateBaseType,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const written: string[] = [];
    for (const [option, key, kind] of baseProperties) {
      const item: unknown = value[key];
      if (item === undefined) {
        continue;
      }
      const name = option.toUpperCase();
      switch (kind) {
        case "name":
          written.push(`${name} = ${yield* encodeQualifiedName(names, item as QualifiedName)}`);
          break;
        case "type":
          written.push(`${name} = ${yield* typeName.encode(item as TypeName)}`);
          break;
        case "boolean":
          if (typeof item !== "boolean") {
            return yield* encodeError(`${name} is a Boolean`);
          }
          written.push(item ? name : `${name} = false`);
          break;
        case "length":
          if (item !== "variable" && !Number.isSafeInteger(item)) {
            return yield* encodeError("INTERNALLENGTH is an integer or VARIABLE");
          }
          written.push(`${name} = ${item === "variable" ? "VARIABLE" : String(item)}`);
          break;
        case "word":
          if (typeof item !== "string") {
            return yield* encodeError(`${name} is a word`);
          }
          written.push(`${name} = ${bareWord.test(item) ? item : yield* stringValue.encode(item)}`);
          break;
        default:
          if (typeof item !== "string") {
            return yield* encodeError(`${name} is a string`);
          }
          written.push(`${name} = ${yield* stringValue.encode(item)}`);
      }
    }
    return written.length === 0
      ? yield* encodeError("A base type needs at least one property")
      : `(${written.join(", ")})`;
  });

/** The rules `CREATE TYPE` is built from. */
export interface CreateTypeRules {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

/**
 * Builds `CREATE TYPE`: a shell type, a composite type, a range type, a base type or an enum.
 */
export const createTypeRule = ({ names, typeName }: CreateTypeRules): Codec<CreateType> =>
  make<CreateType>({
    // `located` with a kind that depends on the value.
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        if ((yield* take(state, words.create)) === undefined) {
          return yield* Effect.fail(parseError(cursor, "CREATE TYPE"));
        }
        if ((yield* take(state, words.type)) === undefined) {
          return yield* rejectAt(state.cursor, "TYPE (CREATE TYPE takes no modifiers)");
        }
        if (yield* peek(state, words.ifNotExists)) {
          return yield* rejectAt(
            state.cursor,
            "type name (PostgreSQL has no CREATE TYPE IF NOT EXISTS)",
          );
        }
        const { name, schema } = yield* decodeQualifiedName(names, state);
        const target = { name, ...(schema === undefined ? {} : { schema }) };
        let value: CreateType;
        if ((yield* take(state, words.as)) === undefined) {
          if ((yield* take(state, openParen)) === undefined) {
            value = { _tag: "CreateShellType" as const, ...target };
          } else {
            const options = yield* readBaseOptions(names, typeName, state);
            value = { _tag: "CreateBaseType" as const, ...options, ...target };
          }
        } else if ((yield* take(state, openParen)) !== undefined) {
          const attributes = yield* readAttributes(names, typeName, state);
          value = { _tag: "CreateCompositeType" as const, attributes, ...target };
        } else if ((yield* take(state, words.range)) !== undefined) {
          yield* need(state, openParen);
          const options = yield* readRangeOptions(names, typeName, state);
          value = { _tag: "CreateRangeType" as const, ...options, ...target };
        } else {
          yield* need(state, words.enum);
          yield* need(state, openParen);
          const labels = yield* readLabels(state);
          value = { _tag: "CreateEnumType" as const, labels, ...target };
        }
        const done = finish(state, value);
        return {
          ...done,
          nodes: [
            { children: done.nodes, end: done.next.offset, kind: value._tag, start: cursor.offset },
          ],
        };
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const target = yield* encodeQualifiedName(names, value);
        switch (value._tag) {
          case "CreateShellType":
            return `CREATE TYPE ${target}`;
          case "CreateCompositeType":
            return `CREATE TYPE ${target} ${yield* encodeAttributes(names, typeName, value.attributes)}`;
          case "CreateRangeType":
            return `CREATE TYPE ${target} ${yield* encodeRangeOptions(names, typeName, value)}`;
          case "CreateBaseType":
            return `CREATE TYPE ${target} ${yield* encodeBaseOptions(names, typeName, value)}`;
          default:
            return `CREATE TYPE ${target} ${yield* encodeEnumDefinition(value.labels)}`;
        }
      }),
  });

interface TypeName_ {
  readonly name: string;
  readonly schema?: string;
}

/** `TO name`, `VALUE 'label' TO 'label'` or `ATTRIBUTE a TO b [CASCADE | RESTRICT]`, after `RENAME`. */
const readRename = (
  names: PostgresNames,
  state: Reader,
  type: TypeName_,
): Effect.Effect<AlterTypeRename | AlterTypeRenameAttribute | AlterTypeRenameValue, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.value)) === undefined) {
      if ((yield* take(state, words.attribute)) !== undefined) {
        const attribute = yield* need(state, names.columnId);
        yield* need(state, words.to);
        const target = yield* need(state, names.columnId);
        const behavior = yield* takeDropBehavior(state);
        return {
          _tag: "AlterTypeRenameAttribute" as const,
          attribute,
          ...behavior,
          ...type,
          target,
        };
      }
      yield* need(state, words.to);
      const target = yield* need(state, names.columnId);
      return { _tag: "AlterTypeRename" as const, ...type, target };
    }
    const label = yield* readLabel(state);
    yield* need(state, words.to);
    const target = yield* readLabel(state);
    return { _tag: "AlterTypeRenameValue" as const, label, ...type, target };
  });

/** `ADD VALUE [IF NOT EXISTS] 'label' [ {BEFORE | AFTER} 'label' ]`. */
const readAddValue = (
  state: Reader,
  type: TypeName_,
): Effect.Effect<AlterTypeAddValue, ParseError> =>
  Effect.gen(function* () {
    yield* need(state, words.add);
    yield* need(state, words.value);
    const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
    const label = yield* readLabel(state);
    const kind =
      (yield* take(state, words.before)) !== undefined
        ? ("BEFORE" as const)
        : (yield* take(state, words.after)) !== undefined
          ? ("AFTER" as const)
          : undefined;
    const position = kind === undefined ? undefined : { kind, label: yield* readLabel(state) };
    return {
      _tag: "AlterTypeAddValue" as const,
      ...(ifNotExists ? { ifNotExists: true as const } : {}),
      label,
      ...type,
      ...(position === undefined ? {} : { position }),
    };
  });

/** One action of `ALTER TYPE … action [, …]`. */
const readAction = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
  state: Reader,
): Effect.Effect<AlterTypeAction, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.addAttribute)) !== undefined) {
      const attribute = yield* readAttribute(names, typeName, state);
      const behavior = yield* takeDropBehavior(state);
      return { _tag: "AddAttribute" as const, attribute, ...behavior };
    }
    if ((yield* take(state, words.dropAttribute)) !== undefined) {
      const ifExists = (yield* take(state, words.ifExists)) !== undefined;
      const attribute = yield* need(state, names.columnId);
      const behavior = yield* takeDropBehavior(state);
      return {
        _tag: "DropAttribute" as const,
        attribute,
        ...(ifExists ? { ifExists: true as const } : {}),
        ...behavior,
      };
    }
    yield* need(state, words.alterAttribute);
    const attribute = yield* need(state, names.columnId);
    // `SET DATA` is optional; `TYPE` is not.
    yield* take(state, words.setData);
    yield* need(state, words.type);
    const type = yield* need(state, typeName);
    const collation = yield* readCollate(names, state);
    const behavior = yield* takeDropBehavior(state);
    return { _tag: "AlterAttribute" as const, attribute, ...collation, ...behavior, type };
  });

const encodeAction = (
  names: PostgresNames,
  typeName: Codec<TypeName>,
  action: AlterTypeAction,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const behavior = action.cascade === true ? " CASCADE" : "";
    switch (action._tag) {
      case "AddAttribute":
        return `ADD ATTRIBUTE ${yield* encodeAttribute(names, typeName, action.attribute)}${behavior}`;
      case "DropAttribute":
        return `DROP ATTRIBUTE ${action.ifExists === true ? "IF EXISTS " : ""}${yield* names.columnId.encode(action.attribute)}${behavior}`;
      case "AlterAttribute": {
        const collate =
          action.collation === undefined
            ? ""
            : ` COLLATE ${yield* encodeCollationRef(names, action as CollationRef)}`;
        return `ALTER ATTRIBUTE ${yield* names.columnId.encode(action.attribute)} TYPE ${yield* typeName.encode(action.type)}${collate}${behavior}`;
      }
      default:
        return yield* encodeError("An ALTER TYPE action adds, drops or alters an attribute");
    }
  });

/** What `ALTER TYPE … SET ( … )` changes, by PostgreSQL's name, the AST field and the kind of value. */
const setProperties = [
  ["receive", "receive", "name"],
  ["send", "send", "name"],
  ["typmod_in", "typmodIn", "name"],
  ["typmod_out", "typmodOut", "name"],
  ["analyze", "analyze", "name"],
  ["subscript", "subscript", "name"],
  ["storage", "storage", "word"],
] as const;

type SetOptions = Omit<AlterTypeSet, "_tag" | "name" | "schema">;

/** The properties of `SET ( … )`, after the parenthesis. A repeated one replaces the earlier. */
const readSetProperties = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<SetOptions, ParseError> =>
  Effect.gen(function* () {
    const found: Record<string, unknown> = {};
    do {
      const at = yield* tokenStart(state.cursor);
      const written = yield* need(state, names.columnLabel);
      const lower = written.toLowerCase();
      const option = lower === "analyse" ? "analyze" : lower;
      const property = setProperties.find(([name]) => name === option);
      if (property === undefined) {
        const known = baseProperties.some(([name]) => name === option);
        return yield* rejectAt(
          at,
          `type attribute (type attribute ${JSON.stringify(option)} ${known ? "cannot be changed" : "is not recognized"})`,
        );
      }
      const [, key, kind] = property;
      const equals = (yield* take(state, operator("="))) !== undefined;
      if (kind === "word") {
        if (!equals) {
          return yield* rejectAt(at, `= (type attribute ${option} requires a parameter)`);
        }
        found[key] = (yield* readText(names, state)).toLowerCase();
      } else if (!equals || (yield* take(state, words.none)) !== undefined) {
        found[key] = "NONE";
      } else {
        const text = yield* take(state, stringValue);
        found[key] =
          text === undefined ? yield* decodeQualifiedName(names, state) : { name: text.value };
      }
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return found as SetOptions;
  });

const encodeSetProperties = (
  names: PostgresNames,
  value: AlterTypeSet,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const written: string[] = [];
    for (const [option, key, kind] of setProperties) {
      const item: unknown = value[key];
      if (item === undefined) {
        continue;
      }
      const name = option.toUpperCase();
      if (kind === "word") {
        if (typeof item !== "string") {
          return yield* encodeError(`${name} is a word`);
        }
        written.push(`${name} = ${bareWord.test(item) ? item : yield* stringValue.encode(item)}`);
      } else {
        written.push(
          `${name} = ${item === "NONE" ? "NONE" : yield* encodeQualifiedName(names, item as QualifiedName)}`,
        );
      }
    }
    return written.length === 0
      ? yield* encodeError("ALTER TYPE … SET needs at least one property")
      : `SET (${written.join(", ")})`;
  });

/** `ALTER TYPE …`, without its syntax node. */
const alterTypeStatement = ({ names, typeName }: CreateTypeRules): Codec<AlterType> =>
  make<AlterType>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        if (
          (yield* take(state, words.alter)) === undefined ||
          (yield* take(state, words.type)) === undefined
        ) {
          return yield* Effect.fail(parseError(cursor, "ALTER TYPE"));
        }
        const { name, schema } = yield* decodeQualifiedName(names, state);
        const type = { name, ...(schema === undefined ? {} : { schema }) };
        if (yield* peek(state, words.dropValue)) {
          return yield* rejectAt(state.cursor, "ADD VALUE (PostgreSQL cannot drop an enum value)");
        }
        if ((yield* take(state, words.ownerTo)) !== undefined) {
          const role = yield* roleSpec(names, state);
          return finish(state, { _tag: "AlterTypeOwner" as const, ...type, role });
        }
        if ((yield* take(state, words.setSchema)) !== undefined) {
          const target = yield* need(state, names.columnId);
          return finish(state, { _tag: "AlterTypeSetSchema" as const, ...type, target });
        }
        if ((yield* take(state, words.set)) !== undefined) {
          yield* need(state, openParen);
          const properties = yield* readSetProperties(names, state);
          return finish(state, { _tag: "AlterTypeSet" as const, ...properties, ...type });
        }
        if ((yield* take(state, words.rename)) !== undefined) {
          return finish(state, yield* readRename(names, state, type));
        }
        if (yield* peek(state, words.addValue)) {
          return finish(state, yield* readAddValue(state, type));
        }
        const actions: AlterTypeAction[] = [];
        do {
          actions.push(yield* readAction(names, typeName, state));
        } while ((yield* take(state, comma)) !== undefined);
        return finish(state, { _tag: "AlterTypeAttributes" as const, actions, ...type });
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const target = yield* encodeQualifiedName(names, value);
        const head = `ALTER TYPE ${target}`;
        switch (value._tag) {
          case "AlterTypeRename":
            return `${head} RENAME TO ${yield* names.columnId.encode(value.target)}`;
          case "AlterTypeRenameValue":
            return `${head} RENAME VALUE ${yield* encodeLabel(value.label)} TO ${yield* encodeLabel(value.target)}`;
          case "AlterTypeRenameAttribute":
            return `${head} RENAME ATTRIBUTE ${yield* names.columnId.encode(value.attribute)} TO ${yield* names.columnId.encode(value.target)}${value.cascade === true ? " CASCADE" : ""}`;
          case "AlterTypeOwner":
            return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
          case "AlterTypeSetSchema":
            return `${head} SET SCHEMA ${yield* names.columnId.encode(value.target)}`;
          case "AlterTypeSet":
            return `${head} ${yield* encodeSetProperties(names, value)}`;
          case "AlterTypeAttributes": {
            if (!Array.isArray(value.actions) || value.actions.length === 0) {
              return yield* encodeError("ALTER TYPE needs at least one action");
            }
            const written = yield* Effect.forEach(value.actions, (action) =>
              encodeAction(names, typeName, action),
            );
            return `${head} ${written.join(", ")}`;
          }
          default: {
            const text = `ADD VALUE ${value.ifNotExists === true ? "IF NOT EXISTS " : ""}${yield* encodeLabel(value.label)}`;
            const { position } = value;
            if (position === undefined) {
              return `${head} ${text}`;
            }
            if (position.kind !== "BEFORE" && position.kind !== "AFTER") {
              return yield* encodeError("A label position is BEFORE or AFTER");
            }
            return `${head} ${text} ${position.kind} ${yield* encodeLabel(position.label)}`;
          }
        }
      }),
  });

/**
 * Builds `ALTER TYPE`: `ADD VALUE`, `RENAME TO`, `RENAME VALUE`, `OWNER TO`, `SET SCHEMA`,
 * `RENAME ATTRIBUTE`, the attribute actions and `SET ( … )`. The syntax node is named after the
 * statement's tag.
 */
export const alterTypeRule = (rules: CreateTypeRules): Codec<AlterType> =>
  tagged(alterTypeStatement(rules));
