import { Result } from "effect";

import {
  functionKey,
  operatorFamilyKey,
  operatorKey,
  tableKey,
  textSearchKey,
} from "@uncutsql/core";
import type {
  DatabaseCast,
  DatabaseEventTrigger,
  DatabaseFunction,
  DatabaseOperator,
  DatabaseSchema,
  DatabaseTable,
  TableIdentity,
} from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Expression, FunctionCall } from "../codecs/expression/types.ts";
import { aggregateSupports } from "./aggregates.ts";
import { builtinFunctions } from "./builtin-catalog.ts";
import {
  builtinFunctionNames,
  builtinResultColumns,
  builtinTriggerFunctions,
  internalTriggerFunctions,
} from "./builtin-functions.ts";
import type { ResultColumns } from "./builtin-functions.ts";
import { conversionFunction } from "./conversions.ts";
import { toDataType } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { castFunction, castKey, castText, isCastFunction } from "./declared-casts.ts";
import { defaultKey, domainChecks } from "./domains.ts";
import type { ExtensionFunction } from "./extensions/entry.ts";
import {
  acceptsExtensionCall,
  extensionFunctionHint,
  extensionOverloads,
  useExtensions,
} from "./extensions/functions.ts";
import type { ExtensionScope } from "./extensions/types.ts";
import { wrapperFunctionShapes, wrapperReference } from "./foreign-data.ts";
import {
  callableFunctions,
  declaredResultColumns,
  isAggregate,
  isProcedure,
  isSupportFunction,
  sqlBody,
} from "./functions.ts";
import { defaultNamespace } from "./identity.ts";
import { classesOwning, isMemberFunction, isMemberOperator } from "./operator-family-members.ts";
import type { OwnedUse } from "./operator-family-members.ts";
import { isOperatorFunction, operatorFunctions, visibleOperators } from "./operators.ts";
import { policyParts } from "./policies.ts";
import { transformId, transformText } from "./routine-transforms.ts";
import { ruleParts } from "./rules.ts";
import { statisticsExpressions } from "./statistics.ts";
import { partitionByOption } from "./table-options.ts";
import { namedTextSearchKeys, textSearchScopeOf } from "./text-search-uses.ts";
import { textSearchFunctionShapes, textSearchFunctionUses } from "./text-search.ts";
import { isTransformFunction, transformFunctions } from "./transforms.ts";
import { resolutionType } from "./type-resolution.ts";
import { isMaterialized } from "./views.ts";

/*
 * References from schema expressions to declared functions (ADR 0023 Decision 5) and to the
 * functions of declared extensions (ADR 0026 Decision 3). A call that resolves to either is
 * qualified in the model, so `f(a)` and `public.f(a)` are one value; a built-in call is left as
 * written, also when an extension overloads its name. External functions (ADR 0024) resolve like
 * declared ones: they are in unmanaged schemas, so only a qualified call reaches them, and without
 * a declared volatility they are volatile.
 */

/** Where a call stands; it decides which checks apply. */
export type CallPosition =
  | "argument default"
  | "check"
  | "default"
  | "function body"
  | "generated"
  | "index expression"
  | "index predicate"
  | "partition bound"
  | "partition key"
  | "trigger condition"
  | "view"
  | "virtual";

/** A problem with a call; `code` is the diagnostic code. */
export interface CallProblem {
  readonly code: string;
  readonly message: string;
}

/**
 * What a call can resolve to: the functions the document declares, created or external, and those
 * declared before the call.
 */
export interface CallScope {
  /** How many attributes the composite type `schema.name` has, when it is declared. */
  readonly compositeFields?: (schema: string, name: string) => number | undefined;
  /** How many functions the whole document declares, by `callName(schema, name)`. */
  readonly declared: ReadonlyMap<string, number>;
  /** The functions declared before the statement being read. */
  readonly earlier: () => Iterable<DatabaseFunction>;
  /** The extensions, whose catalog functions calls reach too (ADR 0026 Decision 3). */
  readonly extensions: ExtensionScope;
  /**
   * Whether a declared composite type or table has a field of that name: `name(value)` may then be
   * the field selection `(value).name`, which PostgreSQL tries before any function. False when the
   * argument cannot be composite, so that the call is a function call.
   */
  readonly fieldNamed?: (name: string, argument: Expression) => boolean;
  /** Told each declared function that a call resolves to. */
  readonly used?: (fn: DatabaseFunction) => void;
}

type Record_ = Readonly<Record<string, unknown>>;

/**
 * The problem of `ROW(…)::type` and `CAST(ROW(…) AS type)` when `type` is a composite type with
 * another number of fields than the row (PostgreSQL's `coerce_record_to_complex`, 42846).
 */
const rowCastProblem = (
  node: Record_,
  scope: CallScope,
  place: string,
): CallProblem | undefined => {
  const row = node["expression"];
  const type = node["type"];
  if (
    node["_tag"] !== "CastExpression" ||
    !isRecord(row) ||
    row["_tag"] !== "RowExpression" ||
    !Array.isArray(row["elements"]) ||
    !isRecord(type) ||
    type["kind"] !== "composite" ||
    typeof type["name"] !== "string"
  ) {
    return undefined;
  }
  const schema = typeof type["schema"] === "string" ? type["schema"] : defaultNamespace;
  const fields = scope.compositeFields?.(schema, type["name"]);
  if (fields === undefined || fields === row["elements"].length) {
    return undefined;
  }
  return {
    code: "IncompatibleChange",
    message: `Cast in ${place}: cannot cast type record to ${type["name"]}. Input has too ${row["elements"].length < fields ? "few" : "many"} columns.`,
  };
};

/** The key of a function name in `CallScope.declared`. */
export const callName = (schema: string, name: string): string => JSON.stringify([schema, name]);

/** The input arguments of a function: their count and how many have a default. */
const inputsOf = (
  fn: DatabaseFunction,
): { readonly defaults: number; readonly total: number; readonly variadic: boolean } => {
  const args: unknown = fn.definition["arguments"];
  // An external function declares its input types only, as its signature.
  if (!Array.isArray(args)) {
    return { defaults: 0, total: fn.signature.length, variadic: false };
  }
  const inputs = (args as unknown[]).filter(
    (argument) => !isRecord(argument) || argument["mode"] !== "out",
  );
  return {
    defaults: inputs.filter((argument) => isRecord(argument) && argument["default"] !== undefined)
      .length,
    total: inputs.length,
    variadic: inputs.some((argument) => isRecord(argument) && argument["mode"] === "variadic"),
  };
};

