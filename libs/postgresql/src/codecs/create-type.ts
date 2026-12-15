import { Effect } from "effect";

import { encodeError, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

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

/** `ALTER TYPE [schema.]name ADD VALUE 'label' [ {BEFORE | AFTER} 'label' ]`. */
export interface AlterTypeAddValue {
  readonly _tag: "AlterTypeAddValue";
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

/** The `ALTER TYPE` statements that are read. */
export type AlterType = AlterTypeAddValue | AlterTypeRename | AlterTypeRenameValue;

/** PostgreSQL stores a label as a name: at most this many UTF-8 bytes. */
const maxLabelBytes = 63;

const words = {
  add: keyword("ADD"),
  after: keyword("AFTER"),
  alter: keyword("ALTER"),
  as: keyword("AS"),
  before: keyword("BEFORE"),
  collate: keyword("COLLATE"),
  create: keyword("CREATE"),
  dropValue: phrase("DROP VALUE"),
  enum: keyword("ENUM"),
  ifNotExists: phrase("IF NOT EXISTS"),
  range: keyword("RANGE"),
  rename: keyword("RENAME"),
  to: keyword("TO"),
  type: keyword("TYPE"),
  value: keyword("VALUE"),
};

const notYet = (what: string): string => `supported syntax (${what} is not supported yet)`;

/** The `ALTER TYPE` actions outside the subset, with their rejections. */
const rejectedActions: readonly (readonly [Codec<void>, string])[] = [
  [phrase("SET SCHEMA"), notYet("ALTER TYPE … SET SCHEMA")],
  [phrase("OWNER TO"), notYet("ALTER TYPE … OWNER TO")],
  [phrase("RENAME ATTRIBUTE"), notYet("ALTER TYPE … RENAME ATTRIBUTE")],
  [phrase("ADD ATTRIBUTE"), notYet("ALTER TYPE … ADD ATTRIBUTE")],
  [phrase("DROP ATTRIBUTE"), notYet("ALTER TYPE … DROP ATTRIBUTE")],
  [phrase("ALTER ATTRIBUTE"), notYet("ALTER TYPE … ALTER ATTRIBUTE")],
  [keyword("SET"), notYet("ALTER TYPE … SET (…)")],
  [words.dropValue, "ADD VALUE (PostgreSQL cannot drop an enum value)"],
];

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
      const name = yield* need(state, names.columnId);
      const type = yield* need(state, typeName);
      const collation =
        (yield* take(state, words.collate)) === undefined
          ? undefined
          : yield* decodeCollationRef(names, state);
      attributes.push({ name, type, ...collation });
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
      const parts = [
        yield* names.columnId.encode(attribute.name),
        yield* typeName.encode(attribute.type),
      ];
      if (attribute.collation !== undefined) {
        parts.push(`COLLATE ${yield* encodeCollationRef(names, attribute as CollationRef)}`);
      }
      written.push(parts.join(" "));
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

/** `TO name` or `VALUE 'label' TO 'label'`, after `RENAME`. */
const readRename = (
  names: PostgresNames,
  state: Reader,
  type: TypeName_,
): Effect.Effect<AlterTypeRename | AlterTypeRenameValue, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.value)) === undefined) {
      yield* need(state, words.to);
      const target = yield* need(state, names.columnId);
      return { _tag: "AlterTypeRename" as const, ...type, target };
    }
    const label = yield* readLabel(state);
    yield* need(state, words.to);
    const target = yield* readLabel(state);
    return { _tag: "AlterTypeRenameValue" as const, label, ...type, target };
  });

/** `ADD VALUE 'label' [ {BEFORE | AFTER} 'label' ]`. */
const readAddValue = (
  state: Reader,
  type: TypeName_,
): Effect.Effect<AlterTypeAddValue, ParseError> =>
  Effect.gen(function* () {
    yield* need(state, words.add);
    yield* need(state, words.value);
    if (yield* peek(state, words.ifNotExists)) {
      return yield* rejectAt(
        state.cursor,
        "supported syntax (ALTER TYPE … ADD VALUE IF NOT EXISTS is not supported yet: a schema file declares each label once)",
      );
    }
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
      label,
      ...type,
      ...(position === undefined ? {} : { position }),
    };
  });

const encodeAction = (names: PostgresNames, value: AlterType): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (value._tag === "AlterTypeRename") {
      const target = yield* names.columnId.encode(value.target);
      return `RENAME TO ${target}`;
    }
    if (value._tag === "AlterTypeRenameValue") {
      const label = yield* encodeLabel(value.label);
      return `RENAME VALUE ${label} TO ${yield* encodeLabel(value.target)}`;
    }
    const text = `ADD VALUE ${yield* encodeLabel(value.label)}`;
    const { position } = value;
    if (position === undefined) {
      return text;
    }
    if (position.kind !== "BEFORE" && position.kind !== "AFTER") {
      return yield* encodeError("A label position is BEFORE or AFTER");
    }
    return `${text} ${position.kind} ${yield* encodeLabel(position.label)}`;
  });

/** `ALTER TYPE …`, without its syntax node. */
const alterTypeStatement = (names: PostgresNames): Codec<AlterType> =>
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
        for (const [form, expected] of rejectedActions) {
          if (yield* peek(state, form)) {
            return yield* rejectAt(state.cursor, expected);
          }
        }
        const type = { name, ...(schema === undefined ? {} : { schema }) };
        const value: AlterType =
          (yield* take(state, words.rename)) === undefined
            ? yield* readAddValue(state, type)
            : yield* readRename(names, state, type);
        return finish(state, value);
      }),
    encode: (value) =>
      Effect.gen(function* () {
        const target = yield* encodeQualifiedName(names, value);
        return `ALTER TYPE ${target} ${yield* encodeAction(names, value)}`;
      }),
  });

/**
 * Builds `ALTER TYPE … ADD VALUE`, `RENAME TO` and `RENAME VALUE`; the other actions are rejected
 * by name. The syntax node is named after the statement's tag.
 */
export const alterTypeRule = (names: PostgresNames): Codec<AlterType> =>
  tagged(alterTypeStatement(names));
