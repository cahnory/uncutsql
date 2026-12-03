import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { SourceNode } from "@uncutsql/codec";
import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";

import { encodeMigration, lowerMigration } from "../src/index.ts";
import { createTrigger, fromDatabaseSchema, schema, toDatabaseSchema } from "../src/index.ts";
import { keywords } from "../src/lexer/keywords.ts";

test("multi-action triggers round trip and execute in source order", () => {
  const source = `CREATE TRIGGER audit AFTER UPDATE OF n ON items FOR EACH ROW WHEN NEW.n > OLD.n BEGIN
    INSERT OR IGNORE INTO logs(n) VALUES (OLD.n), (NEW.n);
    UPDATE logs SET n = n + 1 WHERE n = OLD.n;
    DELETE FROM logs WHERE n = NEW.n;
    SELECT CASE WHEN NEW.n > 10 THEN RAISE(ABORT, 'too high;') END;
  END;`;
  const trigger = Effect.runSync(createTrigger.decode(source));
  const formatted = Effect.runSync(createTrigger.encode(trigger));
  assert.deepEqual(Effect.runSync(schema.decode(formatted)), [trigger]);
  for (const sql of [source, formatted]) {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE items(n); CREATE TABLE logs(n); INSERT INTO items VALUES (2)");
      db.exec(sql);
      db.exec("UPDATE items SET n = 5");
      assert.deepEqual(
        db
          .prepare("SELECT n FROM logs")
          .all()
          .map((row) => row.n),
        [3],
      );
      assert.throws(() => db.exec("UPDATE items SET n = 15"), /too high;/);
    } finally {
      db.close();
    }
  }
});

test("trigger event and action names agree with SQLite and retain their effects", () => {
  const names = [...keywords].map((word) => word[0] + word.slice(1).toLowerCase());
  for (const name of [...names, "owner's name"]) {
    using db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE items ("${name}", also_watched, untouched);
      INSERT INTO items VALUES (0, 0, 0);
      CREATE TABLE "${name}" ("${name}", stage);
    `);
    const quoted = `'${name.replaceAll("'", "''")}'`;
    const quotedNames = {
      deleteTarget: quoted,
      eventColumn: quoted,
      insertColumn: quoted,
      insertTarget: quoted,
      setColumn: quoted,
      updateTarget: quoted,
    };

    const effects = (sql: string) => {
      db.exec("SAVEPOINT trigger_effects");
      try {
        db.exec(sql);
        const rows = db.prepare(`SELECT "${name}", stage FROM "${name}" ORDER BY stage`);
        db.exec("UPDATE items SET untouched = 1");
        const afterUnlistedUpdate = rows.all().map((row) => [row[name], row.stage]);
        db.exec(`UPDATE items SET "${name}" = 1`);
        const afterListedUpdate = rows.all().map((row) => [row[name], row.stage]);
        return [afterUnlistedUpdate, afterListedUpdate];
      } finally {
        db.exec("ROLLBACK TO trigger_effects; RELEASE trigger_effects");
      }
    };

    const check = (names: typeof quotedNames) => {
      const source = `CREATE TRIGGER audit AFTER UPDATE OF also_watched, ${names.eventColumn} ON items BEGIN
        INSERT INTO ${names.insertTarget} (${names.insertColumn}, stage) VALUES (2, 1), (3, 2);
        UPDATE ${names.updateTarget} SET ${names.setColumn} = 7 WHERE stage = 1;
        DELETE FROM ${names.deleteTarget} WHERE stage = 2;
      END;`;
      const parsed = Effect.runSync(Effect.result(createTrigger.decode(source)));
      try {
        db.prepare(source);
      } catch {
        assert.ok(Result.isFailure(parsed), source);
        return false;
      }
      assert.ok(Result.isSuccess(parsed), source);
      const formatted = Effect.runSync(createTrigger.encode(parsed.success));
      assert.deepEqual(Effect.runSync(schema.decode(formatted)), [parsed.success], source);
      const originalEffects = effects(source);
      assert.deepEqual(originalEffects, [[], [[7, 1]]], source);
      assert.deepEqual(effects(formatted), originalEffects, source);
      return true;
    };

    assert.ok(check(quotedNames), quoted);
    if (name !== "owner's name") {
      for (const position of Object.keys(quotedNames)) {
        check({ ...quotedNames, [position]: name });
      }
    }
  }
});

