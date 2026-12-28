import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { NotModelledYet } from "@uncutsql/core";
import type { DatabaseFunction, SchemaValue } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type {
  AggregateArgument,
  AggregateOption,
  AggregateSignature,
  CreateAggregate,
} from "../codecs/create-aggregate.ts";
import type { CreateFunction } from "../codecs/create-function.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { builtinFunctions, builtinOperators } from "./builtin-catalog.ts";
import type { DataType } from "./data-type.ts";
import {
  functionSyntax,
  isAggregate,
  isProcedure,
  polymorphicDetail,
  pseudoTypeProblems,
  typeSyntax,
  typeValue,
} from "./functions.ts";
import type { FunctionModel, FunctionProblem, Properties } from "./functions.ts";
import { defaultNamespace, relationIdentity } from "./identity.ts";
import { coerced } from "./partitions.ts";
import {
  catalogBinaryCoercible,
  convertsImplicitly,
  isPolymorphicType,
  resolutionArray,
  resolutionDataType,
  resolutionElement,
  resolutionLabel,
  resolutionType,
} from "./type-resolution.ts";

/*
 * Aggregates (ADR 0061 Decision 9.1): the model of `CREATE [OR REPLACE] AGGREGATE`, checked as
 * PostgreSQL 18.7's `DefineAggregate` and `AggregateCreate` do (`tests/native/aggregates.ts`), and
 * the statement that writes it back.
 */

/** What the checks of an aggregate see of the model. */
export interface AggregateEnvironment {
  /** The functions an aggregate can name: declared by earlier statements, and external ones. */
  readonly declared: Iterable<DatabaseFunction>;
  /** Whether an extension is declared: its operators are not catalogued. */
  readonly extensions: boolean;
  readonly hasNamespace: (name: string) => boolean;
}

const functionOptionKeys = {
  COMBINEFUNC: "combinefunc",
  DESERIALFUNC: "deserialfunc",
  FINALFUNC: "finalfunc",
  MFINALFUNC: "mfinalfunc",
  MINVFUNC: "minvfunc",
  MSFUNC: "msfunc",
  SERIALFUNC: "serialfunc",
  SFUNC: "sfunc",
} as const;

const optionKey = (option: AggregateOption): string =>
  option._tag === "Parallel"
    ? "PARALLEL"
    : option._tag === "SortOperator"
      ? "SORTOP"
      : option.option;

const modifyLetters: Readonly<Record<string, string>> = {
  READ_ONLY: "read_only",
  READ_WRITE: "read_write",
  SHAREABLE: "shareable",
};

/** A support function a lookup found, or why none was. */
type Lookup =
  | {
      readonly found: {
        readonly declared: DatabaseFunction | undefined;
        readonly params: readonly string[];
        readonly result: string | undefined;
        readonly schema: string;
        readonly variadic: string | undefined;
      };
    }
  | { readonly problem: FunctionProblem };

const isInternal = (ty: string | undefined) => ty === "internal";

/** `{ element }` the polymorphic parameters fix; `undefined` when the arguments clash. */
const resolvePolymorphic = (
  params: readonly string[],
  args: readonly string[],
  result: string | undefined,
): { readonly ok: boolean; readonly result: string | undefined } => {
  let element: string | undefined;
  const strict = new Set(["anyelement", "anynonarray", "anyenum"]);
  const compatible = new Set(["anycompatible", "anycompatiblenonarray"]);
  for (const [at, param] of params.entries()) {
    const arg = args[at]!;
    if (param === arg || param === "any") {
      continue;
    }
    if (strict.has(param) || compatible.has(param)) {
      if (
        (param === "anynonarray" || param === "anycompatiblenonarray") &&
        resolutionElement(arg)
      ) {
        return { ok: false, result };
      }
      if (strict.has(param) && element !== undefined && element !== arg) {
        return { ok: false, result };
      }
      element ??= arg;
    } else if (param === "anyarray" || param === "anycompatiblearray") {
      const inner = resolutionElement(arg);
      if (
        inner === undefined ||
        (param === "anyarray" && element !== undefined && element !== inner)
      ) {
        return { ok: false, result };
      }
      element ??= inner;
    } else if (!isPolymorphicType(param) || !args[at]) {
      return { ok: false, result };
    }
  }
  const resolved =
    result === undefined
      ? undefined
      : strict.has(result) || compatible.has(result)
        ? element
        : result === "anyarray" || result === "anycompatiblearray"
          ? element === undefined
            ? undefined
            : resolutionArray(element)
          : isPolymorphicType(result)
            ? undefined
            : result;
  return { ok: true, result: resolved };
};

const typeOfValue = (value: unknown): DataType | undefined =>
  isRecord(value) ? (value as unknown as DataType) : undefined;

