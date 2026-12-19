// MySQL 8.4 operational and administration statements: SHOW (objects and metadata; server status,
// logs and replication), DESCRIBE, EXPLAIN, HELP, LOAD DATA, LOAD XML, INTO OUTFILE/DUMPFILE,
// table maintenance, key caches, FLUSH, RESET, KILL, SHUTDOWN, RESTART, CLONE, replication
// (source, replica, group), ALTER INSTANCE, IMPORT TABLE and BINLOG. Forms follow each command's
// Synopsis in the MySQL 8.4 Reference Manual, never what the dialect parses. Object names are
// lower case and start with `cov_`; every setup runs on the engine only and is replayed by the
// analyzer when it parses.
//
// Isolation (the MSC-05 plan, docs/roadmaps/mysql-syntax-coverage.md), revised after the first
// native run on the pinned 8.4.13.1 server (61 engine failures, all addressed below):
// - SHUTDOWN, RESTART and CLONE LOCAL DATA DIRECTORY use ownServer: they stop or replace the
//   server, so each probe needs a disposable server of its own. For ownServer items only,
//   {{cloneDirectory}} inside SQL string literals is replaced by a fresh absent directory inside
//   that probe's disposable own.directory; own.stop() removes it (the parent's nativeFiles
//   interface).
// - FLUSH BINARY LOGS, FLUSH LOGS, RESET BINARY LOGS AND GTIDS and PURGE BINARY LOGS use ownServer
//   (parent decision, this revision): they rotate, delete or reset the binary logs and the GTID
//   execution history in the datadir, and the sweep (apps/syntax-coverage/src/mysql-state.ts)
//   compares neither the binlog files, the binlog index nor mysql.gtid_executed —
//   gtid_executed/gtid_purged/binlog_snapshot_position are volatileVariables exclusions — so that
//   state must not contaminate the main or template server. Each probe runs on a disposable copy
//   whose whole datadir own.stop() discards. The other FLUSH forms stay on the main server.
// - KILL runs on the main server through the parent's {{secondConnectionId}} harness extension:
//   for every statement of the item the harness opens a disposable target session on the same
//   cluster and database running SELECT SLEEP(60), renders the target's numeric CONNECTION_ID()
//   into the token, and destroys the target in finally on every path; the setup stashes the id in
//   the user variable @cov_kill_id and the three probes kill that real target (the parent's
//   focused native test passed all three forms). This supersedes the MSC-05 'the check opens no
//   second session' constraint (parent decision); the item note keeps the evidence that the
//   earlier self-targeted and nonexistent-id probes were invalid.
// - EXPLAIN, DESCRIBE and DESC FOR CONNECTION run on the main server through the same
//   {{secondConnectionId}} extension with the token inline in each probe and no setup: the native
//   runner renders the real numeric id of a disposable SLEEP(60) target session, and analyze.ts
//   renders the static literal 1 for MySQL parse and replay, so the raw token is analyzer-safe.
//   The parent's focused native run of 2026-12-19 passed all three aliases against the real
//   SLEEP(60) target; the item note keeps the evidence for the inline shape (function-call and
//   user-variable ids are syntax errors, a nonexistent literal id is errno 1094).
// - Replication source and replica statements run on the main server, except PURGE BINARY LOGS
//   (ownServer, see the binlog bullet above). CHANGE REPLICATION SOURCE TO
//   with basic options and CHANGE REPLICATION FILTER without FOR CHANNEL need no configuration
//   (native-run proven). The SSL/TLS file-path options of CHANGE REPLICATION SOURCE TO render
//   their paths through {{secureFilePriv}} with declared nativeFiles.inputs. Validate run10 proved
//   that these metadata-only statements accept the declared contents, cipher/TLS lists and the
//   PRIVILEGE_CHECKS_USER account at statement time; the item's setup creates the cov_priv account
//   that PRIVILEGE_CHECKS_USER names. Forms
//   needing a channel create it in setup with CHANGE REPLICATION SOURCE
//   TO ... FOR CHANNEL (native-run proven to succeed without server_id). START REPLICA needs
//   server_id and a source configured: the setup sets them, the cleanup restores them. Options
//   needing GTID_MODE=ON (SOURCE_AUTO_POSITION=1, GTID_ONLY, ASSIGN_GTIDS_TO_ANONYMOUS_TRANSACTIONS,
//   SOURCE_CONNECTION_AUTO_FAILOVER, START REPLICA UNTIL SQL_BEFORE/AFTER_GTIDS) run on disposable
//   ownServer copies started with ownServerArgs ['--enforce-gtid-consistency=ON', '--gtid-mode=ON']
//   (the parent's harness interface; GTID_MODE can only be enabled at server start) — proven by
//   parent native experiments, 2026-12-19. RELAY_LOG_FILE/
//   RELAY_LOG_POS are skipNative: they name relay log files that must exist (exact native error in
//   the note).
// - CLONE INSTANCE FROM, START GROUP_REPLICATION, ALTER INSTANCE ROTATE INNODB MASTER KEY,
//   ROTATE BINLOG MASTER KEY and RELOAD KEYRING are skipNative: they need what the embedded
//   server lacks (a donor over TCP — the embedded server listens on a socket only, ADR 0009
//   Decision 7 — a configured group, a keyring component configured at start); each note cites
//   the exact errno from the parent native experiment, 2026-12-19. STOP GROUP_REPLICATION and
//   SHOW RELAYLOG EVENTS were unskipped after that experiment proved they run natively (STOP
//   with the plugin installed; RELAYLOG EVENTS returns a successful empty result on a non-replica).
// - BINLOG and IMPORT TABLE were unskipped in phase 2 with real captured fixtures and run on
//   disposable ownServer copies: BINLOG applies a raw internal event to the server's binary log
//   (setup SET SESSION sql_log_bin=0; real Format_description_event payload extracted with
//   mysqlbinlog), and IMPORT TABLE stages its six real MyISAM fixture files with SELECT
//   FROM_BASE64(...) INTO DUMPFILE — the .MYD/.MYI into the ownServer-only {{probeDataDirectory}}
//   (<own.datadir>/cov_db) and the .sdi into {{secureFilePriv}} — with ownServerArgs
//   ['--secure-file-priv='] overriding the global root on the disposable server only. Both were
//   proven by the parent's focused native fixture experiments, 2026-12-19 (see their notes).
// - LOAD DATA, LOAD XML, INTO OUTFILE and INTO DUMPFILE run natively through the parent's
//   nativeFiles harness interface: {{secureFilePriv}} inside SQL string literals is replaced by a
//   fresh absolute per-probe directory under the dynamic --secure-file-priv root, declared
//   nativeFiles.inputs are written there (and streamed to mysql2 for LOCAL INFILE), declared
//   nativeFiles.outputs are verified non-empty after positive probes, and the whole directory is
//   removed after each statement. The parent native experiment, 2026-12-19 shows
//   absolute LOAD DATA, LOAD DATA LOCAL with a Buffer stream factory, LOAD XML, INTO OUTFILE and
//   INTO DUMPFILE all succeed, while relative paths fail with errno 1290 (ER_OPTION_PREVENTS_STATEMENT)
//   under secure-file-priv — so every file path below is rendered as '{{secureFilePriv}}/name'.
// - SHOW FUNCTION CODE, SHOW PROCEDURE CODE and SHOW PARSE_TREE are skipNative: they are available
//   only in debug builds or with -DWITH_SHOW_PARSE_TREE, which the pinned community archive is not.
// - CACHE INDEX ... PARTITION and LOAD INDEX INTO CACHE ... PARTITION are EXCLUDED, not
//   catalogued: MySQL 8.4 native partitioning is InnoDB/NDB-only (manual 26.6.2,
//   partitioning-limitations-storage-engines) while both statements are MyISAM-only
//   (cache-index.html, load-index.html; their "including partitioned MyISAM tables" prose is
//   stale), so no valid setup exists — the native run proved the partitioned-MyISAM setup fails
//   with "The storage engine for the table doesn't support native partitioning". Under ACCEPTED
//   ADR 0064 Decision 1.1 a form the pinned server refuses to run is not a target, so the two
//   forms left the catalog like the NDB-only exclusions instead of staying as skipNative
//   positives; the parent mirrors this exclusion in apps/syntax-coverage/DEVELOPMENT.md, the
//   roadmap and Proposed ADR 0072 Decision 15.1. No missing-partition state error is relabeled
//   as a rejection probe.
// - FLUSH TABLES ... FOR EXPORT runs natively on InnoDB: the parent native experiment, 2026-12-19
//   shows FLUSH TABLES cov_flush FOR EXPORT on InnoDB succeeds, then
//   UNLOCK TABLES succeeds. It is not generalized to MyISAM, which refuses it with ER_ILLEGAL_HA.
// - HELP probes run on the main server; the parent native experiment, 2026-12-19 shows
//   HELP 'contents' returned 20 rows on the pinned template, so the help tables are initialized.
//
// Syntax removed in 8.4 (SHOW MASTER STATUS, SHOW SLAVE STATUS, CHANGE MASTER TO, START SLAVE,
// STOP SLAVE, RESET MASTER) appears only as rejection probes; validate run10 confirmed that
// 8.4.13.1 refuses each one, and none is a positive probe (MSC-05 rejection-probes line).
//
// Native validation: validate run10 on 2026-12-19 passed the final 104 forms, 409 positive probes
// and 28 rejection probes on pinned 8.4.13.1 with zero engine failures, catalog mistakes or sweep
// differences. Final inventory: 9 skipNative items, 13 ownServer items (5 with ownServerArgs) and
// 7 nativeFiles items. The run covers KILL through {{secondConnectionId}}, EXPLAIN/DESCRIBE/DESC
// FOR CONNECTION through the same inline token, the real BINLOG Format_description_event and the
// real single/multiple IMPORT TABLE fixtures. The focused fixture experiments cited in the notes
// remain the evidence for payload hashes and imported rows. The two key-cache PARTITION forms are
// excluded under ADR 0064 Decision 1.1; CLONE INSTANCE remains skipNative because no donor
// topology exists, so its path and plugin setup/cleanup have no native effect unless it is unskipped.
// Notes say "native-run proven" or cite "parent native experiment, 2026-12-19" only for what those
// runs executed. NDB-only forms are excluded per the roadmap (the pinned community build does not
// include NDB).
import type { Section } from "../../src/catalog.ts";
import { doc, item } from "./setup.ts";

/** A base table with a primary key and a secondary index, for SHOW and maintenance probes. */
const table = "CREATE TABLE cov_t (a INT PRIMARY KEY, b VARCHAR(20), INDEX cov_idx (b));";

/**
 * Two base tables, for the multi-table list probes: the engine refuses the same table twice with
 * "Not unique table/alias: 'cov_t'" (native-run proven for ANALYZE, CHECK, CHECKSUM, OPTIMIZE,
 * FLUSH TABLES and LOAD INDEX INTO CACHE).
 */
const twoTables = `${table}
CREATE TABLE cov_u (a INT PRIMARY KEY, b VARCHAR(20), INDEX cov_idx (b));`;

/** A MyISAM table with a secondary index, for the key cache probes (MyISAM-only statements). */
const myisamTable =
  "CREATE TABLE cov_t (a INT PRIMARY KEY, b INT, INDEX cov_idx (b)) ENGINE=MyISAM;";

/** Two MyISAM tables, for the multi-table key cache probes (same Not unique table/alias reason). */
const twoMyisamTables = `${myisamTable}
CREATE TABLE cov_u (a INT PRIMARY KEY, b INT, INDEX cov_idx (b)) ENGINE=MyISAM;`;

/** A view over cov_t, for the SHOW CREATE VIEW probes. */
const viewSetup = `${table}
CREATE VIEW cov_v AS SELECT a, b FROM cov_t;`;

/** An event, for the SHOW CREATE EVENT and SHOW EVENTS probes; DISABLE so it never fires. */
const eventSetup =
  "CREATE EVENT cov_e ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DISABLE DO SELECT 1;";

/**
 * A stored function, for the SHOW CREATE FUNCTION and SHOW FUNCTION STATUS probes. DETERMINISTIC
 * is required because binary logging is enabled on the embedded server: the native run proved
 * "This function has none of DETERMINISTIC, NO SQL, or READS SQL DATA in its declaration and
 * binary logging is enabled (you *might* want to use the less safe log_bin_trust_function_creators
 * variable)" without it (error 1418, ER_BINLOG_UNSAFE_FUNCTION).
 */
const functionSetup = "CREATE FUNCTION cov_f() RETURNS INT DETERMINISTIC RETURN 1;";

/** A stored procedure, for the SHOW CREATE PROCEDURE and SHOW PROCEDURE STATUS probes. */
const procedureSetup = "CREATE PROCEDURE cov_p() SELECT 1;";

/** A trigger, for the SHOW CREATE TRIGGER and SHOW TRIGGERS probes. */
const triggerSetup = `${table}
CREATE TRIGGER cov_tr BEFORE INSERT ON cov_t FOR EACH ROW SET @cov_x = 1;`;

/** A server-wide user for the SHOW CREATE USER and SHOW GRANTS FOR probes; dropped in cleanup. */
const user = {
  cleanup: "DROP USER IF EXISTS 'cov_user'@'localhost';",
  setup: "CREATE USER 'cov_user'@'localhost';",
};

/** A role for the SHOW GRANTS ... USING role probes; dropped in cleanup. */
const role = {
  cleanup: "DROP ROLE IF EXISTS 'cov_role'@'localhost';",
  setup: "CREATE ROLE 'cov_role'@'localhost';",
};

/**
 * Setup that creates the replication channel 'cov_channel': CHANGE REPLICATION SOURCE TO ... FOR
 * CHANNEL creates the channel without server_id (native-run proven). Cleanup drops it with RESET
 * REPLICA ALL (without FOR CHANNEL, which errors on a missing channel).
 */
const channel = {
  cleanup: "RESET REPLICA ALL;",
  setup: "CHANGE REPLICATION SOURCE TO SOURCE_HOST = '127.0.0.1' FOR CHANNEL 'cov_channel';",
};

/**
 * Setup that configures the embedded server as a replica so START REPLICA is accepted: server_id
 * must be non-zero (the native run proved "The server is not configured as replica; fix in config
 * file or with CHANGE REPLICATION SOURCE TO" and "You must at least set --server-id") and a
 * source must be configured. The cleanup stops the threads, clears the replication metadata and
 * restores server_id to its compiled default. Whether SET GLOBAL server_id = DEFAULT restores the
 * exact original value is to confirm natively (server_id is swept in
 * performance_schema.global_variables).
 */
const replicaConfig = {
  cleanup: "STOP REPLICA;\nRESET REPLICA ALL;\nSET GLOBAL server_id = DEFAULT;",
  setup: `SET GLOBAL server_id = 2;
CHANGE REPLICATION SOURCE TO SOURCE_HOST = '127.0.0.1', SOURCE_PORT = 3306, SOURCE_USER = 'cov_repl', SOURCE_PASSWORD = 'cov_password', GET_SOURCE_PUBLIC_KEY = 1;`,
};

/**
 * File fixtures for the LOAD DATA probes, written into the per-probe {{secureFilePriv}} directory
 * by the parent's nativeFiles harness interface. The target table is
 * `cov_t (a INT PRIMARY KEY, b VARCHAR(20), ...)`; every fixture provides two fields per row with
 * distinct primary keys so REPLACE/IGNORE and repeated probes across fresh cov_db databases all
 * succeed. The parent native experiment, 2026-12-19 shows absolute paths under
 * --secure-file-priv succeed and relative paths fail with errno 1290.
 */
const loadDataInputs = {
  "cov_data_enclosed.csv": '1,"hello"\n2,"world"\n',
  "cov_data_header.tsv": "a\tb\n1\thello\n2\tworld\n",
  "cov_data_prefixed.tsv": ">1\thello\n>2\tworld\n",
  "cov_data.csv": "1,hello\n2,world\n",
  "cov_data.tsv": "1\thello\n2\tworld\n",
};

/** File fixture for the LOAD DATA ... PARTITION probes; both rows fit partition cov_p0 (a < 10). */
const loadDataPartitionInputs = {
  "cov_data.tsv": "1\t100\n5\t200\n",
};

/**
 * File fixture for the LOAD XML probes: one <row> element per line (the default ROWS IDENTIFIED
 * BY), column names as tags (load-xml.html format 2), so IGNORE 1 LINES and IGNORE 1 ROWS both
 * skip the first row cleanly.
 */
const loadXmlInputs = {
  "cov_data.xml": "<row><a>1</a><b>hello</b></row>\n<row><a>2</a><b>world</b></row>\n",
};

/**
 * One-row setup for the INTO OUTFILE / INTO DUMPFILE probes, so the declared nativeFiles.outputs
 * are verified non-empty (DUMPFILE refuses more than one row; OUTFILE writes whatever the query
 * returns). Fresh per-probe {{secureFilePriv}} directories make the repeated output names safe.
 */
const oneRowTable = `${table}
INSERT INTO cov_t (a, b) VALUES (1, 'hello');`;

/**
 * Placeholder file fixtures for the CHANGE REPLICATION SOURCE TO SSL/TLS file-path options,
 * written into the per-probe {{secureFilePriv}} directory by the parent's nativeFiles harness
 * interface. CHANGE REPLICATION SOURCE TO is a metadata-only statement: it stores the option
 * values in the replication metadata, and the files are read only when the replication
 * connection starts (change-replication-source-to.html). The contents are therefore small
 * UTF-8 PEM-shaped placeholders (valid base64 bodies); the parent's native run proves whether
 * the pinned server reads or validates them at statement time, and they will be replaced with
 * real PEM material if it does.
 */
const replicationSslInputs = {
  "cov_ca.pem":
    "-----BEGIN CERTIFICATE-----\nY292X2NhX3BsYWNlaG9sZGVy\n-----END CERTIFICATE-----\n",
  "cov_cert.pem":
    "-----BEGIN CERTIFICATE-----\nY292X2NlcnRfcGxhY2Vob2xkZXI=\n-----END CERTIFICATE-----\n",
  "cov_crl.pem": "-----BEGIN X509 CRL-----\nY292X2NybF9wbGFjZWhvbGRlcg==\n-----END X509 CRL-----\n",
  "cov_key.pem":
    "-----BEGIN PRIVATE KEY-----\nY292X2tleV9wbGFjZWhvbGRlcg==\n-----END PRIVATE KEY-----\n",
  "cov_public_key.pem":
    "-----BEGIN PUBLIC KEY-----\nY292X3B1YmxpY19rZXlfcGxhY2Vob2xkZXI=\n-----END PUBLIC KEY-----\n",
};

/**
 * Server start arguments that enable GTID mode on a disposable ownServer copy. GTID_MODE can only
 * be enabled at server start, not dynamically (the main embedded server has GTID_MODE=OFF); the
 * parent native experiment, 2026-12-19 shows a disposable copy started with these args
 * reports gtid_mode=ON, enforce_gtid_consistency=ON and runs the GTID-dependent probes. Added to
 * the harness as Item.ownServerArgs (used with ownServer, never with skipNative).
 */
