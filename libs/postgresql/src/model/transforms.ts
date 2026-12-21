import { tableKey } from "@uncutsql/core";
import type { DatabaseDomain, DatabaseFunction, DatabaseTransform } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { RoutineReference } from "../codecs/alter-function.ts";
import { builtinFunctions } from "./builtin-catalog.ts";
import { extensionOverloads, useExtensions } from "./extensions/functions.ts";
import type { CallProblem, CallScope } from "./function-calls.ts";
import { argumentsOf, isAggregate, isProcedure, typeValue } from "./functions.ts";
import type { Properties } from "./functions.ts";
import { defaultNamespace, memberOfKey } from "./identity.ts";
import { transformId, typeText } from "./routine-transforms.ts";
import { resolutionDataType } from "./type-resolution.ts";

/*
 * Transforms (ADR 0073 Decisions 6.4 and 6.7). A transform is `{ type, language, definition }`; the
 * definition holds the `FROM SQL` and `TO SQL` functions under `postgresql:fromSql` and
 * `postgresql:toSql` as `{ name, schema }` references (a transform function takes one `internal`
 * argument, so the name and schema find it). The type is the type value of the model.
 */

const fromKey = "postgresql:fromSql";
const toKey = "postgresql:toSql";

/** A function a transform names, as the model records it. */
export type TransformFunctionReference = { readonly name: string; readonly schema: string };

/** What `check_transform_function` and the result checks read of a function. */
export interface TransformFunction {
  /** The input argument types, as `format_type` writes them. */
  readonly arguments: readonly string[];
  readonly kind: "aggregate" | "function" | "window";
  readonly name: string;
  readonly result: string;
  readonly schema: string;
  readonly setReturning: boolean;
  /**
   * The input and result types as model types, `undefined` for one the model cannot write (casts
   * compare them; ADR 0073 Decision 5.1).
   */
  readonly types?: {
    readonly arguments: readonly (Properties | undefined)[];
    readonly result: Properties | undefined;
  };
  readonly volatility: "immutable" | "stable" | "volatile";
}

/** A catalog type name as the model writes it (`int4` is `integer`). */
const catalogText = (typname: string): string => {
  const type = resolutionDataType(typname);
  return type === undefined ? typname : typeText(type);
};

/** The model type of a type `format_type` writes, with `[]` for an array. */
const writtenType = (text: string): Properties =>
  text.endsWith("[]") ? { dimensions: 1, name: text.slice(0, -2) } : { name: text };

/** The model of `CREATE TRANSFORM`; `replaced` is the transform it replaces, whose comment it keeps. */
export const transformModel = (
  type: Properties,
  language: string,
  functions: {
    readonly fromSql?: TransformFunctionReference;
    readonly toSql?: TransformFunctionReference;
  },
  replaced?: DatabaseTransform,
): DatabaseTransform => ({
  ...(replaced?.comment === undefined ? {} : { comment: replaced.comment }),
  definition: {
    ...(functions.fromSql === undefined ? {} : { [fromKey]: functions.fromSql }),
    ...(functions.toSql === undefined ? {} : { [toKey]: functions.toSql }),
    // The extension a transform is a member of keeps it through `CREATE OR REPLACE`.
    ...(replaced?.definition[memberOfKey] === undefined
      ? {}
      : { [memberOfKey]: replaced.definition[memberOfKey] }),
  },
  language,
  type,
});

/** The `FROM SQL` and `TO SQL` functions of a transform, as the model records them. */
export const transformFunctions = (
  transform: DatabaseTransform,
): {
  readonly fromSql?: TransformFunctionReference;
  readonly toSql?: TransformFunctionReference;
} => {
  const reference = (value: unknown): TransformFunctionReference | undefined =>
    isRecord(value) && typeof value["name"] === "string" && typeof value["schema"] === "string"
      ? { name: value["name"], schema: value["schema"] }
      : undefined;
  const fromSql = reference(transform.definition[fromKey]);
  const toSql = reference(transform.definition[toKey]);
  return {
    ...(fromSql === undefined ? {} : { fromSql }),
    ...(toSql === undefined ? {} : { toSql }),
  };
};

