// CLI end-to-end against native PostgreSQL 18.7 (ADR 0004, Decision 7). The same command sequence
// as `apply.test.ts`, with the PostgreSQL dialect and driver selected in `uncutsql.config.json`
// and a `postgresql://` URI target. `UNCUTSQL_POSTGRES_URL` selects an external server and
// `UNCUTSQL_POSTGRES=off` skips the file with its reason.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { nativeServer, pinnedVersionNum } from "@uncutsql/postgresql/native-testing";

const server = nativeServer();
const cli = fileURLToPath(import.meta.resolve("@uncutsql/cli/bin"));

const project = (options: { readonly managedSchemas?: readonly string[] } = {}) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-postgresql-"));
  // Package specifiers resolve from the configuration's directory, which is outside the
  // workspace here, so the configuration names the workspace packages by URL.
  writeFileSync(
    join(cwd, "uncutsql.config.json"),
    JSON.stringify({
      dialect: import.meta.resolve("@uncutsql/postgresql"),
      driver: import.meta.resolve("@uncutsql/postgresql-driver"),
      ...options,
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
        assert.equal(ok(["apply", url]), "Applied 000001.up.sql.\n");
        await client.query("INSERT INTO t VALUES (7, 'Ada')");

        ok(
          ["generate", "-"],
          "CREATE TABLE t (id integer PRIMARY KEY, name text UNIQUE, email text);",
        );
        const lockPath = join(cwd, "migrations", "uncutsql.lock.json");
        const lock = readFileSync(lockPath, "utf8");
        assert.equal(JSON.parse(lock).dialect, "postgresql");
        assert.equal(ok(["apply", url]), "Applied 000002.up.sql.\n");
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
        assert.equal(ok(["apply", url]), "Applied 000003.up.sql.\n");
        assert.deepEqual(await history(), [1, 2, 3]);

        assert.match(ok(["down", url]), /Rolled back 000003.down.sql/);
        assert.deepEqual(await history(), [1, 2]);
        assert.deepEqual(await rows("SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
        assert.match(ok(["up", url]), /Applied 000003.up.sql/);

        for (const [args, message] of [
          [
            ["adopt", url, "1"],
            /Database already has UncutSQL migration history \(__uncutsql_migrations\); run apply instead of adopt/,
          ],
          [
            ["compact", "2", "--yes"],
            /PostgreSQL compaction replays migrations in a database: pass --replay-database with an empty database on a PostgreSQL 18 server/,
          ],
        ] as const) {
          const result = run(cwd, [...args]);
          assert.equal(result.status, 1, `${args[0]}: ${result.stderr}`);
          assert.match(result.stderr, message);
        }
        assert.match(ok(["extract", url, "-"]), /^CREATE TABLE public\.t \(/);
        assert.deepEqual(await history(), [1, 2, 3]);
        ok(
          ["generate", "-"],
          "CREATE TABLE t (id integer PRIMARY KEY, name text UNIQUE, email text, age bigint);",
        );
        const down = readFileSync(join(cwd, "migrations", "000004.down.sql"), "utf8");
        const reason = /^-- uncutsql-down unavailable: (.+)\n$/.exec(down)?.[1];
        assert.ok(reason, down);
        ok(["apply", url]);
        const refused = run(cwd, ["down", url]);
        assert.equal(refused.status, 1);
        assert.ok(refused.stderr.includes(reason), refused.stderr);
        assert.deepEqual(await history(), [1, 2, 3, 4]);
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
        assert.equal(ok(["apply", url]), "Applied 000001.up.sql.\n");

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
        const script = readFileSync(join(cwd, "migrations", "000002.up.sql"), "utf8");
        assert.match(script, /CREATE OR REPLACE FUNCTION/);
        assert.doesNotMatch(script, /DROP TRIGGER/);

        const before = await fileNode();
        assert.equal(ok(["apply", url]), "Applied 000002.up.sql.\n");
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
        assert.equal(ok(["apply", url]), "Applied 000001.up.sql.\n");
        await insert("pro");

        declare(["free", "pro", "team"], "team");
        refused(
          /value 'team' added to public\.account_plan cannot be used in the same migration \(default of public\.accounts\.plan\)/,
        );

        declare(["trial", "free", "pro", "team"], "free");
        ok(["generate", "schema"]);
        const script = readFileSync(join(cwd, "migrations", "000002.up.sql"), "utf8");
        assert.equal(script.match(/\bADD VALUE\b/g)?.length, 2, script);
        assert.doesNotMatch(script, /\bTABLE\b/);
        assert.equal(ok(["apply", url]), "Applied 000002.up.sql.\n");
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
        assert.equal(ok(["apply", url]), "Applied 000003.up.sql.\n");
        await client.query("INSERT INTO accounts (email) VALUES ('default@example.org')");
        assert.equal(
          (await client.query("SELECT plan FROM accounts WHERE email = 'default@example.org'"))
            .rows[0].plan,
          "team",
        );

        declare(["free", "pro", "team"], "team");
        refused(/Unresolved migration decisions/);
        ok(["generate", "schema", "--write-decisions"]);
        const decisions = join(cwd, "uncutsql.decisions.json");
        const review = readFileSync(decisions, "utf8");
        const answered = review.replace('"pending"', '"drop"');
        assert.notEqual(answered, review);
        writeFileSync(decisions, answered);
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
        assert.equal(ok(["apply", url]), "Applied 000001.up.sql.\n");
        assert.deepEqual(await comments(), {
          plan: "Billing plan: 'free' until upgraded.",
          table: "Customer accounts.",
        });

        edit("'Billing plan: ''free'' until upgraded.'", "'Billing plan of the account.'");
        ok(["generate", "schema"]);
        assert.deepEqual(body("000002.up.sql"), [
          "COMMENT ON COLUMN public.accounts.plan IS 'Billing plan of the account.';",
        ]);
        assert.equal(ok(["apply", url]), "Applied 000002.up.sql.\n");
        assert.equal((await comments()).plan, "Billing plan of the account.");

        edit("COMMENT ON TABLE accounts IS 'Customer accounts.';\n\n", "");
        ok(["generate", "schema"]);
        assert.deepEqual(body("000003.up.sql"), ["COMMENT ON TABLE public.accounts IS NULL;"]);
        assert.equal(ok(["apply", url]), "Applied 000003.up.sql.\n");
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

// ADR 0030 Decision 9: concurrent index build through the CLI.
test(
  "an interrupted concurrent index build resumes, and a migration without the opt-in is atomic",
  { skip: server.skip },
  async () => {
    const target = await server.cluster();
    await server.withDatabase(async (client) => {
      const url = target.url(client.database!);
      const timed = `${url}${url.includes("?") ? "&" : "?"}options=${encodeURIComponent("-c lock_timeout=1s")}`;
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
      const progressTable = async () =>
        (await rows(`SELECT to_regclass('public."__uncutsql_progress"') AS name`))[0].name;
      const progress = () => rows('SELECT id, steps_done FROM public."__uncutsql_progress"');
      const migration = join(cwd, "migrations", "000002.up.sql");
      const lockPath = join(cwd, "migrations", "uncutsql.lock.json");
      try {
        ok(["generate", "-"], "CREATE TABLE t (id integer PRIMARY KEY, code text);");
        assert.equal(ok(["apply", url]), "Applied 000001.up.sql.\n");
        await client.query("INSERT INTO t VALUES (1, 'a'), (2, 'a')");
        const lock = readFileSync(lockPath, "utf8");

        // Without the opt-in, the unique index fails on the duplicates and takes the column with it.
        ok(
          ["generate", "-"],
          "CREATE TABLE t (id integer PRIMARY KEY, code text, note text); CREATE UNIQUE INDEX t_code_key ON t (code);",
        );
        assert.doesNotMatch(readFileSync(migration, "utf8"), /CONCURRENTLY/);
        const failed = run(cwd, ["apply", url]);
        assert.equal(failed.status, 1, failed.stdout);
        assert.match(failed.stderr, /could not create unique index "t_code_key"/);
        assert.deepEqual(await history(), [1]);
        assert.deepEqual(
          await rows(`SELECT to_regclass('public.t_code_key') AS index,
            (SELECT count(*)::int FROM pg_attribute
              WHERE attrelid = 't'::regclass AND attname = 'note') AS columns`),
          [{ columns: 0, index: null }],
        );
        assert.equal(await progressTable(), null);
        // Discard the unapplied migration.
        rmSync(migration);
        rmSync(join(cwd, "migrations", "000002.down.sql"));
        writeFileSync(lockPath, lock);

        ok(
          ["generate", "-"],
          "CREATE TABLE t (id integer PRIMARY KEY, code text); CREATE INDEX CONCURRENTLY t_code_idx ON t (code);",
        );
        const script = readFileSync(migration, "utf8");
        assert.match(
          script,
          /^-- Statements after COMMIT run one at a time outside the transaction: a failed apply resumes at the failed one\.$/m,
        );
        assert.match(script, /\nBEGIN;\s+COMMIT;\s+CREATE INDEX CONCURRENTLY t_code_idx /);

        // This connection is the other session: its write transaction blocks the build.
        await client.query("BEGIN");
        await client.query("INSERT INTO t VALUES (3, 'b')");
        const interrupted = run(cwd, ["apply", timed]);
        assert.equal(interrupted.status, 1, interrupted.stdout);
        assert.equal(interrupted.stdout, "");
        assert.match(
          interrupted.stderr,
          /Migration 2 stopped at statement 3 of 3 \(CREATE INDEX CONCURRENTLY t_code_idx ON public\.t \(code\)\): canceling statement due to lock timeout\. Its transaction \(statements 1–2\) is committed\. The invalid index public\.t_code_idx remains; the next apply drops it\. Run apply again to resume at statement 3\./,
        );
        await client.query("COMMIT");
        const valid = () =>
          rows(
            "SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 't_code_idx'::regclass",
          );
        assert.deepEqual(await valid(), [{ valid: false }]);
        assert.deepEqual(await history(), [1]);
        assert.deepEqual(await progress(), [{ id: 2, steps_done: 0 }]);

        assert.equal(ok(["apply", timed]), "Applied 000002.up.sql.\n");
        assert.deepEqual(await valid(), [{ valid: true }]);
        assert.deepEqual(await history(), [1, 2]);
        assert.equal(await progressTable(), "__uncutsql_progress");
        assert.deepEqual(await progress(), []);
        assert.equal(ok(["apply", url]), "Database is up to date.\n");
      } finally {
        rmSync(cwd, { recursive: true });
      }
    });
  },
);

// ADR 0031 Decision 12, slice PGA-11-8: extract an existing database through the CLI.
test(
  "CLI extract refuses omissions without the flag, and its files rebuild the database",
  { skip: server.skip },
  async () => {
    const target = await server.cluster();
    await server.withDatabase(async (client) => {
      await server.withDatabase(async (fresh) => {
        const url = target.url(client.database!);
        const cwd = project();
        const ok = (args: string[]) => {
          const result = run(cwd, args);
          assert.equal(result.status, 0, result.stderr);
          return result;
        };
        const schema = join(cwd, "schema");
        const external = `CREATE SCHEMA auth;
          CREATE TABLE auth.users (id integer PRIMARY KEY, email text)`;
        try {
          await client.query(`${external};
            COMMENT ON SCHEMA public IS 'Application data.';
            CREATE TABLE public.projects (id integer PRIMARY KEY, name text NOT NULL);
            CREATE TABLE public.notes (
              id integer PRIMARY KEY,
              project_id integer NOT NULL REFERENCES public.projects (id),
              author_id integer REFERENCES auth.users (id),
              body text
            );
            CREATE INDEX notes_project_idx ON public.notes (project_id);
            CREATE VIEW public.note_bodies AS SELECT id, body FROM public.notes;
            CREATE POLICY notes_read ON public.notes FOR SELECT USING (true)`);

          const omission = /^unmanaged policy public\.notes\.notes_read\b/m;
          const refused = run(cwd, ["extract", url, "schema"]);
          assert.equal(refused.status, 1, refused.stdout);
          assert.equal(refused.stdout, "");
          assert.match(refused.stderr, /Cannot extract 1 objects?:/);
          assert.match(refused.stderr, omission);
          assert.equal(existsSync(schema), false);

          const extracted = ok(["extract", url, "schema", "--allow-omissions"]);
          assert.match(extracted.stderr, /Omitted 1 objects?:/);
          assert.match(extracted.stderr, omission);
          assert.match(
            extracted.stdout,
            /^Extracted schema to schema\.\nFor an untracked database, generate the first migration from this schema, then run adopt at migration 1\. If migrations already exist, use adopt with the matching migration number\.$/m,
          );
          const files = readdirSync(schema, { encoding: "utf8", recursive: true })
            .filter((file) => file.endsWith(".uncut.sql"))
            .sort();
          assert.deepEqual(files, [
            "0-schemas.uncut.sql",
            "3-externals.uncut.sql",
            "6-tables/public/notes.uncut.sql",
            "6-tables/public/projects.uncut.sql",
            "7-views.uncut.sql",
          ]);
          const contents = () => files.map((file) => readFileSync(join(schema, file), "utf8"));
          const written = contents();

          for (const [index, file] of files.entries()) {
            const formatted = ok(["format", join("schema", file)]).stdout;
            assert.equal(formatted.trimEnd(), written[index]!.trimEnd(), file);
          }
          assert.deepEqual(contents(), written);

          ok(["generate", "schema", "--confirm-externals"]);
          // The new database holds only what the schema declares as external.
          await fresh.query(external);
          assert.equal(
            ok(["apply", target.url(fresh.database!)]).stdout,
            "Applied 000001.up.sql.\n",
          );
        } finally {
          rmSync(cwd, { recursive: true });
        }
      });
    });
  },
);

// ADR 0032 Decision 8, slice PGA-12-6: adopt a database created outside UncutSQL through the CLI.
test(
  "CLI adopts an extracted database, migrates it, and refuses a differing copy",
  { skip: server.skip },
  async () => {
    const target = await server.cluster();
    await server.withDatabase(async (client) => {
      await server.withDatabase(async (copy) => {
        const url = target.url(client.database!);
        const copyUrl = target.url(copy.database!);
        const cwd = project({ managedSchemas: ["public"] });
        const ok = (args: string[]) => {
          const result = run(cwd, args);
          assert.equal(result.status, 0, result.stderr);
          return result.stdout;
        };
        const plain = `CREATE SCHEMA auth;
          CREATE TABLE auth.users (id integer PRIMARY KEY, email text);
          CREATE TYPE public.note_state AS ENUM ('draft', 'published');
          CREATE TABLE public.projects (id integer PRIMARY KEY, name text NOT NULL);
          CREATE TABLE public.notes (
            id integer PRIMARY KEY,
            project_id integer NOT NULL REFERENCES public.projects (id),
            author_id integer REFERENCES auth.users (id),
            state public.note_state NOT NULL DEFAULT 'draft',
            body text
          );
          CREATE INDEX notes_project_idx ON public.notes (project_id);
          CREATE VIEW public.note_bodies AS SELECT id, body FROM public.notes;
          INSERT INTO public.projects VALUES (1, 'Notes');
          INSERT INTO public.notes (id, project_id, body) VALUES (1, 1, 'Kept')`;
        const history = async () =>
          (
            await client.query('SELECT id FROM public."__uncutsql_migrations" ORDER BY id')
          ).rows.map((row) => row.id);
        try {
          await client.query(plain);
          await copy.query(`${plain}; DROP INDEX public.notes_project_idx`);

          assert.match(
            ok(["extract", url, "schema"]),
            /^Extracted schema to schema\.\nFor an untracked database, generate the first migration from this schema, then run adopt at migration 1\./,
          );
          assert.match(
            readFileSync(join(cwd, "schema", "3-externals.uncut.sql"), "utf8"),
            /DECLARE EXTERNAL TABLE auth\.users\b/,
          );
          ok(["generate", "schema", "--confirm-externals"]);

          const refused = run(cwd, ["adopt", copyUrl, "1"]);
          assert.equal(refused.status, 1, refused.stdout);
          assert.equal(refused.stdout, "");
          assert.match(
            refused.stderr,
            /Database differs from migration 1:\n {2}missing index public\.notes_project_idx$/m,
          );
          assert.equal(
            (await copy.query(`SELECT to_regclass('public."__uncutsql_migrations"') AS name`))
              .rows[0].name,
            null,
          );

          assert.equal(
            ok(["adopt", url, "1"]),
            "Initialized database history through migration 1.\n",
          );
          assert.deepEqual(await history(), [1]);
          assert.equal(ok(["apply", url]), "Database is up to date.\n");

          const notes = join(cwd, "schema", "6-tables", "public", "notes.uncut.sql");
          const original = readFileSync(notes, "utf8");
          const changed = original.replace("body TEXT,", "body TEXT,\n  title TEXT,");
          assert.notEqual(changed, original);
          writeFileSync(notes, changed);
          ok(["generate", "schema"]);
          assert.equal(ok(["apply", url]), "Applied 000002.up.sql.\n");
          assert.equal(ok(["apply", url]), "Database is up to date.\n");
          assert.deepEqual(await history(), [1, 2]);
          assert.deepEqual((await client.query("SELECT body, title FROM public.notes")).rows, [
            { body: "Kept", title: null },
          ]);
        } finally {
          rmSync(cwd, { recursive: true });
        }
      });
    });
  },
);

// ADR 0033 Decision 6, slice PGA-13-4: compact applied migrations through the CLI.
test(
  "CLI compacts migrations, and the baseline builds the same database as the originals",
  { skip: server.skip },
  async () => {
    const target = await server.cluster();
    await server.withDatabase(async (client) => {
      await server.withDatabase(async (replay) => {
        await server.withDatabase(async (fresh) => {
          const url = target.url(client.database!);
          const freshUrl = target.url(fresh.database!);
          const cwd = project();
          const ok = (args: string[], input = "") => {
            const result = run(cwd, args, input);
            assert.equal(result.status, 0, result.stderr);
            return result.stdout;
          };
          const history = async (database: typeof client) =>
            (
              await database.query('SELECT id FROM public."__uncutsql_migrations" ORDER BY id')
            ).rows.map((row) => row.id);
          const migrations = () => readdirSync(join(cwd, "migrations")).sort();
          const extracted = (database: string, destination: string) => {
            ok(["extract", database, destination]);
            const root = join(cwd, destination);
            return readdirSync(root, { encoding: "utf8", recursive: true })
              .filter((file) => file.endsWith(".uncut.sql"))
              .sort()
              .map((file) => [file, readFileSync(join(root, file), "utf8")]);
          };
          try {
            const first =
              "CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text);";
            const second = `CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text, email text);
              CREATE INDEX t_name_idx ON t (name);`;
            const third = `${second}
              CREATE VIEW names AS SELECT name FROM t;`;
            for (const schema of [first, second, third]) {
              ok(["generate", "-"], schema);
            }
            assert.equal(
              ok(["apply", url]),
              "Applied 000001.up.sql, 000002.up.sql, 000003.up.sql.\n",
            );
            const lockPath = join(cwd, "migrations", "uncutsql.lock.json");
            const lock = readFileSync(lockPath, "utf8");

            ok(["compact", "2", "--yes", "--replay-database", target.url(replay.database!)]);
            assert.deepEqual(migrations(), [
              "000003.down.sql",
              "000003.up.sql",
              "baseline-000002.down.sql",
              "baseline-000002.up.sql",
              "uncutsql.lock.json",
            ]);
            assert.notEqual(readFileSync(lockPath, "utf8"), lock);

            assert.equal(
              ok(["apply", freshUrl]),
              "Applied baseline-000002.up.sql, 000003.up.sql.\n",
            );
            assert.equal(ok(["apply", url]), "Database is up to date.\n");
            assert.deepEqual(await history(client), [1, 2, 3]);
            assert.deepEqual(await history(fresh), [2, 3]);

            const original = extracted(url, "original");
            assert.ok(original.length > 0);
            assert.deepEqual(extracted(freshUrl, "rebuilt"), original);

            assert.match(ok(["down", freshUrl]), /Rolled back 000003\.down\.sql/);
            const refused = run(cwd, ["down", freshUrl]);
            assert.equal(refused.status, 1, refused.stdout);
            assert.match(refused.stderr, /Cannot roll back past compacted baseline 2\./);
            assert.deepEqual(await history(fresh), [2]);
          } finally {
            rmSync(cwd, { recursive: true });
          }
        });
      });
    });
  },
);

// ADR 0045 Decisions 2 and 6.
test("CLI refuses to apply a draft, then applies it finalized", { skip: server.skip }, async () => {
  const target = await server.cluster();
  await server.withDatabase(async (client) => {
    const url = target.url(client.database!);
    const cwd = project();
    const ok = (args: string[], input = "") => {
      const result = run(cwd, args, input);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const tableExists = async () =>
      (await client.query("SELECT to_regclass('public.b') AS name")).rows[0].name !== null;
    const first = "CREATE TABLE a (id integer);";
    const second = `${first} CREATE TABLE b (id integer);`;
    try {
      ok(["generate", "-"], first);
      ok(["apply", url]);
      ok(["generate", "-", "--draft"], second);
      // Hand-tuned, reaching the same schema.
      const draft = join(cwd, "migrations", "draft.up.sql");
      writeFileSync(
        draft,
        readFileSync(draft, "utf8").replace(
          "COMMIT;",
          "CREATE INDEX tuned ON b (id);\nDROP INDEX tuned;\nCOMMIT;",
        ),
      );
      const refused = run(cwd, ["apply", url]);
      assert.equal(refused.status, 1, refused.stdout);
      assert.match(refused.stderr, /A draft exists: .*draft\.up\.sql/);
      assert.equal(ok(["apply", url, "--ignore-draft"]), "Database is up to date.\n");
      assert.equal(await tableExists(), false);
      ok(["finalize"]);
      assert.equal(ok(["apply", url]), "Applied 000002.up.sql.\n");
      assert.equal(await tableExists(), true);
      // The empty draft is finalized and applies too.
      ok(["generate", "-", "--draft"], second);
      ok(["finalize"]);
      assert.equal(ok(["apply", url]), "Applied 000003.up.sql.\n");
    } finally {
      rmSync(cwd, { recursive: true });
    }
  });
});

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
