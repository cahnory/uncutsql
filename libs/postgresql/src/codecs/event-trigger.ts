// `CREATE EVENT TRIGGER`, `ALTER EVENT TRIGGER` and `DROP EVENT TRIGGER` (ADR 0061 Decision 10.3).
// The event, the filter variables and the tags are read as written, folded as PostgreSQL folds
// identifiers; the parser checks the event and the filter variables against the engine's lists, replay the tags.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  phrase,
  reader,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { QualifiedName } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** One `variable IN ('value', …)` of the `WHEN` clause. */
export interface EventTriggerFilter {
  /** At least one value, as written. */
  readonly values: readonly string[];
  /** The filter variable, folded. */
  readonly variable: string;
}

/**
 * `CREATE EVENT TRIGGER name ON event [WHEN variable IN (…) [AND …]] EXECUTE { FUNCTION |
 * PROCEDURE } function()`: the function takes no argument.
 */
export interface CreateEventTrigger {
  readonly _tag: "CreateEventTrigger";
  /** The event name, folded. */
  readonly event: string;
  readonly execute: "FUNCTION" | "PROCEDURE";
  /** The `WHEN` filters in written order; absent without `WHEN`. */
  readonly filters?: readonly EventTriggerFilter[];
  readonly function: QualifiedName;
  readonly name: string;
}

/** `ALTER EVENT TRIGGER name DISABLE | ENABLE [REPLICA | ALWAYS]`. */
export interface AlterEventTriggerState {
  readonly _tag: "AlterEventTriggerState";
  /** `ENABLE` alone is the default, `origin`. */
  readonly mode: "ALWAYS" | "DISABLE" | "ENABLE" | "REPLICA";
  readonly name: string;
}

/** `ALTER EVENT TRIGGER name OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterEventTriggerOwner {
  readonly _tag: "AlterEventTriggerOwner";
  readonly name: string;
  readonly role: string;
}

/** `ALTER EVENT TRIGGER name RENAME TO new`. */
export interface AlterEventTriggerRename {
  readonly _tag: "AlterEventTriggerRename";
  readonly name: string;
  readonly to: string;
}

export type AlterEventTrigger =
  | AlterEventTriggerOwner
  | AlterEventTriggerRename
  | AlterEventTriggerState;

/** `DROP EVENT TRIGGER [IF EXISTS] name [CASCADE | RESTRICT]`; `RESTRICT` is read and not kept. */
export interface DropEventTrigger {
  readonly _tag: "DropEventTrigger";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly name: string;
}

/** The events PostgreSQL 18 knows (`CreateEventTrigger`, event_trigger.c). */
const events: ReadonlySet<string> = new Set([
  "ddl_command_end",
  "ddl_command_start",
  "login",
  "sql_drop",
  "table_rewrite",
]);

/** PostgreSQL's messages (`CreateEventTrigger`, event_trigger.c), SQLSTATE 42601. */
const eventTriggerMessages = {
  event: (event: string) => `unrecognized event name ${JSON.stringify(event)}`,
  repeated: `filter variable "tag" specified more than once`,
  variable: (variable: string) => `unrecognized filter variable ${JSON.stringify(variable)}`,
};

const words = {
  alter: keyword("ALTER"),
  always: keyword("ALWAYS"),
  and: keyword("AND"),
  create: keyword("CREATE"),
  disable: keyword("DISABLE"),
  drop: keyword("DROP"),
  enable: keyword("ENABLE"),
  eventTrigger: phrase("EVENT TRIGGER"),
  execute: keyword("EXECUTE"),
  function: keyword("FUNCTION"),
  ifExists: phrase("IF EXISTS"),
  in: keyword("IN"),
  on: keyword("ON"),
  ownerTo: phrase("OWNER TO"),
  procedure: keyword("PROCEDURE"),
  renameTo: phrase("RENAME TO"),
  replica: keyword("REPLICA"),
  when: keyword("WHEN"),
};

const modes: Readonly<Record<AlterEventTriggerState["mode"], string>> = {
  ALWAYS: "ENABLE ALWAYS",
  DISABLE: "DISABLE",
  ENABLE: "ENABLE",
  REPLICA: "ENABLE REPLICA",
};

