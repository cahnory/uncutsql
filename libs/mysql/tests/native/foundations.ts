// MYF-01 engine facts (ADR 0065). Registered by `tests/native.test.ts` so that the package's
// native checks still share one server process. The SQL mode is the driver's `sessionSqlMode`:
// `native.test.ts` passes its ADR 0009 Decision 1 string, verbatim identical to the driver's.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";

import type { NativeServer } from "./server.ts";

interface Warning {
  readonly code: number;
  readonly level: string;
  readonly message: string;
}

const warningsOf = async (client: Connection): Promise<Warning[]> => {
  const [rows] = await client.query<RowDataPacket[]>("SHOW WARNINGS");
  return rows.map((row) => ({
    code: Number(row["Code"]),
    level: String(row["Level"]),
    message: String(row["Message"]),
  }));
};

/** The OK packet's status flags: 2 is autocommit alone, 3 adds SERVER_STATUS_IN_TRANS. */
const statusOf = async (client: Connection): Promise<number> => {
  const [result] = await client.query<ResultSetHeader>("DO 0");
  return result.serverStatus;
};

export const refusal = async (
  client: Connection,
  sql: string,
  code: string,
  errno?: number,
): Promise<void> => {
  await assert.rejects(client.query(sql), (error: Error) => {
    const mysqlError = error as Error & { readonly code?: string; readonly errno?: number };
    assert.equal(mysqlError.code, code, sql);
    if (errno !== undefined) {
      assert.equal(mysqlError.errno, errno, sql);
    }
    return true;
  });
};

export const setDriverSession = async (client: Connection, sqlMode: string): Promise<void> => {
  // The first three sessionStatements of libs/mysql-driver/src/connection.ts. The lock wait does
  // not affect these probes. sqlMode is native.test.ts's defaultSqlMode, the same ADR 0009 string
  // as the driver's sessionSqlMode.
  await client.query(`SET SESSION sql_mode = '${sqlMode}'`);
  await client.query("SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci");
  await client.query("SET SESSION foreign_key_checks = 1");
};

const note1265 = (column: string): Warning => ({
  code: 1265,
  level: "Note",
  message: `Data truncated for column '${column}' at row 1`,
});

