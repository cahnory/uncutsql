import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import type { DatabaseSchema, MigrationExecutor } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { compactGenerated } from "../src/compact.ts";

// The CLI does not depend on the dialects, so they are loaded from their source.

export const dialects = {
  mysql: new URL("../../mysql/src/index.ts", import.meta.url).href,
  postgresql: new URL("../../postgresql/src/index.ts", import.meta.url).href,
  sqlite: new URL("../../sqlite/src/index.ts", import.meta.url).href,
};

export interface Lock {
  baseline?: { id: number };
  database: DatabaseSchema;
  lastMigrationId: number;
  lastMigrationSha256: string;
}

export const a = "CREATE TABLE a (id integer);";

export const b = "CREATE TABLE b (id integer);";

export const c = "CREATE TABLE c (id integer);";

export const d = "CREATE TABLE d (id integer);";

export const e = "CREATE TABLE e (id integer);";

/** A project whose `migrations` (the branch) and `target` directories share the first migration. */
export const project = (t: TestContext, dialect: keyof typeof dialects) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-rebase-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const path = (...names: string[]) => join(cwd, ...names);
  writeFileSync(
    path("uncutsql.config.json"),
    JSON.stringify({
      dialect: dialects[dialect],
      // ADR 0040: the experimental MySQL dialect loads only when the project accepts it by name.
      ...(dialect === "mysql" ? { experimentalDialect: "mysql" } : {}),
      schema: "schema.sql",
    }),
  );
  const spawn = (args: string[], input?: string) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args],
      { cwd, encoding: "utf8", input },
    );
  const run = (...args: string[]) => spawn(args);
  const writeSchema = (...statements: string[]) =>
    writeFileSync(path("schema.sql"), statements.join("\n"));
  /** One migration per schema, appended to the directory. */
  const generate = (directory: string, ...schemas: string[][]) => {
    for (const statements of schemas) {
      writeSchema(...statements);
      const result = run("generate", "schema.sql", directory, "--confirm-externals");
      assert.equal(result.status, 0, result.stderr);
    }
  };
  const fork = () => cpSync(path("migrations"), path("target"), { recursive: true });
  const read = (directory: string, name: string) => readFileSync(path(directory, name), "utf8");
  const snapshot = (directory: string) =>
    Object.fromEntries(
      readdirSync(path(directory))
        .sort()
        .map((name) => [name, read(directory, name)]),
    );
  const lock = (directory: string) => JSON.parse(read(directory, "uncutsql.lock.json")) as Lock;
  const rebase = (...args: string[]) => run("rebase", "--onto", "target", ...args);
  const interact = (input: string) => spawn(["rebase", "--onto", "target", "--interactive"], input);
  /** The rebase exits 1 with `expected` and writes nothing in either directory. */
  const refusesWith = (execute: () => ReturnType<typeof run>, ...expected: RegExp[]) => {
    const before = [snapshot("migrations"), snapshot("target")];
    const result = execute();
    assert.equal(result.status, 1, result.stdout);
    for (const pattern of expected) {
      assert.match(result.stderr, pattern);
    }
    assert.deepEqual([snapshot("migrations"), snapshot("target")], before);
  };
  const refuses = (...expected: RegExp[]) => refusesWith(() => rebase(), ...expected);
  return {
    fork,
    generate,
    interact,
    lock,
    path,
    read,
    rebase,
    refuses,
    refusesWith,
    run,
    snapshot,
    writeSchema,
  };
};

/** Configures the project's dialect without some of its optional hooks. */
export const withoutHooks = (
  f: ReturnType<typeof project>,
  dialect: keyof typeof dialects,
  ...hooks: string[]
) => {
  writeFileSync(
    f.path("dialect.ts"),
    `import { dialect as base } from "${dialects[dialect]}";\nconst { ${hooks.join(", ")}, ...dialect } = base;\nexport { dialect };\n`,
  );
  writeFileSync(
    f.path("uncutsql.config.json"),
    JSON.stringify({
      dialect: "./dialect.ts",
      ...(dialect === "mysql" ? { experimentalDialect: "mysql" } : {}),
      schema: "schema.sql",
    }),
  );
};

