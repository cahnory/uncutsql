// Prepared statements (ADR 0075 Decision 6, PGS-04-3): what replay refuses of `PREPARE`, `EXECUTE`
// and `DEALLOCATE` is what PostgreSQL refuses, with its message, and the table of `CREATE TABLE …
// AS EXECUTE` is the engine's. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { refusalDisagreements } from "./session-settings.ts";
import { throughModel } from "./table-properties.ts";

/** The diagnostic code of each SQLSTATE these scripts get. */
const codes: Readonly<Record<string, string>> = {
  "0A000": "IncompatibleChange",
  "26000": "UndeclaredPreparedStatement",
  "42601": "IncompatibleChange",
  "42703": "IncompatibleChange",
  "42803": "IncompatibleChange",
  "42804": "IncompatibleChange",
  "42809": "WrongObjectKind",
  "42P02": "IncompatibleChange",
  "42P05": "DuplicatePreparedStatement",
  "42P20": "IncompatibleChange",
};

const table = "CREATE TABLE t (a integer, b text)";
const one = "PREPARE p (integer, varchar(3)) AS SELECT $1 AS x, $2 AS y";

/** Each script runs statement by statement; the engine's first error is replay's refusal. */
const scripts: readonly (readonly string[])[] = [
  ["PREPARE p AS SELECT 1", "PREPARE p AS SELECT 2"],
  ["EXECUTE p"],
  ["DEALLOCATE p"],
  [table, "CREATE TABLE r AS EXECUTE p"],
  ["PREPARE p AS SELECT 1", "DEALLOCATE ALL", "EXECUTE p"],
  ["DEALLOCATE ALL", "PREPARE p AS SELECT 1", "EXECUTE p"],
  [one, "EXECUTE p"],
  [one, "EXECUTE p(1)"],
  [one, "EXECUTE p(true, 'x')"],
  [one, "EXECUTE p(1, 'longer')"],
  [one, "EXECUTE p(1.5, 2)"],
  [one, "EXECUTE p($1, 'x')"],
  [one, "EXECUTE p((SELECT 1), 'x')"],
  [one, "EXECUTE p(a, 'x')"],
  [one, "EXECUTE p(count(*), 'x')"],
  [one, "EXECUTE p(rank() OVER (), 'x')"],
  [one, "EXECUTE p(generate_series(1, 2), 'x')"],
  ["PREPARE p AS SELECT $1 AND true, $2 = 1", "EXECUTE p(true, 2)"],
  [table, "PREPARE p AS DELETE FROM t", "CREATE TABLE r AS EXECUTE p"],
  ["BEGIN", "PREPARE p AS SELECT 1", "ROLLBACK", "EXECUTE p"],
  ["PREPARE p AS SELECT 1", "BEGIN", "DEALLOCATE p", "ROLLBACK", "EXECUTE p"],
  [
    "PREPARE p AS SELECT 1",
    "BEGIN",
    "SAVEPOINT s",
    "DEALLOCATE p",
    "ROLLBACK TO s",
    "EXECUTE p",
    "COMMIT",
  ],
  [table, "PREPARE p AS SELECT * FROM t", "ALTER TABLE t ADD COLUMN c integer", "EXECUTE p"],
  [table, "PREPARE p AS SELECT a FROM t", "ALTER TABLE t ADD COLUMN c integer", "EXECUTE p"],
  [
    table,
    "PREPARE p AS DELETE FROM t RETURNING *",
    "ALTER TABLE t ADD COLUMN c integer",
    "EXECUTE p",
  ],
  // `EXECUTE` reads the statement under the `search_path` there.
  [
    table,
    "CREATE SCHEMA o",
    "CREATE TABLE o.t (a text)",
    "SET search_path = o",
    "PREPARE p AS SELECT a FROM t",
    "SET search_path = public",
    "EXECUTE p",
  ],
  [
    "CREATE TABLE t (a integer)",
    "CREATE SCHEMA o",
    "CREATE TABLE o.t (a integer)",
    "PREPARE p AS DELETE FROM t",
    "SET search_path = o",
    "EXECUTE p",
    "DROP TABLE public.t",
  ],
];

/** The tables `CREATE TABLE … AS EXECUTE` creates, with and without parameters. */
const creations = `CREATE TABLE t (a integer, b character varying(5));
INSERT INTO t VALUES (1, 'one'), (2, 'two');
PREPARE p AS SELECT a, b FROM t;
CREATE TABLE r AS EXECUTE p;
PREPARE q (integer, numeric(4,1)) AS SELECT a, b, $1 AS c, $2 AS d FROM t WHERE a > $1;
CREATE TABLE s (x, y, z, w) AS EXECUTE q(1, 2.5);
CREATE TABLE u AS EXECUTE q(0, 3) WITH NO DATA;`;

export const preparedStatementTests = (native: Native, server: NativeServer): void => {
  native("the refusals of prepared statements are PostgreSQL's", async () => {
    assert.deepEqual(await refusalDisagreements(server, scripts, codes), []);
  });

  native("CREATE TABLE AS EXECUTE creates the model's table", () =>
    server.withDatabase(async (client) => {
      for (const statement of creations.split(";\n")) {
        await client.query(statement);
      }
      const direct = await catalogSnapshot(client);
      const written = await throughModel(creations);
      await server.withDatabase(async (other) => {
        await other.query(written);
        assert.deepEqual(await catalogSnapshot(other), direct, written);
      });
    }),
  );
};