/** Whether a call with `count` arguments (`"*"` for `f(*)`) is accepted by `fn`'s arity. */
export const accepts = (fn: DatabaseFunction, count: number | undefined): boolean => {
  // `f(*)` is a call of an aggregate without arguments.
  if (count === undefined) {
    return isAggregate(fn) && accepts(fn, 0);
  }
  const { defaults, total, variadic } = inputsOf(fn);
  // PostgreSQL 18 (`FuncnameGetCandidates`): a variadic function takes at least as many arguments
  // as it has parameters without a default, and any number more.
  return variadic ? total - defaults <= count : total - defaults <= count && count <= total;
};

/** The arguments a call resolves with: the sorted ones of `WITHIN GROUP` follow its own. */
export const argumentCount = (call: Record_): number | undefined =>
  Array.isArray(call["arguments"])
    ? call["arguments"].length +
      (Array.isArray(call["withinGroup"]) ? call["withinGroup"].length : 0)
    : undefined;

const typeLabel = (type: unknown): string =>
  isRecord(type) && typeof type["name"] === "string"
    ? `${typeof type["schema"] === "string" ? `${type["schema"]}.` : ""}${type["name"]}${type["dimensions"] === undefined ? "" : "[]"}`
    : JSON.stringify(type);

const label = (fn: DatabaseFunction): string =>
  `${fn.identity.schema}.${fn.name}(${fn.signature.map(typeLabel).join(", ")})`;

const plural = (count: number | undefined): string =>
  count === undefined ? "(*)" : `${count} argument${count === 1 ? "" : "s"}`;

export { plural as argumentsWithPlural, label as overloadLabel };

const returnsOf = (fn: DatabaseFunction): Record_ => {
  const returns: unknown = fn.definition["returns"];
  return isRecord(returns) ? returns : {};
};

const returnsType = (fn: DatabaseFunction, name: string): boolean => {
  const type = returnsOf(fn)["type"];
  // A `kind` marks an enum of that name.
  return isRecord(type) && type["kind"] === undefined && type["name"] === name;
};

const isTrigger = (fn: DatabaseFunction): boolean => returnsType(fn, "trigger");

/** Whether a declared function returns a set. */
export const returnsSet = (fn: DatabaseFunction): boolean => {
  const returns = returnsOf(fn);
  return returns["setOf"] === true || Array.isArray(returns["table"]);
};

const isImmutable = (fn: DatabaseFunction): boolean => fn.definition["volatility"] === "immutable";

/** The declared overloads `schema.name` whose arity accepts `count` arguments. */
const candidates = (
  functions: Iterable<DatabaseFunction>,
  schema: string,
  name: string,
  count: number | undefined,
  kind: "call" | "function" | "procedure" = "function",
): readonly DatabaseFunction[] =>
  [...functions].filter(
    (fn) =>
      (kind === "call" ? isAggregate(fn) || !isProcedure(fn) : !isAggregate(fn)) &&
      (kind === "call" || isProcedure(fn) === (kind === "procedure")) &&
      fn.identity.schema === schema &&
      fn.name === name &&
      accepts(fn, count),
  );

/**
 * The result columns of the function a call of FROM reaches (ADR 0054 Decision 3.2): those of the
 * declared overloads when they agree, or of the built-in table. A call qualified by the model or
 * not yet resolved reads the same.
 */
export const functionResultColumns =
  (functions: () => Iterable<DatabaseFunction>) =>
  (call: FunctionCall): ResultColumns => {
    const { name, schema } = call;
    const count = call.arguments === "*" ? undefined : call.arguments.length;
    if (schema === "pg_catalog" || (schema === undefined && builtinFunctionNames().has(name))) {
      return name === "unnest" && count !== 1 ? undefined : builtinResultColumns.get(name);
    }
    const [first, ...others] = candidates(functions(), schema ?? defaultNamespace, name, count).map(
      declaredResultColumns,
    );
    const same = JSON.stringify(first);
    return others.every((other) => JSON.stringify(other) === same) ? first : undefined;
  };

/** A function a call may resolve to, declared or provided by an extension. */
interface Candidate {
  /** Declared by `CREATE AGGREGATE`, or provided by an extension. */
  readonly aggregate?: boolean;
  /** Returns `event_trigger`. */
  readonly eventTrigger: boolean;
  readonly immutable: boolean;
  readonly label: string;
  readonly setReturning: boolean;
  readonly trigger: boolean;
}

const declaredCandidate = (fn: DatabaseFunction): Candidate => ({
  aggregate: isAggregate(fn),
  eventTrigger: returnsType(fn, "event_trigger"),
  immutable: isImmutable(fn),
  label: label(fn),
  setReturning: returnsSet(fn),
  trigger: isTrigger(fn),
});

const extensionCandidate =
  (schema: string) =>
  (fn: ExtensionFunction): Candidate => ({
    aggregate: fn.aggregate === true,
    eventTrigger: fn.result === "event_trigger",
    immutable: fn.volatility === "immutable",
    label: `${schema}.${fn.name}(${fn.arguments.join(", ")})`,
    setReturning: fn.result.startsWith("SETOF ") || fn.result.startsWith("TABLE("),
    trigger: fn.result === "trigger",
  });

/** The checks that the position of a call applies to each function it may resolve to. */
const positionProblems = (
  call: string,
  position: CallPosition,
  place: string,
  found: readonly Candidate[],
): readonly CallProblem[] => {
  const names = (list: readonly Candidate[]) => list.map((item) => item.label).join(", ");
  const problems: CallProblem[] = [];
  const triggers = found.filter((item) => item.trigger);
  if (triggers.length) {
    problems.push({
      code: "TriggerFunctionCall",
      message: `${call} in ${place} calls ${names(triggers)}, which returns trigger: only a trigger can call it`,
    });
  }
  const sets = found.filter((item) => item.setReturning);
  if (sets.length && position !== "view" && position !== "function body") {
    problems.push({
      code: "SetReturningFunctionCall",
      message: `${call} in ${place} calls ${names(sets)}, which returns a set: PostgreSQL does not accept a set-returning function there`,
    });
  }
  const aggregates = found.filter((item) => item.aggregate);
  if (aggregates.length && position === "trigger condition") {
    problems.push({
      code: "InvalidTrigger",
      message: `${call} in ${place} calls ${names(aggregates)}: aggregate functions are not allowed there`,
    });
  }
  if (position === "virtual") {
    problems.push({
      code: "UserFunctionInVirtualColumn",
      message: `${call} in ${place} calls ${names(found)}: PostgreSQL does not accept a user-defined function in a virtual generated column`,
    });
  } else if (position === "partition key") {
    if (found.some((item) => !item.immutable)) {
      problems.push({
        code: "IncompatibleChange",
        message: `${call} in ${place}: functions in partition key expression must be marked IMMUTABLE`,
      });
    }
  } else if (
    position === "generated" ||
    position === "index expression" ||
    position === "index predicate"
  ) {
    const volatile = found.filter((item) => !item.immutable);
    if (volatile.length) {
      problems.push({
        code: "FunctionNotImmutable",
        message: `${call} in ${place} calls ${names(volatile)}, which is not IMMUTABLE: PostgreSQL requires immutable functions there`,
      });
    }
  }
  return problems;
};

