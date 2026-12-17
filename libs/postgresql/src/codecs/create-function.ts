import { Effect, Result } from "effect";

import { attempt, encodeError, expect, located, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError, Read } from "@uncutsql/codec";

import type { FunctionBody } from "../lexer/strings.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt, tokenStart } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import {
  functionBodyValue,
  identifier,
  keyword,
  numberValue,
  operator,
  punctuation,
  stringValue,
} from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { Statement } from "./schema.ts";
import { isUserTypeName } from "./type-name.ts";
import type { TypeName } from "./type-name.ts";

/**
 * `[schema.]table.column%TYPE`: the type of a column, resolved where the function is created (ADR
 * 0057 Decision 4.3). PostgreSQL 18 takes no array brackets after it.
 */
export interface ColumnTypeReference {
  readonly _tag: "ColumnTypeReference";
  readonly column: string;
  readonly schema?: string;
  readonly table: string;
}

/** Whether `type` is a `%TYPE` reference. */
export const isColumnTypeReference = (type: object): type is ColumnTypeReference =>
  (type as { readonly _tag?: unknown })._tag === "ColumnTypeReference";

/** A parameter type: a type name, or a `%TYPE` reference. */
export type ParameterType = ColumnTypeReference | TypeName;

/** A result type: a built-in type, or `void`, `trigger` or `record`, or a `%TYPE` reference. */
export type FunctionType = TypeName | { readonly name: "record" | "trigger" | "void" };

/** The mode words of an argument, as written. */
export type FunctionArgumentMode = "IN" | "IN OUT" | "INOUT" | "OUT" | "VARIADIC";

/** `[mode] [name] type [{DEFAULT | =} expression]`. */
export interface FunctionArgument {
  readonly default?: { readonly expression: Expression; readonly operator: "=" | "DEFAULT" };
  readonly mode?: FunctionArgumentMode;
  readonly name?: string;
  readonly type: ParameterType;
}

/** `RETURNS type`, `RETURNS SETOF type` or `RETURNS TABLE (column type, …)`. */
export type FunctionResult =
  | { readonly kind: "setof"; readonly type: FunctionType | ColumnTypeReference }
  | {
      readonly columns: readonly { readonly name: string; readonly type: ParameterType }[];
      readonly kind: "table";
    }
  | { readonly kind: "type"; readonly type: FunctionType | ColumnTypeReference };

/**
 * A value of `SET parameter TO value`: a name (`value` is its folded text), a string constant, or
 * a number (`value` is its signed decimal text, an integer in canonical digits).
 */
export interface FunctionSettingValue {
  readonly kind: "identifier" | "number" | "string";
  readonly value: string;
}

/** The spellings of the null-input option. */
export type FunctionStrictness = "CALLED ON NULL INPUT" | "RETURNS NULL ON NULL INPUT" | "STRICT";

/** `RETURN expression` as a statement of a `BEGIN ATOMIC` body (`ReturnStmt`). */
export interface ReturnStatement {
  readonly _tag: "ReturnStatement";
  readonly expression: Expression;
}

/** A statement of a `BEGIN ATOMIC` body: any statement of the dialect, or `RETURN`. */
export type AtomicStatement = ReturnStatement | Statement;

/** A function option, in its written spelling. */
export type FunctionOption =
  | {
      readonly _tag: "AtomicBody";
      /** `BEGIN ATOMIC stmt; … END`, the statements in order; none for an empty body. */
      readonly statements: readonly AtomicStatement[];
    }
  | {
      readonly _tag: "As";
      readonly body: FunctionBody;
      /** The second string of `AS 'obj_file', 'link_symbol'`; the first is `body`. */
      readonly linkSymbol?: FunctionBody;
    }
  | { readonly _tag: "Cost"; readonly value: string }
  | { readonly _tag: "Language"; readonly name: string; readonly quoted: boolean }
  | { readonly _tag: "Return"; readonly expression: Expression }
  | { readonly _tag: "Parallel"; readonly value: "RESTRICTED" | "SAFE" | "UNSAFE" }
  | { readonly _tag: "Rows"; readonly value: string }
  | {
      readonly _tag: "Security";
      readonly external: boolean;
      readonly value: "DEFINER" | "INVOKER";
    }
  | { readonly _tag: "Leakproof"; readonly value: boolean }
  | {
      readonly _tag: "Set";
      /** The dotted name, folded as written. */
      readonly name: string;
      readonly operator: "=" | "TO";
      readonly values: readonly FunctionSettingValue[];
    }
  | { readonly _tag: "SetFromCurrent"; readonly name: string }
  | { readonly _tag: "Support"; readonly name: string; readonly schema?: string }
  | { readonly _tag: "Transform"; readonly types: readonly TypeName[] }
  | { readonly _tag: "Window" }
  | { readonly _tag: "Strictness"; readonly value: FunctionStrictness }
  | { readonly _tag: "Volatility"; readonly value: "IMMUTABLE" | "STABLE" | "VOLATILE" };

/**
 * `CREATE [OR REPLACE] FUNCTION [schema.]name (arguments) [RETURNS …] option …` (ADR 0023
 * Decision 3). The AST keeps the written form, so formatting is a fixed point.
 */