/** The resolution type of a model type value. */
const tyOfValue = (value: unknown): string | undefined => {
  const type = typeOfValue(value);
  return type === undefined ? undefined : resolutionType(type);
};

const sourceOf = (written: string | undefined, name: string): string =>
  written === undefined ? name : `${written}.${name}`;

/** The model type value of a resolution type, as the catalog stores a result. */
const valueOfTy = (ty: string): Properties => {
  const type = resolutionDataType(ty);
  return (type === undefined ? { name: ty } : type) as unknown as Properties;
};

const lookupFunction = (
  env: AggregateEnvironment,
  written: string | undefined,
  name: string,
  args: readonly string[],
): Lookup => {
  const label = `${sourceOf(written, name)}(${args.map(resolutionLabel).join(", ")})`;
  if (written !== undefined && written !== "pg_catalog" && !env.hasNamespace(written)) {
    return {
      problem: {
        code: "UndeclaredNamespace",
        message: `schema ${JSON.stringify(written)} does not exist`,
      },
    };
  }
  interface Entry {
    readonly declared: DatabaseFunction | undefined;
    readonly params: readonly string[];
    readonly result: string | undefined;
    readonly schema: string;
    readonly variadic: string | undefined;
  }
  const entries: Entry[] = [];
  if (written === undefined || written === "pg_catalog") {
    for (const fn of builtinFunctions()) {
      if (fn.name === name && fn.kind === "function" && fn.argumentTypes.length === args.length) {
        entries.push({
          declared: undefined,
          params: fn.argumentTypes,
          result: fn.setReturning ? undefined : fn.result,
          schema: "pg_catalog",
          variadic: fn.variadic,
        });
      }
    }
  }
  for (const fn of env.declared) {
    if (
      fn.name === name &&
      fn.identity.schema === (written ?? defaultNamespace) &&
      !isProcedure(fn) &&
      !isAggregate(fn) &&
      fn.signature.length === args.length
    ) {
      const params = fn.signature.map(tyOfValue);
      const returns = fn.definition["returns"];
      const result =
        isRecord(returns) && returns["setOf"] !== true && returns["table"] === undefined
          ? tyOfValue(returns["type"])
          : undefined;
      const arguments_ = fn.definition["arguments"];
      const last = Array.isArray(arguments_) ? arguments_.at(-1) : undefined;
      if (!params.includes(undefined)) {
        entries.push({
          declared: fn,
          params: params as string[],
          result,
          schema: fn.identity.schema!,
          variadic:
            isRecord(last) && last["mode"] === "variadic"
              ? tyOfValue(last["type"]) === "any"
                ? "any"
                : "array"
              : undefined,
        });
      }
    }
  }
  for (const entry of entries) {
    const resolved = resolvePolymorphic(entry.params, args, entry.result);
    if (resolved.ok) {
      return {
        found: { ...entry, result: resolved.result === undefined ? entry.result : resolved.result },
      };
    }
  }
  const coercible = entries.find((entry) =>
    entry.params.every(
      (param, at) => isPolymorphicType(param) || convertsImplicitly(args[at]!, param),
    ),
  );
  if (coercible !== undefined) {
    return {
      problem: {
        code: "InvalidFunctionArguments",
        message: `function ${sourceOf(written, name)}(${coercible.params.map(resolutionLabel).join(", ")}) requires run-time type coercion`,
      },
    };
  }
  return {
    problem: { code: "UndeclaredFunction", message: `function ${label} does not exist` },
  };
};

const isStrict = (found: { readonly declared: DatabaseFunction | undefined }) =>
  found.declared?.definition["strict"] === true;

/** The `{ schema, name }` a support function is stored as. */
const supportValue = (
  lookup: Lookup | undefined,
  written: { readonly name: string; readonly schema?: string },
): Properties => ({
  name: written.name,
  schema:
    lookup !== undefined && "found" in lookup
      ? lookup.found.schema
      : (written.schema ?? defaultNamespace),
});

const problem = (code: string, message: string): FunctionProblem => ({ code, message });

