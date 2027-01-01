// The baselines of ADR 0065 Decision 12.6, shared by `baseline.test.ts`, which pins their scripts,
// and the native checks, which `tests/native.test.ts` registers so that they share one server
// process. The session settings are the driver's.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type { Connection, RowDataPacket } from "mysql2/promise";

import { baselineMigration } from "../../src/index.ts";
import type { Expression, TableRows } from "../../src/index.ts";
import { refusal, setDriverSession } from "./foundations.ts";
import { modelOf, scriptStatements } from "./migrations.ts";
import type { NativeServer } from "./server.ts";

export const text = (value: string): Expression => ({ _tag: "StringLiteral", value });

const number = (value: string): Expression => ({ _tag: "NumericLiteral", value });

const nothing: Expression = { _tag: "NullLiteral" };

/** The rows of the table `[database.]name`. */
export const rowsOf = (
  table: string,
  columns: readonly string[],
  ...values: readonly (readonly Expression[])[]
): TableRows => {
  const [name, schema] = table.split(".").reverse() as [string, string?];
  return { columns, table: schema === undefined ? { name } : { name, schema }, values };
};

interface BaselineCase {
  readonly name: string;
  readonly rows: readonly TableRows[];
  readonly schema: string;
  /** The statements of the script, after its first line. */
  readonly script: readonly string[];
}

export const baselineCases: readonly BaselineCase[] = [
  {
    name: "writes a parent before its child, then the foreign key and the view",
    rows: [
      rowsOf("child", ["id", "p"], [number("1"), number("1")]),
      rowsOf("parent", ["id"], [number("1")]),
    ],
    schema: `CREATE TABLE child (id INT PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES parent (id));
      CREATE TABLE parent (id INT PRIMARY KEY);
      CREATE VIEW v AS SELECT id FROM child`,
    script: [
      "CREATE TABLE parent (id INT NOT NULL, PRIMARY KEY (id));",
      "CREATE TABLE child (id INT NOT NULL, p INT, PRIMARY KEY (id), INDEX p (p));",
      "INSERT INTO parent (id) VALUES (1);",
      "INSERT INTO child (id, p) VALUES (1, 1);",
      "ALTER TABLE child ADD CONSTRAINT child_ibfk_1 FOREIGN KEY (p) REFERENCES parent (id);",
      "CREATE VIEW v AS SELECT id FROM child;",
    ],
  },
  {
    name: "adds a self-reference after the rows",
    rows: [rowsOf("node", ["id", "up"], [number("1"), number("2")], [number("2"), nothing])],
    schema: "CREATE TABLE node (id INT PRIMARY KEY, up INT, FOREIGN KEY (up) REFERENCES node (id))",
    script: [
      "CREATE TABLE node (id INT NOT NULL, up INT, PRIMARY KEY (id), INDEX up (up));",
      "INSERT INTO node (id, up) VALUES (1, 2), (2, NULL);",
      "ALTER TABLE node ADD CONSTRAINT node_ibfk_1 FOREIGN KEY (up) REFERENCES node (id);",
    ],
  },
  {
    name: "adds the foreign keys of a cycle after the rows",
    rows: [
      rowsOf("a", ["id", "b"], [number("1"), number("1")]),
      rowsOf("b", ["id", "a"], [number("1"), number("1")]),
    ],
    schema: `CREATE TABLE a (id INT PRIMARY KEY, b INT, CONSTRAINT ab FOREIGN KEY (b) REFERENCES b (id));
      CREATE TABLE b (id INT PRIMARY KEY, a INT, CONSTRAINT ba FOREIGN KEY (a) REFERENCES a (id))`,
    script: [
      "CREATE TABLE b (id INT NOT NULL, a INT, PRIMARY KEY (id), INDEX ba (a));",
      "CREATE TABLE a (id INT NOT NULL, b INT, PRIMARY KEY (id), INDEX ab (b));",
      "INSERT INTO b (id, a) VALUES (1, 1);",
      "INSERT INTO a (id, b) VALUES (1, 1);",
      "ALTER TABLE b ADD CONSTRAINT ba FOREIGN KEY (a) REFERENCES a (id);",
      "ALTER TABLE a ADD CONSTRAINT ab FOREIGN KEY (b) REFERENCES b (id);",
    ],
  },
  {
    name: "adds column and table CHECKs after the rows, and keeps those of an empty table",
    rows: [rowsOf("t", ["a", "b"], [number("1"), number("2")])],
    schema: `CREATE TABLE t (a INT CHECK (a > 0), b INT CONSTRAINT bound CHECK (b < 9), CHECK (a < b));
      CREATE TABLE bare (a INT CHECK (a > 0))`,
    script: [
      "CREATE TABLE t (a INT, b INT);",
      "CREATE TABLE bare (a INT, CONSTRAINT bare_chk_1 CHECK (a > 0));",
      "INSERT INTO t (a, b) VALUES (1, 2);",
      "ALTER TABLE t ADD CONSTRAINT t_chk_1 CHECK (a > 0), ADD CONSTRAINT bound CHECK (b < 9), ADD CONSTRAINT t_chk_2 CHECK (a < b);",
    ],
  },
  {
    name: "writes a table of a declared database",
    rows: [rowsOf("app.t", ["id"], [number("1")])],
    schema: `CREATE DATABASE app CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
      CREATE TABLE app.t (id INT PRIMARY KEY, CHECK (id > 0))`,
    script: [
      "CREATE DATABASE app CHARACTER SET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;",
      "CREATE TABLE app.t (id INT NOT NULL, PRIMARY KEY (id)) CHARACTER SET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;",
      "INSERT INTO app.t (id) VALUES (1);",
      "ALTER TABLE app.t ADD CONSTRAINT t_chk_1 CHECK (id > 0);",
    ],
  },
];