export interface CreateFunction {
  readonly _tag: "CreateFunction";
  readonly arguments: readonly FunctionArgument[];
  /** `"procedure"` for `CREATE [OR REPLACE] PROCEDURE`, which has no `returns`; absent for a function. */
  readonly kind?: "procedure";
  readonly name: string;
  readonly options: readonly FunctionOption[];
  readonly orReplace: boolean;
  readonly returns?: FunctionResult;
  readonly schema?: string;
}

/** The codecs CREATE FUNCTION is built from. */
export interface CreateFunctionRules {
  /** The expression of a `RETURN` body, which may hold subqueries. */
  readonly bodyExpression: Codec<Expression>;
  /** A statement of a `BEGIN ATOMIC` body, without its `;`. */
  readonly bodyStatement: Codec<Statement>;
  readonly defaultExpression: Codec<Expression>;
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

const words = {
  as: keyword("AS"),
  atomic: phrase("BEGIN ATOMIC"),
  calledOnNull: phrase("CALLED ON NULL INPUT"),
  cost: keyword("COST"),
  create: keyword("CREATE"),
  default: keyword("DEFAULT"),
  definer: keyword("DEFINER"),
  end: keyword("END"),
  external: keyword("EXTERNAL"),
  false: keyword("FALSE"),
  for: keyword("FOR"),
  fromCurrent: phrase("FROM CURRENT"),
  function: keyword("FUNCTION"),
  immutable: keyword("IMMUTABLE"),
  in: keyword("IN"),
  inout: keyword("INOUT"),
  inOut: phrase("IN OUT"),
  invoker: keyword("INVOKER"),
  language: keyword("LANGUAGE"),
  leakproof: keyword("LEAKPROOF"),
  not: keyword("NOT"),
  on: keyword("ON"),
  orReplace: phrase("OR REPLACE"),
  out: keyword("OUT"),
  parallel: keyword("PARALLEL"),
  procedure: keyword("PROCEDURE"),
  restricted: keyword("RESTRICTED"),
  return: keyword("RETURN"),
  returns: keyword("RETURNS"),
  returnsNull: phrase("RETURNS NULL ON NULL INPUT"),
  rows: keyword("ROWS"),
  safe: keyword("SAFE"),
  security: keyword("SECURITY"),
  set: keyword("SET"),
  setof: keyword("SETOF"),
  stable: keyword("STABLE"),
  strict: keyword("STRICT"),
  support: keyword("SUPPORT"),
  table: keyword("TABLE"),
  to: keyword("TO"),
  transform: keyword("TRANSFORM"),
  true: keyword("TRUE"),
  unsafe: keyword("UNSAFE"),
  variadic: keyword("VARIADIC"),
  volatile: keyword("VOLATILE"),
  window: keyword("WINDOW"),
};

const equals = operator("=");

const semicolon = punctuation(";");

const specialTypes: ReadonlySet<string> = new Set(["record", "trigger", "void"]);

/** The expected-text of a rejection of a form that is not supported yet. */
const notYet = (what: string): string => `supported syntax (${what} is not supported yet)`;

/** Whether `type` is `record`, `trigger` or `void`, and not a user type of that name. */
export const isSpecialType = (type: FunctionType | undefined): boolean =>
  type !== undefined && !isUserTypeName(type) && specialTypes.has(type.name);

const percent = operator("%");
const typeWord = keyword("TYPE");
const dotToken = punctuation(".");

/**
 * `name.name[.name]%TYPE`, or `undefined` when the text is no such reference. PostgreSQL counts
 * the dotted names: a database-qualified name is refused there unless it is the current one, and
 * the model does not know the database.
 */
const decodeColumnReference = (
  names: PostgresNames,
  cursor: Cursor,
): Effect.Effect<Read<ColumnTypeReference> | undefined, ParseError> =>
  Effect.gen(function* () {
    const first = yield* attempt(names.typeFunctionName, cursor);
    if (first === undefined) {
      return undefined;
    }
    const parts = [first.value];
    let next = first.next;
    while (true) {
      const separator = yield* attempt(dotToken, next);
      if (separator === undefined) {
        break;
      }
      const part = yield* expect(names.columnLabel, separator.next);
      parts.push(part.value);
      next = part.next;
    }
    const sign = yield* attempt(percent, next);
    if (sign === undefined) {
      return undefined;
    }
    // `type_function_name attrs '%' TYPE`: at least one dotted name before the sign.
    if (parts.length < 2) {
      return yield* rejectAt(yield* tokenStart(next), "table.column before %TYPE");
    }
    const typeKeyword = yield* expect(typeWord, sign.next);
    if (parts.length > 3) {
      return yield* rejectAt(
        yield* tokenStart(cursor),
        parts.length === 4
          ? "cross-database references are not implemented"
          : "improper %TYPE reference (too many dotted names)",
      );
    }
    const [schema, table, column] = parts.length === 3 ? parts : [undefined, ...parts];
    return read<ColumnTypeReference>(
      {
        _tag: "ColumnTypeReference",
        column: column!,
        ...(schema === undefined ? {} : { schema }),
        table: table!,
      },
      typeKeyword.next,
    );
  });

/** A function type: any type name, the pseudo-types included (ADR 0061 Decision 7.5). */
export const functionType = (base: Codec<TypeName>): Codec<FunctionType> =>
  make<FunctionType>({
    decode: (cursor) => base.decode(cursor) as Effect.Effect<Read<FunctionType>, ParseError>,
    encode: (value) => base.encode(value as TypeName),
  });

/** `functionType`, or the type of a column (`table.column%TYPE`) as `CREATE FUNCTION` reads it. */
const createFunctionType = (
  base: Codec<TypeName>,
  names: PostgresNames,
): Codec<ColumnTypeReference | FunctionType> => {
  const plain = functionType(base);
  return make<ColumnTypeReference | FunctionType>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const reference = yield* decodeColumnReference(names, cursor);
        return reference ?? (yield* plain.decode(cursor));
      }),
    encode: (value) =>
      value !== null && typeof value === "object" && isColumnTypeReference(value)
        ? Effect.gen(function* () {
            const parts: string[] = [];
            for (const part of [value.schema, value.table, value.column]) {
              if (part !== undefined) {
                parts.push(yield* identifier.encode(part));
              }
            }
            return `${parts.join(".")}%TYPE`;
          })
        : plain.encode(value),
  });
};