/** The `definition` and `signature` of `CREATE AGGREGATE`, with PostgreSQL's checks. */
export const aggregateModel = (
  statement: CreateAggregate,
  env: AggregateEnvironment,
): FunctionModel => {
  const identity = relationIdentity(statement.schema, statement.name);
  const scratch: FunctionProblem[] = [];
  const options = new Map<string, AggregateOption>();
  for (const option of statement.options) {
    // PostgreSQL reads the options in order, the last of a name wins.
    options.set(optionKey(option), option);
  }
  const functionOption = (key: keyof typeof functionOptionKeys) => {
    const found = options.get(key);
    return found?._tag === "Function" ? found : undefined;
  };
  const typeOption = (key: "BASETYPE" | "MSTYPE" | "STYPE") => {
    const found = options.get(key);
    return found?._tag === "Type" ? found : undefined;
  };
  const flag = (key: string) => {
    const found = options.get(key);
    return found?._tag === "Flag" && found.value;
  };
  const sizeOption = (key: "MSSPACE" | "SSPACE") => {
    const found = options.get(key);
    return found?._tag === "Size" ? found : undefined;
  };
  const initial = (key: "INITCOND" | "MINITCOND") => {
    const found = options.get(key);
    return found?._tag === "InitialValue" ? found : undefined;
  };
  const modify = (key: "FINALFUNC_MODIFY" | "MFINALFUNC_MODIFY") => {
    const found = options.get(key);
    return found?._tag === "Modify" ? found : undefined;
  };
  const parallel = options.get("PARALLEL");
  const sortOperator = options.get("SORTOP");

  // The signature.
  const signature = statement.signature;
  const base = typeOption("BASETYPE");
  const direct: readonly AggregateArgument[] = signature?.direct ?? [];
  const aggregated: readonly AggregateArgument[] = signature?.ordered ?? [];
  const orderedSet = signature?.ordered !== undefined;
  let inputs: AggregateArgument[] = [];
  if (signature === undefined) {
    // The old syntax: `BASETYPE = ANY` is no argument at all.
    const anyType =
      base !== undefined &&
      !("schema" in base.type && base.type.schema !== undefined) &&
      (base.type as { readonly name: string }).name.toLowerCase() === "any";
    inputs = base === undefined || anyType ? [] : [{ type: base.type }];
  } else {
    inputs = [...direct, ...aggregated];
  }
  const argumentProblems: FunctionProblem[] = [];
  const merged = orderedSet && direct.at(-1)?.mode === "VARIADIC" ? aggregated : undefined;
  if (merged !== undefined) {
    const last = direct.at(-1)!;
    const only = merged[0];
    if (
      merged.length !== 1 ||
      only?.mode !== "VARIADIC" ||
      JSON.stringify(only.type) !== JSON.stringify(last.type)
    ) {
      argumentProblems.push(
        problem(
          "IncompatibleChange",
          "an ordered-set aggregate with a VARIADIC direct argument must have one VARIADIC aggregated argument of the same data type",
        ),
      );
    } else {
      inputs = [...direct];
    }
  }
  if (inputs.some((argument) => ["OUT", "INOUT", "IN OUT"].includes(argument.mode ?? ""))) {
    argumentProblems.unshift(
      problem("IncompatibleChange", "aggregates cannot have output arguments"),
    );
  }
  const values = inputs.map((argument) => typeValue(argument.type, scratch));
  const arguments_ = inputs.map((argument, at) => ({
    type: values[at]!,
    ...(argument.mode === "VARIADIC" ? { mode: "variadic" } : {}),
    ...(argument.name === undefined ? {} : { name: argument.name }),
  }));
  const inputTys = values.map((value) => tyOfValue(value) ?? "unknown");
  // The direct arguments of a plain aggregate are its aggregated ones.
  const directCount = orderedSet ? direct.length : 0;
  // The transition functions see the aggregated arguments only; the merged VARIADIC one is both.
  const transitionTys = merged !== undefined ? inputTys.slice(-1) : inputTys.slice(directCount);
  const hypothetical = flag("HYPOTHETICAL");

  // The state types and the support functions are found as PostgreSQL finds them.
  const stype = typeOption("STYPE");
  const mstype = typeOption("MSTYPE");
  const stateValue = stype === undefined ? undefined : typeValue(stype.type, scratch);
  const mstateValue = mstype === undefined ? undefined : typeValue(mstype.type, scratch);
  const stateTy = stateValue === undefined ? undefined : tyOfValue(stateValue);
  const mstateTy = mstateValue === undefined ? undefined : tyOfValue(mstateValue);
  const lookups = new Map<string, Lookup>();
  const checks: (() => FunctionProblem | undefined)[] = [];
  let resultTy: string | undefined;
  const pseudoOf = (ty: string | undefined) =>
    ty === undefined || !isPolymorphicType(ty) ? undefined : ty;
  const inputPseudos = values.map((value) => {
    const name = isRecord(value) ? value["name"] : undefined;
    return typeof name === "string" && value["dimensions"] === undefined ? name : undefined;
  });

  checks.push(
    () =>
      stype === undefined
        ? problem("InvalidFunctionOptions", "aggregate stype must be specified")
        : undefined,
    () =>
      functionOption("SFUNC") === undefined
        ? problem("InvalidFunctionOptions", "aggregate sfunc must be specified")
        : undefined,
    () => {
      if (signature === undefined && base === undefined) {
        return problem("InvalidFunctionOptions", "aggregate input type must be specified");
      }
      return undefined;
    },
  );
  // The moving-aggregate options go together.
  checks.push(() => {
    if (mstype !== undefined) {
      if (functionOption("MSFUNC") === undefined) {
        return problem(
          "InvalidFunctionOptions",
          "aggregate msfunc must be specified when mstype is specified",
        );
      }
      if (functionOption("MINVFUNC") === undefined) {
        return problem(
          "InvalidFunctionOptions",
          "aggregate minvfunc must be specified when mstype is specified",
        );
      }
      return undefined;
    }
    const without: readonly [boolean, string][] = [
      [functionOption("MSFUNC") !== undefined, "msfunc"],
      [functionOption("MINVFUNC") !== undefined, "minvfunc"],
      [functionOption("MFINALFUNC") !== undefined, "mfinalfunc"],
      [sizeOption("MSSPACE") !== undefined, "msspace"],
      [initial("MINITCOND") !== undefined, "minitcond"],
    ];
    const named = without.find(([present]) => present);
    return named === undefined
      ? undefined
      : problem(
          "InvalidFunctionOptions",
          `aggregate ${named[1]} must not be specified without mstype`,
        );
  });
  checks.push(() => {
    for (const option of [modify("FINALFUNC_MODIFY"), modify("MFINALFUNC_MODIFY")]) {
      if (option !== undefined && modifyLetters[option.value] === undefined) {
        return problem(
          "InvalidFunctionOptions",
          `parameter "${option.option.toLowerCase()}" must be READ_ONLY, SHAREABLE, or READ_WRITE`,
        );
      }
    }
    if (
      parallel?._tag === "Parallel" &&
      !["SAFE", "RESTRICTED", "UNSAFE"].includes(parallel.value)
    ) {
      return problem(
        "InvalidFunctionOptions",
        'parameter "parallel" must be SAFE, RESTRICTED, or UNSAFE',
      );
    }
    for (const option of [sizeOption("SSPACE"), sizeOption("MSSPACE")]) {
      if (option !== undefined && !/^-?\d+$/.test(option.value)) {
        return problem(
          "InvalidFunctionOptions",
          `${option.option.toLowerCase()} requires an integer value`,
        );
      }
      if (
        option !== undefined &&
        (BigInt(option.value) > 2147483647n || BigInt(option.value) < -2147483648n)
      ) {
        return problem(
          "InvalidFunctionOptions",
          `${option.option.toLowerCase()} requires an integer value`,
        );
      }
    }
    if (hypothetical && !orderedSet) {
      return problem("InvalidFunctionOptions", "only ordered-set aggregates can be hypothetical");
    }
    return undefined;
  });
  checks.push(() => {
    const serial = functionOption("SERIALFUNC");
    const deserial = functionOption("DESERIALFUNC");
    if ((serial === undefined) !== (deserial === undefined)) {
      return problem(
        "InvalidFunctionOptions",
        "must specify both or neither of serialization and deserialization functions",
      );
    }
    if (serial !== undefined && !isInternal(stateTy)) {
      return problem(
        "InvalidFunctionOptions",
        "serialization functions may be specified only when the aggregate transition data type is internal",
      );
    }
    return undefined;
  });
  checks.push(() => argumentProblems[0]);
  checks.push(() => {
    const names = new Set<string>();
    for (const argument of inputs) {
      if (argument.name !== undefined) {
        if (names.has(argument.name)) {
          return problem(
            "InvalidFunctionArguments",
            `parameter name ${JSON.stringify(argument.name)} used more than once`,
          );
        }
        names.add(argument.name);
      }
    }
    return undefined;
  });
  checks.push(() => {
    if (!hypothetical || signature === undefined) {
      return undefined;
    }
    const same =
      merged !== undefined ||
      (direct.length === (signature.ordered ?? []).length &&
        direct.every(
          (argument, at) =>
            JSON.stringify(argument.type) === JSON.stringify(signature.ordered![at]!.type),
        ));
    return same
      ? undefined
      : problem(
          "InvalidFunctionOptions",
          "a hypothetical-set aggregate must have direct arguments matching its aggregated arguments",
        );
  });
  checks.push(() => {
    for (const [ty, name] of [
      [stateTy, "transition"],
      [mstateTy, "transition"],
    ] as const) {
      const detail = pseudoOf(ty) === undefined ? undefined : polymorphicDetail(ty!, inputPseudos);
      if (detail !== undefined) {
        return problem("InvalidFunctionResult", `cannot determine ${name} data type. ${detail}`);
      }
    }
    return undefined;
  });

  const finder = (
    key: keyof typeof functionOptionKeys,
    args: readonly string[],
  ): FunctionProblem | undefined => {
    const option = functionOption(key);
    if (option === undefined) {
      return undefined;
    }
    const result = lookupFunction(env, option.schema, option.name, args);
    lookups.set(key, result);
    return "problem" in result ? result.problem : undefined;
  };
  const found = (key: keyof typeof functionOptionKeys) => {
    const result = lookups.get(key);
    return result !== undefined && "found" in result ? result.found : undefined;
  };
  const variadicAny = inputs.some(
    (argument, at) => argument.mode === "VARIADIC" && inputTys[at] === "any",
  );
  const variadicProblem = (key: keyof typeof functionOptionKeys): FunctionProblem | undefined => {
    const entry = found(key);
    const option = functionOption(key);
    if (variadicAny && entry !== undefined && option !== undefined && entry.variadic !== "any") {
      return problem(
        "InvalidFunctionArguments",
        `function ${sourceOf(option.schema, option.name)}(${entry.params.map(resolutionLabel).join(", ")}) must accept VARIADIC ANY to be used in this aggregate`,
      );
    }
    return undefined;
  };
  const resultProblem = (
    key: keyof typeof functionOptionKeys,
    what: string,
    expected: string | undefined,
  ): FunctionProblem | undefined => {
    const entry = found(key);
    const option = functionOption(key);
    if (entry?.result === undefined || option === undefined || expected === undefined) {
      return undefined;
    }
    return entry.result === expected
      ? undefined
      : problem(
          "InvalidFunctionResult",
          `return type of ${what} function ${sourceOf(option.schema, option.name)} is not ${resolutionLabel(expected)}`,
        );
  };
  const state = stateTy ?? "unknown";
  const moving = mstateTy ?? "unknown";
  checks.push(
    () => finder("SFUNC", [state, ...transitionTys]),
    () => variadicProblem("SFUNC"),
    () => resultProblem("SFUNC", "transition", state),
    () => finder("MSFUNC", [moving, ...transitionTys]),
    () => variadicProblem("MSFUNC"),
    () => resultProblem("MSFUNC", "transition", moving),
    () => finder("MINVFUNC", [moving, ...transitionTys]),
    () => variadicProblem("MINVFUNC"),
    () => resultProblem("MINVFUNC", "inverse transition", moving),
  );
  const finalArguments = (type: string, extra: boolean) => [
    type,
    ...inputTys.slice(0, extra ? inputTys.length : directCount),
  ];
  checks.push(
    () => finder("FINALFUNC", finalArguments(state, flag("FINALFUNC_EXTRA"))),
    () => finder("MFINALFUNC", finalArguments(moving, flag("MFINALFUNC_EXTRA"))),
    () => {
      for (const [key, extra] of [
        ["FINALFUNC", "FINALFUNC_EXTRA"],
        ["MFINALFUNC", "MFINALFUNC_EXTRA"],
      ] as const) {
        const entry = found(key);
        if (entry !== undefined && flag(extra) && isStrict(entry)) {
          return problem(
            "InvalidFunctionOptions",
            "final function with extra arguments must not be declared STRICT",
          );
        }
      }
      return undefined;
    },
    () => finder("COMBINEFUNC", [state, state]),
    () => resultProblem("COMBINEFUNC", "combine", state),
    () => finder("SERIALFUNC", ["internal"]),
    () => resultProblem("SERIALFUNC", "serialization", "bytea"),
    () => finder("DESERIALFUNC", ["bytea", "internal"]),
    () => resultProblem("DESERIALFUNC", "deserialization", "internal"),
  );
  // The result is the final function's, else the state's.
  const resultOf = (): string | undefined => {
    const final = found("FINALFUNC");
    return final === undefined ? stateTy : (final.result ?? stateTy);
  };
  checks.push(() => {
    resultTy = resultOf();
    const final = lookups.get("FINALFUNC");
    // The declared result: a polymorphic result stays polymorphic, as `prorettype` stores it.
    const declaredResult =
      final !== undefined && "found" in final
        ? final.found.declared === undefined
          ? builtinFunctions().find(
              (fn) =>
                fn.name === functionOption("FINALFUNC")!.name &&
                fn.argumentTypes.length === finalArguments(state, flag("FINALFUNC_EXTRA")).length &&
                fn.kind === "function",
            )?.result
          : tyOfValue((fn(final.found.declared).returns as Properties | undefined)?.["type"])
        : stateTy;
    resultTy = declaredResult ?? resultTy;
    if (resultTy === undefined) {
      return undefined;
    }
    const probe: Properties = { type: valueOfTy(resultTy) };
    const messages: FunctionProblem[] = [];
    pseudoTypeProblems(
      "internal",
      inputs.map((_, at) => ({ type: values[at]! })),
      inputs.map(() => "in"),
      probe,
      messages,
    );
    return messages[0];
  });
  // The initial values.
  const strictCheck = (
    key: "SFUNC" | "MSFUNC",
    initialKey: "INITCOND" | "MINITCOND",
    type: string,
  ): FunctionProblem | undefined => {
    const entry = found(key);
    if (entry === undefined || !isStrict(entry) || initial(initialKey) !== undefined) {
      return undefined;
    }
    const first = transitionTys[0];
    return first !== undefined && catalogBinaryCoercible(first, type)
      ? undefined
      : problem(
          "InvalidFunctionOptions",
          "must not omit initial value when transition function is strict and transition type is not compatible with input type",
        );
  };
  checks.push(
    () => strictCheck("SFUNC", "INITCOND", state),
    () => strictCheck("MSFUNC", "MINITCOND", moving),
  );
  const initialCheck = (
    key: "INITCOND" | "MINITCOND",
    type: Properties | undefined,
  ): FunctionProblem | undefined => {
    const value = initial(key);
    const data = typeOfValue(type);
    if (value === undefined || data === undefined || isPolymorphicType(resolutionType(data))) {
      return undefined;
    }
    const checked = coerced(
      { _tag: "StringLiteral", value: value.value } as never,
      data,
      undefined,
    );
    return checked !== undefined && "reason" in checked
      ? problem("IncompatibleChange", checked.reason)
      : undefined;
  };
  checks.push(
    () => initialCheck("INITCOND", stateValue),
    () => initialCheck("MINITCOND", mstateValue),
  );
  const sortop = (() => {
    if (sortOperator?._tag !== "SortOperator") {
      return undefined;
    }
    return sortOperator;
  })();
  checks.push(() => {
    if (sortop === undefined) {
      return undefined;
    }
    if (inputs.length !== 1) {
      return problem(
        "InvalidFunctionOptions",
        "sort operator can only be specified for single-argument aggregates",
      );
    }
    const type = inputTys[0]!;
    const known =
      (sortop.schema === undefined || sortop.schema === "pg_catalog") &&
      builtinOperators().some(
        (item) => item.name === sortop.operator && item.left === type && item.right === type,
      );
    if (known) {
      return undefined;
    }
    if (env.extensions && (sortop.schema === undefined || sortop.schema !== "pg_catalog")) {
      return problem(
        NotModelledYet,
        `operator ${sortop.operator} of an extension is not modelled yet; it cannot be a sort operator here`,
      );
    }
    const label = resolutionLabel(type);
    return problem(
      "UndeclaredFunction",
      `operator does not exist: ${label} ${sortop.schema === undefined ? "" : `${sortop.schema}.`}${sortop.operator} ${label}`,
    );
  });

  for (const check of checks) {
    const found = check();
    if (found !== undefined) {
      scratch.push(found);
      break;
    }
  }
  const problems = scratch;

  const fnValue = (key: keyof typeof functionOptionKeys): SchemaValue | undefined => {
    const option = functionOption(key);
    return option === undefined ? undefined : supportValue(lookups.get(key), option);
  };
  const defaultModify = orderedSet ? "read_write" : "read_only";
  const modifyValue = (key: "FINALFUNC_MODIFY" | "MFINALFUNC_MODIFY") => {
    const value = modify(key);
    const word = value === undefined ? undefined : modifyLetters[value.value];
    return word === undefined || word === defaultModify ? undefined : word;
  };
  const sizeValue = (key: "MSSPACE" | "SSPACE") => {
    const value = sizeOption(key);
    return value === undefined || !/^-?\d+$/.test(value.value) || Number(value.value) === 0
      ? undefined
      : Number(value.value);
  };
  const definition: Properties = {
    arguments: arguments_,
    kind: "aggregate",
    ...(orderedSet ? { directArguments: directCount } : {}),
    ...(hypothetical ? { hypothetical: true } : {}),
    returns: { type: valueOfTy(resultTy ?? stateTy ?? "unknown") },
  };
  const put = (key: string, value: SchemaValue | undefined) => {
    if (value !== undefined) {
      definition[key] = value;
    }
  };
  put("sfunc", fnValue("SFUNC"));
  put("stype", stateValue);
  put("sspace", sizeValue("SSPACE"));
  put("finalfunc", fnValue("FINALFUNC"));
  put("finalfuncExtra", flag("FINALFUNC_EXTRA") ? true : undefined);
  put("finalfuncModify", modifyValue("FINALFUNC_MODIFY"));
  put("combinefunc", fnValue("COMBINEFUNC"));
  put("serialfunc", fnValue("SERIALFUNC"));
  put("deserialfunc", fnValue("DESERIALFUNC"));
  put("initcond", initial("INITCOND")?.value);
  put("msfunc", fnValue("MSFUNC"));
  put("minvfunc", fnValue("MINVFUNC"));
  put("mstype", mstateValue);
  put("msspace", sizeValue("MSSPACE"));
  put("mfinalfunc", fnValue("MFINALFUNC"));
  put("mfinalfuncExtra", flag("MFINALFUNC_EXTRA") ? true : undefined);
  put("mfinalfuncModify", modifyValue("MFINALFUNC_MODIFY"));
  put("minitcond", initial("MINITCOND")?.value);
  put(
    "sortop",
    sortop === undefined
      ? undefined
      : { name: sortop.operator, schema: sortop.schema ?? "pg_catalog" },
  );
  put(
    "parallel",
    parallel?._tag === "Parallel" && ["SAFE", "RESTRICTED"].includes(parallel.value)
      ? parallel.value.toLowerCase()
      : undefined,
  );
  return {
    function: { definition, identity, name: identity.name, signature: values },
    problems,
  };
};

