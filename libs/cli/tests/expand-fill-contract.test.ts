// The expand, fill and contract workflow on bundled SQLite, through the CLI (ADR 0047).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const sqliteDialect = new URL("../../sqlite/src/index.ts", import.meta.url).href;
const sqliteDriver = new URL("../../sqlite-driver/src/index.ts", import.meta.url).href;

// The SQLite driver needs `DatabaseSync.setAuthorizer`, which Node.js has since 24.10.
const withSqliteDriver =
  typeof DatabaseSync.prototype.setAuthorizer === "function"
    ? {}
    : { skip: "the SQLite driver needs Node.js 24.10 or later" };

/** A project whose `before` schema is applied to `target.sqlite` and holds the `seed` rows. */
const withProject = (before: string, seed: string, body: (project: Project) => void) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-expand-"));
  try {
    const path = (file: string) => join(cwd, file);
    const read = (file: string) => readFileSync(path(file), "utf8");
    const write = (file: string, value: string) => writeFileSync(path(file), value);
    const cmd = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
    const run = (...args: string[]) => {
      const result = cmd(...args);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const database = <T>(use: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(path("target.sqlite"));
      try {
        return use(db);
      } finally {
        db.close();
      }
    };
    const rows = (sql: string) =>
      database((db) =>
        db
          .prepare(sql)
          .all()
          .map((row) => ({ ...row })),
      );
    write(
      "uncutsql.config.json",
      JSON.stringify({ dialect: sqliteDialect, driver: sqliteDriver, schema: "schema.sql" }),
    );
    write("schema.sql", before);
    run("generate");
    run("apply", "target.sqlite");
    database((db) => db.exec(seed));

    /** Changes the schema and answers `migrate` to every question; returns the `generate` run. */
    const migrate = (after: string) => {
      write("schema.sql", after);
      run("generate", "--write-decisions", "choices.json");
      const document = JSON.parse(read("choices.json"));
      assert.ok(document.decisions.length);
      for (const item of document.decisions) {
        item.resolution = { action: "migrate" };
      }
      write("choices.json", JSON.stringify(document));
      return cmd("generate", "--decisions", "choices.json");
    };
    /** Drafts the change and writes `fill` at the end of the Fill phase. */
    const draft = (after: string, fill: string) => {
      const result = migrate(after);
      assert.equal(result.status, 0, result.stderr);
      const up = read("migrations/draft.up.sql");
      assert.match(
        up,
        /^-- Expand$[^]*^-- Fill: write the data step here\.$[^]*still holds the old values\.\n-- Contract$/m,
      );
      write(
        "migrations/draft.up.sql",
        up.replace(/^-- Contract$/m, () => `${fill}\n-- Contract`),
      );
      return up;
    };
    /**
     * Accepts the overwrite questions, which must be about `overwritten` (a fill of a reused name
     * counts as a column of the parent, ADR 0046 Decision 4), then finalizes and returns the
     * migration.
     */
    const finalize = (...overwritten: (string | undefined)[]) => {
      if (overwritten.length) {
        run("finalize", "--write-decisions");
        const answers = read("migrations/draft.decisions.json");
        assert.deepEqual(
          JSON.parse(answers).decisions.map(
            ({ question }: { question: string }) =>
              /overwrites `(.*)` on every row/.exec(question)?.[1],
          ),
          overwritten,
        );
        write(
          "migrations/draft.decisions.json",
          answers.replaceAll('{"action":"pending"}', '{"action":"accept"}'),
        );
      }
      run("finalize");
      return read("migrations/000002.up.sql");
    };
    const schema = () =>
      rows(
        "SELECT type, name, sql FROM sqlite_schema WHERE name <> '__uncutsql_migrations' ORDER BY name",
      );
    const columns = (table: string) =>
      rows(
        `SELECT name, type, "notnull" AS required FROM pragma_table_info('${table}') ORDER BY cid`,
      );
    body({
      cmd,
      columns,
      draft,
      exists: (file) => existsSync(path(file)),
      finalize,
      migrate,
      read,
      rows,
      run,
      schema,
      write,
    });
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
};

interface Project {
  readonly cmd: (...args: string[]) => SpawnSyncReturns<string>;
  readonly columns: (table: string) => Record<string, unknown>[];
  readonly draft: (after: string, fill: string) => string;
  readonly exists: (file: string) => boolean;
  readonly finalize: (...overwritten: (string | undefined)[]) => string;
  readonly migrate: (after: string) => SpawnSyncReturns<string>;
  readonly read: (file: string) => string;
  readonly rows: (sql: string) => Record<string, unknown>[];
  readonly run: (...args: string[]) => string;
  readonly schema: () => Record<string, unknown>[];
  readonly write: (file: string, value: string) => void;
}

/** The tables that a script rebuilds, one entry per rebuild. */
const rebuilt = (script: string) => {
  const created = script.match(/^CREATE TABLE "main"\."__uncutsql_rebuild\w*"/gm) ?? [];
  const renamed = Array.from(
    script.matchAll(/^ALTER TABLE "main"\."__uncutsql_rebuild\w*" RENAME TO "(\w+)";$/gm),
    (match) => match[1]!,
  );
  assert.equal(created.length, renamed.length, script);
  return renamed.sort();
};

const column = (name: string, type: string, required = 0) => ({ name, required, type });

test("sqlite: a split column carries its data", withSqliteDriver, () => {
  withProject(
    "CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT);",
    "INSERT INTO users VALUES (1, 'Ada Lovelace'), (2, 'Alan Turing')",
    ({ columns, draft, finalize, rows, run, schema }) => {
      const up = draft(
        "CREATE TABLE users (id INTEGER PRIMARY KEY, first_name TEXT, last_name TEXT);",
        `UPDATE users SET
  first_name = substr(full_name, 1, instr(full_name, ' ') - 1),
  last_name = substr(full_name, instr(full_name, ' ') + 1);`,
      );
      assert.match(up, /^-- main\.users\.full_name still holds the old values\.$/m);
      assert.deepEqual(rebuilt(finalize()), ["users"]);
      run("apply", "target.sqlite");
      assert.deepEqual(rows("SELECT * FROM users ORDER BY id"), [
        { first_name: "Ada", id: 1, last_name: "Lovelace" },
        { first_name: "Alan", id: 2, last_name: "Turing" },
      ]);
      assert.deepEqual(columns("users"), [
        column("id", "INTEGER"),
        column("first_name", "TEXT"),
        column("last_name", "TEXT"),
      ]);
      assert.deepEqual(
        schema().map(({ name }) => name),
        ["users"],
      );
    },
  );
});

const priced = {
  after: "CREATE TABLE items (id INTEGER PRIMARY KEY, cents INTEGER NOT NULL);",
  before: "CREATE TABLE items (id INTEGER PRIMARY KEY, price REAL);",
  seed: "INSERT INTO items VALUES (1, 1.5), (2, 20.25)",
};

test("sqlite: a new NOT NULL column is filled from existing data", withSqliteDriver, () => {
  withProject(priced.before, priced.seed, ({ columns, draft, finalize, rows, run }) => {
    const up = draft(priced.after, "UPDATE items SET cents = CAST(price * 100 AS INTEGER);");
    // Relaxed until the contract rebuild.
    assert.match(up, /^ALTER TABLE "main"\."items" ADD COLUMN "cents" INTEGER;$/m);
    assert.deepEqual(rebuilt(finalize()), ["items"]);
    run("apply", "target.sqlite");
    assert.deepEqual(rows("SELECT * FROM items ORDER BY id"), [
      { cents: 150, id: 1 },
      { cents: 2025, id: 2 },
    ]);
    assert.deepEqual(columns("items"), [column("id", "INTEGER"), column("cents", "INTEGER", 1)]);
  });
});

test("sqlite: an unfilled NOT NULL column aborts apply and rolls back", withSqliteDriver, () => {
  withProject(priced.before, priced.seed, ({ cmd, draft, finalize, read, rows, schema, write }) => {
    draft(priced.after, "");
    // An empty fill, or one reading the column only in a `WHERE`, does not pass finalize.
    const empty = read("migrations/draft.up.sql");
    for (const fill of ["", "UPDATE items SET cents = 0 WHERE price IS NOT NULL;"]) {
      write(
        "migrations/draft.up.sql",
        empty.replace(/^-- Contract$/m, () => `${fill}\n-- Contract`),
      );
      const refused = cmd("finalize");
      assert.equal(refused.status, 1, refused.stdout);
      assert.match(
        refused.stderr,
        /statement \d+ drops table main\.items \(no answer\), but no surviving column's content reads main\.items\.price/,
      );
    }
    // Carries `price`, but not into every row.
    write(
      "migrations/draft.up.sql",
      empty.replace(
        /^-- Contract$/m,
        "UPDATE items SET cents = CAST(price * 100 AS INTEGER) WHERE price > 10;\n-- Contract",
      ),
    );
    finalize();
    const state = () => ({
      history: rows("SELECT * FROM __uncutsql_migrations ORDER BY id"),
      rows: rows("SELECT * FROM items ORDER BY id"),
      schema: schema(),
    });
    const previous = state();
    assert.equal(previous.history.length, 1);
    const result = cmd("apply", "target.sqlite");
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /NOT NULL constraint failed/);
    assert.deepEqual(state(), previous);
  });
});

