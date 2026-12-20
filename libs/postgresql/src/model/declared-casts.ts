import type {
  DatabaseCast,
  DatabaseDomain,
  DatabaseEnum,
  DatabaseFunction,
  DatabaseType,
  SchemaValue,
} from "@uncutsql/core";
import { tableKey } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { CreateCast, CreateCastMethod } from "../codecs/cast.ts";
import type { Statement } from "../codecs/schema.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { builtinCasts, builtinTypes } from "./builtin-catalog.ts";
import type { DataType } from "./data-type.ts";
import { extensionByName } from "./extensions/catalog.ts";
import type { CallProblem, CallScope } from "./function-calls.ts";
import { typeSyntax } from "./functions.ts";
import type { Properties } from "./functions.ts";
import { defaultNamespace } from "./identity.ts";
import { typeText } from "./routine-transforms.ts";
import { resolveTransformFunction } from "./transforms.ts";
import type { TransformFunction } from "./transforms.ts";
import { catalogBinaryCoercible, resolutionType } from "./type-resolution.ts";

/*
 * Declared casts (ADR 0073 Decision 5.1). A cast is `{ source, target, definition }` with the types
 * as model type values. The definition holds, defaults absent (Decision 2.2): `postgresql:function`
 * as `{ schema, name, arguments }` for `WITH FUNCTION`, `postgresql:method` as `"binary"` or `"inout"`
 * otherwise, and `postgresql:context` as `"assignment"` or `"implicit"` when the cast is not
 * explicit-only. Casts have no owner and no schema. The built-in casts (`builtinCasts()`) and those of
 * declared catalog extensions are not in the model.
 */

const castFunctionKey = "postgresql:function";
const castMethodKey = "postgresql:method";
const castContextKey = "postgresql:context";

/** The function a cast runs: the overload found by its name and input types. */
export interface CastFunctionReference {
  readonly arguments: readonly SchemaValue[];
  readonly name: string;
  readonly schema: string;
}

/**
 * The key of a cast, the one the core model compares by. Local, as core exports `castObjects` and
 * not its key (`libs/core/src/model.ts`).
 */
export const castKey = (cast: Pick<DatabaseCast, "source" | "target">): string =>
  JSON.stringify([cast.source, cast.target]);

/** The casts in the model's order: by key. */
export const orderCasts = (casts: readonly DatabaseCast[]): readonly DatabaseCast[] =>
  casts.toSorted((left, right) => compareCodePoints(castKey(left), castKey(right)));

/** `cast from type s to type t`, as `CastCreate` words it. */
export const castText = (source: unknown, target: unknown): string =>
  `cast from ${typeText(source)} to ${typeText(target)}`;

/** The function a cast runs, as the model records it. */
export const castFunction = (cast: DatabaseCast): CastFunctionReference | undefined => {
  const found = cast.definition[castFunctionKey];
  return isRecord(found) &&
    typeof found["name"] === "string" &&
    typeof found["schema"] === "string" &&
    Array.isArray(found["arguments"])
    ? (found as unknown as CastFunctionReference)
    : undefined;
};

/** Whether the declared function `fn` is the one `reference` names. */
export const isCastFunction = (fn: DatabaseFunction, reference: CastFunctionReference): boolean =>
  fn.name === reference.name &&
  fn.identity.schema === reference.schema &&
  fn.signature.length === reference.arguments.length &&
  fn.signature.every(
    (type, at) =>
      isRecord(type) &&
      resolutionType(type as DataType) === resolutionType(reference.arguments[at] as DataType),
  );

/** The model of `CREATE CAST`. */
const castModel = (
  source: Properties,
  target: Properties,
  how: {
    readonly context?: "ASSIGNMENT" | "IMPLICIT";
    readonly function?: CastFunctionReference;
    readonly method: CreateCastMethod;
  },
): DatabaseCast => ({
  definition: {
    ...(how.function === undefined
      ? { [castMethodKey]: how.method }
      : { [castFunctionKey]: how.function as unknown as SchemaValue }),
    ...(how.context === undefined ? {} : { [castContextKey]: how.context.toLowerCase() }),
  },
  source: source as SchemaValue,
  target: target as SchemaValue,
});

/** What replay holds of the types a cast names. */
export interface CastTypes {
  readonly domains: ReadonlyMap<string, DatabaseDomain>;
  readonly enums: ReadonlyMap<string, DatabaseEnum>;
  readonly types: ReadonlyMap<string, DatabaseType>;
}

