// PostgreSQL's type resolution (documentation, Type Conversion, sections 10.2 to 10.6; ADR 0057
// Decision 2.2): operator and function resolution over the built-in catalog, declared functions and
// the functions of declared extensions, and the common type of `UNION`, `CASE` and the like. Types
// are `pg_type.typname`s inside the module (`int4`, `_int4`); a type the catalog does not hold (an
// enum, a composite or an extension type) is a label that only equals itself and the polymorphic
// pseudo-types.
import { typeNames } from "../codecs/type-name.ts";
import {
  builtinCasts,
  builtinFunctions,
  builtinOperators,
  builtinTypes,
} from "./builtin-catalog.ts";
import type { BuiltinFunction } from "./builtin-catalog.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";

/**
 * The type of a bare string literal or `NULL`, until a context resolves it: `unknown` for the
 * resolution rules, `text` where nothing does. Compared by identity.
 */
export const literal: DataType = Object.freeze({ name: "text" as const });

/** A type, `literal`, or `undefined` for one the dialect cannot give. */
export type Typed = DataType | undefined;

/** The names `format_type` gives, by `pg_type.typname`. */
const typnames: Readonly<Record<string, string>> = {
  '"bit"': "bit",
  '"char"': "char",
  bigint: "int8",
  "bit varying": "varbit",
  boolean: "bool",
  character: "bpchar",
  "character varying": "varchar",
  "double precision": "float8",
  integer: "int4",
  real: "float4",
  smallint: "int2",
  "timestamp without time zone": "timestamp",
  "timestamp with time zone": "timestamptz",
  "time without time zone": "time",
  "time with time zone": "timetz",
};
const formatNames: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(typnames).map(([format, typname]) => [typname, format]),
);

/** A resolution type: a `typname`, or a label for a type the catalog does not hold. */
type Ty = string;
const unknown = "unknown";

const foreign = new Map<string, DataType>();

const lazy = <A>(make: () => A): (() => A) => {
  let value: A | undefined;
  return () => (value ??= make());
};

const typeIndex = lazy(() => new Map(builtinTypes().map((type) => [type.name, type])));
const implicitCasts = lazy(
  () =>
    new Set(
      builtinCasts().flatMap((cast) =>
        cast.context === "implicit" ? [`${cast.source}>${cast.target}`] : [],
      ),
    ),
);

const baseTy = (type: DataType): Ty => {
  if (type.kind === undefined && type.schema === undefined) {
    const typname = typnames[type.name] ?? type.name;
    if (typeIndex().has(typname)) {
      return typname;
    }
  }
  const label = `${type.kind ?? "type"}:${type.schema ?? ""}.${type.name}`;
  const { dimensions: _dimensions, ...rest } = type as DataType & { dimensions?: number };
  foreign.set(label, rest as DataType);
  return label;
};

const tyOf = (type: DataType): Ty => {
  const base = baseTy(type);
  if (type.dimensions === undefined) {
    return base;
  }
  return typeIndex().get(base)?.array ?? `${base}[]`;
};

const elementOf = (ty: Ty): Ty | undefined =>
  ty.endsWith("[]") ? ty.slice(0, -2) : typeIndex().get(ty)?.element;

const arrayTy = (ty: Ty): Ty | undefined =>
  typeIndex().get(ty)?.array ?? (typeIndex().has(ty) ? undefined : `${ty}[]`);

const isArray = (ty: Ty): boolean => elementOf(ty) !== undefined && ty !== "name" && ty !== "point";

/** The model type of a resolution type, or `undefined` where the model cannot write it. */
const dataTypeOf = (ty: Ty): Typed => {
  const element = isArray(ty) ? elementOf(ty) : undefined;
  if (element !== undefined) {
    const inner = dataTypeOf(element);
    return inner && (inner.dimensions === undefined ? { ...inner, dimensions: 1 } : inner);
  }
  if (foreign.has(ty)) {
    return foreign.get(ty);
  }
  const format = formatNames[ty] ?? ty;
  // A bare `character` is `bpchar`, which a model type cannot write.
  return ty === "bpchar" || (!(typeNames as readonly string[]).includes(format) && ty !== "record")
    ? undefined
    : ({ name: format } as DataType);
};