/** Whether a type (a model data type, or a written one) can hold a composite value: a composite type or a domain. */
const compositeType = (type: unknown): boolean =>
  !isRecord(type) ||
  (type["dimensions"] === undefined && (type["kind"] === "composite" || type["kind"] === "domain"));

/**
 * Whether `argument` may be composite, so that `name(argument)` may be a field selection: unless
 * the model can tell it is not. A literal, a cast to a type that is not composite, and a column
 * that is not composite in each of `tables` (those the qualifier names, when written) are not;
 * every other form, and a column of an unknown relation, may be.
 */
export const mayBeComposite = (argument: Expression, tables: readonly DatabaseTable[]): boolean => {
  switch (argument._tag) {
    case "BitStringLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
    case "NumericLiteral":
    case "StringLiteral": {
      return false;
    }
    case "CallArgument": {
      return false;
    }
    case "CastExpression":
    case "TypedLiteral": {
      const type = toDataType(argument.type);
      // A written user type has no resolved kind yet: only a built-in type is known not to be one.
      return (
        Result.isFailure(type) ||
        (type.success.dimensions === undefined && "kind" in type.success) ||
        compositeType(type.success)
      );
    }
    case "ColumnReference": {
      const named = tables.filter(
        (table) =>
          (argument.table === undefined || table.identity.name === argument.table) &&
          (argument.schema === undefined || table.identity.schema === argument.schema),
      );
      const found = named.flatMap((table) =>
        table.columns.filter((column) => column.name === argument.column),
      );
      return (
        argument.database !== undefined ||
        found.length === 0 ||
        found.some((column) => compositeType(column.dataType))
      );
    }
    default: {
      return true;
    }
  }
};

/** What `resolveCalls` makes of a node. */
export interface ResolvedCalls<T> {
  readonly node: T;
  readonly problems: readonly CallProblem[];
}

/**
 * The node with every `FunctionCall` resolved at `position`, and the problems found. `place`
 * names where the node stands, for messages. Qualified calls to declared functions get their
 * schema; built-in calls stay as written, except that `pg_catalog.f` becomes `f` when `public`
 * also declares an `f`, because `fromDatabaseSchema` writes that form back as `pg_catalog.f`.
 */
export const resolveCalls = <T>(
  node: T,
  position: CallPosition,
  place: string,
  scope: CallScope,
): ResolvedCalls<T> => {
  const problems: CallProblem[] = [];
  const resolve = (call: Record_): Record_ => {
    const name = call["name"] as string;
    const written = call["schema"] as string | undefined;
    const count = argumentCount(call);
    const text = `${written === undefined ? "" : `${written}.`}${name} with ${plural(count)}`;
    const builtin = builtinFunctionNames().has(name);
    const declaredInPublic = (scope.declared.get(callName(defaultNamespace, name)) ?? 0) > 0;
    // An extension with a fixed schema provides functions in `pg_catalog` (ADR 0073 Decision 15.3).
    const catalogProvided = extensionOverloads("pg_catalog", name, scope.extensions).length > 0;
    if (written === "pg_catalog" && (builtin || !catalogProvided)) {
      if (!builtin) {
        problems.push({
          code: "UndeclaredFunction",
          message: `Call to pg_catalog.${name} in ${place}: pg_catalog has no function of that name`,
        });
        return call;
      }
      if (declaredInPublic) {
        const { schema: _schema, ...rest } = call;
        return rest;
      }
      return call;
    }
    if (written === undefined) {
      if (builtin && !declaredInPublic) {
        return call;
      }
      if (builtin) {
        problems.push({
          code: "AmbiguousFunctionCall",
          message: `Call to ${name} in ${place} is ambiguous: ${name} is both a built-in function and declared in public; qualify it as public.${name}(…) or pg_catalog.${name}(…)`,
        });
        return call;
      }
    }
    const schema = written ?? (catalogProvided ? "pg_catalog" : defaultNamespace);
    const routines = [...scope.earlier()];
    const earlier = callableFunctions(routines, true);
    const provided = extensionOverloads(schema, name, scope.extensions);
    const declared = candidates(earlier, schema, name, count, "call");
    const accepted = provided.filter((fn) => acceptsExtensionCall(fn, count));
    declared.forEach((fn) => scope.used?.(fn));
    useExtensions(schema, name, accepted, scope.extensions);
    const found = [...declared.map(declaredCandidate), ...accepted.map(extensionCandidate(schema))];
    if (found.length === 0) {
      // PostgreSQL 18.7 finds the procedure and refuses it: 42809 `p(integer) is a procedure`.
      const procedure = candidates(routines, schema, name, count, "procedure")[0];
      if (procedure !== undefined) {
        problems.push({
          code: "WrongObjectKind",
          message: `Call to ${text} in ${place}: ${label(procedure)} is a procedure, not a function; call it with CALL`,
        });
        return call;
      }
      const same = earlier.filter((fn) => fn.identity.schema === schema && fn.name === name);
      // `a(c)` of one argument is `(c).a` when the argument has a field `a`; its typing decides.
      if (
        written === undefined &&
        count === 1 &&
        same.length === 0 &&
        provided.length === 0 &&
        scope.fieldNamed?.(name, (call["arguments"] as readonly Expression[])[0]!) === true
      ) {
        return call;
      }
      const total = scope.declared.get(callName(schema, name)) ?? 0;
      const overloads = [
        ...same.map(label),
        ...provided.map((fn) => extensionCandidate(schema)(fn).label),
      ];
      const hint = extensionFunctionHint(schema, name, scope.extensions);
      problems.push({
        code: "UndeclaredFunction",
        message: `Call to ${text} in ${place}: no earlier CREATE FUNCTION declares ${schema}.${name} with that arity${
          overloads.length === 0 ? "" : `; declared overloads: ${overloads.join(", ")}`
        }${
          total > same.length
            ? `; ${schema}.${name} is also declared later, and a function must be declared before it is used`
            : ""
        }${written === undefined && total === 0 ? `; ${name} is not a built-in function either` : ""}${
          hint === undefined ? "" : `; ${hint}`
        }`,
      });
      return call;
    }
    problems.push(...positionProblems(`Call to ${text}`, position, place, found));
    return { ...call, schema };
  };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (!isRecord(value)) {
      return value;
    }
    const mapped = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, walk(item)]),
    );
    const mismatch = rowCastProblem(value, scope, place);
    if (mismatch !== undefined) {
      problems.push(mismatch);
    }
    return value["_tag"] === "FunctionCall" && typeof value["name"] === "string"
      ? resolve(mapped)
      : mapped;
  };
  return { node: walk(node) as T, problems };
};

