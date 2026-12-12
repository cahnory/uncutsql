// ENABLE and DISABLE TRIGGER (ADR 0056 Decision 8.4, PGT-04): the replay gives the `tgenabled` of
// every user trigger, foreign-key side and recheck trigger that PostgreSQL's catalog shows after
// each form, the written-back model gives the same catalog, the refusals carry PostgreSQL's
// messages, and the lock matches `pg_locks`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { namedConstraints } from "../../src/migration/names.ts";
import { hasRecheckTrigger, isInternalTriggerName } from "../../src/model/trigger-states.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

const base = `CREATE TABLE p (id integer PRIMARY KEY, u integer UNIQUE DEFERRABLE);
CREATE TABLE c (id integer PRIMARY KEY, p integer REFERENCES p (id), d integer, UNIQUE (d) DEFERRABLE);
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER a BEFORE INSERT ON c FOR EACH ROW EXECUTE FUNCTION f();
CREATE TRIGGER b BEFORE INSERT ON p FOR EACH ROW EXECUTE FUNCTION f();
`;

const both = "ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE p DISABLE TRIGGER ALL;";

/** Each form: the statements after `base`, and whether the model writes back (a mix does not). */
const forms: readonly (readonly [name: string, sql: string, writable?: false])[] = [
  ["DISABLE TRIGGER name", "ALTER TABLE c DISABLE TRIGGER a"],
  ["ENABLE REPLICA TRIGGER name", "ALTER TABLE p ENABLE REPLICA TRIGGER b"],
  ["ENABLE ALWAYS TRIGGER name", "ALTER TABLE p ENABLE ALWAYS TRIGGER b"],
  [
    "DISABLE then ENABLE TRIGGER name",
    "ALTER TABLE c DISABLE TRIGGER a; ALTER TABLE c ENABLE TRIGGER a",
  ],
  ["DISABLE TRIGGER ALL on the referencing table", "ALTER TABLE c DISABLE TRIGGER ALL"],
  ["DISABLE TRIGGER ALL on the referenced table", "ALTER TABLE p DISABLE TRIGGER ALL"],
  ["DISABLE TRIGGER ALL on both", both],
  ["DISABLE TRIGGER USER", "ALTER TABLE c DISABLE TRIGGER USER"],
  ["ENABLE TRIGGER USER after ALL", `${both} ALTER TABLE c ENABLE TRIGGER USER`],
  ["ENABLE TRIGGER ALL after ALL", `${both} ALTER TABLE c ENABLE TRIGGER ALL`],
  ["ENABLE ALWAYS TRIGGER name after ALL", `${both} ALTER TABLE c ENABLE ALWAYS TRIGGER a`],
  ["several actions of one statement", "ALTER TABLE c DISABLE TRIGGER a, ENABLE REPLICA TRIGGER a"],
  [
    "ALL and a new foreign key in one statement",
    "ALTER TABLE c DISABLE TRIGGER ALL, ADD CONSTRAINT second FOREIGN KEY (d) REFERENCES p (id)",
  ],
  [
    "a foreign key added after ALL",
    "ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE c ADD CONSTRAINT second FOREIGN KEY (d) REFERENCES p (id)",
    false,
  ],
  [
    "a foreign key dropped and added again",
    `${both} ALTER TABLE c DROP CONSTRAINT c_p_fkey; ALTER TABLE c ADD FOREIGN KEY (p) REFERENCES p (id)`,
    false,
  ],
  [
    "renames keep the states",
    `${both} ALTER TABLE c RENAME COLUMN p TO q; ALTER TABLE c RENAME CONSTRAINT c_p_fkey TO fk; ALTER TABLE p RENAME COLUMN id TO key; ALTER TABLE c RENAME TO c2`,
  ],
  [
    "CREATE OR REPLACE TRIGGER enables again",
    "ALTER TABLE c DISABLE TRIGGER a; CREATE OR REPLACE TRIGGER a BEFORE INSERT ON c FOR EACH ROW EXECUTE FUNCTION f()",
  ],
  [
    "ALTER COLUMN TYPE of a foreign key column",
    `${both} ALTER TABLE c ALTER COLUMN p TYPE bigint`,
    false,
  ],
  [
    "ALTER COLUMN TYPE of a referenced column",
    `${both} ALTER TABLE p ALTER COLUMN id TYPE bigint`,
    false,
  ],
  [
    "ALTER COLUMN TYPE of a deferrable key column",
    `${both} ALTER TABLE c ALTER COLUMN d TYPE bigint`,
    false,
  ],
  [
    "ALTER COLUMN TYPE of an unrelated column",
    `${both} ALTER TABLE p ALTER COLUMN u TYPE bigint`,
    false,
  ],
  [
    "a self-referencing foreign key and a deferrable key",
    "CREATE TABLE s (id integer PRIMARY KEY, up integer REFERENCES s (id), k integer UNIQUE DEFERRABLE INITIALLY DEFERRED); ALTER TABLE s DISABLE TRIGGER ALL",
  ],
  [
    "a user trigger and the internal ones in different modes",
    "ALTER TABLE c DISABLE TRIGGER ALL; ALTER TABLE c ENABLE REPLICA TRIGGER a",
  ],
];

