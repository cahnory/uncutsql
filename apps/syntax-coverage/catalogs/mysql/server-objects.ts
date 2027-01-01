// MySQL 8.4 server objects: tablespaces (general and undo), spatial reference systems, resource
// groups (with SET RESOURCE GROUP), servers, and loadable functions, plugins and components — the
// five MYC sections of MSC-05 (docs/roadmaps/mysql-syntax-coverage.md), owned by ADR 0070
// (docs/adr/0070-mysql-server-objects.md) and its roadmap (docs/roadmaps/mysql-server-objects.md).
// Forms follow each command's Synopsis in the MySQL 8.4 Reference Manual, never what the dialect
// parses. Every object here is server-wide instance state (ADR 0070 Decision 2), so every item
// that creates one carries a cleanup that removes it and the native sweep
// (apps/syntax-coverage/src/mysql-state.ts) must stay clean. Object names are lower case and start
// with `cov_`, with one deliberate deviation: a loadable function's name must match a symbol
// inside its library (engine requirement), so the loadable-function probes name the manual's own
// version_tokens functions and the aggregate probe names the manual's own avgcost example — see
// the task report.
//
// Cleanup cycles. mysql-native.ts runs setup, then the statement, then cleanup, before every probe
// and every rejection probe, and sweeps server state after each item. DROP TABLESPACE, DROP UNDO
// TABLESPACE, DROP RESOURCE GROUP, UNINSTALL PLUGIN and UNINSTALL COMPONENT have no IF EXISTS in
// MySQL, so their items are built so that cleanup always finds what it drops:
// - "create" pattern: every probe creates the same cov_ object and cleanup drops it; a rejection
//   probe shares the item only when the cleanup is idempotent (IF EXISTS), since a reject creates
//   nothing;
// - "survivor" pattern: setup creates a cov_ object that every statement leaves in place (ALTER
//   probes and the grammar-level rejects that share their setup) and cleanup drops it;
// - "self-cleaning" pattern: setup creates the object and the probe itself drops it; no cleanup
//   and no rejects (a reject would leave the setup object behind and the sweep would fail).
// Rejection probes are grammar-level only (ADR 0053 Decision 1.4: reserved words, clause order,
// option combinations — refusals the dialect parser can see in the statement text). Duplicate- and
// missing-object refusals are dictionary state, invisible to a parser, so they are not catalog
// rejects: they belong to the ADR 0070 Decision 11 replay/model tests (Undeclared<Kind> and
// Duplicate<Kind> codes). DROP SPATIAL REFERENCE SYSTEM, DROP SERVER and DROP FUNCTION have
// IF EXISTS, so their cleanups stay idempotent.
//
// Undo truncation barrier. Proven on the pinned 8.4.13.1 (the 2026-12-19 native undo experiment): after ALTER UNDO
// TABLESPACE … SET INACTIVE the server truncates asynchronously — DROP fails with errno 1529
// ER_DROP_FILEGROUP_FAILED (MY-011825 "still being truncated") while INNODB_TABLESPACES.STATE is
// 'inactive' (0/103/503 ms in the log) and succeeds once STATE turns 'empty' (~1003 ms). The four
// undo items therefore carry setupStatements/cleanupStatements arrays next to their string
// setup/cleanup (catalogProblems pins the two forms equal): mysql-native.ts runs the arrays
// statement by statement and polls until no Undo row is 'inactive' after each statement and once
// before an array cleanup (100 ms poll, 30 s bound, waitForUndoTruncation). The string twins keep
// the analyzer's replay byte-for-byte identical.
//
// Native evidence. The parent's targeted runs on the pinned 8.4.13.1 darwin-arm64 server are cited
// as "parent native evidence": the 2026-12-19 native undo experiment (undo truncation), the native
// file/plugin experiment (plugin, component, loadable-function, CREATE ENCRYPTION, resource-group
// and NDB probes), the native ALTER ENCRYPTION experiment (ALTER TABLESPACE … ENCRYPTION) and the
// native plugin lifecycle experiment (plugin and component lifecycles). Validate run6 on
// 2026-12-19 passed the final 48 forms, 105 positive probes and 6 grammar rejection probes with
// zero engine failures, catalog mistakes or sweep differences. The four VCPU range/list probes
// (CREATE and ALTER RESOURCE GROUP … VCPU = 0-0 and VCPU = 0, 1) remain skipNative on darwin with
// errno 3658; the list probes additionally require a >=2-CPU host for their Linux native proof.
// Item notes preserve which earlier experiment proved each
// behavior. The 2026-12-19 native file/plugin experiment disproved
// the first draft's blanket library skip: INSTALL/UNINSTALL PLUGIN version_tokens and rewriter,
// CREATE/DROP FUNCTION version_tokens_set, and INSTALL/UNINSTALL COMPONENT
// 'file://component_validate_password' and 'file://component_log_sink_json' all succeed on the
// pinned darwin server, so those items run natively. Counts: 48 forms, 105 positive probes, 6 rejection
// probes (grammar-level only — the removed duplicate/missing-object state refusals belong to the
// ADR 0070 Decision 11 replay/model tests, see the cleanup-cycles note), 10 skipNative items
// covering 29 probes (CREATE TABLESPACE … ENCRYPTION 'Y' and ALTER TABLESPACE … ENCRYPTION —
// errno 3185, no keyring loaded; the seven resource group items — errno 3658 on the pinned macOS
// server, the VCPU = 0, 1 list probes additionally requiring a >=2-CPU host for their native
// proof; CREATE AGGREGATE FUNCTION — the manual's avgcost/udf_example.so example, which the
// pinned archive does not ship), 3 ownServer items (INSTALL PLUGIN — same-server reinstall fails
// errno 1125 with a
// DELETED PLUGINS row; the two INSTALL COMPONENT … SET items — @@ spellings refused errno 1064
// and no idempotent cleanup exists). Setups name statements the dialect does not parse yet
// (CREATE TABLESPACE, CREATE SPATIAL REFERENCE SYSTEM, …), so those probes read "blocked by
// setup" in the report until MYC-03..MYC-06 land the parsing — expected at MSC-05.
//
// NDB-only forms stay out of the catalog (ADR 0070 Decision 1.3; the pinned community build has
// no NDB engine) and are listed in the task report for apps/syntax-coverage/DEVELOPMENT.md:
// CREATE | ALTER | DROP LOGFILE GROUP, ALTER TABLESPACE … ADD | DROP DATAFILE, USE LOGFILE GROUP
// and ENGINE [=] NDB | NDBCLUSTER on tablespaces — the 2026-12-19 native file/plugin experiment confirms the pinned
// server refuses each (errno 1286 ER_UNKNOWN_STORAGE_ENGINE for LOGFILE GROUP, USE LOGFILE GROUP
// and ENGINE = NDB | NDBCLUSTER; errno 3510 ER_TABLESPACE_MISSING_WITH_NAME for ALTER TABLESPACE
// … ADD | DROP DATAFILE on a missing tablespace). The NDB-documented CREATE TABLESPACE options
// (INITIAL_SIZE, MAX_SIZE, EXTENT_SIZE, NODEGROUP, WAIT, COMMENT) ARE catalogued as positive
// probes: ADR 0070 Context records InnoDB accepting them with no warning on the pinned server,
// and the roadmap's own rule is that a form the server runs joins the catalog.
import type { Section } from "../../src/catalog.ts";
import { doc, item } from "./setup.ts";

// ---------------------------------------------------------------------------
// Shared reasons and payloads

const encryptionSkip =
  "CREATE TABLESPACE … ENCRYPTION 'Y' is refused on the pinned server with errno 3185 " +
  "ER_CANNOT_FIND_KEY_IN_KEYRING ('Can't find master key from keyring') because no keyring is " +
  "loaded (the 2026-12-19 native file/plugin experiment, parent native evidence); the 'N' form is positive in the " +
  "sibling item. The 'Y' probes stay skipNative until a keyring-configured server exists " +
  "(ADR 0070 Open question 3; roadmap 'Later')";

const alterEncryptionSkip =
  "all four ALTER TABLESPACE … ENCRYPTION spellings are refused on the pinned server with " +
  "errno 3185 ER_CANNOT_FIND_KEY_IN_KEYRING on a general InnoDB tablespace because no keyring " +
  "is loaded (the 2026-12-19 native ALTER ENCRYPTION experiment, parent native evidence) — unlike CREATE TABLESPACE " +
  "… ENCRYPTION 'N', which succeeds (the 2026-12-19 native file/plugin experiment). The form is catalogued from the " +
  "manual Synopsis and ADR 0070 Decision 4.2, not from available evidence; it stays skipNative " +
  "until a keyring-configured server exists (ADR 0070 Open question 3; roadmap 'Later')";

