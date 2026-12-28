// What replay checks of `DO` and `CALL` before it refuses them (ADR 0075 Decision 12, planner
// decision X10 of PGS-07), in PostgreSQL 18's order and words.
import type { DatabaseFunction } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Expression } from "../codecs/expression/types.ts";
import type { Call, Do } from "../codecs/routine-calls.ts";
import { builtinFunctions } from "./builtin-catalog.ts";
import { acceptsExtensionCall, extensionOverloads } from "./extensions/functions.ts";
import type { ExtensionScope } from "./extensions/types.ts";
import { accepts, argumentsWithPlural, overloadLabel } from "./function-calls.ts";
import type { CallProblem } from "./function-calls.ts";
import { isProcedure } from "./functions.ts";
import { defaultNamespace } from "./identity.ts";
import { languageSource, routineLanguage, runsInline } from "./languages.ts";
import type { LanguageScope } from "./languages.ts";

/** Why PostgreSQL refuses to run the block of a `DO` (`ExecuteDoStmt`). */
export const doProblem = (statement: Do, scope: LanguageScope): CallProblem | undefined => {
  const name = statement.language ?? "plpgsql";
  const resolved = routineLanguage(name, scope);
  // An extension the catalog does not list may provide the language.
  if (resolved === "recorded") {
    return undefined;
  }
  const source = languageSource(name, scope);
  if (source === undefined) {
    return {
      code: "UndeclaredLanguage",
      message: `DO: language "${name}" does not exist${
        resolved === "missing-extension"
          ? " (hint: Use CREATE EXTENSION to load the language into the database.)"
          : ""
      }`,
    };
  }
  return runsInline(source)
    ? undefined
    : {
        code: "IncompatibleChange",
        message: `DO: language "${name}" does not support inline code execution`,
      };
};

const argumentName = (argument: Expression): string | undefined =>
  argument._tag === "CallArgument" ? argument.name : undefined;

/**
 * Whether `CALL` reaches the procedure with `args`: unlike a call in an expression, `OUT`
 * parameters take an argument each (`FuncnameGetCandidates` with `include_out_arguments`).
 */
export const takesArguments = (fn: DatabaseFunction, args: readonly Expression[]): boolean => {
  const declared: unknown = fn.definition["arguments"];
  const parameters = Array.isArray(declared) ? (declared as unknown[]).filter(isRecord) : [];
  const total = Array.isArray(declared) ? parameters.length : fn.signature.length;
  const optional = (parameter: Readonly<Record<string, unknown>>) =>
    parameter["default"] !== undefined;
  const names = args.flatMap((argument) => argumentName(argument) ?? []);
  const positional = args.length - names.length;
  if (names.length > 0) {
    const rest = parameters.slice(positional);
    return (
      positional <= total &&
      names.every((name) => rest.some((parameter) => parameter["name"] === name)) &&
      rest.every((parameter) => optional(parameter) || names.includes(parameter["name"] as string))
    );
  }
  const defaults = parameters.filter(optional).length;
  // `VARIADIC value` passes the array itself, so nothing is expanded.
  const variadic =
    parameters.some((parameter) => parameter["mode"] === "variadic") &&
    !args.some((argument) => argument._tag === "CallArgument" && argument.variadic === true);
  return total - defaults <= args.length && (variadic || args.length <= total);
};

export interface ProcedureScope {
  readonly extensions: ExtensionScope;
  /** The routines declared before the statement. */
  readonly routines: readonly DatabaseFunction[];
  readonly used?: (fn: DatabaseFunction) => void;
}

/** Why PostgreSQL finds no procedure for a `CALL` (`ParseFuncOrColumn`). */
export const callProblem = (call: Call, scope: ProcedureScope): CallProblem | undefined => {
  const { arguments: args, name } = call;
  const schema = call.schema ?? defaultNamespace;
  const written = `${schema}.${name}`;
  const subject = `CALL ${written}`;
  const names = args.flatMap((argument) => argumentName(argument) ?? []);
  const repeated = names.find((item, at) => names.indexOf(item) !== at);
  if (repeated !== undefined) {
    return {
      code: "IncompatibleChange",
      message: `${subject}: argument name "${repeated}" used more than once`,
    };
  }
  const named = scope.routines.filter((fn) => fn.identity.schema === schema && fn.name === name);
  const procedure = named.find((fn) => isProcedure(fn) && takesArguments(fn, args));
  if (procedure !== undefined) {
    scope.used?.(procedure);
    return undefined;
  }
  const refused = (label: string): CallProblem => ({
    code: "WrongObjectKind",
    message: `${subject}: ${label} is not a procedure`,
  });
  const fn = named.find((item) => !isProcedure(item) && accepts(item, args.length));
  if (fn !== undefined) {
    scope.used?.(fn);
    return refused(overloadLabel(fn));
  }
  const provided = extensionOverloads(schema, name, scope.extensions).some((item) =>
    acceptsExtensionCall(item, args.length),
  );
  if (provided) {
    return refused(written);
  }
  // A built-in name without schema is found in `pg_catalog`.
  const builtin =
    (call.schema === "pg_catalog" || (call.schema === undefined && named.length === 0)) &&
    builtinFunctions().some(
      (item) =>
        item.name === name &&
        item.argumentTypes.length - item.defaults <= args.length &&
        (item.variadic !== undefined || args.length <= item.argumentTypes.length),
    );
  return builtin
    ? refused(`pg_catalog.${name}`)
    : {
        code: "UndeclaredFunction",
        message: `${subject}: procedure ${written} with ${argumentsWithPlural(args.length)} does not exist, or no earlier CREATE PROCEDURE declares it`,
      };
};