const categoryOf = (ty: Ty): string => {
  const type = typeIndex().get(ty);
  if (type !== undefined) {
    return type.category;
  }
  return ty.endsWith("[]")
    ? "A"
    : ty.startsWith("enum:")
      ? "E"
      : ty.startsWith("composite:")
        ? "C"
        : "X";
};
const preferredOf = (ty: Ty): boolean => typeIndex().get(ty)?.preferred === true;
const isEnum = (ty: Ty): boolean =>
  ty.startsWith("enum:") || (ty.endsWith("[]") === false && typeIndex().get(ty)?.typtype === "e");
const isComposite = (ty: Ty): boolean =>
  ty.startsWith("composite:") || typeIndex().get(ty)?.typtype === "c";

const polymorphic = new Set([
  "any",
  "anyelement",
  "anyarray",
  "anynonarray",
  "anyenum",
  "anyrange",
  "anymultirange",
  "anycompatible",
  "anycompatiblearray",
  "anycompatiblenonarray",
  "anycompatiblerange",
  "anycompatiblemultirange",
]);

/** `from` converts to `to` in an implicit context (`pg_cast`, element by element for arrays). */
const implicit = (from: Ty, to: Ty): boolean => {
  if (from === to || implicitCasts().has(`${from}>${to}`)) {
    return true;
  }
  if (to === "record" && isComposite(from)) {
    return true;
  }
  const [source, target] = [elementOf(from), elementOf(to)];
  return source !== undefined && target !== undefined && implicit(source, target);
};

/** What `select_common_type` makes of the types: the one all convert to, or `undefined`. */
const commonTy = (tys: readonly Ty[]): Ty | undefined => {
  const known = tys.filter((ty) => ty !== unknown);
  let [chosen] = known;
  if (chosen === undefined) {
    return unknown;
  }
  const category = categoryOf(chosen);
  let preferred = preferredOf(chosen);
  for (const next of known) {
    if (next === chosen) {
      continue;
    }
    if (categoryOf(next) !== category) {
      return undefined;
    }
    if (!preferred && implicit(chosen, next) && !implicit(next, chosen)) {
      chosen = next;
      preferred = preferredOf(next);
    }
  }
  return chosen;
};

/** The element and common types the polymorphic parameters fix, or `undefined` when they clash. */
interface Fixed {
  readonly compatible: Ty | undefined;
  readonly element: Ty | undefined;
}

const fix = (args: readonly Ty[], params: readonly string[]): Fixed | undefined => {
  const elements: Ty[] = [];
  const compatibles: Ty[] = [];
  for (const [at, param] of params.entries()) {
    const arg = args[at]!;
    if (!polymorphic.has(param) || param === "any" || arg === unknown) {
      continue;
    }
    switch (param) {
      case "anyelement": {
        elements.push(arg);
        break;
      }
      case "anynonarray": {
        if (isArray(arg)) {
          return undefined;
        }
        elements.push(arg);
        break;
      }
      case "anyenum": {
        if (!isEnum(arg)) {
          return undefined;
        }
        elements.push(arg);
        break;
      }
      case "anyarray": {
        const element = isArray(arg) ? elementOf(arg) : undefined;
        if (element === undefined) {
          return undefined;
        }
        elements.push(element);
        break;
      }
      case "anycompatible": {
        compatibles.push(arg);
        break;
      }
      case "anycompatiblenonarray": {
        if (isArray(arg)) {
          return undefined;
        }
        compatibles.push(arg);
        break;
      }
      case "anycompatiblearray": {
        const element = isArray(arg) ? elementOf(arg) : undefined;
        if (element === undefined) {
          return undefined;
        }
        compatibles.push(element);
        break;
      }
      default: {
        // Range types have no model type: not resolved.
        return undefined;
      }
    }
  }
  if (elements.some((element) => element !== elements[0])) {
    return undefined;
  }
  const compatible = commonTy(compatibles);
  if (
    compatible === undefined ||
    (compatibles.length > 0 && !compatibles.every((ty) => implicit(ty, compatible)))
  ) {
    return undefined;
  }
  return { compatible: compatibles.length === 0 ? undefined : compatible, element: elements[0] };
};