test("trigger and target identifiers have exact source ranges in a schema document", () => {
  const sql =
    'CREATE TEMP TRIGGER IF NOT EXISTS temp."tr one" INSTEAD OF DELETE ON main.[my view] BEGIN SELECT 1; END; CREATE TABLE t(n)';
  const { sourceMap, value } = Effect.runSync(schema.decodeWithSourceMap(sql));
  assert.deepEqual(
    value.map((item) => item._tag),
    ["CreateTrigger", "CreateTable"],
  );
  function identifiers(nodes: readonly SourceNode[]): string[] {
    return nodes.flatMap((node) =>
      node.kind === "Identifier" ? [sql.slice(node.start, node.end)] : identifiers(node.children),
    );
  }
  assert.deepEqual(identifiers(sourceMap[0]!.children), ["temp", '"tr one"', "main", "[my view]"]);
  assert.throws(
    () => Effect.runSync(toDatabaseSchema(value)),
    /view main\.my view is not declared by an earlier statement/,
  );
});
test("trigger action lists require an action and every internal semicolon", () => {
  for (const body of [
    "END",
    "SELECT 1 END",
    "SELECT 1; SELECT 2 END",
    "UPDATE main.t SET n=1; END",
  ]) {
    assert.throws(() =>
      Effect.runSync(schema.decode("CREATE TRIGGER tr BEFORE INSERT ON t BEGIN " + body)),
    );
  }
});

test("table and view triggers survive JSON restoration with resolved owners and ordered actions", () => {
  const ast = Effect.runSync(
    schema.decode(`
    CREATE TABLE Items(n); CREATE VIEW v AS SELECT n FROM Items;
    CREATE TRIGGER items INSERT ON Items BEGIN SELECT NEW.n; SELECT 2; END;
    CREATE TEMP TRIGGER tr INSTEAD OF DELETE ON main.v BEGIN DELETE FROM Items WHERE n = OLD.n; END;
  `),
  );
  const model = Effect.runSync(toDatabaseSchema(ast));
  assert.deepEqual(
    model.triggers?.map((t) => [t.identity.catalog, t.target]),
    [
      ["main", { catalog: "main", name: "items" }],
      ["temp", { catalog: "main", name: "v" }],
    ],
  );
  const restored = Effect.runSync(fromDatabaseSchema(JSON.parse(JSON.stringify(model))));
  assert.deepEqual(Effect.runSync(toDatabaseSchema(restored)), model);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(Effect.runSync(schema.encode(restored)));
    db.exec("INSERT INTO Items VALUES (2); DELETE FROM v");
    assert.equal(db.prepare("SELECT n FROM Items").get(), undefined);
  } finally {
    db.close();
  }
});

test("rebuilds suspend triggers before copying and restore only requested definitions", () => {
  const declarations = (unique: string, value: number) => `
    CREATE TABLE t(n INT ${unique}); CREATE TABLE log(n);
    CREATE VIEW v AS SELECT n FROM t;
    CREATE TRIGGER audit AFTER INSERT ON t BEGIN INSERT INTO log VALUES (NEW.n + ${value}); END;
    CREATE TRIGGER add_row INSTEAD OF INSERT ON v BEGIN INSERT INTO t VALUES (NEW.n); END;`;
  const beforeSql = declarations("", 1);
  const model = (sql: string) =>
    Effect.runSync(Effect.flatMap(schema.decode(sql), toDatabaseSchema));
  const before = model(beforeSql);
  const after = model(declarations("UNIQUE", 2));
  const all = planDatabaseMigration(Effect.runSync(diffDatabases(before, after)));
  for (const partial of [true, false]) {
    const procedures = all.procedures.filter((p) => !partial || p._tag !== "ReplaceTrigger");
    const plan = Effect.runSync(lowerMigration({ procedures }, before, after));
    const sql = Effect.runSync(encodeMigration(plan));
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(beforeSql + "INSERT INTO v VALUES (1);");
      db.exec("CREATE TRIGGER unknown_trigger AFTER DELETE ON t BEGIN SELECT 1; END");
      assert.throws(() => db.exec(sql), /CHECK/);
      db.exec("DROP TRIGGER unknown_trigger");
      db.exec(sql);
      db.exec("INSERT INTO v VALUES (3)");
      assert.deepEqual(
        db
          .prepare("SELECT n FROM log ORDER BY rowid")
          .all()
          .map((r) => r.n),
        [2, partial ? 4 : 5],
      );
    } finally {
      db.close();
    }
  }
});
