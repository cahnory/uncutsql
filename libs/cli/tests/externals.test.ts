import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
// The CLI does not depend on the dialects, so this one is loaded from its source.
const dialect = new URL("../../postgresql/src/index.ts", import.meta.url).href;
const effect = JSON.stringify(import.meta.resolve("effect"));

const users = "DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY);";
const changedUsers =
  "DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY, email text);";
const session = "DECLARE EXTERNAL FUNCTION auth.session() RETURNS uuid;";
const posts = "CREATE TABLE posts (author uuid REFERENCES auth.users (id));";
const a = "CREATE TABLE a (id integer);";
const b = "CREATE TABLE b (id integer);";

const project = (t: TestContext) => {
  const cwd = mkdtempSync(join(tmpdir(), "uncutsql-externals-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const put = (file: string, content: string) => writeFileSync(join(cwd, file), content);
  const configure = (config: object = {}) =>
    put("uncutsql.config.json", JSON.stringify({ dialect, schema: "schema.sql", ...config }));
  const migrations = join(cwd, "migrations");
  /** Every file of the migration directory with its content. */
  const history = () =>
    existsSync(migrations)
      ? readdirSync(migrations)
          .sort()
          .map((name) => [name, readFileSync(join(migrations, name), "utf8")])
      : [];
  const run = (args: string[], input?: string) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", input });
  const generate = (schema: string, args: string[] = [], input?: string) => {
    put("schema.sql", schema);
    return run(["generate", ...args], input);
  };
  const succeed = (schema: string, args: string[] = [], input?: string) => {
    const result = generate(schema, args, input);
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  /** `generate` fails, lists exactly `listed` and leaves the migration directory as it was. */
  const refuse = (schema: string, listed: string[], args: string[] = [], input?: string) => {
    const before = history();
    const result = generate(schema, args, input);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /need confirmation/);
    assert.match(result.stderr, /--confirm-externals/);
    assert.deepEqual(
      result.stderr.match(/^ {2}(?:new|changed) .+$/gm)?.slice(-listed.length),
      listed.map((item) => `  ${item}`),
    );
    assert.deepEqual(history(), before);
    return result;
  };
  configure();
  return { configure, cwd, generate, history, put, refuse, run, succeed };
};

test("generate writes a new or changed external only with --confirm-externals", (t) => {
  const f = project(t);
  f.refuse(`${users}\n${posts}`, ["new table auth.users"]);
  assert.deepEqual(f.history(), []);
  f.succeed(`${users}\n${posts}`, ["--confirm-externals"]);

  f.refuse(`${changedUsers}\n${posts}\n${a}`, ["changed table auth.users"]);
  // An external that nothing uses is written to the lock too.
  f.refuse(`${users}\n${session}\n${posts}\n${a}`, ["new function auth.session()"]);
  f.refuse(`${changedUsers}\n${session}\n${posts}\n${a}`, [
    "new function auth.session()",
    "changed table auth.users",
  ]);
  f.succeed(`${changedUsers}\n${session}\n${posts}\n${a}`, ["--confirm-externals"]);
});

test("generate asks nothing for unchanged or removed externals and externals-only edits", (t) => {
  const f = project(t);
  f.succeed(`${users}\n${session}\n${posts}`, ["--confirm-externals"]);
  // Unchanged lock externals.
  f.succeed(`${users}\n${session}\n${posts}\n${a}`);
  // A removal.
  f.succeed(`${users}\n${posts}\n${a}\n${b}`);
  // Externals only: no migration.
  const before = f.history();
  const only = f.succeed(`${changedUsers}\n${session}\n${posts}\n${a}\n${b}`);
  assert.equal(only.stdout, "No schema changes.\n");
  assert.deepEqual(f.history(), before);
});

test("generate --interactive asks to confirm externals", (t) => {
  const f = project(t);
  const schema = `${users}\n${posts}`;
  for (const answer of ["n\n", ""]) {
    const declined = f.refuse(schema, ["new table auth.users"], ["--interactive"], answer);
    assert.match(declined.stderr, /Do they match the database\? \[y\/N\]/);
  }
  const confirmed = f.succeed(schema, ["--interactive"], "y\n");
  assert.match(confirmed.stderr, /new table auth\.users/);

  const unasked = f.succeed(`${schema}\n${a}`, ["--interactive"], "");
  assert.doesNotMatch(unasked.stderr, /match the database/);

  // One reader takes the decision answer, then the confirmation (2 discards the data).
  const both = f.succeed(`${changedUsers}\n${posts}`, ["--interactive"], "2\ny\n");
  assert.match(both.stderr, /changed table auth\.users/);
  assert.equal(f.history().filter(([name]) => name!.endsWith(".up.sql")).length, 3);
});

test("decision-file writing modes ask nothing and write no lock", (t) => {
  const f = project(t);
  for (const flag of ["--write-decisions", "--merge-decisions", "--rewrite-decisions"]) {
    const result = f.succeed(`${users}\n${posts}`, [flag]);
    assert.doesNotMatch(result.stderr, /confirm/);
    assert.deepEqual(f.history(), []);
  }
});

test("extract says that externals need confirmation, which the first generate asks", (t) => {
  const f = project(t);
  f.put(
    "driver.mjs",
    `import { readFileSync } from "node:fs";
     import { Effect } from ${effect};
     export const executor = {
       dialect: "postgresql",
       apply: () => Effect.void,
       checkpoint: () => Effect.void,
       extract: () => Effect.sync(() => ({
         omitted: [],
         parts: JSON.parse(readFileSync("parts.json", "utf8")).map((sql, index) => ({
           name: "part" + index,
           sql,
         })),
       })),
     };`,
  );
  f.configure({ driver: "./driver.mjs" });
  const extract = (destination: string, ...parts: string[]) => {
    f.put("parts.json", JSON.stringify(parts));
    const result = f.run(["extract", "target", destination]);
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  const note = /declares externals: the first generate from it needs --confirm-externals/;

  assert.doesNotMatch(extract("plain.sql", a).stdout, note);
  assert.match(extract("schema", users, posts).stdout, note);
  const printed = extract("-", users, posts);
  assert.match(printed.stderr, note);
  assert.doesNotMatch(printed.stdout, note);

  const refused = f.run(["generate", "schema"]);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /new table auth\.users/);
  assert.deepEqual(f.history(), []);
  const confirmed = f.run(["generate", "schema", "--confirm-externals"]);
  assert.equal(confirmed.status, 0, confirmed.stderr);
});
