// Server-independent parts of native mode: role and extension scanning, status mapping, and the
// manifest writer.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Effect } from "effect";

import { loadCorpus, writeNativeResults } from "../src/manifest.ts";
import {
  collectExtensions,
  collectRoles,
  entryStatements,
  nativeResult,
  statementExtension,
  statementRoles,
} from "../src/native.ts";
import { nativeCell } from "../src/render.ts";
import { splitStatements } from "../src/split.ts";

const fixtures = join(import.meta.dirname, "fixtures");

test("collects the roles named by OWNER TO, GRANT and REVOKE", () => {
  const cases: [string, string[]][] = [
    ["ALTER TABLE public.t OWNER TO app_owner;", ["app_owner"]],
    ['ALTER SCHEMA s OWNER TO "Mixed Case";', ["Mixed Case"]],
    ["ALTER FUNCTION f() OWNER TO CURRENT_USER;", []],
    [
      "GRANT SELECT, INSERT ON TABLE t TO reader, GROUP writers WITH GRANT OPTION;",
      ["reader", "writers"],
    ],
    ["GRANT ALL ON SCHEMA public TO PUBLIC;", []],
    ["REVOKE ALL ON TABLE t FROM PUBLIC, auditor CASCADE;", ["auditor"]],
    [
      "GRANT admin_role, ops TO alice WITH ADMIN OPTION GRANTED BY root;",
      ["admin_role", "ops", "alice", "root"],
    ],
    ["REVOKE ADMIN OPTION FOR admin_role FROM bob;", ["admin_role", "bob"]],
    [
      "ALTER DEFAULT PRIVILEGES FOR ROLE creator IN SCHEMA s GRANT SELECT ON TABLES TO reader;",
      ["creator", "reader"],
    ],
    ["CREATE TABLE owner_to (id int); -- OWNER TO nobody", []],
    ["COMMENT ON TABLE t IS 'GRANT x TO y';", []],
  ];
  for (const [statement, roles] of cases) {
    assert.deepEqual(statementRoles(statement), roles, statement);
  }
  const statements = splitStatements(
    "fixture.sql",
    "ALTER TABLE a OWNER TO b;\nGRANT SELECT ON a TO c, b;\n\\connect x\nREVOKE ALL ON a FROM a_user;",
  );
  assert.deepEqual(collectRoles(statements), ["a_user", "b", "c"]);
});

test("collects the extensions of CREATE EXTENSION", () => {
  assert.equal(
    statementExtension("CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;"),
    "postgis",
  );
  assert.equal(statementExtension('CREATE EXTENSION "uuid-ossp";'), "uuid-ossp");
  assert.equal(statementExtension("CREATE TABLE extension (id int);"), undefined);
  assert.deepEqual(
    collectExtensions(
      splitStatements("f.sql", "CREATE EXTENSION b; CREATE EXTENSION a; CREATE EXTENSION b;"),
    ),
    ["a", "b"],
  );
});

test("counts meta-commands apart from the SQL statements", () => {
  const { metaCommands, statements } = entryStatements({
    entry: Effect.runSync(loadCorpus(join(fixtures, "corpus")))[0]!.entry,
    files: [{ path: "valid.sql", text: readFileSync(join(fixtures, "native/valid.sql"), "utf8") }],
  });
  assert.equal(metaCommands, 2);
  assert.equal(statements.length, 4);
  assert.equal(statements[0]!.file, "dump/valid.sql");
});

test("maps load outcomes to manifest statuses", () => {
  assert.deepEqual(nativeResult({ kind: "loaded", metaCommands: 2, statements: 1 }, "18.7"), {
    detail: "1 statement executed, 2 psql meta-commands skipped",
    server: "18.7",
    status: "valid",
  });
  assert.deepEqual(nativeResult({ kind: "loaded", metaCommands: 0, statements: 3 }, "18.7"), {
    detail: "3 statements executed",
    server: "18.7",
    status: "valid",
  });
  assert.deepEqual(nativeResult({ extensions: ["postgis"], kind: "missing-extensions" }, "17.2"), {
    detail: 'extension "postgis" not available on the server',
    server: "17.2",
    status: "unverified",
  });
  assert.deepEqual(
    nativeResult({ extensions: ["a", "b"], kind: "missing-extensions" }, "18.7").detail,
    'extensions "a", "b" not available on the server',
  );
  const invalid = nativeResult(
    { kind: "failed", location: "x/schema.sql:4:1", message: 'relation "p" does not exist' },
    "18.7",
  );
  assert.deepEqual(invalid, {
    detail: 'x/schema.sql:4:1: relation "p" does not exist',
    server: "18.7",
    status: "invalid",
  });
  assert.equal(
    nativeCell(invalid),
    'invalid on 18.7: x/schema.sql:4:1: relation "p" does not exist',
  );
  assert.equal(
    nativeCell({ detail: "3 statements executed", server: "18.7", status: "valid" }),
    "valid on 18.7",
  );
  assert.equal(nativeCell(undefined), "not checked");
});

test("writes native results into the manifest, keeping its other fields and order", () => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-corpus-"));
  try {
    cpSync(join(fixtures, "corpus"), directory, { recursive: true });
    const before = readFileSync(join(directory, "manifest.json"), "utf8");
    Effect.runSync(
      writeNativeResults(
        directory,
        new Map([
          [
            "accepted",
            {
              native: { detail: "2 statements executed", server: "18.7", status: "valid" as const },
            },
          ],
        ]),
      ),
    );
    assert.equal(readFileSync(join(directory, "manifest.json"), "utf8"), before);
    Effect.runSync(
      writeNativeResults(
        directory,
        new Map([["dump", { native: { server: "18.7", status: "unverified" as const } }]]),
      ),
    );
    const entries = Effect.runSync(loadCorpus(directory));
    assert.deepEqual(entries[0]!.entry.native, { server: "18.7", status: "unverified" });
    const after = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
    assert.deepEqual(Object.keys(after.entries[0]).at(-1), "native");
    assert.deepEqual(Object.keys(after.entries[0].native), ["server", "status"]);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
