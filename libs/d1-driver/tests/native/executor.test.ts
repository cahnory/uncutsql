// The D1 executor on local D1 (ADR 0016 Decisions 5 and 7): migrationConformance, the rebuild
// acceptance, the tip guard under a concurrent applier, drift, read-back, extract and checkpoint.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { migrationConformance, migrationSource } from "@uncutsql/conformance";
import type { NativeTargets } from "@uncutsql/conformance";
import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, MigrationExecutor, MigrationSource } from "@uncutsql/core";
import { dialect } from "@uncutsql/d1";
import { fromDatabaseSchema } from "@uncutsql/sqlite";
import { schemas } from "@uncutsql/sqlite/conformance";

import type { D1ExecutionError } from "../../src/error.ts";
import { executor, makeExecutor } from "../../src/executor.ts";
import { bindingTransport } from "../../src/transport.ts";
import type { D1Transport } from "../../src/transport.ts";
import { rows, skip, withDatabase } from "./harness.ts";
import type { ProbeDatabase } from "./harness.ts";

// ---------------------------------------------------------------------------
// Targets: each test target names a fresh in-memory local D1, shared by every operation.

const databases = new Map<string, ProbeDatabase>();

const testExecutor = (wrap: (transport: D1Transport) => D1Transport = (transport) => transport) =>
  makeExecutor((target) => {
    const binding = databases.get(target);
    return binding
      ? Effect.succeed(wrap(bindingTransport(binding, async () => {})))
      : Effect.die(new Error(`unknown test target ${target}`));
  });

const local = testExecutor();

const withTarget = <A>(body: (target: string, db: ProbeDatabase) => Promise<A>): Promise<A> =>
  withDatabase(async (db) => {
    const target = `d1-test://${randomUUID()}`;
    databases.set(target, db);
    try {
      return await body(target, db);
    } finally {
      databases.delete(target);
    }
  });

const targets: NativeTargets = { skip, withTarget: (body) => withTarget((target) => body(target)) };

migrationConformance("D1", { dialect, executor: local, fromDatabaseSchema, schemas, targets });

// ---------------------------------------------------------------------------
// Migrations written by @uncutsql/d1, as the CLI writes them.

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

/** The failure of `effect`, which must fail. */
const failure = async <E>(effect: Effect.Effect<unknown, E>): Promise<E> =>
  run(
    Effect.flip(effect).pipe(
      Effect.catchCause(() => Effect.die(new Error("expected a failure"))),
    ) as Effect.Effect<E>,
  );

const model = (sql: string) =>
  Effect.flatMap(dialect.parse(sql), (statements) => dialect.toDatabaseSchema(statements));

const scriptEffect = (before: string, after: string) =>
  Effect.gen(function* () {
    const previous = yield* model(before);
    const next = yield* model(after);
    const plan = planDatabaseMigration(yield* diffDatabases(previous, next));
    return yield* dialect.encodeMigration(yield* dialect.lowerMigration(plan, previous, next));
  });

const script = (before: string, after: string) => run(scriptEffect(before, after));

const source = (
  id: number,
  up: string,
  down: string | { readonly reason: string } = { reason: "fixture has no rollback SQL" },
): MigrationSource =>
  migrationSource({ down, id, up: `-- uncutsql-chain v1 root ${"a".repeat(64)}\n${up}` });

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(diffDatabases(expected, actual), (diff) =>
    diff.changes.length
      ? Effect.fail(new Error(`live model differs from the ${stage} model`))
      : Effect.void,
  );

/** Files 1 (empty → `before`) and 2 (`before` → `after`, down to `before`), with their models. */
const files = async (before: string, after: string, firstDown?: { readonly reason: string }) => ({
  desired: await run(model(after)),
  first: source(1, await script("", before), firstDown ?? (await script(before, ""))),
  initial: await run(model(before)),
  second: source(2, await script(before, after), await script(after, before)),
});

const apply = (
  subject: MigrationExecutor<D1ExecutionError>,
  target: string,
  migrations: readonly MigrationSource[],
  desired: DatabaseSchema,
) => subject.apply(target, migrations, desired, verify);

