// MYF-03 N2: real CLI acceptance of two managed databases with an external foreign key, against
// native MySQL 8.4 (ADR 0010 Decision 8, ADR 0065 Decision 10.4 Option A). Raw SQL creates the
// external auth.users outside the generated migrations; real `generate` writes the v1/v2 chain
// for the managed databases app and audit, with app.child referencing auth.users and a separate
// connection database holding history and progress. The production dialect reports
// supportsExternals, so the entire scenario runs on it directly: no test-only capability wrapper
// exists anymore. `UNCUTSQL_MYSQL_URL` selects an external server and `UNCUTSQL_MYSQL=off` skips
// the native test.
//
// STATUS: the MYF-03 roadmap records the exact accepted revision and its native evidence. This
// revision runs entirely on the production dialect; this source comment makes no native-pass
// claim. Pure generate/verify mechanics are also proven by
// libs/cli/tests/generate-mysql-externals.test.ts and
// libs/cli/tests/apply-mysql-externals.test.ts. No threshold is asserted on the recorded catalog
// reads. Every subtest gates on its body's completion, so a failed prerequisite stops the scenario
// before later commands can overwrite the refused steps' evidence; the outer cleanup still runs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { dialect as mysqlDialect } from "@uncutsql/mysql";
import { nativeServer } from "@uncutsql/mysql/native-testing";

const server = nativeServer();
const cli = fileURLToPath(import.meta.resolve("@uncutsql/cli/bin"));
const mysqlUrl = import.meta.resolve("@uncutsql/mysql");

// The declared external, created by raw SQL outside the generated migrations, and the two real
// schemas: v1 with the managed foreign key, v2 without it, so migration 2 up drops the key and
// down re-adds it. The connection database is never declared; it holds history and progress only.
const preamble = `CREATE DATABASE app;
CREATE DATABASE audit;
`;
const declarations = `DECLARE EXTERNAL TABLE auth.users (id INT NOT NULL, email VARCHAR(10) NOT NULL, PRIMARY KEY (id), UNIQUE (email));
`;
const childFk = `CREATE TABLE app.child (id INT PRIMARY KEY, user_id INT NOT NULL, CONSTRAINT child_user_fk FOREIGN KEY (user_id) REFERENCES auth.users (id));
`;
const childNoFk = `CREATE TABLE app.child (id INT PRIMARY KEY, user_id INT NOT NULL);
`;
const event = `CREATE TABLE audit.event (id INT PRIMARY KEY);
`;
const v1 = `${preamble}${declarations}${childFk}${event}`;
const v2 = `${preamble}${declarations}${childNoFk}${event}`;

interface LockConstraint {
  readonly kind: string;
  readonly properties: { readonly columns?: readonly string[] };
}
interface LockTable {
  readonly columns: readonly { readonly key: string; readonly name: string }[];
  readonly constraints: readonly LockConstraint[];
  readonly identity: { readonly name: string; readonly schema?: string };
  readonly name: string;
}
interface LockFile {
  readonly database: {
    readonly externals?: { readonly tables?: readonly LockTable[] };
    readonly namespaces?: readonly { readonly name: string }[];
    readonly tables?: readonly LockTable[];
  };
  readonly dialect: string;
  readonly formatVersion: number;
  readonly lastMigrationId: number;
  readonly lastMigrationSha256: string;
}
interface SnapshotConstraint {
  readonly kind: string;
  readonly properties: {
    readonly columns?: readonly string[];
    readonly database?: string;
    readonly referencedColumns?: readonly string[];
    readonly table?: string;
  };
}
interface SnapshotTable {
  readonly constraints?: readonly SnapshotConstraint[];
  readonly identity: { readonly name: string; readonly schema?: string };
}
interface Snapshot {
  readonly externals?: unknown;
  readonly namespaces?: readonly { readonly name: string }[];
  readonly tables?: readonly SnapshotTable[];
}