/** A candidate: its parameter types for the call, and what it stands for. */
interface Candidate<Value> {
  readonly params: readonly string[];
  readonly result: string;
  readonly value: Value;
}

const accepts = (arg: Ty | "?", param: string): boolean => {
  if (arg === "?" || arg === unknown || param === "any") {
    return true;
  }
  if (polymorphic.has(param)) {
    return true;
  }
  return implicit(arg, param);
};

const viable = <Value>(candidate: Candidate<Value>, args: readonly (Ty | "?")[]): boolean =>
  candidate.params.length === args.length &&
  args.every((arg, at) => accepts(arg, candidate.params[at]!)) &&
  fix(
    args.map((arg) => (arg === "?" ? unknown : arg)),
    candidate.params,
  ) !== undefined;

/**
 * `func_select_candidate`: the best of several candidates by exact matches, preferred types, the
 * categories unknown literals take, and the one type of the known arguments. `undefined` when
 * several remain.
 */
const select = <Value>(
  candidates: readonly Candidate<Value>[],
  args: readonly Ty[],
): Candidate<Value> | undefined => {
  let left = candidates;
  if (left.length === 0) {
    return undefined;
  }
  const narrow = (keep: (candidate: Candidate<Value>) => number) => {
    const scores = left.map(keep);
    const best = Math.max(...scores);
    left = left.filter((_, at) => scores[at] === best);
  };
  narrow(
    (candidate) => args.filter((arg, at) => arg !== unknown && candidate.params[at] === arg).length,
  );
  if (left.length === 1) {
    return left[0];
  }
  narrow(
    (candidate) =>
      args.filter(
        (arg, at) =>
          arg !== unknown &&
          candidate.params[at] !== arg &&
          categoryOf(candidate.params[at]!) === categoryOf(arg) &&
          preferredOf(candidate.params[at]!),
      ).length,
  );
  if (left.length === 1) {
    return left[0];
  }
  const unknowns = args.flatMap((arg, at) => (arg === unknown ? [at] : []));
  if (unknowns.length > 0) {
    const chosen = new Map<number, { category: string; preferred: boolean }>();
    for (const at of unknowns) {
      const categories = new Set(left.map((candidate) => categoryOf(candidate.params[at]!)));
      const category = categories.has("S")
        ? "S"
        : categories.size === 1
          ? [...categories][0]!
          : undefined;
      if (category === undefined) {
        return undefined;
      }
      chosen.set(at, {
        category,
        preferred: left.some(
          (candidate) =>
            categoryOf(candidate.params[at]!) === category && preferredOf(candidate.params[at]!),
        ),
      });
    }
    const kept = left.filter((candidate) =>
      unknowns.every((at) => {
        const { category, preferred } = chosen.get(at)!;
        const param = candidate.params[at]!;
        return categoryOf(param) === category && (!preferred || preferredOf(param));
      }),
    );
    if (kept.length === 0) {
      return undefined;
    }
    left = kept;
    if (left.length === 1) {
      return left[0];
    }
    const knownTypes = new Set(args.filter((arg) => arg !== unknown));
    if (knownTypes.size === 1) {
      const [only] = [...knownTypes];
      const fits = left.filter((candidate) =>
        unknowns.every(
          (at) => candidate.params[at] === only || accepts(only!, candidate.params[at]!),
        ),
      );
      return fits.length === 1 ? fits[0] : undefined;
    }
  }
  return undefined;
};

/** The result type of a chosen candidate, its polymorphic result fixed by the arguments. */
const resultTy = (result: string, fixed: Fixed | undefined): Ty | undefined => {
  switch (result) {
    case "anyelement":
    case "anynonarray":
    case "anyenum": {
      return fixed?.element;
    }
    case "anyarray": {
      return fixed?.element === undefined ? undefined : arrayTy(fixed.element);
    }
    case "anycompatible": {
      return fixed?.compatible === unknown ? "text" : fixed?.compatible;
    }
    case "anycompatiblearray": {
      return fixed?.compatible === undefined || fixed.compatible === unknown
        ? undefined
        : arrayTy(fixed.compatible);
    }
    case "unknown": {
      return undefined;
    }
    default: {
      return polymorphic.has(result) ? undefined : result;
    }
  }
};

