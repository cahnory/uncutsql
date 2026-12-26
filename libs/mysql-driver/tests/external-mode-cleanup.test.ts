// Pure fake-client tests of the external-URL mode cleanup state machine
// (external-mode-cleanup.ts) that externals-identity.native.test.ts uses against a shared
// external server, plus the resolveServerConfig configuration tests for the exact documented
// URL. No server runs here: every client is a statement-recording fake.
import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveServerConfig } from "@uncutsql/mysql/native-testing";

import {
  attachErrorSnapshot,
  DEDICATED_EXTERNAL_ENV,
  emitCleanupFailure,
  ER_FK_CANNOT_OPEN_PARENT,
  errorSnapshot,
  externalModeCleanup,
  finishExternalRun,
  isServerRefusal,
  PROBE_EXPECTATIONS,
  probeRefusal,
  requireDedicatedExternalServer,
  SCHEMATA_READ,
  unicodeVariantProbeExpectation,
  unknownDatabaseRefusal,
  verifyCleanupComplete,
} from "./external-mode-cleanup.ts";
import type { ProbeExpectation, SqlClient } from "./external-mode-cleanup.ts";

/** A statement-recording fake client; `failOn` statements throw a strict server-packet refusal. */
const fakeClient = (options: { existing?: readonly string[]; failOn?: readonly string[] } = {}) => {
  const statements: string[] = [];
  const client: SqlClient = {
    query: async (sql: string) => {
      statements.push(sql);
      if (options.failOn?.some((fragment) => sql.includes(fragment))) {
        // A demonstrated server-side refusal: a strict packet — positive errno, valid
        // five-character SQLSTATE, nonempty sqlMessage, as mysql2 copies from the packet.
        throw serverRefusal(`server refused: ${sql}`);
      }
      if (sql === SCHEMATA_READ) {
        return [(options.existing ?? []).map((name) => ({ name })), []];
      }
      return [[], []];
    },
  };
  return { client, statements };
};

/** A strict MySQL server-error packet, as mysql2 builds it from a server error. */
const serverRefusal = (message: string, errno = 1007, sqlState = "HY000") =>
  Object.assign(new Error(message), { errno, sqlMessage: message, sqlState });

/**
 * A fake server with a mutable schema set shared by every client built on it, emulating the
 * server's create semantics: a plain create errors when the schema exists, IF NOT EXISTS no-ops
 * against it. `client` plays our session; tests use it raw for the OTHER session's statements.
 */
const schemaServer = (initial: readonly string[] = []) => {
  const schemas = new Set(initial);
  const statements: string[] = [];
  const client: SqlClient = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql === SCHEMATA_READ) {
        return [[...schemas].map((name) => ({ name })), []];
      }
      const drop = /^DROP DATABASE IF EXISTS `([^`]+)`$/.exec(sql);
      if (drop !== null) {
        schemas.delete(drop[1]!);
        return [[], []];
      }
      const create = /^CREATE DATABASE (IF NOT EXISTS )?`?([^` ]+)`?$/i.exec(sql);
      if (create !== null) {
        const name = create[2]!;
        if (schemas.has(name)) {
          if (create[1] === undefined) {
            throw serverRefusal(`server refused: ${sql}`);
          }
          return [[], []]; // A no-op against the preexisting schema.
        }
        schemas.add(name);
        return [[], []];
      }
      return [[], []];
    },
  };
  return { client, schemas, statements };
};

test("nonmatching skips and identity-read failures issue zero DROPs", async () => {
  // A tracker that was never armed (the setting did not match, or reading @@GLOBAL failed
  // before arming) cleans up nothing and issues no statements at all.
  const tracker = externalModeCleanup();
  const { client, statements } = fakeClient();
  assert.equal(tracker.armed, false);
  assert.deepEqual(await tracker.cleanup(client), []);
  assert.deepEqual(statements, [], "an unarmed cleanup issues zero statements");
  // Armed but nothing created (a preflight collision refused the run before any DDL): still
  // zero DROPs.
  const armed = externalModeCleanup();
  armed.arm();
  const second = fakeClient();
  assert.deepEqual(await armed.cleanup(second.client), []);
  assert.deepEqual(second.statements, []);
});

test("preflight refuses name collisions, including case variants and non-ASCII names", async () => {
  const tracker = externalModeCleanup();
  tracker.arm();
  const { client, statements } = fakeClient({ existing: ["idm_app", "IDM_FK"] });
  await assert.rejects(
    tracker.preflight(client, ["idm_app", "idm_fk", "idm_sigma"]),
    /external run refuses name collisions: "idm_app", "idm_fk"/,
  );
  // The case-variant existing schema IDM_FK collides with the planned idm_fk under the
  // conservative ASCII fold, so it is named too.
  assert.deepEqual(statements, [SCHEMATA_READ], "the preflight only reads, never writes");
  // Nothing was created, so the cleanup that follows the refusal drops nothing.
  assert.deepEqual(await tracker.cleanup(client), []);
  assert.deepEqual(statements, [SCHEMATA_READ]);
  // A collision-free preflight passes and reads once.
  const clean = fakeClient({ existing: ["unrelated"] });
  await externalModeCleanup().preflight(clean.client, ["idm_app", "idm_fk"]);
  assert.deepEqual(clean.statements, [SCHEMATA_READ]);
  // Non-ASCII planned names collide exactly: a preexisting ÖDB or ΩDB refuses the run before
  // any creation (the native file plans both for its setting-2 proofs).
  const nonAscii = fakeClient({ existing: ["ÖDB", "ΩDB", "unrelated"] });
  await assert.rejects(
    externalModeCleanup().preflight(nonAscii.client, ["ÖDB", "fresh", "ΩDB"]),
    /external run refuses name collisions: "ÖDB", "ΩDB"/,
  );
  assert.deepEqual(nonAscii.statements, [SCHEMATA_READ]);
});

test("cleanup tracks every CREATE form the native file and driver emit, and drops exactly those", async () => {
  const tracker = externalModeCleanup();
  tracker.arm();
  const { client, statements } = fakeClient();
  const wrapped = tracker.wrap(client);
  // The exact statements the native file and the driver emit — unquoted raw-client creates, the
  // migration's CREATE DATABASE (with and without its semicolon), and quoted creates.
  await wrapped.query("CREATE DATABASE idm_fk");
  await wrapped.query("CREATE DATABASE idm_mix");
  await wrapped.query("CREATE DATABASE idm_run");
  await wrapped.query("CREATE DATABASE idm_app2;");
  await wrapped.query("CREATE DATABASE `IDM_APP`");
  await wrapped.query("CREATE DATABASE idm_opts CHARACTER SET utf8mb4 COLLATE utf8mb4_bin");
  await wrapped.query("  /* leading comment */ CREATE DATABASE idm_commented");
  await wrapped.query("CREATE SCHEMA idm_schema_synonym");
  assert.deepEqual(tracker.createdDatabases, [
    "idm_fk",
    "idm_mix",
    "idm_run",
    "idm_app2",
    "IDM_APP",
    "idm_opts",
    "idm_commented",
    "idm_schema_synonym",
  ]);
  assert.deepEqual(await tracker.cleanup(client), tracker.createdDatabases);
  assert.deepEqual(
    statements.slice(-8),
    [
      "DROP DATABASE IF EXISTS `idm_fk`",
      "DROP DATABASE IF EXISTS `idm_mix`",
      "DROP DATABASE IF EXISTS `idm_run`",
      "DROP DATABASE IF EXISTS `idm_app2`",
      "DROP DATABASE IF EXISTS `IDM_APP`",
      "DROP DATABASE IF EXISTS `idm_opts`",
      "DROP DATABASE IF EXISTS `idm_commented`",
      "DROP DATABASE IF EXISTS `idm_schema_synonym`",
    ],
    "every tracked database is dropped exactly once, in creation order",
  );
  // A successful cleanup disarms: a second call (a duplicated finally) issues zero statements.
  const before = statements.length;
  assert.deepEqual(await tracker.cleanup(client), []);
  assert.equal(
    statements.length,
    before,
    "a second cleanup issues zero statements — no double-drop",
  );
});

test("comment delimiters are never absorbed into a tracked name — the reviewer probes", async () => {
  // Review turn 17 blocker 1: the old plain-identifier regex absorbed comment delimiters, so
  // `CREATE DATABASE foo-- comment` tracked foo-- (MySQL creates foo) and cleanup could drop an
  // unrelated preexisting foo-- database. The strict lexer stops the name at the delimiter,
  // which MySQL's own identifier class excludes, and validates the rest as a comment.
  const tracker = externalModeCleanup();
  tracker.arm();
  const { client, statements } = fakeClient();
  const wrapped = tracker.wrap(client);
  await wrapped.query("CREATE DATABASE foo-- comment");
  await wrapped.query("CREATE DATABASE foo#comment");
  await wrapped.query("CREATE DATABASE foo/* comment */");
  // A leading # comment must not cause a false negative either.
  await wrapped.query("# leading comment\nCREATE DATABASE idm_fk");
  assert.deepEqual(tracker.createdDatabases, ["foo", "idm_fk"]);
  assert.deepEqual(tracker.ambiguousStatements, []);
  assert.deepEqual(await tracker.cleanup(client), ["foo", "idm_fk"]);
  const drops = statements.filter((sql) => sql.startsWith("DROP"));
  assert.deepEqual(drops, ["DROP DATABASE IF EXISTS `foo`", "DROP DATABASE IF EXISTS `idm_fk`"]);
  // No wrong-name DROP is ever issued: nothing containing a comment delimiter is dropped.
  assert.ok(
    drops.every((sql) => !sql.includes("--") && !sql.includes("#") && !sql.includes("/*")),
    `no wrong-name DROP: ${drops.join(" | ")}`,
  );
});

test("executable comments are never skipped as trivia and never classify as other", async () => {
  // Review turn 18 blocker 1: MySQL EXECUTES /*! ... */ and versioned /*!12345 ... */ comments,
  // so the old skipTrivia treated executable SQL as a comment and leaked the created databases
  // with a successful cleanup. Now every encounter makes the statement ambiguous and the cleanup
  // fails visibly. On a real server these three statements would each have created a database.
  const tracker = externalModeCleanup();
  tracker.arm();
  const { client, statements } = fakeClient();
  const wrapped = tracker.wrap(client);
  await wrapped.query("/*! CREATE DATABASE idm_exec */");
  await wrapped.query("/*!50100 CREATE DATABASE idm_versioned */");
  await wrapped.query("CREATE /*! DATABASE idm_embedded */");
  assert.deepEqual(
    tracker.createdDatabases,
    [],
    "no executable-comment statement is tracked by guessing",
  );
  assert.deepEqual(tracker.ambiguousStatements, [
    "/*! CREATE DATABASE idm_exec */",
    "/*!50100 CREATE DATABASE idm_versioned */",
    "CREATE /*! DATABASE idm_embedded */",
  ]);
  await assert.rejects(tracker.cleanup(client), /cleanup is INCOMPLETE/);
  assert.deepEqual(
    statements.filter((sql) => sql.startsWith("DROP")),
    [],
    "no wrong-name DROP is issued for executable SQL",
  );
  // Controls under PD-08 (review turn 20 item 1): a plain non-create statement stays "other";
  // an executable comment ANYWHERE — even after a non-CREATE first token, where its executed
  // content is not parsed — is uncertain and over-refuses visibly (acceptable test-only
  // fail-closed); optimizer hints (/*+ ... */) are not executable SQL and stay skippable.
  const controls = externalModeCleanup();
  controls.arm();
  const second = fakeClient();
  const controlsWrapped = controls.wrap(second.client);
  await controlsWrapped.query("SELECT 1");
  await controlsWrapped.query("SELECT /*!40101 SQL_NO_CACHE */ 1");
  await controlsWrapped.query("CREATE DATABASE idm_hint /*+ hint */");
  assert.deepEqual(controls.createdDatabases, ["idm_hint"]);
  assert.deepEqual(
    controls.ambiguousStatements,
    ["SELECT /*!40101 SQL_NO_CACHE */ 1"],
    "an executable comment anywhere is uncertain under PD-08 — visible over-refusal, never other",
  );
  // The proven create is still dropped, then the cleanup fails visibly on the uncertain input.
  await assert.rejects(controls.cleanup(second.client), /cleanup is INCOMPLETE/);
  assert.deepEqual(
    second.statements.filter((sql) => sql.startsWith("DROP")),
    ["DROP DATABASE IF EXISTS `idm_hint`"],
  );
});