const resourceGroupSkip =
  "resource group statements are refused on the pinned darwin-arm64 server with errno 3658 " +
  "ER_FEATURE_UNSUPPORTED ('Feature Resource Groups is unsupported (Platform Unsupported)') " +
  "(the 2026-12-19 native file/plugin experiment, parent native evidence; ADR 0070 Context native 2026-12-18): the " +
  "engine gates resource groups by platform, so these probes cannot run natively on macOS and " +
  "the harness has no per-platform skip yet (ADR 0070 Open question 3, harness work in MYC-06)";

const aggregateSkip =
  "the probe is the manual's own aggregate example (Adding a Loadable Function, Extending " +
  "MySQL chapter): avgcost, the aggregate UDF of MySQL source sql/udf_example.cc built as " +
  "udf_example.so — valid where that example library is built. Parent native evidence on the " +
  "pinned 8.4.13.1 server: CREATE AGGREGATE FUNCTION avgcost RETURNS REAL SONAME 'udf_example.so' " +
  "is refused with errno 1126 ER_CANT_OPEN_LIBRARY, sqlState HY000, because the archive has no " +
  "lib/plugin/udf_example.so (a static nm survey of every shipped lib/plugin/*.so also found no " +
  "aggregate UDF clear/add symbol pair), so the item stays skipNative; no positive execution is " +
  "claimed";

/**
 * The DEFINITION of the manual's own CREATE SPATIAL REFERENCE SYSTEM example (Greek, SRID 4120),
 * verbatim from create-spatial-reference-system.html: guaranteed-valid WKT. The NAME attribute of
 * the probes is `cov_srs`, not `Greek`, because SRS names must be unique and the built-in SRID
 * 4120 already owns `Greek`.
 */
const srsDefinition = `GEOGCS["Greek",DATUM["Greek",SPHEROID["Bessel 1841",6377397.155,299.1528128,AUTHORITY["EPSG","7004"]],AUTHORITY["EPSG","6120"]],PRIMEM["Greenwich",0,AUTHORITY["EPSG","8901"]],UNIT["degree",0.017453292519943278,AUTHORITY["EPSG","9122"]],AXIS["Lat",NORTH],AXIS["Lon",EAST],AUTHORITY["EPSG","4120"]]`;

/** Drop helper for the SRS probes: IF EXISTS makes the cleanup idempotent. */
const dropSrs = (...srids: readonly number[]) =>
  srids.map((srid) => `DROP SPATIAL REFERENCE SYSTEM IF EXISTS ${srid}`).join(";\n");

// ---------------------------------------------------------------------------
// Tablespaces