/** The physical properties of a type (`typlen`, `typbyval`, `typalign`). */
export interface Physical {
  readonly align: string;
  readonly byValue: boolean;
  readonly length: number;
}

/** What `CreateCast` asks of the types: their kind (`typtype`) and physical properties. */
export interface TypeFacts {
  readonly array: boolean;
  /** `p`seudo, `b`ase, `c`omposite, `d`omain, `e`num, `r`ange. */
  readonly kind: "b" | "c" | "d" | "e" | "p" | "r";
  /** `undefined` where the model does not hold them (extension types, `LIKE` of one). */
  readonly physical?: Physical;
}

const catalogIndex = (() => {
  let index: ReadonlyMap<string, ReturnType<typeof builtinTypes>[number]> | undefined;
  return () => (index ??= new Map(builtinTypes().map((type) => [type.name, type])));
})();

const letters: Readonly<Record<string, string>> = { char: "c", double: "d", int2: "s", int4: "i" };

const userKey = (type: Properties): string =>
  tableKey({
    name: String(type["name"]),
    schema: typeof type["schema"] === "string" ? type["schema"] : defaultNamespace,
  });

const kinds = { b: "b", c: "c", d: "d", e: "e", m: "r", p: "p", r: "r" } as const;

/**
 * The facts of `type`, or `undefined` for a type the model does not hold. A base type that is
 * declared with `LIKE` takes what it does not write from the other type.
 */
export const typeFacts = (type: Properties, scope: CastTypes, depth = 0): TypeFacts | undefined => {
  if (depth > 16) {
    return undefined;
  }
  const row = catalogIndex().get(resolutionType(type as DataType));
  if (row !== undefined) {
    return {
      array: row.typlen === -1 && row.element !== undefined,
      kind: kinds[row.typtype as keyof typeof kinds] ?? "b",
      physical: { align: row.typalign, byValue: row.typbyval, length: row.typlen },
    };
  }
  if (type["dimensions"] !== undefined) {
    const { dimensions: _dimensions, ...element } = type;
    const inner = typeFacts(element, scope, depth + 1);
    return inner === undefined
      ? undefined
      : {
          array: true,
          kind: "b",
          physical: {
            align: inner.physical?.align === "d" ? "d" : "i",
            byValue: false,
            length: -1,
          },
        };
  }
  if (typeof type["kind"] !== "string" || typeof type["name"] !== "string") {
    return undefined;
  }
  const key = userKey(type);
  if (type["kind"] === "enum" || scope.enums.has(key)) {
    return { array: false, kind: "e", physical: { align: "i", byValue: true, length: 4 } };
  }
  const domain = scope.domains.get(key);
  if (domain !== undefined) {
    const base = domain.definition["postgresql:type"];
    const inner = isRecord(base) ? typeFacts(base as Properties, scope, depth + 1) : undefined;
    return {
      array: false,
      kind: "d",
      ...(inner?.physical === undefined ? {} : { physical: inner.physical }),
    };
  }
  const declared = scope.types.get(key);
  if (declared === undefined) {
    return undefined;
  }
  if (declared.kind === "composite" || declared.kind === "range") {
    return {
      array: false,
      kind: declared.kind === "range" ? "r" : "c",
      physical: { align: "d", byValue: false, length: -1 },
    };
  }
  if (declared.kind !== "base") {
    return undefined;
  }
  const { definition } = declared;
  const like = definition["postgresql:like"];
  const liked = isRecord(like)
    ? typeFacts(like as Properties, scope, depth + 1)?.physical
    : undefined;
  if (isRecord(like) && liked === undefined) {
    return { array: false, kind: "b" };
  }
  const length = definition["postgresql:internallength"];
  const byValue = definition["postgresql:passedbyvalue"];
  const align = definition["postgresql:alignment"];
  return {
    array: false,
    kind: "b",
    physical: {
      align: typeof align === "string" ? (letters[align] ?? "i") : (liked?.align ?? "i"),
      byValue: typeof byValue === "boolean" ? byValue : (liked?.byValue ?? false),
      length: typeof length === "number" ? length : (liked?.length ?? -1),
    },
  };
};

/** The cast table the checks read: the declared casts and the extensions' casts. */
export interface CastTable {
  readonly casts: ReadonlyMap<string, DatabaseCast>;
  /** The names of the declared extensions. */
  readonly extensions: readonly string[];
}