test("multi-statement inputs are always ambiguous — no classification bypass", async () => {
  // Review turn 19 blocker 1: the harness connects with multipleStatements:true, so every
  // statement in one input executes. A non-CREATE first token must not classify the whole input
  // "other", and a later statement's server refusal does not prove earlier statements did not
  // apply. Parent's chosen simplification: EVERY multi-statement input is ambiguous.
  const tracker = externalModeCleanup();
  tracker.arm();
  const { client, statements } = fakeClient();
  const wrapped = tracker.wrap(client);
  // Plain second statement after a non-CREATE first token — the old code returned "other" and
  // leaked idm_multi with a successful cleanup.
  await wrapped.query("SELECT 1; CREATE DATABASE idm_multi");
  // Executable-comment second statement.
  await wrapped.query("SELECT 1; /*! CREATE DATABASE idm_exec2 */");
  // Semicolons inside quotes are NOT multi-statement: a quoted name containing one still parses.
  await wrapped.query("CREATE DATABASE `idm;quoted`");
  assert.deepEqual(
    tracker.createdDatabases,
    ["idm;quoted"],
    "quoted semicolons do not split statements",
  );
  assert.deepEqual(tracker.ambiguousStatements, [
    "SELECT 1; CREATE DATABASE idm_multi",
    "SELECT 1; /*! CREATE DATABASE idm_exec2 */",
  ]);
  await assert.rejects(tracker.cleanup(client), /cleanup is INCOMPLETE/);
  assert.deepEqual(
    statements.filter((sql) => sql.startsWith("DROP")),
    ["DROP DATABASE IF EXISTS `idm;quoted`"],
    "only the proven single-statement create is dropped; the multi-statement inputs are never guessed",
  );
  // Later-statement server refusal: the first statement may have applied, so the strict refusal
  // of the second must NOT clear the ambiguity — no silent success, no wrong DROP.
  const later = externalModeCleanup();
  later.arm();
  const laterStatements: string[] = [];
  const laterClient: SqlClient = {
    query: async (sql: string) => {
      laterStatements.push(sql);
      // The server applies the FIRST statement, then refuses the second with a strict packet.
      throw serverRefusal("Can't create database 'idm_second'; database exists");
    },
  };
  await assert.rejects(
    later.wrap(laterClient).query("CREATE DATABASE idm_first; CREATE DATABASE idm_second"),
    /database exists/,
  );
  assert.deepEqual(
    later.createdDatabases,
    [],
    "a later refusal proves nothing about earlier statements",
  );
  assert.deepEqual(later.ambiguousStatements, [
    "CREATE DATABASE idm_first; CREATE DATABASE idm_second",
  ]);
  await assert.rejects(later.cleanup(laterClient), /cleanup is INCOMPLETE/);
  assert.deepEqual(
    laterStatements.filter((sql) => sql.startsWith("DROP")),
    [],
    "no DROP of idm_first — its outcome is unknown, so nothing is guessed",
  );
  // track/trackUnknown share the same classification (no blind spot).
  const tracked = externalModeCleanup();
  tracked.arm();
  tracked.track("SELECT 1; CREATE DATABASE idm_multi2");
  tracked.trackUnknown("SELECT 1; CREATE DATABASE idm_multi3");
  assert.deepEqual(tracked.createdDatabases, []);
  assert.deepEqual(tracked.ambiguousStatements, [
    "SELECT 1; CREATE DATABASE idm_multi2",
    "SELECT 1; CREATE DATABASE idm_multi3",
  ]);
});

test("PD-08 backslash policy: quoted backslashes and uncertain boundaries are ambiguous upfront", async () => {
  // Review turn 20 item 1 + parent decision PD-08: no complete SQL parser is written; any
  // single/double-quoted text containing a backslash, any dangling/uncertain escape and any
  // uncertain quote/comment boundary is AMBIGUOUS upfront. NO_BACKSLASH_ESCAPES is not assumed
  // and the session mode is not verified, so backslash parity is never honored or dismissed.
  const tracker = externalModeCleanup();
  tracker.arm();
  const { client, statements } = fakeClient();
  const wrapped = tracker.wrap(client);
  // Reviewer probe A: one VALID statement with an escaped quote — under PD-08 it over-refuses
  // visibly (acceptable test-only fail-closed); it is never classified other/create.
  await wrapped.query("SELECT 'a\\'b'");
  // Reviewer probe B: the bypass — escaped quote hides the semicolons from a parity-honoring
  // scanner. Under PD-08 the quoted backslash makes the whole input ambiguous upfront, so the
  // multi-statement bypass can never classify other/clean again.
  await wrapped.query("SELECT 'a\\'b'; CREATE DATABASE idm_backslash; /* ' */");
  // Escaped-backslash control: 'a\\' followed by more SQL — parity is not proven either way, so
  // this is ambiguous too; it must never be other/clean regardless of how parity would resolve.
  await wrapped.query("SELECT 'a\\\\'; CREATE DATABASE idm_bb");
  // Dangling backslash at end of input.
  await wrapped.query("SELECT 'abc\\");
  assert.deepEqual(tracker.createdDatabases, [], "no uncertain input is ever tracked as created");
  assert.deepEqual(tracker.ambiguousStatements, [
    "SELECT 'a\\'b'",
    "SELECT 'a\\'b'; CREATE DATABASE idm_backslash; /* ' */",
    "SELECT 'a\\\\'; CREATE DATABASE idm_bb",
    "SELECT 'abc\\",
  ]);
  await assert.rejects(tracker.cleanup(client), /cleanup is INCOMPLETE/);
  assert.deepEqual(
    statements.filter((sql) => sql.startsWith("DROP")),
    [],
    "no wrong DROP and no silent success on any uncertain input",
  );
  // Quoted-semicolon control WITHOUT backslash: confidently scanned, so a clean non-create
  // statement still classifies "other" (not ambiguous) and a quoted name with ';' still tracks.
  const clean = externalModeCleanup();
  clean.arm();
  const second = fakeClient();
  const cleanWrapped = clean.wrap(second.client);
  await cleanWrapped.query("SELECT 'a;b'");
  await cleanWrapped.query("CREATE DATABASE `idm;quoted`");
  assert.deepEqual(
    clean.ambiguousStatements,
    [],
    "clean quoted semicolons are certain, not uncertain",
  );
  assert.deepEqual(clean.createdDatabases, ["idm;quoted"]);
  assert.deepEqual(await clean.cleanup(second.client), ["idm;quoted"]);
});

test("PD-06: external mode requires the dedicated-server opt-in; name sets are not ownership proof", async () => {
  // Parent decision PD-06 (review turn 19): external-URL identity mode is only for a DEDICATED
  // test server with an explicit no-concurrent-DDL precondition and run-unique database
  // identities — not a general shared-server cleanup/ownership proof.
  // The gate refuses unrestricted use with an actionable message.
  assert.throws(
    () => requireDedicatedExternalServer({}),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /dedicated test server/);
      assert.match(error.message, new RegExp(DEDICATED_EXTERNAL_ENV));
      assert.match(error.message, /UNSET|unset UNCUTSQL_MYSQL_URL/);
      return true;
    },
  );
  assert.throws(
    () => requireDedicatedExternalServer({ [DEDICATED_EXTERNAL_ENV]: "0" }),
    /dedicated test server/,
  );
  assert.throws(
    () => requireDedicatedExternalServer({ [DEDICATED_EXTERNAL_ENV]: "true" }),
    /dedicated test server/,
  );
  assert.doesNotThrow(() => requireDedicatedExternalServer({ [DEDICATED_EXTERNAL_ENV]: "1" }));
  // Generation replacement on an UNRESTRICTED shared server — why the precondition exists: the
  // run creates generation 1 of idm_generation (tracked); another session drops gen1 and creates
  // gen2 with the SAME name; the cleanup drops gen2 (the tracked name matches) and
  // verifyCleanupComplete passes because the before/after name sets are both empty. Name-set
  // consistency is NOT ownership proof — under PD-06 this interleaving is excluded by the
  // dedicated-server precondition and run-unique identities, confirmed by the opt-in above.
  const server = schemaServer();
  const tracker = externalModeCleanup();
  tracker.arm();
  await tracker.wrap(server.client).query("CREATE DATABASE idm_generation"); // gen1, tracked
  await server.client.query("DROP DATABASE IF EXISTS `idm_generation`"); // other session drops gen1
  await server.client.query("CREATE DATABASE idm_generation"); // other session creates gen2
  assert.deepEqual(
    await tracker.cleanup(server.client),
    ["idm_generation"],
    "the cleanup drops gen2 — the tracked name matches",
  );
  await verifyCleanupComplete(server.client, []); // passes: both name sets are empty
  assert.deepEqual([...server.schemas], []);
  // The documentation claim is therefore narrowed: verifyCleanupComplete proves name-set
  // consistency UNDER the PD-06 precondition, never generation/ownership proof on an
  // unrestricted shared server.
});

test("ambiguous CREATE forms fail the cleanup visibly without guessing a name to drop", async () => {
  const tracker = externalModeCleanup();
  tracker.arm();
  const { client, statements } = fakeClient();
  const wrapped = tracker.wrap(client);
  // An unknown trailing token, a second statement after the semicolon, a missing name, a `--`
  // without the whitespace MySQL requires, and an unterminated quote are all ambiguous — the
  // statements still run (the tracker must not break the run) but no name is guessed.
  await wrapped.query("CREATE DATABASE foo bar");
  await wrapped.query("CREATE DATABASE a; DROP DATABASE b");
  await wrapped.query("CREATE DATABASE");
  await wrapped.query("CREATE DATABASE foo--comment");
  await wrapped.query("CREATE DATABASE `unterminated");
  assert.deepEqual(tracker.createdDatabases, [], "no ambiguous statement is tracked");
  assert.equal(tracker.ambiguousStatements.length, 5);
  // The cleanup drops nothing (nothing was proven) and THROWS listing every ambiguous statement.
  await assert.rejects(tracker.cleanup(client), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /cleanup is INCOMPLETE/);
    for (const sql of tracker.ambiguousStatements) {
      assert.ok(error.message.includes(JSON.stringify(sql)), error.message);
    }
    return true;
  });
  // No wrong-name DROP is issued — in particular never the `b` of the second statement or the
  // comment-suffixed ghosts foo--/foo#comment/foo/* the old regex would have tracked.
  assert.deepEqual(
    statements.filter((sql) => sql.startsWith("DROP")),
    [],
    `no DROP at all: ${statements.join(" | ")}`,
  );
  // A proven create alongside an ambiguous one is still dropped, then the cleanup throws.
  const mixed = externalModeCleanup();
  mixed.arm();
  const second = fakeClient();
  const mixedWrapped = mixed.wrap(second.client);
  await mixedWrapped.query("CREATE DATABASE proven");
  await mixedWrapped.query("CREATE DATABASE foo bar");
  await assert.rejects(mixed.cleanup(second.client), /cleanup is INCOMPLETE/);
  assert.deepEqual(
    second.statements.filter((sql) => sql.startsWith("DROP")),
    ["DROP DATABASE IF EXISTS `proven`"],
    "the proven name is dropped; the ambiguous one is never guessed",
  );
});

