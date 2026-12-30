// `adopt` against the pinned MySQL server (ADR 0065 Decision 12). `UNCUTSQL_MYSQL=off` skips the
// native checks with their reason.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { Effect, Fiber } from "effect";
import mysql from "mysql2/promise";
import type { Connection } from "mysql2/promise";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource, ReplayOptions } from "@uncutsql/core";
import { urlWithDatabase } from "@uncutsql/core/utils";
import { dialect, toDatabaseSchema } from "@uncutsql/mysql";
import { nativeServer } from "@uncutsql/mysql/native-testing";

import type { MysqlConnection } from "../src/connection.ts";
import { MysqlExecutionError } from "../src/error.ts";
import { createTables, lockName } from "../src/history.ts";
import { executor, mysqlExecutor, mysqlProfile } from "../src/index.ts";
import { checkPrefix, replaySupplied, withSuppliedDatabase } from "../src/replay.ts";
import { scriptProtocol } from "../src/script.ts";
import { runDatabases } from "./run-databases.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (statements) => toDatabaseSchema(statements)));

class VerifyError extends Error {}

const verify = (actual: DatabaseSchema, expected: DatabaseSchema) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(new VerifyError(`Database schema differs: ${diff.changes.length}`))
      : Effect.void,
  );

const adopt = (
  target: string,
  prefix: readonly MigrationSource[],
  desired?: DatabaseSchema,
  options?: ReplayOptions,
  verifySchema = verify,
) => executor.adopt!(target, prefix, verifySchema, desired, options);

const adoptFailure = async (...args: Parameters<typeof adopt>) => {
  const error = await Effect.runPromise(Effect.flip(adopt(...args)));
  assert.ok(error instanceof MysqlExecutionError, String(error));
  return error;
};

const file = (id: number, up: string, down = "DROP TABLE none", baselineCheckpoint?: string) =>
  migrationSource({
    ...(baselineCheckpoint === undefined ? {} : { baselineCheckpoint }),
    down,
    id,
    up,
  });

const files = [
  file(
    1,
    "CREATE TABLE t (id INT NOT NULL PRIMARY KEY, name VARCHAR(20) NOT NULL DEFAULT 'a');\nCREATE TABLE g (a INT)",
    "DROP TABLE t;\nDROP TABLE g",
  ),
  file(
    2,
    [
      "ALTER TABLE t ADD COLUMN note VARCHAR(10)",
      "CREATE TABLE u (id INT NOT NULL PRIMARY KEY, t_id INT, CHECK (t_id > 0), FOREIGN KEY (t_id) REFERENCES t (id))",
      "INSERT INTO t (id, name) VALUES (1, 'x')",
      "UPDATE t SET note = 'n' WHERE id = 1",
      "DELETE FROM t WHERE id = 1",
      "ALTER TABLE g ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE)",
      "DROP TABLE g",
    ].join(";\n"),
    "DROP TABLE u;\nALTER TABLE t DROP COLUMN note;\nCREATE TABLE g (a INT)",
  ),
  file(
    3,
    "ALTER TABLE t ADD INDEX t_name (name);\nCREATE VIEW v AS SELECT id, name FROM t",
    "DROP VIEW v;\nALTER TABLE t DROP INDEX t_name",
  ),
];

const tables = `CREATE TABLE u (id INT NOT NULL PRIMARY KEY, t_id INT, CHECK (t_id > 0),
  FOREIGN KEY (t_id) REFERENCES t (id));`;
const column = "id INT NOT NULL PRIMARY KEY, name VARCHAR(20) NOT NULL DEFAULT 'a'";
const desired = [
  modelOf(`CREATE TABLE t (${column}); CREATE TABLE g (a INT);`),
  modelOf(`CREATE TABLE t (${column}, note VARCHAR(10)); ${tables}`),
  modelOf(`CREATE TABLE t (${column}, note VARCHAR(10)); CREATE INDEX t_name ON t (name); ${tables}
    CREATE VIEW v AS SELECT id, name FROM t;`),
] as const;

type Rows = Record<string, unknown>[];

const rowsOf = async (client: Connection, sql: string): Promise<Rows> =>
  (await client.query(sql))[0] as Rows;

/** Builds the state of `sources` with plain SQL, as an application would. */
const build = async (client: Connection, sources: readonly MigrationSource[]) => {
  for (const { sql } of sources) {
    for (const statement of sql.split(";\n")) {
      await client.query(statement);
    }
  }
};

