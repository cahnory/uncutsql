// What one statement does to the settings (ADR 0075 Decisions 5.3 and 5.7, planner decisions S2,
// S4 and S11 of PGS-03): a `SET`, a `RESET`, `SET SESSION CHARACTERISTICS`, a role switch or the
// `set_config` calls of a data statement. It reads the statement alone, without transaction or
// session state.
import { OpaqueStatement } from "@uncutsql/core";
import { taggedNodes } from "@uncutsql/core/utils";

import type { Expression, FunctionCall } from "../codecs/expression/types.ts";
import type { Query } from "../codecs/query/types.ts";
import type { Statement } from "../codecs/schema.ts";
import type {
  ResetRole,
  ResetSessionAuthorization,
  SetRole,
  SetSessionAuthorization,
  SetSetting,
} from "../codecs/session-setting.ts";
import { isExplained } from "../documents.ts";
import { copiedStatement } from "./copy.ts";
import { parameterName, transactionModes } from "./role-settings.ts";
import {
  catalogSettings,
  parseBoolean,
  sessionSettingRefusal,
  settingRefusal,
  writtenText,
} from "./setting-values.ts";
import type { SettingRefusal } from "./setting-values.ts";

/** A change of one parameter, other than the role. */
export interface SettingChange {
  /** `SET LOCAL`: it ends with the transaction. */
  readonly local: boolean;
  /** `null` for `RESET ALL`. */
  readonly name: string | null;
  /** The text given; `undefined` for the start value, `null` for a value not known statically. */
  readonly value: string | null | undefined;
}

export type RoleSwitch = ResetRole | ResetSessionAuthorization | SetRole | SetSessionAuthorization;

export interface SettingEffects {
  readonly changes: readonly SettingChange[];
  /** Why replay does not accept the `set_config` calls of a data statement. */
  readonly refusals: readonly SettingRefusal[];
  readonly roles: readonly RoleSwitch[];
}

const none: SettingEffects = { changes: [], refusals: [], roles: [] };

/** The engine runs a statement refused with another code, so its value is tracked. */
const engineRefuses = (refusal: SettingRefusal | undefined): boolean =>
  refusal?.code === "IncompatibleChange" || refusal?.code === "UndeclaredParameter";

/** The parameters whose value replay must know: a `set_config` it cannot read is refused. */
const mustBeKnown = (name: string): boolean =>
  catalogSettings.has(name) ||
  name === "role" ||
  name === "session_authorization" ||
  transactionModes.has(name);

const roleSwitch = (
  name: "role" | "session_authorization",
  value: string | undefined,
  local: boolean,
): RoleSwitch => {
  const role = value === undefined || (name === "role" && value === "none") ? {} : { role: value };
  const scope = local ? ({ scope: "LOCAL" } as const) : {};
  return name === "role"
    ? { _tag: "SetRole", ...role, ...scope }
    : { _tag: "SetSessionAuthorization", ...role, ...scope };
};

const setSetting = (statement: SetSetting): SettingEffects => {
  const found = parameterName(statement.name);
  const { value } = statement;
  if (
    !("name" in found) ||
    value === "FROM CURRENT" ||
    engineRefuses(sessionSettingRefusal(statement))
  ) {
    return none;
  }
  let text: string | null | undefined;
  if (value === "DEFAULT") {
    text = undefined;
  } else if ("kind" in value) {
    text = null;
  } else {
    const joined = writtenText(found.name, value);
    text = "text" in joined ? joined.text : null;
  }
  return {
    ...none,
    changes: [{ local: statement.local === true, name: found.name, value: text }],
  };
};

const isSetConfig = ({ name, schema }: FunctionCall): boolean =>
  name.toLowerCase() === "set_config" &&
  (schema === undefined || schema.toLowerCase() === "pg_catalog");

/**
 * The query of a data statement whose output list surely runs once: a `SELECT` statement or the
 * query of a `CREATE TABLE … AS` that runs it. So does a materialized view's under
 * `EXPLAIN ANALYZE`.
 */
