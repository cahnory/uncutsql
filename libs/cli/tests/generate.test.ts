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

import { Effect, Result } from "effect";

import { prepareMigrationDecisions } from "@uncutsql/core";
import type { DatabaseMigration, DatabaseSchema, Dialect, MigrationDecision } from "@uncutsql/core";

import { describeMigrated } from "../src/commands/generate.ts";
import { migrationDecisionFile, readDecisions, writeDecisions } from "../src/decision-file.ts";
import { generateMigration, prepareGeneratedDecisions, readBaseline } from "../src/generate.ts";
import { parseJsonc } from "../src/json.ts";
import type { Conversation } from "../src/prompts/conversation.ts";
import { chooseResolution, promptDecisions } from "../src/prompts/generate.ts";

const namespace = (name: string) => ({ identity: { name }, name, options: {} });
const emptyModel: DatabaseSchema = { namespaces: [namespace("app")], tables: [] };

// A dialect whose baseline is configurable. Its diff never reaches rendering in these tests.
const fixture = (
  emptyDatabaseSchema?: DatabaseSchema,
): Dialect<DatabaseSchema, DatabaseMigration, never> => ({
  ...(emptyDatabaseSchema === undefined ? {} : { emptyDatabaseSchema }),
  encodeMigration: () => Effect.succeed(""),
  format: () => Effect.succeed(""),
  lowerMigration: (logical) => Effect.succeed(logical),
  name: "fixture",
  parse: (source) => Effect.sync(() => JSON.parse(source) as DatabaseSchema),
  toDatabaseSchema: (ast) => Effect.succeed(ast),
});

const withDirectory = async (run: (directory: string) => Promise<void>) => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-generate-"));
  try {
    await run(directory);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

test("a dialect without emptyDatabaseSchema starts from the empty table list", async () => {
  await withDirectory(async (directory) => {
    const baseline = await Effect.runPromise(readBaseline(directory, { name: "fixture" }));
    assert.deepEqual(baseline.database, { tables: [] });
    assert.equal(baseline.lastMigrationId, 0);
  });
});

test("a supplied emptyDatabaseSchema is the first baseline when there is no lock", async () => {
  await withDirectory(async (directory) => {
    const baseline = await Effect.runPromise(
      readBaseline(directory, { emptyDatabaseSchema: emptyModel, name: "fixture" }),
    );
    assert.deepEqual(baseline.database, emptyModel);
    assert.equal(baseline.lastMigrationId, 0);
    assert.equal(baseline.lastMigrationSha256, undefined);
  });
});

test("an invalid emptyDatabaseSchema fails with a GenerationError naming the dialect", async () => {
  await withDirectory(async (directory) => {
    const result = await Effect.runPromise(
      Effect.result(
        readBaseline(directory, { emptyDatabaseSchema: { bogus: true }, name: "fixture" }),
      ),
    );
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "GenerationError");
    assert.match(result.failure.message, /^Dialect "fixture" has an invalid emptyDatabaseSchema: /);
  });
});

test("the first generation diffs against the supplied emptyDatabaseSchema", async () => {
  await withDirectory(async (directory) => {
    // With the supplied baseline equal to the model, nothing changes and nothing is written.
    const result = await Effect.runPromise(
      generateMigration(fixture(emptyModel), emptyModel, directory),
    );
    assert.deepEqual(result, {});
    assert.equal(existsSync(join(directory, "uncutsql.lock.json")), false);
    assert.deepEqual(readdirSync(directory), []);
  });
});

test("PostgreSQL generation refuses text to integer without writing a migration", async () => {
  await withDirectory(async (directory) => {
    const postgres = new URL("../../postgresql/src/index.ts", import.meta.url).href;
    writeFileSync(
      join(directory, "dialect.mjs"),
      `export { dialect as default } from ${JSON.stringify(postgres)};`,
    );
    writeFileSync(
      join(directory, "uncutsql.config.json"),
      JSON.stringify({
        dialect: "./dialect.mjs",
        schema: "schema.sql",
      }),
    );
    const migrations = join(directory, "migrations");
    const lock = join(migrations, "uncutsql.lock.json");
    const generate = (type: string) => {
      writeFileSync(join(directory, "schema.sql"), `CREATE TABLE t (v ${type});`);
      return spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("../src/index.ts", import.meta.url)),
          "generate",
          "schema.sql",
          "migrations",
        ],
        { cwd: directory, encoding: "utf8" },
      );
    };
    const first = generate("text");
    assert.equal(first.status, 0, first.stderr);
    const files = readdirSync(migrations);
    const previous = readFileSync(lock, "utf8");
    const refused = generate("integer");
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /no assignment cast from text to integer/);
    assert.deepEqual(readdirSync(migrations), files);
    assert.equal(readFileSync(lock, "utf8"), previous);
  });
});

// A scripted conversation that records every prompt and written line.
const scriptedConversation = (answers: string[]) => {
  const transcript: string[] = [];
  const ui = {
    answer: (value: unknown) => Effect.succeed(value),
    close: () => undefined,
    confirm: () => Effect.succeed(false),
    line: (message: string) =>
      Effect.sync(() => {
        transcript.push(message);
        assert.ok(answers.length, `Unexpected prompt: ${message}`);
        return answers.shift();
      }),
    output: {
      write: (text: string) => {
        transcript.push(text);
        return true;
      },
    },
  } as unknown as Conversation;
  return { transcript: () => transcript.join(""), ui };
};

