// CLI end-to-end against native MySQL 8.4 (ADR 0010, Decision 8). The command sequence of
// `postgresql.test.ts`, with the MySQL dialect and driver selected in `uncutsql.config.json` and a
// `mysql://` target, then a partial failure and its resumption through the CLI.
// `UNCUTSQL_MYSQL_URL` selects an external server and `UNCUTSQL_MYSQL=off` skips the file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { nativeServer } from "@uncutsql/mysql/native-testing";

const server = nativeServer();
const cli = fileURLToPath(import.meta.resolve("@uncutsql/cli/bin"));

const project = () => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-mysql-"));
  // Package specifiers resolve from the configuration's directory, which is outside the
  // workspace here, so the configuration names the workspace packages by URL.
  writeFileSync(
    join(cwd, "uncutsql.config.json"),
    JSON.stringify({
      dialect: import.meta.resolve("@uncutsql/mysql"),
      driver: import.meta.resolve("@uncutsql/mysql-driver"),
      experimentalDialect: "mysql",
      experimentalDriver: "mysql",
    }),
  );
  return cwd;
};
const run = (cwd: string, args: string[], input = "") =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", input });

/** `run` for a command that must succeed. */
const succeed = (cwd: string, args: string[], input = "") => {
  const result = run(cwd, args, input);
  assert.equal(result.status, 0, result.stderr);
  return result;
};

const table = (columns: string) =>
  `CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(100)${columns});`;