/** The committed failure where no type name starts. */
export const missingType = (state: Reader): Effect.Effect<never, ParseError> =>
  Effect.flatMap(tokenStart(state.cursor), (at) => rejectAt(at, "type name"));

/** The second word of the built-in spellings whose first word could also name an argument. */
const continuations: Readonly<Record<string, readonly string[]>> = {
  bit: ["varying"],
  char: ["varying"],
  character: ["varying"],
  interval: ["day", "hour", "minute", "month", "second", "year"],
  nchar: ["varying"],
  time: ["without"],
  timestamp: ["without"],
};

/** Whether `name type` is really one built-in spelling, such as `character varying`. */
const continuesType = (name: string, type: object): boolean =>
  isUserTypeName(type) &&
  type.schema === undefined &&
  Object.hasOwn(continuations, name) &&
  continuations[name]!.includes(type.name);

/**
 * `[name] type` of an argument. `name type` is tried first, then the type alone:
 * `double precision` is not a name and a type.
 */
export const readArgument = <T extends object>(
  state: Reader,
  names: PostgresNames,
  argumentType: Codec<T>,
): Effect.Effect<{ readonly name?: string; readonly type: T }, ParseError> =>
  Effect.gen(function* () {
    const probe: Reader = { cursor: state.cursor, nodes: [] };
    const argumentName = yield* take(probe, names.columnId);
    // `bit varying(8)` reads `varying(8)` as a type after the name `bit`, which fails committed.
    const named =
      argumentName === undefined
        ? undefined
        : Object.hasOwn(continuations, argumentName.value)
          ? yield* Effect.result(take(probe, argumentType))
          : Result.succeed(yield* take(probe, argumentType));
    const namedType = named !== undefined && Result.isSuccess(named) ? named.success : undefined;
    if (
      argumentName !== undefined &&
      namedType !== undefined &&
      !continuesType(argumentName.value, namedType.value)
    ) {
      state.cursor = probe.cursor;
      state.nodes.push(...probe.nodes);
      return { name: argumentName.value, type: namedType.value };
    }
    const found = yield* take(state, argumentType);
    return found === undefined ? yield* missingType(state) : { type: found.value };
  });

const isOutput = (argument: FunctionArgument): boolean =>
  argument.mode === "OUT" || argument.mode === "INOUT" || argument.mode === "IN OUT";

/** The options PostgreSQL refuses in a procedure (42P13, `invalid attribute in procedure definition`). */
const functionOnlyOptions: ReadonlySet<string> = new Set([
  "Cost",
  "Leakproof",
  "Parallel",
  "Rows",
  "Strictness",
  "Support",
  "Volatility",
  "Window",
]);

/** The group of options that exclude one another; a `SET` of a parameter replaces an earlier one. */
const optionGroup = (option: FunctionOption): string | undefined =>
  option._tag === "Set" || option._tag === "SetFromCurrent" ? undefined : option._tag;

export const groupLabel: Readonly<Record<string, string>> = {
  As: "AS",
  AtomicBody: "BEGIN ATOMIC",
  Cost: "COST",
  Language: "LANGUAGE",
  Leakproof: "LEAKPROOF",
  Parallel: "PARALLEL",
  Return: "RETURN",
  Rows: "ROWS",
  Security: "SECURITY",
  Strictness: "STRICT",
  Support: "SUPPORT",
  Transform: "TRANSFORM",
  Volatility: "IMMUTABLE, STABLE or VOLATILE",
  Window: "WINDOW",
};

/** The mode word of an argument, when one is written. */
export const decodeArgumentMode = (
  state: Reader,
): Effect.Effect<FunctionArgumentMode | undefined, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, words.variadic)) !== undefined) {
      return "VARIADIC" as const;
    }
    if ((yield* take(state, words.inOut)) !== undefined) {
      return "IN OUT" as const;
    }
    if ((yield* take(state, words.inout)) !== undefined) {
      return "INOUT" as const;
    }
    if ((yield* take(state, words.in)) !== undefined) {
      return "IN" as const;
    }
    return (yield* take(state, words.out)) === undefined ? undefined : ("OUT" as const);
  });

