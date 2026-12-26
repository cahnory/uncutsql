// The external-URL mode cleanup state machine of externals-identity.native.test.ts (MYF-03
// identity matrix). An external server (UNCUTSQL_MYSQL_URL) is shared and persistent —
// externalCluster.stop() is a no-op — so the native file must clean up EXACTLY the databases its
// own run created: never preexisting ones, never on a nonmatching setting skip or an
// identity-read failure, and never let a cleanup failure replace the run's primary failure.
//
// State machine: idle → armed (the server's lower_case_table_names matched this test's setting;
// only then may probes create anything) → cleaned (a successful cleanup disarms, so a second
// cleanup issues zero statements — no double-drop; a failed or incomplete cleanup stays armed for
// a retry). `preflight` refuses name collisions before any creation; `track`/`wrap` record only
// SUCCESSFUL CREATE DATABASE statements whose success proves this run created the database;
// `cleanup` drops exactly the tracked names, only while armed, and issues zero statements
// otherwise or once cleaned. `finishExternalRun` owns the tail: clean up, ALWAYS emit the
// diagnostics, preserve the primary failure, and report a cleanup failure instead of replacing it
// or suppressing the emission. Pure fake-client tests: external-mode-cleanup.test.ts.
//
// Statement parsing is STRICT, never a guess. A small lexer recognizes exactly the CREATE
// DATABASE/SCHEMA forms the native file and the driver can emit — backtick-quoted names (with ``
// escaping), plain unquoted identifiers (MySQL's character class: ASCII alphanumerics, `_`, `$`,
// U+0080..U+FFFF — so comment delimiters `-`, `#`, `/` can never be absorbed into a name), leading
// whitespace and non-executable comments, the known options (DEFAULT/CHARACTER SET/CHARSET/
// COLLATE/ENCRYPTION with values) and a terminating semicolon. Three statement classes never
// parse and are recorded AMBIGUOUS, so the cleanup fails VISIBLY listing them after dropping the
// proven names — it never guesses a name to drop and never silently leaks one:
//   1. CREATE-DATABASE-like statements the lexer cannot strictly parse (unknown trailing token,
//      a second statement after the semicolon, an unterminated quote or comment, a `--` without
//      the whitespace MySQL requires);
//   2. statements containing an EXECUTABLE comment (/*! ... */ or versioned /*!12345 ... */),
//      which MySQL executes rather than treats as trivia — encountering one where trivia is
//      skipped makes the statement ambiguous, and a statement starting with one is never
//      classified "other" (review turn 18 blocker 1);
//   3. CREATE DATABASE IF NOT EXISTS, whose success proves nothing — a no-op against a
//      preexisting database also succeeds, and before/after catalog reads cannot exclude another
//      session's DDL between them (review turn 18 blocker 2) — and any CREATE-like statement
//      whose execution outcome is UNKNOWN because the connection failed after the server may
//      have applied it, unless the server demonstrably refused with a strict server packet —
//      positive safe-integer errno, valid five-character SQLSTATE, sqlMessage marker (review
//      turn 19 blocker 2; see isServerRefusal / trackUnknown / unknownDatabaseRefusal);
//   4. EVERY input that is not confidently scanned as a SINGLE statement (review turn 19
//      blocker 1 + turn 20 item 1 / PD-08): multi-statement inputs (the harness connects with
//      multipleStatements:true, so all statements execute — a non-CREATE first token never
//      classifies the input "other", and a later statement's refusal does not prove earlier
//      statements did not apply) AND uncertain quote/comment/backslash boundaries — quoted
//      backslashes (escape parity never proven; NO_BACKSLASH_ESCAPES not assumed), dangling or
//      unattributed backslashes, unterminated quotes/comments, nested comment openers, executable
//      comments anywhere, `--` without required whitespace. Detected by the conservative boundary
//      scanner scanInput, not a full SQL parser (PD-08: no complete parser is written; valid but
//      uncertain single statements may over-refuse with a visible INCOMPLETE — acceptable
//      test-only fail-closed; an uncertain input is never other/create and never silently leaks).
// External-URL mode itself is gated by PD-06 (requireDedicatedExternalServer): only a dedicated
// test server with an explicit no-concurrent-DDL precondition and run-unique identities may run
// it, confirmed by an explicit opt-in; verifyCleanupComplete then proves name-set consistency
// UNDER that precondition, not ownership on an unrestricted shared server.
// After the drops, `verifyCleanupComplete` re-reads SCHEMATA and compares with the pre-run
// snapshot, proving every run-created stored spelling is gone and every preexisting schema
// remains — DROP IF EXISTS success alone proves neither (review turn 18 blocker 6).
import { quoteName } from "@uncutsql/mysql/native-testing";

/** The minimal query surface the state machine and the native file's helpers need. */
export interface SqlClient {
  query(sql: string): Promise<[unknown, unknown]>;
}

/** The read the collision preflight and the IF NOT EXISTS evidence issue, answered by the fakes. */
export const SCHEMATA_READ = "SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA";

/** The exact SCHEMA_NAME spellings visible to this same connection. */
const schemaNames = async (client: SqlClient): Promise<readonly string[]> => {
  const [rows] = await client.query(SCHEMATA_READ);
  return (rows as Record<string, unknown>[]).map((row) => String(row["name"]));
};

/**
 * Whether an error is a demonstrated SERVER-SIDE refusal: a strict MySQL server-error packet —
 * a positive safe-integer errno, a valid exactly-five-character uppercase SQLSTATE, and the
 * nonempty sqlMessage marker mysql2 copies from the packet (review turn 19 blocker 2). Network
 * and client failures (ECONNREFUSED, PROTOCOL_CONNECTION_LOST) and malformed fields (errno 0,
 * NaN, empty or malformed SQLSTATE, missing sqlMessage) are NOT refusals: their server outcome
 * is unknown, so a CREATE-like statement that threw one must be treated as « may have applied ».
 */
export const isServerRefusal = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const errno = (error as { errno?: unknown }).errno;
  const sqlState = (error as { sqlState?: unknown }).sqlState;
  const sqlMessage = (error as { sqlMessage?: unknown }).sqlMessage;
  return (
    typeof errno === "number" &&
    Number.isSafeInteger(errno) &&
    errno > 0 &&
    typeof sqlState === "string" &&
    /^[0-9A-Z]{5}$/.test(sqlState) &&
    typeof sqlMessage === "string" &&
    sqlMessage.length > 0
  );
};

/** ER_BAD_DB_ERROR: the expected unknown-database refusal of the native variant-target probes. */
export const ER_BAD_DB_ERROR = 1049;

/**
 * ER_FK_CANNOT_OPEN_PARENT: fkMissing's established expected refusal — pinned against
 * mysql2@3.24.6's constants (lib/constants/errors.js: ER_FK_CANNOT_OPEN_PARENT = 1824) and
 * DIRECT discovery run 2 evidence (settings 1/2: errno 1824, SQLSTATE HY000, message "Failed to
 * open the referenced table 'no_such_table'", captured SQL referencing the intentionally
 * nonexistent parent). See PROBE_EXPECTATIONS.fkMissing for the full evidence record.
 */
export const ER_FK_CANNOT_OPEN_PARENT = 1824;

/** The recorded evidence of one probe's server refusal — an expected outcome or an observation. */
export interface ProbeRefusal {
  readonly errno: number;
  readonly message: string;
  readonly sqlState: string;
}

/**
 * A native probe's REQUIRED outcome (PD-09, parent design decision, review turn 22) — separated
 * from the refusal-errno classification:
 * - « success »: a positive control that must not error at all;
 * - « refusal »: the probe is refusal-deterministic — success fails its own assertions;
 * - « any »: record-only — success and a plausible refusal are BOTH recorded as observations;
 *   neither is a required expectation, so nothing implies refusal is mandatory.
 */
