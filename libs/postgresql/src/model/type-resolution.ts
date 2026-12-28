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
import type { BuiltinFunction, FunctionKind } from "./builtin-catalog.ts";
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

/** The `pg_type.typname` of a built-in type without dimensions, or `undefined` for another. */
export const catalogTypname = (type: DataType): string | undefined => {
  const name = baseTy(type);
  return type.dimensions === undefined && typeIndex().has(name) ? name : undefined;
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

/**
 * Whether the type takes a `COLLATE` clause (`typcollation <> 0`), or `undefined` for a type the
 * catalog does not hold. An enum is not collatable.
 */
export const collatable = (type: DataType): boolean | undefined => {
  if (type.kind === "enum") {
    return false;
  }
  return type.kind === undefined && type.schema === undefined
    ? typeIndex().get(tyOf(type))?.collatable
    : undefined;
};

/** The fixed-length types with an element type (`typelem`) are not arrays: only a varlena one is. */
const fixedWithElement: ReadonlySet<Ty> = new Set(["box", "line", "lseg", "name", "point"]);

const isArray = (ty: Ty): boolean => elementOf(ty) !== undefined && !fixedWithElement.has(ty);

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

/**
 * The casts a database declares, besides the catalog's (ADR 0073 Decision 5.2): resolution types
 * joined as `from>to`, by the contexts they work in. A cast works in the context it is declared for
 * and in the stricter ones.
 */
export interface DeclaredCasts {
  readonly assignment: ReadonlySet<string>;
  /** Every declared cast, whatever its context. */
  readonly explicit: ReadonlySet<string>;
  /** The casts that run a function (`WITH FUNCTION`). */
  readonly functions: ReadonlySet<string>;
  readonly implicit: ReadonlySet<string>;
}

let declaredCasts: DeclaredCasts | undefined;

/** The key a cast has in {@link DeclaredCasts}. */
export const castPair = (from: string, to: string): string => `${from}>${to}`;

/** The declared cast table the typing of `run` reads (the one typing helper; `run` is synchronous). */
export const withDeclaredCasts = <Result>(
  casts: DeclaredCasts | undefined,
  run: () => Result,
): Result => {
  const outer = declaredCasts;
  declaredCasts = casts;
  try {
    return run();
  } finally {
    declaredCasts = outer;
  }
};

/** `from` converts to `to` in an implicit context (`pg_cast`, element by element for arrays). */
const implicit = (from: Ty, to: Ty): boolean => {
  if (
    from === to ||
    implicitCasts().has(`${from}>${to}`) ||
    declaredCasts?.implicit.has(castPair(from, to)) === true
  ) {
    return true;
  }
  if (to === "record" && isComposite(from)) {
    return true;
  }
  const [source, target] = [elementOf(from), elementOf(to)];
  return source !== undefined && target !== undefined && implicit(source, target);
};

/** A refusal PostgreSQL makes when it resolves a call, an operator or a cast (ADR 0057 Decision 2.5). */
export interface Refusal {
  readonly code:
    | "AmbiguousFunctionCall"
    | "IncompatibleChange"
    | "UndeclaredFunction"
    | "UndeclaredOperator";
  readonly message: string;
}

/**
 * Whether the dialect knows everything PostgreSQL decides about the type: a base type of the
 * catalog, or an array of one. Enums, composites, domains, ranges and pseudo-types are not: a
 * resolution that involves them is never refused.
 */
const certain = (ty: Ty): boolean => {
  const type = typeIndex().get(ty);
  return type !== undefined && type.typtype === "b" && (!isArray(ty) || certain(elementOf(ty)!));
};

/** The name `format_type` gives a resolution type. */
const showTy = (ty: Ty): string => {
  if (ty === unknown) {
    return unknown;
  }
  const element = isArray(ty) ? elementOf(ty) : undefined;
  return element === undefined ? (formatNames[ty] ?? ty) : `${showTy(element)}[]`;
};

const anyCasts = lazy(() => new Set(builtinCasts().map((cast) => `${cast.source}>${cast.target}`)));
const assignmentCasts = lazy(
  () =>
    new Set(
      builtinCasts().flatMap((cast) =>
        cast.context === "explicit" ? [] : [`${cast.source}>${cast.target}`],
      ),
    ),
);

/**
 * Whether PostgreSQL has no cast from `from` to `to` in an explicit or an assignment context
 * (`find_coercion_pathway`).
 */
const lacksCastTy = (from: Ty, to: Ty, explicit: boolean): boolean => {
  const declared = explicit ? declaredCasts?.explicit : declaredCasts?.assignment;
  if (
    from === to ||
    (explicit ? anyCasts() : assignmentCasts()).has(`${from}>${to}`) ||
    declared?.has(castPair(from, to)) === true
  ) {
    return false;
  }
  if (isArray(from) && isArray(to)) {
    return lacksCastTy(elementOf(from)!, elementOf(to)!, explicit);
  }
  // Conversion through the input and output functions: to a string type, and from one if explicit.
  return categoryOf(to) !== "S" && (!explicit || categoryOf(from) !== "S");
};

/**
 * Whether a value of type `from` cannot be assigned to `to` as PostgreSQL decides (an assignment
 * cast): the `RETURN` body of a function declared to return `to`. A type the dialect does not know
 * is never refused.
 */
export const lacksAssignment = (from: Typed, to: DataType): boolean => {
  if (from === undefined || from === literal) {
    return false;
  }
  const [source, target] = [tyOf(from), tyOf(to)];
  return certain(source) && certain(target) && lacksCastTy(source, target, false);
};

/**
 * Whether a value of type `from` cannot be coerced to `to` in an implicit context, as PostgreSQL
 * decides (`XMLSERIALIZE`'s result). A type the dialect does not know is never refused.
 */
export const lacksImplicit = (from: DataType, to: DataType): boolean => {
  const [source, target] = [tyOf(from), tyOf(to)];
  return certain(source) && certain(target) && !implicit(source, target);
};

/**
 * Whether PostgreSQL reads a value of `type` as the text of a JSON document (SQL/JSON `FORMAT
 * JSON`, `IS JSON`): a string type of the catalog, `bytea`, `json` or `jsonb`; `withJson` false
 * leaves out `json` and `jsonb`. `undefined` when the dialect does not know the type, which is
 * never refused.
 */
export const textual = (type: Typed, withJson: boolean): boolean | undefined => {
  if (type === undefined || type === literal) {
    return undefined;
  }
  const ty = tyOf(type);
  if (!certain(ty)) {
    return undefined;
  }
  return (
    categoryOf(ty) === "S" || ty === "bytea" || (withJson && (ty === "json" || ty === "jsonb"))
  );
};

/** The name `format_type` gives a type. */
export const typeLabel = (type: DataType): string => showTy(tyOf(type));

/**
 * Whether an explicit cast between two types of the catalog is a call of a cast function (a
 * `FuncExpr`), as opposed to no node, a relabel, a conversion through the text forms or an
 * element-wise array cast. `undefined` for a type the dialect does not know.
 */
export const castIsFunction = (from: DataType, to: DataType): boolean | undefined => {
  const [source, target] = [tyOf(from), tyOf(to)];
  if (!certain(source) || !certain(target)) {
    return undefined;
  }
  return (
    declaredCasts?.functions.has(castPair(source, target)) === true ||
    builtinCasts().some(
      (cast) => cast.source === source && cast.target === target && cast.method === "function",
    )
  );
};

/**
 * The refusal of `CAST(value AS to)` when PostgreSQL has no such cast:`cannot cast type X to Y`
 * (42846). Only types of the catalog are checked; a bare string literal always casts.
 */
export const castRefusal = (from: Typed, to: DataType): Refusal | undefined => {
  if (from === undefined || from === literal) {
    return undefined;
  }
  const [source, target] = [tyOf(from), tyOf(to)];
  return certain(source) && certain(target) && lacksCastTy(source, target, true)
    ? {
        code: "IncompatibleChange",
        message: `cannot cast type ${showTy(source)} to ${showTy(target)}`,
      }
    : undefined;
};

/**
 * Why a resolution among `candidates` that found nothing is a refusal, or `undefined` when the
 * dialect cannot tell: every argument must be of a known type. `what` is `function f(…)` or
 * `operator …`, `signature` the call as PostgreSQL writes it.
 */
const refusalOf = <Value>(
  candidates: readonly Candidate<Value>[],
  args: readonly (Ty | "?")[],
  what: "function" | "operator",
  signature: string,
): Refusal | undefined => {
  if (!args.every((arg) => arg !== "?" && (arg === unknown || certain(arg)))) {
    return undefined;
  }
  const count = candidates.filter((candidate) => viable(candidate, args)).length;
  if (count === 0) {
    return {
      code: "UndeclaredFunction",
      message:
        what === "function"
          ? `function ${signature} does not exist. No function matches the given name and argument types. You might need to add explicit type casts.`
          : `operator does not exist: ${signature}. No operator matches the given name and argument types. You might need to add explicit type casts.`,
    };
  }
  // Every argument a bare literal: the dialect's choice among the candidates is not checked.
  return count > 1 && args.some((arg) => arg !== unknown)
    ? {
        code: "AmbiguousFunctionCall",
        message:
          what === "function"
            ? `function ${signature} is not unique. Could not choose a best candidate function. You might need to add explicit type casts.`
            : `operator is not unique: ${signature}. Could not choose a best candidate operator. You might need to add explicit type casts.`,
      }
    : undefined;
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
  readonly multirange: Ty | undefined;
  readonly range: Ty | undefined;
}

const fix = (args: readonly Ty[], params: readonly string[]): Fixed | undefined => {
  const elements: Ty[] = [];
  const compatibles: Ty[] = [];
  const ranges: Ty[] = [];
  const multiranges: Ty[] = [];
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
      case "anyrange": {
        if (typeIndex().get(arg)?.typtype !== "r") {
          return undefined;
        }
        ranges.push(arg);
        break;
      }
      case "anymultirange": {
        if (typeIndex().get(arg)?.typtype !== "m") {
          return undefined;
        }
        multiranges.push(arg);
        break;
      }
      default: {
        // The compatible range types have no model type: not resolved.
        return undefined;
      }
    }
  }
  if (
    elements.some((element) => element !== elements[0]) ||
    ranges.some((range) => range !== ranges[0]) ||
    multiranges.some((range) => range !== multiranges[0])
  ) {
    return undefined;
  }
  const compatible = commonTy(compatibles);
  if (
    compatible === undefined ||
    (compatibles.length > 0 && !compatibles.every((ty) => implicit(ty, compatible)))
  ) {
    return undefined;
  }
  return {
    compatible: compatibles.length === 0 ? undefined : compatible,
    element: elements[0],
    multirange: multiranges[0],
    range: ranges[0],
  };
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
    case "anyrange": {
      return fixed?.range;
    }
    case "anymultirange": {
      return fixed?.multirange;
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
  /** The parameter types the call resolves to: the candidate's, or where the viable ones agree. */
  readonly parameters: readonly (string | undefined)[];
  /** Whether the candidate is the one PostgreSQL picks, not one the viable ones agree on. */
  readonly picked: boolean;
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
    return {
      candidate: chosen,
      fixed,
      parameters: chosen.params,
      picked: true,
      type: resultTy(chosen.result, fixed),
    };
  }
  // Whichever candidate PostgreSQL picks, they agree on the type.
  const results = survivors.map((candidate) => resultTy(candidate.result, undefined));
  const [first] = results;
  return survivors.length > 0 && first !== undefined && results.every((result) => result === first)
    ? {
        candidate: survivors[0]!,
        fixed: undefined,
        parameters: survivors[0]!.params.map((param, at) =>
          survivors.every((candidate) => candidate.params[at] === param) ? param : undefined,
        ),
        picked: false,
        type: first,
      }
    : undefined;
};