/** Builds `CREATE EVENT TRIGGER`. */
export const createEventTriggerRule = (names: PostgresNames): Codec<CreateEventTrigger> =>
  located(
    "CreateEventTrigger",
    make<CreateEventTrigger>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.eventTrigger)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE EVENT TRIGGER"));
          }
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          const eventAt = state.cursor;
          const event = yield* need(state, names.columnLabel);
          const filters: EventTriggerFilter[] = [];
          const variableAts: Cursor[] = [];
          if ((yield* take(state, words.when)) !== undefined) {
            do {
              variableAts.push(state.cursor);
              const variable = yield* need(state, names.columnId);
              yield* need(state, words.in);
              yield* need(state, openParen);
              const values: string[] = [];
              do {
                values.push(yield* need(state, stringValue));
              } while ((yield* take(state, comma)) !== undefined);
              yield* need(state, closeParen);
              filters.push({ values, variable });
            } while ((yield* take(state, words.and)) !== undefined);
          }
          yield* need(state, words.execute);
          const procedure = (yield* take(state, words.procedure)) !== undefined;
          if (!procedure) {
            yield* need(state, words.function);
          }
          const target = yield* decodeQualifiedName(names, state);
          yield* need(state, openParen);
          yield* need(state, closeParen);
          if (!events.has(event)) {
            return yield* rejectAt(eventAt, eventTriggerMessages.event(event));
          }
          for (const [index, filter] of filters.entries()) {
            if (filter.variable !== "tag") {
              return yield* rejectAt(
                variableAts[index]!,
                eventTriggerMessages.variable(filter.variable),
              );
            }
            if (index > 0) {
              return yield* rejectAt(variableAts[index]!, eventTriggerMessages.repeated);
            }
          }
          return finish(state, {
            _tag: "CreateEventTrigger" as const,
            event,
            execute: procedure ? ("PROCEDURE" as const) : ("FUNCTION" as const),
            ...(filters.length === 0 ? {} : { filters }),
            function: target,
            name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const parts = [
            `CREATE EVENT TRIGGER ${yield* names.columnId.encode(value.name)} ON ${yield* names.columnLabel.encode(value.event)}`,
          ];
          if (value.filters !== undefined) {
            if (value.filters.length === 0) {
              return yield* encodeError("An event trigger's filters are omitted when empty");
            }
            const written: string[] = [];
            for (const filter of value.filters) {
              if (filter.values.length === 0) {
                return yield* encodeError("An event trigger filter names at least one value");
              }
              const items: string[] = [];
              for (const item of filter.values) {
                items.push(yield* stringValue.encode(item));
              }
              written.push(
                `${yield* names.columnId.encode(filter.variable)} IN (${items.join(", ")})`,
              );
            }
            parts.push(`WHEN ${written.join(" AND ")}`);
          }
          parts.push(
            `EXECUTE ${value.execute} ${yield* encodeQualifiedName(names, value.function)}()`,
          );
          return parts.join(" ");
        }),
    }),
  );

/** Builds `ALTER EVENT TRIGGER`. */
export const alterEventTriggerRule = (names: PostgresNames): Codec<AlterEventTrigger> =>
  located(
    "AlterEventTrigger",
    make<AlterEventTrigger>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.eventTrigger)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER EVENT TRIGGER"));
          }
          const name = yield* need(state, names.columnId);
          if ((yield* take(state, words.disable)) !== undefined) {
            return finish(state, {
              _tag: "AlterEventTriggerState" as const,
              mode: "DISABLE" as const,
              name,
            });
          }
          if ((yield* take(state, words.enable)) !== undefined) {
            const mode =
              (yield* take(state, words.replica)) !== undefined
                ? ("REPLICA" as const)
                : (yield* take(state, words.always)) !== undefined
                  ? ("ALWAYS" as const)
                  : ("ENABLE" as const);
            return finish(state, { _tag: "AlterEventTriggerState" as const, mode, name });
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterEventTriggerOwner" as const, name, role });
          }
          if ((yield* take(state, words.renameTo)) !== undefined) {
            return finish(state, {
              _tag: "AlterEventTriggerRename" as const,
              name,
              to: yield* need(state, names.columnId),
            });
          }
          return yield* rejectAt(state.cursor, "DISABLE, ENABLE, OWNER TO or RENAME TO");
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER EVENT TRIGGER ${yield* names.columnId.encode(value.name)}`;
          switch (value._tag) {
            case "AlterEventTriggerState":
              return Object.hasOwn(modes, value.mode)
                ? `${head} ${modes[value.mode]}`
                : yield* encodeError(
                    "An event trigger state is DISABLE, ENABLE, REPLICA or ALWAYS",
                  );
            case "AlterEventTriggerOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
            case "AlterEventTriggerRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.to)}`;
          }
        }),
    }),
  );

/** Builds `DROP EVENT TRIGGER`. */
export const dropEventTriggerRule = (names: PostgresNames): Codec<DropEventTrigger> =>
  located(
    "DropEventTrigger",
    make<DropEventTrigger>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.eventTrigger)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP EVENT TRIGGER"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const name = yield* need(state, names.columnId);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropEventTrigger" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("An event trigger drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("An event trigger drop's cascade flag is true when present");
          }
          return `DROP EVENT TRIGGER ${value.ifExists === true ? "IF EXISTS " : ""}${yield* names.columnId.encode(value.name)}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
