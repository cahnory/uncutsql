import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { functionKey, functionLabel, schemaValueEqual } from "@uncutsql/core";
import type { DatabaseFunction, SchemaValue } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { AlterFunctionOwner } from "../codecs/alter-function.ts";
import { pseudoTypes } from "../codecs/builtin-type-names.ts";
import type { AggregateArgument, AggregateSignature } from "../codecs/create-aggregate.ts";
import { isCanonicalSettingNumber, isColumnTypeReference } from "../codecs/create-function.ts";
import type {
  AtomicStatement,
  ColumnTypeReference,
  CreateFunction,
  FunctionArgument,
  FunctionOption,
  FunctionResult,
  FunctionSettingValue,
  FunctionType,
} from "../codecs/create-function.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { isPseudoTypeName, isUserTypeName } from "../codecs/type-name.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { stringConstant } from "../lexer/strings.ts";
import type { FunctionBody } from "../lexer/strings.ts";
import { builtinFunctions, builtinInternalNameSet } from "./builtin-catalog.ts";
import type { ResultColumns } from "./builtin-functions.ts";
import { fromDataType, isUserDataType, toDataType } from "./data-type.ts";
import {
  listSettings,
  resolveSetting,
  settingElements,
  settingEntry,
  settingText,
} from "./function-settings.ts";
import { memberOfKey, ownerOption, relationIdentity } from "./identity.ts";
import { queryRelations } from "./views.ts";

/*
 * Functions of ADR 0023 Decisions 1, 3 and 4: the model of `CREATE [OR REPLACE] FUNCTION` and the
 * statement that writes it back. Bodies are opaque text and are never analyzed.
 */

export type Properties = { [key: string]: SchemaValue };

export const isProperties = (value: unknown): value is Properties =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a function entry is a procedure: its `definition.kind` is `"procedure"` (Decision 7.1). */
export const isProcedure = (fn: DatabaseFunction): boolean => fn.definition["kind"] === "procedure";

/** Whether a function entry is an aggregate: its `definition.kind` is `"aggregate"` (Decision 9.1). */
export const isAggregate = (fn: DatabaseFunction): boolean => fn.definition["kind"] === "aggregate";

/**
 * The entries that a call in an expression can reach as a function: PostgreSQL resolves functions
 * only there. Aggregates are left out unless `aggregates` is set: only the typing of calls takes
 * them (PGO-07-2), not support-function lookups, `ALTER FUNCTION` or codegen.
 */
export const callableFunctions = (
  functions: Iterable<DatabaseFunction>,
  aggregates = false,
): DatabaseFunction[] =>
  [...functions].filter((fn) => !isProcedure(fn) && (aggregates || !isAggregate(fn)));

/**
 * The routine kind `CREATE OR REPLACE` cannot change (PostgreSQL `prokind`): a window function
 * stays one, and a plain function stays plain, and a procedure stays a procedure.
 */
export const routineKind = (
  fn: DatabaseFunction,
): "aggregate" | "function" | "procedure" | "window" =>
  isProcedure(fn)
    ? "procedure"
    : isAggregate(fn)
      ? "aggregate"
      : fn.definition["window"] === true
        ? "window"
        : "function";

/** A routine kind as a message says it. */
export const routineKindText = (kind: ReturnType<typeof routineKind>): string =>
  kind === "procedure"
    ? "a procedure"
    : kind === "window"
      ? "a window function"
      : kind === "aggregate"
        ? "an aggregate"
        : "a function";

export const argumentsOf = (fn: DatabaseFunction): readonly Properties[] => {
  const args = fn.definition["arguments"];
  return Array.isArray(args) ? args.filter(isProperties) : [];
};

/**
 * The result of a function as `CREATE OR REPLACE` compares it: the type and `setOf`, and the
 * names and types of the columns when there are two or more. A single `TABLE` column is the same
 * result as `SETOF` its type (P7).
 */
export const resultShape = (fn: DatabaseFunction): SchemaValue => {
  const returns = isProperties(fn.definition["returns"]) ? fn.definition["returns"] : {};
  const table = returns["table"];
  if (Array.isArray(table)) {
    const columns = table.filter(isProperties).map((column) => ({
      name: column["name"] ?? null,
      type: column["type"] ?? null,
    }));
    return columns.length === 1
      ? { setOf: true, type: columns[0]!.type }
      : { columns, setOf: true, type: { name: "record" } };
  }
  const outputs = argumentsOf(fn)
    .filter((argument) => argument["mode"] === "out" || argument["mode"] === "inout")
    .map((argument) => ({
      name: argument["name"] ?? null,
      type: argument["type"] ?? null,
    }));
  // A procedure has no result type: its OUT arguments are its row, one or more.
  return {
    ...(outputs.length >= (isProcedure(fn) ? 1 : 2) ? { columns: outputs } : {}),
    setOf: returns["setOf"] === true,
    type: returns["type"] ?? null,
  };
};

const inputsOf = (fn: DatabaseFunction): readonly Properties[] =>
  argumentsOf(fn).filter((argument) => argument["mode"] !== "out");

/**
 * The result columns of a declared function in FROM: those of `RETURNS TABLE` or of its OUT
 * parameters (PostgreSQL names an unnamed one `columnN`), else one column. `record` without them
 * has columns that only the caller knows.
 */
export const declaredResultColumns = (fn: DatabaseFunction): ResultColumns => {
  const returns = isProperties(fn.definition["returns"]) ? fn.definition["returns"] : {};
  const table = returns["table"];
  if (Array.isArray(table)) {
    return table.filter(isProperties).map((column) => String(column["name"]));
  }
  const outputs = argumentsOf(fn).filter(
    (argument) => argument["mode"] === "out" || argument["mode"] === "inout",
  );
  const [first, ...others] = outputs;
  if (others.length) {
    return outputs.map((output, at) => (output["name"] as string | undefined) ?? `column${at + 1}`);
  }
  if (first !== undefined) {
    return first["name"] === undefined ? "scalar" : [first["name"] as string];
  }
  const type = isProperties(returns["type"]) ? returns["type"] : {};
  return type["name"] === "record" && type["kind"] === undefined ? undefined : "scalar";
};

/**
 * Why `CREATE OR REPLACE FUNCTION` cannot turn `before` into `after` in place (P7, P14): a
 * different result or routine kind, different input argument names, or an input argument that loses
 * its default.
 * Empty when it can.
 */
export const replacementRefusals = (
  before: DatabaseFunction,
  after: DatabaseFunction,
): readonly string[] => {
  const oldInputs = inputsOf(before);
  const newInputs = inputsOf(after);
  const refusals: string[] = [];
  if (!schemaValueEqual(resultShape(before), resultShape(after))) {
    refusals.push("changes the result");
  }
  if (routineKind(before) !== routineKind(after)) {
    refusals.push("changes the routine kind");
  }
  if (
    !schemaValueEqual(
      oldInputs.map((argument) => argument["name"] ?? null),
      newInputs.map((argument) => argument["name"] ?? null),
    )
  ) {
    refusals.push("changes input argument names");
  }
  if (
    !oldInputs.every(
      (argument, at) =>
        argument["default"] === undefined || newInputs[at]?.["default"] !== undefined,
    )
  ) {
    refusals.push("drops an argument default");
  }
  return refusals;
};