const argTys = (args: readonly Typed[]): (Ty | "?")[] =>
  args.map((arg) => (arg === undefined ? "?" : arg === literal ? unknown : tyOf(arg)));

/**
 * An operator the model holds (declared, or an extension's), as a candidate of a call: its operand
 * resolution types (`resolutionType`; one for a prefix operator, `"any"` for one the model cannot
 * give) and the result of its function, `undefined` when unknown. A shell has no function.
 */
export interface OperatorCandidate {
  readonly params: readonly string[];
  readonly result: string | undefined;
  readonly shell?: true;
}

/** Where an operator call looks: `pg_catalog` or not, and the model's operators it can reach. */
export interface OperatorExtras {
  /** Whether `pg_catalog`'s operators are visible (no schema, or `pg_catalog`). */
  readonly catalog: boolean;
  readonly declared: readonly OperatorCandidate[];
  /** The schema as written, for the message of a refusal. */
  readonly schema?: string;
}

const operatorCall = (
  name: string,
  left: Typed | "none",
  right: Typed,
  refuse?: (refusal: Refusal) => void,
  extras?: OperatorExtras,
): Resolved<OperatorCandidate | undefined> | undefined => {
  const prefix = left === "none";
  const builtin =
    extras?.catalog === false
      ? []
      : builtinOperators()
          .filter((operator) => operator.name === name && (operator.left === undefined) === prefix)
          .flatMap((operator): Candidate<OperatorCandidate | undefined>[] =>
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
  // An operator of the same signature in an earlier schema of the search path hides the later one.
  const modelled = (extras?.declared ?? [])
    .filter(
      (operator) =>
        operator.params.length === (prefix ? 1 : 2) &&
        !builtin.some((item) => item.params.every((param, at) => param === operator.params[at])),
    )
    .map((operator): Candidate<OperatorCandidate | undefined> => ({
      params: operator.params,
      result: operator.result ?? "unknown",
      value: operator,
    }));
  const candidates = [...builtin, ...modelled];
  const args = argTys(prefix ? [right] : [left, right]);
  // An unknown operand of a binary operator is first taken to be of the other operand's type.
  const exact = args.map((arg, at) => (arg === unknown && args.length === 2 ? args[1 - at]! : arg));
  const found = resolve(
    candidates,
    args,
    exact.filter((arg): arg is Ty => arg !== "?"),
  );
  const written = `${extras?.schema === undefined || extras.schema === "pg_catalog" ? "" : `${extras.schema}.`}${name}`;
  // A declared parameter of a type the dialect does not know may accept more than it says.
  const known = modelled.every((operator) =>
    operator.params.every((param) => param === "any" || polymorphic.has(param) || certain(param)),
  );
  if (found === undefined && refuse !== undefined && known) {
    const shown = args.map((arg) => (arg === "?" ? arg : showTy(arg)));
    const refusal = refusalOf(
      candidates,
      args,
      "operator",
      prefix ? `${written} ${shown[0]}` : `${shown[0]} ${written} ${shown[1]}`,
    );
    if (refusal !== undefined) {
      refuse(refusal);
    }
  }
  if (found?.candidate.value?.shell === true) {
    // A shell is a candidate like another (`OpernameGetCandidates`); `make_op` refuses the one picked.
    if (found.picked) {
      const shown = found.candidate.params.map((param) => showTy(param));
      refuse?.({
        code: "UndeclaredOperator",
        message: `operator is only a shell: ${prefix ? `${written} ${shown[0]}` : `${shown[0]} ${written} ${shown[1]}`}`,
      });
    }
    return undefined;
  }
  return found;
};

/**
 * What `left op right` is (`left` is `"none"` for a prefix operator); `undefined` unresolved. A
 * resolution PostgreSQL refuses is told to `refuse`.
 */
export const operatorResult = (
  name: string,
  left: Typed | "none",
  right: Typed,
  refuse?: (refusal: Refusal) => void,
  extras?: OperatorExtras,
): Typed => {
  const found = operatorCall(name, left, right, refuse, extras);
  return found?.type === undefined ? undefined : dataTypeOf(found.type);
};

/**
 * What `NULLIF(left, right)` is: the type `=` takes its left operand to, as PostgreSQL coerces the
 * first argument to the operator's. `undefined` where `=` does not resolve.
 */
export const nullifResult = (left: Typed, right: Typed, extras?: OperatorExtras): Typed => {
  if (left === literal && right === literal) {
    return literal;
  }
  const found = operatorCall("=", left, right, undefined, extras);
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
  /** The names of the input parameters, `undefined` for one without a name. */
  readonly names?: readonly (string | undefined)[];
  /** The input parameter types as `DataType`s; `undefined` for one the model cannot give. */
  readonly parameters: readonly (DataType | "any" | undefined)[];
  readonly result: DataType | undefined;
  readonly value: Value;
  readonly variadic?: boolean;
}

/** How an argument of a call is written when it is not a plain positional one. */
export interface ArgumentLabel {
  /** `name => value`. */
  readonly name?: string;
  /** `VARIADIC value`. */
  readonly variadic?: boolean;
}

/**
 * The parameter types of a function in the order of a call written with names or `VARIADIC`
 * (`MatchNamedCall`): leading arguments are positional, the rest name their parameter, each
 * parameter is given once, and a parameter left out has a default. `VARIADIC` binds the last
 * parameter, which only a variadic function has. `undefined` when the function does not match.
 */
const aligned = (
  params: readonly string[],
  names: readonly (string | undefined)[],
  defaults: number,
  variadic: boolean,
  labels: readonly ArgumentLabel[],
): readonly string[] | undefined => {
  if (labels.length > params.length) {
    return undefined;
  }
  const bound = new Set<number>();
  const order: number[] = [];
  let named = false;
  for (const [at, label] of labels.entries()) {
    let index = at;
    if (label.name !== undefined) {
      named = true;
      index = names.indexOf(label.name);
    } else if (named) {
      return undefined;
    }
    if (index < 0 || bound.has(index)) {
      return undefined;
    }
    bound.add(index);
    order.push(index);
  }
  if (params.some((_, at) => !bound.has(at) && at < params.length - defaults)) {
    return undefined;
  }
  const marked = labels.some((label) => label.variadic === true);
  if (marked && (!variadic || order.at(-1) !== params.length - 1)) {
    return undefined;
  }
  return order.map((index) => params[index]!);
};

/** The names of the input parameters of a catalog function, in order. */
const inputNames = (fn: BuiltinFunction): readonly (string | undefined)[] =>
  fn.allArgumentTypes.flatMap((_, at) => {
    const mode = fn.argumentModes[at] ?? "in";
    return mode === "out" || mode === "table" ? [] : [fn.argumentNames[at] || undefined];
  });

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

/** The built-in type a `typname` names, as `type(value)` casts to it. */
export const typeNamed = (name: string): Typed =>
  typeIndex().has(name) ? dataTypeOf(name) : undefined;

/**
 * The output columns of the catalog function `name` called with `count` arguments, when it has
 * `OUT`, `INOUT` or `TABLE` parameters and one function takes that many arguments.
 */
export const catalogOutputs = (
  name: string,
  count: number,
): readonly (readonly [name: string, type: Typed])[] | undefined => {
  const found = builtinFunctions().filter(
    (fn) => fn.name === name && catalogCall(fn, count) !== undefined,
  );
  if (found.length !== 1) {
    return undefined;
  }
  const [fn] = found;
  const columns = fn!.allArgumentTypes.flatMap((ty, at) => {
    const mode = fn!.argumentModes[at];
    return mode === "out" || mode === "inout" || mode === "table"
      ? [[fn!.argumentNames[at] || `column${at + 1}`, dataTypeOf(ty)] as const]
      : [];
  });
  return columns.length === 0 ? undefined : columns;
};

/** The extra candidates a call resolves among, besides the catalog. */
export interface Extras {
  /** Whether the catalog functions are visible (no schema, or `pg_catalog`). */
  readonly catalog: boolean;
  readonly declared: readonly CallCandidate<unknown>[];
  /** The kinds of catalog function the call can be; any when absent. */
  readonly kinds?: readonly FunctionKind[];
  readonly name: string;
  /** The schema as written, for the message of a refusal. */
  readonly schema?: string;
}

/**
 * The type of a call to `name` with `args` (`undefined` for `f(*)`: no arguments): resolved among
 * the catalog, the declared functions and the declared extensions' functions. A resolution
 * PostgreSQL refuses is told to `refuse`, when some function has the name.
 */
export const functionResult = (
  extras: Extras,
  args: readonly Typed[],
  refuse?: (refusal: Refusal) => void,
  labels?: readonly ArgumentLabel[],
  resolvedParameters?: (parameters: readonly (string | undefined)[]) => void,
): Typed => {
  const count = args.length;
  // A call with names or `VARIADIC` takes no variadic expansion and binds by name.
  const labeled = labels?.some((label) => label.name !== undefined || label.variadic === true);
  const catalog = extras.catalog
    ? builtinFunctions().flatMap((fn) => {
        if (fn.name !== extras.name || extras.kinds?.includes(fn.kind) === false) {
          return [];
        }
        if (labeled === true) {
          const params = aligned(
            fn.argumentTypes,
            inputNames(fn),
            fn.defaults,
            fn.variadic !== undefined,
            labels!,
          );
          return params === undefined || fn.kind === "procedure"
            ? []
            : [{ params, result: fn.result, value: fn } as Candidate<unknown>];
        }
        const candidate = catalogCall(fn, count);
        return candidate ? [candidate as Candidate<unknown>] : [];
      })
    : [];
  const declared = extras.declared.flatMap((fn): Candidate<unknown>[] => {
    const params = fn.parameters.map((parameter) =>
      parameter === undefined ? "any" : parameter === "any" ? "any" : tyOf(parameter),
    );
    const expanded =
      labeled === true
        ? aligned(params, fn.names ?? [], fn.defaults, fn.variadic === true, labels!)
        : expand(params, fn.defaults, fn.variadic ? "any" : undefined, count);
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
  if (found !== undefined) {
    resolvedParameters?.(found.parameters);
  }
  const named =
    (extras.catalog && builtinFunctions().some((fn) => fn.name === extras.name)) ||
    // The arity of an unlabeled call is checked before, with its own message.
    (labeled === true ? extras.declared.length : declared.length) > 0;
  // A declared parameter of a type the dialect does not know may accept more than it says.
  const known = extras.declared.every((fn) =>
    fn.parameters.every(
      (parameter) =>
        parameter === undefined ||
        parameter === "any" ||
        polymorphic.has(tyOf(parameter)) ||
        certain(tyOf(parameter)),
    ),
  );
  // `type(value)` is a cast when no function matches (`ParseFuncOrColumn`).
  const cast =
    count === 1 &&
    (typeIndex().has(extras.name) || (typeNames as readonly string[]).includes(extras.name));
  if (found === undefined && refuse !== undefined && named && known && !cast) {
    const refusal = refusalOf(
      [...catalog, ...shadowed],
      tys,
      "function",
      `${extras.schema === undefined ? "" : `${extras.schema}.`}${extras.name}(${tys
        .map((ty, at) => {
          const label = labels?.[at];
          const shown = ty === "?" ? ty : showTy(ty);
          return `${label?.variadic === true ? "VARIADIC " : ""}${label?.name === undefined ? "" : `${label.name} => `}${shown}`;
        })
        .join(", ")})`,
    );
    if (refusal !== undefined) {
      refuse(refusal);
    }
  }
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

/** The resolution type of a model type: a `pg_type.typname` of the catalog, or a label for another. */
export const resolutionType = (type: DataType): string => tyOf(type);

/** The name `format_type` gives a resolution type. */
export const resolutionLabel = (ty: string): string => showTy(ty);

/** The element type of an array resolution type, or `undefined` for another type. */
export const resolutionElement = (ty: string): string | undefined =>
  isArray(ty) ? elementOf(ty) : undefined;

/** The array type of a resolution type, or `undefined` where there is none. */
export const resolutionArray = (ty: string): string | undefined => arrayTy(ty);

/** Whether a resolution type is a polymorphic pseudo-type (or `any`). */
export const isPolymorphicType = (ty: string): boolean => polymorphic.has(ty);

/** Whether a value of resolution type `from` converts to `to` in an implicit context. */
export const convertsImplicitly = (from: string, to: string): boolean => implicit(from, to);

/** Whether the catalog holds a binary-coercible cast from `from` to `to`. */
export const catalogBinaryCoercible = (from: string, to: string): boolean =>
  from === to ||
  builtinCasts().some(
    (cast) => cast.source === from && cast.target === to && cast.method === "binary",
  );

/** The model type of a resolution type, or `undefined` where the model cannot write it. */
export const resolutionDataType = (ty: string): Typed => dataTypeOf(ty);
