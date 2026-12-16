import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { functionKey, schemaValueEqual } from "@uncutsql/core";
import type { DatabaseFunction, SchemaValue } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { pseudoTypes } from "../codecs/builtin-type-names.ts";
import { isColumnTypeReference } from "../codecs/create-function.ts";
import type {
  ColumnTypeReference,
  CreateFunction,
  FunctionArgument,
  FunctionOption,
  FunctionResult,
  FunctionType,
} from "../codecs/create-function.ts";
import type { Expression } from "../codecs/expression/types.ts";
import { isPseudoTypeName, isUserTypeName } from "../codecs/type-name.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { stringConstant } from "../lexer/strings.ts";
import type { FunctionBody } from "../lexer/strings.ts";
import type { ResultColumns } from "./builtin-functions.ts";
import { fromDataType, isUserDataType, toDataType } from "./data-type.ts";
import { relationIdentity } from "./identity.ts";
import { queryRelations } from "./views.ts";

/*
 * Functions of ADR 0023 Decisions 1, 3 and 4: the model of `CREATE [OR REPLACE] FUNCTION` and the
 * statement that writes it back. Bodies are opaque text and are never analyzed.
 */

export type Properties = { [key: string]: SchemaValue };

export const isProperties = (value: unknown): value is Properties =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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
  return {
    ...(outputs.length >= 2 ? { columns: outputs } : {}),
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
 * different result, different input argument names, or an input argument that loses its default.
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

/** A problem PostgreSQL reports at creation; `code` is the diagnostic code. */
interface FunctionProblem {
  readonly code: string;
  readonly message: string;
}

/** What `toDatabaseSchema` makes of a `CREATE FUNCTION`. */
export interface FunctionModel {
  readonly function: DatabaseFunction;
  readonly problems: readonly FunctionProblem[];
}

const specialTypes: readonly string[] = ["record", "trigger", "void"];

/** Whether `type` is `record`, `trigger` or `void`, and not an enum of such a name. */
export const isSpecialType = (type: { readonly name: string }): boolean =>
  specialTypes.includes(type.name) && !isUserTypeName(type) && !isUserDataType(type);

const costDefault = "100";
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
const typeValue = (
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

/** The `definition` and `signature` of a function declaration, with PostgreSQL's checks. */
export const functionModel = (statement: CreateFunction, bodyType?: Properties): FunctionModel => {
  const problems: FunctionProblem[] = [];
  const identity = relationIdentity(statement.schema, statement.name);
  const modes = statement.arguments.map(modeOf);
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
    }
    if (types[at]!["dimensions"] === undefined) {
      problems.push({
        code: "IncompatibleChange",
        message: "VARIADIC parameter must be an array",
      });
    }
  });
  statement.arguments.forEach((argument, at) => {
    if (modes[at] === "out") {
      if (argument.default !== undefined) {
        problems.push({
          code: "InvalidFunctionArguments",
          message: "only input parameters can have default values",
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
  const definition: Properties = {};
  let language = "sql";
  let body: string | undefined = "";
  let returnBody: Expression | undefined;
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
        } else if (value !== (option._tag === "Cost" ? costDefault : rowsDefault)) {
          definition[option._tag.toLowerCase()] = value;
        }
        break;
      }
      case "SetSearchPath":
        definition["configuration"] = {
          search_path: option.values.map((item) => item.value),
        };
        break;
      case "Return":
        returnBody = option.expression;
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
        break;
      }
    }
  }
  // The body is last, after the optional keys: text, or a SQL-standard `RETURN` expression with
  // the type it was given (absent when untyped).
  return {
    function: {
      definition: {
        arguments: arguments_,
        language,
        returns,
        ...definition,
        ...(returnBody === undefined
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
  "body",
  "configuration",
  "cost",
  "language",
  "parallel",
  "returnBody",
  "returnBodyType",
  "returns",
  "rows",
  "security",
  "strict",
  "volatility",
];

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
    if (language !== "sql" && language !== "plpgsql") {
      return yield* refuse(`Function ${label} has an unsupported language`);
    }
    const returnBody = definition["returnBody"];
    if (returnBody === undefined ? typeof definition["body"] !== "string" : "body" in definition) {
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
      if (type === undefined || isSpecialType(type)) {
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
    const rawReturns = definition["returns"];
    let returns: FunctionResult;
    if (isRecord(rawReturns) && Array.isArray(rawReturns["table"])) {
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
    const configuration = definition["configuration"];
    if (configuration !== undefined) {
      const path = isRecord(configuration) ? configuration["search_path"] : undefined;
      if (
        !isRecord(configuration) ||
        Object.keys(configuration).length !== 1 ||
        !Array.isArray(path) ||
        path.length === 0 ||
        !path.every((item) => typeof item === "string")
      ) {
        return yield* refuse(`Function ${label} has an unsupported configuration`);
      }
      options.push({
        _tag: "SetSearchPath",
        operator: "TO",
        values: (path as string[]).map((value) => ({
          kind: value === "" ? ("string" as const) : ("identifier" as const),
          value,
        })),
      });
    }
    options.push(
      returnBody === undefined
        ? { _tag: "As", body: { quoting: "dollar", tag: dollarTagFor(body), text: body } }
        : { _tag: "Return", expression: returnBody as Expression },
    );
    return {
      _tag: "CreateFunction",
      arguments: args,
      name: fn.name,
      options,
      orReplace: false,
      returns,
      schema: identity["schema"],
    };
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

/**
 * The keys of the functions that must be created after the tables and views and dropped before
 * them: those whose `RETURN` body reads a relation, and those that call one of them in their body
 * or an argument default. Created in this order, a body finds what it reads (PostgreSQL resolves it
 * when the function is created).
 */
export const lateFunctionKeys = (functions: readonly DatabaseFunction[]): ReadonlySet<string> => {
  const calls = new Map(
    functions.map((fn) => {
      const args: unknown = fn.definition["arguments"];
      const defaults = Array.isArray(args)
        ? args.map((argument) => (isRecord(argument) ? argument["default"] : undefined))
        : [];
      return [fn, new Set(calledNames([defaults, fn.definition["returnBody"]]))] as const;
    }),
  );
  const late = new Set(
    functions
      .filter((fn) => queryRelations(fn.definition["returnBody"]).length > 0)
      .map(functionKey),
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
 * `RETURN` body call (any
 * overload of the called name), or `undefined` when those calls are circular.
 */
export const orderFunctions = (
  functions: readonly DatabaseFunction[],
): readonly DatabaseFunction[] | undefined => {
  const byName = new Map<string, DatabaseFunction[]>();
  for (const fn of functions) {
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
      fn.definition["returnBody"],
    ];
    for (const name of new Set(calledNames(defaults))) {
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