const gtidArgs = ["--enforce-gtid-consistency=ON", "--gtid-mode=ON"];

/**
 * The real Format_description_event payload of the BINLOG probe: the base64 encoding of the raw
 * 123-byte event (164 base64 characters) that mysqlbinlog extracted from binlog.000001 of the
 * pinned 8.4.13.1 template at Pos=4, End_log_pos=127 (parent fixture experiment, 2026-12-19).
 * SHA-256 of the decoded raw event: 3866b7059e044ae1f8659f92b2670899282950ef65780a8dd3b258370ccf6282.
 */
const binlogFdePayload =
  "1FEmaw8BAAAAewAAAH8AAAAAAAQAOC40LjEzAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADUUSZrEwANAAgAAAAABAAEAAAAYwAEGggAAAAAAAACAAAACgoKKioAEjQACigAAAFf+sLe";

/**
 * The six real MyISAM fixture files of the IMPORT TABLE probes, as base64 payloads captured from
 * the pinned 8.4.13.1 server (parent fixture experiment, 2026-12-19): the .sdi serialized
 * dictionary information files IMPORT TABLE reads (import-table.html), and the .MYD/.MYI data and
 * index files it expects in the table's database directory. cov_t holds the row (1, 'real') and
 * cov_u the row (2, 'second'); the parent's focused native experiment proved both imports followed
 * by CHECK TABLE ... OK. SHA-256 of each decoded file:
 * cov_t.MYD 11465388c91b7c7e61d11d8cc56a25680bb15bac25989c167917c36853ba1346,
 * cov_t.MYI 851bc32dd322ffc7d0554a187174c4c90f4f5db06daf02bd69a8496d97743c09,
 * cov_t_366.sdi ae6cf10cb100ae8feb41912fd45d9cfda35a5eb7fddb7f4e71f8ff9910e75b54,
 * cov_u.MYD 6c9022fb260a10725bc8837f8923b9b885ce902bfcf3191fa4268831f767f0b7,
 * cov_u.MYI 606a22847d137f93d200345a5deb165240c506c63a33e51765d865e150a35232,
 * cov_u_367.sdi a12cea7fce17b3c9a0e2826d9856c9c316e890152c836b5e0989de2b509d8ab8.
 */
const importTablePayloads = {
  "cov_t_366.sdi":
    "eyJteXNxbGRfdmVyc2lvbl9pZCI6ODA0MTMsImRkX3ZlcnNpb24iOjgwMzAwLCJzZGlfdmVyc2lvbiI6ODAwMTksImRkX29iamVjdF90eXBlIjoiVGFibGUiLCJkZF9vYmplY3QiOnsibmFtZSI6ImNvdl90IiwibXlzcWxfdmVyc2lvbl9pZCI6ODA0MTMsImNyZWF0ZWQiOjIwMjYxMjE5MDk0NDQ3LCJsYXN0X2FsdGVyZWQiOjIwMjYxMjE5MDk0NDQ3LCJoaWRkZW4iOjEsIm9wdGlvbnMiOiJhdmdfcm93X2xlbmd0aD0wO2tleV9ibG9ja19zaXplPTA7a2V5c19kaXNhYmxlZD0wO3BhY2tfcmVjb3JkPTE7c3RhdHNfYXV0b19yZWNhbGM9MDtzdGF0c19zYW1wbGVfcGFnZXM9MDsiLCJjb2x1bW5zIjpbeyJuYW1lIjoiaWQiLCJ0eXBlIjo0LCJpc19udWxsYWJsZSI6ZmFsc2UsImlzX3plcm9maWxsIjpmYWxzZSwiaXNfdW5zaWduZWQiOmZhbHNlLCJpc19hdXRvX2luY3JlbWVudCI6ZmFsc2UsImlzX3ZpcnR1YWwiOmZhbHNlLCJoaWRkZW4iOjEsIm9yZGluYWxfcG9zaXRpb24iOjEsImNoYXJfbGVuZ3RoIjoxMSwibnVtZXJpY19wcmVjaXNpb24iOjEwLCJudW1lcmljX3NjYWxlIjowLCJudW1lcmljX3NjYWxlX251bGwiOmZhbHNlLCJkYXRldGltZV9wcmVjaXNpb24iOjAsImRhdGV0aW1lX3ByZWNpc2lvbl9udWxsIjoxLCJoYXNfbm9fZGVmYXVsdCI6dHJ1ZSwiZGVmYXVsdF92YWx1ZV9udWxsIjpmYWxzZSwic3JzX2lkX251bGwiOnRydWUsInNyc19pZCI6MCwiZGVmYXVsdF92YWx1ZSI6IkFBQUFBQT09IiwiZGVmYXVsdF92YWx1ZV91dGY4X251bGwiOnRydWUsImRlZmF1bHRfdmFsdWVfdXRmOCI6IiIsImRlZmF1bHRfb3B0aW9uIjoiIiwidXBkYXRlX29wdGlvbiI6IiIsImNvbW1lbnQiOiIiLCJnZW5lcmF0aW9uX2V4cHJlc3Npb24iOiIiLCJnZW5lcmF0aW9uX2V4cHJlc3Npb25fdXRmOCI6IiIsIm9wdGlvbnMiOiJpbnRlcnZhbF9jb3VudD0wOyIsInNlX3ByaXZhdGVfZGF0YSI6IiIsImVuZ2luZV9hdHRyaWJ1dGUiOiIiLCJzZWNvbmRhcnlfZW5naW5lX2F0dHJpYnV0ZSI6IiIsImNvbHVtbl9rZXkiOjIsImNvbHVtbl90eXBlX3V0ZjgiOiJpbnQiLCJlbGVtZW50cyI6W10sImNvbGxhdGlvbl9pZCI6MjU1LCJpc19leHBsaWNpdF9jb2xsYXRpb24iOmZhbHNlfSx7Im5hbWUiOiJ2IiwidHlwZSI6MTYsImlzX251bGxhYmxlIjpmYWxzZSwiaXNfemVyb2ZpbGwiOmZhbHNlLCJpc191bnNpZ25lZCI6ZmFsc2UsImlzX2F1dG9faW5jcmVtZW50IjpmYWxzZSwiaXNfdmlydHVhbCI6ZmFsc2UsImhpZGRlbiI6MSwib3JkaW5hbF9wb3NpdGlvbiI6MiwiY2hhcl9sZW5ndGgiOjgwLCJudW1lcmljX3ByZWNpc2lvbiI6MCwibnVtZXJpY19zY2FsZSI6MCwibnVtZXJpY19zY2FsZV9udWxsIjp0cnVlLCJkYXRldGltZV9wcmVjaXNpb24iOjAsImRhdGV0aW1lX3ByZWNpc2lvbl9udWxsIjoxLCJoYXNfbm9fZGVmYXVsdCI6dHJ1ZSwiZGVmYXVsdF92YWx1ZV9udWxsIjpmYWxzZSwic3JzX2lkX251bGwiOnRydWUsInNyc19pZCI6MCwiZGVmYXVsdF92YWx1ZSI6IkFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFcbkFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBIiwiZGVmYXVsdF92YWx1ZV91dGY4X251bGwiOnRydWUsImRlZmF1bHRfdmFsdWVfdXRmOCI6IiIsImRlZmF1bHRfb3B0aW9uIjoiIiwidXBkYXRlX29wdGlvbiI6IiIsImNvbW1lbnQiOiIiLCJnZW5lcmF0aW9uX2V4cHJlc3Npb24iOiIiLCJnZW5lcmF0aW9uX2V4cHJlc3Npb25fdXRmOCI6IiIsIm9wdGlvbnMiOiJpbnRlcnZhbF9jb3VudD0wOyIsInNlX3ByaXZhdGVfZGF0YSI6IiIsImVuZ2luZV9hdHRyaWJ1dGUiOiIiLCJzZWNvbmRhcnlfZW5naW5lX2F0dHJpYnV0ZSI6IiIsImNvbHVtbl9rZXkiOjEsImNvbHVtbl90eXBlX3V0ZjgiOiJ2YXJjaGFyKDIwKSIsImVsZW1lbnRzIjpbXSwiY29sbGF0aW9uX2lkIjoyNTUsImlzX2V4cGxpY2l0X2NvbGxhdGlvbiI6ZmFsc2V9XSwic2NoZW1hX3JlZiI6ImNvdl9kYiIsInNlX3ByaXZhdGVfaWQiOjE4NDQ2NzQ0MDczNzA5NTUxNjE1LCJlbmdpbmUiOiJNeUlTQU0iLCJsYXN0X2NoZWNrZWRfZm9yX3VwZ3JhZGVfdmVyc2lvbl9pZCI6MCwiY29tbWVudCI6IiIsInNlX3ByaXZhdGVfZGF0YSI6IiIsImVuZ2luZV9hdHRyaWJ1dGUiOiIiLCJzZWNvbmRhcnlfZW5naW5lX2F0dHJpYnV0ZSI6IiIsInJvd19mb3JtYXQiOjIsInBhcnRpdGlvbl90eXBlIjowLCJwYXJ0aXRpb25fZXhwcmVzc2lvbiI6IiIsInBhcnRpdGlvbl9leHByZXNzaW9uX3V0ZjgiOiIiLCJkZWZhdWx0X3BhcnRpdGlvbmluZyI6MCwic3VicGFydGl0aW9uX3R5cGUiOjAsInN1YnBhcnRpdGlvbl9leHByZXNzaW9uIjoiIiwic3VicGFydGl0aW9uX2V4cHJlc3Npb25fdXRmOCI6IiIsImRlZmF1bHRfc3VicGFydGl0aW9uaW5nIjowLCJpbmRleGVzIjpbeyJuYW1lIjoiUFJJTUFSWSIsImhpZGRlbiI6ZmFsc2UsImlzX2dlbmVyYXRlZCI6ZmFsc2UsIm9yZGluYWxfcG9zaXRpb24iOjEsImNvbW1lbnQiOiIiLCJvcHRpb25zIjoiZmxhZ3M9MDsiLCJzZV9wcml2YXRlX2RhdGEiOiIiLCJ0eXBlIjoxLCJhbGdvcml0aG0iOjIsImlzX2FsZ29yaXRobV9leHBsaWNpdCI6ZmFsc2UsImlzX3Zpc2libGUiOnRydWUsImVuZ2luZSI6Ik15SVNBTSIsImVuZ2luZV9hdHRyaWJ1dGUiOiIiLCJzZWNvbmRhcnlfZW5naW5lX2F0dHJpYnV0ZSI6IiIsImVsZW1lbnRzIjpbeyJvcmRpbmFsX3Bvc2l0aW9uIjoxLCJsZW5ndGgiOjQsIm9yZGVyIjoyLCJoaWRkZW4iOmZhbHNlLCJjb2x1bW5fb3B4IjowfV19XSwiZm9yZWlnbl9rZXlzIjpbXSwiY2hlY2tfY29uc3RyYWludHMiOltdLCJwYXJ0aXRpb25zIjpbXSwiY29sbGF0aW9uX2lkIjoyNTV9fQ==",
  "cov_t.MYD": "AwAKBgABAAAABHJlYWwAAAAAAAA=",
  "cov_t.MYI":
    "/v4HAQABAVQAsABkAMQAAQAAAQD/AQAAAAA5/wAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAf//////////AAAAAAAACAAAAAAAAAAAFAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAChYwAAABUAAAAAAAAAAQAAAAAAAAQA//////////8AAAAAAAAAAGsmUg8AAAAAAAAAAQAAAABrJlIPAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVQAAAFUAAAACAAAAVwAAABQAAAACAAAAAQYGAQAAAQAABAAAEAAAAAAAAAAAAAAAAAAAAAABAQABBAAACgAKAAoEPwAAAAAAQAAEAAAAAAAAAAAAAwAEAAAAAAgAUQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  "cov_u_367.sdi":
    "eyJteXNxbGRfdmVyc2lvbl9pZCI6ODA0MTMsImRkX3ZlcnNpb24iOjgwMzAwLCJzZGlfdmVyc2lvbiI6ODAwMTksImRkX29iamVjdF90eXBlIjoiVGFibGUiLCJkZF9vYmplY3QiOnsibmFtZSI6ImNvdl91IiwibXlzcWxfdmVyc2lvbl9pZCI6ODA0MTMsImNyZWF0ZWQiOjIwMjYxMjE5MDk0NDQ3LCJsYXN0X2FsdGVyZWQiOjIwMjYxMjE5MDk0NDQ3LCJoaWRkZW4iOjEsIm9wdGlvbnMiOiJhdmdfcm93X2xlbmd0aD0wO2tleV9ibG9ja19zaXplPTA7a2V5c19kaXNhYmxlZD0wO3BhY2tfcmVjb3JkPTE7c3RhdHNfYXV0b19yZWNhbGM9MDtzdGF0c19zYW1wbGVfcGFnZXM9MDsiLCJjb2x1bW5zIjpbeyJuYW1lIjoiaWQiLCJ0eXBlIjo0LCJpc19udWxsYWJsZSI6ZmFsc2UsImlzX3plcm9maWxsIjpmYWxzZSwiaXNfdW5zaWduZWQiOmZhbHNlLCJpc19hdXRvX2luY3JlbWVudCI6ZmFsc2UsImlzX3ZpcnR1YWwiOmZhbHNlLCJoaWRkZW4iOjEsIm9yZGluYWxfcG9zaXRpb24iOjEsImNoYXJfbGVuZ3RoIjoxMSwibnVtZXJpY19wcmVjaXNpb24iOjEwLCJudW1lcmljX3NjYWxlIjowLCJudW1lcmljX3NjYWxlX251bGwiOmZhbHNlLCJkYXRldGltZV9wcmVjaXNpb24iOjAsImRhdGV0aW1lX3ByZWNpc2lvbl9udWxsIjoxLCJoYXNfbm9fZGVmYXVsdCI6dHJ1ZSwiZGVmYXVsdF92YWx1ZV9udWxsIjpmYWxzZSwic3JzX2lkX251bGwiOnRydWUsInNyc19pZCI6MCwiZGVmYXVsdF92YWx1ZSI6IkFBQUFBQT09IiwiZGVmYXVsdF92YWx1ZV91dGY4X251bGwiOnRydWUsImRlZmF1bHRfdmFsdWVfdXRmOCI6IiIsImRlZmF1bHRfb3B0aW9uIjoiIiwidXBkYXRlX29wdGlvbiI6IiIsImNvbW1lbnQiOiIiLCJnZW5lcmF0aW9uX2V4cHJlc3Npb24iOiIiLCJnZW5lcmF0aW9uX2V4cHJlc3Npb25fdXRmOCI6IiIsIm9wdGlvbnMiOiJpbnRlcnZhbF9jb3VudD0wOyIsInNlX3ByaXZhdGVfZGF0YSI6IiIsImVuZ2luZV9hdHRyaWJ1dGUiOiIiLCJzZWNvbmRhcnlfZW5naW5lX2F0dHJpYnV0ZSI6IiIsImNvbHVtbl9rZXkiOjIsImNvbHVtbl90eXBlX3V0ZjgiOiJpbnQiLCJlbGVtZW50cyI6W10sImNvbGxhdGlvbl9pZCI6MjU1LCJpc19leHBsaWNpdF9jb2xsYXRpb24iOmZhbHNlfSx7Im5hbWUiOiJ2IiwidHlwZSI6MTYsImlzX251bGxhYmxlIjpmYWxzZSwiaXNfemVyb2ZpbGwiOmZhbHNlLCJpc191bnNpZ25lZCI6ZmFsc2UsImlzX2F1dG9faW5jcmVtZW50IjpmYWxzZSwiaXNfdmlydHVhbCI6ZmFsc2UsImhpZGRlbiI6MSwib3JkaW5hbF9wb3NpdGlvbiI6MiwiY2hhcl9sZW5ndGgiOjgwLCJudW1lcmljX3ByZWNpc2lvbiI6MCwibnVtZXJpY19zY2FsZSI6MCwibnVtZXJpY19zY2FsZV9udWxsIjp0cnVlLCJkYXRldGltZV9wcmVjaXNpb24iOjAsImRhdGV0aW1lX3ByZWNpc2lvbl9udWxsIjoxLCJoYXNfbm9fZGVmYXVsdCI6dHJ1ZSwiZGVmYXVsdF92YWx1ZV9udWxsIjpmYWxzZSwic3JzX2lkX251bGwiOnRydWUsInNyc19pZCI6MCwiZGVmYXVsdF92YWx1ZSI6IkFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFcbkFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBIiwiZGVmYXVsdF92YWx1ZV91dGY4X251bGwiOnRydWUsImRlZmF1bHRfdmFsdWVfdXRmOCI6IiIsImRlZmF1bHRfb3B0aW9uIjoiIiwidXBkYXRlX29wdGlvbiI6IiIsImNvbW1lbnQiOiIiLCJnZW5lcmF0aW9uX2V4cHJlc3Npb24iOiIiLCJnZW5lcmF0aW9uX2V4cHJlc3Npb25fdXRmOCI6IiIsIm9wdGlvbnMiOiJpbnRlcnZhbF9jb3VudD0wOyIsInNlX3ByaXZhdGVfZGF0YSI6IiIsImVuZ2luZV9hdHRyaWJ1dGUiOiIiLCJzZWNvbmRhcnlfZW5naW5lX2F0dHJpYnV0ZSI6IiIsImNvbHVtbl9rZXkiOjEsImNvbHVtbl90eXBlX3V0ZjgiOiJ2YXJjaGFyKDIwKSIsImVsZW1lbnRzIjpbXSwiY29sbGF0aW9uX2lkIjoyNTUsImlzX2V4cGxpY2l0X2NvbGxhdGlvbiI6ZmFsc2V9XSwic2NoZW1hX3JlZiI6ImNvdl9kYiIsInNlX3ByaXZhdGVfaWQiOjE4NDQ2NzQ0MDczNzA5NTUxNjE1LCJlbmdpbmUiOiJNeUlTQU0iLCJsYXN0X2NoZWNrZWRfZm9yX3VwZ3JhZGVfdmVyc2lvbl9pZCI6MCwiY29tbWVudCI6IiIsInNlX3ByaXZhdGVfZGF0YSI6IiIsImVuZ2luZV9hdHRyaWJ1dGUiOiIiLCJzZWNvbmRhcnlfZW5naW5lX2F0dHJpYnV0ZSI6IiIsInJvd19mb3JtYXQiOjIsInBhcnRpdGlvbl90eXBlIjowLCJwYXJ0aXRpb25fZXhwcmVzc2lvbiI6IiIsInBhcnRpdGlvbl9leHByZXNzaW9uX3V0ZjgiOiIiLCJkZWZhdWx0X3BhcnRpdGlvbmluZyI6MCwic3VicGFydGl0aW9uX3R5cGUiOjAsInN1YnBhcnRpdGlvbl9leHByZXNzaW9uIjoiIiwic3VicGFydGl0aW9uX2V4cHJlc3Npb25fdXRmOCI6IiIsImRlZmF1bHRfc3VicGFydGl0aW9uaW5nIjowLCJpbmRleGVzIjpbeyJuYW1lIjoiUFJJTUFSWSIsImhpZGRlbiI6ZmFsc2UsImlzX2dlbmVyYXRlZCI6ZmFsc2UsIm9yZGluYWxfcG9zaXRpb24iOjEsImNvbW1lbnQiOiIiLCJvcHRpb25zIjoiZmxhZ3M9MDsiLCJzZV9wcml2YXRlX2RhdGEiOiIiLCJ0eXBlIjoxLCJhbGdvcml0aG0iOjIsImlzX2FsZ29yaXRobV9leHBsaWNpdCI6ZmFsc2UsImlzX3Zpc2libGUiOnRydWUsImVuZ2luZSI6Ik15SVNBTSIsImVuZ2luZV9hdHRyaWJ1dGUiOiIiLCJzZWNvbmRhcnlfZW5naW5lX2F0dHJpYnV0ZSI6IiIsImVsZW1lbnRzIjpbeyJvcmRpbmFsX3Bvc2l0aW9uIjoxLCJsZW5ndGgiOjQsIm9yZGVyIjoyLCJoaWRkZW4iOmZhbHNlLCJjb2x1bW5fb3B4IjowfV19XSwiZm9yZWlnbl9rZXlzIjpbXSwiY2hlY2tfY29uc3RyYWludHMiOltdLCJwYXJ0aXRpb25zIjpbXSwiY29sbGF0aW9uX2lkIjoyNTV9fQ==",
  "cov_u.MYD": "AwAMBAACAAAABnNlY29uZAAAAAA=",
  "cov_u.MYI":
    "/v4HAQABAVQAsABkAMQAAQAAAQD/AQAAAAA5/wAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAf//////////AAAAAAAACAAAAAAAAAAAFAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAChYwAAABkAAAAAAAAAAQAAAAAAAAQA//////////8AAAAAAAAAAGsmUg8AAAAAAAAAAQAAAABrJlIPAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVQAAAFUAAAACAAAAVwAAABQAAAACAAAAAQYGAQAAAQAABAAAEAAAAAAAAAAAAAAAAAAAAAABAQABBAAACgAKAAoEPwAAAAAAQAAEAAAAAAAAAAAAAwAEAAAAAAgAUQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
};

