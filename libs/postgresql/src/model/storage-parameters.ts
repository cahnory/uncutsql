import { compareCodePoints } from "@uncutsql/core/utils";

import { isIndexMethod } from "../codecs/create-index.ts";
import type { IndexMethod } from "../codecs/create-index.ts";
import type { StorageParameter, StorageValue } from "../codecs/create-table/types.ts";

/*
 * Storage parameters of the built-in table and index access methods, checked as PostgreSQL 18
 * checks them (`src/backend/access/common/reloptions.c`: the heap, TOAST and index lists,
 * `parse_one_reloption`, `transformRelOptions`).
 */

type Kind =
  | { readonly type: "bool" }
  | { readonly max: number; readonly min: number; readonly type: "int" | "real" }
  | { readonly type: "enum"; readonly values: readonly string[] };

interface Spec {
  readonly kind: Kind;
  /** Also a parameter of the TOAST table (`toast.name`). */
  readonly toast: boolean;
}

const int32Max = 2147483647;
const bool: Kind = { type: "bool" };
const integer = (min: number, max: number): Kind => ({ max, min, type: "int" });
const real = (min: number, max: number): Kind => ({ max, min, type: "real" });
const both = (kind: Kind): Spec => ({ kind, toast: true });
const heapOnly = (kind: Kind): Spec => ({ kind, toast: false });

/** `vacuum_index_cleanup` takes a Boolean spelling too. */
const indexCleanup: Kind = {
  type: "enum",
  values: ["auto", "on", "off", "true", "false", "yes", "no", "1", "0"],
};

/** The parameters of a heap table by name, as `reloptions.c` of PostgreSQL 18 lists them. */
const heap: Readonly<Record<string, Spec>> = {
  autovacuum_analyze_scale_factor: heapOnly(real(0, 100)),
  autovacuum_analyze_threshold: heapOnly(integer(0, int32Max)),
  autovacuum_enabled: both(bool),
  autovacuum_freeze_max_age: both(integer(100000, 2000000000)),
  autovacuum_freeze_min_age: both(integer(0, 1000000000)),
  autovacuum_freeze_table_age: both(integer(0, 2000000000)),
  autovacuum_multixact_freeze_max_age: both(integer(10000, 2000000000)),
  autovacuum_multixact_freeze_min_age: both(integer(0, 1000000000)),
  autovacuum_multixact_freeze_table_age: both(integer(0, 2000000000)),
  autovacuum_vacuum_cost_delay: both(real(0, 100)),
  autovacuum_vacuum_cost_limit: both(integer(1, 10000)),
  autovacuum_vacuum_insert_scale_factor: both(real(0, 100)),
  autovacuum_vacuum_insert_threshold: both(integer(-1, int32Max)),
  autovacuum_vacuum_max_threshold: both(integer(-1, int32Max)),
  autovacuum_vacuum_scale_factor: both(real(0, 100)),
  autovacuum_vacuum_threshold: both(integer(0, int32Max)),
  fillfactor: heapOnly(integer(10, 100)),
  log_autovacuum_min_duration: both(integer(-1, int32Max)),
  parallel_workers: heapOnly(integer(0, 1024)),
  toast_tuple_target: heapOnly(integer(128, 8160)),
  user_catalog_table: heapOnly(bool),
  vacuum_index_cleanup: both(indexCleanup),
  vacuum_max_eager_freeze_failure_rate: both(real(0, 1)),
  vacuum_truncate: both(bool),
};

const lookup = (specs: Readonly<Record<string, Spec>>, name: string): Spec | undefined =>
  Object.hasOwn(specs, name) ? specs[name] : undefined;

const space = "[ \\t\\n\\v\\f\\r]*";

/** `parse_bool`: a unique prefix of true, false, yes, no, on or off, or 1 or 0. */
export const parseBool = (text: string): boolean | undefined => {
  const lower = text.toLowerCase();
  const prefix = (word: string, least: number) => lower.length >= least && word.startsWith(lower);
  if (prefix("true", 1) || prefix("yes", 1) || lower === "on" || lower === "1") {
    return true;
  }
  if (prefix("false", 1) || prefix("no", 1) || lower === "of" || lower === "off" || lower === "0") {
    return false;
  }
  return undefined;
};