const history = async (client: Connection) =>
  (
    await rowsOf(
      client,
      "SELECT id, sha256, dialect, format_version, database_json, catalog_json, server_version FROM __uncutsql_migrations ORDER BY id",
    )
  ).map((row) => ({
    ...row,
    catalog_json: JSON.parse(String(row["catalog_json"])),
    database_json: JSON.parse(String(row["database_json"])),
  }));

const databaseExists = async (client: Connection, name: string) =>
  (
    await rowsOf(
      client,
      `SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = '${name}'`,
    )
  ).length === 1;

const tableNames = async (client: Connection) =>
  (
    await rowsOf(
      client,
      "SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME",
    )
  ).map((row) => row["name"]);

/** The temporary replay database of `database` (lower-case names fold to themselves). */
const replayName = (database: string): string =>
  `__uncutsql_replay_${createHash("sha256").update(database).digest("hex").slice(0, 16)}`;

interface Target {
  readonly client: Connection;
  readonly database: string;
  /** The name of another database of the run, dropped with it. */
  readonly named: (name: string) => string;
  readonly target: string;
}

/** Runs `body` on fresh target databases, then drops everything the run created. */
const withTarget = async (body: (target: Target) => Promise<void>): Promise<void> => {
  const cluster = await server.cluster();
  const run = runDatabases();
  const client = await mysql.createConnection(cluster.connection());
  try {
    const database = run.named("app");
    await client.query(`CREATE DATABASE ${database}`);
    await client.query(`USE ${database}`);
    await body({ client, database, named: run.named, target: cluster.target(database) });
    assert.equal(await databaseExists(client, replayName(database)), false, "replay database left");
  } finally {
    await client.end();
    await run.drop(cluster);
  }
};

test("adopt checks the prefix and the options before connecting", async () => {
  const target = "mysql://nobody@localhost:1/none";
  const message = async (...args: Parameters<typeof adopt>) =>
    (await adoptFailure(...args)).message;
  assert.equal(await message(target, []), "Expected a migration prefix");
  assert.equal(
    await message(target, [{ ...files[0]!, sql: `${files[0]!.sql}\n` }]),
    "Invalid migration IDs, SQL or checksums",
  );
  assert.match(
    await message(target, files, modelOf("CREATE TABLE __uncutsql_x (a INT)")),
    /reserves names starting with __uncutsql_/,
  );
  // A statement that apply runs but the dialect cannot read, so its database is unknown.
  const unreadable = await adoptFailure(target, [file(1, "ALTER TABLE t AUTO_INCREMENT = 5")]);
  assert.equal(unreadable.migrationId, 1);
  assert.equal(
    unreadable.message,
    "Cannot replay migration 1: statement 1 (ALTER TABLE t AUTO_INCREMENT = 5): ALTER TABLE … AUTO_INCREMENT at 1:15 is not supported yet",
  );
  for (const [sql, database] of [
    ["CREATE TABLE a (x INT);\nINSERT INTO auth.users VALUES (1)", "auth"],
    ["CREATE TABLE a (x INT);\nDROP TABLE a, auth.users", "auth"],
    ["CREATE TABLE a (x INT);\nRENAME TABLE a TO auth.a", "auth"],
    ["CREATE TABLE a (x INT);\nTRUNCATE TABLE none.t", "none"],
  ] as const) {
    assert.equal(
      await message(target, [file(1, sql)]),
      `Cannot replay migration 1: statement 2 changes database ${database}, which the migrations do not create`,
    );
  }
  assert.equal(
    await message(target, [
      file(1, "CREATE DATABASE shop;\nCREATE TABLE shop.t (a INT);\nCREATE DATABASE audit"),
    ]),
    "Migrations 1 to 1 create databases (audit, shop): replaying them on the target's server would collide with the existing ones. Pass --replay-database with an empty database on another MySQL 8.4 server",
  );
});

test("a profile without replay has no adopt and says so", () => {
  const { replay: _, ...profile } = mysqlProfile;
  assert.equal(mysqlExecutor(profile).adopt, undefined);
});

native("apply refuses a nonempty database, naming adopt only where the driver has it", async () => {
  const { replay: _, ...without } = mysqlProfile;
  await withTarget(async ({ client, target }) => {
    await client.query("CREATE TABLE x (a INT)");
    const refusal = async (apply: typeof executor.apply) =>
      (await Effect.runPromise(Effect.flip(apply(target, [files[0]!], desired[0], verify))))
        .message;
    assert.equal(
      await refusal(executor.apply),
      "Refusing to apply to a nonempty database without migration history. Use adopt <database> <migration-number> to verify it and initialize its history, or apply to an empty database.",
    );
    assert.equal(
      await refusal(mysqlExecutor(without).apply),
      "Refusing to apply to a nonempty database without migration history; apply to an empty database (this driver does not support adopt)",
    );
  });
});