/** Whether the declared function `fn` is the one `reference` names: it takes one `internal` argument. */
export const isTransformFunction = (
  fn: DatabaseFunction,
  reference: TransformFunctionReference,
): boolean =>
  fn.name === reference.name &&
  fn.identity.schema === reference.schema &&
  fn.signature.length === 1 &&
  isRecord(fn.signature[0]) &&
  fn.signature[0]["name"] === "internal";

const problem = (code: string, message: string): CallProblem => ({ code, message });

const declaredResult = (fn: DatabaseFunction): { result: string; setReturning: boolean } => {
  const returns = fn.definition["returns"];
  if (!isRecord(returns)) {
    return { result: "void", setReturning: false };
  }
  return Array.isArray(returns["table"])
    ? { result: "record", setReturning: true }
    : { result: typeText(returns["type"]), setReturning: returns["setOf"] === true };
};

/**
 * Looks `written` up as `LookupFuncWithArgs` does for a transform: with its argument list, the
 * function of those input types; without, the only function of the name. The schemas are the one
 * written, or `pg_catalog` then `public`. A procedure is not a function (42809), an unknown name is
 * `UndeclaredFunction`, and several candidates without an argument list are refused as PostgreSQL's
 * `function name "f" is not unique`.
 */
export const resolveTransformFunction = (
  written: RoutineReference,
  scope: CallScope,
): { readonly function?: TransformFunction; readonly problem?: CallProblem } => {
  const schemas =
    written.schema === undefined ? ["pg_catalog", defaultNamespace] : [written.schema];
  const wanted =
    written.arguments === undefined
      ? undefined
      : written.arguments
          .filter((argument) => argument.mode === undefined || argument.mode === "IN")
          .map((argument) => typeText(typeValue(argument.type as never, [])));
  const matches = (found: readonly string[]) =>
    wanted === undefined ||
    (found.length === wanted.length && found.every((item, at) => item === wanted[at]));
  for (const schema of schemas) {
    const candidates: (TransformFunction | "procedure")[] = [];
    const procedure: string[] = [];
    if (schema === "pg_catalog") {
      for (const fn of builtinFunctions()) {
        if (fn.name === written.name && matches(fn.argumentTypes.map(catalogText))) {
          if (fn.kind === "procedure") {
            procedure.push(fn.argumentTypes.join(", "));
          } else {
            candidates.push({
              arguments: fn.argumentTypes,
              kind: fn.kind,
              name: fn.name,
              result: fn.result,
              schema,
              setReturning: fn.setReturning,
              types: {
                arguments: fn.argumentTypes.map((type) => resolutionDataType(type)),
                result: resolutionDataType(fn.result),
              },
              volatility: fn.volatility,
            });
          }
        }
      }
    }
    const provided = extensionOverloads(schema, written.name, scope.extensions).filter((fn) =>
      matches(fn.arguments),
    );
    if (provided.length > 0) {
      useExtensions(schema, written.name, provided, scope.extensions);
    }
    for (const fn of provided) {
      candidates.push({
        arguments: fn.arguments,
        kind: fn.aggregate === true ? "aggregate" : "function",
        name: fn.name,
        result: fn.result.replace(/^SETOF /, ""),
        schema,
        setReturning: fn.result.startsWith("SETOF "),
        types: {
          arguments: fn.arguments.map(writtenType),
          result: writtenType(fn.result.replace(/^SETOF /, "")),
        },
        volatility: fn.volatility,
      });
    }
    for (const fn of scope.earlier()) {
      const input = argumentsOf(fn)
        .filter((argument) => argument["mode"] === undefined || argument["mode"] === "variadic")
        .map((argument) => typeText(argument["type"]));
      if (fn.identity.schema !== schema || fn.name !== written.name || !matches(input)) {
        continue;
      }
      scope.used?.(fn);
      if (isProcedure(fn)) {
        procedure.push(input.join(", "));
        continue;
      }
      // An aggregate is created `IMMUTABLE`.
      const volatility = isAggregate(fn) ? "immutable" : fn.definition["volatility"];
      candidates.push({
        arguments: input,
        kind: isAggregate(fn)
          ? "aggregate"
          : fn.definition["window"] === true
            ? "window"
            : "function",
        name: fn.name,
        ...declaredResult(fn),
        schema,
        types: {
          arguments: argumentsOf(fn)
            .filter((argument) => argument["mode"] === undefined || argument["mode"] === "variadic")
            .map((argument) => argument["type"] as Properties),
          result: isRecord(fn.definition["returns"])
            ? (fn.definition["returns"]["type"] as Properties | undefined)
            : undefined,
        },
        volatility: volatility === "immutable" || volatility === "stable" ? volatility : "volatile",
      });
    }
    if (candidates.length > 1 && wanted === undefined) {
      return {
        problem: problem("IncompatibleChange", `function name "${written.name}" is not unique`),
      };
    }
    if (candidates.length > 0) {
      return { function: candidates[0] as TransformFunction };
    }
    if (procedure.length > 0) {
      return {
        problem: problem(
          "IncompatibleChange",
          `${written.name}(${procedure[0]}) is not a function`,
        ),
      };
    }
  }
  const name = `${written.schema === undefined ? "" : `${written.schema}.`}${written.name}`;
  return {
    problem:
      wanted === undefined
        ? problem("UndeclaredFunction", `could not find a function named "${name}"`)
        : problem("UndeclaredFunction", `function ${name}(${wanted.join(", ")}) does not exist`),
  };
};