export const registerFoundationProbes = (server: NativeServer, driverSqlMode: string): void => {
  const native = (name: string, body: () => Promise<void>): void => {
    test(name, { skip: server.skip }, body);
  };

  native("MYF-01: DROP CHECK and MODIFY combine atomically in one ALTER TABLE", async () => {
    await server.withDatabase(async (client) => {
      await client.query("CREATE TABLE t (c INT, CONSTRAINT g CHECK (c > 0))");
      await client.query("INSERT INTO t VALUES (1)");
      await client.query("ALTER TABLE t DROP CHECK g, MODIFY c BIGINT");
      const [combined] = await client.query<RowDataPacket[]>(
        `SELECT
          (SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 't' AND COLUMN_NAME = 'c') AS type,
          (SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
            WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 't'
              AND CONSTRAINT_NAME = 'g' AND CONSTRAINT_TYPE = 'CHECK') AS checks`,
      );
      assert.deepEqual(
        { checks: Number(combined[0]?.["checks"]), type: combined[0]?.["type"] },
        { checks: 0, type: "bigint" },
      );

      await client.query("CREATE TABLE atomic (c INT NULL, CONSTRAINT g_atomic CHECK (c > 0))");
      await client.query("INSERT INTO atomic VALUES (NULL)");
      await refusal(
        client,
        "ALTER TABLE atomic DROP CHECK g_atomic, MODIFY c INT NOT NULL",
        "ER_INVALID_USE_OF_NULL",
      );
      const [atomic] = await client.query<RowDataPacket[]>(
        `SELECT
          (SELECT IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'atomic' AND COLUMN_NAME = 'c') AS nullable,
          (SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
            WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'atomic'
              AND CONSTRAINT_NAME = 'g_atomic' AND CONSTRAINT_TYPE = 'CHECK') AS checks`,
      );
      assert.deepEqual(
        { checks: Number(atomic[0]?.["checks"]), nullable: atomic[0]?.["nullable"] },
        { checks: 1, nullable: "YES" },
      );
    });
  });

  native("MYF-01: AUTO_INCREMENT CHECK refusal probes", async () => {
    await server.withDatabase(async (client) => {
      for (const sql of [
        "CREATE TABLE ai_inline (id INT AUTO_INCREMENT PRIMARY KEY CHECK (id > 0))",
        "CREATE TABLE ai_table (id INT AUTO_INCREMENT PRIMARY KEY, CHECK (id > 0))",
        "CREATE TABLE ai_expression (id INT AUTO_INCREMENT PRIMARY KEY, v INT, CHECK (id + v > 0))",
      ]) {
        await refusal(client, sql, "ER_CHECK_CONSTRAINT_REFERS_AUTO_INCREMENT_COLUMN", 3818);
      }
      await client.query(
        "CREATE TABLE ai_other (id INT AUTO_INCREMENT PRIMARY KEY, v INT CHECK (v > 0))",
      );
      await refusal(
        client,
        "INSERT INTO ai_other (v) VALUES (-1)",
        "ER_CHECK_CONSTRAINT_VIOLATED",
        3819,
      );
    });
  });

  native("MYF-01: child-FK referential-action CHECK matrix", async () => {
    await server.withDatabase(async (client) => {
      await client.query("CREATE TABLE parent (id INT PRIMARY KEY)");
      const cases = [
        ["DELETE", "CASCADE", true],
        ["DELETE", "SET NULL", false],
        ["DELETE", "RESTRICT", true],
        ["DELETE", "NO ACTION", true],
        ["DELETE", "SET DEFAULT", false],
        ["UPDATE", "CASCADE", false],
        ["UPDATE", "SET NULL", false],
        ["UPDATE", "RESTRICT", true],
        ["UPDATE", "NO ACTION", true],
        ["UPDATE", "SET DEFAULT", false],
      ] as const;
      for (const [timing, action, accepted] of cases) {
        const suffix = `${timing.toLowerCase()}_${action.toLowerCase().replaceAll(" ", "_")}`;
        const table = `child_${suffix}`;
        const sql = `CREATE TABLE ${table} (
          pid INT NULL,
          CONSTRAINT ${table}_fk FOREIGN KEY (pid) REFERENCES parent (id) ON ${timing} ${action},
          CONSTRAINT ${table}_chk CHECK (pid > 0)
        )`;
        if (!accepted) {
          await refusal(
            client,
            sql,
            "ER_CHECK_CONSTRAINT_CLAUSE_USING_FK_REFER_ACTION_COLUMN",
            3823,
          );
          continue;
        }
        await client.query(sql);
        await refusal(
          client,
          `INSERT INTO ${table} VALUES (-1)`,
          "ER_CHECK_CONSTRAINT_VIOLATED",
          3819,
        );
        await client.query(`DROP TABLE ${table}`);
      }

      // Discriminating controls: the same actions that refuse a CHECK on the child column accept
      // checks on another child column and on the referenced parent column, and both are enforced.
      for (const [suffix, timing, action] of [
        ["delete_set_null", "DELETE", "SET NULL"],
        ["update_cascade", "UPDATE", "CASCADE"],
      ] as const) {
        const parentTable = `${suffix}_parent`;
        const childTable = `${suffix}_child`;
        await client.query(`CREATE TABLE ${parentTable} (id INT PRIMARY KEY CHECK (id > 0))`);
        await client.query(`CREATE TABLE ${childTable} (
          pid INT NULL,
          other INT,
          CONSTRAINT ${suffix}_fk FOREIGN KEY (pid) REFERENCES ${parentTable} (id) ON ${timing} ${action},
          CONSTRAINT ${suffix}_other_chk CHECK (other > 0)
        )`);
        await client.query(`INSERT INTO ${parentTable} VALUES (1)`);
        await refusal(
          client,
          `INSERT INTO ${childTable} VALUES (1, -1)`,
          "ER_CHECK_CONSTRAINT_VIOLATED",
          3819,
        );
        await refusal(
          client,
          `INSERT INTO ${parentTable} VALUES (-1)`,
          "ER_CHECK_CONSTRAINT_VIOLATED",
          3819,
        );
      }
    });
  });

  native("MYF-01: CREATE and DROP TEMPORARY TABLE do not commit an open transaction", async () => {
    await server.withDatabase(async (client) => {
      assert.equal(await statusOf(client), 2);
      await client.query("CREATE TABLE tx_create (v INT)");
      await client.query("START TRANSACTION");
      await client.query("INSERT INTO tx_create VALUES (1)");
      await client.query("CREATE TEMPORARY TABLE tx_temporary_create (v INT)");
      assert.equal(await statusOf(client), 3);
      await client.query("INSERT INTO tx_create VALUES (2)");
      await client.query("ROLLBACK");
      assert.deepEqual(await warningsOf(client), [
        {
          code: 1751,
          level: "Warning",
          message: "The creation of some temporary tables could not be rolled back.",
        },
      ]);
      const [created] = await client.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS count FROM tx_create",
      );
      assert.equal(Number(created[0]?.["count"]), 0);

      await client.query("CREATE TABLE tx_drop (v INT)");
      await client.query("CREATE TEMPORARY TABLE tx_temporary_drop (v INT)");
      await client.query("START TRANSACTION");
      await client.query("INSERT INTO tx_drop VALUES (1)");
      await client.query("DROP TEMPORARY TABLE tx_temporary_drop");
      assert.equal(await statusOf(client), 3);
      await client.query("INSERT INTO tx_drop VALUES (2)");
      await client.query("ROLLBACK");
      assert.deepEqual(await warningsOf(client), [
        {
          code: 1752,
          level: "Warning",
          message:
            "Some temporary tables were dropped, but these operations could not be rolled back.",
        },
      ]);
      const [dropped] = await client.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS count FROM tx_drop",
      );
      assert.equal(Number(dropped[0]?.["count"]), 0);
      assert.equal(await statusOf(client), 2);
    });
  });

  native("MYF-01: TRUNCATE commits an open transaction", async () => {
    await server.withDatabase(async (client) => {
      await client.query("CREATE TABLE tx_truncate (v INT)");
      await client.query("CREATE TABLE tx_truncate_other (v INT)");
      await client.query("START TRANSACTION");
      await client.query("INSERT INTO tx_truncate VALUES (1)");
      await client.query("TRUNCATE TABLE tx_truncate_other");
      assert.equal(await statusOf(client), 2);
      await client.query("ROLLBACK");
      const [rows] = await client.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS count FROM tx_truncate",
      );
      assert.equal(Number(rows[0]?.["count"]), 1);
    });
  });

  native("MYF-01: single-table UPDATE reads earlier SET assignments left to right", async () => {
    await server.withDatabase(async (client) => {
      await client.query("CREATE TABLE update_probe (a INT, b INT)");
      await client.query("INSERT INTO update_probe VALUES (1, 2)");
      await client.query("UPDATE update_probe SET a = b, b = a");
      const [swapped] = await client.query<RowDataPacket[]>("SELECT a, b FROM update_probe");
      assert.deepEqual(
        swapped.map((row) => [Number(row["a"]), Number(row["b"])]),
        [[2, 2]],
      );
      await client.query("UPDATE update_probe SET a = 1, b = 10");
      await client.query("UPDATE update_probe SET a = a + 1, b = a + 1");
      const [sequential] = await client.query<RowDataPacket[]>("SELECT a, b FROM update_probe");
      assert.deepEqual(
        sequential.map((row) => [Number(row["a"]), Number(row["b"])]),
        [[2, 3]],
      );
    });
  });

  native("MYF-01: strict-session writes distinguish noted and silent conversions", async () => {
    await server.withDatabase(async (client) => {
      await setDriverSession(client, driverSqlMode);

      await client.query("CREATE TABLE conv_decimal (v DECIMAL(5,2))");
      await client.query("INSERT INTO conv_decimal VALUES (1.235)");
      assert.deepEqual(await warningsOf(client), [note1265("v")]);
      await refusal(
        client,
        "INSERT INTO conv_decimal VALUES (999.995)",
        "ER_WARN_DATA_OUT_OF_RANGE",
      );
      const [decimal] = await client.query<RowDataPacket[]>(
        "SELECT CAST(v AS CHAR) AS value FROM conv_decimal",
      );
      assert.equal(decimal[0]?.["value"], "1.24");

      await client.query("CREATE TABLE conv_datetime (id INT PRIMARY KEY, v DATETIME(0))");
      await client.query(
        `INSERT INTO conv_datetime (id, v) VALUES
          (1, '2024-01-01 12:00:00.4'),
          (2, '2024-01-01 12:00:00.5'),
          (3, '2024-01-01 12:00:00.6')`,
      );
      assert.deepEqual(await warningsOf(client), []);
      await client.query("CREATE TABLE conv_time (id INT PRIMARY KEY, v TIME(0))");
      await client.query(
        "INSERT INTO conv_time (id, v) VALUES (1, '12:00:00.4'), (2, '12:00:00.5'), (3, '12:00:00.6')",
      );
      assert.deepEqual(await warningsOf(client), []);
      const [temporal] = await client.query<RowDataPacket[]>(
        `SELECT
          (SELECT GROUP_CONCAT(CAST(v AS CHAR) ORDER BY id SEPARATOR ',') FROM conv_datetime) AS datetimeValue,
          (SELECT GROUP_CONCAT(CAST(v AS CHAR) ORDER BY id SEPARATOR ',') FROM conv_time) AS timeValue`,
      );
      assert.deepEqual(
        { datetime: temporal[0]?.["datetimeValue"], time: temporal[0]?.["timeValue"] },
        {
          datetime: "2024-01-01 12:00:00,2024-01-01 12:00:01,2024-01-01 12:00:01",
          time: "12:00:00,12:00:01,12:00:01",
        },
      );

      // Halfway rounding depends on the source on the pinned build: an exact-value literal 2.5
      // becomes 3, while approximate FLOAT and DOUBLE sources 2.5 become 2 through INSERT ... SELECT.
      await client.query("CREATE TABLE conv_exact_integer (id INT PRIMARY KEY, v INT)");
      await client.query(
        "INSERT INTO conv_exact_integer (id, v) VALUES (1, 1.6), (2, 2.5), (3, -1.5)",
      );
      assert.deepEqual(await warningsOf(client), []);
      for (const type of ["FLOAT", "DOUBLE"]) {
        const source = `conv_${type.toLowerCase()}_source`;
        const target = `conv_${type.toLowerCase()}_integer`;
        await client.query(`CREATE TABLE ${source} (id INT PRIMARY KEY, v ${type})`);
        await client.query(`INSERT INTO ${source} (id, v) VALUES (1, 1.6), (2, 2.5), (3, -1.5)`);
        await client.query(`CREATE TABLE ${target} (id INT PRIMARY KEY, v INT)`);
        await client.query(`INSERT INTO ${target} (id, v) SELECT id, v FROM ${source}`);
        assert.deepEqual(await warningsOf(client), []);
      }
      const [integers] = await client.query<RowDataPacket[]>(
        `SELECT
          (SELECT GROUP_CONCAT(CAST(v AS CHAR) ORDER BY id SEPARATOR ',') FROM conv_exact_integer) AS exactValues,
          (SELECT GROUP_CONCAT(CAST(v AS CHAR) ORDER BY id SEPARATOR ',') FROM conv_float_integer) AS floatValues,
          (SELECT GROUP_CONCAT(CAST(v AS CHAR) ORDER BY id SEPARATOR ',') FROM conv_double_integer) AS doubleValues`,
      );
      assert.deepEqual(
        {
          double: integers[0]?.["doubleValues"],
          exact: integers[0]?.["exactValues"],
          float: integers[0]?.["floatValues"],
        },
        { double: "2,2,-2", exact: "2,3,-2", float: "2,2,-2" },
      );

      await client.query("CREATE TABLE conv_char (v CHAR(3))");
      await client.query("INSERT INTO conv_char VALUES ('abc  ')");
      assert.deepEqual(await warningsOf(client), []);
      await refusal(client, "INSERT INTO conv_char VALUES ('abcd')", "ER_DATA_TOO_LONG");
      await client.query("CREATE TABLE conv_varchar (v VARCHAR(5))");
      await client.query("INSERT INTO conv_varchar VALUES ('a  ')");
      assert.deepEqual(await warningsOf(client), []);
      await client.query("CREATE TABLE conv_varchar_cut (v VARCHAR(3))");
      await client.query("INSERT INTO conv_varchar_cut VALUES ('ab  ')");
      assert.deepEqual(await warningsOf(client), [note1265("v")]);
      const [strings] = await client.query<RowDataPacket[]>(
        `SELECT
          (SELECT CAST(v AS CHAR) FROM conv_char) AS charValue,
          (SELECT CHAR_LENGTH(v) FROM conv_char) AS charLength,
          (SELECT CAST(v AS CHAR) FROM conv_varchar) AS varcharValue,
          (SELECT CHAR_LENGTH(v) FROM conv_varchar) AS varcharLength,
          (SELECT CAST(v AS CHAR) FROM conv_varchar_cut) AS cutValue`,
      );
      assert.deepEqual(
        {
          charLength: Number(strings[0]?.["charLength"]),
          charValue: strings[0]?.["charValue"],
          cutValue: strings[0]?.["cutValue"],
          varcharLength: Number(strings[0]?.["varcharLength"]),
          varcharValue: strings[0]?.["varcharValue"],
        },
        {
          charLength: 3,
          charValue: "abc",
          cutValue: "ab ",
          varcharLength: 3,
          varcharValue: "a  ",
        },
      );
    });
  });

  native(
    "MYF-01: strict ALTER conversions keep their measured notes and stored values",
    async () => {
      await server.withDatabase(async (client) => {
        await setDriverSession(client, driverSqlMode);

        await client.query("CREATE TABLE alter_decimal (v DECIMAL(5,3))");
        await client.query("INSERT INTO alter_decimal VALUES (1.235)");
        await client.query("ALTER TABLE alter_decimal MODIFY v DECIMAL(5,2)");
        assert.deepEqual(await warningsOf(client), [note1265("v")]);

        await client.query("CREATE TABLE alter_datetime (id INT PRIMARY KEY, v DATETIME(3))");
        await client.query(
          `INSERT INTO alter_datetime (id, v) VALUES
            (1, '2024-01-01 12:00:00.400'),
            (2, '2024-01-01 12:00:00.500'),
            (3, '2024-01-01 12:00:00.600')`,
        );
        await client.query("ALTER TABLE alter_datetime MODIFY v DATETIME(0)");
        assert.deepEqual(await warningsOf(client), []);

        await client.query("CREATE TABLE alter_double (v DOUBLE)");
        await client.query("INSERT INTO alter_double VALUES (1.6)");
        await client.query("ALTER TABLE alter_double MODIFY v INT");
        assert.deepEqual(await warningsOf(client), []);

        await client.query("CREATE TABLE alter_float (v FLOAT)");
        await client.query("INSERT INTO alter_float VALUES (1.6)");
        await client.query("ALTER TABLE alter_float MODIFY v INT");
        assert.deepEqual(await warningsOf(client), []);

        await client.query("CREATE TABLE alter_char (v VARCHAR(5))");
        await client.query("INSERT INTO alter_char VALUES ('a  ')");
        await client.query("ALTER TABLE alter_char MODIFY v CHAR(5)");
        assert.deepEqual(await warningsOf(client), []);

        const [rows] = await client.query<RowDataPacket[]>(
          `SELECT
          (SELECT CAST(v AS CHAR) FROM alter_decimal) AS decimalValue,
          (SELECT GROUP_CONCAT(CAST(v AS CHAR) ORDER BY id SEPARATOR ',') FROM alter_datetime) AS datetimeValue,
          (SELECT CAST(v AS CHAR) FROM alter_double) AS doubleValue,
          (SELECT CAST(v AS CHAR) FROM alter_float) AS floatValue,
          (SELECT CAST(v AS CHAR) FROM alter_char) AS charValue,
          (SELECT CHAR_LENGTH(v) FROM alter_char) AS charLength`,
        );
        assert.deepEqual(
          {
            charLength: Number(rows[0]?.["charLength"]),
            charValue: rows[0]?.["charValue"],
            datetimeValue: rows[0]?.["datetimeValue"],
            decimalValue: rows[0]?.["decimalValue"],
            doubleValue: rows[0]?.["doubleValue"],
            floatValue: rows[0]?.["floatValue"],
          },
          {
            charLength: 1,
            charValue: "a",
            datetimeValue: "2024-01-01 12:00:00,2024-01-01 12:00:01,2024-01-01 12:00:01",
            decimalValue: "1.24",
            doubleValue: "2",
            floatValue: "2",
          },
        );
      });
    },
  );
};