test("IF NOT EXISTS is always unproven: visible failure, never a wrong DROP or a silent leak", async () => {
  // Review turn 18 blocker 2: before/after catalog reads cannot prove ownership under concurrent
  // DDL, so every IF NOT EXISTS is ambiguous and the cleanup fails visibly.
  // Fresh creation: our statement creates idm_fresh, but success cannot prove ownership — the
  // cleanup fails visibly instead of silently leaking.
  const fresh = schemaServer();
  const freshTracker = externalModeCleanup();
  freshTracker.arm();
  await freshTracker.wrap(fresh.client).query("CREATE DATABASE IF NOT EXISTS idm_fresh");
  assert.deepEqual(freshTracker.createdDatabases, []);
  assert.deepEqual(freshTracker.ambiguousStatements, ["CREATE DATABASE IF NOT EXISTS idm_fresh"]);
  await assert.rejects(freshTracker.cleanup(fresh.client), /cleanup is INCOMPLETE/);
  assert.deepEqual([...fresh.schemas], ["idm_fresh"], "the fresh database leaked, but visibly");
  assert.deepEqual(
    fresh.statements.filter((sql) => sql.startsWith("DROP")),
    [],
    "no guessed DROP",
  );
  // Preexisting no-op: our statement no-ops against idm_keep — ambiguous, zero DROPs, the
  // preexisting database survives.
  const kept = schemaServer(["idm_keep"]);
  const keptTracker = externalModeCleanup();
  keptTracker.arm();
  await keptTracker.wrap(kept.client).query("CREATE DATABASE IF NOT EXISTS idm_keep");
  await keptTracker.wrap(kept.client).query("create database if not exists `idm_keep`");
  assert.deepEqual(keptTracker.createdDatabases, []);
  assert.equal(keptTracker.ambiguousStatements.length, 2);
  await assert.rejects(keptTracker.cleanup(kept.client), /cleanup is INCOMPLETE/);
  assert.deepEqual([...kept.schemas], ["idm_keep"], "the preexisting database survives");
  assert.deepEqual(
    kept.statements.filter((sql) => sql.startsWith("DROP")),
    [],
    "zero DROPs — the preexisting database is preserved",
  );
  // Race interleaving (a) — review turn 19 blocker 4: a STATEFUL fake scripted at the OLD
  // algorithm's evidence-read boundaries. The old before-read would see [], the other session's
  // create lands before our CREATE (so our IF NOT EXISTS no-ops against it), and the old
  // after-read would see [idm_race] — the old algorithm would have recorded idm_race and DROPPED
  // the other session's database. The current implementation issues NO evidence reads at all
  // (exact statement sequence asserted below) and refuses visibly instead.
  const raceStatements: string[] = [];
  const raceSchemas = new Set<string>();
  let raceReads = 0;
  const raceClient: SqlClient = {
    query: async (sql: string) => {
      raceStatements.push(sql);
      if (sql === SCHEMATA_READ) {
        raceReads += 1;
        // Old boundary 1 (before-read): empty. Old boundary 2 (after-read): the other session's
        // create has landed by then.
        return [raceReads === 1 ? [] : [...raceSchemas].map((name) => ({ name })), []];
      }
      if (sql === "CREATE DATABASE IF NOT EXISTS idm_race") {
        // The other session's create lands between the old before-read and this statement.
        raceSchemas.add("idm_race");
        return [[], []]; // our IF NOT EXISTS no-ops against it
      }
      return [[], []];
    },
  };
  const raceTracker = externalModeCleanup();
  raceTracker.arm();
  await raceTracker.wrap(raceClient).query("CREATE DATABASE IF NOT EXISTS idm_race");
  assert.deepEqual(
    raceStatements,
    ["CREATE DATABASE IF NOT EXISTS idm_race"],
    "the current implementation performs NO before/after evidence reads",
  );
  assert.equal(raceReads, 0, "zero SCHEMATA evidence reads around the IF NOT EXISTS create");
  assert.deepEqual(raceTracker.createdDatabases, [], "the other session's create is not ours");
  assert.deepEqual(raceTracker.ambiguousStatements, ["CREATE DATABASE IF NOT EXISTS idm_race"]);
  await assert.rejects(raceTracker.cleanup(raceClient), /cleanup is INCOMPLETE/);
  assert.deepEqual([...raceSchemas], ["idm_race"], "the other session's database survives");
  assert.deepEqual(
    raceStatements.filter((sql) => sql.startsWith("DROP")),
    [],
    "no wrong DROP of the other session's database — where the old algorithm would have dropped it",
  );
  // Race interleaving (b) — same stateful-boundary construction: the old before-read would see
  // [idm_keep]; the other session drops it before our CREATE, which then creates a fresh
  // replacement; the old after-read would see [idm_keep] again, so the old algorithm recorded
  // NOTHING (a silent leak). The current implementation issues no evidence reads and fails
  // visibly instead.
  const race2Statements: string[] = [];
  const race2Schemas = new Set(["idm_keep"]);
  let race2Reads = 0;
  const race2Client: SqlClient = {
    query: async (sql: string) => {
      race2Statements.push(sql);
      if (sql === SCHEMATA_READ) {
        race2Reads += 1;
        return [[...race2Schemas].map((name) => ({ name })), []];
      }
      if (sql === "CREATE DATABASE IF NOT EXISTS idm_keep") {
        // The other session's drop lands between the old before-read and this statement; our
        // IF NOT EXISTS then creates the fresh replacement.
        race2Schemas.delete("idm_keep");
        race2Schemas.add("idm_keep");
        return [[], []];
      }
      return [[], []];
    },
  };
  const race2Tracker = externalModeCleanup();
  race2Tracker.arm();
  await race2Tracker.wrap(race2Client).query("CREATE DATABASE IF NOT EXISTS idm_keep");
  assert.deepEqual(
    race2Statements,
    ["CREATE DATABASE IF NOT EXISTS idm_keep"],
    "no before/after evidence reads here either",
  );
  assert.equal(race2Reads, 0);
  assert.deepEqual(race2Tracker.createdDatabases, []);
  assert.deepEqual(race2Tracker.ambiguousStatements, ["CREATE DATABASE IF NOT EXISTS idm_keep"]);
  await assert.rejects(race2Tracker.cleanup(race2Client), /cleanup is INCOMPLETE/);
  assert.deepEqual(
    race2Statements.filter((sql) => sql.startsWith("DROP")),
    [],
    "the tracker issued no DROP — the fresh replacement leaked visibly, not silently",
  );
  assert.deepEqual([...race2Schemas], ["idm_keep"]);
  // track() alone records an IF NOT EXISTS as ambiguous too; non-create statements are ignored.
  const tracked = externalModeCleanup();
  tracked.arm();
  tracked.track("CREATE DATABASE IF NOT EXISTS idm_y");
  assert.deepEqual(tracked.createdDatabases, []);
  assert.equal(tracked.ambiguousStatements.length, 1);
  tracked.track("CREATE TABLE idm_mix.p (a INT NOT NULL)");
  tracked.track("SELECT 1");
  tracked.track("DROP DATABASE idm_x");
  assert.deepEqual(tracked.createdDatabases, []);
  assert.equal(tracked.ambiguousStatements.length, 1, "only the IF NOT EXISTS is ambiguous");
});

test("unknown execution outcome is ambiguous; only a strict server packet is a refusal", async () => {
  // Review turn 19 blocker 2: the refusal predicate is a STRICT server-packet check — positive
  // safe-integer errno, valid exactly-five-character uppercase SQLSTATE, nonempty sqlMessage.
  assert.equal(isServerRefusal(serverRefusal("Can't create database 'x'; database exists")), true);
  // Malformed fields are NOT refusals (review turn 19 blocker 2 regressions).
  assert.equal(
    isServerRefusal(
      Object.assign(new Error("x"), { errno: 0, sqlMessage: "m", sqlState: "HY000" }),
    ),
    false,
    "errno 0",
  );
  assert.equal(
    isServerRefusal(
      Object.assign(new Error("x"), { errno: Number.NaN, sqlMessage: "m", sqlState: "HY000" }),
    ),
    false,
    "errno NaN",
  );
  assert.equal(
    isServerRefusal(
      Object.assign(new Error("x"), { errno: -111, sqlMessage: "m", sqlState: "HY000" }),
    ),
    false,
    "negative errno",
  );
  assert.equal(
    isServerRefusal(Object.assign(new Error("x"), { errno: 1007, sqlMessage: "m", sqlState: "" })),
    false,
    "empty SQLSTATE",
  );
  assert.equal(
    isServerRefusal(
      Object.assign(new Error("x"), { errno: 1007, sqlMessage: "m", sqlState: "HY00" }),
    ),
    false,
    "four-character SQLSTATE",
  );
  assert.equal(
    isServerRefusal(
      Object.assign(new Error("x"), { errno: 1007, sqlMessage: "m", sqlState: "hy000" }),
    ),
    false,
    "lowercase SQLSTATE",
  );
  assert.equal(
    isServerRefusal(Object.assign(new Error("x"), { errno: 1007, sqlState: "HY000" })),
    false,
    "missing sqlMessage marker",
  );
  assert.equal(isServerRefusal(new Error("read ECONNRESET")), false);
  assert.equal(
    isServerRefusal(Object.assign(new Error("x"), { code: "PROTOCOL_CONNECTION_LOST" })),
    false,
  );
  assert.equal(isServerRefusal(null), false);
  // ECONNREFUSED with a numeric errno is still NOT a server refusal (review turn 19 blocker 2).
  const econrefused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3306"), {
    code: "ECONNREFUSED",
    errno: -111,
  });
  assert.equal(isServerRefusal(econrefused), false);
  // unknownDatabaseRefusal (the native d1 oracle): only the expected unknown-database packet.
  assert.deepEqual(unknownDatabaseRefusal(serverRefusal("Unknown database 'ödb'", 1049, "42000")), {
    errno: 1049,
    message: "Unknown database 'ödb'",
    sqlState: "42000",
  });
  assert.equal(
    unknownDatabaseRefusal(serverRefusal("Access denied", 1045, "28000")),
    null,
    "authentication failure rethrows",
  );
  assert.equal(unknownDatabaseRefusal(econrefused), null, "ECONNREFUSED rethrows");
  assert.equal(
    unknownDatabaseRefusal(
      Object.assign(new Error("x"), { errno: 0, sqlMessage: "m", sqlState: "HY000" }),
    ),
    null,
    "malformed fields rethrow",
  );
  // Network loss AFTER the server applied the create: recorded ambiguous, rethrown, and the
  // cleanup fails visibly instead of silently leaking idm_unknown.
  const applied = schemaServer();
  const lossClient: SqlClient = {
    query: async (sql: string) => {
      const result = await applied.client.query(sql); // the server applies the statement
      if (sql === "CREATE DATABASE idm_unknown") {
        // ... then the connection dies before the answer arrives.
        throw Object.assign(new Error("read ECONNRESET"), { code: "PROTOCOL_CONNECTION_LOST" });
      }
      return result;
    },
  };
  const lossTracker = externalModeCleanup();
  lossTracker.arm();
  await assert.rejects(
    lossTracker.wrap(lossClient).query("CREATE DATABASE idm_unknown"),
    /ECONNRESET/,
  );
  assert.deepEqual(
    lossTracker.createdDatabases,
    [],
    "an unknown outcome is never tracked as created",
  );
  assert.deepEqual(lossTracker.ambiguousStatements, ["CREATE DATABASE idm_unknown"]);
  await assert.rejects(lossTracker.cleanup(applied.client), /cleanup is INCOMPLETE/);
  assert.deepEqual([...applied.schemas], ["idm_unknown"], "the applied create leaked, but visibly");
  assert.deepEqual(
    applied.statements.filter((sql) => sql.startsWith("DROP")),
    [],
    "no guessed DROP",
  );
  // Apply-then-throw with MALFORMED refusal fields (errno 0): still an unknown outcome — the
  // reviewer's leak scenario — so it is recorded ambiguous, not treated as a refusal.
  const malformed = schemaServer();
  const malformedClient: SqlClient = {
    query: async (sql: string) => {
      const result = await malformed.client.query(sql);
      if (sql === "CREATE DATABASE idm_zero") {
        throw Object.assign(new Error("weird failure"), {
          errno: 0,
          sqlMessage: "m",
          sqlState: "HY000",
        });
      }
      return result;
    },
  };
  const malformedTracker = externalModeCleanup();
  malformedTracker.arm();
  await assert.rejects(
    malformedTracker.wrap(malformedClient).query("CREATE DATABASE idm_zero"),
    /weird failure/,
  );
  assert.deepEqual(
    malformedTracker.ambiguousStatements,
    ["CREATE DATABASE idm_zero"],
    "errno 0 is not a refusal",
  );
  await assert.rejects(malformedTracker.cleanup(malformed.client), /cleanup is INCOMPLETE/);
  assert.deepEqual([...malformed.schemas], ["idm_zero"], "no silent leak");
  // ECONNREFUSED through wrap: unknown outcome → ambiguous + rethrow, never a recorded refusal.
  const refused = externalModeCleanup();
  refused.arm();
  const refusedClient: SqlClient = {
    query: async () => {
      throw econrefused;
    },
  };
  await assert.rejects(
    refused.wrap(refusedClient).query("CREATE DATABASE idm_net"),
    /ECONNREFUSED/,
  );
  assert.deepEqual(refused.ambiguousStatements, ["CREATE DATABASE idm_net"]);
  // trackUnknown records CREATE-like statements with unknown outcome; non-creates are ignored.
  const unknown = externalModeCleanup();
  unknown.arm();
  unknown.trackUnknown("CREATE DATABASE idm_z");
  unknown.trackUnknown("CREATE DATABASE IF NOT EXISTS idm_z2");
  unknown.trackUnknown("SELECT 1");
  assert.deepEqual(unknown.createdDatabases, []);
  assert.deepEqual(unknown.ambiguousStatements, [
    "CREATE DATABASE idm_z",
    "CREATE DATABASE IF NOT EXISTS idm_z2",
  ]);
  // A demonstrated server-side refusal (strict packet) proves nothing was created: nothing
  // tracked, nothing ambiguous, and the cleanup resolves cleanly.
  const refusalClient: SqlClient = {
    query: async () => {
      throw serverRefusal("Can't create database 'idm_x'; database exists");
    },
  };
  const refusalTracker = externalModeCleanup();
  refusalTracker.arm();
  await assert.rejects(
    refusalTracker.wrap(refusalClient).query("CREATE DATABASE idm_x"),
    /database exists/,
  );
  assert.deepEqual(refusalTracker.createdDatabases, []);
  assert.deepEqual(
    refusalTracker.ambiguousStatements,
    [],
    "a demonstrated refusal proves nothing was created",
  );
  assert.deepEqual(await refusalTracker.cleanup(refusalClient), []);
});

