import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect, Result } from "effect";

import { hashMigrationPair } from "@uncutsql/core";

import {
  baselinePairNames,
  draftNames,
  listMigrationPairs as listPairs,
  pairNames,
  parseDown,
  readMigrationPair,
  unavailableDown,
} from "../src/migration-pair.ts";

const listMigrationPairs = (...args: Parameters<typeof listPairs>) =>
  Effect.runPromise(listPairs(...args));

const parsedDown = (text: string) => {
  const result = parseDown(text);
  assert.ok(Result.isSuccess(result), text);
  return result.success;
};

const refusedDown = (text: string) => {
  const result = parseDown(text);
  assert.ok(Result.isFailure(result), text);
  return result.failure;
};

async function fixture(t: TestContext, ...names: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "uncutsql-migration-pair-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  await Promise.all(names.map((name) => writeFile(join(directory, name), "SELECT 1;")));
  return directory;
}

test("pair names pad short IDs and preserve longer IDs", () => {
  assert.deepEqual(pairNames(1), { down: "000001.down.sql", up: "000001.up.sql" });
  assert.deepEqual(baselinePairNames(1_000_000), {
    down: "baseline-1000000.down.sql",
    up: "baseline-1000000.up.sql",
  });
  assert.equal(pairNames(Number.MAX_SAFE_INTEGER).up, "9007199254740991.up.sql");
  for (const id of [0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => pairNames(id), /Invalid migration ID/);
  }
});

test("draft names are fixed and listing ignores them", async (t) => {
  assert.deepEqual(draftNames, {
    decisions: "draft.decisions.json",
    down: "draft.down.sql",
    up: "draft.up.sql",
  });
  const directory = await fixture(
    t,
    draftNames.up,
    draftNames.down,
    draftNames.decisions,
    "000001-draft.up.sql",
    "000001-draft.down.sql",
    "notes.sql",
    "000001.UP.sql",
    "000000.up.sql",
    "0000001.up.sql",
    "1.up.sql",
    "9007199254740992.up.sql",
    "000001.up.sql\n",
  );
  assert.deepEqual(await listMigrationPairs(directory), []);
  await rm(join(directory, "000001.UP.sql"));
  await writeFile(join(directory, "000001.up.sql"), "SELECT 1;");
  await writeFile(join(directory, "000001.down.sql"), "SELECT 2;");
  assert.deepEqual(await listMigrationPairs(directory, { lastMigrationId: 1 }), [
    {
      baseline: false,
      downPath: join(directory, "000001.down.sql"),
      id: 1,
      upPath: join(directory, "000001.up.sql"),
    },
  ]);
});

test("a matching path must be a regular file", async (t) => {
  const directory = await fixture(t);
  await mkdir(join(directory, "000001.up.sql"));
  await assert.rejects(listMigrationPairs(directory), /000001\.up\.sql: .*not a regular file/);
});

test("a one-sided pair is missing when expected and orphaned otherwise", async (t) => {
  const directory = await fixture(t, "000001.up.sql");
  await assert.rejects(
    listMigrationPairs(directory, { lastMigrationId: 1 }),
    /Missing migration half: .*000001\.down\.sql/,
  );
  for (const lock of [undefined, { lastMigrationId: 0 }]) {
    await assert.rejects(
      listMigrationPairs(directory, lock),
      /Orphan migration half: .*000001\.up\.sql/,
    );
  }
});

test("absent expected pairs and unexpected complete pairs mismatch the lock", async (t) => {
  const directory = await fixture(t, "000002.up.sql", "000002.down.sql");
  await assert.rejects(
    listMigrationPairs(directory, { lastMigrationId: 2 }),
    /Lock\/history mismatch: expected pair 000001\.up\.sql .* is absent/,
  );
  await assert.rejects(
    listMigrationPairs(directory),
    /Lock\/history mismatch: unexpected pair 000002\.up\.sql/,
  );
});

