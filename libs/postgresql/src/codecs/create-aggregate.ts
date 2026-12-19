import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError } from "@uncutsql/codec";

import {
  decodeArgumentMode,
  encodeArgumentHead,
  functionType,
  missingType,
  readArgument,
} from "./create-function.ts";
import type { FunctionArgumentMode } from "./create-function.ts";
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
import { keyword, numberValue, operator, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { sortOperatorRule } from "./query/order-limit.ts";
import type { TypeName } from "./type-name.ts";

/** `[argmode] [argname] argtype` of an aggregate signature. */
export interface AggregateArgument {
  readonly mode?: FunctionArgumentMode;
  readonly name?: string;
  readonly type: TypeName;
}

/**
 * The signature of the new syntax: `*` (no argument), the arguments, or `[direct,] ORDER BY
 * aggregated` of an ordered-set aggregate (`ordered` is absent for a plain aggregate).
 */
export interface AggregateSignature {
  readonly direct: readonly AggregateArgument[];
  readonly ordered?: readonly AggregateArgument[];
  readonly star?: true;
}

/** The support-function options: a function name, `[schema.]name`. */
export type AggregateFunctionOptionName =
  | "COMBINEFUNC"
  | "DESERIALFUNC"
  | "FINALFUNC"
  | "MFINALFUNC"
  | "MINVFUNC"
  | "MSFUNC"
  | "SERIALFUNC"
  | "SFUNC";

/** An option of `CREATE AGGREGATE`, in its written order. */
export type AggregateOption =
  | {
      readonly _tag: "Function";
      readonly name: string;
      readonly option: AggregateFunctionOptionName;
      readonly schema?: string;
    }
  | { readonly _tag: "Flag"; readonly option: AggregateFlagName; readonly value: boolean }
  | {
      readonly _tag: "InitialValue";
      /** `string` for `'text'`, `number` for a signed number written bare. */
      readonly kind: "number" | "string";
      readonly option: "INITCOND" | "MINITCOND";
      readonly value: string;
    }
  | {
      /** The upper-cased word; PostgreSQL refuses all but three when it creates the aggregate. */
      readonly _tag: "Modify";
      readonly option: "FINALFUNC_MODIFY" | "MFINALFUNC_MODIFY";
      readonly value: string;
    }
  | { readonly _tag: "Parallel"; readonly value: string }
  | {
      readonly _tag: "SortOperator";
      readonly operator: string;
      readonly schema?: string;
    }
  | { readonly _tag: "Size"; readonly option: "MSSPACE" | "SSPACE"; readonly value: string }
  | { readonly _tag: "Type"; readonly option: AggregateTypeName; readonly type: TypeName };

export type AggregateFlagName = "FINALFUNC_EXTRA" | "HYPOTHETICAL" | "MFINALFUNC_EXTRA";
export type AggregateTypeName = "BASETYPE" | "MSTYPE" | "STYPE";

/**
 * `CREATE [OR REPLACE] AGGREGATE name ( signature ) ( option = value, … )`, or the old syntax
 * `CREATE AGGREGATE name ( BASETYPE = type, option = value, … )`, which has no `signature`.
 */
export interface CreateAggregate {
  readonly _tag: "CreateAggregate";
  readonly name: string;
  readonly options: readonly AggregateOption[];
  readonly orReplace: boolean;
  readonly schema?: string;
  readonly signature?: AggregateSignature;
}

export interface CreateAggregateRules {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

const functionOptions: ReadonlySet<string> = new Set([
  "combinefunc",
  "deserialfunc",
  "finalfunc",
  "mfinalfunc",
  "minvfunc",
  "msfunc",
  "serialfunc",
  "sfunc",
]);
const flagOptions: ReadonlySet<string> = new Set([
  "finalfunc_extra",
  "hypothetical",
  "mfinalfunc_extra",
]);

const words = {
  aggregate: keyword("AGGREGATE"),
  any: keyword("ANY"),
  create: keyword("CREATE"),
  false: keyword("FALSE"),
  orderBy: phrase("ORDER BY"),
  orReplace: phrase("OR REPLACE"),
  true: keyword("TRUE"),
};
const equals = operator("=");
const minus = operator("-");
const plus = operator("+");
const star = operator("*");

/** The words a `*_MODIFY` and `PARALLEL` value is read from: any name, kept upper-cased. */
const decodeWord = (state: Reader, names: PostgresNames): Effect.Effect<string, ParseError> =>
  Effect.map(need(state, names.columnLabel), (word) => word.toUpperCase());

/** `[-|+] number`, an integer as PostgreSQL's `NumericOnly` reads it. */
export const decodeSigned = (state: Reader): Effect.Effect<string, ParseError> =>
  Effect.gen(function* () {
    const negative = (yield* take(state, minus)) !== undefined;
    if (!negative) {
      yield* take(state, plus);
    }
    const digits = yield* need(state, numberValue);
    return `${negative ? "-" : ""}${digits}`;
  });

/**
 * The signature between the parentheses of `CREATE AGGREGATE`, `ALTER AGGREGATE` and `DROP
 * AGGREGATE`: `*`, the arguments, or `[direct] ORDER BY aggregated`. The parentheses are the
 * caller's.
 */
export const aggregateSignatureCodec = (names: PostgresNames, typeName: Codec<TypeName>) => {
  const argumentType = functionType(typeName);
  const decodeArgument = (state: Reader): Effect.Effect<AggregateArgument, ParseError> =>
    Effect.gen(function* () {
      const mode = yield* decodeArgumentMode(state);
      const { name, type } = yield* readArgument(state, names, argumentType);
      return {
        ...(mode === undefined ? {} : { mode }),
        ...(name === undefined ? {} : { name }),
        type: type as TypeName,
      };
    });

  const decodeArguments = (
    state: Reader,
  ): Effect.Effect<readonly AggregateArgument[], ParseError> =>
    Effect.gen(function* () {
      const list: AggregateArgument[] = [];
      do {
        list.push(yield* decodeArgument(state));
      } while ((yield* take(state, comma)) !== undefined);
      return list;
    });

  const encodeArgument = (argument: AggregateArgument): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const parts = yield* encodeArgumentHead(names, argument);
      parts.push(yield* argumentType.encode(argument.type));
      return parts.join(" ");
    });

  const encodeArguments = (list: readonly AggregateArgument[]) =>
    Effect.map(Effect.forEach(list, encodeArgument), (items) => items.join(", "));

  return {
    argumentType,
    decode: (state: Reader): Effect.Effect<AggregateSignature, ParseError> =>
      Effect.gen(function* () {
        if ((yield* take(state, star)) !== undefined) {
          return { direct: [], star: true as const };
        }
        if ((yield* take(state, words.orderBy)) !== undefined) {
          return { direct: [], ordered: yield* decodeArguments(state) };
        }
        const direct = yield* decodeArguments(state);
        return (yield* take(state, words.orderBy)) === undefined
          ? { direct }
          : { direct, ordered: yield* decodeArguments(state) };
      }),
    encode: (signature: AggregateSignature): Effect.Effect<string, EncodeError> =>
      Effect.gen(function* () {
        if (signature.star === true) {
          return "*";
        }
        const direct = yield* encodeArguments(signature.direct);
        return signature.ordered === undefined
          ? direct
          : `${direct}${signature.direct.length === 0 ? "" : " "}ORDER BY ${yield* encodeArguments(signature.ordered)}`;
      }),
  };
};