test("catch-classification audit: negative paths of every refusal classifier are pure-tested", async () => {
  // Review turn 20 item 2 / turn 21 / PD-09 turns 22-23 / turn 27 triage: every refusal-recording
  // catch in the native file classifies through isServerRefusal / probeRefusal /
  // unknownDatabaseRefusal (tryForeignKey, the setting-0 variant-target probe, d1, proofs b/b2,
  // mix variant, unicode pairs) — their negative paths are executable here without native mode;
  // the PD-09 whitelist matrices follow below.
  const econnrefused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3306"), {
    code: "ECONNREFUSED",
    errno: -111,
  });
  // tryForeignKey: a numeric-errno client error must rethrow, never record accepted:false.
  assert.equal(isServerRefusal(econnrefused), false);
  // Variant-target probes (setting-0 and d1): only a strict 1049 packet is recorded.
  assert.equal(unknownDatabaseRefusal(econnrefused), null);
  assert.equal(
    unknownDatabaseRefusal(serverRefusal("Access denied for user 'x'", 1045, "28000")),
    null,
  );
  assert.equal(
    unknownDatabaseRefusal(Object.assign(new Error("x"), { errno: 1049, sqlState: "42000" })),
    null,
    "missing sqlMessage marker rethrows",
  );
  assert.deepEqual(unknownDatabaseRefusal(serverRefusal("Unknown database 'ödb'", 1049, "42000")), {
    errno: 1049,
    message: "Unknown database 'ödb'",
    sqlState: "42000",
  });
});

test("PD-09 amendment: documented non-outcome packets (auth 1044/1045/1142/1227, parse 1064) rethrow AS-IS through EVERY probe path", () => {
  // Review turn 23: a strict packet proves shape only — VALID strict authorization/parse packets
  // must rethrow as-is through every recording path, including fkMissing and the record-only
  // probes: they are documented non-outcomes, never recording or triage candidates
  // (no wrap, no codification candidate). 1142 ER_TABLEACCESS_DENIED_ERROR and 1227
  // ER_SPECIFIC_ACCESS_DENIED_ERROR are pinned against mysql2@3.24.6's constants and the pinned
  // messages_to_clients.txt SQLSTATEs (42000).
  const packets = [
    serverRefusal("Access denied for user 'x'@'%' (using password: YES)", 1045, "28000"),
    serverRefusal("Access denied for user 'x'@'%' to database 'idm_auth'", 1044, "42000"),
    serverRefusal("You have an error in your SQL syntax; check the manual", 1064, "42000"),
    serverRefusal("SELECT command denied to user 'x'@'%' for table 'idm_auth'", 1142, "42000"),
    serverRefusal(
      "Access denied; you need (at least one of) the CREATE privilege(s) for this operation",
      1227,
      "42000",
    ),
  ];
  for (const packet of packets) {
    assert.equal(isServerRefusal(packet), true, "the packet is a valid strict packet");
    for (const expectation of Object.values(PROBE_EXPECTATIONS)) {
      assert.throws(
        () => probeRefusal(packet, expectation),
        (thrown: unknown) => thrown === packet,
        `${expectation.probe} must rethrow errno ${(packet as { errno: number }).errno} AS-IS (no wrap)`,
      );
    }
  }
});

test("PD-09: network, malformed and client packets rethrow as-is through every probe path", () => {
  const packets: readonly [string, unknown][] = [
    [
      "ECONNREFUSED with numeric errno",
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3306"), {
        code: "ECONNREFUSED",
        errno: -111,
      }),
    ],
    ["errno 0", Object.assign(new Error("x"), { errno: 0, sqlMessage: "m", sqlState: "HY000" })],
    [
      "NaN errno",
      Object.assign(new Error("x"), { errno: Number.NaN, sqlMessage: "m", sqlState: "HY000" }),
    ],
    [
      "short SQLSTATE",
      Object.assign(new Error("x"), { errno: 1007, sqlMessage: "m", sqlState: "HY" }),
    ],
    [
      "lowercase SQLSTATE",
      Object.assign(new Error("x"), { errno: 1007, sqlMessage: "m", sqlState: "hy000" }),
    ],
    [
      "missing sqlMessage marker",
      Object.assign(new Error("x"), { errno: 1049, sqlState: "42000" }),
    ],
    ["plain client error", new Error("read ECONNRESET")],
  ];
  for (const expectation of Object.values(PROBE_EXPECTATIONS)) {
    for (const [label, packet] of packets) {
      assert.throws(
        () => probeRefusal(packet, expectation),
        (thrown: unknown) => thrown === packet,
        `${expectation.probe} / ${label} must rethrow the original packet as-is`,
      );
    }
  }
});

test("PD-09 amendment: an unknown strict packet (9999) rethrows the identical object through EVERY path — no evidence, no wrapper", () => {
  // Review turn 23 whitelist gate: the default for an unknown strict packet is rethrow as-is —
  // not record-only evidence, not a pending wrapper — at every probe, including fkMissing and the
  // record-only probes. A plausible-but-unlisted errno (1300) behaves identically.
  for (const packet of [
    serverRefusal("Unknown error 9999 (synthetic unknown strict packet)", 9999, "HY000"),
    serverRefusal("Invalid utf8mb4 character string (plausible but unlisted)", 1300, "HY000"),
  ]) {
    assert.equal(isServerRefusal(packet), true, "the packet is a valid strict packet");
    for (const expectation of Object.values(PROBE_EXPECTATIONS)) {
      assert.throws(
        () => probeRefusal(packet, expectation),
        (thrown: unknown) => thrown === packet,
        `${expectation.probe} must rethrow unknown errno ${(packet as { errno: number }).errno} AS-IS (identical object, no evidence, no wrapper)`,
      );
    }
  }
});

test("PD-09 amendment: established probes record exactly their allowedErrnos — positive and negative matrices", () => {
  // Positive: the documented errno returns the evidence.
  const exists1050 = serverRefusal("Table 'idm_mix.p' already exists", 1050, "42S01");
  assert.deepEqual(probeRefusal(exists1050, PROBE_EXPECTATIONS.mixVariantFolded), {
    errno: 1050,
    message: "Table 'idm_mix.p' already exists",
    sqlState: "42S01",
  });
  const exists1007 = serverRefusal(
    "Can't create database 'idm_app2'; database exists",
    1007,
    "HY000",
  );
  assert.deepEqual(probeRefusal(exists1007, PROBE_EXPECTATIONS.schemaVariantFolded), {
    errno: 1007,
    message: "Can't create database 'idm_app2'; database exists",
    sqlState: "HY000",
  });
  assert.deepEqual(probeRefusal(exists1007, PROBE_EXPECTATIONS.nonAsciiSchemaAlias), {
    errno: 1007,
    message: "Can't create database 'idm_app2'; database exists",
    sqlState: "HY000",
  });
  const unknown1049 = serverRefusal("Unknown database 'ödb'", 1049, "42000");
  assert.deepEqual(probeRefusal(unknown1049, PROBE_EXPECTATIONS.variantTargetConnection), {
    errno: 1049,
    message: "Unknown database 'ödb'",
    sqlState: "42000",
  });
  // Negative: a strict packet with a different plausible errno rethrows as-is — no mapping is
  // invented between probes.
  assert.throws(
    () => probeRefusal(exists1007, PROBE_EXPECTATIONS.mixVariantFolded),
    (thrown: unknown) => thrown === exists1007,
  );
  assert.throws(
    () => probeRefusal(exists1050, PROBE_EXPECTATIONS.schemaVariantFolded),
    (thrown: unknown) => thrown === exists1050,
  );
  assert.throws(
    () => probeRefusal(exists1050, PROBE_EXPECTATIONS.variantTargetConnection),
    (thrown: unknown) => thrown === exists1050,
  );
  // Success-only probes rethrow ANY strict packet, even a plausible lookup errno.
  const missing1146 = serverRefusal("Table 'idm_auth.no_such_table' doesn't exist", 1146, "42S02");
  for (const expectation of [
    PROBE_EXPECTATIONS.fkExact,
    PROBE_EXPECTATIONS.fkExactUnicode,
    PROBE_EXPECTATIONS.fkVariantFolded,
  ]) {
    assert.throws(
      () => probeRefusal(missing1146, expectation),
      (thrown: unknown) => thrown === missing1146,
      `${expectation.probe} is a positive control: any strict packet rethrows as-is`,
    );
  }
});