native("each replayed snapshot equals the history row that apply writes", async () => {
  let applied: unknown;
  await withTarget(async ({ client, target }) => {
    await Effect.runPromise(executor.apply(target, files, desired[2], verify));
    applied = await history(client);
  });
  await withTarget(async ({ client, target }) => {
    await build(client, files);
    await Effect.runPromise(adopt(target, files, desired[2]));
    assert.deepEqual(await history(client), applied);
  });
});

native("adopt at a prefix, then apply and roll back continue from its history", async () => {
  await withTarget(async ({ client, database, target }) => {
    await build(client, files.slice(0, 2));
    // A leftover of a stopped run is replaced.
    await client.query(`CREATE DATABASE ${replayName(database)}`);
    await client.query(`CREATE TABLE ${replayName(database)}.t (a INT)`);
    await Effect.runPromise(adopt(target, files.slice(0, 2)));
    assert.deepEqual(
      (await history(client)).map((row) => row["id" as keyof typeof row]),
      [1, 2],
    );
    assert.deepEqual(await Effect.runPromise(executor.apply(target, files, desired[2], verify)), {
      appliedIds: [3],
      lastAppliedId: 3,
    });
    await Effect.runPromise(
      executor.rollback!(target, [files[2]!], desired[1], verify, {
        id: 3,
        sha256: files[2]!.sha256,
      }),
    );
    assert.equal(
      (await adoptFailure(target, files)).message,
      "Database already has UncutSQL migration history (__uncutsql_migrations); run apply instead of adopt",
    );
  });
});

native("adopt of a root-baseline prefix records its ids and checkpoint", async () => {
  const checkpoint = "a".repeat(64);
  const baseline = [
    file(3, "CREATE TABLE b (a INT)", "DROP TABLE b", checkpoint),
    file(4, "CREATE TABLE c (a INT)", "DROP TABLE c"),
  ];
  await withTarget(async ({ client, target }) => {
    await build(client, baseline);
    // Empty tables, as a run stopped before its transaction leaves them, are accepted.
    await Effect.runPromise(
      createTables({ query: async (sql) => (await client.query(sql))[0] as Rows }),
    );
    await Effect.runPromise(adopt(target, baseline));
    const rows = (await history(client)) as unknown as Rows;
    assert.deepEqual(
      rows.map((row) => [row["id"], row["sha256"]]),
      [
        [3, checkpoint],
        [4, baseline[1]!.sha256],
      ],
    );
  });
});

native("adopt refuses an unfinished migration", async () => {
  await withTarget(async ({ target }) => {
    const failing = [file(1, "CREATE TABLE a (x INT);\nCREATE TABLE a (x INT)")];
    await Effect.runPromise(Effect.flip(executor.apply(target, failing, desired[0], verify)));
    assert.equal(
      (await adoptFailure(target, files)).message,
      "Database has an unfinished migration (__uncutsql_progress); run apply instead of adopt",
    );
  });
});

native("adopt refuses a database that differs, without writing it", async () => {
  await withTarget(async ({ client, database, target }) => {
    await build(client, files);
    const unchanged = await tableNames(client);

    // The model differs from the desired one.
    const structural = await Effect.runPromise(Effect.flip(adopt(target, files, desired[1])));
    assert.ok(structural instanceof VerifyError, String(structural));

    // Differences that only the catalog texts show.
    await client.query("ALTER TABLE u DROP CHECK u_chk_1, ADD CONSTRAINT u_chk_1 CHECK (t_id > 1)");
    assert.equal(
      (await adoptFailure(target, files)).message,
      "Database differs from migration 3:\n  changed check u.u_chk_1",
    );
    // A lenient verifier reaches the lines of entries present on one side only.
    await client.query("ALTER TABLE u DROP CHECK u_chk_1");
    await client.query("ALTER TABLE t ALTER COLUMN note SET DEFAULT ('z')");
    assert.equal(
      (await adoptFailure(target, files, undefined, undefined, () => Effect.void)).message,
      "Database differs from migration 3:\n  missing check u.u_chk_1\n  unexpected default t.note",
    );

    // An object UncutSQL cannot manage.
    await client.query("CREATE PROCEDURE p() SELECT 1");
    assert.equal(
      (await adoptFailure(target, files)).message,
      [
        "Cannot adopt: the managed databases hold objects UncutSQL cannot manage:",
        `unsupported procedure ${database}.p`,
        "Drop them or move them to another database, then run adopt again.",
      ].join("\n"),
    );
    assert.deepEqual(await tableNames(client), unchanged);
  });
});