/** The function a trigger executes, and why it cannot (ADR 0027 Decision 3). */
export interface ResolvedTriggerFunction {
  readonly function: { readonly name: string; readonly schema: string };
  readonly problems: readonly CallProblem[];
}

/**
 * Resolves `EXECUTE FUNCTION [schema.]name` as a call without input arguments, with the rules of
 * `resolveCalls`. As PostgreSQL does, only a function without input parameters is a candidate:
 * argument defaults do not count. `place` names the trigger. With `returns` `event_trigger`, the
 * function of an event trigger (ADR 0061 Decision 10.3): a wrong result is `IncompatibleChange`.
 */
export const resolveTriggerFunction = (
  written: { readonly name: string; readonly schema?: string },
  place: string,
  scope: CallScope,
  returns: "event_trigger" | "trigger" = "trigger",
): ResolvedTriggerFunction => {
  const { name } = written;
  const builtin = builtinFunctionNames().has(name);
  const declaredInPublic = (scope.declared.get(callName(defaultNamespace, name)) ?? 0) > 0;
  const resolved = (schema: string, ...problems: CallProblem[]): ResolvedTriggerFunction => ({
    function: { name, schema },
    problems,
  });
  const text = `${written.schema === undefined ? "" : `${written.schema}.`}${name}`;
  const problem = (code: string, reason: string): CallProblem => ({
    code,
    message: `Function ${text} executed by ${place}: ${reason}`,
  });
  const wrongType =
    returns === "trigger"
      ? problem("InvalidTriggerFunction", `function ${name} must return type trigger`)
      : problem("IncompatibleChange", `function ${name} must return type event_trigger`);
  const catalogFunction = (): ResolvedTriggerFunction => {
    if (returns === "trigger" && builtinTriggerFunctions.has(name)) {
      return resolved("pg_catalog");
    }
    return resolved(
      "pg_catalog",
      returns === "trigger" && internalTriggerFunctions.has(name)
        ? problem("InvalidTriggerFunction", `${name} is internal to PostgreSQL`)
        : wrongType,
    );
  };
  const catalogProvided = extensionOverloads("pg_catalog", name, scope.extensions).length > 0;
  if (written.schema === "pg_catalog" && (builtin || !catalogProvided)) {
    return builtin
      ? catalogFunction()
      : resolved(
          "pg_catalog",
          problem("UndeclaredFunction", "pg_catalog has no function of that name"),
        );
  }
  if (written.schema === undefined && builtin) {
    return declaredInPublic
      ? resolved(
          defaultNamespace,
          problem(
            "AmbiguousFunctionCall",
            `the name is ambiguous: ${name} is both a built-in function and declared in public; qualify it as public.${name} or pg_catalog.${name}`,
          ),
        )
      : catalogFunction();
  }
  const schema = written.schema ?? (catalogProvided ? "pg_catalog" : defaultNamespace);
  const earlier = callableFunctions(scope.earlier()).filter(
    (fn) => fn.identity.schema === schema && fn.name === name,
  );
  const provided = extensionOverloads(schema, name, scope.extensions);
  const declared = earlier.filter((fn) => fn.signature.length === 0);
  const accepted = provided.filter((fn) => fn.arguments.length === 0);
  declared.forEach((fn) => scope.used?.(fn));
  useExtensions(schema, name, accepted, scope.extensions);
  const found = [...declared.map(declaredCandidate), ...accepted.map(extensionCandidate(schema))];
  if (found.length) {
    return found.every((item) => (returns === "trigger" ? item.trigger : item.eventTrigger))
      ? resolved(schema)
      : resolved(schema, wrongType);
  }
  const total = scope.declared.get(callName(schema, name)) ?? 0;
  const overloads = [
    ...earlier.map(label),
    ...provided.map((fn) => extensionCandidate(schema)(fn).label),
  ];
  const hint = extensionFunctionHint(schema, name, scope.extensions);
  return resolved(
    schema,
    problem(
      "UndeclaredFunction",
      `no earlier CREATE FUNCTION declares ${schema}.${name} without arguments${
        overloads.length === 0 ? "" : `; declared overloads: ${overloads.join(", ")}`
      }${
        total > earlier.length
          ? `; ${schema}.${name} is also declared later, and a function must be declared before it is used`
          : ""
      }${written.schema === undefined && total === 0 ? `; ${name} is not a built-in function either` : ""}${
        hint === undefined ? "" : `; ${hint}`
      }`,
    ),
  );
};

/**
 * The model with every built-in call whose name is declared in `public` qualified as
 * `pg_catalog.f(…)`: written bare, the call would be ambiguous.
 */
export const qualifyBuiltinCalls = <T>(node: T, declaredInPublic: ReadonlySet<string>): T => {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (!isRecord(value)) {
      return value;
    }
    const mapped = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, walk(item)]),
    );
    return value["_tag"] === "FunctionCall" &&
      value["schema"] === undefined &&
      typeof value["name"] === "string" &&
      builtinFunctionNames().has(value["name"]) &&
      declaredInPublic.has(value["name"])
      ? { ...mapped, schema: "pg_catalog" }
      : mapped;
  };
  return walk(node) as T;
};

// Dependencies.