test("PD-09 amendment (turns 27/30/36/38/42/44 triage): 1824 returns evidence for exactly six probes — fkMissing, fkUnicodeVariant, fkVariantSetting0, fkUnicodeVariantSetting0SigmaFinal, fkUnicodeVariantSetting0SigmaNormal, fkUnicodeVariantSetting0Dotted; no native probe uses pendingErrnos", () => {
  const fkMissing = PROBE_EXPECTATIONS.fkMissing;
  assert.equal(fkMissing.outcome, "refusal", "fkMissing is refusal-deterministic");
  assert.deepEqual(
    fkMissing.allowedErrnos,
    [ER_FK_CANNOT_OPEN_PARENT],
    "discovery run 2 (settings 1/2) established errno 1824 ER_FK_CANNOT_OPEN_PARENT",
  );
  assert.deepEqual(fkMissing.observedErrnos, []);
  assert.deepEqual(
    fkMissing.pendingErrnos,
    [],
    "no native probe uses the generic pending branch (pendingParentTriage expected empty)",
  );
  // The established refusal returns evidence — discovery run 2 settings 1/2: errno 1824,
  // SQLSTATE HY000, code ER_FK_CANNOT_OPEN_PARENT, message "Failed to open the referenced table
  // 'no_such_table'", captured SQL referencing the intentionally nonexistent parent (idm_auth at
  // setting 1, retained IDM_Auth at setting 2).
  const cannotOpen1824 = serverRefusal(
    "Failed to open the referenced table 'no_such_table'",
    ER_FK_CANNOT_OPEN_PARENT,
    "HY000",
  );
  assert.deepEqual(probeRefusal(cannotOpen1824, fkMissing), {
    errno: ER_FK_CANNOT_OPEN_PARENT,
    message: "Failed to open the referenced table 'no_such_table'",
    sqlState: "HY000",
  });
  // fkUnicodeVariant observes the same errno as record-only evidence — discovery run 3 sigma/ος
  // cases, settings 1/2 (message "Failed to open the referenced table 'ος'"); refusal remains
  // NOT mandatory (success returns accepted:true without the classifier).
  const sigma1824 = serverRefusal(
    "Failed to open the referenced table 'ος'",
    ER_FK_CANNOT_OPEN_PARENT,
    "HY000",
  );
  assert.deepEqual(probeRefusal(sigma1824, PROBE_EXPECTATIONS.fkUnicodeVariant), {
    errno: ER_FK_CANNOT_OPEN_PARENT,
    message: "Failed to open the referenced table 'ος'",
    sqlState: "HY000",
  });
  // fkVariantSetting0 observes the same errno as record-only evidence — setting-0 run 4 (pinned
  // MySQL 8.4.13.1 linux-x64/ext4, lower_case_table_names=0): stored IDM_Auth.P, the exact variant
  // idm_auth.p already reported missing by the checker, message "Failed to open the referenced
  // table 'p'", captured FK SQL referencing idm_auth.p; both schema and table spellings differ,
  // so no table-only case isolation, other-variant/settings coverage, or mandatory refusal is
  // claimed (success returns accepted:true without the classifier).
  const variant1824 = serverRefusal(
    "Failed to open the referenced table 'p'",
    ER_FK_CANNOT_OPEN_PARENT,
    "HY000",
  );
  assert.deepEqual(probeRefusal(variant1824, PROBE_EXPECTATIONS.fkVariantSetting0), {
    errno: ER_FK_CANNOT_OPEN_PARENT,
    message: "Failed to open the referenced table 'p'",
    sqlState: "HY000",
  });
  // fkUnicodeVariantSetting0SigmaFinal observes the same errno as record-only evidence —
  // setting-0 run 5, LIMITED to the exact identity pair created/stored ΟΣ (U+039F U+03A3) in
  // database idm_sigma with variant final sigma ος (U+03BF U+03C2): message "Failed to open the
  // referenced table 'ος'", captured SQL fk_idm_sigma_v1 referencing idm_sigma.ος. Other
  // settings/variants, general Unicode folding and mandatory refusal are explicitly NOT claimed
  // (success returns accepted:true without the classifier); normal sigma οσ and the dotted İ pair
  // have their OWN run-6/run-7 expectations below.
  const run5SigmaFinal1824 = serverRefusal(
    "Failed to open the referenced table 'ος'",
    ER_FK_CANNOT_OPEN_PARENT,
    "HY000",
  );
  assert.deepEqual(
    probeRefusal(run5SigmaFinal1824, PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaFinal),
    {
      errno: ER_FK_CANNOT_OPEN_PARENT,
      message: "Failed to open the referenced table 'ος'",
      sqlState: "HY000",
    },
  );
  // The SAME run-5 packet rethrows the IDENTICAL object through the generic EMPTY fallback — a
  // setting-0 identity never inherits another identity's evidence (turn 38 routing).
  assert.throws(
    () => probeRefusal(run5SigmaFinal1824, PROBE_EXPECTATIONS.fkUnicodeVariantSetting0),
    (thrown: unknown) => thrown === run5SigmaFinal1824,
    "the generic fkUnicodeVariantSetting0 fallback rethrows the run-5 1824 packet identically",
  );
  // fkUnicodeVariantSetting0SigmaNormal observes the same errno as record-only evidence —
  // setting-0 run 6, LIMITED to the exact identity pair created/stored ΟΣ (U+039F U+03A3) in
  // database idm_sigma with variant normal sigma οσ (U+03BF U+03C3): message "Failed to open the
  // referenced table 'οσ'", captured SQL fk_idm_sigma_v2 referencing idm_sigma.οσ. Other
  // settings/variants, general Unicode folding and mandatory refusal are explicitly NOT claimed
  // (success returns accepted:true without the classifier); the dotted İ pair has its OWN run-7
  // expectation below.
  const run6SigmaNormal1824 = serverRefusal(
    "Failed to open the referenced table 'οσ'",
    ER_FK_CANNOT_OPEN_PARENT,
    "HY000",
  );
  assert.deepEqual(
    probeRefusal(run6SigmaNormal1824, PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaNormal),
    {
      errno: ER_FK_CANNOT_OPEN_PARENT,
      message: "Failed to open the referenced table 'οσ'",
      sqlState: "HY000",
    },
  );
  // The SAME run-6 packet rethrows the IDENTICAL object through the generic EMPTY fallback.
  assert.throws(
    () => probeRefusal(run6SigmaNormal1824, PROBE_EXPECTATIONS.fkUnicodeVariantSetting0),
    (thrown: unknown) => thrown === run6SigmaNormal1824,
    "the generic fkUnicodeVariantSetting0 fallback rethrows the run-6 1824 packet identically",
  );
  // fkUnicodeVariantSetting0Dotted observes the same errno as record-only evidence — setting-0
  // run 7, LIMITED to the exact identity pair created/stored İ (U+0130) in database idm_dotted
  // with variant i + COMBINING DOT ABOVE (U+0069 U+0307): message "Failed to open the referenced
  // table 'i̇'", captured SQL fk_idm_dotted_v1 referencing idm_dotted.i̇ (serial log
  // /tmp/mysql-identity-setting0-7.log). Other identities/settings/variants, general Unicode
  // folding or normalization, and mandatory refusal are explicitly NOT claimed (success returns
  // accepted:true without the classifier).
  const run7Dotted1824 = serverRefusal(
    "Failed to open the referenced table 'i̇'",
    ER_FK_CANNOT_OPEN_PARENT,
    "HY000",
  );
  assert.deepEqual(
    probeRefusal(run7Dotted1824, PROBE_EXPECTATIONS.fkUnicodeVariantSetting0Dotted),
    {
      errno: ER_FK_CANNOT_OPEN_PARENT,
      message: "Failed to open the referenced table 'i̇'",
      sqlState: "HY000",
    },
  );
  // The SAME run-7 packet rethrows the IDENTICAL object through the generic EMPTY fallback.
  assert.throws(
    () => probeRefusal(run7Dotted1824, PROBE_EXPECTATIONS.fkUnicodeVariantSetting0),
    (thrown: unknown) => thrown === run7Dotted1824,
    "the generic fkUnicodeVariantSetting0 fallback rethrows the run-7 1824 packet identically",
  );
  // 1824 rethrows the IDENTICAL object at every other probe — evidence passes only for fkMissing,
  // fkUnicodeVariant (settings 1/2), fkVariantSetting0, fkUnicodeVariantSetting0SigmaFinal (run-5
  // identity), fkUnicodeVariantSetting0SigmaNormal (run-6 identity) and
  // fkUnicodeVariantSetting0Dotted (run-7 identity); the generic fkUnicodeVariantSetting0 fallback
  // still rethrows identically. NOTE: probeRefusal is errno-only, so no classifier test
  // cross-asserts Dotted against the sigma probes' packets or vice versa — identity scope is
  // proven by the selector tests below.
  for (const expectation of Object.values(PROBE_EXPECTATIONS)) {
    if (
      expectation.probe === "fkMissing" ||
      expectation.probe === "fkUnicodeVariant" ||
      expectation.probe === "fkUnicodeVariantSetting0Dotted" ||
      expectation.probe === "fkUnicodeVariantSetting0SigmaFinal" ||
      expectation.probe === "fkUnicodeVariantSetting0SigmaNormal" ||
      expectation.probe === "fkVariantSetting0"
    ) {
      continue;
    }
    assert.throws(
      () => probeRefusal(cannotOpen1824, expectation),
      (thrown: unknown) => thrown === cannotOpen1824,
      `${expectation.probe} rethrows 1824 cross-probe (identical object)`,
    );
  }
  // The run-7 dotted packet likewise rethrows the IDENTICAL object through every probe outside
  // the six evidence keys (generic fallback included).
  for (const expectation of Object.values(PROBE_EXPECTATIONS)) {
    if (
      expectation.probe === "fkMissing" ||
      expectation.probe === "fkUnicodeVariant" ||
      expectation.probe === "fkUnicodeVariantSetting0Dotted" ||
      expectation.probe === "fkUnicodeVariantSetting0SigmaFinal" ||
      expectation.probe === "fkUnicodeVariantSetting0SigmaNormal" ||
      expectation.probe === "fkVariantSetting0"
    ) {
      continue;
    }
    assert.throws(
      () => probeRefusal(run7Dotted1824, expectation),
      (thrown: unknown) => thrown === run7Dotted1824,
      `${expectation.probe} rethrows the run-7 dotted 1824 packet cross-probe (identical object)`,
    );
  }
  // 1146 (NOT added to any set — default identity-preserving rethrow), unknown 9999,
  // plausible-unlisted 1300, and documented non-outcomes (authorization 1044/1045/1142/1227,
  // parse 1064, fixture collisions 1050/1049/1007) rethrow the IDENTICAL object through
  // fkMissing.
  for (const packet of [
    serverRefusal("Table 'idm_auth.no_such_table' doesn't exist", 1146, "42S02"),
    serverRefusal("Unknown error 9999 (synthetic unknown strict packet)", 9999, "HY000"),
    serverRefusal("Invalid utf8mb4 character string (plausible but unlisted)", 1300, "HY000"),
    serverRefusal("Access denied for user 'x'@'%'", 1045, "28000"),
    serverRefusal("Access denied for user 'x'@'%' to database 'idm_auth'", 1044, "42000"),
    serverRefusal("You have an error in your SQL syntax; check the manual", 1064, "42000"),
    serverRefusal("REFERENCES command denied to user 'x'@'%' for table 'idm_auth'", 1142, "42000"),
    serverRefusal(
      "Access denied; you need (at least one of) the CREATE privilege(s) for this operation",
      1227,
      "42000",
    ),
    serverRefusal("Table 'idm_fk.fk_missing' already exists", 1050, "42S01"),
    serverRefusal("Unknown database 'idm_auth'", 1049, "42000"),
    serverRefusal("Can't create database 'idm_auth'; database exists", 1007, "HY000"),
  ]) {
    assert.throws(
      () => probeRefusal(packet, fkMissing),
      (thrown: unknown) => thrown === packet,
      `errno ${(packet as { errno: number }).errno} rethrows the IDENTICAL object through fkMissing (default rethrow)`,
    );
  }
  // The packets in NO whitelist set anywhere (1146, 9999, 1300, authorization/parse) rethrow the
  // IDENTICAL object through EVERY path. (1050/1007/1049 are established at their own probes —
  // mix/b/b2/variantTarget — pinned cross-probe in the established-matrices test.)
  for (const packet of [
    serverRefusal("Table 'idm_auth.no_such_table' doesn't exist", 1146, "42S02"),
    serverRefusal("Unknown error 9999 (synthetic unknown strict packet)", 9999, "HY000"),
    serverRefusal("Invalid utf8mb4 character string (plausible but unlisted)", 1300, "HY000"),
    serverRefusal("Access denied for user 'x'@'%'", 1045, "28000"),
    serverRefusal("Access denied for user 'x'@'%' to database 'idm_auth'", 1044, "42000"),
    serverRefusal("You have an error in your SQL syntax; check the manual", 1064, "42000"),
    serverRefusal("REFERENCES command denied to user 'x'@'%' for table 'idm_auth'", 1142, "42000"),
    serverRefusal(
      "Access denied; you need (at least one of) the CREATE privilege(s) for this operation",
      1227,
      "42000",
    ),
  ]) {
    for (const expectation of Object.values(PROBE_EXPECTATIONS)) {
      assert.throws(
        () => probeRefusal(packet, expectation),
        (thrown: unknown) => thrown === packet,
        `${expectation.probe} rethrows errno ${(packet as { errno: number }).errno} AS-IS (in no whitelist set anywhere)`,
      );
    }
  }
  // The generic pending branch is RETAINED but unused by any native probe: wrapper semantics are
  // pinned only synthetically (no native probe may currently use it).
  assert.deepEqual(
    Object.values(PROBE_EXPECTATIONS)
      .filter((expectation) => expectation.pendingErrnos.length > 0)
      .map((expectation) => expectation.probe),
    [],
    "pendingParentTriage is empty — no native probe uses the generic pending branch",
  );
  const syntheticPending = {
    allowedErrnos: [],
    observedErrnos: [],
    outcome: "refusal",
    pendingErrnos: [4242],
    probe: "syntheticPendingMechanism",
    rejectedErrnos: [],
  } satisfies ProbeExpectation;
  const packet4242 = serverRefusal("synthetic pending candidate", 4242, "HY000");
  assert.throws(
    () => probeRefusal(packet4242, syntheticPending),
    (thrown: unknown) =>
      thrown instanceof Error &&
      thrown !== packet4242 &&
      /parent triage/.test(thrown.message) &&
      /not approved for insertion/.test(thrown.message) &&
      (thrown as { cause?: unknown }).cause === packet4242,
    "generic pending wrapper semantics retained synthetically only",
  );
});