const fn = (value: DatabaseFunction): Properties => value.definition as Properties;

/** The routine kind `CREATE OR REPLACE` cannot change among aggregates. */
const aggregateKind = (value: DatabaseFunction): "hypothetical" | "ordered" | "normal" =>
  value.definition["hypothetical"] === true
    ? "hypothetical"
    : value.definition["directArguments"] !== undefined
      ? "ordered"
      : "normal";

/** The number of direct arguments of an ordered-set aggregate, else zero. */
const directArguments = (value: DatabaseFunction): number =>
  typeof value.definition["directArguments"] === "number" ? value.definition["directArguments"] : 0;

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const names = [
  ["sfunc", "SFUNC"],
  ["finalfunc", "FINALFUNC"],
  ["combinefunc", "COMBINEFUNC"],
  ["serialfunc", "SERIALFUNC"],
  ["deserialfunc", "DESERIALFUNC"],
  ["msfunc", "MSFUNC"],
  ["minvfunc", "MINVFUNC"],
  ["mfinalfunc", "MFINALFUNC"],
] as const;

/**
 * The support functions an aggregate names, with the arguments PostgreSQL looks each one up with:
 * the dependencies of the aggregate.
 */
export const aggregateSupports = (
  value: DatabaseFunction,
): readonly {
  readonly arguments: number;
  readonly key: string;
  readonly name: string;
  readonly schema: string;
}[] => {
  const definition = value.definition;
  const count = value.signature.length;
  const direct = directArguments(value);
  const arity: Readonly<Record<string, number>> = {
    combinefunc: 2,
    deserialfunc: 2,
    finalfunc: 1 + (definition["finalfuncExtra"] === true ? count : direct),
    mfinalfunc: 1 + (definition["mfinalfuncExtra"] === true ? count : direct),
    minvfunc: 1 + count,
    msfunc: 1 + count,
    serialfunc: 1,
    sfunc: 1 + count,
  };
  return names.flatMap(([key]) => {
    const written = definition[key];
    return isRecord(written) &&
      typeof written["name"] === "string" &&
      typeof written["schema"] === "string"
      ? [{ arguments: arity[key]!, key, name: written["name"], schema: written["schema"] }]
      : [];
  });
};