/** Whether PostgreSQL's `IsBinaryCoercible` holds from `from` to `to`; `undefined` where the model cannot tell. */
export const isBinaryCoercible = (
  from: Properties,
  to: Properties,
  scope: CastTypes,
  table: CastTable,
  depth = 0,
): boolean | undefined => {
  const [source, target] = [resolutionType(from as DataType), resolutionType(to as DataType)];
  if (source === target || ["any", "anyelement", "anycompatible"].includes(target)) {
    return true;
  }
  const facts = typeFacts(from, scope);
  const wanted = typeFacts(to, scope);
  if (facts === undefined || wanted === undefined || depth > 16) {
    return undefined;
  }
  if (["anyarray", "anycompatiblearray"].includes(target)) {
    return facts.array;
  }
  if (["anynonarray", "anycompatiblenonarray"].includes(target)) {
    return !facts.array;
  }
  if (target === "anyenum") {
    return facts.kind === "e";
  }
  if (target === "anyrange") {
    return facts.kind === "r";
  }
  if (target === "record" && facts.kind === "c") {
    return true;
  }
  if (facts.kind === "d") {
    const base = scope.domains.get(userKey(from))?.definition["postgresql:type"];
    if (isRecord(base)) {
      return isBinaryCoercible(base as Properties, to, scope, table, depth + 1);
    }
    return undefined;
  }
  if (catalogBinaryCoercible(source, target)) {
    return true;
  }
  const declared = table.casts.get(
    castKey({ source: from as SchemaValue, target: to as SchemaValue }),
  );
  return declared !== undefined && declared.definition[castMethodKey] === "binary";
};

/** The cast a built-in table, a declared extension or the model already holds, as a message line. */
export const existingCast = (
  source: Properties,
  target: Properties,
  table: CastTable,
):
  | { readonly kind: "builtin" }
  | { readonly extension: string; readonly kind: "extension" }
  | { readonly kind: "declared" }
  | undefined => {
  const key = castKey({ source: source as SchemaValue, target: target as SchemaValue });
  if (table.casts.has(key)) {
    return { kind: "declared" };
  }
  const [from, to] = [resolutionType(source as DataType), resolutionType(target as DataType)];
  if (builtinCasts().some((cast) => cast.source === from && cast.target === to)) {
    return { kind: "builtin" };
  }
  const [left, right] = [typeText(source), typeText(target)];
  for (const name of table.extensions) {
    if (
      extensionByName(name)?.casts.some((cast) => cast.source === left && cast.target === right) ===
      true
    ) {
      return { extension: name, kind: "extension" };
    }
  }
  return undefined;
};

const problem = (code: string, message: string): CallProblem => ({ code, message });
const invalid = (message: string): CallProblem => problem("IncompatibleChange", message);

/** What `CreateCast` decides on a cast `WITH FUNCTION`, after the function is found. */
const functionProblem = (
  fn: TransformFunction,
  source: Properties,
  target: Properties,
  scope: CastTypes,
  table: CastTable,
): CallProblem | undefined => {
  const types = fn.types;
  const count = types?.arguments.length ?? fn.arguments.length;
  if (count < 1 || count > 3) {
    return invalid("cast function must take one to three arguments");
  }
  const first = types?.arguments[0];
  if (first !== undefined && isBinaryCoercible(source, first, scope, table) === false) {
    return invalid(
      "argument of cast function must match or be binary-coercible from source data type",
    );
  }
  const [second, third] = [types?.arguments[1], types?.arguments[2]];
  if (count > 1 && second !== undefined && resolutionType(second as DataType) !== "int4") {
    return invalid("second argument of cast function must be type integer");
  }
  if (count > 2 && third !== undefined && resolutionType(third as DataType) !== "bool") {
    return invalid("third argument of cast function must be type boolean");
  }
  if (
    types?.result !== undefined &&
    isBinaryCoercible(types.result, target, scope, table) === false
  ) {
    return invalid(
      "return data type of cast function must match or be binary-coercible to target data type",
    );
  }
  // PostgreSQL 18 checks `prokind` alone: aggregates and window functions are "not normal".
  if (fn.kind !== "function") {
    return invalid("cast function must be a normal function");
  }
  if (fn.setReturning) {
    return invalid("cast function must not return a set");
  }
  return undefined;
};