const tablespaceSections: Section[] = [
  {
    items: [
      item(
        "CREATE TABLESPACE tablespace_name",
        doc("create-tablespace"),
        ["CREATE TABLESPACE cov_ts"],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "Without ADD DATAFILE the data file gets an implicit UUID name in the data directory (create-tablespace.html). Create pattern (see the file header): the probe creates cov_ts and cleanup drops it. Whether DROP TABLESPACE removes the .ibd file from disk is to confirm natively — probe file names are distinct per probe so a leftover file cannot collide.",
        },
      ),
      item(
        "CREATE TABLESPACE … ADD DATAFILE 'file_name'",
        doc("create-tablespace"),
        [
          "CREATE TABLESPACE cov_ts ADD DATAFILE 'cov_ts_a.ibd'",
          'CREATE TABLESPACE cov_ts ADD DATAFILE "cov_ts_b.ibd"',
        ],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "An InnoDB tablespace supports a single data file whose name must include an .ibd extension; the file name may be single- or double-quoted (create-tablespace.html), hence the two probes. No path means the data directory. Create pattern.",
        },
      ),
      item(
        "CREATE TABLESPACE … AUTOEXTEND_SIZE [=] value",
        doc("create-tablespace"),
        [
          "CREATE TABLESPACE cov_ts AUTOEXTEND_SIZE = 4M",
          "CREATE TABLESPACE cov_ts AUTOEXTEND_SIZE 8M",
        ],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "The setting must be a multiple of 4M, maximum 4GB (innodb-tablespace-autoextend-size.html, whose examples are unquoted: AUTOEXTEND_SIZE = 4M). Create pattern.",
        },
      ),
      item(
        "CREATE TABLESPACE … FILE_BLOCK_SIZE = value",
        doc("create-tablespace"),
        [
          "CREATE TABLESPACE cov_ts FILE_BLOCK_SIZE = 8192",
          "CREATE TABLESPACE cov_ts FILE_BLOCK_SIZE = 8K",
        ],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "InnoDB-only option, block size in bytes or kilobytes — the manual's own example values are 8192 or 8K (create-tablespace.html); defaults to innodb_page_size. Acceptance of a block size different from the pinned server's innodb_page_size is to confirm natively. Create pattern.",
        },
      ),
      item(
        "CREATE TABLESPACE … ENGINE [=] engine_name",
        doc("create-tablespace"),
        ["CREATE TABLESPACE cov_ts ENGINE = InnoDB", "CREATE TABLESPACE cov_ts ENGINE InnoDB"],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "ENGINE = NDB | NDBCLUSTER is NDB-only: the pinned server refuses it with 1286 (ADR 0070 Context) and it stays out of the catalog (ADR 0070 Decision 1.3) — listed in the task report for DEVELOPMENT.md. Create pattern.",
        },
      ),
      item(
        "CREATE TABLESPACE … ENGINE_ATTRIBUTE [=] 'string'",
        doc("create-tablespace"),
        [
          "CREATE TABLESPACE cov_ts ENGINE_ATTRIBUTE = '{\"cov\": true}'",
          "CREATE TABLESPACE cov_ts ENGINE_ATTRIBUTE '{\"cov\": true}'",
          "CREATE TABLESPACE cov_ts ENGINE_ATTRIBUTE = ''",
          "CREATE TABLESPACE cov_ts ENGINE_ATTRIBUTE = '{\"a\": 1}' ENGINE_ATTRIBUTE = '{\"b\": 2}'",
        ],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: 'Reserved for future use (create-tablespace.html), whose own example is CREATE TABLESPACE ts1 ENGINE_ATTRIBUTE=\'{"key":"value"}\'; the value must be a valid JSON document or an empty string, invalid JSON is rejected, and repeated values are accepted with the last one used — hence the four probes. Native acceptance on CREATE TABLESPACE is to confirm: MSC-03 recorded InnoDB refusing ENGINE_ATTRIBUTE in the five table/index contexts, but ADR 0070 Decision 4.1 lists it on CREATE TABLESPACE; if the pinned server refuses it here too, this item moves to the excluded list. Create pattern.',
        },
      ),
      item(
        "CREATE TABLESPACE … ENCRYPTION [=] 'N'",
        doc("create-tablespace"),
        ["CREATE TABLESPACE cov_ts ENCRYPTION 'N'", "CREATE TABLESPACE cov_ts ENCRYPTION = 'N'"],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "Proven on the pinned server (the 2026-12-19 native file/plugin experiment, parent native evidence): CREATE TABLESPACE … ENCRYPTION = 'N' succeeds without a keyring and DROP TABLESPACE removes it, so the 'N' form is positive — the with-= spelling is the log's proven one, the without-= spelling is to confirm in the parent's run. Create pattern (see the file header). The ALTER TABLESPACE … ENCRYPTION form is catalogued in its own skipNative item further down (the 2026-12-19 native ALTER ENCRYPTION experiment proves all four ALTER spellings fail with errno 3185 without a keyring).",
        },
      ),
      item(
        "CREATE TABLESPACE … ENCRYPTION [=] 'Y'",
        doc("create-tablespace"),
        ["CREATE TABLESPACE cov_ts ENCRYPTION = 'Y'", "CREATE TABLESPACE cov_ts ENCRYPTION 'Y'"],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "Refused on the pinned server with errno 3185 ER_CANNOT_FIND_KEY_IN_KEYRING because no keyring is loaded (the 2026-12-19 native file/plugin experiment, parent native evidence; alter-tablespace.html: 'A keyring plugin must be installed and configured before encryption can be enabled'), so only the 'Y' form stays skipNative. Both [=] spellings are kept for parsing coverage; the cleanup never runs while skipNative stands. Create pattern.",
          skipNative: encryptionSkip,
        },
      ),
      item(
        "CREATE TABLESPACE … INITIAL_SIZE [=] size",
        doc("create-tablespace"),
        [
          "CREATE TABLESPACE cov_ts INITIAL_SIZE = 1024",
          "CREATE TABLESPACE cov_ts INITIAL_SIZE 2048",
        ],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "NDB-documented option that ADR 0070 Context records as accepted by InnoDB CREATE TABLESPACE with no warning on the pinned server (native 2026-12-18); ADR 0070 Decision 4.1 catalogues it as parsed and accepted with no effect, and MYC-01 verifies that INNODB_TABLESPACES keeps no trace of it. Plain integers, no M/G suffix (the suffix rounding rules are NDB's). Create pattern.",
        },
      ),
      item(
        "CREATE TABLESPACE … MAX_SIZE [=] size",
        doc("create-tablespace"),
        ["CREATE TABLESPACE cov_ts MAX_SIZE = 1024", "CREATE TABLESPACE cov_ts MAX_SIZE 2048"],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "NDB-documented option accepted by InnoDB with no effect (ADR 0070 Context native, Decision 4.1) — same status as INITIAL_SIZE. Create pattern.",
        },
      ),
      item(
        "CREATE TABLESPACE … EXTENT_SIZE [=] size",
        doc("create-tablespace"),
        [
          "CREATE TABLESPACE cov_ts EXTENT_SIZE = 1024",
          "CREATE TABLESPACE cov_ts EXTENT_SIZE 2048",
        ],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "NDB-documented option accepted by InnoDB with no effect (ADR 0070 Context native, Decision 4.1) — same status as INITIAL_SIZE. Create pattern.",
        },
      ),
      item(
        "CREATE TABLESPACE … NODEGROUP [=] id",
        doc("create-tablespace"),
        ["CREATE TABLESPACE cov_ts NODEGROUP = 1", "CREATE TABLESPACE cov_ts NODEGROUP 1"],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "NDB-documented option accepted by InnoDB with no effect (ADR 0070 Context native, Decision 4.1) — same status as INITIAL_SIZE. Create pattern.",
        },
      ),
      item(
        "CREATE TABLESPACE … WAIT",
        doc("create-tablespace"),
        ["CREATE TABLESPACE cov_ts WAIT"],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "NDB-documented keyword option (no value, no optional =) accepted by InnoDB with no effect (ADR 0070 Context native, Decision 4.1) — same status as INITIAL_SIZE. Create pattern.",
        },
      ),
      item(
        "CREATE TABLESPACE … COMMENT [=] 'string'",
        doc("create-tablespace"),
        ["CREATE TABLESPACE cov_ts COMMENT = 'cov'", "CREATE TABLESPACE cov_ts COMMENT 'cov'"],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "NDB-documented option accepted by InnoDB with no effect (ADR 0070 Context native, Decision 4.1) — same status as INITIAL_SIZE. Create pattern.",
        },
      ),
      item(
        "CREATE UNDO TABLESPACE tablespace_name ADD DATAFILE 'file_name'",
        doc("create-tablespace"),
        ["CREATE UNDO TABLESPACE cov_undo_003 ADD DATAFILE 'cov_undo_003.ibu'"],
        {
          cleanup:
            "ALTER UNDO TABLESPACE cov_undo_003 SET INACTIVE;\nDROP UNDO TABLESPACE cov_undo_003",
          cleanupStatements: [
            "ALTER UNDO TABLESPACE cov_undo_003 SET INACTIVE",
            "DROP UNDO TABLESPACE cov_undo_003",
          ],
          note: "ADD DATAFILE is required for an undo tablespace and the file name must end in .ibu (ADR 0070 Decision 4.3); without a path the file goes to innodb_undo_directory. An undo tablespace must be set inactive before it can be dropped (dropping an active one is refused), hence the two-statement cleanup. Proven natively (the 2026-12-19 native undo experiment, pinned 8.4.13.1): after SET INACTIVE the server truncates asynchronously — DROP failed with errno 1529 ER_DROP_FILEGROUP_FAILED (MY-011825 'still being truncated') while INNODB_TABLESPACES.STATE was 'inactive' at 0/103/503 ms and succeeded once STATE turned 'empty' at ~1003 ms — so the cleanupStatements array makes mysql-native.ts poll until no Undo row is 'inactive' (100 ms poll, 30 s bound) before and between the statements. The two built-in undo tablespaces (innodb_undo_001, innodb_undo_002) stay active throughout, so the two-active minimum holds. Create pattern; the undo name and file name are distinct per item so a leftover .ibu file cannot collide.",
        },
      ),
      item(
        "ALTER TABLESPACE … RENAME TO tablespace_name",
        doc("alter-tablespace"),
        ["ALTER TABLESPACE cov_ts RENAME TO cov_ts_renamed"],
        {
          cleanup: "DROP TABLESPACE cov_ts_renamed",
          note: "InnoDB general tablespace rename (alter-tablespace.html); RENAME runs in autocommit mode regardless of autocommit. Single probe: the rename moves the name, so cleanup drops the new name — a second probe would need a second target name that cleanup could not always find (see the file header).",
          setup: "CREATE TABLESPACE cov_ts",
        },
      ),
      item(
        "ALTER TABLESPACE … AUTOEXTEND_SIZE [=] value",
        doc("alter-tablespace"),
        [
          "ALTER TABLESPACE cov_ts AUTOEXTEND_SIZE = 8M",
          "ALTER TABLESPACE cov_ts AUTOEXTEND_SIZE 16M",
        ],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "Survivor pattern (see the file header): setup creates cov_ts, every statement leaves it in place and cleanup drops it, which is why the rejection probes live on this item. The ALTER Synopsis prints AUTOEXTEND_SIZE [=] 'value' quoted, but innodb-tablespace-autoextend-size.html's working examples are unquoted (ALTER TABLESPACE ts1 AUTOEXTEND_SIZE = 8M) — the probes follow the examples; the quoted form is to confirm natively. Rejection probes: ALTER and DROP TABLESPACE … ENGINE are syntax errors in 8.4 with error 1149 although the 8.4 Synopsis still lists ENGINE (ADR 0070 Context, native 2026-12-18; MYC-07 lists them — parent to reconfirm). A duplicate CREATE TABLESPACE name is refused with 1813 (ADR 0070 refusals table), but that is dictionary state, not a parser rule, so it is not a catalog reject — it belongs to the ADR 0070 Decision 11 replay/model tests (DuplicateTablespace).",
          rejects: [
            "ALTER TABLESPACE cov_ts ENGINE = InnoDB",
            "DROP TABLESPACE cov_ts ENGINE = InnoDB",
          ],
          setup: "CREATE TABLESPACE cov_ts",
        },
      ),
      item(
        "ALTER TABLESPACE … ENCRYPTION [=] {'Y' | 'N'}",
        doc("alter-tablespace"),
        [
          "ALTER TABLESPACE cov_ts ENCRYPTION = 'N'",
          "ALTER TABLESPACE cov_ts ENCRYPTION 'N'",
          "ALTER TABLESPACE cov_ts ENCRYPTION = 'Y'",
          "ALTER TABLESPACE cov_ts ENCRYPTION 'Y'",
        ],
        {
          cleanup: "DROP TABLESPACE cov_ts",
          note: "Catalogued from the alter-tablespace.html Synopsis (InnoDB only: [ENCRYPTION [=] {'Y' | 'N'}]) and ADR 0070 Decision 4.2 — forms come from the manual, not from available evidence, so the documented form is kept even though it cannot run. Parent native evidence (the 2026-12-19 native ALTER ENCRYPTION experiment, pinned 8.4.13.1 darwin-arm64): on a general InnoDB tablespace all four spellings fail with errno 3185 ER_CANNOT_FIND_KEY_IN_KEYRING because no keyring is loaded — unlike CREATE TABLESPACE … ENCRYPTION 'N', which succeeds (the 2026-12-19 native file/plugin experiment) — so the whole item is skipNative; setup and cleanup are declared for consistency but never run while the skip stands. Survivor-shaped declaration (setup creates cov_ts, cleanup drops it), matching the other skipped items.",
          setup: "CREATE TABLESPACE cov_ts",
          skipNative: alterEncryptionSkip,
        },
      ),
      item(
        "ALTER UNDO TABLESPACE … SET INACTIVE",
        doc("alter-tablespace"),
        ["ALTER UNDO TABLESPACE cov_undo_004 SET INACTIVE"],
        {
          cleanup: "DROP UNDO TABLESPACE cov_undo_004",
          cleanupStatements: ["DROP UNDO TABLESPACE cov_undo_004"],
          note: "The UNDO keyword is used with SET {ACTIVE | INACTIVE} (alter-tablespace.html). The probe inactivates the setup tablespace, so cleanup drops it directly — dropping an active undo tablespace is refused (ADR 0070 Decision 4.3). The probe leaves the tablespace truncating (STATE 'inactive'): proven natively (the 2026-12-19 native undo experiment) that DROP then fails with errno 1529 until STATE turns 'empty' (~1 s later), so the cleanupStatements array makes mysql-native.ts wait out the truncation once before the cleanup statement (100 ms poll, 30 s bound). Self-cleaning pattern.",
          setup: "CREATE UNDO TABLESPACE cov_undo_004 ADD DATAFILE 'cov_undo_004.ibu'",
          setupStatements: ["CREATE UNDO TABLESPACE cov_undo_004 ADD DATAFILE 'cov_undo_004.ibu'"],
        },
      ),
      item(
        "ALTER UNDO TABLESPACE … SET ACTIVE",
        doc("alter-tablespace"),
        ["ALTER UNDO TABLESPACE cov_undo_005 SET ACTIVE"],
        {
          cleanup:
            "ALTER UNDO TABLESPACE cov_undo_005 SET INACTIVE;\nDROP UNDO TABLESPACE cov_undo_005",
          cleanupStatements: [
            "ALTER UNDO TABLESPACE cov_undo_005 SET INACTIVE",
            "DROP UNDO TABLESPACE cov_undo_005",
          ],
          note: "Setup creates the tablespace and inactivates it; the setupStatements barrier waits out the truncation (proven asynchronous, the 2026-12-19 native undo experiment: STATE 'inactive' until ~1 s, then 'empty') so the probe reactivates an 'empty' tablespace; cleanup's SET INACTIVE is then a real transition and its barrier waits out the new truncation before the DROP. Survivor pattern.",
          setup:
            "CREATE UNDO TABLESPACE cov_undo_005 ADD DATAFILE 'cov_undo_005.ibu';\nALTER UNDO TABLESPACE cov_undo_005 SET INACTIVE",
          setupStatements: [
            "CREATE UNDO TABLESPACE cov_undo_005 ADD DATAFILE 'cov_undo_005.ibu'",
            "ALTER UNDO TABLESPACE cov_undo_005 SET INACTIVE",
          ],
        },
      ),
      item("DROP TABLESPACE tablespace_name", doc("drop-tablespace"), ["DROP TABLESPACE cov_ts"], {
        note: "Self-cleaning pattern (see the file header): setup creates cov_ts and the probe drops it, so no cleanup is needed; DROP TABLESPACE has no IF EXISTS, so no rejection probe can share the item. All tables must be dropped from a general tablespace before DROP (error 3120 if not empty, drop-tablespace.html) — that reject is listed in the task report for MYC-07 placement once CREATE TABLE … TABLESPACE parses (MYC-03).",
        setup: "CREATE TABLESPACE cov_ts",
      }),
      item(
        "DROP UNDO TABLESPACE tablespace_name",
        doc("drop-tablespace"),
        ["DROP UNDO TABLESPACE cov_undo_006"],
        {
          note: "An undo tablespace must be in an empty state before it can be dropped (drop-tablespace.html); only undo tablespaces created with CREATE UNDO TABLESPACE can be dropped. The setupStatements barrier waits out the post-SET INACTIVE truncation (proven asynchronous, the 2026-12-19 native undo experiment: DROP fails with errno 1529 while STATE is 'inactive' and succeeds once 'empty'), so the probe drops an 'empty' tablespace. Self-cleaning pattern.",
          setup:
            "CREATE UNDO TABLESPACE cov_undo_006 ADD DATAFILE 'cov_undo_006.ibu';\nALTER UNDO TABLESPACE cov_undo_006 SET INACTIVE",
          setupStatements: [
            "CREATE UNDO TABLESPACE cov_undo_006 ADD DATAFILE 'cov_undo_006.ibu'",
            "ALTER UNDO TABLESPACE cov_undo_006 SET INACTIVE",
          ],
        },
      ),
    ],
    title: "Tablespaces",
  },
];

