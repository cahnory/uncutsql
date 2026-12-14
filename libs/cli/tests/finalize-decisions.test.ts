import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { hashMigrationPair } from "@uncutsql/core";

import { verifyGenerated } from "../src/apply.ts";
import { parseJsonc } from "../src/json.ts";

// ADR 0045 Decision 5 and ADR 0046 Decisions 4.3–4.5: finalize's decision flow, through the CLI.
const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const dialects = {
  postgresql: new URL("../../postgresql/src/index.ts", import.meta.url).href,
  sqlite: new URL("../../sqlite/src/index.ts", import.meta.url).href,
};

const base = "CREATE TABLE a (id integer NOT NULL PRIMARY KEY, label text);";
const withB = `${base}\nCREATE TABLE b (id integer NOT NULL);`;
const withC = "CREATE TABLE a (id integer NOT NULL PRIMARY KEY, label text, c integer);";
const decisionsPrefix = "-- uncutsql-decisions: ";

// Node 22 has no `using` declarations: temporary projects are removed after the file runs.
const projects: string[] = [];
after(() => {
  for (const cwd of projects) {
    rmSync(cwd, { force: true, recursive: true });
  }
});

const project = (name: keyof typeof dialects, parent = base, dialect: string = dialects[name]) => {
  const cwd = mkdtempSync(join(tmpdir(), `uncutsql-finalize-decisions-${name}-`));
  projects.push(cwd);
  const path = (...file: string[]) => join(cwd, "migrations", ...file);
  const cmd = (input: string | undefined, ...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", input });
  const ok = (...args: string[]) => {
    const result = cmd(undefined, ...args);
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  writeFileSync(
    join(cwd, "uncutsql.config.json"),
    JSON.stringify({ dialect, schema: "schema.sql" }),
  );
  writeFileSync(join(cwd, "schema.sql"), parent);
  ok("generate");
  const insert = (file: string, statements: readonly string[]) => {
    const sql = readFileSync(path(file), "utf8");
    const text = statements.map((statement) => `${statement}\n`).join("");
    const at = sql.lastIndexOf("COMMIT;");
    writeFileSync(path(file), at < 0 ? sql + text : sql.slice(0, at) + text + sql.slice(at));
  };
  /** A fresh draft for `schema`, with authored statements inserted before the final COMMIT. */
  const draft = (schema: string, up: readonly string[], down: readonly string[] = []) => {
    cmd(undefined, "discard");
    writeFileSync(join(cwd, "schema.sql"), schema);
    ok("generate", "--draft");
    insert("draft.up.sql", up);
    insert("draft.down.sql", down);
  };
  const read = (file: string) => readFileSync(path(file), "utf8");
  const entries = (file = "draft.decisions.json") =>
    (Effect.runSync(parseJsonc(read(file))) as { decisions: unknown }).decisions as {
      file: string;
      key: string;
      question: string;
    }[];
  /** Accepts every pending question of the file. */
  const accept = (file = "draft.decisions.json", only?: string) => {
    const text = read(file);
    writeFileSync(
      path(file),
      text
        .split("\n")
        .map((line) =>
          only === undefined || line.includes(only)
            ? line.replace('"resolution":{"action":"pending"}', '"resolution":{"action":"accept"}')
            : line,
        )
        .join("\n"),
    );
  };
  return {
    accept,
    cmd,
    cwd,
    draft,
    entries,
    ok,
    path,
    read,
  };
};

const decisionsOf = (line: string | undefined) => {
  assert.ok(line?.startsWith(decisionsPrefix), line);
  return JSON.parse(line!.slice(decisionsPrefix.length)) as {
    decisions: unknown[];
    statements: { key: string; resolution: unknown }[];
    version: number;
  };
};

for (const name of ["sqlite", "postgresql"] as const) {
  test(`${name}: finalize asks, records the answers before hashing and removes the file`, async () => {
    const p = project(name);
    p.draft(withB, ["DELETE FROM a WHERE id = 1;"], ["DELETE FROM a;"]);

    // A missing answer stops finalize, listing every question.
    let result = p.cmd(undefined, "finalize");
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /pending: statement \d+ of draft\.down\.sql .*deletes rows of `[\w.]*a`/,
    );
    assert.match(result.stderr, /pending: statement \d+ of draft\.up\.sql .*WHERE/);
    assert.match(result.stderr, /finalize --interactive/);
    assert.equal(existsSync(p.path("000002.up.sql")), false);

    // --write-decisions lists the questions and finalizes nothing.
    result = p.ok("finalize", "--write-decisions");
    assert.match(result.stdout, /2 question\(s\), 2 pending/);
    assert.equal(existsSync(p.path("000002.up.sql")), false);
    assert.equal(existsSync(p.path("draft.up.sql")), true);
    const written = p.read("draft.decisions.json");
    const document = JSON.parse(written);
    assert.equal(document.kind, "finalize");
    assert.equal(document.version, 1);
    assert.match(document.$schema, /finalize-decisions\.schema\.json$/);
    assert.deepEqual(
      p.entries().map((item) => item.file),
      ["down", "up"],
    );
    // One entry per line.
    assert.equal(written.split("\n").filter((line) => line.startsWith('    {"file"')).length, 2);
    result = p.cmd(undefined, "finalize", "--write-decisions");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /already exists/);

    // The default file is read; its answers are recorded on the up and down lines.
    p.accept();
    result = p.ok("finalize");
    assert.match(result.stdout, /Finalized .*000002\.up\.sql/);
    const up = p.read("000002.up.sql");
    const down = p.read("000002.down.sql");
    const upLine = decisionsOf(up.split("\n")[1]);
    const downLine = decisionsOf(down.split("\n")[0]);
    for (const line of [upLine, downLine]) {
      assert.equal(line.version, 1);
      assert.deepEqual(line.decisions, []);
      assert.equal(line.statements.length, 1);
      assert.match(line.statements[0]!.key, /^[0-9a-f]{64}\.1$/);
      assert.deepEqual(line.statements[0]!.resolution, { action: "accept" });
    }
    assert.equal(up.split("\n", 1)[0]!.startsWith("-- uncutsql-chain v1 "), true);
    assert.equal(existsSync(p.path("draft.decisions.json")), false);
    assert.equal(existsSync(p.path("draft.up.sql")), false);
    // The lock hash covers the recorded answers.
    const lock = JSON.parse(p.read("uncutsql.lock.json"));
    assert.equal(lock.lastMigrationSha256, hashMigrationPair(up, down));
    const { dialect } = (await import(dialects[name])) as {
      dialect: Parameters<typeof verifyGenerated>[1];
    };
    const verified = await Effect.runPromise(
      verifyGenerated(p.path(), dialect) as Effect.Effect<{ count: number }>,
    );
    assert.equal(verified.count, 2);
  });

  test(`${name}: whitespace, comments and moving a statement keep an answer; an edit asks again`, () => {
    const p = project(name);
    const statements = ["DELETE FROM a WHERE id = 1;", "DELETE FROM a WHERE id = 2;"];
    p.draft(withB, statements);
    p.ok("finalize", "--write-decisions=migrations/answers.json");
    p.accept("answers.json");

    // Reformatting, a comment and a move leave the keys alone.
    const text = p.read("draft.up.sql");
    writeFileSync(
      p.path("draft.up.sql"),
      text
        .replace(statements[1]!, "-- remove the second\n  DELETE   FROM a\n  WHERE id = 2 ;")
        .replace(statements[0]!, "")
        .replace(/COMMIT;|$/, `${statements[0]}\n$&`),
    );
    const moved = p.cmd(undefined, "finalize", "--decisions", "migrations/answers.json");
    assert.equal(moved.status, 0, moved.stderr);

    // An edit changes the key: the old answer is unknown and the new statement is asked.
    p.draft(`${withB}\nCREATE TABLE e (id integer NOT NULL);`, statements);
    p.accept("answers.json");
    writeFileSync(
      p.path("draft.up.sql"),
      p.read("draft.up.sql").replace("WHERE id = 2", "WHERE id = 3"),
    );
    const edited = p.cmd(undefined, "finalize", "--decisions", "migrations/answers.json");
    assert.equal(edited.status, 1);
    assert.match(
      edited.stderr,
      /unknown or duplicate decision up|pending: statement \d+ of draft\.up\.sql/,
    );
    // A note on the kept answer stays with it.
    writeFileSync(
      p.path("answers.json"),
      p.read("answers.json").replace(/^.*"action":"accept".*$/m, "    // reviewed with ops\n$&"),
    );
    p.ok("finalize", "--merge-decisions=migrations/answers.json");
    assert.match(p.read("answers.json"), /\/\/ reviewed with ops\n.*"action":"accept"/);
    const merged = p.entries("answers.json");
    assert.equal(merged.length, 2);
    assert.equal(p.read("answers.json").split('"action":"accept"').length - 1, 1);
    assert.equal(p.read("answers.json").split('"action":"pending"').length - 1, 1);
    // --rewrite-decisions resets every answer.
    p.ok("finalize", "--rewrite-decisions=migrations/answers.json");
    assert.equal(p.read("answers.json").includes('"action":"accept"'), false);
  });

  test(`${name}: identical statements get distinct keys`, () => {
    const p = project(name);
    p.draft(withB, ["DELETE FROM a WHERE id = 1;", "DELETE FROM a WHERE id = 1;"]);
    p.ok("finalize", "--write-decisions");
    const keys = p.entries().map((item) => item.key);
    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
    assert.equal(keys[0]!.split(".")[0], keys[1]!.split(".")[0]);
    assert.deepEqual(
      keys.map((key) => key.split(".")[1]),
      ["1", "2"],
    );
  });

  test(`${name}: a first write to a created column is free, a second asks`, () => {
    const p = project(name);
    p.draft(withC, ["UPDATE a SET c = 1;"]);
    let result = p.ok("finalize", "--write-decisions");
    assert.match(result.stdout, /0 question\(s\)/);
    p.draft(withC, ["UPDATE a SET c = 1;", "UPDATE a SET c = 2;"]);
    result = p.ok("finalize", "--write-decisions");
    assert.match(result.stdout, /1 question\(s\)/);
    const [question] = p.entries();
    // The statement's number counts the generated statements before it, not only the authored ones.
    const lines = p.read("draft.up.sql").split("\n");
    const at = lines.indexOf("UPDATE a SET c = 2;");
    assert.notEqual(at, -1);
    const number = lines.slice(0, at).filter((line) => line.endsWith(";")).length + 1;
    assert.notEqual(number, 2);
    assert.match(
      question!.question,
      new RegExp(`statement ${number} of draft\\.up\\.sql .*overwrites \`[\\w.]*a\\.c\``),
    );
  });

  // ADR 0048 Decision 7: an IS NULL or default fill of a created column asks nothing.
  test(`${name}: an IS NULL fill of a created column asks nothing after an earlier fill`, () => {
    const p = project(name, "CREATE TABLE a (id integer NOT NULL PRIMARY KEY);");
    p.draft("CREATE TABLE a (id integer NOT NULL PRIMARY KEY, label text);", [
      "UPDATE a SET label = 'first' WHERE id = 1;",
      "UPDATE a SET label = 'other' WHERE label IS NULL;",
    ]);
    const result = p.ok("finalize", "--write-decisions");
    assert.match(result.stdout, /0 question\(s\)/);
  });

  // ADR 0048 Decision 7: an IS NULL or default update of a kept column still asks the correspondence risk.
  const keptFill = [
    ["IS NULL", "label text", "label IS NULL"],
    ["the constant default", "label text DEFAULT 'none'", "label = 'none'"],
  ] as const;
  for (const [guard, column, condition] of keptFill) {
    test(`${name}: an update guarded by ${guard} of a kept column asks only the correspondence risk`, () => {
      const parent = `CREATE TABLE a (id integer NOT NULL PRIMARY KEY, ${column});`;
      const p = project(name, parent);
      p.draft(`${parent}\nCREATE TABLE b (id integer NOT NULL);`, [
        `UPDATE a SET label = 'x' WHERE ${condition};`,
      ]);
      p.ok("finalize", "--write-decisions");
      const questions = p.entries().map((item) => item.question);
      assert.equal(questions.length, 1);
      assert.match(questions[0]!, /which the schema change keeps as/);
      assert.doesNotMatch(questions[0]!, /overwrites/);
    });
  }

  test(`${name}: UPDATE FROM asks about multiplicity unless keyed on the source`, () => {
    const source =
      "CREATE TABLE s (id integer NOT NULL PRIMARY KEY, a_id integer NOT NULL, label integer);";
    const p = project(name, `${base}\n${source}`);
    // The filled column is new, so no overwrite question hides the multiplicity one.
    const fill = (key: string) =>
      p.draft(`${withC}\n${source}`, [
        `UPDATE a SET c = CAST(s.label AS integer) FROM s WHERE s.${key} = a.id;`,
      ]);
    fill("a_id");
    assert.match(p.ok("finalize", "--write-decisions").stdout, /1 question\(s\)/);
    assert.match(
      p.entries()[0]!.question,
      /may update a row of `[\w.]*a` from more than one row of `[\w.]*s`, keeping an arbitrary one/,
    );
    fill("id");
    assert.match(p.ok("finalize", "--write-decisions").stdout, /0 question\(s\)/);
  });

  test(`${name}: each decision file refuses the other kind`, () => {
    const p = project(name);
    p.draft(withB, ["DELETE FROM a WHERE id = 1;"]);
    p.ok("finalize", "--write-decisions=migrations/finalize.json");
    writeFileSync(join(p.cwd, "schema.sql"), `${withB}\nCREATE TABLE d (id integer NOT NULL);`);
    p.ok("generate", "--write-decisions=generate.json");
    const generateFile = JSON.parse(readFileSync(join(p.cwd, "generate.json"), "utf8"));
    assert.equal(generateFile.kind, "generate");

    const finalizeWith = p.cmd(undefined, "finalize", "--decisions", "generate.json");
    assert.equal(finalizeWith.status, 1);
    assert.match(
      finalizeWith.stderr,
      /generate\.json: not a finalize decision file.*found "kind": "generate"/,
    );
    const generateWith = p.cmd(undefined, "generate", "--decisions", "migrations/finalize.json");
    assert.equal(generateWith.status, 1);
    assert.match(
      generateWith.stderr,
      /finalize\.json: not a generate decision file.*found "kind": "finalize"/,
    );

    // Merging into a file of the other kind is refused too, and so is a file without a kind.
    const mergeInto = p.cmd(undefined, "finalize", "--merge-decisions=generate.json");
    assert.equal(mergeInto.status, 1);
    assert.match(mergeInto.stderr, /not a finalize decision file/);
    const { kind: _kind, ...unkinded } = generateFile;
    writeFileSync(join(p.cwd, "unkinded.json"), JSON.stringify(unkinded));
    const none = p.cmd(undefined, "generate", "--decisions", "unkinded.json");
    assert.equal(none.status, 1);
    assert.match(none.stderr, /unkinded\.json: not a generate decision file.*found no kind/);
  });

  test(`${name}: two branches answering different statements merge without conflict`, () => {
    const p = project(name);
    p.draft(withB, [
      "DELETE FROM a WHERE id = 1;",
      "DELETE FROM a WHERE id = 2;",
      "DELETE FROM a WHERE id = 3;",
    ]);
    p.ok("finalize", "--write-decisions=migrations/base.json");
    const [first, , last] = p.entries("base.json");
    const answer = (copy: string, key: string) => {
      copyFileSync(p.path("base.json"), p.path(copy));
      p.accept(copy, key);
    };
    answer("ours.json", first!.key);
    answer("theirs.json", last!.key);
    const merge = spawnSync(
      "git",
      ["merge-file", "-p", p.path("ours.json"), p.path("base.json"), p.path("theirs.json")],
      { encoding: "utf8" },
    );
    assert.equal(merge.status, 0, merge.stdout);
    writeFileSync(p.path("draft.decisions.json"), merge.stdout);
    const answered = p
      .entries()
      .map((item) => [item.key, merge.stdout.includes(`"key":"${item.key}"`)]);
    assert.equal(answered.length, 3);
    assert.equal(merge.stdout.split('"action":"accept"').length - 1, 2);
    // The middle question is still open; answering it finalizes.
    assert.equal(p.cmd(undefined, "finalize").status, 1);
    p.accept();
    p.ok("finalize");
    assert.equal(decisionsOf(p.read("000002.up.sql").split("\n")[1]).statements.length, 3);
  });

  test(`${name}: two branches answering adjacent statements merge without conflict`, () => {
    const p = project(name);
    p.draft(withB, ["DELETE FROM a WHERE id = 1;", "DELETE FROM a WHERE id = 2;"]);
    p.ok("finalize", "--write-decisions=migrations/base.json");
    const [first, second] = p.entries("base.json");
    const answer = (copy: string, key: string) => {
      copyFileSync(p.path("base.json"), p.path(copy));
      p.accept(copy, key);
    };
    answer("ours.json", first!.key);
    answer("theirs.json", second!.key);
    const merge = spawnSync(
      "git",
      ["merge-file", "-p", p.path("ours.json"), p.path("base.json"), p.path("theirs.json")],
      { encoding: "utf8" },
    );
    assert.equal(merge.status, 0, merge.stdout);
    assert.equal(merge.stdout.split('"action":"accept"').length - 1, 2);
    writeFileSync(p.path("draft.decisions.json"), merge.stdout);
    p.ok("finalize");
    assert.equal(decisionsOf(p.read("000002.up.sql").split("\n")[1]).statements.length, 2);
  });

  test(`${name}: --interactive asks each question; cancel leaves the draft`, () => {
    const p = project(name);
    p.draft(withB, ["DELETE FROM a WHERE id = 1;"]);
    const cancelled = p.cmd("q\n", "finalize", "--interactive");
    assert.equal(cancelled.status, 1);
    assert.match(cancelled.stderr, /Finalize cancelled/);
    assert.equal(existsSync(p.path("000002.up.sql")), false);
    assert.equal(existsSync(p.path("draft.up.sql")), true);
    const accepted = p.cmd("1\n", "finalize", "--interactive");
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stderr, /deletes rows of `[\w.]*a`/);
    assert.equal(decisionsOf(p.read("000002.up.sql").split("\n")[1]).statements.length, 1);
    // The options exclude each other.
    const mixed = p.cmd(undefined, "finalize", "--interactive", "--write-decisions");
    assert.equal(mixed.status, 2);
  });

  test(`${name}: a draft whose decisions line holds statements is refused`, () => {
    const p = project(name);
    p.draft(withB, []);
    const up = p.read("draft.up.sql").split("\n");
    up.splice(1, 0, `${decisionsPrefix}{"decisions":[],"statements":[],"version":1}`);
    writeFileSync(p.path("draft.up.sql"), up.join("\n"));
    const result = p.cmd(undefined, "finalize");
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /draft\.up\.sql: line 2: a draft's decisions line holds no `statements`/,
    );
  });
}

