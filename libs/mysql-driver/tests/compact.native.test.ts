// `compact` against the pinned MySQL server (ADR 0065 Decision 12). `UNCUTSQL_MYSQL=off` skips the
// native checks with their reason.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import mysql from "mysql2/promise";
import type { Connection } from "mysql2/promise";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseExternals, DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { dialect, toDatabaseSchema } from "@uncutsql/mysql";
import { nativeServer } from "@uncutsql/mysql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { MysqlExecutionError } from "../src/error.ts";
import { executor } from "../src/index.ts";
import { inspectDatabase } from "../src/inspect.ts";
import { splitScript } from "../src/script.ts";
import { runDatabases } from "./run-databases.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const file = (id: number, up: string, baselineCheckpoint?: string) =>
  migrationSource({
    ...(baselineCheckpoint === undefined ? {} : { baselineCheckpoint }),
    down: "DROP TABLE none",
    id,
    up,
  });

const modelOf = (
  sources: readonly MigrationSource[],
  externals?: DatabaseExternals,
): DatabaseSchema =>
  Effect.runSync(
    Effect.flatMap(
      Effect.forEach(sources, ({ sql }) => dialect.parse(sql)),
      (documents) =>
        toDatabaseSchema(
          dialect.combineSchemas!(documents),
          "after",
          externals === undefined ? {} : { externals },
        ),
    ),
  );

/** The baseline of `prefix` as the CLI publishes it. */
const baselineOf = (prefix: readonly MigrationSource[], sql: string): MigrationSource => {
  const tip = prefix.at(-1)!;
  return file(tip.id, `-- uncutsql-chain v1 root ${"0".repeat(64)}\n${sql}`, tip.sha256);
};

type Rows = Record<string, unknown>[];

const rowsOf = async (client: Connection, sql: string): Promise<Rows> =>
  (await client.query(sql))[0] as Rows;

/** The statements of `sql`, run as an application would, without the driver. */
const run = async (client: Connection, sql: string) => {
  const statements = Effect.runSync(splitScript(sql)) as readonly { readonly sql: string }[];
  for (const statement of statements) {
    await client.query(statement.sql);
  }
};

interface Scratch {
  readonly client: Connection;
  /** The connection's database, empty, for the applied chains. */
  readonly database: (name: string) => Promise<{ name: string; target: string }>;
  readonly named: (name: string) => string;
  readonly replay: { readonly name: string; readonly target: string };
}

/** Runs `body` with an empty replay database, asserted empty afterwards, then drops everything. */
const withScratch = async (body: (scratch: Scratch) => Promise<void>): Promise<void> => {
  const cluster = await server.cluster();
  const names = runDatabases();
  const client = await mysql.createConnection(cluster.connection());
  try {
    const database = async (name: string) => {
      const full = names.named(name);
      await client.query(`CREATE DATABASE ${full}`);
      await client.query(`USE ${full}`);
      return { name: full, target: cluster.target(full) };
    };
    const replay = await database("replay");
    await body({ client, database, named: names.named, replay });
    assert.deepEqual(
      await rowsOf(
        client,
        `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = '${replay.name}'`,
      ),
      [],
      "replay database not empty",
    );
  } finally {
    await client.end();
    await names.drop(cluster);
  }
};

const compact = (
  prefix: readonly MigrationSource[],
  replayDatabase: string,
  externals?: DatabaseExternals,
) =>
  Effect.runPromise(
    executor.compact!(prefix, {
      replayDatabase,
      ...(externals === undefined ? {} : { externals }),
    }),
  );

const failure = async (
  prefix: readonly MigrationSource[],
  replayDatabase?: string,
  externals?: DatabaseExternals,
) => {
  const error = await Effect.runPromise(
    Effect.flip(
      executor.compact!(prefix, {
        ...(replayDatabase === undefined ? {} : { replayDatabase }),
        ...(externals === undefined ? {} : { externals }),
      }),
    ),
  );
  assert.ok(error instanceof MysqlExecutionError, String(error));
  return error.message;
};

const apply = (target: string, sources: readonly MigrationSource[]) =>
  Effect.runPromise(executor.apply(target, sources, modelOf(sources), () => Effect.void));

/**
 * The state of the connection's database and `databases`: model, fingerprint and, per table, every
 * column as the binary protocol returns it, which keeps every bit of a number, and as `HEX`.
 */