/**
 * The shared IMPORT TABLE setup: stages all six fixture files with SELECT FROM_BASE64(...) INTO
 * DUMPFILE — the .MYD/.MYI data files into {{probeDataDirectory}} (the ownServer-only token the
 * parent renders to <own.datadir>/cov_db, the database runProbe creates on the disposable copy)
 * and the two .sdi files into {{secureFilePriv}} (the fresh per-statement workspace). DUMPFILE
 * refuses to overwrite an existing file, so every statement needs a fresh disposable server and
 * workspace (ownServer); no cleanup is needed because finishProbe and own.stop() remove the
 * disposable database, server and workspace.
 */
const importTableSetup = [
  `SELECT FROM_BASE64('${importTablePayloads["cov_t.MYD"]}') INTO DUMPFILE '{{probeDataDirectory}}/cov_t.MYD';`,
  `SELECT FROM_BASE64('${importTablePayloads["cov_t.MYI"]}') INTO DUMPFILE '{{probeDataDirectory}}/cov_t.MYI';`,
  `SELECT FROM_BASE64('${importTablePayloads["cov_u.MYD"]}') INTO DUMPFILE '{{probeDataDirectory}}/cov_u.MYD';`,
  `SELECT FROM_BASE64('${importTablePayloads["cov_u.MYI"]}') INTO DUMPFILE '{{probeDataDirectory}}/cov_u.MYI';`,
  `SELECT FROM_BASE64('${importTablePayloads["cov_t_366.sdi"]}') INTO DUMPFILE '{{secureFilePriv}}/cov_t_366.sdi';`,
  `SELECT FROM_BASE64('${importTablePayloads["cov_u_367.sdi"]}') INTO DUMPFILE '{{secureFilePriv}}/cov_u_367.sdi';`,
].join("\n");