for (const [mode, options] of [
  ["STRICT", " STRICT"],
  ["non-STRICT", ""],
] as const) {
  test(`sqlite: an authored TEXT to INTEGER conversion, ${mode}`, withSqliteDriver, () => {
    const table = (type: string) =>
      `CREATE TABLE people (id INTEGER PRIMARY KEY, age ${type})${options};`;
    withProject(
      table("TEXT"),
      "INSERT INTO people VALUES (1, '36 years'), (2, '41 years'), (3, NULL)",
      ({ columns, draft, finalize, read, rows, run, schema, write }) => {
        const up = draft(
          table("INTEGER"),
          "UPDATE people SET age = CAST(replace(__uncutsql_old_age, ' years', '') AS INTEGER);",
        );
        assert.match(up, /RENAME COLUMN "age" TO "__uncutsql_old_age";/);
        assert.match(up, /^-- main\.people\.__uncutsql_old_age still holds the old values\.$/m);
        // The conversion back has its own fill in both modes: the down carries the old values back.
        const down = read("migrations/draft.down.sql");
        write(
          "migrations/draft.down.sql",
          down.replace(
            /^-- Contract$/m,
            "UPDATE people SET age = __uncutsql_old_age;\n-- Contract",
          ),
        );
        assert.deepEqual(rebuilt(finalize("main.people.age", undefined, "main.people.age")), [
          "people",
        ]);
        run("apply", "target.sqlite");
        assert.deepEqual(rows("SELECT id, age, typeof(age) AS stored FROM people ORDER BY id"), [
          { age: 36, id: 1, stored: "integer" },
          { age: 41, id: 2, stored: "integer" },
          { age: null, id: 3, stored: "null" },
        ]);
        assert.deepEqual(columns("people"), [column("id", "INTEGER"), column("age", "INTEGER")]);
        const [people] = schema();
        assert.equal(String(people!["sql"]).endsWith(" STRICT"), mode === "STRICT");
        assert.doesNotMatch(String(people!["sql"]), /__uncutsql/);
      },
    );
  });
}