const runQuery = (statement: Statement): Query | undefined => {
  const run = copiedStatement(statement);
  if (run._tag === "QueryStatement") {
    return run.query;
  }
  if (statement._tag === "CreateView") {
    return isExplained(statement) && !statement.ifNotExists && statement.withData !== false
      ? statement.query
      : undefined;
  }
  return statement._tag === "CreateTableAs" &&
    !statement.ifNotExists &&
    statement.noData !== true &&
    statement.query._tag === "Query"
    ? statement.query
    : undefined;
};

/**
 * The `set_config` calls of `statement` that surely run exactly once, in output order (S4): items,
 * cast or collated or not, of a `SELECT` without `FROM`, `WHERE`, grouping, `HAVING`, `LIMIT`,
 * `OFFSET` or set operation.
 */
const sureCalls = (statement: Statement): readonly FunctionCall[] => {
  const query = runQuery(statement);
  const body = query?.body;
  if (
    body?._tag !== "SelectCore" ||
    query!.limit !== undefined ||
    query!.offset !== undefined ||
    body.from !== undefined ||
    body.where !== undefined ||
    body.groupBy !== undefined ||
    body.having !== undefined
  ) {
    return [];
  }
  return body.columns.flatMap((column) => {
    if (column._tag !== "ExpressionColumn") {
      return [];
    }
    let expression: Expression = column.expression;
    while (expression._tag === "CastExpression" || expression._tag === "CollateExpression") {
      expression = expression.expression;
    }
    return expression._tag === "FunctionCall" &&
      expression.filter === undefined &&
      expression.over === undefined &&
      expression.window === undefined &&
      isSetConfig(expression)
      ? [expression]
      : [];
  });
};

/** A constant argument: its text, `undefined` for `NULL`; `null` for any other expression. */
const constant = (argument: Expression | undefined): string | null | undefined => {
  if (argument?._tag === "StringLiteral") {
    return argument.value;
  }
  if (argument?._tag === "BooleanLiteral") {
    return String(argument.value);
  }
  return argument?._tag === "NullLiteral" ? undefined : null;
};

const argumentNames = ["setting_name", "new_value", "is_local"];

/** The three arguments of a `set_config` call, positional or named. */
const argumentsOf = (call: FunctionCall): readonly (Expression | undefined)[] => {
  const found: (Expression | undefined)[] = [undefined, undefined, undefined];
  if (call.arguments === "*") {
    return found;
  }
  call.arguments.forEach((argument, index) => {
    if (argument._tag !== "CallArgument") {
      found[index] = argument;
      return;
    }
    const at = argument.name === undefined ? -1 : argumentNames.indexOf(argument.name);
    if (at >= 0 && argument.variadic !== true) {
      found[at] = argument.value;
    }
  });
  return found;
};

const opaque = (what: string): SettingRefusal => ({
  code: OpaqueStatement,
  message: `${what}: write SET or SET LOCAL instead`,
});

/** What one `set_config` call does; `sure` when it runs exactly once. */
const setConfig = (call: FunctionCall, sure: boolean): Partial<SettingEffects> => {
  const [nameArgument, valueArgument, localArgument] = argumentsOf(call);
  const written = constant(nameArgument);
  if (written === null) {
    return { refusals: [opaque("set_config(…) with a setting name that is not a constant")] };
  }
  if (written === undefined) {
    // 22004, as the engine refuses a `NULL` name.
    return sure
      ? { refusals: [{ code: "IncompatibleChange", message: "SET requires parameter name" }] }
      : {};
  }
  const found = parameterName(written);
  const name = "name" in found ? found.name : written;
  const value = constant(valueArgument);
  const localText = constant(localArgument);
  // PostgreSQL reads a `NULL` is_local as false.
  const local =
    localText === undefined ? false : localText === null ? null : (parseBoolean(localText) ?? null);
  if (!sure || value === null || local === null) {
    if (mustBeKnown(name)) {
      const why = sure
        ? "with an argument that is not a constant"
        : "that may not run exactly once";
      return { refusals: [opaque(`set_config('${name}', …) ${why}`)] };
    }
    if (sure && "code" in found) {
      return { refusals: [found] };
    }
    // Only a constant `true` surely ends with the transaction.
    return "code" in found ? {} : { changes: [{ local: local === true, name, value: null }] };
  }
  const refusal = settingRefusal(written, value);
  const refusals = refusal === undefined ? [] : [refusal];
  if (engineRefuses(refusal) || "code" in found) {
    return { refusals };
  }
  return name === "role" || name === "session_authorization"
    ? { refusals, roles: [roleSwitch(name, value, local)] }
    : { changes: [{ local, name, value }], refusals };
};

