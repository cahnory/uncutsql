// MySQL 8.4 session and operational statements, form by form from each command's Synopsis in the
// MySQL 8.4 Reference Manual: transactions and savepoints (commit.html, savepoint.html,
// set-transaction.html), XA transactions (xa-statements.html, xa-states.html), LOCK TABLES and
// LOCK INSTANCE (lock-tables.html, lock-instance-for-backup.html), session SET and USE
// (set-variable.html, set-names.html, set-character-set.html, reset-persist.html, use.html),
// prepared statements (prepare.html, execute.html, deallocate-prepare.html,
// sql-prepared-statements.html), HANDLER (handler.html) and DO and CALL (do.html, call.html).
// Forms follow the manual, never what the dialect parses. Object names are lower case and start
// with `cov_`; every setup runs on the engine only and is replayed by the analyzer when it parses.
// Scope lines (docs/roadmaps/mysql-syntax-coverage.md): SET TRANSACTION and SET autocommit stay in
// Transactions; SET ROLE, SET DEFAULT ROLE and SET PASSWORD belong to accounts.ts (MYP) and SET
// RESOURCE GROUP to server-objects.ts (MYC); SET of stored-program parameters and local variables
// is valid only inside routine bodies, which objects.ts (MYO) probes.
// Isolation: session state (transactions, savepoints, user and session variables, prepared
// statements, handlers, table locks, the backup lock, the current database) dies with the probe
// session, so most items need no cleanup. Server-wide changes get an explicit cleanup that
// restores the default: SET GLOBAL x = DEFAULT, RESET PERSIST IF EXISTS x (MSC-05) and SET GLOBAL
// TRANSACTION back to REPEATABLE READ and READ WRITE; the sweep compares
// performance_schema.global_variables and persisted_variables. A prepared XA branch survives its
// session — detached since 8.4 (xa-states.html) — and the sweep compares XA RECOVER
// (mysql-state.ts), so the XA PREPARE item rolls its branch back from the admin connection in
// cleanup. Items whose setup prepares a branch carry no rejection probe: a failed probe would
// leave the prepared branch behind, and the fixed cleanup text cannot express "roll back if
// present" (XA statements are not permitted in stored programs, stored-program-restrictions.html,
// so no tolerant cleanup exists); the harness would report such a leak as designed, but no
// catalog probe may depend on it.
// Rejection probes (ADR 0053 Decision 1.4) cover reserved words, clause order, option combinations,
// static value/domain rules and unconditional engine-capability refusals — properties of the
// statement text and the pinned grammar or static metadata. Refusals depending on mutable session
// or catalog state or on a missing object (savepoint, branch xid, prepared statement and its
// parameter count, database, table, index, procedure and its signature, handler, unknown system
// variable, character set; an open transaction) are replay/model diagnostics per ADR 0072 and stay
// in the MYS roadmap's replay/model tests, not in catalog rejection coverage (see the notes).
// Execution timing alone does not make a rule replay-only: known-variable scope, read-only and
// value-bound checks (Decision 6.2), statement preparability (Decision 9.1) and the unconditionally
// unsupported XA JOIN and SUSPEND options (Decision 5.5) are static and remain rejection probes.
// Native validation: validate run6 on 2026-12-19 passed the final 50 forms, 169 positive probes
// and 50 rejection probes on pinned 8.4.13.1 with zero engine failures, catalog mistakes or sweep
// differences. The completeness audit added the ON/OFF, structured and dotted name, multi-column
// HANDLER, multi-argument CALL and combined-keyword variants; the static-rule review restored the
// eleven option/domain/capability rejects while the mutable-state and missing-name rejects stayed
// removed. Run6 covers that final set.
// Notes distinguish what the native runs proved and what the mysql-server 8.4 source proves
// (sql/xa/sql_xa_start.cc, sql/xa/sql_xa_end.cc, sql/sql_prepare.cc, sql/sql_yacc.yy); older item
// notes retain the original experiment wording. Manual/engine divergences baked in: the
// 8.4 LOCK TABLES Synopsis no longer lists [LOW_PRIORITY] WRITE (lock-tables.html), although ADR
// 0072 Decision 13.1 still does, so it is a rejection probe; COMMIT/ROLLBACK AND CHAIN RELEASE is
// refused (MySQL bug #46527, ADR 0072 Decision 3.6); xa-statements.html says JOIN, RESUME and
// SUSPEND « are recognized but have no effect » while the engine refuses JOIN and SUSPEND
// unconditionally and RESUME outside IDLE with the same xid; the permitted list of
// sql-prepared-statements.html omits SET (which the engine prepares) and lists PREPARE, EXECUTE
// and DEALLOCATE PREPARE (which the 8.4 source refuses); XA statements and LOCK TABLES are absent
// from that list, which is why no stored-procedure cleanup can wrap them.
import type { Section } from "../../src/catalog.ts";
import { doc, item } from "./setup.ts";

/** Base tables for the LOCK TABLES probes. */
const lockTables = `CREATE TABLE cov_lock_t (a INT);
CREATE TABLE cov_lock_u (a INT);`;

/** Base table for the HANDLER probes: a primary key, a named secondary index and a two-column index. */
const handlerTable = `CREATE TABLE cov_h (a INT PRIMARY KEY, b INT, c INT, INDEX cov_h_idx (b), INDEX cov_h_idx2 (b, c));`;

/** HANDLER probes that read need an open handler; it closes with the probe session. */
const handlerOpen = `${handlerTable}
HANDLER cov_h OPEN;`;