/** The functions of the plpgsql extension: they resolve only while it is present. */
const plpgsqlFunctions: ReadonlySet<string> = new Set([
  "plpgsql_call_handler",
  "plpgsql_inline_handler",
  "plpgsql_validator",
]);

/** What `CREATE LANGUAGE` asks of a function: the input types, and the result when it is checked. */
export interface LanguageFunctionShape {
  /** The input types, by their catalog names (`int4`, `bool`). */
  readonly arguments: readonly string[];
  /** The input types as PostgreSQL writes them in a message, when they differ from `arguments`. */
  readonly display?: readonly string[];
  readonly result?: string;
  /** The message of a wrong result, from the function name as written. */
  readonly resultMessage?: (name: string) => string;
}

/** The names the model gives the types whose catalog name differs. */
const catalogAlias: Readonly<Record<string, string>> = { bool: "boolean", int4: "integer" };

const catalogName = (name: unknown): unknown =>
  Object.entries(catalogAlias).find(([, alias]) => alias === name)?.[0] ?? name;

/** The function `CREATE LANGUAGE` names, or why it names none (ADR 0073 Decision 6.1). */
export interface ResolvedLanguageFunction {
  readonly function?: { readonly name: string; readonly schema: string };
  readonly problem?: CallProblem;
}

/** A type as the catalog names it, with `[]` for each array dimension; `undefined` for a type that is not plain. */
const typeText = (type: unknown): string | undefined =>
  isRecord(type) && type["kind"] === undefined && typeof type["name"] === "string"
    ? type["name"].startsWith("_")
      ? // The catalog names an array type after its element: `_text` is `text[]`.
        `${type["name"].slice(1)}[]`
      : `${type["name"]}${"[]".repeat(typeof type["dimensions"] === "number" ? type["dimensions"] : 0)}`
    : undefined;

const sameTypes = (found: readonly unknown[], wanted: readonly string[]): boolean =>
  found.length === wanted.length &&
  found.every((type, at) => {
    const text = typeText(type);
    return text !== undefined && catalogName(text) === wanted[at];
  });

/** Whether `fn` is the overload that the `handler` or the `validator` of a wrapper names (ADR 0073 Decision 8.1). */
export const isWrapperFunction = (fn: DatabaseFunction, role: "handler" | "validator"): boolean =>
  sameTypes(fn.signature, wrapperFunctionShapes[role].arguments);

/** Whether `fn` is the overload that parameter `parameter` of a parser or template runs (ADR 0073 Decision 7.1). */
export const isTextSearchFunction = (
  fn: DatabaseFunction,
  ref: { readonly name: string; readonly schema: string },
  parameter: string,
): boolean =>
  fn.name === ref.name &&
  fn.identity.schema === ref.schema &&
  sameTypes(
    fn.signature,
    textSearchFunctionShapes[parameter as keyof typeof textSearchFunctionShapes].arguments,
  );

/**
 * Resolves the handler, inline handler or validator of `CREATE LANGUAGE`: `name(arguments)` among the
 * built-in functions, those of the declared catalog extensions and the declared ones, as
 * PostgreSQL's `LookupFuncName` does. A name without schema reaches `pg_catalog` first, then `public`.
 * The functions of plpgsql resolve only while `plpgsqlPresent`. A function that returns another type
 * than `shape.result` is `IncompatibleChange` (42809); a missing one is `UndeclaredFunction`.
 */
export const resolveLanguageFunction = (
  written: { readonly name: string; readonly schema?: string },
  shape: LanguageFunctionShape,
  scope: CallScope,
  plpgsqlPresent: boolean,
): ResolvedLanguageFunction => {
  const { name } = written;
  const schemas =
    written.schema === undefined ? ["pg_catalog", defaultNamespace] : [written.schema];
  const text = `${written.schema === undefined ? "" : `${written.schema}.`}${name}`;
  const wrongResult: CallProblem = {
    code: "IncompatibleChange",
    message: shape.resultMessage?.(text) ?? `function ${name} must return type ${shape.result}`,
  };
  const returns = (fn: DatabaseFunction): boolean =>
    [shape.result!, catalogAlias[shape.result!]].some(
      (type) => type !== undefined && returnsType(fn, type),
    );
  for (const schema of schemas) {
    if (schema === "pg_catalog") {
      const builtin = builtinFunctions().find(
        (fn) =>
          fn.name === name &&
          fn.kind === "function" &&
          sameTypes(
            fn.argumentTypes.map((type) => ({ name: type })),
            shape.arguments,
          ) &&
          (plpgsqlPresent || !plpgsqlFunctions.has(name)),
      );
      if (builtin !== undefined) {
        return {
          function: { name, schema },
          ...(shape.result === undefined || catalogName(builtin.result) === shape.result
            ? {}
            : { problem: wrongResult }),
        };
      }
    }
    const provided = extensionOverloads(schema, name, scope.extensions).filter((fn) =>
      sameTypes(
        fn.arguments.map((type) => ({ name: type })),
        shape.arguments,
      ),
    );
    if (provided.length > 0) {
      useExtensions(schema, name, provided, scope.extensions);
      return {
        function: { name, schema },
        ...(shape.result === undefined ||
        provided.every((fn) => catalogName(fn.result) === shape.result)
          ? {}
          : { problem: wrongResult }),
      };
    }
    const declared = callableFunctions(scope.earlier()).filter(
      (fn) =>
        fn.identity.schema === schema &&
        fn.name === name &&
        sameTypes(fn.signature, shape.arguments),
    );
    if (declared.length > 0) {
      declared.forEach((fn) => scope.used?.(fn));
      return {
        function: { name, schema },
        ...(shape.result === undefined || declared.every(returns) ? {} : { problem: wrongResult }),
      };
    }
  }
  return {
    problem: {
      code: "UndeclaredFunction",
      message: `function ${text}(${(shape.display ?? shape.arguments).join(", ")}) does not exist`,
    },
  };
};

/** The function an event trigger runs, as the model records it. */
export const eventTriggerFunction = (
  trigger: DatabaseEventTrigger,
): { readonly name: string; readonly schema: string } | undefined => {
  const executed = isRecord(trigger.definition) ? trigger.definition["function"] : undefined;
  return isRecord(executed) &&
    typeof executed["name"] === "string" &&
    typeof executed["schema"] === "string"
    ? { name: executed["name"], schema: executed["schema"] }
    : undefined;
};