// ---------------------------------------------------------------------------
// Spatial reference systems
//
// Probe SRIDs use the cov range 70000001–70000099, to confirm: it sits outside every reserved
// range ([0, 32767] EPSG, [60000000, 69999999] EPSG, [2000000000, 2147483647] MySQL —
// create-spatial-reference-system.html) and above the built-in SRIDs (0 to 32766, ADR 0070
// Context). The parent confirms the range natively before the first run.

const spatialSections: Section[] = [
  {
    items: [
      item(
        "CREATE SPATIAL REFERENCE SYSTEM srid NAME 'srs_name' DEFINITION 'definition'",
        doc("create-spatial-reference-system"),
        [
          `CREATE SPATIAL REFERENCE SYSTEM 70000001 NAME 'cov_srs' DEFINITION '${srsDefinition}'`,
          `CREATE SPATIAL REFERENCE SYSTEM 70000001 DEFINITION '${srsDefinition}' NAME 'cov_srs'`,
          `CREATE SPATIAL REFERENCE SYSTEM 70000001 NAME 'cov_srs' DEFINITION '${srsDefinition}' DESCRIPTION 'cov srs'`,
          `CREATE SPATIAL REFERENCE SYSTEM 70000001 NAME 'cov_srs' ORGANIZATION 'cov' IDENTIFIED BY 70000001 DEFINITION '${srsDefinition}'`,
        ],
        {
          cleanup: dropSrs(70000001),
          note: "NAME and DEFINITION are mandatory, attributes can be given in any order and none may repeat (create-spatial-reference-system.html) — hence the order and DESCRIPTION/ORGANIZATION probes. The DEFINITION is the manual's own Greek example verbatim (valid WKT); the NAME attribute is cov_srs because names must be unique and built-in SRID 4120 owns 'Greek'. ORGANIZATION 'cov' IDENTIFIED BY 70000001: a non-EPSG organization is accepted per the manual's uniqueness rule but is to confirm natively. Cleanup is idempotent (IF EXISTS). SRID 0 cannot be used with CREATE SPATIAL REFERENCE SYSTEM (manual), but that refusal is a built-in dictionary duplicate — state, not a parser rule — so it is not a catalog reject; it belongs to the ADR 0070 Decision 11 replay/model tests (DuplicateSpatialReferenceSystem). The cov SRID range 70000001–70000099 is to confirm (see the section comment).",
        },
      ),
      item(
        "CREATE SPATIAL REFERENCE SYSTEM IF NOT EXISTS srid …",
        doc("create-spatial-reference-system"),
        [
          `CREATE SPATIAL REFERENCE SYSTEM IF NOT EXISTS 70000002 NAME 'cov_srs' DEFINITION '${srsDefinition}'`,
          `CREATE SPATIAL REFERENCE SYSTEM IF NOT EXISTS 70000003 NAME 'cov_srs_2' DEFINITION '${srsDefinition}'`,
        ],
        {
          cleanup: dropSrs(70000002, 70000003),
          note: "Over an existing SRID the new definition is ignored with a warning (3713, ADR 0070 Context native); over a fresh SRID it creates — both probes. The same statement without IF NOT EXISTS over the setup SRID is refused with 3712 (ADR 0070 Context native), but a duplicate SRID is dictionary state, not a parser rule, so it is not a catalog reject — it belongs to the ADR 0070 Decision 11 replay/model tests (DuplicateSpatialReferenceSystem). Cleanup is idempotent (IF EXISTS).",
          setup: `CREATE SPATIAL REFERENCE SYSTEM 70000002 NAME 'cov_srs' DEFINITION '${srsDefinition}'`,
        },
      ),
      item(
        "CREATE OR REPLACE SPATIAL REFERENCE SYSTEM srid …",
        doc("create-spatial-reference-system"),
        [
          `CREATE OR REPLACE SPATIAL REFERENCE SYSTEM 70000004 NAME 'cov_srs_new' DEFINITION '${srsDefinition}'`,
          `CREATE OR REPLACE SPATIAL REFERENCE SYSTEM 70000004 NAME 'cov_srs_new' ORGANIZATION 'cov' IDENTIFIED BY 70000004 DEFINITION '${srsDefinition}' DESCRIPTION 'cov'`,
        ],
        {
          cleanup: dropSrs(70000004),
          note: "OR REPLACE replaces the setup SRID's definition (create-spatial-reference-system.html). The reject combines OR REPLACE with IF NOT EXISTS: a syntax error in 8.4 (ADR 0070 Context native; MYC-07 lists it). Not probed: OR REPLACE over an SRID a column uses (refused with 3716, manual — needs a spatial column, MYC-04) and OR REPLACE over a missing SRID (whether it creates is to confirm natively). Cleanup is idempotent (IF EXISTS).",
          rejects: [
            `CREATE OR REPLACE SPATIAL REFERENCE SYSTEM IF NOT EXISTS 70000004 NAME 'cov_srs' DEFINITION '${srsDefinition}'`,
          ],
          setup: `CREATE SPATIAL REFERENCE SYSTEM 70000004 NAME 'cov_srs' DEFINITION '${srsDefinition}'`,
        },
      ),
      item(
        "DROP SPATIAL REFERENCE SYSTEM [IF EXISTS] srid",
        doc("drop-spatial-reference-system"),
        [
          "DROP SPATIAL REFERENCE SYSTEM 70000005",
          "DROP SPATIAL REFERENCE SYSTEM IF EXISTS 70000005",
          "DROP SPATIAL REFERENCE SYSTEM IF EXISTS 70000998",
        ],
        {
          cleanup: dropSrs(70000005),
          note: "Drops the setup SRID, with and without IF EXISTS; IF EXISTS over a missing SRID (70000998) warns rather than errors (drop-spatial-reference-system.html). Dropping a missing SRID without IF EXISTS errors (manual), but that is dictionary state, not a parser rule, so it is not a catalog reject — it belongs to the ADR 0070 Decision 11 replay/model tests (UndeclaredSpatialReferenceSystem). Not probed: DROP of an SRID a column uses (refused with 3716, manual — MYC-04) and DROP of a built-in SRID (ADR 0070 Decision 5.2 allows it, but the sweep cannot verify restoration of the built-in row — see the task report). Cleanup is idempotent (IF EXISTS).",
          setup: `CREATE SPATIAL REFERENCE SYSTEM 70000005 NAME 'cov_srs' DEFINITION '${srsDefinition}'`,
        },
      ),
    ],
    title: "Spatial reference systems",
  },
];