export const registerBaselineChecks = (server: NativeServer, driverSqlMode: string): void => {
  const native = (name: string, body: () => Promise<void>): void => {
    test(`baseline: ${name}`, { skip: server.skip }, body);
  };

  /** `SHOW CREATE TABLE` of each table of `rows` after the script runs in a fresh database. */
  const definitions = (script: string, rows: readonly TableRows[]) =>
    server.withDatabase(async (client: Connection) => {
      await setDriverSession(client, driverSqlMode);
      for (const statement of scriptStatements(script)) {
        await client.query(statement);
      }
      const shown: string[] = [];
      for (const { table } of rows) {
        const [created] = await client.query<RowDataPacket[]>("SHOW CREATE TABLE ??", [
          table.schema === undefined ? table.name : `${table.schema}.${table.name}`,
        ]);
        shown.push(String(created[0]!["Create Table"]));
        if (table.schema !== undefined) {
          await client.query("DROP DATABASE ??", [table.schema]);
        }
      }
      return shown;
    });

  for (const { name, rows, schema } of baselineCases) {
    native(`a script with rows leaves the definitions of one without: ${name}`, async () => {
      const model = modelOf(schema);
      const write = (held: readonly TableRows[]) =>
        Effect.runPromise(baselineMigration(model, held));
      const withRows = await definitions(await write(rows), rows);
      // The same tables are read; the script without rows ignores the entries without values.
      const withoutRows = await definitions(await write([]), rows);
      assert.deepEqual(withRows, withoutRows);
    });
  }

  native("InnoDB refuses a self-referencing multi-row INSERT while the key exists", async () => {
    await server.withDatabase(async (client) => {
      await setDriverSession(client, driverSqlMode);
      await client.query(
        "CREATE TABLE node (id INT PRIMARY KEY, up INT, FOREIGN KEY (up) REFERENCES node (id))",
      );
      await refusal(
        client,
        "INSERT INTO node (id, up) VALUES (1, 2), (2, NULL)",
        "ER_NO_REFERENCED_ROW_2",
      );
    });
  });
};