test(
  "CLI generates, applies, detects drift, resumes and rolls back MySQL migrations",
  { skip: server.skip },
  async () => {
    await server.withDatabase(async (client) => {
      const rows = async (sql: string) =>
        (await client.query(sql))[0] as unknown as Record<string, unknown>[];
      const [current] = await rows("SELECT DATABASE() AS db");
      const target = await server.target(String(current!["db"]));
      const cwd = project();
      const ok = (args: string[], input = "") => {
        const result = run(cwd, args, input);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const history = async () =>
        (await rows("SELECT id FROM `__uncutsql_migrations` ORDER BY id")).map((row) => row["id"]);
      try {
        ok(["generate", "-"], table(""));
        assert.equal(ok(["apply", target]), "Applied 000001.up.sql.\n");
        await client.query("INSERT INTO t VALUES (7, 'Ada')");

        ok(["generate", "-"], table(" UNIQUE, email VARCHAR(100)"));
        const lockPath = join(cwd, "migrations", "uncutsql.lock.json");
        const lock = readFileSync(lockPath, "utf8");
        assert.equal(JSON.parse(lock).dialect, "mysql");
        assert.equal(ok(["apply", target]), "Applied 000002.up.sql.\n");
        assert.deepEqual(await rows("SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
        assert.deepEqual(await history(), [1, 2]);
        assert.equal(ok(["apply", target]), "Database is up to date.\n");
        assert.equal(readFileSync(lockPath, "utf8"), lock);

        ok(["generate", "-"], table(" UNIQUE, email VARCHAR(100), age INT"));
        await client.query("ALTER TABLE t ADD COLUMN unexpected INT");
        const drift = run(cwd, ["apply", target]);
        assert.equal(drift.status, 1);
        assert.equal(drift.stdout, "");
        assert.match(drift.stderr, /last applied snapshot/);
        assert.deepEqual(await history(), [1, 2]);
        await client.query("ALTER TABLE t DROP COLUMN unexpected");
        assert.equal(ok(["apply", target]), "Applied 000003.up.sql.\n");
        assert.deepEqual(await history(), [1, 2, 3]);

        assert.match(ok(["down", target]), /Rolled back 000003.down.sql/);
        assert.deepEqual(await history(), [1, 2]);
        assert.deepEqual(await rows("SELECT * FROM t"), [{ email: null, id: 7, name: "Ada" }]);
        assert.match(ok(["up", target]), /Applied 000003.up.sql/);

        // Partial failure: a new table, then a UNIQUE key over seeded duplicates. MySQL commits
        // each DDL statement, so apply stops at the key and resumes there once the data is fixed.
        await client.query(
          "INSERT INTO t (id, name, email) VALUES (8, 'Bob', 'x'), (9, 'Cy', 'x')",
        );
        ok(
          ["generate", "-"],
          `${table(" UNIQUE, email VARCHAR(100) UNIQUE, age INT")}\nCREATE TABLE u (id INT PRIMARY KEY);`,
        );
        const stopped = run(cwd, ["apply", target]);
        assert.equal(stopped.status, 1, stopped.stdout);
        assert.match(
          stopped.stderr,
          /Migration 4 stopped at statement \d+ of \d+ \(.*\): Duplicate entry 'x'/,
        );
        assert.match(stopped.stderr, /Fix the cause, then run apply again to resume/);
        assert.deepEqual(await history(), [1, 2, 3]);
        await client.query("UPDATE t SET email = 'y' WHERE id = 9");
        assert.equal(ok(["apply", target]), "Applied 000004.up.sql.\n");
        assert.deepEqual(await history(), [1, 2, 3, 4]);
        assert.equal(ok(["apply", target]), "Database is up to date.\n");

        for (const [args, message] of [
          [["adopt", target, "1"], /Database already has UncutSQL migration history/],
          [
            ["compact", "2", "--yes"],
            /MySQL compaction replays migrations in a database: pass --replay-database/,
          ],
        ] as const) {
          const result = run(cwd, [...args]);
          assert.equal(result.status, 1, `${args[0]}: ${result.stderr}`);
          assert.match(result.stderr, message);
        }
        assert.match(ok(["extract", target, "-"]), /CREATE TABLE u \(/);
        assert.deepEqual(await history(), [1, 2, 3, 4]);
      } finally {
        rmSync(cwd, { recursive: true });
      }
    });
  },
);

test(
  "CLI finalizes and applies MySQL data migrations, and resumes a failed group",
  { skip: server.skip },
  async () => {
    await server.withDatabase(async (client) => {
      const rows = async (sql: string) =>
        (await client.query(sql))[0] as unknown as Record<string, unknown>[];
      const [current] = await rows("SELECT DATABASE() AS db");
      const target = await server.target(String(current!["db"]));
      const cwd = project();
      const ok = (args: string[], input = "") => {
        const result = run(cwd, args, input);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const path = (name: string) => join(cwd, "migrations", name);
      const author = (...statements: string[]) =>
        appendFileSync(path("draft.up.sql"), `${statements.join("\n")}\n`);
      /** `finalize` with every question it lists accepted. */
      const finalize = () => {
        ok(["finalize", "--write-decisions"]);
        const decisions = readFileSync(path("draft.decisions.json"), "utf8");
        const pending = '"resolution":{"action":"pending"}';
        assert.ok(decisions.includes(pending), decisions);
        writeFileSync(
          path("draft.decisions.json"),
          decisions.replaceAll(pending, '"resolution":{"action":"accept"}'),
        );
        ok(["finalize"]);
      };
      const people = () => rows("SELECT * FROM t ORDER BY id");
      const schema = (columns: string) =>
        `CREATE TABLE t (id INT PRIMARY KEY, name VARCHAR(100), visits INT${columns});
CREATE TABLE log (note VARCHAR(10));`;
      try {
        ok(["generate", "-"], schema(""));
        ok(["apply", target]);
        await client.query("INSERT INTO t VALUES (1, 'Ada', 0), (2, 'Alan', 5)");

        ok(["generate", "--draft", "-"], schema(", email VARCHAR(100)"));
        author(
          "UPDATE t SET name = 'Grace' WHERE id = 2;",
          "INSERT INTO t (id, name, visits) VALUES (3, 'Cy', 0);",
        );
        finalize();
        assert.equal(ok(["apply", target]), "Applied 000002.up.sql.\n");
        assert.deepEqual(await people(), [
          { email: null, id: 1, name: "Ada", visits: 0 },
          { email: null, id: 2, name: "Grace", visits: 5 },
          { email: null, id: 3, name: "Cy", visits: 0 },
        ]);
        assert.match(ok(["down", target]), /Rolled back 000002.down.sql/);
        // Down drops the column; the authored writes have no inverse.
        assert.deepEqual(await people(), [
          { id: 1, name: "Ada", visits: 0 },
          { id: 2, name: "Grace", visits: 5 },
          { id: 3, name: "Cy", visits: 0 },
        ]);
        await client.query("DELETE FROM t WHERE id = 3");
        assert.equal(ok(["apply", target]), "Applied 000002.up.sql.\n");

        // A data-only migration: the last INSERT of its group fails on a row the database holds,
        // and the statements before it roll back with it. `log` has no key, so a statement that ran
        // twice would leave two rows.
        ok(["generate", "--draft", "-"], schema(", email VARCHAR(100)"));
        author(
          "UPDATE t SET visits = 7 WHERE id = 1;",
          "INSERT INTO log VALUES ('run');",
          "INSERT INTO t (id, name, visits) VALUES (9, 'Zed', 0);",
        );
        finalize();
        await client.query("INSERT INTO t (id) VALUES (9)");
        const before = await people();
        const stopped = run(cwd, ["apply", target]);
        assert.equal(stopped.status, 1, stopped.stdout);
        assert.match(stopped.stderr, /Duplicate entry '9'/);
        assert.match(stopped.stderr, /were rolled back with their group/);
        assert.deepEqual(await people(), before);
        await client.query("DELETE FROM t WHERE id = 9");
        assert.equal(ok(["apply", target]), "Applied 000003.up.sql.\n");
        assert.equal(ok(["apply", target]), "Database is up to date.\n");
        assert.deepEqual(await rows("SELECT * FROM log"), [{ note: "run" }]);
        assert.deepEqual(
          (await people()).map(({ id, visits }) => [id, visits]),
          [
            [1, 7],
            [2, 5],
            [3, 0],
            [9, 0],
          ],
        );
      } finally {
        rmSync(cwd, { recursive: true });
      }
    });
  },
);

test(
  "CLI guards, accepts and fills MySQL type changes, and refuses an unguardable one",
  { skip: server.skip },
  async () => {
    await server.withDatabase(async (client) => {
      const rows = async (sql: string) =>
        (await client.query(sql))[0] as unknown as Record<string, unknown>[];
      const [current] = await rows("SELECT DATABASE() AS db");
      const target = await server.target(String(current!["db"]));
      const cwd = project();
      const columns: Record<string, string> = {
        name: "VARCHAR(10)",
        price: "DECIMAL(5, 2)",
        score: "DECIMAL(5, 2)",
        seq: "INT NOT NULL AUTO_INCREMENT",
        visits: "BIGINT",
      };
      let key = ", UNIQUE KEY (seq)";
      const schema = () =>
        `CREATE TABLE t (id INT PRIMARY KEY, ${Object.entries(columns)
          .map(([name, type]) => `${name} ${type}`)
          .join(", ")}${key});`;
      const content = async () => ({
        rows: await rows("SELECT * FROM t ORDER BY id"),
        table: await rows("SHOW CREATE TABLE t"),
      });
      const unchanged = () =>
        assert.match(succeed(cwd, ["generate", "-"], schema()).stdout, /^No schema changes\.$/m);
      /** Generates to `schema`, answering each question by its kind, or by `removal`. */
      const change = (answers: Record<string, object>) => {
        succeed(cwd, ["generate", "-", "--write-decisions=decisions.json"], schema());
        const path = join(cwd, "decisions.json");
        const review = JSON.parse(readFileSync(path, "utf8")) as {
          decisions: { kind?: string; resolution: object }[];
        };
        const asked = review.decisions.map((item) => item.kind ?? "removal");
        assert.deepEqual(asked.toSorted(), Object.keys(answers).toSorted());
        for (const decision of review.decisions) {
          decision.resolution = answers[decision.kind ?? "removal"]!;
        }
        writeFileSync(path, JSON.stringify(review));
        succeed(cwd, ["generate", "-", "--decisions", "decisions.json"], schema());
        rmSync(path);
      };
      const apply = () => {
        succeed(cwd, ["apply", target]);
        unchanged();
      };
      const refusedApply = async (column: string) => {
        const before = await content();
        const result = run(cwd, ["apply", target]);
        assert.equal(result.status, 1, result.stdout);
        assert.match(
          result.stderr,
          new RegExp(
            `type change: \`t\` has values that the conversion refuses or would alter \\(.*${column}.*\\)\\. Nothing was applied`,
          ),
        );
        assert.deepEqual(await content(), before);
      };
      const column = async (name: string) =>
        (await rows(`SELECT ${name} AS v FROM t ORDER BY id`)).map((row) => row["v"]);
      try {
        succeed(cwd, ["generate", "-"], schema());
        succeed(cwd, ["apply", target]);
        await client.query(
          "INSERT INTO t (id, price, score, visits, name) VALUES (1, 1.50, 1.50, 3000000000, 'Ada'), (2, 3, 2.50, 5, 'Alexandra')",
        );

        // A guarded loss: nothing is applied until the row is fixed.
        columns["price"] = "DECIMAL(5, 0)";
        change({ type_change_loss: { action: "guard" } });
        await refusedApply("price");
        await client.query("UPDATE t SET price = 2 WHERE id = 1");
        apply();
        assert.deepEqual(await column("price"), ["2", "3"]);
        // A type change has no generated down.
        const down = run(cwd, ["down", target]);
        assert.equal(down.status, 1, down.stdout);
        assert.match(down.stderr, /The up migration changed the type of t\.price\./);

        columns["score"] = "DECIMAL(5, 0)";
        change({ type_change_loss: { action: "accept_loss" } });
        apply();
        assert.deepEqual(await column("score"), ["2", "3"]);

        columns["visits"] = "INT";
        change({ type_change_failure: { action: "accept_failure" } });
        await refusedApply("visits");
        await client.query("UPDATE t SET visits = 7 WHERE id = 1");
        apply();
        assert.deepEqual(await column("visits"), [7, 5]);

        columns["name"] = "VARCHAR(3)";
        change({ type_change_failure: { fallback: { literal: "?" } } });
        apply();
        assert.deepEqual(await column("name"), ["Ada", "?"]);

        // MySQL accepts no CHECK on an AUTO_INCREMENT column.
        const migrations = filesOf(join(cwd, "migrations"));
        columns["seq"] = "TINYINT NOT NULL AUTO_INCREMENT";
        const refused = run(cwd, ["generate", "-"], schema());
        assert.equal(refused.status, 1, refused.stdout);
        assert.match(
          refused.stderr,
          /changing INT to TINYINT is not supported, because MySQL accepts no CHECK constraint on an AUTO_INCREMENT column \(error 3818\).*add a column of the new type, fill it with an authored UPDATE in a draft, then drop the old one/,
        );
        assert.deepEqual(filesOf(join(cwd, "migrations")), migrations);

        // The remedy of the message.
        columns["seq"] = "INT NOT NULL AUTO_INCREMENT";
        columns["number"] = "TINYINT";
        succeed(cwd, ["generate", "--draft", "-"], schema());
        appendFileSync(join(cwd, "migrations", "draft.up.sql"), "UPDATE t SET number = seq;\n");
        succeed(cwd, ["finalize"]);
        apply();
        delete columns["seq"];
        key = "";
        change({ removal: { action: "drop" } });
        apply();
        assert.deepEqual(await column("number"), [1, 2]);
      } finally {
        rmSync(cwd, { recursive: true });
      }
    });
  },
);

const FILL_POINT = "-- Fill: write the data step here.";

/** A project on its own database, for the `migrate` answer. */
const migrating = (body: (context: Migrating) => Promise<void>) =>
  server.withDatabase(async (client) => {
    const rows = async (sql: string) =>
      (await client.query(sql))[0] as unknown as Record<string, unknown>[];
    const [current] = await rows("SELECT DATABASE() AS db");
    const target = await server.target(String(current!["db"]));
    const cwd = project();
    const path = (name: string) => join(cwd, "migrations", name);
    const history = async () =>
      (await rows("SELECT id FROM `__uncutsql_migrations` ORDER BY id")).map((row) => row["id"]);
    /** The columns of `t` in order, and its definition as the server writes it. */
    const shape = async () => ({
      columns: (await rows("SHOW COLUMNS FROM t")).map((row) => row["Field"]),
      table: (await rows("SHOW CREATE TABLE t"))[0]!["Create Table"],
    });
    /** `generate` to `schema`, answering `migrate` to every question; returns the output. */
    const migrate = (schema: string) => {
      succeed(cwd, ["generate", "-", "--write-decisions=decisions.json"], schema);
      const file = join(cwd, "decisions.json");
      const review = JSON.parse(readFileSync(file, "utf8")) as {
        decisions: { resolution: object }[];
      };
      for (const decision of review.decisions) {
        decision.resolution = { action: "migrate" };
      }
      writeFileSync(file, JSON.stringify(review));
      const result = succeed(cwd, ["generate", "-", "--decisions", "decisions.json"], schema);
      rmSync(file);
      return result.stdout;
    };
    /** Writes `statements` at the fill point of `file`, or at its end. */
    const fill = (file: "draft.up.sql" | "draft.down.sql", ...statements: string[]) => {
      const lines = readFileSync(path(file), "utf8").split("\n");
      let at = lines.indexOf(FILL_POINT) + 1;
      assert.notEqual(at, 0, lines.join("\n"));
      while (lines[at]!.startsWith("-- ")) {
        at += 1;
      }
      lines.splice(at, 0, ...statements);
      writeFileSync(path(file), lines.join("\n"));
    };
    /** `finalize` with every question it lists accepted; returns the questions and the output. */
    const finalize = () => {
      succeed(cwd, ["finalize", "--write-decisions"]);
      const file = path("draft.decisions.json");
      const review = existsSync(file)
        ? (JSON.parse(readFileSync(file, "utf8")) as {
            decisions: { resolution: object }[];
          })
        : { decisions: [] };
      const questions = review.decisions.map((decision) => structuredClone(decision));
      for (const decision of review.decisions) {
        decision.resolution = { action: "accept" };
      }
      if (questions.length > 0) {
        writeFileSync(file, JSON.stringify(review));
      }
      return { output: succeed(cwd, ["finalize"]).stdout, questions };
    };
    try {
      await body({ cwd, fill, finalize, history, migrate, path, rows, shape, target });
    } finally {
      rmSync(cwd, { recursive: true });
    }
  });

interface Migrating {
  cwd: string;
  fill: (file: "draft.up.sql" | "draft.down.sql", ...statements: string[]) => void;
  finalize: () => { output: string; questions: object[] };
  history: () => Promise<unknown[]>;
  migrate: (schema: string) => string;
  path: (name: string) => string;
  rows: (sql: string) => Promise<Record<string, unknown>[]>;
  shape: () => Promise<{ columns: unknown[]; table: unknown }>;
  target: string;
}

/** Takes the loss of what the up added in the draft's down: each guard goes, its answer is `drop`. */
const dropAdded = (file: string) =>
  writeFileSync(
    file,
    readFileSync(file, "utf8")
      .replaceAll("drop_if_empty", "drop")
      .split("\n")
      .filter((line) => !line.includes("__uncutsql_guard_"))
      .join("\n"),
  );

test(
  "CLI migrates a split column, a retyped column and a fallback on MySQL, up and down",
  { skip: server.skip },
  () =>
    migrating(async ({ cwd, fill, finalize, migrate, path, rows, shape, target }) => {
      const tables = {
        p: "code VARCHAR(20) PRIMARY KEY",
        people: "id INT PRIMARY KEY, full_name VARCHAR(100) NOT NULL, visits INT",
        t: "id INT PRIMARY KEY, ref VARCHAR(20), visits INT, KEY t_ref (ref), CONSTRAINT t_ref_set CHECK (ref <> ''), CONSTRAINT t_ref_p FOREIGN KEY (ref) REFERENCES p (code)",
        u: "id INT PRIMARY KEY, code VARCHAR(2), visits INT",
      };
      const schema = () =>
        Object.entries(tables)
          .map(([name, columns]) => `CREATE TABLE ${name} (${columns});`)
          .join("\n");
      const content = async (table: string) => ({
        columns: (await rows(`SHOW COLUMNS FROM ${table}`)).map((row) => row["Field"]),
        rows: await rows(`SELECT * FROM ${table} ORDER BY id`),
      });
      succeed(cwd, ["generate", "-"], schema());
      succeed(cwd, ["apply", target]);
      await rows("INSERT INTO p VALUES ('a'), ('b')");
      await rows("INSERT INTO people VALUES (1, 'Ada Lovelace', 1), (2, 'Alan Turing', 2)");
      await rows("INSERT INTO t VALUES (1, 'a', 1), (2, 'b', 2), (3, NULL, 3)");
      await rows("INSERT INTO u VALUES (1, '12', 1), (2, 'ab', 2), (3, NULL, 3)");

      // A column split into a NOT NULL one.
      const split = await content("people");
      tables.people =
        "id INT PRIMARY KEY, first_name VARCHAR(50) NOT NULL, last_name VARCHAR(50), visits INT";
      assert.match(migrate(schema()), /^people\.full_name \(removed, migrate\)$/m);
      assert.match(
        readFileSync(path("draft.up.sql"), "utf8"),
        /^-- people\.full_name still holds the old values\.$/m,
      );
      fill(
        "draft.up.sql",
        "UPDATE people SET first_name = CAST(SUBSTRING_INDEX(full_name, ' ', 1) AS CHAR(50)), last_name = CAST(SUBSTRING_INDEX(full_name, ' ', -1) AS CHAR(50));",
      );
      fill(
        "draft.down.sql",
        "UPDATE people SET full_name = CAST(CONCAT(first_name, ' ', last_name) AS CHAR(100));",
      );
      dropAdded(path("draft.down.sql"));
      // Writing the columns that the draft adds asks nothing.
      assert.deepEqual(finalize(), {
        output:
          "Finalized migrations/000002.up.sql\nUpdated migrations/uncutsql.lock.json\n" +
          "Cost preview of 000002.up.sql:\n" +
          "  statement 2: may update every row of people\n" +
          "  statement 3: rewrites every row of people and rebuilds its indexes\n",
        questions: [],
      });
      const parts = {
        columns: ["id", "first_name", "last_name", "visits"],
        rows: [
          { first_name: "Ada", id: 1, last_name: "Lovelace", visits: 1 },
          { first_name: "Alan", id: 2, last_name: "Turing", visits: 2 },
        ],
      };
      succeed(cwd, ["apply", target]);
      assert.deepEqual(await content("people"), parts);
      succeed(cwd, ["down", target]);
      assert.deepEqual(await content("people"), split);
      succeed(cwd, ["apply", target]);
      assert.deepEqual(await content("people"), parts);

      // A retyped column in the middle of a table, with an index, a CHECK and a foreign key.
      const wide = { content: await content("t"), shape: await shape() };
      tables.t = tables.t.replace("ref VARCHAR(20)", "ref VARCHAR(10)");
      assert.match(migrate(schema()), /^t\.ref \(type change, migrate\)$/m);
      assert.match(
        readFileSync(path("draft.up.sql"), "utf8"),
        /^-- t\.__uncutsql_old_ref still holds the old values\.$/m,
      );
      fill("draft.up.sql", "UPDATE t SET ref = CAST(__uncutsql_old_ref AS CHAR(10));");
      fill("draft.down.sql", "UPDATE t SET ref = __uncutsql_old_ref;");
      assert.deepEqual(finalize().questions, []);
      succeed(cwd, ["apply", target]);
      const narrow = await shape();
      assert.deepEqual(narrow.columns, wide.shape.columns);
      assert.deepEqual(narrow.table, String(wide.shape.table).replace("(20)", "(10)"));
      assert.deepEqual(await content("t"), wide.content);
      succeed(cwd, ["down", target]);
      assert.deepEqual(await shape(), wide.shape);
      assert.deepEqual(await content("t"), wide.content);
      succeed(cwd, ["apply", target]);
      assert.deepEqual(await shape(), narrow);
      assert.match(succeed(cwd, ["generate", "-"], schema()).stdout, /^No schema changes\.$/m);

      // A fallback that VARCHAR(2) cannot hold is filled by the generated script.
      tables.u = "id INT PRIMARY KEY, code INT, visits INT";
      succeed(cwd, ["generate", "-", "--write-decisions=decisions.json"], schema());
      const file = join(cwd, "decisions.json");
      const review = JSON.parse(readFileSync(file, "utf8")) as {
        decisions: { kind: string; resolution: object }[];
      };
      for (const decision of review.decisions) {
        decision.resolution =
          decision.kind === "type_change_loss"
            ? { action: "accept_loss" }
            : { fallback: { literal: 1000 } };
      }
      writeFileSync(file, JSON.stringify(review));
      succeed(cwd, ["generate", "-", "--decisions", "decisions.json"], schema());
      succeed(cwd, ["apply", target]);
      assert.deepEqual(await content("u"), {
        columns: ["id", "code", "visits"],
        rows: [
          { code: 12, id: 1, visits: 1 },
          { code: 1000, id: 2, visits: 2 },
          { code: null, id: 3, visits: 3 },
        ],
      });
      assert.match(succeed(cwd, ["generate", "-"], schema()).stdout, /^No schema changes\.$/m);
    }),
);

test(
  "CLI resumes a failed MySQL contract up and down, and applies a regenerated carried fill",
  { skip: server.skip },
  () =>
    migrating(async ({ cwd, fill, finalize, history, migrate, path, rows, shape, target }) => {
      const schema = (columns: string) => `CREATE TABLE t (id INT PRIMARY KEY, ${columns});`;
      const content = () => rows("SELECT * FROM t ORDER BY id");
      succeed(cwd, ["generate", "-"], schema("n INT NOT NULL, visits INT NOT NULL"));
      succeed(cwd, ["apply", target]);
      await rows("INSERT INTO t VALUES (1, 10, 0), (2, 20, 0), (3, 30, 0)");

      // Each fill leaves one row NULL, and counts its runs in `visits`.
      migrate(schema("total BIGINT NOT NULL, visits INT NOT NULL"));
      fill(
        "draft.up.sql",
        "UPDATE t SET total = CAST(n + 1 AS SIGNED) WHERE id <> 3;",
        "UPDATE t SET visits = CAST(visits + 1 AS SIGNED);",
      );
      fill(
        "draft.down.sql",
        "UPDATE t SET n = CAST(total - 1 AS SIGNED) WHERE id <> 2;",
        "UPDATE t SET visits = CAST(visits - 1 AS SIGNED);",
      );
      dropAdded(path("draft.down.sql"));
      finalize();

      const stopped = run(cwd, ["apply", target]);
      assert.equal(stopped.status, 1, stopped.stdout);
      assert.equal(
        stopped.stderr,
        "Migration 2 stopped at statement 4 of 4 (ALTER TABLE t DROP COLUMN n, MODIFY COLUMN total BIGINT NOT NULL): Invalid use of NULL value. Statements 1–3 are committed, because MySQL commits each DDL statement. Fix the cause, then run apply again to resume at statement 4.\n",
      );
      assert.deepEqual(await history(), [1]);
      assert.deepEqual(await content(), [
        { id: 1, n: 10, total: 11, visits: 1 },
        { id: 2, n: 20, total: 21, visits: 1 },
        { id: 3, n: 30, total: null, visits: 1 },
      ]);
      await rows("UPDATE t SET total = 100 WHERE id = 3");
      assert.equal(succeed(cwd, ["apply", target]).stdout, "Applied 000002.up.sql.\n");
      const filled = [
        { id: 1, total: 11, visits: 1 },
        { id: 2, total: 21, visits: 1 },
        { id: 3, total: 100, visits: 1 },
      ];
      assert.deepEqual(await content(), filled);
      assert.deepEqual((await shape()).columns, ["id", "total", "visits"]);

      const stoppedDown = run(cwd, ["down", target]);
      assert.equal(stoppedDown.status, 1, stoppedDown.stdout);
      assert.equal(
        stoppedDown.stderr,
        "The rollback of migration 2 stopped at statement 4 of 4 (ALTER TABLE t DROP COLUMN total, MODIFY COLUMN n INT NOT NULL): Invalid use of NULL value. Statements 1–3 are committed, because MySQL commits each DDL statement. Fix the cause, then run down again to resume at statement 4.\n",
      );
      assert.deepEqual(await history(), [1, 2]);
      assert.deepEqual(await content(), [
        { id: 1, n: 10, total: 11, visits: 0 },
        { id: 2, n: null, total: 21, visits: 0 },
        { id: 3, n: 99, total: 100, visits: 0 },
      ]);
      await rows("UPDATE t SET n = 20 WHERE id = 2");
      assert.equal(succeed(cwd, ["down", target]).stdout, "Rolled back 000002.down.sql.\n");
      assert.deepEqual(await history(), [1]);
      assert.deepEqual(await content(), [
        { id: 1, n: 10, visits: 0 },
        { id: 2, n: 20, visits: 0 },
        { id: 3, n: 99, visits: 0 },
      ]);
      assert.deepEqual((await shape()).columns, ["id", "n", "visits"]);
      // The up fill leaves the same row NULL again.
      assert.equal(run(cwd, ["apply", target]).status, 1);
      await rows("UPDATE t SET total = 100 WHERE id = 3");
      succeed(cwd, ["apply", target]);

      // Another migration lands while a draft is open: finalize regenerates the draft over it
      // and carries the fill.
      const config = join(cwd, "uncutsql.config.json");
      writeFileSync(
        config,
        JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), schema: "schema.sql" }),
      );
      cpSync(join(cwd, "migrations"), join(cwd, "other"), { recursive: true });
      migrate(schema("total BIGINT NOT NULL, hits INT NOT NULL"));
      fill("draft.up.sql", "UPDATE t SET hits = visits;");
      succeed(
        cwd,
        ["generate", "-", "other"],
        schema("total BIGINT NOT NULL, visits INT NOT NULL, note INT"),
      );
      for (const name of readdirSync(join(cwd, "other"))) {
        cpSync(join(cwd, "other", name), path(name));
      }
      writeFileSync(
        join(cwd, "schema.sql"),
        schema("total BIGINT NOT NULL, hits INT NOT NULL, note INT"),
      );
      dropAdded(path("draft.down.sql"));
      const regenerated = succeed(cwd, ["finalize"]).stdout;
      assert.match(
        readFileSync(path("000004.up.sql"), "utf8"),
        /^-- Expand\n[^]*^UPDATE t SET hits = visits;$[^]*^-- Contract$/m,
      );
      assert.match(regenerated, /^Finalized migrations\/000004\.up\.sql$/m);
      succeed(cwd, ["apply", target]);
      assert.deepEqual(await content(), [
        { hits: 1, id: 1, note: null, total: 11 },
        { hits: 1, id: 2, note: null, total: 21 },
        { hits: 1, id: 3, note: null, total: 100 },
      ]);
      assert.match(succeed(cwd, ["generate"]).stdout, /^No schema changes\.$/m);
    }),
);

/** The files under `directory`, by path, with their bytes. */
const filesOf = (directory: string) =>
  Object.fromEntries(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .toSorted()
      .map((path) => [relative(directory, path), readFileSync(path)]),
  );

/** A schema in the spelling that `extract` writes: charsets, names, supporting indexes
 * and qualified view columns. */
const spelled = `CREATE TABLE authors (
  id INT NOT NULL,
  name VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL,
  PRIMARY KEY (id)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE TABLE books (
  id INT NOT NULL,
  author_id INT NOT NULL,
  price INT NOT NULL DEFAULT 10,
  total INT GENERATED ALWAYS AS (price * 2) STORED,
  PRIMARY KEY (id),
  KEY books_author (author_id),
  KEY books_by_price (price),
  CONSTRAINT books_author_fk FOREIGN KEY (author_id) REFERENCES authors (id),
  CONSTRAINT books_priced CHECK (price > 0)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE VIEW prices AS SELECT books.id AS id, books.price AS price FROM books;`;

/** Empties `database`, so that extracted files keep their paths, and builds it from `files` in the
 * project `cwd`: `generate` then finds no change and `extract` writes the same files. */
const rebuildFrom = async (
  client: { query(sql: string): Promise<unknown> },
  database: string,
  cwd: string,
  files: string,
) => {
  const target = await server.target(database);
  await client.query(`DROP DATABASE \`${database}\``);
  await client.query(`CREATE DATABASE \`${database}\``);
  succeed(cwd, ["generate", files]);
  succeed(cwd, ["apply", target]);
  assert.match(succeed(cwd, ["generate", files]).stdout, /^No schema changes\.$/m);
  succeed(cwd, ["extract", target, "extracted"]);
  assert.deepEqual(filesOf(join(cwd, "extracted")), filesOf(files));
};

test("CLI extracts a MySQL database that generate and apply rebuild", { skip: server.skip }, () =>
  server.withDatabase(async (client) => {
    const [rows] = await client.query("SELECT DATABASE() AS db");
    const database = String((rows as unknown as Record<string, unknown>[])[0]!["db"]);
    const target = await server.target(database);
    const source = project();
    const rebuilt = project();
    try {
      succeed(source, ["generate", "-"], spelled);
      succeed(source, ["apply", target]);
      succeed(source, ["extract", target, "extracted"]);
      const extracted = filesOf(join(source, "extracted"));
      assert.deepEqual(Object.keys(extracted), [
        join("2-tables", database, "authors.uncut.sql"),
        join("2-tables", database, "books.uncut.sql"),
        join("3-views", database, "prices.uncut.sql"),
      ]);
      assert.match(succeed(source, ["generate", "extracted"]).stdout, /^No schema changes\.$/m);

      await client.query("CREATE PROCEDURE untouched() SELECT 1");
      const omission = `unsupported procedure ${database}.untouched`;
      const refused = run(source, ["extract", target, "refused"]);
      assert.equal(refused.status, 1, refused.stdout);
      assert.ok(refused.stderr.includes(`Cannot extract 1 objects:\n${omission}`), refused.stderr);
      assert.ok(!existsSync(join(source, "refused")));
      const partial = succeed(source, ["extract", target, "partial", "--allow-omissions"]);
      assert.ok(partial.stderr.includes(`Omitted 1 objects:\n${omission}`), partial.stderr);
      assert.deepEqual(filesOf(join(source, "partial")), extracted);

      await rebuildFrom(client, database, rebuilt, join(source, "extracted"));
    } finally {
      rmSync(source, { recursive: true });
      rmSync(rebuilt, { recursive: true });
    }
  }),
);

test(
  "CLI extracts the MySQL demo schema, whose migrations declare no charset",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      const [rows] = await client.query("SELECT DATABASE() AS db");
      const database = String((rows as unknown as Record<string, unknown>[])[0]!["db"]);
      const target = await server.target(database);
      const source = project();
      const rebuilt = project();
      const schema = fileURLToPath(new URL("../examples/codegen-mysql/schema", import.meta.url));
      try {
        succeed(source, ["generate", schema]);
        succeed(source, ["apply", target]);
        const extraction = succeed(source, ["extract", target, "extracted"]);
        assert.doesNotMatch(extraction.stderr, /Omitted/);
        assert.deepEqual(Object.keys(filesOf(join(source, "extracted"))), [
          join("2-tables", database, "accounts.uncut.sql"),
          join("2-tables", database, "orders.uncut.sql"),
          join("3-views", database, "order_totals.uncut.sql"),
        ]);

        // The extracted files write the charsets that these migrations leave out. The TEXT column
        // `note` may hold characters that take more bytes in utf8mb4, so it asks its failure
        // question; every other column keeps every value.
        succeed(source, ["generate", "extracted", "--write-decisions", "decisions.json"]);
        const path = join(source, "decisions.json");
        const review = JSON.parse(readFileSync(path, "utf8")) as {
          decisions: { column?: string; resolution: { action: string } }[];
        };
        const pending = review.decisions.filter((item) => item.resolution.action === "pending");
        assert.deepEqual(
          pending.map((item) => item.column),
          ["note"],
        );
        pending[0]!.resolution = { action: "accept_failure" };
        writeFileSync(path, JSON.stringify(review));
        succeed(source, ["generate", "extracted", "--decisions", "decisions.json"]);
        succeed(source, ["apply", target]);
        assert.match(succeed(source, ["generate", "extracted"]).stdout, /^No schema changes\.$/m);

        await rebuildFrom(client, database, rebuilt, join(source, "extracted"));
      } finally {
        rmSync(source, { recursive: true });
        rmSync(rebuilt, { recursive: true });
      }
    }),
);

