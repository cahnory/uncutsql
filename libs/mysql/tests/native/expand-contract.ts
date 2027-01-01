// Engine facts of expand, fill and contract (ADR 0065 Decision 8). Registered by
// `tests/native.test.ts` so that the package's native checks share one server process. The session
// settings are the driver's.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Connection, RowDataPacket } from "mysql2/promise";

import { refusal, setDriverSession } from "./foundations.ts";
import type { NativeServer } from "./server.ts";

/** The temporary name of ADR 0047 Decision 3. */
const old = (name: string): string => `__uncutsql_old_${name}`;

const rowsOf = async (client: Connection, sql: string): Promise<unknown[][]> => {
  const [rows] = await client.query<RowDataPacket[]>({ rowsAsArray: true, sql });
  return rows as unknown as unknown[][];
};

const run = async (client: Connection, ...statements: readonly string[]): Promise<void> => {
  for (const statement of statements) {
    await client.query(statement);
  }
};

const createTableOf = async (client: Connection, table: string): Promise<string> =>
  String((await rowsOf(client, `SHOW CREATE TABLE ${table}`))[0]![1]);

/** `[table, index, column]` of every key part, in index order. */
const keyParts = (client: Connection) =>
  rowsOf(
    client,
    `SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
  );

/** `[constraint, column, referenced table, referenced column]` of every foreign key. */
const foreignKeys = (client: Connection) =>
  rowsOf(
    client,
    `SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
      FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY CONSTRAINT_NAME`,
  );

/** The names of the `CHECK` and foreign-key constraints of `table`. */
const constraintsOf = async (client: Connection, table: string): Promise<string[]> =>
  (
    await rowsOf(
      client,
      `SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
        WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = '${table}'
          AND CONSTRAINT_TYPE IN ('CHECK', 'FOREIGN KEY')`,
    )
  )
    .map(([name]) => String(name))
    .sort();

export const registerExpandContractProbes = (server: NativeServer, driverSqlMode: string): void => {
  const native = (name: string, body: (client: Connection) => Promise<void>): void => {
    test(`expand and contract: ${name}`, { skip: server.skip }, async () => {
      await server.withDatabase(async (client) => {
        await setDriverSession(client, driverSqlMode);
        await body(client);
      });
    });
  };

  const referenced = [
    "CREATE TABLE parent (id INT PRIMARY KEY)",
    `CREATE TABLE t (x INT, c INT NOT NULL, PRIMARY KEY (c), KEY k (c, x), UNIQUE KEY u (c),
      CONSTRAINT fk FOREIGN KEY (c) REFERENCES parent (id))`,
    "CREATE TABLE child (tc INT, CONSTRAINT fk_child FOREIGN KEY (tc) REFERENCES t (c))",
  ];

  native("keys follow a column renamed before one takes its name", async (client) => {
    await run(
      client,
      ...referenced,
      `ALTER TABLE t RENAME COLUMN c TO ${old("c")}`,
      "ALTER TABLE t ADD COLUMN c INT AFTER x",
    );
    assert.deepEqual(await keyParts(client), [
      ["child", "fk_child", "tc"],
      ["parent", "PRIMARY", "id"],
      ["t", "k", old("c")],
      ["t", "k", "x"],
      ["t", "PRIMARY", old("c")],
      ["t", "u", old("c")],
    ]);
    assert.deepEqual(await foreignKeys(client), [
      ["fk", old("c"), "parent", "id"],
      ["fk_child", "tc", "t", old("c")],
    ]);
  });

  native("one statement gives the keys to the added column", async (client) => {
    const together = `ALTER TABLE t RENAME COLUMN c TO ${old("c")}, ADD COLUMN c INT AFTER x`;
    await run(client, ...referenced);
    // ER_DROP_INDEX_FK: the primary key would leave the column the foreign keys use.
    await refusal(client, together, "ER_DROP_INDEX_FK", 1553);
    await run(
      client,
      "DROP TABLE child, t",
      "CREATE TABLE t (x INT, c INT, KEY k (c, x), UNIQUE KEY u (c))",
      together,
    );
    assert.deepEqual(await keyParts(client), [
      ["parent", "PRIMARY", "id"],
      ["t", "k", "c"],
      ["t", "k", "x"],
      ["t", "u", "c"],
    ]);
  });

  native("a renaming statement rewrites what reads the column", async (client) => {
    const rename = `ALTER TABLE t RENAME COLUMN c TO ${old("c")}`;
    await run(
      client,
      `CREATE TABLE t (c INT, g INT AS (c + 1) STORED, v INT AS (c + 2) VIRTUAL,
        d INT DEFAULT (c + 3), KEY f ((c + 4)), CONSTRAINT ck CHECK (c > 0))`,
    );
    await refusal(client, rename, "ER_DEPENDENT_BY_CHECK_CONSTRAINT", 3959);
    await run(
      client,
      `${rename}, DROP CHECK ck,
        MODIFY g INT AS (${old("c")} + 1) STORED, MODIFY v INT AS (${old("c")} + 2) VIRTUAL,
        MODIFY d INT DEFAULT (${old("c")} + 3),
        DROP INDEX f, ADD INDEX f ((${old("c")} + 4))`,
    );
    const definition = await createTableOf(client, "t");
    for (const addition of [1, 2, 3, 4]) {
      assert.ok(definition.includes(`(\`${old("c")}\` + ${addition})`), definition);
    }
    assert.ok(!definition.includes("CHECK"), definition);
  });

  native("generated columns over a new column follow the fill and contract", async (client) => {
    const values = () => rowsOf(client, "SELECT g, v, ns, nv FROM t");
    await run(
      client,
      "CREATE TABLE t (c INT, g INT AS (c + 1) STORED, v INT AS (c + 2) VIRTUAL)",
      "INSERT INTO t (c) VALUES (1)",
      `ALTER TABLE t RENAME COLUMN c TO ${old("c")},
        MODIFY g INT AS (${old("c")} + 1) STORED, MODIFY v INT AS (${old("c")} + 2) VIRTUAL`,
      "ALTER TABLE t ADD COLUMN c BIGINT",
      "ALTER TABLE t ADD COLUMN ns INT AS (c * 2) STORED, ADD COLUMN nv INT AS (c * 3) VIRTUAL",
    );
    assert.deepEqual(await values(), [[2, 3, null, null]]);
    await run(client, `UPDATE t SET c = ${old("c")}`);
    assert.deepEqual(await values(), [[2, 3, 2, 3]]);
    await run(
      client,
      `ALTER TABLE t DROP COLUMN ${old("c")},
        MODIFY g INT AS (c + 1) STORED, MODIFY v INT AS (c + 2) VIRTUAL`,
    );
    assert.deepEqual(await values(), [[2, 3, 2, 3]]);
    const definition = await createTableOf(client, "t");
    assert.ok(!definition.includes(old("c")), definition);
  });

  native("one contract statement restricts the new column or changes nothing", async (client) => {
    await run(
      client,
      "CREATE TABLE t (x INT, c INT NOT NULL, PRIMARY KEY (c), KEY k (c, x), UNIQUE KEY u (c))",
      "INSERT INTO t VALUES (1, 1), (2, 2)",
      `ALTER TABLE t RENAME COLUMN c TO ${old("c")}`,
      "ALTER TABLE t ADD COLUMN c BIGINT AFTER x",
      `UPDATE t SET c = NULLIF(${old("c")}, 2)`,
    );
    const restrict = `DROP COLUMN ${old("c")}, MODIFY c BIGINT NOT NULL, ADD PRIMARY KEY (c),
      ADD KEY k (c, x), ADD UNIQUE KEY u (c), ADD CONSTRAINT ck CHECK (c > 0)`;
    const contract = `ALTER TABLE t DROP PRIMARY KEY, DROP INDEX k, ${restrict}`;
    const before = await createTableOf(client, "t");
    await refusal(client, contract, "WARN_DATA_TRUNCATED", 1265);
    assert.equal(await createTableOf(client, "t"), before);
    await run(client, `UPDATE t SET c = ${old("c")}`);
    // An index that keeps another column outlives the dropped one and holds its name.
    await refusal(client, `ALTER TABLE t DROP PRIMARY KEY, ${restrict}`, "ER_DUP_KEYNAME", 1061);
    await run(client, contract);
    assert.deepEqual(await keyParts(client), [
      ["t", "k", "c"],
      ["t", "k", "x"],
      ["t", "PRIMARY", "c"],
      ["t", "u", "c"],
    ]);
    assert.deepEqual(await constraintsOf(client, "t"), ["ck"]);
  });

  native("AUTO_INCREMENT numbers the NULL and 0 rows of the new column", async (client) => {
    const table = async () => {
      await run(
        client,
        "DROP TABLE IF EXISTS t",
        `CREATE TABLE t (i INT, ${old("c")} INT, c INT)`,
        "INSERT INTO t VALUES (1, 1, 7), (2, 2, NULL), (3, 3, 0)",
      );
    };
    const contract = `ALTER TABLE t DROP COLUMN ${old("c")},
      MODIFY c INT NOT NULL AUTO_INCREMENT, ADD PRIMARY KEY (c)`;
    const values = async () =>
      (await rowsOf(client, "SELECT c FROM t ORDER BY i")).map(([value]) => value);
    const counter = async () => / AUTO_INCREMENT=(\d+)/.exec(await createTableOf(client, "t"))?.[1];

    await table();
    await run(client, contract);
    assert.deepEqual(await values(), [7, 8, 9]);
    assert.equal(await counter(), "11");

    await table();
    const notNull = "ALTER TABLE t MODIFY c INT NOT NULL";
    await refusal(client, notNull, "ER_INVALID_USE_OF_NULL", 1138);
    await run(client, "UPDATE t SET c = 3 WHERE c IS NULL", notNull, contract);
    assert.deepEqual(await values(), [7, 3, 8]);
    assert.equal(await counter(), "11");

    // With no value to generate, the counter is the highest value plus one.
    await table();
    await run(client, "UPDATE t SET c = i WHERE c IS NULL OR c = 0", notNull, contract);
    assert.deepEqual(await values(), [7, 2, 3]);
    assert.equal(await counter(), "8");
  });

  native("a relaxed new table takes its other restrictions later", async (client) => {
    await run(
      client,
      "CREATE TABLE parent (id INT PRIMARY KEY)",
      "INSERT INTO parent VALUES (1)",
      // A key that is not unique is enough for AUTO_INCREMENT.
      "CREATE TABLE plain (id INT NOT NULL AUTO_INCREMENT, KEY (id))",
      "CREATE TABLE t (id INT NOT NULL AUTO_INCREMENT, a INT, b INT, PRIMARY KEY (id))",
      "INSERT INTO t (a, b) VALUES (1, 1)",
      `ALTER TABLE t MODIFY a INT NOT NULL, ADD UNIQUE KEY u (b), ADD CONSTRAINT ck CHECK (a > 0),
        ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES parent (id)`,
    );
    assert.deepEqual(await constraintsOf(client, "t"), ["ck", "fk"]);
  });

  native("RENAME TABLE rewrites derived names and leaves the name free", async (client) => {
    await run(
      client,
      "CREATE TABLE parent (id INT PRIMARY KEY)",
      `CREATE TABLE t (a INT CHECK (a > 0), b INT, FOREIGN KEY (b) REFERENCES parent (id),
        CONSTRAINT named CHECK (a < 9), CONSTRAINT t_own FOREIGN KEY (a) REFERENCES parent (id))`,
      "CREATE VIEW v AS SELECT a FROM t",
      `RENAME TABLE t TO ${old("t")}`,
    );
    assert.deepEqual(await constraintsOf(client, old("t")), [
      `${old("t")}_chk_1`,
      `${old("t")}_ibfk_1`,
      "named",
      "t_own",
    ]);
    await refusal(client, "SELECT * FROM v", "ER_VIEW_INVALID", 1356);
    await run(client, "CREATE VIEW t AS SELECT 1 AS a", "DROP VIEW t", "CREATE TABLE t (a INT)");
    // The view reads whatever holds the name.
    assert.deepEqual(await rowsOf(client, "SELECT * FROM v"), []);
  });

  native("RENAME TABLE refuses a derived name over 64 characters", async (client) => {
    await run(client, "CREATE TABLE parent (id INT PRIMARY KEY)");
    for (const [definition, longest] of [
      // 64 less the temporary prefix (15) and `_chk_1` (6) or `_ibfk_1` (7).
      ["a INT CHECK (a > 0)", 43],
      ["b INT, FOREIGN KEY (b) REFERENCES parent (id)", 42],
    ] as const) {
      const fits = "f".repeat(longest);
      const over = "o".repeat(longest + 1);
      await run(
        client,
        `CREATE TABLE ${fits} (${definition})`,
        `RENAME TABLE ${fits} TO ${old(fits)}`,
        `CREATE TABLE ${over} (${definition})`,
      );
      await refusal(client, `RENAME TABLE ${over} TO ${old(over)}`, "ER_TOO_LONG_IDENT", 1059);
      assert.ok((await createTableOf(client, over)).startsWith("CREATE TABLE"));
      await run(client, `DROP TABLE ${old(fits)}, ${over}`);
    }
  });

  native("DROP COLUMN drops the CHECKs that read it alone", async (client) => {
    await run(
      client,
      `CREATE TABLE t (i INT, ${old("c")} INT,
        CONSTRAINT __uncutsql_guard_1 CHECK (${old("c")} > 0),
        CONSTRAINT own CHECK (${old("c")} < 9), CONSTRAINT other CHECK (i > 0))`,
      `ALTER TABLE t DROP COLUMN ${old("c")}`,
    );
    assert.deepEqual(await constraintsOf(client, "t"), ["other"]);
    await run(client, "CREATE TABLE two (i INT, c INT, CONSTRAINT both_read CHECK (i < c))");
    await refusal(
      client,
      "ALTER TABLE two DROP COLUMN c",
      "ER_DEPENDENT_BY_CHECK_CONSTRAINT",
      3959,
    );
  });
};