/**
 * The checks of `CreateTransform` on one function, in its order: the result (`internal` for
 * `FROM SQL`, the transform type for `TO SQL`), then `check_transform_function`.
 */
export const transformFunctionProblem = (
  fn: TransformFunction,
  role: "FROM SQL" | "TO SQL",
  type: Properties,
): CallProblem | undefined => {
  if (role === "FROM SQL" && fn.result !== "internal") {
    return problem("IncompatibleChange", "return data type of FROM SQL function must be internal");
  }
  if (role === "TO SQL" && fn.result !== typeText(type)) {
    return problem(
      "IncompatibleChange",
      "return data type of TO SQL function must be the transform data type",
    );
  }
  if (fn.volatility === "volatile") {
    return problem("IncompatibleChange", "transform function must not be volatile");
  }
  if (fn.kind !== "function") {
    return problem("IncompatibleChange", "transform function must be a normal function");
  }
  if (fn.setReturning) {
    return problem("IncompatibleChange", "transform function must not return a set");
  }
  if (fn.arguments.length !== 1) {
    return problem("IncompatibleChange", "transform function must take one argument");
  }
  return fn.arguments[0] === "internal"
    ? undefined
    : problem("IncompatibleChange", "first argument of transform function must be type internal");
};

/** The type a listed type stands for in `TRANSFORM FOR TYPE`: an array, or a domain over one, is its element. */
const transformElementType = (
  type: Properties,
  domains: ReadonlyMap<string, DatabaseDomain>,
): Properties => {
  let current: Properties = type;
  for (let depth = 0; depth < 32; depth += 1) {
    if (current["dimensions"] !== undefined) {
      const { dimensions: _dimensions, ...element } = current;
      return element;
    }
    const domain =
      current["kind"] === "domain" && typeof current["name"] === "string"
        ? domains.get(
            tableKey({
              name: current["name"],
              schema: typeof current["schema"] === "string" ? current["schema"] : defaultNamespace,
            }),
          )
        : undefined;
    const base = domain?.definition["postgresql:type"];
    if (!isRecord(base)) {
      return type;
    }
    current = base as Properties;
  }
  return type;
};

/**
 * Decision 6.7: each listed type is replaced by its element type when it is an array or a domain over
 * one, and must have a transform for the routine's language (42704, naming the resolved type).
 */
export const resolveRoutineTransforms = (
  written: readonly Properties[],
  language: string,
  scope: {
    readonly domains: ReadonlyMap<string, DatabaseDomain>;
    readonly transforms: ReadonlyMap<string, DatabaseTransform>;
  },
): { readonly problem: CallProblem } | { readonly types: readonly Properties[] } => {
  const types: Properties[] = [];
  for (const item of written) {
    const resolved = transformElementType(item, scope.domains);
    if (!scope.transforms.has(transformId(resolved, language))) {
      return {
        problem: problem(
          "UndeclaredTransform",
          `transform for type ${typeText(resolved)} language "${language}" does not exist`,
        ),
      };
    }
    types.push(resolved);
  }
  return { types };
};
