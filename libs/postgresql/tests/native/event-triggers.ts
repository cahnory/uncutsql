// ADR 0061 Decisions 10.3 and 10.4 against PostgreSQL 18.7: CREATE, ALTER and DROP EVENT TRIGGER.
// The replay of each script, written back as SQL, gives the `pg_event_trigger` rows the engine gives
// the script itself; each refusal carries PostgreSQL's SQLSTATE and message; the command tags the
// model checks are the engine's. Run as the native test superuser (event triggers need one).
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";
import pg from "pg";

import {
  eventTriggerTags,
  tableRewriteTags,
  unsupportedEventTriggerTags,
} from "../../src/model/event-trigger-tags.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const base = `CREATE FUNCTION f() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$;
CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
`;

/** A superuser the owner changes name: `ALTER EVENT TRIGGER … OWNER TO` needs one. */
const role = `DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'cov_evt_owner') THEN
    CREATE ROLE cov_evt_owner SUPERUSER;
  END IF;
END $$;
`;

const trigger = (name: string, rest = "ddl_command_end") =>
  `CREATE EVENT TRIGGER ${name} ON ${rest} EXECUTE FUNCTION f();`;

/** Scripts whose `pg_event_trigger` rows the written-back replay must reproduce. */
const scripts: readonly (readonly [name: string, sql: string])[] = [
  [
    "every event",
    ["ddl_command_start", "ddl_command_end", "sql_drop", "table_rewrite", "login"]
      .map((event) => trigger(`on_${event}`, event))
      .join("\n"),
  ],
  [
    "EXECUTE PROCEDURE and a qualified function",
    `CREATE SCHEMA s; CREATE FUNCTION s.h() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$;
     CREATE EVENT TRIGGER a ON sql_drop EXECUTE PROCEDURE s.h();`,
  ],
  [
    "tags: case, order and repeats",
    `CREATE EVENT TRIGGER a ON ddl_command_end WHEN TAG IN ('drop table', 'CREATE TABLE', 'create table', 'ALTER TABLE') EXECUTE FUNCTION f();
     CREATE EVENT TRIGGER b ON table_rewrite WHEN TAG IN ('ALTER TABLE', 'ALTER TYPE') EXECUTE FUNCTION f();
     CREATE EVENT TRIGGER c ON sql_drop WHEN TAG IN ('DROP TABLE') EXECUTE FUNCTION f();`,
  ],
  [
    "every state",
    `${trigger("origin")} ${trigger("off")} ${trigger("rep")} ${trigger("alw")} ${trigger("again")}
     ALTER EVENT TRIGGER off DISABLE; ALTER EVENT TRIGGER rep ENABLE REPLICA;
     ALTER EVENT TRIGGER alw ENABLE ALWAYS; ALTER EVENT TRIGGER again DISABLE;
     ALTER EVENT TRIGGER again ENABLE; ALTER EVENT TRIGGER origin ENABLE;`,
  ],
  [
    "owner",
    `${trigger("a")} ${trigger("b")} ${trigger("c")}
     ALTER EVENT TRIGGER a OWNER TO cov_evt_owner; ALTER EVENT TRIGGER b OWNER TO cov_evt_owner;
     ALTER EVENT TRIGGER b OWNER TO CURRENT_USER;`,
  ],
  [
    "rename and drop",
    `${trigger("a")} ${trigger("b")} ${trigger("c")} ALTER EVENT TRIGGER a DISABLE;
     ALTER EVENT TRIGGER a RENAME TO d; DROP EVENT TRIGGER b; DROP EVENT TRIGGER IF EXISTS b;
     DROP EVENT TRIGGER IF EXISTS c CASCADE; ${trigger("c", "login")} DROP EVENT TRIGGER c RESTRICT;`,
  ],
  [
    "DROP FUNCTION … CASCADE drops the event trigger",
    `${trigger("a")} ${trigger("b", "login")} DROP FUNCTION f() CASCADE;`,
  ],
  [
    "a rename and a move of the function follow",
    `${trigger("a")} CREATE SCHEMA s; ALTER FUNCTION f() RENAME TO f2; ALTER FUNCTION f2() SET SCHEMA s;`,
  ],
  [
    "DROP SCHEMA … CASCADE of the function's schema drops the event trigger",
    `CREATE SCHEMA s; CREATE FUNCTION s.h() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$;
     CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION s.h(); ${trigger("b")} DROP SCHEMA s CASCADE;`,
  ],
];

const rows = `SELECT evtname, evtevent, evtowner::regrole::text AS owner, evtenabled, evttags,
  evtfoid::regprocedure::text AS function FROM pg_event_trigger ORDER BY evtname`;

/** Scripts the engine refuses at their last statement, with the code and message of the refusal. */
const refusals: readonly (readonly [
  name: string,
  sql: string,
  code: string,
  sqlstate: string,
  message: string,
  /** What the diagnostic says when it words the refusal otherwise. */
  ours?: string,
])[] = [
  [
    "an unknown tag",
    "CREATE EVENT TRIGGER a ON ddl_command_end WHEN tag IN ('CREATE TABLE', 'bogus') EXECUTE FUNCTION f();",
    "IncompatibleChange",
    "42601",
    'filter value "bogus" not recognized for filter variable "tag"',
  ],
  [
    "a tag that event triggers do not support",
    "CREATE EVENT TRIGGER a ON sql_drop WHEN tag IN ('select') EXECUTE FUNCTION f();",
    "IncompatibleChange",
    "0A000",
    "event triggers are not supported for select",
  ],
  [
    "a tag for table_rewrite",
    "CREATE EVENT TRIGGER a ON table_rewrite WHEN tag IN ('CREATE TABLE') EXECUTE FUNCTION f();",
    "IncompatibleChange",
    "0A000",
    "event triggers are not supported for CREATE TABLE",
  ],
  [
    "a tag filter on login",
    "CREATE EVENT TRIGGER a ON login WHEN tag IN ('CREATE TABLE') EXECUTE FUNCTION f();",
    "IncompatibleChange",
    "0A000",
    "tag filtering is not supported for login event triggers",
  ],
  [
    "a missing function",
    "CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION nope();",
    "UndeclaredFunction",
    "42883",
    "function nope() does not exist",
    "no earlier CREATE FUNCTION declares public.nope without arguments",
  ],
  [
    "a function that returns trigger",
    "CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION g();",
    "IncompatibleChange",
    "42P17",
    "function g must return type event_trigger",
  ],
  [
    "a function of another result",
    `CREATE FUNCTION v() RETURNS void LANGUAGE sql AS 'SELECT 1'; CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION v();`,
    "IncompatibleChange",
    "42P17",
    "function v must return type event_trigger",
  ],
  [
    "a duplicate",
    `${trigger("a")} ${trigger("a", "login")}`,
    "DuplicateEventTrigger",
    "42710",
    'event trigger "a" already exists',
  ],
  [
    "a duplicate before a missing function",
    `${trigger("a")} CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION nope();`,
    "DuplicateEventTrigger",
    "42710",
    'event trigger "a" already exists',
  ],
  [
    "a rename to an existing name",
    `${trigger("a")} ${trigger("b")} ALTER EVENT TRIGGER a RENAME TO b;`,
    "DuplicateEventTrigger",
    "42710",
    'event trigger "b" already exists',
  ],
  [
    "a rename to its own name",
    `${trigger("a")} ALTER EVENT TRIGGER a RENAME TO a;`,
    "DuplicateEventTrigger",
    "42710",
    'event trigger "a" already exists',
  ],
  [
    "a state of a missing event trigger",
    "ALTER EVENT TRIGGER a DISABLE;",
    "UndeclaredEventTrigger",
    "42704",
    'event trigger "a" does not exist',
  ],
  [
    "a rename of a missing event trigger",
    "ALTER EVENT TRIGGER a RENAME TO b;",
    "UndeclaredEventTrigger",
    "42704",
    'event trigger "a" does not exist',
  ],
  [
    "a drop of a missing event trigger",
    "DROP EVENT TRIGGER a;",
    "UndeclaredEventTrigger",
    "42704",
    'event trigger "a" does not exist',
  ],
  [
    "a drop of the function without CASCADE",
    `${trigger("a")} DROP FUNCTION f();`,
    "DependentObject",
    "2BP01",
    "cannot drop function f() because other objects depend on it",
    "event trigger a depends on function public.f()",
  ],
  [
    "a drop of the function after its schema is renamed",
    `CREATE SCHEMA s; CREATE FUNCTION s.f() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END $$;
     CREATE EVENT TRIGGER a ON login EXECUTE FUNCTION s.f(); ALTER SCHEMA s RENAME TO t; DROP FUNCTION t.f();`,
    "DependentObject",
    "2BP01",
    "because other objects depend on it",
    "event trigger a depends on function t.f()",
  ],
];

/** Statements that fail to parse as PostgreSQL refuses them (SQLSTATE 42601), with its message. */
const parseRefusals: readonly (readonly [name: string, sql: string, message: string])[] = [
  [
    "an unknown event",
    "CREATE EVENT TRIGGER a ON nope EXECUTE FUNCTION f();",
    'unrecognized event name "nope"',
  ],
  [
    "an unknown filter variable",
    "CREATE EVENT TRIGGER a ON ddl_command_end WHEN foo IN ('x') EXECUTE FUNCTION f();",
    'unrecognized filter variable "foo"',
  ],
  [
    "a repeated filter variable",
    "CREATE EVENT TRIGGER a ON ddl_command_end WHEN tag IN ('CREATE TABLE') AND tag IN ('DROP TABLE') EXECUTE FUNCTION f();",
    'filter variable "tag" specified more than once',
  ],
];

export const eventTriggerTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql] of scripts) {
    native(`event triggers: ${name}, replayed and written back, match the catalog`, () =>
      server.withDatabase(async (client) => {
        await client.query(role);
        await client.query(`${base}${sql}`);
        await Effect.runPromise(replay(`${base}${sql}`));
        const written = await throughModel(`${base}${sql}`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(
            (await other.query(rows)).rows,
            (await client.query(rows)).rows,
            written,
          );
        });
      }),
    );
  }

  for (const [name, sql, code, sqlstate, message, ours = message] of refusals) {
    native(`event triggers: ${name} is refused as PostgreSQL refuses it`, () =>
      server.withDatabase(async (client) => {
        const error = await client.query(`${base}${sql}`).then(
          () => undefined,
          (failure: unknown) => failure,
        );
        assert.ok(error instanceof pg.DatabaseError, sql);
        assert.equal(error.code, sqlstate);
        assert.ok(error.message.includes(message), error.message);
        const diagnostics = (
          (await Effect.runPromise(Effect.flip(replay(`${base}${sql}`)))) as unknown as {
            diagnostics: readonly { code: string; message: string }[];
          }
        ).diagnostics;
        assert.ok(
          diagnostics.some((item) => item.code === code && item.message.includes(ours)),
          JSON.stringify(diagnostics),
        );
      }),
    );
  }

  for (const [name, sql, message] of parseRefusals) {
    native(`event triggers: ${name} fails to parse as in PostgreSQL`, () =>
      server.withDatabase(async (client) => {
        const error = await client.query(`${base}${sql}`).then(
          () => undefined,
          (failure: unknown) => failure,
        );
        assert.ok(error instanceof pg.DatabaseError, sql);
        assert.equal(error.code, "42601");
        assert.ok(error.message.includes(message), error.message);
        const ours = await Effect.runPromise(Effect.flip(replay(`${base}${sql}`)));
        const written = (ours as { message?: string }).message ?? JSON.stringify(ours);
        assert.ok(written.includes(message), written);
      }),
    );
  }

  native("event triggers: the command tags are the engine's", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      const outcome = async (tag: string, event = "ddl_command_end") => {
        const quoted = `'${tag.replaceAll("'", "''")}'`;
        try {
          await client.query(
            `CREATE EVENT TRIGGER probe ON ${event} WHEN TAG IN (${quoted}) EXECUTE FUNCTION f()`,
          );
          await client.query("DROP EVENT TRIGGER probe");
          return "ok";
        } catch (error) {
          return error instanceof pg.DatabaseError ? error.code : "failed";
        }
      };
      for (const tag of eventTriggerTags) {
        assert.equal(await outcome(tag), "ok", tag);
      }
      for (const tag of unsupportedEventTriggerTags) {
        assert.equal(await outcome(tag), "0A000", tag);
      }
      // A tag that is in neither list is unknown.
      for (const tag of ["bogus", "", "CREATE EVENT", "create table "]) {
        assert.equal(await outcome(tag), "42601", JSON.stringify(tag));
      }
      // Of the tags, table_rewrite takes the ones that rewrite a table.
      for (const tag of eventTriggerTags) {
        assert.equal(
          await outcome(tag, "table_rewrite"),
          tableRewriteTags.has(tag) ? "ok" : "0A000",
          tag,
        );
      }
    }),
  );
};
