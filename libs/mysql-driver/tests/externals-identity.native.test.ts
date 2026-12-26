// MYF-03 identity matrix: native definitions for the external-table checker under
// lower_case_table_names 0, 1 and 2 (ADR 0024 Decision 5, ADR 0065 Decision 10.4, ADR 0038,
// decision item 11 — fail-closed non-ASCII).
//
// Harness: each setting starts its OWN embedded cluster through the test-only initialization-args
// hook of libs/mysql/tests/native/server.ts, supplying --lower_case_table_names BOTH to datadir
// initialization (initializeArgs) and to server startup (args) — mysqld persists the setting into
// the datadir and refuses to start without it, so SET GLOBAL is not a substitute. Clusters run one
// at a time inside this file and are stopped in `finally`; parent runs native files serially, one
// process per file.
//
// Skip policy:
// - UNCUTSQL_MYSQL=off skips every test with the server's reason.
// - UNCUTSQL_MYSQL_URL (external server): PD-06 (parent decision, review turn 19) — external-URL
//   identity mode is only for a DEDICATED test server with an explicit no-concurrent-DDL
//   precondition and run-unique database identities; requireDedicatedExternalServer demands the
//   opt-in UNCUTSQL_MYSQL_EXTERNAL_DEDICATED=1 before anything runs and otherwise refuses with an
//   actionable message. Each test reads @@GLOBAL.lower_case_table_names at runtime, runs ONLY the
//   matching setting and explicitly skips the others. Cleanup is the state machine of
//   external-mode-cleanup.ts (pure-tested in external-mode-cleanup.test.ts): preflight refuses
//   name collisions with preexisting schemas before any creation; only SUCCESSFUL plain CREATE
//   DATABASE statements are tracked — IF NOT EXISTS, executable-comment, multi-statement and
//   unknown-outcome inputs are recorded ambiguous so the cleanup fails visibly; cleanup drops
//   exactly the tracked names, only after the setting matched — nonmatching skips and
//   identity-read failures issue zero DROPs — then verifyCleanupComplete re-reads SCHEMATA and
//   proves name-set consistency against the pre-run snapshot UNDER the PD-06 precondition (not
//   ownership on an unrestricted shared server), attempted even when the cleanup threw, with both
//   failures preserved; finishExternalRun preserves the primary failure while reporting a cleanup
//   failure. The documented remedy URL is exactly mysql://user@host (no database pathname: the
//   harness accepts only an empty or / pathname).
// - Embedded setting 0 on a case-insensitive host: mysqld reports MY-010158 and refuses to
//   start. ONLY that specific error skips, with a visible reason and an actionable
//   external-server message; arbitrary startup failures propagate.
//
// Oracle policy: target URL spelling, connection spelling (DATABASE()) and catalog spelling
// (INFORMATION_SCHEMA) are recorded INDEPENDENTLY — the catalog spelling is never manufactured
// from DATABASE(). Setting 0 compares spellings STRICTLY (exact identity); settings 1/2 compare
// ASCII names under the proven ASCII fold. The basic connection identity (DATABASE() +
// lower_case_table_names, one query, always first) is SPLIT from the catalog identity (the
// SCHEMATA spellings with the server-flagged current row). The approved static-before-catalog
// ordering (src/externals.ts): STATIC rejections — unqualified identities, ownership relation-
// equal to DATABASE()'s connection spelling, folded-duplicate identities, unsupported kinds —
// fail the check with ZERO catalog statements; only when the static pass finds nothing does the
// ownership pass read SCHEMATA (under the lock, before any TABLES read) to decide ownership
// against the catalog spelling or fail closed as unresolved; runs without externals issue no
// catalog statements, and the name-case rule still refuses before the lock and before any
// catalog read. Connection-database ownership is checked against BOTH actual spellings and fails closed when
// unresolved; no clearance rule infers distinctness from other catalog rows (review turn 17
// blocker 3 — the server's refusal of every fold-duplicate schema name is proven for ASCII pairs
// only). Schema-level proofs confirm natively, per setting: exactly one SCHEMATA row flagged
// current with the expected spelling (proof a); case-variant schema creation refused at settings
// 1/2 with errno 1007 (proof b — ASCII fold-duplicate schema evidence; the mix proof covers
// tables only); a NON-ASCII fold-alias pair (ÜDB then üdb) whose outcome is recorded either way
// as evidence for the future user-contract decision, since the fail-closed policy does not rely
// on it (proof b2); a distinct case-variant schema at setting 0 on case-sensitive servers (proof
// c); and a non-ASCII connection database at setting 2 whose catalog-spelling declaration is
// refused as owned (d1 — through a case-variant target connection so the oracle can tell whether
// the CATALOG-based ownership path or the static connection-spelling path actually fired, and
// recording "not proven" with evidence when the server makes the two spellings relation-equal or
// refuses the variant connection, review turn 18 blocker 5) while a genuinely distinct exact
// non-ASCII schema draws the dedicated unresolved-ownership refusal before TABLES (d2, in its own
// exact-target context so it is covered whatever d1's oracle decided) — the
// ownership-versus-exact-acceptance tension reported for a user-contract decision.
//
// Decision item 11 (fail-closed non-ASCII): the external relation is per-part — setting 0 exact;
// settings 1/2 proven ASCII folding for ASCII parts and EXACT matching for non-ASCII parts. Exact
// non-ASCII TABLE spellings in proven-distinct all-ASCII schemas are accepted (follow-ups use the
// actual stored spelling); a non-ASCII SCHEMA part at settings 1/2 fails closed on ownership —
// owned when relation-equal to a connection spelling, otherwise the dedicated unresolved refusal —
// while setting 0 keeps exact schema acceptance (review turn 17 blocker 3; the acceptance tension
// is reported for a user-contract decision). A zero-match
// declaration is an ordinary "is missing" ONLY when the declaration and candidate evidence rule
// non-ASCII aliasing out (no possibly-aliasing candidate row, or all-ASCII on both sides);
// otherwise it gets the dedicated truthful disjunction "is missing or has an unproven non-ASCII
// alias … cannot rule out", which never claims an alias exists. The server may still accept such
// aliases in SQL — its answers are recorded, not asserted consistent, for non-ASCII pairs; ASCII
// pairs keep the consistency assert.
//
// PD-09 amendment (parent design decision, review turn 23 — WHITELIST, not blacklist): every
// refusal-recording catch classifies through probeRefusal with the probe's contract
// (PROBE_EXPECTATIONS in external-mode-cleanup.ts, each set with its recorded evidence source) —
// a strict server packet proves packet shape only, never the probe outcome, and the DEFAULT for
// an unknown strict packet is rethrow AS-IS. Ordering: network/client/malformed packets and
// documented non-outcomes (each probe's rejected set: authorization 1044/1045/1142/1227, parse
// 1064, probe-specific fixture collisions) rethrow as-is first; allowedErrnos record established
// expected evidence; record-only « any » probes return evidence ONLY for their evidence-based
// observedErrnos — fkUnicodeVariant observes 1824 (discovery run 3 sigma/ος cases, settings 1/2:
// errno 1824 ER_FK_CANNOT_OPEN_PARENT, SQLSTATE HY000, message "Failed to open the referenced
// table 'ος'"), fkVariantSetting0 observes 1824 (setting-0 run 4: stored IDM_Auth.P, variant
// idm_auth.p, message "Failed to open the referenced table 'p'"), fkUnicodeVariantSetting0SigmaFinal
// observes 1824 (setting-0 run 5, exact ΟΣ→ος idm_sigma identity),
// fkUnicodeVariantSetting0SigmaNormal observes 1824 (setting-0 run 6, exact ΟΣ→οσ idm_sigma
// identity) and fkUnicodeVariantSetting0Dotted observes 1824 (setting-0 run 7, exact İ→i+U+0307
// idm_dotted identity) — all routed by unicodeVariantProbeExpectation — while the generic
// fkUnicodeVariantSetting0 fallback (every other setting-0 Unicode variant identity) and
// unicodeSetting0Name remain EMPTY, so their strict errors rethrow as-is for parent manual
// classification; success is still recorded without the classifier (no mandatory refusal);
// fkMissing is refusal-deterministic with its expected refusal now ESTABLISHED by discovery run
// 2 (settings 1/2: errno 1824 ER_FK_CANNOT_OPEN_PARENT, SQLSTATE HY000 — allowedErrnos [1824]);
// NO native probe uses the generic pendingErrnos branch, so diagnostic.pendingParentTriage is
// expected EMPTY unless a future explicitly approved probe is added. Positive controls (fkExact,
// fkExactUnicode, fkVariant at
// settings 1/2) expect success only. Parent reviews actual errno/SQLSTATE/message and probe
// semantics before changing any set; none is guessed here.
// Measurement: every context (labelled by `context`) aggregates its full broadReads array of
// {ms, rows} records into diagnostic.measurements BEFORE its connection closes;
// diagnostic.totalBroadReads is computed from those emitted records in the test's finally, which
// also emits so partial data survives failure. NO row-count or latency threshold is asserted
// anywhere; the only count assertions are behavioral proofs.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import mysql from "mysql2/promise";
import type { Connection } from "mysql2/promise";

import { migrationSource } from "@uncutsql/conformance";
import type { DatabaseExternals, DatabaseSchema, DatabaseTable } from "@uncutsql/core";
import { dialect, toDatabaseSchema } from "@uncutsql/mysql";
import {
  externalCluster,
  quoteName,
  resolveServerConfig,
  startEmbedded,
} from "@uncutsql/mysql/native-testing";
import type { Cluster } from "@uncutsql/mysql/native-testing";

import { ConnectionOpener } from "../src/connection-opener.ts";
import {
  connectionCatalogIdentityQuery,
  foldConnectionName,
  lowerCaseNamesMessage,
  openConnection,
  parseTarget,
  readConnectionCatalogIdentity,
  readConnectionIdentity,
  setUpSession,
} from "../src/connection.ts";
import type {
  MysqlConnection,
  MysqlConnectionIdentity,
  MysqlSession,
  MysqlSessionSettings,
  MysqlTarget,
} from "../src/connection.ts";
import { MysqlExecutionError } from "../src/error.ts";
import { externalMismatches, mysqlExternalCatalogQueries } from "../src/externals.ts";
import type { ExternalCheckOptions } from "../src/externals.ts";
import { applyMigrations, mysqlProfile } from "../src/index.ts";
import { externalCheckOptions } from "../src/profile.ts";
import {
  attachErrorSnapshot,
  emitCleanupFailure,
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
import type { ExternalModeCleanup, ProbeExpectation } from "./external-mode-cleanup.ts";

const BROAD_TABLES_READ = mysqlExternalCatalogQueries.tables();

/** The dedicated fail-closed diagnostic substring (decision item 11). */
const ALIAS = "unproven non-ASCII alias";

const config = resolveServerConfig(process.env);
const offSkip: string | false = config.kind === "off" ? config.reason : false;

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (statements) => toDatabaseSchema(statements)));

/** A declared external table parsed from a DECLARE EXTERNAL TABLE statement. */
const declared = (text: string): DatabaseTable => {
  const [table] = modelOf(text).externals?.tables ?? [];
  assert.ok(table !== undefined, text);
  return table;
};

/**
 * A hand-built declaration for names the grammar may not parse (the non-ASCII case pairs): the
 * column and key shapes come from a parsed ASCII placeholder, only the identity is swapped.
 */
const handTable = (schema: string, name: string): DatabaseTable => {
  const base = declared(
    `DECLARE EXTERNAL TABLE ${schema}.placeholder (a INT NOT NULL, PRIMARY KEY (a))`,
  );
  return { ...base, identity: { name, schema }, name };
};

/** A case-variant spelling of an ASCII name. */
const variant = (name: string): string =>
  name === name.toLowerCase() ? name.toUpperCase() : name.toLowerCase();

/** Whether a name part is pure ASCII (mirrors isAsciiPart in src/externals.ts). */
const isAsciiPart = (part: string): boolean =>
  [...part].every((character) => (character.codePointAt(0) ?? 0) <= 0x7f);