export const createAggregateRule = ({
  names,
  typeName,
}: CreateAggregateRules): Codec<CreateAggregate> => {
  const sortOperator = sortOperatorRule(names);
  const signatureCodec = aggregateSignatureCodec(names, typeName);
  const { argumentType } = signatureCodec;

  const decodeOption = (state: Reader): Effect.Effect<AggregateOption, ParseError> =>
    Effect.gen(function* () {
      const at = yield* tokenStart(state.cursor);
      const written = yield* need(state, names.columnLabel);
      if (flagOptions.has(written)) {
        let value = true;
        if ((yield* take(state, equals)) !== undefined) {
          value = (yield* take(state, words.true)) !== undefined;
          if (!value && (yield* take(state, words.false)) === undefined) {
            return yield* rejectAt(yield* tokenStart(state.cursor), "TRUE or FALSE");
          }
        }
        return { _tag: "Flag", option: written.toUpperCase() as AggregateFlagName, value };
      }
      const known =
        functionOptions.has(written) ||
        [
          "basetype",
          "finalfunc_modify",
          "initcond",
          "mfinalfunc_modify",
          "minitcond",
          "msspace",
          "mstype",
          "parallel",
          "sortop",
          "sspace",
          "stype",
        ].includes(written);
      if (!known) {
        return yield* Effect.fail(
          parseError(at, `supported syntax (aggregate option ${written} is not supported)`, true),
        );
      }
      yield* need(state, equals);
      if (functionOptions.has(written)) {
        const { name, schema } = yield* decodeQualifiedName(names, state);
        return {
          _tag: "Function",
          name,
          option: written.toUpperCase() as AggregateFunctionOptionName,
          ...(schema === undefined ? {} : { schema }),
        };
      }
      switch (written) {
        case "basetype":
        case "mstype":
        case "stype": {
          // `ANY` is a reserved word, which PostgreSQL's `def_arg` reads as a name.
          if (written === "basetype" && (yield* take(state, words.any)) !== undefined) {
            return { _tag: "Type", option: "BASETYPE", type: { name: "any" } as TypeName };
          }
          const found = yield* take(state, argumentType);
          if (found === undefined) {
            return yield* missingType(state);
          }
          return {
            _tag: "Type",
            option: written.toUpperCase() as AggregateTypeName,
            type: found.value as TypeName,
          };
        }
        case "sspace":
        case "msspace":
          return {
            _tag: "Size",
            option: written.toUpperCase() as "MSSPACE" | "SSPACE",
            value: yield* decodeSigned(state),
          };
        case "initcond":
        case "minitcond": {
          const option = written.toUpperCase() as "INITCOND" | "MINITCOND";
          const text = yield* take(state, stringValue);
          if (text !== undefined) {
            return { _tag: "InitialValue", kind: "string", option, value: text.value };
          }
          return {
            _tag: "InitialValue",
            kind: "number",
            option,
            value: yield* decodeSigned(state),
          };
        }
        case "finalfunc_modify":
        case "mfinalfunc_modify":
          return {
            _tag: "Modify",
            option: written.toUpperCase() as "FINALFUNC_MODIFY" | "MFINALFUNC_MODIFY",
            value: yield* decodeWord(state, names),
          };
        case "parallel":
          return { _tag: "Parallel", value: yield* decodeWord(state, names) };
        default: {
          const found = yield* sortOperator.decode(state);
          return {
            _tag: "SortOperator",
            operator: found.operator,
            ...(found.schema === undefined ? {} : { schema: found.schema }),
          };
        }
      }
    });

  const decodeOptions = (state: Reader): Effect.Effect<AggregateOption[], ParseError> =>
    Effect.gen(function* () {
      const options: AggregateOption[] = [];
      do {
        options.push(yield* decodeOption(state));
      } while ((yield* take(state, comma)) !== undefined);
      return options;
    });

  const encodeFlag = (value: boolean, option: string) => (value ? option : `${option} = FALSE`);

  const encodeOption = (option: AggregateOption): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (option._tag) {
        case "Function":
          return `${option.option} = ${yield* encodeQualifiedName(
            names,
            option.schema === undefined
              ? { name: option.name }
              : { name: option.name, schema: option.schema },
          )}`;
        case "Flag":
          return encodeFlag(option.value, option.option);
        case "InitialValue":
          return `${option.option} = ${
            option.kind === "string" ? yield* stringValue.encode(option.value) : option.value
          }`;
        case "Modify":
          return `${option.option} = ${option.value}`;
        case "Parallel":
          return `PARALLEL = ${option.value}`;
        case "SortOperator":
          return `SORTOP = ${yield* sortOperator.encode({
            operator: option.operator,
            ...(option.schema === undefined ? {} : { schema: option.schema }),
          })}`;
        case "Size":
          return `${option.option} = ${option.value}`;
        case "Type":
          return `${option.option} = ${yield* argumentType.encode(option.type)}`;
        default:
          return yield* encodeError("Unknown aggregate option");
      }
    });

  return located(
    "CreateAggregate",
    make<CreateAggregate>({
      decode: (cursor: Cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE AGGREGATE"));
          }
          const orReplace = (yield* take(state, words.orReplace)) !== undefined;
          if ((yield* take(state, words.aggregate)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE AGGREGATE"));
          }
          const { name, schema } = yield* decodeQualifiedName(names, state);
          yield* need(state, openParen);
          // The old syntax reads `option = value` right after the parenthesis.
          const probe = reader(state.cursor);
          const first = yield* take(probe, names.columnLabel);
          const old = first !== undefined && (yield* peek(probe, equals));
          if (old) {
            const options = yield* decodeOptions(state);
            yield* need(state, closeParen);
            if (!options.some((option) => option._tag === "Type" && option.option === "BASETYPE")) {
              return yield* rejectAt(
                yield* tokenStart(state.cursor),
                "BASETYPE (the old syntax names the argument type)",
              );
            }
            return finish(state, {
              _tag: "CreateAggregate" as const,
              name,
              options,
              orReplace,
              ...(schema === undefined ? {} : { schema }),
            });
          }
          const signature = yield* signatureCodec.decode(state);
          yield* need(state, closeParen);
          yield* need(state, openParen);
          const options = yield* decodeOptions(state);
          if (options.some((option) => option._tag === "Type" && option.option === "BASETYPE")) {
            return yield* rejectAt(
              cursor,
              "supported syntax (BASETYPE is read in the old syntax only)",
            );
          }
          yield* need(state, closeParen);
          return finish(state, {
            _tag: "CreateAggregate" as const,
            name,
            options,
            orReplace,
            signature,
            ...(schema === undefined ? {} : { schema }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.options) || value.options.length === 0) {
            return yield* encodeError("CREATE AGGREGATE needs options");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          const options: string[] = [];
          for (const option of value.options) {
            options.push(yield* encodeOption(option));
          }
          const head = `CREATE ${value.orReplace === true ? "OR REPLACE " : ""}AGGREGATE ${target}`;
          const { signature } = value;
          if (signature === undefined) {
            return `${head} (${options.join(", ")})`;
          }
          const text = yield* signatureCodec.encode(signature);
          return `${head}(${text}) (${options.join(", ")})`;
        }),
    }),
  );
};