export type ProbeOutcome = "any" | "refusal" | "success";

/**
 * One probe's classification contract (PD-09 amendment, review turn 23 — WHITELIST, not
 * blacklist): the default for an unknown strict packet is ALWAYS rethrow as-is. The three
 * whitelist sets are the SOLE definition of recordable outcomes, each populated only from
 * recorded definition/prior-native evidence:
 * - « allowedErrnos »: established expected outcomes (exact allowed set);
 * - « observedErrnos »: record-only « any » probes' evidence-based observations — EMPTY when no
 *   evidence exists, in which case every strict error rethrows as-is for parent manual
 *   classification (success is still recorded by the caller);
 * - « pendingErrnos »: explicitly documented unconfirmed candidates whose packets wrap for
 *   parent triage (never an approval for insertion). The generic branch is RETAINED for future
 *   explicitly approved probes — NO native probe currently uses it (fkMissing's candidate was
 *   resolved by discovery run 2 into allowedErrnos [ER_FK_CANNOT_OPEN_PARENT]; see
 *   PROBE_EXPECTATIONS).
 * « rejectedErrnos » documents known NON-outcomes (authorization, parse, fixture collisions) and
 * rethrows them AS-IS first — defense in depth; the whitelist, not this list, defines
 * plausibility, so no enumeration of every possible error is attempted.
 */
export interface ProbeExpectation {
  readonly allowedErrnos: readonly number[];
  readonly observedErrnos: readonly number[];
  readonly outcome: ProbeOutcome;
  readonly pendingErrnos: readonly number[];
  readonly probe: string;
  readonly rejectedErrnos: readonly number[];
}

/**
 * Per-probe whitelist classification with DEFAULT RETHROW (PD-09 amendment, review turn 23): a
 * strict server packet ({@link isServerRefusal}) proves packet SHAPE only, never the probe
 * outcome, and an unknown strict packet NEVER becomes evidence or a triage wrapper. Ordering:
 * 1. network/client/malformed packets rethrow AS-IS — never recordable;
 * 2. documented non-outcomes (the probe's rejected set) rethrow AS-IS first — defense in depth;
 * 3. success-only probes rethrow any packet AS-IS;
 * 4. an errno in the probe's allowedErrnos returns the expected evidence;
 * 5. a record-only (« any ») probe returns evidence ONLY for its evidence-based observedErrnos;
 * 6. an errno in a probe's pendingErrnos wraps for parent triage — explicitly NOT approved for
 *    insertion into any set (generic branch retained; NO current native probe uses it);
 * 7. DEFAULT: every other strict packet — unlisted authorization errnos, unknown errnos like
 *    9999, plausible-but-unlisted errnos — rethrows AS-IS for parent manual classification.
 */
export const probeRefusal = (error: unknown, expectation: ProbeExpectation): ProbeRefusal => {
  if (!isServerRefusal(error)) {
    throw error;
  }
  const { errno, sqlState } = error as { errno: number; sqlState: string };
  const message = error instanceof Error ? error.message : String(error);
  if (expectation.rejectedErrnos.includes(errno)) {
    throw error;
  }
  if (expectation.outcome === "success") {
    throw error;
  }
  if (expectation.allowedErrnos.includes(errno)) {
    return { errno, message, sqlState };
  }
  if (expectation.outcome === "any" && expectation.observedErrnos.includes(errno)) {
    return { errno, message, sqlState };
  }
  if (expectation.pendingErrnos.includes(errno)) {
    throw new Error(
      `probe ${JSON.stringify(expectation.probe)}: unclassified plausible packet requiring parent triage (PD-09) — not approved for insertion into any allowed set; parent reviews errno/SQLSTATE/message and probe semantics before changing any set; server packet ${JSON.stringify({ errno, message, sqlState })}`,
      { cause: error },
    );
  }
  throw error;
};

/**
 * Documented non-outcome errnos shared by every SQL probe (PD-09 amendment, review turn 23) —
 * defense in depth only: the whitelist sets are the sole definition of recordable outcomes, so
 * this list never defines plausibility and no enumeration of every possible error is attempted.
 * Each entry is pinned against mysql2@3.24.6's own constants (lib/constants/errors.js) and the
 * pinned messages_to_clients.txt SQLSTATEs:
 * - 1044 ER_DBACCESS_DENIED_ERROR (42000) — database-level access denied;
 * - 1045 ER_ACCESS_DENIED_ERROR (28000) — general access denied;
 * - 1064 ER_PARSE_ERROR (42000) — the statement never parsed;
 * - 1142 ER_TABLEACCESS_DENIED_ERROR (42000) — table command denied (e.g. REFERENCES privilege);
 * - 1227 ER_SPECIFIC_ACCESS_DENIED_ERROR (42000) — "Access denied; you need (at least one of)
 *   the … privilege(s) for this operation" (the review turn 23 reproduction).
 * They mean the statement was never evaluated against the probed object, so they rethrow AS-IS
 * through every path. Per-probe rejected sets add probe-specific fixture collisions.
 */
const NON_OUTCOME_ERRNOS: readonly number[] = [1044, 1045, 1064, 1142, 1227];

/**
 * FK-probe rejections: 1050 means the CHILD table already exists (a leaked fixture from an
 * interrupted run), not an answer about the referenced table the probe asks about.
 */
const FK_REJECTED_ERRNOS: readonly number[] = [...NON_OUTCOME_ERRNOS, 1050];

