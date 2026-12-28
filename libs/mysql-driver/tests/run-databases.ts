// The databases of one native test run. Every name starts with a random per-run prefix, and the
// cleanup drops the databases carrying it and nothing else, so a run is safe on a shared server.
import { randomBytes } from "node:crypto";

import mysql from "mysql2/promise";

import { quoteName } from "@uncutsql/mysql/native-testing";
import type { Cluster } from "@uncutsql/mysql/native-testing";

export interface RunDatabases {
  /** Drops every database of `cluster` whose name starts with the prefix. */
  readonly drop: (cluster: Cluster) => Promise<void>;
  /** The database name of this run for `name`. */
  readonly named: (name: string) => string;
}

export const runDatabases = (): RunDatabases => {
  const prefix = `ut_${randomBytes(4).toString("hex")}_`;
  return {
    drop: async (cluster) => {
      const client = await mysql.createConnection(cluster.connection());
      try {
        const [rows] = await client.query(
          "SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA",
        );
        const names = (rows as { name: string }[])
          .map(({ name }) => name)
          .filter((name) => name.startsWith(prefix));
        // Foreign keys may cross the run's databases, in any drop order.
        await client.query("SET SESSION foreign_key_checks = 0");
        for (const name of names) {
          await client.query(`DROP DATABASE ${quoteName(name)}`);
        }
      } finally {
        await client.end();
      }
    },
    named: (name) => `${prefix}${name}`,
  };
};