const stateOf = async (client: Connection, databases: readonly string[] = []) => {
  const session = { query: async (sql: string) => (await client.query(sql))[0] as Rows };
  const live = await Effect.runPromise(inspectDatabase(session, databases));
  const fingerprint = await Effect.runPromise(catalogFingerprint(session, databases));
  await client.query("SET SESSION time_zone = '+00:00'");
  const rows: Record<string, string[]> = {};
  for (const table of live.schema.tables) {
    const { name, schema } = table.identity;
    const source = schema === undefined ? name : `${schema}.${name}`;
    const selected = table.columns.map((column, index) => {
      const type = (column.dataType as { name: string }).name;
      return type === "float" || type === "double"
        ? `${column.name} AS c${index}`
        : type === "json" || type === "timestamp" || type.startsWith("date") || type === "time"
          ? `CAST(${column.name} AS CHAR) AS c${index}`
          : `HEX(${column.name}) AS c${index}`;
    });
    const [found] = await client.execute(`SELECT ${selected.join(", ")} FROM ${source}`);
    rows[source] = (found as Rows)
      .map((row) =>
        Object.values(row)
          .map((value) => (Object.is(value, -0) ? "-0" : JSON.stringify(value)))
          .join("|"),
      )
      .toSorted();
  }
  await client.query("SET SESSION time_zone = SYSTEM");
  return { fingerprint, rows, schema: live.schema };
};

const floats = [
  "0e0",
  "-0e0",
  "1e0",
  "16777217e0",
  "0.1e0",
  "1.0000000596046448e0",
  "3.4028234663852886e38",
  "-3.4028234663852886e38",
  "1.175494351e-38",
  "1.401298464324817e-45",
];

const doubles = [
  "0e0",
  "-0e0",
  "0.1e0",
  "9007199254740993e0",
  "1.0000000000000002e0",
  "1.7976931348623157e308",
  "-1.7976931348623157e308",
  "2.2250738585072014e-308",
  "4.9e-324",
  "1e23",
];

/** Each type with literals at its bounds; every column also holds NULL in the last row. */
const typed: readonly (readonly [string, readonly string[]])[] = [
  ["TINYINT", ["-128", "127"]],
  ["TINYINT UNSIGNED", ["0", "255"]],
  ["BOOLEAN", ["TRUE", "-1"]],
  ["SMALLINT", ["-32768", "32767"]],
  ["MEDIUMINT UNSIGNED", ["0", "16777215"]],
  ["INT", ["-2147483648", "2147483647"]],
  ["BIGINT", ["-9223372036854775808", "9223372036854775807"]],
  ["BIGINT UNSIGNED", ["0", "18446744073709551615"]],
  ["DECIMAL(65,30)", [`-${"9".repeat(35)}.${"9".repeat(30)}`, `0.${"0".repeat(29)}1`]],
  ["YEAR", ["1901", "2155", "0"]],
  ["FLOAT", floats],
  ["DOUBLE", doubles],
  ["CHAR(10)", ["'a  '", "''"]],
  ["VARCHAR(100)", ["'q\\'u\"o\\\\te'", "'a\\rb\\nc\\0d\\Z\\t'", "'😀𝄞﻿'", "'﻿lead '", "'%_'"]],
  ["VARCHAR(20) CHARACTER SET latin1 COLLATE latin1_swedish_ci", ["'café ÿ'", "'€'"]],
  ["TINYTEXT", ["'x'"]],
  ["TEXT", ["'line\\nline'"]],
  ["MEDIUMTEXT", ["''"]],
  ["LONGTEXT", ["'long'"]],
  ["ENUM('a','b''c','é')", ["'a'", "'b''c'", "'é'"]],
  ["SET('x','y')", ["''", "'x,y'"]],
  ["DATE", ["'1000-01-01'", "'9999-12-31'"]],
  ["TIME(6)", ["'-838:59:59.000000'", "'838:59:59.000000'", "'00:00:00.000001'"]],
  ["DATETIME(6)", ["'1000-01-01 00:00:00.000000'", "'9999-12-31 23:59:59.999999'"]],
  [
    "TIMESTAMP(6) NULL",
    ["'1970-01-01 00:00:01.000000+00:00'", "'2038-01-19 03:14:07.999999+00:00'"],
  ],
  ["BINARY(4)", ["UNHEX('00FF')", "UNHEX('')"]],
  ["VARBINARY(8)", ["UNHEX('C328FF00')", "UNHEX('')"]],
  ["TINYBLOB", ["UNHEX('80')"]],
  ["BLOB", ["UNHEX('000A0D27225C')"]],
  ["MEDIUMBLOB", ["UNHEX('')"]],
  ["LONGBLOB", ["UNHEX('FEFF')"]],
  [
    "JSON",
    [
      `'{"a":[1,2.5,1.0,1e300,null,true,"q\\\\"\\\\n😀"],"b":18446744073709551615}'`,
      "'null'",
      "'\"text\"'",
    ],
  ],
];