const letters: Readonly<Record<string, string>> = { always: "A", disabled: "D", replica: "R" };

/** The diagnostics of a script that does not replay. */
const failures = async (sql: string) =>
  (
    (await Effect.runPromise(Effect.flip(replay(sql)))) as unknown as {
      diagnostics: readonly { code: string; message: string }[];
    }
  ).diagnostics;

const letter = (value: unknown) => letters[value as string] ?? "O";

type Row = Readonly<Record<string, unknown>>;

/** What the catalog snapshot shows of the trigger states, sorted. */
const catalogStates = async (client: Parameters<typeof catalogSnapshot>[0]) => {
  const snapshot = await catalogSnapshot(client);
  return {
    internal: (snapshot.internalTriggers as readonly Row[])
      .map(
        ({ constraint, enabled, relation, side }) => `${relation} ${constraint} ${side} ${enabled}`,
      )
      .toSorted(),
    users: (snapshot.triggers as readonly Row[])
      .map(({ enabled, name, relation }) => `${relation}.${name} ${enabled}`)
      .toSorted(),
  };
};

/** The same, read from a model. */
const modelStates = (model: DatabaseSchema) => {
  const internal: string[] = [];
  for (const table of model.tables) {
    for (const { constraint, name } of namedConstraints(table)) {
      if (constraint === undefined) {
        continue;
      }
      const { properties } = constraint;
      if (constraint.kind === "References" || constraint.kind === "ForeignKey") {
        internal.push(`${table.name} ${name} check ${letter(properties["checkTriggers"])}`);
        internal.push(
          `${properties["table"]} ${name} action ${letter(properties["actionTriggers"])}`,
        );
      } else if (hasRecheckTrigger(constraint)) {
        internal.push(`${table.name} ${name} recheck ${letter(properties["recheckTrigger"])}`);
      }
    }
  }
  return {
    internal: internal.toSorted(),
    users: (model.triggers ?? [])
      .map(
        (item) =>
          `${item.target.name}.${item.name} ${letter((item.definition as { enabled?: string }).enabled)}`,
      )
      .toSorted(),
  };
};