/** What `CreateCast` decides on `WITHOUT FUNCTION`: physical compatibility, then the refused kinds. */
const binaryProblem = (
  source: Properties,
  target: Properties,
  scope: CastTypes,
): CallProblem | undefined => {
  const [from, to] = [typeFacts(source, scope), typeFacts(target, scope)];
  // Planner decision: a type whose physical properties the model does not hold is not checked.
  if (from === undefined || to === undefined) {
    return undefined;
  }
  const [left, right] = [from.physical, to.physical];
  if (
    left !== undefined &&
    right !== undefined &&
    (left.length !== right.length || left.byValue !== right.byValue || left.align !== right.align)
  ) {
    return invalid("source and target data types are not physically compatible");
  }
  if (from.kind === "c" || to.kind === "c") {
    return invalid("composite data types are not binary-compatible");
  }
  if (from.kind === "e" || to.kind === "e") {
    return invalid("enum data types are not binary-compatible");
  }
  if (from.array || to.array) {
    return invalid("array data types are not binary-compatible");
  }
  if (from.kind === "d" || to.kind === "d") {
    return invalid("domain data types must not be marked binary-compatible");
  }
  return undefined;
};

/** The model of a cast, or why `CREATE CAST` refuses it. */
export interface CastCreation {
  readonly cast?: DatabaseCast;
  readonly problem?: CallProblem;
}

/**
 * The checks of `CreateCast` after the types resolved and are no pseudo-types, in its order: the
 * function and its signature or the physical compatibility, then source equal to target and the
 * duplicate (`CastCreate`).
 */
export const createCast = (
  statement: CreateCast,
  source: Properties,
  target: Properties,
  scope: CastTypes,
  table: CastTable,
  calls: CallScope,
): CastCreation => {
  let reference: CastFunctionReference | undefined;
  let count = 0;
  if (statement.function !== undefined) {
    const resolved = resolveTransformFunction(statement.function, calls);
    if (resolved.problem !== undefined) {
      return { problem: resolved.problem };
    }
    const fn = resolved.function!;
    const found = functionProblem(fn, source, target, scope, table);
    if (found !== undefined) {
      return { problem: found };
    }
    count = fn.arguments.length;
    reference = {
      arguments: (fn.types?.arguments ?? []).map(
        (type, at) => (type ?? { name: fn.arguments[at]! }) as SchemaValue,
      ),
      name: fn.name,
      schema: fn.schema,
    };
  } else if (statement.method === "binary") {
    const found = binaryProblem(source, target, scope);
    if (found !== undefined) {
      return { problem: found };
    }
  }
  // Source and target may be the same only for a length coercion function, which takes more than one argument.
  if (resolutionType(source as DataType) === resolutionType(target as DataType) && count < 2) {
    return { problem: invalid("source data type and target data type are the same") };
  }
  const existing = existingCast(source, target, table);
  if (existing !== undefined) {
    return {
      problem: problem(
        "DuplicateCast",
        `cast from type ${typeText(source)} to type ${typeText(target)} already exists`,
      ),
    };
  }
  return {
    cast: castModel(source, target, {
      ...(statement.context === undefined ? {} : { context: statement.context }),
      ...(reference === undefined ? {} : { function: reference }),
      method: statement.method,
    }),
  };
};

/**
 * The statements that write `items`, in model order (ADR 0073 Decision 2.5), or an `error` for a
 * definition that is not the model of this dialect.
 */
export const castStatements = (
  items: readonly DatabaseCast[],
): { readonly error: string } | { readonly statements: readonly Statement[] } => {
  const statements: Statement[] = [];
  for (const item of orderCasts(items)) {
    const source = typeSyntax(item.source);
    const target = typeSyntax(item.target);
    const reference = castFunction(item);
    const arguments_ = reference?.arguments.map((argument) => typeSyntax(argument));
    const method = item.definition[castMethodKey];
    const context = item.definition[castContextKey];
    if (
      source === undefined ||
      target === undefined ||
      (reference !== undefined && arguments_!.some((argument) => argument === undefined)) ||
      (reference === undefined && method !== "binary" && method !== "inout") ||
      (reference !== undefined && method !== undefined) ||
      (context !== undefined && context !== "assignment" && context !== "implicit")
    ) {
      return {
        error: `Cast from ${typeText(item.source)} to ${typeText(item.target)} has a definition PostgreSQL does not represent`,
      };
    }
    statements.push({
      _tag: "CreateCast",
      ...(context === undefined
        ? {}
        : { context: context === "assignment" ? ("ASSIGNMENT" as const) : ("IMPLICIT" as const) }),
      ...(reference === undefined
        ? {}
        : {
            function: {
              arguments: arguments_!.map((type) => ({ type: type! })),
              name: reference.name,
              schema: reference.schema,
            },
          }),
      method: reference === undefined ? (method as CreateCastMethod) : "function",
      source: source as TypeName,
      target: target as TypeName,
    });
  }
  return { statements };
};