const valueFiles = typed.map(([type, values], index) =>
  file(
    index + 1,
    [
      `CREATE TABLE v${index} (id INT NOT NULL PRIMARY KEY, c ${type}, g INT AS (id + 1))`,
      `INSERT INTO v${index} (id, c) VALUES ${[...values, "NULL"].map((value, row) => `(${row + 1}, ${value})`).join(", ")}`,
    ].join(";\n"),
  ),
);

native("values of every column type are restored exactly", async () => {
  await withScratch(async ({ client, database, replay }) => {
    const baseline = baselineOf(valueFiles, await compact(valueFiles, replay.target));

    const original = await database("original");
    await apply(original.target, valueFiles);
    const expected = await stateOf(client);

    // The applying session's time zone does not move a TIMESTAMP.
    await database("restored");
    await client.query("SET SESSION time_zone = '+05:30'");
    await run(client, baseline.sql);
    await client.query("SET SESSION time_zone = SYSTEM");
    assert.deepEqual(await stateOf(client), expected);

    // Compacting again from the baseline writes the same script.
    const again = await compact([baseline], replay.target);
    assert.equal(baselineOf(valueFiles, again).sql, baseline.sql);
  });
});

const shop = "ut_compact_shop";

const chain = [
  file(
    1,
    [
      "CREATE TABLE person (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, nick VARCHAR(20) NOT NULL, gone INT, size INT, boss INT, FOREIGN KEY (boss) REFERENCES person (id), CHECK (boss <> 0))",
      "CREATE TABLE a (id INT PRIMARY KEY, b INT)",
      "CREATE TABLE b (id INT PRIMARY KEY, a INT, CONSTRAINT ba FOREIGN KEY (a) REFERENCES a (id))",
      "ALTER TABLE a ADD CONSTRAINT ab FOREIGN KEY (b) REFERENCES b (id)",
      "CREATE TABLE bare (note VARCHAR(5) CHECK (note <> 'x'))",
      `CREATE DATABASE ${shop}`,
      `CREATE TABLE ${shop}.item (id INT PRIMARY KEY, owner INT, label TEXT)`,
    ].join(";\n"),
  ),
  file(
    2,
    [
      "INSERT INTO a (id) VALUES (1)",
      "INSERT INTO b (id, a) VALUES (1, 1)",
      "UPDATE a SET b = 1",
      `INSERT INTO ${shop}.item VALUES (1, 1, 'pen')`,
    ].join(";\n"),
  ),
  file(
    3,
    [
      "ALTER TABLE person RENAME COLUMN nick TO name",
      "ALTER TABLE person DROP COLUMN gone",
      "ALTER TABLE person MODIFY COLUMN size BIGINT",
      // Expand, fill, contract.
      "ALTER TABLE person ADD COLUMN shout VARCHAR(20)",
      "UPDATE person SET shout = UPPER(name)",
      "ALTER TABLE person MODIFY COLUMN shout VARCHAR(20) NOT NULL",
    ].join(";\n"),
  ),
  file(
    4,
    [
      "ALTER TABLE person ADD COLUMN seen INT",
      `CREATE VIEW joined AS SELECT p.name, i.label FROM person AS p JOIN ${shop}.item AS i ON i.owner = p.id`,
    ].join(";\n"),
  ),
  file(5, `INSERT INTO ${shop}.item VALUES (2, 1, 'later');\nCREATE TABLE after (x INT)`),
];

/** Rows written before the column changes of migration 3, in a table without a CHECK. */
const filled = [
  file(
    1,
    "CREATE TABLE t (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, nick VARCHAR(20), gone INT, size INT, up INT, FOREIGN KEY (up) REFERENCES t (id))",
  ),
  file(
    2,
    "INSERT INTO t (id, nick, gone, size) VALUES (1, 'a', 1, 2), (2, 'b', 1, 3);\nUPDATE t SET up = 3 - id",
  ),
  file(
    3,
    [
      "ALTER TABLE t RENAME COLUMN nick TO name",
      "ALTER TABLE t DROP COLUMN gone",
      "ALTER TABLE t MODIFY COLUMN size BIGINT",
      "ALTER TABLE t ADD COLUMN shout VARCHAR(20)",
      "UPDATE t SET shout = UPPER(name)",
      "ALTER TABLE t MODIFY COLUMN shout VARCHAR(20) NOT NULL",
    ].join(";\n"),
  ),
];

