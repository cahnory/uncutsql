// Native check of the PostgreSQL catalog: each probe runs in a fresh database created from
// template0, after its item's setup. A rejection probe must fail when run: the server checks most
// utility statements only then. Cleanup runs on the admin database, for cluster-wide objects.
// A setup and a cleanup run statement by statement in one session, split as the driver splits
// scripts; a probe is one query. Every connection allows in-place tablespaces.
import { Effect } from "effect";
import pg from "pg";

import { splitScript } from "@uncutsql/postgresql-driver";
import type { Cluster } from "@uncutsql/postgresql/native-testing";
import { resolveServerConfig, startEmbedded } from "@uncutsql/postgresql/native-testing";

import type { Catalog, Item } from "./catalog.ts";

const database = "uncutsql_syntax_probe";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const newClient = (cluster: Cluster, name: string) =>
  new pg.Client({ ...cluster.connection(name), options: "-c allow_in_place_tablespaces=on" });

/**
 * Runs each statement of `text` as its own query, so that none is in a transaction block unless
 * the text writes `BEGIN`. Stops at the first refusal, whose message names the statement.
 */
const runStatements = (client: pg.Client, text: string): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const { sql } of yield* splitScript(text)) {
        yield* Effect.tryPromise({
          catch: (error) => new Error(`${message(error)} in statement ${sql}`, { cause: error }),
          try: () => client.query(sql),
        });
      }
    }),
  );

interface NativeCheck {
  readonly failures: readonly string[];
  readonly server: string;
}

/**
 * Checks `catalog` on a throwaway embedded cluster. Some probes change cluster-wide state (ALTER
 * SYSTEM RESET ALL, ALTER ROLE CURRENT_USER), so they never run on UNCUTSQL_POSTGRES_URL: exits 1
 * when no embedded server is available.
 */
export const embeddedCheck = async (
  catalog: Catalog,
  progress: (done: number, total: number) => void,
): Promise<NativeCheck> => {
  const config = resolveServerConfig(process.env);
  if (config.kind !== "embedded") {
    process.stderr.write(
      `the PostgreSQL probes run only on the embedded server: ${config.kind === "off" ? config.reason : "unset UNCUTSQL_POSTGRES_URL"}\n`,
    );
    process.exit(1);
  }
  const cluster = await startEmbedded();
  try {
    return await postgresqlCheck(cluster, catalog, progress);
  } finally {
    await cluster.stop();
  }
};

/** Whether the session is inside a transaction block: SAVEPOINT is refused outside one. */
const inTransaction = async (client: pg.Client): Promise<boolean> => {
  try {
    await client.query("SAVEPOINT uncutsql_probe_check");
  } catch {
    return false;
  }
  await client.query("RELEASE SAVEPOINT uncutsql_probe_check");
  return true;
};

/**
 * Runs the item's setup on `client` and compares the open transaction with `openTransaction`;
 * returns the message of a disagreement. A setup the engine refuses rejects.
 */
const runSetup = async (client: pg.Client, item: Item): Promise<string | undefined> => {
  if (item.setup === undefined) {
    return undefined;
  }
  await runStatements(client, item.setup);
  const open = await inTransaction(client);
  if (open === (item.openTransaction === true)) {
    return undefined;
  }
  return open
    ? "the setup leaves a transaction open but openTransaction is not set"
    : "openTransaction is set but the setup leaves no transaction open";
};

/** Runs every probe that is not skipped; `progress` is called once per item. */
const postgresqlCheck = async (
  cluster: Cluster,
  catalog: Catalog,
  progress: (done: number, total: number) => void,
): Promise<NativeCheck> => {
  const admin = newClient(cluster, cluster.adminDatabase);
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
        // The probes stay skipped; the setup of such an item must still run alone.
        if (item.setup !== undefined) {
          await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
          await admin.query(`CREATE DATABASE ${database} TEMPLATE template0`);
          const client = newClient(cluster, database);
          await client.connect();
          try {
            const mismatch = await runSetup(client, item);
            if (mismatch !== undefined) {
              failures.push(`${section} / ${item.form}: setup: ${mismatch} (setup alone)`);
            }
          } catch (error) {
            failures.push(`${section} / ${item.form}: setup: ${message(error)} (setup alone)`);
          } finally {
            await client.end();
          }
          await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
          if (item.cleanup !== undefined) {
            await runStatements(admin, item.cleanup).catch((error: unknown) => {
              failures.push(`${section} / ${item.form}: cleanup: ${message(error)}`);
            });
          }
        }
        continue;
      }
      const statements = [
        ...item.probes.map((sql) => ({ rejection: false, sql })),
        ...(item.rejects ?? []).map((sql) => ({ rejection: true, sql })),
      ];
      for (const { rejection, sql } of statements) {
        await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
        await admin.query(`CREATE DATABASE ${database} TEMPLATE template0`);
        const client = newClient(cluster, database);
        await client.connect();
        let step = "setup";
        try {
          const mismatch = await runSetup(client, item);
          if (mismatch !== undefined) {
            failures.push(`${section} / ${item.form}: setup: ${mismatch} in ${sql.trim()}`);
          } else {
            step = "probe";
            await client.query(sql);
            if (rejection) {
              failures.push(
                `${section} / ${item.form}: the engine accepts the rejection probe in ${sql.trim()}`,
              );
            }
          }
        } catch (error) {
          // The error of a rejection probe itself is the expected refusal.
          if (!rejection || step === "setup") {
            failures.push(`${section} / ${item.form}: ${step}: ${message(error)} in ${sql.trim()}`);
          }
        } finally {
          await client.end();
        }
        if (item.cleanup !== undefined) {
          try {
            await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
            await runStatements(admin, item.cleanup);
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
