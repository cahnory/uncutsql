import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { MigrationExecutor } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { verifyGenerated } from "../src/apply.ts";
import { compactGenerated } from "../src/compact.ts";
import {
  dialect,
  modelOf,
  mysqlDialect,
  parse,
  preamble,
  project,
} from "./mysql-externals-helpers.ts";

// MYF-03 G2b: derivation proofs from real generated chains. Positive fixtures are real CLI
// `generate` output through the shared helper; only the folded-union, ordered-key and
// unreplayable-fallback edge cases use deliberate post-generation edits (append), each in its own
// test. The production dialect reports supportsExternals, so every derivation below runs on it
// directly.

const declarations = `DECLARE EXTERNAL TABLE auth.users (id INT NOT NULL, email VARCHAR(10) NOT NULL, PRIMARY KEY (id), UNIQUE (email));
`;
const childFkId = `CREATE TABLE app.child (id INT PRIMARY KEY, user_id INT NOT NULL, CONSTRAINT child_user_fk FOREIGN KEY (user_id) REFERENCES auth.users (id));
`;
const childFkEmail = `CREATE TABLE app.child (id INT PRIMARY KEY, user_email VARCHAR(10) NOT NULL, CONSTRAINT child_email_fk FOREIGN KEY (user_email) REFERENCES auth.users (email));
`;
const childNoFks = `CREATE TABLE app.child (id INT PRIMARY KEY, user_id INT NOT NULL, user_email VARCHAR(10) NOT NULL);
`;
const messageFkEmail = `CREATE TABLE app.message (id INT PRIMARY KEY, user_email VARCHAR(10) NOT NULL, CONSTRAINT message_email_fk FOREIGN KEY (user_email) REFERENCES auth.users (email));
`;
const messageNoFk = `CREATE TABLE app.message (id INT PRIMARY KEY, user_email VARCHAR(10) NOT NULL);
`;
const event = `CREATE TABLE audit.event (id INT PRIMARY KEY);
`;

// Chain A: one foreign key, then dropped. Derivations up, down, per document.
const chainAV1 = `${preamble}${declarations}${childFkId}${event}`;
const chainAV2 = `${preamble}${declarations}CREATE TABLE app.child (id INT PRIMARY KEY, user_id INT NOT NULL);
${event}`;
// Chain B: two foreign keys to one external table, then both dropped. Compacted-union and
// unreplayable-fallback fixtures.
const chainBV1 = chainAV1;
const chainBV2 = `${preamble}${declarations}${childFkId}${messageFkEmail}${event}`;
const chainBV3 = `${preamble}${declarations}${childNoFks}${messageNoFk}${event}`;

const primaryKey = { columns: ["id"], kind: "PrimaryKey" } as const;

test("the production mysql dialect reports supportsExternals", () => {
  assert.equal(mysqlDialect.supportsExternals, true);
  assert.equal(dialect.supportsExternals, true);
  // The model level honors declarations and the public capability flag now reports them too.
  assert.ok(modelOf(chainAV1).externals!.tables!.length === 1);
});

test("up and down derive each real migration's reliance, per combined document", async (t) => {
  const f = project(t);
  assert.equal(f.generate(chainAV1, { confirm: true }).status, 0);
  assert.equal(f.generate(chainAV2).status, 0);

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.warnings, []);
  assert.deepEqual(
    up.sources.map((source) => source.id),
    [1, 2],
  );
  // Migration 1 derives the declared id column and the exact primary key, in the lock's canonical
  // shape; migration 2 drops the key and derives nothing, so combined document indexes keep each
  // migration's own uses.
  assert.deepEqual(up.sources[0]!.externals, {
    tables: [f.expectTable("users", ["id"], primaryKey)],
  });
  assert.deepEqual(up.sources[1]!.externals, {});
  // The reliance field exists only at runtime: the files and lock headers carry none.
  assert.ok("externals" in up.sources[0]!);

  // A middle checkpoint derives only the pending migration from the same combined replay.
  const rest = await f.record("up", f.at(1));
  assert.deepEqual(
    rest.sources.map((source) => source.id),
    [2],
  );
  assert.deepEqual(rest.sources[0]!.externals, {});

  // Migration 2's down script re-adds the key and derives the external primary key.
  const down = await f.record("down", f.at(2));
  assert.deepEqual(down.warnings, []);
  const script = down.sources[0]!.down!;
  assert.ok("sql" in script);
  assert.deepEqual(script.externals, {
    tables: [f.expectTable("users", ["id"], primaryKey)],
  });

  // A down script that references nothing relies on nothing, not on every external.
  const plain = await f.record("down", f.at(1));
  assert.deepEqual(plain.warnings, []);
  const plainScript = plain.sources[0]!.down!;
  assert.ok("sql" in plainScript);
  assert.deepEqual(plainScript.externals, {});

  // Nothing pending: no derivation, no warning.
  const none = await f.record("up", f.at(2));
  assert.deepEqual(none, { sources: [], warnings: [] });
});