export const header = (sql: string) => sql.slice(0, sql.indexOf("\n")).split(" ").slice(3);

export const body = (sql: string) => sql.slice(sql.indexOf("\n") + 1);

/** The target renames column x of a to y; the branch adds a table and writes into x. */
export const renamedColumn = (t: TestContext, dialect: keyof typeof dialects) => {
  const f = project(t, dialect);
  const before = "CREATE TABLE a (id integer, x integer);";
  const renamed = "CREATE TABLE a (id integer, y integer);";
  f.generate("migrations", [before]);
  f.fork();
  f.writeSchema(renamed);
  const review = f.run("generate", "schema.sql", "target", "--write-decisions=review.json");
  assert.equal(review.status, 0, review.stderr);
  const question = JSON.parse(f.read(".", "review.json"));
  question.decisions[0].resolution = { action: "rename", target: "y" };
  writeFileSync(f.path("review.json"), JSON.stringify(question));
  const generated = f.run("generate", "schema.sql", "target", "--decisions", "review.json");
  assert.equal(generated.status, 0, generated.stderr);

  /** Adds a branch migration that creates `schemas` and ends with a handwritten statement. */
  const append = (statement: string, ...schemas: string[]) => {
    f.generate("migrations", schemas);
    patch([[f.lock("migrations").lastMigrationId, statement]]);
  };
  /**
   * Adds a handwritten statement to the migrations, after they are generated (generation replays
   * the history strictly), and rechains them. Written inside the transaction, before its last
   * COMMIT, where a data statement belongs.
   */
  const patch = (statements: readonly (readonly [number, string])[]) => {
    const lock = f.lock("migrations");
    let parent: string | undefined;
    for (let id = statements[0]![0]; id <= lock.lastMigrationId; id++) {
      const name = `${String(id).padStart(6, "0")}.up.sql`;
      let sql = f.read("migrations", name);
      const statement = statements.find(([target]) => target === id)?.[1];
      if (statement !== undefined) {
        const commit = sql.lastIndexOf("COMMIT;");
        sql =
          commit < 0
            ? `${sql}\n${statement}\n`
            : `${sql.slice(0, commit)}${statement}\n${sql.slice(commit)}`;
      }
      if (parent !== undefined) {
        sql = sql.replace(/^(-- uncutsql-chain v1 )\S+/, `$1${parent}`);
      }
      writeFileSync(f.path("migrations", name), sql);
      parent = hashMigrationPair(sql, f.read("migrations", name.replace(".up.", ".down.")));
    }
    writeFileSync(
      f.path("migrations", "uncutsql.lock.json"),
      JSON.stringify({ ...lock, lastMigrationSha256: parent }),
    );
  };
  /** The branch adds a table and writes into x; with a cascade it renames a missing table, then drops it. */
  const branch = (cascade = false) => {
    if (cascade) {
      f.generate("migrations", [before, b]);
      f.generate("migrations", [before, b, c]);
      const tip = f.lock("migrations").lastMigrationId;
      // MySQL renames a table with RENAME TABLE; the MySQL grammar reads no ALTER TABLE … RENAME TO.
      const rename =
        dialect === "mysql" ? "RENAME TABLE gone TO moved;" : "ALTER TABLE gone RENAME TO moved;";
      patch([
        [tip - 1, rename],
        [tip, "DROP TABLE moved;"],
      ]);
    } else {
      // MySQL reads no INSERT … SELECT yet.
      const insert = dialect === "mysql" ? "VALUES (1)" : "SELECT id FROM b";
      append(`INSERT INTO a (x) ${insert};`, before, b);
    }
  };
  const decisions = () => JSON.parse(f.read(".", "uncutsql.rebase.json"));
  const resolutions = (): object[] =>
    decisions().decisions.map((item: { resolution: object }) => item.resolution);
  const answer = (...answers: object[]) => {
    const value = decisions();
    answers.forEach((resolution, at) => (value.decisions[at].resolution = resolution));
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(value));
  };
  const write = (flag: string) => {
    const snapshot = f.snapshot("migrations");
    const result = f.rebase(flag);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.snapshot("migrations"), snapshot);
  };
  const apply = () => f.rebase("--decisions", "uncutsql.rebase.json");
  const stops = (...expected: RegExp[]) => f.refusesWith(apply, ...expected);
  /** The rebased branch migration, checked against the lock and the schema sources. */
  const rebased = (result: ReturnType<typeof f.run>, verb: "retargeted" | "skipped") => {
    assert.equal(result.status, 0, result.stderr);
    const summary = /Edited 000002\.up\.sql as 000003\.up\.sql: (\w+) statement (\d+)\n/.exec(
      result.stdout,
    );
    assert.equal(summary?.[1], verb, result.stdout);
    const sql = f.read("migrations", "000003.up.sql");
    assert.equal(
      f.read("migrations", "000003.down.sql"),
      `-- uncutsql-down unavailable: rebase edited statements ${summary![2]} of the up SQL.\n`,
    );
    const verify = f.run("verify");
    assert.equal(verify.status, 0, verify.stderr);
    assert.equal(f.run("generate").stdout, "No schema changes.\n");
    return sql;
  };
  return {
    ...f,
    answer,
    append,
    apply,
    before,
    branch,
    decisions,
    rebased,
    renamed,
    resolutions,
    stops,
    write,
  };
};