/** The mode and the name of an argument as written, before its type. */
export const encodeArgumentHead = (
  names: PostgresNames,
  value: { readonly mode?: FunctionArgumentMode; readonly name?: string },
): Effect.Effect<string[], EncodeError> =>
  Effect.gen(function* () {
    const parts: string[] = [];
    if (value.mode !== undefined) {
      if (!["IN", "IN OUT", "INOUT", "OUT", "VARIADIC"].includes(value.mode)) {
        return yield* encodeError(`Unknown argument mode ${String(value.mode)}`);
      }
      parts.push(value.mode);
    }
    if (value.name !== undefined) {
      parts.push(yield* names.columnId.encode(value.name));
    }
    return parts;
  });

/** The words `true`, `false` and `on`, which PostgreSQL reads as values although they are reserved. */
const valueWords = ["true", "false", "on"] as const;

/** `-3`, `5`, `1.50`: an integer that fits 32 bits is printed again, as PostgreSQL stores it. */
const settingNumber = (sign: string, text: string): string =>
  `${sign}${/^\d+$/.test(text) && BigInt(text) <= 2147483647n ? String(BigInt(text)) : text}`;

const settingNumberPattern = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Whether `text` is a signed number that `settingNumber` prints as it is. */
export const isCanonicalSettingNumber = (text: string): boolean =>
  settingNumberPattern.test(text) &&
  settingNumber("", text.replace(/^-/, "")) === text.replace(/^-/, "");

/**
 * `SET name {TO | =} DEFAULT`, read by `ALTER FUNCTION` only: it removes the setting. `CREATE`
 * refuses it as not supported yet.
 */
export interface SetDefaultOption {
  readonly _tag: "SetDefault";
  readonly name: string;
  readonly operator: "=" | "TO";
}

/** The options `CREATE` and `ALTER` of a routine read and write alike. */
export type CommonFunctionOption = Extract<
  FunctionOption,
  {
    readonly _tag:
      | "Cost"
      | "Leakproof"
      | "Parallel"
      | "Rows"
      | "Security"
      | "Set"
      | "SetFromCurrent"
      | "Strictness"
      | "Support"
      | "Volatility";
  }
>;

/**
 * The readers and writers of the options that `CREATE FUNCTION`, `CREATE PROCEDURE` and `ALTER
 * FUNCTION | PROCEDURE | ROUTINE` share (PostgreSQL's `common_func_opt_item`): volatility,
 * null-input, `[EXTERNAL] SECURITY`, `PARALLEL`, `COST`, `ROWS`, `[NOT] LEAKPROOF`, `SUPPORT` and
 * `SET`.
 */