// ---------------------------------------------------------------------------
// Resource groups
//
// Every item is skipNative with the platform reason above: the pinned darwin-arm64 server refuses
// resource group statements with errno 3658 ER_FEATURE_UNSUPPORTED 'Platform Unsupported'
// (the 2026-12-19 native file/plugin experiment, parent native evidence; ADR 0070 Context), the engine gates resource
// groups by platform, and the harness cannot yet express ADR 0070 Open question 3's per-platform
// skip (MYC-06). The probes are parsed for coverage in the meantime.

const resourceGroupSections: Section[] = [
  {
    items: [
      item(
        "CREATE RESOURCE GROUP group_name TYPE = {SYSTEM | USER}",
        doc("create-resource-group"),
        ["CREATE RESOURCE GROUP cov_rg TYPE = USER", "CREATE RESOURCE GROUP cov_rg TYPE = SYSTEM"],
        {
          cleanup: "DROP RESOURCE GROUP cov_rg",
          note: "TYPE is required (create-resource-group.html). Create pattern (see the file header): every probe creates cov_rg and cleanup drops it; DROP RESOURCE GROUP has no IF EXISTS, so no reject shares the item.",
          skipNative: resourceGroupSkip,
        },
      ),
      item(
        "CREATE RESOURCE GROUP … VCPU [=] vcpu_spec [, vcpu_spec] …",
        doc("create-resource-group"),
        [
          "CREATE RESOURCE GROUP cov_rg TYPE = USER VCPU = 0",
          "CREATE RESOURCE GROUP cov_rg TYPE = USER VCPU 0",
          "CREATE RESOURCE GROUP cov_rg TYPE = USER VCPU = 0-0",
          "CREATE RESOURCE GROUP cov_rg TYPE = USER VCPU = 0, 1",
        ],
        {
          cleanup: "DROP RESOURCE GROUP cov_rg",
          note: "CPU numbers must lie in 0..CPU-count-1 (create-resource-group.html); the host's CPU count is environment state and ADR 0070 Decision 6.1 records VCPU numbers and ranges as written (known limit). The range probe uses 0-0: the manual allows M <= N ('A range is given in the form M − N, where M is less than or equal to N and both numbers are in the CPU range'), so 0-0 is valid on any host with at least one CPU. The list probe uses 0, 1 — the manual's documented comma-separated list form ('a list of comma-separated CPU numbers or ranges'; its own equivalent examples are VCPU = 0,1,2,3,9,10 / 0-3,9-10 / 9,10,0-3 / 0,10,1,9,3,2) with two distinct CPUs, not an overlapping or duplicate list chosen to fit one CPU: it carries an additional multi-CPU requirement (a host with at least two CPUs) on top of this item's darwin platform skip (errno 3658, resourceGroupSkip). The new values were not executed on darwin; the range probe can run on any linux-x64 host, the list probe is to confirm on the linux-x64 CI runner (>=2 CPUs). Create pattern.",
          skipNative: resourceGroupSkip,
        },
      ),
      item(
        "CREATE RESOURCE GROUP … THREAD_PRIORITY [=] N",
        doc("create-resource-group"),
        [
          "CREATE RESOURCE GROUP cov_rg TYPE = USER THREAD_PRIORITY = 19",
          "CREATE RESOURCE GROUP cov_rg TYPE = USER THREAD_PRIORITY 0",
          "CREATE RESOURCE GROUP cov_rg TYPE = SYSTEM THREAD_PRIORITY = -20",
        ],
        {
          cleanup: "DROP RESOURCE GROUP cov_rg",
          note: "The priority range follows the type: USER 0 to 19, SYSTEM -20 to 0 (create-resource-group.html) — the probes use each range's extreme. Create pattern.",
          skipNative: resourceGroupSkip,
        },
      ),
      item(
        "CREATE RESOURCE GROUP … {ENABLE | DISABLE}",
        doc("create-resource-group"),
        [
          "CREATE RESOURCE GROUP cov_rg TYPE = USER ENABLE",
          "CREATE RESOURCE GROUP cov_rg TYPE = USER DISABLE",
        ],
        {
          cleanup: "DROP RESOURCE GROUP cov_rg",
          note: "Without either keyword the group is enabled by default (create-resource-group.html). Create pattern.",
          skipNative: resourceGroupSkip,
        },
      ),
      item(
        "ALTER RESOURCE GROUP group_name [VCPU …] [THREAD_PRIORITY …] [ENABLE | DISABLE [FORCE]]",
        doc("alter-resource-group"),
        [
          "ALTER RESOURCE GROUP cov_rg VCPU = 0",
          "ALTER RESOURCE GROUP cov_rg VCPU = 0-0",
          "ALTER RESOURCE GROUP cov_rg VCPU = 0, 1",
          "ALTER RESOURCE GROUP cov_rg THREAD_PRIORITY = 10",
          "ALTER RESOURCE GROUP cov_rg ENABLE",
          "ALTER RESOURCE GROUP cov_rg DISABLE",
          "ALTER RESOURCE GROUP cov_rg DISABLE FORCE",
        ],
        {
          cleanup: "DROP RESOURCE GROUP cov_rg",
          note: "Survivor pattern (see the file header): setup creates cov_rg, every statement leaves it in place and cleanup drops it. Only the listed attributes change and the name and type cannot be altered (alter-resource-group.html); FORCE moves assigned threads to the default groups. The two added VCPU probes cover the range and comma-list forms of the same vcpu_spec grammar as CREATE (alter-resource-group.html Synopsis; the page's own example is ALTER RESOURCE GROUP rg1 VCPU = 0-63): 0-0 is a valid range on any host with at least one CPU (manual: M is less than or equal to N), while the 0, 1 list uses two distinct CPUs and needs a host with at least two CPUs — an additional multi-CPU requirement on top of this item's darwin errno 3658 platform skip (resourceGroupSkip); the new values were not executed on darwin and the list probe is to confirm on the linux-x64 CI runner. Altering or dropping a missing group errors, and creating an existing name errors (create-resource-group.html: 'If the group already exists, an error occurs'; codes 3650/3651 per ADR 0070's refusals table, to confirm natively on linux-x64) — but missing and duplicate groups are dictionary state, not parser rules, so they are not catalog rejects; they belong to the ADR 0070 Decision 11 replay/model tests (UndeclaredResourceGroup, DuplicateResourceGroup).",
          setup: "CREATE RESOURCE GROUP cov_rg TYPE = USER",
          skipNative: resourceGroupSkip,
        },
      ),
      item(
        "DROP RESOURCE GROUP group_name [FORCE]",
        doc("drop-resource-group"),
        ["DROP RESOURCE GROUP cov_rg", "DROP RESOURCE GROUP cov_rg FORCE"],
        {
          note: "Self-cleaning pattern (see the file header): setup creates cov_rg and each probe drops it, so no cleanup is needed; DROP RESOURCE GROUP has no IF EXISTS, so no reject can share the item. Dropping a group with assigned threads without FORCE errors (drop-resource-group.html) — not probed (needs assigned threads); listed in the task report.",
          setup: "CREATE RESOURCE GROUP cov_rg TYPE = USER",
          skipNative: resourceGroupSkip,
        },
      ),
      item(
        "SET RESOURCE GROUP group_name [FOR thread_id [, thread_id] …]",
        doc("set-resource-group"),
        ["SET RESOURCE GROUP cov_rg", "SET RESOURCE GROUP cov_rg FOR 1"],
        {
          cleanup: "DROP RESOURCE GROUP cov_rg",
          note: "Session statement with no structural effect (ADR 0070 Decision 6.3): without FOR it assigns the current session thread, with FOR the named threads (set-resource-group.html). The probe session is closed before cleanup runs, so the drop finds no assigned thread. The FOR probe names thread id 1: its existence and assignability on linux-x64 must be confirmed natively (performance_schema.threads) — if absent, the parent replaces it with a captured thread id, since a static probe cannot compute one. Assigning a system thread to a user group warns (manual). Naming a missing group errors (manual), but that is dictionary state, not a parser rule, so it is not a catalog reject — it belongs to the ADR 0070 Decision 11 replay/model tests (UndeclaredResourceGroup). Survivor pattern.",
          setup: "CREATE RESOURCE GROUP cov_rg TYPE = USER",
          skipNative: resourceGroupSkip,
        },
      ),
    ],
    title: "Resource groups",
  },
];