export const compact = (directory: string, id: number) =>
  Effect.runPromise(
    compactGenerated(
      {
        compact: () => Effect.succeed(`${a}\n${b}\n`),
        dialect: "postgresql",
      } as unknown as MigrationExecutor,
      directory,
      id,
      () => Effect.succeed(true),
    ),
  );

/** Appends `statement` to the up file of the last migration of `directory`, keeping the lock valid. */
export const addStatement = (
  f: ReturnType<typeof project>,
  directory: string,
  statement: string,
) => {
  const { lastMigrationId } = f.lock(directory);
  const name = `${String(lastMigrationId).padStart(6, "0")}`;
  const up = f.read(directory, `${name}.up.sql`);
  const commit = up.lastIndexOf("COMMIT;");
  const sql =
    commit < 0 ? `${up}${statement}\n` : `${up.slice(0, commit)}${statement}\n${up.slice(commit)}`;
  writeFileSync(f.path(directory, `${name}.up.sql`), sql);
  writeFileSync(
    f.path(directory, "uncutsql.lock.json"),
    JSON.stringify({
      ...f.lock(directory),
      lastMigrationSha256: hashMigrationPair(sql, f.read(directory, `${name}.down.sql`)),
    }),
  );
};

/**
 * Writes data statements into a draft generated for `schema`, or edits it with a function, then
 * finalizes it, accepting all.
 */