test("baseline and numbered halves are grouped separately", async (t) => {
  const directory = await fixture(t, "000009.up.sql", "baseline-000009.down.sql");
  const lock = {
    baseline: { checkpoint: "checkpoint", id: 9, sha256: "hash" },
    lastMigrationId: 9,
  };
  await assert.rejects(
    listMigrationPairs(directory, lock),
    /Missing migration half: .*baseline-000009\.up\.sql/,
  );
  await writeFile(join(directory, "baseline-000009.up.sql"), "SELECT 1;");
  await assert.rejects(
    listMigrationPairs(directory, lock),
    /Orphan migration half: .*\/000009\.up\.sql/,
  );
  await rm(join(directory, "000009.up.sql"));
  for (const id of [11, 10]) {
    const names = pairNames(id);
    await writeFile(join(directory, names.up), "SELECT 1;");
    await writeFile(join(directory, names.down), "SELECT 2;");
  }
  const pairs = await listMigrationPairs(directory, { ...lock, lastMigrationId: 11 });
  assert.deepEqual(
    pairs.map(({ baseline, id }) => [id, baseline]),
    [
      [9, true],
      [10, false],
      [11, false],
    ],
  );
});

test("unavailable down reasons normalize CR/LF runs and default when blank", () => {
  const text = unavailableDown("First\r\n\nSecond\rThird");
  assert.equal(text, "-- uncutsql-down unavailable: First Second Third\n");
  assert.deepEqual(parsedDown(text), { reason: "First Second Third", text });
  const blank = unavailableDown("\r\n\t ");
  assert.deepEqual(parsedDown(blank), { reason: "No reason given.", text: blank });
});

test("down files reject blank text and malformed records but preserve executable text", () => {
  for (const ending of [
    "",
    "\n",
    " \n",
    "reason",
    "reason\r\n",
    "reason\n\n",
    "reason\nSELECT 1;\n",
  ]) {
    assert.match(
      refusedDown(`-- uncutsql-down unavailable: ${ending}`),
      /Malformed unavailable down record/,
    );
  }
  assert.match(refusedDown(" \r\n\t"), /Blank down file/);
  const sql = "\ufeff-- uncutsql-down unavailable: ordinary comment\r\nSELECT 1;";
  assert.deepEqual(parsedDown(sql), { sql });
});

test("a down decisions line is the first line, kept in the executable text", () => {
  const decisions = '{"decisions":[],"version":1}';
  const sql = `-- uncutsql-decisions: ${decisions}\nSELECT 1;\n`;
  assert.deepEqual(parsedDown(sql), { decisions, sql });
  assert.deepEqual(parsedDown(`-- uncutsql-decisions: ${decisions}\n`), {
    decisions,
    sql: `-- uncutsql-decisions: ${decisions}\n`,
  });
  // Not the first line, or without its newline, it is an ordinary comment.
  const later = "SELECT 1;\n-- uncutsql-decisions: {}\n";
  assert.deepEqual(parsedDown(later), { sql: later });
  for (const malformed of [
    "-- uncutsql-decisions: \n",
    "-- uncutsql-decisions:  \nSELECT 1;\n",
    "-- uncutsql-decisions: {}\r\nSELECT 1;\n",
    "-- uncutsql-decisions: {}",
  ]) {
    assert.match(refusedDown(malformed), /Malformed down decisions line/);
  }
});

test("an unavailable record cannot follow a decisions line", () => {
  const sql = "-- uncutsql-decisions: {}\n-- uncutsql-down unavailable: Example.\n";
  assert.match(refusedDown(sql), /an unavailable record cannot follow a decisions line/);
});

test("reading preserves BOM bytes in the pair checksum and rejects invalid UTF-8", async (t) => {
  const directory = await fixture(t);
  const names = pairNames(1);
  const upPath = join(directory, names.up);
  const downPath = join(directory, names.down);
  const up = "\ufeffSELECT 'é';\r\n";
  const down = "\ufeffSELECT 2;";
  const upBytes = Buffer.from(up);
  const downBytes = Buffer.from(down);
  const paths = { downPath, upPath };
  await writeFile(upPath, upBytes);
  await writeFile(downPath, downBytes);
  assert.deepEqual(await Effect.runPromise(readMigrationPair(paths)), {
    ...paths,
    down,
    sha256: hashMigrationPair(upBytes, downBytes),
    up,
  });
  await writeFile(downPath, Uint8Array.of(0xff));
  const failure = await Effect.runPromise(Effect.flip(readMigrationPair(paths)));
  assert.equal((failure.cause as { code?: unknown }).code, "ERR_ENCODING_INVALID_ENCODED_DATA");
});