test("sqlite: each changed table is rebuilt exactly once", withSqliteDriver, () => {
  withProject(
    `CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT, age TEXT);
CREATE TABLE orders (id INTEGER PRIMARY KEY, total TEXT, note TEXT);`,
    `INSERT INTO users VALUES (1, 'Ada', '36');
INSERT INTO orders VALUES (7, '12', 'gift')`,
    ({ draft, finalize, read, rows, run, write }) => {
      draft(
        `CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER NOT NULL);
CREATE TABLE orders (id INTEGER PRIMARY KEY, total INTEGER NOT NULL, label TEXT NOT NULL);`,
        `UPDATE users SET name = full_name, age = CAST(__uncutsql_old_age AS INTEGER);
UPDATE orders SET total = CAST(__uncutsql_old_total AS INTEGER), label = note;`,
      );
      // The down carries both conversions back, so each table's down is a fill plus a rebuild.
      write(
        "migrations/draft.down.sql",
        read("migrations/draft.down.sql").replace(
          /^-- Contract$/m,
          "UPDATE users SET age = __uncutsql_old_age;\nUPDATE orders SET total = __uncutsql_old_total;\n-- Contract",
        ),
      );
      assert.deepEqual(
        rebuilt(
          finalize(
            "main.users.age",
            "main.orders.total",
            undefined,
            undefined,
            "main.users.age",
            "main.orders.total",
          ),
        ),
        ["orders", "users"],
      );
      run("apply", "target.sqlite");
      assert.deepEqual(rows("SELECT * FROM users"), [{ age: 36, id: 1, name: "Ada" }]);
      assert.deepEqual(rows("SELECT * FROM orders"), [{ id: 7, label: "gift", total: 12 }]);
    },
  );
});

