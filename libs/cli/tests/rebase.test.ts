import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect } from "effect";

import type { MigrationExecutor } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { compactGenerated } from "../src/compact.ts";
import { schemaDigest } from "../src/lock.ts";
import { a, b, body, c, d, dialects, header, project, renamedColumn } from "./rebase-fixture.ts";

test("sqlite: rebase ignores a draft in the branch and leaves it untouched", (t) => {
  const f = project(t, "sqlite");
  f.generate("migrations", [a]);
  f.fork();
  f.generate("target", [a, b]);
  f.generate("migrations", [a, c]);
  f.writeSchema(a, c, d);
  const drafted = f.run("generate", "schema.sql", "migrations", "--draft");
  assert.equal(drafted.status, 0, drafted.stderr);
  const draft = f.read("migrations", "draft.up.sql");
  // The rebased branch is a, b, c: the schema files must match it.
  f.writeSchema(a, b, c);

  const result = f.rebase();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.read("migrations", "draft.up.sql"), draft);
  assert.equal(f.read("migrations", "draft.down.sql").length > 0, true);
});

for (const dialect of ["sqlite", "postgresql"] as const) {
  test(`${dialect}: rebase renumbers the branch migrations after the target`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    // Both sides generate 000002.
    f.generate("target", [a, b]);
    f.generate("migrations", [a, c], [a, c, d]);
    const target = f.snapshot("target");
    const branch = f.snapshot("migrations");
    f.writeSchema(a, b, c, d);

    const result = f.rebase();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      "Copied 000002.up.sql from target\nKept 000002.up.sql as 000003.up.sql\nKept 000003.up.sql as 000004.up.sql\nUpdated migrations/uncutsql.lock.json\n",
    );
    const rebased = f.snapshot("migrations");
    assert.deepEqual(Object.keys(rebased), [
      "000001.down.sql",
      "000001.up.sql",
      "000002.down.sql",
      "000002.up.sql",
      "000003.down.sql",
      "000003.up.sql",
      "000004.down.sql",
      "000004.up.sql",
      "uncutsql.lock.json",
    ]);
    assert.equal(rebased["000001.up.sql"], target["000001.up.sql"]);
    assert.equal(rebased["000002.up.sql"], target["000002.up.sql"]);
    assert.equal(body(rebased["000003.up.sql"]!), body(branch["000002.up.sql"]!));
    assert.equal(body(rebased["000004.up.sql"]!), body(branch["000003.up.sql"]!));
    const lock = f.lock("migrations");
    assert.equal(
      header(rebased["000003.up.sql"]!)[0],
      hashMigrationPair(rebased["000002.up.sql"]!, rebased["000002.down.sql"]!),
    );
    assert.equal(
      header(rebased["000004.up.sql"]!)[0],
      hashMigrationPair(rebased["000003.up.sql"]!, rebased["000003.down.sql"]!),
    );
    assert.equal(header(rebased["000004.up.sql"]!)[1], schemaDigest(lock.database));
    assert.notEqual(header(rebased["000003.up.sql"]!)[1], header(rebased["000004.up.sql"]!)[1]);
    assert.equal(lock.lastMigrationId, 4);
    assert.equal(
      lock.lastMigrationSha256,
      hashMigrationPair(rebased["000004.up.sql"]!, rebased["000004.down.sql"]!),
    );
    assert.deepEqual(f.snapshot("target"), target);

    const verify = f.run("verify");
    assert.equal(verify.status, 0, verify.stderr);
    const generate = f.run("generate");
    assert.equal(generate.stdout, "No schema changes.\n", generate.stderr);

    // The target is now a prefix of the branch.
    const again = f.rebase();
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /^Nothing to rebase: target is a prefix of migrations/);
    assert.deepEqual(f.snapshot("migrations"), rebased);
  });

  test(`${dialect}: rebase of a branch without own migration writes the target chain`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b], [a, b, c]);
    f.writeSchema(a, b, c);

    const result = f.rebase();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      "Copied 000002.up.sql–000003.up.sql from target\nUpdated migrations/uncutsql.lock.json\n",
    );
    assert.deepEqual(f.snapshot("migrations"), f.snapshot("target"));
  });

  test(`${dialect}: rebase refuses chains without a common prefix`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.generate("target", [b]);
    f.writeSchema(a, b);
    f.refuses(/migrations and target share no migration/);
  });

  test(`${dialect}: rebase lists every failing statement and writes nothing`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    // Both sides create the same tables.
    f.generate("target", [a, b, c]);
    f.generate("migrations", [a, b], [a, b, c]);
    f.refuses(
      /migrations\/000002\.up\.sql statement \d+: .*\bb\b/,
      /migrations\/000003\.up\.sql statement \d+: .*\bc\b/,
    );
  });

  test(`${dialect}: rebase stops when the final check fails`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b]);
    f.generate("migrations", [a, c]);
    // The schema sources miss the target's table.
    f.writeSchema(a, c);
    f.refuses(/Replayed migrations differ from the schema sources: TableRemoved .*"b"/);
  });

  test(`${dialect}: rebase refuses a target migration that does not replay`, (t) => {
    const f = project(t, dialect);
    f.generate("migrations", [a]);
    f.fork();
    f.generate("target", [a, b]);
    const sql = `${f.read("target", "000002.up.sql")}DROP TABLE missing;\n`;
    writeFileSync(f.path("target", "000002.up.sql"), sql);
    writeFileSync(
      f.path("target", "uncutsql.lock.json"),
      JSON.stringify({
        ...f.lock("target"),
        lastMigrationSha256: hashMigrationPair(sql, f.read("target", "000002.down.sql")),
      }),
    );
    f.writeSchema(a, b);
    f.refuses(/target\/000002\.up\.sql statement \d+: .*missing/);
  });
}

