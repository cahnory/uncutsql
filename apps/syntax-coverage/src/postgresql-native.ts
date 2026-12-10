// Native check of the PostgreSQL catalog: each probe runs in a fresh database created from
// template0, after its item's setup. Cleanup runs on the admin database, for cluster-wide objects.
import pg from "pg";

import type { Cluster } from "@uncutsql/postgresql/native-testing";

import type { Catalog } from "./catalog.ts";

const database = "uncutsql_syntax_probe";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface NativeCheck {
  readonly failures: readonly string[];
  readonly server: string;
}

/** Runs every probe that is not skipped; `progress` is called once per item. */
export const postgresqlCheck = async (
  cluster: Cluster,
  catalog: Catalog,
  progress: (done: number, total: number) => void,
): Promise<NativeCheck> => {
  const admin = new pg.Client(cluster.connection(cluster.adminDatabase));
  await admin.connect();
  const failures: string[] = [];
  try {
    const version = await admin.query<{ server_version: string }>("SHOW server_version");
    const server = version.rows[0]?.server_version ?? "unknown";
    const items = catalog.sections.flatMap((section) =>
      section.items.map((item) => ({ item, section: section.title })),
    );
    let done = 0;
    for (const { item, section } of items) {
      progress(++done, items.length);
      if (item.skipNative !== undefined) {
        continue;
      }
      for (const probe of item.probes) {
        await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
        await admin.query(`CREATE DATABASE ${database} TEMPLATE template0`);
        const client = new pg.Client(cluster.connection(database));
        await client.connect();
        let step = "setup";
        try {
          if (item.setup !== undefined) {
            await client.query(item.setup);
          }
          step = "probe";
          await client.query(probe);
        } catch (error) {
          failures.push(`${section} / ${item.form}: ${step}: ${message(error)} in ${probe.trim()}`);
        } finally {
          await client.end();
        }
        if (item.cleanup !== undefined) {
          try {
            await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
            await admin.query(item.cleanup);
          } catch (error) {
            failures.push(`${section} / ${item.form}: cleanup: ${message(error)}`);
          }
        }
      }
    }
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    return { failures, server };
  } finally {
    await admin.end();
  }
};
