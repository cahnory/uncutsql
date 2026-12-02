// CLI end-to-end against native PostgreSQL 18.7 (ADR 0004, Decision 7). The same command sequence
// as `apply.test.ts`, with the PostgreSQL dialect and driver selected in `uncutsql.config.json`
// and a `postgresql://` URI target. `UNCUTSQL_POSTGRES_URL` selects an external server and
// `UNCUTSQL_POSTGRES=off` skips the file with its reason.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { nativeServer, pinnedVersionNum } from "@uncutsql/postgresql/native-testing";

const server = nativeServer();
const cli = fileURLToPath(import.meta.resolve("@uncutsql/cli/bin"));

const project = () => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-postgresql-"));
  // Package specifiers resolve from the configuration's directory, which is outside the
  // workspace here, so the configuration names the workspace packages by URL.
  writeFileSync(
    join(cwd, "uncutsql.config.json"),
    JSON.stringify({
      dialect: import.meta.resolve("@uncutsql/postgresql"),
      driver: import.meta.resolve("@uncutsql/postgresql-driver"),
    }),
  );
  return cwd;
};
const run = (cwd: string, args: string[], input = "") =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", input });

test("the native server is PostgreSQL 18.7", { skip: server.skip }, async () => {
  await server.withDatabase(async (client) => {
    const { rows } = await client.query("SELECT current_setting('server_version_num') AS v");
    assert.equal(rows[0].v, pinnedVersionNum);
  });
});