const realPattern = new RegExp(
  `^${space}([+-]?)(?:(\\d+\\.?\\d*|\\.\\d+)(?:[eE]([+-]?\\d+))?|(inf(?:inity)?)|(nan))${space}$`,
  "i",
);

/** `strtod` on a whole text; the value, or `undefined` when it is no number or overflows. */
const parseReal = (text: string): number | undefined => {
  const match = realPattern.exec(text);
  if (match === null) {
    return undefined;
  }
  if (match[5] !== undefined) {
    return Number.NaN;
  }
  if (match[4] !== undefined) {
    return match[1] === "-" ? -Infinity : Infinity;
  }
  const value = Number(`${match[1]}${match[2]}${match[3] === undefined ? "" : `e${match[3]}`}`);
  return Number.isFinite(value) ? value : undefined;
};

/** Round half to even, as `rint`. */
const rint = (value: number): number => {
  const floor = Math.floor(value);
  const diff = value - floor;
  return diff < 0.5 ? floor : diff > 0.5 ? floor + 1 : floor % 2 === 0 ? floor : floor + 1;
};

/** `strtol` base 0 of a digit run: hex after `0x`, octal after a leading `0`, else decimal. */
const integerOf = (digits: string): number =>
  /^0[xX]/.test(digits)
    ? Number(digits)
    : digits.startsWith("0")
      ? Number.parseInt(digits, 8)
      : Number(digits);

const integerPattern = new RegExp(
  `^${space}([+-]?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)${space}$`,
);

/**
 * `parse_int` without units: `strtol` with base 0 (hex and octal spellings), or a number with a
 * fraction or an exponent rounded to an integer; within the range of a 32-bit integer.
 */
const parseInteger = (text: string): number | undefined => {
  const match = integerPattern.exec(text);
  const value =
    match === null
      ? (() => {
          const real = parseReal(text);
          return real === undefined || !/[.eE]/.test(text) ? undefined : rint(real);
        })()
      : (match[1] === "-" ? -1 : 1) * integerOf(match[2]!);
  return value === undefined || Number.isNaN(value) || value > int32Max || value < -int32Max - 1
    ? undefined
    : value;
};

/** The text PostgreSQL stores for a value: an integer constant in decimal, anything else as written. */
const valueText = (value: StorageValue | undefined): string => {
  if (value === undefined) {
    return "true";
  }
  if (value._tag !== "Number") {
    return value.value;
  }
  const negative = value.value.startsWith("-");
  const digits = negative ? value.value.slice(1) : value.value;
  if (/^\d+$/.test(digits)) {
    const integerValue = BigInt(digits);
    if (integerValue <= BigInt(int32Max) + (negative ? 1n : 0n)) {
      return `${negative ? "-" : ""}${integerValue}`;
    }
  }
  return value.value;
};

/** The refusal of one value, worded as PostgreSQL words it, or `undefined` when it holds. */
const valueRefusal = (name: string, kind: Kind, text: string): string | undefined => {
  switch (kind.type) {
    case "bool":
      return parseBool(text) === undefined
        ? `invalid value for boolean option "${name}": ${text}`
        : undefined;
    case "enum":
      return kind.values.includes(text.toLowerCase())
        ? undefined
        : `invalid value for enum option "${name}": ${text}`;
    case "int": {
      const parsed = parseInteger(text);
      if (parsed === undefined) {
        return `invalid value for integer option "${name}": ${text}`;
      }
      return parsed < kind.min || parsed > kind.max
        ? `value ${text} out of bounds for option "${name}"`
        : undefined;
    }
    case "real": {
      // `parse_real` refuses NaN as it does text that is no number.
      const parsed = parseReal(text);
      if (parsed === undefined || Number.isNaN(parsed)) {
        return `invalid value for floating point option "${name}": ${text}`;
      }
      return parsed < kind.min || parsed > kind.max
        ? `value ${text} out of bounds for option "${name}"`
        : undefined;
    }
  }
};