native("a failed replay names the statement and leaves the target unchanged", async () => {
  await withTarget(async ({ client, target }) => {
    const failing = [
      files[0]!,
      file(
        2,
        "INSERT INTO t (id, name) VALUES (1, 'x');\nINSERT INTO t (id, name) VALUES (1, 'y')",
      ),
    ];
    await build(client, [files[0]!]);
    const error = await adoptFailure(target, failing);
    assert.equal(
      error.message,
      "Replay of migration 2 failed at statement 2 of 2 (INSERT INTO t (id, name) VALUES (1, 'y')): Duplicate entry '1' for key 't.PRIMARY'. Nothing was written to the target database.",
    );
    assert.deepEqual([error.migrationId, error.statementNumber, error.statementCount], [2, 2, 2]);
    assert.deepEqual(await tableNames(client), ["g", "t"]);
    assert.deepEqual(await rowsOf(client, "SELECT * FROM t"), []);
  });
});

native("no statement of a replay changes a database outside it", async () => {
  await withTarget(async ({ client, database, named, target }) => {
    const auth = named("auth");
    await client.query(`CREATE DATABASE ${auth}`);
    await client.query(`CREATE TABLE ${auth}.users (id INT NOT NULL PRIMARY KEY)`);
    await client.query(`INSERT INTO ${auth}.users VALUES (1)`);
    await client.query("CREATE TABLE t (a INT)");
    await client.query("INSERT INTO t VALUES (1)");
    for (const sql of [`DELETE FROM ${auth}.users`, `DELETE FROM ${database}.t`]) {
      assert.match((await adoptFailure(target, [file(1, sql)])).message, /statement 1 changes/);
    }
    // A write through a view over an external table stops at the engine check.
    const through = file(
      1,
      `CREATE VIEW w AS SELECT id FROM ${auth}.users;\nDELETE FROM w WHERE id = 1`,
    );
    assert.match(
      (await adoptFailure(target, [through])).message,
      /^Replay of migration 1 failed at statement 2 of 2 .*: w is not an InnoDB table\./,
    );
    assert.deepEqual(await rowsOf(client, `SELECT id FROM ${auth}.users`), [{ id: 1 }]);
    assert.deepEqual(await rowsOf(client, "SELECT a FROM t"), [{ a: 1 }]);
    assert.deepEqual(await tableNames(client), ["t"]);
  });
});

native("adopt checks external tables and replays foreign keys to them", async () => {
  await withTarget(async ({ client, named, target }) => {
    const auth = named("auth");
    await client.query(`CREATE DATABASE ${auth}`);
    await client.query(`CREATE TABLE ${auth}.users (id BIGINT NOT NULL PRIMARY KEY)`);
    const prefix = [
      file(1, `CREATE TABLE c (u INT, FOREIGN KEY (u) REFERENCES ${auth}.users (id))`),
    ];
    const { externals } = modelOf(
      `DECLARE EXTERNAL TABLE ${auth}.users (id INT NOT NULL, PRIMARY KEY (id))`,
    );
    const options = { externals: externals! };
    assert.equal(
      (await adoptFailure(target, prefix, undefined, options)).message,
      `External objects are not compatible with the desired model; no further statement was run:\n  table ${auth}.users column id is bigint, declared int: declared in the lock; no migration to apply relies on it`,
    );
    await client.query(`ALTER TABLE ${auth}.users MODIFY id INT NOT NULL`);
    await build(client, prefix);
    await Effect.runPromise(adopt(target, prefix, undefined, options));
    assert.equal((await history(client)).length, 1);
  });
});