/**
 * The signature of an aggregate model, as `CREATE`, `ALTER` and `DROP AGGREGATE` write it. A
 * definition the syntax cannot write fails with `EncodeError`; `label` names the aggregate in it.
 */
export const aggregateSignatureOf = (
  value: DatabaseFunction,
  label = `${value.identity.schema}.${value.name}`,
): Effect.Effect<AggregateSignature, EncodeError> =>
  Effect.gen(function* () {
    const definition = value.definition;
    const raw = definition["arguments"];
    if (!Array.isArray(raw)) {
      return yield* refuse(`Aggregate ${label} has malformed arguments`);
    }
    const written: AggregateArgument[] = [];
    for (const item of raw as unknown[]) {
      const type = isRecord(item) ? typeSyntax(item["type"]) : undefined;
      if (!isRecord(item) || type === undefined) {
        return yield* refuse(
          `Aggregate ${label} has an argument type that PostgreSQL syntax cannot write`,
        );
      }
      written.push({
        ...(item["mode"] === "variadic" ? { mode: "VARIADIC" as const } : {}),
        ...(typeof item["name"] === "string" ? { name: item["name"] } : {}),
        type: type as TypeName,
      });
    }
    const directCount = definition["directArguments"];
    if (typeof directCount === "number") {
      const head = written.slice(0, directCount);
      const tail = written.slice(directCount);
      // `VARIADIC "any" ORDER BY VARIADIC "any"` is stored as one argument.
      const merged = tail.length === 0 && head.at(-1)?.mode === "VARIADIC";
      return {
        direct: head,
        ordered: merged ? [{ mode: "VARIADIC" as const, type: head.at(-1)!.type }] : tail,
      };
    }
    return written.length === 0 ? { direct: [], star: true as const } : { direct: written };
  });