const tableNames = async (db: ProbeDatabase) =>
  (await rows(db, "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")).map(
    (row) => row.name,
  );

// ---------------------------------------------------------------------------
// Rebuild acceptance (ADR 0016 Decision 7)

const family = `
CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE c_cascade (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) ON DELETE CASCADE, note TEXT);
CREATE TABLE c_null (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) ON DELETE SET NULL);
CREATE TABLE c_none (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) ON DELETE NO ACTION);
CREATE TABLE grandchild (id INTEGER PRIMARY KEY, c_id INTEGER REFERENCES c_cascade(id) ON DELETE CASCADE, label TEXT);
CREATE TABLE node (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES node(id) ON DELETE CASCADE, label TEXT);
`;

const familyRows = [
  "INSERT INTO parent VALUES (1, 'a'), (2, 'b')",
  "INSERT INTO c_cascade VALUES (1, 1, 'x'), (2, 2, 'y')",
  "INSERT INTO c_null VALUES (1, 1), (2, 2)",
  "INSERT INTO c_none VALUES (1, 1), (2, 2)",
  "INSERT INTO grandchild VALUES (1, 1, 'g1'), (2, 2, 'g2')",
  "INSERT INTO node VALUES (1, NULL, 'root'), (2, 1, 'child'), (3, 2, 'leaf')",
];

const familyTables = ["parent", "c_cascade", "c_null", "c_none", "grandchild", "node"];

const dump = async (db: ProbeDatabase) =>
  Object.fromEntries(
    await Promise.all(
      familyTables.map(
        async (table) => [table, await rows(db, `SELECT * FROM "${table}" ORDER BY id`)] as const,
      ),
    ),
  );

const rebuilds = [
  ["a child", "note TEXT", "note TEXT NOT NULL DEFAULT ''"],
  [
    "a parent with CASCADE, SET NULL and NO ACTION children",
    "name TEXT",
    "name TEXT NOT NULL DEFAULT ''",
  ],
  [
    "a grandchild",
    "label TEXT);\nCREATE TABLE node",
    "label TEXT NOT NULL DEFAULT '');\nCREATE TABLE node",
  ],
  [
    "a self-referencing table",
    "node(id) ON DELETE CASCADE, label TEXT",
    "node(id) ON DELETE CASCADE, label TEXT NOT NULL DEFAULT ''",
  ],
] as const;

const familyDown = { reason: "Removing self-referencing tables is not supported" };

test("the rebuild fixtures mark their initial down as unavailable", async () => {
  for (const [label, from, to] of rebuilds) {
    const { first, second } = await files(family, family.replace(from, to), familyDown);
    assert.deepEqual(
      first.down,
      { ...familyDown, text: `-- uncutsql-down unavailable: ${familyDown.reason}\n` },
      label,
    );
    assert.ok("sql" in second.down, label);
  }
});

for (const [label, from, to] of rebuilds) {
  test(`rebuilding ${label} keeps every row and link`, { skip }, () =>
    withTarget(async (target, db) => {
      const after = family.replace(from, to);
      assert.notEqual(after, family);
      const { desired, first, initial, second } = await files(family, after, familyDown);
      assert.match(second.sql, /__uncutsql_rebuild/);
      await run(apply(local, target, [first], initial));
      await db.batch(familyRows.map((sql) => db.prepare(sql)));
      const before = await dump(db);
      const result = await run(apply(local, target, [first, second], desired));
      assert.deepEqual(result.appliedIds, [2]);
      assert.deepEqual(await dump(db), before);
      assert.deepEqual(await rows(db, "SELECT * FROM pragma_foreign_key_check(NULL, 'main')"), []);
      // The links still act: deleting parent 1 cascades, sets null, and the self-reference cascades.
      await db.prepare("DELETE FROM c_none WHERE parent_id = 1").run();
      await db.prepare("DELETE FROM parent WHERE id = 1").run();
      await db.prepare("DELETE FROM node WHERE id = 2").run();
      assert.deepEqual(await rows(db, "SELECT id FROM c_cascade"), [{ id: 2 }]);
      assert.deepEqual(await rows(db, "SELECT id FROM grandchild"), [{ id: 2 }]);
      assert.deepEqual(await rows(db, "SELECT parent_id FROM c_null ORDER BY id"), [
        { parent_id: null },
        { parent_id: 2 },
      ]);
      assert.deepEqual(await rows(db, "SELECT id FROM node"), [{ id: 1 }]);
      await assert.rejects(
        db.prepare("DELETE FROM parent WHERE id = 2").run(),
        /FOREIGN KEY constraint failed/,
      );
    }),
  );
}