/** Whether `CREATE OR REPLACE FUNCTION` turns `before` into `after` in place. */
export const replaceableInPlace = (before: DatabaseFunction, after: DatabaseFunction): boolean =>
  replacementRefusals(before, after).length === 0;

/**
 * Whether `fn` is the declared function a `SUPPORT` reference `{ name, schema }` resolves to: same
 * name and schema, and the one `internal` argument PostgreSQL looks the support function up by.
 * An overload with another argument type is not it.
 */
export const isSupportFunction = (
  fn: DatabaseFunction,
  support: { readonly name: unknown; readonly schema: unknown },
): boolean => {
  const [only, ...others] = fn.signature;
  return (
    fn.name === support.name &&
    fn.identity.schema === support.schema &&
    others.length === 0 &&
    isProperties(only) &&
    only["name"] === "internal"
  );
};

/**
 * The function a `SUPPORT` option names, in the schema it is found: `(internal) RETURNS internal`,
 * a built-in (qualified `pg_catalog`, or unqualified: `pg_catalog` comes first on the search path)
 * or a declared one. Otherwise PostgreSQL's refusal and the diagnostic code of ADR 0061.
 */
export const supportFunction = (
  option: { readonly name: string; readonly schema?: string },
  declared: Iterable<DatabaseFunction>,
):
  | { readonly schema: string }
  | { readonly code: "InvalidFunctionResult" | "UndeclaredFunction"; readonly message: string } => {
  const written = option.schema === undefined ? option.name : `${option.schema}.${option.name}`;
  const missing = {
    code: "UndeclaredFunction" as const,
    message: `function ${written}(internal) does not exist`,
  };
  const wrongResult = {
    code: "InvalidFunctionResult" as const,
    message: `support function ${written} must return type internal`,
  };
  if (option.schema === undefined || option.schema === "pg_catalog") {
    const builtin = builtinFunctions().find(
      ({ argumentTypes, name }) =>
        name === option.name && argumentTypes.length === 1 && argumentTypes[0] === "internal",
    );
    if (builtin !== undefined) {
      return builtin.result === "internal" ? { schema: "pg_catalog" } : wrongResult;
    }
  }
  const { schema } = relationIdentity(option.schema, option.name);
  for (const fn of declared) {
    if (isSupportFunction(fn, { name: option.name, schema })) {
      const returns = fn.definition["returns"];
      const type = isProperties(returns) ? returns["type"] : undefined;
      return isProperties(type) &&
        type["name"] === "internal" &&
        !(isProperties(returns) && returns["setOf"] === true)
        ? { schema: schema! }
        : wrongResult;
    }
  }
  return missing;
};

/** A problem PostgreSQL reports at creation; `code` is the diagnostic code. */
export interface FunctionProblem {
  readonly code: string;
  readonly message: string;
}

/** What `toDatabaseSchema` makes of a `CREATE FUNCTION` or `CREATE PROCEDURE`. */
export interface FunctionModel {
  readonly function: DatabaseFunction;
  readonly problems: readonly FunctionProblem[];
}

const specialTypes: readonly string[] = ["record", "trigger", "void"];

/** Whether `type` is `record`, `trigger` or `void`, and not an enum of such a name. */
export const isSpecialType = (type: { readonly name: string }): boolean =>
  specialTypes.includes(type.name) && !isUserTypeName(type) && !isUserDataType(type);

/** `procost` where `COST` is not written: 1 for C and internal functions, else 100. */
const defaultCost = (language: string): string =>
  language === "c" || language === "internal" ? "1" : "100";
const rowsDefault = "1000";

/**
 * The canonical decimal text of an unsigned numeric constant (`100.0` → `100`, `1e2` → `100`,
 * `.50` → `0.5`), or `undefined` when it is not a number or its exponent is out of range.
 */
export const canonicalDecimal = (text: string): string | undefined => {
  const match = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null || (match[1] === "" && (match[2] === undefined || match[2] === ""))) {
    return undefined;
  }
  const fraction = match[2] ?? "";
  const exponent = Number(match[3] ?? "0") - fraction.length;
  if (Math.abs(exponent) > 400) {
    return undefined;
  }
  const digits = `${match[1]}${fraction}`.replace(/^0+/, "");
  if (digits === "") {
    return "0";
  }
  if (exponent >= 0) {
    return digits + "0".repeat(exponent);
  }
  const point = digits.length + exponent;
  const whole = point > 0 ? digits.slice(0, point) : "0";
  const decimals = (point > 0 ? digits.slice(point) : "0".repeat(-point) + digits).replace(
    /0+$/,
    "",
  );
  return decimals === "" ? whole : `${whole}.${decimals}`;
};

/** The value of a function body: the string constant after `AS`, decoded (Decision 4). */
const bodyValue = (body: FunctionBody): string | undefined => {
  if (body.quoting === "dollar") {
    return body.text;
  }
  const source = body.quoting === "escape" ? `E'${body.text}'` : `'${body.text}'`;
  const result = Effect.runSync(Effect.result(stringConstant.decode({ offset: 0, source })));
  return Result.isSuccess(result) ? result.success.value : undefined;
};

/**
 * The tag a body is written with: the first of `$$`, `$function$`, `$function1$`, … whose first
 * occurrence in `body + delimiter` is at its end, so the body cannot close it early. The result
 * is the tag between the dollar signs (`""`, `"function"`, `"function1"`, …).
 */
export const dollarTagFor = (body: string): string => {
  for (let at = 0; ; at++) {
    const tag = at === 0 ? "" : at === 1 ? "function" : `function${at - 1}`;
    const delimiter = `$${tag}$`;
    if (`${body}${delimiter}`.indexOf(delimiter) === body.length) {
      return tag;
    }
  }
};

/**
 * The type value of the model: the column `dataType` shape without modifiers. An extension type
 * keeps its schema (ADR 0026 Decision 3).
 */
export const typeValue = (
  type: ColumnTypeReference | FunctionType,
  problems: FunctionProblem[],
): Properties => {
  if (isColumnTypeReference(type)) {
    // `database.ts` resolves a `%TYPE` reference before the model is built.
    problems.push({
      code: "InvalidDataType",
      message: `the type of ${type.table}.${type.column}%TYPE is not resolved here`,
    });
    return { name: type.column };
  }
  if (isSpecialType(type)) {
    return { name: type.name };
  }
  // A pseudo-type reaches here from a declaration of an external function only (Decision 5.6).
  if (isPseudoTypeName(type as TypeName)) {
    const dimensions = (type as TypeName).dimensions?.length ?? 0;
    return { name: type.name, ...(dimensions === 0 ? {} : { dimensions: 1 }) };
  }
  const data = toDataType(type as TypeName);
  if (Result.isFailure(data)) {
    problems.push({ code: "InvalidDataType", message: data.failure.message });
    return { name: type.name };
  }
  // PostgreSQL discards modifiers and array sizes: `varchar(10)[3][]` is `character varying[]`.
  return {
    ...(isUserDataType(data.success) ? { kind: data.success.kind } : {}),
    name: data.success.name,
    ...(data.success.schema === undefined ? {} : { schema: data.success.schema }),
    ...(data.success.dimensions === undefined ? {} : { dimensions: 1 }),
  };
};