test(
  "CLI generates, applies, detects drift and rolls back PostgreSQL migrations",
  { skip: server.skip },
  async () => {
    const target = await server.cluster();
    await server.withDatabase(async (client) => {
      const url = target.url(client.database!);
      const cwd = project();
      const ok = (args: string[], input = "") => {
        const result = run(cwd, args, input);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const rows = async (sql: string) => (await client.query(sql)).rows;
      const history = async () =>
        (await rows('SELECT id FROM public."__uncutsql_migrations" ORDER BY id')).map(
          (row) => row.id,
        );
      try {
        ok(["generate", "-"], "CREATE TABLE t (id integer PRIMARY KEY, name text);");
        assert.equal(ok(["apply", url]), "Applied 000001.sql.\n");
        await client.query("INSERT INTO t VALUES (7, 'Ada')");

        ok(
          ["generate", "-"],
          "CREATE TABLE t (id integer PRIMARY KEY, name text UNIQUE, email text);",
        );
        const lockPath = join(cwd, "migrations", "uncutsql.lock.json");
        const lock = readFileSync(lockPath, "utf8");
        assert.equal(JSON.parse(lock).dialect, "postgresql");
        assert.equal(ok(["apply", url]), "Applied 000002.sql.\n");
        assert.deepEqual(await rows("SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
        assert.deepEqual(await history(), [1, 2]);
        assert.equal(ok(["apply", url]), "Database is up to date.\n");
        assert.equal(readFileSync(lockPath, "utf8"), lock);

        ok(
          ["generate", "-"],
          "CREATE TABLE t (id integer PRIMARY KEY, name text UNIQUE, email text, age integer);",
        );
        await client.query("ALTER TABLE t ADD COLUMN unexpected text");
        const drift = run(cwd, ["apply", url]);
        assert.equal(drift.status, 1);
        assert.equal(drift.stdout, "");
        assert.match(drift.stderr, /last applied snapshot/);
        assert.deepEqual(await history(), [1, 2]);
        await client.query("ALTER TABLE t DROP COLUMN unexpected");
        assert.equal(ok(["apply", url]), "Applied 000003.sql.\n");
        assert.deepEqual(await history(), [1, 2, 3]);

        assert.match(ok(["down", url]), /Rolled back 000003.sql/);
        assert.deepEqual(await history(), [1, 2]);
        assert.deepEqual(await rows("SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
        assert.match(ok(["up", url]), /Applied 000003.sql/);

        for (const [args, message] of [
          [["adopt", url, "1"], /Driver does not support adoption/],
          [["compact", "2", "--yes"], /Driver does not support compaction/],
          [["extract", url, "-"], /Driver does not support schema extraction/],
        ] as const) {
          const result = run(cwd, [...args]);
          assert.equal(result.status, 1, `${args[0]}: ${result.stderr}`);
          assert.match(result.stderr, message);
        }
        assert.deepEqual(await history(), [1, 2, 3]);
      } finally {
        rmSync(cwd, { recursive: true });
      }
    });
  },
);

// ADR 0027 Decision 8: the updated_at trigger of the codegen demo.
test(
  "the demo's updated_at trigger survives a table rewrite and its changes are detected",
  { skip: server.skip },
  async () => {
    const target = await server.cluster();
    await server.withDatabase(async (client) => {
      const url = target.url(client.database!);
      const cwd = project();
      const ok = (args: string[]) => {
        const result = run(cwd, args);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const row = async (sql: string) => (await client.query(sql)).rows[0];
      const updateInTransaction = async () => {
        await client.query("BEGIN");
        await client.query("SELECT pg_sleep(0.01)");
        const { after } = await row(
          "UPDATE tickets SET subject = subject || '!' RETURNING updated_at > now() AS after",
        );
        await client.query("COMMIT");
        return after;
      };
      const fileNode = async () =>
        (await row("SELECT pg_relation_filenode('tickets') AS node")).node;
      try {
        cpSync(
          fileURLToPath(new URL("../examples/codegen-postgresql/schema", import.meta.url)),
          join(cwd, "schema"),
          { recursive: true },
        );
        ok(["generate", "schema"]);
        assert.equal(ok(["apply", url]), "Applied 000001.sql.\n");

        await client.query("INSERT INTO tickets (subject) VALUES ('Broken')");
        const inserted = (await row("SELECT updated_at::text AS at FROM tickets")).at;
        // now() is the start of the transaction: the new body gives a later value than now().
        assert.equal(await updateInTransaction(), false);
        assert.equal(
          (await row(`SELECT updated_at > '${inserted}'::timestamptz AS advanced FROM tickets`))
            .advanced,
          true,
        );

        const tickets = join(cwd, "schema", "tickets.uncut.sql");
        const original = readFileSync(tickets, "utf8");
        const changed = original
          .replace("reference bigint NOT NULL", "reference numeric(20, 0) NOT NULL")
          .replace("NEW.updated_at := now()", "NEW.updated_at := clock_timestamp()");
        assert.match(changed, /numeric\(20, 0\)[\s\S]*clock_timestamp\(\)/);
        writeFileSync(tickets, changed);
        ok(["generate", "schema"]);
        const script = readFileSync(join(cwd, "migrations", "000002.sql"), "utf8");
        assert.match(script, /CREATE OR REPLACE FUNCTION/);
        assert.doesNotMatch(script, /DROP TRIGGER/);

        const before = await fileNode();
        assert.equal(ok(["apply", url]), "Applied 000002.sql.\n");
        assert.notEqual(await fileNode(), before);
        // The rewritten table and the replaced function were written by the same transaction.
        const { same } = await row(`SELECT c.xmin::text = p.xmin::text AS same
          FROM pg_class c, pg_proc p
          WHERE c.oid = 'tickets'::regclass AND p.oid = 'set_updated_at()'::regprocedure`);
        assert.equal(same, true);
        assert.equal(await updateInTransaction(), true);

        const { definition } = await row(
          "SELECT pg_get_functiondef('set_updated_at()'::regprocedure) AS definition",
        );
        await client.query(`CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
          LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$`);
        const edited = run(cwd, ["apply", url]);
        assert.equal(edited.status, 1);
        assert.match(edited.stderr, /last applied snapshot: FunctionChanged .*"set_updated_at/);
        await client.query(definition);
        assert.equal(ok(["apply", url]), "Database is up to date.\n");

        await client.query("ALTER TABLE tickets DISABLE TRIGGER tickets_set_updated_at");
        const disabled = run(cwd, ["apply", url]);
        assert.equal(disabled.status, 1);
        assert.match(
          disabled.stderr,
          /Unsupported live schema object disabled trigger public\.tickets\.tickets_set_updated_at/,
        );
      } finally {
        rmSync(cwd, { recursive: true });
      }
    });
  },
);

// ADR 0028 Decision 7: the account_plan enum of the codegen demo.
test(
  "the demo's account_plan enum grows over two migrations and refuses removal and drift",
  { skip: server.skip },
  async () => {
    const target = await server.cluster();
    await server.withDatabase(async (client) => {
      const url = target.url(client.database!);
      const cwd = project();
      const ok = (args: string[]) => {
        const result = run(cwd, args);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const insert = (plan: string) =>
        client.query("INSERT INTO accounts (email, plan) VALUES ($1, $2)", [
          `${plan}@example.org`,
          plan,
        ]);
      const migrations = () => readdirSync(join(cwd, "migrations")).sort();
      try {
        cpSync(
          fileURLToPath(new URL("../examples/codegen-postgresql/schema", import.meta.url)),
          join(cwd, "schema"),
          { recursive: true },
        );
        const accounts = join(cwd, "schema", "accounts.uncut.sql");
        const original = readFileSync(accounts, "utf8");
        const declare = (labels: readonly string[], fallback: string) => {
          const changed = original
            .replace(
              "ENUM ('free', 'pro')",
              `ENUM (${labels.map((label) => `'${label}'`).join(", ")})`,
            )
            .replace("DEFAULT 'free'", `DEFAULT '${fallback}'`);
          assert.notEqual(changed, original);
          writeFileSync(accounts, changed);
        };
        const refused = (message: RegExp) => {
          const before = migrations();
          const result = run(cwd, ["generate", "schema"]);
          assert.equal(result.status, 1, result.stdout);
          assert.match(result.stderr, message);
          assert.deepEqual(migrations(), before);
        };

        ok(["generate", "schema"]);
        assert.equal(ok(["apply", url]), "Applied 000001.sql.\n");
        await insert("pro");

        declare(["free", "pro", "team"], "team");
        refused(
          /value 'team' added to public\.account_plan cannot be used in the same migration \(default of public\.accounts\.plan\)/,
        );

        declare(["trial", "free", "pro", "team"], "free");
        ok(["generate", "schema"]);
        const script = readFileSync(join(cwd, "migrations", "000002.sql"), "utf8");
        assert.equal(script.match(/\bADD VALUE\b/g)?.length, 2, script);
        assert.doesNotMatch(script, /\bTABLE\b/);
        assert.equal(ok(["apply", url]), "Applied 000002.sql.\n");
        for (const plan of ["team", "free", "trial"]) {
          await insert(plan);
        }
        const { rows } = await client.query(
          "SELECT plan::text AS label FROM accounts ORDER BY accounts.plan",
        );
        assert.deepEqual(
          rows.map((row) => row.label),
          ["trial", "free", "pro", "team"],
        );

        // The labels are committed, so the default may now use one.
        declare(["trial", "free", "pro", "team"], "team");
        ok(["generate", "schema"]);
        assert.equal(ok(["apply", url]), "Applied 000003.sql.\n");
        await client.query("INSERT INTO accounts (email) VALUES ('default@example.org')");
        assert.equal(
          (await client.query("SELECT plan FROM accounts WHERE email = 'default@example.org'"))
            .rows[0].plan,
          "team",
        );

        declare(["free", "pro", "team"], "team");
        refused(
          /cannot remove or reorder the values of public\.account_plan\. Declare the wanted values under a new type name[\s\S]*A later migration can rename the new type back/,
        );

        declare(["trial", "free", "pro", "team"], "team");
        assert.equal(ok(["apply", url]), "Database is up to date.\n");
        await client.query("ALTER TYPE account_plan ADD VALUE 'enterprise'");
        const drift = run(cwd, ["apply", url]);
        assert.equal(drift.status, 1);
        assert.match(drift.stderr, /last applied snapshot: EnumChanged .*"account_plan"/);
      } finally {
        rmSync(cwd, { recursive: true });
      }
    });
  },
);

// ADR 0029 Decision 6: the table and plan comments of the codegen demo.
test(
  "the demo's comments are applied, migrated one statement at a time, drift-checked and generated",
  { skip: server.skip },
  async () => {
    const target = await server.cluster();
    await server.withDatabase(async (client) => {
      const url = target.url(client.database!);
      const cwd = project();
      const ok = (args: string[]) => {
        const result = run(cwd, args);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const comments = async () =>
        (
          await client.query(`SELECT obj_description('accounts'::regclass, 'pg_class') AS "table",
            col_description('accounts'::regclass, attnum) AS plan
            FROM pg_attribute WHERE attrelid = 'accounts'::regclass AND attname = 'plan'`)
        ).rows[0];
      // The script's lines without its transaction framing.
      const body = (file: string) =>
        readFileSync(join(cwd, "migrations", file), "utf8")
          .split("\n")
          .filter((line) => !/^(--.*|BEGIN;|COMMIT;|)$/.test(line));
      try {
        cpSync(
          fileURLToPath(new URL("../examples/codegen-postgresql/schema", import.meta.url)),
          join(cwd, "schema"),
          { recursive: true },
        );
        const accounts = join(cwd, "schema", "accounts.uncut.sql");
        const edit = (search: string, replacement: string) => {
          const original = readFileSync(accounts, "utf8");
          assert.ok(original.includes(search), search);
          writeFileSync(accounts, original.replace(search, replacement));
        };

        ok(["generate", "schema"]);
        assert.equal(ok(["apply", url]), "Applied 000001.sql.\n");
        assert.deepEqual(await comments(), {
          plan: "Billing plan: 'free' until upgraded.",
          table: "Customer accounts.",
        });

        edit("'Billing plan: ''free'' until upgraded.'", "'Billing plan of the account.'");
        ok(["generate", "schema"]);
        assert.deepEqual(body("000002.sql"), [
          "COMMENT ON COLUMN public.accounts.plan IS 'Billing plan of the account.';",
        ]);
        assert.equal(ok(["apply", url]), "Applied 000002.sql.\n");
        assert.equal((await comments()).plan, "Billing plan of the account.");

        edit("COMMENT ON TABLE accounts IS 'Customer accounts.';\n\n", "");
        ok(["generate", "schema"]);
        assert.deepEqual(body("000003.sql"), ["COMMENT ON TABLE public.accounts IS NULL;"]);
        assert.equal(ok(["apply", url]), "Applied 000003.sql.\n");
        assert.equal((await comments()).table, null);

        await client.query("COMMENT ON COLUMN accounts.plan IS 'Edited by hand.'");
        const drift = run(cwd, ["apply", url]);
        assert.equal(drift.status, 1);
        assert.match(
          drift.stderr,
          /last applied snapshot: CommentChanged .*"column":"plan".*"name":"accounts"/,
        );

        const config = JSON.parse(
          readFileSync(
            new URL("../examples/codegen-postgresql/uncutsql.config.json", import.meta.url),
            "utf8",
          ),
        );
        delete config.$schema;
        config.dialect = import.meta.resolve(config.dialect);
        for (const plugin of [
          ...Object.values<{ plugin: string }>(config.mappers),
          ...Object.values<{ plugin: string }>(config.generators),
        ]) {
          plugin.plugin = import.meta.resolve(plugin.plugin);
        }
        writeFileSync(join(cwd, "uncutsql.config.json"), JSON.stringify(config));
        ok(["codegen"]);
        for (const file of ["database.ts", "models.ts"]) {
          assert.match(
            readFileSync(join(cwd, "generated", file), "utf8"),
            /\/\*\* Billing plan of the account\. \*\/\n\s*(\["plan"\]|"plan"):/,
            file,
          );
        }
      } finally {
        rmSync(cwd, { recursive: true });
      }
    });
  },
);

// ADR 0030 Decision 9: a concurrent index on the codegen demo's tickets table.
test(
  "an interrupted concurrent index build resumes, and a migration without the opt-in is atomic",
  { skip: server.skip },
  async () => {
    const target = await server.cluster();
    await server.withDatabase(async (client) => {
      const url = target.url(client.database!);
      const timed = `${url}${url.includes("?") ? "&" : "?"}options=${encodeURIComponent("-c lock_timeout=1s")}`;
      const cwd = project();
      const ok = (args: string[]) => {
        const result = run(cwd, args);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const rows = async (sql: string) => (await client.query(sql)).rows;
      const history = async () =>
        (await rows('SELECT id FROM public."__uncutsql_migrations" ORDER BY id')).map(
          (row) => row.id,
        );
      const index = () =>
        rows(`SELECT indisvalid AS valid FROM pg_index
          WHERE indexrelid = to_regclass('public.tickets_subject_idx')`);
      const progress = () => rows('SELECT id, steps_done FROM public."__uncutsql_progress"');
      try {
        cpSync(
          fileURLToPath(new URL("../examples/codegen-postgresql/schema", import.meta.url)),
          join(cwd, "schema"),
          { recursive: true },
        );
        const tickets = join(cwd, "schema", "tickets.uncut.sql");
        const declare = (sql: string) =>
          writeFileSync(tickets, `${readFileSync(tickets, "utf8")}\n${sql}\n`);

        ok(["generate", "schema"]);
        assert.equal(ok(["apply", url]), "Applied 000001.sql.\n");
        await client.query("INSERT INTO tickets (subject) VALUES ('Broken'), ('Broken')");

        declare("CREATE INDEX CONCURRENTLY tickets_subject_idx ON tickets (subject);");
        ok(["generate", "schema"]);
        const script = readFileSync(join(cwd, "migrations", "000002.sql"), "utf8");
        assert.match(
          script,
          /^-- Statements after COMMIT run one at a time outside the transaction: a failed apply resumes at the failed one\.$/m,
        );
        assert.match(script, /\nBEGIN;\s+COMMIT;\s+CREATE INDEX CONCURRENTLY tickets_subject_idx /);

        // This connection is the other session: its write transaction blocks the build.
        await client.query("BEGIN");
        await client.query("INSERT INTO tickets (subject) VALUES ('Open')");
        const interrupted = run(cwd, ["apply", timed]);
        await client.query("COMMIT");
        assert.equal(interrupted.status, 1, interrupted.stdout);
        assert.equal(interrupted.stdout, "");
        assert.match(
          interrupted.stderr,
          /Migration 2 stopped at statement 3 of 3 \(CREATE INDEX CONCURRENTLY tickets_subject_idx ON public\.tickets \(subject\)\): canceling statement due to lock timeout\. Its transaction \(statements 1–2\) is committed\. The invalid index public\.tickets_subject_idx remains; the next apply drops it\. Run apply again to resume at statement 3\./,
        );
        assert.deepEqual(await index(), [{ valid: false }]);
        assert.deepEqual(await history(), [1]);
        assert.deepEqual(await progress(), [{ id: 2, steps_done: 0 }]);

        assert.equal(ok(["apply", timed]), "Applied 000002.sql.\n");
        assert.deepEqual(await index(), [{ valid: true }]);
        assert.deepEqual(await history(), [1, 2]);
        assert.deepEqual(await progress(), []);
        assert.equal(ok(["apply", url]), "Database is up to date.\n");

        // Without the opt-in, the unique index fails on the duplicates and takes the column with it.
        const original = readFileSync(tickets, "utf8");
        const widened = original.replace(
          "DEFAULT now()\n);",
          "DEFAULT now(),\n  priority integer\n);",
        );
        assert.notEqual(widened, original);
        writeFileSync(tickets, widened);
        declare("CREATE UNIQUE INDEX tickets_subject_key ON tickets (subject);");
        ok(["generate", "schema"]);
        assert.doesNotMatch(
          readFileSync(join(cwd, "migrations", "000003.sql"), "utf8"),
          /CONCURRENTLY/,
        );
        const failed = run(cwd, ["apply", url]);
        assert.equal(failed.status, 1, failed.stdout);
        assert.match(failed.stderr, /could not create unique index "tickets_subject_key"/);
        assert.deepEqual(
          await rows(`SELECT to_regclass('public.tickets_subject_key') AS index,
            (SELECT count(*)::int FROM pg_attribute
              WHERE attrelid = 'tickets'::regclass AND attname = 'priority') AS columns`),
          [{ columns: 0, index: null }],
        );
        assert.deepEqual(await history(), [1, 2]);
        assert.deepEqual(await progress(), []);
      } finally {
        rmSync(cwd, { recursive: true });
      }
    });
  },
);

test("the CLI package has no PostgreSQL dependency", () => {
  const cli = JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve("@uncutsql/cli/package.json")), "utf8"),
  );
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const name of Object.keys(cli[field] ?? {})) {
      assert.doesNotMatch(name, /postgres|^pg$/, `${field} of @uncutsql/cli`);
    }
  }
});