const pendingDrop: MigrationDecision = {
  candidates: ["bar"],
  id: "app.foo",
  question: "Drop table app.foo?",
  resolution: { action: "pending" },
  table: { catalog: "app", name: "foo", schema: "public" },
};

const answerRemoval = async (item: MigrationDecision, guarded: boolean, ui: Conversation) => {
  const review = { after: emptyModel, before: emptyModel, decisions: [item], version: 1 as const };
  return (await Effect.runPromise(chooseResolution(item, review, new Set(), guarded, ui)))
    .resolution;
};

test("the interactive prompt offers drop_if_empty first only when the dialect sets the flag", async () => {
  const supported = scriptedConversation(["1"]);
  assert.deepEqual(await answerRemoval(pendingDrop, true, supported.ui), {
    action: "drop_if_empty",
  });
  assert.match(supported.transcript(), /Choose 1-4 /);
  assert.match(supported.transcript(), /1\) Drop only if the table is empty/);
  assert.match(supported.transcript(), /2\) .*Drop and discard/);

  const unsupported = scriptedConversation(["1"]);
  assert.deepEqual(await answerRemoval(pendingDrop, false, unsupported.ui), {
    action: "drop",
  });
  assert.match(unsupported.transcript(), /Choose 1-3 /);
  assert.doesNotMatch(unsupported.transcript(), /Drop only if/);
  assert.match(unsupported.transcript(), /1\) .*Drop and discard/);
});

test("the interactive prompt offers exactly the listed answers of a virtual table", async () => {
  const item: MigrationDecision = {
    answers: ["copy", "drop", "drop_if_empty", "rebuild"],
    candidates: ["bar"],
    id: "virtual",
    question: "Recreate virtual table app.foo?",
    resolution: { action: "pending" },
    table: { name: "foo", schema: "app" },
  };
  const guarded = scriptedConversation(["3"]);
  assert.deepEqual(await answerRemoval(item, true, guarded.ui), { action: "copy" });
  assert.match(guarded.transcript(), /Choose 1-5 /);
  assert.match(guarded.transcript(), /1\) Drop only if the table is empty/);
  assert.match(guarded.transcript(), /3\) Copy the rows/);
  assert.match(guarded.transcript(), /4\) Rebuild the index/);
  assert.match(guarded.transcript(), /5\) Rename to "bar"/);
  assert.doesNotMatch(guarded.transcript(), /Migrate/);

  const unsupported = scriptedConversation(["1"]);
  assert.deepEqual(await answerRemoval(item, false, unsupported.ui), { action: "drop" });
  assert.doesNotMatch(unsupported.transcript(), /Drop only if/);
});

test("the interactive prompt offers drop and rename for an enum, and migrate for a value", async () => {
  const type = {
    candidates: ["state"],
    enum: { name: "status", schema: "app" },
    id: "enum",
    question: "Drop type app.status, or rename it to an added type?",
    resolution: { action: "pending" as const },
  };
  for (const [item, label, choices] of [
    [type, /1\) .*Drop the type/, 2],
    [{ ...type, value: "a" }, /1\) .*Remove the value[^]*3\) Migrate/, 3],
  ] as const) {
    const { transcript, ui } = scriptedConversation(["2"]);
    assert.deepEqual(await answerRemoval(item, true, ui), {
      action: "rename",
      target: "state",
    });
    assert.match(transcript(), new RegExp(`Choose 1-${choices} `));
    assert.match(transcript(), label);
    assert.doesNotMatch(transcript(), /Drop only if/);
  }
  const migrate = scriptedConversation(["2"]);
  assert.deepEqual(await answerRemoval({ ...type, candidates: [], value: "a" }, true, migrate.ui), {
    action: "migrate",
  });
  assert.ok(migrate.transcript().includes(migratePromise));
});

const enumModel = (name: string, values: readonly string[]): DatabaseSchema => ({
  enums: [{ identity: { name, schema: "app" }, name, values }],
  namespaces: [namespace("app")],
  tables: [],
});