export const triggerStateTests = (native: Native, server: NativeServer): void => {
  for (const [name, sql, writable] of forms) {
    const script = `${sql.startsWith("CREATE TABLE s") ? "" : base}${sql}`;
    native(`trigger states: ${name}, replayed, match pg_trigger`, () =>
      server.withDatabase(async (client) => {
        await client.query(script);
        const direct = await catalogStates(client);
        const model = await Effect.runPromise(replay(script));
        assert.deepEqual(modelStates(model), direct, script);
        if (writable === false) {
          return;
        }
        const written = await throughModel(script);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogStates(other), direct, written);
          assert.deepEqual(await catalogSnapshot(other), await catalogSnapshot(client), written);
        });
      }),
    );
  }

  native("trigger states: ALL and USER reach exactly the sets of Decision 8.4", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      const initial = await catalogStates(client);
      assert.ok(initial.internal.every((row) => row.endsWith(" O")));
      await client.query("ALTER TABLE c DISABLE TRIGGER ALL");
      const states = await catalogStates(client);
      // The check side and the recheck trigger of `c`, and its user triggers; nothing of `p`.
      assert.deepEqual(
        states.internal.filter((row) => row.endsWith(" D")),
        ["c c_d_key recheck D", "c c_p_fkey check D"],
      );
      assert.deepEqual(states.users, ["c.a D", "p.b O"]);
      await client.query("ALTER TABLE c ENABLE TRIGGER USER");
      assert.deepEqual((await catalogStates(client)).users, ["c.a O", "p.b O"]);
      assert.equal(
        (await catalogStates(client)).internal.filter((row) => row.endsWith(" D")).length,
        2,
      );
      await client.query("ALTER TABLE p DISABLE TRIGGER ALL");
      assert.deepEqual(
        (await catalogStates(client)).internal.filter((row) => row.startsWith("p ")),
        ["p c_p_fkey action D", "p p_u_key recheck D"],
      );
    }),
  );

  native("trigger states: refusals carry PostgreSQL's messages", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      const refusals: readonly (readonly [sql: string, message: string])[] = [
        ["ALTER TABLE c DISABLE TRIGGER nope", 'trigger "nope" for table "c" does not exist'],
        ["ALTER TABLE p DISABLE TRIGGER system", 'trigger "system" for table "p" does not exist'],
        ['ALTER TABLE p DISABLE TRIGGER "ALL"', 'trigger "ALL" for table "p" does not exist'],
        ["ALTER TABLE p DISABLE TRIGGER a", 'trigger "a" for table "p" does not exist'],
      ];
      for (const [sql, message] of refusals) {
        await assert.rejects(client.query(sql), { message });
        const found = await failures(`${base}${sql}`);
        assert.deepEqual(
          found.map((item) => item.code),
          ["UndeclaredTrigger"],
          sql,
        );
        assert.ok(found[0]!.message.endsWith(message), found[0]!.message);
      }
      // ALL and USER follow a plain ENABLE or DISABLE only.
      for (const sql of [
        "ALTER TABLE c ENABLE REPLICA TRIGGER ALL",
        "ALTER TABLE c ENABLE ALWAYS TRIGGER USER",
      ]) {
        await assert.rejects(client.query(sql), /syntax error at or near "(ALL|USER)"/);
        assert.ok((await Effect.runPromise(Effect.result(dialect.parse(sql))))._tag === "Failure");
      }
    }),
  );

  native("trigger states: the internal trigger names follow the pattern the replay refuses", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      const names = (
        await client.query(
          "SELECT tgname FROM pg_trigger WHERE tgisinternal AND tgrelid IN ('c'::regclass, 'p'::regclass)",
        )
      ).rows.map((row: { tgname: string }) => row.tgname);
      assert.ok(names.length >= 6);
      for (const name of names) {
        assert.ok(isInternalTriggerName(name), name);
        // PostgreSQL accepts the name: the refusal is a limit of static SQL, not PostgreSQL's.
        await client
          .query(`ALTER TABLE ${name.startsWith("PK_") ? "p" : "c"} DISABLE TRIGGER "${name}"`)
          .catch(() => undefined);
        const found = await failures(`${base}ALTER TABLE c DISABLE TRIGGER "${name}"`);
        assert.deepEqual(
          found.map((item) => item.code),
          ["UnreproducibleTriggerState"],
        );
        assert.ok(found[0]!.message.includes(`"${name}"`));
      }
    }),
  );

  native("trigger states: the lock matches pg_locks and the cost", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      const actions = [
        "ALTER TABLE c DISABLE TRIGGER ALL",
        "ALTER TABLE p DISABLE TRIGGER ALL",
        "ALTER TABLE p ENABLE ALWAYS TRIGGER b",
        "ALTER TABLE c ENABLE TRIGGER USER",
      ];
      const costs = await Effect.runPromise(
        Effect.flatMap(dialect.parse(`${base}${actions.join(";\n")}`), (ast) =>
          dialect.toDataFlow!(ast),
        ),
      );
      const own = costs.slice(-actions.length);
      for (const [index, action] of actions.entries()) {
        await client.query("BEGIN");
        await client.query(action);
        const held = (
          await client.query(
            "SELECT c.relname AS relation, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relnamespace = 'public'::regnamespace AND l.pid = pg_backend_pid() AND c.relkind = 'r'",
          )
        ).rows as { mode: string; relation: string }[];
        const table = action.split(" ")[2]!;
        assert.deepEqual(held, [{ mode: "ShareRowExclusiveLock", relation: table }], action);
        assert.deepEqual(
          (own[index]!.costs ?? []).map((item) =>
            item._tag === "Lock" ? `${item.mode} ${item.table?.name}` : item._tag,
          ),
          [`SHARE ROW EXCLUSIVE ${table}`],
          action,
        );
        await client.query("ROLLBACK");
      }
    }),
  );
};
