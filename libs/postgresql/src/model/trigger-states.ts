import type { Constraint, DatabaseTable, DatabaseTrigger } from "@uncutsql/core";

import type { AlterTableSetTriggerState } from "../codecs/alter-table.ts";

/*
 * Trigger states of ADR 0056 Decision 8.4. A state other than PostgreSQL's default `origin` is
 * `disabled`, `replica` or `always`, and is absent when the trigger is enabled in `origin` mode.
 * A user trigger holds it as the `enabled` key of its `definition`. A foreign key holds
 * `checkTriggers` (its triggers on the referencing table) and `actionTriggers` (those on the
 * referenced table) in its properties, and a deferrable `UNIQUE`, `PRIMARY KEY` or `EXCLUDE`
 * constraint holds `recheckTrigger`.
 */

export type TriggerState = "always" | "disabled" | "replica";

export type TriggerMode = AlterTableSetTriggerState["mode"];

export const enabledKey = "enabled";
export const checkTriggersKey = "checkTriggers";
export const actionTriggersKey = "actionTriggers";
export const recheckTriggerKey = "recheckTrigger";

/** The keys of a constraint that hold a trigger state. */
export const internalStateKeys: readonly string[] = [
  checkTriggersKey,
  actionTriggersKey,
  recheckTriggerKey,
];

/** The states, in the order `fromDatabaseSchema` reads them. */
export const isTriggerState = (value: unknown): value is TriggerState =>
  value === "always" || value === "disabled" || value === "replica";

/** The values of `session_replication_role`. */
export type ReplicationRole = "local" | "origin" | "replica";

/**
 * Whether a trigger, rule or internal foreign-key trigger in this state fires in the replication
 * role, `origin` when absent (ADR 0075 Decision 5.4): `origin` and `local` fire the enabled and
 * `always` ones, `replica` the `replica` and `always` ones.
 */
export const firesIn = (state: unknown, role: ReplicationRole | undefined): boolean =>
  state !== "disabled" && (state === "always" || (state === "replica") === (role === "replica"));

/** The state a mode gives, absent for the default `ORIGIN`. */
export const stateOfMode = (mode: TriggerMode): TriggerState | undefined =>
  mode === "ORIGIN"
    ? undefined
    : mode === "DISABLED"
      ? "disabled"
      : mode === "REPLICA"
        ? "replica"
        : "always";

/** The mode a state is written with: `ENABLE`, `ENABLE REPLICA`, `ENABLE ALWAYS` or `DISABLE`. */
export const modeOfState = (state: TriggerState | undefined): TriggerMode =>
  state === undefined
    ? "ORIGIN"
    : state === "disabled"
      ? "DISABLED"
      : state === "replica"
        ? "REPLICA"
        : "ALWAYS";

/**
 * Whether a constraint is an enforced foreign key, in a column or in a table: the one that has
 * internal triggers. A `NOT ENFORCED` one has none (PostgreSQL 18, checked natively).
 */
export const isForeignKeyConstraint = (item: Constraint): boolean =>
  (item.kind === "References" || item.kind === "ForeignKey") &&
  item.properties["notEnforced"] !== true;

/** Whether a constraint has an internal recheck trigger: a deferrable key. */
export const hasRecheckTrigger = (item: Constraint): boolean =>
  (item.kind === "PrimaryKey" || item.kind === "Unique" || item.kind === "Exclude") &&
  item.properties["deferrable"] === true;

/**
 * Whether a name has the form PostgreSQL gives the internal triggers of foreign keys and
 * deferrable keys: it ends with an OID, so it differs between databases.
 */
export const isInternalTriggerName = (name: string): boolean =>
  /^(?:RI_ConstraintTrigger_[ac]_|PK_ConstraintTrigger_|Unique_ConstraintTrigger_)\d+$/.test(name);

/** The constraint with `key` set to `state`, or without it; the same constraint when unchanged. */
export const withConstraintState = (
  item: Constraint,
  key: string,
  state: TriggerState | undefined,
): Constraint => {
  if (item.properties[key] === state) {
    return item;
  }
  const { [key]: _removed, ...rest } = item.properties;
  return { ...item, properties: state === undefined ? rest : { ...rest, [key]: state } };
};

/** The trigger (or rule) with its `enabled` key set to `state`, or without it. */
export const withTriggerState = <T extends Pick<DatabaseTrigger, "definition">>(
  trigger: T,
  state: TriggerState | undefined,
): T => {
  const { [enabledKey]: _removed, ...rest } = trigger.definition as Readonly<Record<string, never>>;
  return { ...trigger, definition: state === undefined ? rest : { ...rest, [enabledKey]: state } };
};

/** The state of a user trigger. */
export const triggerStateOf = (
  trigger: Pick<DatabaseTrigger, "definition">,
): TriggerState | undefined => {
  const state = (trigger.definition as { readonly enabled?: unknown })[enabledKey];
  return isTriggerState(state) ? state : undefined;
};

/**
 * `table` with `map` applied to each constraint, given the column of a column constraint; the same
 * table when none changes.
 */
export const mapTableConstraints = (
  table: DatabaseTable,
  map: (item: Constraint, column?: string) => Constraint,
): DatabaseTable => {
  let changed = false;
  const each = (item: Constraint, column?: string): Constraint => {
    const next = map(item, column);
    changed ||= next !== item;
    return next;
  };
  const columns = table.columns.map((column) => ({
    ...column,
    constraints: column.constraints.map((item) => each(item, column.name)),
  }));
  const constraints = table.constraints.map((item) => each(item));
  return changed ? { ...table, columns, constraints } : table;
};