export const sessionSections: Section[] = [
  {
    items: [
      item(
        "START TRANSACTION [transaction_characteristic [, transaction_characteristic] ...]",
        doc("commit"),
        [
          "START TRANSACTION",
          "START TRANSACTION WITH CONSISTENT SNAPSHOT",
          "START TRANSACTION READ WRITE",
          "START TRANSACTION READ ONLY",
          "START TRANSACTION READ ONLY, WITH CONSISTENT SNAPSHOT",
          "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ WRITE",
        ],
        {
          note: "Characteristics are comma-separated (commit.html). A successful probe leaves the transaction open on the probe session, which the server rolls back at disconnect; there is no setup, so openTransaction is not set. Rejection probes: specifying both READ WRITE and READ ONLY is not permitted (commit.html), and ISOLATION LEVEL is SET TRANSACTION syntax, not a START TRANSACTION characteristic — manual-sourced, to confirm natively.",
          rejects: [
            "START TRANSACTION READ WRITE, READ ONLY",
            "START TRANSACTION ISOLATION LEVEL SERIALIZABLE",
          ],
        },
      ),
      item("BEGIN [WORK]", doc("commit"), ["BEGIN", "BEGIN WORK"], {
        note: "BEGIN [WORK] is an alias of START TRANSACTION without modifiers (commit.html); inside stored programs the parser reads BEGIN [WORK] as a BEGIN ... END block, which objects.ts probes. Rejection probe: BEGIN permits no transaction characteristic (commit.html) — manual-sourced, to confirm natively.",
        rejects: ["BEGIN WORK READ ONLY"],
      }),
      item(
        "COMMIT [WORK] [AND [NO] CHAIN] [[NO] RELEASE]",
        doc("commit"),
        [
          "COMMIT",
          "COMMIT WORK",
          "COMMIT AND CHAIN",
          "COMMIT AND NO CHAIN",
          "COMMIT NO RELEASE",
          "COMMIT RELEASE",
          "COMMIT WORK AND CHAIN",
        ],
        {
          note: "The setup leaves the transaction open, hence openTransaction (checked with DO 0). AND CHAIN opens a new transaction with the same characteristics and RELEASE disconnects the session after the commit (commit.html); both end at the probe session's close. COMMIT WORK AND CHAIN combines the optional keywords of the Synopsis; like AND CHAIN it leaves a new transaction open, which the probe session's close ends, so openTransaction is unchanged. Rejection probes: AND CHAIN RELEASE together is refused (MySQL bug #46527; ADR 0072 Decision 3.6) — to confirm natively on the pinned 8.4.13.1 server — and a dangling AND is a syntax error. COMMIT RELEASE terminates the probe session mid-probe; that mysql2 absorbs the server-initiated disconnect is to confirm natively.",
          openTransaction: true,
          rejects: ["COMMIT AND CHAIN RELEASE", "COMMIT AND"],
          setup: "START TRANSACTION;",
        },
      ),
      item(
        "ROLLBACK [WORK] [AND [NO] CHAIN] [[NO] RELEASE]",
        doc("commit"),
        [
          "ROLLBACK",
          "ROLLBACK WORK",
          "ROLLBACK AND CHAIN",
          "ROLLBACK AND NO CHAIN",
          "ROLLBACK NO RELEASE",
          "ROLLBACK RELEASE",
          "ROLLBACK WORK NO RELEASE",
        ],
        {
          note: "As for COMMIT above; ROLLBACK does not release table locks (lock-tables.html). ROLLBACK WORK NO RELEASE combines the optional keywords of the Synopsis and ends the transaction without chaining or releasing. Rejection probes as for COMMIT: AND CHAIN RELEASE is refused (to confirm natively) and a dangling AND is a syntax error.",
          openTransaction: true,
          rejects: ["ROLLBACK AND CHAIN RELEASE", "ROLLBACK AND"],
          setup: "START TRANSACTION;",
        },
      ),
      item("SAVEPOINT identifier", doc("savepoint"), ["SAVEPOINT cov_sp", "SAVEPOINT `cov_sp`"], {
        note: "A second SAVEPOINT of the same name replaces the first (savepoint.html); the savepoint dies with the probe session's transaction, which the setup leaves open, hence openTransaction. Rejection probe: SAVEPOINT without a name is a syntax error (also listed by MYS-07).",
        openTransaction: true,
        rejects: ["SAVEPOINT"],
        setup: "START TRANSACTION;",
      }),
      item(
        "ROLLBACK [WORK] TO [SAVEPOINT] identifier",
        doc("savepoint"),
        [
          "ROLLBACK TO cov_sp",
          "ROLLBACK TO SAVEPOINT cov_sp",
          "ROLLBACK WORK TO cov_sp",
          "ROLLBACK WORK TO SAVEPOINT cov_sp",
        ],
        {
          note: "The setup leaves the transaction and the savepoint open, hence openTransaction; the transaction stays open after the probe and dies at the session close. Rejection probe kept: a missing name is a syntax error. Removed in the ADR 0053 Decision 1.4 audit: `ROLLBACK TO cov_missing` — its refusal (error 1305) depended on a missing savepoint, i.e. mutable session state; it is an UnmatchedTransaction replay diagnostic (ADR 0072 Decisions 3.4, 4.4) and belongs to the MYS roadmap's replay/model tests, not catalog rejection coverage.",
          openTransaction: true,
          rejects: ["ROLLBACK TO"],
          setup: "START TRANSACTION;\nSAVEPOINT cov_sp;",
        },
      ),
      item("RELEASE SAVEPOINT identifier", doc("savepoint"), ["RELEASE SAVEPOINT cov_sp"], {
        note: "The setup leaves the transaction and the savepoint open, hence openTransaction. Rejection probe kept: dropping the SAVEPOINT keyword is a syntax error. Removed in the ADR 0053 Decision 1.4 audit: `RELEASE SAVEPOINT cov_missing` — its refusal (error 1305) depended on a missing savepoint, i.e. mutable session state; it is an UnmatchedTransaction replay diagnostic (ADR 0072 Decisions 3.4, 4.4) and belongs to the MYS roadmap's replay/model tests, not catalog rejection coverage.",
        openTransaction: true,
        rejects: ["RELEASE cov_sp"],
        setup: "START TRANSACTION;\nSAVEPOINT cov_sp;",
      }),
      item(
        "SET SESSION TRANSACTION transaction_characteristic [, transaction_characteristic] ...",
        doc("set-transaction"),
        [
          "SET SESSION TRANSACTION ISOLATION LEVEL SERIALIZABLE",
          "SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED",
          "SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED",
          "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ",
          "SET SESSION TRANSACTION READ ONLY",
          "SET SESSION TRANSACTION READ WRITE",
          "SET SESSION TRANSACTION ISOLATION LEVEL SERIALIZABLE, READ ONLY",
        ],
        {
          note: "Every isolation level and access mode of the Synopsis (set-transaction.html). SESSION scope applies to the session's later transactions and is permitted within a transaction without affecting the ongoing one; session state dies with the probe session, so no cleanup is needed.",
        },
      ),
      item(
        "SET TRANSACTION transaction_characteristic [, transaction_characteristic] ... (next transaction only)",
        doc("set-transaction"),
        [
          "SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED",
          "SET TRANSACTION READ WRITE",
          "SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY",
        ],
        {
          note: "Without GLOBAL or SESSION the statement applies to the next transaction only (set-transaction.html), so nothing persists. Rejection probes kept: a missing level is a syntax error and a second ISOLATION LEVEL clause is a static option combination that is not permitted (set-transaction.html). The refusal of this form within an open transaction (error 1568) depended on mutable session state and was removed from the next item in the ADR 0053 Decision 1.4 audit: it is an InTransactionBlock replay diagnostic (ADR 0072 Decisions 3.5, 4.3) and belongs to the MYS roadmap's replay/model tests, not catalog rejection coverage.",
          rejects: [
            "SET TRANSACTION ISOLATION LEVEL",
            "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE, ISOLATION LEVEL READ COMMITTED",
          ],
        },
      ),
      item(
        "SET SESSION TRANSACTION transaction_characteristic [, ...] within an open transaction",
        doc("set-transaction"),
        ["SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ WRITE"],
        {
          note: "The SESSION form is permitted within a transaction (set-transaction.html); the setup leaves the transaction open, hence openTransaction, and the positive probe is unchanged. Removed in the ADR 0053 Decision 1.4 audit: the rejection probe `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE` — its refusal (error 1568) depended on the open transaction, i.e. mutable session state, and the same statement is valid outside one; it is an InTransactionBlock replay diagnostic (ADR 0072 Decisions 3.5, 4.3) and belongs to the MYS roadmap's replay/model tests, not catalog rejection coverage. The probe text differs from the SESSION item above so that every probe text stays unique in the catalog.",
          openTransaction: true,
          setup: "START TRANSACTION;",
        },
      ),
      item(
        "SET GLOBAL TRANSACTION transaction_characteristic [, transaction_characteristic] ...",
        doc("set-transaction"),
        ["SET GLOBAL TRANSACTION ISOLATION LEVEL SERIALIZABLE", "SET GLOBAL TRANSACTION READ ONLY"],
        {
          cleanup:
            "SET GLOBAL TRANSACTION ISOLATION LEVEL REPEATABLE READ;\nSET GLOBAL TRANSACTION READ WRITE;",
          note: "GLOBAL scope changes the server-wide defaults (set-transaction.html), so cleanup restores REPEATABLE READ and READ WRITE, the compiled-in defaults the sweep compares in performance_schema.global_variables. It requires CONNECTION_ADMIN, which the root probe session has. Rejection probe: an unknown level name is refused — manual-sourced, to confirm natively; nothing changes, so the cleanup still runs clean.",
          rejects: ["SET GLOBAL TRANSACTION ISOLATION LEVEL cov_bogus"],
        },
      ),
      item(
        "SET autocommit = {0 | 1}",
        doc("commit"),
        [
          "SET autocommit = 0",
          "SET autocommit = 1",
          "SET SESSION autocommit = 0",
          "SET @@SESSION.autocommit = 0",
        ],
        {
          note: "Listed in the commit.html Synopsis, so it stays in Transactions rather than Session: SET and USE. autocommit is a session variable (commit.html) and dies with the probe session; SET autocommit = 1 commits an open transaction only when it was 0 (implicit-commit.html), and none is open here. Rejection probe: `SET autocommit = 2` is outside the known variable's {0, 1} domain (error 1231). Although the grammar accepts any expr and the engine reports the refusal at execution, the bound is static metadata, not mutable session state; ADR 0072 Decision 6.2 assigns the same value-domain check to the model.",
          rejects: ["SET autocommit = 2"],
        },
      ),
    ],
    title: "Transactions",
  },
  {
    items: [
      item(
        "XA {START | BEGIN} xid",
        doc("xa-statements"),
        [
          "XA START 'cov_xa_start_a'",
          "XA BEGIN 'cov_xa_start_b'",
          "XA START 'cov_xa_start_e', 'cov_bqual_e'",
          "XA START 'cov_xa_start_f', 'cov_bqual_f', 7",
          "XA START X'636f765f78615f7374617274'",
          "XA START 0x636f765f78615f686578",
          "XA START b'0110000101100010'",
        ],
        {
          note: "Run 1 (the parent, pinned 8.4.13.1) accepted all seven probes and refused the four keyword-order rejection probes (MSC-05). The JOIN and RESUME clauses moved to the next item: run 1 refused `XA START … JOIN` and `XA START … RESUME` with XAER_INVAL when no branch existed, and the mysql-server 8.4 source (sql/xa/sql_xa_start.cc) shows JOIN is refused unconditionally (« TODO: JOIN is not supported yet » → ER_XAER_INVAL) while RESUME succeeds only from IDLE with the same xid — diverging from xa-statements.html, which says both « are recognized but have no effect ». xid spellings probed: quoted string, hex string (X'…' and 0x…), bit value (b'…'), with optional bqual and formatID (xa-statements.html); each probe uses its own xid value so no probe can collide with a branch a previous probe left behind, and the active branch dies at the probe session's close.",
          rejects: [
            "XA START JOIN 'cov_xa_reject_a'",
            "XA 'cov_xa_reject_b' START",
            "START XA 'cov_xa_reject_c'",
            "XA START",
          ],
        },
      ),
      item(
        "XA {START | BEGIN} xid RESUME",
        doc("xa-statements"),
        ["XA START 'cov_xa_resume' RESUME", "XA BEGIN 'cov_xa_resume' RESUME"],
        {
          note: "RESUME is supported only from the IDLE state with the same xid: the mysql-server 8.4 source (sql/xa/sql_xa_start.cc, Sql_cmd_xa_start::trans_xa_start; grammar sql_yacc.yy opt_join_or_resume) flips an IDLE branch with a matching xid back to ACTIVE — diverging from xa-statements.html, which says JOIN and RESUME « are recognized but have no effect ». The setup puts the branch in IDLE (START then END); run 1 proved this exact setup shape leaves SERVER_STATUS_IN_TRANS set (the XA PREPARE item below passed with openTransaction on it), hence openTransaction. Validate run5 accepted both positive probes; after any of them the branch, ACTIVE or IDLE, dies at the probe session's close, so no cleanup is needed. Rejection probe kept: `XA START 'cov_xa_resume' JOIN` — JOIN is a manual grammar alternative (sql_yacc.yy opt_join_or_resume), but the pinned engine refuses it unconditionally (« TODO: JOIN is not supported yet » → ER_XAER_INVAL, sql/xa/sql_xa_start.cc). That is a static unsupported-option rule, not mutable branch state; ADR 0072 Decision 5.5 excludes it from the positive target under ADR 0064 Decision 1.1 and keeps it as a rejection probe. Removed in the ADR 0053 Decision 1.4 audit: `XA START 'cov_xa_other' RESUME` — its refusal (ER_XAER_NOTA) depended on the existing branch's xid, i.e. mutable session state; it is part of the XA state machine (ADR 0072 Decision 5.3) and belongs to the MYS-02 replay/model tests, not catalog rejection coverage.",
          openTransaction: true,
          rejects: ["XA START 'cov_xa_resume' JOIN"],
          setup: "XA START 'cov_xa_resume';\nXA END 'cov_xa_resume';",
        },
      ),
      item("XA END xid [SUSPEND [FOR MIGRATE]]", doc("xa-statements"), ["XA END 'cov_xa_end'"], {
        note: "Run 1 (the parent, pinned 8.4.13.1) accepted the plain probe and refused `XA END … SUSPEND` and `XA END … SUSPEND FOR MIGRATE` with XAER_INVAL even with the branch ACTIVE: the mysql-server 8.4 source (sql/xa/sql_xa_end.cc, Sql_cmd_xa_end::trans_xa_end) refuses any option unconditionally (« TODO: SUSPEND and FOR MIGRATE are not supported yet » → ER_XAER_INVAL) — diverging from xa-statements.html, which says SUSPEND [FOR MIGRATE] « is recognized but has no effect ». Rejection probes kept: those two forms — SUSPEND [FOR MIGRATE] is a manual grammar alternative (sql_yacc.yy opt_suspend), but the pinned engine refuses it unconditionally. That is a static unsupported-option rule, not mutable branch state; ADR 0072 Decision 5.5 excludes it from the positive target under ADR 0064 Decision 1.1 and keeps it as rejection coverage. The setup and openTransaction are unchanged from run 1 (the ACTIVE branch sets SERVER_STATUS_IN_TRANS) and the branch dies at the probe session's close. The keyword-order rejection probes (MSC-05) and FOR MIGRATE without SUSPEND were refused by run 1 and stay: they are properties of the statement text.",
        openTransaction: true,
        rejects: [
          "XA END SUSPEND 'cov_xa_end'",
          "XA END 'cov_xa_end' FOR MIGRATE",
          "XA END 'cov_xa_end' SUSPEND",
          "XA END 'cov_xa_end' SUSPEND FOR MIGRATE",
        ],
        setup: "XA START 'cov_xa_end';",
      }),
      item(
        "XA PREPARE xid",
        doc("xa-statements"),
        [
          "XA PREPARE 'cov_xa_prepare'",
          "XA PREPARE 'cov_xa_prepare', ''",
          "XA PREPARE 'cov_xa_prepare', '', 1",
          "XA PREPARE X'636f765f78615f70726570617265'",
        ],
        {
          cleanup: "XA ROLLBACK 'cov_xa_prepare';",
          note: "A prepared branch survives its session — since 8.4 it is detached (xa_detach_on_prepare, ON by default) and can be rolled back by another connection (xa-states.html) — and the sweep compares XA RECOVER (mysql-state.ts), so cleanup rolls the branch back from the admin connection. All four probes spell the same xid value ('cov_xa_prepare', with the default bqual '' and formatID 1 made explicit, and the hex spelling), which is what XA ROLLBACK matches on (xa-statements.html: uniqueness is assessed on gtrid and bqual). The item carries no rejection probe: a failed probe would leave no prepared branch and the fixed cleanup text would then fail with error 1397, and no tolerant cleanup exists (XA statements are not permitted in stored programs, stored-program-restrictions.html). openTransaction marks the IDLE branch the setup leaves; whether SERVER_STATUS_IN_TRANS is still set after XA END is to confirm natively (MSC-02 confirmed the post-XA-START case only).",
          openTransaction: true,
          setup: "XA START 'cov_xa_prepare';\nXA END 'cov_xa_prepare';",
        },
      ),
      item(
        "XA COMMIT xid ONE PHASE",
        doc("xa-statements"),
        ["XA COMMIT 'cov_xa_commit1p' ONE PHASE"],
        {
          note: "ONE PHASE prepares and commits an IDLE branch directly (xa-states.html), so nothing survives the probe and no cleanup is needed. Rejection probes: the XA keyword-order refusal demanded by MSC-05 (to validate natively) and an incomplete ONE PHASE. openTransaction as in the XA PREPARE item: the post-XA-END status flag is to confirm natively.",
          openTransaction: true,
          rejects: ["XA COMMIT ONE PHASE 'cov_xa_commit1p'", "XA COMMIT 'cov_xa_commit1p' ONE"],
          setup: "XA START 'cov_xa_commit1p';\nXA END 'cov_xa_commit1p';",
        },
      ),
      item(
        "XA COMMIT xid of a PREPARED branch",
        doc("xa-statements"),
        ["XA COMMIT 'cov_xa_commit2p'"],
        {
          note: "Two-phase commit of a PREPARED branch (xa-states.html); the probe terminates the branch, so nothing survives and no cleanup is needed. The item carries no rejection probe: a failed probe would leave the setup's prepared branch behind and fail the XA RECOVER sweep — the harness would report it as designed, but no catalog probe may depend on that. openTransaction is not set: since 8.4 a prepared branch is detached from the session (xa-states.html), which should clear SERVER_STATUS_IN_TRANS — to confirm natively (MSC-02 confirmed only the post-XA-START case).",
          setup:
            "XA START 'cov_xa_commit2p';\nXA END 'cov_xa_commit2p';\nXA PREPARE 'cov_xa_commit2p';",
        },
      ),
      item(
        "XA ROLLBACK xid of an IDLE branch",
        doc("xa-statements"),
        ["XA ROLLBACK 'cov_xa_rb1p'"],
        {
          note: "XA ROLLBACK terminates an IDLE branch directly (xa-states.html), so nothing survives and no cleanup is needed. openTransaction as in the XA PREPARE item (to confirm natively). The rejection probe is an invalid clause after the xid.",
          openTransaction: true,
          rejects: ["XA ROLLBACK 'cov_xa_rb1p' SUSPEND"],
          setup: "XA START 'cov_xa_rb1p';\nXA END 'cov_xa_rb1p';",
        },
      ),
      item(
        "XA ROLLBACK xid of a PREPARED branch",
        doc("xa-statements"),
        ["XA ROLLBACK 'cov_xa_rb2p'"],
        {
          note: "As for XA COMMIT xid of a PREPARED branch: the probe terminates the prepared branch, so no cleanup and no rejection probe (a failed probe would leak the setup's prepared branch into the XA RECOVER sweep), and openTransaction is not set because the prepared branch is detached — to confirm natively.",
          setup: "XA START 'cov_xa_rb2p';\nXA END 'cov_xa_rb2p';\nXA PREPARE 'cov_xa_rb2p';",
        },
      ),
      item(
        "XA RECOVER [CONVERT XID]",
        doc("xa-statements"),
        ["XA RECOVER", "XA RECOVER CONVERT XID"],
        {
          note: "Lists the server's PREPARED branches (xa-statements.html); it requires XA_RECOVER_ADMIN, which the root probe session has. Rejection probes: keyword order (MSC-05, to validate natively) and CONVERT without XID.",
          rejects: ["XA RECOVER XID CONVERT", "XA RECOVER CONVERT"],
        },
      ),
    ],
    title: "XA transactions",
  },
  {
    items: [
      item(
        "LOCK {TABLE | TABLES} tbl_name [[AS] alias] lock_type [, tbl_name [[AS] alias] lock_type] ...",
        doc("lock-tables"),
        [
          "LOCK TABLES cov_lock_t READ",
          "LOCK TABLE cov_lock_t READ",
          "LOCK TABLES cov_lock_t READ LOCAL",
          "LOCK TABLES cov_lock_t WRITE",
          "LOCK TABLES cov_lock_t AS cov_lock_alias READ",
          "LOCK TABLES cov_lock_t cov_lock_alias READ",
          "LOCK TABLES cov_lock_t READ, cov_lock_u WRITE",
        ],
        {
          note: "lock_type is READ [LOCAL] | WRITE in the 8.4 Synopsis (lock-tables.html), and LOCK TABLE is a synonym of LOCK TABLES. The 8.4 Synopsis no longer lists [LOW_PRIORITY] WRITE, although ADR 0072 Decision 13.1 still does — the rejection probe marks the removal, to confirm natively on the pinned 8.4.13.1 server (a form the server runs after all joins the catalog, per the roadmap). Table locks are released at the probe session's close (lock-tables.html), so no cleanup is needed; LOCK TABLES commits an open transaction implicitly (implicit-commit.html), and none is open here, so openTransaction is not set.",
          rejects: [
            "LOCK TABLES cov_lock_t LOW_PRIORITY WRITE",
            "LOCK TABLES cov_lock_t",
            "LOCK cov_lock_t READ",
          ],
          setup: lockTables,
        },
      ),
      item("UNLOCK {TABLE | TABLES}", doc("lock-tables"), ["UNLOCK TABLES", "UNLOCK TABLE"], {
        note: "UNLOCK TABLE is a synonym (lock-tables.html); the setup holds a read lock so the probe releases a real lock. Table locks do not open a transaction, so openTransaction is not set; the DO 0 the harness runs after the setup touches no table, which LOCK TABLES permits (lock-tables.html) — to confirm natively. Rejection probe: a missing TABLES keyword is a syntax error.",
        rejects: ["UNLOCK cov_lock_t"],
        setup: "CREATE TABLE cov_lock_t (a INT);\nLOCK TABLES cov_lock_t READ;",
      }),
      item(
        "LOCK INSTANCE FOR BACKUP",
        doc("lock-instance-for-backup"),
        ["LOCK INSTANCE FOR BACKUP"],
        {
          note: "Requires BACKUP_ADMIN, which the root probe session has (lock-instance-for-backup.html). The backup lock is released when the holding session terminates (lock-instance-for-backup.html), and the harness closes the probe session before its own DROP DATABASE, so no cleanup is needed — and none could help, since UNLOCK INSTANCE releases only the current session's lock. That the release is visible before the harness's next statement is to confirm natively. Rejection probe: a missing FOR is a syntax error.",
          rejects: ["LOCK INSTANCE BACKUP"],
        },
      ),
      item("UNLOCK INSTANCE", doc("lock-instance-for-backup"), ["UNLOCK INSTANCE"], {
        note: "The setup holds the backup lock so the probe releases a real one (lock-instance-for-backup.html); whether a bare UNLOCK INSTANCE succeeds as a no-op is to confirm natively, so the setup form probes the meaningful case. Rejection probe: a trailing extra token is a syntax error.",
        rejects: ["UNLOCK INSTANCE cov_extra"],
        setup: "LOCK INSTANCE FOR BACKUP;",
      }),
    ],
    title: "LOCK TABLES and LOCK INSTANCE",
  },
  {
    items: [
      item(
        "SET user_var_name = expr",
        doc("set-variable"),
        ["SET @cov_v = 1", "SET @cov_v := 1", "SET @cov_v = 'cov'", "SET @cov_v = 1 + 2"],
        {
          note: "= and := are both permitted and expr can be any expression (set-variable.html). User variables are session state and die with the probe session. Rejection probe: assigning DEFAULT to a user variable is an error (set-variable.html) — manual-sourced, to confirm natively.",
          rejects: ["SET @cov_v = DEFAULT"],
        },
      ),
      item(
        "SET [SESSION | LOCAL | @@SESSION. | @@LOCAL. | @@] system_var_name = expr",
        doc("set-variable"),
        [
          "SET SESSION sort_buffer_size = 1000",
          "SET LOCAL sort_buffer_size = 1000",
          "SET sort_buffer_size = 1000",
          "SET @@SESSION.sort_buffer_size = 1000",
          "SET @@LOCAL.sort_buffer_size = 1000",
          "SET @@sort_buffer_size = 1000",
          "SET sort_buffer_size := 1000",
          "SET SESSION foreign_key_checks = OFF",
          "SET SESSION foreign_key_checks = ON",
        ],
        {
          note: "Every session spelling of the Synopsis (set-variable.html); LOCAL is SESSION (ADR 0072 Decision 6.3), and := is permitted for system variables too (set-variable.html) — manual-sourced, to confirm natively. The ON and OFF value forms of ADR 0072 Decision 6.1 are probed on the boolean foreign_key_checks: ON is its own grammar production (sql_yacc.yy set_expr_or_default lists ON_SYM next to expr and DEFAULT_SYM) and OFF reaches the value through expr as a nonreserved keyword; both are session state and die with the probe session. Rejection probe: `SET SESSION max_connections = 1000` names a known GLOBAL-only variable (error 1229). The scope is static variable metadata from ADR 0072 Decision 6.2, not mutable session state; the grammar and execution timing do not make this a replay-only name resolution, and the model applies the same check.",
          rejects: ["SET SESSION max_connections = 1000"],
        },
      ),
      item(
        "SET [SESSION] system_var_name = DEFAULT",
        doc("set-variable"),
        [
          "SET SESSION sort_buffer_size = DEFAULT",
          "SET @@SESSION.sort_buffer_size = DEFAULT",
          "SET sort_buffer_size = DEFAULT",
        ],
        {
          note: "DEFAULT gives a session variable its current global value (set-variable.html), which is the server's compiled-in default here. Session state dies with the probe session, so no cleanup is needed.",
        },
      ),
      item(
        "SET GLOBAL system_var_name = expr",
        doc("set-variable"),
        [
          "SET GLOBAL max_connections = 1000",
          "SET @@GLOBAL.max_connections = 1000",
          "SET GLOBAL default.key_buffer_size = 4194304",
          "SET @@GLOBAL.default.key_buffer_size = 4194304",
        ],
        {
          cleanup:
            "SET GLOBAL max_connections = DEFAULT;\nSET GLOBAL default.key_buffer_size = DEFAULT",
          note: "GLOBAL changes the server-wide value (set-variable.html), so cleanup restores the compiled-in defaults with SET GLOBAL ... = DEFAULT, as MSC-05 prescribes; the sweep compares performance_schema.global_variables. max_connections = 1000 is the manual's own example and only raises the limit. The structured key-cache name is probed on the always-predefined default instance (structured-system-variables.html: default.key_buffer_size and key_buffer_size are the same variable, and the runtime examples are SET GLOBAL hot_cache.key_buffer_size = ... and SET @@GLOBAL.hot_cache.key_buffer_size = ...): a dotted lvalue is its own grammar production (sql_yacc.yy lvalue_variable: lvalue_ident '.' ident | DEFAULT_SYM '.' ident), listed by ADR 0072 Decision 6.1. Only the default instance is probed, because a named instance would create a server-wide key cache. Rejection probe kept: the MSC-05 demand that GLOBAL and @@SESSION. together be refused (to validate natively) — a property of the statement text. Rejection probes kept: `SET GLOBAL sql_log_bin = ON` (known session-only variable, error 1228) and `SET GLOBAL version = 'abc'` (known read-only variable, error 1238). Their scopes are static variable metadata from ADR 0072 Decision 6.2, not mutable environment state; the model applies the same checks. Every failure changes nothing, so the cleanup still runs clean.",
          rejects: [
            "SET GLOBAL @@SESSION.sort_buffer_size = 1000",
            "SET GLOBAL sql_log_bin = ON",
            "SET GLOBAL version = 'abc'",
          ],
        },
      ),
      item(
        "SET GLOBAL component_name.system_var_name = expr (dotted component name)",
        doc("set-variable"),
        ["SET GLOBAL validate_password.length = 12", "SET @@GLOBAL.validate_password.length = 12"],
        {
          cleanup:
            "SET GLOBAL validate_password.length = DEFAULT;\nUNINSTALL COMPONENT 'file://component_validate_password';",
          note: "Dotted component names of ADR 0072 Decisions 6.1 and 6.2: the variable resolves only because the setup installs the component, otherwise it is an UndeclaredParameter replay diagnostic. validate_password.length = 12 is proven on the pinned server — server-objects.ts probes INSTALL COMPONENT 'file://component_validate_password' SET GLOBAL validate_password.length = 12 and the parent's native file/plugin experiment accepted it — and no other component name is invented here. cleanup restores the variable default while the component is still installed, then uninstalls it, so the sweep's performance_schema.global_variables comparison sees the compiled-in default; that UNINSTALL COMPONENT always finds the component assumes the setup's INSTALL succeeded; validate run6 confirmed the setup, both probes and cleanup through the harness with no sweep difference.",
          setup: "INSTALL COMPONENT 'file://component_validate_password';",
        },
      ),
      item(
        "SET PERSIST system_var_name = expr",
        doc("set-variable"),
        ["SET PERSIST max_connections = 1000", "SET @@PERSIST.max_connections = 1000"],
        {
          cleanup:
            "SET GLOBAL max_connections = DEFAULT;\nRESET PERSIST IF EXISTS max_connections;",
          note: "PERSIST sets the global runtime value and writes mysqld-auto.cnf (set-variable.html), so cleanup restores the runtime default and removes the persisted entry — RESET PERSIST IF EXISTS never fails (reset-persist.html) — and the sweep compares performance_schema.global_variables and persisted_variables. Rejection probe: `SET PERSIST port = 3307` names a known read-only variable (error 1238). That is static variable metadata from ADR 0072 Decision 6.2, not mutable environment state; the model applies the same check. A failed probe persists nothing, so the cleanup still runs clean.",
          rejects: ["SET PERSIST port = 3307"],
        },
      ),
      item(
        "SET PERSIST_ONLY system_var_name = expr",
        doc("set-variable"),
        ["SET PERSIST_ONLY back_log = 100", "SET @@PERSIST_ONLY.back_log = 100"],
        {
          cleanup: "RESET PERSIST IF EXISTS back_log;",
          note: "PERSIST_ONLY writes mysqld-auto.cnf without changing the runtime value (set-variable.html), so cleanup only removes the persisted entry. back_log = 100 is the manual's own PERSIST_ONLY example; persisting a read-only variable needs PERSIST_RO_VARIABLES_ADMIN, which the root probe session has — to confirm natively. Rejection probe: `SET PERSIST_ONLY port = 3307` names a known non-persistible variable (error 1238). That is static variable metadata from ADR 0072 Decision 6.2, not mutable environment state; the model applies the same check.",
          rejects: ["SET PERSIST_ONLY port = 3307"],
        },
      ),
      item(
        "RESET PERSIST [[IF EXISTS] system_var_name]",
        doc("reset-persist"),
        [
          "RESET PERSIST max_connections",
          "RESET PERSIST IF EXISTS max_connections",
          "RESET PERSIST",
        ],
        {
          cleanup:
            "SET GLOBAL max_connections = DEFAULT;\nRESET PERSIST IF EXISTS max_connections;",
          note: "The three forms of reset-persist.html: a named variable, IF EXISTS (a warning instead of an error when the variable is absent) and the bare form, which removes every persisted variable. The setup persists max_connections and sets its runtime value, so cleanup restores both; the bare probe removes only what the setup persisted, because every other item cleans up after itself. Removed in the ADR 0053 Decision 1.4 audit: the rejection probe `RESET PERSIST cov_no_such_variable` — its refusal (error 1193) depended on a missing system variable, i.e. name resolution against the variable catalog; it is an UndeclaredParameter replay diagnostic (ADR 0072 Decision 6.2) and belongs to the MYS-03 replay/model tests, not catalog rejection coverage.",
          setup: "SET PERSIST max_connections = 1000;",
        },
      ),
      item(
        "SET NAMES {'charset_name' [COLLATE 'collation_name'] | DEFAULT}",
        doc("set-names"),
        [
          "SET NAMES 'utf8mb4'",
          "SET NAMES utf8mb4",
          "SET NAMES 'latin1'",
          "SET NAMES 'utf8mb4' COLLATE 'utf8mb4_bin'",
          "SET NAMES utf8mb4 COLLATE utf8mb4_bin",
          "SET NAMES DEFAULT",
        ],
        {
          note: "The charset and collation names may be quoted or unquoted (set-names.html); DEFAULT restores the server-configured mapping. The connection character sets are session variables and die with the probe session. Removed in the ADR 0053 Decision 1.4 audit: the rejection probe `SET NAMES 'cov_bogus'` — its refusal (error 1115) depended on a missing character set, i.e. name resolution against the charset catalog; it is one of the charset-code replay diagnostics (ADR 0072 Decision 7.4) and belongs to the MYS-03 replay/model tests, not catalog rejection coverage.",
        },
      ),
      item(
        "SET {CHARACTER SET | CHARSET} {'charset_name' | DEFAULT}",
        doc("set-character-set"),
        [
          "SET CHARACTER SET 'utf8mb4'",
          "SET CHARSET 'latin1'",
          "SET CHARACTER SET DEFAULT",
          "SET CHARSET utf8mb4",
        ],
        {
          note: "CHARSET is a synonym of CHARACTER SET and the charset name may be quoted or unquoted (set-character-set.html). Session variables die with the probe session. Removed in the ADR 0053 Decision 1.4 audit: the rejection probe `SET CHARACTER SET 'cov_bogus'` — its refusal (error 1115) depended on a missing character set, i.e. name resolution against the charset catalog; it is one of the charset-code replay diagnostics (ADR 0072 Decision 7.4) and belongs to the MYS-03 replay/model tests, not catalog rejection coverage.",
        },
      ),
      item(
        "SET variable = expr [, variable = expr] ...",
        doc("set-variable"),
        [
          "SET @cov_a = 1, @cov_b = 2",
          "SET @cov_a := 1, @cov_b := 2",
          "SET @cov_a = 1, SESSION sort_buffer_size = 1000",
          "SET SESSION sort_buffer_size = 1000, join_buffer_size = 2000",
        ],
        {
          note: "Several assignments in one SET, mixing user and system variables (set-variable.html); the most recent scope keyword carries over to the following assignments, here within SESSION so nothing server-wide changes and no cleanup is needed. Rejection probe: a trailing comma is a syntax error.",
          rejects: ["SET @cov_a = 1,"],
        },
      ),
      item("USE db_name", doc("use"), ["USE cov_db2", "USE `cov_db2`", "USE cov_db"], {
        note: "USE sets the default database for the session (use.html); cov_db is the probe database the harness creates for every probe, and cov_db2 is created in setup and dropped by the harness after the probe. The current database dies with the session, so no cleanup is needed. Removed in the ADR 0053 Decision 1.4 audit: the rejection probe `USE cov_no_such_db` — its refusal (error 1049) depended on a missing database, i.e. name resolution against the catalog; it is an UndeclaredNamespace replay diagnostic (ADR 0072 Decision 7.5) and belongs to the MYS-03 replay/model tests, not catalog rejection coverage.",
        setup: "CREATE DATABASE cov_db2;",
      }),
    ],
    title: "Session: SET and USE",
  },
  {
    items: [
      item(
        "PREPARE stmt_name FROM 'preparable_stmt'",
        doc("prepare"),
        [
          "PREPARE cov_stmt FROM 'SELECT 1'",
          "PREPARE cov_stmt FROM 'SELECT ?'",
          "PREPARE cov_stmt FROM 'SELECT ?, ?'",
          "PREPARE cov_stmt FROM 'DO 0'",
          "PREPARE cov_stmt FROM 'SET @cov_v = 1'",
        ],
        {
          note: "The text must be a single preparable statement, with ? parameter markers where data values appear (prepare.html). Run 1 (the parent, pinned 8.4.13.1) accepted `PREPARE cov_stmt FROM 'SET @cov_v = 1'`, now a positive probe: the mysql-server 8.4 source (sql/sql_prepare.cc, Prepared_statement::prepare) handles SQLCOM_SET_OPTION via mysql_test_set_fields, although the permitted list of sql-prepared-statements.html omits SET — a manual/engine divergence. The same source refuses, in its default branch with ER_UNSUPPORTED_PS (1295), any command that is not a CF_STATUS_COMMAND and was not listed explicitly, which covers a nested PREPARE and START TRANSACTION (SQLCOM_BEGIN); that list also claims PREPARE, EXECUTE and DEALLOCATE PREPARE are preparable, which the 8.4 source refuses. Rejection probes kept: `PREPARE cov_stmt FROM 'PREPARE cov_inner FROM ''SELECT 1'''` and `PREPARE cov_stmt FROM 'START TRANSACTION'` — the outer PREPARE is grammar-valid, but the inner statement's preparability is a static property of its text and command type (error 1295), not a missing name or mutable session state. ADR 0072 Decision 9.1 assigns the same check to the model. The other kept rejection probes (an unquoted text and a multi-statement text) are properties of the statement text and were refused by run 1. Prepared statements are session state and die with the probe session. ADR 0072 Decision 9.1 models PREPARE ... FROM 'text' when MYS-04 lands.",
          rejects: [
            "PREPARE cov_stmt FROM SELECT 1",
            "PREPARE cov_stmt FROM 'SELECT 1; SELECT 2'",
            "PREPARE cov_stmt FROM 'PREPARE cov_inner FROM ''SELECT 1'''",
            "PREPARE cov_stmt FROM 'START TRANSACTION'",
          ],
        },
      ),
      item("PREPARE stmt_name FROM @var_name", doc("prepare"), ["PREPARE cov_stmt FROM @cov_sql"], {
        note: "The statement text can come from a user variable (prepare.html). ADR 0072 Decision 9.4 refuses this form by design in replay (OpaqueStatement); the catalog lists the engine form all the same. Session state dies with the probe session.",
        setup: "SET @cov_sql = 'SELECT 1';",
      }),
      item("EXECUTE stmt_name", doc("execute"), ["EXECUTE cov_stmt"], {
        note: "Executes the statement prepared in setup (execute.html). Removed in the ADR 0053 Decision 1.4 audit: the rejection probe `EXECUTE cov_missing` — its refusal (error 1243) depended on a missing prepared statement, i.e. mutable session state; it is an UndeclaredPreparedStatement replay diagnostic (ADR 0072 Decision 9.2) and belongs to the MYS-04 replay/model tests, not catalog rejection coverage. Session state dies with the probe session.",
        setup: "PREPARE cov_stmt FROM 'SELECT 1';",
      }),
      item(
        "EXECUTE stmt_name USING @var_name [, @var_name] ...",
        doc("execute"),
        ["EXECUTE cov_stmt USING @cov_p1, @cov_p2", "EXECUTE cov_stmt USING @cov_p2, @cov_p1"],
        {
          note: "USING must name exactly as many user variables as the statement has parameter markers (execute.html). Rejection probe kept: `EXECUTE cov_stmt USING 1` — a literal instead of a user variable is a grammar refusal (USING requires @var_name). Removed in the ADR 0053 Decision 1.4 audit: `EXECUTE cov_stmt USING @cov_p1` — its refusal (error 1210) depended on the prepared statement's parameter count, i.e. mutable session state; it is an IncompatibleChange replay diagnostic (ADR 0072 Decision 9.2) and belongs to the MYS-04 replay/model tests, not catalog rejection coverage. Session state dies with the probe session.",
          rejects: ["EXECUTE cov_stmt USING 1"],
          setup: "PREPARE cov_stmt FROM 'SELECT ?, ?';\nSET @cov_p1 = 1;\nSET @cov_p2 = 2;",
        },
      ),
      item(
        "{DEALLOCATE | DROP} PREPARE stmt_name",
        doc("deallocate-prepare"),
        ["DEALLOCATE PREPARE cov_stmt", "DROP PREPARE cov_stmt"],
        {
          note: "Both spellings release the prepared statement (deallocate-prepare.html). Removed in the ADR 0053 Decision 1.4 audit: the rejection probe `DEALLOCATE PREPARE cov_missing` — its refusal (error 1243) depended on a missing prepared statement, i.e. mutable session state; it is an UndeclaredPreparedStatement replay diagnostic (ADR 0072 Decision 9.3) and belongs to the MYS-04 replay/model tests, not catalog rejection coverage. Session state dies with the probe session.",
          setup: "PREPARE cov_stmt FROM 'SELECT 1';",
        },
      ),
    ],
    title: "Prepared statements",
  },
  {
    items: [
      item(
        "HANDLER tbl_name OPEN [[AS] alias]",
        doc("handler"),
        [
          "HANDLER cov_h OPEN",
          "HANDLER cov_h OPEN AS cov_h_alias",
          "HANDLER cov_h OPEN cov_h_alias",
        ],
        {
          note: "The handler is session state and closes at the session's end (handler.html), so no cleanup is needed. Removed in the ADR 0053 Decision 1.4 audit: the rejection probes `HANDLER cov_no_such OPEN` (missing table) and `HANDLER cov_h2 CLOSE` (error 1109, no handler open) — both refusals depended on mutable session or catalog state (object existence, open-handler set); they are UndeclaredTable/UndeclaredCursor replay diagnostics (ADR 0072 Decision 10.2) and belong to the MYS-04 replay/model tests, not catalog rejection coverage. The setup still creates cov_h2, unchanged from the run-1-validated setup.",
          setup: `${handlerTable}\nCREATE TABLE cov_h2 (a INT);`,
        },
      ),
      item(
        "HANDLER tbl_name READ index_name {= | <= | >= | < | >} (value1, value2, ...)",
        doc("handler"),
        [
          "HANDLER cov_h READ cov_h_idx = (1)",
          "HANDLER cov_h READ cov_h_idx <= (1)",
          "HANDLER cov_h READ cov_h_idx >= (1)",
          "HANDLER cov_h READ cov_h_idx < (1)",
          "HANDLER cov_h READ cov_h_idx > (1)",
          "HANDLER cov_h READ `PRIMARY` = (1)",
          "HANDLER cov_h READ cov_h_idx = (1) WHERE b > 0",
          "HANDLER cov_h READ cov_h_idx = (1) LIMIT 1",
          "HANDLER cov_h READ cov_h_idx2 = (1, 2)",
          "HANDLER cov_h READ cov_h_idx2 = (1)",
        ],
        {
          note: "Every comparison operator of the Synopsis, the quoted `PRIMARY` index name (handler.html), and the optional WHERE and LIMIT clauses; the table is empty, so a read returns no row and succeeds. The two-column index cov_h_idx2 (b, c) probes the Synopsis's (value1, value2, ...) list: handler.html says a multiple-column index takes a comma-separated list, either values for all the columns or a leftmost prefix — `(1, 2)` is the full list and `(1)` the leftmost prefix, to confirm natively on the pinned server. Rejection probe kept: `HANDLER cov_h READ` without direction is a syntax error (also listed by MYS-07). Removed in the ADR 0053 Decision 1.4 audit: `HANDLER cov_h READ cov_no_such_idx = (1)` — its refusal (error 1176) depended on a missing index, i.e. name resolution against the table; it is an UndeclaredIndex replay diagnostic (ADR 0072 Decision 10.3) and belongs to the MYS-04 replay/model tests, not catalog rejection coverage. The open handler dies with the probe session.",
          rejects: ["HANDLER cov_h READ"],
          setup: handlerOpen,
        },
      ),
      item(
        "HANDLER tbl_name READ index_name {FIRST | NEXT | PREV | LAST}",
        doc("handler"),
        [
          "HANDLER cov_h READ cov_h_idx FIRST",
          "HANDLER cov_h READ cov_h_idx NEXT",
          "HANDLER cov_h READ cov_h_idx PREV",
          "HANDLER cov_h READ cov_h_idx LAST",
          "HANDLER cov_h READ cov_h_idx FIRST LIMIT 2",
          "HANDLER cov_h READ cov_h_idx FIRST WHERE b > 0",
        ],
        {
          note: "The four index-order directions of the Synopsis (handler.html), plus LIMIT and WHERE — the Synopsis attaches [WHERE where_condition] [LIMIT ...] to every READ form, and WHERE is now probed on each of the three; the open handler dies with the probe session.",
          setup: handlerOpen,
        },
      ),
      item(
        "HANDLER tbl_name READ {FIRST | NEXT}",
        doc("handler"),
        [
          "HANDLER cov_h READ FIRST",
          "HANDLER cov_h READ NEXT",
          "HANDLER cov_h READ NEXT LIMIT 1",
          "HANDLER cov_h READ FIRST WHERE a > 0",
        ],
        {
          note: "Natural row order without an index (handler.html), with WHERE and LIMIT as the Synopsis attaches them to every READ form; the open handler dies with the probe session.",
          setup: handlerOpen,
        },
      ),
      item("HANDLER tbl_name CLOSE", doc("handler"), ["HANDLER cov_h CLOSE"], {
        note: "Closes the handler the setup opened (handler.html). The not-open refusal (error 1109) depended on the open-handler set, i.e. mutable session state, and was removed from the OPEN item in the ADR 0053 Decision 1.4 audit: it is an UndeclaredCursor replay diagnostic (ADR 0072 Decision 10.2) and belongs to the MYS-04 replay/model tests, not catalog rejection coverage.",
        setup: handlerOpen,
      }),
    ],
    title: "HANDLER",
  },
  {
    items: [
      item(
        "DO expr [, expr] ...",
        doc("do"),
        ["DO 0", "DO 1 + 1", "DO 1, 2, 3", "DO @cov_v := 1", "DO UUID()"],
        {
          note: "DO evaluates the expressions and discards the result (do.html); an assignment expression sets a user variable (ADR 0072 Decision 8.1), which dies with the probe session. Rejection probes: DO without an expression is a syntax error (also listed by MYS-07), and DO cannot reference a table (do.html) — manual-sourced, to confirm natively.",
          rejects: ["DO", "DO a FROM cov_h"],
        },
      ),
      item("CALL sp_name [()]", doc("call"), ["CALL cov_proc", "CALL cov_proc()"], {
        note: "A procedure without parameters can be called with or without parentheses (call.html). The procedure lives in the probe database, which the harness drops after the probe, and the user variable dies with the session. Removed in the ADR 0053 Decision 1.4 audit: the rejection probes `CALL cov_no_such_proc` (missing procedure) and `CALL cov_proc(1)` (argument count against the procedure's signature) — both refusals depended on mutable catalog state (object existence, routine signature); they are UndeclaredFunction replay diagnostics and argument checks (ADR 0072 Decision 11.2) and belong to the MYS-04 replay/model tests, not catalog rejection coverage — CALL itself is refused by design there (OpaqueStatement).",
        setup: "CREATE PROCEDURE cov_proc() SET @cov_called = 1;",
      }),
      item(
        "CALL sp_name (parameter [, ...])",
        doc("call"),
        [
          "CALL cov_proc_in(1)",
          "CALL cov_proc_out(@cov_out)",
          "CALL cov_proc_inout(@cov_inout)",
          "CALL cov_proc2(1, @cov_out2)",
        ],
        {
          note: "IN arguments are expressions; OUT and INOUT arguments must be user variables (call.html). The two-parameter cov_proc2 probes the Synopsis's parameter [, ...] list with a mixed IN literal and OUT user variable. The procedures live in the probe database and the user variables in the session; both die with the probe. Removed in the ADR 0053 Decision 1.4 audit: the rejection probes `CALL cov_proc_out(1)` and `CALL cov_proc_in()` — their refusals depended on the procedures' signatures (OUT parameter mode, IN parameter count), i.e. mutable catalog state; they are argument checks of ADR 0072 Decision 11.2 and belong to the MYS-04 replay/model tests, not catalog rejection coverage.",
          setup: `CREATE PROCEDURE cov_proc_in(IN cov_p INT) SET @cov_result = cov_p;
CREATE PROCEDURE cov_proc_out(OUT cov_p INT) SET cov_p = 7;
CREATE PROCEDURE cov_proc_inout(INOUT cov_p INT) SET cov_p = cov_p + 1;
CREATE PROCEDURE cov_proc2(IN cov_a INT, OUT cov_b INT) SET cov_b = cov_a + 1;
SET @cov_inout = 1;`,
        },
      ),
    ],
    title: "DO and CALL",
  },
];
