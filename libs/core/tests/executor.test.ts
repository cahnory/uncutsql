import assert from "node:assert/strict";
import { test } from "node:test";

import { continuesRun, hashMigrationPair, migrationRun, nextMigration } from "../src/index.ts";
import type { MigrationSource } from "../src/index.ts";

const file = (
  id: number,
  sql = `CREATE TABLE t${id} (a);`,
  downSql = `DROP TABLE t${id};`,
): MigrationSource => ({
  down: { sql: downSql },
  id,
  sha256: hashMigrationPair(sql, downSql),
  sql,
});
const files = (...ids: number[]) => ids.map((id) => file(id));
const baselineCheckpoint = "a".repeat(64);
const baseline = (id: number): MigrationSource => ({ ...file(id), baselineCheckpoint });

test("migrationRun accepts consecutive files after the checkpoint", () => {
  assert.deepEqual(migrationRun("up", files(1, 2), undefined), {
    direction: "up",
    lastId: 2,
    offset: 0,
  });
  assert.deepEqual(migrationRun("up", files(3, 4), { id: 2, sha256: "x" }), {
    direction: "up",
    lastId: 4,
    offset: 2,
  });
  assert.deepEqual(migrationRun("up", [baseline(3), file(4)], undefined), {
    baseline: baseline(3),
    direction: "up",
    lastId: 4,
    offset: 2,
  });
});

test("migrationRun rejects a baseline after a checkpoint, downward or malformed", () => {
  assert.equal(migrationRun("up", [baseline(3)], { id: 2, sha256: "x" }), undefined);
  assert.equal(migrationRun("down", [baseline(3)], undefined), undefined);
  assert.equal(migrationRun("up", [baseline(1)], undefined), undefined);
  assert.equal(
    migrationRun("up", [{ ...file(3), baselineCheckpoint: "not-hex" }], undefined),
    undefined,
  );
  assert.equal(migrationRun("up", [file(1), baseline(2)], undefined), undefined);
});

test("migrationRun checks a rollback against its checkpoint", () => {
  const tip = file(3);
  assert.deepEqual(migrationRun("down", [tip], { id: 3, sha256: tip.sha256 }), {
    direction: "down",
    lastId: 3,
    offset: 2,
  });
  assert.equal(migrationRun("down", [tip], { id: 3, sha256: "other" }), undefined);
  assert.equal(migrationRun("down", files(2, 3), { id: 3, sha256: tip.sha256 }), undefined);
  assert.deepEqual(migrationRun("down", [], { id: 0, sha256: null }), {
    direction: "down",
    lastId: 0,
    offset: 0,
  });
  // Without a checkpoint, a rollback run starts at ID 1.
  assert.deepEqual(migrationRun("down", files(1), undefined), {
    direction: "down",
    lastId: 1,
    offset: 0,
  });
  assert.equal(migrationRun("down", files(3), undefined), undefined);
});

test("migrationRun rejects gaps, empty or NUL SQL and checksum mismatches", () => {
  assert.equal(migrationRun("up", files(1, 3), undefined), undefined);
  assert.equal(migrationRun("up", files(2), undefined), undefined);
  assert.equal(migrationRun("up", [file(1, "  \n")], undefined), undefined);
  assert.equal(migrationRun("up", [file(1, "SELECT 1;\0")], undefined), undefined);
  for (const downText of ["  \n", "DROP TABLE t1;\0"]) {
    const source = file(1, undefined, downText);
    const unavailable = { ...source, down: { reason: "Unavailable.", text: downText } };
    for (const direction of ["up", "down"] as const) {
      assert.equal(migrationRun(direction, [source], undefined), undefined);
      assert.equal(migrationRun(direction, [unavailable], undefined), undefined);
    }
  }
  assert.equal(migrationRun("up", [{ ...file(1), sha256: "0".repeat(64) }], undefined), undefined);
});

test("migrationRun rejects changes limited to either kind of down text in both directions", () => {
  const sql = file(1).sql;
  const downVariants: MigrationSource["down"][] = [
    { sql: "DROP TABLE t1;\n" },
    { reason: "Unavailable.", text: "-- uncutsql-down unavailable: Unavailable.\n" },
  ];
  for (const down of downVariants) {
    const downText = "sql" in down ? down.sql : down.text;
    const sha256 = hashMigrationPair(sql, downText);
    const alteredText = downText + "\n";
    assert.notEqual(hashMigrationPair(sql, alteredText), sha256);

    const source = { down, id: 1, sha256, sql };
    const altered = {
      ...source,
      down: "sql" in down ? { sql: alteredText } : { ...down, text: alteredText },
    };
    const checkpoint = { id: 1, sha256 };
    assert.ok(migrationRun("up", [source], undefined));
    assert.ok(migrationRun("down", [source], checkpoint));
    assert.equal(migrationRun("up", [altered], undefined), undefined);
    assert.equal(migrationRun("down", [altered], checkpoint), undefined);
  }
});

test("continuesRun accepts a matching prefix and rejects a tip behind the checkpoint", () => {
  const migrations = files(3, 4);
  const checkpoint = { id: 2, sha256: "two" };
  const run = migrationRun("up", migrations, checkpoint)!;
  assert.ok(continuesRun(run, migrations, checkpoint, checkpoint));
  assert.ok(continuesRun(run, migrations, checkpoint, { id: 3, sha256: migrations[0]!.sha256 }));
  assert.ok(!continuesRun(run, migrations, checkpoint, { id: 3, sha256: "other" }));
  assert.ok(!continuesRun(run, migrations, checkpoint, { id: 2, sha256: "other" }));
  assert.ok(!continuesRun(run, migrations, checkpoint, { id: 1, sha256: "one" }));
  assert.ok(!continuesRun(run, migrations, checkpoint, { id: 0, sha256: null }));

  const fresh = migrationRun("up", files(1), undefined)!;
  assert.ok(continuesRun(fresh, files(1), undefined, { id: 0, sha256: null }));

  const based = [baseline(3)];
  const baselineRun = migrationRun("up", based, undefined)!;
  assert.ok(continuesRun(baselineRun, based, undefined, { id: 3, sha256: baselineCheckpoint }));
  assert.ok(!continuesRun(baselineRun, based, undefined, { id: 3, sha256: based[0]!.sha256 }));
});

test("continuesRun requires a rollback tip at its checkpoint", () => {
  const tip = file(3);
  const checkpoint = { id: 3, sha256: tip.sha256 };
  const run = migrationRun("down", [tip], checkpoint)!;
  assert.ok(continuesRun(run, [tip], checkpoint, checkpoint));
  assert.ok(!continuesRun(run, [tip], checkpoint, { id: 4, sha256: "four" }));
});

test("nextMigration selects the next file up and down", () => {
  const migrations = files(3, 4);
  const up = migrationRun("up", migrations, { id: 2, sha256: "two" })!;
  assert.equal(nextMigration(up, migrations, 2), migrations[0]);
  assert.equal(nextMigration(up, migrations, 3), migrations[1]);
  assert.equal(nextMigration(up, migrations, 4), undefined);

  const based = [baseline(3), file(4)];
  const baselineRun = migrationRun("up", based, undefined)!;
  assert.equal(nextMigration(baselineRun, based, 0), based[0]);
  assert.equal(nextMigration(baselineRun, based, 3), based[1]);

  const tip = file(3);
  const down = migrationRun("down", [tip], { id: 3, sha256: tip.sha256 })!;
  assert.equal(nextMigration(down, [tip], 3), tip);
  assert.equal(nextMigration(down, [tip], 2), undefined);
});
