/*
 * Built-in function facts the model and the language service use beyond the generated catalog
 * (`builtin-catalog.ts`): result columns in FROM, set-returning and trigger functions. The names of
 * the functions and aggregates come from the catalog; a call to a name outside it, and not
 * declared, is an `UndeclaredFunction`.
 */
export { builtinAggregateNames, builtinFunctionNames } from "./builtin-catalog.ts";

/**
 * The result columns of a function in FROM: their names, `"scalar"` for one column that takes the
 * item's name, or `undefined` when they are not all known.
 */
export type ResultColumns = readonly string[] | "scalar" | undefined;

/** The result columns of the built-in set-returning functions that FROM commonly reads. */
export const builtinResultColumns: ReadonlyMap<string, ResultColumns> = new Map<
  string,
  ResultColumns
>([
  ...[
    "generate_series",
    "generate_subscripts",
    "json_object_keys",
    "jsonb_object_keys",
    "regexp_matches",
    "regexp_split_to_table",
    "string_to_table",
    // With one argument only.
    "unnest",
  ].map((name) => [name, "scalar"] as const),
  ...["json", "jsonb"].flatMap((type) =>
    ["", "_text"].flatMap((form) => [
      [`${type}_array_elements${form}`, ["value"]] as const,
      [`${type}_each${form}`, ["key", "value"]] as const,
    ]),
  ),
]);

/** The `pg_catalog` functions returning a set that a view's result columns may plausibly call. */
export const builtinSetReturningNames: ReadonlySet<string> = new Set([
  ...builtinResultColumns.keys(),
  ...["json", "jsonb"].flatMap((type) => [`${type}_populate_recordset`, `${type}_to_recordset`]),
  "jsonb_path_query",
  "jsonb_path_query_tz",
]);

/** The `pg_catalog` functions returning `trigger` that a trigger can execute (ADR 0027). */
export const builtinTriggerFunctions: ReadonlySet<string> = new Set([
  "suppress_redundant_updates_trigger",
  "tsvector_update_trigger",
  "tsvector_update_trigger_column",
]);

/** The `pg_catalog` trigger functions that serve PostgreSQL's internal triggers. */
export const internalTriggerFunctions: ReadonlySet<string> = new Set([
  "RI_FKey_cascade_del",
  "RI_FKey_cascade_upd",
  "RI_FKey_check_ins",
  "RI_FKey_check_upd",
  "RI_FKey_noaction_del",
  "RI_FKey_noaction_upd",
  "RI_FKey_restrict_del",
  "RI_FKey_restrict_upd",
  "RI_FKey_setdefault_del",
  "RI_FKey_setdefault_upd",
  "RI_FKey_setnull_del",
  "RI_FKey_setnull_upd",
  "unique_key_recheck",
]);