/**
 * The per-probe classification contracts of externals-identity.native.test.ts (PD-09 amendment,
 * review turn 23 — WHITELIST): REQUIRED OUTCOME separated from errno classification; the default
 * for an unknown strict packet is rethrow as-is. Sets are populated ONLY from recorded
 * definition/prior-native evidence; empty observed/pending sets mean every strict error rethrows
 * as-is for parent manual classification (intended, and safer than codifying unknown errors).
 *
 * - fkExact, fkExactUnicode — outcome « success »; allowed/observed/pending empty; rejected
 *   non-outcomes + 1050. Evidence: probe definition (asserted positive controls; the server
 *   accepts the exact stored spelling).
 * - fkVariantFolded (settings 1/2) — outcome « success »; rejected non-outcomes + 1050. Evidence:
 *   probe definition (server/checker agreement assert under the proven ASCII fold) + prior serial
 *   log (accepted at setting 1).
 * - fkVariantSetting0 — outcome « any » (record-only: refusal is NOT mandatory, success still
 *   returns accepted:true without the classifier); observed [ER_FK_CANNOT_OPEN_PARENT=1824] —
 *   DIRECT observation LIMITED to setting-0 run 4 on the pinned MySQL 8.4.13.1 linux-x64/ext4 host
 *   (lower_case_table_names=0): stored IDM_Auth.P; the exact variant idm_auth.p had already been
 *   reported missing by the checker; original packet errno 1824, SQLSTATE HY000, code
 *   ER_FK_CANNOT_OPEN_PARENT (mysql2@3.24.6 constants), message "Failed to open the referenced
 *   table 'p'", captured FK SQL referencing idm_auth.p. Both the schema AND the table spellings
 *   differ, so this does NOT prove table-only case isolation, other variants/settings, or
 *   mandatory refusal; rejected non-outcomes + 1050. Every other strict packet rethrows
 *   identically.
 * - fkMissing — outcome « refusal » (deterministic); allowed [ER_FK_CANNOT_OPEN_PARENT=1824];
 *   observed EMPTY; pending EMPTY (no native probe uses the generic pending branch). DIRECT
 *   evidence — discovery run 2, settings 1 and 2: errno 1824, SQLSTATE HY000, code
 *   ER_FK_CANNOT_OPEN_PARENT (mysql2@3.24.6 constants: ER_FK_CANNOT_OPEN_PARENT = 1824),
 *   message "Failed to open the referenced table 'no_such_table'", captured SQL referencing the
 *   intentionally nonexistent parent (`idm_auth` at setting 1, retained `IDM_Auth` at
 *   setting 2); probe semantics at externals-identity.native.test.ts (the fkMissing call and
 *   its asserts). Setting-0 run 5 subsequently recorded errno 1824 / SQLSTATE HY000 and the
 *   no_such_table message on pinned MySQL 8.4.13.1 linux-x64/ext4; allowedErrnos remains [1824].
 *   Other errnos, including 1146 (NOT added to any
 *   set), follow the default identity-preserving rethrow; classification is errno-based. The repo non-InnoDB/view 1824 proofs
 *   (libs/mysql/tests/native/externals.ts) are supporting only, not a substitute for the run-2
 *   direct evidence. Rejected non-outcomes + 1050 (child fixture collision) + 1049 (the
 *   referenced database exists by fixture construction).
 * - fkUnicodeVariant — outcome « any » (record-only: refusal is NOT mandatory, success still
 *   returns accepted:true without the classifier); observed [ER_FK_CANNOT_OPEN_PARENT=1824] —
 *   DIRECT observation LIMITED to discovery run 3 sigma/ος cases, settings 1 and 2: errno 1824,
 *   SQLSTATE HY000, code ER_FK_CANNOT_OPEN_PARENT (mysql2@3.24.6 constants), message "Failed to
 *   open the referenced table 'ος'", captured SQL fk_idm_sigma_v2 (setting 1) / fk_idm_sigma_v1
 *   (setting 2) referencing idm_sigma.ος — the variant ς differs from the stored οσ (setting 1)
 *   and the retained ΟΣ (setting 2) per UNICODE_PAIRS/the variant loop. Explicitly NOT claimed:
 *   the İ pair or other variants. At setting 0, unicodeVariantProbeExpectation routes exact
 *   created/stored ΟΣ in idm_sigma with variant ος to fkUnicodeVariantSetting0SigmaFinal,
 *   variant οσ to fkUnicodeVariantSetting0SigmaNormal and exact created/stored İ in idm_dotted
 *   with variant i+U+0307 to fkUnicodeVariantSetting0Dotted below; every other setting-0 identity
 *   uses the empty generic fkUnicodeVariantSetting0 fallback. Rejected non-outcomes + 1050 (child
 *   fixture collision). Unknown errnos default to identical-object rethrow.
 * - fkUnicodeVariantSetting0 — outcome « any » (record-only); allowed/observed/pending ALL EMPTY;
 *   same FK rejected set as fkUnicodeVariant. The GENERIC setting-0 fallback for every Unicode
 *   variant identity EXCEPT the three specifically routed identities below (routed by
 *   unicodeVariantProbeExpectation): every strict packet rethrows as-is for parent manual
 *   classification — setting-0 evidence is never inherited across identities. Success is still
 *   recorded; refusal is NOT mandatory.
 * - fkUnicodeVariantSetting0SigmaFinal — outcome « any » (record-only); observed
 *   [ER_FK_CANNOT_OPEN_PARENT=1824]; allowed/pending EMPTY; same FK rejected set. DIRECT
 *   observation LIMITED to setting-0 run 5's exact identity — pair created/stored ΟΣ
 *   (U+039F U+03A3) in database idm_sigma, variant final sigma ος (U+03BF U+03C2): original
 *   packet errno 1824, SQLSTATE HY000, code ER_FK_CANNOT_OPEN_PARENT (mysql2@3.24.6 constants),
 *   message "Failed to open the referenced table 'ος'", captured SQL fk_idm_sigma_v1 referencing
 *   idm_sigma.ος. Explicitly NOT claimed: other settings/variants, general Unicode folding, or
 *   mandatory refusal (success still returns accepted:true without the classifier); normal sigma
 *   οσ and the dotted İ pair have their OWN run-6/run-7 expectations below. Every other strict
 *   packet rethrows identically; every setting-0 identity not routed above uses the generic EMPTY
 *   fallback.
 * - fkUnicodeVariantSetting0SigmaNormal — outcome « any » (record-only); observed
 *   [ER_FK_CANNOT_OPEN_PARENT=1824]; allowed/pending EMPTY; same FK rejected set. DIRECT
 *   observation LIMITED to setting-0 run 6's exact identity — pair created/stored ΟΣ
 *   (U+039F U+03A3) in database idm_sigma, variant normal sigma οσ (U+03BF U+03C3): original
 *   packet errno 1824, SQLSTATE HY000, code ER_FK_CANNOT_OPEN_PARENT (mysql2@3.24.6 constants),
 *   message "Failed to open the referenced table 'οσ'", captured SQL fk_idm_sigma_v2 referencing
 *   idm_sigma.οσ (serial log /tmp/mysql-identity-setting0-6.log). Explicitly NOT claimed: other
 *   settings/variants, general Unicode folding, or mandatory refusal (success still returns
 *   accepted:true without the classifier); the dotted İ pair has its OWN run-7 expectation below.
 *   Every other strict packet rethrows identically; every setting-0 identity not routed above
 *   uses the generic EMPTY fallback.
 * - fkUnicodeVariantSetting0Dotted — outcome « any » (record-only); observed
 *   [ER_FK_CANNOT_OPEN_PARENT=1824]; allowed/pending EMPTY; same FK rejected set. DIRECT
 *   observation LIMITED to setting-0 run 7's exact identity — pair created/stored İ (U+0130) in
 *   database idm_dotted, variant i + COMBINING DOT ABOVE (U+0069 U+0307): original packet errno
 *   1824, SQLSTATE HY000, code ER_FK_CANNOT_OPEN_PARENT (mysql2@3.24.6 constants), message
 *   "Failed to open the referenced table 'i̇'", captured SQL fk_idm_dotted_v1 referencing
 *   idm_dotted.i̇ (serial log /tmp/mysql-identity-setting0-7.log). Explicitly NOT claimed: other
 *   identities/settings/variants, general Unicode folding or normalization, or mandatory refusal
 *   (success still returns accepted:true without the classifier). Every other strict packet
 *   rethrows identically; every setting-0 identity not routed above uses the generic EMPTY
 *   fallback.
 * - mixVariantFolded (settings 1/2) — outcome « refusal »; allowed [1050]; rejected non-outcomes.
 *   Evidence: probe definition pins ER_TABLE_EXISTS_ERROR 1050 / SQLSTATE 42S01 + prior serial
 *   log (setting 1 refused 1050) + mysql2 constants/messages_to_clients.txt.
 * - unicodeSetting0Name — outcome « any » (record-only); observed EMPTY (setting-0 run 4 Unicode
 *   creation succeeded — no refusal errno evidence); rejected non-outcomes + 1007 + 1050
 *   (1007/1050 mean the fixture database/table already exists — a collision the preflight
 *   refuses — not an unsupported-name answer). Strict errors rethrow as-is for parent manual
 *   classification; refusal is NOT mandatory.
 * - schemaVariantFolded (proof b) — outcome « refusal »; allowed [1007]; rejected non-outcomes.
 *   Evidence: probe definition pins ER_DB_CREATE_EXISTS + mysql2 constants/messages file.
 * - nonAsciiSchemaAlias (proof b2) — outcome « any » (acceptance and refusal are both recorded);
 *   allowed [1007] only; rejected non-outcomes. Evidence: probe definition (the duplicate-schema
 *   outcome is required in every branch) + mysql2 constants/messages file.
 * - variantTargetConnection (setting-0 variant target, d1) — outcome « any »; allowed [1049]
 *   only; rejected non-outcomes. Evidence: ER_BAD_DB_ERROR (mysql2 constants), the documented
 *   unknown-database outcome (unknownDatabaseRefusal).
 */