/** What holds a reference to a function. */
export type FunctionDependentKind =
  | "aggregate support"
  | "cast"
  | "check constraint"
  | "column default"
  | "conversion"
  | "domain constraint"
  | "domain default"
  | "event trigger"
  | "foreign-data wrapper"
  | "operator"
  | "operator class"
  | "partition key"
  | "function argument default"
  | "function body"
  | "function support"
  | "generated column"
  | "index"
  | "materialized view"
  | "policy"
  | "rule"
  | "statistics"
  | "text search parser"
  | "text search template"
  | "transform"
  | "trigger"
  | "view";

/** An object that calls a function. */
export interface FunctionDependent {
  /** The argument of a `function argument default`, by position. */
  readonly argument?: number;
  /** The key of a cast (`castKey`), which `identity` names as messages write it. */
  readonly cast?: string;
  /** The column of a default or generated column, or of a column CHECK. */
  readonly column?: string;
  /** The name of a CHECK constraint, when it has one; of a domain constraint. */
  readonly constraint?: string;
  /** The key of a conversion (`tableKey` of its identity), which `identity` names. */
  readonly conversion?: string;
  /** The name of an event trigger, which `identity` names too. */
  readonly eventTrigger?: string;
  /** The key of the family (`operatorFamilyKey`) of an `operator class`. */
  readonly family?: string;
  /** The name of a foreign-data wrapper, which `identity` names too. */
  readonly foreignData?: string;
  /** The key of the function whose argument default or body calls, for a function dependent. */
  readonly function?: string;
  /** The table, view, domain or function that holds the reference; the target of a trigger. */
  readonly identity: TableIdentity;
  /** The name of an index. */
  readonly index?: string;
  readonly kind: FunctionDependentKind;
  /** The access method of an `operator class`. */
  readonly method?: string;
  /** What a `rule` is on, as messages write it. */
  readonly on?: "table" | "view";
  /** The key of an operator (`operatorKey`), which `identity` names. */
  readonly operator?: string;
  /** The name of a policy, on the table `identity`. */
  readonly policy?: string;
  /** The name of a rule, on the relation `identity`. */
  readonly rule?: string;
  /** The name of a statistics object, which `identity` names too. */
  readonly statistics?: string;
  /** The key of a parser or template (`textSearchKey`), which `identity` names. */
  readonly textSearch?: string;
  /** The key of a transform (`transformId`), which `identity` names as messages write it. */
  readonly transform?: string;
  /** The name of a trigger. */
  readonly trigger?: string;
}

/** The `FunctionCall` records under a node. */
const callsIn = (node: unknown): readonly Record_[] => {
  const found: Record_[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isRecord(value)) {
      if (value["_tag"] === "FunctionCall" && typeof value["name"] === "string") {
        found.push(value);
      }
      Object.values(value).forEach(visit);
    }
  };
  visit(node);
  return found;
};

/**
 * The keys of the declared functions the resolved calls under `node` may reach. A call with several
 * candidates reaches all of them; built-in calls reach none.
 */
export const calledFunctionKeys = (
  node: unknown,
  functions: readonly DatabaseFunction[],
): ReadonlySet<string> => {
  const keys = new Set<string>();
  for (const call of callsIn(node)) {
    if (typeof call["schema"] !== "string" || call["schema"] === "pg_catalog") {
      continue;
    }
    for (const fn of candidates(
      functions,
      call["schema"],
      call["name"] as string,
      argumentCount(call),
      "call",
    )) {
      keys.add(functionKey(fn));
    }
  }
  return keys;
};

/**
 * Calls `visit` with every stored expression of the model and the object that holds it: view and
 * materialized view queries, CHECK constraints, column defaults, generated columns, index
 * expressions and predicates, partition keys, domain CHECK constraints and defaults, the `WHEN` of
 * triggers, policies, statistics expressions, rules, and the argument defaults and bodies of
 * functions.
 */
const storedExpressions = (
  model: DatabaseSchema,
  visit: (node: unknown, dependent: FunctionDependent) => void,
): void => {
  for (const table of model.tables) {
    const identity = table.identity;
    const constraints = (list: typeof table.constraints, column?: string) => {
      for (const item of list ?? []) {
        const properties = item.properties;
        const kind =
          item.kind === "Check"
            ? "check constraint"
            : item.kind === "Default"
              ? "column default"
              : item.kind === "Generated"
                ? "generated column"
                : undefined;
        if (kind !== undefined) {
          visit(properties["expression"], {
            kind,
            ...(column === undefined ? {} : { column }),
            ...(typeof properties["name"] === "string" && kind === "check constraint"
              ? { constraint: properties["name"] }
              : {}),
            identity,
          });
        }
      }
    };
    constraints(table.constraints);
    for (const column of table.columns ?? []) {
      constraints(column.constraints, column.name);
    }
    for (const index of table.indexes ?? []) {
      visit([index.terms, index.where], {
        identity,
        index: index.name,
        kind: "index",
      });
    }
    visit(table.options?.[partitionByOption], { identity, kind: "partition key" });
  }
  for (const domain of model.domains ?? []) {
    const { identity } = domain;
    for (const check of domainChecks(domain)) {
      visit(check.expression, { constraint: check.name, identity, kind: "domain constraint" });
    }
    visit(domain.definition[defaultKey], { identity, kind: "domain default" });
  }
  for (const view of model.views ?? []) {
    visit(view.query, {
      identity: view.identity,
      kind: isMaterialized(view) ? "materialized view" : "view",
    });
  }
  for (const trigger of model.triggers ?? []) {
    const definition = isRecord(trigger.definition) ? trigger.definition : {};
    visit(definition["when"], { identity: trigger.target, kind: "trigger", trigger: trigger.name });
  }
  for (const policy of model.policies ?? []) {
    visit(policyParts(policy), { identity: policy.target, kind: "policy", policy: policy.name });
  }
  for (const item of model.statistics ?? []) {
    visit(statisticsExpressions(item), {
      identity: item.identity,
      kind: "statistics",
      statistics: item.name,
    });
  }
  for (const rule of model.rules ?? []) {
    visit(ruleParts(rule), {
      identity: rule.target,
      kind: "rule",
      on: (model.views ?? []).some((view) => tableKey(view.identity) === tableKey(rule.target))
        ? "view"
        : "table",
      rule: rule.name,
    });
  }
  for (const fn of model.functions ?? []) {
    const args: unknown = fn.definition["arguments"];
    (Array.isArray(args) ? (args as unknown[]) : []).forEach((argument, at) => {
      if (isRecord(argument) && argument["default"] !== undefined) {
        visit(argument["default"], {
          argument: at,
          function: functionKey(fn),
          identity: fn.identity,
          kind: "function argument default",
        });
      }
    });
    visit(sqlBody(fn), {
      function: functionKey(fn),
      identity: fn.identity,
      kind: "function body",
    });
  }
};

