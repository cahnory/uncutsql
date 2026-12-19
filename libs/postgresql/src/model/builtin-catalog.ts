/*
 * The built-in catalog: PostgreSQL 18.7's `pg_catalog` functions, aggregates, window functions,
 * operators, casts and types (ADR 0057 Decision 2.3). The rows are generated in
 * `builtin-catalog-data.ts` (DEVELOPMENT.md says how) and decoded on first use, so that loading
 * the dialect, and `toDatabaseSchema`, pay nothing for them. Types are `pg_type.typname`s, so
 * `int4` and `_int4`, not `integer` and `integer[]`; an absent type is `undefined`.
 */
import {
  castsRows,
  functionsRows,
  internalsRows,
  operatorsRows,
  settingsRows,
  typesRows,
} from "./builtin-catalog-data.ts";

export type FunctionKind = "aggregate" | "function" | "procedure" | "window";
export type Volatility = "immutable" | "stable" | "volatile";
export type ArgumentMode = "in" | "inout" | "out" | "table" | "variadic";

export interface BuiltinFunction {
  /** Every argument, the output ones included (`proallargtypes`), else the input ones. */
  readonly allArgumentTypes: readonly string[];
  /** The modes of all the arguments (`proargmodes`); empty when every argument is `in`. */
  readonly argumentModes: readonly ArgumentMode[];
  /** The names of all the arguments (`proargnames`), empty strings for unnamed ones; or none. */
  readonly argumentNames: readonly string[];
  /** The input argument types (`proargtypes`). */
  readonly argumentTypes: readonly string[];
  /** The number of trailing input arguments with a default (`pronargdefaults`). */
  readonly defaults: number;
  readonly kind: FunctionKind;
  readonly name: string;
  readonly result: string;
  readonly setReturning: boolean;
  /** The element type of a `VARIADIC` parameter (`provariadic`). */
  readonly variadic: string | undefined;
  readonly volatility: Volatility;
}

export interface BuiltinOperator {
  readonly left: string | undefined;
  readonly name: string;
  readonly result: string;
  readonly right: string | undefined;
}

export type CastMethod = "binary" | "function" | "inout";

export interface BuiltinCast {
  readonly context: "assignment" | "explicit" | "implicit";
  readonly method: CastMethod;
  readonly source: string;
  readonly target: string;
}

export interface BuiltinType {
  readonly array: string | undefined;
  readonly category: string;
  /** `typcollation <> 0`: the type takes a `COLLATE` clause. */
  readonly collatable: boolean;
  readonly element: string | undefined;
  readonly name: string;
  readonly preferred: boolean;
  /** `pg_type.typtype`: `b`ase, `c`omposite, `d`omain, `e`num, `p`seudo, `r`ange, `m`ultirange. */
  readonly typtype: string;
}

const kinds: Readonly<Record<string, FunctionKind>> = {
  a: "aggregate",
  f: "function",
  p: "procedure",
  w: "window",
};
const volatilities: Readonly<Record<string, Volatility>> = {
  i: "immutable",
  s: "stable",
  v: "volatile",
};
const modes: Readonly<Record<string, ArgumentMode>> = {
  b: "inout",
  i: "in",
  o: "out",
  t: "table",
  v: "variadic",
};
const contexts = { a: "assignment", e: "explicit", i: "implicit" } as const;
const methods: Readonly<Record<string, CastMethod>> = { b: "binary", f: "function", i: "inout" };

const words = (text: string | undefined): readonly string[] =>
  text === undefined || text === "" ? [] : text.split(" ");
const optional = (text: string | undefined): string | undefined =>
  text === undefined || text === "" ? undefined : text;

/** Decodes a table once, on the first call. */
const lazy = <A>(decode: () => readonly A[]): (() => readonly A[]) => {
  let decoded: readonly A[] | undefined;
  return () => (decoded ??= decode());
};

