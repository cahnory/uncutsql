// The parameter of a stored setting, `ALTER ROLE … SET | RESET` (ADR 0074 Decision 4.2, planner
// decision D6): which names and values PostgreSQL 18.7 refuses (`AlterSetting`, `GUCArrayAdd` and
// `GUCArrayDelete`). `tests/native/roles.ts` checks each refusal on the engine. Values are recorded
// as written, so a value PostgreSQL would refuse is a known limit.
import type { RoleSetting } from "../codecs/settings.ts";
import { builtinSettingContexts } from "./builtin-catalog.ts";
import { resolveSetting, settingText } from "./function-settings.ts";

/** A value as `pg_db_role_setting` holds it; `FROM CURRENT` takes one replay does not know. */
export type RoleSettingValue = string | { readonly fromCurrent: true };

export interface RoleSettingRefusal {
  readonly code: "IncompatibleChange" | "UndeclaredParameter";
  readonly message: string;
}

/** Settings `pg_settings` hides and a function `SET` does not read, with their contexts. */
export const hiddenContexts: ReadonlyMap<string, string> = new Map([
  ["is_superuser", "internal"],
  ["seed", "user"],
  ["ssl_renegotiation_limit", "user"],
]);

/** The settings that give a transaction mode; `transaction_timeout` is an ordinary setting. */
export const transactionModes: ReadonlySet<string> = new Set([
  "transaction_deferrable",
  "transaction_isolation",
  "transaction_read_only",
]);

/** The `GUC_NO_RESET` settings. */
export const notResettable: ReadonlySet<string> = new Set(["seed", ...transactionModes]);

/** Why a setting of a context cannot be stored; the other contexts (`user`, `superuser`) can. */
export const contextRefusals: ReadonlyMap<string, string> = new Map([
  ["backend", "cannot be set after connection start"],
  ["internal", "cannot be changed"],
  ["postmaster", "cannot be changed without restarting the server"],
  ["sighup", "cannot be changed now"],
  ["superuser-backend", "cannot be set after connection start"],
]);

const incompatible = (message: string): RoleSettingRefusal => ({
  code: "IncompatibleChange",
  message,
});

/** The stored name of a written parameter, or why it names none; `ALTER SYSTEM` reads it too. */
export const parameterName = (written: string): { readonly name: string } | RoleSettingRefusal => {
  const hidden = written.toLowerCase();
  if (hiddenContexts.has(hidden)) {
    return { name: hidden };
  }
  const found = resolveSetting(written);
  if ("name" in found) {
    return found;
  }
  // A name with a dot is a custom one: it is only refused for its form.
  return written.includes(".")
    ? incompatible(
        `${found.message}. Custom parameter names must be two or more simple identifiers separated by dots.`,
      )
    : { code: "UndeclaredParameter", message: found.message };
};

/**
 * The parameter `setting` names, with the value it stores (none for `RESET` and `TO DEFAULT`), or
 * the refusal. PostgreSQL checks the context of a `RESET` only when the role has settings stored in
 * that scope (`hasSettings`); an unknown name is refused either way (ADR 0074's refusal table).
 */
export const roleSetting = (
  setting: Exclude<RoleSetting, { readonly _tag: "ResetAll" }>,
  hasSettings: boolean,
): { readonly name: string; readonly value?: RoleSettingValue } | RoleSettingRefusal => {
  const found = parameterName(setting.name);
  let value: RoleSettingValue | undefined;
  if (setting._tag === "Set") {
    // PostgreSQL counts the values before it looks the name up.
    const text = settingText("name" in found ? found.name : setting.name, setting.values);
    if ("message" in text) {
      return incompatible(text.message);
    }
    value = text.text;
  } else if (setting._tag === "SetFromCurrent") {
    value = { fromCurrent: true };
  }
  if ("code" in found) {
    return found;
  }
  const { name } = found;
  if (value !== undefined && name === "transaction_deferrable") {
    return incompatible("SET TRANSACTION [NOT] DEFERRABLE must be called before any query");
  }
  if (value !== undefined || hasSettings) {
    const reason = contextRefusals.get(
      hiddenContexts.get(name) ?? builtinSettingContexts().get(name) ?? "user",
    );
    if (reason !== undefined) {
      return incompatible(`parameter "${name}" ${reason}`);
    }
  }
  if (value === undefined && hasSettings && notResettable.has(name)) {
    return incompatible(`parameter "${name}" cannot be reset`);
  }
  return value === undefined ? { name } : { name, value };
};