export const PROBE_EXPECTATIONS = {
  fkExact: {
    allowedErrnos: [],
    observedErrnos: [],
    outcome: "success",
    pendingErrnos: [],
    probe: "fkExact",
    rejectedErrnos: FK_REJECTED_ERRNOS,
  },
  fkExactUnicode: {
    allowedErrnos: [],
    observedErrnos: [],
    outcome: "success",
    pendingErrnos: [],
    probe: "fkExactUnicode",
    rejectedErrnos: FK_REJECTED_ERRNOS,
  },
  fkMissing: {
    allowedErrnos: [ER_FK_CANNOT_OPEN_PARENT],
    observedErrnos: [],
    outcome: "refusal",
    pendingErrnos: [],
    probe: "fkMissing",
    rejectedErrnos: [...FK_REJECTED_ERRNOS, ER_BAD_DB_ERROR],
  },
  fkUnicodeVariant: {
    allowedErrnos: [],
    observedErrnos: [ER_FK_CANNOT_OPEN_PARENT],
    outcome: "any",
    pendingErrnos: [],
    probe: "fkUnicodeVariant",
    rejectedErrnos: FK_REJECTED_ERRNOS,
  },
  fkUnicodeVariantSetting0: {
    allowedErrnos: [],
    observedErrnos: [],
    outcome: "any",
    pendingErrnos: [],
    probe: "fkUnicodeVariantSetting0",
    rejectedErrnos: FK_REJECTED_ERRNOS,
  },
  fkUnicodeVariantSetting0Dotted: {
    allowedErrnos: [],
    observedErrnos: [ER_FK_CANNOT_OPEN_PARENT],
    outcome: "any",
    pendingErrnos: [],
    probe: "fkUnicodeVariantSetting0Dotted",
    rejectedErrnos: FK_REJECTED_ERRNOS,
  },
  fkUnicodeVariantSetting0SigmaFinal: {
    allowedErrnos: [],
    observedErrnos: [ER_FK_CANNOT_OPEN_PARENT],
    outcome: "any",
    pendingErrnos: [],
    probe: "fkUnicodeVariantSetting0SigmaFinal",
    rejectedErrnos: FK_REJECTED_ERRNOS,
  },
  fkUnicodeVariantSetting0SigmaNormal: {
    allowedErrnos: [],
    observedErrnos: [ER_FK_CANNOT_OPEN_PARENT],
    outcome: "any",
    pendingErrnos: [],
    probe: "fkUnicodeVariantSetting0SigmaNormal",
    rejectedErrnos: FK_REJECTED_ERRNOS,
  },
  fkVariantFolded: {
    allowedErrnos: [],
    observedErrnos: [],
    outcome: "success",
    pendingErrnos: [],
    probe: "fkVariantFolded",
    rejectedErrnos: FK_REJECTED_ERRNOS,
  },
  fkVariantSetting0: {
    allowedErrnos: [],
    observedErrnos: [ER_FK_CANNOT_OPEN_PARENT],
    outcome: "any",
    pendingErrnos: [],
    probe: "fkVariantSetting0",
    rejectedErrnos: FK_REJECTED_ERRNOS,
  },
  mixVariantFolded: {
    allowedErrnos: [1050],
    observedErrnos: [],
    outcome: "refusal",
    pendingErrnos: [],
    probe: "mixVariantFolded",
    rejectedErrnos: NON_OUTCOME_ERRNOS,
  },
  nonAsciiSchemaAlias: {
    allowedErrnos: [1007],
    observedErrnos: [],
    outcome: "any",
    pendingErrnos: [],
    probe: "nonAsciiSchemaAlias",
    rejectedErrnos: NON_OUTCOME_ERRNOS,
  },
  schemaVariantFolded: {
    allowedErrnos: [1007],
    observedErrnos: [],
    outcome: "refusal",
    pendingErrnos: [],
    probe: "schemaVariantFolded",
    rejectedErrnos: NON_OUTCOME_ERRNOS,
  },
  unicodeSetting0Name: {
    allowedErrnos: [],
    observedErrnos: [],
    outcome: "any",
    pendingErrnos: [],
    probe: "unicodeSetting0Name",
    rejectedErrnos: [...NON_OUTCOME_ERRNOS, 1007, 1050],
  },
  variantTargetConnection: {
    allowedErrnos: [ER_BAD_DB_ERROR],
    observedErrnos: [],
    outcome: "any",
    pendingErrnos: [],
    probe: "variantTargetConnection",
    rejectedErrnos: NON_OUTCOME_ERRNOS,
  },
} satisfies Record<string, ProbeExpectation>;

/**
 * Identity for the Unicode variant FK probe expectation routing (review turn 38). All five parts
 * are matched by exact codepoint equality — routing is IDENTITY-BASED, never loop-index-based,
 * so an unobserved variant can never inherit another variant's evidence.
 */
export interface UnicodeVariantProbeIdentity {
  readonly created: string;
  readonly database: string;
  readonly setting: number;
  readonly storedName: string;
  readonly variantName: string;
}

/**
 * Review turns 38/42/44 per-variant routing for the Unicode variant FK probe. Settings 1/2 keep
 * the existing fkUnicodeVariant expectation (its 1824 evidence is limited to the discovery run 3
 * sigma/ος cases there). Setting 0 routes ONLY the exact identities directly proven by serial
 * runs 5, 6 and 7 — created/stored ΟΣ (U+039F U+03A3), database idm_sigma, with variant final
 * sigma ος (U+03BF U+03C2, run 5) to fkUnicodeVariantSetting0SigmaFinal, variant normal sigma οσ
 * (U+03BF U+03C3, run 6) to fkUnicodeVariantSetting0SigmaNormal, and created/stored İ (U+0130),
 * database idm_dotted, with variant i + COMBINING DOT ABOVE (U+0069 U+0307, run 7) to
 * fkUnicodeVariantSetting0Dotted; EVERY other setting-0 identity (wrong stored/database/created
 * spellings, lookalikes, unknown variants) gets the generic EMPTY fkUnicodeVariantSetting0
 * fallback, so its strict packets still stop as-is for parent manual classification. No Unicode
 * normalization, folding or compatibility matching is invented here — every comparison is exact
 * codepoint equality.
 */
export const unicodeVariantProbeExpectation = (
  identity: UnicodeVariantProbeIdentity,
): ProbeExpectation => {
  if (identity.setting !== 0) {
    return PROBE_EXPECTATIONS.fkUnicodeVariant;
  }
  if (
    identity.created === "\u039F\u03A3" &&
    identity.storedName === "\u039F\u03A3" &&
    identity.database === "idm_sigma"
  ) {
    if (identity.variantName === "\u03BF\u03C2") {
      return PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaFinal;
    }
    if (identity.variantName === "\u03BF\u03C3") {
      return PROBE_EXPECTATIONS.fkUnicodeVariantSetting0SigmaNormal;
    }
  }
  if (
    identity.created === "\u0130" &&
    identity.storedName === "\u0130" &&
    identity.database === "idm_dotted" &&
    identity.variantName === "\u0069\u0307"
  ) {
    return PROBE_EXPECTATIONS.fkUnicodeVariantSetting0Dotted;
  }
  return PROBE_EXPECTATIONS.fkUnicodeVariantSetting0;
};