/**
 * The per-part external identity relation (mirrors externalPartsEqual in src/externals.ts):
 * setting 0 exact; settings 1/2 fold ALL-ASCII parts with the proven ASCII fold and keep any
 * part containing a non-ASCII character exact. Kept local so the native oracle can decide which
 * ownership path a server actually exercised (proof d1) without exporting driver internals.
 */
const relationEqual = (left: string, right: string, setting: number): boolean => {
  const key = (part: string): string =>
    setting === 0 || !isAsciiPart(part)
      ? part
      : part.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return key(left) === key(right);
};

/** The proven ASCII fold (ASCII letters only), mirroring the production relation for ASCII names. */
const asciiFold = (name: string): string =>
  name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** Whether a name is pure ASCII (code-point loop; no control-character regex). */
const isAscii = (name: string): boolean =>
  [...name].every((character) => (character.codePointAt(0) ?? 0) <= 0x7f);

/** Non-ASCII pairs: creation spelling, own database, and genuine non-ASCII variant spellings. */
const UNICODE_PAIRS = [
  { created: "ΟΣ", db: "idm_sigma", variants: ["ος", "οσ"] },
  { created: "İ", db: "idm_dotted", variants: ["i\u0307"] },
] as const;

type Rows = Record<string, unknown>[];

const rowsOf = async (client: Connection, sql: string): Promise<Rows> =>
  (await client.query(sql))[0] as Rows;

const quoteString = (value: string): string => `'${value.replaceAll("'", "''")}'`;

const withClient = async <A>(
  cluster: Cluster,
  database: string | undefined,
  body: (client: Connection) => Promise<A>,
  tracker?: ExternalModeCleanup,
): Promise<A> => {
  const client = await mysql.createConnection(cluster.connection(database));
  try {
    // In external-URL mode the tracker wraps the client so every successful CREATE DATABASE is
    // recorded for the cleanup; embedded mode passes no tracker and behaves exactly as before.
    return await body(tracker === undefined ? client : tracker.wrap(client));
  } finally {
    await client.end();
  }
};

/** The stored spelling of a created schema, found by ASCII-insensitive match (collation-agnostic). */
const storedSchema = async (client: Connection, created: string): Promise<string> => {
  const rows = await rowsOf(client, "SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA");
  const found = rows
    .map((row) => String(row["name"]))
    .find((name) => name.toLowerCase() === created.toLowerCase());
  assert.ok(found !== undefined, `no stored schema for ${created}`);
  return found;
};

/** The stored spelling of a created table, found by ASCII-insensitive match on both parts. */
const storedTable = async (
  client: Connection,
  createdDb: string,
  createdTable: string,
): Promise<{ readonly db: string; readonly name: string }> => {
  const rows = await rowsOf(
    client,
    "SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES",
  );
  const found = rows.find(
    (row) =>
      String(row["db"]).toLowerCase() === createdDb.toLowerCase() &&
      String(row["name"]).toLowerCase() === createdTable.toLowerCase(),
  );
  assert.ok(found !== undefined, `no stored table for ${createdDb}.${createdTable}`);
  return { db: String(found["db"]), name: String(found["name"]) };
};

/** The single stored table spelling of a database holding exactly one table (non-ASCII probes). */
const storedOnlyTable = async (
  client: Connection,
  db: string,
): Promise<{ readonly db: string; readonly name: string }> => {
  const rows = await rowsOf(
    client,
    `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ${quoteString(db)}`,
  );
  assert.equal(rows.length, 1, `expected exactly one table in ${db}`);
  return { db: String(rows[0]!["db"]), name: String(rows[0]!["name"]) };
};

interface BroadRead {
  readonly ms: number;
  readonly rows: number;
}

/** One context's broad-read records, aggregated into the scenario diagnostic before close. */
interface MeasureLog {
  readonly broadReads: readonly BroadRead[];
  readonly context: string;
}

interface Recorded {
  readonly broadReads: BroadRead[];
  readonly broadRows: Rows[];
  readonly statements: string[];
}

/** Wraps a real driver connection, recording every statement and each broad read with rows/ms. */
const wrapConnection = (
  connection: MysqlConnection,
  recorded: Recorded,
  tracker?: ExternalModeCleanup,
): MysqlConnection => ({
  close: () => connection.close(),
  destroy: () => connection.destroy(),
  query: async (sql: string) => {
    recorded.statements.push(sql);
    const broad = sql === BROAD_TABLES_READ;
    const started = broad ? performance.now() : 0;
    try {
      const rows = await connection.query(sql);
      // External-URL mode: a successful CREATE DATABASE (the migration's own DDL included) is
      // tracked for the cleanup, exactly like the raw client's creates.
      tracker?.track(sql);
      if (broad) {
        recorded.broadReads.push({
          ms: Math.round((performance.now() - started) * 1000) / 1000,
          rows: rows.length,
        });
        recorded.broadRows.push([...rows]);
      }
      return rows;
    } catch (error) {
      // Unknown execution outcome (review turn 18 blocker 3, strict packet since turn 19/20):
      // the connection may have failed AFTER the server applied a CREATE — record it ambiguous
      // unless the server demonstrably refused (strict packet: positive safe-integer errno,
      // valid five-character SQLSTATE, sqlMessage marker), so the cleanup fails visibly instead
      // of silently leaking. Embedded mode passes no tracker and behaves exactly as before.
      if (!isServerRefusal(error)) {
        tracker?.trackUnknown(sql);
      }
      throw error;
    }
  },
});

interface CheckContext {
  readonly identity: MysqlConnectionIdentity;
  readonly options: ExternalCheckOptions;
  readonly recorded: Recorded;
  readonly session: MysqlSession;
}

/**
 * Opens a real driver connection to `target`, sets the session up, reads the actual identity
 * (DATABASE() and @@GLOBAL.lower_case_table_names together) and builds the checker options from
 * it — the global setting read, not a test-supplied value, drives every check below. The
 * context's broad-read records are aggregated into `measurements` (labelled `label`) in the
 * finally, BEFORE the connection closes, so partial data survives a failing body.
 */
const withCheckContext = async <A>(
  target: string,
  label: string,
  measurements: MeasureLog[],
  body: (context: CheckContext) => Promise<A>,
): Promise<A> => {
  const connection = await Effect.runPromise(
    Effect.flatMap(parseTarget(target, {}), openConnection),
  );
  const recorded: Recorded = { broadReads: [], broadRows: [], statements: [] };
  const session = wrapConnection(connection, recorded);
  try {
    await Effect.runPromise(setUpSession(session));
    const identity = await Effect.runPromise(readConnectionIdentity(session));
    const options = externalCheckOptions(mysqlProfile, identity);
    assert.ok(options !== undefined, "mysqlProfile carries the externalTables capability");
    return await body({ identity, options, recorded, session });
  } finally {
    measurements.push({
      broadReads: recorded.broadReads.map((read) => ({ ...read })),
      context: label,
    });
    await connection.close();
  }
};

/** The checker's mismatch messages for one declaration, in report order. */
const mismatchesOf = async (
  context: CheckContext,
  externals: DatabaseExternals | undefined,
): Promise<string[]> =>
  (await Effect.runPromise(externalMismatches(context.session, externals, context.options))).map(
    ({ message }) => message,
  );

interface FkResult {
  readonly accepted: boolean;
  readonly errno: number | null;
  readonly message: string;
  readonly sqlState: string | null;
}

/**
 * The server's own answer: can a managed table create a foreign key referencing `refDb.refTable`
 * (column `a`) with this exact spelling? The child table is dropped afterwards either way, and
 * cleanup errors PROPAGATE (a suppressed DROP could hide a real fixture problem). A refusal is
 * recorded ONLY through the per-probe whitelist classifier (PD-09 amendment, review turn 23): a
 * strict packet proves shape, not outcome — documented non-outcomes (the probe's rejected set)
 * and network/client/malformed packets rethrow AS-IS; allowedErrnos record established evidence;
 * record-only probes return evidence only for their evidence-based observedErrnos (fkUnicodeVariant
 * observes 1824 from discovery run 3 sigma/ος cases at settings 1/2; fkVariantSetting0 observes
 * 1824 from setting-0 run 4; fkUnicodeVariantSetting0SigmaFinal observes 1824 from setting-0 run 5
 * (exact ΟΣ→ος idm_sigma identity), fkUnicodeVariantSetting0SigmaNormal observes 1824 from
 * setting-0 run 6 (exact ΟΣ→οσ idm_sigma identity) and fkUnicodeVariantSetting0Dotted observes
 * 1824 from setting-0 run 7 (exact İ→i+U+0307 idm_dotted identity); the generic
 * fkUnicodeVariantSetting0 fallback and unicodeSetting0Name remain empty, so their strict errors
 * rethrow as-is for parent manual classification); the
 * generic pendingErrnos branch is retained but NO native probe uses it (fkMissing's expected
 * refusal is established in allowedErrnos [1824] by discovery run 2); every unknown strict packet
 * rethrows as-is by default. Never an accepted:false with an unlisted errno.
 */
const tryForeignKey = async (
  client: Connection,
  childDb: string,
  child: string,
  refDb: string,
  refTable: string,
  expectation: ProbeExpectation,
): Promise<FkResult> => {
  const constraint = `fk_${child}`;
  try {
    await client.query(
      `CREATE TABLE ${quoteName(childDb)}.${quoteName(child)} (aid INT NOT NULL, CONSTRAINT ${quoteName(constraint)} FOREIGN KEY (aid) REFERENCES ${quoteName(refDb)}.${quoteName(refTable)} (a))`,
    );
    return { accepted: true, errno: null, message: "", sqlState: null };
  } catch (error) {
    // PD-09 amendment (review turn 23, turn 27 triage): whitelist classification with DEFAULT
    // RETHROW — documented non-outcomes and network/client/malformed packets rethrow AS-IS first;
    // allowedErrnos record established evidence (fkMissing's 1824, established by discovery run
    // 2); record-only probes return evidence only for observedErrnos; the generic pendingErrnos
    // branch is retained but unused by any native probe; every unknown strict packet rethrows
    // as-is. Never an accepted:false with an unlisted errno.
    const refusal = probeRefusal(error, expectation);
    return {
      accepted: false,
      errno: refusal.errno,
      message: refusal.message,
      sqlState: refusal.sqlState,
    };
  } finally {
    await client.query(`DROP TABLE IF EXISTS ${quoteName(childDb)}.${quoteName(child)}`);
  }
};

/** The executor's no-op verifier, as in the pure apply-externals tests. */
const verify = () => Effect.void;

/** The embedded options supplying lower_case_table_names to initialization AND startup. */
const embeddedOptions = (setting: number) => ({
  args: [`--lower-case-table-names=${setting}`],
  initializeArgs: [`--lower-case-table-names=${setting}`],
});

/** Creation spellings per setting, deliberately mixed case so storage behavior is observable. */
const spellings = (setting: number) => ({
  appDb: setting === 0 ? "idm_app" : setting === 1 ? "IDM_APP" : "IDM_App",
  authDb: setting === 1 ? "IDM_AUTH" : "IDM_Auth",
  authTable: "P",
});

/**
 * Every database the probes may create, in creation spelling — dropped manually in external mode.
 * The preflight refuses the run upfront when one of these already exists on a shared server
 * (best-effort: the server may fold a spelling, so the authoritative safety net remains that only
 * successful creates are tracked and dropped). Setting-dependent entries cover the schema-level
 * proofs: the setting-0 distinct-variant schema (proof c), the non-ASCII alias pair (proof b2)
 * and the setting-2 non-ASCII ownership pair (proof d).
 */
const createdDatabases = (
  setting: number,
  created: { readonly appDb: string; readonly authDb: string },
) => [
  created.appDb,
  created.authDb,
  variant(created.appDb),
  "idm_app2",
  "idm_dotted",
  "idm_fk",
  "idm_mix",
  "idm_run",
  "idm_sigma",
  ...(setting === 0 ? [] : ["ÜDB", "üdb"]),
  ...(setting === 2 ? ["ÖDB", "ΩDB"] : []),
];

interface Stored {
  readonly appDb: string;
  readonly authDb: string;
  readonly authTable: string;
}

/**
 * The probes of one setting. `diagnostic` collects everything parent records; `measurements`
 * collects every context's broad-read records. Assertions are only the behavioral proofs
 * described in the header — no row or latency thresholds.
 */