export const commonOptionCodecs = (names: PostgresNames) => {
  /** `name[.name]…` of a setting, folded unless quoted. */
  const decodeSettingName = (state: Reader): Effect.Effect<string, ParseError> =>
    Effect.gen(function* () {
      const parts = [yield* need(state, names.columnId)];
      while ((yield* take(state, dotToken)) !== undefined) {
        parts.push(yield* need(state, names.columnId));
      }
      return parts.join(".");
    });

  /** One value of a `SET`: a string constant, a signed number, or a name. */
  const decodeSettingValue = (state: Reader): Effect.Effect<FunctionSettingValue, ParseError> =>
    Effect.gen(function* () {
      const string = yield* take(state, stringValue);
      if (string !== undefined) {
        return { kind: "string" as const, value: string.value };
      }
      const sign =
        (yield* take(state, operator("-"))) !== undefined
          ? "-"
          : (yield* take(state, operator("+"))) !== undefined
            ? ""
            : undefined;
      if (sign !== undefined) {
        return {
          kind: "number" as const,
          value: settingNumber(sign, yield* need(state, numberValue)),
        };
      }
      const number = yield* take(state, numberValue);
      if (number !== undefined) {
        return { kind: "number" as const, value: settingNumber("", number.value) };
      }
      for (const word of valueWords) {
        if ((yield* take(state, words[word])) !== undefined) {
          return { kind: "identifier" as const, value: word };
        }
      }
      const bare =
        (yield* take(state, names.columnId)) ?? (yield* take(state, names.typeFunctionName));
      return {
        kind: "identifier" as const,
        value: bare === undefined ? yield* need(state, names.columnId) : bare.value,
      };
    });

  /** `SET name {TO | =} value [, …]` and `SET name FROM CURRENT`, after `SET`. */
  const decodeSet = (
    state: Reader,
    allowDefault: boolean,
  ): Effect.Effect<FunctionOption | SetDefaultOption, ParseError> =>
    Effect.gen(function* () {
      const name = yield* decodeSettingName(state);
      if ((yield* take(state, words.fromCurrent)) !== undefined) {
        return { _tag: "SetFromCurrent" as const, name };
      }
      const written =
        (yield* take(state, words.to)) !== undefined
          ? ("TO" as const)
          : (yield* take(state, equals)) !== undefined
            ? ("=" as const)
            : undefined;
      if (written === undefined) {
        return yield* rejectAt(state.cursor, "TO or =");
      }
      if (yield* peek(state, words.default)) {
        if (allowDefault) {
          yield* need(state, words.default);
          return { _tag: "SetDefault" as const, name, operator: written };
        }
        return yield* rejectAt(state.cursor, notYet(`SET ${name} = DEFAULT`));
      }
      const values: FunctionSettingValue[] = [];
      do {
        values.push(yield* decodeSettingValue(state));
      } while ((yield* take(state, comma)) !== undefined);
      return { _tag: "Set" as const, name, operator: written, values };
    });

  /** One common option, or `undefined` when the next word starts none. */
  const decode = (
    state: Reader,
    allowDefault: boolean,
  ): Effect.Effect<CommonFunctionOption | SetDefaultOption | undefined, ParseError> =>
    Effect.gen(function* () {
      for (const value of ["IMMUTABLE", "STABLE", "VOLATILE"] as const) {
        if ((yield* take(state, words[value.toLowerCase() as "immutable"])) !== undefined) {
          return { _tag: "Volatility" as const, value };
        }
      }
      if ((yield* take(state, words.strict)) !== undefined) {
        return { _tag: "Strictness" as const, value: "STRICT" as const };
      }
      if ((yield* take(state, words.returnsNull)) !== undefined) {
        return { _tag: "Strictness" as const, value: "RETURNS NULL ON NULL INPUT" as const };
      }
      if ((yield* take(state, words.calledOnNull)) !== undefined) {
        return { _tag: "Strictness" as const, value: "CALLED ON NULL INPUT" as const };
      }
      const external = (yield* take(state, words.external)) !== undefined;
      if (external || (yield* peek(state, words.security))) {
        yield* need(state, words.security);
        const definer = (yield* take(state, words.definer)) !== undefined;
        if (!definer) {
          yield* need(state, words.invoker);
        }
        return {
          _tag: "Security" as const,
          external,
          value: definer ? ("DEFINER" as const) : ("INVOKER" as const),
        };
      }
      if ((yield* take(state, words.parallel)) !== undefined) {
        if ((yield* take(state, words.safe)) !== undefined) {
          return { _tag: "Parallel" as const, value: "SAFE" as const };
        }
        if ((yield* take(state, words.restricted)) !== undefined) {
          return { _tag: "Parallel" as const, value: "RESTRICTED" as const };
        }
        yield* need(state, words.unsafe);
        return { _tag: "Parallel" as const, value: "UNSAFE" as const };
      }
      if ((yield* take(state, words.cost)) !== undefined) {
        return { _tag: "Cost" as const, value: yield* need(state, numberValue) };
      }
      if ((yield* take(state, words.rows)) !== undefined) {
        return { _tag: "Rows" as const, value: yield* need(state, numberValue) };
      }
      if ((yield* take(state, words.set)) !== undefined) {
        return (yield* decodeSet(state, allowDefault)) as CommonFunctionOption | SetDefaultOption;
      }
      if ((yield* take(state, words.leakproof)) !== undefined) {
        return { _tag: "Leakproof" as const, value: true };
      }
      if ((yield* take(state, words.not)) !== undefined) {
        yield* need(state, words.leakproof);
        return { _tag: "Leakproof" as const, value: false };
      }
      if ((yield* take(state, words.support)) !== undefined) {
        const { name, schema } = yield* decodeQualifiedName(names, state);
        return { _tag: "Support" as const, name, ...(schema === undefined ? {} : { schema }) };
      }
      return undefined;
    });

  const encodeSettingName = (name: string): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const parts: string[] = [];
      for (const part of name.split(".")) {
        parts.push(yield* names.columnId.encode(part));
      }
      return parts.join(".");
    });

  /** The text of a common option, or `undefined` for another. */
  const encode = (
    option: FunctionOption | SetDefaultOption,
  ): Effect.Effect<string | undefined, EncodeError> =>
    Effect.gen(function* () {
      switch (option._tag) {
        case "Cost":
        case "Rows":
          return /^\d+(?:\.\d*)?$|^\.\d+$/.test(option.value)
            ? `${option._tag.toUpperCase()} ${option.value}`
            : yield* encodeError(`Invalid ${option._tag.toUpperCase()} value`);
        case "Parallel":
          return ["RESTRICTED", "SAFE", "UNSAFE"].includes(option.value)
            ? `PARALLEL ${option.value}`
            : yield* encodeError("Unknown PARALLEL value");
        case "Security":
          return ["DEFINER", "INVOKER"].includes(option.value)
            ? `${option.external === true ? "EXTERNAL " : ""}SECURITY ${option.value}`
            : yield* encodeError("Unknown SECURITY value");
        case "Set": {
          if (!Array.isArray(option.values) || option.values.length === 0) {
            return yield* encodeError("SET needs at least one value");
          }
          if (option.operator !== "TO" && option.operator !== "=") {
            return yield* encodeError("SET is written with TO or =");
          }
          const values: string[] = [];
          for (const value of option.values) {
            if (value.kind === "string") {
              values.push(yield* stringValue.encode(value.value));
            } else if (value.kind === "number") {
              values.push(
                settingNumberPattern.test(value.value)
                  ? value.value
                  : yield* encodeError(`Invalid SET value ${value.value}`),
              );
            } else {
              values.push(
                (valueWords as readonly string[]).includes(value.value)
                  ? value.value
                  : yield* names.columnId.encode(value.value),
              );
            }
          }
          return `SET ${yield* encodeSettingName(option.name)} ${option.operator} ${values.join(", ")}`;
        }
        case "SetDefault":
          return option.operator === "TO" || option.operator === "="
            ? `SET ${yield* encodeSettingName(option.name)} ${option.operator} DEFAULT`
            : yield* encodeError("SET is written with TO or =");
        case "SetFromCurrent":
          return `SET ${yield* encodeSettingName(option.name)} FROM CURRENT`;
        case "Leakproof":
          return option.value === true ? "LEAKPROOF" : "NOT LEAKPROOF";
        case "Support":
          return `SUPPORT ${yield* encodeQualifiedName(
            names,
            option.schema === undefined
              ? { name: option.name }
              : { name: option.name, schema: option.schema },
          )}`;
        case "Strictness":
          return ["CALLED ON NULL INPUT", "RETURNS NULL ON NULL INPUT", "STRICT"].includes(
            option.value,
          )
            ? option.value
            : yield* encodeError("Unknown null-input option");
        case "Volatility":
          return ["IMMUTABLE", "STABLE", "VOLATILE"].includes(option.value)
            ? option.value
            : yield* encodeError("Unknown volatility");
        default:
          return undefined;
      }
    });

  return { decode, decodeSettingName, encode, encodeSettingName };
};

