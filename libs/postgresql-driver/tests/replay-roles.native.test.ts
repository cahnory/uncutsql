// Cluster objects in replay databases and compaction (ADR 0074 Decisions 3.1, 11.4 and 11.5). The
// environment variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases } from "@uncutsql/core";
import type { DatabaseExternals, DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { executor } from "../src/index.ts";
import { replay, withReplayDatabase } from "../src/replay.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

/** Roles belong to the cluster, so each test process names its own. */
const named = (name: string) => `uncutsql_replay_roles_${name}_${process.pid}`;

const script = (id: number, ...statements: readonly string[]): MigrationSource =>
  migrationSource({
    down: { reason: "Fixture has no rollback SQL." },
    id,
    up: ["BEGIN", ...statements, "COMMIT"].map((statement) => `${statement};\n`).join(""),
  });

const owned = (role: string) => [
  "CREATE SCHEMA app",
  "CREATE TABLE app.granted (id integer)",
  "CREATE TABLE app.owned (id integer)",
  `GRANT USAGE, CREATE ON SCHEMA app TO ${role}`,
  `GRANT SELECT ON app.granted TO ${role}`,
  `ALTER TABLE app.owned OWNER TO ${role}`,
  `ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO ${role}`,
];

const roles = (...names: readonly string[]): DatabaseExternals => ({
  roles: names.map((name) => ({ name })),
});

const messageOf = async <A>(effect: Effect.Effect<A, Error>) =>
  (await Effect.runPromise(Effect.flip(effect))).message;

const roleExists = async (client: pg.Client, role: string) =>
  (await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rows.length > 0;

const verify = (actual: DatabaseSchema, expected: DatabaseSchema) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(new Error(`Database schema differs: ${JSON.stringify(diff.changes)}`))
      : Effect.void,
  );

const withDatabase = (body: (client: pg.Client, url: string) => Promise<void>) =>
  server.withDatabase(async (client) =>
    body(client, (await server.cluster()).url(client.database!)),
  );

const replayOn = (url: string, externals: DatabaseExternals, ...statements: readonly string[]) =>
  withReplayDatabase(undefined, { replayDatabase: url }, (session) =>
    replay(session, [script(1, ...statements)], externals),
  );

/** Runs `body` with `url` logged in as a new role with `attributes`, which owns the database. */
const asRole = async (
  client: pg.Client,
  url: string,
  attributes: string,
  body: (url: string) => Promise<void>,
) => {
  const role = named("session");
  await client.query(`CREATE ROLE ${role} LOGIN ${attributes}`);
  try {
    await client.query(`ALTER DATABASE "${client.database!}" OWNER TO ${role}`);
    const login = new URL(url);
    if (login.searchParams.has("user")) {
      login.searchParams.set("user", role);
    } else {
      login.username = role;
    }
    await body(login.href);
  } finally {
    await client.query(`ALTER DATABASE "${client.database!}" OWNER TO CURRENT_USER`);
    await client.query(`DROP ROLE ${role}`);
  }
};

for (const attributes of ["SUPERUSER", "CREATEROLE"]) {
  native(`replay creates a missing external role and leaves none, as ${attributes}`, () =>
    withDatabase((client, url) =>
      asRole(client, url, attributes, async (login) => {
        const role = named("missing");
        const [snapshot] = await Effect.runPromise(replayOn(login, roles(role), ...owned(role)));
        const table = snapshot!.model.tables.find(({ name }) => name === "owned");
        assert.equal(table!.options["postgresql:owner"], role);
        assert.equal(await roleExists(client, role), false);
      }),
    ),
  );
}

native("a role that cannot be created is refused by name", () =>
  withDatabase((client, url) =>
    asRole(client, url, "NOCREATEROLE", async (login) => {
      const role = named("refused");
      assert.match(
        await messageOf(replayOn(login, roles(role), "CREATE SCHEMA app")),
        new RegExp(
          `^Replay cannot create the stand-in for external role ${role}: permission denied to create role.*Nothing was written to the target database\\.$`,
        ),
      );
    }),
  ),
);

native("an external role the server has is used as it is", () =>
  withDatabase(async (client, url) => {
    const role = named("existing");
    await client.query(`CREATE ROLE ${role}`);
    try {
      await Effect.runPromise(replayOn(url, roles(role), ...owned(role)));
      assert.equal(await roleExists(client, role), true);
    } finally {
      await client.query(`DROP ROLE ${role}`);
    }
  }),
);

native("missing external tablespaces and databases are refused by name", () =>
  withDatabase(async (_, url) => {
    assert.equal(
      await messageOf(
        replayOn(
          url,
          {
            databases: [{ name: "absent_db" }],
            tablespaces: [{ name: "pg_default" }, { name: "absent_space" }],
          },
          "CREATE SCHEMA app",
        ),
      ),
      "The replay server lacks external tablespace absent_space, external database absent_db: a tablespace or database cannot be created in a transaction block, so create it on that server or pass --replay-database on a server that has it. Nothing was written to the target database.",
    );
  }),
);

native("a supplied database with privileges of its own is not empty", () =>
  withDatabase(async (client, url) => {
    await client.query("ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO PUBLIC");
    await client.query("GRANT CREATE ON SCHEMA public TO PUBLIC");
    await client.query("ALTER SCHEMA public OWNER TO pg_monitor");
    const message = await messageOf(replayOn(url, {}, "CREATE SCHEMA app"));
    assert.match(message, /^The replay database must be empty: it holds /);
    assert.match(message, /owner pg_monitor of schema public/);
    assert.match(message, /privileges on schema public/);
    assert.match(message, /default privileges of role CURRENT_USER on tables/);
  }),
);

const adoption = (url: string, migrations: readonly MigrationSource[], externals = {}) =>
  executor.adopt!(url, migrations, verify, undefined, { externals });

native("adopt compares owners and privileges of an external role", () =>
  withDatabase(async (client, url) => {
    const role = named("adopted");
    await client.query(`CREATE ROLE ${role}`);
    try {
      for (const statement of owned(role)) {
        await client.query(statement);
      }
      await client.query(`GRANT INSERT ON app.granted TO ${role}`);
      const migrations = [script(1, ...owned(role))];
      assert.match(
        await messageOf(adoption(url, migrations, roles(role))),
        /^Database differs from migration 1:\n[\s\S]*table app\.granted/,
      );
      await client.query(`REVOKE INSERT ON app.granted FROM ${role}`);
      await Effect.runPromise(adoption(url, migrations, roles(role)));
    } finally {
      await client.query(`DROP OWNED BY ${role}`);
      await client.query(`DROP ROLE ${role}`);
    }
  }),
);

native("adopting a CREATE ROLE that the server already ran gives the remedy", () =>
  withDatabase(async (client, url) => {
    const role = named("created");
    await client.query(`CREATE ROLE ${role}`);
    try {
      assert.match(
        await messageOf(adoption(url, [script(1, `CREATE ROLE ${role}`)])),
        new RegExp(
          `role "${role}" already exists\\. Roles belong to the server: pass --replay-database with a database on another server to replay the statement\\.`,
        ),
      );
    } finally {
      await client.query(`DROP ROLE ${role}`);
    }
  }),
);

native("compact restores owners, grants and default privileges of an external role", () =>
  withDatabase(async (client, url) => {
    const role = named("compacted");
    const sql = await Effect.runPromise(
      executor.compact!([script(1, ...owned(role))], {
        externals: roles(role),
        replayDatabase: url,
      }),
    );
    assert.match(sql, new RegExp(`OWNER TO "?${role}`));
    assert.match(sql, /GRANT SELECT ON /);
    assert.match(sql, /ALTER DEFAULT PRIVILEGES /);
    assert.equal(await roleExists(client, role), false);
  }),
);

test("compact refuses cluster statements before connecting, naming each migration", async () => {
  const externals: DatabaseExternals = {
    databases: [{ name: "appdb" }],
    roles: [{ name: "member" }, { name: "team" }],
  };
  const migrations = [
    script(1, "CREATE SCHEMA app", "CREATE TABLE app.t (id integer)"),
    script(2, "CREATE ROLE app", "GRANT team TO member"),
    script(3, "ALTER DATABASE appdb CONNECTION LIMIT 3", "GRANT team TO member"),
    script(4, "COMMENT ON ROLE member IS 'A member'"),
  ];
  // Nothing listens there: a connection would fail with another message.
  const options = { externals, replayDatabase: "postgresql://nobody@127.0.0.1:1/none" };
  assert.equal(
    await messageOf(executor.compact!(migrations, options)),
    [
      "Cannot compact migrations 1 to 4: they change roles, databases, tablespaces or server settings, and a baseline holds the schema only:",
      "  migration 2 creates role app",
      "  migration 2 alters role team",
      "  migration 3 alters database appdb",
      "  migration 4 alters role member",
    ].join("\n"),
  );
  assert.match(
    await messageOf(executor.compact!([script(1, "DROP TABLE absent")], options)),
    /^Cannot compact migrations 1 to 1:\n {2}migration 1: statement 2: /,
  );
});