/**
 * The native d1 oracle's classification of a variant-target connection failure (review turn 19
 * blocker 2): ONLY the expected unknown-database refusal — a strict server packet (see
 * {@link isServerRefusal}) with errno 1049 — is returned as evidence that the server did not
 * resolve the variant spelling. Authentication, network (ECONNREFUSED) and fixture failures
 * return null so the caller rethrows them rather than recording platform coverage. Delegates to
 * {@link probeRefusal} so the 1049 rule has a single source of truth (PD-09, review turn 22).
 */
export const unknownDatabaseRefusal = (error: unknown): ProbeRefusal | null => {
  try {
    return probeRefusal(error, PROBE_EXPECTATIONS.variantTargetConnection);
  } catch {
    return null;
  }
};

/** Bounds for the JSON-safe diagnostic snapshot (review turn 30). */
const SNAPSHOT_STRING_LIMIT = 512;
const SNAPSHOT_DEPTH_LIMIT = 4;
const SNAPSHOT_ARRAY_LIMIT = 8;
const SNAPSHOT_KEY_LIMIT = 16;

const boundSnapshotString = (value: string): string =>
  value.length <= SNAPSHOT_STRING_LIMIT
    ? value
    : `${value.slice(0, SNAPSHOT_STRING_LIMIT)}…[truncated]`;

/**
 * Converts an arbitrary value to a JSON-safe plain value (review turn 30): bigints become strings
 * (JSON.stringify throws on them), non-finite numbers become strings, circular structures stop at
 * the depth limit, arrays and object key counts are bounded, and Error instances are snapshotted
 * as plain objects (name/message plus enumerable packet fields and a bounded cause) — raw Error
 * objects are never returned.
 */
const jsonSafeValue = (value: unknown, depth: number): unknown => {
  if (value === null || value === undefined) {
    return null;
  }
  switch (typeof value) {
    case "string":
      return boundSnapshotString(value);
    case "number":
      return Number.isFinite(value) ? value : boundSnapshotString(String(value));
    case "boolean":
      return value;
    case "bigint":
      return boundSnapshotString(value.toString());
    case "object": {
      if (depth >= SNAPSHOT_DEPTH_LIMIT) {
        return "[depth limit]";
      }
      if (Array.isArray(value)) {
        return value.slice(0, SNAPSHOT_ARRAY_LIMIT).map((item) => jsonSafeValue(item, depth + 1));
      }
      const out: Record<string, unknown> = {};
      const source = value as Record<string, unknown>;
      if (value instanceof Error) {
        out.name = boundSnapshotString(value.name);
        out.message = boundSnapshotString(value.message);
      }
      let keys = 0;
      for (const key of Object.keys(source)) {
        if (keys >= SNAPSHOT_KEY_LIMIT) {
          out["…"] = "[key limit]";
          break;
        }
        out[boundSnapshotString(key)] = jsonSafeValue(source[key], depth + 1);
        keys += 1;
      }
      if (value instanceof Error && "cause" in value) {
        // Error.cause may be non-enumerable (new Error(msg, { cause })), so read it explicitly.
        out.cause = jsonSafeValue((value as { cause?: unknown }).cause, depth + 1);
      }
      return out;
    }
    default:
      return boundSnapshotString(String(value));
  }
};

/**
 * NON-THROWING, JSON-safe plain snapshot of an error for diagnostic emission (review turn 30):
 * the message plus the available packet fields (errno, sqlState, sqlMessage, code, sql) and
 * safely bounded cause details. Strings are truncated, object depth/key counts and array lengths
 * are bounded, bigints become strings, and circular structures stop at the depth limit — so
 * attaching this to a diagnostic can never throw, never attaches raw/circular Error objects, and
 * a later JSON.stringify(diagnostic) cannot fail on it or mask the primary failure. Any internal
 * failure (e.g. a throwing getter or Proxy) falls back to a minimal snapshot.
 */
export const errorSnapshot = (error: unknown): Record<string, unknown> => {
  try {
    const snapshot: Record<string, unknown> = {
      message: boundSnapshotString(error instanceof Error ? error.message : String(error)),
    };
    if (typeof error === "object" && error !== null) {
      const record = error as Record<string, unknown>;
      for (const field of ["errno", "sqlState", "sqlMessage", "code", "sql"] as const) {
        const value = record[field];
        if (value !== undefined) {
          snapshot[field] = jsonSafeValue(value, 0);
        }
      }
      if ("cause" in record) {
        snapshot.cause = jsonSafeValue(record.cause, 1);
      }
    }
    return snapshot;
  } catch {
    return { message: "[snapshot unavailable]" };
  }
};

/**
 * Attaches a JSON-safe error snapshot to a mutable diagnostic entry (review turn 30),
 * NON-THROWING: the entry keeps its phase/current-iteration markers, and the original error
 * object is never attached — a later JSON.stringify(diagnostic) cannot fail on it or mask the
 * primary failure. The caller rethrows the IDENTICAL original error object afterwards.
 */
export const attachErrorSnapshot = (entry: Record<string, unknown>, error: unknown): void => {
  entry.error = errorSnapshot(error);
};

/** The opt-in env var confirming the PD-06 dedicated-server precondition for external-URL mode. */
export const DEDICATED_EXTERNAL_ENV = "UNCUTSQL_MYSQL_EXTERNAL_DEDICATED";

/**
 * PD-06 gate (review turn 19, parent decision): external-URL identity mode is only for a
 * DEDICATED test server with an explicit no-concurrent-DDL precondition and run-unique database
 * identities — it is not a general shared-server cleanup or ownership proof. Require the explicit
 * opt-in before external mode runs; otherwise refuse with an actionable message. Test-only
 * infrastructure: production driver behavior and public supportsExternals are unchanged.
 */
export const requireDedicatedExternalServer = (
  env: Readonly<Record<string, string | undefined>>,
): void => {
  if (env[DEDICATED_EXTERNAL_ENV] === "1") {
    return;
  }
  throw new Error(
    `refusing external-URL mode (UNCUTSQL_MYSQL_URL) without the dedicated-server opt-in: set ${DEDICATED_EXTERNAL_ENV}=1 only on a dedicated test server with no concurrent DDL and run-unique database identities, or unset UNCUTSQL_MYSQL_URL to use the embedded server`,
  );
};

/** The proven ASCII fold (ASCII letters only), the preflight's conservative collision compare. */
const asciiFold = (name: string): string =>
  name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** The result of strictly parsing one statement as a CREATE DATABASE. */
type CreateForm =
  | { readonly kind: "create"; readonly name: string }
  | { readonly kind: "if-not-exists"; readonly name: string }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "other" };

/** MySQL's unquoted-identifier characters: ASCII alphanumerics, `_`, `$`, and U+0080..U+FFFF. */
const isIdentifierCodePoint = (codePoint: number): boolean =>
  (codePoint >= 0x30 && codePoint <= 0x39) ||
  (codePoint >= 0x41 && codePoint <= 0x5a) ||
  (codePoint >= 0x61 && codePoint <= 0x7a) ||
  codePoint === 0x5f ||
  codePoint === 0x24 ||
  codePoint > 0x7f;

const isWhitespace = (codePoint: number): boolean =>
  codePoint === 0x20 ||
  codePoint === 0x09 ||
  codePoint === 0x0a ||
  codePoint === 0x0d ||
  codePoint === 0x0c;

/** The width of one code point in UTF-16 code units. */
const width = (codePoint: number): number => (codePoint > 0xffff ? 2 : 1);

