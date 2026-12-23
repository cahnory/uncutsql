// `ALTER SYSTEM SET | RESET` in replay (ADR 0074 Decision 9.1, planner decision E7), as PostgreSQL
// 18.7's `AlterSystemSetConfigFile`: the value count, then the name, then whether the parameter can
// be in the configuration file. Values are recorded as written and change no later statement.
// `tests/native/databases.ts` checks the refusals on the engine.
import type { AlterSystem } from "../codecs/alter-system.ts";
import { builtinSettingContexts } from "./builtin-catalog.ts";
import { settingText } from "./function-settings.ts";
import { parameterName } from "./role-settings.ts";
import { recordChange, refusal } from "./role-statements.ts";
import type { ClusterRefusal, ClusterState } from "./role-statements.ts";

const valueKey = "postgresql:value";

/**
 * The parameters PostgreSQL keeps out of its configuration file, besides those of context
 * `internal`, with those `pg_settings` does not list.
 */
const notInConfigurationFile: ReadonlySet<string> = new Set([
  "allow_alter_system",
  "config_file",
  "data_directory",
  "is_superuser",
  "role",
  "seed",
  "session_authorization",
  "ssl_renegotiation_limit",
  "transaction_deferrable",
  "transaction_isolation",
  "transaction_read_only",
]);

/** Removes the value of the parameter `name`, whatever its case; an entry left empty goes. */
const removeValue = (cluster: ClusterState, name?: string): void => {
  for (const [key, definition] of cluster.parameters) {
    if (name === undefined || key.toLowerCase() === name.toLowerCase()) {
      const { [valueKey]: _, ...rest } = definition;
      if (Object.keys(rest).length === 0) {
        cluster.parameters.delete(key);
      } else {
        cluster.parameters.set(key, rest);
      }
    }
  }
};

export const alterSystem = (
  { cluster }: { readonly cluster: ClusterState },
  { setting }: AlterSystem,
): ClusterRefusal | undefined => {
  const verb = "ALTER SYSTEM";
  if (setting._tag === "ResetAll") {
    removeValue(cluster);
    recordChange(cluster, "parameter", "alter", "ALL");
    return undefined;
  }
  const found = parameterName(setting.name);
  let value: string | undefined;
  if (setting._tag === "Set") {
    // PostgreSQL counts the values before it looks the name up.
    const text = settingText("name" in found ? found.name : setting.name, setting.values);
    if ("message" in text) {
      return refusal("IncompatibleChange", verb, text.message);
    }
    value = text.text;
  }
  if ("code" in found) {
    return refusal(found.code, verb, found.message);
  }
  const { name } = found;
  if (notInConfigurationFile.has(name) || builtinSettingContexts().get(name) === "internal") {
    return refusal("IncompatibleChange", verb, `parameter "${name}" cannot be changed`);
  }
  removeValue(cluster, name);
  if (value !== undefined) {
    cluster.parameters.set(name, { ...cluster.parameters.get(name), [valueKey]: value });
  }
  recordChange(cluster, "parameter", "alter", name);
  return undefined;
};
