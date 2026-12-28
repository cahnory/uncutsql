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
 * The session state the setup leaves on `client`, named as the message of a disagreement needs it:
 * a prepared statement, a cursor or a transaction; undefined when it leaves none. The two views
 * are read before the savepoint check, which creates no row of its own.
 */
const leftState = async (client: pg.Client): Promise<string | undefined> => {
  if ((await client.query("SELECT 1 FROM pg_prepared_statements")).rowCount) {
    return "a prepared statement open";
  }
  if ((await client.query("SELECT 1 FROM pg_cursors")).rowCount) {
    return "a cursor open";
  }
  return (await inTransaction(client)) ? "a transaction open" : undefined;
};

/**
 * Compares the state a setup leaves with `oneDocument`; returns the message of a disagreement,
 * undefined when they agree. `left` is the state from `leftState`.
 */
export const oneDocumentMismatch = (
  left: string | undefined,
  oneDocument: boolean,
): string | undefined => {
  if ((left !== undefined) === oneDocument) {
    return undefined;
  }
  return left !== undefined
    ? `the setup leaves ${left} but oneDocument is not set`
    : "oneDocument is set but the setup leaves no transaction, prepared statement or cursor open";
};

/**
 * Runs the item's setup alone in a fresh database and compares the session state it leaves with
 * `oneDocument`; returns the message of a disagreement. A setup the engine refuses rejects. The
 * state queries take a snapshot, which would make a `SET TRANSACTION` probe that follows them
 * fail, so the probes never run this check: the same setup leaves the same state in each database.
 */
const checkSetupState = async (
  cluster: Cluster,
  admin: pg.Client,
  item: Item,
): Promise<string | undefined> => {
  await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${database} TEMPLATE template0`);
  const client = newClient(cluster, database);
  await client.connect();
  try {
    if (item.setup !== undefined) {
      await runStatements(client, item.setup);
    }
    const mismatch = oneDocumentMismatch(await leftState(client), item.oneDocument === true);
    // A setup that leaves a transaction open is rolled back before the subscriptions it committed
    // are dropped.
    await client.query("ROLLBACK");
    await dropSubscriptions(client);
    return mismatch;
  } finally {
    await client.end();
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  }
};

/**
 * Drops the subscriptions of the setup-alone database, from a session in it: a setup may commit
 * one with no cleanup (its probe drops it), and DROP DATABASE refuses a database that has one.
 */
const dropSubscriptions = async (client: pg.Client): Promise<void> => {
  const subscriptions = await client.query<{ subname: string }>(
    "SELECT subname FROM pg_subscription WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database())",
  );
  for (const { subname } of subscriptions.rows) {
    const name = client.escapeIdentifier(subname);
    // Without a slot name, the drop connects to no publisher.
    await client.query(`ALTER SUBSCRIPTION ${name} DISABLE`);
    await client.query(`ALTER SUBSCRIPTION ${name} SET (slot_name = NONE)`);
    await client.query(`DROP SUBSCRIPTION ${name}`);
  }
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
      if (item.setup !== undefined) {
        try {
          const mismatch = await checkSetupState(cluster, admin, item);
          if (mismatch !== undefined) {
            failures.push(`${section} / ${item.form}: setup: ${mismatch} (setup alone)`);
          }
        } catch (error) {
          failures.push(`${section} / ${item.form}: setup: ${message(error)} (setup alone)`);
        }
        // The setup's cluster-wide objects are removed before the probes run.
        if (item.cleanup !== undefined) {
          await runStatements(admin, item.cleanup).catch((error: unknown) => {
            failures.push(`${section} / ${item.form}: cleanup: ${message(error)}`);
          });
        }
      }
      if (item.skipNative !== undefined) {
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
          if (item.setup !== undefined) {
            await runStatements(client, item.setup);
          }
          step = "probe";
          await client.query(sql);
          if (rejection) {
            failures.push(
              `${section} / ${item.form}: the engine accepts the rejection probe in ${sql.trim()}`,
            );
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
