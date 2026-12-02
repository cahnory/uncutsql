import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const example = fileURLToPath(new URL("../examples/codegen-postgresql", import.meta.url));

test("PostgreSQL codegen demo generates offline, matches checked-in outputs and compiles", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-postgresql-codegen-demo-"));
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
  assert.match(initial.stderr, /postgresql\.view\.unsupported.*"public"\."order_totals".*omitted/);
  for (const file of ["database.ts", "models.ts"]) {
    assert.equal(
      readFileSync(join(cwd, "generated", file), "utf8"),
      readFileSync(join(example, "generated", file), "utf8"),
      file,
    );
  }
  const database = readFileSync(join(cwd, "generated/database.ts"), "utf8");
  assert.match(database, /"id": GeneratedAlways<AccountsId>/);
  assert.match(database, /"id": Generated<OrdersId>/);
  assert.match(database, /"display_name": GeneratedAlways<string \| null>/);
  assert.match(database, /"customer_id": AccountsId;/);
  assert.match(database, /"reviewer_id": Generated<AccountsId \| null>/);
  assert.match(database, /\\"public\\",\\"accounts\\",\\"id\\"/);
  // ADR 0022 Decision 7: serial and nextval columns are omittable and writable on insert.
  assert.match(database, /"id": Generated<TicketsId>/);
  assert.match(database, /"reference": Generated<number>/);
  const models = readFileSync(join(cwd, "generated/models.ts"), "utf8");
  assert.match(models, /\["id"\]: sqlField\(TicketsId, Schema\.optionalKey\(TicketsId\)/);
  assert.match(
    models,
    /\["reference"\]: sqlField\(Schema\.Number, Schema\.optionalKey\(Schema\.Number\)/,
  );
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