const modeOf = (argument: FunctionArgument): "in" | "inout" | "out" | "variadic" =>
  argument.mode === "OUT"
    ? "out"
    : argument.mode === "INOUT" || argument.mode === "IN OUT"
      ? "inout"
      : argument.mode === "VARIADIC"
        ? "variadic"
        : "in";

const familyOne: ReadonlySet<string> = new Set([
  "anyarray",
  "anyelement",
  "anyenum",
  "anymultirange",
  "anynonarray",
  "anyrange",
]);
const familyTwo: ReadonlySet<string> = new Set([
  "anycompatible",
  "anycompatiblearray",
  "anycompatiblemultirange",
  "anycompatiblenonarray",
  "anycompatiblerange",
]);

/** The name of a pseudo-type value of the model, without array dimensions; else `undefined`. */
const pseudoName = (type: unknown): string | undefined =>
  isProperties(type) &&
  typeof type["name"] === "string" &&
  type["kind"] === undefined &&
  type["schema"] === undefined &&
  type["dimensions"] === undefined &&
  (pseudoTypes as readonly string[]).includes(type["name"])
    ? type["name"]
    : undefined;

const isPolymorphic = (name: string): boolean => familyOne.has(name) || familyTwo.has(name);

/** Why a result of type `result` cannot be deduced from `inputs` (`check_valid_polymorphic_signature`). */
export const polymorphicDetail = (result: string, inputs: readonly (string | undefined)[]) => {
  const has = (...names: readonly string[]) => inputs.some((name) => names.includes(name!));
  if (result === "anyrange" || result === "anymultirange") {
    return has("anyrange", "anymultirange")
      ? undefined
      : `A result of type ${result} requires at least one input of type anyrange or anymultirange.`;
  }
  if (result === "anycompatiblerange" || result === "anycompatiblemultirange") {
    return has("anycompatiblerange", "anycompatiblemultirange")
      ? undefined
      : `A result of type ${result} requires at least one input of type anycompatiblerange or anycompatiblemultirange.`;
  }
  if (familyOne.has(result)) {
    return inputs.some((name) => name !== undefined && familyOne.has(name))
      ? undefined
      : `A result of type ${result} requires at least one input of type anyelement, anyarray, anynonarray, anyenum, anyrange, or anymultirange.`;
  }
  if (familyTwo.has(result)) {
    return inputs.some((name) => name !== undefined && familyTwo.has(name))
      ? undefined
      : `A result of type ${result} requires at least one input of type anycompatible, anycompatiblearray, anycompatiblenonarray, anycompatiblerange, or anycompatiblemultirange.`;
  }
  return undefined;
};

/**
 * The rules of PostgreSQL 18 on pseudo-types in a signature (42P13 unless noted): `ProcedureCreate`
 * needs a polymorphic result to be deducible and an `internal` result to have an `internal`
 * input; the `sql` and `plpgsql` validators refuse the pseudo-types they cannot run.
 */
export const pseudoTypeProblems = (
  language: string,
  arguments_: readonly { readonly type: Properties }[],
  modes: readonly string[],
  returns: Properties,
  problems: FunctionProblem[],
): void => {
  const inputs = arguments_.flatMap((argument, at) =>
    modes[at] === "out" ? [] : [pseudoName(argument.type)],
  );
  const outputs = arguments_.flatMap((argument, at) =>
    modes[at] === "out" || modes[at] === "inout" ? [pseudoName(argument.type)] : [],
  );
  const result = isProperties(returns["type"]) ? pseudoName(returns["type"]) : undefined;
  for (const name of [result, ...outputs]) {
    if (name === undefined) {
      continue;
    }
    const detail = polymorphicDetail(name, inputs);
    if (detail !== undefined) {
      problems.push({
        code: "InvalidFunctionResult",
        message: `cannot determine result data type. ${detail}`,
      });
      return;
    }
    if (name === "internal" && !inputs.includes("internal")) {
      problems.push({
        code: "InvalidFunctionResult",
        message: `unsafe use of pseudo-type "internal". A result of type internal requires at least one input of type internal.`,
      });
      return;
    }
  }
  const allowedResults = (name: string) =>
    name === "record" || name === "void" || isPolymorphic(name);
  if (language === "sql") {
    if (result !== undefined && !allowedResults(result)) {
      problems.push({
        code: "InvalidFunctionResult",
        message: `SQL functions cannot return type ${result}`,
      });
      return;
    }
    const refused = inputs.find((name) => name !== undefined && !isPolymorphic(name));
    if (refused !== undefined) {
      problems.push({
        code: "InvalidFunctionArguments",
        message: `SQL functions cannot have arguments of type ${refused}`,
      });
    }
  } else if (language === "plpgsql") {
    if (
      result !== undefined &&
      result !== "trigger" &&
      result !== "event_trigger" &&
      !allowedResults(result)
    ) {
      // 0A000 feature_not_supported.
      problems.push({
        code: "IncompatibleChange",
        message: `PL/pgSQL functions cannot return type ${result}`,
      });
      return;
    }
    const refused = [...inputs, ...outputs].find(
      (name) => name !== undefined && name !== "record" && !isPolymorphic(name),
    );
    if (refused !== undefined) {
      problems.push({
        code: "IncompatibleChange",
        message: `PL/pgSQL functions cannot accept type ${refused}`,
      });
    }
  }
};