interface Resolved<Value> {
  readonly candidate: Candidate<Value>;
  readonly fixed: Fixed | undefined;
  readonly type: Ty | undefined;
}

/**
 * Resolves a call among `candidates`: an exact match, else the viable ones narrowed by PostgreSQL's
 * rules. Arguments the dialect cannot type (`?`) match anything, and the call resolves only when
 * every viable candidate gives the same concrete result.
 */
const resolve = <Value>(
  candidates: readonly Candidate<Value>[],
  args: readonly (Ty | "?")[],
  exact: readonly Ty[],
): Resolved<Value> | undefined => {
  const typed = args.every((arg) => arg !== "?");
  const same = candidates.find(
    (candidate) =>
      candidate.params.length === exact.length &&
      exact.every((arg, at) => candidate.params[at] === arg) &&
      !candidate.params.some((param) => polymorphic.has(param)),
  );
  const found = typed ? same : undefined;
  const survivors = candidates.filter((candidate) => viable(candidate, args));
  const chosen = found ?? (typed ? select(survivors, args as Ty[]) : undefined);
  const fixedOf = (candidate: Candidate<Value>) =>
    fix(
      args.map((arg) => (arg === "?" ? unknown : arg)),
      candidate.params,
    );
  if (chosen !== undefined) {
    const fixed = fixedOf(chosen);
    return { candidate: chosen, fixed, type: resultTy(chosen.result, fixed) };
  }
  // Whichever candidate PostgreSQL picks, they agree on the type.
  const results = survivors.map((candidate) => resultTy(candidate.result, undefined));
  const [first] = results;
  return survivors.length > 0 && first !== undefined && results.every((result) => result === first)
    ? { candidate: survivors[0]!, fixed: undefined, type: first }
    : undefined;
};

const argTys = (args: readonly Typed[]): (Ty | "?")[] =>
  args.map((arg) => (arg === undefined ? "?" : arg === literal ? unknown : tyOf(arg)));

const operatorCall = (
  name: string,
  left: Typed | "none",
  right: Typed,
): Resolved<undefined> | undefined => {
  const prefix = left === "none";
  const candidates = builtinOperators()
    .filter((operator) => operator.name === name && (operator.left === undefined) === prefix)
    .flatMap((operator): Candidate<undefined>[] =>
      operator.right === undefined
        ? []
        : [
            {
              params: prefix ? [operator.right] : [operator.left!, operator.right],
              result: operator.result,
              value: undefined,
            },
          ],
    );
  const args = argTys(prefix ? [right] : [left, right]);
  // An unknown operand of a binary operator is first taken to be of the other operand's type.
  const exact = args.map((arg, at) => (arg === unknown && args.length === 2 ? args[1 - at]! : arg));
  return resolve(
    candidates,
    args,
    exact.filter((arg): arg is Ty => arg !== "?"),
  );
};

/** What `left op right` is (`left` is `"none"` for a prefix operator); `undefined` unresolved. */
export const operatorResult = (name: string, left: Typed | "none", right: Typed): Typed => {
  const found = operatorCall(name, left, right);
  return found?.type === undefined ? undefined : dataTypeOf(found.type);
};

/**
 * What `NULLIF(left, right)` is: the type `=` takes its left operand to, as PostgreSQL coerces the
 * first argument to the operator's. `undefined` where `=` does not resolve.
 */
export const nullifResult = (left: Typed, right: Typed): Typed => {
  if (left === literal && right === literal) {
    return literal;
  }
  const found = operatorCall("=", left, right);
  const param = found?.candidate.params[0];
  if (found === undefined || param === undefined) {
    return undefined;
  }
  if (param === "record") {
    return left === literal ? undefined : left;
  }
  const type = resultTy(param, found.fixed);
  // The result is the first argument or NULL: it keeps the argument's modifiers.
  return type !== undefined && left !== undefined && left !== literal && tyOf(left) === type
    ? left
    : type === undefined
      ? undefined
      : dataTypeOf(type);
};