native("an account without CREATE on the replay database is told what to grant", async () => {
  await withTarget(async ({ client, database, named, target }) => {
    const user = named("u").slice(0, 32);
    const replay = replayName(database);
    await client.query(`CREATE USER '${user}'@'%' IDENTIFIED BY 'secret-pw'`);
    try {
      await client.query(`GRANT ALL ON ${database}.* TO '${user}'@'%'`);
      await client.query(`GRANT DROP ON \`${replay}\`.* TO '${user}'@'%'`);
      const url = new URL(target);
      url.username = user;
      url.password = "secret-pw";
      const { message } = await adoptFailure(url.href, [files[0]!]);
      assert.match(
        message,
        new RegExp(
          `^Cannot create the replay database \`${replay}\` on the target's server: Access denied for user .*\\. Grant CREATE and DROP on it to this account, or pass --replay-database with an empty database on a MySQL 8\\.4 server\\.$`,
        ),
      );
      assert.deepEqual(await tableNames(client), []);
    } finally {
      await client.query(`DROP USER '${user}'@'%'`);
    }
  });
});

native("adopt gives up on a held migration lock", async () => {
  await withTarget(async ({ client, database, target }) => {
    const [row] = await rowsOf(client, "SELECT @@lower_case_table_names AS value");
    const name = lockName(database, Number(row!["value"]));
    await client.query(`SELECT GET_LOCK('${name}', 0)`);
    assert.equal(
      (await adoptFailure(target, [files[0]!])).message,
      `Another uncutsql run, or a statement of an interrupted run, holds the migration lock of database ${database}; retry when it has finished`,
    );
  });
});

native("an interrupted adopt drops its replay database", async () => {
  await withTarget(async ({ client, database, named, target }) => {
    const auth = named("auth");
    await client.query(`CREATE DATABASE ${auth}`);
    await client.query(`CREATE TABLE ${auth}.users (id INT NOT NULL PRIMARY KEY)`);
    // The replayed CREATE TABLE waits for the metadata lock of its parent.
    await client.query(`LOCK TABLES ${auth}.users WRITE`);
    try {
      const fiber = Effect.runFork(
        adopt(target, [
          file(1, `CREATE TABLE c (u INT, FOREIGN KEY (u) REFERENCES ${auth}.users (id))`),
        ]),
      );
      const replaying = async () =>
        (
          await rowsOf(
            client,
            `SELECT ID FROM INFORMATION_SCHEMA.PROCESSLIST
              WHERE DB = '${replayName(database)}' AND STATE LIKE 'Waiting for%'`,
          )
        ).length > 0;
      while (!(await replaying())) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await Effect.runPromise(Fiber.interrupt(fiber));
    } finally {
      await client.query("UNLOCK TABLES");
    }
    assert.equal(await databaseExists(client, replayName(database)), false);
  });
});

/** Adds an empty replay database to `withTarget`, and asserts that it is left empty. */
const withScratch = (
  body: (target: Target & { readonly replay: string; readonly scratch: string }) => Promise<void>,
): Promise<void> =>
  withTarget(async (run) => {
    const scratch = run.named("scratch");
    await run.client.query(`CREATE DATABASE ${scratch}`);
    await body({ ...run, replay: urlWithDatabase(run.target, scratch), scratch });
    assert.equal(await databaseExists(run.client, scratch), true, "replay database dropped");
    assert.deepEqual(await contentsOf(run.client, scratch), [], "replay database not emptied");
  });

const contentsOf = async (client: Connection, database: string) =>
  (
    await rowsOf(
      client,
      `SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = '${database}'`,
    )
  ).map((row) => row["name"]);

const supplied = (
  replayDatabase: string,
  externals?: DatabaseSchema["externals"],
): ReplayOptions => ({
  ...(externals === undefined ? {} : { externals }),
  replayDatabase,
});

native("adopt through a supplied database leaves it empty in every outcome", async () => {
  await withScratch(async ({ client, replay, target }) => {
    await build(client, files);
    const failing = [
      file(
        1,
        "CREATE TABLE a (x INT PRIMARY KEY);\nINSERT INTO a VALUES (1);\nINSERT INTO a VALUES (1)",
      ),
    ];
    const error = await adoptFailure(target, failing, undefined, supplied(replay));
    assert.match(
      error.message,
      /^Replay of migration 1 failed at statement 3 of 3 .*Nothing was written to the target database\.$/,
    );
    assert.match(
      (
        await adoptFailure(
          target,
          files.slice(0, 1),
          undefined,
          supplied(replay),
          () => Effect.void,
        )
      ).message,
      /^Database differs from migration 1:/,
    );
    await Effect.runPromise(adopt(target, files, desired[2], supplied(replay)));
    assert.equal((await history(client)).length, 3);
  });
});