/** The `definition` and `signature` of a function declaration, with PostgreSQL's checks. */
export const functionModel = (statement: CreateFunction, bodyType?: Properties): FunctionModel => {
  const problems: FunctionProblem[] = [];
  const identity = relationIdentity(statement.schema, statement.name);
  const modes = statement.arguments.map(modeOf);
  const procedure = statement.kind === "procedure";
  const types = statement.arguments.map((argument) => typeValue(argument.type, problems));
  const signature = types.filter((_, at) => modes[at] !== "out");
  const outputs = types.filter((_, at) => modes[at] === "out" || modes[at] === "inout");
  let seenDefault = false;
  // PostgreSQL 18, `interpret_function_parameter_list`: 42P13, reported as `IncompatibleChange`.
  const lastInput = modes.findLastIndex((mode) => mode !== "out");
  modes.forEach((mode, at) => {
    if (mode !== "variadic") {
      return;
    }
    if (at !== lastInput) {
      problems.push({
        code: "IncompatibleChange",
        message: "VARIADIC parameter must be the last input parameter",
      });
    } else if (procedure && at < modes.length - 1) {
      // Only OUT arguments follow, which a procedure refuses (a function allows them).
      problems.push({
        code: "IncompatibleChange",
        message: "VARIADIC parameter must be the last parameter",
      });
    }
    // `anyarray` and `anycompatiblearray` stand for arrays of their element types.
    const arrayPseudo = ["anyarray", "anycompatiblearray"].includes(pseudoName(types[at]) ?? "");
    if (types[at]!["dimensions"] === undefined && !arrayPseudo) {
      problems.push({
        code: "IncompatibleChange",
        message: "VARIADIC parameter must be an array",
      });
    }
  });
  statement.arguments.forEach((argument, at) => {
    // A pure input does not conflict with a pure output of the same name.
    const isInput = (mode: string | undefined) => mode === "in" || mode === "variadic";
    if (
      argument.name !== undefined &&
      statement.arguments.some(
        (earlier, before) =>
          before < at &&
          earlier.name === argument.name &&
          !(isInput(modes[at]) && modes[before] === "out") &&
          !(isInput(modes[before]) && modes[at] === "out"),
      )
    ) {
      problems.push({
        code: "InvalidFunctionArguments",
        message: `parameter name ${JSON.stringify(argument.name)} used more than once`,
      });
    }
    if (modes[at] === "out") {
      if (argument.default !== undefined) {
        problems.push({
          code: "InvalidFunctionArguments",
          message: "only input parameters can have default values",
        });
      } else if (procedure && seenDefault) {
        problems.push({
          code: "InvalidFunctionArguments",
          message: "procedure OUT parameters cannot appear after one with a default value",
        });
      }
    } else if (argument.default !== undefined) {
      seenDefault = true;
    } else if (seenDefault) {
      problems.push({
        code: "InvalidFunctionArguments",
        message: "input parameters after one with a default value must also have defaults",
      });
    }
  });
  const arguments_ = statement.arguments.map((argument, at) => ({
    type: types[at]!,
    ...(modes[at] === "in" ? {} : { mode: modes[at]! }),
    ...(argument.name === undefined ? {} : { name: argument.name }),
    ...(argument.default === undefined
      ? {}
      : { default: argument.default.expression as unknown as SchemaValue }),
  }));
  const derived: Properties | undefined =
    outputs.length === 0 ? undefined : outputs.length === 1 ? outputs[0]! : { name: "record" };
  let returns: Properties;
  const written: FunctionResult | undefined = statement.returns;
  if (written?.kind === "table") {
    returns = {
      table: written.columns.map((column) => ({
        name: column.name,
        type: typeValue(column.type, problems),
      })),
    };
  } else if (written !== undefined) {
    const type = typeValue(written.type, problems);
    if (derived !== undefined && JSON.stringify(derived) !== JSON.stringify(type)) {
      problems.push({
        code: "InvalidFunctionResult",
        message: `function result type must be ${String(derived["name"])} because of OUT parameters`,
      });
    }
    returns = { type, ...(written.kind === "setof" ? { setOf: true } : {}) };
  } else {
    returns = { type: derived ?? { name: "void" } };
  }
  // A procedure has no result: its `returns` above only serves the pseudo-type checks.
  const definition: Properties = {};
  const settings = new Map<string, { name: string; value: SchemaValue }>();
  let language = "sql";
  let body: string | undefined = "";
  let returnBody: Expression | undefined;
  let atomicBody: readonly unknown[] | undefined;
  let cost: { readonly name: string; readonly value: string } | undefined;
  for (const option of statement.options) {
    switch (option._tag) {
      case "Language":
        language = option.name;
        break;
      case "Volatility":
        if (option.value !== "VOLATILE") {
          definition["volatility"] = option.value.toLowerCase();
        }
        break;
      case "Strictness":
        if (option.value !== "CALLED ON NULL INPUT") {
          definition["strict"] = true;
        }
        break;
      case "Security":
        if (option.value === "DEFINER") {
          definition["security"] = "definer";
        }
        break;
      case "Parallel":
        if (option.value !== "UNSAFE") {
          definition["parallel"] = option.value.toLowerCase();
        }
        break;
      case "Cost":
      case "Rows": {
        const name = option._tag.toUpperCase();
        const value = canonicalDecimal(option.value);
        if (value === undefined || value === "0") {
          problems.push({
            code: "InvalidFunctionOptions",
            message: `${name} must be positive`,
          });
        } else if (option._tag === "Cost") {
          cost = { name, value };
        } else if (value !== rowsDefault) {
          definition["rows"] = value;
        }
        break;
      }
      case "Set":
      case "SetFromCurrent": {
        const entry = settingEntry(option);
        if ("message" in entry) {
          problems.push({ code: entry.code, message: entry.message });
          break;
        }
        // A later `SET` of the same name replaces the earlier one in place; names match any case.
        settings.set(entry.key, {
          name: settings.get(entry.key)?.name ?? entry.name,
          value: entry.value,
        });
        break;
      }
      case "Window":
        definition["window"] = true;
        break;
      case "Transform":
        // The written types; `database.ts` replaces them by the resolved ones (ADR 0073 Decision 6.7).
        definition["postgresql:transforms"] = option.types.map((type) => typeValue(type, problems));
        break;
      case "Leakproof":
        if (option.value) {
          definition["leakproof"] = true;
        }
        break;
      case "Support": {
        const { name, schema } = relationIdentity(option.schema, option.name);
        definition["support"] = { name, schema: schema! };
        break;
      }
      case "Return":
        returnBody = option.expression;
        body = undefined;
        break;
      case "AtomicBody":
        atomicBody = option.statements;
        body = undefined;
        break;
      case "As": {
        const value = bodyValue(option.body);
        if (value === undefined) {
          problems.push({
            code: "InvalidFunctionBody",
            message: "the body is not a valid string constant",
          });
        } else {
          body = value;
        }
        // The second string of the C form: `body` is the object file.
        if (option.linkSymbol !== undefined) {
          const link = bodyValue(option.linkSymbol);
          if (link === undefined) {
            problems.push({
              code: "InvalidFunctionBody",
              message: "the link symbol is not a valid string constant",
            });
          } else if (link !== identity.name) {
            // A link equal to the function name is PostgreSQL's default (the one-string form).
            definition["linkSymbol"] = link;
          }
        }
        break;
      }
    }
  }
  // The default cost is that of the language (`procost`): 1 for C and internal, else 100.
  if (cost !== undefined && cost.value !== defaultCost(language)) {
    definition["cost"] = cost.value;
  }
  // A declaration, a drop and a comment target carry no language: only a created function is checked.
  const created = statement.options.some(
    (option) =>
      option._tag === "Language" || option._tag === "Return" || option._tag === "AtomicBody",
  );
  if (created) {
    pseudoTypeProblems(language, arguments_, modes, returns, problems);
  }
  if (created && language === "internal" && body !== undefined && body !== "") {
    // PostgreSQL 18 `fmgr_internal_validator`: the body names a built-in function (42883).
    if (!builtinInternalNameSet().has(body)) {
      problems.push({
        code: "UndeclaredFunction",
        message: `there is no built-in function named ${JSON.stringify(body)}`,
      });
    }
  }
  if (settings.size > 0) {
    definition["set"] = Object.fromEntries(
      [...settings.values()].map((item) => [item.name, item.value]),
    );
  }
  // The body is last, after the optional keys: text, or a SQL-standard `RETURN` expression with
  // the type it was given (absent when untyped).
  return {
    function: {
      definition: {
        arguments: arguments_,
        ...(procedure ? { kind: "procedure" } : {}),
        language,
        ...(procedure ? {} : { returns }),
        ...definition,
        ...(atomicBody !== undefined
          ? { atomicBody: atomicBody as unknown as SchemaValue }
          : returnBody === undefined
            ? { body: body ?? "" }
            : {
                returnBody: returnBody as unknown as SchemaValue,
                ...(bodyType === undefined ? {} : { returnBodyType: bodyType }),
              }),
      },
      identity,
      name: identity.name,
      signature,
    },
    problems,
  };
};

