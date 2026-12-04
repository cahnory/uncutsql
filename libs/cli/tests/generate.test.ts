import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseMigration, DatabaseSchema, Dialect, MigrationDecision } from "@uncutsql/core";

import { migrationDecisionFile, readDecisions, writeDecisions } from "../src/decision-file.ts";
import { generateMigration, prepareGeneratedDecisions, readBaseline } from "../src/generate.ts";
import type { Conversation } from "../src/prompts/conversation.ts";
import { chooseResolution } from "../src/prompts/generate.ts";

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

// A scripted conversation that records every prompt and written line.
const scriptedConversation = (answers: string[]) => {
  const transcript: string[] = [];
  const ui = {
    answer: (value: unknown) => value,
    close: () => undefined,
    confirm: async () => false,
    line: async (message: string) => {
      transcript.push(message);
      return answers.shift();
    },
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

test("the interactive prompt offers drop_if_empty first only when the dialect sets the flag", async () => {
  const supported = scriptedConversation(["1"]);
  assert.deepEqual(await chooseResolution(pendingDrop, ["bar"], true, supported.ui), {
    action: "drop_if_empty",
  });
  assert.match(supported.transcript(), /Choose 1-3 /);
  assert.match(supported.transcript(), /1\) Drop only if the table is empty/);
  assert.match(supported.transcript(), /2\) .*Drop and discard/);

  const unsupported = scriptedConversation(["1"]);
  assert.deepEqual(await chooseResolution(pendingDrop, ["bar"], false, unsupported.ui), {
    action: "drop",
  });
  assert.match(unsupported.transcript(), /Choose 1-2 /);
  assert.doesNotMatch(unsupported.transcript(), /Drop only if/);
  assert.match(unsupported.transcript(), /1\) .*Drop and discard/);
});

test("the interactive prompt offers an enum or value only drop and rename", async () => {
  const type = {
    candidates: ["state"],
    enum: { name: "status", schema: "app" },
    id: "enum",
    question: "Drop type app.status, or rename it to an added type?",
    resolution: { action: "pending" as const },
  };
  for (const [item, label] of [
    [type, /1\) .*Drop the type/],
    [{ ...type, value: "a" }, /1\) .*Remove the value/],
  ] as const) {
    const { transcript, ui } = scriptedConversation(["2"]);
    assert.deepEqual(await chooseResolution(item, item.candidates, true, ui), {
      action: "rename",
      target: "state",
    });
    assert.match(transcript(), /Choose 1-2 /);
    assert.match(transcript(), label);
    assert.doesNotMatch(transcript(), /Drop only if|data/);
  }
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
      encodeMigration: (plan) => Effect.succeed(`-- ${JSON.stringify(plan.procedures)}`),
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
      const document = JSON.parse(readFileSync(path, "utf8"));
      for (const item of document.decisions) {
        if (item.resolution.action === "pending") {
          item.resolution = { action: "rename", target };
        }
      }
      writeFileSync(path, JSON.stringify(document));
    };

    const written = await Effect.runPromise(
      writeDecisions(fresh, path, "--write-decisions", migrationDecisionFile),
    );
    assert.match(written, /After choosing an enum rename, .* review its values/);
    assert.doesNotMatch(written, /table rename/);
    renamePending("state");
    await assert.rejects(generate(), /Enum rename requires value decisions/);
    await Effect.runPromise(
      writeDecisions(fresh, path, "--merge-decisions", migrationDecisionFile),
    );
    renamePending("b");
    const result = await generate();
    const sql = readFileSync(result.migrationPath!, "utf8");
    assert.match(sql, /"_tag":"RenameEnum"/);
    assert.match(sql, /"values":\[\{"after":"b","before":"a"\}\]/);
    assert.match(sql, /-- uncutsql-decisions: .*"value":"a"/);
  });
});