/** The use of an operator a node is: its name, the schema as written, and its operand count. */
export const operatorUseOf = (
  node: Record_,
): { readonly arity: 1 | 2; readonly name: string; readonly schema?: string } | undefined => {
  const name =
    typeof node["operator"] === "string"
      ? node["operator"]
      : node["_tag"] === "InExpression" ||
          node["_tag"] === "InSubquery" ||
          node["_tag"] === "DistinctExpression"
        ? "="
        : node["_tag"] === "ConditionalExpression" && node["function"] === "NULLIF"
          ? "="
          : undefined;
  if (name === undefined) {
    return undefined;
  }
  const tag = node["_tag"];
  const schema = typeof node["schema"] === "string" ? { schema: node["schema"] } : {};
  return tag === "UnaryExpression"
    ? { arity: 1, name, ...schema }
    : tag === "BinaryExpression" ||
        tag === "QuantifiedComparison" ||
        tag === "QuantifiedSubquery" ||
        tag === "InExpression" ||
        tag === "InSubquery" ||
        tag === "DistinctExpression" ||
        tag === "ConditionalExpression"
      ? { arity: 2, name, ...schema }
      : undefined;
};

/**
 * The keys of the declared operators the operator uses under `node` may reach. Without typing the
 * operands (sound before exact), a use reaches every declared operator of its name and arity that
 * is visible, as a call reaches every overload of its name.
 */
export const calledOperatorKeys = (
  node: unknown,
  operators: readonly DatabaseOperator[],
): ReadonlySet<string> => {
  const keys = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isRecord(value)) {
      const use = operatorUseOf(value);
      if (use !== undefined) {
        visibleOperators(operators, use, use.arity).forEach((item) => keys.add(operatorKey(item)));
      }
      Object.values(value).forEach(visit);
    }
  };
  visit(node);
  return keys;
};

/**
 * The objects that name each declared text search configuration and dictionary in a `regconfig` or
 * `regdictionary` constant (ADR 0073 Decision 7.5), by `textSearchKey`: the stored expressions of
 * {@link storedExpressions}. The argument of a call counts when a candidate takes the type there.
 */
export const textSearchDependents = (
  model: DatabaseSchema,
): ReadonlyMap<string, readonly FunctionDependent[]> => {
  const scope = textSearchScopeOf(model);
  const functions = model.functions ?? [];
  const result = new Map<string, FunctionDependent[]>();
  storedExpressions(model, (node, dependent) => {
    for (const key of namedTextSearchKeys(node, scope, functions)) {
      result.set(key, [...(result.get(key) ?? []), dependent]);
    }
  });
  return result;
};

/** The declared index methods of the model, by name. */
const accessMethodsOf = (model: DatabaseSchema) =>
  new Map((model.accessMethods ?? []).map((method) => [method.name, method]));

/** The dependent an operator class is, for the function or operator its members use. */
const classDependent = ({ class: item, family }: OwnedUse): FunctionDependent => ({
  family: operatorFamilyKey(family),
  identity: item.identity,
  kind: "operator class",
  method: family.method,
});

/**
 * The objects that use each declared operator, by operator key: the stored expressions of
 * {@link storedExpressions}, whose operator uses reach every declared operator of their name and
 * arity that is visible, with the functions that hold them in `function`.
 */
export const operatorDependents = (
  model: DatabaseSchema,
): ReadonlyMap<string, readonly FunctionDependent[]> => {
  const operators = model.operators ?? [];
  const result = new Map<string, FunctionDependent[]>();
  storedExpressions(model, (node, dependent) => {
    for (const key of calledOperatorKeys(node, operators)) {
      result.set(key, [...(result.get(key) ?? []), dependent]);
    }
  });
  for (const item of operators) {
    for (const use of classesOwning(model.operatorFamilies, accessMethodsOf(model), {
      operator: (member) => isMemberOperator(item, member),
    })) {
      const key = operatorKey(item);
      result.set(key, [...(result.get(key) ?? []), classDependent(use)]);
    }
  }
  return result;
};

/**
 * The keys of the declared functions a cast written under `node` may run (ADR 0073 Decision 5.3).
 * PostgreSQL records a stored expression's dependency on the cast function, not on `pg_cast`
 * (checked on 18.7: `DROP CAST` leaves a view, `DROP FUNCTION` lists it). Without typing the
 * operand, a `CAST`, `::` or `type 'text'` reaches the function of every declared cast whose
 * target type it names. A cast applied without being written (implicit, assignment) is not seen.
 */
const calledCastFunctionKeys = (
  node: unknown,
  casts: readonly DatabaseCast[],
  functions: readonly DatabaseFunction[],
): ReadonlySet<string> => {
  const targets = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isRecord(value)) {
      if (value["_tag"] === "CastExpression" || value["_tag"] === "TypedLiteral") {
        const found = Result.getOrUndefined(
          toDataType(value["type"] as Parameters<typeof toDataType>[0]),
        );
        if (found !== undefined) {
          const { dimensions: _dimensions, modifiers: _modifiers, ...base } = found;
          targets.add(resolutionType(base as DataType));
        }
      }
      Object.values(value).forEach(visit);
    }
  };
  visit(node);
  const keys = new Set<string>();
  for (const item of targets.size === 0 ? [] : casts) {
    const ref = castFunction(item);
    const { dimensions: _dimensions, modifiers: _modifiers, ...target } = item.target as DataType;
    if (ref !== undefined && targets.has(resolutionType(target as DataType))) {
      functions.filter((fn) => isCastFunction(fn, ref)).forEach((fn) => keys.add(functionKey(fn)));
    }
  }
  return keys;
};

/**
 * The objects that call each declared function, by function key: views and materialized views,
 * indexes (expressions and predicates), CHECK constraints, column defaults, generated columns,
 * the argument defaults of functions, domain CHECK constraints and defaults, and triggers (the
 * executed function and the `WHEN` calls), rules (condition and actions) and the functions that
 * name it as their `SUPPORT` function (`function support`). A
 * call with several candidates depends on all of them. Built-in calls and calls to functions the
 * model does not declare have no entry.
 */