/**
 * The column references of a `RETURN` body that name no parameter: PostgreSQL 18 resolves a name
 * of a body against the parameters, qualified or not by the function name (42703). Subqueries have
 * their own scope and are not read.
 */
export const undeclaredBodyColumns = (
  body: unknown,
  parameters: ReadonlySet<string>,
  functionName: string,
): readonly string[] => {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isRecord(value) && value["_tag"] !== "Query" && value["_tag"] !== "SelectCore") {
      if (value["_tag"] === "ColumnReference" && typeof value["column"] === "string") {
        const qualifier = value["table"];
        if (
          value["schema"] !== undefined ||
          (qualifier !== undefined && qualifier !== functionName) ||
          !parameters.has(value["column"])
        ) {
          found.push(
            [value["schema"], qualifier, value["column"]]
              .filter((part) => part !== undefined)
              .join("."),
          );
        }
      }
      Object.values(value).forEach(visit);
    }
  };
  visit(body);
  return found;
};

// From the model back to the AST.

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const definitionKeys: readonly string[] = [
  "arguments",
  "atomicBody",
  "body",
  "cost",
  "kind",
  "language",
  "leakproof",
  "linkSymbol",
  memberOfKey,
  ownerOption,
  "parallel",
  "postgresql:transforms",
  "returnBody",
  "returnBodyType",
  "returns",
  "rows",
  "security",
  "set",
  "strict",
  "support",
  "volatility",
  "window",
];

/** A built-in setting is written in lower case, as pg_dump does; matching ignores case. */
const writtenName = (name: string): string => (name.includes(".") ? name : name.toLowerCase());

/** The type-name AST of a model type value, or `undefined` for a type outside the subset. */
export const typeSyntax = (value: unknown): FunctionType | undefined => {
  if (
    isRecord(value) &&
    typeof value["name"] === "string" &&
    isSpecialType(value as { readonly name: string })
  ) {
    return Object.keys(value).length === 1 ? ({ name: value["name"] } as FunctionType) : undefined;
  }
  // A pseudo-type of an external function: no schema, no kind, at most one array dimension.
  if (
    isRecord(value) &&
    typeof value["name"] === "string" &&
    (pseudoTypes as readonly string[]).includes(value["name"]) &&
    Object.keys(value).every((key) => key === "name" || (key === "dimensions" && value[key] === 1))
  ) {
    return {
      name: value["name"],
      ...(value["dimensions"] === undefined ? {} : { dimensions: [{}] }),
    } as FunctionType;
  }
  const type = fromDataType(value);
  return Result.isSuccess(type) ? type.success : undefined;
};

/**
 * The `CREATE FUNCTION` of a function model, in pg_dump's clause order with a qualified name. A
 * catalog, an undeclared namespace or a definition the subset cannot write fail with
 * `EncodeError`.
 */