// ADR 0048 Decision 7 and ADR 0049 Decisions 2 and 7: the fit checks that need no fit guard.
const fitSchema = `CREATE TABLE a (id integer NOT NULL PRIMARY KEY, label text, c integer NOT NULL DEFAULT 0);
CREATE TABLE b (id integer NOT NULL);`;

for (const name of ["sqlite", "postgresql"] as const) {
  const table = (t: string) => `${name === "sqlite" ? "main" : "public"}.${t}`;

  test(`${name}: finalize refuses a value that never fits, naming the column`, () => {
    const p = project(name, fitSchema);
    p.draft(fitSchema, ["INSERT INTO b (id) VALUES (NULL);"]);
    const result = p.cmd(undefined, "finalize");
    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes(
        `draft.up.sql: statement 2 writes a value that never fits ${table("b.id")}: it is always NULL`,
      ),
      result.stderr,
    );
    assert.equal(existsSync(p.path("000002.up.sql")), false);
  });

  test(`${name}: NULL from a select or update into NOT NULL is previewed, not refused`, () => {
    const p = project(name, fitSchema);
    p.draft(fitSchema, ["INSERT INTO b (id) SELECT NULL FROM a;", "UPDATE a SET c = NULL;"]);
    p.ok("finalize", "--write-decisions");
    p.accept();
    const { stdout } = p.ok("finalize");
    for (const statement of [2, 3]) {
      assert.ok(
        stdout.includes(`statement ${statement}: succeeds only if ${table("a")} is empty`),
        stdout,
      );
    }
  });

  test(`${name}: integer fills of a new column ask nothing and add no guard`, () => {
    const p = project(name, fitSchema);
    p.draft(fitSchema.replace("DEFAULT 0", "DEFAULT 0, d integer DEFAULT 0"), [
      "UPDATE a SET d = id WHERE d IS NULL OR d = 0;",
      // A second write of `d` is harmless only through the implication.
      "UPDATE a SET d = 1 WHERE NOT (d IS NOT NULL);",
    ]);
    const draft = p.read("draft.up.sql").split("\n").slice(1);
    p.ok("finalize");
    assert.deepEqual(p.read("000002.up.sql").split("\n").slice(1), draft);
  });

  test(`${name}: implied writes of a kept column are not asked as overwrites`, () => {
    const p = project(name, fitSchema);
    p.draft(fitSchema, [
      "UPDATE a SET c = 2 WHERE c IS NULL OR c = 0;",
      "UPDATE a SET label = 'x' WHERE NOT (label IS NOT NULL);",
      "UPDATE a SET c = 3 WHERE c = 1;",
    ]);
    // ADR 0048, "Same-row fills" item 7: the correspondence question stays.
    const { stderr } = p.cmd(undefined, "finalize");
    const question = (statement: number) =>
      stderr.split("pending: ").find((text) => text.startsWith(`statement ${statement} `))!;
    for (const statement of [2, 3]) {
      assert.match(question(statement), /which the schema change keeps/);
      assert.doesNotMatch(question(statement), /overwrites/);
    }
    assert.match(question(4), /overwrites/);
  });

  test(`${name}: finalizing a generated type change adds no statement or guard`, () => {
    finalizeGeneratedTypeChange(name);
  });
}