test("the production dialect derives each migration's own reliance, with no fallback warning", async (t) => {
  const f = project(t);
  assert.equal(f.generate(chainAV1, { confirm: true }).status, 0);
  assert.equal(f.generate(chainAV2).status, 0);
  // Activation proof through the production dialect named explicitly: migration 1 derives exactly
  // the used auth.users id column and primary key, migration 2 derives nothing, and no warning
  // fires — the old every-migration-relies-on-every-external fallback is gone.
  const derived = await f.record("up", f.at(0), mysqlDialect);
  assert.deepEqual(derived.warnings, []);
  assert.deepEqual(
    derived.sources.map((source) => source.externals),
    [{ tables: [f.expectTable("users", ["id"], primaryKey)] }, {}],
  );
});

test("a compacted baseline derives the union of its real document's uses", async (t) => {
  const f = project(t);
  assert.equal(f.generate(chainBV1, { confirm: true }).status, 0);
  assert.equal(f.generate(chainBV2).status, 0);
  assert.equal(f.generate(chainBV3).status, 0);

  // The driver renders the baseline; the fake returns the real generated statements of the
  // compacted prefix, so the baseline document holds both foreign keys to auth.users.
  await Effect.runPromise(
    compactGenerated(
      {
        compact: (prefix: readonly { readonly sql: string }[]) =>
          Effect.succeed(prefix.map((file) => file.sql.split("\n").slice(1).join("\n")).join("")),
        dialect: "mysql",
      } as unknown as MigrationExecutor,
      f.directory,
      2,
      () => Effect.succeed(true),
    ),
  );

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.warnings, []);
  assert.deepEqual(
    up.sources.map((source) => source.id),
    [2, 3],
  );
  // The baseline document's two uses union into exactly the lock's canonical table: every used
  // column and key, in first-seen order. Migration 3's own document derives nothing.
  assert.deepEqual(up.sources[0]!.externals, { tables: [f.lockTable("users")] });
  assert.deepEqual(up.sources[1]!.externals, {});

  // Applying from the baseline checkpoint derives only the later migration.
  const baseline = f.lock().baseline!;
  const later = await f.record("up", { id: baseline.id, sha256: baseline.checkpoint });
  assert.deepEqual(
    later.sources.map((source) => source.id),
    [3],
  );
  assert.deepEqual(later.sources[0]!.externals, {});

  // Migration 3's down script re-adds both keys and derives the same union.
  const down = await f.record("down", f.at(3));
  assert.deepEqual(down.warnings, []);
  const script = down.sources[0]!.down!;
  assert.ok("sql" in script);
  assert.deepEqual(script.externals, { tables: [f.lockTable("users")] });
});