test("a two-table cycle is refused with ForeignKeyCycle before reaching D1", async () => {
  const before =
    "CREATE TABLE a (id INTEGER PRIMARY KEY, b_id INTEGER REFERENCES b(id)) STRICT; CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id)) STRICT";
  const error = await failure(scriptEffect(before, before.replace("b_id INTEGER", "b_id TEXT")));
  const diagnostics = (error as { diagnostics?: readonly { code: string }[] }).diagnostics ?? [];
  assert.ok(
    diagnostics.some((item) => item.code === "ForeignKeyCycle"),
    String(error),
  );
});

// ---------------------------------------------------------------------------
// Protocol

const base = "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)";
const grown = `${base}; CREATE TABLE u (id INTEGER PRIMARY KEY, t_id INTEGER REFERENCES t(id))`;

test("concurrent appliers: exactly one fails on the tip guard", { skip }, () =>
  withTarget(async (target) => {
    const { desired, first, initial, second } = await files(base, grown);
    await run(apply(local, target, [first], initial));
    // Each applier's write batch waits until both appliers have read the same tip.
    let waiting = 0;
    let release = () => {};
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    const racing = testExecutor((transport) => ({
      ...transport,
      batch: (statements) =>
        statements.some((item) => typeof item === "string" && /apply_guard/.test(item))
          ? Effect.andThen(
              Effect.promise(() => {
                if (++waiting === 2) {
                  release();
                }
                return bothRead;
              }),
              transport.batch(statements),
            )
          : transport.batch(statements),
    }));
    const results = await Promise.allSettled([
      run(apply(racing, target, [first, second], desired)),
      run(apply(racing, target, [first, second], desired)),
    ]);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [String(result.reason)] : [],
    );
    assert.equal(failures.length, 1, JSON.stringify(results));
    assert.match(
      failures[0]!,
      /Migration 2 was not applied: the migration history changed after it was read/,
    );
    assert.deepEqual(await run(local.checkpoint(target)), { id: 2, sha256: second.sha256 });
    assert.ok(
      !(await tableNames(databases.get(target) as ProbeDatabase)).includes(
        "__uncutsql_apply_guard",
      ),
    );
  }),
);

test("history, checkpoint, extract and rollback through the protocol", { skip }, () =>
  withTarget(async (target, db) => {
    const { desired, first, initial, second } = await files(base, grown);
    assert.deepEqual(await run(local.checkpoint(target)), { id: 0, sha256: null });
    assert.deepEqual(await run(local.extract!(target)), { omitted: [], parts: [] });
    const up = await run(apply(local, target, [first, second], desired));
    assert.deepEqual(up, { appliedIds: [1, 2], lastAppliedId: 2 });
    const history = await rows(
      db,
      'SELECT id, sha256, dialect, format_version FROM "__uncutsql_migrations" ORDER BY id',
    );
    assert.deepEqual(history, [
      { dialect: "d1", format_version: 1, id: 1, sha256: first.sha256 },
      { dialect: "d1", format_version: 1, id: 2, sha256: second.sha256 },
    ]);
    assert.ok(!(await tableNames(db)).includes("__uncutsql_apply_guard"));
    assert.deepEqual(
      (await run(local.extract!(target))).parts.map((part) => part.name),
      ["t", "u"],
    );
    const tip = await run(local.checkpoint(target));
    const back = await run(local.rollback!(target, [second], initial, verify, tip));
    assert.deepEqual(back, { appliedIds: [], lastAppliedId: 1, rolledBackId: 2 });
    assert.deepEqual(await run(local.checkpoint(target)), { id: 1, sha256: first.sha256 });
    assert.ok(!(await tableNames(db)).includes("u"));
  }),
);