for (const dialect of ["sqlite", "postgresql"] as const) {
  for (const [verb, resolution] of [["skipped", { action: "skip" }]] as const) {
    test(`${dialect}: a ${verb} rebase keeps the other migration's down file byte for byte`, (t) => {
      const f = renamedColumn(t, dialect);
      f.branch();
      f.generate("migrations", [f.before, b, c]);
      // Bytes that a rewrite through lines would change.
      const kept = Buffer.concat([
        readFileSync(f.path("migrations", "000003.down.sql")),
        Buffer.from("-- kept \r\n\n"),
      ]);
      writeFileSync(f.path("migrations", "000003.down.sql"), kept);
      writeFileSync(
        f.path("migrations", "uncutsql.lock.json"),
        JSON.stringify({
          ...f.lock("migrations"),
          lastMigrationSha256: hashMigrationPair(
            f.read("migrations", "000003.up.sql"),
            kept.toString("utf8"),
          ),
        }),
      );
      f.writeSchema(f.renamed, b, c);
      f.write("--write-decisions");
      f.answer(resolution);
      f.rebased(f.apply(), verb);
      assert.deepEqual(readFileSync(f.path("migrations", "000004.down.sql")), kept);
    });
  }
}

test("an interrupted rebase replacement keeps the stage, and readers report it", (t) => {
  const f = project(t, "sqlite");
  f.generate("migrations", [a]);
  f.fork();
  f.generate("target", [a, b]);
  f.generate("migrations", [a, c]);
  f.writeSchema(a, b, c);
  // Fails the rename of the first replaced down file, after its up file is in place.
  writeFileSync(
    f.path("interrupt.mjs"),
    `import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
const rename = fs.rename;
fs.rename = async (source, target) => {
  if (target.endsWith("000002.down.sql")) throw new Error("Injected rename failure");
  return rename(source, target);
};
syncBuiltinESMExports();
`,
  );
  const lock = f.read("migrations", "uncutsql.lock.json");
  const interrupted = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(f.path("interrupt.mjs")).href,
      fileURLToPath(new URL("../src/index.ts", import.meta.url)),
      "rebase",
      "--onto",
      "target",
    ],
    { cwd: f.path(), encoding: "utf8" },
  );
  assert.equal(interrupted.status, 1, interrupted.stdout);
  assert.match(
    interrupted.stderr,
    /Injected rename failure\. Interrupted migration publication \(.*\.uncutsql-publication\)/,
  );
  assert.equal(f.read("migrations", "uncutsql.lock.json"), lock);
  assert.equal(f.read("migrations", "000002.up.sql"), f.read("target", "000002.up.sql"));
  assert.ok(existsSync(f.path("migrations", ".uncutsql-publication", "000002.down.sql")));
  for (const result of [f.run("verify"), f.run("generate"), f.rebase()]) {
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Interrupted migration publication \(.*\.uncutsql-publication\)/);
  }
});