/**
 * Skip trivia — whitespace and the three MySQL comment forms — from `pos`. Returns the new
 * position, or null when the trivia is malformed (an unterminated block comment, or a `--` not
 * followed by the whitespace or control character MySQL requires): the caller then marks the
 * statement ambiguous rather than guessing.
 */
const skipTrivia = (sql: string, pos: number): number | null => {
  let current = pos;
  for (;;) {
    while (current < sql.length) {
      const codePoint = sql.codePointAt(current) ?? 0;
      if (!isWhitespace(codePoint)) {
        break;
      }
      current += width(codePoint);
    }
    if (sql.startsWith("--", current)) {
      const after = sql.codePointAt(current + 2);
      // MySQL requires a whitespace or control character after the second dash.
      if (after === undefined || (!isWhitespace(after) && after > 0x20)) {
        return null;
      }
      const end = sql.indexOf("\n", current + 2);
      current = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (sql.startsWith("#", current)) {
      const end = sql.indexOf("\n", current + 1);
      current = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (sql.startsWith("/*", current)) {
      // Executable comments (/*! ... */ and versioned /*!12345 ... */) are EXECUTED by MySQL,
      // not trivia (review turn 18 blocker 1): skipping them could hide a CREATE DATABASE, and
      // a statement that starts with one must never classify as "other". They make the trivia
      // unparseable here, so every caller marks the statement ambiguous and the cleanup fails
      // visibly instead of leaking. Optimizer hints (/*+ ... */) are not executable SQL and
      // stay skippable.
      if (sql.startsWith("/*!", current)) {
        return null;
      }
      const end = sql.indexOf("*/", current + 2);
      if (end === -1) {
        return null;
      }
      current = end + 2;
      continue;
    }
    return current;
  }
};

/** Read a case-insensitive keyword at `pos`, requiring a word boundary; null when absent. */
const readKeyword = (sql: string, pos: number, keyword: string): number | null => {
  const end = pos + keyword.length;
  if (sql.slice(pos, end).toUpperCase() !== keyword) {
    return null;
  }
  const next = sql.codePointAt(end);
  if (next !== undefined && isIdentifierCodePoint(next)) {
    return null; // No word boundary: DATABASEX is not DATABASE.
  }
  return end;
};

/** Read a database name at `pos`: backtick-quoted (with `` escaping) or a plain identifier. */
const readName = (
  sql: string,
  pos: number,
): { readonly name: string; readonly pos: number } | null => {
  if (sql.startsWith("`", pos)) {
    let current = pos + 1;
    let name = "";
    for (;;) {
      if (current >= sql.length) {
        return null; // Unterminated quoted name.
      }
      const codePoint = sql.codePointAt(current) ?? 0;
      if (codePoint === 0x60) {
        if (sql.startsWith("``", current)) {
          name += "`";
          current += 2;
          continue;
        }
        if (name.length === 0) {
          return null; // MySQL rejects an empty quoted identifier.
        }
        return { name, pos: current + 1 };
      }
      name += String.fromCodePoint(codePoint);
      current += width(codePoint);
    }
  }
  let current = pos;
  while (current < sql.length) {
    const codePoint = sql.codePointAt(current) ?? 0;
    if (!isIdentifierCodePoint(codePoint)) {
      break;
    }
    current += width(codePoint);
  }
  if (current === pos) {
    return null;
  }
  const name = sql.slice(pos, current);
  if (/^[0-9]+$/.test(name)) {
    return null; // MySQL rejects an unquoted identifier consisting solely of digits.
  }
  return { name, pos: current };
};

/** Read an option value at `pos`: a single-quoted string, a quoted name, or a plain word. */
const readValue = (sql: string, pos: number): number | null => {
  if (sql.startsWith("'", pos)) {
    let current = pos + 1;
    for (;;) {
      if (current >= sql.length) {
        return null;
      }
      if (sql.startsWith("''", current)) {
        current += 2;
        continue;
      }
      if (sql.startsWith("'", current)) {
        return current + 1;
      }
      current += 1;
    }
  }
  const name = readName(sql, pos);
  return name === null ? null : name.pos;
};

/**
 * Validate everything after the name: only trivia, an optional terminating semicolon, and the
 * known CREATE DATABASE options (DEFAULT CHARACTER SET / DEFAULT COLLATE / CHARACTER SET /
 * CHARSET / COLLATE / ENCRYPTION, each with a value). Anything else — a second statement after
 * the semicolon, an unknown option, garbage — makes the statement ambiguous.
 */
const validTail = (sql: string, pos: number): boolean => {
  let current = skipTrivia(sql, pos);
  if (current === null) {
    return false;
  }
  const readWord = (word: string, at: number): number | null => {
    const end = readKeyword(sql, at, word);
    return end === null ? null : skipTrivia(sql, end);
  };
  for (;;) {
    if (current >= sql.length) {
      return true;
    }
    if (sql.startsWith(";", current)) {
      const after = skipTrivia(sql, current + 1);
      return after !== null && after >= sql.length;
    }
    let cursor = readWord("DEFAULT", current);
    if (cursor !== null) {
      current = cursor;
      cursor = readWord("CHARACTER", current);
      if (cursor !== null) {
        current = cursor;
        cursor = readWord("SET", current);
      } else {
        cursor = readWord("COLLATE", current);
      }
      if (cursor === null) {
        return false;
      }
      current = cursor;
    } else {
      cursor = readWord("CHARACTER", current);
      if (cursor !== null) {
        current = cursor;
        cursor = readWord("SET", current);
        if (cursor === null) {
          return false;
        }
        current = cursor;
      } else {
        cursor = readWord("CHARSET", current) ?? readWord("COLLATE", current);
        if (cursor !== null) {
          current = cursor;
        } else {
          cursor = readWord("ENCRYPTION", current);
          if (cursor === null) {
            return false;
          }
          current = cursor;
          if (sql.startsWith("=", current)) {
            const skipped = skipTrivia(sql, current + 1);
            if (skipped === null) {
              return false;
            }
            current = skipped;
          }
        }
      }
    }
    const value = readValue(sql, current);
    if (value === null) {
      return false;
    }
    const after = skipTrivia(sql, value);
    if (after === null) {
      return false;
    }
    current = after;
  }
};

/** The conservative input classification of PD-08 (review turn 20 item 1). */
type InputScan = "single" | "multi" | "uncertain";

/**
 * PD-08 conservative quote policy (review turn 20 item 1, parent decision): NO complete MySQL
 * SQL parser is written for this test harness. The scan classifies the input as:
 * - "uncertain" — any single/double-quoted text containing a backslash (MySQL backslash escapes
 *   are not parity-proven here; NO_BACKSLASH_ESCAPES is NOT assumed and the session mode is not
 *   verified, so backslash semantics are never relied on), any dangling or unattributed
 *   backslash, any unterminated quote or comment, any nested comment opener, any executable
 *   comment (opening bang-star — its SQL content is executed but not parsed here), any `--`
 *   without the whitespace MySQL requires.
 * - "multi" — a confidently-scanned top-level semicolon followed by further non-trivia content.
 * - "single" — everything else, confidently scanned.
 * parseCreateDatabase marks "uncertain" and "multi" AMBIGUOUS upfront: a valid but uncertain
 * single statement may over-refuse with a visible cleanup INCOMPLETE (acceptable test-only
 * fail-closed behavior), but an uncertain input is NEVER classified other/create and never
 * silently leaks. This is a boundary scanner, not a SQL parser.
 */
const scanInput = (sql: string): InputScan => {
  const length = sql.length;
  let current = 0;
  while (current < length) {
    const codePoint = sql.codePointAt(current) ?? 0;
    const char = String.fromCodePoint(codePoint);
    const width = codePoint > 0xffff ? 2 : 1;
    if (char === "'" || char === '"') {
      // Single/double-quoted text: any backslash inside makes the input uncertain (PD-08) —
      // escape parity is not proven, so `\'` cannot be honored or dismissed safely.
      const quote = char;
      current += width;
      for (;;) {
        if (current >= length) {
          return "uncertain"; // Unterminated quote.
        }
        const inner = sql.codePointAt(current) ?? 0;
        const innerChar = String.fromCodePoint(inner);
        if (innerChar === "\\") {
          return "uncertain"; // Quoted backslash: escape parity unproven (PD-08).
        }
        if (innerChar === quote) {
          if (sql.startsWith(quote + quote, current)) {
            current += 2;
            continue;
          }
          current += 1;
          break;
        }
        current += inner > 0xffff ? 2 : 1;
      }
      continue;
    }
    if (char === "`") {
      // Backtick-quoted identifier: only `` doubling escapes; a backslash is a literal character.
      current += width;
      for (;;) {
        if (current >= length) {
          return "uncertain"; // Unterminated quoted identifier.
        }
        if (sql.startsWith("``", current)) {
          current += 2;
          continue;
        }
        if (sql.startsWith("`", current)) {
          current += 1;
          break;
        }
        current += 1;
      }
      continue;
    }
    if (char === "\\") {
      return "uncertain"; // Unattributed backslash outside quotes and comments (PD-08).
    }
    if (sql.startsWith("#", current)) {
      const end = sql.indexOf("\n", current + 1);
      current = end === -1 ? length : end + 1;
      continue;
    }
    if (sql.startsWith("--", current)) {
      const after = sql.codePointAt(current + 2);
      if (after === undefined || (!isWhitespace(after) && after > 0x20)) {
        return "uncertain"; // `--` without MySQL's required whitespace: uncertain boundary.
      }
      const end = sql.indexOf("\n", current + 2);
      current = end === -1 ? length : end + 1;
      continue;
    }
    if (sql.startsWith("/*", current)) {
      if (sql.startsWith("/*!", current)) {
        // Executable comment: MySQL executes its content as SQL, which this harness does not
        // parse — an uncertain boundary wherever it appears (PD-08), never skippable trivia.
        return "uncertain";
      }
      const end = sql.indexOf("*/", current + 2);
      if (end === -1) {
        return "uncertain"; // Unterminated block comment.
      }
      const nested = sql.indexOf("/*", current + 2);
      if (nested !== -1 && nested < end) {
        return "uncertain"; // Nested comment opener: uncertain boundary.
      }
      current = end + 2;
      continue;
    }
    if (char === ";") {
      // Top-level semicolon: multi-statement iff further non-trivia content follows.
      const rest = skipTrivia(sql, current + 1);
      if (rest === null) {
        return "uncertain"; // Unparseable trailing trivia: conservative.
      }
      return rest < length ? "multi" : "single";
    }
    current += width;
  }
  return "single";
};

/**
 * Strictly parse one statement as a CREATE DATABASE/SCHEMA. Only the forms the native file and
 * the driver emit are recognized; anything CREATE-DATABASE-like that does not strictly parse is
 * "ambiguous" (cleanup fails visibly rather than guessing), multi-statement inputs are always
 * "ambiguous", and anything that is not a database create at all is "other" (ignored).
 */
const parseCreateDatabase = (sql: string): CreateForm => {
  // PD-08 (review turn 20 item 1): anything not confidently scanned as a SINGLE statement —
  // multi-statement inputs AND uncertain quote/comment/backslash boundaries — is ambiguous
  // upfront. A valid but uncertain single statement may over-refuse with a visible cleanup
  // INCOMPLETE (acceptable test-only fail-closed); an uncertain input is never classified
  // other/create and never silently leaks.
  if (scanInput(sql) !== "single") {
    return { kind: "ambiguous" };
  }
  let current = skipTrivia(sql, 0);
  if (current === null) {
    return { kind: "ambiguous" };
  }
  const create = readKeyword(sql, current, "CREATE");
  if (create === null) {
    return { kind: "other" };
  }
  current = skipTrivia(sql, create);
  if (current === null) {
    return { kind: "ambiguous" };
  }
  const database = readKeyword(sql, current, "DATABASE") ?? readKeyword(sql, current, "SCHEMA");
  if (database === null) {
    return { kind: "other" }; // CREATE TABLE, INDEX, … — not a database create.
  }
  current = skipTrivia(sql, database);
  if (current === null) {
    return { kind: "ambiguous" };
  }
  let ifNotExists = false;
  const ifKeyword = readKeyword(sql, current, "IF");
  if (ifKeyword !== null) {
    let cursor = skipTrivia(sql, ifKeyword);
    if (cursor === null) {
      return { kind: "ambiguous" };
    }
    const notKeyword = readKeyword(sql, cursor, "NOT");
    if (notKeyword === null) {
      return { kind: "ambiguous" };
    }
    cursor = skipTrivia(sql, notKeyword);
    if (cursor === null) {
      return { kind: "ambiguous" };
    }
    const existsKeyword = readKeyword(sql, cursor, "EXISTS");
    if (existsKeyword === null) {
      return { kind: "ambiguous" };
    }
    current = skipTrivia(sql, existsKeyword);
    if (current === null) {
      return { kind: "ambiguous" };
    }
    ifNotExists = true;
  }
  const name = readName(sql, current);
  if (name === null || !validTail(sql, name.pos)) {
    return { kind: "ambiguous" };
  }
  return ifNotExists
    ? { kind: "if-not-exists", name: name.name }
    : { kind: "create", name: name.name };
};

export interface ExternalModeCleanup {
  /**
   * Statements that looked like CREATE DATABASE but could not be strictly parsed or proven —
   * cleanup fails visibly listing them rather than guessing a name to drop or silently leaking.
   */
  readonly ambiguousStatements: readonly string[];
  /** Mark the setting as matched: from here on, creations are tracked and cleaned. */
  arm(): void;
  /** Whether the setting matched and probes may have created databases. */
  readonly armed: boolean;
  /**
   * Drop exactly the tracked databases, only when armed; zero statements otherwise (nonmatching
   * skips and identity-read failures never issue a DROP). When ambiguous statements were seen,
   * the proven names are dropped first and the cleanup then THROWS listing them — an incomplete
   * cleanup must never look green. DROP errors propagate to `finishExternalRun`.
   */
  cleanup(client: SqlClient): Promise<readonly string[]>;
  /** The databases this run actually created, in creation order. */
  readonly createdDatabases: readonly string[];
  /**
   * Refuse before any creation when a planned database name collides with an existing schema.
   * The comparison is the conservative ASCII fold — a superset of every collision the proven
   * fold can produce — so a case-variant preexisting schema also refuses; the authoritative
   * safety net is that only successful creates are tracked and dropped.
   */
  preflight(client: SqlClient, planned: readonly string[]): Promise<void>;
  /**
   * Record a successful CREATE DATABASE statement (call only after it succeeded). A plain
   * create's success proves creation (the server errors when the schema exists). IF NOT EXISTS
   * is always unproven — a no-op also succeeds, and catalog reads cannot exclude concurrent
   * DDL — and is recorded as ambiguous here and in `wrap` alike.
   */
  track(sql: string): void;
  /**
   * Record a CREATE-like statement whose execution outcome is UNKNOWN — the connection failed
   * after the server may have applied it — as ambiguous, so the cleanup fails visibly instead
   * of silently leaking (review turn 18 blocker 3). Non-create statements are ignored. Call
   * only when the error is not a demonstrated server-side refusal (see {@link isServerRefusal}).
   */
  trackUnknown(sql: string): void;
  /** The same client, tracking successful CREATE DATABASE statements automatically. */
  wrap<T extends SqlClient>(client: T): T;
}

export const externalModeCleanup = (): ExternalModeCleanup => {
  const created: string[] = [];
  const ambiguous: string[] = [];
  let armed = false;
  const record = (name: string): void => {
    if (!created.includes(name)) {
      created.push(name);
    }
  };
  const recordAmbiguous = (sql: string): void => {
    if (!ambiguous.includes(sql)) {
      ambiguous.push(sql);
    }
  };
  return {
    get ambiguousStatements() {
      return [...ambiguous];
    },
    arm: () => {
      armed = true;
    },
    get armed() {
      return armed;
    },
    cleanup: async (client) => {
      if (!armed) {
        return [];
      }
      const dropped: string[] = [];
      for (const name of created) {
        await client.query(`DROP DATABASE IF EXISTS ${quoteName(name)}`);
        dropped.push(name);
      }
      if (ambiguous.length > 0) {
        // Stay armed: the failure is visible and a retry re-reports it. The drops above are
        // proven creations, never guesses; the ambiguous statements may have created databases
        // this run cannot name, so the run must not look clean.
        throw new Error(
          `external run cleanup is INCOMPLETE: ${ambiguous.length} statement(s) could not be strictly parsed or proven as CREATE DATABASE — databases they created may leak; inspect and drop them manually: ${ambiguous
            .map((sql) => JSON.stringify(sql))
            .join("; ")}`,
        );
      }
      // Disarm only after a fully successful cleanup: a second call (a duplicated finally) then
      // issues zero statements, while a failed cleanup stays armed so a retry can finish the
      // remaining drops — DROP IF EXISTS makes re-dropping an already-dropped database a
      // harmless no-op.
      armed = false;
      return dropped;
    },
    get createdDatabases() {
      return [...created];
    },
    preflight: async (client, planned) => {
      const existing = await schemaNames(client);
      const collisions = planned.filter((name) =>
        existing.some((row) => asciiFold(row) === asciiFold(name)),
      );
      if (collisions.length > 0) {
        throw new Error(
          `external run refuses name collisions: ${collisions
            .map((name) => JSON.stringify(name))
            .join(
              ", ",
            )} already exist on the server — drop them or point UNCUTSQL_MYSQL_URL at a fresh server before running this file`,
        );
      }
    },
    track: (sql) => {
      const form = parseCreateDatabase(sql);
      if (form.kind === "create") {
        record(form.name);
      } else if (form.kind === "if-not-exists" || form.kind === "ambiguous") {
        recordAmbiguous(sql);
      }
    },
    trackUnknown: (sql) => {
      const form = parseCreateDatabase(sql);
      if (form.kind !== "other") {
        recordAmbiguous(sql);
      }
    },
    wrap: <T extends SqlClient>(client: T): T =>
      new Proxy(client, {
        get: (target, property) => {
          if (property === "query") {
            return async (sql: string) => {
              const form = parseCreateDatabase(sql);
              if (form.kind === "other") {
                return target.query(sql);
              }
              if (form.kind === "ambiguous") {
                // Run the statement (the tracker must not break the run) but never guess a name:
                // the cleanup fails visibly listing it.
                recordAmbiguous(sql);
                return target.query(sql);
              }
              try {
                const result = await target.query(sql);
                if (form.kind === "create") {
                  // Success proves creation: the server errors when the schema already exists.
                  record(form.name);
                } else {
                  // IF NOT EXISTS success proves nothing (review turn 18 blocker 2): a no-op
                  // against a preexisting database also succeeds, and before/after catalog reads
                  // cannot exclude another session's DDL between them — absent-before +
                  // present-after can be another session's create plus our no-op, and
                  // present-before + present-after can hide our fresh replacement of a dropped
                  // schema. Always unproven: the cleanup fails visibly rather than risking a
                  // wrong DROP or a silent leak.
                  recordAmbiguous(sql);
                }
                return result;
              } catch (error) {
                // Unknown execution outcome (review turn 18 blocker 3): the connection may have
                // failed AFTER the server applied the create. Only a demonstrated server-side
                // refusal proves nothing was created; anything else is recorded ambiguous so the
                // cleanup fails visibly, then rethrown.
                if (!isServerRefusal(error)) {
                  recordAmbiguous(sql);
                }
                throw error;
              }
            };
          }
          // Methods stay bound to the raw target, never to the proxy receiver.
          return Reflect.get(target, property, target) as unknown;
        },
      }),
  };
};

/**
 * Post-cleanup NAME-SET CONSISTENCY check (review turn 19 blocks 3/6, parent decision PD-06):
 * UNDER the PD-06 dedicated-server precondition — no concurrent DDL and run-unique database
 * identities, confirmed by {@link requireDedicatedExternalServer} before external mode runs —
 * re-read SCHEMATA after the cleanup and compare with the pre-run snapshot: any name present now
 * that was absent before is a leaked run-created schema (in its ACTUAL stored spelling, which may
 * differ from the requested one), and any preexisting name now absent is lost. Throws listing
 * both; passes only on exact set equality. This is name-set consistency UNDER that precondition,
 * NOT a generation/ownership proof on an unrestricted shared server: with concurrent DDL another
 * session can drop and re-create a tracked name between our create and our drop, and equal name
 * sets would still pass (see the generation-replacement regression in
 * external-mode-cleanup.test.ts) — which is exactly why external mode requires the opt-in.
 */
export const verifyCleanupComplete = async (
  client: SqlClient,
  preexisting: readonly string[],
): Promise<void> => {
  const before = new Set(preexisting);
  const after = await schemaNames(client);
  const afterSet = new Set(after);
  const leaked = after.filter((name) => !before.has(name));
  const lost = preexisting.filter((name) => !afterSet.has(name));
  if (leaked.length > 0 || lost.length > 0) {
    throw new Error(
      `post-cleanup SCHEMATA verification failed: leaked run-created schemas ${JSON.stringify(leaked)}; lost preexisting schemas ${JSON.stringify(lost)} — inspect the shared server manually`,
    );
  }
};

/**
 * Emit a cleanup failure into the diagnostics WITHOUT flattening aggregates (review turn 20
 * item 3): String(AggregateError) keeps only the summary, so nested errors are emitted
 * separately as cleanupFailureErrors. Pure-tested in external-mode-cleanup.test.ts.
 */
export const emitCleanupFailure = (diagnostic: Record<string, unknown>, failure: unknown): void => {
  diagnostic["cleanupFailure"] = String(failure);
  if (failure instanceof AggregateError) {
    diagnostic["cleanupFailureErrors"] = failure.errors.map((error) => String(error));
  }
};

/**
 * The external-mode tail: run the cleanup, ALWAYS emit the diagnostics (a cleanup-only failure
 * must not suppress them), preserve the primary failure while reporting a cleanup failure, and
 * return the failure for the caller to rethrow — the primary one when both exist, otherwise the
 * cleanup failure (a run that looked successful but could not clean up must not pass silently).
 */
export const finishExternalRun = async (input: {
  readonly cleanup: () => Promise<unknown>;
  readonly emit: () => void;
  readonly primary: unknown;
  readonly report: (failure: unknown) => void;
}): Promise<unknown> => {
  let cleanupFailure: unknown;
  try {
    await input.cleanup();
  } catch (error) {
    cleanupFailure = error;
    input.report(error);
  }
  input.emit();
  return input.primary ?? cleanupFailure;
};