test("an enum rename is reviewed through a decision file and generated with its value rename", async () => {
  await withDirectory(async (directory) => {
    const dialect: Dialect<DatabaseSchema, DatabaseMigration, never> = {
      ...fixture(),
      // Strict replay must understand the SQL: it carries the schema that it reaches.
      combineSchemas: (parts) => parts.at(-1)!,
      encodeMigration: (plan) =>
        Effect.succeed(
          `-- ${JSON.stringify(plan.procedures)}\n-- schema ${JSON.stringify((plan as { after?: unknown }).after)}\n`,
        ),
      lowerMigration: (logical, _before, after) => Effect.succeed({ ...logical, after }),
      parse: (source) =>
        Effect.sync(
          () => JSON.parse(/^-- schema (.*)$/m.exec(source)?.[1] ?? source) as DatabaseSchema,
        ),
    };
    const migrations = join(directory, "migrations");
    const path = join(directory, "decisions.json");
    await Effect.runPromise(generateMigration(dialect, enumModel("status", ["a"]), migrations));
    const next = enumModel("state", ["b"]);
    const fresh = await Effect.runPromise(prepareGeneratedDecisions(dialect, next, migrations));
    const generate = async () => {
      const reviewed = await Effect.runPromise(
        readDecisions({ decisions: path, decisionsRequired: true }),
      );
      return Effect.runPromise(generateMigration(dialect, next, migrations, reviewed));
    };
    const renamePending = (target: string) => {
      const document = Effect.runSync(parseJsonc(readFileSync(path, "utf8"))) as {
        decisions: { resolution: { action: string; target?: string } }[];
      };
      for (const item of document.decisions) {
        if (item.resolution.action === "pending") {
          item.resolution = { action: "rename", target };
        }
      }
      writeFileSync(path, JSON.stringify(document));
    };

    const written = await Effect.runPromise(
      writeDecisions(fresh, path, "--write-decisions", migrationDecisionFile(dialect.typeChange)),
    );
    assert.match(written, /After choosing an enum rename, .* review its values/);
    assert.doesNotMatch(written, /table rename/);
    renamePending("state");
    // A note written between sessions survives the merge that adds the value decisions.
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace('"decisions":[', '"decisions":[\n// renamed on purpose\n'),
    );
    await assert.rejects(generate(), /Enum rename requires value decisions/);
    await Effect.runPromise(
      writeDecisions(fresh, path, "--merge-decisions", migrationDecisionFile(dialect.typeChange)),
    );
    assert.match(readFileSync(path, "utf8"), /\/\/ renamed on purpose\n\{"candidates":\["state"\]/);
    renamePending("b");
    const result = await generate();
    const sql = readFileSync(result.migrationPath!, "utf8");
    assert.match(sql, /"_tag":"RenameEnum"/);
    assert.match(sql, /"values":\[\{"after":"b","before":"a"\}\]/);
    assert.match(sql, /-- uncutsql-decisions: .*"value":"a"/);
  });
});

test("type-change answers survive decision files, generation and rebase", async () => {
  await withDirectory(async (directory) => {
    const put = (name: string, value: string) => writeFileSync(join(directory, name), value);
    const read = (name: string) => readFileSync(join(directory, name), "utf8");
    const sqlite = new URL("../../sqlite/src/index.ts", import.meta.url).href;
    put("dialect.mjs", `export { dialect as default } from ${JSON.stringify(sqlite)};`);
    put("uncutsql.config.json", JSON.stringify({ dialect: "./dialect.mjs", schema: "schema.sql" }));
    const run = (args: string[], input?: string) =>
      spawnSync(
        process.execPath,
        [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args],
        {
          cwd: directory,
          encoding: "utf8",
          input,
        },
      );
    const succeeds = (...args: string[]) => {
      const result = run(args);
      assert.equal(result.status, 0, result.stderr);
    };
    const generate = ["generate", "schema.sql", "migrations"];
    const original = "CREATE TABLE t (a INTEGER, b INTEGER);";
    const changed = "CREATE TABLE t (a ANY, b ANY) STRICT;";
    const extra = "CREATE TABLE extra (id INTEGER);";
    put("schema.sql", original);
    succeeds(...generate);
    cpSync(join(directory, "migrations"), join(directory, "target"), { recursive: true });
    cpSync(join(directory, "migrations"), join(directory, "interactive"), { recursive: true });
    put("schema.sql", changed);
    succeeds(...generate, "--write-decisions", "choices.json");
    const priorFiles = readdirSync(join(directory, "migrations"));
    const priorLock = read("migrations/uncutsql.lock.json");
    const pending = run([...generate, "--decisions", "choices.json"]);
    assert.equal(pending.status, 1, pending.stderr);
    assert.match(pending.stderr, /Unresolved decision: .*cannot convert/);
    assert.deepEqual(readdirSync(join(directory, "migrations")), priorFiles);
    assert.equal(read("migrations/uncutsql.lock.json"), priorLock);

    const { $schema, ...document } = JSON.parse(read("choices.json"));
    assert.ok($schema);
    const answers = {
      a: {
        type_change_failure: { action: "accept_failure" },
        type_change_loss: { action: "guard" },
      },
      b: {
        type_change_failure: { fallback: { literal: "unknown\u2028text" } },
        type_change_loss: { action: "accept_loss" },
      },
    };
    assert.equal(document.decisions.length, 4);
    for (const item of document.decisions) {
      item.resolution =
        answers[item.column as keyof typeof answers][item.kind as keyof typeof answers.a];
    }
    put("choices.json", JSON.stringify(document));
    succeeds(...generate, "--merge-decisions", "choices.json");
    assert.deepEqual(JSON.parse(read("choices.json")).decisions, document.decisions);
    succeeds(...generate, "--decisions", "choices.json");
    const line = (file: string) => {
      const prefix = "-- uncutsql-decisions: ";
      const match = read(file)
        .split("\n")
        .find((entry) => entry.startsWith(prefix));
      assert.ok(match);
      return match.slice(prefix.length);
    };
    const metadata = line("migrations/000002.up.sql");
    // `kind` lives in the decision file only.
    const { kind, ...recorded } = document;
    assert.equal(kind, "generate");
    assert.deepEqual(JSON.parse(metadata), recorded);

    const interactive = run(
      ["generate", "schema.sql", "interactive", "--interactive"],
      '2\ninvalid\ntrue\n"unknown"\n1\n1\n2\n',
    );
    assert.equal(interactive.status, 0, interactive.stderr);
    assert.match(interactive.stderr, /1\) Guard: abort if any value would lose information/);
    assert.match(interactive.stderr, /1\) Accept failure: abort if any value cannot convert/);
    assert.match(interactive.stderr, /Invalid JSON:/);
    assert.match(interactive.stderr, /The fallback literal does not fit the target type ANY/);
    assert.equal(interactive.stderr.match(/Fallback literal as JSON/g)?.length, 3);
    assert.ok(
      JSON.parse(line("interactive/000002.up.sql")).decisions.some(
        (item: MigrationDecision) =>
          "fallback" in item.resolution && item.resolution.fallback.literal === "unknown",
      ),
    );

    put("schema.sql", `${original}\n${extra}`);
    succeeds("generate", "schema.sql", "target");
    put("schema.sql", `${changed}\n${extra}`);
    // The data statements of the generated rebuild are plumbing: the migration is kept unasked.
    const rebase = run(["rebase", "--onto", "target"]);
    assert.equal(rebase.status, 0, rebase.stderr);
    assert.match(rebase.stdout, /Kept 000002\.up\.sql as 000003\.up\.sql/);
    assert.equal(line("migrations/000003.up.sql"), metadata);
  });
});