native("a failed comparison names defaults that differ", async () => {
  await withScratch(async ({ client, replay, scratch, target }) => {
    await build(client, files);
    await client.query(`ALTER DATABASE ${scratch} CHARACTER SET latin1 COLLATE latin1_bin`);
    assert.match(
      (await adoptFailure(target, files, undefined, supplied(replay))).message,
      /\nThe replay database defaults to latin1\/latin1_bin and the target to utf8mb4\/utf8mb4_0900_ai_ci$/,
    );
  });
});

native("a replay database that is nonempty, in use or the target is refused", async () => {
  await withTarget(async ({ client, database, named, target }) => {
    const scratch = named("scratch");
    const replay = urlWithDatabase(target, scratch);
    await client.query(`CREATE DATABASE ${scratch}`);
    for (const sql of [
      `CREATE TABLE ${scratch}.a (x INT)`,
      `CREATE VIEW ${scratch}.v AS SELECT 1 AS x`,
      `CREATE PROCEDURE ${scratch}.p() SELECT 1`,
      `CREATE FUNCTION ${scratch}.f() RETURNS INT DETERMINISTIC RETURN 1`,
      `CREATE EVENT ${scratch}.e ON SCHEDULE EVERY 1 DAY DISABLE DO SELECT 1`,
    ]) {
      await client.query(sql);
    }
    assert.equal(
      (await adoptFailure(target, files, undefined, supplied(replay))).message,
      `The replay database must be empty: it holds table ${scratch}.a, view ${scratch}.v, procedure ${scratch}.p and 2 more`,
    );
    assert.deepEqual(await contentsOf(client, scratch), ["a", "v"]);

    const [row] = await rowsOf(client, "SELECT @@lower_case_table_names AS value");
    await client.query(`SELECT GET_LOCK('${lockName(scratch, Number(row!["value"]))}', 0)`);
    assert.equal(
      (await adoptFailure(target, files, undefined, supplied(replay))).message,
      `The replay database ${scratch} is in use: another uncutsql run holds its migration lock`,
    );
    // adopt holds the target's lock in another session: waiting for it would never end.
    assert.equal(
      (await adoptFailure(target, files, undefined, supplied(target))).message,
      `The replay database ${database} is in use: another uncutsql run holds its migration lock`,
    );
  });
});

native("a supplied server refuses a database that the prefix creates", async () => {
  await withScratch(async ({ client, named, replay, target }) => {
    const audit = named("audit");
    await client.query(`CREATE DATABASE ${audit}`);
    const prefix = [file(1, `CREATE DATABASE ${audit};\nCREATE TABLE ${audit}.log (x INT)`)];
    assert.equal(
      (await adoptFailure(target, prefix, undefined, supplied(replay))).message,
      `uncutsql creates the databases it declares; ${audit} already exists on the replay server`,
    );
    assert.equal(await databaseExists(client, audit), true);
  });
});

const driver = {
  history: { dialect: "mysql", introspection: mysqlProfile.introspection },
  profile: mysqlProfile,
  script: scriptProtocol(mysqlProfile.trivia, mysqlProfile.dataStatements),
};

/** Replays `prefix` `times` times in a row on one session of the supplied database. */
const replayOn = (
  url: string,
  prefix: readonly MigrationSource[],
  externals: DatabaseSchema["externals"],
  times = 1,
  wrap = (connection: MysqlConnection): MysqlConnection => connection,
) =>
  Effect.gen(function* () {
    const scripts = yield* checkPrefix(
      driver,
      prefix,
      (externals?.tables ?? []).flatMap(({ identity }) => identity.schema ?? []),
    );
    return yield* withSuppliedDatabase(driver, mysqlProfile.replay!, url, (connection) =>
      Effect.forEach(Array.from({ length: times }), () =>
        replaySupplied(
          driver,
          mysqlProfile.replay!,
          wrap(connection),
          scripts,
          externals,
          "Nothing was written.",
        ),
      ),
    );
  });