test("sqlite: generate refuses a temporary name collision", withSqliteDriver, () => {
  const table = (type: string) => `CREATE TABLE t (a ${type}, __uncutsql_old_a TEXT);`;
  withProject(table("TEXT"), "SELECT 1", ({ exists, migrate, read }) => {
    const lock = read("migrations/uncutsql.lock.json");
    const result = migrate(table("INTEGER"));
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /column "__uncutsql_old_a" already exists/);
    for (const file of ["draft.up.sql", "draft.down.sql", "000002.up.sql", "000002.down.sql"]) {
      assert.equal(exists(`migrations/${file}`), false, file);
    }
    assert.equal(read("migrations/uncutsql.lock.json"), lock);
  });
});

test("sqlite: generate pre-fills down's line for a migrate draft only", withSqliteDriver, () => {
  const table = (columns: string) => `CREATE TABLE users (id INTEGER PRIMARY KEY, ${columns});`;
  withProject(table("full_name TEXT"), "SELECT 1", ({ read, run, write }) => {
    write("schema.sql", table("full_name TEXT, note TEXT"));
    run("generate");
    assert.doesNotMatch(read("migrations/000002.down.sql"), /uncutsql-/);
  });
  withProject(table("full_name TEXT"), "SELECT 1", ({ migrate, read }) => {
    assert.equal(migrate(table("name TEXT")).status, 0);
    const [line] = read("migrations/draft.down.sql").split("\n");
    assert.deepEqual(JSON.parse(line!.slice("-- uncutsql-decisions: ".length)), {
      decisions: [
        {
          column: "name",
          id: JSON.stringify([JSON.stringify(["main", null, "users"]), "name"]),
          resolution: { action: "drop_if_empty" },
          table: { catalog: "main", name: "users" },
        },
      ],
      version: 1,
    });
  });
});

test("sqlite: finalize validates down's decisions line", withSqliteDriver, () => {
  const table = (columns: string) => `CREATE TABLE users (id INTEGER PRIMARY KEY, ${columns});`;
  withProject(table("full_name TEXT"), "SELECT 1", ({ cmd, draft, read, write }) => {
    draft(table("name TEXT"), "UPDATE users SET name = full_name;");
    const up = read("migrations/draft.up.sql");
    const down = read("migrations/draft.down.sql");
    const [line, ...sql] = down.split("\n");
    const prefix = "-- uncutsql-decisions: ";
    const [entry] = JSON.parse(line!.slice(prefix.length)).decisions;
    const refused = (...decisions: object[]) => {
      write(
        "migrations/draft.down.sql",
        [`${prefix}${JSON.stringify({ decisions, version: 1 })}`, ...sql].join("\n"),
      );
      const result = cmd("finalize");
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /draft\.down\.sql: line 1: /);
      return result.stderr;
    };
    const listed = `Down's decision ids are: ${entry.id} (column main.users.name).`;
    const { id, ...anonymous } = entry;
    const missing = refused(anonymous);
    assert.ok(missing.includes(`Each down decision needs an id. ${listed}`), missing);
    const unknown = refused({ ...entry, id: "nope" });
    assert.ok(unknown.includes(`Unknown down decision: nope. ${listed}`), unknown);
    assert.ok(refused(entry, entry).includes(`Duplicate down decision: ${id}`));
    assert.ok(refused({ ...entry, column: "other" }).includes(id));
    assert.ok(refused({ ...entry, resolution: { action: "accept_loss" } }).includes(id));

    // Down's ids follow up's renames: a column up renames is no longer one up added.
    write("migrations/draft.down.sql", down);
    write(
      "migrations/draft.up.sql",
      up.replace('{"action":"migrate"}', '{"action":"rename","target":"name"}'),
    );
    const renamed = cmd("finalize");
    assert.equal(renamed.status, 1, renamed.stdout);
    assert.match(
      renamed.stderr,
      /draft\.down\.sql: line 1: Unknown down decision: .*Down's ids follow up's renames: column main\.users\.full_name to name\./,
    );
  });
});