test("rebase refuses skip and retarget for a dialect without editStatements", (t) => {
  const f = renamedColumn(t, "sqlite");
  f.branch();
  f.writeSchema(f.renamed, b);
  f.write("--write-decisions");
  f.answer({ action: "skip" });
  writeFileSync(
    f.path("dialect.ts"),
    `import { dialect as base } from "${dialects.sqlite}";\nconst { editStatements, ...dialect } = base;\nexport { dialect };\n`,
  );
  writeFileSync(
    f.path("uncutsql.config.json"),
    JSON.stringify({ dialect: "./dialect.ts", schema: "schema.sql" }),
  );
  f.stops(/skip and retarget are not supported yet for the sqlite dialect/);
  // Regenerate is the only choice without editStatements, and is refused over a data statement.
  f.refusesWith(() => f.interact("1\n"), /regenerate would drop data statements/);
});

const compact = (directory: string, id: number) =>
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

test("postgresql: rebase matches a branch forked before the target was compacted", async (t) => {
  const f = project(t, "postgresql");
  f.generate("migrations", [a], [a, b]);
  f.fork();
  f.generate("target", [a, b, c]);
  await compact(f.path("target"), 2);
  f.generate("migrations", [a, b, d]);
  f.writeSchema(a, b, c, d);

  const result = f.rebase();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Copied baseline-000002\.up\.sql–000003\.up\.sql from target\n/);
  assert.deepEqual(Object.keys(f.snapshot("migrations")), [
    "000003.down.sql",
    "000003.up.sql",
    "000004.down.sql",
    "000004.up.sql",
    "baseline-000002.down.sql",
    "baseline-000002.up.sql",
    "uncutsql.lock.json",
  ]);
  assert.equal(f.lock("migrations").baseline?.id, 2);
  const verify = f.run("verify");
  assert.equal(verify.status, 0, verify.stderr);
});

test("postgresql: rebase refuses own migrations inside a compacted range", async (t) => {
  const f = project(t, "postgresql");
  f.generate("migrations", [a]);
  f.fork();
  f.generate("target", [a, b]);
  await compact(f.path("target"), 2);
  f.generate("migrations", [a, c]);
  f.writeSchema(a, b, c);
  f.refuses(/would start inside a compacted range/);
});

test("postgresql: rebase confirms only externals that neither lock declares", (t) => {
  const f = project(t, "postgresql");
  const external = "DECLARE EXTERNAL TABLE auth.users (id integer PRIMARY KEY);";
  const uses = "CREATE TABLE c (owner integer REFERENCES auth.users (id));";
  f.generate("migrations", [a]);
  f.fork();
  f.generate("target", [a, b]);
  f.generate("migrations", [external, a, uses]);
  f.writeSchema(external, a, b, uses);
  // The branch's lock has the declaration.
  const result = f.rebase();
  assert.equal(result.status, 0, result.stderr);

  const changed = "DECLARE EXTERNAL TABLE auth.users (id integer PRIMARY KEY, name text);";
  rmSync(f.path("target"), { force: true, recursive: true });
  cpSync(f.path("migrations"), f.path("target"), { recursive: true });
  f.generate("target", [changed, a, b, uses, d]);
  f.writeSchema(changed.replace("name text", "mail text"), a, b, uses, d);
  f.generate("migrations", [external, a, b, uses, "CREATE TABLE e (id integer);"]);
  f.writeSchema(
    changed.replace("name text", "mail text"),
    a,
    b,
    uses,
    d,
    "CREATE TABLE e (id integer);",
  );
  f.refuses(/changed table auth\.users/, /--confirm-externals/);
  const confirmed = f.run("rebase", "--onto", "target", "--confirm-externals");
  assert.equal(confirmed.status, 0, confirmed.stderr);
});