test("PD-09 amendment (turns 30/36/38/42/44): record-only observed sets are per-probe — fkUnicodeVariant, fkVariantSetting0, fkUnicodeVariantSetting0SigmaFinal, fkUnicodeVariantSetting0SigmaNormal and fkUnicodeVariantSetting0Dotted observe 1824, the generic fkUnicodeVariantSetting0 fallback and unicodeSetting0Name stay empty with default rethrow", () => {
  // Outcome modeling: the record-only probes allow success (recorded by the caller) AND refusal —
  // no mandatory refusal. The generic fkUnicodeVariantSetting0 fallback (every setting-0 Unicode
  // variant identity except the three specifically routed ones) and unicodeSetting0Name keep EMPTY
  // observedErrnos (every strict error rethrows as-is for parent manual classification);
  // fkUnicodeVariant observes 1824 from discovery run 3 (sigma/ος, settings 1/2), fkVariantSetting0
  // observes 1824 from setting-0 run 4 (stored IDM_Auth.P, variant idm_auth.p),
  // fkUnicodeVariantSetting0SigmaFinal observes 1824 from setting-0 run 5 (exact ΟΣ→ος idm_sigma
  // identity), fkUnicodeVariantSetting0SigmaNormal observes 1824 from setting-0 run 6 (exact
  // ΟΣ→οσ idm_sigma identity) and fkUnicodeVariantSetting0Dotted observes 1824 from setting-0
  // run 7 (exact İ→i+U+0307 idm_dotted identity) — all rethrow everything else.
  for (const probe of ["fkUnicodeVariantSetting0", "unicodeSetting0Name"] as const) {
    assert.equal(PROBE_EXPECTATIONS[probe].outcome, "any", `${probe} is record-only`);
    assert.deepEqual(
      PROBE_EXPECTATIONS[probe].observedErrnos,
      [],
      `${probe} keeps an empty observed set (default rethrow)`,
    );
    assert.deepEqual(
      PROBE_EXPECTATIONS[probe].pendingErrnos,
      [],
      `${probe} has no pending candidates`,
    );
  }
  assert.equal(
    PROBE_EXPECTATIONS.fkUnicodeVariant.outcome,
    "any",
    "fkUnicodeVariant is record-only",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkUnicodeVariant.observedErrnos,
    [ER_FK_CANNOT_OPEN_PARENT],
    "fkUnicodeVariant observes 1824 (discovery run 3 sigma/ος, settings 1/2) — refusal NOT mandatory",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkUnicodeVariant.pendingErrnos,
    [],
    "fkUnicodeVariant has no pending candidates",
  );
  assert.equal(
    PROBE_EXPECTATIONS.fkVariantSetting0.outcome,
    "any",
    "fkVariantSetting0 is record-only",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkVariantSetting0.observedErrnos,
    [ER_FK_CANNOT_OPEN_PARENT],
    "fkVariantSetting0 observes 1824 (setting-0 run 4: stored IDM_Auth.P, variant idm_auth.p) — refusal NOT mandatory",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkVariantSetting0.pendingErrnos,
    [],
    "fkVariantSetting0 has no pending candidates",
  );
  assert.equal(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaFinal.outcome,
    "any",
    "fkUnicodeVariantSetting0SigmaFinal is record-only",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaFinal.observedErrnos,
    [ER_FK_CANNOT_OPEN_PARENT],
    "fkUnicodeVariantSetting0SigmaFinal observes 1824 (setting-0 run 5, exact ΟΣ→ος idm_sigma identity only) — refusal NOT mandatory",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaFinal.allowedErrnos,
    [],
    "fkUnicodeVariantSetting0SigmaFinal has no allowed errnos",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaFinal.pendingErrnos,
    [],
    "fkUnicodeVariantSetting0SigmaFinal has no pending candidates",
  );
  assert.equal(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaNormal.outcome,
    "any",
    "fkUnicodeVariantSetting0SigmaNormal is record-only",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaNormal.observedErrnos,
    [ER_FK_CANNOT_OPEN_PARENT],
    "fkUnicodeVariantSetting0SigmaNormal observes 1824 (setting-0 run 6, exact ΟΣ→οσ idm_sigma identity) — refusal NOT mandatory",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaNormal.allowedErrnos,
    [],
    "fkUnicodeVariantSetting0SigmaNormal has no allowed errnos",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaNormal.pendingErrnos,
    [],
    "fkUnicodeVariantSetting0SigmaNormal has no pending candidates",
  );
  assert.equal(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0Dotted.outcome,
    "any",
    "fkUnicodeVariantSetting0Dotted is record-only",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0Dotted.observedErrnos,
    [ER_FK_CANNOT_OPEN_PARENT],
    "fkUnicodeVariantSetting0Dotted observes 1824 (setting-0 run 7, exact İ→i+U+0307 idm_dotted identity) — refusal NOT mandatory",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0Dotted.allowedErrnos,
    [],
    "fkUnicodeVariantSetting0Dotted has no allowed errnos",
  );
  assert.deepEqual(
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0Dotted.pendingErrnos,
    [],
    "fkUnicodeVariantSetting0Dotted has no pending candidates",
  );
  assert.equal(PROBE_EXPECTATIONS.fkMissing.outcome, "refusal");
  assert.deepEqual(
    Object.values(PROBE_EXPECTATIONS)
      .filter((expectation) => expectation.pendingErrnos.length > 0)
      .map((expectation) => ({
        pendingErrnos: expectation.pendingErrnos,
        probe: expectation.probe,
      })),
    [],
    "pendingParentTriage is empty — no native probe uses the generic pending branch (turn 27 triage: fkMissing's 1824 moved to allowedErrnos)",
  );
  // fkUnicodeVariantSetting0 and unicodeSetting0Name keep EMPTY observed sets: every strict
  // packet — established, unlisted, and other cross-probe errnos (1824, 1146, 9999, 1300),
  // documented non-outcomes (1045/1064/1227), fixture collisions (1050) — rethrows the identical
  // object (default rethrow for parent manual classification). fkUnicodeVariantSetting0 must NOT
  // inherit the settings-1/2 fkUnicodeVariant 1824 evidence.
  for (const expectation of [
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0,
    PROBE_EXPECTATIONS.unicodeSetting0Name,
  ]) {
    for (const packet of [
      serverRefusal("Table 'IDM_AUTH.P' doesn't exist", 1146, "42S02"),
      serverRefusal("Failed to open the referenced table 'IDM_AUTH.P'", 1824, "HY000"),
      serverRefusal("Invalid utf8mb4 character string (plausible but unlisted)", 1300, "HY000"),
      serverRefusal("Unknown error 9999 (synthetic unknown strict packet)", 9999, "HY000"),
      serverRefusal("Access denied for user 'x'@'%'", 1045, "28000"),
      serverRefusal("You have an error in your SQL syntax; check the manual", 1064, "42000"),
      serverRefusal(
        "Access denied; you need (at least one of) the CREATE privilege(s) for this operation",
        1227,
        "42000",
      ),
      serverRefusal("Table 'idm_fk.fk_variant' already exists", 1050, "42S01"),
    ]) {
      assert.throws(
        () => probeRefusal(packet, expectation),
        (thrown: unknown) => thrown === packet,
        `${expectation.probe} rethrows errno ${(packet as { errno: number }).errno} AS-IS (empty observedErrnos: parent manual classification)`,
      );
    }
  }
  // fkUnicodeVariant returns observed evidence for 1824 (pinned in the triage test above) but
  // rethrows 1146, 9999, 1300, auth/parse and fixture packets identically.
  const sigma1824 = serverRefusal(
    "Failed to open the referenced table 'ος'",
    ER_FK_CANNOT_OPEN_PARENT,
    "HY000",
  );
  assert.deepEqual(probeRefusal(sigma1824, PROBE_EXPECTATIONS.fkUnicodeVariant), {
    errno: ER_FK_CANNOT_OPEN_PARENT,
    message: "Failed to open the referenced table 'ος'",
    sqlState: "HY000",
  });
  for (const packet of [
    serverRefusal("Table 'IDM_AUTH.P' doesn't exist", 1146, "42S02"),
    serverRefusal("Unknown error 9999 (synthetic unknown strict packet)", 9999, "HY000"),
    serverRefusal("Invalid utf8mb4 character string (plausible but unlisted)", 1300, "HY000"),
    serverRefusal("Access denied for user 'x'@'%'", 1045, "28000"),
    serverRefusal("You have an error in your SQL syntax; check the manual", 1064, "42000"),
    serverRefusal(
      "Access denied; you need (at least one of) the CREATE privilege(s) for this operation",
      1227,
      "42000",
    ),
    serverRefusal("Table 'idm_fk.fk_variant' already exists", 1050, "42S01"),
  ]) {
    assert.throws(
      () => probeRefusal(packet, PROBE_EXPECTATIONS.fkUnicodeVariant),
      (thrown: unknown) => thrown === packet,
      `fkUnicodeVariant rethrows errno ${(packet as { errno: number }).errno} identically (only 1824 is observed)`,
    );
  }
  // fkVariantSetting0 returns observed evidence for 1824 (pinned in the triage test above) but
  // rethrows 1146, 9999, 1300, auth/parse and fixture packets identically — the run-4 evidence is
  // LIMITED to that probe's own setting-0 packet.
  for (const packet of [
    serverRefusal("Table 'IDM_AUTH.P' doesn't exist", 1146, "42S02"),
    serverRefusal("Unknown error 9999 (synthetic unknown strict packet)", 9999, "HY000"),
    serverRefusal("Invalid utf8mb4 character string (plausible but unlisted)", 1300, "HY000"),
    serverRefusal("Access denied for user 'x'@'%'", 1045, "28000"),
    serverRefusal("You have an error in your SQL syntax; check the manual", 1064, "42000"),
    serverRefusal(
      "Access denied; you need (at least one of) the CREATE privilege(s) for this operation",
      1227,
      "42000",
    ),
    serverRefusal("Table 'idm_fk.fk_variant' already exists", 1050, "42S01"),
  ]) {
    assert.throws(
      () => probeRefusal(packet, PROBE_EXPECTATIONS.fkVariantSetting0),
      (thrown: unknown) => thrown === packet,
      `fkVariantSetting0 rethrows errno ${(packet as { errno: number }).errno} identically (only 1824 is observed)`,
    );
  }
  // fkUnicodeVariantSetting0SigmaFinal returns observed evidence for 1824 (pinned in the triage
  // test above) but rethrows 1146, 9999, 1300, auth/parse and fixture packets identically — the
  // run-5 evidence is LIMITED to that probe's exact ΟΣ→ος idm_sigma identity.
  for (const packet of [
    serverRefusal("Table 'IDM_AUTH.P' doesn't exist", 1146, "42S02"),
    serverRefusal("Unknown error 9999 (synthetic unknown strict packet)", 9999, "HY000"),
    serverRefusal("Invalid utf8mb4 character string (plausible but unlisted)", 1300, "HY000"),
    serverRefusal("Access denied for user 'x'@'%'", 1045, "28000"),
    serverRefusal("You have an error in your SQL syntax; check the manual", 1064, "42000"),
    serverRefusal(
      "Access denied; you need (at least one of) the CREATE privilege(s) for this operation",
      1227,
      "42000",
    ),
    serverRefusal("Table 'idm_fk.fk_variant' already exists", 1050, "42S01"),
  ]) {
    assert.throws(
      () => probeRefusal(packet, PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaFinal),
      (thrown: unknown) => thrown === packet,
      `fkUnicodeVariantSetting0SigmaFinal rethrows errno ${(packet as { errno: number }).errno} identically (only 1824 is observed)`,
    );
  }
  // fkUnicodeVariantSetting0SigmaNormal returns observed evidence for 1824 (pinned in the triage
  // test above) but rethrows 1146, 9999, 1300, auth/parse and fixture packets identically — the
  // run-6 evidence is LIMITED to that probe's exact ΟΣ→οσ idm_sigma identity.
  for (const packet of [
    serverRefusal("Table 'IDM_AUTH.P' doesn't exist", 1146, "42S02"),
    serverRefusal("Unknown error 9999 (synthetic unknown strict packet)", 9999, "HY000"),
    serverRefusal("Invalid utf8mb4 character string (plausible but unlisted)", 1300, "HY000"),
    serverRefusal("Access denied for user 'x'@'%'", 1045, "28000"),
    serverRefusal("You have an error in your SQL syntax; check the manual", 1064, "42000"),
    serverRefusal(
      "Access denied; you need (at least one of) the CREATE privilege(s) for this operation",
      1227,
      "42000",
    ),
    serverRefusal("Table 'idm_fk.fk_variant' already exists", 1050, "42S01"),
  ]) {
    assert.throws(
      () => probeRefusal(packet, PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaNormal),
      (thrown: unknown) => thrown === packet,
      `fkUnicodeVariantSetting0SigmaNormal rethrows errno ${(packet as { errno: number }).errno} identically (only 1824 is observed)`,
    );
  }
  // fkUnicodeVariantSetting0Dotted returns observed evidence for 1824 (pinned in the triage test
  // above) but rethrows every other strict packet identically: 1146/9999/1300, documented
  // non-outcomes (1044/1045/1142/1227/1064), the fixture collision 1050, and default-unlisted
  // 1049/1007 — the run-7 evidence is LIMITED to that probe's exact İ→i+U+0307 idm_dotted identity.
  for (const packet of [
    serverRefusal("Table 'IDM_AUTH.P' doesn't exist", 1146, "42S02"),
    serverRefusal("Unknown error 9999 (synthetic unknown strict packet)", 9999, "HY000"),
    serverRefusal("Invalid utf8mb4 character string (plausible but unlisted)", 1300, "HY000"),
    serverRefusal("Access denied for user 'x'@'%' to database 'idm_auth'", 1044, "42000"),
    serverRefusal("Access denied for user 'x'@'%'", 1045, "28000"),
    serverRefusal("REFERENCES command denied to user 'x'@'%' for table 'idm_auth'", 1142, "42000"),
    serverRefusal(
      "Access denied; you need (at least one of) the CREATE privilege(s) for this operation",
      1227,
      "42000",
    ),
    serverRefusal("You have an error in your SQL syntax; check the manual", 1064, "42000"),
    serverRefusal("Table 'idm_fk.fk_variant' already exists", 1050, "42S01"),
    serverRefusal("Unknown database 'idm_dotted'", 1049, "42000"),
    serverRefusal("Can't create database 'idm_dotted'; database exists", 1007, "HY000"),
  ]) {
    assert.throws(
      () => probeRefusal(packet, PROBE_EXPECTATIONS.fkUnicodeVariantSetting0Dotted),
      (thrown: unknown) => thrown === packet,
      `fkUnicodeVariantSetting0Dotted rethrows errno ${(packet as { errno: number }).errno} identically (only 1824 is observed)`,
    );
  }
  // The observedErrnos MECHANISM is a per-probe whitelist: a synthetic expectation whose
  // observedErrnos lists 1146 returns evidence for 1146 only and rethrows 1824 — positive
  // controls pass only for their own probe's set.
  const missing1146 = serverRefusal("Table 'IDM_AUTH.P' doesn't exist", 1146, "42S02");
  const cannotOpen1824 = serverRefusal(
    "Failed to open the referenced table 'IDM_AUTH.P'",
    1824,
    "HY000",
  );
  const synthetic = {
    allowedErrnos: [],
    observedErrnos: [1146],
    outcome: "any",
    pendingErrnos: [],
    probe: "syntheticObservedMechanism",
    rejectedErrnos: [],
  } satisfies ProbeExpectation;
  assert.deepEqual(probeRefusal(missing1146, synthetic), {
    errno: 1146,
    message: "Table 'IDM_AUTH.P' doesn't exist",
    sqlState: "42S02",
  });
  assert.throws(
    () => probeRefusal(cannotOpen1824, synthetic),
    (thrown: unknown) => thrown === cannotOpen1824,
    "an errno outside the synthetic observedErrnos rethrows as-is",
  );
});