export const functionSyntax = (
  fn: DatabaseFunction,
  declared: ReadonlySet<string>,
): Effect.Effect<CreateFunction, EncodeError> =>
  Effect.gen(function* () {
    const identity: unknown = fn.identity;
    if (
      !isRecord(identity) ||
      identity["catalog"] !== undefined ||
      typeof identity["schema"] !== "string" ||
      identity["name"] !== fn.name ||
      typeof fn.name !== "string"
    ) {
      return yield* refuse(
        "Database model contains a function identity unsupported by PostgreSQL: no catalog, a schema and a name equal to the function name",
      );
    }
    const label = `${identity["schema"]}.${fn.name}`;
    if (!declared.has(identity["schema"])) {
      return yield* refuse(`Function ${label} is in an undeclared namespace ${identity["schema"]}`);
    }
    const definition: unknown = fn.definition;
    if (!isRecord(definition)) {
      return yield* refuse(`Function ${label} has a malformed definition`);
    }
    const unknown = Object.keys(definition).filter((key) => !definitionKeys.includes(key));
    if (unknown.length) {
      return yield* refuse(
        `Function ${label} has definition properties unsupported by PostgreSQL: ${unknown.join(", ")}`,
      );
    }
    const language = definition["language"];
    if (typeof language !== "string" || language === "") {
      return yield* refuse(`Function ${label} has an unsupported language`);
    }
    const returnBody = definition["returnBody"];
    const atomicBody = definition["atomicBody"];
    if (returnBody !== undefined && atomicBody !== undefined) {
      return yield* refuse(`Function ${label} has two SQL-standard bodies`);
    }
    if (atomicBody !== undefined && !Array.isArray(atomicBody)) {
      return yield* refuse(`Function ${label} has a malformed BEGIN ATOMIC body`);
    }
    if (
      returnBody === undefined && atomicBody === undefined
        ? typeof definition["body"] !== "string"
        : "body" in definition
    ) {
      return yield* refuse(`Function ${label} has a non-text body`);
    }
    const body = typeof definition["body"] === "string" ? definition["body"] : "";
    const rawArguments = definition["arguments"];
    if (!Array.isArray(rawArguments)) {
      return yield* refuse(`Function ${label} has malformed arguments`);
    }
    const args: FunctionArgument[] = [];
    for (const raw of rawArguments as unknown[]) {
      if (
        !isRecord(raw) ||
        Object.keys(raw).some((key) => !["default", "mode", "name", "type"].includes(key)) ||
        (raw["mode"] !== undefined &&
          raw["mode"] !== "out" &&
          raw["mode"] !== "inout" &&
          raw["mode"] !== "variadic") ||
        (raw["name"] !== undefined && typeof raw["name"] !== "string")
      ) {
        return yield* refuse(`Function ${label} has a malformed argument`);
      }
      const type = typeSyntax(raw["type"]);
      if (type === undefined) {
        return yield* refuse(`Function ${label} has an argument with an unsupported type`);
      }
      args.push({
        ...(raw["default"] === undefined
          ? {}
          : {
              default: {
                expression: raw["default"] as Expression,
                operator: "DEFAULT" as const,
              },
            }),
        ...(raw["mode"] === undefined
          ? {}
          : {
              mode:
                raw["mode"] === "out"
                  ? ("OUT" as const)
                  : raw["mode"] === "variadic"
                    ? ("VARIADIC" as const)
                    : ("INOUT" as const),
            }),
        ...(raw["name"] === undefined ? {} : { name: raw["name"] as string }),
        type: type as TypeName,
      });
    }
    const kind = definition["kind"];
    if (kind !== undefined && kind !== "procedure") {
      return yield* refuse(`Function ${label} has an unsupported routine kind`);
    }
    const procedure = kind === "procedure";
    if (
      procedure &&
      [
        "cost",
        "leakproof",
        "parallel",
        "returns",
        "rows",
        "strict",
        "support",
        "volatility",
        "window",
      ].some((key) => key in definition)
    ) {
      return yield* refuse(
        `Procedure ${label} has attributes that PostgreSQL refuses in a procedure`,
      );
    }
    const rawReturns = definition["returns"];
    let returns: FunctionResult | undefined;
    if (procedure) {
      returns = undefined;
    } else if (isRecord(rawReturns) && Array.isArray(rawReturns["table"])) {
      const columns: { name: string; type: TypeName }[] = [];
      for (const column of rawReturns["table"] as unknown[]) {
        const type = isRecord(column) ? typeSyntax(column["type"]) : undefined;
        if (
          !isRecord(column) ||
          typeof column["name"] !== "string" ||
          type === undefined ||
          isSpecialType(type)
        ) {
          return yield* refuse(`Function ${label} has a malformed result column`);
        }
        columns.push({ name: column["name"], type: type as TypeName });
      }
      returns = { columns, kind: "table" };
    } else if (isRecord(rawReturns)) {
      const type = typeSyntax(rawReturns["type"]);
      if (
        type === undefined ||
        (rawReturns["setOf"] !== undefined && rawReturns["setOf"] !== true)
      ) {
        return yield* refuse(`Function ${label} has a malformed result`);
      }
      returns = { kind: rawReturns["setOf"] === true ? "setof" : "type", type };
    } else {
      return yield* refuse(`Function ${label} has no result`);
    }
    const options: FunctionOption[] = [{ _tag: "Language", name: language, quoted: false }];
    const transforms = definition["postgresql:transforms"];
    if (transforms !== undefined) {
      const types = Array.isArray(transforms) ? transforms.map(typeSyntax) : [];
      if (
        !Array.isArray(transforms) ||
        transforms.length === 0 ||
        types.some((type) => type === undefined || isSpecialType(type))
      ) {
        return yield* refuse(`Function ${label} has a malformed transform list`);
      }
      options.push({ _tag: "Transform", types: types as TypeName[] });
    }
    if (definition["window"] !== undefined) {
      if (definition["window"] !== true) {
        return yield* refuse(`Function ${label} has a window value other than true`);
      }
      options.push({ _tag: "Window" });
    }
    const volatility = definition["volatility"];
    if (volatility !== undefined) {
      if (volatility !== "immutable" && volatility !== "stable") {
        return yield* refuse(`Function ${label} has an unsupported volatility`);
      }
      options.push({
        _tag: "Volatility",
        value: volatility === "stable" ? "STABLE" : "IMMUTABLE",
      });
    }
    const parallel = definition["parallel"];
    if (parallel !== undefined) {
      if (parallel !== "safe" && parallel !== "restricted") {
        return yield* refuse(`Function ${label} has an unsupported parallel safety`);
      }
      options.push({
        _tag: "Parallel",
        value: parallel === "safe" ? "SAFE" : "RESTRICTED",
      });
    }
    if (definition["strict"] !== undefined) {
      if (definition["strict"] !== true) {
        return yield* refuse(`Function ${label} has a strict value other than true`);
      }
      options.push({ _tag: "Strictness", value: "STRICT" });
    }
    if (definition["security"] !== undefined) {
      if (definition["security"] !== "definer") {
        return yield* refuse(`Function ${label} has an unsupported security value`);
      }
      options.push({ _tag: "Security", external: false, value: "DEFINER" });
    }
    if (definition["leakproof"] !== undefined) {
      if (definition["leakproof"] !== true) {
        return yield* refuse(`Function ${label} has a leakproof value other than true`);
      }
      options.push({ _tag: "Leakproof", value: true });
    }
    for (const [key, tag] of [
      ["cost", "Cost"],
      ["rows", "Rows"],
    ] as const) {
      const value = definition[key];
      if (value !== undefined) {
        if (typeof value !== "string" || canonicalDecimal(value) !== value) {
          return yield* refuse(`Function ${label} has a ${key} that is not a canonical decimal`);
        }
        options.push({ _tag: tag, value });
      }
    }
    const support = definition["support"];
    if (support !== undefined) {
      if (
        !isRecord(support) ||
        Object.keys(support).length !== 2 ||
        typeof support["name"] !== "string" ||
        typeof support["schema"] !== "string"
      ) {
        return yield* refuse(`Function ${label} has an unsupported support function`);
      }
      options.push({ _tag: "Support", name: support["name"], schema: support["schema"] });
    }
    const configuration = definition["set"];
    if (configuration !== undefined) {
      if (!isRecord(configuration) || Object.keys(configuration).length === 0) {
        return yield* refuse(`Function ${label} has an unsupported configuration`);
      }
      for (const [name, value] of Object.entries(configuration)) {
        const found = resolveSetting(name);
        if ("message" in found || found.name !== name) {
          return yield* refuse(`Function ${label} sets ${name}, which PostgreSQL does not accept`);
        }
        if (isRecord(value) && Object.keys(value).length === 1 && value["fromCurrent"] === true) {
          options.push({ _tag: "SetFromCurrent", name: writtenName(name) });
          continue;
        }
        const elements = typeof value === "string" ? settingElements(name, value) : [];
        const quoting = listSettings.get(name)?.quote === true;
        const values = elements.map((element): FunctionSettingValue => {
          if (!element.quoted && isCanonicalSettingNumber(element.value)) {
            return { kind: "number", value: element.value };
          }
          return {
            kind: quoting && element.value !== "" ? "identifier" : "string",
            value: element.value,
          };
        });
        const text = settingText(name, values);
        if (elements.length === 0 || !("text" in text) || text.text !== value) {
          return yield* refuse(`Function ${label} has an unsupported configuration`);
        }
        options.push({ _tag: "Set", name: writtenName(name), operator: "TO", values });
      }
    }
    const linkSymbol = definition["linkSymbol"];
    if (linkSymbol !== undefined && (typeof linkSymbol !== "string" || language !== "c")) {
      return yield* refuse(`Function ${label} has a link symbol outside a C function`);
    }
    options.push(
      atomicBody !== undefined
        ? { _tag: "AtomicBody", statements: atomicBody as readonly AtomicStatement[] }
        : returnBody === undefined
          ? {
              _tag: "As",
              body: { quoting: "dollar", tag: dollarTagFor(body), text: body },
              ...(linkSymbol === undefined
                ? {}
                : {
                    linkSymbol: {
                      quoting: "dollar",
                      tag: dollarTagFor(linkSymbol),
                      text: linkSymbol,
                    },
                  }),
            }
          : { _tag: "Return", expression: returnBody as Expression },
    );
    return {
      _tag: "CreateFunction",
      arguments: args,
      ...(procedure ? { kind: "procedure" as const } : {}),
      name: fn.name,
      options,
      orReplace: false,
      ...(returns === undefined ? {} : { returns }),
      schema: identity["schema"],
    };
  });

