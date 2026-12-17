import type { DatabaseEventTrigger, SchemaValue } from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { AlterEventTriggerState, CreateEventTrigger } from "../codecs/event-trigger.ts";
import type { Statement } from "../codecs/schema.ts";
import {
  eventTriggerTags,
  tableRewriteTags,
  unsupportedEventTriggerTags,
} from "./event-trigger-tags.ts";
import { resolveTriggerFunction } from "./function-calls.ts";
import type { CallScope } from "./function-calls.ts";
import { ownerOption } from "./identity.ts";

/*
 * Event triggers (ADR 0061 Decision 10.3). The definition holds `event`, `tags` (as
 * `pg_event_trigger.evttags` stores them: upper-cased, in written order, repeats kept; absent
 * without `WHEN`), `function`, `enabled` (`disabled`, `replica` or `always`; absent for the
 * default, `origin`) and the owner. Names are unique per database. An event trigger fires nothing
 * in replay (Decision 10.4).
 */

/** The events PostgreSQL 18 knows (`CreateEventTrigger`). */
const events: ReadonlySet<string> = new Set([
  "ddl_command_end",
  "ddl_command_start",
  "login",
  "sql_drop",
  "table_rewrite",
]);

/** Why PostgreSQL refuses a statement, as the replay reports it. */
export interface EventTriggerRefusal {
  readonly code: string;
  readonly message: string;
}

/** The ASCII upper case `pg_strcasecmp` and `pg_toupper` use. */
const upperAscii = (text: string): string => text.replace(/[a-z]/g, (item) => item.toUpperCase());

/** The states the model records, by statement mode: `ENABLE`, the default, records nothing. */
const enabledOf: Readonly<Record<AlterEventTriggerState["mode"], string | undefined>> = {
  ALWAYS: "always",
  DISABLE: "disabled",
  ENABLE: undefined,
  REPLICA: "replica",
};

/** The definition of `trigger` with its state set by `mode`. */
export const withEventTriggerState = (
  trigger: DatabaseEventTrigger,
  mode: AlterEventTriggerState["mode"],
): DatabaseEventTrigger => {
  const { enabled: _enabled, ...rest } = trigger.definition as Record<string, SchemaValue>;
  const enabled = enabledOf[mode];
  return {
    ...trigger,
    definition: enabled === undefined ? rest : { ...rest, enabled },
  };
};

/** The definition of `trigger` owned by `role`; the words that denote the running role clear it. */
export const withEventTriggerOwner = (
  trigger: DatabaseEventTrigger,
  role: string | undefined,
): DatabaseEventTrigger => {
  const { [ownerOption]: _owner, ...rest } = trigger.definition as Record<string, SchemaValue>;
  return { ...trigger, definition: role === undefined ? rest : { ...rest, [ownerOption]: role } };
};

/**
 * The model of `CREATE EVENT TRIGGER`, or the first refusal, in the order of PostgreSQL's
 * `CreateEventTrigger`: the event, the filters, the tags, then the function (checked natively).
 */
export const eventTriggerModel = (
  statement: CreateEventTrigger,
  scope: CallScope,
  exists: boolean,
): { readonly refusal: EventTriggerRefusal } | { readonly trigger: DatabaseEventTrigger } => {
  const verb = `CREATE EVENT TRIGGER ${statement.name}`;
  const refuse = (message: string) => ({
    refusal: { code: "IncompatibleChange", message: `${verb}: ${message}` },
  });
  if (!events.has(statement.event)) {
    return refuse(`unrecognized event name ${JSON.stringify(statement.event)}`);
  }
  let tags: readonly string[] | undefined;
  for (const filter of statement.filters ?? []) {
    if (filter.variable !== "tag") {
      return refuse(`unrecognized filter variable ${JSON.stringify(filter.variable)}`);
    }
    if (tags !== undefined) {
      return refuse(`filter variable "tag" specified more than once`);
    }
    tags = filter.values;
  }
  if (tags !== undefined) {
    if (statement.event === "login") {
      return refuse("tag filtering is not supported for login event triggers");
    }
    for (const written of tags) {
      const tag = upperAscii(written);
      if (statement.event === "table_rewrite") {
        if (!tableRewriteTags.has(tag)) {
          return refuse(`event triggers are not supported for ${written}`);
        }
      } else if (unsupportedEventTriggerTags.has(tag)) {
        return refuse(`event triggers are not supported for ${written}`);
      } else if (!eventTriggerTags.has(tag)) {
        return refuse(
          `filter value ${JSON.stringify(written)} not recognized for filter variable "tag"`,
        );
      }
    }
  }
  if (exists) {
    return {
      refusal: {
        code: "DuplicateEventTrigger",
        message: `${verb}: event trigger ${JSON.stringify(statement.name)} already exists`,
      },
    };
  }
  const called = resolveTriggerFunction(
    statement.function,
    `event trigger ${statement.name}`,
    scope,
    "event_trigger",
  );
  const [problem] = called.problems;
  if (problem !== undefined) {
    return { refusal: problem };
  }
  return {
    trigger: {
      definition: {
        event: statement.event,
        function: called.function,
        ...(tags === undefined ? {} : { tags: tags.map(upperAscii) }),
      },
      name: statement.name,
    },
  };
};

const modeOf: Readonly<Record<string, AlterEventTriggerState["mode"]>> = {
  always: "ALWAYS",
  disabled: "DISABLE",
  replica: "REPLICA",
};

/**
 * The statements that write `items` (ADR 0061 Decision 10.3), by name: `CREATE EVENT TRIGGER`,
 * then its state and its owner when they are not the defaults. A definition that is not the
 * model of this dialect is `{ error }`.
 */
export const eventTriggerStatements = (
  items: readonly DatabaseEventTrigger[],
): { readonly error: string } | { readonly statements: readonly Statement[] } => {
  const statements: Statement[] = [];
  const sorted = items.toSorted((left, right) => compareCodePoints(left.name, right.name));
  for (const item of sorted) {
    const definition = item.definition;
    const executed = isRecord(definition) ? definition["function"] : undefined;
    const tags = isRecord(definition) ? definition["tags"] : undefined;
    const enabled = isRecord(definition) ? definition["enabled"] : undefined;
    const owner = isRecord(definition) ? definition[ownerOption] : undefined;
    if (
      !isRecord(definition) ||
      typeof definition["event"] !== "string" ||
      !isRecord(executed) ||
      typeof executed["name"] !== "string" ||
      typeof executed["schema"] !== "string" ||
      (tags !== undefined &&
        !(
          Array.isArray(tags) &&
          tags.length > 0 &&
          tags.every((tag) => typeof tag === "string")
        )) ||
      (enabled !== undefined && (typeof enabled !== "string" || modeOf[enabled] === undefined)) ||
      (owner !== undefined && typeof owner !== "string")
    ) {
      return { error: `Event trigger ${item.name} has a definition PostgreSQL does not represent` };
    }
    statements.push({
      _tag: "CreateEventTrigger",
      event: definition["event"],
      execute: "FUNCTION",
      ...(tags === undefined
        ? {}
        : { filters: [{ values: tags as readonly string[], variable: "tag" }] }),
      function: { name: executed["name"], schema: executed["schema"] },
      name: item.name,
    });
    if (typeof enabled === "string") {
      statements.push({ _tag: "AlterEventTriggerState", mode: modeOf[enabled]!, name: item.name });
    }
    if (typeof owner === "string") {
      statements.push({ _tag: "AlterEventTriggerOwner", name: item.name, role: owner });
    }
  }
  return { statements };
};