export const functionDependents = (
  model: DatabaseSchema,
): ReadonlyMap<string, readonly FunctionDependent[]> => {
  const functions = model.functions ?? [];
  const result = new Map<string, FunctionDependent[]>();
  const addKeys = (keys: Iterable<string>, dependent: FunctionDependent) => {
    for (const key of keys) {
      result.set(key, [...(result.get(key) ?? []), dependent]);
    }
  };
  const casts = model.casts ?? [];
  storedExpressions(model, (node, dependent) => {
    addKeys(calledFunctionKeys(node, functions), dependent);
    addKeys(calledCastFunctionKeys(node, casts, functions), dependent);
  });
  for (const trigger of model.triggers ?? []) {
    const definition = isRecord(trigger.definition) ? trigger.definition : {};
    const executed = definition["function"];
    // The executed function is the overload without input parameters.
    addKeys(
      functions
        .filter(
          (fn) =>
            isRecord(executed) &&
            fn.identity.schema === executed["schema"] &&
            fn.name === executed["name"] &&
            fn.signature.length === 0,
        )
        .map(functionKey),
      { identity: trigger.target, kind: "trigger", trigger: trigger.name },
    );
  }
  for (const item of model.eventTriggers ?? []) {
    // The executed function is the overload without input parameters.
    const executed = eventTriggerFunction(item);
    addKeys(
      functions
        .filter(
          (fn) =>
            executed !== undefined &&
            fn.identity.schema === executed.schema &&
            fn.name === executed.name &&
            fn.signature.length === 0,
        )
        .map(functionKey),
      { eventTrigger: item.name, identity: { name: item.name }, kind: "event trigger" },
    );
  }
  for (const item of model.foreignData ?? []) {
    if (item.kind !== "foreignDataWrapper") {
      continue;
    }
    // A wrapper runs its handler, which takes no argument, and its validator of `(text[], oid)`.
    for (const role of ["handler", "validator"] as const) {
      const ref = wrapperReference(item, role);
      if (ref !== undefined) {
        addKeys(
          functions
            .filter(
              (fn) =>
                fn.name === ref.name &&
                fn.identity.schema === ref.schema &&
                isWrapperFunction(fn, role),
            )
            .map(functionKey),
          { foreignData: item.name, identity: { name: item.name }, kind: "foreign-data wrapper" },
        );
      }
    }
  }
  for (const item of model.conversions ?? []) {
    // A conversion runs the overload of six arguments.
    const executed = conversionFunction(item);
    addKeys(
      functions
        .filter(
          (fn) =>
            executed !== undefined &&
            fn.identity.schema === executed.schema &&
            fn.name === executed.name &&
            fn.signature.length === 6,
        )
        .map(functionKey),
      { conversion: tableKey(item.identity), identity: item.identity, kind: "conversion" },
    );
  }
  for (const item of model.textSearch ?? []) {
    // A parser or template runs the overloads of the signatures PostgreSQL requires.
    for (const use of textSearchFunctionUses(item)) {
      addKeys(
        functions
          .filter((fn) => isTextSearchFunction(fn, use.function, use.parameter))
          .map(functionKey),
        {
          identity: item.identity,
          kind: item.kind === "parser" ? "text search parser" : "text search template",
          textSearch: textSearchKey(item),
        },
      );
    }
  }
  for (const item of model.casts ?? []) {
    // A cast runs the overload of the argument types it records.
    const ref = castFunction(item);
    if (ref !== undefined) {
      addKeys(functions.filter((fn) => isCastFunction(fn, ref)).map(functionKey), {
        cast: castKey(item),
        identity: { name: castText(item.source, item.target) },
        kind: "cast",
      });
    }
  }
  for (const fn of functions) {
    // A class owns the support functions it creates, with the class's input type on both sides.
    for (const use of classesOwning(model.operatorFamilies, accessMethodsOf(model), {
      function: (member) => isMemberFunction(fn, member.function),
    })) {
      addKeys([functionKey(fn)], classDependent(use));
    }
  }
  for (const item of model.operators ?? []) {
    // An operator runs its function and its estimators, with the types PostgreSQL requires.
    for (const { ref, types } of operatorFunctions(item)) {
      addKeys(functions.filter((fn) => isOperatorFunction(fn, ref, types)).map(functionKey), {
        identity: item.identity,
        kind: "operator",
        operator: operatorKey(item),
      });
    }
  }
  for (const item of model.transforms ?? []) {
    // A transform runs its functions, which take one `internal` argument.
    const { fromSql, toSql } = transformFunctions(item);
    addKeys(
      functions
        .filter((fn) =>
          [fromSql, toSql].some(
            (reference) => reference !== undefined && isTransformFunction(fn, reference),
          ),
        )
        .map(functionKey),
      {
        identity: { name: transformText(item) },
        kind: "transform",
        transform: transformId(item.type, item.language),
      },
    );
  }
  for (const fn of functions) {
    // An aggregate depends on its support functions, which it calls with its state type.
    if (isAggregate(fn)) {
      for (const support of aggregateSupports(fn)) {
        addKeys(
          functions
            .filter(
              (callee) =>
                !isAggregate(callee) &&
                !isProcedure(callee) &&
                callee.name === support.name &&
                callee.identity.schema === support.schema &&
                callee.signature.length === support.arguments,
            )
            .map(functionKey),
          { function: functionKey(fn), identity: fn.identity, kind: "aggregate support" },
        );
      }
    }
    const support = fn.definition["support"];
    if (isRecord(support)) {
      addKeys(
        functions
          .filter((callee) =>
            isSupportFunction(callee, { name: support["name"], schema: support["schema"] }),
          )
          .map(functionKey),
        { function: functionKey(fn), identity: fn.identity, kind: "function support" },
      );
    }
  }
  return result;
};

/**
 * The declared functions among `functions` that a resolved call reaches: the overloads of its
 * schema and name whose arity accepts its arguments. A call that is not resolved (no schema) or
 * names the catalog reaches none.
 */
export const callReaches = (
  call: Record_,
  functions: readonly DatabaseFunction[],
): readonly DatabaseFunction[] =>
  typeof call["schema"] !== "string" || call["schema"] === "pg_catalog"
    ? []
    : candidates(functions, call["schema"], call["name"] as string, argumentCount(call), "call");
