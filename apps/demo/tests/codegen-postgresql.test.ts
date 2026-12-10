import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const example = fileURLToPath(new URL("../examples/codegen-postgresql", import.meta.url));

// ADR 0028 Decision 7. Each dialect's own demo test checks that its outputs are current.
test("the PostgreSQL, MySQL and DuckDB demos type accounts.plan identically", () => {
  const planLines = (file: string) =>
    ["codegen-postgresql", "codegen-mysql", "codegen-duckdb"].map((demo) =>
      readFileSync(new URL(`../examples/${demo}/generated/${file}`, import.meta.url), "utf8")
        .split("\n")
        .filter((line) => /^\s*(\["plan"\]|"plan"):/.test(line))
        .map((line) => line.trim().replace(/,$/, "")),
    );
  const [postgresql, mysql, duckdb] = planLines("database.ts");
  assert.deepEqual(postgresql, ['"plan": Generated<"free" | "pro">;']);
  assert.deepEqual(mysql, postgresql);
  assert.deepEqual(duckdb, postgresql);
  const [model, ...twins] = planLines("models.ts");
  assert.equal(model?.length, 1);
  assert.match(model[0]!, /Schema\.Literal\("free"\), Schema\.Literal\("pro"\)/);
  assert.deepEqual(twins, [model, model]);
});

test("a foreign key to an external table changes no generated PostgreSQL code", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-postgresql-external-demo-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  cpSync(example, cwd, { recursive: true });
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "dir",
  );
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  const generate = (schema: string) => {
    writeFileSync(join(cwd, "schema/profiles.uncut.sql"), schema);
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.resolve("@uncutsql/cli/bin")), "codegen"],
      { cwd, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return ["database.ts", "models.ts"].map((file) =>
      readFileSync(join(cwd, "generated", file), "utf8"),
    );
  };
  // Branding is on: the primary key keeps its own brand and takes none from the external table.
  const without = generate("CREATE TABLE profiles (id uuid PRIMARY KEY, owner uuid);");
  const external = generate(`DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY);
CREATE TABLE profiles (id uuid PRIMARY KEY REFERENCES auth.users, owner uuid REFERENCES auth.users);`);
  assert.match(external[0]!, /ProfilesId/);
  assert.deepEqual(external, without);
});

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
  for (const file of ["database.ts", "models.ts", "schemas.ts"]) {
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
  assert.match(database, /"plan": Generated<"free" \| "pro">/);
  // ADR 0027 Decision 7: omittable because of its default, not because of the trigger.
  assert.match(database, /"updated_at": Generated<Date>/);
  const models = readFileSync(join(cwd, "generated/models.ts"), "utf8");
  assert.match(
    models,
    /\["id"\]: sqlField\(TicketsId, Schema\.optionalKey\(TicketsId\.check\(Schema\.isInt\(\), /,
  );
  assert.match(
    models,
    /\["reference"\]: sqlField\(Schema\.Finite, Schema\.optionalKey\(Schema\.Finite\.check\(Schema\.isInt\(\)\)\)/,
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
      "zod-input.ts",
    ],
    { cwd, encoding: "utf8" },
  );
  assert.equal(compile.status, 0, compile.stdout + compile.stderr);
});

// The examples assert on import, against the checked-in outputs that the test above keeps current.
test("the PostgreSQL insert schemas refuse values the column types cannot hold", async () => {
  await import("../examples/codegen-postgresql/effect-sql.ts");
  await import("../examples/codegen-postgresql/zod-input.ts");
});