/** A database that UncutSQL did not create; `lookup` holds the external table. */
const untracked = (lookup: string, { check = "price > 0", indexed = true } = {}) => [
  `CREATE TABLE authors (
    id INT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    country_id INT NOT NULL,
    CONSTRAINT authors_country FOREIGN KEY (country_id) REFERENCES \`${lookup}\`.countries (id)
  )`,
  `CREATE TABLE books (
    id INT PRIMARY KEY,
    author_id INT NOT NULL,
    price INT NOT NULL,
    KEY books_author (author_id),
    ${indexed ? "KEY books_by_price (price)," : ""}
    CONSTRAINT books_author_fk FOREIGN KEY (author_id) REFERENCES authors (id),
    CONSTRAINT books_priced CHECK (${check})
  )`,
  "CREATE VIEW prices AS SELECT id, price FROM books",
  "INSERT INTO authors VALUES (1, 'Ada', 1)",
  "INSERT INTO books VALUES (10, 1, 25)",
];

test(
  "CLI adopts a MySQL database built outside UncutSQL, then compacts its chain with data",
  { skip: server.skip },
  () =>
    server.withDatabase(async (client) => {
      const query = async (sql: string) =>
        (await client.query(sql))[0] as unknown as Record<string, unknown>[];
      const database = String((await query("SELECT DATABASE() AS db"))[0]!["db"]);
      const target = await server.target(database);
      const extras: string[] = [];
      /** An empty database on the same server, dropped when the test ends. */
      const extra = async (suffix: string) => {
        const name = `${database}_${suffix}`;
        await query(`CREATE DATABASE \`${name}\``);
        extras.push(name);
        return { name, url: await server.target(name) };
      };
      const build = async (name: string, statements: readonly string[]) => {
        await query(`USE \`${name}\``);
        for (const statement of statements) {
          await query(statement);
        }
        await query(`USE \`${database}\``);
      };
      const tables = async (name: string) =>
        (await query(`SHOW FULL TABLES FROM \`${name}\` WHERE Table_type = 'BASE TABLE'`))
          .map((row) => String(Object.values(row)[0]))
          .toSorted();
      const content = async (name: string, table: string) =>
        query(`SELECT * FROM \`${name}\`.\`${table}\` ORDER BY id`);
      const cwd = project();
      const migrations = join(cwd, "migrations");
      /** Writes a schema file beside the extracted ones. */
      const declare = (file: string, sql: string) =>
        writeFileSync(join(cwd, "extracted", file), `${sql}\n`);
      const unchanged = () =>
        assert.match(succeed(cwd, ["generate", "extracted"]).stdout, /^No schema changes\.$/m);
      const refused = (args: string[], message: RegExp) => {
        const result = run(cwd, args);
        assert.equal(result.status, 1, result.stdout);
        assert.match(result.stderr, message);
      };
      try {
        const lookup = await extra("lookup");
        await build(lookup.name, [
          "CREATE TABLE countries (id INT PRIMARY KEY)",
          "INSERT INTO countries VALUES (1)",
        ]);
        await build(database, untracked(lookup.name));
        const rows = async () => ({
          authors: await content(database, "authors"),
          books: await content(database, "books"),
        });
        const built = await rows();

        const extraction = succeed(cwd, ["extract", target, "extracted"]);
        assert.match(extraction.stdout, /then run adopt at migration 1/);
        succeed(cwd, ["generate", "extracted", "--confirm-externals"]);
        refused(
          ["apply", target],
          /nonempty database without migration history\. Use adopt <database> <migration-number>/,
        );
        assert.equal(
          succeed(cwd, ["adopt", target, "1"]).stdout,
          "Initialized database history through migration 1.\n",
        );
        unchanged();
        assert.equal(succeed(cwd, ["apply", target]).stdout, "Database is up to date.\n");
        assert.deepEqual(await rows(), built);

        const copy = await extra("copy");
        await build(copy.name, untracked(lookup.name, { check: "price >= 0", indexed: false }));
        refused(
          ["adopt", copy.url, "1"],
          /^Database schema differs from the schema at migration 1: TableChanged \{"name":"books"\}$/m,
        );
        assert.deepEqual(
          await query(`SHOW TABLES FROM \`${copy.name}\` LIKE '\\_\\_uncutsql%'`),
          [],
        );

        // Migration 2 is structural, migration 3 writes data, migration 4 follows the baseline.
        declare("4-index.uncut.sql", "CREATE INDEX authors_by_name ON authors (name);");
        succeed(cwd, ["generate", "extracted"]);
        succeed(cwd, ["apply", target]);
        const genres = (check: string) =>
          `CREATE TABLE genres (id INT PRIMARY KEY, name VARCHAR(20) NOT NULL, parent_id INT, CONSTRAINT genres_parent FOREIGN KEY (parent_id) REFERENCES genres (id)${check});`;
        declare("5-genres.uncut.sql", genres(""));
        succeed(cwd, ["generate", "--draft", "extracted"]);
        appendFileSync(
          join(migrations, "draft.up.sql"),
          [
            "INSERT INTO genres VALUES (1, 'Fiction', NULL), (2, 'Poems', 1);",
            "UPDATE genres SET name = 'Poetry' WHERE id = 2;",
            "UPDATE authors SET name = 'Ada Lovelace' WHERE id = 1;",
            "",
          ].join("\n"),
        );
        succeed(cwd, ["finalize", "--write-decisions"]);
        const decisions = join(migrations, "draft.decisions.json");
        if (existsSync(decisions)) {
          writeFileSync(
            decisions,
            readFileSync(decisions, "utf8").replaceAll(
              '"resolution":{"action":"pending"}',
              '"resolution":{"action":"accept"}',
            ),
          );
          succeed(cwd, ["finalize"]);
        }
        succeed(cwd, ["apply", target]);

        const data = await extra("data");
        succeed(cwd, ["apply", data.url]);
        await query(`DROP TABLE \`${data.name}\`.__uncutsql_migrations`);
        await query(`DROP TABLE \`${data.name}\`.__uncutsql_progress`);
        refused(
          ["adopt", data.url, "3"],
          /authored data statements: 000003\.up\.sql\..*--confirm-data/,
        );
        assert.equal(
          succeed(cwd, ["adopt", data.url, "3", "--confirm-data"]).stdout,
          "Initialized database history through migration 3.\n",
        );

        declare("5-genres.uncut.sql", genres(", CONSTRAINT genres_id CHECK (id > 0)"));
        succeed(cwd, ["generate", "extracted"]);
        cpSync(migrations, join(cwd, "original"), { recursive: true });

        const before = filesOf(migrations);
        refused(
          ["compact", "3", "--yes"],
          /MySQL compaction replays migrations in a database: pass --replay-database/,
        );
        assert.deepEqual(filesOf(migrations), before);
        const replay = await extra("replay");
        succeed(cwd, ["compact", "3", "--yes", "--replay-database", replay.url]);
        assert.deepEqual(Object.keys(filesOf(migrations)), [
          "000004.down.sql",
          "000004.up.sql",
          "baseline-000003.down.sql",
          "baseline-000003.up.sql",
          "uncutsql.lock.json",
        ]);
        assert.deepEqual(await tables(replay.name), []);
        // `verify` seeds its replay with the externals of the configured schema.
        const config = join(cwd, "uncutsql.config.json");
        writeFileSync(
          config,
          JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), schema: "extracted" }),
        );
        const verified = succeed(cwd, ["verify"]);
        assert.equal(verified.stderr, "");
        assert.doesNotMatch(verified.stdout, /warning/i);
        unchanged();

        const fresh = await extra("fresh");
        const original = await extra("original");
        succeed(cwd, ["apply", fresh.url]);
        succeed(cwd, ["apply", original.url, "original"]);
        const names = await tables(fresh.name);
        assert.deepEqual(names, await tables(original.name));
        const definition = async (name: string, table: string) =>
          (await query(`SHOW CREATE TABLE \`${name}\`.\`${table}\``))[0]!["Create Table"];
        for (const table of names) {
          assert.equal(
            await definition(fresh.name, table),
            await definition(original.name, table),
            table,
          );
        }
        assert.deepEqual(await content(fresh.name, "genres"), [
          { id: 1, name: "Fiction", parent_id: null },
          { id: 2, name: "Poetry", parent_id: 1 },
        ]);
        assert.deepEqual(
          await content(original.name, "genres"),
          await content(fresh.name, "genres"),
        );

        assert.equal(succeed(cwd, ["apply", target]).stdout, "Applied 000004.up.sql.\n");
        assert.equal(succeed(cwd, ["down", target]).stdout, "Rolled back 000004.down.sql.\n");
        refused(["down", target], /Cannot roll back past compacted baseline 3\./);
        assert.deepEqual((await rows()).books, built.books);
      } finally {
        rmSync(cwd, { recursive: true });
        await query(`USE \`${database}\``);
        // The test's own database still references `lookup`.
        await query("SET foreign_key_checks = 0");
        for (const name of extras) {
          await query(`DROP DATABASE \`${name}\``);
        }
      }
    }),
);

test("the CLI package has no MySQL dependency", () => {
  const cli = JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve("@uncutsql/cli/package.json")), "utf8"),
  );
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const name of Object.keys(cli[field] ?? {})) {
      assert.doesNotMatch(name, /mysql/, `${field} of @uncutsql/cli`);
    }
  }
});