for (const [name, files, at, databases] of [
  ["a schema with cycles, a view and a managed database", chain, 4, [shop]],
  ["rows through renames, drops, a type change and a fill", filled, 3, []],
] as const) {
  native(`a baseline equals the chain it replaces: ${name}`, async () => {
    await withScratch(async ({ client, database, replay }) => {
      try {
        const prefix = files.slice(0, at);
        const sql = await compact(prefix, replay.target);
        const baseline = baselineOf(prefix, sql);
        const next = file(
          at + 1,
          at + 1 === files.length ? files[at]!.sql : "CREATE TABLE after (x INT)",
        );
        const original = [...prefix, next];
        const replaced = [baseline, next];

        const first = await database("original");
        await apply(first.target, original);
        const expected = await stateOf(client, databases);
        for (const created of databases) {
          await client.query(`DROP DATABASE ${created}`);
        }
        const second = await database("restored");
        await apply(second.target, replaced);
        assert.deepEqual(await stateOf(client, databases), expected);
        for (const created of databases) {
          await client.query(`DROP DATABASE ${created}`);
        }

        // A database at N continues with the compacted chain.
        const third = await database("at_tip");
        await apply(third.target, prefix);
        await apply(third.target, replaced);
        assert.deepEqual(await stateOf(client, databases), expected);
      } finally {
        for (const created of databases) {
          await client.query(`DROP DATABASE IF EXISTS ${created}`);
        }
      }
    });
  });
}

native("a table that declares no charset keeps declaring none", async () => {
  await withScratch(async ({ replay }) => {
    const sql = await compact(
      [file(1, "CREATE TABLE t (a VARCHAR(5));\nINSERT INTO t VALUES ('a')")],
      replay.target,
    );
    assert.doesNotMatch(sql, /CHARACTER SET|COLLATE/);
    assert.ok(sql.endsWith(";\n"));
  });
});

native("externals are read through stand-ins", async () => {
  await withScratch(async ({ client, named, replay }) => {
    const auth = named("auth");
    const externals = modelOf([
      file(1, `DECLARE EXTERNAL TABLE ${auth}.users (id INT NOT NULL, PRIMARY KEY (id))`),
    ]).externals!;
    const prefix = [
      file(
        1,
        `CREATE TABLE t (id INT PRIMARY KEY, owner INT, FOREIGN KEY (owner) REFERENCES ${auth}.users (id));\nINSERT INTO t (id) VALUES (1)`,
      ),
    ];
    const sql = await compact(prefix, replay.target, externals);
    assert.doesNotMatch(sql, /CREATE DATABASE/);
    assert.match(sql, /INSERT INTO t \(id, `owner`\) VALUES \(1, NULL\);/);

    const writing = [...prefix, file(2, `INSERT INTO ${auth}.users VALUES (1)`)];
    const refused = `Cannot compact migrations 1 to 2: a baseline cannot write:\nunsupported write to external table ${auth}.users (migration 2)`;
    assert.equal(await failure(writing, replay.target, externals), refused);
    // A replay server that holds the table is not written.
    await client.query(`CREATE DATABASE ${auth}`);
    await client.query(`CREATE TABLE ${auth}.users (id INT NOT NULL PRIMARY KEY)`);
    assert.equal(await failure(writing, replay.target, externals), refused);
    assert.deepEqual(await rowsOf(client, `SELECT * FROM ${auth}.users`), []);
  });
});

native("compact refuses an AUTO_INCREMENT column that holds 0", async () => {
  await withScratch(async ({ replay }) => {
    const prefix = [
      file(
        1,
        "CREATE TABLE t (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, a INT);\nINSERT INTO t VALUES (1, 1);\nUPDATE t SET id = 0",
      ),
    ];
    assert.equal(
      await failure(prefix, replay.target),
      "Cannot compact migrations 1 to 1: a baseline cannot write:\nunsupported rows t (AUTO_INCREMENT column id holds 0, which MySQL replaces by a new number)",
    );
  });
});

native("compact reports a statement that the replay server refuses", async () => {
  await withScratch(async ({ replay }) => {
    const message = await failure(
      [
        file(
          1,
          "CREATE TABLE t (a INT);\nINSERT INTO t VALUES (1);\nALTER TABLE t ADD PRIMARY KEY (a);\nINSERT INTO t VALUES (1)",
        ),
      ],
      replay.target,
    );
    assert.match(
      message,
      /^Replay of migration 1 failed at statement 4 of 4 .*Nothing was written\.$/,
    );
  });
});

test("compact needs a replay database", async () => {
  assert.equal(
    await failure([file(1, "CREATE TABLE t (a INT)")]),
    "MySQL compaction replays migrations in a database: pass --replay-database with an empty database on a MySQL 8.4 server",
  );
});

test("compact reports what the static replay refuses before connecting", async () => {
  assert.match(
    await failure(
      [file(1, "CREATE TABLE t (a INT)"), file(2, "DROP TABLE none")],
      "mysql://nobody@localhost:1/none",
    ),
    /^Cannot compact migrations 1 to 2: migration 2: .*none.*\nNothing was written\.$/,
  );
});