/** The parameters of an index of each built-in access method, as `reloptions.c` of PostgreSQL 18 lists them. */
const indexSpecs: Readonly<Record<IndexMethod, Readonly<Record<string, Spec>>>> = {
  brin: {
    autosummarize: heapOnly(bool),
    pages_per_range: heapOnly(integer(1, 131072)),
  },
  btree: {
    deduplicate_items: heapOnly(bool),
    fillfactor: heapOnly(integer(10, 100)),
    vacuum_cleanup_index_scale_factor: heapOnly(real(0, 1e10)),
  },
  gin: {
    fastupdate: heapOnly(bool),
    gin_pending_list_limit: heapOnly(integer(64, int32Max)),
  },
  gist: {
    buffering: heapOnly({ type: "enum", values: ["on", "off", "auto"] }),
    fillfactor: heapOnly(integer(10, 100)),
  },
  hash: { fillfactor: heapOnly(integer(10, 100)) },
  spgist: { fillfactor: heapOnly(integer(10, 100)) },
};

/** The checked storage parameters of a table, or the refusal of PostgreSQL (SQLSTATE 22023 or 0A000). */
export type TableParameters =
  | {
      /** `name=value` texts as `pg_class.reloptions` stores them, TOAST ones as `toast.name=value`; sorted by code point. */
      readonly parameters: readonly string[];
    }
  | { readonly refusal: string };

/**
 * The parameters whose change takes ACCESS EXCLUSIVE (`lockmode` in `reloptions.c`); every other
 * table parameter takes SHARE UPDATE EXCLUSIVE, which no cost item reports.
 */
const accessExclusiveParameters: ReadonlySet<string> = new Set(["user_catalog_table"]);

/** Whether `SET` or `RESET` of the named parameters takes an ACCESS EXCLUSIVE lock. */
export const parametersLockExclusively = (parameters: readonly StorageParameter[]): boolean =>
  parameters.some((item) => accessExclusiveParameters.has(item.name));

/**
 * The items of one namespace as `name=value` texts with `prefix`, or the refusal of the first
 * that `specs` does not list (a TOAST item needs a `toast` spec), repeats a name or holds a bad
 * value, in written order.
 */
const checkedItems = (
  items: readonly StorageParameter[],
  specs: Readonly<Record<string, Spec>>,
  prefix: string,
): TableParameters => {
  const stored: string[] = [];
  const seen = new Set<string>();
  for (const { name, value } of items) {
    const spec = lookup(specs, name);
    if (spec === undefined || (prefix !== "" && !spec.toast)) {
      return { refusal: `unrecognized parameter "${name}"` };
    }
    if (seen.has(name)) {
      return { refusal: `parameter "${name}" specified more than once` };
    }
    seen.add(name);
    const text = valueText(value);
    const refusal = valueRefusal(name, spec.kind, text);
    if (refusal !== undefined) {
      return { refusal };
    }
    stored.push(`${prefix}${name}=${text}`);
  }
  return { parameters: stored };
};

/**
 * Checks the `WITH (…)` list of a table in the order PostgreSQL does: namespaces and `oids` as
 * `transformRelOptions` reads them, then the heap parameters, then the TOAST ones. `oids = false`
 * is dropped; `oids = true` is refused. In `ALTER TABLE … SET (…)` (`alter`), `oids` is an unknown
 * parameter.
 */