/** ADR 0042's guarded type change: finalize publishes the generated SQL as it is. */
function finalizeGeneratedTypeChange(name: keyof typeof dialects, dialect?: string) {
  const type = name === "sqlite" ? "TEXT" : "numeric";
  const p = project(name, `CREATE TABLE t (v ${type});`, dialect);
  writeFileSync(join(p.cwd, "schema.sql"), "CREATE TABLE t (v integer);");
  p.ok("generate", "--write-decisions=choices.json");
  const choices = JSON.parse(readFileSync(join(p.cwd, "choices.json"), "utf8"));
  for (const item of choices.decisions) {
    item.resolution = {
      action: item.kind === "type_change_loss" ? "guard" : "accept_failure",
    };
  }
  writeFileSync(join(p.cwd, "choices.json"), JSON.stringify(choices));
  p.ok("generate", "--draft", "--decisions", "choices.json");
  const sql = (file: string) =>
    p
      .read(file)
      .split("\n")
      .filter((line) => !line.startsWith("-- uncutsql-"));
  const draft = sql("draft.up.sql");
  assert.ok(draft.some((line) => line.includes("type_change_loss")));
  // SQLite changes a type by copying the rows into a new table.
  if (name === "sqlite") {
    assert.ok(draft.some((line) => /^INSERT\b.*\bSELECT\b/.test(line)));
  }
  p.ok("finalize");
  assert.deepEqual(sql("000002.up.sql"), draft);
}