/**
 * Builds `CREATE [OR REPLACE] FUNCTION` and `CREATE [OR REPLACE] PROCEDURE`, which share the
 * argument, option and body readers (ADR 0061 Decision 7.7); the forms outside ADR 0023 Decision 3 are rejected by name. */
export const createFunctionRule = ({
  bodyExpression,
  bodyStatement,
  defaultExpression,
  names,
  typeName,
}: CreateFunctionRules): Codec<CreateFunction> => {
  const common = commonOptionCodecs(names);
  const argumentType = createFunctionType(typeName, names);
  const resultType = createFunctionType(typeName, names);
  const setofType = createFunctionType(typeName, names);

  /** `type` of a result or a column. */
  const required = (
    state: Reader,
    codec: Codec<ColumnTypeReference | FunctionType>,
  ): Effect.Effect<ColumnTypeReference | FunctionType, ParseError> =>
    Effect.gen(function* () {
      const found = yield* take(state, codec);
      return found === undefined ? yield* missingType(state) : found.value;
    });

  const decodeArgument = (state: Reader): Effect.Effect<FunctionArgument, ParseError> =>
    Effect.gen(function* () {
      const mode = yield* decodeArgumentMode(state);
      const { name, type } = yield* readArgument(state, names, argumentType);
      let defaultValue: FunctionArgument["default"];
      const written =
        (yield* take(state, words.default)) !== undefined
          ? ("DEFAULT" as const)
          : (yield* take(state, equals)) !== undefined
            ? ("=" as const)
            : undefined;
      if (written !== undefined) {
        defaultValue = { expression: yield* need(state, defaultExpression), operator: written };
      }
      return {
        ...(defaultValue === undefined ? {} : { default: defaultValue }),
        ...(mode === undefined ? {} : { mode }),
        ...(name === undefined ? {} : { name }),
        type,
      };
    });

  const decodeResult = (state: Reader): Effect.Effect<FunctionResult | undefined, ParseError> =>
    Effect.gen(function* () {
      // `RETURNS NULL ON NULL INPUT` is an option, not a result.
      if (
        (yield* peek(state, words.returnsNull)) ||
        (yield* take(state, words.returns)) === undefined
      ) {
        return undefined;
      }
      if ((yield* take(state, words.table)) !== undefined) {
        yield* need(state, openParen);
        const columns: { name: string; type: ParameterType }[] = [];
        do {
          const name = yield* need(state, names.columnId);
          const type = yield* required(state, argumentType);
          columns.push({ name, type: type as ParameterType });
        } while ((yield* take(state, comma)) !== undefined);
        yield* need(state, closeParen);
        return { columns, kind: "table" as const };
      }
      if ((yield* take(state, words.setof)) !== undefined) {
        return { kind: "setof" as const, type: yield* required(state, setofType) };
      }
      return { kind: "type" as const, type: yield* required(state, resultType) };
    });

  /** `stmt; … END` after `BEGIN ATOMIC`: PostgreSQL's `routine_body_stmt_list`. */
  const decodeAtomicBody = (state: Reader): Effect.Effect<FunctionOption, ParseError> =>
    Effect.gen(function* () {
      const statements: AtomicStatement[] = [];
      while ((yield* take(state, words.end)) === undefined) {
        // An empty statement is a bare `;`.
        if ((yield* take(state, semicolon)) !== undefined) {
          continue;
        }
        statements.push(
          (yield* take(state, words.return)) === undefined
            ? yield* need(state, bodyStatement)
            : { _tag: "ReturnStatement" as const, expression: yield* need(state, bodyExpression) },
        );
        yield* need(state, semicolon);
      }
      return { _tag: "AtomicBody" as const, statements };
    });

  const decodeOption = (state: Reader): Effect.Effect<FunctionOption | undefined, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.atomic)) !== undefined) {
        return yield* decodeAtomicBody(state);
      }
      if ((yield* take(state, words.return)) !== undefined) {
        return { _tag: "Return" as const, expression: yield* need(state, bodyExpression) };
      }
      if ((yield* take(state, words.language)) !== undefined) {
        const string = yield* take(state, stringValue);
        const value = string === undefined ? yield* need(state, names.columnLabel) : string.value;
        return { _tag: "Language" as const, name: value, quoted: string !== undefined };
      }
      const shared = yield* common.decode(state, false);
      if (shared !== undefined) {
        // `SET x TO DEFAULT` is refused by the reader, which was told not to allow it.
        return shared as CommonFunctionOption;
      }
      if ((yield* take(state, words.window)) !== undefined) {
        return { _tag: "Window" as const };
      }
      if ((yield* take(state, words.transform)) !== undefined) {
        const types: TypeName[] = [];
        do {
          yield* need(state, words.for);
          yield* need(state, typeWord);
          types.push(yield* need(state, typeName));
        } while ((yield* take(state, comma)) !== undefined);
        return { _tag: "Transform" as const, types };
      }
      if ((yield* take(state, words.as)) !== undefined) {
        const body = yield* need(state, functionBodyValue);
        if ((yield* take(state, comma)) !== undefined) {
          return {
            _tag: "As" as const,
            body,
            linkSymbol: yield* need(state, functionBodyValue),
          };
        }
        return { _tag: "As" as const, body };
      }
      return undefined;
    });

  const encodeType = (
    type: ColumnTypeReference | FunctionType,
    codec: Codec<ColumnTypeReference | FunctionType>,
  ) => codec.encode(type);

  const encodeArgument = (value: FunctionArgument): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const parts = yield* encodeArgumentHead(names, value);
      parts.push(yield* encodeType(value.type, argumentType));
      if (value.default !== undefined) {
        if (value.default.operator !== "DEFAULT" && value.default.operator !== "=") {
          return yield* encodeError("An argument default is written DEFAULT or =");
        }
        parts.push(
          value.default.operator,
          yield* defaultExpression.encode(value.default.expression),
        );
      }
      return parts.join(" ");
    });

  const encodeResult = (value: FunctionResult): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (value.kind) {
        case "type":
          return `RETURNS ${yield* encodeType(value.type, resultType)}`;
        case "setof":
          return `RETURNS SETOF ${yield* encodeType(value.type, setofType)}`;
        case "table": {
          if (!Array.isArray(value.columns) || value.columns.length === 0) {
            return yield* encodeError("RETURNS TABLE needs at least one column");
          }
          const columns: string[] = [];
          for (const column of value.columns) {
            columns.push(
              `${yield* names.columnId.encode(column.name)} ${yield* encodeType(column.type, argumentType)}`,
            );
          }
          return `RETURNS TABLE (${columns.join(", ")})`;
        }
        default:
          return yield* encodeError("Unknown function result");
      }
    });

  const encodeOption = (option: FunctionOption): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (option._tag) {
        case "As":
          return option.linkSymbol === undefined
            ? `AS ${yield* functionBodyValue.encode(option.body)}`
            : `AS ${yield* functionBodyValue.encode(option.body)}, ${yield* functionBodyValue.encode(option.linkSymbol)}`;
        case "Return":
          return `RETURN ${yield* bodyExpression.encode(option.expression)}`;
        case "AtomicBody": {
          if (!Array.isArray(option.statements)) {
            return yield* encodeError("BEGIN ATOMIC needs a statement list");
          }
          const parts = ["BEGIN ATOMIC"];
          for (const item of option.statements) {
            parts.push(
              `${
                item._tag === "ReturnStatement"
                  ? `RETURN ${yield* bodyExpression.encode(item.expression)}`
                  : yield* bodyStatement.encode(item)
              };`,
            );
          }
          parts.push("END");
          return parts.join(" ");
        }
        case "Language":
          return `LANGUAGE ${
            option.quoted === true
              ? yield* stringValue.encode(option.name)
              : yield* names.columnLabel.encode(option.name)
          }`;
        case "Transform": {
          if (!Array.isArray(option.types) || option.types.length === 0) {
            return yield* encodeError("TRANSFORM needs at least one type");
          }
          const types: string[] = [];
          for (const type of option.types) {
            types.push(`FOR TYPE ${yield* typeName.encode(type)}`);
          }
          return `TRANSFORM ${types.join(", ")}`;
        }
        case "Window":
          return "WINDOW";
        default: {
          const shared = yield* common.encode(option);
          return shared ?? (yield* encodeError("Unknown function option"));
        }
      }
    });

  return located(
    "CreateFunction",
    make<CreateFunction>({
      decode: (cursor: Cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE FUNCTION"));
          }
          const orReplace = (yield* take(state, words.orReplace)) !== undefined;
          const procedure = (yield* take(state, words.procedure)) !== undefined;
          if (!procedure && (yield* take(state, words.function)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE FUNCTION"));
          }
          const { name, schema } = yield* decodeQualifiedName(names, state);
          yield* need(state, openParen);
          const parameters: FunctionArgument[] = [];
          if ((yield* take(state, closeParen)) === undefined) {
            do {
              parameters.push(yield* decodeArgument(state));
            } while ((yield* take(state, comma)) !== undefined);
            yield* need(state, closeParen);
          }
          const hasOutput = parameters.some(isOutput);
          const returns = procedure ? undefined : yield* decodeResult(state);
          const options: FunctionOption[] = [];
          const groups = new Set<string>();
          while (true) {
            const at = yield* tokenStart(state.cursor);
            const option = yield* decodeOption(state);
            if (option === undefined) {
              break;
            }
            if (procedure && functionOnlyOptions.has(option._tag)) {
              return yield* Effect.fail(
                parseError(
                  at,
                  "InvalidFunctionDefinition: invalid attribute in procedure definition",
                  true,
                ),
              );
            }
            const group = optionGroup(option);
            if (group === undefined) {
              options.push(option);
              continue;
            }
            if (groups.has(group)) {
              return yield* Effect.fail(
                parseError(
                  at,
                  `ConflictingFunctionOptions: conflicting or redundant options (${groupLabel[group] ?? group})`,
                  true,
                ),
              );
            }
            groups.add(group);
            options.push(option);
            // The body ends the statement: PostgreSQL's `opt_routine_body` is the last clause.
            if (option._tag === "AtomicBody") {
              break;
            }
          }
          const language = options.find((option) => option._tag === "Language");
          if (!procedure && returns === undefined && !hasOutput) {
            return yield* rejectAt(
              cursor,
              "RETURNS (a function without OUT arguments needs a result type)",
            );
          }
          if (returns?.kind === "table" && hasOutput) {
            return yield* rejectAt(
              cursor,
              "OUT and INOUT arguments are not allowed with RETURNS TABLE",
            );
          }
          const standard = groups.has("Return") || groups.has("AtomicBody");
          if (
            (groups.has("As") && standard) ||
            (groups.has("Return") && groups.has("AtomicBody"))
          ) {
            return yield* rejectAt(
              cursor,
              "InvalidFunctionDefinition: duplicate function body specified",
            );
          }
          // A SQL-standard body is LANGUAGE sql, which it may leave out.
          if (language === undefined && !standard) {
            return yield* rejectAt(cursor, "LANGUAGE (a function needs a LANGUAGE option)");
          }
          if (language !== undefined && standard && language.name !== "sql") {
            return yield* rejectAt(
              cursor,
              "InvalidFunctionDefinition: inline SQL function body only valid for language SQL",
            );
          }
          if (!groups.has("As") && !standard) {
            return yield* rejectAt(cursor, "AS (a function needs a body)");
          }
          const written =
            returns?.kind === "type" &&
            !isUserTypeName(returns.type) &&
            !isColumnTypeReference(returns.type)
              ? returns.type.name
              : undefined;
          // Other languages (C, internal) run it, as PostgreSQL accepts a record result without them.
          if (
            written === "record" &&
            !hasOutput &&
            ["sql", "plpgsql"].includes(language?.name ?? "sql")
          ) {
            return yield* rejectAt(
              cursor,
              "InvalidFunctionResult: a record result needs OUT arguments",
            );
          }
          if (written === "trigger" && (language?.name ?? "sql") === "sql") {
            return yield* rejectAt(
              cursor,
              "InvalidFunctionResult: a function returning trigger must be LANGUAGE plpgsql",
            );
          }
          // PostgreSQL 18 interpret_AS_clause: two strings are the C form only.
          const linked = options.find(
            (option) => option._tag === "As" && option.linkSymbol !== undefined,
          );
          if (linked !== undefined && language?.name !== "c") {
            return yield* rejectAt(
              cursor,
              `InvalidFunctionDefinition: only one AS item needed for language "${language?.name ?? "sql"}"`,
            );
          }
          if (groups.has("Rows") && returns?.kind !== "setof" && returns?.kind !== "table") {
            return yield* rejectAt(cursor, "ROWS only on a set-returning function");
          }
          return finish(state, {
            _tag: "CreateFunction" as const,
            arguments: parameters,
            name,
            options,
            orReplace,
            ...(procedure ? { kind: "procedure" as const } : {}),
            ...(returns === undefined ? {} : { returns }),
            ...(schema === undefined ? {} : { schema }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.options) || !Array.isArray(value.arguments)) {
            return yield* encodeError("CREATE FUNCTION needs argument and option lists");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          const args: string[] = [];
          for (const argument of value.arguments) {
            args.push(yield* encodeArgument(argument));
          }
          if (value.kind !== undefined && value.kind !== "procedure") {
            return yield* encodeError("Unknown routine kind");
          }
          if (value.kind === "procedure" && value.returns !== undefined) {
            return yield* encodeError("A procedure has no RETURNS");
          }
          const parts = [
            `CREATE ${value.orReplace === true ? "OR REPLACE " : ""}${value.kind === "procedure" ? "PROCEDURE" : "FUNCTION"} ${target}(${args.join(", ")})`,
          ];
          if (value.returns !== undefined) {
            parts.push(yield* encodeResult(value.returns));
          }
          for (const option of value.options) {
            parts.push(yield* encodeOption(option));
          }
          return parts.join(" ");
        }),
    }),
  );
};

/** The `CREATE` forms next to FUNCTION that are rejected by name. */
export const rejectedCreateForms: Readonly<Record<string, string>> = Object.freeze({
  aggregate: "CREATE AGGREGATE",
  event: "CREATE EVENT TRIGGER",
});