export const tableStorageParameters = (
  parameters: readonly StorageParameter[],
  alter = false,
): TableParameters => {
  const heapItems: StorageParameter[] = [];
  const toastItems: StorageParameter[] = [];
  for (const item of parameters) {
    if (item.namespace !== undefined && item.namespace !== "toast") {
      return { refusal: `unrecognized parameter namespace "${item.namespace}"` };
    }
    if (!alter && item.namespace === undefined && item.name === "oids") {
      const text = valueText(item.value);
      const given = parseBool(text);
      if (given === undefined) {
        return { refusal: "oids requires a Boolean value" };
      }
      if (given) {
        return { refusal: "tables declared WITH OIDS are not supported" };
      }
      continue;
    }
    (item.namespace === undefined ? heapItems : toastItems).push(item);
  }
  const stored: string[] = [];
  for (const [items, prefix] of [
    [heapItems, ""],
    [toastItems, "toast."],
  ] as const) {
    const checked = checkedItems(items, heap, prefix);
    if ("refusal" in checked) {
      return checked;
    }
    stored.push(...checked.parameters);
  }
  return { parameters: stored.toSorted(compareCodePoints) };
};

const viewSpecs: Readonly<Record<string, Spec>> = {
  check_option: heapOnly({ type: "enum", values: ["local", "cascaded"] }),
  security_barrier: heapOnly(bool),
  security_invoker: heapOnly(bool),
};

/** The options of a view as the model keeps them; a default is absent. */
export interface ViewParameters {
  readonly checkOption?: "cascaded" | "local";
  readonly securityBarrier?: true;
  readonly securityInvoker?: true;
}

/**
 * Checks the `WITH (…)` list of a view as `transformRelOptions` and `view_reloptions` do:
 * a namespace other than `toast` is refused first; a `toast.` item has no table to reach and is
 * dropped unchecked, as PostgreSQL 18.7 does; then each name, repeat and value in written order.
 */
export const viewParameters = (
  parameters: readonly StorageParameter[],
): ViewParameters | { readonly refusal: string } => {
  for (const item of parameters) {
    if (item.namespace !== undefined && item.namespace !== "toast") {
      return { refusal: `unrecognized parameter namespace "${item.namespace}"` };
    }
  }
  const checked = checkedItems(
    parameters.filter((item) => item.namespace === undefined),
    viewSpecs,
    "",
  );
  if ("refusal" in checked) {
    return checked;
  }
  const found: { -readonly [Key in keyof ViewParameters]: ViewParameters[Key] } = {};
  for (const text of checked.parameters) {
    const at = text.indexOf("=");
    const name = text.slice(0, at);
    const value = text.slice(at + 1);
    if (name === "check_option") {
      found.checkOption = value.toLowerCase() === "local" ? "local" : "cascaded";
    } else if (parseBool(value) === true) {
      if (name === "security_barrier") {
        found.securityBarrier = true;
      } else {
        found.securityInvoker = true;
      }
    }
  }
  return found;
};

/**
 * Checks the `WITH (…)` list of an index of access method `method`, as `transformRelOptions` and
 * the access method's `amoptions` do: a namespace is refused first, then each name, repeat and
 * value in written order. The parameters of an extension method are recorded as written, sorted,
 * unchecked. Also used for the indexes of constraints.
 */
export const indexStorageParameters = (
  method: string,
  parameters: readonly StorageParameter[],
  like: string = method,
): TableParameters => {
  for (const item of parameters) {
    if (item.namespace !== undefined) {
      return { refusal: `unrecognized parameter namespace "${item.namespace}"` };
    }
  }
  if (!isIndexMethod(like)) {
    return {
      parameters: parameters
        .map((item) => `${item.name}=${valueText(item.value)}`)
        .toSorted(compareCodePoints),
    };
  }
  const checked = checkedItems(parameters, indexSpecs[like], "");
  return "refusal" in checked
    ? checked
    : { parameters: checked.parameters.toSorted(compareCodePoints) };
};

/**
 * The `name=value` texts of operator class parameters in written order, as
 * `pg_attribute.attoptions` stores them for an index column; they are not checked (ADR 0056
 * Decision 3.3).
 */
export const opclassParameterTexts = (parameters: readonly StorageParameter[]): readonly string[] =>
  parameters.map(
    (item) =>
      `${item.namespace === undefined ? "" : `${item.namespace}.`}${item.name}=${valueText(item.value)}`,
  );

/**
 * The attribute options of a column (`attribute_reloptions`, `ALTER COLUMN … SET (…)`): both are
 * floating point values from -1 up to `DBL_MAX`, and both take SHARE UPDATE EXCLUSIVE.
 */