const probeSetting = async (
  cluster: Cluster,
  setting: number,
  diagnostic: Record<string, unknown>,
  measurements: MeasureLog[],
  tracker?: ExternalModeCleanup,
): Promise<void> => {
  const created = spellings(setting);
  const notes: string[] = [];
  diagnostic["notes"] = notes;

  await withClient(
    cluster,
    undefined,
    async (client) => {
      // ---- Raw setup: connection db, external auth db/table, mix db, FK scratch, Unicode pairs.
      await client.query(`CREATE DATABASE ${quoteName(created.appDb)}`);
      await client.query(`CREATE DATABASE ${quoteName(created.authDb)}`);
      await client.query(
        `CREATE TABLE ${quoteName(created.authDb)}.${quoteName(created.authTable)} (a INT NOT NULL PRIMARY KEY) ENGINE=InnoDB`,
      );
      await client.query(
        `CREATE TABLE ${quoteName(created.appDb)}.own (a INT NOT NULL PRIMARY KEY) ENGINE=InnoDB`,
      );
      await client.query("CREATE DATABASE idm_fk");
      await client.query("CREATE DATABASE idm_mix");
      await client.query("CREATE TABLE idm_mix.P (a BIGINT NOT NULL PRIMARY KEY) ENGINE=InnoDB");
      // The catch wraps ONLY this one DDL statement. The expected outcome is asserted per setting
      // below, so a refusal can never silently skip a required proof and a fixture failure cannot
      // disguise itself as a server refusal.
      let mixVariantCreated = true;
      let mixVariantError: {
        errno: number | null;
        message: string;
        sqlState: string | null;
      } | null = null;
      try {
        await client.query("CREATE TABLE idm_mix.p (a INT NOT NULL PRIMARY KEY) ENGINE=InnoDB");
      } catch (error) {
        mixVariantCreated = false;
        if (setting === 0) {
          // Setting 0 requires BOTH case-variant tables (exact identity): a refusal contradicts
          // the proven setting and rethrows as-is — no platform answer is recorded (review turn
          // 21 default rethrow; the MY-010158 startup skip already marks known unsupported hosts).
          throw error;
        }
        // Settings 1/2 expect the folded-duplicate refusal pinned to ER_TABLE_EXISTS_ERROR
        // (1050): only that documented errno is recorded; network/client/malformed, auth, parse
        // and fixture packets rethrow as-is (PD-09, review turn 22).
        mixVariantError = probeRefusal(error, PROBE_EXPECTATIONS.mixVariantFolded);
      }
      if (setting === 0) {
        assert.equal(
          mixVariantCreated,
          true,
          `setting 0 requires BOTH case-variant tables for the mixing proof; the server refused idm_mix.p (${JSON.stringify(mixVariantError)}), so this platform/filesystem does not support the setting-0 proof — marked explicitly for parent`,
        );
      } else {
        assert.equal(
          mixVariantCreated,
          false,
          `settings 1/2 must REFUSE the folded-duplicate table idm_mix.p (it was created)`,
        );
        // The refusal is pinned to the expected duplicate-table error, not any numeric errno:
        // ER_TABLE_EXISTS_ERROR 1050, SQLSTATE 42S01, message naming the existing table. The exact
        // message text is recorded for parent's serial run to confirm (no native run here).
        assert.deepEqual(
          mixVariantError === null
            ? null
            : { errno: mixVariantError.errno, sqlState: mixVariantError.sqlState },
          { errno: 1050, sqlState: "42S01" },
          `the folded-duplicate refusal must be errno 1050 / SQLSTATE 42S01, got ${JSON.stringify(mixVariantError)}`,
        );
        assert.match(
          mixVariantError?.message ?? "",
          /already exists/,
          `the folded-duplicate refusal must name the existing table, got ${JSON.stringify(mixVariantError)}`,
        );
        notes.push(
          `server refused folded-duplicate idm_mix.p at setting ${setting} (errno 1050, SQLSTATE 42S01): ambiguous folded candidates are unreachable through DDL`,
        );
      }
      diagnostic["mixVariant"] = { created: mixVariantCreated, error: mixVariantError };

      // Non-ASCII pairs, each in its own database so the stored spelling is unambiguous. The catch
      // wraps ONLY the two DDL statements: the stored-spelling read below stays outside so fixture
      // failures propagate, and at settings 1/2 a refused creation fails the test because the
      // pair's checks are required. Setting 0 alone records the pair as unsupported.
      const unicode: Record<
        string,
        { readonly created: string; readonly db: string; readonly stored: string | null }
      > = {};
      for (const pair of UNICODE_PAIRS) {
        let pairCreated = false;
        try {
          await client.query(`CREATE DATABASE ${quoteName(pair.db)}`);
          await client.query(
            `CREATE TABLE ${quoteName(pair.db)}.${quoteName(pair.created)} (a INT NOT NULL PRIMARY KEY) ENGINE=InnoDB`,
          );
          pairCreated = true;
        } catch (error) {
          if (setting !== 0) {
            throw error;
          }
          // PD-09 amendment (review turn 23): this probe is RECORD-ONLY (« any ») with an EMPTY
          // observedErrnos (setting-0 run 4 Unicode creation succeeded — no refusal errno
          // evidence), so every strict error rethrows AS-IS for parent manual classification rather
          // than being recorded or wrapped; success is still recorded below. Known non-outcomes
          // (authorization 1044/1045/1142/1227, parse 1064, network/client/malformed, fixture
          // collisions 1007/1050) rethrow as-is first. Once parent classifies a real refusal
          // during the serial run and adds it to observedErrnos with its evidence, that refusal
          // records the unsupported note below.
          const refusal = probeRefusal(error, PROBE_EXPECTATIONS.unicodeSetting0Name);
          notes.push(
            `server refused the non-ASCII name ${JSON.stringify(pair.created)} at setting 0 (errno ${refusal.errno}, SQLSTATE ${refusal.sqlState}); pair recorded as unsupported`,
          );
        }
        if (!pairCreated) {
          unicode[pair.created] = { created: pair.created, db: pair.db, stored: null };
          continue;
        }
        const stored = await storedOnlyTable(client, pair.db);
        unicode[pair.created] = { created: pair.created, db: pair.db, stored: stored.name };
      }
      diagnostic["unicode"] = unicode;

      // ---- Stored spellings, read back from the catalog (recorded, never assumed).
      const authStored = await storedTable(client, created.authDb, created.authTable);
      const stored: Stored = {
        appDb: await storedSchema(client, created.appDb),
        authDb: authStored.db,
        authTable: authStored.name,
      };
      diagnostic["stored"] = stored;

      // ---- Identity probes. Target URL spelling, connection spelling (DATABASE()) and catalog
      // spelling are recorded INDEPENDENTLY — the catalog spelling is never manufactured from
      // DATABASE() (at setting 2 the server can return a different connection spelling than the
      // catalog retains). Setting 0 is EXACT identity: the spellings must be strictly equal.
      // Settings 1/2 compare under the proven ASCII fold (these probe names are all-ASCII).
      const exactTarget = cluster.target(stored.appDb);
      await withCheckContext(exactTarget, "identity-exact", measurements, async (context) => {
        assert.equal(context.identity.lowerCaseTableNames, setting, "the global setting read");
        if (setting === 0) {
          assert.equal(
            context.identity.database,
            stored.appDb,
            `setting 0 is exact: connection spelling ${JSON.stringify(context.identity.database)} must equal catalog spelling ${JSON.stringify(stored.appDb)}`,
          );
        } else {
          assert.equal(
            asciiFold(context.identity.database),
            asciiFold(stored.appDb),
            `connection spelling ${JSON.stringify(context.identity.database)} and catalog spelling ${JSON.stringify(stored.appDb)} must agree under the proven ASCII fold`,
          );
        }
        // Proof (a): the catalog identity read flags EXACTLY ONE current SCHEMATA row, and its
        // spelling is the expected independent catalog spelling read back earlier — never
        // manufactured from DATABASE(). catalogDatabase is null unless exactly one row is
        // flagged, so a non-null equal value proves both properties at once.
        const catalog = await Effect.runPromise(readConnectionCatalogIdentity(context.session));
        assert.equal(
          catalog.catalogDatabase,
          stored.appDb,
          `exactly one SCHEMATA row must be flagged current, with the expected catalog spelling ${JSON.stringify(stored.appDb)}; got ${JSON.stringify(catalog)}`,
        );
        assert.ok(
          catalog.catalogSchemas.includes(stored.appDb),
          "the catalog spellings include the connection database",
        );
        diagnostic["identity"] = {
          catalogDb: stored.appDb,
          catalogIdentity: catalog,
          connectionDb: context.identity.database,
          lowerCaseTableNames: context.identity.lowerCaseTableNames,
          targetDb: stored.appDb,
        };
      });
      const variantTargetDb = variant(stored.appDb);
      if (variantTargetDb !== stored.appDb) {
        // The catch wraps ONLY the raw connection operation. Assertions run outside it and always
        // propagate; at settings 1/2 an unexpected connection refusal is rethrown (it must fail the
        // test, not be recorded). Setting 0 alone records the refusal — its lookups are
        // platform-dependent (case-insensitive filesystems).
        let connected = false;
        let errno: number | null = null;
        try {
          const probe = await mysql.createConnection(cluster.connection(variantTargetDb));
          await probe.end();
          connected = true;
        } catch (error) {
          // Review turn 20 item 2: only the EXPECTED unknown-database refusal — a strict server
          // packet (isServerRefusal) with errno 1049 (unknownDatabaseRefusal) — is recorded as
          // platform-dependent lookup evidence at setting 0; authentication, network
          // (ECONNREFUSED), malformed-packet and fixture failures rethrow at every setting.
          const refusal = unknownDatabaseRefusal(error);
          if (refusal === null || setting !== 0) {
            throw error;
          }
          errno = refusal.errno;
          notes.push(
            `variant target ${variantTargetDb} refused at setting 0 (errno ${refusal.errno}, SQLSTATE ${refusal.sqlState}); platform-dependent lookup, recorded only`,
          );
        }
        let actualDb: string | undefined;
        if (connected) {
          await withCheckContext(
            cluster.target(variantTargetDb),
            "identity-variant",
            measurements,
            async (context) => {
              assert.equal(context.identity.lowerCaseTableNames, setting);
              if (setting !== 0) {
                assert.equal(
                  asciiFold(context.identity.database),
                  asciiFold(variantTargetDb),
                  "the variant target resolves to the same folded identity",
                );
              }
              actualDb = context.identity.database;
            },
          );
        }
        diagnostic["variantTarget"] = {
          ...(actualDb === undefined ? {} : { actualDb }),
          catalogDb: stored.appDb,
          connected,
          errno,
          targetDb: variantTargetDb,
        };
      }

      // ---- Schema-level proofs (review blocker 3): the fold-duplicate invariant for SCHEMAS
      // that the ownership clearance relies on, proven natively rather than assumed. The mix
      // table proof above covers duplicate TABLES only; these cover SCHEMAS.
      {
        const variantDb = variant(stored.appDb);
        if (setting !== 0 && variantDb !== stored.appDb) {
          // Proof (b): settings 1/2 refuse a case-variant SCHEMA name — the invariant itself.
          // Pinned to ER_DB_CREATE_EXISTS (errno 1007) with a real server error; the exact
          // SQLSTATE and message text are recorded for parent's serial run to confirm (no
          // native run here). A client/fixture failure (no errno, no SQLSTATE) rethrows.
          let refusal: { errno: number | null; message: string; sqlState: string | null } | null =
            null;
          try {
            await client.query(`CREATE DATABASE ${quoteName(variantDb)}`);
          } catch (error) {
            // PD-09 (review turn 22): only the documented duplicate-schema refusal
            // (ER_DB_CREATE_EXISTS, errno 1007) is recorded; known non-outcomes (auth/parse) and
            // network/client/malformed packets rethrow as-is instead of being recorded.
            refusal = probeRefusal(error, PROBE_EXPECTATIONS.schemaVariantFolded);
          }
          assert.ok(
            refusal !== null,
            `settings 1/2 must REFUSE the case-variant schema ${JSON.stringify(variantDb)} (it was created) — the fold-duplicate schema invariant does not hold on this server`,
          );
          assert.equal(
            refusal.errno,
            1007,
            `expected ER_DB_CREATE_EXISTS (errno 1007), got ${JSON.stringify(refusal)}`,
          );
          assert.equal(
            typeof refusal.sqlState,
            "string",
            `expected a real SQLSTATE, got ${JSON.stringify(refusal)}`,
          );
          assert.match(
            refusal.message,
            /exists/i,
            `expected the refusal to name the existing database, got ${JSON.stringify(refusal)}`,
          );
          diagnostic["schemaVariantRefusal"] = { ...refusal, variantDb };
          notes.push(
            `server refused case-variant schema ${JSON.stringify(variantDb)} at setting ${setting} (errno 1007): fold-duplicate schemas are unreachable through DDL`,
          );
        }

        if (setting !== 0) {
          // Proof (b2): a NON-ASCII fold-alias pair — the domain the ASCII proof above cannot
          // establish (review turn 17 blocker 3). Create ÜDB, then attempt its lowercase alias
          // üdb. The outcome is recorded either way because the current fail-closed ownership
          // policy does NOT rely on the invariant: a refusal (errno 1007 with a real SQLSTATE,
          // against the exact stored spelling) is evidence that the server refuses fold-duplicate
          // schema names for this non-ASCII pair — supporting a future user-contract decision to
          // accept exact non-ASCII external schemas — while a successful creation proves the
          // invariant false for this pair, and the fail-closed policy must stay. A client or
          // fixture failure (no errno, no SQLSTATE) rethrows. Both spellings are preflight-planned
          // and asserted absent, so a preexisting one refuses the run upfront and this probe stays
          // non-vacuous; a successful attempt is tracked and cleaned like every other create.
          const aliasCreated = "ÜDB";
          const aliasAttempt = "üdb";
          const schemaNames = async () =>
            new Set(
              (
                await rowsOf(client, "SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA")
              ).map((row) => String(row["name"])),
            );
          const beforeNames = await schemaNames();
          assert.ok(
            !beforeNames.has(aliasCreated) && !beforeNames.has(aliasAttempt),
            `proof (b2) needs both ${JSON.stringify(aliasCreated)} and ${JSON.stringify(aliasAttempt)} absent before the probe (got ${[...beforeNames].join(", ")})`,
          );
          await client.query(`CREATE DATABASE ${quoteName(aliasCreated)}`);
          const added = [...(await schemaNames())].filter((name) => !beforeNames.has(name));
          assert.equal(
            added.length,
            1,
            `creating ${JSON.stringify(aliasCreated)} must add exactly one catalog row (got ${added.join(", ")})`,
          );
          const storedCreated = added[0]!;
          let aliasRefusal: {
            errno: number | null;
            message: string;
            sqlState: string | null;
          } | null = null;
          try {
            await client.query(`CREATE DATABASE ${quoteName(aliasAttempt)}`);
          } catch (error) {
            // PD-09 (review turn 22): the duplicate-schema outcome (errno 1007) is required in
            // EVERY branch — classification happens here, BEFORE the storedCreated/aliasRefusal
            // branching, so a known non-outcome or unexpected packet (auth 1045, network, parse,
            // fixture) rethrows as-is instead of being recorded as alias evidence. The probe is
            // record-only (« any »): acceptance is recorded as a note, not a failure.
            aliasRefusal = probeRefusal(error, PROBE_EXPECTATIONS.nonAsciiSchemaAlias);
          }
          diagnostic["nonAsciiSchemaAliasPair"] = {
            attempt: aliasAttempt,
            created: aliasCreated,
            refused: aliasRefusal,
            setting,
            storedCreated,
          };
          if (storedCreated !== aliasCreated) {
            notes.push(
              `server stored ${JSON.stringify(aliasCreated)} as ${JSON.stringify(storedCreated)} at setting ${setting}: the alias attempt compares against the stored spelling, not a fold-alias proof`,
            );
          } else if (aliasRefusal === null) {
            notes.push(
              `server ACCEPTED the non-ASCII fold-alias schema ${JSON.stringify(aliasAttempt)} after ${JSON.stringify(aliasCreated)} at setting ${setting}: the fold-duplicate schema invariant is false for this pair — fail-closed ownership stays`,
            );
          } else {
            assert.equal(
              aliasRefusal.errno,
              1007,
              `expected ER_DB_CREATE_EXISTS (errno 1007), got ${JSON.stringify(aliasRefusal)}`,
            );
            assert.equal(
              typeof aliasRefusal.sqlState,
              "string",
              `expected a real SQLSTATE, got ${JSON.stringify(aliasRefusal)}`,
            );
            notes.push(
              `server refused the non-ASCII fold-alias schema ${JSON.stringify(aliasAttempt)} after ${JSON.stringify(aliasCreated)} at setting ${setting} (errno 1007): fold-duplicate schema evidence for this pair`,
            );
          }
        }

        if (setting === 0 && variantDb !== stored.appDb) {
          // Proof (c): setting 0 runs only on case-sensitive servers (case-insensitive hosts
          // skip with MY-010158), where a case-variant schema is a DISTINCT database: creation
          // succeeds, both catalog rows exist, and the checker treats the variant as a different
          // identity — not connection-owned — resolving its own table independently.
          await client.query(`CREATE DATABASE ${quoteName(variantDb)}`);
          await client.query(
            `CREATE TABLE ${quoteName(variantDb)}.v (a INT NOT NULL PRIMARY KEY) ENGINE=InnoDB`,
          );
          const schemata = await rowsOf(
            client,
            "SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA",
          );
          const names = new Set(schemata.map((row) => String(row["name"])));
          assert.ok(
            names.has(stored.appDb) && names.has(variantDb),
            `both case-variant schemas must exist as distinct rows (got ${[...names].join(", ")})`,
          );
          await withCheckContext(
            cluster.target(stored.appDb),
            "setting0-distinct-schema",
            measurements,
            async (context) => {
              const messages = await mismatchesOf(context, {
                tables: [handTable(variantDb, "v")],
              });
              assert.deepEqual(
                messages,
                [],
                `setting 0 treats the case-variant schema as a distinct database: ${messages.join("; ")}`,
              );
              assert.ok(
                context.recorded.statements.includes(
                  mysqlExternalCatalogQueries.columns(variantDb, "v"),
                ),
                "the variant schema's own follow-up ran with its own spelling",
              );
            },
          );
          diagnostic["setting0DistinctSchema"] = { appDb: stored.appDb, variantDb };
        }

        if (setting === 2) {
          // Proof (d): with a NON-ASCII connection database, an exact catalog-spelling
          // declaration of the connection database is refused as owned BEFORE the broad TABLES
          // read (d1), and a genuinely distinct exact non-ASCII schema is refused with the
          // dedicated UNRESOLVED-ownership diagnostic before the broad TABLES read (d2) — the
          // fail-closed policy (review turn 17 blocker 3): no clearance rule infers distinctness
          // from a relation-matching catalog row, because the server's refusal of every
          // fold-duplicate schema name is proven for ASCII pairs only. Proof (b2) above gathers
          // the non-ASCII alias-pair evidence; accepting exact non-ASCII external schemas at
          // settings 1/2 is the ownership-versus-exact-acceptance tension reported for a
          // user-contract decision. The ΩDB.t fixture carries the declared primary key so the
          // refusal is unambiguously about ownership, never about a missing key.
          const connectionDb = "ÖDB";
          const externalDb = "ΩDB";
          await client.query(`CREATE DATABASE ${quoteName(connectionDb)}`);
          await client.query(`CREATE DATABASE ${quoteName(externalDb)}`);
          await client.query(
            `CREATE TABLE ${quoteName(externalDb)}.t (a INT NOT NULL PRIMARY KEY) ENGINE=InnoDB`,
          );
          // (d1) catalog-based ownership path (review turn 18 blocker 5): connect through the
          // CASE-VARIANT target spelling so DATABASE() and the retained catalog spelling can
          // differ, then declare the CATALOG spelling — which must NOT be relation-equal to
          // DATABASE() for the catalog path (ownership rule 2) to be exercised at all; otherwise
          // the static connection-spelling rule refuses first with zero catalog statements and
          // the test would pass without exercising the catalog path. If the server refuses the
          // variant connection or makes the two spellings relation-equal, the catalog path is
          // unreachable on this server: record "not proven" with the evidence instead of
          // claiming coverage.
          const variantTarget = variant(connectionDb);
          let variantRefusal: {
            errno: number;
            message: string;
            sqlState: string;
          } | null = null;
          try {
            await withClient(cluster, variantTarget, async () => {});
          } catch (error) {
            // Review turn 19 blocker 2: only the EXPECTED unknown-database refusal — a strict
            // server packet (positive safe-integer errno, valid five-character SQLSTATE,
            // sqlMessage marker) with errno 1049 — is recorded as not-proven evidence;
            // authentication, network (ECONNREFUSED) and fixture failures rethrow.
            const refusal = unknownDatabaseRefusal(error);
            if (refusal === null) {
              throw error;
            }
            variantRefusal = refusal;
          }
          if (variantRefusal !== null) {
            diagnostic["setting2CatalogOwnership"] = {
              path: "not-proven",
              reason: "the server refused the case-variant target connection",
              variantRefusal,
              variantTarget,
            };
            notes.push(
              `proof (d1) catalog path not proven at setting 2: the server refused the case-variant target ${JSON.stringify(variantTarget)} (${JSON.stringify(variantRefusal)})`,
            );
          } else {
            await withCheckContext(
              cluster.target(variantTarget),
              "setting2-nonascii-connection",
              measurements,
              async (context) => {
                // The two actual spellings, read independently: DATABASE() on this connection
                // (already read into the context identity) and the server-flagged SCHEMATA row.
                const databaseSpelling = context.identity.database;
                const catalog = await Effect.runPromise(
                  readConnectionCatalogIdentity(context.session),
                );
                const catalogSpelling = catalog.catalogDatabase;
                assert.ok(
                  catalogSpelling !== null,
                  "exactly one SCHEMATA row must be flagged current for the connection database",
                );
                // (d1) declare the CATALOG spelling of the connection database → owned.
                const ownedBefore = context.recorded.statements.length;
                const owned = await mismatchesOf(context, {
                  tables: [handTable(catalogSpelling, "t")],
                });
                const ownedAdded = context.recorded.statements.slice(ownedBefore);
                assert.ok(
                  owned.some((message) => message.includes("is in the connection database")),
                  `the catalog-spelling declaration of the connection database must be refused: ${owned.join("; ")}`,
                );
                assert.ok(
                  !ownedAdded.some((sql) => sql === BROAD_TABLES_READ),
                  "the ownership refusal happens before the broad TABLES read",
                );
                if (relationEqual(databaseSpelling, catalogSpelling, setting)) {
                  // The spellings are relation-equal, so the static connection-spelling rule
                  // subsumes the catalog rule on this server: the refusal issued ZERO catalog
                  // statements. Record the path honestly instead of claiming catalog coverage.
                  assert.deepEqual(
                    ownedAdded,
                    [],
                    "relation-equal spellings: ownership is decided statically with zero catalog statements",
                  );
                  diagnostic["setting2CatalogOwnership"] = {
                    catalogSpelling,
                    databaseSpelling,
                    owned,
                    path: "static",
                  };
                  notes.push(
                    `proof (d1): DATABASE() (${JSON.stringify(databaseSpelling)}) and the catalog spelling (${JSON.stringify(catalogSpelling)}) are relation-equal at setting ${setting} — the catalog-based ownership path is subsumed by the static rule on this server; recorded, not claimed`,
                  );
                } else {
                  // The catalog path is exercised: the declaration is NOT relation-equal to
                  // DATABASE() but IS relation-equal to the flagged catalog spelling, so the
                  // refusal must issue exactly one SCHEMATA read and no TABLES read.
                  assert.deepEqual(
                    ownedAdded,
                    [connectionCatalogIdentityQuery],
                    "catalog-based ownership issues exactly one SCHEMATA read and nothing else",
                  );
                  diagnostic["setting2CatalogOwnership"] = {
                    catalogSpelling,
                    databaseSpelling,
                    owned,
                    path: "catalog",
                  };
                  notes.push(
                    `proof (d1): catalog-based ownership exercised — the declaration ${JSON.stringify(catalogSpelling)} matched the flagged catalog spelling, not DATABASE() (${JSON.stringify(databaseSpelling)}); exactly one SCHEMATA read, no TABLES read`,
                  );
                }
              },
            );
          }

          // (d2) genuinely distinct exact non-ASCII schema → the dedicated unresolved-ownership
          // refusal, fail-closed before the broad TABLES read and with no follow-up reads —
          // never proceeded with as an external. Runs on the EXACT target in its own context, so
          // it is covered whatever the (d1) catalog-path oracle decided above.
          await withCheckContext(
            cluster.target(connectionDb),
            "setting2-nonascii-distinct",
            measurements,
            async (context) => {
              const distinctBefore = context.recorded.statements.length;
              const distinct = await mismatchesOf(context, {
                tables: [handTable(externalDb, "t")],
              });
              assert.equal(
                distinct.length,
                1,
                `the distinct exact non-ASCII schema must draw exactly one refusal: ${distinct.join("; ")}`,
              );
              assert.ok(
                distinct[0]!.includes("unproven connection-database ownership"),
                `expected the dedicated unresolved-ownership diagnostic, got: ${distinct[0]}`,
              );
              const added = context.recorded.statements.slice(distinctBefore);
              assert.ok(
                !added.some((sql) => sql === BROAD_TABLES_READ),
                "the fail-closed ownership refusal happens before the broad TABLES read",
              );
              assert.ok(
                !added.some(
                  (sql) =>
                    sql.includes("INFORMATION_SCHEMA.COLUMNS") ||
                    sql.includes("INFORMATION_SCHEMA.STATISTICS"),
                ),
                "the fail-closed ownership refusal issues no follow-up reads",
              );
              diagnostic["setting2NonAsciiConnection"] = {
                connectionDb,
                distinct,
                externalDb,
              };
            },
          );
        }
      }

      // ---- Checker probes on the exact target.
      await withCheckContext(exactTarget, "checker-main", measurements, async (context) => {
        const declaration = (db: string, table: string, type = "INT"): DatabaseTable =>
          declared(`DECLARE EXTERNAL TABLE ${db}.${table} (a ${type} NOT NULL, PRIMARY KEY (a))`);

        // Exact declaration: accepted, one broad read, resolved spelling drives the follow-ups.
        const exact = await mismatchesOf(context, {
          tables: [declaration(stored.authDb, stored.authTable)],
        });
        assert.deepEqual(exact, [], `exact declaration at setting ${setting}`);
        assert.equal(context.recorded.broadReads.length, 1, "one broad read per check");
        const broadRow = context.recorded.broadRows[0]!.find(
          (row) => row["db"] === stored.authDb && row["name"] === stored.authTable,
        );
        assert.ok(
          broadRow !== undefined,
          "the broad read returns the actual TABLE_SCHEMA/TABLE_NAME",
        );
        assert.ok(
          context.recorded.statements.includes(
            mysqlExternalCatalogQueries.columns(stored.authDb, stored.authTable),
          ),
          "COLUMNS uses the resolved actual spelling",
        );
        assert.ok(
          context.recorded.statements.includes(
            mysqlExternalCatalogQueries.statistics(stored.authDb, stored.authTable),
          ),
          "STATISTICS uses the resolved actual spelling",
        );
        assert.ok(!/\bWHERE\b/i.test(BROAD_TABLES_READ), "the broad read has no WHERE predicate");
        assert.ok(
          !/\bLOWER\b/i.test(BROAD_TABLES_READ),
          "the broad read has no SQL LOWER predicate",
        );

        // No cross-check cache: a second check reads the broad statement again.
        await mismatchesOf(context, { tables: [declaration(stored.authDb, stored.authTable)] });
        assert.equal(
          context.recorded.broadReads.length,
          2,
          "repeat checks reread the broad statement",
        );

        // Zero candidates: a missing table is reported, not silently accepted.
        const missing = await mismatchesOf(context, {
          tables: [declaration(stored.authDb, "missing")],
        });
        assert.ok(
          missing.some((message) => message.includes("is missing")),
          `missing table at setting ${setting}: ${missing.join("; ")}`,
        );

        // Connection-owned rejection, exact spelling — STATIC path (distinct from the d1 catalog
        // path proven below): the declaration's schema is relation-equal to DATABASE()'s own
        // connection spelling — exactly equal at settings 0/1, ASCII-fold equal at setting 2
        // (catalog spelling "IDM_App" folds to DATABASE()'s "idm_app") — so staticMismatches
        // refuses it BEFORE any catalog read (src/externals.ts: any static rejection fails the
        // check with zero catalog statements). The baseline snapshots ALL recorded statements
        // (session setup included); the rejection must add ZERO statements — no SCHEMATA, no
        // broad TABLES read, no COLUMNS/STATISTICS, no writes. Discovery run 1 confirmed actual
        // [] at settings 1 and 2; the old oracle expecting [connectionCatalogIdentityQuery]
        // contradicted the approved static-before-catalog contract.
        const ownedBefore = context.recorded.statements.length;
        const owned = await mismatchesOf(context, {
          tables: [declaration(stored.appDb, "own")],
        });
        assert.ok(
          owned.some((message) => message.includes("is in the connection database")),
          `connection-owned at setting ${setting}: ${owned.join("; ")}`,
        );
        const ownedAdded = context.recorded.statements.slice(ownedBefore);
        assert.deepEqual(
          ownedAdded,
          [],
          "the STATIC connection-owned rejection (relation-equal to DATABASE()) adds zero statements — no SCHEMATA/TABLES/COLUMNS/STATISTICS/writes",
        );
        diagnostic["checkerOwnedExactPath"] = {
          addedStatements: ownedAdded.length,
          path: "static",
          setting,
        };

        // Connection-owned under the fold — two distinct paths. At settings 1/2 the ASCII case
        // variant is relation-equal to DATABASE() through the proven fold, so the STATIC
        // connection-spelling rule refuses it with ZERO added statements (no SCHEMATA/TABLES/
        // COLUMNS/STATISTICS/writes); this zero-statement expectation follows from the approved
        // static-before-catalog ordering in src/externals.ts and the pure per-setting ownership
        // controls in externals.test.ts (the folded cases at settings 1/2 assert zero catalog
        // statements), and remains to be confirmed by the next serial native run — discovery
        // run 1 stopped earlier, at the exact-owned assertion, before reaching this probe. At
        // setting 0 the variant is a DIFFERENT identity under the exact relation: statics pass,
        // the ownership pass reads SCHEMATA, finds the variant distinct, and the broad TABLES
        // read reports it missing — that separate catalog+missing path is preserved unchanged.
        const ownedVariantDb = variant(stored.appDb);
        if (ownedVariantDb !== stored.appDb) {
          const ownedVariantBefore = context.recorded.statements.length;
          const ownedVariant = await mismatchesOf(context, {
            tables: [declaration(ownedVariantDb, "own")],
          });
          if (setting === 0) {
            assert.ok(
              ownedVariant.some((message) => message.includes("is missing")),
              `setting 0 treats the variant connection spelling as a different identity: ${ownedVariant.join("; ")}`,
            );
            diagnostic["checkerOwnedVariantPath"] = { path: "catalog-missing", setting };
          } else {
            assert.ok(
              ownedVariant.some((message) => message.includes("is in the connection database")),
              `folded connection-owned at setting ${setting}: ${ownedVariant.join("; ")}`,
            );
            const ownedVariantAdded = context.recorded.statements.slice(ownedVariantBefore);
            assert.deepEqual(
              ownedVariantAdded,
              [],
              "the STATIC folded connection-owned rejection (ASCII fold relation-equal to DATABASE()) adds zero statements — no SCHEMATA/TABLES/COLUMNS/STATISTICS/writes",
            );
            diagnostic["checkerOwnedVariantPath"] = {
              addedStatements: ownedVariantAdded.length,
              path: "static",
              setting,
            };
          }
          diagnostic["checkerOwnedVariant"] = ownedVariant;
        }

        // Folded duplicate identities.
        if (setting === 0) {
          // Positive proof with the two DIFFERENT-TYPE case-variant tables: both must exist, both
          // declarations resolve their own row (no duplicate rejection, no type mix), and BOTH
          // follow-up identities are exercised. Candidate non-vacuity is proven from the BROAD
          // TABLES read (no WHERE predicate), which must contain BOTH idm_mix candidates — never
          // inferred from an exact-WHERE follow-up, which on a case-sensitive catalog correctly
          // returns only the exact spelling's rows (setting-0 run 3 on ext4 proved this).
          const mixTables = await rowsOf(
            client,
            "SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'idm_mix'",
          );
          const mixNames = new Set(mixTables.map((row) => String(row["name"])));
          assert.ok(
            mixNames.has("P") && mixNames.has("p"),
            `both case-variant tables must exist before the mixing proof (got ${[...mixNames].join(", ")})`,
          );
          const distinctBefore = context.recorded.statements.length;
          const broadBefore = context.recorded.broadRows.length;
          const distinct = await mismatchesOf(context, {
            tables: [declaration("idm_mix", "P", "BIGINT"), declaration("idm_mix", "p", "INT")],
          });
          assert.ok(
            !distinct.some((message) => message.includes("duplicates the folded identity")),
            "setting 0 keeps case-variant identities distinct",
          );
          assert.deepEqual(
            distinct,
            [],
            "setting 0 distinct case-variant declarations resolve independently, each with its own type",
          );
          // Assigned immediately after distinct=[] so a later manual-query failure cannot erase
          // the evidence.
          diagnostic["checkerDuplicates"] = distinct;
          for (const spelling of ["P", "p"] as const) {
            assert.ok(
              context.recorded.statements.includes(
                mysqlExternalCatalogQueries.columns("idm_mix", spelling),
              ),
              `COLUMNS follow-up exercised for idm_mix.${spelling}`,
            );
            assert.ok(
              context.recorded.statements.includes(
                mysqlExternalCatalogQueries.statistics("idm_mix", spelling),
              ),
              `STATISTICS follow-up exercised for idm_mix.${spelling}`,
            );
          }
          assert.ok(
            context.recorded.statements.length > distinctBefore,
            "the distinct declarations actually read the catalog",
          );
          // Candidate non-vacuity from the broad read itself: exactly one broad row set was added
          // by the distinct check, and its rows must contain BOTH idm_mix candidates.
          const addedBroad = context.recorded.broadRows.slice(broadBefore);
          diagnostic["mixBroadCandidateCount"] = addedBroad.length;
          assert.equal(
            addedBroad.length,
            1,
            "the distinct check issues exactly one broad TABLES read",
          );
          const addedRows = addedBroad.flat();
          const mixCandidates = addedRows
            .filter(
              (row) =>
                String(row["db"]) === "idm_mix" &&
                (String(row["name"]) === "P" || String(row["name"]) === "p"),
            )
            .map((row) => ({
              db: String(row["db"]),
              engine: String(row["engine"]),
              name: String(row["name"]),
              type: String(row["type"]),
            }));
          diagnostic["mixBroadCandidates"] = mixCandidates;
          assert.ok(
            addedRows.some(
              (row) => String(row["db"]) === "idm_mix" && String(row["name"]) === "P",
            ) &&
              addedRows.some(
                (row) => String(row["db"]) === "idm_mix" && String(row["name"]) === "p",
              ),
            `the broad TABLES read must contain BOTH idm_mix candidates P and p (got ${mixCandidates.map((row) => `${row.db}.${row.name}`).join(", ") || "none"})`,
          );
          // Manual exact-WHERE follow-ups per spelling: on a case-sensitive catalog these
          // correctly return ONLY the exact spelling's rows — own-row presence and no variant
          // leakage are asserted per spelling, for COLUMNS and STATISTICS (key isolation requires
          // STATISTICS, not COLUMNS alone).
          const mixFollowUpRows: Record<string, unknown> = {};
          diagnostic["mixFollowUpRows"] = mixFollowUpRows;
          for (const spelling of ["P", "p"] as const) {
            const manualColumns = await rowsOf(
              client,
              mysqlExternalCatalogQueries.columns("idm_mix", spelling),
            );
            const manualStatistics = await rowsOf(
              client,
              mysqlExternalCatalogQueries.statistics("idm_mix", spelling),
            );
            mixFollowUpRows[spelling] = {
              columns: manualColumns.map((row) => ({
                db: String(row["db"]),
                name: String(row["name"]),
                nullable: String(row["nullable"]),
                tbl: String(row["tbl"]),
                type: String(row["type"]),
              })),
              statistics: manualStatistics.map((row) => ({
                col: row["col"] === null ? null : String(row["col"]),
                db: String(row["db"]),
                expression: row["expression"] === null ? null : String(row["expression"]),
                name: String(row["name"]),
                nonUnique: Number(row["nonUnique"]),
                position: Number(row["position"]),
                subPart: row["subPart"] === null ? null : Number(row["subPart"]),
                tbl: String(row["tbl"]),
              })),
            };
            assert.ok(
              manualColumns.length > 0,
              `manual COLUMNS for idm_mix.${spelling} must be nonempty (own-row presence)`,
            );
            assert.ok(
              manualStatistics.length > 0,
              `manual STATISTICS for idm_mix.${spelling} must be nonempty (key isolation)`,
            );
            for (const row of manualColumns) {
              assert.equal(String(row["db"]), "idm_mix", `COLUMNS db for idm_mix.${spelling}`);
              assert.equal(
                String(row["tbl"]),
                spelling,
                `COLUMNS must not leak the variant spelling into idm_mix.${spelling}`,
              );
            }
            for (const row of manualStatistics) {
              assert.equal(String(row["db"]), "idm_mix", `STATISTICS db for idm_mix.${spelling}`);
              assert.equal(
                String(row["tbl"]),
                spelling,
                `STATISTICS must not leak the variant spelling into idm_mix.${spelling}`,
              );
            }
            const columnA = manualColumns.find((row) => String(row["name"]) === "a");
            assert.ok(columnA !== undefined, `COLUMNS row a must exist for idm_mix.${spelling}`);
            assert.equal(
              String(columnA["type"]).toLowerCase(),
              spelling === "P" ? "bigint" : "int",
              `COLUMNS type for idm_mix.${spelling}.a must be ${spelling === "P" ? "bigint" : "int"} (no type mix)`,
            );
            const keyA = manualStatistics.find((row) => String(row["col"]) === "a");
            assert.ok(keyA !== undefined, `STATISTICS col a must exist for idm_mix.${spelling}`);
            assert.equal(
              Number(keyA["nonUnique"]),
              0,
              `STATISTICS col a must be a unique key part (PRIMARY) for idm_mix.${spelling}`,
            );
          }
          notes.push(
            "ambiguous folded candidates are unreachable through DDL at setting 0 (exact fold); the fail-closed path is pure-tested in externals.test.ts",
          );
        } else {
          // The folded-duplicate rejection is STATIC (prequery): the second declaration's
          // canonical key is relation-equal to the first under the proven fold, so
          // staticMismatches refuses the pair BEFORE any catalog read — ZERO added statements
          // (no SCHEMATA, no broad TABLES read, no follow-ups), per the approved
          // static-before-catalog ordering in src/externals.ts. Discovery run 1 did not reach
          // this probe (it failed earlier at the stale exact-owned oracle); the same stale
          // [connectionCatalogIdentityQuery] expectation is corrected here for the same reason.
          const duplicatesBefore = context.recorded.statements.length;
          const duplicates = await mismatchesOf(context, {
            tables: [
              declaration(stored.authDb, stored.authTable),
              declaration(variant(stored.authDb), variant(stored.authTable)),
            ],
          });
          assert.ok(
            duplicates.some((message) => message.includes("duplicates the folded identity")),
            `folded duplicates at setting ${setting}: ${duplicates.join("; ")}`,
          );
          const duplicatesAdded = context.recorded.statements.slice(duplicatesBefore);
          assert.deepEqual(
            duplicatesAdded,
            [],
            "the STATIC folded-duplicate rejection adds zero statements — no SCHEMATA/TABLES/COLUMNS/STATISTICS/writes",
          );
          diagnostic["checkerDuplicates"] = duplicates;
          diagnostic["checkerDuplicatesPath"] = {
            addedStatements: duplicatesAdded.length,
            path: "static",
            setting,
          };
          notes.push(
            "ambiguous folded candidates are unreachable through DDL at this setting (the server refuses folded-duplicate names, asserted above); the fail-closed path is pure-tested in externals.test.ts",
          );
        }
        diagnostic["checker"] = {
          exact,
          missing,
          owned,
        };
      });

      // ---- Variant declaration against the stored spelling, in a fresh context so its statements
      // are isolated: at 1/2 the fold accepts it and the follow-ups still use the STORED spelling.
      const variantAuthDb = variant(stored.authDb);
      const variantAuthTable = variant(stored.authTable);
      let checkerVariantAccepted = false;
      await withCheckContext(exactTarget, "checker-variant", measurements, async (context) => {
        const messages = await mismatchesOf(context, {
          tables: [
            declared(
              `DECLARE EXTERNAL TABLE ${variantAuthDb}.${variantAuthTable} (a INT NOT NULL, PRIMARY KEY (a))`,
            ),
          ],
        });
        checkerVariantAccepted = messages.length === 0;
        diagnostic["checkerVariant"] = messages;
        if (setting === 0) {
          assert.ok(
            messages.some((message) => message.includes("is missing")),
            `setting 0 exactness refuses the variant spelling: ${messages.join("; ")}`,
          );
        } else {
          assert.deepEqual(messages, [], `fold acceptance at setting ${setting}`);
          assert.ok(
            context.recorded.statements.includes(
              mysqlExternalCatalogQueries.columns(stored.authDb, stored.authTable),
            ),
            "the resolved STORED spelling drives COLUMNS, not the declared variant",
          );
          assert.ok(
            context.recorded.statements.includes(
              mysqlExternalCatalogQueries.statistics(stored.authDb, stored.authTable),
            ),
            "the resolved STORED spelling drives STATISTICS, not the declared variant",
          );
        }
      });

      // ---- Server FK acceptance for the ASCII spellings. Exact positive control asserted; the
      // variant consistency assert holds for ASCII (proven folding). A deterministic expected
      // refusal (nonexistent table) must carry a real errno, SQLSTATE and message.
      const fkExact = await tryForeignKey(
        client,
        "idm_fk",
        "fk_exact",
        stored.authDb,
        stored.authTable,
        PROBE_EXPECTATIONS.fkExact,
      );
      assert.equal(
        fkExact.accepted,
        true,
        `server accepts the exact spelling at setting ${setting}`,
      );
      const fkVariant = await tryForeignKey(
        client,
        "idm_fk",
        "fk_variant",
        variantAuthDb,
        variantAuthTable,
        setting === 0 ? PROBE_EXPECTATIONS.fkVariantSetting0 : PROBE_EXPECTATIONS.fkVariantFolded,
      );
      // Refusal-deterministic; expected refusal ESTABLISHED by discovery run 2 (review turn 27
      // triage): settings 1/2 both returned errno 1824, SQLSTATE HY000, code
      // ER_FK_CANNOT_OPEN_PARENT (mysql2 constants: ER_FK_CANNOT_OPEN_PARENT = 1824), message
      // "Failed to open the referenced table 'no_such_table'", with captured SQL referencing the
      // intentionally nonexistent parent (`idm_auth` at setting 1, retained `IDM_Auth` at
      // setting 2) — recorded in allowedErrnos [1824] via PROBE_EXPECTATIONS.fkMissing. 1146 is
      // NOT added to any set: it follows the default identity-preserving rethrow. Setting-0 run 5
      // subsequently recorded errno 1824 / SQLSTATE HY000 and the no_such_table message on pinned
      // MySQL 8.4.13.1 linux-x64/ext4; allowedErrnos remains [1824]. Other errnos follow the
      // default identity-preserving rethrow;
      // classification is errno-based. The repo non-InnoDB/view 1824 proofs are supporting only,
      // not a substitute for the run-2 direct evidence. No native probe uses the generic pendingErrnos branch
      // (pendingParentTriage expected empty).
      const fkMissing = await tryForeignKey(
        client,
        "idm_fk",
        "fk_missing",
        stored.authDb,
        "no_such_table",
        PROBE_EXPECTATIONS.fkMissing,
      );
      assert.equal(fkMissing.accepted, false, "a foreign key to a nonexistent table is refused");
      assert.equal(
        typeof fkMissing.errno,
        "number",
        `expected a real server errno, got ${JSON.stringify(fkMissing)}`,
      );
      assert.equal(
        typeof fkMissing.sqlState,
        "string",
        `expected a real SQLSTATE, got ${JSON.stringify(fkMissing)}`,
      );
      assert.ok(fkMissing.message.length > 0, "the expected refusal carries a message");
      diagnostic["serverFk"] = { exact: fkExact, missing: fkMissing, variant: fkVariant };
      if (setting === 0) {
        notes.push(
          "setting 0 server lookup leniency is platform-dependent (case-insensitive filesystems); recorded, not asserted — the driver's identity fold is exact by design",
        );
      } else {
        assert.equal(
          fkVariant.accepted,
          checkerVariantAccepted,
          `server FK acceptance and checker acceptance agree at setting ${setting} (server ${fkVariant.accepted}, checker ${checkerVariantAccepted})`,
        );
      }

      // ---- Non-ASCII pairs (decision item 11, fail-closed). Exact-spelling controls are accepted
      // at every setting; genuine non-ASCII variant declarations get the DEDICATED fail-closed
      // refusal at settings 1/2 (ordinary missing at setting 0). Server FK answers for variants
      // are recorded only for evidence-based observedErrnos — fkUnicodeVariant observes 1824
      // (discovery run 3 sigma/ος cases, settings 1/2); the setting-0 call routes by EXACT
      // identity (unicodeVariantProbeExpectation, never loop indices): the run-5-proven ΟΣ→ος
      // idm_sigma identity observes 1824 (fkUnicodeVariantSetting0SigmaFinal), the run-6-proven
      // ΟΣ→οσ idm_sigma identity observes 1824 (fkUnicodeVariantSetting0SigmaNormal) and the
      // run-7-proven İ→i+U+0307 idm_dotted identity observes 1824
      // (fkUnicodeVariantSetting0Dotted); every other identity gets the generic EMPTY
      // fkUnicodeVariantSetting0 fallback so its strict packets stop as-is for parent manual
      // classification and never inherit another identity's evidence. Other strict errors rethrow as-is; the driver intentionally refuses aliases the
      // server may accept, and refusal is NOT mandatory (success returns accepted:true without the
      // classifier). Review turn 30 diagnostic capture: each pair's MUTABLE result entry is
      // assigned BEFORE any exact/variant awaited work with a phase marker updated as steps
      // complete, and each current variant is created and appended BEFORE its withCheckContext —
      // discovery run 3 emitted unicodeResults {} because the old end-of-iteration assignment
      // lost the failing iteration. A catch around the complete exact/variant body attaches a
      // NON-THROWING, JSON-safe snapshot (attachErrorSnapshot) to the current pair/variant and
      // then rethrows the IDENTICAL original object. Review turns 38/42/44: setting-0 runs 5, 6
      // and 7 natively exercised THIS capture path for the three routed stops only — run 5 stopped
      // at pair phase variant-1-fk / current variant phase fk (ΟΣ→ος); run 6 kept the completed
      // final-sigma entry at phase done with its recorded 1824 while normal sigma stopped at pair
      // phase variant-2-fk / current phase fk (ΟΣ→οσ); run 7 kept BOTH sigma entries at phase done
      // with their recorded 1824 evidence and the exact-İ positive checker+FK control accepted,
      // while the dotted variant stopped at pair phase variant-1-fk / current phase fk
      // (İ→i+U+0307, totalBroadReads 12) — checker messages plus JSON-safe
      // message/errno/sqlState/sqlMessage/code/sql snapshots, diagnostic JSON emitted, the
      // identical original mysql2 error rethrown, and seven databases cleaned with
      // postCleanupVerified=true. No claim for other error shapes or unknown identities.
      const unicodeResults: Record<string, unknown> = {};
      diagnostic["unicodeResults"] = unicodeResults;
      for (const pair of UNICODE_PAIRS) {
        const entry = unicode[pair.created];
        if (entry === undefined || entry.stored === null) {
          // Only setting 0 reaches here (settings 1/2 rethrew at creation): record-only there.
          assert.equal(
            setting,
            0,
            `required Unicode pair ${JSON.stringify(pair.created)} is missing at setting ${setting}`,
          );
          continue;
        }
        const storedName = entry.stored;
        const jsFold = foldConnectionName(pair.created, setting);
        // The mutable pair entry, assigned before any exact/variant awaited work.
        const variants: unknown[] = [];
        const pairResult: Record<string, unknown> = {
          jsFold,
          phase: "started",
          stored: storedName,
          variants,
        };
        unicodeResults[pair.created] = pairResult;
        let currentVariant: Record<string, unknown> | undefined;
        try {
          // Exact-spelling control: declaring the stored spelling is accepted at every setting,
          // and the server accepts an exact positive FK control referencing it.
          pairResult.phase = "exact-checker";
          const exactMessages = await withCheckContext(
            exactTarget,
            `unicode-${pair.created}-exact`,
            measurements,
            (context) => mismatchesOf(context, { tables: [handTable(pair.db, storedName)] }),
          );
          assert.deepEqual(
            exactMessages,
            [],
            `exact stored spelling ${JSON.stringify(storedName)} accepted at setting ${setting}`,
          );
          pairResult.exactMessages = exactMessages;
          pairResult.phase = "exact-fk";
          const fkExactUnicode = await tryForeignKey(
            client,
            "idm_fk",
            `fk_${pair.db}_exact`,
            pair.db,
            storedName,
            PROBE_EXPECTATIONS.fkExactUnicode,
          );
          assert.equal(
            fkExactUnicode.accepted,
            true,
            `server accepts the exact stored spelling ${JSON.stringify(storedName)} at setting ${setting}`,
          );
          pairResult.exact = { fk: fkExactUnicode, messages: exactMessages };
          // Genuine variant probes: non-ASCII spellings different from the stored one.
          let index = 0;
          for (const variantName of [pair.created, ...pair.variants]) {
            if (variantName === storedName || isAscii(variantName)) {
              continue;
            }
            index += 1;
            // The current variant is created and appended BEFORE withCheckContext, so
            // checker-side failures also retain the iteration; it is updated as each step
            // completes (messages, FK result, refusal state, phase).
            const variantResult: Record<string, unknown> = { name: variantName, phase: "checker" };
            variants.push(variantResult);
            currentVariant = variantResult;
            pairResult.phase = `variant-${index}-checker`;
            const messages = await withCheckContext(
              exactTarget,
              `unicode-${pair.created}-variant-${index}`,
              measurements,
              (context) => mismatchesOf(context, { tables: [handTable(pair.db, variantName)] }),
            );
            variantResult.messages = messages;
            variantResult.phase = "fk";
            pairResult.phase = `variant-${index}-fk`;
            // Review turns 38/42/44: IDENTITY-BASED routing (never loop indices) via
            // unicodeVariantProbeExpectation on the exact pair/stored/variant identity. Settings
            // 1/2 keep fkUnicodeVariant; setting 0 routes the run-5-proven ΟΣ→ος idm_sigma
            // identity to fkUnicodeVariantSetting0SigmaFinal, the run-6-proven ΟΣ→οσ idm_sigma
            // identity to fkUnicodeVariantSetting0SigmaNormal, the run-7-proven İ→i+U+0307
            // idm_dotted identity to fkUnicodeVariantSetting0Dotted, and every other identity to
            // the generic EMPTY fkUnicodeVariantSetting0 fallback (strict packets stop as-is for
            // parent manual classification).
            const fk = await tryForeignKey(
              client,
              "idm_fk",
              `fk_${pair.db}_v${index}`,
              pair.db,
              variantName,
              unicodeVariantProbeExpectation({
                created: pair.created,
                database: pair.db,
                setting,
                storedName,
                variantName,
              }),
            );
            variantResult.fk = fk;
            const refused = messages.some((message) => message.includes(ALIAS));
            variantResult.refused = refused;
            if (setting === 0) {
              assert.ok(
                messages.some((message) => message.includes("is missing")) && !refused,
                `setting 0 exact identity: variant ${JSON.stringify(variantName)} is ordinarily missing, got ${messages.join("; ")}`,
              );
              notes.push(
                `setting 0 non-ASCII variant ${JSON.stringify(variantName)}: server FK answer recorded (platform-dependent lookup), checker exactness asserted`,
              );
            } else {
              assert.ok(
                refused,
                `setting ${setting} must refuse the unproven non-ASCII alias ${JSON.stringify(variantName)} with the dedicated diagnostic, got ${messages.join("; ")}`,
              );
              // The wording is a truthful disjunction ("is missing or has an unproven non-ASCII
              // alias … cannot rule out"), not the old assertive claim and not a bare ordinary
              // missing: it never claims an alias exists.
              assert.ok(
                messages.some(
                  (message) =>
                    message.includes("is missing or has") && message.includes("cannot rule out"),
                ),
                `the dedicated refusal is a truthful disjunction, got ${messages.join("; ")}`,
              );
              assert.ok(
                !messages.some((message) => message.trimEnd().endsWith(" is missing")),
                "the dedicated refusal is not a bare ordinary missing table",
              );
            }
            variantResult.phase = "done";
            pairResult.phase = `variant-${index}-done`;
            currentVariant = undefined;
          }
          pairResult.phase = "done";
        } catch (error) {
          // Attach a NON-THROWING, JSON-safe plain snapshot to the current pair (and the current
          // variant when one is in flight), then rethrow the IDENTICAL original object — never
          // continue, never replace the error, never attach raw/circular Error objects that could
          // make a later JSON.stringify(diagnostic) mask the primary failure.
          attachErrorSnapshot(pairResult, error);
          if (currentVariant !== undefined) {
            attachErrorSnapshot(currentVariant, error);
          }
          throw error;
        }
      }

      // ---- Executor-level probes.
      if (setting === 1) {
        // Uppercase external declaration refused BEFORE GET_LOCK and before any write or catalog read.
        const statements: string[] = [];
        const broadReads: BroadRead[] = [];
        const opener = (target: MysqlTarget, settings?: MysqlSessionSettings) =>
          Effect.map(openConnection(target, settings), (connection): MysqlConnection => {
            const recorded: Recorded = { broadReads, broadRows: [], statements };
            return wrapConnection(connection, recorded, tracker);
          });
        try {
          const desired = modelOf(
            "DECLARE EXTERNAL TABLE IDM_AUTH.P (a INT NOT NULL, PRIMARY KEY (a));",
          );
          const m1 = migrationSource({
            down: "DROP TABLE idm_app.t1",
            id: 1,
            up: "CREATE TABLE idm_app.t1 (a INT NOT NULL)",
          });
          const error = await Effect.runPromise(
            Effect.flip(
              applyMigrations(cluster.target(stored.appDb), [m1], desired, verify).pipe(
                Effect.provideService(ConnectionOpener, opener),
              ),
            ),
          );
          assert.ok(error instanceof MysqlExecutionError, String(error));
          assert.ok(error.message.includes(lowerCaseNamesMessage), error.message);
          assert.ok(error.message.includes("IDM_AUTH"), error.message);
          assert.deepEqual(error.appliedIds, []);
          assert.ok(
            !statements.some((sql) => sql.includes("GET_LOCK")),
            "the refusal happens before GET_LOCK",
          );
          assert.ok(
            !statements.some((sql) => sql === BROAD_TABLES_READ),
            "the refusal happens before any catalog read",
          );
          assert.ok(
            !statements.some((sql) => /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/i.test(sql)),
            "the refusal happens before any write",
          );
          diagnostic["executorRefusal"] = {
            broadReadCount: broadReads.length,
            message: error.message,
            statements: statements.length,
          };
        } finally {
          measurements.push({
            broadReads: broadReads.map((read) => ({ ...read })),
            context: "executor-refusal",
          });
        }
      }

      if (setting === 2) {
        // Fold acceptance end to end: a lowercase declaration against the mixed-case stored table
        // applies cleanly through the whole executor (preflight, repeat, statements, recheck).
        await client.query("CREATE DATABASE idm_run");
        const m1 = migrationSource({
          down: "DROP TABLE idm_app2.t",
          id: 1,
          up: "CREATE DATABASE idm_app2;\nCREATE TABLE idm_app2.t (a INT NOT NULL)",
        });
        const statements: string[] = [];
        const broadReads: BroadRead[] = [];
        const opener = (target: MysqlTarget, settings?: MysqlSessionSettings) =>
          Effect.map(openConnection(target, settings), (connection): MysqlConnection => {
            const recorded: Recorded = { broadReads, broadRows: [], statements };
            return wrapConnection(connection, recorded, tracker);
          });
        try {
          const desired = modelOf(`
          CREATE DATABASE idm_app2;
          DECLARE EXTERNAL TABLE ${variantAuthDb}.${variantAuthTable} (a INT NOT NULL, PRIMARY KEY (a));
          CREATE TABLE idm_app2.t (a INT NOT NULL);
        `);
          const result = await Effect.runPromise(
            applyMigrations(cluster.target("idm_run"), [m1], desired, verify).pipe(
              Effect.provideService(ConnectionOpener, opener),
            ),
          );
          assert.deepEqual(result.appliedIds, [1], "setting 2 fold acceptance end to end");
          // Non-vacuous against skipped external checks: exactly THREE broad reads (fresh preflight
          // + migration repeat + final no-op recheck — the established N+2 flow for N=1) and both
          // follow-ups with the RESOLVED STORED spelling.
          assert.equal(
            broadReads.length,
            3,
            "preflight + migration repeat + final no-op recheck each read the broad statement",
          );
          assert.ok(
            statements.includes(
              mysqlExternalCatalogQueries.columns(stored.authDb, stored.authTable),
            ),
            "the executor's COLUMNS follow-up used the resolved stored spelling",
          );
          assert.ok(
            statements.includes(
              mysqlExternalCatalogQueries.statistics(stored.authDb, stored.authTable),
            ),
            "the executor's STATISTICS follow-up used the resolved stored spelling",
          );
          // The managed effects actually happened: the managed table and the history row exist.
          const managed = await rowsOf(
            client,
            "SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'idm_app2' AND TABLE_NAME = 't'",
          );
          assert.equal(managed.length, 1, "the managed table idm_app2.t exists");
          const history = await rowsOf(
            client,
            `SELECT id FROM ${quoteName("idm_run")}.${quoteName("__uncutsql_migrations")} ORDER BY id`,
          );
          assert.deepEqual(
            history.map((row) => row["id"]),
            [1],
            "the history row for migration 1 exists",
          );
          diagnostic["executorApply"] = {
            appliedIds: result.appliedIds,
            broadReadCount: broadReads.length,
            historyIds: history.map((row) => row["id"]),
            managedTables: managed.map((row) => row["name"]),
          };
        } finally {
          measurements.push({
            broadReads: broadReads.map((read) => ({ ...read })),
            context: "executor-apply",
          });
        }

        // Non-ASCII variant refusal end to end (decision item 11): a re-run whose desired declares
        // an unproven non-ASCII alias fails at the no-op recheck with the dedicated diagnostic.
        const sigmaPair = UNICODE_PAIRS[0]!;
        const sigmaStored = unicode[sigmaPair.created]?.stored;
        if (sigmaStored === null || sigmaStored === undefined) {
          throw new Error("the sigma pair must be stored at setting 2");
        }
        const sigmaVariant = [sigmaPair.created, ...sigmaPair.variants].find(
          (name) => name !== sigmaStored && !isAscii(name),
        );
        assert.ok(sigmaVariant !== undefined, "a non-ASCII sigma variant exists");
        const unicodeStatements: string[] = [];
        const unicodeBroadReads: BroadRead[] = [];
        const unicodeOpener = (target: MysqlTarget, settings?: MysqlSessionSettings) =>
          Effect.map(openConnection(target, settings), (connection): MysqlConnection => {
            const recorded: Recorded = {
              broadReads: unicodeBroadReads,
              broadRows: [],
              statements: unicodeStatements,
            };
            return wrapConnection(connection, recorded, tracker);
          });
        try {
          const unicodeDesired = modelOf(`
          CREATE DATABASE idm_app2;
          DECLARE EXTERNAL TABLE ${sigmaPair.db}.${sigmaVariant} (a INT NOT NULL, PRIMARY KEY (a));
          CREATE TABLE idm_app2.t (a INT NOT NULL);
        `);
          const unicodeError = await Effect.runPromise(
            Effect.flip(
              applyMigrations(cluster.target("idm_run"), [m1], unicodeDesired, verify).pipe(
                Effect.provideService(ConnectionOpener, unicodeOpener),
              ),
            ),
          );
          assert.ok(unicodeError instanceof MysqlExecutionError, String(unicodeError));
          assert.ok(unicodeError.message.includes(ALIAS), unicodeError.message);
          assert.ok(unicodeError.message.includes("cannot rule out"), unicodeError.message);
          assert.deepEqual(unicodeError.appliedIds, []);
          // Non-vacuous against skipped external checks and against writes: the re-run has nothing
          // pending, so the refusal happens at the final no-op recheck — EXACTLY ONE broad read (no
          // fresh preflight, no per-migration repeat), no COLUMNS/STATISTICS follow-up (the zero-
          // match refusal issues none), and no migration/history/progress write of any kind.
          assert.equal(
            unicodeBroadReads.length,
            1,
            `the no-op recheck reads the broad statement exactly once, got ${unicodeBroadReads.length}`,
          );
          assert.ok(
            !unicodeStatements.some((sql) =>
              /^\s*(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|RENAME|TRUNCATE)\b/i.test(sql),
            ),
            `no migration/history/progress write: ${unicodeStatements.join(" | ")}`,
          );
          assert.ok(
            !unicodeStatements.some((sql) =>
              /WHERE TABLE_SCHEMA = '[^']+' AND TABLE_NAME = '/.test(sql),
            ),
            "the zero-match refusal issues no external follow-up reads (managed introspection reads use DATABASE()/IN forms)",
          );
          // Migration 1 and its managed DDL are preserved: the history row and the managed table
          // still exist after the refused re-run.
          const historyAfter = await rowsOf(
            client,
            `SELECT id FROM ${quoteName("idm_run")}.${quoteName("__uncutsql_migrations")} ORDER BY id`,
          );
          assert.deepEqual(
            historyAfter.map((row) => row["id"]),
            [1],
            "migration 1's history row survives the refused re-run",
          );
          const managedAfter = await rowsOf(
            client,
            "SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'idm_app2' AND TABLE_NAME = 't'",
          );
          assert.equal(managedAfter.length, 1, "the managed table idm_app2.t survives the refusal");
          diagnostic["executorUnicodeRefusal"] = {
            broadReadCount: unicodeBroadReads.length,
            historyIds: historyAfter.map((row) => row["id"]),
            managedTables: managedAfter.map((row) => row["name"]),
            message: unicodeError.message,
            statements: unicodeStatements.length,
          };
        } finally {
          measurements.push({
            broadReads: unicodeBroadReads.map((read) => ({ ...read })),
            context: "executor-unicode-refusal",
          });
        }
      }
    },
    tracker,
  );
};