// Non-STRICT SQLite keeps '12abc' as text: nothing is coerced, so nothing is checked or asked.
test("sqlite: non-numeric text into a non-STRICT INTEGER column asks nothing and adds no guard", () => {
  const p = project("sqlite", fitSchema);
  p.draft(fitSchema.replace("DEFAULT 0", "DEFAULT 0, d integer"), ["UPDATE a SET d = '12abc';"]);
  const draft = p.read("draft.up.sql").split("\n").slice(1);
  p.ok("finalize");
  assert.deepEqual(p.read("000002.up.sql").split("\n").slice(1), draft);
});

// ADR 0049 Decision 2: a write the engine may alter without a trace is refused until it is explicit.
const key = "id integer NOT NULL PRIMARY KEY";
const refusedFills = (["sqlite", "postgresql"] as const).flatMap((name) => {
  const copy =
    name === "sqlite"
      ? { from: "text", title: "a TEXT to NUMERIC copy", to: "numeric" }
      : { from: "varchar(255)", title: "a varchar(50) fill from varchar(255)", to: "varchar(50)" };
  // PostgreSQL has no assignment cast from text to integer; numeric rounds.
  const v = name === "sqlite" ? "text" : "numeric";
  const source = `CREATE TABLE s (${key}, v ${v});`;
  const joined = `CREATE TABLE a (${key});\n${source}`;
  return [
    {
      after: `CREATE TABLE a (${key}, v ${copy.from}, n ${copy.to});`,
      column: "a.n",
      explicit: `UPDATE a SET n = CAST(v AS ${copy.to});`,
      name,
      parent: `CREATE TABLE a (${key}, v ${copy.from});`,
      refused: "UPDATE a SET n = v;",
      title: copy.title,
    },
    {
      after: `CREATE TABLE a (${key}, c integer);\n${source}`,
      column: "a.c",
      explicit: "UPDATE a SET c = CAST(s.v AS integer) FROM s WHERE s.id = a.id;",
      name,
      parent: joined,
      refused: "UPDATE a SET c = s.v FROM s WHERE s.id = a.id;",
      title: "an UPDATE FROM fill",
    },
    {
      after: `${joined}\nCREATE TABLE b (id integer, c integer);`,
      column: "b.id",
      explicit:
        "INSERT INTO b (id, c) SELECT CAST(s.id AS integer), CAST(s.v AS integer) FROM s JOIN a ON a.id = s.id;",
      name,
      parent: joined,
      refused: "INSERT INTO b (id, c) SELECT s.id, s.v FROM s JOIN a ON a.id = s.id;",
      title: "an INSERT SELECT from a join",
    },
  ];
});