/** Functions, aggregates, window functions and procedures, sorted by name. */
export const builtinFunctions = lazy((): readonly BuiltinFunction[] =>
  functionsRows.map((row) => {
    const [
      name,
      kind,
      args,
      all,
      argModes,
      names,
      variadic,
      defaults,
      result,
      setReturning,
      volatility,
    ] = row.split("\t");
    return {
      allArgumentTypes: words(all === "" ? args : all),
      argumentModes: [...(argModes ?? "")].map((mode) => modes[mode]!),
      argumentNames: names === undefined || names === "" ? [] : names.split(","),
      argumentTypes: words(args),
      defaults: Number(defaults),
      kind: kinds[kind!]!,
      name: name!,
      result: result!,
      setReturning: setReturning === "1",
      variadic: optional(variadic),
      volatility: volatilities[volatility!]!,
    };
  }),
);

export const builtinOperators = lazy((): readonly BuiltinOperator[] =>
  operatorsRows.map((row) => {
    const [name, left, right, result] = row.split("\t");
    return { left: optional(left), name: name!, result: result!, right: optional(right) };
  }),
);

export const builtinCasts = lazy((): readonly BuiltinCast[] =>
  castsRows.map((row) => {
    const [source, target, context, method] = row.split("\t");
    return {
      context: contexts[context as keyof typeof contexts],
      method: methods[method!]!,
      source: source!,
      target: target!,
    };
  }),
);

export const builtinTypes = lazy((): readonly BuiltinType[] =>
  typesRows.map((row) => {
    const [name, category, preferred, element, array, typtype, collatable] = row.split("\t");
    return {
      array: optional(array),
      category: category!,
      collatable: collatable === "1",
      element: optional(element),
      name: name!,
      preferred: preferred === "1",
      typtype: typtype!,
    };
  }),
);

/**
 * The names of the configuration parameters of `pg_settings`, in PostgreSQL's spelling (`DateStyle`,
 * `TimeZone`), without the names of loadable modules, which contain a dot.
 */
export const builtinSettings = lazy((): readonly string[] => settingsRows);

const namesOf = (rows: readonly string[], kinds: string): Set<string> =>
  new Set(
    rows.flatMap((row) => {
      const [name, kind] = row.split("\t");
      return kinds.includes(kind!) ? [name!] : [];
    }),
  );

let functionNames: ReadonlySet<string> | undefined;
let aggregateNames: ReadonlySet<string> | undefined;

/** The distinct names of the functions, aggregates, window functions and procedures. */
export const builtinFunctionNames = (): ReadonlySet<string> =>
  (functionNames ??= namesOf(functionsRows, "afpw"));

/** The names of the aggregates, which a trigger condition and a recursive term cannot call. */
export const builtinAggregateNames = (): ReadonlySet<string> =>
  (aggregateNames ??= namesOf(functionsRows, "a"));

/**
 * The C names of the built-in functions (`prosrc` of the `internal` language): what
 * `LANGUAGE internal AS 'name'` can name. They are not always `proname`s (`window_row_number`).
 */
export const builtinInternalNames = lazy((): readonly string[] => internalsRows);

let internalNames: ReadonlySet<string> | undefined;

/** `builtinInternalNames` as a set. */
export const builtinInternalNameSet = (): ReadonlySet<string> =>
  (internalNames ??= new Set(builtinInternalNames()));

let windowNames: ReadonlySet<string> | undefined;
let plainNames: ReadonlySet<string> | undefined;

/** The names of the window functions (`prokind = 'w'`). */
export const builtinWindowNames = (): ReadonlySet<string> =>
  (windowNames ??= namesOf(functionsRows, "w"));

/** The names of the ordinary functions and procedures. */
export const builtinPlainNames = (): ReadonlySet<string> =>
  (plainNames ??= namesOf(functionsRows, "fp"));

/**
 * The built-in ordered-set and hypothetical-set aggregates (`aggkind` of `o` and `h` in
 * `pg_aggregate`, which the generated catalog does not hold); a native test asserts them.
 */
export const orderedSetAggregates: ReadonlySet<string> = new Set([
  "cume_dist",
  "dense_rank",
  "mode",
  "percent_rank",
  "percentile_cont",
  "percentile_disc",
  "rank",
]);
