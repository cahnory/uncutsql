// DuckDB codegen demo (ADR 0015 Decision 10). Offline generation, byte-identical regeneration and
// strict compilation, then a native round trip that decodes client rows with the generated
// select schemas. `UNCUTSQL_DUCKDB=off` skips the native round trip with its reason.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Schema } from "effect";

import { nativeEngine } from "@uncutsql/duckdb/native-testing";

import { Accounts, Orders } from "../examples/codegen-duckdb/generated/models.ts";

const example = fileURLToPath(new URL("../examples/codegen-duckdb", import.meta.url));
const engine = nativeEngine();

test("DuckDB codegen demo generates offline, matches checked-in outputs and compiles", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-duckdb-codegen-demo-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  cpSync(example, cwd, { recursive: true });
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.resolve("@uncutsql/cli/bin")), "codegen", ...args],
      { cwd, encoding: "utf8" },
    );

  const check = run("--check");
  assert.equal(check.status, 0, check.stdout + check.stderr);

  rmSync(join(cwd, "generated"), { force: true, recursive: true });
  const initial = run();
  assert.equal(initial.status, 0, initial.stderr);
  assert.match(initial.stderr, /duckdb\.view\.unsupported.*"order_totals".*omitted/);
  for (const file of ["database.ts", "models.ts"]) {
    assert.equal(
      readFileSync(join(cwd, "generated", file), "utf8"),
      readFileSync(join(example, "generated", file), "utf8"),
      file,
    );
  }
  const database = readFileSync(join(cwd, "generated/database.ts"), "utf8");
  assert.match(database, /"id": AccountsId;/);
  assert.match(database, /"display_name": GeneratedAlways<string \| null>/);
  assert.match(database, /"tags": Generated<readonly \(string \| null\)\[\]>/);
  assert.match(
    database,
    /"quantities": Generated<readonly \{ readonly "key": string; readonly "value": number \| null; \}\[\]>/,
  );
  assert.match(database, /"location": Generated<readonly \(number \| null\)\[\] \| null>/);
  assert.match(database, /"total": number;/);
  assert.match(database, /"plan": Generated<"free" \| "pro">/);
  assert.match(database, /\[\\"column\\",null,null,\\"main\\",\\"accounts\\",\\"id\\"\]/);
  assert.doesNotMatch(database, /order_totals/i);
  assert.equal(run("--check").status, 0);

  const compile = spawnSync(
    process.execPath,
    [
      fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
      "--noEmit",
      "--allowImportingTsExtensions",
      "--strict",
      "--skipLibCheck",
      "--module",
      "NodeNext",
      "--target",
      "ES2023",
      "queries.ts",
      "effect-sql.ts",
    ],
    { cwd, encoding: "utf8" },
  );
  assert.equal(compile.status, 0, compile.stdout + compile.stderr);
});

test(
  "DuckDB client rows decode with the generated select schemas",
  { skip: engine.skip },
  async () => {
    const schema = ["accounts", "orders"]
      .map((name) => readFileSync(join(example, "schema", `${name}.uncut.sql`), "utf8"))
      .join("\n");
    const [account, order] = await engine.withInstance(async (connection) => {
      await connection.run(schema);
      await connection.run(
        `INSERT INTO accounts (id, public_id, email, plan, tags, address, created_at) VALUES
          (1, '0b1f6a54-6f0e-4c39-9a4f-2d6f7f0c1a11', 'Ada@Example.org', 'pro', ['a', NULL],
           {'street': '1 rue de la Paix', 'city': 'Lyon', 'zip': NULL}, TIMESTAMP '2026-01-02 03:04:05')`,
      );
      await connection.run(
        `INSERT INTO orders (id, customer_id, reviewer_id, total, placed_on, quantities, location, note) VALUES
          (10, 1, 1, 12.34, DATE '2026-01-02', MAP {'apples': 3, 'pears': NULL}, [1.5, NULL], 'gift')`,
      );
      const read = async (sql: string) =>
        (await connection.runAndReadAll(sql)).getRowObjectsJS()[0];
      return [await read("SELECT * FROM accounts"), await read("SELECT * FROM orders")];
    });

    const decodedAccount = Schema.decodeUnknownSync(Accounts)(account);
    assert.equal(decodedAccount.id, 1);
    assert.equal(decodedAccount.public_id, "0b1f6a54-6f0e-4c39-9a4f-2d6f7f0c1a11");
    assert.equal(decodedAccount.display_name, "ada@example.org");
    assert.equal(decodedAccount.plan, "pro");
    assert.deepEqual(decodedAccount.tags, ["a", null]);
    assert.deepEqual(decodedAccount.address, {
      city: "Lyon",
      street: "1 rue de la Paix",
      zip: null,
    });
    assert.ok(decodedAccount.created_at instanceof Date);

    const decodedOrder = Schema.decodeUnknownSync(Orders)(order);
    assert.equal(decodedOrder.total, 12.34);
    assert.equal(decodedOrder.reviewer_id, 1);
    assert.ok(decodedOrder.placed_on instanceof Date);
    assert.deepEqual(decodedOrder.quantities, [
      { key: "apples", value: 3 },
      { key: "pears", value: null },
    ]);
    assert.deepEqual(decodedOrder.location, [1.5, null]);
    assert.equal(decodedOrder.note, "gift");
  },
);