/**
 * The `CREATE AGGREGATE` of an aggregate model, in the order of the documentation with qualified
 * names. A definition the syntax cannot write fails with `EncodeError`.
 */
const aggregateSyntax = (
  value: DatabaseFunction,
  declared: ReadonlySet<string>,
): Effect.Effect<CreateAggregate, EncodeError> =>
  Effect.gen(function* () {
    const identity: unknown = value.identity;
    if (
      !isRecord(identity) ||
      identity["catalog"] !== undefined ||
      typeof identity["schema"] !== "string" ||
      identity["name"] !== value.name
    ) {
      return yield* refuse(
        "Database model contains an aggregate identity unsupported by PostgreSQL: no catalog, a schema and a name equal to the aggregate name",
      );
    }
    const label = `${identity["schema"]}.${value.name}`;
    if (!declared.has(identity["schema"])) {
      return yield* refuse(
        `Aggregate ${label} is in an undeclared namespace ${identity["schema"]}`,
      );
    }
    const definition = value.definition;
    const signature = yield* aggregateSignatureOf(value, label);
    const options: AggregateOption[] = [];
    const supportOption = (
      key: string,
      option: AggregateOption["_tag"] extends never ? never : string,
    ) => {
      const support = definition[key];
      if (isRecord(support) && typeof support["name"] === "string") {
        options.push({
          _tag: "Function",
          name: support["name"],
          option: option as never,
          ...(typeof support["schema"] === "string" ? { schema: support["schema"] } : {}),
        });
      }
    };
    const typeOption = (key: string, option: "MSTYPE" | "STYPE") => {
      const type = typeSyntax(definition[key]);
      if (type !== undefined) {
        options.push({ _tag: "Type", option, type: type as TypeName });
      }
    };
    const size = (key: string, option: "MSSPACE" | "SSPACE") => {
      if (typeof definition[key] === "number") {
        options.push({ _tag: "Size", option, value: String(definition[key]) });
      }
    };
    const initial = (key: string, option: "INITCOND" | "MINITCOND") => {
      if (typeof definition[key] === "string") {
        options.push({ _tag: "InitialValue", kind: "string", option, value: definition[key] });
      }
    };
    const modify = (key: string, option: "FINALFUNC_MODIFY" | "MFINALFUNC_MODIFY") => {
      if (typeof definition[key] === "string") {
        options.push({ _tag: "Modify", option, value: definition[key].toUpperCase() });
      }
    };
    supportOption("sfunc", "SFUNC");
    typeOption("stype", "STYPE");
    size("sspace", "SSPACE");
    supportOption("finalfunc", "FINALFUNC");
    if (definition["finalfuncExtra"] === true) {
      options.push({ _tag: "Flag", option: "FINALFUNC_EXTRA", value: true });
    }
    modify("finalfuncModify", "FINALFUNC_MODIFY");
    supportOption("combinefunc", "COMBINEFUNC");
    supportOption("serialfunc", "SERIALFUNC");
    supportOption("deserialfunc", "DESERIALFUNC");
    initial("initcond", "INITCOND");
    supportOption("msfunc", "MSFUNC");
    supportOption("minvfunc", "MINVFUNC");
    typeOption("mstype", "MSTYPE");
    size("msspace", "MSSPACE");
    supportOption("mfinalfunc", "MFINALFUNC");
    if (definition["mfinalfuncExtra"] === true) {
      options.push({ _tag: "Flag", option: "MFINALFUNC_EXTRA", value: true });
    }
    modify("mfinalfuncModify", "MFINALFUNC_MODIFY");
    initial("minitcond", "MINITCOND");
    const sortop = definition["sortop"];
    if (isRecord(sortop) && typeof sortop["name"] === "string") {
      options.push({
        _tag: "SortOperator",
        operator: sortop["name"],
        ...(typeof sortop["schema"] === "string" ? { schema: sortop["schema"] } : {}),
      });
    }
    if (typeof definition["parallel"] === "string") {
      options.push({ _tag: "Parallel", value: definition["parallel"].toUpperCase() });
    }
    if (definition["hypothetical"] === true) {
      options.push({ _tag: "Flag", option: "HYPOTHETICAL", value: true });
    }
    return {
      _tag: "CreateAggregate",
      name: value.name,
      options,
      orReplace: false,
      schema: identity["schema"],
      signature,
    };
  });

/** The `CREATE FUNCTION`, `CREATE PROCEDURE` or `CREATE AGGREGATE` of a routine model. */
export const routineSyntax = (
  value: DatabaseFunction,
  declared: ReadonlySet<string>,
): Effect.Effect<CreateAggregate | CreateFunction, EncodeError> =>
  isAggregate(value) ? aggregateSyntax(value, declared) : functionSyntax(value, declared);

/** Why `CREATE OR REPLACE AGGREGATE` cannot turn `before` into `after`, beyond those of a function. */
export const aggregateRefusals = (before: DatabaseFunction, after: DatabaseFunction): string[] => {
  const refusals: string[] = [];
  if (aggregateKind(before) !== aggregateKind(after)) {
    refusals.push("change the kind of the aggregate");
  } else if (directArguments(before) !== directArguments(after)) {
    refusals.push("change the number of direct arguments of an aggregate function");
  }
  return refusals;
};