test("turns 38/42/44: unicodeVariantProbeExpectation routes by exact identity, never loop indices", () => {
  // Settings 1/2 keep the existing fkUnicodeVariant expectation for EVERY identity (its 1824
  // evidence is the discovery run 3 sigma/ος cases there) — including the dotted İ/i+U+0307
  // identity, which routes to fkUnicodeVariant (not Dotted) at settings 1/2.
  for (const setting of [1, 2]) {
    assert.equal(
      unicodeVariantProbeExpectation({
        created: "ΟΣ",
        database: "idm_sigma",
        setting,
        storedName: "ΟΣ",
        variantName: "ος",
      }),
      PROBE_EXPECTATIONS.fkUnicodeVariant,
      `setting ${setting} keeps fkUnicodeVariant for the ΟΣ→ος identity`,
    );
    assert.equal(
      unicodeVariantProbeExpectation({
        created: "İ",
        database: "idm_dotted",
        setting,
        storedName: "İ",
        variantName: "i\u0307",
      }),
      PROBE_EXPECTATIONS.fkUnicodeVariant,
      `setting ${setting} keeps fkUnicodeVariant for the İ/i-dot identity`,
    );
  }
  // Setting 0: the three run-proven identities route to their own expectations — run 5 (created/
  // stored ΟΣ U+039F U+03A3, database idm_sigma, variant final sigma ος U+03BF U+03C2) to
  // SigmaFinal, run 6 (same created/stored/database, variant normal sigma οσ U+03BF U+03C3) to
  // SigmaNormal, run 7 (created/stored İ U+0130, database idm_dotted, variant i + COMBINING DOT
  // ABOVE U+0069 U+0307) to Dotted.
  assert.equal(
    unicodeVariantProbeExpectation({
      created: "ΟΣ",
      database: "idm_sigma",
      setting: 0,
      storedName: "ΟΣ",
      variantName: "ος",
    }),
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaFinal,
    "setting 0 routes the exact run-5 ΟΣ→ος idm_sigma identity to SigmaFinal",
  );
  assert.equal(
    unicodeVariantProbeExpectation({
      created: "ΟΣ",
      database: "idm_sigma",
      setting: 0,
      storedName: "ΟΣ",
      variantName: "οσ",
    }),
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaNormal,
    "setting 0 routes the exact run-6 ΟΣ→οσ idm_sigma identity to SigmaNormal",
  );
  assert.equal(
    unicodeVariantProbeExpectation({
      created: "İ",
      database: "idm_dotted",
      setting: 0,
      storedName: "İ",
      variantName: "i\u0307",
    }),
    PROBE_EXPECTATIONS.fkUnicodeVariantSetting0Dotted,
    "setting 0 routes the exact run-7 İ→i+U+0307 idm_dotted identity to Dotted",
  );
  // Every other setting-0 identity gets the generic EMPTY fallback: wrong created/stored/database
  // spellings (mirrored for the sigma and dotted identities), i without U+0307, precomposed
  // lookalikes, i+U+0337, extra codepoints/control bytes, cross-database variants and unknown
  // identities.
  const fallbackIdentities = [
    { created: "ΟΣ", database: "idm_sigma", setting: 0, storedName: "οσ", variantName: "ος" },
    { created: "ΟΣ", database: "idm_other", setting: 0, storedName: "ΟΣ", variantName: "ος" },
    { created: "οσ", database: "idm_sigma", setting: 0, storedName: "ΟΣ", variantName: "ος" },
    { created: "ΟΣ", database: "idm_sigma", setting: 0, storedName: "ος", variantName: "οσ" },
    { created: "ΟΣ", database: "idm_other", setting: 0, storedName: "ΟΣ", variantName: "οσ" },
    { created: "οσ", database: "idm_sigma", setting: 0, storedName: "ΟΣ", variantName: "οσ" },
    {
      created: "i\u0307",
      database: "idm_dotted",
      setting: 0,
      storedName: "İ",
      variantName: "i\u0307",
    },
    {
      created: "İ",
      database: "idm_dotted",
      setting: 0,
      storedName: "i\u0307",
      variantName: "i\u0307",
    },
    { created: "İ", database: "idm_other", setting: 0, storedName: "İ", variantName: "i\u0307" },
    { created: "İ", database: "idm_dotted", setting: 0, storedName: "İ", variantName: "i" },
    { created: "İ", database: "idm_dotted", setting: 0, storedName: "İ", variantName: "İ" },
    { created: "İ", database: "idm_dotted", setting: 0, storedName: "İ", variantName: "ï" },
    { created: "İ", database: "idm_dotted", setting: 0, storedName: "İ", variantName: "i\u0337" },
    {
      created: "İ",
      database: "idm_dotted",
      setting: 0,
      storedName: "İ",
      variantName: "i\u0307\u0301",
    },
    {
      created: "İ",
      database: "idm_dotted",
      setting: 0,
      storedName: "İ",
      variantName: "i\u0307\u0001",
    },
    { created: "İ", database: "idm_sigma", setting: 0, storedName: "İ", variantName: "i\u0307" },
    { created: "ΟΣ", database: "idm_dotted", setting: 0, storedName: "ΟΣ", variantName: "ος" },
    { created: "ΟΣ", database: "idm_dotted", setting: 0, storedName: "ΟΣ", variantName: "οσ" },
    { created: "ΟΣ", database: "idm_sigma", setting: 0, storedName: "ΟΣ", variantName: "Ω" },
  ];
  for (const identity of fallbackIdentities) {
    assert.equal(
      unicodeVariantProbeExpectation(identity),
      PROBE_EXPECTATIONS.fkUnicodeVariantSetting0,
      `setting 0 identity ${JSON.stringify(identity)} uses the generic EMPTY fallback`,
    );
  }
  // The generic fallback stays completely empty; all three routed expectations observe only 1824
  // with empty allowed/pending sets.
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0.allowedErrnos, []);
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0.observedErrnos, []);
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0.pendingErrnos, []);
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaFinal.allowedErrnos, []);
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaFinal.observedErrnos, [
    ER_FK_CANNOT_OPEN_PARENT,
  ]);
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaFinal.pendingErrnos, []);
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaNormal.allowedErrnos, []);
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaNormal.observedErrnos, [
    ER_FK_CANNOT_OPEN_PARENT,
  ]);
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaNormal.pendingErrnos, []);
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0Dotted.allowedErrnos, []);
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0Dotted.observedErrnos, [
    ER_FK_CANNOT_OPEN_PARENT,
  ]);
  assert.deepEqual(PROBE_EXPECTATIONS.fkUnicodeVariantSetting0Dotted.pendingErrnos, []);
});