test("drift before a migration fails the applied stage", { skip }, () =>
  withTarget(async (target, db) => {
    const { desired, first, initial, second } = await files(base, grown);
    await run(apply(local, target, [first], initial));
    await db.prepare("CREATE TABLE drift (a)").run();
    const error = await failure(apply(local, target, [first, second], desired));
    assert.match(error.message, /live model differs from the applied model/);
    assert.deepEqual(await run(local.checkpoint(target)), { id: 1, sha256: first.sha256 });
  }),
);

test("a nonempty database without history is refused", { skip }, () =>
  withTarget(async (target, db) => {
    const { first, initial } = await files(base, grown);
    await db.prepare(base).run();
    const error = await failure(apply(local, target, [first], initial));
    assert.match(error.message, /Refusing to adopt a nonempty database without applied/);
    assert.ok(!(await tableNames(db)).includes("__uncutsql_migrations"));
  }),
);

test("a difference after the commit fails the read-back, naming the object", { skip }, () =>
  withTarget(async (target, db) => {
    const { desired, first, initial, second } = await files(base, grown);
    await run(apply(local, target, [first], initial));
    // A transport that also creates a table after the write batch, as a diverging engine would.
    const diverging = testExecutor((transport) => ({
      ...transport,
      batch: (statements) =>
        statements.some((item) => typeof item === "string" && /apply_guard/.test(item))
          ? Effect.tap(transport.batch(statements), () =>
              transport.batch(["CREATE TABLE ghost (a)"]),
            )
          : transport.batch(statements),
    }));
    const error = await failure(apply(diverging, target, [first, second], desired));
    assert.match(
      error.message,
      /^Migration 2 committed, but the live schema differs from the replayed model: ghost; migrations 2 were committed/,
    );
    assert.deepEqual((error as D1ExecutionError).appliedIds, [2]);
    assert.equal((error as D1ExecutionError).migrationId, 2);
    assert.deepEqual(await run(local.checkpoint(target)), { id: 2, sha256: second.sha256 });
    void db;
  }),
);

test("the replay refuses what fails on an empty schema; nothing is sent", { skip }, () =>
  withTarget(async (target, db) => {
    const { desired, first, initial } = await files(base, grown);
    await run(apply(local, target, [first], initial));
    const broken = source(2, `${await script(base, grown)}\nINSERT INTO u VALUES (1, 99);`);
    const error = await failure(apply(local, target, [first, broken], desired));
    assert.equal(error.message, "Replay migration 2: FOREIGN KEY constraint failed");
    assert.deepEqual(await tableNames(db), ["__uncutsql_migrations", "_cf_METADATA", "t"]);
  }),
);

test("the foreign-key guard refuses violations on live rows; nothing changes", { skip }, () =>
  withTarget(async (target, db) => {
    const { desired, first } = await files(grown, base);
    await run(apply(local, target, [first], await run(model(grown))));
    await db.batch([
      db.prepare("INSERT INTO t VALUES (1, 'x')"),
      db.prepare("INSERT INTO u VALUES (1, 1)"),
    ]);
    // The replay's tables are empty: only the guard sees the orphaned row.
    const orphaning = source(2, "PRAGMA defer_foreign_keys = ON;\nDELETE FROM t WHERE id = 1;");
    const error = await failure(apply(local, target, [first, orphaning], await run(model(grown))));
    assert.match(error.message, /^Migration 2 was not applied: it produced foreign-key violations/);
    assert.equal((error as D1ExecutionError).migrationId, 2);
    assert.deepEqual((error as D1ExecutionError).appliedIds, []);
    assert.deepEqual(await run(local.checkpoint(target)), { id: 1, sha256: first.sha256 });
    assert.deepEqual(await rows(db, "SELECT id FROM t"), [{ id: 1 }]);
    assert.ok(!(await tableNames(db)).includes("__uncutsql_apply_guard"));
    void desired;
  }),
);