// ---------------------------------------------------------------------------
// Servers

const serverSections: Section[] = [
  {
    items: [
      item(
        "CREATE SERVER server_name FOREIGN DATA WRAPPER wrapper_name OPTIONS (option, …)",
        doc("create-server"),
        [
          "CREATE SERVER cov_srv FOREIGN DATA WRAPPER mysql OPTIONS (HOST '127.0.0.1', DATABASE 'cov_db', USER 'cov_user')",
          "CREATE SERVER cov_srv FOREIGN DATA WRAPPER 'mysql' OPTIONS (USER 'cov_user', HOST '127.0.0.1', DATABASE 'cov_db', PORT 3306)",
          "CREATE SERVER cov_srv FOREIGN DATA WRAPPER cov_wrapper OPTIONS (HOST 'cov_host', DATABASE 'cov_db', USER 'cov_user', PASSWORD 'cov_password', SOCKET '/tmp/cov_mysql.sock', OWNER 'cov_owner', PORT 9999)",
          "CREATE SERVER 'cov_srv' FOREIGN DATA WRAPPER mysql OPTIONS (USER 'cov_user')",
        ],
        {
          cleanup: "DROP SERVER IF EXISTS cov_srv",
          note: "Options are character literals except PORT, numeric 0..9999; character literals truncate to 64 characters (create-server.html). The wrapper name may be single-quoted and the server name may be a quoted string (manual) — both probed. Any wrapper name is accepted (ADR 0070 Context native: 'foo' was stored), hence cov_wrapper with all seven options; the sweep hashes the stored Password. The reject adds IF NOT EXISTS, which CREATE SERVER does not have — syntax error 1064 (ADR 0070 Context native; MYC-07 lists it). Cleanup is idempotent (IF EXISTS).",
          rejects: [
            "CREATE SERVER IF NOT EXISTS cov_srv FOREIGN DATA WRAPPER mysql OPTIONS (USER 'cov_user')",
          ],
        },
      ),
      item(
        "ALTER SERVER server_name OPTIONS (option, …)",
        doc("alter-server"),
        [
          "ALTER SERVER cov_srv OPTIONS (USER 'cov_user_2')",
          "ALTER SERVER cov_srv OPTIONS (HOST '127.0.0.2', PORT 3307)",
        ],
        {
          cleanup: "DROP SERVER IF EXISTS cov_srv",
          note: "ALTER SERVER adjusts only the listed options (alter-server.html). Survivor pattern: setup creates cov_srv, every statement leaves it in place, cleanup drops it (idempotent IF EXISTS). A duplicate CREATE SERVER is refused with 1476 (ADR 0070 Context native) and altering a missing server errors (1477 per ADR 0070's refusals table, to confirm natively) — but duplicate and missing servers are dictionary state, not parser rules, so they are not catalog rejects; they belong to the ADR 0070 Decision 11 replay/model tests (DuplicateServer, UndeclaredServer).",
          setup:
            "CREATE SERVER cov_srv FOREIGN DATA WRAPPER mysql OPTIONS (HOST '127.0.0.1', DATABASE 'cov_db', USER 'cov_user')",
        },
      ),
      item(
        "DROP SERVER [IF EXISTS] server_name",
        doc("drop-server"),
        ["DROP SERVER cov_srv", "DROP SERVER IF EXISTS cov_srv"],
        {
          cleanup: "DROP SERVER IF EXISTS cov_srv",
          note: "Drops the setup server with and without IF EXISTS; cleanup is idempotent (IF EXISTS). Dropping a missing server without IF EXISTS errors (1477 per ADR 0070's refusals table, to confirm natively), but that is dictionary state, not a parser rule, so it is not a catalog reject — it belongs to the ADR 0070 Decision 11 replay/model tests (UndeclaredServer). Not probed: DROP SERVER IF EXISTS over a missing server (a warning per MySQL's IF EXISTS convention, drop-server.html does not state it — to confirm natively before adding). Dropping a server does not affect FEDERATED tables created with it (manual) — FEDERATED is disabled on the pinned server (ADR 0070 Decision 7.3).",
          setup:
            "CREATE SERVER cov_srv FOREIGN DATA WRAPPER mysql OPTIONS (USER 'cov_user', HOST '127.0.0.1')",
        },
      ),
    ],
    title: "Servers",
  },
];

// ---------------------------------------------------------------------------
// Loadable functions, plugins and components
//
// Parent native evidence (the 2026-12-19 native file/plugin experiment, pinned 8.4.13.1 darwin-arm64) disproved the first
// draft's blanket library skip: INSTALL/UNINSTALL PLUGIN version_tokens SONAME 'version_token.so'
// and rewriter SONAME 'rewriter.so', CREATE FUNCTION version_tokens_set RETURNS STRING SONAME
// 'version_token.so' with DROP FUNCTION, and INSTALL/UNINSTALL COMPONENT
// 'file://component_validate_password' and 'file://component_log_sink_json' all succeed there, so
// every scalar UDF/plugin/component item below runs natively; only the aggregate item stays
// skipNative — its probe is the manual's own avgcost/udf_example.so example, which the pinned
// archive does not ship (parent evidence: an nm survey of every shipped lib/plugin/*.so found no
// aggregate UDF clear/add symbol pair). Payloads name only libraries present in the cached archive
// tree's lib/plugin directory and only objects the manual itself documents installing from them
// (version-tokens-installation.html, validate-password-installation.html,
// error-log-configuration.html) — the single exception is the aggregate item's avgcost probe, the
// manual's own udf_example.so example, kept skipNative because the pinned archive does not ship
// that library. Keyring components are deliberately not payloads: they load from
// a manifest, not from INSTALL COMPONENT (keyring-component-installation.html). Run3
// (the 2026-12-19 server-objects validate run 3) settled the SET clauses: SET GLOBAL, bare
// SET and SET PERSIST work, while the Synopsis's @@GLOBAL. and @@PERSIST. prefixes are refused
// with errno 1064 and live in rejects; the three affected items are ownServer (reasons in the
// items). Variants still unproven (RETURNS INT/INTEGER/REAL/DECIMAL, IF NOT EXISTS, quoting
// spellings, multi-urn lists) stay marked "to confirm" in their notes — the parent's run returns
// exact failures.