for (const setting of [0, 1, 2] as const) {
  test(`identity matrix: lower_case_table_names=${setting}`, { skip: offSkip }, async (t) => {
    const diagnostic: Record<string, unknown> = { setting };
    // PD-09 amendment (review turn 27 triage): NO native probe carries pendingErrnos — fkMissing's
    // expected refusal was established by discovery run 2 (errno 1824 ER_FK_CANNOT_OPEN_PARENT,
    // SQLSTATE HY000) and moved to allowedErrnos — so this list is expected EMPTY unless a future
    // explicitly approved probe is added; the generic emission is retained so any future pending
    // set stays visible in every run's diagnostics, pass or fail. Record-only « any » probes:
    // fkVariantSetting0 observes errno 1824 from setting-0 run 4 (stored IDM_Auth.P, variant
    // idm_auth.p), fkUnicodeVariant observes errno 1824 from discovery run 3 sigma/ος at settings
    // 1/2, fkUnicodeVariantSetting0SigmaFinal observes errno 1824 from setting-0 run 5 (exact
    // ΟΣ→ος idm_sigma identity), fkUnicodeVariantSetting0SigmaNormal observes errno 1824 from
    // setting-0 run 6 (exact ΟΣ→οσ idm_sigma identity) and fkUnicodeVariantSetting0Dotted observes
    // errno 1824 from setting-0 run 7 (exact İ→i+U+0307 idm_dotted identity) — all rethrow every
    // other strict error as-is — while the generic fkUnicodeVariantSetting0 fallback (every other
    // setting-0 Unicode variant identity) and unicodeSetting0Name retain EMPTY observed sets and
    // default identity-preserving rethrow for their strict errors (parent manual classification).
    diagnostic["pendingParentTriage"] = Object.values(PROBE_EXPECTATIONS)
      .filter((expectation) => expectation.pendingErrnos.length > 0)
      .map((expectation) => ({
        pendingErrnos: expectation.pendingErrnos,
        probe: expectation.probe,
      }));
    // Every context's broad-read records are aggregated here, labelled by context, before its
    // connection closes; totalBroadReads is computed from these emitted records in the finally.
    const measurements: MeasureLog[] = [];
    diagnostic["measurements"] = measurements;
    const totalBroadReads = () =>
      measurements.reduce((total, log) => total + log.broadReads.length, 0);

    if (config.kind === "external") {
      // PD-06 (review turn 19, parent decision): external-URL identity mode is only for a
      // DEDICATED test server with an explicit no-concurrent-DDL precondition and run-unique
      // database identities — not a general shared-server cleanup/ownership proof. Require the
      // explicit opt-in before anything runs against the external server; otherwise refuse with
      // an actionable message.
      requireDedicatedExternalServer(process.env);
      // External URL mode: run ONLY the setting the server actually runs, skip the others
      // explicitly, and clean up EXACTLY the databases this run created (externalCluster.stop()
      // is a no-op and the server is shared). The cleanup state machine guarantees: nonmatching
      // skips and identity-read failures issue zero DROPs (never armed, nothing tracked);
      // preflight refuses name collisions before any creation; only successful plain creates are
      // tracked — IF NOT EXISTS, executable-comment statements and unknown-outcome creates are
      // recorded ambiguous so the cleanup fails visibly rather than guessing or leaking; a
      // post-cleanup SCHEMATA read verifies against the pre-run snapshot that every run-created
      // stored spelling is gone and every preexisting schema remains; a cleanup failure never
      // replaces the primary failure.
      const cluster = externalCluster(config.url);
      const tracker = externalModeCleanup();
      const planned = createdDatabases(setting, spellings(setting));
      let primary: unknown;
      // The pre-run schema snapshot for the post-cleanup verification (review turn 18 blocker 6),
      // and whether this run actually created anything — only then is the verification
      // meaningful (nonmatching skips and preflight refusals create nothing).
      let preexisting: readonly string[] = [];
      let probesRan = false;
      try {
        const actual = await withClient(cluster, undefined, async (client) => {
          const [row] = await rowsOf(client, "SELECT @@GLOBAL.lower_case_table_names AS n");
          return Number(row!["n"]);
        });
        diagnostic["externalSetting"] = actual;
        if (actual !== setting) {
          t.skip(
            `external server runs lower_case_table_names=${actual}; this test targets ${setting} — only the matching setting runs against an external server`,
          );
        } else {
          // The setting matched: from here on creations are tracked and cleaned. Preflight
          // refuses collisions with preexisting schemas before anything is created.
          tracker.arm();
          // Snapshot the pre-run SCHEMATA set BEFORE anything is created: the post-cleanup
          // verification compares against it — DROP IF EXISTS success alone proves neither that
          // every run-created stored spelling is gone nor that preexisting schemas remain.
          preexisting = await withClient(cluster, undefined, async (client) =>
            (await rowsOf(client, SCHEMATA_READ)).map((row) => String(row["name"])),
          );
          diagnostic["preexistingSchemas"] = [...preexisting].sort();
          await withClient(cluster, undefined, (client) => tracker.preflight(client, planned));
          probesRan = true;
          await probeSetting(cluster, setting, diagnostic, measurements, tracker);
        }
      } catch (error) {
        primary = error;
      }
      diagnostic["totalBroadReads"] = totalBroadReads();
      // finishExternalRun ALWAYS emits the diagnostics — a cleanup-only failure must not
      // suppress the measurements — and returns the failure to rethrow (the primary one when
      // both exist, otherwise the cleanup failure).
      const failure = await finishExternalRun({
        cleanup: () =>
          withClient(cluster, undefined, async (client) => {
            // Review turn 19 blocker 5: capture a cleanup failure and STILL attempt the
            // post-cleanup verification whenever the snapshot exists and probes ran — both
            // outcomes and the cleaned/tracked evidence are emitted, and both failures are
            // preserved (the verification failure joins the cleanup failure).
            let cleanupFailure: unknown;
            let dropped: readonly string[] = [];
            try {
              dropped = await tracker.cleanup(client);
            } catch (error) {
              cleanupFailure = error;
              // Emitted separately so the cleanup detail survives even when an aggregate is
              // thrown later (review turn 20 item 3).
              diagnostic["cleanupError"] = String(error);
            }
            diagnostic["trackedDatabases"] = tracker.createdDatabases;
            if (dropped.length > 0) {
              diagnostic["cleanedDatabases"] = dropped;
            }
            if (probesRan) {
              // Post-cleanup name-set consistency under the PD-06 dedicated-server precondition
              // (review turn 18 blocker 6 / turn 19 blocker 6): re-read SCHEMATA and compare
              // with the pre-run snapshot — every run-created stored spelling must be gone and
              // every preexisting schema must remain. Attempted even when the cleanup threw.
              try {
                await verifyCleanupComplete(client, preexisting);
                diagnostic["postCleanupVerified"] = true;
              } catch (verifyError) {
                diagnostic["postCleanupVerificationFailure"] = String(verifyError);
                cleanupFailure =
                  cleanupFailure === undefined
                    ? verifyError
                    : new AggregateError(
                        [cleanupFailure, verifyError],
                        "cleanup and post-cleanup verification both failed",
                      );
              }
            }
            if (cleanupFailure !== undefined) {
              throw cleanupFailure;
            }
          }),
        emit: () => t.diagnostic(JSON.stringify(diagnostic)),
        primary,
        report: (cleanupFailure) => {
          // Review turn 20 item 3: emit aggregate failures without flattening — nested errors
          // are listed separately (emitCleanupFailure), and the closure already emitted the
          // cleanup (cleanupError) and verification (postCleanupVerificationFailure) failures
          // separately, so both outcomes survive even when the primary failure wins.
          emitCleanupFailure(diagnostic, cleanupFailure);
        },
      });
      if (failure !== undefined) {
        throw failure;
      }
      return;
    }

    // Embedded mode: one cluster per setting, supplied at initialization AND startup.
    let cluster: Cluster;
    try {
      cluster = await startEmbedded(embeddedOptions(setting));
    } catch (error) {
      // Setting 0 on a case-insensitive host: mysqld reports MY-010158 and refuses to start.
      // ONLY that specific error skips, with a visible reason and an actionable external-server
      // message; arbitrary startup failures propagate.
      const detail = `${String(error)} ${String((error as { cause?: unknown })?.cause ?? "")}`;
      if (setting === 0 && detail.includes("MY-010158")) {
        const reason =
          "setting 0 unsupported on this host: mysqld reported MY-010158 (case-insensitive data directory with lower_case_table_names=0). " +
          "Run against an external case-sensitive server with UNCUTSQL_MYSQL_URL=mysql://user@host — this file then runs only the matching setting.";
        diagnostic["unsupportedHost"] = reason;
        diagnostic["totalBroadReads"] = totalBroadReads();
        t.diagnostic(JSON.stringify(diagnostic));
        t.skip(reason);
        return;
      }
      throw error;
    }
    try {
      await probeSetting(cluster, setting, diagnostic, measurements);
    } finally {
      diagnostic["totalBroadReads"] = totalBroadReads();
      t.diagnostic(JSON.stringify(diagnostic));
      await cluster.stop();
    }
  });
}