const attribute: Readonly<Record<string, Spec>> = {
  n_distinct: heapOnly(real(-1, Number.MAX_VALUE)),
  n_distinct_inherited: heapOnly(real(-1, Number.MAX_VALUE)),
};

/**
 * The options of an object that has one namespace (`current`, `name=value` texts) after `SET (…)`
 * or, with `reset`, `RESET (…)`, checked in the order of `transformRelOptions` and
 * `parseRelOptions`: a namespace first, then each name, repeat and value. `SET` replaces by name,
 * appending in written order; `RESET` takes no value, removes by name and checks no name. A
 * namespaced name is none of the options, so `RESET` leaves it.
 */
const optionsAfter = (
  current: readonly string[],
  parameters: readonly StorageParameter[],
  reset: boolean,
  specs: Readonly<Record<string, Spec>>,
): TableParameters => {
  const key = (text: string) => text.slice(0, text.indexOf("="));
  if (reset) {
    if (parameters.some((item) => item.value !== undefined)) {
      return { refusal: "RESET must not include values for parameters" };
    }
    const removed = new Set(
      parameters.flatMap((item) => (item.namespace === undefined ? [item.name] : [])),
    );
    return { parameters: current.filter((text) => !removed.has(key(text))) };
  }
  for (const item of parameters) {
    if (item.namespace !== undefined) {
      return { refusal: `unrecognized parameter namespace "${item.namespace}"` };
    }
  }
  const checked = checkedItems(parameters, specs, "");
  if ("refusal" in checked) {
    return checked;
  }
  const replaced = new Set(parameters.map((item) => item.name));
  return {
    parameters: [...current.filter((text) => !replaced.has(key(text))), ...checked.parameters],
  };
};

/** The attribute options of a column, as `pg_attribute.attoptions` stores them, sorted. */
export const columnAttributeOptions = (
  current: readonly string[],
  parameters: readonly StorageParameter[],
  reset: boolean,
): TableParameters => {
  const next = optionsAfter(current, parameters, reset, attribute);
  return "refusal" in next ? next : { parameters: next.parameters.toSorted(compareCodePoints) };
};

/** The options of a tablespace (`tablespace_reloptions`). */
const tablespace: Readonly<Record<string, Spec>> = {
  effective_io_concurrency: heapOnly(integer(0, 1000)),
  maintenance_io_concurrency: heapOnly(integer(0, 1000)),
  random_page_cost: heapOnly(real(0, Number.MAX_VALUE)),
  seq_page_cost: heapOnly(real(0, Number.MAX_VALUE)),
};

/** The options of a tablespace after `SET` or `RESET`, in written order (`pg_tablespace.spcoptions`). */
export const tablespaceAttributeOptions = (
  current: readonly string[],
  parameters: readonly StorageParameter[],
  reset: boolean,
): TableParameters => optionsAfter(current, parameters, reset, tablespace);

/** A stored `name=value` text as a parameter written with a string value, or `undefined` when it is none. */
const textParameter = (text: unknown): StorageParameter | undefined => {
  if (typeof text !== "string") {
    return undefined;
  }
  const at = text.indexOf("=");
  const name = text.slice(0, at);
  if (at < 1 || name.startsWith(".") || name.endsWith(".")) {
    return undefined;
  }
  const dot = name.indexOf(".");
  return {
    name: dot < 0 ? name : name.slice(dot + 1),
    ...(dot < 0 ? {} : { namespace: name.slice(0, dot) }),
    value: { _tag: "String", value: text.slice(at + 1) },
  };
};

/** The parameters of a non-empty list of stored texts, `undefined` when it is not one. */
export const textParameters = (texts: unknown): readonly StorageParameter[] | undefined => {
  if (!Array.isArray(texts) || texts.length === 0) {
    return undefined;
  }
  const parameters = texts.map(textParameter);
  return parameters.every((item) => item !== undefined) ? parameters : undefined;
};
