// How the pinned server runs each `ALTER TABLE` action and `CREATE INDEX` (ADR 0065 Decision 7,
// Precisions h to k): algorithm, table rebuild and lock, against the costs the dialect states.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { Effect } from "effect";
import mysql2 from "mysql2/promise";
import type { Connection, RowDataPacket } from "mysql2/promise";

import { document } from "@uncutsql/codec";

import { dialect, schema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import type { NativeServer } from "./server.ts";

interface Measured {
  readonly algorithm: "COPY" | "INPLACE" | "INSTANT";
  readonly lock: "NONE" | "SHARED";
  readonly rebuild: boolean;
}

const parent = `CREATE TABLE p (id INT PRIMARY KEY, k INT, UNIQUE KEY pk (k));`;
const columns = `id INT NOT NULL, a INT, b INT NOT NULL DEFAULT 0, s VARCHAR(20),
  l VARCHAR(63), e ENUM('x', 'y'), f SET('x', 'y'), g INT AS (a + 1) STORED,
  v INT AS (a + 2) VIRTUAL`;
const base = `${parent}
CREATE TABLE t (${columns}, PRIMARY KEY (id), KEY ia (a)) DEFAULT CHARACTER SET utf8mb4;`;
const rows = `INSERT INTO p VALUES (1, 1), (2, 2);
INSERT INTO t (id, a, b, s, l, e, f) VALUES (1, 1, 1, 'x', 'x', 'x', 'x'), (2, 2, 2, 'y', 'y', 'y', 'y')`;

interface Case {
  readonly name: string;
  readonly rows?: string;
  readonly schema?: string;
  readonly sql: string;
}

const members = (count: number) =>
  Array.from({ length: count }, (_, index) => `'m${index}'`).join(", ");

const on = (sql: string, name = sql): Case => ({ name, sql: `ALTER TABLE t ${sql}` });

/** `t` with the given columns beside `id`, holding two rows of their defaults. */
const own = (name: string, definitions: string, sql: string): Case => ({
  name,
  rows: "INSERT INTO t (id) VALUES (1), (2)",
  schema: `CREATE TABLE t (id INT PRIMARY KEY, ${definitions}) DEFAULT CHARACTER SET utf8mb4;`,
  sql: `ALTER TABLE t ${sql}`,
});

/** The base table with more elements, holding the base rows. */
const extended = (name: string, more: string, sql: string): Case => ({
  name,
  schema: `${parent}
CREATE TABLE t (${columns}, PRIMARY KEY (id), KEY ia (a), ${more}) DEFAULT CHARACTER SET utf8mb4;`,
  sql: `ALTER TABLE t ${sql}`,
});

/** `t` without a primary key, holding two rows. */
const noKey = (name: string, sql: string): Case => ({
  name,
  rows: "INSERT INTO t VALUES (1), (2)",
  schema: `CREATE TABLE t (a INT);`,
  sql: `ALTER TABLE t ${sql}`,
});

// Combinations, column kinds and type changes that the rules separate.
const combinations: readonly Case[] = [
  on("ALTER COLUMN b SET DEFAULT (a + 1)"),
  on("MODIFY COLUMN a INT DEFAULT (b + 1)"),
  on(
    "ADD COLUMN n INT AS (a * 2) VIRTUAL, CHANGE COLUMN s s2 VARCHAR(20)",
    "virtual add, CHANGE name",
  ),
  on("MODIFY COLUMN g INT", "MODIFY, stored to plain"),
  on("MODIFY COLUMN b INT AS (a) STORED", "MODIFY, plain to stored"),
  on("DROP COLUMN v, ADD COLUMN m INT"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL AFTER id, ADD INDEX ib (b)"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL FIRST, ADD COLUMN m INT"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL FIRST, DROP COLUMN s"),
  extended(
    "virtual add, DROP CHECK, ADD INDEX",
    "CONSTRAINT c9 CHECK (b > 0)",
    "ADD COLUMN n INT AS (a * 2) VIRTUAL, DROP CHECK c9, ADD INDEX ib (b)",
  ),
  {
    name: "ADD COLUMN PK one row",
    rows: "INSERT INTO t VALUES (1)",
    schema: "CREATE TABLE t (a INT);",
    sql: "ALTER TABLE t ADD COLUMN n INT PRIMARY KEY",
  },
  own(
    "ON UPDATE",
    "d DATETIME DEFAULT CURRENT_TIMESTAMP",
    "MODIFY COLUMN d DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP",
  ),
  own(
    "latin1 collation",
    "x VARCHAR(20) CHARACTER SET latin1",
    "MODIFY COLUMN x VARCHAR(20) CHARACTER SET latin1 COLLATE latin1_bin",
  ),
  own(
    "ENUM indexed collation",
    "x ENUM('a'), KEY ix (x)",
    "MODIFY COLUMN x ENUM('a') COLLATE utf8mb4_bin",
  ),
  own(
    "CHAR mb3 to mb4 across",
    "x CHAR(70) CHARACTER SET utf8mb3",
    "MODIFY COLUMN x CHAR(70) CHARACTER SET utf8mb4",
  ),
  own("SET 16 to 17", `x SET(${members(16)})`, `MODIFY COLUMN x SET(${members(17)})`),
  own("SET 24 to 25", `x SET(${members(24)})`, `MODIFY COLUMN x SET(${members(25)})`),
  own("SET 32 to 33", `x SET(${members(32)})`, `MODIFY COLUMN x SET(${members(33)})`),
  own("SET 40 to 41", `x SET(${members(40)})`, `MODIFY COLUMN x SET(${members(41)})`),
];

const cases: readonly Case[] = [
  on("ADD COLUMN n INT"),
  on("ADD COLUMN n INT FIRST"),
  on("ADD COLUMN n INT AFTER id"),
  on("ADD COLUMN n INT NOT NULL"),
  on("ADD COLUMN n INT DEFAULT 5"),
  on("ADD COLUMN n INT DEFAULT (a + 1)"),
  on("ADD COLUMN n DATETIME DEFAULT CURRENT_TIMESTAMP"),
  on("ADD COLUMN n INT AUTO_INCREMENT UNIQUE"),
  on("ADD COLUMN n INT AS (a * 2) STORED"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL NOT NULL"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL AFTER id"),
  on("ADD COLUMN n INT UNIQUE"),
  on("ADD COLUMN n INT CHECK (n > 0)"),
  on("ADD COLUMN n INT DEFAULT (5)"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL AFTER v"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL FIRST"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL UNIQUE"),
  noKey("ADD COLUMN, AUTO_INCREMENT PRIMARY KEY", "ADD COLUMN n INT AUTO_INCREMENT PRIMARY KEY"),
  on("DROP PRIMARY KEY, ADD COLUMN n INT AUTO_INCREMENT PRIMARY KEY"),
  on("DROP COLUMN id"),
  own("DROP COLUMN, composite index", "x INT, y INT, KEY ix (x, y)", "DROP COLUMN y"),
  own("DROP INDEX, DROP COLUMN", "x INT, KEY ix (x)", "DROP INDEX ix, DROP COLUMN x"),
  noKey("ADD PRIMARY KEY, nullable", "ADD PRIMARY KEY (a)"),
  on("ADD UNIQUE KEY uv (v)"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL, ADD INDEX ib (b)"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL, ADD COLUMN m INT"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL, ADD COLUMN m INT AS (a * 3) VIRTUAL"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL, DROP COLUMN v"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL, RENAME COLUMN s TO s2"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL, ALTER COLUMN b SET DEFAULT 3"),
  on("ADD COLUMN n INT AS (a * 2) VIRTUAL, ADD INDEX ix (n)"),
  on("DROP COLUMN v, ADD INDEX ib (b)"),
  on("DROP COLUMN v, DROP COLUMN s"),
  on("MODIFY COLUMN v INT AS (a + 2) VIRTUAL FIRST, ADD INDEX ib (b)"),
  on("DROP COLUMN g, ADD INDEX ib (b)"),
  on("ALTER COLUMN b SET DEFAULT 3, ADD INDEX ib (b)"),
  on("MODIFY COLUMN e ENUM('x', 'y', 'z'), ADD INDEX ib (b)"),
  extended(
    "DROP CHECK, ADD INDEX",
    "CONSTRAINT c9 CHECK (b > 0)",
    "DROP CHECK c9, ADD INDEX ib (b)",
  ),
  extended(
    "DROP FOREIGN KEY, ADD INDEX",
    "CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (id)",
    "DROP FOREIGN KEY fk, ADD INDEX ib (b)",
  ),
  on("DEFAULT CHARACTER SET latin1, ADD INDEX ib (b)"),
  on("DEFAULT CHARACTER SET latin1, ADD COLUMN n INT"),
  on("RENAME INDEX ia TO ib, ADD COLUMN n INT"),
  on("DROP INDEX ia, ADD INDEX ib (b)"),
  on("MODIFY COLUMN s VARCHAR(40) NOT NULL"),
  on("MODIFY COLUMN e ENUM('x', 'y', 'z') NOT NULL"),
  on("MODIFY COLUMN s VARCHAR(40) COLLATE utf8mb4_bin"),
  own("MODIFY, VARBINARY longer", "x VARBINARY(10)", "MODIFY COLUMN x VARBINARY(20)"),
  own("MODIFY, CHAR longer", "x CHAR(10)", "MODIFY COLUMN x CHAR(20)"),
  own("MODIFY, DECIMAL precision", "x DECIMAL(5, 2)", "MODIFY COLUMN x DECIMAL(6, 2)"),
  own("MODIFY, DATETIME precision", "x DATETIME", "MODIFY COLUMN x DATETIME(3)"),
  own("MODIFY, BOOLEAN to TINYINT", "x BOOLEAN", "MODIFY COLUMN x TINYINT"),
  own("MODIFY, CHAR collation", "x CHAR(10)", "MODIFY COLUMN x CHAR(10) COLLATE utf8mb4_bin"),
  own("MODIFY, TEXT collation", "x TEXT", "MODIFY COLUMN x TEXT COLLATE utf8mb4_bin"),
  own("MODIFY, ENUM collation", "x ENUM('a')", "MODIFY COLUMN x ENUM('a') COLLATE utf8mb4_bin"),
  own(
    "MODIFY, utf8mb3 to utf8mb4",
    "x VARCHAR(20) CHARACTER SET utf8mb3",
    "MODIFY COLUMN x VARCHAR(20) CHARACTER SET utf8mb4",
  ),
  own(
    "MODIFY, ascii to utf8mb4",
    "x VARCHAR(20) CHARACTER SET ascii",
    "MODIFY COLUMN x VARCHAR(20) CHARACTER SET utf8mb4",
  ),
  own(
    "MODIFY, prefix-indexed collation",
    "x VARCHAR(20) NOT NULL DEFAULT '', KEY ix (x(4))",
    "MODIFY COLUMN x VARCHAR(20) COLLATE utf8mb4_bin NOT NULL DEFAULT ''",
  ),
  on("DROP COLUMN s"),
  own("DROP COLUMN, indexed", "x INT, KEY ix (x)", "DROP COLUMN x"),
  on("DROP COLUMN g", "DROP COLUMN, stored"),
  on("DROP COLUMN v", "DROP COLUMN, virtual"),
  on("RENAME COLUMN s TO s2"),
  on("CHANGE COLUMN s s2 VARCHAR(20)", "CHANGE, name only"),
  on("MODIFY COLUMN s VARCHAR(20)", "MODIFY, unchanged"),
  on("MODIFY COLUMN b INT NOT NULL DEFAULT 1", "MODIFY, default only"),
  on("MODIFY COLUMN a INT NOT NULL", "MODIFY, to NOT NULL"),
  on("MODIFY COLUMN b INT DEFAULT 0", "MODIFY, to nullable"),
  on("MODIFY COLUMN s VARCHAR(20) FIRST", "MODIFY, position"),
  on("MODIFY COLUMN g INT AS (a + 1) STORED FIRST", "MODIFY, stored position"),
  on("MODIFY COLUMN v INT AS (a + 2) VIRTUAL FIRST", "MODIFY, virtual position"),
  on("MODIFY COLUMN a BIGINT", "MODIFY, type"),
  on("MODIFY COLUMN b INT UNSIGNED NOT NULL DEFAULT 0", "MODIFY, signedness"),
  on("MODIFY COLUMN s VARCHAR(40)", "MODIFY, VARCHAR longer within 255 bytes"),
  on("MODIFY COLUMN l VARCHAR(64)", "MODIFY, VARCHAR across 255 bytes"),
  on("MODIFY COLUMN s VARCHAR(10)", "MODIFY, VARCHAR shorter"),
  own(
    "MODIFY, latin1 VARCHAR longer within 255 bytes",
    "x VARCHAR(200) CHARACTER SET latin1",
    "MODIFY COLUMN x VARCHAR(255) CHARACTER SET latin1",
  ),
  own(
    "MODIFY, latin1 VARCHAR across 255 bytes",
    "x VARCHAR(255) CHARACTER SET latin1",
    "MODIFY COLUMN x VARCHAR(256) CHARACTER SET latin1",
  ),
  own("MODIFY, VARCHAR longer past 255 bytes", "x VARCHAR(100)", "MODIFY COLUMN x VARCHAR(200)"),
  own("MODIFY, indexed VARCHAR longer", "x VARCHAR(20), KEY ix (x)", "MODIFY COLUMN x VARCHAR(40)"),
  on("MODIFY COLUMN s VARCHAR(20) CHARACTER SET latin1", "MODIFY, charset"),
  on("MODIFY COLUMN s VARCHAR(20) COLLATE utf8mb4_bin", "MODIFY, collation"),
  own(
    "MODIFY, indexed charset",
    "x VARCHAR(20), KEY ix (x)",
    "MODIFY COLUMN x VARCHAR(20) CHARACTER SET latin1",
  ),
  own(
    "MODIFY, indexed collation",
    "x VARCHAR(20), KEY ix (x)",
    "MODIFY COLUMN x VARCHAR(20) COLLATE utf8mb4_bin",
  ),
  on("MODIFY COLUMN e ENUM('x', 'y', 'z')", "MODIFY, ENUM append"),
  on("MODIFY COLUMN f SET('x', 'y', 'z')", "MODIFY, SET append"),
  own(
    "MODIFY, ENUM append across a storage size",
    `x ENUM(${members(255)})`,
    `MODIFY COLUMN x ENUM(${members(256)})`,
  ),
  own(
    "MODIFY, SET append across a storage size",
    `x SET(${members(8)})`,
    `MODIFY COLUMN x SET(${members(9)})`,
  ),
  own("MODIFY, ENUM removal", "x ENUM('x', 'y') DEFAULT 'x'", "MODIFY COLUMN x ENUM('x')"),
  on("MODIFY COLUMN e ENUM('y', 'x')", "MODIFY, ENUM reorder"),
  own("MODIFY, SET removal", "x SET('x', 'y') DEFAULT 'x'", "MODIFY COLUMN x SET('x')"),
  on("MODIFY COLUMN g INT AS (a + 3) STORED", "MODIFY, stored expression"),
  on("MODIFY COLUMN v INT AS (a + 3) VIRTUAL", "MODIFY, virtual expression"),
  own(
    "MODIFY, to AUTO_INCREMENT",
    "x INT NOT NULL DEFAULT 1, KEY ix (x)",
    "MODIFY COLUMN x INT NOT NULL AUTO_INCREMENT",
  ),
  own(
    "MODIFY, AUTO_INCREMENT removed",
    "x INT NOT NULL AUTO_INCREMENT, KEY ix (x)",
    "MODIFY COLUMN x INT NOT NULL",
  ),
  on("ALTER COLUMN b SET DEFAULT 3", "SET DEFAULT"),
  on("ALTER COLUMN b DROP DEFAULT", "DROP DEFAULT"),
  on("DEFAULT CHARACTER SET latin1"),
  on("DROP PRIMARY KEY"),
  {
    name: "ADD PRIMARY KEY",
    rows: "INSERT INTO t VALUES (1, 1), (2, 2)",
    schema: `CREATE TABLE t (id INT NOT NULL, a INT NOT NULL);`,
    sql: "ALTER TABLE t ADD PRIMARY KEY (id)",
  },
  on("DROP PRIMARY KEY, ADD PRIMARY KEY (b)"),
  on("ADD INDEX ib (b)"),
  on("ADD UNIQUE KEY ub (b)"),
  on("ADD INDEX fx ((a + 1))"),
  on("ADD UNIQUE KEY fx ((a + 1))"),
  on("ADD INDEX iv (v)"),
  on("DROP INDEX ia"),
  on("RENAME INDEX ia TO ib"),
  on("ADD CONSTRAINT c1 CHECK (b > 0)", "ADD CHECK"),
  extended("DROP CHECK", "CONSTRAINT c1 CHECK (b > 0)", "DROP CHECK c1"),
  on("ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (id)", "ADD FOREIGN KEY"),
  extended(
    "DROP FOREIGN KEY",
    "CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (id)",
    "DROP FOREIGN KEY fk",
  ),
  { name: "CREATE INDEX", sql: "CREATE INDEX ib ON t (b)" },
  { name: "CREATE UNIQUE INDEX", sql: "CREATE UNIQUE INDEX ub ON t (b)" },
  { name: "CREATE INDEX, functional", sql: "CREATE INDEX fx ON t ((a + 1))" },
  { name: "CREATE UNIQUE INDEX, functional", sql: "CREATE UNIQUE INDEX fx ON t ((a + 1))" },
  on("ADD COLUMN n INT, ADD INDEX ib (b)", "INSTANT with an index build"),
  on("DROP COLUMN s, ADD INDEX ib (b)", "rebuilding INSTANT with an index build"),
  on("RENAME COLUMN s TO s2, ADD INDEX ib (b)", "renaming with an index build"),
  on("ADD INDEX ib (b), MODIFY COLUMN a INT NOT NULL", "two INPLACE, one rebuilds"),
  on("MODIFY COLUMN s VARCHAR(40), ADD COLUMN n INT", "VARCHAR with INSTANT"),
  on("ADD COLUMN n INT, ADD CONSTRAINT c1 CHECK (b > 0)", "INSTANT with a copy"),
  extended(
    "DROP CHECK guard, MODIFY",
    "CONSTRAINT __uncutsql_guard_1 CHECK (a IS NULL OR a > 0)",
    "DROP CHECK __uncutsql_guard_1, MODIFY COLUMN a BIGINT",
  ),
  extended(
    "DROP CHECK guard, MODIFY default",
    "CONSTRAINT __uncutsql_guard_1 CHECK (b > 0)",
    "DROP CHECK __uncutsql_guard_1, MODIFY COLUMN b INT NOT NULL DEFAULT 1",
  ),
  extended(
    "DROP CHECK guard, DROP COLUMN",
    "CONSTRAINT __uncutsql_guard_1 CHECK (b > 0)",
    "DROP CHECK __uncutsql_guard_1, DROP COLUMN s",
  ),
];

/** A table whose foreign key has only the index the server generates for it. */
const referencing = (name: string, sql: string, constraint = "CONSTRAINT f", more = ""): Case => ({
  name,
  rows: "INSERT INTO p VALUES (1, 1); INSERT INTO t VALUES (1, 1, 1)",
  schema: `${parent}
CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT, ${constraint} FOREIGN KEY (b) REFERENCES p (id));
${more}`,
  sql,
});

const dropped = "ALTER TABLE t DROP FOREIGN KEY f;";

// The index generated for a foreign key: kept, renamed or replaced.
const generatedKeys: readonly Case[] = [
  referencing("generated, DROP FOREIGN KEY", "ALTER TABLE t DROP FOREIGN KEY f"),
  referencing("generated, RENAME INDEX", "ALTER TABLE t RENAME INDEX f TO z"),
  referencing(
    "generated, DROP FOREIGN KEY, ADD INDEX",
    "ALTER TABLE t DROP FOREIGN KEY f, ADD INDEX ib (a)",
  ),
  referencing("generated, ADD INDEX of its name", "ALTER TABLE t ADD INDEX f (b)"),
  referencing("generated, CREATE INDEX of its name", "CREATE INDEX f ON t (b)"),
  referencing("adopted, ADD INDEX", "ALTER TABLE t ADD INDEX f (b)", undefined, dropped),
  referencing("adopted, CREATE INDEX", "CREATE INDEX f ON t (b)", undefined, dropped),
  referencing("unnamed generated, ADD INDEX of its name", "ALTER TABLE t ADD INDEX b (b)", ""),
  referencing("unnamed generated, ADD UNIQUE", "ALTER TABLE t ADD UNIQUE KEY (b)", ""),
  referencing("unnamed generated, inline UNIQUE", "ALTER TABLE t MODIFY COLUMN b INT UNIQUE", ""),
  referencing(
    "unnamed generated, two keys",
    "ALTER TABLE t ADD UNIQUE KEY (b), ADD UNIQUE KEY (b)",
    "",
  ),
  referencing(
    "unnamed generated, named and unnamed keys",
    "ALTER TABLE t ADD UNIQUE KEY z (b), ADD UNIQUE KEY (b)",
    "",
  ),
  extended("ADD UNIQUE beside its like", "UNIQUE KEY b (b)", "ADD UNIQUE KEY (b)"),
];

interface Cost {
  /** The indexes built, of a table that is not rebuilt: every index of a rebuilt one is new. */
  readonly builds?: readonly string[];
  readonly lock: boolean;
  readonly rewrite: boolean;
}

/** What the dialect states for the statement of a case, over its schema. */
const statedCost = (item: Case): Cost => {
  const source = `${item.schema ?? base}\n${item.sql};`;
  const statements = Effect.runSync(document(schema, trivia).decode(source));
  const flow = Effect.runSync(dialect.toDataFlow!(statements)).at(-1)!;
  const costs = flow.costs ?? [];
  const rewrite = costs.some((cost) => cost._tag === "Rewrite");
  const builds = costs.flatMap((cost) => (cost._tag === "IndexBuild" ? [cost.index] : []));
  return {
    ...(rewrite ? {} : { builds: builds.toSorted() }),
    lock: costs.some((cost) => cost._tag === "Lock"),
    rewrite,
  };
};

/** The clauses from the least blocking; the last one that the server refuses leaves `COPY`. */
const attempts = [
  ["ALGORITHM=INSTANT", "INSTANT", "NONE"],
  ["ALGORITHM=INPLACE, LOCK=NONE", "INPLACE", "NONE"],
  ["ALGORITHM=INPLACE, LOCK=SHARED", "INPLACE", "SHARED"],
] as const;

/** ER_ALTER_OPERATION_NOT_SUPPORTED and ER_ALTER_OPERATION_NOT_SUPPORTED_REASON. */
const refusals: ReadonlySet<number> = new Set([1845, 1846]);

const withClause = (sql: string, clause: string): string =>
  sql.startsWith("CREATE") ? `${sql} ${clause.replace(",", "")}` : `${sql}, ${clause}`;

const execute = async (client: Connection, script: string): Promise<void> => {
  for (const statement of script.split(";").filter((item) => item.trim() !== "")) {
    await client.query(statement);
  }
};

/** A fresh `t` and `p` holding rows. */
const reset = async (client: Connection, item: Case): Promise<void> => {
  await client.query("SET SESSION foreign_key_checks = 0");
  await client.query("DROP TABLE IF EXISTS t, t2, p");
  await client.query("SET SESSION foreign_key_checks = 1");
  await execute(client, item.schema ?? base);
  await execute(client, item.rows ?? rows);
};

const tableId = async (client: Connection): Promise<string> => {
  const [found] = await client.query<RowDataPacket[]>(
    `SELECT TABLE_ID AS id FROM INFORMATION_SCHEMA.INNODB_TABLES
      WHERE NAME = CONCAT(DATABASE(), '/t')`,
  );
  return String(found[0]!["id"]);
};

/** The names of the indexes of `t` by their InnoDB id. */
const indexIds = async (client: Connection): Promise<ReadonlyMap<string, string>> => {
  const [found] = await client.query<RowDataPacket[]>(
    `SELECT i.INDEX_ID AS id, i.NAME AS name FROM INFORMATION_SCHEMA.INNODB_INDEXES i
      JOIN INFORMATION_SCHEMA.INNODB_TABLES t ON t.TABLE_ID = i.TABLE_ID
      WHERE t.NAME = CONCAT(DATABASE(), '/t')`,
  );
  return new Map(found.map((row) => [String(row["id"]), String(row["name"])]));
};

/** Whether `sql` rebuilds the table, and the indexes it adds to it. */
const applied = async (client: Connection, item: Case, sql: string) => {
  await reset(client, item);
  const before = await tableId(client);
  const had = await indexIds(client);
  await client.query(sql);
  const builds = [...(await indexIds(client))].flatMap(([id, name]) => (had.has(id) ? [] : [name]));
  return { builds: builds.toSorted(), rebuild: (await tableId(client)) !== before };
};

const measure = async (
  client: Connection,
  item: Case,
): Promise<Measured & { readonly builds: readonly string[] }> => {
  let found: Measured | undefined;
  for (const [clause, algorithm, lock] of attempts) {
    try {
      found = {
        algorithm,
        lock,
        rebuild: (await applied(client, item, withClause(item.sql, clause))).rebuild,
      };
      break;
    } catch (error) {
      if (!refusals.has((error as { readonly errno?: number }).errno ?? 0)) {
        throw error;
      }
    }
  }
  const unclaused = await applied(client, item, item.sql);
  found ??= { algorithm: "COPY", lock: "SHARED", rebuild: unclaused.rebuild };
  assert.equal(unclaused.rebuild, found.rebuild, `${item.name}: without a clause`);
  return { ...found, builds: unclaused.builds };
};

/** The metadata locks the statement of `connection` holds or waits for on `t` and `p`. */
const heldLocks = async (client: Connection, connection: number) => {
  const [found] = await client.query<RowDataPacket[]>(
    `SELECT l.OBJECT_NAME AS name, l.LOCK_TYPE AS type, l.LOCK_STATUS AS status
      FROM performance_schema.metadata_locks l
      JOIN performance_schema.threads h ON h.THREAD_ID = l.OWNER_THREAD_ID
      WHERE h.PROCESSLIST_ID = ? AND l.OBJECT_TYPE = 'TABLE'
        AND l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME IN ('t', 'p')
      ORDER BY l.OBJECT_NAME, l.LOCK_STATUS, l.LOCK_TYPE`,
    [connection],
  );
  return found.map((row) => `${row["name"]} ${row["status"]} ${row["type"]}`);
};

/** Two more connections to the database of `client`, the second bounded in what it waits for. */
const sessions = async (server: NativeServer, client: Connection) => {
  const [found] = await client.query<RowDataPacket[]>("SELECT DATABASE() AS name");
  const options = (await server.cluster()).connection(String(found[0]!["name"]));
  const other = await mysql2.createConnection(options);
  const writer = await mysql2.createConnection(options);
  await writer.query("SET SESSION lock_wait_timeout = 30");
  const [ids] = await writer.query<RowDataPacket[]>("SELECT CONNECTION_ID() AS id");
  return { id: Number(ids[0]!["id"]), other, writer };
};

/**
 * The locks `sql` holds once it waits for an exclusive lock behind a transaction that has read `t`
 * and `p`, and whether a write to `p` then waits too.
 */
const waitingLocks = async (
  server: NativeServer,
  client: Connection,
  sql: string,
  schema = base,
) => {
  await reset(client, { name: sql, schema, sql });
  const { id, other: reader, writer } = await sessions(server, client);
  try {
    await reader.query("BEGIN");
    await reader.query("SELECT * FROM t");
    await reader.query("SELECT * FROM p");
    const altering = writer.query(sql);
    altering.catch(() => undefined);
    let locks: readonly string[] = [];
    for (let attempt = 0; attempt < 200 && !locks.includes("t PENDING EXCLUSIVE"); attempt += 1) {
      await sleep(50);
      locks = await heldLocks(client, id);
    }
    await client.query("SET SESSION lock_wait_timeout = 1");
    const parentBlocked = await client.query("INSERT INTO p VALUES (9, 9)").then(
      () => false,
      (error: { readonly errno?: number }) => error.errno === 1205,
    );
    await reader.query("COMMIT");
    await altering;
    return { locks, parentBlocked };
  } finally {
    reader.destroy();
    writer.destroy();
  }
};

/** The locks `sql` is seen to hold on `t` while it works on many rows. */
const workingLocks = async (server: NativeServer, client: Connection, sql: string) => {
  await reset(client, { name: sql, sql });
  for (let doubling = 0; doubling < 16; doubling += 1) {
    await client.query(
      "INSERT INTO t (id, a, b) SELECT id + (SELECT MAX(id) FROM (SELECT id FROM t) m), a, b FROM t",
    );
  }
  const { id, other, writer } = await sessions(server, client);
  try {
    let done = false;
    const altering = writer.query(sql).finally(() => {
      done = true;
    });
    altering.catch(() => undefined);
    const seen = new Set<string>();
    while (!done) {
      for (const lock of await heldLocks(client, id)) {
        seen.add(lock);
      }
    }
    await altering;
    return seen;
  } finally {
    other.destroy();
    writer.destroy();
  }
};

export const registerOnlineDdlProbes = (server: NativeServer, driverSqlMode: string): void => {
  const native = (name: string, body: (client: Connection) => Promise<void>): void => {
    test(name, { skip: server.skip, timeout: 120_000 }, () =>
      server.withDatabase(async (client) => {
        await client.query(`SET SESSION sql_mode = '${driverSqlMode}'`);
        await body(client);
      }),
    );
  };

  native("MYF-08: the costs state the rebuild and lock of each statement", async (client) => {
    const found: Record<string, Cost> = {};
    const stated: Record<string, Cost> = {};
    for (const item of [...cases, ...combinations, ...generatedKeys]) {
      const measured = await measure(client, item);
      found[item.name] = {
        ...(measured.rebuild ? {} : { builds: measured.builds }),
        lock: measured.lock === "SHARED",
        rewrite: measured.rebuild,
      };
      stated[item.name] = statedCost(item);
    }
    assert.deepEqual(stated, found);
  });

  native("MYF-08: a statement that blocks writes holds SHARED_NO_WRITE", async (client) => {
    assert.deepEqual(await waitingLocks(server, client, "ALTER TABLE t MODIFY COLUMN a BIGINT"), {
      locks: ["t GRANTED SHARED_NO_WRITE", "t PENDING EXCLUSIVE"],
      parentBlocked: false,
    });
    // In place, without LOCK=NONE: the exclusive lock at the start comes first, so the lock is
    // read while the statement works.
    const inPlace = await workingLocks(
      server,
      client,
      "ALTER TABLE t ADD COLUMN n INT AUTO_INCREMENT UNIQUE",
    );
    assert.ok(inPlace.has("t GRANTED SHARED_NO_WRITE"), [...inPlace].join());
  });

  native("MYF-08: ADD FOREIGN KEY blocks writes to the referenced table", async (client) => {
    const add = "ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES p (id)";
    assert.deepEqual(await waitingLocks(server, client, add), {
      locks: [
        "p GRANTED SHARED_READ_ONLY",
        "p GRANTED SHARED_UPGRADABLE",
        "t GRANTED SHARED_NO_WRITE",
        "t PENDING EXCLUSIVE",
      ],
      parentBlocked: true,
    });
    // A copy of a table that already has the key takes no such lock on the parent.
    const copy = "ALTER TABLE t MODIFY COLUMN b BIGINT";
    const keyed = `${base}\nALTER TABLE t ADD CONSTRAINT fk0 FOREIGN KEY (a) REFERENCES p (id);`;
    assert.deepEqual(await waitingLocks(server, client, copy, keyed), {
      locks: ["p GRANTED SHARED_UPGRADABLE", "t GRANTED SHARED_NO_WRITE", "t PENDING EXCLUSIVE"],
      parentBlocked: false,
    });
  });
};