for (const { after, column, explicit, name, parent, refused, title } of refusedFills) {
  test(`${name}: finalize refuses ${title} until it is explicit`, () => {
    const p = project(name, parent);
    p.draft(after, [refused]);
    const result = p.cmd(undefined, "finalize");
    assert.equal(result.status, 1);
    const lines = p.read("draft.up.sql").split("\n");
    const before = lines.slice(0, lines.indexOf(refused)).filter((line) => line.endsWith(";"));
    const schema = name === "sqlite" ? "main" : "public";
    assert.match(
      result.stderr,
      new RegExp(
        `draft\\.up\\.sql: statement ${before.length + 1} writes a value into ${schema}\\.${column.replace(".", "\\.")} that the engine may alter without a trace: [^;]+; .+\\. Write the conversion explicitly`,
      ),
    );
    assert.equal(existsSync(p.path("000002.up.sql")), false);

    p.draft(after, [explicit]);
    p.ok("finalize", "--write-decisions");
    p.accept();
    p.ok("finalize");
    assert.ok(p.read("000002.up.sql").includes(explicit));
  });
}

// The hook answers NoGuardNeeded: the engine fails loudly on a value that does not fit.
for (const [name, type, options] of [
  ["sqlite", "blob", " STRICT"],
  ["postgresql", "uuid", ""],
] as const) {
  test(`${name}: a text fill of a ${type} column passes without a guard`, () => {
    const table = (columns: string) => `CREATE TABLE a (${key}, v text${columns})${options};`;
    const p = project(name, table(""));
    p.draft(table(`, w ${type}`), ["UPDATE a SET w = v;"]);
    const draft = p.read("draft.up.sql").split("\n").slice(1);
    p.ok("finalize");
    assert.deepEqual(p.read("000002.up.sql").split("\n").slice(1), draft);
  });
}