test("coherent append refuses a compacted chain before any edit, which still verifies", async (t) => {
  const f = project(t);
  assert.equal(f.generate(chainBV1, { confirm: true }).status, 0);
  assert.equal(f.generate(chainBV2).status, 0);
  assert.equal(f.generate(chainBV3).status, 0);
  const tipHash = f.lock().lastMigrationSha256;
  const pair2 = f.at(2).sha256;

  await Effect.runPromise(
    compactGenerated(
      {
        compact: (prefix: readonly { readonly sql: string }[]) =>
          Effect.succeed(prefix.map((file) => file.sql.split("\n").slice(1).join("\n")).join("")),
        dialect: "mysql",
      } as unknown as MigrationExecutor,
      f.directory,
      2,
      () => Effect.succeed(true),
    ),
  );

  // The ordinary compacted path is intact: the baseline keeps the pre-compaction pair hash of
  // migration 2 as its checkpoint, its own pair hash matches the baseline files on disk, and the
  // tip hash is unchanged.
  const compacted = f.lock();
  assert.equal(compacted.baseline!.checkpoint, pair2);
  assert.equal(
    compacted.baseline!.sha256,
    hashMigrationPair(
      readFileSync(join(f.directory, "baseline-000002.up.sql"), "utf8"),
      readFileSync(join(f.directory, "baseline-000002.down.sql"), "utf8"),
    ),
  );
  assert.equal(compacted.lastMigrationSha256, tipHash);

  // The compacted chain still verifies: the baseline document plus migration 3, count 2.
  const verified = await Effect.runPromise(
    Effect.result(verifyGenerated(f.directory, dialect, parse(chainBV3))),
  );
  assert.ok(Result.isSuccess(verified), JSON.stringify(verified));
  assert.deepEqual(verified.success, { count: 2 });

  // Coherent append on the compacted chain is refused BEFORE any edit, replay or write: the
  // replay prefix omits the compacted baseline document, so post-edit digests cannot be
  // recomputed. Every byte stays exactly as compaction left it.
  const snapshot = new Map(
    readdirSync(f.directory).map((name) => [name, readFileSync(join(f.directory, name), "utf8")]),
  );
  assert.throws(
    () => f.append(3, "CREATE TABLE app.after (id INT PRIMARY KEY);"),
    /coherent append is unsupported after compaction/,
  );
  assert.deepEqual(
    readdirSync(f.directory).sort(),
    [...snapshot.keys()].sort(),
    "no file added or removed",
  );
  for (const [name, bytes] of snapshot) {
    assert.equal(readFileSync(join(f.directory, name), "utf8"), bytes, name);
  }
  assert.equal(f.lock().baseline!.checkpoint, pair2);
  assert.equal(f.lock().lastMigrationSha256, tipHash);
});

test("the column union folds one key reported under two spellings, first seen wins", async (t) => {
  // Real generation seeds auth.users with the lowercase spelling; the deliberate post-generation
  // edit re-declares the table with a case-variant column mid-document, so one document reports
  // one column key under two spellings. The append recomputes the lock and digests coherently.
  const f = project(t);
  const v1 = `${preamble}${declarations}${childFkEmail}${event}`;
  assert.equal(f.generate(v1, { confirm: true }).status, 0);
  f.append(
    1,
    [
      "DECLARE EXTERNAL TABLE auth.users (id INT NOT NULL, Email VARCHAR(20) NOT NULL, PRIMARY KEY (id), UNIQUE (Email));",
      "CREATE TABLE app.extra (id INT PRIMARY KEY, user_email VARCHAR(20) NOT NULL, CONSTRAINT extra_email_fk FOREIGN KEY (user_email) REFERENCES auth.users (Email));",
    ].join("\n"),
  );

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.warnings, []);
  // One column, the first seen (the seed's spelling and shape), and the one matching key: the
  // union identifies columns by their normalized key, not by their spelling.
  assert.deepEqual(up.sources[0]!.externals, {
    tables: [
      {
        columns: [
          {
            constraints: [{ kind: "NotNull", properties: {} }],
            dataType: { length: 10, name: "varchar" },
            key: "email",
            name: "email",
          },
        ],
        constraints: [{ kind: "Unique", properties: { columns: ["email"] } }],
        identity: { name: "users", schema: "auth" },
        name: "users",
        options: {},
      },
    ],
  });

  // The edited chain stays verifiable: the append recomputed the managed model, every affected
  // digest and the lock coherently, preserving the declared seed explicitly.
  const verified = await Effect.runPromise(
    Effect.result(verifyGenerated(f.directory, dialect, parse(v1))),
  );
  assert.ok(Result.isSuccess(verified), Result.isFailure(verified) ? verified.failure.message : "");
  assert.deepEqual(verified.success, { count: 1 });
});