native("a replay creates and drops the prefix's databases and external stand-ins", async () => {
  await withScratch(async ({ client, named, replay }) => {
    const [auth, audit] = [named("auth"), named("audit")];
    const { externals } = modelOf(
      `DECLARE EXTERNAL TABLE ${auth}.users (id INT NOT NULL, name VARCHAR(10) CHARACTER SET latin1 COLLATE latin1_bin, PRIMARY KEY (id), UNIQUE (name))`,
    );
    const prefix = [
      file(
        1,
        [
          `CREATE DATABASE ${audit}`,
          `CREATE TABLE ${audit}.log (id INT NOT NULL PRIMARY KEY)`,
          `CREATE TABLE c (u INT, FOREIGN KEY (u) REFERENCES ${auth}.users (id))`,
          `CREATE VIEW w AS SELECT id, name FROM ${auth}.users`,
          `INSERT INTO ${auth}.users (id) VALUES (1)`,
        ].join(";\n"),
      ),
    ];
    const [first, second] = await Effect.runPromise(replayOn(replay, prefix, externals, 2));
    assert.deepEqual(second, first);
    assert.equal(await databaseExists(client, auth), false);
    assert.equal(await databaseExists(client, audit), false);

    // A failing statement drops them too.
    const failing = [file(1, `${prefix[0]!.sql};\nCREATE TABLE c (x INT)`)];
    const error = await Effect.runPromise(Effect.flip(replayOn(replay, failing, externals)));
    assert.match(
      error.message,
      /^Replay of migration 1 failed at statement 6 of 6 .*Nothing was written\.$/,
    );
    assert.equal(await databaseExists(client, auth), false);
    assert.equal(await databaseExists(client, audit), false);

    const unkeyable = modelOf(
      `DECLARE EXTERNAL TABLE ${auth}.tokens (id TEXT NOT NULL, PRIMARY KEY (id))`,
    ).externals;
    assert.match(
      (await Effect.runPromise(Effect.flip(replayOn(replay, prefix, unkeyable)))).message,
      new RegExp(
        `^Replay cannot create the stand-in for external table ${auth}\\.tokens: .*key.*\\. Nothing was written\\.$`,
      ),
    );
    assert.equal(await databaseExists(client, auth), false);
  });
});

native("a replay keeps a database that another session creates during the run", async () => {
  await withScratch(async ({ client, named, replay }) => {
    const duplicate = ["CREATE TABLE a (x INT)", "CREATE TABLE a (x INT)"];
    const failedAt = (number: number) =>
      new RegExp(`^Replay of migration 1 failed at statement ${number} of `);
    const exists = (name: string) =>
      new RegExp(
        `^uncutsql creates the databases it declares; ${name} already exists on the replay server$`,
      );
    // The other session acts just before the replay sends the statement starting with `before`.
    const cases = [
      {
        before: "CREATE DATABASE",
        message: () => failedAt(1),
        name: named("plain"),
        statements: (name: string) => [`CREATE DATABASE ${name}`],
      },
      {
        before: "CREATE TABLE",
        message: () => failedAt(2),
        name: named("unreached"),
        statements: (name: string) => [...duplicate, `CREATE DATABASE ${name}`],
      },
      {
        before: "CREATE TABLE",
        message: exists,
        name: named("looked_up"),
        statements: (name: string) => [duplicate[0]!, `CREATE DATABASE IF NOT EXISTS ${name}`],
      },
      {
        before: "CREATE DATABASE",
        message: exists,
        name: named("warned"),
        statements: (name: string) => [`CREATE DATABASE IF NOT EXISTS ${name}`],
      },
      {
        before: "CREATE TABLE",
        message: () => failedAt(4),
        name: named("dropped"),
        statements: (name: string) => [
          `CREATE DATABASE ${name}`,
          `DROP DATABASE ${name}`,
          ...duplicate,
        ],
      },
    ];
    for (const { before, message, name, statements } of cases) {
      let acted = false;
      const interleaved = (connection: MysqlConnection): MysqlConnection => ({
        ...connection,
        query: async (sql) => {
          if (!acted && sql.startsWith(before)) {
            acted = true;
            await client.query(`CREATE DATABASE ${name}`);
            await client.query(`CREATE TABLE ${name}.kept (a INT)`);
            await client.query(`INSERT INTO ${name}.kept VALUES (1)`);
          }
          return connection.query(sql);
        },
      });
      const error = await Effect.runPromise(
        Effect.flip(
          replayOn(replay, [file(1, statements(name).join(";\n"))], undefined, 1, interleaved),
        ),
      );
      assert.match(error.message, message(name), name);
      assert.deepEqual(await rowsOf(client, `SELECT a FROM ${name}.kept`), [{ a: 1 }], name);
    }

    const absent = named("absent");
    const prefix = [
      file(
        1,
        `CREATE DATABASE IF NOT EXISTS ${absent};\nCREATE DATABASE IF NOT EXISTS ${absent};\nCREATE TABLE ${absent}.t (a INT)`,
      ),
    ];
    await Effect.runPromise(replayOn(replay, prefix, undefined, 2));
    assert.equal(await databaseExists(client, absent), false);
  });
});

