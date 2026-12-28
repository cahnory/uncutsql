import type { SchemaValue } from "@uncutsql/core";

import type { FunctionSettingValue } from "../codecs/create-function.ts";
import {
  columnNameKeywords,
  reservedKeywords,
  typeFunctionNameKeywords,
} from "../lexer/keywords.ts";
import { builtinSettings } from "./builtin-catalog.ts";

/*
 * `SET parameter …` of a function (ADR 0061 Decision 7.3): which names PostgreSQL 18.7 accepts and
 * the text `pg_proc.proconfig` stores for a value. A native test (`tests/native/function-options.ts`)
 * checks every constant of this file against the engine.
 */

/**
 * Names the engine accepts and `pg_settings` does not list: parameters that are hidden from it
 * (`GUC_NO_SHOW_ALL`), and the old spellings that `map_old_guc_names` maps to a current name.
 */
const hiddenSettings: readonly string[] = ["role", "session_authorization"];
const oldSettings: Readonly<Record<string, string>> = {
  sort_mem: "work_mem",
  ssl_ecdh_curve: "ssl_groups",
  vacuum_mem: "maintenance_work_mem",
};

/**
 * The settings that take a list (`GUC_LIST_INPUT`) among those a function can set, and whether
 * their elements are quoted like identifiers (`GUC_LIST_QUOTE`). Any other takes one value.
 */
export const listSettings: ReadonlyMap<string, { readonly quote: boolean }> = new Map([
  ["DateStyle", { quote: false }],
  ["createrole_self_grant", { quote: false }],
  ["local_preload_libraries", { quote: true }],
  ["output_plugin_libraries", { quote: true }],
  ["restrict_nonsystem_relation_kind", { quote: false }],
  ["search_path", { quote: true }],
  ["session_preload_libraries", { quote: true }],
  ["temp_tablespaces", { quote: true }],
  ["wal_consistency_checking", { quote: false }],
]);

let canonical: ReadonlyMap<string, string> | undefined;

/** The names by their lower-case form; matching is case-insensitive and stores `pg_settings`' spelling. */
const canonicalNames = (): ReadonlyMap<string, string> =>
  (canonical ??= new Map([
    ...[...builtinSettings(), ...hiddenSettings].map((name) => [name.toLowerCase(), name] as const),
    ...Object.entries(oldSettings),
  ]));

/** A custom name part: letters, digits, `_` and `$`, not starting with a digit or `$`. */
const customPart = /^[\p{L}_\u0080-￿][\p{L}\p{N}_$\u0080-￿]*$/u;

/**
 * The setting a written name is: its stored name, or PostgreSQL's message. A name with a dot is a
 * custom one and is kept as written; any other must be in `pg_settings` and is stored in its
 * spelling.
 */
export const resolveSetting = (
  written: string,
): { readonly name: string } | { readonly message: string } => {
  if (written.includes(".")) {
    return written.split(".").every((part) => customPart.test(part))
      ? { name: written }
      : { message: `invalid configuration parameter name ${JSON.stringify(written)}` };
  }
  const name = canonicalNames().get(written.toLowerCase());
  return name === undefined
    ? { message: `unrecognized configuration parameter ${JSON.stringify(written)}` }
    : { name };
};

const nonBareKeywords: ReadonlySet<string> = new Set([
  ...reservedKeywords,
  ...columnNameKeywords,
  ...typeFunctionNameKeywords,
]);

/** `quote_identifier`: double quotes unless the text is a lower-case name that is no keyword but an unreserved one. */
const quoteIdentifier = (text: string): string =>
  /^[a-z_][a-z0-9_]*$/.test(text) && !nonBareKeywords.has(text)
    ? text
    : `"${text.replaceAll('"', '""')}"`;

/**
 * The value text of `proconfig` for `values` of the setting `name`, or the refusal: `flatten_set_variable_args`
 * joins the elements with `, `, and quotes strings and names like identifiers for a `GUC_LIST_QUOTE`
 * setting; a number is kept as it is.
 */
export const settingText = (
  name: string,
  values: readonly FunctionSettingValue[],
): { readonly text: string } | { readonly message: string } => {
  const list = listSettings.get(name);
  if (values.length > 1 && list === undefined) {
    return { message: `SET ${name} takes only one argument` };
  }
  return {
    text: values
      .map(({ kind, value }) =>
        kind !== "number" && list?.quote === true ? quoteIdentifier(value) : value,
      )
      .join(", "),
  };
};

/**
 * What `SET name …`, `SET name FROM CURRENT` of a function stores: the entry of `proconfig` (`key` is
 * the lower-case name that matching uses) or the refusal with its diagnostic code.
 */
export const settingEntry = (
  option:
    | {
        readonly _tag: "Set";
        readonly name: string;
        readonly values: readonly FunctionSettingValue[];
      }
    | { readonly _tag: "SetFromCurrent"; readonly name: string },
):
  | { readonly key: string; readonly name: string; readonly value: SchemaValue }
  | { readonly code: string; readonly message: string } => {
  const found = resolveSetting(option.name);
  if ("message" in found) {
    return { code: "IncompatibleChange", message: found.message };
  }
  const key = found.name.toLowerCase();
  if (option._tag === "SetFromCurrent") {
    // The session value is not known here: `proconfig` holds the value when the statement runs.
    return { key, name: found.name, value: { fromCurrent: true } };
  }
  const text = settingText(found.name, option.values);
  // 22023 `invalid_parameter_value`.
  return "message" in text
    ? { code: "InvalidFunctionOptions", message: text.message }
    : { key, name: found.name, value: text.text };
};

/** An element of a stored value: its text, and whether the text wrote it in double quotes. */
export interface SettingElement {
  readonly quoted: boolean;
  readonly value: string;
}

/** The elements of a stored value text, the inverse of `settingText` for strings and names. */
export const settingElements = (name: string, text: string): readonly SettingElement[] => {
  const list = listSettings.get(name);
  if (list === undefined) {
    return [{ quoted: false, value: text }];
  }
  if (!list.quote) {
    return text.split(", ").map((value) => ({ quoted: false, value }));
  }
  const found: SettingElement[] = [];
  let at = 0;
  while (at <= text.length) {
    let value = "";
    const quoted = text[at] === '"';
    if (quoted) {
      at += 1;
      while (at < text.length && (text[at] !== '"' || text[at + 1] === '"')) {
        value += text[at];
        at += text[at] === '"' ? 2 : 1;
      }
      at += 1;
    } else {
      const end = text.indexOf(", ", at);
      value = text.slice(at, end === -1 ? text.length : end);
      at += value.length;
    }
    found.push({ quoted, value });
    if (!text.startsWith(", ", at)) {
      break;
    }
    at += 2;
  }
  return found;
};