export const dataMigration = (
  f: ReturnType<typeof project>,
  schema: string[],
  statements: { down?: string; up: string | ((draft: string) => string) },
  decisions?: Record<string, object>,
) => {
  const succeeds = (...args: string[]) => {
    const result = f.run(...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const answer = (names: string[], resolve: (question: { kind?: string }) => object) => {
    const document = JSON.parse(f.read(names[0]!, names[1]!));
    for (const question of document.decisions) {
      question.resolution = resolve(question);
    }
    writeFileSync(f.path(...names), JSON.stringify(document));
  };
  f.writeSchema(...schema);
  const generate = ["generate", "schema.sql", "migrations"];
  if (decisions) {
    succeeds(...generate, "--write-decisions=review.json");
    // A removal question has no kind.
    answer([".", "review.json"], ({ kind = "removal" }) => decisions[kind]!);
  }
  succeeds(...generate, "--draft", ...(decisions ? ["--decisions", "review.json"] : []));
  for (const [side, statement] of Object.entries(statements)) {
    const sql = f.read("migrations", `draft.${side}.sql`);
    const commit = sql.lastIndexOf("COMMIT;");
    const fillPoint = "-- Fill: write the data step here.";
    const written =
      typeof statement === "function"
        ? statement(sql)
        : sql.includes(fillPoint)
          ? sql.replace(fillPoint, statement)
          : commit < 0
            ? `${sql}${statement}\n`
            : `${sql.slice(0, commit)}${statement}\n${sql.slice(commit)}`;
    assert.notEqual(written, sql, sql);
    writeFileSync(f.path("migrations", `draft.${side}.sql`), written);
  }
  succeeds("finalize", "migrations", "--write-decisions");
  if (existsSync(f.path("migrations", "draft.decisions.json"))) {
    answer(["migrations", "draft.decisions.json"], () => ({ action: "accept" }));
  }
  succeeds("finalize", "migrations");
};

/** Answers the last decision, the final check or a statement, with `regenerate`. */
export const regenerate = (f: ReturnType<typeof project>, from?: string) => {
  const written = f.rebase(
    existsSync(f.path("uncutsql.rebase.json")) ? "--merge-decisions" : "--write-decisions",
  );
  assert.equal(written.status, 0, written.stderr);
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  document.decisions.at(-1).resolution = { action: "regenerate", ...(from && { from }) };
  writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
  return () => f.rebase("--decisions", "uncutsql.rebase.json");
};

/** Answers the first question about the regenerated migration. */
export const answerRegenerated = (f: ReturnType<typeof project>, resolution: object) => {
  const merged = f.rebase("--merge-decisions");
  assert.equal(merged.status, 0, merged.stderr);
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  document.migration.decisions[0].resolution = resolution;
  writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
};

/** Answers the question about a carried statement that the merged decisions end with. */
export const answerCarried = (f: ReturnType<typeof project>, resolution: object) => {
  const merged = f.rebase("--merge-decisions");
  assert.equal(merged.status, 0, merged.stderr);
  const document = JSON.parse(f.read(".", "uncutsql.rebase.json"));
  document.decisions.at(-1).resolution = resolution;
  writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(document));
};

/** Runs `run` twice from the same branch files, expecting the same bytes. */
export const sameBytes = (f: ReturnType<typeof project>, run: () => Record<string, string>) => {
  const branch = f.snapshot("migrations");
  const written = run();
  rmSync(f.path("migrations"), { recursive: true });
  mkdirSync(f.path("migrations"));
  for (const [name, text] of Object.entries(branch)) {
    writeFileSync(f.path("migrations", name), text!);
  }
  assert.deepEqual(run(), written);
  return written;
};

export const occurrences = (text: string, part: string) => text.split(part).length - 1;

export const verified = (f: ReturnType<typeof project>) => {
  const verify = f.run("verify");
  assert.equal(verify.status, 0, verify.stderr);
};

export const base = "CREATE TABLE a (id integer, x integer);";

export const filled = "CREATE TABLE a (id integer, x integer, n integer);";

export const fill = "UPDATE a SET n = id;";

/**
 * The target writes `written` after the fork; the branch fills n from `value`, in a migration that
 * `regenerate` replaces.
 */
export const concurrentSteps = (
  t: TestContext,
  dialect: keyof typeof dialects,
  written: string,
  value = "id",
) => {
  const f = project(t, dialect);
  f.generate("migrations", [filled]);
  f.fork();
  f.generate("target", [filled, b]);
  addStatement(f, "target", `UPDATE a SET ${written} = 0;`);
  const step = `UPDATE a SET n = ${value};`;
  dataMigration(f, [filled, c], { up: step });
  f.writeSchema(filled, b, c, e);
  const apply = regenerate(f, "000002.up.sql");
  const document = () => JSON.parse(f.read(".", "uncutsql.rebase.json"));
  const merge = () => {
    const merged = f.rebase("--merge-decisions");
    assert.equal(merged.status, 0, merged.stderr);
    return document().decisions.filter((item: { code: string }) => item.code === "Concurrent");
  };
  const answer = (action: string) => {
    merge();
    const value = document();
    value.decisions.at(-1).resolution = { action };
    writeFileSync(f.path("uncutsql.rebase.json"), JSON.stringify(value));
  };
  return { ...f, answer, apply, merge, step };
};

export const analyses = (f: ReturnType<typeof project>) =>
  JSON.parse(f.read(".", "uncutsql.rebase.json")).decisions.filter(
    (item: { code: string }) => item.code === "Analysis",
  );

/** Appends a migration whose type change questions are answered, guarding what can be. */
export const guarded = (f: ReturnType<typeof project>, directory: string, schema: string[]) => {
  f.writeSchema(...schema);
  const generate = ["generate", "schema.sql", directory];
  assert.equal(f.run(...generate, "--write-decisions=guarded.json").status, 0);
  const document = JSON.parse(f.read(".", "guarded.json"));
  for (const question of document.decisions) {
    question.resolution = {
      action: question.kind === "type_change_failure" ? "accept_failure" : "guard",
    };
  }
  writeFileSync(f.path("guarded.json"), JSON.stringify(document));
  const generated = f.run(...generate, "--decisions", "guarded.json");
  assert.equal(generated.status, 0, generated.stderr);
};

/** The target shortens x, which the carried fill reads and writes. */
export const retypedFill = (t: TestContext, dialect: keyof typeof dialects) => {
  const f = project(t, dialect);
  const table = (length: number, n = "") =>
    `CREATE TABLE a (id integer, x varchar(${length})${n});`;
  f.generate("migrations", [table(10)]);
  f.fork();
  guarded(f, "target", [table(3)]);
  const step = "UPDATE a SET x = 'abcdef' WHERE x = 'z';";
  dataMigration(f, [table(10, ", n integer")], { up: step });
  f.writeSchema(table(3, ", n integer"), e);
  const apply = regenerate(f, "000002.up.sql");
  return { ...f, apply, step };
};

// ADR 0050 Decision 2 and encoding i: an edited structural step, as each dialect writes it.
export const filterCopy = (draft: string) =>
  draft.replace(
    /^(INSERT [^\n]*INTO "main"\."__uncutsql_rebuild".* FROM "main"\."t");$/m,
    `$1 WHERE "x" IS NOT NULL;`,
  );

/** Edits the committed up file of the branch's last migration, 000002, keeping the lock valid. */
export const editCommitted = (f: ReturnType<typeof project>, edit: (up: string) => string) => {
  const up = f.read("migrations", "000002.up.sql");
  const edited = edit(up);
  assert.notEqual(edited, up, up);
  writeFileSync(f.path("migrations", "000002.up.sql"), edited);
  writeFileSync(
    f.path("migrations", "uncutsql.lock.json"),
    JSON.stringify({
      ...f.lock("migrations"),
      lastMigrationSha256: hashMigrationPair(edited, f.read("migrations", "000002.down.sql")),
    }),
  );
};

export const structuralCases = {
  postgresql: {
    after: "CREATE TABLE t (id integer, x bigint);",
    // finalize takes no hand-written conversion here, so the committed file is edited.
    author: (f: ReturnType<typeof project>) => {
      f.generate("migrations", ["CREATE TABLE t (id integer, x bigint);"]);
      editCommitted(f, (up) => up.replace(/(TYPE bigint)[^;]*;/i, "$1 USING x * 2;"));
    },
    before: "CREATE TABLE t (id integer, x integer);",
    edited: "USING x * 2",
    gone: "no longer converts",
    step: "the conversion of public.t.x",
    steps: /ALTER COLUMN "?x"? [^;]*TYPE/g,
  },
  sqlite: {
    after: "CREATE TABLE t (id integer, x integer NOT NULL);",
    author: (f: ReturnType<typeof project>) =>
      dataMigration(f, ["CREATE TABLE t (id integer, x integer NOT NULL);"], { up: filterCopy }),
    before: "CREATE TABLE t (id integer, x integer);",
    edited: 'WHERE "x" IS NOT NULL',
    gone: "no longer rebuilds",
    step: "the rebuild copy of main.t",
    steps: /INTO "main"\."__uncutsql_rebuild"[^;]*SELECT/g,
  },
} as const;

export const overlaps = (f: ReturnType<typeof project>) => {
  const merged = f.rebase("--merge-decisions");
  assert.equal(merged.status, 0, merged.stderr);
  return JSON.parse(f.read(".", "uncutsql.rebase.json")).decisions.filter(
    (item: { code: string }) => item.code === "Overlap",
  );
};