/** The `ALTER … OWNER TO` that follows the creation of a routine with a recorded owner. */
export const functionOwner = (fn: DatabaseFunction): readonly AlterFunctionOwner[] => {
  const role = fn.definition[ownerOption];
  return typeof role === "string"
    ? [
        {
          _tag: "AlterFunctionOwner",
          // `functionSyntax` has refused the types that cannot be written.
          arguments: fn.signature.map((value) => ({ type: typeSyntax(value) as TypeName })),
          name: fn.name,
          role,
          routine: isProcedure(fn) ? "PROCEDURE" : "FUNCTION",
          schema: fn.identity.schema!,
        },
      ]
    : [];
};

/**
 * The node of a routine's SQL-standard body, the one place that tells the two forms apart: the
 * `RETURN` expression, or the list of statements of `BEGIN ATOMIC` (an empty list for an empty
 * body). `undefined` for a string body. Dependencies, renames and the diff read bodies here.
 */
export const sqlBody = (fn: DatabaseFunction): unknown =>
  fn.definition["returnBody"] ?? fn.definition["atomicBody"];

/** The routine with `node`, a rewrite of {@link sqlBody}, stored back under the same key. */
export const withSqlBody = (fn: DatabaseFunction, node: unknown): DatabaseFunction => ({
  ...fn,
  definition: {
    ...fn.definition,
    [fn.definition["atomicBody"] === undefined ? "returnBody" : "atomicBody"]: node as SchemaValue,
  },
});

/** The key of the functions an expression calls, in `schema.name` form, in document order. */
const calledNames = (node: unknown): readonly string[] => {
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isRecord(value)) {
      // A call without a schema is a built-in: resolved calls are qualified (Decision 5).
      if (
        value["_tag"] === "FunctionCall" &&
        typeof value["name"] === "string" &&
        typeof value["schema"] === "string"
      ) {
        found.push(JSON.stringify([value["schema"], value["name"]]));
      }
      Object.values(value).forEach(visit);
    }
  };
  visit(node);
  return found;
};

/** The definition keys of the support functions of an aggregate. */
const aggregateSupportKeys = [
  "combinefunc",
  "deserialfunc",
  "finalfunc",
  "mfinalfunc",
  "minvfunc",
  "msfunc",
  "serialfunc",
  "sfunc",
] as const;

/** The name keys of the support functions an aggregate names, as `calledNames` keys them. */
const aggregateSupportNames = (fn: DatabaseFunction): string[] =>
  aggregateSupportKeys.flatMap((key) => {
    const written = fn.definition[key];
    return isProperties(written)
      ? [JSON.stringify([written["schema"] ?? null, written["name"]])]
      : [];
  });

/**
 * The keys of the functions that must be created after the tables and views and dropped before
 * them: those whose `RETURN` body reads a relation, those that call one of them in their body or an
 * argument default, and the aggregates that name one of them as a support function. Created in this
 * order, a body finds what it reads (PostgreSQL resolves it when the function is created).
 */
export const lateFunctionKeys = (functions: readonly DatabaseFunction[]): ReadonlySet<string> => {
  const calls = new Map(
    functions.map((fn) => {
      const args: unknown = fn.definition["arguments"];
      const defaults = Array.isArray(args)
        ? args.map((argument) => (isRecord(argument) ? argument["default"] : undefined))
        : [];
      const names = isAggregate(fn)
        ? [...calledNames([defaults, sqlBody(fn)]), ...aggregateSupportNames(fn)]
        : calledNames([defaults, sqlBody(fn)]);
      return [fn, new Set(names)] as const;
    }),
  );
  const late = new Set(
    functions.filter((fn) => queryRelations(sqlBody(fn)).length > 0).map(functionKey),
  );
  for (let grown = true; grown;) {
    grown = false;
    for (const fn of functions) {
      if (
        !late.has(functionKey(fn)) &&
        functions.some(
          (callee) =>
            late.has(functionKey(callee)) &&
            calls.get(fn)!.has(JSON.stringify([callee.identity.schema ?? null, callee.name])),
        )
      ) {
        late.add(functionKey(fn));
        grown = true;
      }
    }
  }
  return late;
};

/**
 * The functions in declaration order, each after the functions its argument defaults and its
 * `RETURN` body call (any overload of the called name) and, for a routine in a declared language, the
 * functions that language names, or `undefined` when those calls are circular.
 */
export const orderFunctions = (
  functions: readonly DatabaseFunction[],
  /** The function names (`JSON.stringify([schema, name])`) each declared language names: a routine in it follows them. */
  languageFunctions: ReadonlyMap<string, readonly string[]> = new Map(),
): readonly DatabaseFunction[] | undefined => {
  const byName = new Map<string, DatabaseFunction[]>();
  for (const fn of callableFunctions(functions)) {
    const name = JSON.stringify([fn.identity.schema ?? null, fn.name]);
    byName.set(name, [...(byName.get(name) ?? []), fn]);
  }
  const state = new Map<DatabaseFunction, "done" | "visiting">();
  const ordered: DatabaseFunction[] = [];
  let circular = false;
  const visit = (fn: DatabaseFunction): void => {
    if (state.get(fn) === "done") {
      return;
    }
    if (state.get(fn) === "visiting") {
      circular = true;
      return;
    }
    state.set(fn, "visiting");
    const args = fn.definition["arguments"];
    const defaults = [
      ...(Array.isArray(args)
        ? args.map((argument) => (isRecord(argument) ? argument["default"] : undefined))
        : []),
      sqlBody(fn),
    ];
    // A `SUPPORT` function is created first, as a called one is.
    const support: unknown = fn.definition["support"];
    const supportName = isProperties(support)
      ? [JSON.stringify([support["schema"], support["name"]])]
      : [];
    // An aggregate follows the support functions it names (Decision 9), whatever their arguments.
    const aggregateNames = isAggregate(fn) ? aggregateSupportNames(fn) : [];
    const language = fn.definition["language"];
    const languageNames =
      typeof language === "string" ? (languageFunctions.get(language) ?? []) : [];
    for (const name of new Set([
      ...calledNames(defaults),
      ...supportName,
      ...aggregateNames,
      ...languageNames,
    ])) {
      for (const callee of byName.get(name) ?? []) {
        if (functionKey(callee) !== functionKey(fn)) {
          visit(callee);
        }
      }
    }
    state.set(fn, "done");
    ordered.push(fn);
  };
  functions.forEach(visit);
  return circular ? undefined : ordered;
};