const setConfigs = (statement: Statement): SettingEffects => {
  const calls = (taggedNodes(statement, "FunctionCall") as unknown as FunctionCall[]).filter(
    isSetConfig,
  );
  if (calls.length === 0) {
    return none;
  }
  const sure = sureCalls(statement);
  // The calls that surely run keep their output order, which `taggedNodes` need not give.
  const found = [
    ...sure.map((call) => setConfig(call, true)),
    ...calls.filter((call) => !sure.includes(call)).map((call) => setConfig(call, false)),
  ];
  return {
    changes: found.flatMap((item) => item.changes ?? []),
    refusals: found.flatMap((item) => item.refusals ?? []),
    roles: found.flatMap((item) => item.roles ?? []),
  };
};

/** The modes of `SET SESSION CHARACTERISTICS` as changes of the `default_transaction_*`. */
const characteristics = (
  statement: Extract<Statement, { readonly _tag: "SetSessionCharacteristics" }>,
): SettingEffects => ({
  ...none,
  changes: statement.modes.map((mode) => {
    const local = statement.local === true;
    if (mode === "READ ONLY" || mode === "READ WRITE") {
      const value = mode === "READ ONLY" ? "on" : "off";
      return { local, name: "default_transaction_read_only", value };
    }
    if (mode === "DEFERRABLE" || mode === "NOT DEFERRABLE") {
      const value = mode === "DEFERRABLE" ? "on" : "off";
      return { local, name: "default_transaction_deferrable", value };
    }
    const value = mode.slice("ISOLATION LEVEL ".length).toLowerCase();
    return { local, name: "default_transaction_isolation", value };
  }),
});

/**
 * `DISCARD ALL`, which each reader of the session state takes as the statements PostgreSQL
 * documents as its equivalent (planner decision M8 of PGS-06). In a transaction block it is refused
 * and has no effect.
 */
export const isDiscardAll = (statement: Statement): boolean =>
  statement._tag === "Discard" && statement.target === "ALL";

const resetAll: SettingChange = { local: false, name: null, value: undefined };

const effectsOf = (statement: Statement): SettingEffects => {
  switch (statement._tag) {
    // `RESET ALL` leaves the session user and the role.
    case "Discard":
      return isDiscardAll(statement)
        ? { ...none, changes: [resetAll], roles: [{ _tag: "ResetSessionAuthorization" }] }
        : none;
    case "SetSetting":
      return setSetting(statement);
    case "ResetSetting": {
      const found = parameterName(statement.name);
      return "name" in found && !engineRefuses(sessionSettingRefusal(statement))
        ? { ...none, changes: [{ local: false, name: found.name, value: undefined }] }
        : none;
    }
    case "ResetAllSettings":
      return { ...none, changes: [resetAll] };
    case "SetSessionCharacteristics":
      return characteristics(statement);
    case "ResetRole":
    case "ResetSessionAuthorization":
    case "SetRole":
    case "SetSessionAuthorization":
      return { ...none, roles: [statement] };
    case "CreateTableAs":
    case "CopyFrom":
    case "CopyTo":
    // The calls of a cursor's query run when rows are fetched: never surely once.
    case "DeclareCursor":
    case "Delete":
    case "Insert":
    case "Merge":
    case "QueryStatement":
    case "Update":
      return setConfigs(statement);
    // In place PostgreSQL undoes the settings of a materialized view's query.
    case "CreateView":
      return isExplained(statement) ? setConfigs(statement) : none;
    default:
      return none;
  }
};

const cache = new WeakMap<Statement, SettingEffects>();

/** What `statement` does to the settings, computed once per statement. */
export const settingEffects = (statement: Statement): SettingEffects => {
  let found = cache.get(statement);
  if (found === undefined) {
    found = effectsOf(statement);
    cache.set(statement, found);
  }
  return found;
};