const migratePromise =
  "You promise to carry this data. Finalize checks that a statement writes something read from it, not that nothing is lost.";

for (const name of ["sqlite", "postgresql"]) {
  test(`${name}: a migrate answer writes a draft that finalize accepts`, async () => {
    await withDirectory(async (directory) => {
      const put = (file: string, value: string) => writeFileSync(join(directory, file), value);
      const read = (file: string) => readFileSync(join(directory, file), "utf8");
      const source = new URL(`../../${name}/src/index.ts`, import.meta.url).href;
      put("dialect.mjs", `export { dialect as default } from ${JSON.stringify(source)};`);
      put(
        "uncutsql.config.json",
        JSON.stringify({ dialect: "./dialect.mjs", schema: "schema.sql" }),
      );
      const run = (args: string[], input?: string, status = 0) => {
        const result = spawnSync(
          process.execPath,
          [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args],
          { cwd: directory, encoding: "utf8", input },
        );
        assert.equal(result.status, status, result.stderr);
        return result;
      };
      const generate = ["generate", "schema.sql", "migrations"];
      put(
        "schema.sql",
        "CREATE TABLE users (id bigint, full_name text, age bigint);\nCREATE TABLE orders (id bigint);",
      );
      run(generate);
      const lock = read("migrations/uncutsql.lock.json");
      put("schema.sql", "CREATE TABLE users (id bigint, age integer);");
      run([...generate, "--write-decisions", "choices.json"]);
      const document = JSON.parse(read("choices.json"));
      const typeChanges = document.decisions.filter((item: MigrationDecision) => "kind" in item);
      assert.ok(typeChanges.length);
      for (const item of document.decisions) {
        item.resolution = { action: "migrate" };
      }
      put("choices.json", JSON.stringify(document));

      const drafted = run([...generate, "--decisions", "choices.json"]);
      assert.match(drafted.stdout, /Drafted .*draft\.up\.sql and .*draft\.down\.sql\n/);
      assert.match(drafted.stdout, /^table (public\.|main\.)?orders \(removed, migrate\)$/m);
      assert.match(drafted.stdout, /^(public\.|main\.)?users\.full_name \(removed, migrate\)$/m);
      assert.match(drafted.stdout, /^(public\.|main\.)?users\.age \(type change, migrate\)$/m);
      assert.match(drafted.stdout, /uncutsql finalize/);
      assert.equal(read("migrations/uncutsql.lock.json"), lock);
      assert.equal(existsSync(join(directory, "migrations/000002.up.sql")), false);
      const up = read("migrations/draft.up.sql");
      assert.match(up, /"action":"migrate"/);
      // Neither a guard nor a fallback: the draft is laid out around the fill (ADR 0047).
      assert.match(up, /^-- Expand$[^]*RENAME COLUMN "?age"? TO "?__uncutsql_old_age"?;$/m);
      assert.match(
        up,
        /^-- Fill: write the data step here\.\n-- table (main|public)\.orders still holds the old values\.\n-- (main|public)\.users\.full_name still holds the old values\.\n-- (main|public)\.users\.__uncutsql_old_age still holds the old values\.\n-- Contract$/m,
      );
      // Down mirrors up (ADR 0047 Decision 6): a pre-filled line, and the retype back to fill.
      const down = read("migrations/draft.down.sql");
      assert.match(down, /^-- uncutsql-decisions: \{"decisions":\[/);
      assert.match(
        down,
        /^-- (main|public)\.users\.__uncutsql_old_age still holds the old values\.$/m,
      );
      put(
        "migrations/draft.down.sql",
        down.replace(/^-- Contract$/m, "UPDATE users SET age = __uncutsql_old_age;\n-- Contract"),
      );
      assert.doesNotMatch(up, /WHERE [^\n]*"age"|RAISE/);

      // The carried check (ADR 0048 Decision 7) refuses the draft until it is filled.
      const unfilled = run(["finalize", "migrations"], undefined, 1);
      assert.match(
        unfilled.stderr,
        /draft\.up\.sql: statement \d+ drops table (public|main)\.orders \(answered migrate\), but no surviving column's content reads/,
      );
      const filled = up.replace(
        /^-- Contract$/m,
        `INSERT INTO users (id, age)
SELECT CAST(o.id AS bigint), CAST(CAST(u.full_name AS integer) + u.__uncutsql_old_age AS integer)
FROM orders AS o CROSS JOIN users AS u;
-- Contract`,
      );
      put("migrations/draft.up.sql", filled);
      // The fill joins two tables, which the row-loss check asks about (ADR 0048 Decision 7).
      run(["finalize", "migrations", "--write-decisions"]);
      const answers = read("migrations/draft.decisions.json");
      assert.match(answers, /may copy a row of .* more than once/);
      put(
        "migrations/draft.decisions.json",
        answers.replaceAll('{"action":"pending"}', '{"action":"accept"}'),
      );
      run(["finalize", "migrations"]);
      // Finalize records the answer on up's decisions line.
      const statements = (up: string) => up.split("\n").toSpliced(1, 1);
      assert.deepEqual(statements(read("migrations/000002.up.sql")), statements(filled));
    });
  });

  test(`${name}: finalize checks down, and knows the chain's generated columns`, async () => {
    await withDirectory(async (directory) => {
      const put = (file: string, value: string) => writeFileSync(join(directory, file), value);
      const read = (file: string) => readFileSync(join(directory, file), "utf8");
      const source = new URL(`../../${name}/src/index.ts`, import.meta.url).href;
      put("dialect.mjs", `export { dialect as default } from ${JSON.stringify(source)};`);
      put(
        "uncutsql.config.json",
        JSON.stringify({ dialect: "./dialect.mjs", schema: "schema.sql" }),
      );
      const run = (args: string[], status = 0) => {
        const result = spawnSync(
          process.execPath,
          [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args],
          { cwd: directory, encoding: "utf8" },
        );
        assert.equal(result.status, status, result.stderr);
        return result;
      };
      const generate = ["generate", "schema.sql", "migrations"];
      const parent = "CREATE TABLE p (a text, g text GENERATED ALWAYS AS (a) STORED);";
      put("schema.sql", parent);
      run(generate);
      put("schema.sql", "CREATE TABLE n (x text);");
      run([...generate, "--write-decisions", "choices.json"]);
      const document = JSON.parse(read("choices.json"));
      for (const item of document.decisions) {
        item.resolution = { action: "migrate" };
      }
      put("choices.json", JSON.stringify(document));
      run([...generate, "--decisions", "choices.json"]);
      // `g` is computed: reading `a` is enough to drop `p`.
      put(
        "migrations/draft.up.sql",
        read("migrations/draft.up.sql").replace(
          /^-- Contract$/m,
          "INSERT INTO n (x) SELECT a FROM p;\n-- Contract",
        ),
      );
      const down = `BEGIN;\nDROP TABLE n;\n${parent}\nCOMMIT;\n`;
      put("migrations/draft.down.sql", down);
      assert.match(
        run(["finalize", "migrations"], 1).stderr,
        /draft\.down\.sql: statement 2 drops table (public|main)\.n \(no answer\)/,
      );
      const table =
        name === "sqlite" ? { catalog: "main", name: "n" } : { name: "n", schema: "public" };
      const key = name === "sqlite" ? ["main", null, "n"] : [null, "public", "n"];
      const id = JSON.stringify([JSON.stringify(key), null]);
      const decisions = [{ id, resolution: { action: "drop" }, table }];
      put(
        "migrations/draft.down.sql",
        `-- uncutsql-decisions: ${JSON.stringify({ decisions, version: 1 })}\n${down}`,
      );
      run(["finalize", "migrations"]);
      assert.ok(existsSync(join(directory, "migrations/000002.up.sql")));
    });
  });

  test(`${name}: the drop-column question names the generated columns reading it`, async () => {
    await withDirectory(async (directory) => {
      const put = (file: string, value: string) => writeFileSync(join(directory, file), value);
      const read = (file: string): MigrationDecision[] =>
        JSON.parse(readFileSync(join(directory, file), "utf8")).decisions;
      const source = new URL(`../../${name}/src/index.ts`, import.meta.url).href;
      put("dialect.mjs", `export { dialect as default } from ${JSON.stringify(source)};`);
      put(
        "uncutsql.config.json",
        JSON.stringify({ dialect: "./dialect.mjs", schema: "schema.sql" }),
      );
      const generate = ["generate", "schema.sql", "migrations"];
      const run = (args: string[], input?: string, status = 0) => {
        const result = spawnSync(
          process.execPath,
          [fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...generate, ...args],
          { cwd: directory, encoding: "utf8", input },
        );
        assert.equal(result.status, status, result.stderr);
        return result;
      };
      const table = (table: string, columns: string, expression: string) =>
        `CREATE TABLE ${table} (${columns}, "full" text GENERATED ALWAYS AS (${expression}) STORED);`;
      put("schema.sql", table("person", "first text, last text", "first || last"));
      run([]);

      const hint = ' Generated column "full" reads it.';
      const key = name === "sqlite" ? '["main",null,"person"]' : '[null,"public","person"]';
      const question = `Drop column "first" in ${key}?${hint}`;
      put("schema.sql", table("person", "last text", "last"));
      for (const flag of ["--write-decisions", "--merge-decisions"]) {
        run([flag, "choices.json"]);
        assert.deepEqual(
          read("choices.json").map((item) => item.question),
          [question],
        );
      }

      // The question of a renamed table's column is only issued by merging.
      put("schema.sql", table("human", "last text", "last"));
      run(["--write-decisions", "renamed.json"]);
      const document = JSON.parse(readFileSync(join(directory, "renamed.json"), "utf8"));
      document.decisions[0].resolution = { action: "rename", target: "human" };
      put("renamed.json", JSON.stringify(document));
      run(["--merge-decisions", "renamed.json"]);
      const nested = read("renamed.json")[1]!.question;
      assert.ok(nested.startsWith('Drop column "first" in ') && nested.endsWith(hint), nested);

      put("schema.sql", table("person", "last text", "last"));
      // Cancelled: only the wording is under test.
      const prompted = run(["--interactive"], "q\n", 1);
      assert.ok(prompted.stderr.includes(question), prompted.stderr);
    });
  });

  test(`${name}: the prompt states the migrate promise and skips the sibling question`, async () => {
    const { dialect } = (await import(`../../${name}/src/index.ts`)) as {
      dialect: Dialect<unknown, unknown, Error>;
    };
    const parse = async (sql: string) =>
      Effect.runPromise(
        dialect.toDatabaseSchema(await Effect.runPromise(dialect.parse(sql)), "after"),
      );
    // SQLite asks both questions of the column, PostgreSQL may ask only one.
    const [from, to] =
      name === "sqlite"
        ? ["CREATE TABLE t (a INTEGER);", "CREATE TABLE t (a ANY) STRICT;"]
        : ["CREATE TABLE t (a bigint);", "CREATE TABLE t (a integer);"];
    const before = await parse(from!);
    const after = await parse(to!);
    const pending = await Effect.runPromise(
      prepareMigrationDecisions(before, after, dialect.typeChange),
    );
    assert.ok(pending.decisions.length);
    const first = scriptedConversation(["3"]);
    const reviewed = await Effect.runPromise(
      promptDecisions(pending, true, first.ui, dialect.typeChange),
    );
    assert.deepEqual(
      reviewed.decisions.map((item) => item.resolution),
      pending.decisions.map(() => ({ action: "migrate" })),
    );
    assert.ok(first.transcript().includes(migratePromise));
    assert.equal(first.transcript().match(/Choose 1-3 /g)?.length, 1);
    // Chosen on the second question, it replaces the answer to the first one.
    if (pending.decisions.length === 2) {
      const second = scriptedConversation(["1", "3"]);
      const replaced = await Effect.runPromise(
        promptDecisions(pending, true, second.ui, dialect.typeChange),
      );
      assert.deepEqual(
        replaced.decisions.map((item) => item.resolution),
        [{ action: "migrate" }, { action: "migrate" }],
      );
    }
  });
}

test("postgresql drafts the type rebuild for a removed enum value answered migrate", async () => {
  assert.equal(
    describeMigrated({ change: "removed", enum: { name: "status", schema: "app" }, value: "b" }),
    'enum app.status value "b" (removed, migrate)',
  );
  const dialect = await loadDialect("postgresql");
  const parse = (sql: string) => Effect.runPromise(dialect.parse(sql));
  await withDirectory(async (directory) => {
    const before = await parse("CREATE TYPE status AS ENUM ('a', 'b');");
    await Effect.runPromise(generateMigration(dialect, before, directory));
    const after = await parse("CREATE TYPE status AS ENUM ('a');");
    const pending = await Effect.runPromise(prepareGeneratedDecisions(dialect, after, directory));
    assert.equal(pending.decisions.length, 1);
    await Effect.runPromise(
      generateMigration(dialect, after, directory, {
        ...pending,
        decisions: pending.decisions.map((item) => ({
          ...item,
          resolution: { action: "migrate" },
        })),
      }),
    );
    assert.match(
      readFileSync(join(directory, "draft.up.sql"), "utf8"),
      /RENAME TO __uncutsql_old_status;[^]*DROP TYPE public\.__uncutsql_old_status;/,
    );
  });
});

test("a dialect without supportsDataStatements refuses a migrate answer", async () => {
  await withDirectory(async (directory) => {
    const model = (columns: string[]): DatabaseSchema => ({
      tables: [
        {
          columns: columns.map((name) => ({ constraints: [], dataType: "text", key: name, name })),
          constraints: [],
          identity: { name: "t" },
          indexes: [],
          name: "t",
          options: {},
        },
      ],
    });
    const dialect: Dialect<DatabaseSchema, DatabaseMigration, never> = {
      ...fixture(model(["a", "b"])),
      encodeMigration: () => Effect.succeed("SELECT 1;\n"),
    };
    const pending = await Effect.runPromise(
      prepareGeneratedDecisions(dialect, model(["a"]), directory),
    );
    const reviewed = {
      ...pending,
      decisions: pending.decisions.map((item) => ({ ...item, resolution: { action: "migrate" } })),
    };
    await assert.rejects(
      Effect.runPromise(generateMigration(dialect, model(["a"]), directory, reviewed)),
      /data statements are not supported yet for fixture: answer the question another way/,
    );
    assert.deepEqual(readdirSync(directory), []);
  });
});

type RealDialect = Dialect<unknown, unknown, Error>;

const loadDialect = async (name: string) => {
  const loaded = (await import(`../../${name}/src/index.ts`)) as { dialect: RealDialect };
  return loaded.dialect;
};

test("an authored flow in up or down is a generator bug and nothing is written", async () => {
  const dialect = await loadDialect("sqlite");
  const ast = await Effect.runPromise(dialect.parse("CREATE TABLE t (a INTEGER);"));
  // The first migration has no chain: up is document 0 and down is document 1.
  for (const [document, file] of ["up", "down"].entries()) {
    for (const draft of [false, true]) {
      const authoring: RealDialect = {
        ...dialect,
        toDataFlow: (source, options) =>
          dialect.toDataFlow!(source, options).pipe(
            Effect.map((flows) => [
              ...flows,
              {
                _tag: "DataFlow" as const,
                assignments: [],
                document,
                mayAbort: false,
                reads: [],
                rows: { shape: { _tag: "Opaque" as const }, sources: [] },
                sideWrites: [],
                statement: 6,
                write: "delete" as const,
              },
            ]),
          ),
      };
      await withDirectory(async (directory) => {
        await assert.rejects(
          Effect.runPromise(
            generateMigration(
              authoring,
              ast,
              directory,
              undefined,
              undefined,
              undefined,
              draft,
            ) as Effect.Effect<unknown, Error>,
          ),
          new RegExp(
            `^GenerationError: Generator bug: the migration it produced holds authored data flows, nothing was written\\. Please report it\\.\\n  .*${draft ? "draft" : "000001"}\\.${file}\\.sql: statement 7$`,
          ),
        );
        assert.deepEqual(readdirSync(directory), []);
      });
    }
  }
});

type Answer = (question: MigrationDecision) => unknown;

/** Renames what can be renamed, drops the rest, and answers type changes as `typed` says. */
const answering =
  (typed: Partial<Record<"type_change_failure" | "type_change_loss", unknown>> = {}): Answer =>
  (question) => {
    if ("kind" in question) {
      return (
        typed[question.kind] ?? {
          action: question.kind === "type_change_loss" ? "guard" : "accept_failure",
        }
      );
    }
    const [target] = question.candidates;
    return target === undefined ? { action: "drop" } : { action: "rename", target };
  };

/** Generates `from`, then `to`, answering every question; returns the second pair. */
const generatePair = async (
  name: string,
  from: string,
  to: string,
  answer: Answer = answering(),
) => {
  const dialect = await loadDialect(name);
  let pair = { down: "", up: "" };
  await withDirectory(async (directory) => {
    const generate = async (sql: string, decisions?: unknown) =>
      Effect.runPromise(
        Effect.result(
          generateMigration(
            dialect,
            await Effect.runPromise(dialect.parse(sql)),
            directory,
            decisions,
          ) as Effect.Effect<unknown, Error>,
        ),
      );
    const first = await generate(from);
    assert.ok(Result.isSuccess(first), Result.isFailure(first) ? first.failure.message : "");
    let decisions: unknown;
    // A rename can raise nested questions, so answer until none is left.
    for (let round = 0; ; round += 1) {
      const result = await generate(to, decisions);
      if (Result.isSuccess(result)) {
        break;
      }
      const { pending } = result.failure as Error & {
        pending?: { decisions: MigrationDecision[] };
      };
      assert.ok(pending && round < 3, result.failure.message);
      decisions = {
        ...pending,
        decisions: pending.decisions.map((item) => ({ ...item, resolution: answer(item) })),
      };
    }
    pair = {
      down: readFileSync(join(directory, "000002.down.sql"), "utf8"),
      up: readFileSync(join(directory, "000002.up.sql"), "utf8"),
    };
  });
  return pair;
};

test("a generated column rename passes classification in both files", async () => {
  const from = "CREATE TABLE t (id bigint, a text);";
  const to = "CREATE TABLE t (id bigint, b text);";
  const sqlite = await generatePair("sqlite", from, to);
  assert.match(sqlite.up, /INSERT[^;]*"b"[^;]*SELECT[^;]*"a"/);
  assert.match(sqlite.down, /INSERT[^;]*"a"[^;]*SELECT[^;]*"b"/);
  const postgresql = await generatePair("postgresql", from, to);
  assert.match(postgresql.up, /RENAME COLUMN "?a"? TO "?b"?/);
  assert.match(postgresql.down, /RENAME COLUMN "?b"? TO "?a"?/);
});

const shared: readonly (readonly [string, string, string])[] = [
  [
    "table and column rename",
    "CREATE TABLE t (id bigint, a text);",
    "CREATE TABLE u (id bigint, b text);",
  ],
  [
    "column rename with a type change",
    "CREATE TABLE t (id bigint, a integer);",
    "CREATE TABLE t (id bigint, b bigint);",
  ],
  [
    "table rename with a type change",
    "CREATE TABLE t (id bigint, a integer);",
    "CREATE TABLE u (id bigint, a bigint);",
  ],
  ["dropped column", "CREATE TABLE t (id bigint, a text);", "CREATE TABLE t (id bigint);"],
  [
    "dropped table",
    "CREATE TABLE t (id bigint); CREATE TABLE u (id bigint);",
    "CREATE TABLE t (id bigint);",
  ],
  [
    "added columns",
    "CREATE TABLE t (id bigint);",
    "CREATE TABLE t (id bigint, a text, b integer NOT NULL DEFAULT 1, c text DEFAULT 'x');",
  ],
  [
    "narrowed type",
    "CREATE TABLE t (id bigint, a bigint);",
    "CREATE TABLE t (id bigint, a integer);",
  ],
  [
    "primary key change",
    "CREATE TABLE t (id integer PRIMARY KEY, a text);",
    "CREATE TABLE t (key integer PRIMARY KEY, a text NOT NULL);",
  ],
  [
    "generated column",
    "CREATE TABLE t (a integer, g integer GENERATED ALWAYS AS (a + 1) STORED);",
    "CREATE TABLE t (a integer NOT NULL, g integer GENERATED ALWAYS AS (a + 2) STORED);",
  ],
  [
    "default and nullability",
    "CREATE TABLE t (a integer DEFAULT 1, b text);",
    "CREATE TABLE t (a integer NOT NULL DEFAULT 2, b text DEFAULT 'y' NOT NULL);",
  ],
  [
    "composite key and self reference",
    "CREATE TABLE t (a integer, b integer, parent integer, PRIMARY KEY (a, b));",
    "CREATE TABLE t (a integer, b integer, parent integer UNIQUE, PRIMARY KEY (b, a));",
  ],
  [
    "foreign keys",
    "CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE c (p integer REFERENCES p);",
    "CREATE TABLE p (id integer PRIMARY KEY, a text); CREATE TABLE c (p integer NOT NULL REFERENCES p ON DELETE CASCADE);",
  ],
];

const matrix: Record<string, readonly (readonly [string, string, string, Answer?])[]> = {
  mysql: [
    ...shared.filter(
      ([label]) => label.endsWith("with a type change") || label === "narrowed type",
    ),
    [
      "type change with a guard",
      "CREATE TABLE t (a decimal(5, 2));",
      "CREATE TABLE t (a integer);",
      answering(),
    ],
    [
      "type change with a fallback",
      "CREATE TABLE t (a bigint);",
      "CREATE TABLE t (a integer);",
      answering({ type_change_failure: { fallback: { literal: 0 } } }),
    ],
  ],
  postgresql: [
    ...shared,
    [
      "type change with a fallback",
      "CREATE TABLE t (a bigint);",
      "CREATE TABLE t (a integer);",
      answering({
        type_change_failure: { fallback: { literal: 0 } },
        type_change_loss: { action: "accept_loss" },
      }),
    ],
    [
      "text to enum",
      "CREATE TYPE e AS ENUM ('a'); CREATE TABLE t (v text);",
      "CREATE TYPE e AS ENUM ('a'); CREATE TABLE t (v e);",
    ],
    [
      "identity column",
      "CREATE TABLE t (id integer NOT NULL, a text);",
      "CREATE TABLE t (id integer NOT NULL GENERATED ALWAYS AS IDENTITY, a text);",
    ],
    [
      "enum label change",
      "CREATE TYPE e AS ENUM ('a', 'b'); CREATE TABLE t (v e);",
      "CREATE TYPE e AS ENUM ('a', 'c'); CREATE TABLE t (v e);",
    ],
  ],
  sqlite: [
    ...shared,
    [
      "type change with a guard",
      "CREATE TABLE t (a INTEGER);",
      "CREATE TABLE t (a ANY) STRICT;",
      answering(),
    ],
    [
      "type change with a fallback",
      "CREATE TABLE t (a TEXT);",
      "CREATE TABLE t (a INTEGER) STRICT;",
      answering({
        type_change_failure: { fallback: { literal: 0 } },
        type_change_loss: { action: "accept_loss" },
      }),
    ],
    [
      "AUTOINCREMENT rebuild with a view",
      "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, a TEXT); CREATE VIEW v AS SELECT id FROM t;",
      "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, a TEXT NOT NULL); CREATE VIEW v AS SELECT id FROM t;",
    ],
    [
      "WITHOUT ROWID",
      "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT);",
      "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT) WITHOUT ROWID;",
    ],
  ],
};

for (const [name, cases] of Object.entries(matrix)) {
  for (const [label, from, to, answer] of cases) {
    test(`${name}: generated pairs classify as plumbing (${label})`, async () => {
      await generatePair(name, from, to, answer);
    });
  }
}

// ADR 0065 Decision 5: a removed column answered `migrate`, through each dialect's own lowering.
const migrateAnswers: Record<string, RegExp | undefined> = {
  d1: /data statements are not supported yet for d1: answer the question another way/,
  duckdb: /data statements are not supported yet for duckdb: answer the question another way/,
  libsql: undefined,
  mariadb: /data statements are not supported yet for mariadb: answer the question another way/,
  // MySQL has data statements but no expand, fill and contract lowering.
  mysql: /t\.b: the "migrate" answer is not supported yet: answer the question another way/,
  postgresql: undefined,
  sqlite: undefined,
};

for (const [name, refusal] of Object.entries(migrateAnswers)) {
  test(`${name}: a migrate answer ${refusal ? "is refused and writes nothing" : "writes a draft"}`, async () => {
    await withDirectory(async (directory) => {
      const dialect = await loadDialect(name);
      const parse = (source: string) => Effect.runPromise(dialect.parse(source));
      await Effect.runPromise(
        generateMigration(dialect, await parse("CREATE TABLE t (a int, b int);"), directory),
      );
      const files = readdirSync(directory).toSorted();
      const next = await parse("CREATE TABLE t (a int);");
      const pending = await Effect.runPromise(prepareGeneratedDecisions(dialect, next, directory));
      const reviewed = {
        ...pending,
        decisions: pending.decisions.map((item) => ({
          ...item,
          resolution: { action: "migrate" },
        })),
      };
      const generated = Effect.runPromise(generateMigration(dialect, next, directory, reviewed));
      if (refusal) {
        await assert.rejects(generated, refusal);
        assert.deepEqual(readdirSync(directory).toSorted(), files);
      } else {
        await generated;
        assert.ok(readdirSync(directory).includes("draft.up.sql"));
      }
    });
  });
}