test("sqlite: finalize refuses a literal the column would store altered", () => {
  const p = project("sqlite", fitSchema);
  p.draft(fitSchema, ["UPDATE a SET c = '0012';"]);
  const result = p.cmd(undefined, "finalize");
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /draft\.up\.sql: statement 2 writes '0012' into main\.a\.c, which would store 12, not '0012'/,
  );
  assert.equal(existsSync(p.path("000002.up.sql")), false);
});

// ADR 0049 Decision 4: a `Guard` answer is refused until fit guards are written.
const guardDialect = new URL("./fixtures/unwritten-guard-dialect.ts", import.meta.url).href;
const guardParent = "CREATE TABLE a (id integer NOT NULL PRIMARY KEY, v text);";
const guardAfter = "CREATE TABLE a (id integer NOT NULL PRIMARY KEY, v text, n numeric);";

test("sqlite: finalize refuses a Guard answer, naming the dialect, and leaves the draft unchanged", () => {
  const p = project("sqlite", guardParent, guardDialect);
  p.draft(guardAfter, ["UPDATE a SET n = v;"]);
  const draft = p.read("draft.up.sql");
  const result = p.cmd(undefined, "finalize");
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /draft\.up\.sql: statement 3 sqlite answers a fit guard for this write, but fit guards are not written yet \(ADR 0049 Decision 4\)\. Write the conversion explicitly, for example with CAST\./,
  );
  assert.equal(p.read("draft.up.sql"), draft);
  assert.equal(existsSync(p.path("000002.up.sql")), false);
});

// ADR 0049 Decision 5: the hook is not asked about a generated copy.
test("sqlite: a generated copy gets no fit guard from a dialect that answers Guard", () => {
  finalizeGeneratedTypeChange("sqlite", guardDialect);
});

test("sqlite: an explicit CAST is accepted where a Guard answer would be refused", () => {
  const p = project("sqlite", guardParent, guardDialect);
  const explicit = "UPDATE a SET n = CAST(v AS numeric);";
  p.draft(guardAfter, [explicit]);
  p.ok("finalize", "--write-decisions");
  p.accept();
  p.ok("finalize");
  assert.ok(p.read("000002.up.sql").includes(explicit));
});