test("turn 30: errorSnapshot is non-throwing, JSON-safe and bounded; attachErrorSnapshot preserves phase markers", () => {
  // Missing fields: a plain Error snapshots only its message.
  assert.deepEqual(errorSnapshot(new Error("plain failure")), { message: "plain failure" });
  // mysql2-style packet fields are captured (run-3 shape: errno/sqlState/sqlMessage/code/sql).
  const packet = Object.assign(new Error("Failed to open the referenced table 'ος'"), {
    code: "ER_FK_CANNOT_OPEN_PARENT",
    errno: ER_FK_CANNOT_OPEN_PARENT,
    sql: "CREATE TABLE `idm_fk`.`fk_idm_sigma_v1` ... REFERENCES `idm_sigma`.`ος` (a))",
    sqlMessage: "Failed to open the referenced table 'ος'",
    sqlState: "HY000",
  });
  const packetSnapshot = errorSnapshot(packet);
  assert.equal(packetSnapshot.errno, ER_FK_CANNOT_OPEN_PARENT);
  assert.equal(packetSnapshot.sqlState, "HY000");
  assert.equal(packetSnapshot.sqlMessage, "Failed to open the referenced table 'ος'");
  assert.equal(packetSnapshot.code, "ER_FK_CANNOT_OPEN_PARENT");
  assert.equal(packetSnapshot.message, "Failed to open the referenced table 'ος'");
  assert.equal(typeof packetSnapshot.sql, "string");
  // Circular cause: bounded by depth; JSON.stringify must not throw or mask anything.
  const circular = new Error("circular") as Error & { cause?: unknown };
  circular.cause = circular;
  const circularSnapshot = errorSnapshot(circular);
  assert.doesNotThrow(() => JSON.stringify(circularSnapshot));
  assert.equal(circularSnapshot.message, "circular");
  // Bigint: JSON.stringify throws on bigint — the snapshot converts it to a string.
  const withBigint = Object.assign(new Error("big"), { errno: 1824n });
  const bigintSnapshot = errorSnapshot(withBigint);
  assert.equal(typeof bigintSnapshot.errno, "string");
  assert.doesNotThrow(() => JSON.stringify(bigintSnapshot));
  // Bounded strings: a very long message is truncated.
  const longSnapshot = errorSnapshot(new Error("x".repeat(10000)));
  const longMessage = longSnapshot.message as string;
  assert.ok(longMessage.length < 10000, "long messages are truncated");
  // Bounded arrays: a cause holding a long array is length-limited.
  const withArray = new Error("arr") as Error & { cause?: unknown };
  withArray.cause = { items: Array.from({ length: 100 }, (_, index) => index) };
  const arrayCause = errorSnapshot(withArray).cause as { items: unknown[] };
  assert.ok(arrayCause.items.length <= 8, "arrays are length-bounded");
  // Throwing getter: the snapshot never throws and falls back safely.
  const evil = Object.defineProperty(new Error("evil"), "errno", {
    get() {
      throw new Error("getter failure");
    },
  });
  assert.doesNotThrow(() => errorSnapshot(evil));
  assert.doesNotThrow(() => JSON.stringify(errorSnapshot(evil)));
  // Non-Error inputs.
  assert.deepEqual(errorSnapshot("string error"), { message: "string error" });
  assert.deepEqual(errorSnapshot(null), { message: "null" });
  // attachErrorSnapshot: keeps phase/current-iteration markers, attaches only the plain snapshot
  // (never the raw/circular error), and JSON.stringify(entry) cannot fail or mask the primary.
  const entry: Record<string, unknown> = { name: "ος", phase: "variant-2-fk" };
  attachErrorSnapshot(entry, circular);
  assert.equal(entry.phase, "variant-2-fk");
  assert.equal(entry.name, "ος");
  assert.notEqual(entry.error, circular);
  assert.equal((entry.error as Record<string, unknown>).message, "circular");
  assert.doesNotThrow(() => JSON.stringify(entry));
});

test("emitCleanupFailure keeps aggregate nested errors; the both-failure tail preserves the primary", async () => {
  // Review turn 20 item 3: String(AggregateError) flattens to the summary, so nested errors are
  // emitted separately as cleanupFailureErrors.
  const first = new Error("cleanup failed");
  const second = new Error("verification failed");
  const diagnostic: Record<string, unknown> = {};
  emitCleanupFailure(diagnostic, new AggregateError([first, second], "both failed"));
  assert.match(String(diagnostic["cleanupFailure"]), /both failed/);
  assert.deepEqual(diagnostic["cleanupFailureErrors"], [
    "Error: cleanup failed",
    "Error: verification failed",
  ]);
  const single: Record<string, unknown> = {};
  emitCleanupFailure(single, first);
  assert.equal(single["cleanupFailure"], "Error: cleanup failed");
  assert.ok(!("cleanupFailureErrors" in single), "no nested list for a plain failure");
  // Both-failure tail: the cleanup throws an aggregate AND a primary failure exists — the
  // primary is returned, emission is never suppressed, and the report emits the aggregate with
  // its nested errors separately.
  const primary = new Error("primary probe failure");
  const emitted: string[] = [];
  const reported: unknown[] = [];
  const tailDiagnostic: Record<string, unknown> = {};
  const returned = await finishExternalRun({
    cleanup: async () => {
      throw new AggregateError(
        [first, second],
        "cleanup and post-cleanup verification both failed",
      );
    },
    emit: () => emitted.push("diagnostic"),
    primary,
    report: (failure) => {
      reported.push(failure);
      emitCleanupFailure(tailDiagnostic, failure);
    },
  });
  assert.ok(returned === primary, "the primary failure wins");
  assert.deepEqual(emitted, ["diagnostic"], "emission is never suppressed");
  assert.equal(reported.length, 1);
  assert.ok(reported[0] instanceof AggregateError);
  assert.match(String(tailDiagnostic["cleanupFailure"]), /both failed/);
  assert.deepEqual(
    tailDiagnostic["cleanupFailureErrors"],
    ["Error: cleanup failed", "Error: verification failed"],
    "nested failures are emitted separately even when the primary wins",
  );
  // Without a primary, the aggregate itself is returned for the caller to rethrow.
  const returnedAlone = await finishExternalRun({
    cleanup: async () => {
      throw new AggregateError([first, second], "both failed");
    },
    emit: () => {},
    primary: undefined,
    report: () => {},
  });
  assert.ok(returnedAlone instanceof AggregateError);
});

test("verifyCleanupComplete proves run-created schemas are gone and preexisting remain", async () => {
  // Review turn 18 blocker 6: DROP IF EXISTS success alone proves neither direction.
  // Exact set equality passes.
  const clean = fakeClient({ existing: ["app", "keep"] });
  await verifyCleanupComplete(clean.client, ["app", "keep"]);
  assert.deepEqual(clean.statements, [SCHEMATA_READ], "the verification only reads");
  // A leaked run-created stored spelling — possibly folded differently than requested — throws.
  const leaked = fakeClient({ existing: ["app", "keep", "idm_fresh"] });
  await assert.rejects(
    verifyCleanupComplete(leaked.client, ["app", "keep"]),
    /leaked run-created schemas \["idm_fresh"\]/,
  );
  // A lost preexisting schema throws too.
  const lost = fakeClient({ existing: ["app"] });
  await assert.rejects(
    verifyCleanupComplete(lost.client, ["app", "keep"]),
    /lost preexisting schemas \["keep"\]/,
  );
});

test("a refused create is not tracked, and a failed cleanup stays armed for a retry", async () => {
  const refusing = fakeClient({ failOn: ["CREATE DATABASE `idm_sigma`"] });
  const tracker = externalModeCleanup();
  tracker.arm();
  await assert.rejects(tracker.wrap(refusing.client).query("CREATE DATABASE `idm_sigma`"));
  assert.deepEqual(tracker.createdDatabases, []);
  assert.deepEqual(tracker.ambiguousStatements, [], "a demonstrated refusal is not ambiguous");
  assert.deepEqual(await tracker.cleanup(refusing.client), []);
  assert.deepEqual(
    refusing.statements,
    ["CREATE DATABASE `idm_sigma`"],
    "a refused create issues no DROP",
  );
  // A cleanup that fails midway stays armed: the retry finishes the remaining drops, and
  // DROP IF EXISTS makes re-dropping the already-dropped one a harmless no-op.
  const flaky = fakeClient({ failOn: ["DROP DATABASE IF EXISTS `idm_b`"] });
  const retry = externalModeCleanup();
  retry.arm();
  retry.track("CREATE DATABASE `idm_a`");
  retry.track("CREATE DATABASE `idm_b`");
  await assert.rejects(retry.cleanup(flaky.client), /server refused/);
  assert.equal(retry.armed, true, "a failed cleanup stays armed");
  const recovered = fakeClient();
  assert.deepEqual(await retry.cleanup(recovered.client), ["idm_a", "idm_b"]);
  assert.equal(retry.armed, false);
});

test("finishExternalRun always emits diagnostics and preserves the primary failure", async () => {
  const primary = new Error("primary probe failure");
  const cleanupFailure = new Error("cleanup failure");
  // Cleanup-only failure: the diagnostics are STILL emitted, the failure is reported, and the
  // cleanup failure is returned for the caller to rethrow (the run must not look green).
  const emitted: string[] = [];
  const reported: unknown[] = [];
  const returned = await finishExternalRun({
    cleanup: async () => {
      throw cleanupFailure;
    },
    emit: () => emitted.push("diagnostic"),
    primary: undefined,
    report: (failure) => reported.push(failure),
  });
  assert.ok(returned === cleanupFailure, "the cleanup failure is returned");
  assert.deepEqual(emitted, ["diagnostic"], "a cleanup-only failure never suppresses emission");
  assert.ok(
    reported.length === 1 && reported[0] === cleanupFailure,
    "the cleanup failure is reported",
  );
  // Primary failure + cleanup failure: the primary is returned, the cleanup failure reported,
  // and the diagnostics still emitted.
  emitted.length = 0;
  reported.length = 0;
  const both = await finishExternalRun({
    cleanup: async () => {
      throw cleanupFailure;
    },
    emit: () => emitted.push("diagnostic"),
    primary,
    report: (failure) => reported.push(failure),
  });
  assert.ok(both === primary, "the primary failure wins");
  assert.deepEqual(emitted, ["diagnostic"]);
  assert.ok(
    reported.length === 1 && reported[0] === cleanupFailure,
    "the cleanup failure is reported alongside the primary",
  );
  // Primary failure + successful cleanup: the primary is returned and the diagnostics emitted.
  emitted.length = 0;
  const primaryOnly = await finishExternalRun({
    cleanup: async () => [],
    emit: () => emitted.push("diagnostic"),
    primary,
    report: () => assert.fail("nothing to report"),
  });
  assert.ok(primaryOnly === primary);
  assert.deepEqual(emitted, ["diagnostic"]);
  // Success: the diagnostics are emitted and nothing is returned.
  emitted.length = 0;
  assert.equal(
    await finishExternalRun({
      cleanup: async () => [],
      emit: () => emitted.push("diagnostic"),
      primary: undefined,
      report: () => assert.fail("nothing to report"),
    }),
    undefined,
  );
  assert.deepEqual(emitted, ["diagnostic"]);
});

test("the documented external URL is exactly what resolveServerConfig accepts", () => {
  // The MY-010158 unsupported-host remedy in externals-identity.native.test.ts names this exact
  // URL; the harness must accept it as an external server config.
  assert.deepEqual(resolveServerConfig({ UNCUTSQL_MYSQL_URL: "mysql://user@host" }), {
    kind: "external",
    url: "mysql://user@host",
  });
  // A database pathname is NOT accepted — the remedy must never name one (mysql://user@host/db
  // is invalid; only an empty or / pathname passes).
  assert.throws(
    () => resolveServerConfig({ UNCUTSQL_MYSQL_URL: "mysql://user@host/db" }),
    /UNCUTSQL_MYSQL_URL must be mysql:\/\/user\[:password\]@host\[:port\]/,
  );
  // The other modes are unchanged: unset is embedded, off skips with its reason.
  assert.deepEqual(resolveServerConfig({}), { kind: "embedded" });
  const off = resolveServerConfig({ UNCUTSQL_MYSQL: "off" });
  assert.equal(off.kind, "off");
  assert.match(off.kind === "off" ? off.reason : "", /UNCUTSQL_MYSQL=off/);
});