const project = () => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-mysql-externals-"));
  // Package specifiers resolve from the configuration's directory, which is outside the
  // workspace here, so the configuration names the workspace packages by URL. The config always
  // selects the real production dialect module, which reports supportsExternals: no test-only
  // capability wrapper module exists anymore, so the entire scenario below runs unwrapped.
  writeFileSync(
    join(cwd, "uncutsql.config.json"),
    JSON.stringify({
      dialect: mysqlUrl,
      driver: import.meta.resolve("@uncutsql/mysql-driver"),
      experimentalDialect: "mysql",
      experimentalDriver: "mysql",
      managedSchemas: ["app", "audit"],
      schema: "schema.sql",
    }),
  );
  return cwd;
};

const run = (cwd: string, args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** Generated SQL with identifier quoting normalized away, as the pure generate test's flat(). */
const flat = (sql: string) => sql.replaceAll("`", "");
/**
 * Destination-aware rename controls, applied to the flattened SQL of every generated file: the
 * source-only auth-DDL regex cannot see a rename INTO auth. `renameTableDestination` covers
 * RENAME TABLE pairs whose destination is auth, single or multiple; `alterRenameDestination`
 * covers ALTER TABLE ... RENAME [TO] auth. Both were probed against the real generated files
 * (no false positives) and against positive external-destination examples (each fires).
 */
const renameTableDestination = /RENAME\s+TABLE\s+[^;]*\bTO\s+auth[.\s;,]/;
const alterRenameDestination = /ALTER\s+TABLE\s+[^;]*\bRENAME\s+(?:TO\s+)?auth[.\s;,]/;

test("the production mysql dialect reports supportsExternals", () => {
  assert.equal(mysqlDialect.supportsExternals, true);
});

test(
  "MYF-03 N2: two managed databases with an external foreign key, end to end",
  { skip: server.skip },
  async (t) => {
    await server.withDatabase(async (client) => {
      const rows = async (sql: string) =>
        (await client.query(sql))[0] as unknown as Record<string, unknown>[];
      const [current] = await rows("SELECT DATABASE() AS db");
      const connectionDb = String(current!["db"]);
      const target = await server.target(connectionDb);
      const cwd = project();
      const ok = (args: string[]) => {
        const result = run(cwd, args);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const fail = (args: string[]) => {
        const result = run(cwd, args);
        assert.equal(result.status, 1, result.stdout);
        return result.stderr;
      };
      const history = async () =>
        (await rows("SELECT id FROM `__uncutsql_migrations` ORDER BY id")).map((row) => row["id"]);
      /** Every history column, for before/after evidence around each refusal. */
      const historyRows = async () =>
        await rows(
          "SELECT id, sha256, dialect, format_version, database_json, catalog_json, server_version, applied_at FROM `__uncutsql_migrations` ORDER BY id",
        );
      /**
       * Progress rows, asserted immediately after each refusal rather than only at the end,
       * where a successful restore could clear the earlier evidence.
       */
      const progressRows = async () =>
        await rows(
          "SELECT id, direction, statements_done, statements_total FROM `__uncutsql_progress` ORDER BY id",
        );
      // The broad INFORMATION_SCHEMA.TABLES candidate read of the external check, recorded per
      // scenario with its row count and elapsed time. No threshold is asserted.
      const broadTables = async (label: string) => {
        const started = performance.now();
        const found = await rows(
          "SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine, CREATE_OPTIONS AS options FROM INFORMATION_SCHEMA.TABLES",
        );
        t.diagnostic(
          `${label}: broad INFORMATION_SCHEMA.TABLES read returned ${found.length} rows in ${(performance.now() - started).toFixed(1)} ms`,
        );
      };
      // SHOW CREATE TABLE plus the COLUMNS and STATISTICS rows of the external, mirroring the
      // check's own reads, to prove managed migrations never alter it.
      const externalSnapshot = async () => ({
        columns: await rows(
          "SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'auth' AND TABLE_NAME = 'users' ORDER BY ORDINAL_POSITION",
        ),
        create: await rows("SHOW CREATE TABLE auth.users"),
        statistics: await rows(
          "SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS position, COLUMN_NAME AS col, SUB_PART AS subPart, EXPRESSION AS expression FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = 'auth' AND TABLE_NAME = 'users' ORDER BY INDEX_NAME, SEQ_IN_INDEX",
        ),
      });
      const showTable = async (name: string) =>
        String((await rows(`SHOW CREATE TABLE ${name}`))[0]!["Create Table"]).replaceAll("`", "");
      const showChild = () => showTable("app.child");
      /** The managed state, for the no-managed-DDL evidence around each refusal. */
      const managedSnapshot = async () => ({
        child: await showTable("app.child"),
        event: await showTable("audit.event"),
        tables: (
          await rows(
            "SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA IN ('app', 'audit') ORDER BY TABLE_SCHEMA, TABLE_NAME",
          )
        ).map((row) => `${row["db"]}.${row["name"]}`),
      });
      /**
       * The unrelated external table's definition and rows, snapshotted before the no-op apply
       * and re-asserted after every later apply/down/up, so no managed run can alter it
       * unnoticed.
       */
      const unrelatedSnapshot = async () => ({
        create: await rows("SHOW CREATE TABLE auth.unrelated"),
        rows: await rows("SELECT id, note FROM auth.unrelated ORDER BY id"),
      });
      let unrelatedBefore: Awaited<ReturnType<typeof unrelatedSnapshot>> | undefined;
      /** The known-good auth.users snapshot captured after the email-index restoration. */
      let usersRestored: Awaited<ReturnType<typeof externalSnapshot>> | undefined;
      /**
       * Node's `t.test()` resolves void on this runtime, neither a boolean nor a rejection when
       * a subtest fails, so each step gates on its body's own completion: a failed prerequisite
       * stops the scenario here instead of cascading into later commands that would overwrite
       * the refused steps' evidence. The outer try/finally still removes the project directory
       * and withDatabase still drops every database.
       */
      const step = async (name: string, body: () => void | Promise<void>) => {
        let completed = false;
        await t.test(name, async () => {
          await body();
          completed = true;
        });
        assert.ok(completed, `cannot continue after the failed subtest: ${name}`);
      };
      try {
        // Raw SQL creates the external exactly as declared, outside the generated migrations.
        await client.query("CREATE DATABASE auth");
        await client.query(
          "CREATE TABLE auth.users (id INT NOT NULL, email VARCHAR(10) NOT NULL, PRIMARY KEY (id), UNIQUE (email))",
        );

        await step(
          "real production generate writes both managed databases and the lock declarations",
          () => {
            writeFileSync(join(cwd, "schema.sql"), v1);
            const first = run(cwd, ["generate", "--confirm-externals"]);
            assert.equal(first.status, 0, first.stderr);
            assert.match(first.stdout, /Generated migrations\/000001\.up\.sql/);
            writeFileSync(join(cwd, "schema.sql"), v2);
            const second = run(cwd, ["generate"]);
            assert.equal(second.status, 0, second.stderr);
            assert.match(second.stdout, /Generated migrations\/000002\.up\.sql/);

            const directory = join(cwd, "migrations");
            const lock = JSON.parse(
              readFileSync(join(directory, "uncutsql.lock.json"), "utf8"),
            ) as LockFile;
            assert.equal(lock.dialect, "mysql");
            assert.equal(lock.lastMigrationId, 2);
            // No reliance field is written at the lock's top level.
            assert.deepEqual(Object.keys(lock).sort(), [
              "database",
              "dialect",
              "formatVersion",
              "lastMigrationId",
              "lastMigrationSha256",
            ]);
            assert.deepEqual(
              (lock.database.namespaces ?? []).map((item) => item.name),
              ["app", "audit"],
            );
            assert.deepEqual(
              (lock.database.tables ?? []).map((table) => table.identity),
              [
                { name: "child", schema: "app" },
                { name: "event", schema: "audit" },
              ],
            );
            const [external] = lock.database.externals?.tables ?? [];
            assert.ok(external, "the lock declares auth.users");
            assert.deepEqual(external.identity, { name: "users", schema: "auth" });
            assert.deepEqual(
              external.columns.map((column) => column.key),
              ["id", "email"],
            );
            assert.deepEqual(
              external.constraints.map((constraint) => [
                constraint.kind,
                constraint.properties.columns,
              ]),
              [
                ["PrimaryKey", ["id"]],
                ["Unique", ["email"]],
              ],
            );

            const names = readdirSync(directory).sort();
            assert.deepEqual(names, [
              "000001.down.sql",
              "000001.up.sql",
              "000002.down.sql",
              "000002.up.sql",
              "uncutsql.lock.json",
            ]);
            // Every up/down file, with identifier quoting normalized away: no declaration, no
            // reliance field, no CREATE/ALTER/DROP/RENAME targeting auth or auth.users (the pure
            // generate test's auth-DDL rejection), and no rename INTO auth - single or multiple
            // RENAME TABLE pairs, and ALTER TABLE ... RENAME [TO] auth.
            for (const name of names) {
              if (!name.endsWith(".sql")) {
                continue;
              }
              const sql = flat(readFileSync(join(directory, name), "utf8"));
              assert.ok(!sql.includes("DECLARE EXTERNAL"), name);
              assert.doesNotMatch(
                sql,
                /(CREATE|ALTER|DROP|RENAME)\s+(DATABASE|TABLE|VIEW)\s+auth[.\s;,]/,
                name,
              );
              assert.doesNotMatch(sql, renameTableDestination, name);
              assert.doesNotMatch(sql, alterRenameDestination, name);
              assert.ok(!sql.includes("externals"), name);
            }
            // Discrimination controls: each destination-aware control fires on
            // external-destination SQL (single and multiple rename pairs, backtick-quoted, with
            // and without TO), while the loop above proves none fires on the real files.
            assert.match(flat("RENAME TABLE app.child TO auth.child;"), renameTableDestination);
            assert.match(
              flat("RENAME TABLE app.a TO app.b, app.c TO auth.event;"),
              renameTableDestination,
            );
            assert.match(
              flat("RENAME TABLE app.a TO auth.b, app.c TO app.d;"),
              renameTableDestination,
            );
            assert.match(
              flat("RENAME TABLE `app`.`child` TO `auth`.`child`;"),
              renameTableDestination,
            );
            assert.match(
              flat("ALTER TABLE app.child RENAME TO auth.child;"),
              alterRenameDestination,
            );
            assert.match(flat("ALTER TABLE app.child RENAME auth.child;"), alterRenameDestination);
            // ...and none fires on managed-only renames or on the managed foreign key.
            assert.doesNotMatch(
              flat("RENAME TABLE app.child TO app.child_new;"),
              renameTableDestination,
            );
            assert.doesNotMatch(
              flat("RENAME TABLE app.a TO app.b, app.c TO audit.event;"),
              renameTableDestination,
            );
            assert.doesNotMatch(
              flat("ALTER TABLE app.child RENAME TO app.child_new;"),
              alterRenameDestination,
            );
            assert.doesNotMatch(
              flat("ALTER TABLE audit.event RENAME TO audit.event2;"),
              alterRenameDestination,
            );
            assert.doesNotMatch(
              flat(
                "ALTER TABLE app.child ADD CONSTRAINT child_user_fk FOREIGN KEY (user_id) REFERENCES auth.users (id);",
              ),
              alterRenameDestination,
            );
            // Positive controls, so the hygiene above cannot pass on empty or useless SQL: both
            // managed databases and tables are generated, and the managed foreign key is
            // created, dropped and re-added, qualified to auth.users.
            const up1 = flat(readFileSync(join(directory, "000001.up.sql"), "utf8"));
            const up2 = flat(readFileSync(join(directory, "000002.up.sql"), "utf8"));
            const down2 = flat(readFileSync(join(directory, "000002.down.sql"), "utf8"));
            assert.ok(up1.includes("CREATE DATABASE app;"), up1);
            assert.ok(up1.includes("CREATE DATABASE audit;"), up1);
            assert.ok(up1.includes("CREATE TABLE app.child"), up1);
            assert.ok(up1.includes("CREATE TABLE audit.event"), up1);
            assert.ok(
              up1.includes(
                "CONSTRAINT child_user_fk FOREIGN KEY (user_id) REFERENCES auth.users (id)",
              ),
              up1,
            );
            assert.ok(up2.includes("ALTER TABLE app.child DROP FOREIGN KEY child_user_fk;"), up2);
            assert.ok(
              down2.includes(
                "ALTER TABLE app.child ADD CONSTRAINT child_user_fk FOREIGN KEY (user_id) REFERENCES auth.users (id);",
              ),
              down2,
            );
          },
        );

        await step(
          "production verify accepts the chain and fails on a removed declaration, column or ordered key",
          () => {
            const verified = run(cwd, ["verify"]);
            assert.equal(verified.status, 0, verified.stderr);
            assert.match(verified.stdout, /Verified 2 migration\(s\)\./);

            // Deliberate negative edits of the desired schema, separate from positive generation.
            const removals = [
              [
                "declaration",
                v2.replace(/DECLARE EXTERNAL TABLE[^\n]*\n/, ""),
                /000001\.up\.sql: statement 3: A foreign key of app\.child is in database auth, which no earlier CREATE DATABASE declares/,
              ],
              [
                "column",
                v2.replace("id INT NOT NULL, ", "").replace("PRIMARY KEY (id), ", ""),
                /000001\.up\.sql: statement 3: A foreign key of app\.child: id is not a column of auth\.users/,
              ],
              [
                "ordered key",
                v2.replace(", PRIMARY KEY (id)", ""),
                /000001\.up\.sql: statement 3: A foreign key of app\.child: table auth\.users has no primary key or unique index on \(id\)/,
              ],
            ] as const;
            for (const [name, sql, message] of removals) {
              writeFileSync(join(cwd, "schema.sql"), sql);
              const result = run(cwd, ["verify"]);
              assert.equal(result.status, 1, `${name} removal must fail verify`);
              assert.match(result.stderr, message);
            }
            writeFileSync(join(cwd, "schema.sql"), v2);
          },
        );

        await step(
          "fresh apply refuses an incompatible live id before any DDL or history",
          async () => {
            // Make the live id type incompatible with the declaration before the first apply.
            await client.query("ALTER TABLE auth.users MODIFY id BIGINT NOT NULL");
            const before = await externalSnapshot();
            await broadTables("before the refused fresh apply");
            const stderr = fail(["apply", target]);
            // Migration 1 attribution and the reliance window of the fresh locked preflight.
            assert.match(
              stderr,
              /External objects are not compatible with the migrations to apply; nothing was applied:/,
            );
            assert.match(
              stderr,
              /table auth\.users column id is bigint, declared int: needed by migration 1/,
            );
            assert.match(
              stderr,
              /Migrations relying on each external \(change one before the first or after the last\):/,
            );
            assert.match(stderr, /^ {2}table auth\.users: 1$/m);
            // No managed DDL and no history or progress creation.
            assert.deepEqual(
              await rows(
                "SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME IN ('app', 'audit')",
              ),
              [],
            );
            assert.deepEqual(
              await rows(
                `SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ${literal(connectionDb)} AND TABLE_NAME IN ('__uncutsql_migrations', '__uncutsql_progress')`,
              ),
              [],
            );
            assert.deepEqual(await externalSnapshot(), before);
            await broadTables("after the refused fresh apply");
          },
        );

        await step("compatible apply succeeds and never alters the external", async () => {
          await client.query("ALTER TABLE auth.users MODIFY id INT NOT NULL");
          const before = await externalSnapshot();
          assert.equal(ok(["apply", target]), "Applied 000001.up.sql, 000002.up.sql.\n");
          assert.deepEqual(await history(), [1, 2]);
          assert.deepEqual((await managedSnapshot()).tables, ["app.child", "audit.event"]);
          // At v2 the managed foreign key is dropped; the external is byte-identical.
          assert.doesNotMatch(await showChild(), /FOREIGN KEY/);
          assert.deepEqual(await externalSnapshot(), before);
          await broadTables("after the successful apply");
        });

        await step(
          "a no-op apply ignores an unrelated auth table and never touches it",
          async () => {
            await client.query(
              "CREATE TABLE auth.unrelated (id INT PRIMARY KEY, note VARCHAR(20))",
            );
            await client.query(
              "INSERT INTO auth.unrelated (id, note) VALUES (1, 'keep'), (2, 'me')",
            );
            // Known-good auth.users (verified identical across the successful apply) and the
            // unrelated table's definition and rows, both snapshotted before the no-op apply.
            const usersBefore = await externalSnapshot();
            unrelatedBefore = await unrelatedSnapshot();
            assert.equal(ok(["apply", target]), "Database is up to date.\n");
            assert.deepEqual(await history(), [1, 2]);
            assert.deepEqual(await externalSnapshot(), usersBefore);
            assert.deepEqual(await unrelatedSnapshot(), unrelatedBefore);
          },
        );

        await step("a changed declared but unused key fails the no-op recheck", async () => {
          // The declared UNIQUE (email) is relied on by no migration; only the lock declares it.
          const found = await rows(
            "SELECT INDEX_NAME AS name FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = 'auth' AND TABLE_NAME = 'users' AND NON_UNIQUE = 0 AND INDEX_NAME <> 'PRIMARY' AND COLUMN_NAME = 'email'",
          );
          const emailIndex = String(found[0]!["name"]);
          await client.query(`ALTER TABLE auth.users DROP INDEX \`${emailIndex}\``);
          // Evidence captured after the raw change and before the refusal, re-asserted
          // immediately after it and before any restorative command.
          const externalBefore = await externalSnapshot();
          const historyBefore = await historyRows();
          assert.deepEqual(
            historyBefore.map((row) => row["id"]),
            [1, 2],
          );
          const progressBefore = await progressRows();
          assert.deepEqual(progressBefore, []);
          const managedBefore = await managedSnapshot();
          const stderr = fail(["apply", target]);
          assert.match(
            stderr,
            /External objects are not compatible with the desired model; no further statement was run:/,
          );
          assert.match(
            stderr,
            /table auth\.users has no unique key on \(email\): declared in the lock; no migration to apply relies on it/,
          );
          // Unchanged history and progress rows, no managed DDL, the v2 child state (no foreign
          // key), the external exactly as the raw change left it, and the unrelated table
          // untouched.
          assert.deepEqual(await historyRows(), historyBefore);
          assert.deepEqual(await progressRows(), progressBefore);
          assert.deepEqual(await managedSnapshot(), managedBefore);
          assert.doesNotMatch(await showChild(), /FOREIGN KEY/);
          assert.deepEqual(await externalSnapshot(), externalBefore);
          assert.deepEqual(await unrelatedSnapshot(), unrelatedBefore);
          await client.query(`ALTER TABLE auth.users ADD UNIQUE INDEX \`${emailIndex}\` (email)`);
          // A NEW expected auth.users snapshot after the intentional restoration, compared after
          // this restore apply and again at the final JSON validation.
          usersRestored = await externalSnapshot();
          assert.equal(ok(["apply", target]), "Database is up to date.\n");
          assert.deepEqual(await externalSnapshot(), usersRestored);
          assert.deepEqual(await unrelatedSnapshot(), unrelatedBefore);
        });

        await step("down refuses a changed relied-on id, then down and up succeed", async () => {
          // At v2 no managed foreign key references auth.users, so the raw change is
          // unconstrained.
          await client.query("ALTER TABLE auth.users MODIFY id BIGINT NOT NULL");
          const externalBefore = await externalSnapshot();
          const historyBefore = await historyRows();
          assert.deepEqual(
            historyBefore.map((row) => row["id"]),
            [1, 2],
          );
          const progressBefore = await progressRows();
          assert.deepEqual(progressBefore, []);
          const managedBefore = await managedSnapshot();
          const stderr = fail(["down", target]);
          assert.match(
            stderr,
            /External objects are not compatible with the rollback of migration 2; no further statement was run:/,
          );
          assert.match(
            stderr,
            /table auth\.users column id is bigint, declared int: needed by the down script of migration 2/,
          );
          // Unchanged history and progress rows, no managed DDL, the v2 child state (the refused
          // down did not re-add the foreign key), the external as the raw change left it, and
          // the unrelated table untouched.
          assert.deepEqual(await historyRows(), historyBefore);
          assert.deepEqual(await progressRows(), progressBefore);
          assert.deepEqual(await managedSnapshot(), managedBefore);
          assert.doesNotMatch(await showChild(), /FOREIGN KEY/);
          assert.deepEqual(await externalSnapshot(), externalBefore);
          assert.deepEqual(await unrelatedSnapshot(), unrelatedBefore);

          await client.query("ALTER TABLE auth.users MODIFY id INT NOT NULL");
          const restored = await externalSnapshot();
          // The raw restore returns auth.users to the known-good snapshot captured after the
          // email-index restoration, before the managed down/up run.
          assert.deepEqual(restored, usersRestored);
          assert.equal(ok(["down", target]), "Rolled back 000002.down.sql.\n");
          assert.deepEqual(await history(), [1]);
          // The down script re-added the managed foreign key; the external is untouched.
          assert.match(
            await showChild(),
            /CONSTRAINT child_user_fk FOREIGN KEY \(user_id\) REFERENCES auth\.users \(id\)/,
          );
          assert.deepEqual(await externalSnapshot(), restored);
          assert.deepEqual(await unrelatedSnapshot(), unrelatedBefore);

          assert.equal(ok(["up", target]), "Applied 000002.up.sql.\n");
          assert.deepEqual(await history(), [1, 2]);
          assert.doesNotMatch(await showChild(), /FOREIGN KEY/);
          assert.deepEqual(await externalSnapshot(), restored);
          assert.deepEqual(await unrelatedSnapshot(), unrelatedBefore);
          await broadTables("after down and up");
        });

        await step(
          "history and progress JSON carry no external shapes but keep the managed foreign key",
          async () => {
            // auth.users still matches the known-good snapshot captured after the email-index
            // restoration, and the unrelated table survived every apply/down/up of the scenario.
            assert.deepEqual(await externalSnapshot(), usersRestored);
            assert.deepEqual(await unrelatedSnapshot(), unrelatedBefore);
            const stored = await rows(
              "SELECT id, database_json, catalog_json FROM `__uncutsql_migrations` ORDER BY id",
            );
            assert.deepEqual(
              stored.map((row) => row["id"]),
              [1, 2],
            );
            for (const row of stored) {
              const snapshot = JSON.parse(String(row["database_json"])) as Snapshot;
              const fingerprint = JSON.parse(String(row["catalog_json"])) as Record<string, string>;
              // No external declaration, auth namespace, auth table or auth fingerprint entry.
              assert.equal(snapshot.externals, undefined);
              assert.ok(!(snapshot.namespaces ?? []).some((item) => item.name === "auth"));
              assert.ok(!(snapshot.tables ?? []).some((table) => table.identity.schema === "auth"));
              assert.ok(Object.keys(fingerprint).every((key) => !key.includes("auth")));
            }
            // The managed foreign key to auth survives in the applied snapshot of migration 1,
            // with the referenced database, table and column the introspection read.
            const first = JSON.parse(String(stored[0]!["database_json"])) as Snapshot;
            const child = (first.tables ?? []).find(
              (table) => table.identity.schema === "app" && table.identity.name === "child",
            );
            assert.ok(child, "migration 1 applied app.child");
            const foreignKey = (child.constraints ?? []).find(
              (constraint) => constraint.kind === "ForeignKey",
            );
            assert.ok(foreignKey, "migration 1 applied the managed foreign key");
            assert.equal(foreignKey.properties.database, "auth");
            assert.equal(foreignKey.properties.table, "users");
            assert.deepEqual(foreignKey.properties.referencedColumns, ["id"]);
            assert.deepEqual(foreignKey.properties.columns, ["user_id"]);
            // Successful runs leave no progress row.
            assert.deepEqual(await rows("SELECT id FROM `__uncutsql_progress`"), []);
          },
        );
      } finally {
        // Files and locks go with the project directory; withDatabase drops auth, app, audit and
        // the connection database, and every connection closes with its process or client.
        rmSync(cwd, { force: true, recursive: true });
      }
    });
  },
);

test(
  "extract declares the external table, generate confirms it and apply accepts it",
  { skip: server.skip },
  async () => {
    await server.withDatabase(async (client) => {
      const [current] = (await client.query("SELECT DATABASE() AS db"))[0] as unknown as Record<
        string,
        unknown
      >[];
      const database = String(current!["db"]);
      const rebuilt = database + "_rebuilt";
      const vendor = database + "_vendor";
      const cwd = mkdtempSync(join(tmpdir(), "uncutsql-mysql-extract-"));
      writeFileSync(
        join(cwd, "uncutsql.config.json"),
        JSON.stringify({
          dialect: mysqlUrl,
          driver: import.meta.resolve("@uncutsql/mysql-driver"),
          experimentalDialect: "mysql",
          experimentalDriver: "mysql",
          schema: "schema",
        }),
      );
      const ok = (args: string[]) => {
        const result = run(cwd, args);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      try {
        await client.query("CREATE DATABASE " + vendor);
        await client.query("CREATE TABLE " + vendor + ".users (id INT NOT NULL, PRIMARY KEY (id))");
        await client.query(
          "CREATE TABLE orders (user_id INT, CONSTRAINT orders_user_fk FOREIGN KEY (user_id) REFERENCES " +
            vendor +
            ".users (id))",
        );

        const extracted = ok(["extract", await server.target(database), "schema"]);
        assert.match(extracted, /first generate from it needs --confirm-externals/);
        const written = readdirSync(join(cwd, "schema"), { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"));
        assert.ok(written.some((sql) => sql.startsWith("DECLARE EXTERNAL TABLE ")));
        assert.match(
          ok(["generate", "--confirm-externals"]),
          /Generated migrations\/000001\.up\.sql/,
        );

        await client.query("CREATE DATABASE " + rebuilt);
        ok(["apply", await server.target(rebuilt)]);
        const [tables] = await client.query("SHOW TABLES FROM " + rebuilt + " LIKE 'orders'");
        assert.equal((tables as unknown[]).length, 1);
      } finally {
        await client.query("DROP DATABASE IF EXISTS " + rebuilt);
        await client.query("DROP TABLE IF EXISTS orders");
        await client.query("DROP DATABASE IF EXISTS " + vendor);
        rmSync(cwd, { force: true, recursive: true });
      }
    });
  },
);