export const administrationSections: Section[] = [
  {
    items: [
      item(
        "SHOW {DATABASES | SCHEMAS} [LIKE 'pattern' | WHERE expr]",
        doc("show-databases"),
        [
          "SHOW DATABASES",
          "SHOW SCHEMAS",
          "SHOW DATABASES LIKE 'cov_%'",
          "SHOW DATABASES WHERE `Database` = 'cov_db'",
        ],
        {
          note: "SCHEMAS is a synonym for DATABASES (show-databases.html). The WHERE column is `Database` (show.html, Extensions to SHOW Statements); to confirm natively.",
          rejects: ["SHOW DATABASES FROM cov_db"],
        },
      ),
      item(
        "SHOW [EXTENDED] [FULL] TABLES [{FROM | IN} db_name] [LIKE 'pattern' | WHERE expr]",
        doc("show-tables"),
        [
          "SHOW TABLES",
          "SHOW FULL TABLES",
          "SHOW EXTENDED TABLES",
          "SHOW TABLES FROM cov_db",
          "SHOW TABLES IN cov_db",
          "SHOW TABLES LIKE 'cov_%'",
          "SHOW FULL TABLES FROM cov_db WHERE Table_type = 'BASE TABLE'",
        ],
        {
          note: "EXTENDED lists hidden #sql tables from failed ALTER TABLE (show-tables.html); accepted with no hidden tables present, to confirm natively. FULL adds a Table_type column; the WHERE column names are Table_type and Tables_in_cov_db (to confirm natively).",
          rejects: ["SHOW TABLES FROM"],
          setup: table,
        },
      ),
      item(
        "SHOW [EXTENDED] [FULL] {COLUMNS | FIELDS} {FROM | IN} tbl_name [{FROM | IN} db_name] [LIKE 'pattern' | WHERE expr]",
        doc("show-columns"),
        [
          "SHOW COLUMNS FROM cov_t",
          "SHOW FIELDS FROM cov_t",
          "SHOW FULL COLUMNS FROM cov_t",
          "SHOW EXTENDED COLUMNS FROM cov_t",
          "SHOW COLUMNS FROM cov_t FROM cov_db",
          "SHOW COLUMNS FROM cov_t IN cov_db",
          "SHOW COLUMNS FROM cov_db.cov_t",
          "SHOW COLUMNS FROM cov_t LIKE 'a'",
          "SHOW COLUMNS FROM cov_t WHERE Field = 'a'",
        ],
        {
          note: "FIELDS is a synonym for COLUMNS; db_name.tbl_name is equivalent to FROM tbl_name FROM db_name (show-columns.html). EXTENDED includes hidden columns. The WHERE column is Field (to confirm natively).",
          setup: table,
        },
      ),
      item(
        "SHOW [EXTENDED] {INDEX | INDEXES | KEYS} {FROM | IN} tbl_name [{FROM | IN} db_name] [WHERE expr]",
        doc("show-index"),
        [
          "SHOW INDEX FROM cov_t",
          "SHOW INDEXES FROM cov_t",
          "SHOW KEYS FROM cov_t",
          "SHOW EXTENDED INDEX FROM cov_t",
          "SHOW INDEX FROM cov_t FROM cov_db",
          "SHOW INDEX FROM cov_t IN cov_db",
          "SHOW INDEX FROM cov_db.cov_t",
          "SHOW INDEX FROM cov_t WHERE Key_name = 'PRIMARY'",
        ],
        {
          note: "INDEXES and KEYS are synonyms for INDEX (show-index.html). Unlike most SHOW forms, SHOW INDEX accepts WHERE but not LIKE. EXTENDED includes hidden indexes (to confirm natively).",
          rejects: ["SHOW INDEX FROM cov_t LIKE 'PRIMARY'"],
          setup: table,
        },
      ),
      item(
        "SHOW TABLE STATUS [{FROM | IN} db_name] [LIKE 'pattern' | WHERE expr]",
        doc("show-table-status"),
        [
          "SHOW TABLE STATUS",
          "SHOW TABLE STATUS FROM cov_db",
          "SHOW TABLE STATUS IN cov_db",
          "SHOW TABLE STATUS LIKE 'cov_%'",
          "SHOW TABLE STATUS WHERE Name = 'cov_t'",
        ],
        {
          note: "Works like SHOW TABLES but with extensive per-table information (show-table-status.html). The WHERE column is Name (to confirm natively).",
          setup: table,
        },
      ),
      item(
        "SHOW CREATE DATABASE db_name",
        doc("show-create-database"),
        ["SHOW CREATE DATABASE cov_db", "SHOW CREATE SCHEMA cov_db"],
        {
          note: "SCHEMA is accepted as a synonym for DATABASE here (to confirm natively; show-create-database.html documents only DATABASE). The probe session is connected to cov_db, which the harness creates fresh per probe.",
        },
      ),
      item(
        "SHOW CREATE TABLE tbl_name",
        doc("show-create-table"),
        ["SHOW CREATE TABLE cov_t", "SHOW CREATE TABLE cov_db.cov_t"],
        {
          note: "Also works for views (show-create-table.html); the view form is probed under SHOW CREATE VIEW.",
          setup: table,
        },
      ),
      item(
        "SHOW CREATE VIEW view_name",
        doc("show-create-view"),
        ["SHOW CREATE VIEW cov_v", "SHOW CREATE VIEW cov_db.cov_v"],
        { setup: viewSetup },
      ),
      item(
        "SHOW CREATE EVENT event_name",
        doc("show-create-event"),
        ["SHOW CREATE EVENT cov_e", "SHOW CREATE EVENT cov_db.cov_e"],
        {
          note: "The event is created DISABLE so the event scheduler never runs its body during the probe (show-create-event.html).",
          setup: eventSetup,
        },
      ),
      item(
        "SHOW CREATE FUNCTION func_name",
        doc("show-create-function"),
        ["SHOW CREATE FUNCTION cov_f", "SHOW CREATE FUNCTION cov_db.cov_f"],
        {
          note: "The setup's DETERMINISTIC is required with binary logging enabled (native-run proven: error 1418 without it).",
          setup: functionSetup,
        },
      ),
      item(
        "SHOW CREATE PROCEDURE proc_name",
        doc("show-create-procedure"),
        ["SHOW CREATE PROCEDURE cov_p", "SHOW CREATE PROCEDURE cov_db.cov_p"],
        { setup: procedureSetup },
      ),
      item(
        "SHOW CREATE TRIGGER trigger_name",
        doc("show-create-trigger"),
        ["SHOW CREATE TRIGGER cov_tr", "SHOW CREATE TRIGGER cov_db.cov_tr"],
        {
          note: "The trigger body sets @cov_x = 1, the minimal body pattern of objects.ts; the item is MYS-owned for the MYO-01 counts (ADR 0072 Decision 8.1).",
          setup: triggerSetup,
        },
      ),
      item(
        "SHOW CREATE USER user",
        doc("show-create-user"),
        ["SHOW CREATE USER 'cov_user'@'localhost'"],
        {
          ...user,
          note: "SHOW CREATE USER displays the CREATE USER statement that reproduces the account, including its authentication plugin (show-create-user.html). The user is server-wide (mysql.user), hence the cleanup.",
        },
      ),
      item(
        "SHOW EVENTS [{FROM | IN} schema_name] [LIKE 'pattern' | WHERE expr]",
        doc("show-events"),
        [
          "SHOW EVENTS",
          "SHOW EVENTS FROM cov_db",
          "SHOW EVENTS IN cov_db",
          "SHOW EVENTS LIKE 'cov_%'",
          "SHOW EVENTS WHERE Db = 'cov_db'",
        ],
        {
          note: "Lists Event Manager events for the schema (show-events.html). The WHERE column is Db (to confirm natively).",
          setup: eventSetup,
        },
      ),
      item(
        "SHOW TRIGGERS [{FROM | IN} db_name] [LIKE 'pattern' | WHERE expr]",
        doc("show-triggers"),
        [
          "SHOW TRIGGERS",
          "SHOW TRIGGERS FROM cov_db",
          "SHOW TRIGGERS IN cov_db",
          "SHOW TRIGGERS LIKE 'cov_%'",
          "SHOW TRIGGERS WHERE `Table` = 'cov_t'",
        ],
        {
          note: "LIKE matches table names, not trigger names (show-triggers.html). The WHERE column for the table is `Table` (to confirm natively).",
          setup: triggerSetup,
        },
      ),
      item(
        "SHOW FUNCTION STATUS [LIKE 'pattern' | WHERE expr]",
        doc("show-function-status"),
        [
          "SHOW FUNCTION STATUS",
          "SHOW FUNCTION STATUS LIKE 'cov_%'",
          "SHOW FUNCTION STATUS WHERE Db = 'cov_db'",
        ],
        {
          note: "Returns characteristics of stored functions (show-function-status.html). The WHERE column is Db (to confirm natively). The setup's DETERMINISTIC is required with binary logging enabled (native-run proven).",
          setup: functionSetup,
        },
      ),
      item(
        "SHOW PROCEDURE STATUS [LIKE 'pattern' | WHERE expr]",
        doc("show-procedure-status"),
        [
          "SHOW PROCEDURE STATUS",
          "SHOW PROCEDURE STATUS LIKE 'cov_%'",
          "SHOW PROCEDURE STATUS WHERE Db = 'cov_db'",
        ],
        {
          note: "Returns characteristics of stored procedures (show-procedure-status.html). The WHERE column is Db (to confirm natively).",
          setup: procedureSetup,
        },
      ),
      item(
        "SHOW FUNCTION CODE func_name",
        doc("show-function-code"),
        ["SHOW FUNCTION CODE cov_f"],
        {
          setup: functionSetup,
          skipNative:
            "Available only for servers built with debugging support (show-function-code.html). The parent native experiment, 2026-12-19 proved the pinned 8.4.13.1 release build refuses it with errno 1289 (ER_FEATURE_DISABLED, 'The 'SHOW PROCEDURE|FUNCTION CODE' feature is disabled; you need MySQL built with '--with-debug' to have it working').",
        },
      ),
      item(
        "SHOW PROCEDURE CODE proc_name",
        doc("show-procedure-code"),
        ["SHOW PROCEDURE CODE cov_p"],
        {
          setup: procedureSetup,
          skipNative:
            "Available only for servers built with debugging support (show-procedure-code.html). The parent native experiment, 2026-12-19 proved the pinned 8.4.13.1 release build refuses it with errno 1289 (ER_FEATURE_DISABLED, 'The 'SHOW PROCEDURE|FUNCTION CODE' feature is disabled; you need MySQL built with '--with-debug' to have it working').",
        },
      ),
      item(
        "SHOW GRANTS [FOR user_or_role [USING role [, role] ...]]",
        doc("show-grants"),
        [
          "SHOW GRANTS",
          "SHOW GRANTS FOR 'cov_user'@'localhost'",
          "SHOW GRANTS FOR 'cov_user'@'localhost' USING 'cov_role'@'localhost'",
          "SHOW GRANTS FOR CURRENT_USER",
          "SHOW GRANTS FOR CURRENT_USER()",
        ],
        {
          cleanup: `${user.cleanup}\n${role.cleanup}`,
          note: 'Without FOR, displays the current account\'s privileges (show-grants.html). CURRENT_USER and CURRENT_USER() name the current account. USING lists roles whose privileges are included; the setup grants cov_role to cov_user because the native run proved USING refuses a role not granted to the user ("`cov_role`@`localhost` is not granted to `cov_user`@`localhost`"). Whether CURRENT_USER without parentheses is accepted is to confirm natively.',
          setup: `${user.setup}\n${role.setup}\nGRANT 'cov_role'@'localhost' TO 'cov_user'@'localhost';`,
        },
      ),
      item(
        "SHOW {CHARACTER SET | CHARSET} [LIKE 'pattern' | WHERE expr]",
        doc("show-character-set"),
        [
          "SHOW CHARACTER SET",
          "SHOW CHARSET",
          "SHOW CHARACTER SET LIKE 'utf8%'",
          "SHOW CHARACTER SET WHERE Charset = 'utf8mb4'",
        ],
        {
          note: "CHARSET is a synonym for CHARACTER SET (show-character-set.html). The WHERE column is Charset (to confirm natively).",
        },
      ),
      item(
        "SHOW COLLATION [LIKE 'pattern' | WHERE expr]",
        doc("show-collation"),
        [
          "SHOW COLLATION",
          "SHOW COLLATION LIKE 'utf8mb4%'",
          "SHOW COLLATION WHERE Charset = 'utf8mb4'",
        ],
        {
          note: "The WHERE column is Charset (show-collation.html example).",
        },
      ),
      item(
        "SHOW [STORAGE] ENGINES",
        doc("show-engines"),
        ["SHOW ENGINES", "SHOW STORAGE ENGINES"],
        {
          note: "STORAGE is an optional keyword with no effect (show-engines.html). Lists the server's storage engines and their support level.",
        },
      ),
      item("SHOW PRIVILEGES", doc("show-privileges"), ["SHOW PRIVILEGES"], {
        note: "Lists the static and currently registered dynamic privileges (show-privileges.html). Takes no LIKE, WHERE or FROM clause.",
        rejects: ["SHOW PRIVILEGES LIKE 'Select%'"],
      }),
      item(
        "SHOW OPEN TABLES [{FROM | IN} db_name] [LIKE 'pattern' | WHERE expr]",
        doc("show-open-tables"),
        [
          "SHOW OPEN TABLES",
          "SHOW OPEN TABLES FROM cov_db",
          "SHOW OPEN TABLES IN cov_db",
          "SHOW OPEN TABLES LIKE 'cov_%'",
          "SHOW OPEN TABLES WHERE `Table` = 'cov_t'",
        ],
        {
          note: "Lists non-TEMPORARY tables currently open in the table cache (show-open-tables.html). The setup selects from cov_t so it is open; whether the table stays in the cache until the probe runs is to confirm natively (an empty result is still a successful probe).",
          setup: `${table}\nSELECT * FROM cov_t;`,
        },
      ),
    ],
    title: "SHOW: objects and metadata",
  },
  {
    items: [
      item("SHOW BINARY LOG STATUS", doc("show-binary-log-status"), ["SHOW BINARY LOG STATUS"], {
        note: "The 8.4 name; SHOW MASTER STATUS was removed in 8.4 (show-binary-log-status.html). Requires binary logging, which the embedded server enables by default (native-run proven: the statement ran without error). Rejection probe: the removed MASTER spelling.",
        rejects: ["SHOW MASTER STATUS"],
      }),
      item("SHOW BINARY LOGS", doc("show-binary-logs"), ["SHOW BINARY LOGS"], {
        note: "Lists the binary log files on the source (show-binary-logs.html). SHOW MASTER LOGS was the pre-8.4 spelling, removed in 8.4.",
        rejects: ["SHOW MASTER LOGS"],
      }),
      item(
        "SHOW BINLOG EVENTS [IN 'log_name'] [FROM pos] [LIMIT [offset,] row_count]",
        doc("show-binlog-events"),
        [
          "SHOW BINLOG EVENTS",
          "SHOW BINLOG EVENTS LIMIT 1",
          "SHOW BINLOG EVENTS LIMIT 0, 1",
          "SHOW BINLOG EVENTS FROM 4",
          "SHOW BINLOG EVENTS FROM 4 LIMIT 1",
          "SHOW BINLOG EVENTS IN 'binlog.000001'",
          "SHOW BINLOG EVENTS IN 'binlog.000001' FROM 4 LIMIT 1",
        ],
        {
          note: "Without IN 'log_name', the first binary log is shown (show-binlog-events.html). The IN probes name 'binlog.000001', the first binary log of the pinned embedded template (the parent native experiment, 2026-12-19 proved PURGE BINARY LOGS TO 'binlog.000001' succeeds against it). No RESET setup is added on the main server: this item sits in the second section, ahead of every binlog-mutating item in catalog order (the FLUSH/RESET/PURGE items, now ownServer, run later on disposable copies), and no other module mutates binary logs, so binlog.000001 is still the first log when these probes run — deterministic catalog order, for the parent's native run to prove. Requires binary logging (native-run proven for the no-IN forms).",
        },
      ),
      item(
        "SHOW ENGINE engine_name {STATUS | MUTEX}",
        doc("show-engine"),
        [
          "SHOW ENGINE INNODB STATUS",
          "SHOW ENGINE INNODB MUTEX",
          "SHOW ENGINE PERFORMANCE_SCHEMA STATUS",
          "SHOW ENGINE MYISAM STATUS",
        ],
        {
          note: "Four variants probed: INNODB STATUS, INNODB MUTEX, PERFORMANCE_SCHEMA STATUS and MYISAM STATUS. The native run proved MYISAM STATUS is accepted (it was wrongly catalogued as a rejection probe in the first revision). Whether PERFORMANCE_SCHEMA STATUS is accepted on the pinned build is to confirm natively. Rejection probe: SHOW ENGINE INNODB without STATUS|MUTEX (grammar). The former SHOW ENGINE COV_NONExistent STATUS rejection probe is removed: refusing an unknown engine name is name resolution against the dialect's engine catalog — replay/model behavior, not a parser refusal — so it does not belong in Item rejects (the Item contract: 'A refusal that only replay gives is not one', ADR 0053 Decision 1.4); it belongs to the replay/model tests, like the RESET PERSIST cov_no_such_variable rejection removed from session.ts in the same audit.",
          rejects: ["SHOW ENGINE INNODB"],
        },
      ),
      item("SHOW PLUGINS", doc("show-plugins"), ["SHOW PLUGINS"], {
        note: "Lists server plugins with their status and library (show-plugins.html). Takes no LIKE, WHERE or FROM clause.",
      }),
      item(
        "SHOW [FULL] PROCESSLIST",
        doc("show-processlist"),
        ["SHOW PROCESSLIST", "SHOW FULL PROCESSLIST"],
        {
          note: "FULL shows the full statement text instead of the first 100 characters (show-processlist.html). The INFORMATION_SCHEMA implementation is deprecated in 8.4; the statement itself still runs.",
        },
      ),
      item(
        "SHOW [GLOBAL | SESSION] STATUS [LIKE 'pattern' | WHERE expr]",
        doc("show-status"),
        [
          "SHOW STATUS",
          "SHOW GLOBAL STATUS",
          "SHOW SESSION STATUS",
          "SHOW STATUS LIKE 'Uptime'",
          "SHOW GLOBAL STATUS WHERE Variable_name = 'Uptime'",
        ],
        {
          note: "Without a scope keyword, SESSION is the default (show-status.html). The WHERE column is Variable_name (to confirm natively).",
        },
      ),
      item(
        "SHOW [GLOBAL | SESSION] VARIABLES [LIKE 'pattern' | WHERE expr]",
        doc("show-variables"),
        [
          "SHOW VARIABLES",
          "SHOW GLOBAL VARIABLES",
          "SHOW SESSION VARIABLES",
          "SHOW VARIABLES LIKE 'max_connections'",
          "SHOW GLOBAL VARIABLES WHERE Variable_name = 'max_connections'",
        ],
        {
          note: "Without a scope keyword, SESSION is the default (show-variables.html). The WHERE column is Variable_name (to confirm natively).",
        },
      ),
      item(
        "SHOW ERRORS [LIMIT [offset,] row_count]",
        doc("show-errors"),
        ["SHOW ERRORS", "SHOW ERRORS LIMIT 1", "SHOW ERRORS LIMIT 0, 1"],
        {
          note: "Diagnostic statement for the current session's errors (show-errors.html). With no preceding error the result is empty, which is still a successful probe.",
        },
      ),
      item("SHOW COUNT(*) ERRORS", doc("show-errors"), ["SHOW COUNT(*) ERRORS"], {
        note: "Displays the number of errors from the current session's last statement (show-errors.html); equivalent to reading the error_count variable.",
      }),
      item(
        "SHOW WARNINGS [LIMIT [offset,] row_count]",
        doc("show-warnings"),
        ["SHOW WARNINGS", "SHOW WARNINGS LIMIT 1", "SHOW WARNINGS LIMIT 0, 1"],
        {
          note: "Diagnostic statement for the current session's errors, warnings and notes (show-warnings.html).",
        },
      ),
      item("SHOW COUNT(*) WARNINGS", doc("show-warnings"), ["SHOW COUNT(*) WARNINGS"], {
        note: "Displays the number of errors, warnings and notes from the current session's last statement (show-warnings.html); equivalent to reading the warning_count variable.",
      }),
      item(
        "SHOW PROFILE [type [, type] ...] [FOR QUERY n] [LIMIT row_count [OFFSET offset]]",
        doc("show-profile"),
        [
          "SHOW PROFILE",
          "SHOW PROFILE CPU",
          "SHOW PROFILE CPU, MEMORY",
          "SHOW PROFILE FOR QUERY 1",
          "SHOW PROFILE LIMIT 5",
          "SHOW PROFILE LIMIT 5 OFFSET 1",
          "SHOW PROFILE ALL",
          "SHOW PROFILE BLOCK IO",
          "SHOW PROFILE CONTEXT SWITCHES",
          "SHOW PROFILE IPC",
          "SHOW PROFILE PAGE FAULTS",
          "SHOW PROFILE SOURCE",
          "SHOW PROFILE SWAPS",
        ],
        {
          note: "Deprecated in 8.4 (show-profile.html) but still runs. Needs SET profiling = 1 in the setup (session state, not swept). The type list is ALL, BLOCK IO, CONTEXT SWITCHES, CPU, IPC, MEMORY, PAGE FAULTS, SOURCE, SWAPS. Whether FOR QUERY 1 finds the setup's SELECT is to confirm natively. The setup's SET profiling may be blocked by setup until the session module (MYS-03) lands.",
          setup: "SET profiling = 1;\nSELECT 1;",
        },
      ),
      item("SHOW PROFILES", doc("show-profiles"), ["SHOW PROFILES"], {
        note: "Deprecated in 8.4 (show-profiles.html) but still runs. Lists all profiled statements of the current session; needs SET profiling = 1 in the setup.",
        setup: "SET profiling = 1;\nSELECT 1;",
      }),
      item(
        "SHOW RELAYLOG EVENTS [IN 'log_name'] [FROM pos] [LIMIT [offset,] row_count] [FOR CHANNEL channel]",
        doc("show-relaylog-events"),
        ["SHOW RELAYLOG EVENTS", "SHOW RELAYLOG EVENTS LIMIT 1"],
        {
          note: "Shows events in the relay log of a replica (show-relaylog-events.html). The parent native experiment, 2026-12-19 returned a successful empty result (0 rows) for SHOW RELAYLOG EVENTS on the pinned non-replica server — an empty result is a successful probe, exactly like SHOW REPLICA STATUS on a non-replica. Both probes (plain and LIMIT 1) are kept; the parent's administration run6 validates LIMIT 1.",
        },
      ),
      item(
        "SHOW REPLICA STATUS [FOR CHANNEL channel]",
        doc("show-replica-status"),
        ["SHOW REPLICA STATUS", "SHOW REPLICA STATUS FOR CHANNEL 'cov_channel'"],
        {
          ...channel,
          note: "The 8.4 name; SHOW SLAVE STATUS was removed in 8.4 (show-replica-status.html). On a non-replica the result is empty, which is still a successful probe. The FOR CHANNEL form needs the channel to exist: the native run proved \"Replica channel 'cov_channel' does not exist\" without it, so the setup creates the channel with CHANGE REPLICATION SOURCE TO ... FOR CHANNEL (native-run proven to succeed without server_id). Rejection probe: the removed SLAVE spelling.",
          rejects: ["SHOW SLAVE STATUS"],
        },
      ),
      item("SHOW REPLICAS", doc("show-replicas"), ["SHOW REPLICAS"], {
        note: "The 8.4 name; SHOW SLAVE HOSTS was the pre-8.4 spelling (show-replicas.html). On a source with no registered replicas the result is empty. Rejection probe: the removed SLAVE HOSTS spelling.",
        rejects: ["SHOW SLAVE HOSTS"],
      }),
      item(
        "SHOW PARSE_TREE select_statement",
        doc("show-parse-tree"),
        ["SHOW PARSE_TREE SELECT 1"],
        {
          skipNative:
            "Available only in debug builds or with -DWITH_SHOW_PARSE_TREE (show-parse-tree.html). The parent native experiment, 2026-12-19 proved the pinned 8.4.13.1 release build (without that CMake flag) refuses it with errno 1064 (ER_PARSE_ERROR, \"You have an error in your SQL syntax ... near 'PARSE_TREE SELECT 1' at line 1\") — the parser does not know the PARSE_TREE keyword at all on a release build.",
        },
      ),
    ],
    title: "SHOW: server status, logs and replication",
  },
  {
    items: [
      item(
        "{EXPLAIN | DESCRIBE | DESC} tbl_name [col_name | 'wild']",
        doc("explain"),
        [
          "DESCRIBE cov_t",
          "DESC cov_t",
          "EXPLAIN cov_t",
          "DESCRIBE cov_t a",
          "DESCRIBE cov_t 'a%'",
          "DESCRIBE cov_db.cov_t",
        ],
        {
          note: "DESCRIBE and EXPLAIN are synonyms and DESCRIBE is a shortcut for SHOW COLUMNS (explain.html). col_name restricts to one column; a quoted wild string is a LIKE pattern over column names.",
          rejects: ["DESCRIBE", "DESCRIBE cov_t 'a' 'b'"],
          setup: table,
        },
      ),
      item(
        "{EXPLAIN | DESCRIBE | DESC} [FORMAT = {TRADITIONAL | JSON | TREE}] explainable_stmt",
        doc("explain"),
        [
          "EXPLAIN SELECT 1",
          "DESCRIBE SELECT 1",
          "DESC SELECT 1",
          "EXPLAIN FORMAT = TRADITIONAL SELECT 1",
          "EXPLAIN FORMAT = JSON SELECT 1",
          "EXPLAIN FORMAT = TREE SELECT 1",
          "EXPLAIN SELECT a FROM cov_t",
          "EXPLAIN TABLE cov_t",
          "EXPLAIN DELETE FROM cov_t",
          "EXPLAIN INSERT INTO cov_t (a) VALUES (1)",
          "EXPLAIN REPLACE INTO cov_t (a) VALUES (1)",
          "EXPLAIN UPDATE cov_t SET b = 'x'",
        ],
        {
          note: "The explainable statements are SELECT, TABLE, DELETE, INSERT, REPLACE and UPDATE (explain.html). FORMAT = TRADITIONAL is the default; JSON and TREE select other output formats. EXPLAIN has no effect on the statement it explains.",
          setup: table,
        },
      ),
      item(
        "{EXPLAIN | DESCRIBE | DESC} FORMAT = JSON INTO @var explainable_stmt",
        doc("explain"),
        ["EXPLAIN FORMAT = JSON INTO @cov_explain SELECT 1"],
        {
          note: "INTO @var saves the JSON output into a user variable and requires explicit FORMAT = JSON before INTO (explain.html: 'MySQL 8.4 supports an additional INTO option with EXPLAIN FORMAT=JSON'). The native run proved the keyword order matters: EXPLAIN INTO @var FORMAT = JSON fails with \"EXPLAIN INTO does not support implicit FORMAT\" (INTO before FORMAT is refused) and EXPLAIN INTO @var without FORMAT fails the same way (implicit FORMAT is refused with INTO). Both invalid orders are rejection probes; the parent native experiment, 2026-12-19 recorded the exact refusal as errno 6006, sqlState 0A000 (ER_NOT_SUPPORTED_YET family) with that message — mysql2 leaves the code field undefined for it, so the harness rejection guard does not recognize it yet (the parent is fixing the guard separately; the probes stay as genuine engine refusals).",
          rejects: [
            "EXPLAIN INTO @cov_explain FORMAT = JSON SELECT 1",
            "EXPLAIN INTO @cov_explain SELECT 1",
          ],
        },
      ),
      item(
        "{EXPLAIN | DESCRIBE | DESC} ... FOR {SCHEMA | DATABASE} schema_name explainable_stmt",
        doc("explain"),
        ["EXPLAIN FOR SCHEMA cov_db SELECT 1", "EXPLAIN FOR DATABASE cov_db SELECT 1"],
        {
          note: "The schema_spec clause qualifies the schema the statement resolves in (explain.html).",
        },
      ),
      item(
        "{EXPLAIN | DESCRIBE | DESC} ... FOR CONNECTION connection_id",
        doc("explain"),
        [
          "EXPLAIN FOR CONNECTION {{secondConnectionId}}",
          "DESCRIBE FOR CONNECTION {{secondConnectionId}}",
          "DESC FOR CONNECTION {{secondConnectionId}}",
        ],
        {
          note: "FOR CONNECTION displays the execution plan for the statement executing in the named connection (explain.html, 'Obtaining Execution Plan Information for a Named Connection'). The token sits inline in each probe, so statementNeedsSecondConnection detects it in the statement itself and no setup is needed: the native runner opens a disposable target session on the same cluster and database running SELECT SLEEP(60) — an explainable SELECT — polls INFORMATION_SCHEMA.PROCESSLIST until the target's query is visible, renders the target's real numeric CONNECTION_ID() into the token, and destroys the target in finally on every path, as for KILL. The parent's focused native run of 2026-12-19 passed all three aliases (EXPLAIN, DESCRIBE and DESC FOR CONNECTION with the inline token against the real SLEEP(60) target). The raw token is analyzer-safe: analyze.ts renderSecondConnectionId renders it to the static literal 1 before MySQL parse and replay, so the token never reaches a dialect parser while the native runner renders the real id. Historical evidence for the shape: the revision-1 native run proved EXPLAIN FOR CONNECTION CONNECTION_ID() is a syntax error (the grammar takes an integer literal, not a function call), the parent native experiment of 2026-12-19 proved the literal EXPLAIN FOR CONNECTION 1 fails with errno 1094 (ER_NO_SUCH_THREAD, 'Unknown thread id: 1') because no second session with id 1 exists, and the serial native run proved a user-variable id is rejected (errno 1064 near '@cov_explain_connection') — hence the inline token rather than a setup user variable. This supersedes the MSC-05 'the check opens no second session' constraint (parent decision, as for KILL). INTO is not supported with FOR CONNECTION (explain.html).",
        },
      ),
      item(
        "{EXPLAIN | DESCRIBE | DESC} ANALYZE [FORMAT = TREE] select_statement",
        doc("explain"),
        [
          "EXPLAIN ANALYZE SELECT 1",
          "EXPLAIN ANALYZE FORMAT = TREE SELECT 1",
          "EXPLAIN ANALYZE SELECT a FROM cov_t",
          "EXPLAIN ANALYZE TABLE cov_t",
          "EXPLAIN ANALYZE DELETE FROM cov_t",
          "EXPLAIN ANALYZE UPDATE cov_t SET b = 'x'",
        ],
        {
          note: "EXPLAIN ANALYZE runs the statement and profiles it (explain.html). The manual's Synopsis shows FORMAT = TREE only; the native run proved FORMAT = JSON is refused (\"This version of MySQL doesn't yet support 'EXPLAIN ANALYZE with JSON format'\"), so JSON moves to the rejection probes. The native run also proved EXPLAIN ANALYZE accepts DELETE (wrongly catalogued as a rejection in the first revision); UPDATE is probed alongside. ADR 0072 Decision 14.4 marks which statements MySQL runs under ANALYZE (writes included) 'to confirm natively at MYS-01'; the probes use SELECT, TABLE, DELETE and UPDATE so writes do happen — the setup table is dropped after each probe.",
          rejects: [
            "EXPLAIN ANALYZE FORMAT = JSON SELECT 1",
            "EXPLAIN ANALYZE FORMAT = TRADITIONAL SELECT 1",
          ],
          setup: table,
        },
      ),
      item(
        "HELP 'search_string'",
        doc("help"),
        ["HELP 'contents'", "HELP 'create table'", "HELP 'ascii'", "HELP 'rep%'"],
        {
          note: "Returns online information from the MySQL Reference Manual (help.html). Requires the help tables in the mysql database to be initialized; the parent native experiment, 2026-12-19 shows HELP 'contents' returned 20 rows on the pinned template, so --initialize fills them. The search string accepts the % and _ wildcards. No statement terminator is needed, but the probes use one for uniformity.",
        },
      ),
    ],
    title: "DESCRIBE, EXPLAIN and HELP",
  },
  {
    items: [
      item(
        "LOAD DATA [LOW_PRIORITY | CONCURRENT] [LOCAL] INFILE 'file_name' [REPLACE | IGNORE] INTO TABLE tbl_name [PARTITION (...)] [CHARACTER SET charset_name] [{FIELDS | COLUMNS} ...] [LINES ...] [IGNORE n {LINES | ROWS}] [(column_or_@var, ...)] [SET column = {expr | DEFAULT}, ...]",
        doc("load-data"),
        [
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_t",
          "LOAD DATA LOW_PRIORITY INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_t",
          "LOAD DATA CONCURRENT INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_t",
          "LOAD DATA LOCAL INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_t",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.tsv' REPLACE INTO TABLE cov_t",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.tsv' IGNORE INTO TABLE cov_t",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_t CHARACTER SET utf8mb4",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.csv' INTO TABLE cov_t FIELDS TERMINATED BY ','",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data_enclosed.csv' INTO TABLE cov_t COLUMNS TERMINATED BY ',' OPTIONALLY ENCLOSED BY '\"' ESCAPED BY '\\\\'",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_t LINES TERMINATED BY '\\n'",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data_prefixed.tsv' INTO TABLE cov_t LINES STARTING BY '>' TERMINATED BY '\\n'",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data_header.tsv' INTO TABLE cov_t IGNORE 1 LINES",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data_header.tsv' INTO TABLE cov_t IGNORE 1 ROWS",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_t (a, b)",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_t (@cov_var, b) SET a = @cov_var",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_t (a, b) SET b = DEFAULT",
        ],
        {
          nativeFiles: { inputs: loadDataInputs },
          note: "File paths are rendered as '{{secureFilePriv}}/name': the parent's nativeFiles harness interface replaces {{secureFilePriv}} with a fresh absolute per-probe directory under the dynamic --secure-file-priv root, writes the declared nativeFiles.inputs there (and streams them to mysql2 for LOCAL INFILE via an infileStreamFactory restricted to declared inputs), and removes the whole directory after each statement. The parent native experiment, 2026-12-19 shows absolute LOAD DATA and LOAD DATA LOCAL with a Buffer stream factory both succeed, while relative paths fail with errno 1290 (ER_OPTION_PREVENTS_STATEMENT) under secure-file-priv. Each probe names the fixture matching its format options: cov_data.tsv (default tab-separated), cov_data.csv (FIELDS TERMINATED BY ','), cov_data_enclosed.csv (OPTIONALLY ENCLOSED BY '\"'), cov_data_prefixed.tsv (LINES STARTING BY '>'), cov_data_header.tsv (IGNORE 1 LINES/ROWS skips the header row). The target cov_t (a INT PRIMARY KEY, b VARCHAR(20)) has distinct keys per fixture row, so REPLACE/IGNORE and the fresh cov_db per probe all succeed. Rejection probe: LOAD DATA INTO TABLE without INFILE is a syntax error (load-data.html Synopsis requires INFILE 'file_name').",
          rejects: ["LOAD DATA INTO TABLE cov_t"],
          setup: table,
        },
      ),
      item(
        "LOAD DATA ... INTO TABLE tbl_name PARTITION (partition_name, ...)",
        doc("load-data"),
        [
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_t PARTITION (cov_p0)",
          "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_t PARTITION (cov_p0, cov_p1)",
        ],
        {
          nativeFiles: { inputs: loadDataPartitionInputs },
          note: "Shares the {{secureFilePriv}}/nativeFiles mechanism of the LOAD DATA item (the parent native experiment, 2026-12-19 shows absolute paths under --secure-file-priv succeed). The setup uses an InnoDB partitioned table (MySQL 8.4 supports native partitioning on InnoDB only; the first revision's MyISAM partitioned setup failed with 'The storage engine for the table doesn't support native partitioning'). The fixture rows (a=1, a=5) both fit partition cov_p0 (VALUES LESS THAN 10), so PARTITION (cov_p0) and PARTITION (cov_p0, cov_p1) both accept them — partition pruning routes them to cov_p0.",
          setup: `CREATE TABLE cov_t (a INT, b INT) PARTITION BY RANGE (a) (
  PARTITION cov_p0 VALUES LESS THAN (10),
  PARTITION cov_p1 VALUES LESS THAN (20)
);`,
        },
      ),
      item(
        "LOAD XML [LOW_PRIORITY | CONCURRENT] [LOCAL] INFILE 'file_name' [REPLACE | IGNORE] INTO TABLE [db_name.]tbl_name [CHARACTER SET charset_name] [ROWS IDENTIFIED BY '<tagname>'] [IGNORE n {LINES | ROWS}] [(field_or_@var, ...)] [SET column = {expr | DEFAULT}, ...]",
        doc("load-xml"),
        [
          "LOAD XML INFILE '{{secureFilePriv}}/cov_data.xml' INTO TABLE cov_t",
          "LOAD XML LOW_PRIORITY INFILE '{{secureFilePriv}}/cov_data.xml' INTO TABLE cov_t",
          "LOAD XML CONCURRENT INFILE '{{secureFilePriv}}/cov_data.xml' INTO TABLE cov_t",
          "LOAD XML LOCAL INFILE '{{secureFilePriv}}/cov_data.xml' INTO TABLE cov_t",
          "LOAD XML INFILE '{{secureFilePriv}}/cov_data.xml' REPLACE INTO TABLE cov_t",
          "LOAD XML INFILE '{{secureFilePriv}}/cov_data.xml' IGNORE INTO TABLE cov_t",
          "LOAD XML INFILE '{{secureFilePriv}}/cov_data.xml' INTO TABLE cov_db.cov_t",
          "LOAD XML INFILE '{{secureFilePriv}}/cov_data.xml' INTO TABLE cov_t CHARACTER SET utf8mb4",
          "LOAD XML INFILE '{{secureFilePriv}}/cov_data.xml' INTO TABLE cov_t ROWS IDENTIFIED BY '<row>'",
          "LOAD XML INFILE '{{secureFilePriv}}/cov_data.xml' INTO TABLE cov_t IGNORE 1 LINES",
          "LOAD XML INFILE '{{secureFilePriv}}/cov_data.xml' INTO TABLE cov_t IGNORE 1 ROWS",
          "LOAD XML INFILE '{{secureFilePriv}}/cov_data.xml' INTO TABLE cov_t (a, b)",
          "LOAD XML INFILE '{{secureFilePriv}}/cov_data.xml' INTO TABLE cov_t (@a, b) SET a = @a",
        ],
        {
          nativeFiles: { inputs: loadXmlInputs },
          note: "Shares the {{secureFilePriv}}/nativeFiles mechanism of the LOAD DATA item; the parent native experiment, 2026-12-19 shows LOAD XML with an absolute path under --secure-file-priv succeeds. The fixture uses load-xml.html format 2 (column names as tags, one <row> element per line — the default ROWS IDENTIFIED BY), so ROWS IDENTIFIED BY '<row>' matches the default and IGNORE 1 LINES / IGNORE 1 ROWS both skip the first row cleanly. The user-variable probe uses @a because load-xml.html requires the variable name to match the XML field name plus @; the parent's native experiment loaded both rows with (@a, b) SET a = @a. Rejection probe: LOAD XML INTO TABLE without INFILE is a syntax error (load-xml.html Synopsis requires INFILE 'file_name').",
          rejects: ["LOAD XML INTO TABLE cov_t"],
          setup: table,
        },
      ),
      item(
        "SELECT ... INTO OUTFILE 'file_name' [CHARACTER SET charset_name] [{FIELDS | COLUMNS} ...] [LINES ...]",
        doc("select", "select-into"),
        [
          "SELECT a, b FROM cov_t INTO OUTFILE '{{secureFilePriv}}/cov_out.txt'",
          "SELECT a, b FROM cov_t INTO OUTFILE '{{secureFilePriv}}/cov_out.txt' CHARACTER SET utf8mb4",
          "SELECT a, b FROM cov_t INTO OUTFILE '{{secureFilePriv}}/cov_out.txt' FIELDS TERMINATED BY ','",
          "SELECT a, b FROM cov_t INTO OUTFILE '{{secureFilePriv}}/cov_out.txt' COLUMNS TERMINATED BY ',' OPTIONALLY ENCLOSED BY '\"' ESCAPED BY '\\\\'",
          "SELECT a, b FROM cov_t INTO OUTFILE '{{secureFilePriv}}/cov_out.txt' LINES TERMINATED BY '\\n'",
          "SELECT a, b FROM cov_t INTO OUTFILE '{{secureFilePriv}}/cov_out.txt' LINES STARTING BY '>' TERMINATED BY '\\n'",
          "SELECT a, b FROM cov_t INTO OUTFILE '{{secureFilePriv}}/cov_out.txt' FIELDS TERMINATED BY ',' LINES TERMINATED BY '\\n'",
        ],
        {
          nativeFiles: { outputs: ["cov_out.txt"] },
          note: "INTO OUTFILE writes on the server host inside --secure-file-priv (select.html, into_option). Paths are rendered as '{{secureFilePriv}}/cov_out.txt': the parent's nativeFiles interface replaces {{secureFilePriv}} with a fresh absolute per-probe directory and verifies the declared nativeFiles.outputs exist and are non-empty after each positive probe; the whole directory is removed after each statement, so the repeated output name across probes is safe. The parent native experiment, 2026-12-19 shows SELECT ... INTO OUTFILE with an absolute path succeeds and a relative path fails with errno 1290 (ER_OPTION_PREVENTS_STATEMENT). The one-row setup (oneRowTable) makes the output verification meaningful: every probe writes at least the single row (1, 'hello').",
          setup: oneRowTable,
        },
      ),
      item(
        "SELECT ... INTO DUMPFILE 'file_name'",
        doc("select", "select-into"),
        ["SELECT a, b FROM cov_t INTO DUMPFILE '{{secureFilePriv}}/cov_out.dat'"],
        {
          nativeFiles: { outputs: ["cov_out.dat"] },
          note: "Shares the {{secureFilePriv}}/nativeFiles mechanism of the INTO OUTFILE item; the parent native experiment, 2026-12-19 shows SELECT ... INTO DUMPFILE with an absolute path succeeds. DUMPFILE writes a single row in binary format with no format specifiers (select.html), so the one-row setup (oneRowTable) is required — more than one row would be refused at runtime. The declared nativeFiles.outputs verifies cov_out.dat exists and is non-empty after the probe. Rejection probe: combining INTO OUTFILE with INTO DUMPFILE in one statement is refused (select.html into_option allows only one INTO target).",
          rejects: [
            "SELECT a, b FROM cov_t INTO OUTFILE '{{secureFilePriv}}/cov_out.txt' INTO DUMPFILE '{{secureFilePriv}}/cov_out.dat'",
          ],
          setup: oneRowTable,
        },
      ),
      item(
        "TABLE cov_t INTO OUTFILE 'file_name' and set-operation INTO OUTFILE positions",
        doc("select", "select-into"),
        [
          "TABLE cov_t INTO OUTFILE '{{secureFilePriv}}/cov_out.txt'",
          "SELECT a FROM cov_t UNION SELECT a FROM cov_t INTO OUTFILE '{{secureFilePriv}}/cov_out.txt'",
        ],
        {
          nativeFiles: { outputs: ["cov_out.txt"] },
          note: "Shares the {{secureFilePriv}}/nativeFiles mechanism of the INTO OUTFILE item (fresh per-probe directory, declared outputs verified non-empty, one-row setup). Catalogued so the dialect measures the INTO position on TABLE and set-operation statements (ADR 0072 Decision 12.1: 'in each position MySQL accepts in SELECT, TABLE and set operations'). The UNION probe deduplicates the single row (a=1), so the output is non-empty.",
          setup: oneRowTable,
        },
      ),
    ],
    title: "LOAD DATA, LOAD XML and INTO OUTFILE",
  },
  {
    items: [
      item(
        "ANALYZE [NO_WRITE_TO_BINLOG | LOCAL] TABLE tbl_name [, tbl_name ...]",
        doc("analyze-table"),
        [
          "ANALYZE TABLE cov_t",
          "ANALYZE TABLE cov_t, cov_u",
          "ANALYZE NO_WRITE_TO_BINLOG TABLE cov_t",
          "ANALYZE LOCAL TABLE cov_t",
        ],
        {
          note: "Generates key-distribution statistics (analyze-table.html). Works on InnoDB, NDB and MyISAM; not on views. Causes an implicit commit (ADR 0072 Decision 15.5). The multi-table probe uses cov_t, cov_u: the native run proved the same table twice is refused with \"Not unique table/alias: 'cov_t'\".",
          setup: twoTables,
        },
      ),
      item(
        "ANALYZE [NO_WRITE_TO_BINLOG | LOCAL] TABLE tbl_name UPDATE HISTOGRAM ON col_name [, col_name ...] [WITH n BUCKETS] [{MANUAL | AUTO} UPDATE]",
        doc("analyze-table"),
        [
          "ANALYZE TABLE cov_t UPDATE HISTOGRAM ON a",
          "ANALYZE TABLE cov_t UPDATE HISTOGRAM ON a, b",
          "ANALYZE TABLE cov_t UPDATE HISTOGRAM ON a WITH 10 BUCKETS",
          "ANALYZE TABLE cov_t UPDATE HISTOGRAM ON a WITH 10 BUCKETS MANUAL UPDATE",
          "ANALYZE TABLE cov_t UPDATE HISTOGRAM ON a WITH 10 BUCKETS AUTO UPDATE",
          "ANALYZE TABLE cov_t UPDATE HISTOGRAM ON a MANUAL UPDATE",
          "ANALYZE LOCAL TABLE cov_t UPDATE HISTOGRAM ON a",
        ],
        {
          note: "Generates histogram statistics for the named columns; only one table name is permitted with this syntax (analyze-table.html). WITH n BUCKETS sets the bucket count (1-1024); MANUAL/AUTO UPDATE controls whether future ANALYZE runs update the histogram automatically. Histogram statistics are stored in the data dictionary, not in the swept state (ADR 0072 Decision 15.3).",
          setup: table,
        },
      ),
      item(
        "ANALYZE [NO_WRITE_TO_BINLOG | LOCAL] TABLE tbl_name UPDATE HISTOGRAM ON col_name USING DATA 'json_data'",
        doc("analyze-table"),
        [
          'ANALYZE TABLE cov_t UPDATE HISTOGRAM ON a USING DATA \'{"histogram":[{"buckets":[[1,0.5]]}]}\'',
        ],
        {
          note: "Sets a single column's histogram to a user-defined JSON value (analyze-table.html). The exact JSON schema the engine accepts is to confirm natively; the probe uses a minimal document and may need adjustment after the native run.",
          setup: table,
        },
      ),
      item(
        "ANALYZE [NO_WRITE_TO_BINLOG | LOCAL] TABLE tbl_name DROP HISTOGRAM ON col_name [, col_name ...]",
        doc("analyze-table"),
        ["ANALYZE TABLE cov_t DROP HISTOGRAM ON a", "ANALYZE TABLE cov_t DROP HISTOGRAM ON a, b"],
        {
          note: "Removes histogram statistics for the named columns; only one table name is permitted (analyze-table.html). The setup creates the histograms so DROP has something to remove; dropping a missing histogram is accepted with a note (to confirm natively).",
          setup: `${table}\nANALYZE TABLE cov_t UPDATE HISTOGRAM ON a, b;`,
        },
      ),
      item(
        "CHECK TABLE tbl_name [, tbl_name ...] [{FOR UPGRADE | QUICK | FAST | MEDIUM | EXTENDED | CHANGED}] ...",
        doc("check-table"),
        [
          "CHECK TABLE cov_t",
          "CHECK TABLE cov_t, cov_u",
          "CHECK TABLE cov_t FOR UPGRADE",
          "CHECK TABLE cov_t QUICK",
          "CHECK TABLE cov_t FAST",
          "CHECK TABLE cov_t MEDIUM",
          "CHECK TABLE cov_t EXTENDED",
          "CHECK TABLE cov_t CHANGED",
          "CHECK TABLE cov_t FAST QUICK",
          "CHECK TABLE cov_t QUICK EXTENDED",
        ],
        {
          note: "Checks tables for errors (check-table.html); works on InnoDB, MyISAM, ARCHIVE and CSV, and on views. Options can be combined (the manual's own example is CHECK TABLE test_table FAST QUICK). The default is MEDIUM. Causes an implicit commit (ADR 0072 Decision 15.5). The multi-table probe uses cov_t, cov_u (native-run proven: the same table twice is refused with Not unique table/alias).",
          setup: twoTables,
        },
      ),
      item(
        "CHECKSUM TABLE tbl_name [, tbl_name ...] [QUICK | EXTENDED]",
        doc("checksum-table"),
        [
          "CHECKSUM TABLE cov_t",
          "CHECKSUM TABLE cov_t, cov_u",
          "CHECKSUM TABLE cov_t QUICK",
          "CHECKSUM TABLE cov_t EXTENDED",
        ],
        {
          note: "Reports a checksum for the table contents (checksum-table.html). QUICK returns the live checksum only for MyISAM tables created with CHECKSUM=1, else NULL; EXTENDED reads the whole table row by row. Not supported for views (NULL with a warning). The multi-table probe uses cov_t, cov_u (native-run proven).",
          setup: twoTables,
        },
      ),
      item(
        "OPTIMIZE [NO_WRITE_TO_BINLOG | LOCAL] TABLE tbl_name [, tbl_name ...]",
        doc("optimize-table"),
        [
          "OPTIMIZE TABLE cov_t",
          "OPTIMIZE TABLE cov_t, cov_u",
          "OPTIMIZE NO_WRITE_TO_BINLOG TABLE cov_t",
          "OPTIMIZE LOCAL TABLE cov_t",
        ],
        {
          note: "Reorganizes the physical storage of table data and indexes (optimize-table.html). On InnoDB rebuilds the table, as ALTER TABLE ... FORCE does, and changes nothing the model holds (ADR 0072 Decision 15.3). Causes an implicit commit. The multi-table probe uses cov_t, cov_u (native-run proven).",
          setup: twoTables,
        },
      ),
      item(
        "REPAIR [NO_WRITE_TO_BINLOG | LOCAL] TABLE tbl_name [, tbl_name ...] [QUICK] [EXTENDED] [USE_FRM]",
        doc("repair-table"),
        [
          "REPAIR TABLE cov_t",
          "REPAIR TABLE cov_t QUICK",
          "REPAIR TABLE cov_t EXTENDED",
          "REPAIR TABLE cov_t USE_FRM",
          "REPAIR TABLE cov_t QUICK EXTENDED",
          "REPAIR NO_WRITE_TO_BINLOG TABLE cov_t",
          "REPAIR LOCAL TABLE cov_t",
        ],
        {
          note: "Repairs possibly corrupted MyISAM (and ARCHIVE) tables (repair-table.html); the probes use a MyISAM table, the engine REPAIR is documented for. QUICK, EXTENDED and USE_FRM are MyISAM-level options. Whether REPAIR is accepted on InnoDB (with a note) is to confirm natively. Causes an implicit commit.",
          setup: myisamTable,
        },
      ),
    ],
    title: "Table maintenance",
  },
  {
    items: [
      item(
        "CACHE INDEX tbl_name [{INDEX | KEY} (index_name, ...)] [, ...] IN key_cache_name",
        doc("cache-index"),
        [
          "CACHE INDEX cov_t IN default",
          "CACHE INDEX cov_t INDEX (cov_idx) IN default",
          "CACHE INDEX cov_t KEY (cov_idx) IN default",
          "CACHE INDEX cov_t IN cov_cache",
        ],
        {
          cleanup: "SET GLOBAL cov_cache.key_buffer_size = DEFAULT;",
          note: "Assigns table indexes to a key cache; MyISAM only (cache-index.html). The default key cache always exists. The cov_cache probe names a cache the setup creates with SET GLOBAL cov_cache.key_buffer_size (cache-index.html: 'The key cache referred to in a CACHE INDEX statement can be created by setting its size with a parameter setting statement'); the native run proved an unknown cache is refused with \"Unknown key cache 'cov_cache'\". The cleanup resets the cache size to its default (zero, which removes the named cache). Whether SET GLOBAL ... = DEFAULT restores the exact prior state is to confirm natively (key cache variables are swept in performance_schema.global_variables). The implementation assigns all of the table's indexes regardless of the index list (cache-index.html). Causes an implicit commit (ADR 0072 Decision 15.5).",
          setup: `${myisamTable}\nSET GLOBAL cov_cache.key_buffer_size = 1048576;`,
        },
      ),
      item(
        "LOAD INDEX INTO CACHE tbl_name [{INDEX | KEY} (index_name, ...)] [IGNORE LEAVES] [, ...]",
        doc("load-index"),
        [
          "LOAD INDEX INTO CACHE cov_t",
          "LOAD INDEX INTO CACHE cov_t IGNORE LEAVES",
          "LOAD INDEX INTO CACHE cov_t INDEX (cov_idx)",
          "LOAD INDEX INTO CACHE cov_t KEY (cov_idx) IGNORE LEAVES",
          "LOAD INDEX INTO CACHE cov_t, cov_u",
        ],
        {
          note: "Preloads a table index into the key cache it was assigned to by CACHE INDEX, or into the default key cache (load-index.html). MyISAM only. IGNORE LEAVES preloads only the nonleaf nodes. Causes an implicit commit (ADR 0072 Decision 15.5). The multi-table probe uses cov_t, cov_u (native-run proven: the same table twice is refused with Not unique table/alias).",
          setup: twoMyisamTables,
        },
      ),
    ],
    title: "Key cache",
  },
  {
    items: [
      item(
        "FLUSH [NO_WRITE_TO_BINLOG | LOCAL] BINARY LOGS",
        doc("flush"),
        ["FLUSH BINARY LOGS", "FLUSH NO_WRITE_TO_BINLOG BINARY LOGS", "FLUSH LOCAL BINARY LOGS"],
        {
          note: "Closes and reopens the binary log (flush.html): the current log file is closed and the next one opened, which advances the binlog index on disk. Requires binary logging (native-run proven on the embedded server). Causes an implicit commit (ADR 0072 Decision 4.2). The earlier 'changes no swept state' claim was wrong and is replaced by ownServer (reason below): the sweep (apps/syntax-coverage/src/mysql-state.ts) compares the grant tables, the replication metadata tables and the performance_schema variables, but not the binlog files, the binlog index or mysql.gtid_executed — and gtid_executed/gtid_purged/binlog_snapshot_position are explicit volatileVariables exclusions — so the rotation would contaminate the main and template servers invisibly.",
          ownServer:
            "FLUSH BINARY LOGS rotates the binary log: it closes the current log file and opens the next, advancing the binlog index in the datadir. The sweep does not compare the binlog files, the binlog index or mysql.gtid_executed (apps/syntax-coverage/src/mysql-state.ts; gtid_executed, gtid_purged and binlog_snapshot_position are volatileVariables exclusions), so the rotation must not run on the main or template server. Each probe runs on a disposable copy whose whole datadir own.stop() discards.",
        },
      ),
      item(
        "FLUSH [NO_WRITE_TO_BINLOG | LOCAL] {ENGINE | ERROR | GENERAL | SLOW} LOGS",
        doc("flush"),
        [
          "FLUSH ENGINE LOGS",
          "FLUSH ERROR LOGS",
          "FLUSH GENERAL LOGS",
          "FLUSH SLOW LOGS",
          "FLUSH LOCAL ERROR LOGS",
        ],
        {
          note: "Closes and reopens the respective log files (flush.html). FLUSH ENGINE LOGS flushes the storage engine logs (InnoDB). Changes no swept state.",
        },
      ),
      item(
        "FLUSH [NO_WRITE_TO_BINLOG | LOCAL] LOGS",
        doc("flush"),
        ["FLUSH LOGS", "FLUSH NO_WRITE_TO_BINLOG LOGS", "FLUSH LOCAL LOGS"],
        {
          note: "Closes and reopens all log files (flush.html): equivalent to FLUSH BINARY LOGS, ENGINE LOGS, ERROR LOGS, GENERAL LOGS and SLOW LOGS together, so it rotates the binary log exactly like the FLUSH BINARY LOGS item above. Not written to the binary log in any case (flush.html). ownServer for the same reason as FLUSH BINARY LOGS (reason below): the binlog rotation is invisible to the sweep and must not touch the main or template server. The other FLUSH forms keep their current isolation per the parent's decision: only the four binlog/GTID-mutating items move to ownServer in this revision.",
          ownServer:
            "FLUSH LOGS includes FLUSH BINARY LOGS (flush.html), so it rotates the binary log and advances the binlog index in the datadir. The sweep does not compare the binlog files, the binlog index or mysql.gtid_executed (apps/syntax-coverage/src/mysql-state.ts), so the rotation must not run on the main or template server. Each probe runs on a disposable copy whose whole datadir own.stop() discards.",
        },
      ),
      item(
        "FLUSH [NO_WRITE_TO_BINLOG | LOCAL] PRIVILEGES",
        doc("flush"),
        ["FLUSH PRIVILEGES", "FLUSH LOCAL PRIVILEGES"],
        {
          note: "Reloads the grant tables from disk (flush.html). On the embedded server the grant tables are already in memory and unchanged, so this is a no-op; changes no swept state.",
        },
      ),
      item(
        "FLUSH [NO_WRITE_TO_BINLOG | LOCAL] OPTIMIZER_COSTS",
        doc("flush"),
        ["FLUSH OPTIMIZER_COSTS", "FLUSH LOCAL OPTIMIZER_COSTS"],
        {
          note: "Reloads the optimizer cost model from mysql.engine_cost and mysql.server_cost (flush.html). Changes no swept state (those tables are not in the sweep list).",
        },
      ),
      item(
        "FLUSH [NO_WRITE_TO_BINLOG | LOCAL] RELAY LOGS [FOR CHANNEL channel]",
        doc("flush"),
        [
          "FLUSH RELAY LOGS",
          "FLUSH RELAY LOGS FOR CHANNEL 'cov_channel'",
          "FLUSH LOCAL RELAY LOGS",
        ],
        {
          ...channel,
          note: "Closes and reopens the relay log files (flush.html). On a non-replica the no-channel form is accepted with no relay logs to flush (native-run proven). The FOR CHANNEL form needs the channel to exist: the native run proved \"Replica channel 'cov_channel' does not exist\" without it, so the setup creates the channel.",
        },
      ),
      item(
        "FLUSH [NO_WRITE_TO_BINLOG | LOCAL] STATUS",
        doc("flush"),
        ["FLUSH STATUS", "FLUSH LOCAL STATUS"],
        {
          note: "Resets status indicators: adds the current thread's session status variable values to the global values and resets the session values to zero (flush.html). The manual's Synopsis has no GLOBAL or SESSION keyword for FLUSH STATUS; the native run proved FLUSH GLOBAL STATUS and FLUSH SESSION STATUS are syntax errors (\"You have an error in your SQL syntax ... near 'GLOBAL STATUS'\"), so they are rejection probes. Status variables are not in the sweep list (the sweep reads system variables from performance_schema.global_variables).",
          rejects: ["FLUSH GLOBAL STATUS", "FLUSH SESSION STATUS"],
        },
      ),
      item(
        "FLUSH [NO_WRITE_TO_BINLOG | LOCAL] USER_RESOURCES",
        doc("flush"),
        ["FLUSH USER_RESOURCES", "FLUSH LOCAL USER_RESOURCES"],
        {
          note: "Resets per-user resource counters (flush.html). Changes no swept state.",
        },
      ),
      item(
        "FLUSH [NO_WRITE_TO_BINLOG | LOCAL] {TABLE | TABLES} [tbl_name [, tbl_name ...]]",
        doc("flush"),
        [
          "FLUSH TABLES",
          "FLUSH TABLE",
          "FLUSH TABLES cov_t",
          "FLUSH TABLES cov_t, cov_u",
          "FLUSH TABLE cov_t",
          "FLUSH LOCAL TABLES cov_t",
        ],
        {
          note: "Closes open tables in the table cache (flush.html); with a table list, only those tables. TABLE is a synonym for TABLES. With no table list, flushes all open tables. Changes no swept state. The multi-table probe uses cov_t, cov_u (native-run proven: the same table twice is refused with Not unique table/alias).",
          setup: twoTables,
        },
      ),
      item(
        "FLUSH [NO_WRITE_TO_BINLOG | LOCAL] {TABLE | TABLES} [tbl_name [, tbl_name ...]] WITH READ LOCK",
        doc("flush"),
        [
          "FLUSH TABLES WITH READ LOCK",
          "FLUSH TABLES cov_t WITH READ LOCK",
          "FLUSH TABLE cov_t WITH READ LOCK",
          "FLUSH LOCAL TABLES WITH READ LOCK",
        ],
        {
          note: "Acquires a global read lock (no table list) or per-table read locks (flush.html); the lock is released by UNLOCK TABLES or by the session ending. The probe session closes after the probe, which releases the lock — to confirm natively that the server releases a global read lock on session disconnect. Not written to the binary log in any case (flush.html). Refused inside a transaction (ADR 0072 Decision 4.3; to confirm natively which forms).",
          rejects: ["FLUSH TABLES WITH READ LOCK FOR EXPORT"],
          setup: table,
        },
      ),
      item(
        "FLUSH {TABLE | TABLES} tbl_name [, tbl_name ...] FOR EXPORT",
        doc("flush"),
        ["FLUSH TABLES cov_t FOR EXPORT"],
        {
          note: "Acquires a per-table export lock so the table's .cfg and .ibd files can be copied (flush.html); released by UNLOCK TABLES or session end (the probe session closes after the probe, which releases the lock). The setup table uses the default InnoDB engine (the harness settings check confirms default_storage_engine = InnoDB). The parent native experiment, 2026-12-19 shows FLUSH TABLES cov_flush FOR EXPORT on InnoDB succeeds, then UNLOCK TABLES succeeds — so this item runs natively on InnoDB. It is not generalized to MyISAM: the revision-1 native run proved MyISAM refuses FOR EXPORT with ER_ILLEGAL_HA (\"Table storage engine for 'cov_t' doesn't have this option\"), which flush.html documents ('It checks whether all storage engines for the tables support FOR EXPORT. If any do not, an ER_ILLEGAL_HA error occurs'). Not written to the binary log in any case (flush.html).",
          setup: table,
        },
      ),
      item(
        "RESET BINARY LOGS AND GTIDS [TO binary_log_file_index_number]",
        doc("reset-binary-logs-and-gtids"),
        [
          "RESET BINARY LOGS AND GTIDS",
          "RESET BINARY LOGS AND GTIDS TO 1",
          "RESET BINARY LOGS AND GTIDS TO 1234",
        ],
        {
          note: "Deletes all binary logs, resets the index file and clears the GTID execution history (reset-binary-logs-and-gtids.html). The 8.4 name; RESET MASTER was removed in 8.4. Causes an implicit commit (reset.html; ADR 0072 Decision 4.2). Rejection probe: the removed MASTER spelling. The earlier 'sweep-safe' claim was wrong and is replaced by ownServer (reason below): gtid_executed and gtid_purged are in the sweep's volatileVariables exclusion list (apps/syntax-coverage/src/mysql-state.ts) and mysql.gtid_executed, the binlog files and the binlog index are not swept at all, so the deletion would contaminate the main and template servers invisibly.",
          ownServer:
            "RESET BINARY LOGS AND GTIDS deletes every binary log file, resets the binlog index and clears the GTID execution history (mysql.gtid_executed) in the datadir. None of that is compared by the sweep (apps/syntax-coverage/src/mysql-state.ts: the binlog files, the binlog index and mysql.gtid_executed are not swept, and gtid_executed/gtid_purged are volatileVariables exclusions), so the reset must not run on the main or template server. Each probe runs on a disposable copy whose whole datadir own.stop() discards.",
          rejects: ["RESET MASTER"],
        },
      ),
      item(
        "KILL [CONNECTION | QUERY] processlist_id",
        doc("kill"),
        ["KILL QUERY @cov_kill_id", "KILL @cov_kill_id", "KILL CONNECTION @cov_kill_id"],
        {
          note: "Kills a thread or a running query by processlist id (kill.html); the id is an expression, here the user variable @cov_kill_id that the setup stashes from {{secondConnectionId}}. The parent's {{secondConnectionId}} harness extension (mysql-native.ts, startSecondConnection) opens a disposable target session on the same cluster and database for every statement of this item — running SELECT SLEEP(60) so a KILL QUERY probe has a live query to kill, with the admin connection polling INFORMATION_SCHEMA.PROCESSLIST until the target's query is visible — renders the target's own numeric CONNECTION_ID() into the token, and destroys the target in finally on every path, success and error alike. The parent's focused native test passed all three forms against that real target. This supersedes the MSC-05 'the check opens no second session' constraint (parent decision): the earlier probes were invalid — KILL QUERY CONNECTION_ID() interrupts the probe itself (\"Query execution was interrupted\": the engine accepts the syntax but the self-targeted kill aborts the running KILL statement), KILL [CONNECTION] of the probe's own id would disconnect the probe session, and KILL of a nonexistent id (999999) is a runtime error (errno 1094, ER_NO_SUCH_THREAD, 'Unknown thread id'), not a syntax refusal, so it could not be a rejection probe either (ADR 0053 Decision 1.4). The item stays on the ordinary main server: killing a disposable target session changes no swept state.",
          setup: "SET @cov_kill_id = {{secondConnectionId}};",
        },
      ),
      item("SHUTDOWN", doc("shutdown"), ["SHUTDOWN"], {
        ownServer:
          "SHUTDOWN stops the MySQL server (shutdown.html); every probe needs a disposable server of its own because the statement ends the server the probe runs on. The harness starts a fresh embedded server per ownServer probe and expects the exit (apps/syntax-coverage/src/mysql-native.ts, ownReadiness with expectExit).",
      }),
      item("RESTART", doc("restart"), ["RESTART"], {
        ownServer:
          "RESTART stops and restarts the MySQL server (restart.html); it exits with code 16 and needs a monitoring process (MYSQLD_PARENT_PID) to relaunch, which the harness provides with superviseRestart: true (apps/syntax-coverage/src/mysql-native.ts, ownReadiness with restartAfter). Every probe needs a disposable server of its own.",
      }),
    ],
    title: "Server administration: FLUSH, RESET, KILL, SHUTDOWN",
  },
  {
    items: [
      item(
        "CLONE LOCAL DATA DIRECTORY [=] 'clone_dir'",
        doc("clone"),
        [
          "CLONE LOCAL DATA DIRECTORY = '{{cloneDirectory}}'",
          "CLONE LOCAL DATA DIRECTORY '{{cloneDirectory}}'",
        ],
        {
          cleanup: "UNINSTALL PLUGIN clone;",
          ownServer:
            "CLONE LOCAL DATA DIRECTORY clones the local data directory to another directory on the same server (clone.html); it is server-wide and the destination directory must not exist. Every probe runs on a disposable server of its own. The native run proved the clone plugin is not loaded by default (\"Plugin 'clone' is not loaded\"), so the setup installs it with INSTALL PLUGIN clone SONAME 'mysql_clone.so' (the MSC-02 fixture proves the archive ships mysql_clone.so) and the cleanup uninstalls it. The destination is rendered as '{{cloneDirectory}}': for ownServer items only, the parent's nativeFiles interface replaces {{cloneDirectory}} with a fresh absent directory inside that probe's disposable own.directory, and own.stop() removes it — so no host path leaks and the two probes (with and without =) each get their own fresh destination (clone.html: 'The specified directory must not exist, but the specified path must be an existent path'). Whether INSTALL PLUGIN clone succeeds on the pinned archive is to confirm natively.",
          setup: "INSTALL PLUGIN clone SONAME 'mysql_clone.so';",
        },
      ),
      item(
        "CLONE INSTANCE FROM 'user'@'host':port IDENTIFIED BY 'password' [DATA DIRECTORY [=] 'clone_dir'] [REQUIRE [NO] SSL]",
        doc("clone"),
        [
          "CLONE INSTANCE FROM 'cov_user'@'127.0.0.1':3306 IDENTIFIED BY 'cov_password'",
          "CLONE INSTANCE FROM 'cov_user'@'127.0.0.1':3306 IDENTIFIED BY 'cov_password' DATA DIRECTORY = '{{secureFilePriv}}/cov_clone'",
          "CLONE INSTANCE FROM 'cov_user'@'127.0.0.1':3306 IDENTIFIED BY 'cov_password' REQUIRE SSL",
          "CLONE INSTANCE FROM 'cov_user'@'127.0.0.1':3306 IDENTIFIED BY 'cov_password' REQUIRE NO SSL",
        ],
        {
          cleanup: "UNINSTALL PLUGIN clone;",
          setup: "INSTALL PLUGIN clone SONAME 'mysql_clone.so';",
          skipNative:
            "CLONE INSTANCE clones from a remote donor server over TCP (clone.html); the embedded server listens on a Unix socket only (ADR 0009 Decision 7), so there is no donor to clone from. The parent native experiment, 2026-12-19 proved that even with the clone plugin installed (INSTALL PLUGIN clone SONAME 'mysql_clone.so' succeeds), CLONE INSTANCE FROM 'cov_user'@'127.0.0.1':3306 fails with errno 3869 (ER_CLONE_SYS_CONFIG, 'Clone system configuration: 127.0.0.1:3306 is not found in clone_valid_donor_list: ') because no donor topology exists and the donor is not in clone_valid_donor_list; proving it needs a pair of embedded servers over loopback TCP with clone_valid_donor_list configured, which MSC-05 lists as a possible later departure. The setup and cleanup declare the plugin install for intended Item validity (clone.html: 'To use CLONE syntax, the clone plugin must be installed'; the install is proven on the pinned archive by the CLONE LOCAL item) — they have no native effect while the item is skipped, because both native loops skip a skipNative item before setup, probe and cleanup. The DATA DIRECTORY probe renders its destination as '{{secureFilePriv}}/cov_clone': the token is intentionally unbound while the item is skipped (no workspace is created and no host path leaks), and at any future unskip prepareProbe creates a fresh per-statement workspace, so the destination is an absolute path whose parent exists and whose child does not — exactly what clone.html demands ('An absolute path is required, and the directory must not exist') — with fresh directories making repeated probes safe. Any unskip additionally requires ownServer for the disposable recipient: without DATA DIRECTORY the clone removes the recipient data directory and restarts the server, and with it a full data copy is written into the recipient's filesystem, so the item must never run on the main or template server and the cleanup then runs on the disposable copy. Still to be proven natively at any unskip: the donor/TCP topology itself and whether the clone plugin honors secure_file_priv for DATA DIRECTORY (the workspace sits under the secure-file-priv root, so either behavior is safe). No donor or destination native proof is claimed.",
        },
      ),
    ],
    title: "CLONE",
  },
  {
    items: [
      item(
        "CHANGE REPLICATION SOURCE TO option [, option ...] [FOR CHANNEL channel]",
        doc("change-replication-source-to"),
        [
          "CHANGE REPLICATION SOURCE TO SOURCE_HOST = '127.0.0.1'",
          "CHANGE REPLICATION SOURCE TO SOURCE_HOST = '127.0.0.1', SOURCE_PORT = 3306",
          "CHANGE REPLICATION SOURCE TO SOURCE_USER = 'cov_repl', SOURCE_PASSWORD = 'cov_password'",
          "CHANGE REPLICATION SOURCE TO SOURCE_LOG_FILE = 'cov-bin.000001', SOURCE_LOG_POS = 4",
          "CHANGE REPLICATION SOURCE TO SOURCE_AUTO_POSITION = 0",
          "CHANGE REPLICATION SOURCE TO SOURCE_SSL = 1",
          "CHANGE REPLICATION SOURCE TO SOURCE_SSL = 0",
          "CHANGE REPLICATION SOURCE TO SOURCE_HEARTBEAT_PERIOD = 1.5",
          "CHANGE REPLICATION SOURCE TO SOURCE_CONNECT_RETRY = 10",
          "CHANGE REPLICATION SOURCE TO SOURCE_RETRY_COUNT = 5",
          "CHANGE REPLICATION SOURCE TO SOURCE_DELAY = 60",
          "CHANGE REPLICATION SOURCE TO SOURCE_BIND = '127.0.0.1'",
          "CHANGE REPLICATION SOURCE TO IGNORE_SERVER_IDS = (1, 2)",
          "CHANGE REPLICATION SOURCE TO IGNORE_SERVER_IDS = ()",
          "CHANGE REPLICATION SOURCE TO REQUIRE_ROW_FORMAT = 1",
          "CHANGE REPLICATION SOURCE TO REQUIRE_TABLE_PRIMARY_KEY_CHECK = STREAM",
          "CHANGE REPLICATION SOURCE TO REQUIRE_TABLE_PRIMARY_KEY_CHECK = ON",
          "CHANGE REPLICATION SOURCE TO REQUIRE_TABLE_PRIMARY_KEY_CHECK = OFF",
          "CHANGE REPLICATION SOURCE TO REQUIRE_TABLE_PRIMARY_KEY_CHECK = GENERATE",
          "CHANGE REPLICATION SOURCE TO ASSIGN_GTIDS_TO_ANONYMOUS_TRANSACTIONS = OFF",
          "CHANGE REPLICATION SOURCE TO SOURCE_COMPRESSION_ALGORITHMS = 'zstd'",
          "CHANGE REPLICATION SOURCE TO SOURCE_ZSTD_COMPRESSION_LEVEL = 3",
          "CHANGE REPLICATION SOURCE TO GET_SOURCE_PUBLIC_KEY = 1",
          "CHANGE REPLICATION SOURCE TO NETWORK_NAMESPACE = 'cov_ns'",
          "CHANGE REPLICATION SOURCE TO SOURCE_SSL_CA = '{{secureFilePriv}}/cov_ca.pem'",
          "CHANGE REPLICATION SOURCE TO SOURCE_SSL_CAPATH = '{{secureFilePriv}}'",
          "CHANGE REPLICATION SOURCE TO SOURCE_SSL_CERT = '{{secureFilePriv}}/cov_cert.pem'",
          "CHANGE REPLICATION SOURCE TO SOURCE_SSL_CRL = '{{secureFilePriv}}/cov_crl.pem'",
          "CHANGE REPLICATION SOURCE TO SOURCE_SSL_CRLPATH = '{{secureFilePriv}}'",
          "CHANGE REPLICATION SOURCE TO SOURCE_SSL_KEY = '{{secureFilePriv}}/cov_key.pem'",
          "CHANGE REPLICATION SOURCE TO SOURCE_SSL_CIPHER = 'AES256-SHA'",
          "CHANGE REPLICATION SOURCE TO SOURCE_SSL_VERIFY_SERVER_CERT = 0",
          "CHANGE REPLICATION SOURCE TO SOURCE_TLS_VERSION = 'TLSv1.2,TLSv1.3'",
          "CHANGE REPLICATION SOURCE TO SOURCE_TLS_CIPHERSUITES = 'TLS_AES_256_GCM_SHA384'",
          "CHANGE REPLICATION SOURCE TO SOURCE_PUBLIC_KEY_PATH = '{{secureFilePriv}}/cov_public_key.pem'",
          "CHANGE REPLICATION SOURCE TO PRIVILEGE_CHECKS_USER = NULL",
          "CHANGE REPLICATION SOURCE TO PRIVILEGE_CHECKS_USER = 'cov_priv'@'localhost'",
          "CHANGE REPLICATION SOURCE TO SOURCE_HOST = '127.0.0.1' FOR CHANNEL 'cov_channel'",
        ],
        {
          cleanup: "RESET REPLICA ALL;\nDROP USER IF EXISTS 'cov_priv'@'localhost';",
          nativeFiles: { inputs: replicationSslInputs },
          note: "Sets the replication source parameters on the replica (change-replication-source-to.html). The native run proved the basic options are accepted with no reachable source and no server_id configured; RESET REPLICA ALL in cleanup clears the replication metadata (mysql.slave_master_info etc., which the sweep does not read). The 8.4 name; CHANGE MASTER TO was removed in 8.4. The SSL/TLS file-path options render their paths through {{secureFilePriv}} — files as '{{secureFilePriv}}/name' with the small UTF-8 placeholder contents declared in nativeFiles.inputs, the CA/CRL directories as the fresh per-probe directory itself — because CHANGE REPLICATION SOURCE TO is a metadata-only statement that stores the values without reading the files (they are read only when the replication connection starts). Whether the pinned server validates the file contents, the cipher/TLS list values or the PRIVILEGE_CHECKS_USER account at statement time is NOT yet native-proven: the parent's native run decides, and the placeholder contents will be replaced with real PEM material if it reads them. The setup creates the cov_priv account so PRIVILEGE_CHECKS_USER = 'cov_priv'@'localhost' names a real account, and the cleanup drops it after clearing the replication metadata (mysql.user is swept). Rejection probes: the removed MASTER spellings and the pre-8.4 MASTER_PORT option name.",
          rejects: [
            "CHANGE MASTER TO MASTER_HOST = '127.0.0.1'",
            "CHANGE REPLICATION SOURCE TO SOURCE_HOST = '127.0.0.1', MASTER_PORT = 3306",
          ],
          setup: "CREATE USER 'cov_priv'@'localhost';",
        },
      ),
      item(
        "CHANGE REPLICATION SOURCE TO SOURCE_AUTO_POSITION = 1 and ASSIGN_GTIDS_TO_ANONYMOUS_TRANSACTIONS = {LOCAL | 'uuid'}",
        doc("change-replication-source-to"),
        [
          "CHANGE REPLICATION SOURCE TO SOURCE_AUTO_POSITION = 1",
          "CHANGE REPLICATION SOURCE TO ASSIGN_GTIDS_TO_ANONYMOUS_TRANSACTIONS = LOCAL",
          "CHANGE REPLICATION SOURCE TO ASSIGN_GTIDS_TO_ANONYMOUS_TRANSACTIONS = '3E11FA47-71CA-11E1-9E33-C80AA9429562'",
        ],
        {
          cleanup: "RESET REPLICA ALL;",
          note: "These options require @@GLOBAL.GTID_MODE = ON, which the main embedded server does not have (the revision-1 native run proved 'SOURCE_AUTO_POSITION = 1 cannot be executed because @@GLOBAL.GTID_MODE = OFF' and 'ASSIGN_GTIDS_TO_ANONYMOUS_TRANSACTIONS = LOCAL|<UUID> cannot be executed because @@GLOBAL.GTID_MODE <> ON' — the engine's own error message names the LOCAL|<UUID> alternative). GTID_MODE can only be enabled at server start, so each probe runs on a disposable ownServer copy started with ownServerArgs ['--enforce-gtid-consistency=ON', '--gtid-mode=ON']; the parent native experiment, 2026-12-19 shows such a copy reports gtid_mode=ON and the SOURCE_AUTO_POSITION = 1 and ASSIGN_GTIDS_TO_ANONYMOUS_TRANSACTIONS = LOCAL probes succeed with no prerequisite setup. The UUID alternative probe ('3E11FA47-71CA-11E1-9E33-C80AA9429562', the example UUID of gtid-set syntax) follows the same rules on the same evidence: GTID_MODE=ON required and NO SOURCE_AUTO_POSITION in its setup — the parent native experiment, 2026-12-19 shows combining ASSIGN_GTIDS_TO_ANONYMOUS_TRANSACTIONS with SOURCE_AUTO_POSITION = 1 fails with errno 4014 (ER_CANT_COMBINE_ANONYMOUS_TO_GTID_AND_AUTOPOSITION, 'The options ASSIGN_GTIDS_TO_ANONYMOUS_TRANSACTIONS = LOCAL|<UUID> and SOURCE_AUTO_POSITION = 1 cannot be used together', again naming LOCAL|<UUID>). The UUID probe itself is not yet native-proven; the parent's native run decides. ASSIGN_GTIDS_TO_ANONYMOUS_TRANSACTIONS = OFF stays in the basic-options item (native-run proven accepted with GTID_MODE=OFF).",
          ownServer:
            "GTID_MODE=ON can only be enabled at server start (--gtid-mode=ON --enforce-gtid-consistency=ON), not dynamically; the main embedded server has GTID_MODE=OFF. Each probe needs a disposable GTID-enabled server of its own, started with ownServerArgs (the parent's harness interface).",
          ownServerArgs: gtidArgs,
        },
      ),
      item(
        "CHANGE REPLICATION SOURCE TO GTID_ONLY = 1",
        doc("change-replication-source-to"),
        ["CHANGE REPLICATION SOURCE TO GTID_ONLY = 1"],
        {
          cleanup: "RESET REPLICA ALL;",
          note: "GTID_ONLY requires @@GLOBAL.GTID_MODE = ON plus SOURCE_AUTO_POSITION = 1 and REQUIRE_ROW_FORMAT = 1 on the channel (change-replication-source-to.html). The parent native experiment, 2026-12-19 shows GTID_ONLY alone on a GTID-enabled copy fails with errno 4065 (ER_CHANGE_REPLICATION_SOURCE_NO_OPTIONS_FOR_GTID_ONLY, 'GTID_ONLY cannot be enabled for replication channel \"\". You need GTID_MODE = ON, SOURCE_AUTO_POSITION = 1 and REQUIRE_ROW_FORMAT = 1'), and succeeds after the setup CHANGE REPLICATION SOURCE TO SOURCE_AUTO_POSITION = 1, REQUIRE_ROW_FORMAT = 1. Each probe runs on a disposable GTID-enabled ownServer copy (ownServerArgs); the setup configures the prerequisites on that copy and the cleanup clears them.",
          ownServer:
            "GTID_MODE=ON can only be enabled at server start (--gtid-mode=ON --enforce-gtid-consistency=ON), not dynamically; the main embedded server has GTID_MODE=OFF. Each probe needs a disposable GTID-enabled server of its own, started with ownServerArgs (the parent's harness interface).",
          ownServerArgs: gtidArgs,
          setup: "CHANGE REPLICATION SOURCE TO SOURCE_AUTO_POSITION = 1, REQUIRE_ROW_FORMAT = 1;",
        },
      ),
      item(
        "CHANGE REPLICATION SOURCE TO SOURCE_CONNECTION_AUTO_FAILOVER = 1",
        doc("change-replication-source-to"),
        ["CHANGE REPLICATION SOURCE TO SOURCE_CONNECTION_AUTO_FAILOVER = 1"],
        {
          cleanup: "RESET REPLICA ALL;",
          note: "SOURCE_CONNECTION_AUTO_FAILOVER requires @@GLOBAL.GTID_MODE = ON and SOURCE_AUTO_POSITION = 1 (change-replication-source-to.html). The parent native experiment, 2026-12-19 shows that without AUTO_POSITION it fails with errno 3991 (ER_RPL_ASYNC_RECONNECT_AUTO_POSITION_OFF, 'SOURCE_CONNECTION_AUTO_FAILOVER = 1 can only be set when SOURCE_AUTO_POSITION option of CHANGE REPLICATION SOURCE TO is enabled' — parent native experiment, 2026-12-19), and succeeds after the setup CHANGE REPLICATION SOURCE TO SOURCE_AUTO_POSITION = 1, REQUIRE_ROW_FORMAT = 1 on a GTID-enabled copy (parent native experiment, 2026-12-19). Each probe runs on a disposable GTID-enabled ownServer copy (ownServerArgs); the setup configures the prerequisites on that copy and the cleanup clears them.",
          ownServer:
            "GTID_MODE=ON can only be enabled at server start (--gtid-mode=ON --enforce-gtid-consistency=ON), not dynamically; the main embedded server has GTID_MODE=OFF. Each probe needs a disposable GTID-enabled server of its own, started with ownServerArgs (the parent's harness interface).",
          ownServerArgs: gtidArgs,
          setup: "CHANGE REPLICATION SOURCE TO SOURCE_AUTO_POSITION = 1, REQUIRE_ROW_FORMAT = 1;",
        },
      ),
      item(
        "CHANGE REPLICATION SOURCE TO RELAY_LOG_FILE = 'relay_log_name', RELAY_LOG_POS = relay_log_pos",
        doc("change-replication-source-to"),
        ["CHANGE REPLICATION SOURCE TO RELAY_LOG_FILE = 'cov-relay.000001', RELAY_LOG_POS = 4"],
        {
          skipNative:
            "The native run proved RELAY_LOG_FILE/RELAY_LOG_POS name relay log files that must already exist on the server: 'Failed initializing relay log position: Could not find target log file mentioned in applier metadata in the index file \"./<host>-relay-bin.index\" during relay log initialization'. The embedded server has no relay logs (it is not a replica); creating a real relay log needs a running replication topology, which the harness does not provide. A harness change belongs to the parent.",
        },
      ),
      item(
        "CHANGE REPLICATION FILTER filter [, filter ...] [FOR CHANNEL channel]",
        doc("change-replication-filter"),
        [
          "CHANGE REPLICATION FILTER REPLICATE_DO_DB = (cov_db)",
          "CHANGE REPLICATION FILTER REPLICATE_IGNORE_DB = (cov_db)",
          "CHANGE REPLICATION FILTER REPLICATE_DO_TABLE = (cov_db.cov_t)",
          "CHANGE REPLICATION FILTER REPLICATE_IGNORE_TABLE = (cov_db.cov_t)",
          "CHANGE REPLICATION FILTER REPLICATE_WILD_DO_TABLE = ('cov_db.cov%')",
          "CHANGE REPLICATION FILTER REPLICATE_WILD_IGNORE_TABLE = ('cov_db.cov%')",
          "CHANGE REPLICATION FILTER REPLICATE_REWRITE_DB = ((cov_db, cov_db2))",
          "CHANGE REPLICATION FILTER REPLICATE_DO_DB = (cov_db), REPLICATE_IGNORE_DB = (cov_db2)",
          "CHANGE REPLICATION FILTER REPLICATE_DO_DB = (cov_db) FOR CHANNEL 'cov_channel'",
        ],
        {
          ...channel,
          note: 'Sets replication filtering rules on the replica (change-replication-filter.html). The native run proved the no-channel forms are accepted without server_id; the FOR CHANNEL form failed with "Replica is not configured or failed to initialize properly. You must at least set --server-id" and "Replica channel \'cov_channel\' does not exist", so the setup creates the channel with CHANGE REPLICATION SOURCE TO ... FOR CHANNEL (native-run proven to succeed without server_id). Whether the channel-creating setup alone satisfies CHANGE REPLICATION FILTER FOR CHANNEL (which may also need server_id) is to confirm natively; if it still fails, the FOR CHANNEL probe moves to the GTID/topology skipNative item. RESET REPLICA ALL in cleanup clears the filters. The filters are not persistent across a restart (change-replication-filter.html).',
        },
      ),
      item(
        "PURGE BINARY LOGS {TO 'log_name' | BEFORE datetime_expr}",
        doc("purge-binary-logs"),
        [
          "PURGE BINARY LOGS TO 'binlog.000001'",
          "PURGE BINARY LOGS BEFORE '2000-01-01 00:00:00'",
          "PURGE BINARY LOGS BEFORE NOW() - INTERVAL 1 DAY",
        ],
        {
          note: "Deletes binary log files prior to the named log or datetime (purge-binary-logs.html). Each probe runs on a fresh disposable copy of the template (ownServer, reason below), and the setup RESET BINARY LOGS AND GTIDS TO 1 runs on that copy before every probe, deterministically making binlog.000001 the first log whatever the template's binlog state is: the parent's native experiment proved this setup leaves binlog.000001 present and PURGE BINARY LOGS TO 'binlog.000001' then succeeds, keeping that log as the new first (proven on the main server at the time; the same sequence on the disposable ownServer copy awaits the parent's native run). BEFORE with a past datetime purges nothing and succeeds (revision-1 native-run proven). The earlier fake-name rejection (TO 'cov-bin.999999', runtime error 'Target log not found in binlog index') is removed: a missing log name is an environment/replay refusal, not a grammar rule (ADR 0053 Decision 1.4 allows engine refusals for option/grammar rules, not refusals only replay or the environment can know). Has no effect if binary logging is off (purge-binary-logs.html). The earlier 'Earlier FLUSH and RESET probes advance the binlog index' reasoning is obsolete now that those items are ownServer too. gtid_executed, gtid_purged and binlog_snapshot_position are explicit volatile sweep values; replication metadata is swept separately, but the binlog files, the binlog index and mysql.gtid_executed are not swept at all — hence ownServer.",
          ownServer:
            "PURGE BINARY LOGS deletes binary log files and advances the binlog index in the datadir. The sweep does not compare the binlog files, the binlog index or mysql.gtid_executed (apps/syntax-coverage/src/mysql-state.ts; gtid_executed, gtid_purged and binlog_snapshot_position are volatileVariables exclusions), so the deletion must not run on the main or template server. Each probe runs on a disposable copy whose whole datadir own.stop() discards; the RESET BINARY LOGS AND GTIDS TO 1 setup runs on that copy before every probe.",
          setup: "RESET BINARY LOGS AND GTIDS TO 1",
        },
      ),
    ],
    title: "Replication: source",
  },
  {
    items: [
      item(
        "START REPLICA [thread_type [, thread_type ...]] [UNTIL ...] [connection_options] [FOR CHANNEL channel]",
        doc("start-replica"),
        [
          "START REPLICA",
          "START REPLICA IO_THREAD",
          "START REPLICA SQL_THREAD",
          "START REPLICA IO_THREAD, SQL_THREAD",
          "START REPLICA UNTIL SQL_AFTER_MTS_GAPS",
          "START REPLICA UNTIL SOURCE_LOG_FILE = 'cov-bin.000001', SOURCE_LOG_POS = 4",
          "START REPLICA UNTIL RELAY_LOG_FILE = 'cov-relay.000001', RELAY_LOG_POS = 4",
          "START REPLICA USER = 'cov_repl'",
          "START REPLICA PASSWORD = 'cov_password'",
          "START REPLICA DEFAULT_AUTH = 'mysql_native_password'",
          "START REPLICA PLUGIN_DIR = '{{secureFilePriv}}'",
          "START REPLICA USER = 'cov_repl' PASSWORD = 'cov_password'",
        ],
        {
          ...replicaConfig,
          note: "Starts the replication threads, together or separately (start-replica.html). The native run proved every form fails without replica configuration (\"The server is not configured as replica; fix in config file or with CHANGE REPLICATION SOURCE TO\"), so the setup configures server_id and a source first; whether START REPLICA then succeeds (the threads fail to connect to the unreachable source, but the statement itself is accepted) is to confirm natively. The connection options are space-separated per the manual's Synopsis ([USER='...'] [PASSWORD='...'] [DEFAULT_AUTH='...'] [PLUGIN_DIR='...']), not comma-separated: the native run proved USER = 'cov_repl', PASSWORD = 'cov_password' with a comma is a syntax error. PLUGIN_DIR names the directory holding the replication plugins; the probe renders it as '{{secureFilePriv}}', and that token alone makes the harness create the fresh per-probe directory (prepareProbe in mysql-native.ts), so the named path exists — whether the server inspects the directory at statement time is for the parent's native run. The UNTIL SQL_BEFORE_GTIDS / SQL_AFTER_GTIDS forms are in the GTID ownServer item below (they need GTID_MODE=ON). The FOR CHANNEL forms are in the channel item below. Causes an implicit commit (start-replica.html). The 8.4 name; START SLAVE was removed in 8.4. Rejection probe: the removed SLAVE spelling.",
          rejects: ["START SLAVE", "START REPLICA USER = 'cov_repl', PASSWORD = 'cov_password'"],
        },
      ),
      item(
        "START REPLICA UNTIL {SQL_BEFORE_GTIDS | SQL_AFTER_GTIDS} = gtid_set",
        doc("start-replica"),
        [
          "START REPLICA UNTIL SQL_BEFORE_GTIDS = '3E11FA47-71CA-11E1-9E33-C80AA9429562:1-5'",
          "START REPLICA UNTIL SQL_AFTER_GTIDS = '3E11FA47-71CA-11E1-9E33-C80AA9429562:1-5'",
        ],
        {
          ...replicaConfig,
          note: "The UNTIL SQL_BEFORE_GTIDS / SQL_AFTER_GTIDS forms name a GTID set and need @@GLOBAL.GTID_MODE = ON plus a configured server_id and source (start-replica.html). The revision-1 native run proved the main embedded server (GTID_MODE=OFF, no server_id) refuses them. The parent native experiment, 2026-12-19 shows both forms succeed on a disposable copy started with ownServerArgs ['--enforce-gtid-consistency=ON', '--gtid-mode=ON'] after the replicaConfig setup (SET GLOBAL server_id = 2; CHANGE REPLICATION SOURCE TO SOURCE_HOST = '127.0.0.1', ...), and STOP REPLICA + RESET REPLICA ALL + SET GLOBAL server_id = DEFAULT cleaned up (final modes re-checked: gtid_mode=ON, server_id back to 1). Each probe runs on a fresh GTID-enabled ownServer copy because GTID_MODE can only be enabled at server start.",
          ownServer:
            "GTID_MODE=ON can only be enabled at server start (--gtid-mode=ON --enforce-gtid-consistency=ON), not dynamically; the main embedded server has GTID_MODE=OFF. Each probe needs a disposable GTID-enabled server of its own, started with ownServerArgs (the parent's harness interface), with the replicaConfig setup configuring server_id and source on that copy.",
          ownServerArgs: gtidArgs,
        },
      ),
      item(
        "START REPLICA ... FOR CHANNEL channel",
        doc("start-replica"),
        [
          "START REPLICA FOR CHANNEL 'cov_channel'",
          "START REPLICA IO_THREAD FOR CHANNEL 'cov_channel'",
        ],
        {
          cleanup: "STOP REPLICA FOR CHANNEL 'cov_channel';\nRESET REPLICA ALL;",
          note: "The FOR CHANNEL forms need the channel to exist: the revision-2 native run proved \"Replica channel 'cov_channel' does not exist\" without it, so the setup creates the channel with CHANGE REPLICATION SOURCE TO ... FOR CHANNEL (shared channel.setup). The revision-2 run also proved both probes succeed and leave the replication threads running (performance_schema.replication_applier_status showed SERVICE_STATE=ON for cov_channel), so the shared channel cleanup RESET REPLICA ALL failed with 'This operation cannot be performed with running replication threads; run STOP REPLICA FOR CHANNEL 'cov_channel' first'. The parent native experiment, 2026-12-19 proved this item's override cleanup — STOP REPLICA FOR CHANNEL 'cov_channel'; RESET REPLICA ALL; — removes the channel completely: afterwards SHOW REPLICA STATUS is empty, SHOW REPLICA STATUS FOR CHANNEL 'cov_channel' errors 3074 (ER_REPLICA_CHANNEL_DOES_NOT_EXIST, \"Replica channel 'cov_channel' does not exist.\") and performance_schema.replication_connection_status/replication_applier_status are empty. The other channel items keep the shared channel cleanup because their probes do not start threads.",
          setup: channel.setup,
        },
      ),
      item(
        "STOP REPLICA [thread_type [, thread_type ...]] [FOR CHANNEL channel]",
        doc("stop-replica"),
        [
          "STOP REPLICA",
          "STOP REPLICA IO_THREAD",
          "STOP REPLICA SQL_THREAD",
          "STOP REPLICA IO_THREAD, SQL_THREAD",
          "STOP REPLICA FOR CHANNEL 'cov_channel'",
        ],
        {
          ...channel,
          note: "Stops the replication threads (stop-replica.html). The native run proved the no-channel forms are accepted on an unconfigured server (they were not in the failure list) and the FOR CHANNEL form fails with \"Replica channel 'cov_channel' does not exist\", so the setup creates the channel. Causes an implicit commit. The 8.4 name; STOP SLAVE was removed in 8.4. Rejection probe: the removed SLAVE spelling.",
          rejects: ["STOP SLAVE"],
        },
      ),
      item(
        "RESET REPLICA [ALL] [FOR CHANNEL channel]",
        doc("reset-replica"),
        [
          "RESET REPLICA",
          "RESET REPLICA ALL",
          "RESET REPLICA FOR CHANNEL 'cov_channel'",
          "RESET REPLICA ALL FOR CHANNEL 'cov_channel'",
        ],
        {
          ...channel,
          note: "Makes the replica forget its position in the source's binary log: clears the replication metadata repositories, deletes relay log files and starts a new relay log (reset-replica.html). ALL also clears the connection metadata (source host, credentials). The native run proved the no-channel forms are accepted on an unconfigured server and the FOR CHANNEL forms fail with \"Replica channel 'cov_channel' does not exist\", so the setup creates the channel. Requires the RELOAD privilege. Causes an implicit commit (reset.html). The 8.4 name; RESET SLAVE was removed in 8.4. Rejection probe: the removed SLAVE spelling.",
          rejects: ["RESET SLAVE"],
        },
      ),
    ],
    title: "Replication: replica",
  },
  {
    items: [
      item(
        "START GROUP_REPLICATION [USER = 'user_name'] [, PASSWORD = 'user_pass'] [, DEFAULT_AUTH = 'plugin_name']",
        doc("start-group-replication"),
        [
          "START GROUP_REPLICATION",
          "START GROUP_REPLICATION USER = 'cov_repl'",
          "START GROUP_REPLICATION USER = 'cov_repl', PASSWORD = 'cov_password'",
          "START GROUP_REPLICATION USER = 'cov_repl', PASSWORD = 'cov_password', DEFAULT_AUTH = 'mysql_native_password'",
        ],
        {
          skipNative:
            "START GROUP_REPLICATION joins the server to a replication group (start-group-replication.html); it needs a configured group (group_replication_group_name, group_replication_local_address and a seed member to join), which the embedded server does not have. The parent native experiment, 2026-12-19 proved the group_replication plugin installs successfully on the pinned archive (INSTALL PLUGIN group_replication SONAME 'group_replication.so' succeeds), but START GROUP_REPLICATION then fails with errno 3092 (ER_GROUP_REPLICATION_CONFIGURATION, 'The server is not configured properly to be an active member of the group. Please see more details on error log.') because no group configuration exists. Proving START needs a pair of embedded servers over loopback TCP with a configured group, which MSC-05 lists as a possible later departure.",
        },
      ),
      item("STOP GROUP_REPLICATION", doc("stop-group-replication"), ["STOP GROUP_REPLICATION"], {
        cleanup: "UNINSTALL PLUGIN group_replication;",
        note: "Stops Group Replication (stop-group-replication.html). The parent native experiment, 2026-12-19 proved: STOP without the plugin fails with errno 3092 (ER_GROUP_REPLICATION_CONFIGURATION); INSTALL PLUGIN group_replication SONAME 'group_replication.so' succeeds; STOP with the plugin installed succeeds even though no group was joined; UNINSTALL PLUGIN group_replication succeeds and leaves both mysql.plugin and INFORMATION_SCHEMA.PLUGINS empty for this plugin (verified by direct SELECTs). The setup installs the plugin and the cleanup uninstalls it, so no server-wide state leaks (mysql.plugin and INFORMATION_SCHEMA.PLUGINS are both in the sweep list).",
        setup: "INSTALL PLUGIN group_replication SONAME 'group_replication.so';",
      }),
    ],
    title: "Group replication",
  },
  {
    items: [
      item(
        "ALTER INSTANCE {ENABLE | DISABLE} INNODB REDO_LOG",
        doc("alter-instance"),
        ["ALTER INSTANCE ENABLE INNODB REDO_LOG", "ALTER INSTANCE DISABLE INNODB REDO_LOG"],
        {
          cleanup: "ALTER INSTANCE ENABLE INNODB REDO_LOG;",
          note: "Enables or disables InnoDB redo logging (alter-instance.html); intended only for loading data into a new instance, and DISABLE risks data loss on a crash. The redo-log enable state is not a system variable, so the sweep cannot detect a leaked DISABLE — the cleanup re-enables it unconditionally. Whether DISABLE takes effect immediately or needs a restart, and whether the embedded server accepts it, is to confirm natively. Requires the BINLOG_ADMIN privilege (alter-instance.html). Not written to the binary log.",
        },
      ),
      item(
        "ALTER INSTANCE ROTATE INNODB MASTER KEY",
        doc("alter-instance"),
        ["ALTER INSTANCE ROTATE INNODB MASTER KEY"],
        {
          skipNative:
            "ROTATE INNODB MASTER KEY rotates the master key used for InnoDB tablespace encryption (alter-instance.html); it needs a keyring component configured at server start, which the embedded server does not have. The parent native experiment, 2026-12-19 proved the pinned server refuses it with errno 3185 (ER_CANNOT_FIND_KEY_IN_KEYRING, 'Can't find master key from keyring, please check in the server log if a keyring is loaded and initialized successfully.') — the same error family as the CREATE TABLE ... ENCRYPTION='Y' skipNative in tables.ts.",
        },
      ),
      item(
        "ALTER INSTANCE ROTATE BINLOG MASTER KEY",
        doc("alter-instance"),
        ["ALTER INSTANCE ROTATE BINLOG MASTER KEY"],
        {
          skipNative:
            "ROTATE BINLOG MASTER KEY rotates the master key used for binary log encryption (alter-instance.html); it needs a keyring component and binary log encryption enabled (binlog_encryption = ON), neither of which the embedded server has. The parent native experiment, 2026-12-19 proved the pinned server refuses it with errno 3805 (ER_RPL_ENCRYPTION_CANNOT_ROTATE_BINLOG_MASTER_KEY, 'Cannot rotate binary log master key when 'binlog-encryption' is off.') because binlog encryption is off.",
        },
      ),
      item(
        "ALTER INSTANCE RELOAD TLS [FOR CHANNEL {mysql_main | mysql_admin}] [NO ROLLBACK ON ERROR]",
        doc("alter-instance"),
        [
          "ALTER INSTANCE RELOAD TLS",
          "ALTER INSTANCE RELOAD TLS FOR CHANNEL mysql_main",
          "ALTER INSTANCE RELOAD TLS FOR CHANNEL mysql_admin",
          "ALTER INSTANCE RELOAD TLS NO ROLLBACK ON ERROR",
          "ALTER INSTANCE RELOAD TLS FOR CHANNEL mysql_main NO ROLLBACK ON ERROR",
        ],
        {
          note: "Reloads the TLS certificates and keys from the paths named by the ssl_ca, ssl_cert and ssl_key system variables (alter-instance.html). The embedded server starts with self-signed or no TLS material; whether RELOAD TLS is accepted when the certificate files are absent or unchanged is to confirm natively. FOR CHANNEL names the mysql_main or mysql_admin channel. NO ROLLBACK ON ERROR keeps the reload partial on error instead of rolling back.",
        },
      ),
      item(
        "ALTER INSTANCE RELOAD KEYRING",
        doc("alter-instance"),
        ["ALTER INSTANCE RELOAD KEYRING"],
        {
          skipNative:
            "RELOAD KEYRING reloads the keyring component's keys from its backing store (alter-instance.html); it needs a keyring component configured at server start, which the embedded server does not have. The parent native experiment, 2026-12-19 proved the pinned server refuses it with errno 4035 (ER_RELOAD_KEYRING_FAILURE, 'Keyring reload failed. Please check error log for more details.').",
        },
      ),
      item(
        "IMPORT TABLE FROM 'sdi_file' [, 'sdi_file' ...]",
        doc("import-table"),
        [
          "IMPORT TABLE FROM '{{secureFilePriv}}/cov_t_366.sdi'",
          "IMPORT TABLE FROM '{{secureFilePriv}}/cov_t_366.sdi', '{{secureFilePriv}}/cov_u_367.sdi'",
        ],
        {
          note: "IMPORT TABLE imports MyISAM tables from .sdi (serialized dictionary information) metadata files placed on the server host, with the table's .MYD/.MYI data files in its database directory (import-table.html). The probes use the real fixture pair captured from the pinned 8.4.13.1 server (parent fixture experiment, 2026-12-19): cov_t_366.sdi with cov_t.MYD/.MYI (row (1, 'real')) and cov_u_367.sdi with cov_u.MYD/.MYI (row (2, 'second')); the parent's focused native experiment proved the single-file probe imports cov_t and the two-file probe imports both tables, each followed by CHECK TABLE ... OK, and recorded the SHA-256 of all six decoded files (see importTablePayloads). The shared setup stages the six files with SELECT FROM_BASE64(...) INTO DUMPFILE — the .MYD/.MYI into {{probeDataDirectory}} (the ownServer-only token rendered to <own.datadir>/cov_db, the database runProbe creates on the disposable copy) and the .sdi into {{secureFilePriv}} (the fresh per-statement workspace) — and ownServerArgs ['--secure-file-priv='] intentionally overrides the global secure-file-priv root on the disposable server only (mysqld takes the last occurrence of an option), so INTO DUMPFILE can write inside the datadir while the main server keeps its restricted root; this exact staging was proven by the parent. DUMPFILE refuses to overwrite an existing file, so every statement gets a fresh ownServer copy and workspace; no cleanup is needed because finishProbe and own.stop() remove the disposable database, server and workspace. The earlier refusal evidence (errno 3608, ER_IMP_NO_FILES_MATCHED, \"No SDI files matched the pattern\", with no matching SDI file) was fixture-dependent, not a grammar rule, so it is not a rejection probe (ADR 0053 Decision 1.4). ADR 0072 Decision 16.3 classes IMPORT TABLE as refused by design with OpaqueStatement on the dialect-model side.",
          ownServer:
            "IMPORT TABLE creates tables whose definitions and data come from server files (import-table.html): the probe writes new table files into the database directory of the server it runs on, and the setup's INTO DUMPFILE staging writes the six fixture files into that datadir and into the workspace — file state the sweep does not compare. The staging also needs the ownServer-only {{probeDataDirectory}} token and DUMPFILE targets that do not exist yet, so every statement runs on a disposable copy whose whole datadir own.stop() discards, with a fresh {{secureFilePriv}} workspace.",
          ownServerArgs: ["--secure-file-priv="],
          setup: importTableSetup,
        },
      ),
      item("BINLOG 'str'", doc("binlog"), [`BINLOG '${binlogFdePayload}'`], {
        note: "BINLOG is an internal-use statement generated by mysqlbinlog; the string is a base64-encoded binary log event the server decodes and applies (binlog.html). The probe payload is a real Format_description_event that mysqlbinlog extracted from binlog.000001 of the pinned 8.4.13.1 template at Pos=4, End_log_pos=127 — raw event 123 bytes, 164 base64 characters, SHA-256 3866b7059e044ae1f8659f92b2670899282950ef65780a8dd3b258370ccf6282 of the decoded raw event (parent fixture experiment, 2026-12-19) — and the parent's focused native experiment proved the exact BINLOG statement is accepted on a fresh pinned target with sql_log_bin=0, which the setup sets for the session so the internal event is not written back into the copy's binary log. The earlier refusal evidence (an invalid base64 string fails with errno 1575, ER_BASE64_DECODE_ERROR, 'Decoding of base64 string failed') was fixture-dependent, not a grammar rule, so it is not a rejection probe (ADR 0053 Decision 1.4). ADR 0072 Decision 16.3 classes BINLOG as refused by design with OpaqueStatement on the dialect-model side.",
        ownServer:
          "BINLOG applies a raw internal binary log event to the server it runs on (binlog.html): the decoded event mutates that server's binary log state — the binlog files and index, which the sweep does not compare (apps/syntax-coverage/src/mysql-state.ts) — and the payload was captured from a different server instance, so applying it to the main or template server could corrupt their binlog state invisibly. Each probe runs on a disposable copy whose whole datadir own.stop() discards; the setup SET SESSION sql_log_bin=0 keeps the statement itself out of the copy's binary log.",
        setup: "SET SESSION sql_log_bin=0;",
      }),
    ],
    title: "ALTER INSTANCE and IMPORT TABLE",
  },
];