// Naming a routine in `ALTER` and `DROP` (ADR 0061 Decision 7.1).

/** The word of the statement: which kinds of routine it reaches. */
export type RoutineWant = "AGGREGATE" | "FUNCTION" | "PROCEDURE" | "ROUTINE";

/** `[schema.]name` with an optional argument list, as `ALTER` and `DROP` write a routine. */
export interface RoutineName {
  /** Absent when no list is written; present, possibly empty, when it is. */
  readonly arguments?: readonly {
    readonly mode?: FunctionArgument["mode"];
    readonly type: FunctionType;
  }[];
  readonly name: string;
  readonly schema?: string;
  /** The signature of an aggregate, which `AGGREGATE` always has. */
  readonly signature?: AggregateSignature;
}

/**
 * The input types of an aggregate signature, as PostgreSQL's `makeOrderedSetArgs` takes them: the
 * direct arguments then the aggregated ones, except that a `VARIADIC` direct argument stands for
 * the one `VARIADIC` aggregated argument of the same type. `OUT` arguments are refused.
 */
export const aggregateInputs = (
  signature: AggregateSignature,
): { readonly inputs: readonly AggregateArgument[] } | { readonly problem: string } => {
  const { direct } = signature;
  const aggregated = signature.ordered ?? [];
  const inputs =
    signature.ordered !== undefined && direct.at(-1)?.mode === "VARIADIC"
      ? aggregated.length === 1 &&
        aggregated[0]!.mode === "VARIADIC" &&
        JSON.stringify(aggregated[0]!.type) === JSON.stringify(direct.at(-1)!.type)
        ? direct
        : undefined
      : [...direct, ...aggregated];
  if (inputs === undefined) {
    return {
      problem:
        "an ordered-set aggregate with a VARIADIC direct argument must have one VARIADIC aggregated argument of the same data type",
    };
  }
  return inputs.some((argument) => ["OUT", "INOUT", "IN OUT"].includes(argument.mode ?? ""))
    ? { problem: "aggregates cannot have output arguments" }
    : { inputs };
};

/** Why a name resolves to no routine: the diagnostic code and PostgreSQL's reason. */
export interface RoutineProblem {
  readonly code: string;
  /** The key of the missing routine, when that is what is missing. */
  readonly missing?: string;
  readonly reason: string;
}

/** The routine a name resolves to, or why it does not. */
export type RoutineLookup =
  | { readonly found: DatabaseFunction; readonly key: string }
  | { readonly problem: RoutineProblem };

const nounOf = (want: RoutineWant): string => want.toLowerCase();

/** What PostgreSQL calls a missing routine: a procedure, or a function for any other word. */
const missingNounOf = (want: RoutineWant): string =>
  want === "PROCEDURE" ? "procedure" : "function";

/**
 * The routine `name` denotes among `functions` (by key), as PostgreSQL's `LookupFuncWithArgs` does
 * (checked on 18.7). With an argument list the input types decide: `OUT` arguments are left out,
 * and argument names and the other modes are not read. A procedure is not a function and a
 * routine of another kind than `want` is `WrongObjectKind` (42809); an aggregate is found by
 * `FUNCTION` too, as PostgreSQL does, and the statement refuses it when it must. Without a list
 * only the routines of the wanted kind count, and the name must be unique among them: none is
 * `UndeclaredFunction` (42883), several are `AmbiguousFunctionCall` (42725). A missing routine is
 * `UndeclaredFunction`. `AGGREGATE` is looked up by its `signature`: the input types decide.
 */
export const resolveRoutine = (
  functions: ReadonlyMap<string, DatabaseFunction>,
  name: RoutineName,
  want: RoutineWant,
): RoutineLookup => {
  const noun = nounOf(want);
  const identity = relationIdentity(name.schema, name.name);
  const written = `${identity.schema}.${identity.name}`;
  let listed: NonNullable<RoutineName["arguments"]> = name.arguments ?? [];
  if (want === "AGGREGATE") {
    const found = name.signature === undefined ? undefined : aggregateInputs(name.signature);
    if (found === undefined || "problem" in found) {
      return {
        problem: {
          code: "IncompatibleChange",
          reason: found === undefined ? "an aggregate is named by its signature" : found.problem,
        },
      };
    }
    listed = found.inputs;
  } else if (name.arguments === undefined) {
    const named = [...functions.entries()].filter(
      ([, fn]) =>
        fn.identity.schema === identity.schema &&
        fn.name === identity.name &&
        (want === "ROUTINE" || isProcedure(fn) === (want === "PROCEDURE")),
    );
    if (named.length === 0) {
      return {
        problem: {
          code: "UndeclaredFunction",
          reason: `could not find a ${missingNounOf(want)} named ${JSON.stringify(written)}, or no earlier statement declares it`,
        },
      };
    }
    if (named.length > 1) {
      return {
        problem: {
          code: "AmbiguousFunctionCall",
          reason: `${noun} name ${JSON.stringify(written)} is not unique; specify the argument list to select the ${noun} unambiguously`,
        },
      };
    }
    return { found: named[0]![1], key: named[0]![0] };
  }
  // The same model as a declaration, so that the signature is the one the entry has.
  const { function: wanted, problems } = functionModel({
    _tag: "CreateFunction",
    arguments: listed.map(({ mode, type }) => ({
      type: type as TypeName,
      ...(mode === "OUT" ? { mode } : {}),
    })),
    name: name.name,
    options: [],
    orReplace: false,
    ...(name.schema === undefined ? {} : { schema: name.schema }),
  });
  if (problems.length > 0) {
    return { problem: { code: problems[0]!.code, reason: problems[0]!.message } };
  }
  const key = functionKey(wanted);
  const found = functions.get(key);
  if (found === undefined) {
    const label =
      name.signature?.star === true
        ? functionLabel(wanted).replace(/\(\)$/, "(*)")
        : functionLabel(wanted);
    return {
      problem: {
        code: "UndeclaredFunction",
        missing: JSON.stringify(["function", key]),
        reason: `${want === "AGGREGATE" ? "aggregate" : missingNounOf(want)} ${label} does not exist, or no earlier statement declares it`,
      },
    };
  }
  if (want === "AGGREGATE") {
    return isAggregate(found)
      ? { found, key }
      : {
          problem: {
            code: "WrongObjectKind",
            reason: `function ${functionLabel(found)} is not an aggregate`,
          },
        };
  }
  if (
    want !== "ROUTINE" &&
    (want === "FUNCTION" ? isProcedure(found) : isProcedure(found) !== (want === "PROCEDURE"))
  ) {
    return {
      problem: {
        code: "WrongObjectKind",
        reason: `${functionLabel(found)} is not a ${noun}`,
      },
    };
  }
  return { found, key };
};
