import assert from "node:assert/strict";
import { test } from "node:test";

import { continuesRun, migrationRun, nextMigration } from "../src/index.ts";
import type { MigrationSource } from "../src/index.ts";

// A stand-in checksum: core receives the hash function, it never computes SHA-256 itself.
const hash = (sql: string) => `hash:${sql}`;
const file = (id: number, sql = `CREATE TABLE t${id} (a);`): MigrationSource => ({
  id,
  sha256: hash(sql),
  sql,
});
const files = (...ids: number[]) => ids.map((id) => file(id));
const baselineCheckpoint = "a".repeat(64);
const baseline = (id: number): MigrationSource => ({ ...file(id), baselineCheckpoint });

test("migrationRun accepts consecutive files after the checkpoint", () => {
  assert.deepEqual(migrationRun("up", files(1, 2), undefined, hash), {
    direction: "up",
    lastId: 2,
    offset: 0,
  });
  assert.deepEqual(migrationRun("up", files(3, 4), { id: 2, sha256: "x" }, hash), {
    direction: "up",
    lastId: 4,
    offset: 2,
  });
  assert.deepEqual(migrationRun("up", [baseline(3), file(4)], undefined, hash), {
    baseline: baseline(3),
    direction: "up",
    lastId: 4,
    offset: 2,
  });
});

test("migrationRun rejects a baseline after a checkpoint, downward or malformed", () => {
  assert.equal(migrationRun("up", [baseline(3)], { id: 2, sha256: "x" }, hash), undefined);
  assert.equal(migrationRun("down", [baseline(3)], undefined, hash), undefined);
  assert.equal(migrationRun("up", [baseline(1)], undefined, hash), undefined);
  assert.equal(
    migrationRun("up", [{ ...file(3), baselineCheckpoint: "not-hex" }], undefined, hash),
    undefined,
  );
  assert.equal(migrationRun("up", [file(1), baseline(2)], undefined, hash), undefined);
});

test("migrationRun checks a rollback against its checkpoint", () => {
  const tip = file(3);
  assert.deepEqual(migrationRun("down", [tip], { id: 3, sha256: tip.sha256 }, hash), {
    direction: "down",
    lastId: 3,
    offset: 2,
  });
  assert.equal(migrationRun("down", [tip], { id: 3, sha256: "other" }, hash), undefined);
  assert.equal(migrationRun("down", files(2, 3), { id: 3, sha256: tip.sha256 }, hash), undefined);
  assert.deepEqual(migrationRun("down", [], { id: 0, sha256: null }, hash), {
    direction: "down",
    lastId: 0,
    offset: 0,
  });
  // Without a checkpoint, a rollback run starts at ID 1.
  assert.deepEqual(migrationRun("down", files(1), undefined, hash), {
    direction: "down",
    lastId: 1,
    offset: 0,
  });
  assert.equal(migrationRun("down", files(3), undefined, hash), undefined);
});

test("migrationRun rejects gaps, empty or NUL SQL and checksum mismatches", () => {
  assert.equal(migrationRun("up", files(1, 3), undefined, hash), undefined);
  assert.equal(migrationRun("up", files(2), undefined, hash), undefined);
  assert.equal(migrationRun("up", [file(1, "  \n")], undefined, hash), undefined);
  assert.equal(migrationRun("up", [file(1, "SELECT 1;\0")], undefined, hash), undefined);
  assert.equal(
    migrationRun("up", [{ ...file(1), sha256: hash("other") }], undefined, hash),
    undefined,
  );
});

test("continuesRun accepts a matching prefix and rejects a tip behind the checkpoint", () => {
  const migrations = files(3, 4);
  const checkpoint = { id: 2, sha256: "two" };
  const run = migrationRun("up", migrations, checkpoint, hash)!;
  assert.ok(continuesRun(run, migrations, checkpoint, checkpoint));
  assert.ok(continuesRun(run, migrations, checkpoint, { id: 3, sha256: migrations[0]!.sha256 }));
  assert.ok(!continuesRun(run, migrations, checkpoint, { id: 3, sha256: "other" }));
  assert.ok(!continuesRun(run, migrations, checkpoint, { id: 2, sha256: "other" }));
  assert.ok(!continuesRun(run, migrations, checkpoint, { id: 1, sha256: "one" }));
  assert.ok(!continuesRun(run, migrations, checkpoint, { id: 0, sha256: null }));

  const fresh = migrationRun("up", files(1), undefined, hash)!;
  assert.ok(continuesRun(fresh, files(1), undefined, { id: 0, sha256: null }));

  const based = [baseline(3)];
  const baselineRun = migrationRun("up", based, undefined, hash)!;
  assert.ok(continuesRun(baselineRun, based, undefined, { id: 3, sha256: baselineCheckpoint }));
  assert.ok(!continuesRun(baselineRun, based, undefined, { id: 3, sha256: based[0]!.sha256 }));
});

test("continuesRun requires a rollback tip at its checkpoint", () => {
  const tip = file(3);
  const checkpoint = { id: 3, sha256: tip.sha256 };
  const run = migrationRun("down", [tip], checkpoint, hash)!;
  assert.ok(continuesRun(run, [tip], checkpoint, checkpoint));
  assert.ok(!continuesRun(run, [tip], checkpoint, { id: 4, sha256: "four" }));
});

test("nextMigration selects the next file up and down", () => {
  const migrations = files(3, 4);
  const up = migrationRun("up", migrations, { id: 2, sha256: "two" }, hash)!;
  assert.equal(nextMigration(up, migrations, 2), migrations[0]);
  assert.equal(nextMigration(up, migrations, 3), migrations[1]);
  assert.equal(nextMigration(up, migrations, 4), undefined);

  const based = [baseline(3), file(4)];
  const baselineRun = migrationRun("up", based, undefined, hash)!;
  assert.equal(nextMigration(baselineRun, based, 0), based[0]);
  assert.equal(nextMigration(baselineRun, based, 3), based[1]);

  const tip = file(3);
  const down = migrationRun("down", [tip], { id: 3, sha256: tip.sha256 }, hash)!;
  assert.equal(nextMigration(down, [tip], 3), tip);
  assert.equal(nextMigration(down, [tip], 2), undefined);
});