/** A function the model holds, as a candidate of a call. */
export interface CallCandidate<Value> {
  readonly defaults: number;
  /** The input parameter types as `DataType`s; `undefined` for one the model cannot give. */
  readonly parameters: readonly (DataType | "any" | undefined)[];
  readonly result: DataType | undefined;
  readonly value: Value;
  readonly variadic?: boolean;
}

const expand = (
  params: readonly string[],
  defaults: number,
  variadic: string | undefined,
  count: number,
): readonly string[] | undefined => {
  if (variadic !== undefined) {
    const fixed = params.slice(0, -1);
    return count >= params.length
      ? [...fixed, ...Array<string>(count - fixed.length).fill(variadic)]
      : undefined;
  }
  return count <= params.length && count >= params.length - defaults
    ? params.slice(0, count)
    : undefined;
};

const catalogCall = (
  fn: BuiltinFunction,
  count: number,
): Candidate<BuiltinFunction> | undefined => {
  const params = expand(fn.argumentTypes, fn.defaults, fn.variadic, count);
  return params === undefined || fn.kind === "procedure"
    ? undefined
    : { params, result: fn.result, value: fn };
};

/** The extra candidates a call resolves among, besides the catalog. */
export interface Extras {
  /** Whether the catalog functions are visible (no schema, or `pg_catalog`). */
  readonly catalog: boolean;
  readonly declared: readonly CallCandidate<unknown>[];
  readonly name: string;
}

/**
 * The type of a call to `name` with `args` (`undefined` for `f(*)`: no arguments): resolved among
 * the catalog, the declared functions and the declared extensions' functions.
 */
export const functionResult = (extras: Extras, args: readonly Typed[]): Typed => {
  const count = args.length;
  const catalog = extras.catalog
    ? builtinFunctions().flatMap((fn) => {
        const candidate = fn.name === extras.name ? catalogCall(fn, count) : undefined;
        return candidate ? [candidate as Candidate<unknown>] : [];
      })
    : [];
  const declared = extras.declared.flatMap((fn): Candidate<unknown>[] => {
    const params = fn.parameters.map((parameter) =>
      parameter === undefined ? "any" : parameter === "any" ? "any" : tyOf(parameter),
    );
    const expanded = expand(params, fn.defaults, fn.variadic ? "any" : undefined, count);
    return expanded === undefined
      ? []
      : [
          {
            params: expanded,
            result: fn.result === undefined ? "unknown" : tyOf(fn.result),
            value: fn,
          },
        ];
  });
  // A declared function with the signature of a catalog one is behind it in the search path.
  const shadowed = declared.filter(
    (candidate) =>
      !catalog.some(
        (builtin) =>
          builtin.params.length === candidate.params.length &&
          builtin.params.every((param, at) => param === candidate.params[at]),
      ),
  );
  const tys = argTys(args);
  const found = resolve(
    [...catalog, ...shadowed],
    tys,
    tys.filter((arg): arg is Ty => arg !== "?"),
  );
  return found?.type === undefined ? undefined : dataTypeOf(found.type);
};

/**
 * The type `select_common_type` gives the inputs of `UNION`, `CASE`, `COALESCE`, `GREATEST`,
 * `ARRAY[…]` and `VALUES`: one type for all. Unknown inputs take the other type; the modifiers stay
 * only when every input has the same type and modifiers. `undefined` where PostgreSQL fails or an
 * input is not typed.
 */
export const commonType = (inputs: readonly Typed[]): Typed => {
  if (inputs.includes(undefined)) {
    return undefined;
  }
  const tys = inputs.map((input) => (input === literal ? unknown : tyOf(input!)));
  const chosen = commonTy(tys);
  if (chosen === undefined) {
    return undefined;
  }
  if (chosen === unknown) {
    return literal;
  }
  const input = inputs.find((other) => other !== literal && tyOf(other!) === chosen);
  const exact =
    input !== undefined &&
    inputs.every((other) => other !== literal && dataTypeLabel(other!) === dataTypeLabel(input));
  return exact ? input : dataTypeOf(chosen);
};