const split = {
  after:
    "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, first_name TEXT, last_name TEXT);",
  before: "CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT NOT NULL, email TEXT);",
  fill: `UPDATE users SET
  first_name = substr(full_name, 1, instr(full_name, ' ') - 1),
  last_name = substr(full_name, instr(full_name, ' ') + 1);`,
  seed: "INSERT INTO users VALUES (1, 'Ada Lovelace', 'ada@example.com')",
};

/** Answers `resolution` on down's line for what up added, removes the guards and writes `fill`. */
const editDown = (down: string, resolution: string, fill: string) => {
  // Each guard creates, checks and drops its scratch table.
  const guard = /^.*"__uncutsql_drop_guard\w*".*\n/gm;
  assert.equal(down.match(guard)?.length, 6, down);
  return down
    .replaceAll("drop_if_empty", resolution)
    .replace(guard, "")
    .replace(/^-- Contract$/m, () => `${fill}\n-- Contract`);
};

test("sqlite: a mirrored down restores values and the parent's order", withSqliteDriver, () => {
  withProject(split.before, split.seed, ({ columns, draft, finalize, read, rows, run, write }) => {
    draft(split.after, split.fill);
    const down = read("migrations/draft.down.sql");
    assert.match(down, /^-- main\.users\.full_name is re-created empty\.$/m);
    write(
      "migrations/draft.down.sql",
      editDown(down, "migrate", "UPDATE users SET full_name = first_name || ' ' || last_name;"),
    );
    finalize();
    assert.deepEqual(rebuilt(read("migrations/000002.down.sql")), ["users"]);
    const previous = rows("SELECT * FROM users");
    const parent = columns("users");
    run("apply", "target.sqlite");
    run("down", "target.sqlite");
    assert.deepEqual(rows("SELECT * FROM users"), previous);
    assert.deepEqual(columns("users"), parent);
    assert.deepEqual(
      parent.map(({ name }) => name),
      ["id", "full_name", "email"],
    );
  });
});

test("sqlite: an unfilled re-created NOT NULL column rolls down back", withSqliteDriver, () => {
  withProject(
    split.before,
    split.seed,
    ({ cmd, draft, finalize, read, rows, run, schema, write }) => {
      draft(split.after, split.fill);
      write("migrations/draft.down.sql", editDown(read("migrations/draft.down.sql"), "drop", ""));
      finalize();
      run("apply", "target.sqlite");
      const state = () => ({
        history: rows("SELECT * FROM __uncutsql_migrations ORDER BY id"),
        rows: rows("SELECT * FROM users"),
        schema: schema(),
      });
      const applied = state();
      const result = cmd("down", "target.sqlite");
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /NOT NULL constraint failed/);
      assert.deepEqual(state(), applied);
    },
  );
});

test("sqlite: a down that accepts the loss finalizes", withSqliteDriver, () => {
  const table = (columns: string) => `CREATE TABLE users (id INTEGER PRIMARY KEY, ${columns});`;
  withProject(table("full_name TEXT"), "SELECT 1", ({ draft, finalize, read, write }) => {
    draft(table("name TEXT"), "UPDATE users SET name = full_name;");
    const down = read("migrations/draft.down.sql");
    const guard = /^INSERT OR ROLLBACK INTO .* FROM "main"\."users" WHERE .*"name".*\n/m;
    assert.match(down, guard);
    write("migrations/draft.down.sql", down.replace("drop_if_empty", "drop").replace(guard, ""));
    finalize();
    assert.match(read("migrations/000002.down.sql"), /"action":"drop"/);
  });
});