native("an external database that exists on the supplied server is only read", async () => {
  await withScratch(async ({ client, named, replay, target }) => {
    const auth = named("auth");
    await client.query(`CREATE DATABASE ${auth}`);
    await client.query(`CREATE TABLE ${auth}.users (id INT NOT NULL PRIMARY KEY)`);
    await client.query(`INSERT INTO ${auth}.users VALUES (1)`);
    const { externals } = modelOf(
      `DECLARE EXTERNAL TABLE ${auth}.users (id INT NOT NULL, PRIMARY KEY (id))`,
    );
    const prefix = [
      file(1, `CREATE TABLE c (u INT, FOREIGN KEY (u) REFERENCES ${auth}.users (id))`),
    ];
    assert.equal(
      (
        await adoptFailure(
          target,
          [file(1, `DELETE FROM ${auth}.users`)],
          undefined,
          supplied(replay, externals),
        )
      ).message,
      `Cannot replay migration 1: statement 1 changes database ${auth}, which the migrations do not create`,
    );
    const other = modelOf(
      `DECLARE EXTERNAL TABLE ${auth}.users (id BIGINT NOT NULL, PRIMARY KEY (id))`,
    ).externals;
    assert.equal(
      (await Effect.runPromise(Effect.flip(replayOn(replay, prefix, other)))).message,
      `External objects are not compatible with the desired model; no further statement was run:\n  table ${auth}.users column id is int, declared bigint: declared in the lock; no migration to apply relies on it`,
    );
    await build(client, prefix);
    await Effect.runPromise(adopt(target, prefix, undefined, supplied(replay, externals)));
    assert.deepEqual(await rowsOf(client, `SELECT id FROM ${auth}.users`), [{ id: 1 }]);
  });
});

native("a failed cleanup names what remains, and no message holds the password", async () => {
  await withTarget(async ({ client, named, target }) => {
    const scratch = named("scratch");
    const user = named("u").slice(0, 32);
    await client.query(`CREATE DATABASE ${scratch}`);
    await client.query(`CREATE USER '${user}'@'%' IDENTIFIED BY 'secret-pw'`);
    try {
      await client.query(`GRANT CREATE, SELECT ON ${scratch}.* TO '${user}'@'%'`);
      const url = new URL(urlWithDatabase(target, scratch));
      url.username = user;
      url.password = "secret-pw";
      const failing = [file(1, "CREATE TABLE a (x INT);\nCREATE TABLE a (x INT)")];
      const { message } = await adoptFailure(target, failing, undefined, supplied(url.href));
      assert.match(message, /^Replay of migration 1 failed at statement 2 of 2 /);
      assert.match(
        message,
        new RegExp(
          `Cannot clean up the replay server: DROP command denied .*\\. Drop what remains yourself: table ${scratch}\\.a\\.$`,
        ),
      );
      url.password = "wrong-pw";
      const refused = await adoptFailure(target, failing, undefined, supplied(url.href));
      assert.match(refused.message, /^Cannot connect to /);
      assert.doesNotMatch(`${message}${refused.message}`, /secret-pw|wrong-pw/);
    } finally {
      await client.query(`DROP USER '${user}'@'%'`);
    }
  });
});

native("an interrupted adopt empties its supplied database", async () => {
  await withScratch(async ({ client, named, replay, scratch, target }) => {
    const auth = named("auth");
    await client.query(`CREATE DATABASE ${auth}`);
    await client.query(`CREATE TABLE ${auth}.users (id INT NOT NULL PRIMARY KEY)`);
    await client.query(`LOCK TABLES ${auth}.users WRITE`);
    try {
      const fiber = Effect.runFork(
        adopt(
          target,
          [
            file(
              1,
              `CREATE TABLE kept (a INT);\nCREATE TABLE c (u INT, FOREIGN KEY (u) REFERENCES ${auth}.users (id))`,
            ),
          ],
          undefined,
          supplied(replay),
        ),
      );
      const replaying = async () =>
        (
          await rowsOf(
            client,
            `SELECT ID FROM INFORMATION_SCHEMA.PROCESSLIST
              WHERE DB = '${scratch}' AND STATE LIKE 'Waiting for%'`,
          )
        ).length > 0;
      while (!(await replaying())) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await Effect.runPromise(Fiber.interrupt(fiber));
    } finally {
      await client.query("UNLOCK TABLES");
    }
  });
});