test("a statement over D1's size limit is reported with the migration and a remedy", { skip }, () =>
  withTarget(async (target, db) => {
    const { first, initial } = await files(base, grown);
    await run(apply(local, target, [first], initial));
    const big = source(2, `INSERT INTO t VALUES (1, '${"x".repeat(150_000)}');`);
    const error = await failure(apply(local, target, [first, big], initial));
    assert.match(error.message, /^Migration 2 was not applied: a row or statement exceeds D1's/);
    assert.match(error.message, /Split the migration/);
    assert.deepEqual(await rows(db, "SELECT id FROM t"), []);
  }),
);

// ---------------------------------------------------------------------------
// Virtual tables: D1 ships FTS5.

test("an FTS5 table is applied, extracted, adopted, rolled back and dropped", { skip }, () =>
  withTarget(async (target, db) => {
    const keep = "CREATE TABLE keep (x)";
    const search = `${keep}; CREATE VIRTUAL TABLE docs USING fts5(title, body)`;
    const { desired, first, initial, second } = await files(keep, search);
    const third = source(3, await script(search, keep), await script(keep, search));
    const shadows = async () =>
      (await tableNames(db)).filter((name) => String(name).startsWith("docs"));

    await run(apply(local, target, [first, second], desired));
    assert.ok((await shadows()).includes("docs_data"));
    assert.deepEqual(await run(apply(local, target, [first, second], desired)), {
      appliedIds: [],
      lastAppliedId: 2,
    });
    const { omitted, parts } = await run(local.extract!(target));
    assert.deepEqual(omitted, []);
    assert.deepEqual(
      parts.map((part) => part.name),
      ["keep", "docs"],
    );

    await db.prepare('DROP TABLE "__uncutsql_migrations"').run();
    await run(local.adopt!(target, [first, second], adoptVerify, desired));
    const tip = await run(local.checkpoint(target));
    assert.deepEqual(tip, { id: 2, sha256: second.sha256 });
    await run(local.rollback!(target, [second], initial, verify, tip));
    assert.deepEqual(await shadows(), []);

    await run(apply(local, target, [first, second], desired));
    await run(apply(local, target, [first, second, third], initial));
    assert.deepEqual(await shadows(), []);
  }),
);

// ---------------------------------------------------------------------------
// Adoption

const adoptVerify = (actual: DatabaseSchema, expected: DatabaseSchema) =>
  verify(actual, expected, "adopted");

test(
  "adopt verifies the live schema, writes the prefix's history, and apply continues",
  {
    skip,
  },
  () =>
    withTarget(async (target, db) => {
      const { desired, first, initial, second } = await files(base, grown);
      await db.batch([db.prepare(base), db.prepare("INSERT INTO t VALUES (1, 'kept')")]);
      const mismatch = await failure(local.adopt!(target, [first, second], adoptVerify));
      assert.match(mismatch.message, /live model differs from the adopted model/);
      assert.ok(!(await tableNames(db)).includes("__uncutsql_migrations"));
      await run(local.adopt!(target, [first], adoptVerify, initial));
      assert.deepEqual(await run(local.checkpoint(target)), { id: 1, sha256: first.sha256 });
      assert.ok(!(await tableNames(db)).includes("__uncutsql_apply_guard"));
      const again = await failure(local.adopt!(target, [first], adoptVerify));
      assert.match(again.message, /already contains migration history/);
      assert.deepEqual(await run(apply(local, target, [first, second], desired)), {
        appliedIds: [2],
        lastAppliedId: 2,
      });
      assert.deepEqual(await rows(db, "SELECT * FROM t"), [{ id: 1, v: "kept" }]);
    }),
);

test("adopt fails without writing when the schema changes after its read", { skip }, () =>
  withTarget(async (target, db) => {
    const { first } = await files(base, grown);
    await db.prepare(base).run();
    const racing = testExecutor((transport) => ({
      ...transport,
      batch: (statements) =>
        statements.some((item) => typeof item === "string" && /apply_guard/.test(item))
          ? Effect.andThen(transport.batch(["CREATE TABLE late (a)"]), transport.batch(statements))
          : transport.batch(statements),
    }));
    const error = await failure(racing.adopt!(target, [first], adoptVerify));
    assert.match(error.message, /^The database was not adopted: its schema or history changed/);
    assert.deepEqual(await tableNames(db), ["_cf_METADATA", "late", "t"]);
  }),
);

test("adopt refuses an invalid prefix before reading the database", async () => {
  const { first, second } = await files(base, grown);
  const error = await failure(local.adopt!("d1-test://unused", [second], adoptVerify));
  assert.equal(error.message, "Invalid migration IDs, SQL or checksums");
  const tampered = { ...first, sha256: "0".repeat(64) };
  const checksum = await failure(local.adopt!("d1-test://unused", [tampered], adoptVerify));
  assert.equal(checksum.message, "Invalid migration IDs, SQL or checksums");
});

test("adopt validates the entire prefix before replay", async () => {
  const first = source(1, "CREATE TABLE t (id INT NOT NULL); INSERT INTO t VALUES (NULL);");
  const second = { ...source(2, base), sha256: "0".repeat(64) };
  const adopt = (prefix: readonly MigrationSource[]) =>
    failure(local.adopt!("d1-test://unused", prefix, adoptVerify));

  assert.match((await adopt([first])).message, /^Replay migration 1:/);
  assert.equal((await adopt([first, second])).message, "Invalid migration IDs, SQL or checksums");
});

// ---------------------------------------------------------------------------
// The exported executor on a d1-local:// target

test("the exported executor applies to a d1-local target", { skip }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-d1-executor-"));
  try {
    const target = `d1-local://app?persist=${encodeURIComponent(directory)}`;
    const { desired, first, second } = await files(base, grown);
    assert.equal(executor.dialect, "d1");
    const up = await run(apply(executor, target, [first, second], desired));
    assert.deepEqual(up.appliedIds, [1, 2]);
    assert.deepEqual(await run(executor.checkpoint(target)), { id: 2, sha256: second.sha256 });
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("the authored DML forms run on local D1", { skip }, () =>
  withTarget(async (target, db) => {
    const ddl = "CREATE TABLE t (id INTEGER PRIMARY KEY, a, b); CREATE TABLE u (x PRIMARY KEY, y)";
    const dml = `INSERT INTO t VALUES (1, 'a', 'x'), (2, 'b', 'y'), (3, 'c', 'z');
INSERT INTO t (id, a) VALUES (4, 'd');
INSERT OR IGNORE INTO t (id, a) VALUES (1, 'dup');
INSERT OR REPLACE INTO t (id, a, b) VALUES (2, 'B', 'Y');
INSERT INTO t (id, a) VALUES (3, 'cc') ON CONFLICT (id) DO UPDATE SET a = excluded.a;
INSERT INTO t (id, a) VALUES (4, 'dd') ON CONFLICT DO NOTHING;
INSERT INTO u VALUES (1, 10), (2, 20);
INSERT INTO u DEFAULT VALUES;
UPDATE t SET b = u.y FROM u WHERE u.x = t.id;
DELETE FROM t WHERE id = 4;`;
    const migration = source(1, `${await script("", ddl)}\n${dml}`);
    await run(apply(local, target, [migration], await run(model(ddl))));
    assert.deepEqual(await rows(db, "SELECT id, a, b FROM t ORDER BY id"), [
      { a: "a", b: 10, id: 1 },
      { a: "B", b: 20, id: 2 },
      { a: "cc", b: "z", id: 3 },
    ]);
    assert.deepEqual(await rows(db, "SELECT count(*) AS n FROM u"), [{ n: 3 }]);
  }),
);