const loadableSections: Section[] = [
  {
    items: [
      item(
        "CREATE FUNCTION function_name RETURNS {STRING | INTEGER | REAL | DECIMAL} SONAME 'library'",
        doc("create-function-loadable"),
        [
          "CREATE FUNCTION version_tokens_set RETURNS STRING SONAME 'version_token.so'",
          "CREATE FUNCTION version_tokens_show RETURNS STRING SONAME 'version_token.so'",
          "CREATE FUNCTION version_tokens_lock_shared RETURNS INT SONAME 'version_token.so'",
          "CREATE FUNCTION version_tokens_lock_exclusive RETURNS INTEGER SONAME 'version_token.so'",
          "CREATE FUNCTION version_tokens_edit RETURNS REAL SONAME 'version_token.so'",
          "CREATE FUNCTION version_tokens_delete RETURNS DECIMAL SONAME 'version_token.so'",
        ],
        {
          cleanup: [
            "DROP FUNCTION IF EXISTS version_tokens_set",
            "DROP FUNCTION IF EXISTS version_tokens_show",
            "DROP FUNCTION IF EXISTS version_tokens_lock_shared",
            "DROP FUNCTION IF EXISTS version_tokens_lock_exclusive",
            "DROP FUNCTION IF EXISTS version_tokens_edit",
            "DROP FUNCTION IF EXISTS version_tokens_delete",
          ].join(";\n"),
          note: "The function name must match a symbol inside the library (engine requirement), so the cov_ naming rule is deliberately deviated here: the probes name the version_tokens functions as the manual's installation page declares them (version-tokens-installation.html). Parent native evidence (the 2026-12-19 native file/plugin experiment, pinned darwin-arm64) proves CREATE FUNCTION version_tokens_set RETURNS STRING SONAME 'version_token.so' and DROP FUNCTION version_tokens_set — and its CREATE ran after UNINSTALL PLUGIN version_tokens, proving CREATE FUNCTION succeeds without the plugin installed. The remaining probes — show (STRING), lock_shared (INT, the manual's spelling), lock_exclusive (INTEGER, per the Synopsis), edit (REAL) and delete (DECIMAL, which the manual calls legal but string-returning) — are to confirm in the parent's run, including whether the server records a declared type that differs from the library's actual return type. Cleanup is idempotent (DROP FUNCTION IF EXISTS).",
        },
      ),
      item(
        "CREATE FUNCTION IF NOT EXISTS function_name RETURNS … SONAME 'library'",
        doc("create-function-loadable"),
        [
          "CREATE FUNCTION IF NOT EXISTS version_tokens_set RETURNS STRING SONAME 'version_token.so'",
          "CREATE FUNCTION IF NOT EXISTS version_tokens_show RETURNS STRING SONAME 'version_token.so'",
        ],
        {
          cleanup:
            "DROP FUNCTION IF EXISTS version_tokens_set;\nDROP FUNCTION IF EXISTS version_tokens_show",
          note: "IF NOT EXISTS prevents the error over an existing loadable function (first probe, over the setup function) but not over a built-in function name (create-function-loadable.html); the second probe creates a fresh function. The setup statement is the log-proven CREATE FUNCTION version_tokens_set RETURNS STRING SONAME 'version_token.so' (parent native evidence, the 2026-12-19 native file/plugin experiment); the IF NOT EXISTS behavior over an existing loadable function is to confirm in the parent's run. Cleanup is idempotent (IF EXISTS).",
          setup: "CREATE FUNCTION version_tokens_set RETURNS STRING SONAME 'version_token.so'",
        },
      ),
      item(
        "CREATE AGGREGATE FUNCTION function_name RETURNS … SONAME 'library'",
        doc("create-function-loadable"),
        ["CREATE AGGREGATE FUNCTION avgcost RETURNS REAL SONAME 'udf_example.so'"],
        {
          cleanup: "DROP FUNCTION IF EXISTS avgcost",
          note: "The probe is the manual's own aggregate example, not an invented placeholder: Adding a Loadable Function (Extending MySQL chapter) documents CREATE AGGREGATE FUNCTION avgcost RETURNS REAL SONAME 'udf_example.so' — avgcost is the aggregate UDF of MySQL source sql/udf_example.cc, built as udf_example.so — so the statement is valid where that example library is built. Parent native evidence on the pinned 8.4.13.1 server: the probe is refused with errno 1126 ER_CANT_OPEN_LIBRARY, sqlState HY000, because the archive has no lib/plugin/udf_example.so (a static nm survey of every shipped lib/plugin/*.so also found no aggregate clear/add symbol pair), so the item stays skipNative and no positive execution is claimed. The form itself is the Synopsis's (create-function-loadable.html); the probe measures parsing only. The cov_ naming rule is deliberately deviated here, as for the version_tokens probes: a loadable function's name must match a symbol inside its library (engine requirement).",
          skipNative: aggregateSkip,
        },
      ),
      item(
        "DROP FUNCTION [IF EXISTS] function_name (missing name)",
        doc("drop-function-loadable"),
        ["DROP FUNCTION IF EXISTS cov_no_such_udf"],
        {
          note: "No library needed, so this item is NOT skipNative and runs on the pinned darwin server: IF EXISTS over a name that is neither loadable nor a stored function of cov_db warns instead of erroring (drop-procedure.html: 'The IF EXISTS clause … prevents an error from occurring if the procedure or function does not exist'). Without IF EXISTS the same name errors, but a missing function is dictionary state, not a parser rule, so it is not a catalog reject — it belongs to the ADR 0070 Decision 11 replay/model tests (UndeclaredFunction; the exact error code is to confirm natively). Unqualified names resolve loadable first, then stored (ADR 0070 Decision 9.2).",
        },
      ),
      item(
        "DROP FUNCTION [IF EXISTS] function_name (loadable function)",
        doc("drop-function-loadable"),
        ["DROP FUNCTION version_tokens_set", "DROP FUNCTION IF EXISTS version_tokens_set"],
        {
          cleanup: "DROP FUNCTION IF EXISTS version_tokens_set",
          note: "Setup creates the loadable function and each probe drops it; parent native evidence (the 2026-12-19 native file/plugin experiment) proves both the setup CREATE FUNCTION version_tokens_set RETURNS STRING SONAME 'version_token.so' and DROP FUNCTION version_tokens_set on the pinned darwin server. Cleanup is idempotent (IF EXISTS). Dropping version_tokens_unlock, which no probe created, errors as a missing function (code to confirm natively), but that is dictionary state, not a parser rule, so it is not a catalog reject — it belongs to the ADR 0070 Decision 11 replay/model tests (UndeclaredFunction). Not probed: DROP FUNCTION of a dynamically registered function (refused with 3623, ADR 0070 Context native — needs an installed component) and of a qualified name (always a stored function, ADR 0070 Decision 9.2 — schema-objects territory).",
          setup: "CREATE FUNCTION version_tokens_set RETURNS STRING SONAME 'version_token.so'",
        },
      ),
      item(
        "INSTALL PLUGIN plugin_name SONAME 'shared_library_name'",
        doc("install-plugin"),
        [
          "INSTALL PLUGIN version_tokens SONAME 'version_token.so'",
          'INSTALL PLUGIN `version_tokens` SONAME "version_token.so"',
        ],
        {
          cleanup: "UNINSTALL PLUGIN version_tokens",
          note: "ownServer item (reason below). Parent native evidence (the 2026-12-19 native plugin lifecycle experiment, the 2026-12-19 native file/plugin experiment) proves INSTALL PLUGIN version_tokens SONAME 'version_token.so' and UNINSTALL PLUGIN version_tokens on the pinned darwin server (and likewise rewriter SONAME 'rewriter.so'), but reinstalling version_tokens on the same server fails errno 1125 ER_UDF_EXISTS because INFORMATION_SCHEMA.PLUGINS keeps a DELETED row — run3 (the 2026-12-19 server-objects validate run 3) showed probe 2 hitting exactly that, so each probe gets a fresh disposable server and the kept UNINSTALL cleanup succeeds on each one-probe server. Run3 also showed the second probe's backtick-identifier/double-quoted-library spelling parses and executes (its only failure was the same-server reinstall), so both probes are kept. No reject shares the item — the refusal probes for this form are listed in the task report for MYC-07 placement (UNINSTALL PLUGIN IF EXISTS is itself errno 1064, the 2026-12-19 native plugin lifecycle experiment).",
          ownServer:
            "version_tokens installs and uninstalls on the pinned server, but reinstalling it on the same server fails with errno 1125 ER_UDF_EXISTS ('Function version_tokens already exists') because INFORMATION_SCHEMA.PLUGINS keeps a DELETED row after UNINSTALL (the 2026-12-19 native plugin lifecycle experiment, parent native evidence; run3 the 2026-12-19 server-objects validate run 3 showed probe 2 hitting exactly this), so every probe needs a fresh disposable server; the UNINSTALL cleanup succeeds on each one-probe server",
        },
      ),
      item(
        "UNINSTALL PLUGIN plugin_name",
        doc("uninstall-plugin"),
        ["UNINSTALL PLUGIN version_tokens"],
        {
          note: "Self-cleaning pattern (see the file header): setup installs version_tokens and the probe uninstalls it, so no cleanup is needed; parent native evidence (the 2026-12-19 native file/plugin experiment) proves both statements on the pinned darwin server. UNINSTALL PLUGIN has no IF EXISTS, so no reject can share the item. Refusals listed in the task report for MYC-07 placement: uninstalling a built-in plugin (1619, ADR 0070 Context native: UNINSTALL PLUGIN InnoDB) and a missing plugin (1305). You cannot uninstall a plugin while a table using it is open (uninstall-plugin.html) — not probed.",
          setup: "INSTALL PLUGIN version_tokens SONAME 'version_token.so'",
        },
      ),
      item(
        "INSTALL COMPONENT 'component_urn'",
        doc("install-component"),
        [
          "INSTALL COMPONENT 'file://component_validate_password'",
          'INSTALL COMPONENT "file://component_validate_password"',
        ],
        {
          cleanup: "UNINSTALL COMPONENT 'file://component_validate_password'",
          note: "Create pattern: every probe installs the same component so cleanup's UNINSTALL COMPONENT (no IF EXISTS) always finds it. The urn is the manual's own installation statement (validate-password-installation.html); parent native evidence (the 2026-12-19 native file/plugin experiment) proves INSTALL COMPONENT 'file://component_validate_password' and UNINSTALL COMPONENT 'file://component_validate_password' on the pinned darwin server, disproving the first draft's blanket 1126 skip. The second probe's double-quoted urn is to confirm in the parent's run. Component names carry no platform suffix (install-component.html).",
        },
      ),
      item(
        "INSTALL COMPONENT 'component_urn' [, 'component_urn' …]",
        doc("install-component"),
        [
          "INSTALL COMPONENT 'file://component_validate_password', 'file://component_log_sink_json'",
          "INSTALL COMPONENT 'file://component_log_sink_json', 'file://component_validate_password'",
        ],
        {
          cleanup:
            "UNINSTALL COMPONENT 'file://component_validate_password', 'file://component_log_sink_json'",
          note: "Create pattern with the same pair in every probe (order varied) so cleanup's list uninstall always finds both. Both urns are documented (validate-password-installation.html; error-log-configuration.html for component_log_sink_json); parent native evidence (the 2026-12-19 native file/plugin experiment) proves each component installs and uninstalls individually on the pinned darwin server — the co-install pair and the list uninstall are to confirm in the parent's run.",
        },
      ),
      item(
        "INSTALL COMPONENT 'component_urn' SET [GLOBAL | @@GLOBAL.] variable = expr [, …]",
        doc("install-component"),
        [
          "INSTALL COMPONENT 'file://component_validate_password' SET GLOBAL validate_password.length = 12",
          "INSTALL COMPONENT 'file://component_validate_password' SET validate_password.length = 12",
        ],
        {
          note: "ownServer item (reason below), no cleanup. Parent native evidence (run3, the 2026-12-19 server-objects validate run 3) proves SET GLOBAL validate_password.length = 12 and the bare SET spelling install the component successfully; the manual Synopsis's @@GLOBAL. prefix is refused by the engine with errno 1064 (run3), so that spelling moved to rejects — the engine is the reference over the manual. Omitting GLOBAL is equivalent to specifying it (install-component.html). The variable names validate_password.xxx are documented (validate-password.html); the SET clause accepts only variables of the component being installed (manual) — invalid-name behavior not probed. own.stop() isolates the installed component and its global value for both positive and rejection probes, so the sweep stays clean.",
          ownServer:
            "every statement needs a disposable server: the positive probes install the component and set its global value, which must not leak into the main server, and the @@GLOBAL. reject installs nothing, so an UNINSTALL COMPONENT cleanup would fail on the missing component (UNINSTALL COMPONENT has no IF EXISTS — errno 1064, the 2026-12-19 native plugin lifecycle experiment; run3 the 2026-12-19 server-objects validate run 3 showed exactly this cleanup failure) — own.stop() discards the server with the component and its global value, isolating positive and rejection probes alike",
          rejects: [
            "INSTALL COMPONENT 'file://component_validate_password' SET @@GLOBAL.validate_password.length = 12",
          ],
        },
      ),
      item(
        "INSTALL COMPONENT 'component_urn' SET [PERSIST | @@PERSIST.] variable = expr [, …]",
        doc("install-component"),
        [
          "INSTALL COMPONENT 'file://component_validate_password' SET PERSIST validate_password.length = 12",
        ],
        {
          note: "ownServer item (reason below), no cleanup. Parent native evidence (run3, the 2026-12-19 server-objects validate run 3) proves SET PERSIST validate_password.length = 12 installs the component and persists the variable; the manual Synopsis's @@PERSIST. prefix is refused by the engine with errno 1064 (run3), so that spelling moved to rejects — the engine is the reference over the manual. PERSIST silently executes SET PERSIST_ONLY (install-component.html). UNINSTALL COMPONENT does not undo persisted variables (uninstall-component.html), and RESET PERSIST is operational-roadmap syntax used here only as engine SQL, never parsed — with ownServer no cleanup is needed at all.",
          ownServer:
            "every statement needs a disposable server: the positive probe persists validate_password.length into mysqld-auto.cnf in the server's datadir, which must not leak into the main server or the template, and the @@PERSIST. reject persists nothing, so a RESET PERSIST/UNINSTALL cleanup cannot serve both (run3 the 2026-12-19 server-objects validate run 3 showed RESET PERSIST failing with 'Variable validate_password.length does not exist in persisted config file' after the rejected probe) — own.stop() discards the whole datadir with mysqld-auto.cnf, isolating positive and rejection probes",
          rejects: [
            "INSTALL COMPONENT 'file://component_validate_password' SET @@PERSIST.validate_password.length = 12",
          ],
        },
      ),
      item(
        "UNINSTALL COMPONENT 'component_urn' [, 'component_urn' …]",
        doc("uninstall-component"),
        [
          "UNINSTALL COMPONENT 'file://component_validate_password', 'file://component_log_sink_json'",
          "UNINSTALL COMPONENT 'file://component_log_sink_json', 'file://component_validate_password'",
        ],
        {
          note: "Self-cleaning pattern (see the file header): setup installs the pair and each probe uninstalls exactly that pair (order varied), so no cleanup is needed; parent native evidence (the 2026-12-19 native file/plugin experiment) proves each component's individual INSTALL/UNINSTALL COMPONENT on the pinned darwin server — the pair setup and list uninstall are to confirm in the parent's run. UNINSTALL COMPONENT has no IF EXISTS, so no reject can share the item. Refusals listed in the task report for MYC-07 placement: uninstalling a component that is not installed errors and the statement has no effect (uninstall-component.html), as does uninstalling one other components depend on. Setup installs without SET, so nothing is persisted.",
          setup:
            "INSTALL COMPONENT 'file://component_validate_password', 'file://component_log_sink_json'",
        },
      ),
    ],
    title: "Loadable functions, plugins and components",
  },
];

/** The five MYC server-object sections of MSC-05 (ADR 0070 Decision 1.1). */
export const serverObjectSections: Section[] = [
  ...tablespaceSections,
  ...spatialSections,
  ...resourceGroupSections,
  ...serverSections,
  ...loadableSections,
];