test("the constraint union keeps ordered keys exactly: (a, b) and (b, a) both survive", async (t) => {
  // Real generation declares both ordered keys and one matching foreign key; the deliberate
  // post-generation edit adds the permuted reference. The append recomputes the lock and digests
  // coherently.
  const f = project(t);
  const pair = `DECLARE EXTERNAL TABLE auth.pair (a INT, b INT, UNIQUE (a, b), UNIQUE (b, a));
`;
  const p = `CREATE TABLE app.p (x INT, y INT, CONSTRAINT p_fk FOREIGN KEY (x, y) REFERENCES auth.pair (a, b));
`;
  const v1 = `${preamble}${pair}${p}${event}`;
  assert.equal(f.generate(v1, { confirm: true }).status, 0);
  f.append(
    1,
    "CREATE TABLE app.q (u INT, v INT, CONSTRAINT q_fk FOREIGN KEY (u, v) REFERENCES auth.pair (b, a));",
  );

  const up = await f.record("up", f.at(0));
  assert.deepEqual(up.warnings, []);
  // Both ordered keys survive in first-seen order, with their column order exactly as declared:
  // nothing sorts the key columns or deduplicates the constraints into a set.
  assert.deepEqual(up.sources[0]!.externals, {
    tables: [
      {
        columns: [
          { constraints: [], dataType: { name: "int" }, key: "a", name: "a" },
          { constraints: [], dataType: { name: "int" }, key: "b", name: "b" },
        ],
        constraints: [
          { kind: "Unique", properties: { columns: ["a", "b"] } },
          { kind: "Unique", properties: { columns: ["b", "a"] } },
        ],
        identity: { name: "pair", schema: "auth" },
        name: "pair",
        options: {},
      },
    ],
  });

  // The edited chain stays verifiable: the append recomputed the managed model, every affected
  // digest and the lock coherently, preserving the declared seed explicitly.
  const verified = await Effect.runPromise(
    Effect.result(verifyGenerated(f.directory, dialect, parse(v1))),
  );
  assert.ok(Result.isSuccess(verified), Result.isFailure(verified) ? verified.failure.message : "");
  assert.deepEqual(verified.success, { count: 1 });
});

test("an unreplayable file falls back to every external, with a warning", async (t) => {
  const f = project(t);
  assert.equal(f.generate(chainBV1, { confirm: true }).status, 0);
  assert.equal(f.generate(chainBV2).status, 0);
  assert.equal(f.generate(chainBV3).status, 0);
  // Deliberate post-generation edit: migration 2 no longer parses. This is the documented
  // exception to append coherence: no post-edit model exists, so the lock model and digests
  // intentionally stay at the pre-edit state (coherent: false) and verify can only warn.
  f.append(2, "FROBNICATE;", { coherent: false });
  const all = f.lock().database.externals;

  const up = await f.record("up", f.at(0));
  // Migration 1 still derives from its own document; migration 2 and the later ones fall back.
  assert.deepEqual(up.sources[0]!.externals, {
    tables: [f.expectTable("users", ["id"], primaryKey)],
  });
  assert.deepEqual(up.sources[1]!.externals, all);
  assert.deepEqual(up.sources[2]!.externals, all);
  assert.equal(up.warnings.length, 1);
  assert.match(up.warnings[0]!, /000002\.up\.sql:\d+: /);
  assert.match(up.warnings[0]!, /Migration 2 and the later ones/);

  const down = await f.record("down", f.at(3));
  const script = down.sources[0]!.down!;
  assert.ok("sql" in script);
  assert.deepEqual(script.externals, all);
  assert.equal(down.warnings.length, 1);
  assert.match(down.warnings[0]!, /000002\.up\.sql:\d+: /);
  assert.match(down.warnings[0]!, /down script of migration 3/);

  // The documented exception, stated rather than hidden: unlike the folded and ordered edited
  // chains, this chain does not verify cleanly — verify stops at the unparseable file and warns
  // that the later migrations and the lock's schema are not compared.
  const verified = await Effect.runPromise(
    Effect.result(verifyGenerated(f.directory, dialect, parse(chainBV1))),
  );
  assert.ok(Result.isSuccess(verified), Result.isFailure(verified) ? verified.failure.message : "");
  assert.equal(verified.success.count, 3);
  assert.match(verified.success.warning ?? "", /000002\.up\.sql/);
  assert.match(verified.success.warning ?? "", /not compared/);
});
