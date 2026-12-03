import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const example = fileURLToPath(new URL("../examples/codegen-mysql", import.meta.url));

test("MySQL codegen demo generates offline, matches checked-in outputs and compiles", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-mysql-codegen-demo-"));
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
  assert.match(initial.stderr, /mysql\.view\.unsupported.*`order_totals`.*omitted/);
  for (const file of ["database.ts", "models.ts"]) {
    assert.equal(
      readFileSync(join(cwd, "generated", file), "utf8"),
      readFileSync(join(example, "generated", file), "utf8"),
      file,
    );
  }
  const database = readFileSync(join(cwd, "generated/database.ts"), "utf8");
  assert.match(database, /"id": Generated<AccountsId>/);
  assert.match(database, /"id": Generated<OrdersId>/);
  assert.match(database, /"active": Generated<number>/);
  assert.match(database, /"display_name": GeneratedAlways<string \| null>/);
  assert.match(database, /"customer_id": AccountsId;/);
  assert.match(database, /"reviewer_id": Generated<AccountsId \| null>/);
  assert.match(database, /"total": string;/);
  assert.match(database, /"plan": Generated<"free" \| "pro">/);
  assert.match(database, /\[\\"column\\",null,null,null,\\"accounts\\",\\"id\\"\]/);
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
