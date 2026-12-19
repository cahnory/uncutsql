// MySQL 8.4 schema objects: databases, views, triggers, stored procedures and functions, events,
// compound statements (blocks and declarations, flow control and cursors) and conditions and
// diagnostics. Forms follow each command's Synopsis in the MySQL 8.4 Reference Manual, never what
// the dialect parses. Compound statements are probed inside whole CREATE PROCEDURE statements
// (CREATE FUNCTION for RETURN, which procedures refuse): the server reads a stored program's body
// as one statement, so no DELIMITER is needed, and DELIMITER itself is client syntax with no probe
// (ADR 0069 Decision 7). Object names are lower case and start with `cov_`. Probes that name
// another account as DEFINER create it in setup and drop it in cleanup.
// Native validation (the parent's final run on the pinned 8.4.13.1 server): 96 forms, 335 probes
// and 52 rejection probes, no catalog mistake and no engine failure — every non-skipped positive
// probe was accepted and every non-skipped rejection probe was refused, with no server-state
// difference. The only skipNative item is ALTER DATABASE ... READ ONLY = 1, with both its probes
// (DATABASE and SCHEMA): the DATABASE probe is accepted but the current harness cannot clean up
// after it — dropNewDatabases precedes cleanup and cannot drop a read-only database (error:
// Schema 'cov_db2' is in read only mode, reported twice) — and the SCHEMA probe shares the skip
// and has not run natively; a harness decision belongs to MSC-06. Notes below say "native-confirmed"
// or "refused natively" only for what the runs executed; the remaining native unknowns are the
// MYO-01 reservations named in the notes.
// Excluded per the owning roadmap (docs/roadmaps/mysql-schema-objects.md): loadable functions
// (CREATE FUNCTION ... SONAME) are MYC's (server-objects.ts). Other body statements of later
// roadmaps (CALL, PREPARE, GRANT, ...) are not probed in bodies. Minimal bodies containing
// SET @cov_x = 1 are used in trigger, handler, declaration-order and cursor probes and rejects;
// every item with such a user-variable assignment, including its rejects and setup, is MYS-owned
// for the MYO-01 counts (ADR 0072 Decision 8.1 and ADR 0069 Decision 1.2). The bodies are kept
// as written, not simplified. ENCRYPTION 'Y' on DATABASE is probed and
// native-confirmed accepted, unlike the CREATE TABLE option of MSC-03, which fails without a
// keyring ('Can't find master key from keyring').
import type { Section } from "../../src/catalog.ts";
import { doc, item } from "./setup.ts";

/** The account of the DEFINER probes: created in setup, dropped in cleanup (MSC-04 roadmap). */
const definer = {
  cleanup: "DROP USER IF EXISTS 'cov_definer'@'localhost';",
  setup: "CREATE USER 'cov_definer'@'localhost';",
};

/** An item's extra fields when its probes name cov_definer@localhost as DEFINER. */
const withDefiner = (setup = "") => ({
  cleanup: definer.cleanup,
  setup: setup === "" ? definer.setup : `${definer.setup}\n${setup}`,
});

/** Base table for the view probes. */
const viewTable = "CREATE TABLE cov_vt (a INT, b VARCHAR(20));";

/** Base table for the trigger probes. */
const triggerTable = "CREATE TABLE cov_tt (a INT, b INT);";

/** Base table for the event probes. */
const eventTable = "CREATE TABLE cov_et (a INT);";

/** Base table for the cursor probes. */
const cursorTable = "CREATE TABLE cov_ct (a INT, b INT);";

export const objectSections: Section[] = [
  {
    items: [
      item(
        "CREATE {DATABASE | SCHEMA} db_name",
        doc("create-database"),
        ["CREATE DATABASE cov_db2", "CREATE SCHEMA cov_db2"],
        {
          note: "SCHEMA is a synonym for DATABASE (create-database.html). The native check drops every database a probe created after each probe, so cov_db2 leaves no residue. Rejection probe: READ ONLY is an ALTER DATABASE option only (alter-database.html Synopsis) and ADR 0069 Decision 4.1 expects CREATE DATABASE to refuse it — refused natively on the pinned 8.4.13.1 server.",
          rejects: ["CREATE DATABASE cov_db2 READ ONLY=1"],
        },
      ),
      item(
        "CREATE {DATABASE | SCHEMA} IF NOT EXISTS db_name",
        doc("create-database"),
        ["CREATE DATABASE IF NOT EXISTS cov_db2", "CREATE SCHEMA IF NOT EXISTS cov_db3"],
        {
          note: "An error occurs if the database exists and IF NOT EXISTS is not given (create-database.html), hence the rejection probe, which names the existing cov_db2 again with an option so its text stays distinct from the plain CREATE probes; with IF NOT EXISTS the existing database is kept with a note.",
          rejects: ["CREATE DATABASE cov_db2 DEFAULT CHARACTER SET utf8mb4"],
          setup: "CREATE DATABASE cov_db2;",
        },
      ),
      item(
        "CREATE {DATABASE | SCHEMA} ... [DEFAULT] CHARACTER SET [=] charset_name",
        doc("create-database"),
        [
          "CREATE DATABASE cov_db2 CHARACTER SET utf8mb4",
          "CREATE DATABASE cov_db2 DEFAULT CHARACTER SET = latin1",
          "CREATE SCHEMA cov_db2 CHARACTER SET = utf8mb4",
        ],
      ),
      item(
        "CREATE {DATABASE | SCHEMA} ... [DEFAULT] COLLATE [=] collation_name",
        doc("create-database"),
        [
          "CREATE DATABASE cov_db2 COLLATE utf8mb4_bin",
          "CREATE DATABASE cov_db2 DEFAULT COLLATE = utf8mb4_0900_ai_ci",
          "CREATE SCHEMA cov_db2 COLLATE utf8mb4_bin",
        ],
        {
          note: "The SCHEMA probe is accepted natively on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "CREATE {DATABASE | SCHEMA} ... [DEFAULT] ENCRYPTION [=] {'Y' | 'N'}",
        doc("create-database"),
        [
          "CREATE DATABASE cov_db2 ENCRYPTION='N'",
          "CREATE DATABASE cov_db2 ENCRYPTION='Y'",
          "CREATE DATABASE cov_db2 DEFAULT ENCRYPTION 'N'",
          "CREATE DATABASE cov_db2 DEFAULT ENCRYPTION 'Y'",
          "CREATE SCHEMA cov_db2 ENCRYPTION='N'",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: all four ENCRYPTION='Y'/'N' probes are accepted for DATABASE, including DEFAULT ENCRYPTION 'Y', unlike the CREATE TABLE option where MSC-03 recorded 'Can't find master key from keyring' — no keyring is needed for the database default. The SCHEMA probe is accepted natively on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "CREATE {DATABASE | SCHEMA} db_name with several create_option combined",
        doc("create-database"),
        [
          "CREATE DATABASE cov_db2 CHARACTER SET utf8mb4 COLLATE utf8mb4_bin ENCRYPTION='N'",
          "CREATE SCHEMA cov_db2 CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
        ],
        {
          note: "create_option repeats space-separated (create-database.html Synopsis). Both probes are accepted natively on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "ALTER {DATABASE | SCHEMA} db_name ... [DEFAULT] CHARACTER SET [=] charset_name",
        doc("alter-database"),
        [
          "ALTER DATABASE cov_db2 CHARACTER SET utf8mb4",
          "ALTER SCHEMA cov_db2 DEFAULT CHARACTER SET = latin1",
        ],
        { setup: "CREATE DATABASE cov_db2;" },
      ),
      item(
        "ALTER {DATABASE | SCHEMA} db_name ... [DEFAULT] COLLATE [=] collation_name",
        doc("alter-database"),
        [
          "ALTER DATABASE cov_db2 COLLATE utf8mb4_bin",
          "ALTER DATABASE cov_db2 DEFAULT COLLATE = utf8mb4_0900_ai_ci",
          "ALTER SCHEMA cov_db2 COLLATE utf8mb4_bin",
        ],
        {
          note: "The SCHEMA probe is accepted natively on the pinned 8.4.13.1 server.",
          setup: "CREATE DATABASE cov_db2;",
        },
      ),
      item(
        "ALTER {DATABASE | SCHEMA} db_name with several alter_option combined",
        doc("alter-database"),
        [
          "ALTER DATABASE cov_db2 CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
          "ALTER SCHEMA cov_db2 DEFAULT CHARACTER SET = utf8mb4 READ ONLY = 0",
        ],
        {
          note: "alter_option repeats space-separated (alter-database.html Synopsis); options may be mixed when the database is writable before or after (alter-database.html), hence READ ONLY = 0 here. Both probes are accepted natively on the pinned 8.4.13.1 server.",
          setup: "CREATE DATABASE cov_db2;",
        },
      ),
      item(
        "ALTER {DATABASE | SCHEMA} db_name ... [DEFAULT] ENCRYPTION [=] {'Y' | 'N'}",
        doc("alter-database"),
        [
          "ALTER DATABASE cov_db2 ENCRYPTION='N'",
          "ALTER DATABASE cov_db2 ENCRYPTION='Y'",
          "ALTER DATABASE cov_db2 DEFAULT ENCRYPTION 'N'",
          "ALTER DATABASE cov_db2 DEFAULT ENCRYPTION 'Y'",
          "ALTER SCHEMA cov_db2 ENCRYPTION='N'",
        ],
        {
          note: "Native-confirmed on the pinned 8.4.13.1 server: all four ENCRYPTION='Y'/'N' probes are accepted for DATABASE, including DEFAULT ENCRYPTION 'Y', as on CREATE DATABASE — no keyring is needed for the database default, unlike the CREATE TABLE option of MSC-03. The SCHEMA probe is accepted natively on the pinned 8.4.13.1 server.",
          setup: "CREATE DATABASE cov_db2;",
        },
      ),
      item(
        "ALTER {DATABASE | SCHEMA} db_name ... READ ONLY [=] {DEFAULT | 0} (writable outcomes)",
        doc("alter-database"),
        [
          "ALTER DATABASE cov_db2 READ ONLY=0",
          "ALTER DATABASE cov_db2 READ ONLY = DEFAULT",
          "ALTER DATABASE cov_db2 READ ONLY 0",
          "ALTER SCHEMA cov_db2 READ ONLY = 0",
        ],
        {
          note: "READ ONLY = 1 is the next item: its DATABASE probe is accepted natively, but the current harness cannot clean up after it; the SCHEMA probe shares that skip and has not run natively (see that item's skipNative). READ ONLY cannot be enabled for the system schemas mysql, information_schema and performance_schema (alter-database.html). The SCHEMA probe is accepted natively on the pinned 8.4.13.1 server.",
          setup: "CREATE DATABASE cov_db2;",
        },
      ),
      item(
        "ALTER {DATABASE | SCHEMA} db_name ... READ ONLY = 1",
        doc("alter-database"),
        ["ALTER DATABASE cov_db2 READ ONLY=1", "ALTER SCHEMA cov_db2 READ ONLY=1"],
        {
          note: "The SCHEMA probe shares this item's skipNative and has not run natively, so no read-only database can leak (the whole item is skipped natively).",
          setup: "CREATE DATABASE cov_db2;",
          skipNative:
            "Native run on the pinned 8.4.13.1 server (the parent's review probes): the DATABASE probe is accepted, but the harness then fails twice at cleanup with \"Schema 'cov_db2' is in read only mode.\" — once in database cleanup, because dropNewDatabases runs before cleanup and cannot DROP DATABASE a read-only database (alter-database.html), and once in cleanup. The item stays skipNative because the current harness cannot clean up after it; the SCHEMA probe shares the skip and has not run natively; a harness decision (for example running cleanup before the first sweep) belongs to MSC-06.",
        },
      ),
      item(
        "ALTER {DATABASE | SCHEMA} (no db_name: the default database) ...",
        doc("alter-database"),
        [
          "ALTER DATABASE CHARACTER SET latin1",
          "ALTER DATABASE DEFAULT COLLATE = utf8mb4_bin",
          "ALTER DATABASE DEFAULT ENCRYPTION='N'",
          "ALTER DATABASE READ ONLY = 0",
          "ALTER SCHEMA CHARACTER SET utf8mb4",
        ],
        {
          note: "Without a name the statement applies to the default database and errors when there is none (alter-database.html); the native check's session default database is cov_db, dropped and recreated around each probe, so no residue is left. Native-confirmed on the pinned 8.4.13.1 server: DEFAULT ENCRYPTION='N' and writable READ ONLY = 0 are accepted, while the omitted-DEFAULT ENCRYPTION='N' form is refused (syntax error near '='N'': without DEFAULT, ENCRYPTION parses as the database name) despite the optional DEFAULT in the synopsis, so that form is a rejection probe. The SCHEMA probe covers the synonym.",
          rejects: ["ALTER DATABASE ENCRYPTION='N'"],
        },
      ),
      item(
        "DROP {DATABASE | SCHEMA} db_name",
        doc("drop-database"),
        ["DROP DATABASE cov_db2", "DROP SCHEMA cov_db3"],
        { setup: "CREATE DATABASE cov_db2;\nCREATE DATABASE cov_db3;" },
      ),
      item(
        "DROP {DATABASE | SCHEMA} IF EXISTS db_name",
        doc("drop-database"),
        ["DROP DATABASE IF EXISTS cov_db2", "DROP SCHEMA IF EXISTS cov_db9"],
        {
          note: "IF EXISTS prevents the error a missing database would otherwise raise (drop-database.html), hence the rejection probe; a note is generated for the missing cov_db9.",
          rejects: ["DROP DATABASE cov_db9"],
          setup: "CREATE DATABASE cov_db2;",
        },
      ),
    ],
    title: "Databases",
  },
  {
    items: [
      item(
        "CREATE VIEW view_name AS select_statement",
        doc("create-view"),
        ["CREATE VIEW cov_vw AS SELECT 1", "CREATE VIEW cov_vw AS SELECT a, b FROM cov_vt"],
        {
          note: "Rejection probes: CREATE VIEW has no IF NOT EXISTS (create-view.html Synopsis; MYO-08 lists it), and a view definition cannot refer to a TEMPORARY table (create-view.html) — both refused natively on the pinned 8.4.13.1 server. The setup's TEMPORARY table dies with the probe session.",
          rejects: [
            "CREATE VIEW IF NOT EXISTS cov_vw AS SELECT 1",
            "CREATE VIEW cov_vw AS SELECT a FROM cov_tmp",
          ],
          setup: `${viewTable}\nCREATE TEMPORARY TABLE cov_tmp (a INT);`,
        },
      ),
      item(
        "CREATE VIEW [db_name.]view_name AS select_statement (qualified name; TABLE, VALUES and WITH sources)",
        doc("create-view"),
        [
          "CREATE VIEW cov_db.cov_vw AS SELECT 1",
          "CREATE VIEW cov_vw AS TABLE cov_vt",
          "CREATE VIEW cov_vw AS SELECT * FROM (VALUES ROW(1, 2), ROW(3, 4)) AS cov_vals",
          "CREATE VIEW cov_vw AS WITH cov_cte AS (SELECT a FROM cov_vt) SELECT a FROM cov_cte",
        ],
        {
          note: "db_name.view_name qualifies the view (create-view.html); the select_statement can be replaced by a TABLE statement or take a VALUES statement as its source, which needs an AS alias (create-view.html, values.html, create-table-select.html), and can start with WITH (with.html). All four probes are accepted natively on the pinned 8.4.13.1 server.",
          setup: viewTable,
        },
      ),
      item(
        "CREATE OR REPLACE VIEW view_name AS select_statement",
        doc("create-view"),
        [
          "CREATE OR REPLACE VIEW cov_vw AS SELECT b FROM cov_vt",
          "CREATE OR REPLACE VIEW cov_vw2 AS SELECT 1",
        ],
        {
          note: "OR REPLACE replaces an existing view and creates a missing one (create-view.html). Rejection probe: OR REPLACE over a table is refused (ADR 0069 Decision 5.2) — refused natively on the pinned 8.4.13.1 server.",
          rejects: ["CREATE OR REPLACE VIEW cov_vt AS SELECT 1"],
          setup: `${viewTable}\nCREATE VIEW cov_vw AS SELECT a FROM cov_vt;`,
        },
      ),
      item(
        "CREATE VIEW ... ALGORITHM = {UNDEFINED | MERGE | TEMPTABLE}",
        doc("create-view"),
        [
          "CREATE ALGORITHM = UNDEFINED VIEW cov_vw AS SELECT a FROM cov_vt",
          "CREATE ALGORITHM = MERGE VIEW cov_vw AS SELECT a FROM cov_vt",
          "CREATE ALGORITHM = TEMPTABLE VIEW cov_vw AS SELECT a FROM cov_vt",
        ],
        { setup: viewTable },
      ),
      item(
        "CREATE VIEW ... DEFINER = user",
        doc("create-view"),
        [
          "CREATE DEFINER = CURRENT_USER VIEW cov_vw AS SELECT 1",
          "CREATE DEFINER = CURRENT_USER() VIEW cov_vw AS SELECT 1",
          "CREATE DEFINER = 'cov_definer'@'localhost' VIEW cov_vw AS SELECT 1",
          "CREATE DEFINER = cov_definer@localhost VIEW cov_vw AS SELECT 1",
        ],
        {
          note: "The user value is 'user_name'@'host_name', CURRENT_USER or CURRENT_USER() (create-view.html); the account forms are probed quoted and unquoted. The named account is created in setup and dropped in cleanup (MSC-04); the CURRENT_USER forms need no account. Native-confirmed on the pinned 8.4.13.1 server: the unquoted account form parses, the root of the pinned server may name another definer, and the setup/cleanup pair leaves no server-state difference.",
          ...withDefiner(),
        },
      ),
      item(
        "CREATE VIEW ... SQL SECURITY {DEFINER | INVOKER}",
        doc("create-view"),
        [
          "CREATE SQL SECURITY DEFINER VIEW cov_vw AS SELECT 1",
          "CREATE SQL SECURITY INVOKER VIEW cov_vw AS SELECT 1",
        ],
        {
          note: "Privilege checking happens when the view is invoked, not at CREATE VIEW, so SQL SECURITY INVOKER needs no account here (create-view.html).",
        },
      ),
      item(
        "CREATE VIEW view_name (column_list) AS select_statement",
        doc("create-view"),
        [
          "CREATE VIEW cov_vw (x, y) AS SELECT a, b FROM cov_vt",
          "CREATE VIEW cov_vw (x) AS SELECT a FROM cov_vt",
        ],
        {
          note: "The number of names in column_list must equal the number of columns the SELECT retrieves (create-view.html), hence the rejection probe — refused natively on the pinned 8.4.13.1 server.",
          rejects: ["CREATE VIEW cov_vw (x, y, z) AS SELECT a, b FROM cov_vt"],
          setup: viewTable,
        },
      ),
      item(
        "CREATE VIEW ... AS select_statement WITH [CASCADED | LOCAL] CHECK OPTION",
        doc("create-view"),
        [
          "CREATE VIEW cov_vw AS SELECT a FROM cov_vt WHERE a > 0 WITH CHECK OPTION",
          "CREATE VIEW cov_vw AS SELECT a FROM cov_vt WHERE a > 0 WITH CASCADED CHECK OPTION",
          "CREATE VIEW cov_vw AS SELECT a FROM cov_vt WHERE a > 0 WITH LOCAL CHECK OPTION",
        ],
        {
          note: "WITH CHECK OPTION constrains writes through an updatable view (create-view.html); these probes select one table with a WHERE clause, which is updatable.",
          setup: viewTable,
        },
      ),
      item(
        "ALTER VIEW [db_name.]view_name [(column_list)] AS select_statement",
        doc("alter-view"),
        [
          "ALTER VIEW cov_vw AS SELECT b FROM cov_vt",
          "ALTER VIEW cov_vw (x) AS SELECT a FROM cov_vt",
          "ALTER VIEW cov_db.cov_vw AS SELECT a FROM cov_vt",
          "ALTER VIEW cov_vw (x, y) AS SELECT a, b FROM cov_vt",
        ],
        {
          note: "ALTER VIEW changes the definition of a view that must exist (alter-view.html). Rejection probes: AS is required (alter-view.html Synopsis; MYO-08 lists ALTER VIEW without AS), and ALTER VIEW of a table is refused (ADR 0069 Decision 5.2, error 1347) — both refused natively on the pinned 8.4.13.1 server. The qualified-name and multi-column-list probes are accepted natively on the pinned 8.4.13.1 server.",
          rejects: ["ALTER VIEW cov_vw SELECT a FROM cov_vt", "ALTER VIEW cov_vt AS SELECT 1"],
          setup: `${viewTable}\nCREATE VIEW cov_vw AS SELECT a FROM cov_vt;`,
        },
      ),
      item(
        "ALTER VIEW ... [ALGORITHM = {UNDEFINED | MERGE | TEMPTABLE}] [DEFINER = user] [SQL SECURITY {DEFINER | INVOKER}] ... [WITH [CASCADED | LOCAL] CHECK OPTION]",
        doc("alter-view"),
        [
          "ALTER ALGORITHM = TEMPTABLE VIEW cov_vw AS SELECT a FROM cov_vt",
          "ALTER ALGORITHM = UNDEFINED VIEW cov_vw AS SELECT a FROM cov_vt",
          "ALTER ALGORITHM = MERGE VIEW cov_vw AS SELECT a FROM cov_vt",
          "ALTER SQL SECURITY INVOKER VIEW cov_vw AS SELECT a FROM cov_vt WITH CASCADED CHECK OPTION",
          "ALTER SQL SECURITY DEFINER VIEW cov_vw AS SELECT a FROM cov_vt",
          "ALTER VIEW cov_vw AS SELECT a FROM cov_vt WHERE a > 0 WITH CHECK OPTION",
          "ALTER VIEW cov_vw AS SELECT a FROM cov_vt WHERE a > 0 WITH LOCAL CHECK OPTION",
          "ALTER DEFINER = 'cov_definer'@'localhost' VIEW cov_vw AS SELECT a FROM cov_vt",
          "ALTER DEFINER = CURRENT_USER VIEW cov_vw AS SELECT a FROM cov_vt",
          "ALTER DEFINER = CURRENT_USER() VIEW cov_vw AS SELECT a FROM cov_vt",
          "ALTER DEFINER = cov_definer@localhost VIEW cov_vw AS SELECT a FROM cov_vt",
        ],
        {
          note: "ALTER VIEW takes the same characteristic clauses as CREATE VIEW (alter-view.html); the DEFINER probes' account is created in setup and dropped in cleanup. All eleven probes are accepted natively on the pinned 8.4.13.1 server, including ALGORITHM UNDEFINED and MERGE, SQL SECURITY DEFINER, CHECK OPTION and LOCAL CHECK OPTION, and the CURRENT_USER, CURRENT_USER() and unquoted-account DEFINER forms.",
          ...withDefiner(`${viewTable}\nCREATE VIEW cov_vw AS SELECT a FROM cov_vt;`),
        },
      ),
      item(
        "DROP VIEW view_name [, view_name] ...",
        doc("drop-view"),
        ["DROP VIEW cov_vw", "DROP VIEW cov_vw, cov_vw2"],
        {
          note: "Rejection probe: DROP VIEW of a table is refused (ADR 0069 Decision 5.2, error 1347) — refused natively on the pinned 8.4.13.1 server. In 8.4 a DROP VIEW list is all or nothing (drop-view.html).",
          rejects: ["DROP VIEW cov_vt"],
          setup: `${viewTable}\nCREATE VIEW cov_vw AS SELECT a FROM cov_vt;\nCREATE VIEW cov_vw2 AS SELECT b FROM cov_vt;`,
        },
      ),
      item(
        "DROP VIEW [IF EXISTS] view_name [, view_name] ... [RESTRICT | CASCADE]",
        doc("drop-view"),
        [
          "DROP VIEW IF EXISTS cov_vw",
          "DROP VIEW IF EXISTS cov_vw9",
          "DROP VIEW cov_vw RESTRICT",
          "DROP VIEW cov_vw CASCADE",
        ],
        {
          note: "IF EXISTS turns the missing-view error into a note, and RESTRICT and CASCADE are parsed and ignored (drop-view.html).",
          setup: "CREATE VIEW cov_vw AS SELECT 1;",
        },
      ),
    ],
    title: "Views",
  },
  {
    items: [
      item(
        "CREATE TRIGGER trigger_name {BEFORE | AFTER} {INSERT | UPDATE | DELETE} ON tbl_name FOR EACH ROW trigger_body",
        doc("create-trigger"),
        [
          "CREATE TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1",
          "CREATE TRIGGER cov_tr AFTER INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1",
          "CREATE TRIGGER cov_tr BEFORE UPDATE ON cov_tt FOR EACH ROW SET @cov_x = 1",
          "CREATE TRIGGER cov_tr AFTER UPDATE ON cov_tt FOR EACH ROW SET @cov_x = 1",
          "CREATE TRIGGER cov_tr BEFORE DELETE ON cov_tt FOR EACH ROW SET @cov_x = 1",
          "CREATE TRIGGER cov_tr AFTER DELETE ON cov_tt FOR EACH ROW SET @cov_x = 1",
        ],
        {
          note: "One probe per trigger_time x trigger_event combination of the Synopsis; the body never runs at CREATE TRIGGER and SET of a user variable is permitted in trigger bodies. Rejection probes: a trigger cannot be associated with a view or a TEMPORARY table (create-trigger.html), and MySQL triggers are FOR EACH ROW only, so FOR EACH STATEMENT is refused (MYO-08 lists it) — all refused natively on the pinned 8.4.13.1 server. Any SET @cov_ assignment in this item, including its rejects and setup, is MYS-owned for MYO-01 counts (ADR 0072 Decision 8.1; ADR 0069 Decision 1.2).",
          rejects: [
            "CREATE TRIGGER cov_tr BEFORE INSERT ON cov_vw FOR EACH ROW SET @cov_x = 1",
            "CREATE TRIGGER cov_tr BEFORE INSERT ON cov_tmp FOR EACH ROW SET @cov_x = 1",
            "CREATE TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH STATEMENT SET @cov_x = 1",
          ],
          setup: `${triggerTable}\nCREATE VIEW cov_vw AS SELECT a FROM cov_tt;\nCREATE TEMPORARY TABLE cov_tmp (a INT);`,
        },
      ),
      item(
        "CREATE TRIGGER ... FOR EACH ROW trigger_body with NEW.col_name and OLD.col_name",
        doc("create-trigger"),
        [
          "CREATE TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET NEW.a = 1",
          "CREATE TRIGGER cov_tr BEFORE UPDATE ON cov_tt FOR EACH ROW SET NEW.a = OLD.a + 1",
          "CREATE TRIGGER cov_tr BEFORE DELETE ON cov_tt FOR EACH ROW SET @cov_x = OLD.a",
        ],
        {
          note: "OLD.col_name refers to the row before an UPDATE or DELETE and NEW.col_name to the row after an INSERT or UPDATE (create-trigger.html); the columns must exist at CREATE. Rejection probes: NEW in a DELETE trigger, OLD in an INSERT trigger and assigning NEW in an AFTER trigger are refused (ADR 0069 Decision 10.2, errors 1362 and 1363) — refused natively on the pinned 8.4.13.1 server. Any SET @cov_ assignment in this item, including its rejects and setup, is MYS-owned for MYO-01 counts (ADR 0072 Decision 8.1; ADR 0069 Decision 1.2).",
          rejects: [
            "CREATE TRIGGER cov_tr BEFORE DELETE ON cov_tt FOR EACH ROW SET @cov_x = NEW.a",
            "CREATE TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = OLD.a",
            "CREATE TRIGGER cov_tr AFTER INSERT ON cov_tt FOR EACH ROW SET NEW.a = 1",
          ],
          setup: triggerTable,
        },
      ),
      item(
        "CREATE TRIGGER [IF NOT EXISTS] trigger_name ...",
        doc("create-trigger"),
        [
          "CREATE TRIGGER IF NOT EXISTS cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1",
          "CREATE TRIGGER IF NOT EXISTS cov_tr2 AFTER UPDATE ON cov_tt FOR EACH ROW SET @cov_x = 1",
        ],
        {
          note: "IF NOT EXISTS prevents the duplicate-trigger error (create-trigger.html), hence the rejection probe — refused natively on the pinned 8.4.13.1 server. Any SET @cov_ assignment in this item, including its rejects and setup, is MYS-owned for MYO-01 counts (ADR 0072 Decision 8.1; ADR 0069 Decision 1.2).",
          rejects: ["CREATE TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 2"],
          setup: `${triggerTable}\nCREATE TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1;`,
        },
      ),
      item(
        "CREATE TRIGGER ... DEFINER = user ...",
        doc("create-trigger"),
        [
          "CREATE DEFINER = CURRENT_USER TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1",
          "CREATE DEFINER = CURRENT_USER() TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1",
          "CREATE DEFINER = 'cov_definer'@'localhost' TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1",
          "CREATE DEFINER = cov_definer@localhost TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1",
        ],
        {
          note: "The DEFINER account is created in setup and dropped in cleanup (MSC-04). All four probes are accepted natively on the pinned 8.4.13.1 server: the root may name another definer, and the setup/cleanup pair leaves no server-state difference. Any SET @cov_ assignment in this item, including its rejects and setup, is MYS-owned for MYO-01 counts (ADR 0072 Decision 8.1; ADR 0069 Decision 1.2).",
          ...withDefiner(triggerTable),
        },
      ),
      item(
        "CREATE TRIGGER ... [{FOLLOWS | PRECEDES} other_trigger_name] trigger_body",
        doc("create-trigger"),
        [
          "CREATE TRIGGER cov_tr2 BEFORE INSERT ON cov_tt FOR EACH ROW FOLLOWS cov_tr SET @cov_x = 2",
          "CREATE TRIGGER cov_tr2 BEFORE INSERT ON cov_tt FOR EACH ROW PRECEDES cov_tr SET @cov_x = 2",
        ],
        {
          note: "FOLLOWS and PRECEDES name an existing trigger with the same trigger event and action time (create-trigger.html). Rejection probe: a missing FOLLOWS target is refused (ADR 0069 Decision 10.1, error 3062) — refused natively on the pinned 8.4.13.1 server. Any SET @cov_ assignment in this item, including its rejects and setup, is MYS-owned for MYO-01 counts (ADR 0072 Decision 8.1; ADR 0069 Decision 1.2).",
          rejects: [
            "CREATE TRIGGER cov_tr2 BEFORE INSERT ON cov_tt FOR EACH ROW FOLLOWS cov_nope SET @cov_x = 2",
          ],
          setup: `${triggerTable}\nCREATE TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1;`,
        },
      ),
      item(
        "CREATE TRIGGER [db_name.]trigger_name ... ON tbl_name (trigger and table in the same database)",
        doc("create-trigger"),
        ["CREATE TRIGGER cov_db.cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1"],
        {
          note: "The trigger's database must be its table's (ADR 0069 Decision 10.1, error 1435), hence the first rejection probe naming cov_db2 — refused natively on the pinned 8.4.13.1 server. MySQL has no ALTER TRIGGER (ADR 0069 Decision 10.1; MYO-08 lists it), hence the second rejection probe, also refused natively. Any SET @cov_ assignment in this item, including its rejects and setup, is MYS-owned for MYO-01 counts (ADR 0072 Decision 8.1; ADR 0069 Decision 1.2).",
          rejects: [
            "CREATE TRIGGER cov_db2.cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1",
            "ALTER TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1",
          ],
          setup: `${triggerTable}\nCREATE DATABASE cov_db2;`,
        },
      ),
      item(
        "DROP TRIGGER [IF EXISTS] [schema_name.]trigger_name",
        doc("drop-trigger"),
        [
          "DROP TRIGGER cov_tr",
          "DROP TRIGGER IF EXISTS cov_tr",
          "DROP TRIGGER IF EXISTS cov_tr9",
          "DROP TRIGGER cov_db.cov_tr",
        ],
        {
          note: "IF EXISTS turns the missing-trigger error into a note (drop-trigger.html), hence the rejection probe — refused natively on the pinned 8.4.13.1 server. The SET @cov_ assignment in this item's setup is MYS-owned for MYO-01 counts (ADR 0072 Decision 8.1; ADR 0069 Decision 1.2).",
          rejects: ["DROP TRIGGER cov_tr9"],
          setup: `${triggerTable}\nCREATE TRIGGER cov_tr BEFORE INSERT ON cov_tt FOR EACH ROW SET @cov_x = 1;`,
        },
      ),
    ],
    title: "Triggers",
  },
  {
    items: [
      item(
        "CREATE PROCEDURE sp_name ([proc_parameter, ...]) routine_body",
        doc("create-procedure"),
        [
          "CREATE PROCEDURE cov_pr() SELECT 1",
          "CREATE PROCEDURE cov_pr() BEGIN SELECT 1; SELECT 2; END",
          "CREATE PROCEDURE cov_db.cov_pr() SELECT 1",
        ],
        {
          note: "A routine_body is one SQL statement or a BEGIN ... END compound statement (create-procedure.html); the server reads the whole body as one statement, so no DELIMITER is needed, and the name can be db_name.sp_name. A procedure body may return result sets, unlike a function's.",
        },
      ),
      item(
        "CREATE PROCEDURE | FUNCTION [IF NOT EXISTS] sp_name (...) ...",
        doc("create-procedure"),
        [
          "CREATE PROCEDURE IF NOT EXISTS cov_pr() SELECT 1",
          "CREATE PROCEDURE IF NOT EXISTS cov_pr2() SELECT 1",
          "CREATE FUNCTION IF NOT EXISTS cov_fn() RETURNS INT DETERMINISTIC RETURN 1",
          "CREATE FUNCTION IF NOT EXISTS cov_fn2() RETURNS INT DETERMINISTIC RETURN 1",
        ],
        {
          note: "IF NOT EXISTS prevents the duplicate-routine error and is supported by both CREATE PROCEDURE and CREATE FUNCTION (create-procedure.html), hence the first rejection probe — refused natively on the pinned 8.4.13.1 server. MySQL has no CREATE OR REPLACE PROCEDURE (ADR 0069 Decision 2.4; MYO-08 lists it), hence the second, also refused natively. The setup creates cov_pr and cov_fn, so the cov_fn probe hits an existing function and the cov_fn2 probe a new one; both function probes are accepted natively on the pinned 8.4.13.1 server.",
          rejects: [
            "CREATE PROCEDURE cov_pr() SELECT 2",
            "CREATE OR REPLACE PROCEDURE cov_pr() SELECT 1",
          ],
          setup:
            "CREATE PROCEDURE cov_pr() SELECT 1;\nCREATE FUNCTION cov_fn() RETURNS INT DETERMINISTIC RETURN 1;",
        },
      ),
      item(
        "CREATE PROCEDURE sp_name ([IN | OUT | INOUT] param_name type, ...) routine_body",
        doc("create-procedure"),
        [
          "CREATE PROCEDURE cov_pr(IN cov_p INT) SELECT cov_p",
          "CREATE PROCEDURE cov_pr(OUT cov_p INT) BEGIN SET cov_p = 1; END",
          "CREATE PROCEDURE cov_pr(INOUT cov_p INT) SET cov_p = cov_p + 1",
          "CREATE PROCEDURE cov_pr(cov_p INT, cov_q VARCHAR(20)) SELECT cov_p, cov_q",
        ],
        {
          note: "proc_parameter takes an optional IN | OUT | INOUT mode, defaulting to IN (create-procedure.html); parameters are assigned with the local SET of set-variable.html.",
        },
      ),
      item(
        "CREATE FUNCTION sp_name ([func_parameter, ...]) RETURNS type routine_body",
        doc("create-procedure"),
        [
          "CREATE FUNCTION cov_fn() RETURNS INT DETERMINISTIC RETURN 1",
          "CREATE FUNCTION cov_fn(cov_p INT) RETURNS INT READS SQL DATA RETURN cov_p + 1",
          "CREATE FUNCTION cov_fn(cov_p INT, cov_q INT) RETURNS INT DETERMINISTIC RETURN cov_p + cov_q",
          "CREATE FUNCTION cov_fn() RETURNS VARCHAR(20) CHARACTER SET utf8mb4 DETERMINISTIC RETURN 'x'",
          "CREATE FUNCTION cov_fn() RETURNS VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DETERMINISTIC RETURN 'x'",
          "CREATE FUNCTION cov_db.cov_fn() RETURNS INT NO SQL RETURN 1",
        ],
        {
          note: "func_parameter has no IN | OUT | INOUT mode (create-procedure.html), and RETURNS type takes the data type syntax of types.ts: COLLATE is allowed only when preceded by a CHARACTER SET specification (create-procedure.html). Every probe declares DETERMINISTIC, NO SQL or READS SQL DATA: native-confirmed on the pinned 8.4.13.1 server, CREATE FUNCTION refuses a function declaring none of the three (error 1418, stored-programs-logging.html; ADR 0069 Decision 8.4) — the rejection probe is refused natively, which shows binary logging is on and log_bin_trust_function_creators off there (the 8.4 defaults). The rule does not apply to procedures or events (stored-programs-logging.html). The multiple-parameter and RETURNS ... CHARACTER SET ... COLLATE probes are accepted natively on the pinned 8.4.13.1 server.",
          rejects: ["CREATE FUNCTION cov_fn() RETURNS INT RETURN 1"],
        },
      ),
      item("CREATE PROCEDURE | FUNCTION ... COMMENT 'string'", doc("create-procedure"), [
        "CREATE PROCEDURE cov_pr() COMMENT 'cov procedure' SELECT 1",
        "CREATE FUNCTION cov_fn() RETURNS INT COMMENT 'cov function' DETERMINISTIC RETURN 1",
      ]),
      item(
        "CREATE PROCEDURE | FUNCTION ... LANGUAGE SQL",
        doc("create-procedure"),
        [
          "CREATE PROCEDURE cov_pr() LANGUAGE SQL SELECT 1",
          "CREATE FUNCTION cov_fn() RETURNS INT LANGUAGE SQL DETERMINISTIC RETURN 1",
        ],
        { note: "LANGUAGE SQL is the only language MySQL 8.4 accepts (create-procedure.html)." },
      ),
      item(
        "CREATE PROCEDURE | FUNCTION ... [NOT] DETERMINISTIC",
        doc("create-procedure"),
        [
          "CREATE PROCEDURE cov_pr() DETERMINISTIC SELECT 1",
          "CREATE PROCEDURE cov_pr() NOT DETERMINISTIC SELECT 1",
          "CREATE FUNCTION cov_fn() RETURNS INT NOT DETERMINISTIC READS SQL DATA RETURN 1",
          "CREATE FUNCTION cov_fn() RETURNS INT DETERMINISTIC NO SQL RETURN 1",
        ],
        {
          note: "With neither keyword the routine is NOT DETERMINISTIC (create-procedure.html). The NOT DETERMINISTIC function probe also declares READS SQL DATA because NOT DETERMINISTIC alone does not satisfy the binary-logging rule (error 1418, stored-programs-logging.html) — native-confirmed on the pinned 8.4.13.1 server: the combined probe is accepted.",
        },
      ),
      item(
        "CREATE PROCEDURE | FUNCTION ... {CONTAINS SQL | NO SQL | READS SQL DATA | MODIFIES SQL DATA}",
        doc("create-procedure"),
        [
          "CREATE PROCEDURE cov_pr() CONTAINS SQL SELECT 1",
          "CREATE PROCEDURE cov_pr() NO SQL SELECT 1",
          "CREATE PROCEDURE cov_pr() READS SQL DATA SELECT 1",
          "CREATE PROCEDURE cov_pr() MODIFIES SQL DATA SELECT 1",
          "CREATE FUNCTION cov_fn() RETURNS INT NO SQL RETURN 1",
          "CREATE FUNCTION cov_fn() RETURNS INT READS SQL DATA RETURN 1",
          "CREATE FUNCTION cov_fn() RETURNS INT DETERMINISTIC CONTAINS SQL RETURN 1",
          "CREATE FUNCTION cov_fn() RETURNS INT DETERMINISTIC MODIFIES SQL DATA RETURN 1",
        ],
        {
          note: "CONTAINS SQL is the default (create-procedure.html), and MySQL does not check that the declaration matches the body (the 'honesty of the creator', create-procedure.html). CONTAINS SQL and MODIFIES SQL DATA alone would not satisfy the binary-logging rule on a function (error 1418), so the two function probes combine them with DETERMINISTIC (stored-programs-logging.html). All eight probes are accepted natively on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "CREATE PROCEDURE | FUNCTION ... SQL SECURITY {DEFINER | INVOKER}",
        doc("create-procedure"),
        [
          "CREATE PROCEDURE cov_pr() SQL SECURITY DEFINER SELECT 1",
          "CREATE PROCEDURE cov_pr() SQL SECURITY INVOKER SELECT 1",
          "CREATE FUNCTION cov_fn() RETURNS INT SQL SECURITY INVOKER DETERMINISTIC RETURN 1",
        ],
        {
          note: "Privilege checking happens when the routine runs, not at CREATE, so SQL SECURITY INVOKER needs no account here (create-procedure.html).",
        },
      ),
      item(
        "CREATE PROCEDURE | FUNCTION ... [characteristic ...] (several characteristics in one statement)",
        doc("create-procedure"),
        [
          "CREATE PROCEDURE cov_pr() COMMENT 'cov' LANGUAGE SQL DETERMINISTIC CONTAINS SQL SQL SECURITY INVOKER SELECT 1",
          "CREATE FUNCTION cov_fn() RETURNS INT READS SQL DATA DETERMINISTIC COMMENT 'cov' SQL SECURITY DEFINER RETURN 1",
        ],
        {
          note: "The Synopsis allows [ characteristic ...], several characteristics in one statement (create-procedure.html); ADR 0069 Decision 8.2 reads them as usable in any order.",
        },
      ),
      item(
        "CREATE PROCEDURE | FUNCTION ... DEFINER = user ...",
        doc("create-procedure"),
        [
          "CREATE DEFINER = CURRENT_USER PROCEDURE cov_pr() SELECT 1",
          "CREATE DEFINER = CURRENT_USER() PROCEDURE cov_pr() SELECT 1",
          "CREATE DEFINER = 'cov_definer'@'localhost' PROCEDURE cov_pr() SELECT 1",
          "CREATE DEFINER = cov_definer@localhost PROCEDURE cov_pr() SELECT 1",
          "CREATE DEFINER = CURRENT_USER FUNCTION cov_fn() RETURNS INT DETERMINISTIC RETURN 1",
          "CREATE DEFINER = CURRENT_USER() FUNCTION cov_fn() RETURNS INT DETERMINISTIC RETURN 1",
          "CREATE DEFINER = 'cov_definer'@'localhost' FUNCTION cov_fn() RETURNS INT DETERMINISTIC RETURN 1",
          "CREATE DEFINER = cov_definer@localhost FUNCTION cov_fn() RETURNS INT DETERMINISTIC RETURN 1",
        ],
        {
          note: "The DEFINER account is created in setup and dropped in cleanup (MSC-04). All eight probes are accepted natively on the pinned 8.4.13.1 server: the root may name another definer (SET_ANY_DEFINER, stored-programs-logging.html), and the setup/cleanup pair leaves no server-state difference.",
          ...withDefiner(),
        },
      ),
      item(
        "ALTER PROCEDURE proc_name [characteristic ...]",
        doc("alter-procedure"),
        [
          "ALTER PROCEDURE cov_pr COMMENT 'cov altered'",
          "ALTER PROCEDURE cov_pr LANGUAGE SQL CONTAINS SQL",
          "ALTER PROCEDURE cov_pr SQL SECURITY INVOKER",
          "ALTER PROCEDURE cov_pr COMMENT 'cov' SQL SECURITY DEFINER",
          "ALTER PROCEDURE cov_pr NO SQL",
          "ALTER PROCEDURE cov_pr READS SQL DATA",
          "ALTER PROCEDURE cov_pr MODIFIES SQL DATA",
        ],
        {
          note: "ALTER PROCEDURE changes characteristics only, never the parameters or the body (alter-procedure.html); its characteristic list has no [NOT] DETERMINISTIC (alter-procedure.html Synopsis), hence the rejection probe — refused natively on the pinned 8.4.13.1 server. The NO SQL, READS SQL DATA and MODIFIES SQL DATA probes are accepted natively on the pinned 8.4.13.1 server.",
          rejects: ["ALTER PROCEDURE cov_pr DETERMINISTIC"],
          setup: "CREATE PROCEDURE cov_pr() SELECT 1;",
        },
      ),
      item(
        "ALTER FUNCTION func_name [characteristic ...]",
        doc("alter-function"),
        [
          "ALTER FUNCTION cov_fn COMMENT 'cov altered'",
          "ALTER FUNCTION cov_fn READS SQL DATA",
          "ALTER FUNCTION cov_fn SQL SECURITY INVOKER LANGUAGE SQL",
          "ALTER FUNCTION cov_fn CONTAINS SQL",
          "ALTER FUNCTION cov_fn NO SQL",
          "ALTER FUNCTION cov_fn MODIFIES SQL DATA",
          "ALTER FUNCTION cov_fn SQL SECURITY DEFINER",
        ],
        {
          note: "MYO-08 lists DETERMINISTIC in ALTER FUNCTION as a rejection probe: the ALTER FUNCTION characteristic list has no [NOT] DETERMINISTIC (alter-function.html Synopsis) — refused natively on the pinned 8.4.13.1 server. The CONTAINS SQL, NO SQL, MODIFIES SQL DATA and SQL SECURITY DEFINER probes are accepted natively on the pinned 8.4.13.1 server.",
          rejects: ["ALTER FUNCTION cov_fn DETERMINISTIC"],
          setup: "CREATE FUNCTION cov_fn() RETURNS INT DETERMINISTIC RETURN 1;",
        },
      ),
      item(
        "CREATE FUNCTION with a built-in name (space required before the parenthesis, create-procedure.html)",
        doc("create-procedure"),
        ["CREATE FUNCTION count () RETURNS INT DETERMINISTIC RETURN 1"],
        {
          note: "A routine named like a built-in SQL function is a syntax error unless a space separates the name from the following parenthesis, when defining the routine or invoking it later (create-procedure.html); ADR 0069 Decision 8.5 records that MySQL accepts the spaced form with a note. The name is a built-in name, so it cannot take the cov_ prefix and stays lower case per the catalog convention. The probe is accepted and the rejection probe is refused natively on the pinned 8.4.13.1 server.",
          rejects: ["CREATE FUNCTION count() RETURNS INT DETERMINISTIC RETURN 1"],
        },
      ),
      item(
        "calls of a built-in-named stored function reach it only when qualified (ADR 0069 Decision 8.5)",
        doc("create-procedure"),
        ["SELECT cov_db.count ()"],
        {
          note: "The setup creates the zero-parameter stored function count; the call must be qualified and keep the space before the parenthesis, which create-procedure.html requires when invoking a built-in-named routine later. The qualified call probe is accepted and the wrong-argument-count rejection probe is refused natively on the pinned 8.4.13.1 server (ADR 0069 Decision 8.5 records error 1318 for this refusal); the dialect refusal belongs to MYO-05, and top-level SELECT parsing itself is MYQ's.",
          rejects: ["SELECT cov_db.count (1, 2)"],
          setup: "CREATE FUNCTION count () RETURNS INT DETERMINISTIC RETURN 1;",
        },
      ),
      item(
        "DROP {PROCEDURE | FUNCTION} [IF EXISTS] sp_name",
        doc("drop-procedure"),
        [
          "DROP PROCEDURE cov_pr",
          "DROP FUNCTION cov_fn",
          "DROP PROCEDURE IF EXISTS cov_pr",
          "DROP FUNCTION IF EXISTS cov_fn9",
        ],
        {
          note: "One name per statement (drop-procedure.html), and IF EXISTS turns the missing-routine error into a note. Procedures and functions have separate name spaces (ADR 0069 Decision 8.1), hence the second rejection probe, which drops the procedure cov_pr as a FUNCTION — refused natively on the pinned 8.4.13.1 server, as is the first (a missing procedure).",
          rejects: ["DROP PROCEDURE cov_pr9", "DROP FUNCTION cov_pr"],
          setup:
            "CREATE PROCEDURE cov_pr() SELECT 1;\nCREATE FUNCTION cov_fn() RETURNS INT DETERMINISTIC RETURN 1;",
        },
      ),
    ],
    title: "Stored procedures and functions",
  },
  {
    items: [
      item(
        "CREATE EVENT event_name ON SCHEDULE AT timestamp [+ INTERVAL interval] ... DO event_body",
        doc("create-event"),
        [
          "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY + INTERVAL 2 HOUR DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_db.cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
        ],
        {
          note: "AT timestamp [+ INTERVAL interval] ... runs the event once (create-event.html); the probes schedule in the future so the event never runs during the check, whatever the event_scheduler setting. A past AT with the default ON COMPLETION NOT PRESERVE drops the event right after creation, with a note (create-event.html). Rejection probe: ON SCHEDULE takes AT or EVERY, and MYO-08 lists ON SCHEDULE with neither — refused natively on the pinned 8.4.13.1 server. The qualified-name probe is accepted natively on the pinned 8.4.13.1 server (ADR 0069 Decision 11.2 writes [db.]name).",
          rejects: ["CREATE EVENT cov_ev ON SCHEDULE 1 DAY DO UPDATE cov_et SET a = a + 1"],
          setup: eventTable,
        },
      ),
      item(
        "CREATE EVENT ... ON SCHEDULE EVERY interval DO event_body",
        doc("create-event"),
        [
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 2 DAY STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 HOUR DISABLE DO UPDATE cov_et SET a = a + 1",
        ],
        {
          note: "EVERY interval repeats the event; without STARTS it starts at creation, so the second probe is DISABLE and never runs (create-event.html).",
          setup: eventTable,
        },
      ),
      item(
        "CREATE EVENT ... ON SCHEDULE EVERY interval STARTS timestamp [+ INTERVAL interval] ...",
        doc("create-event"),
        [
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 2 HOUR STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 MONTH STARTS CURRENT_TIMESTAMP + INTERVAL '1:30' HOUR_MINUTE DO UPDATE cov_et SET a = a + 1",
        ],
        {
          note: "STARTS may add + INTERVAL interval, complex units included (create-event.html).",
          setup: eventTable,
        },
      ),
      item(
        "CREATE EVENT ... ON SCHEDULE EVERY interval [STARTS ...] ENDS timestamp [+ INTERVAL interval] ...",
        doc("create-event"),
        [
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 12 HOUR STARTS CURRENT_TIMESTAMP + INTERVAL 30 MINUTE ENDS CURRENT_TIMESTAMP + INTERVAL 4 WEEK DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 DAY ENDS CURRENT_TIMESTAMP + INTERVAL 1 YEAR DO UPDATE cov_et SET a = a + 1",
        ],
        {
          note: "ENDS stops the repetition and supports + INTERVAL like STARTS (create-event.html). Rejection probe: ENDS before STARTS is refused (ADR 0069 Decision 11.2) — refused natively on the pinned 8.4.13.1 server.",
          rejects: [
            "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 DAY STARTS CURRENT_TIMESTAMP + INTERVAL 1 YEAR ENDS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          ],
          setup: eventTable,
        },
      ),
      item(
        "CREATE EVENT ... ON SCHEDULE EVERY interval: quantity {YEAR | QUARTER | MONTH | WEEK | DAY | HOUR | MINUTE | SECOND | YEAR_MONTH | DAY_HOUR | DAY_MINUTE | DAY_SECOND | HOUR_MINUTE | HOUR_SECOND | MINUTE_SECOND}",
        doc("create-event"),
        [
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 YEAR STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 QUARTER STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 MONTH STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 WEEK STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 DAY STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 HOUR STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 MINUTE STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY 1 SECOND STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY '1-2' YEAR_MONTH STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY '1 2' DAY_HOUR STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY '1 2:3' DAY_MINUTE STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY '1 2:3:4' DAY_SECOND STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY '1:2' HOUR_MINUTE STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY '1:2:3' HOUR_SECOND STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE EVERY '1:2' MINUTE_SECOND STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
        ],
        {
          note: "One probe per interval unit of the Synopsis; the complex units take their quoted multi-field value (create-event.html). All probes STARTS in the future so no event runs during the check.",
          setup: eventTable,
        },
      ),
      item(
        "CREATE EVENT ... [ON COMPLETION [NOT] PRESERVE]",
        doc("create-event"),
        [
          "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY ON COMPLETION PRESERVE DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY ON COMPLETION NOT PRESERVE DO UPDATE cov_et SET a = a + 1",
        ],
        {
          note: "ON COMPLETION PRESERVE keeps the event after its last run; NOT PRESERVE, the default, drops it (create-event.html).",
          setup: eventTable,
        },
      ),
      item(
        "CREATE EVENT ... [ENABLE | DISABLE | DISABLE ON {REPLICA | SLAVE}]",
        doc("create-event"),
        [
          "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY ENABLE DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DISABLE DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DISABLE ON REPLICA DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DISABLE ON SLAVE DO UPDATE cov_et SET a = a + 1",
        ],
        {
          note: "ENABLE is the default; DISABLE ON SLAVE is deprecated in favour of DISABLE ON REPLICA and is stored as DISABLE ON REPLICA (create-event.html; ADR 0069 Decision 11.2) — the DISABLE ON SLAVE probe is accepted natively on the pinned 8.4.13.1 server; how 8.4.13.1 stores it remains to confirm natively (MYO-01).",
          setup: eventTable,
        },
      ),
      item(
        "CREATE EVENT ... [COMMENT 'string']",
        doc("create-event"),
        [
          "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY COMMENT 'cov event' DO UPDATE cov_et SET a = a + 1",
        ],
        {
          note: "The comment is a string literal of up to 64 characters (create-event.html).",
          setup: eventTable,
        },
      ),
      item(
        "CREATE EVENT ... [DEFINER = user] ...",
        doc("create-event"),
        [
          "CREATE DEFINER = CURRENT_USER EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE DEFINER = CURRENT_USER() EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE DEFINER = 'cov_definer'@'localhost' EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE DEFINER = cov_definer@localhost EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
        ],
        {
          note: "The DEFINER account is created in setup and dropped in cleanup (MSC-04). All four probes are accepted natively on the pinned 8.4.13.1 server, and the setup/cleanup pair leaves no server-state difference.",
          ...withDefiner(eventTable),
        },
      ),
      item(
        "CREATE EVENT [IF NOT EXISTS] event_name ...",
        doc("create-event"),
        [
          "CREATE EVENT IF NOT EXISTS cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
          "CREATE EVENT IF NOT EXISTS cov_ev2 ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1",
        ],
        {
          note: "IF NOT EXISTS prevents the duplicate-event error (create-event.html), hence the rejection probe — refused natively on the pinned 8.4.13.1 server.",
          rejects: [
            "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 3 DAY DO UPDATE cov_et SET a = a + 1",
          ],
          setup: `${eventTable}\nCREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1;`,
        },
      ),
      item(
        "CREATE EVENT ... DO event_body (one statement or a BEGIN ... END compound statement)",
        doc("create-event"),
        [
          "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO BEGIN UPDATE cov_et SET a = a + 1; UPDATE cov_et SET a = a + 2; END",
          "CREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO DELETE FROM cov_et",
        ],
        {
          note: "The event body is one SQL statement, or a BEGIN ... END compound statement for several (create-event.html); like a routine body it is read as one statement, without DELIMITER, and never runs at CREATE EVENT.",
          setup: eventTable,
        },
      ),
      item(
        "ALTER EVENT [db_name.]event_name [ON SCHEDULE schedule] [ON COMPLETION [NOT] PRESERVE] [ENABLE | DISABLE | DISABLE ON {REPLICA | SLAVE}] [COMMENT 'string'] [DO event_body]",
        doc("alter-event"),
        [
          "ALTER EVENT cov_ev ON SCHEDULE EVERY 2 DAY STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY",
          "ALTER EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 2 DAY",
          "ALTER EVENT cov_ev ON SCHEDULE EVERY 3 HOUR STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY",
          "ALTER EVENT cov_ev ON SCHEDULE EVERY 5 HOUR STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY ENDS CURRENT_TIMESTAMP + INTERVAL 1 YEAR",
          "ALTER EVENT cov_ev ON COMPLETION PRESERVE",
          "ALTER EVENT cov_ev ON COMPLETION NOT PRESERVE",
          "ALTER EVENT cov_ev ENABLE",
          "ALTER EVENT cov_ev DISABLE",
          "ALTER EVENT cov_ev DISABLE ON REPLICA",
          "ALTER EVENT cov_ev DISABLE ON SLAVE",
          "ALTER EVENT cov_ev COMMENT 'cov altered'",
          "ALTER EVENT cov_ev DO UPDATE cov_et SET a = a + 2",
          "ALTER EVENT cov_db.cov_ev COMMENT 'cov qualified'",
          "ALTER EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 2 DAY ON COMPLETION NOT PRESERVE DISABLE COMMENT 'cov combined' DO UPDATE cov_et SET a = a + 3",
        ],
        {
          note: "ALTER EVENT changes only the clauses given; omitted ones keep their values, and the event must exist (alter-event.html) — the setup creates it. All schedules stay in the future so no body runs during the check. The AT, EVERY, EVERY...ENDS, ON COMPLETION NOT PRESERVE, ENABLE, DISABLE ON REPLICA and DISABLE ON SLAVE, qualified-name and combined-clauses probes are accepted natively on the pinned 8.4.13.1 server.",
          setup: `${eventTable}\nCREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1;`,
        },
      ),
      item(
        "ALTER EVENT event_name RENAME TO new_event_name",
        doc("alter-event"),
        ["ALTER EVENT cov_ev RENAME TO cov_ev2", "ALTER EVENT cov_ev RENAME TO cov_db2.cov_ev"],
        {
          note: "RENAME TO renames the event and may move it to another database with db_name.event_name notation (alter-event.html); there is no RENAME EVENT statement. The setup creates cov_db2 for the move, and the native check's sweep drops it with the moved event.",
          setup: `${eventTable}\nCREATE DATABASE cov_db2;\nCREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1;`,
        },
      ),
      item(
        "ALTER EVENT ... [DEFINER = user] ...",
        doc("alter-event"),
        [
          "ALTER DEFINER = 'cov_definer'@'localhost' EVENT cov_ev COMMENT 'cov definer'",
          "ALTER DEFINER = CURRENT_USER EVENT cov_ev COMMENT 'cov definer'",
          "ALTER DEFINER = CURRENT_USER() EVENT cov_ev COMMENT 'cov definer'",
          "ALTER DEFINER = cov_definer@localhost EVENT cov_ev COMMENT 'cov definer'",
        ],
        {
          note: "ALTER EVENT takes DEFINER like CREATE EVENT (alter-event.html); the account is created in setup and dropped in cleanup. All four probes are accepted natively on the pinned 8.4.13.1 server, and the setup/cleanup pair leaves no server-state difference. The user who alters an event becomes its definer (alter-event.html).",
          ...withDefiner(
            `${eventTable}\nCREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1;`,
          ),
        },
      ),
      item(
        "DROP EVENT [IF EXISTS] event_name",
        doc("drop-event"),
        ["DROP EVENT cov_ev", "DROP EVENT IF EXISTS cov_ev", "DROP EVENT IF EXISTS cov_ev9"],
        {
          note: "IF EXISTS turns the missing-event error into a note (drop-event.html), hence the rejection probe — refused natively on the pinned 8.4.13.1 server. The manual names error 1517 for a missing event while ADR 0069 Decision 11.1 lists 1539: the exact number remains to confirm natively (MYO-01).",
          rejects: ["DROP EVENT cov_ev9"],
          setup: `${eventTable}\nCREATE EVENT cov_ev ON SCHEDULE AT CURRENT_TIMESTAMP + INTERVAL 1 DAY DO UPDATE cov_et SET a = a + 1;`,
        },
      ),
    ],
    title: "Events",
  },
  {
    items: [
      item(
        "[begin_label :] BEGIN [statement_list] END [end_label]",
        doc("begin-end"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN END",
          "CREATE PROCEDURE cov_pr() BEGIN BEGIN SELECT 1; END; SELECT 2; END",
        ],
        {
          note: "The statement_list is optional, so BEGIN END is legal, and blocks nest (begin-end.html). [NOT] ATOMIC is not supported. Although begin-end.html says the parser treats BEGIN [WORK] as the beginning of a BEGIN ... END block, the final native run on the pinned 8.4.13.1 server refuses BEGIN WORK in every variant tried (with and without a semicolon, with or without an END WORK label), so the WORK form is a rejection probe, refused natively; START TRANSACTION remains the transaction form.",
          rejects: ["CREATE PROCEDURE cov_pr() BEGIN WORK SELECT 1; END"],
        },
      ),
      item(
        "[begin_label :] BEGIN ... END [end_label] (statement labels)",
        doc("statement-labels"),
        [
          "CREATE PROCEDURE cov_pr() cov_lab: BEGIN SELECT 1; END cov_lab",
          "CREATE PROCEDURE cov_pr() cov_lab: BEGIN SELECT 1; END",
        ],
        {
          note: "begin_label needs a colon; end_label is optional but must match begin_label and cannot appear without it; labels at one nesting level are distinct and up to 16 characters (statement-labels.html). Rejection probes: an end label without a begin label (MYO-08 lists it) and a mismatched end label (ADR 0069 Decision 6.3, errors 1308 and 1310) — both refused natively on the pinned 8.4.13.1 server.",
          rejects: [
            "CREATE PROCEDURE cov_pr() BEGIN SELECT 1; END cov_lab",
            "CREATE PROCEDURE cov_pr() cov_lab: BEGIN SELECT 1; END cov_other",
          ],
        },
      ),
      item(
        "DECLARE var_name [, var_name] ... type [DEFAULT value]",
        doc("declare-local-variable"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 5; DECLARE cov_w VARCHAR(20) DEFAULT 'x'; SELECT cov_v, cov_w; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v, cov_w INT DEFAULT 1 + 1; SELECT cov_v + cov_w; END",
        ],
        {
          note: "DEFAULT takes an expression, not only a constant, and without it the variable starts as NULL (declare-local-variable.html). Rejection probe: DECLARE must be at the start of the block, before any other statement (declare.html; MSC-04 and MYO-08 list DECLARE after a statement) — refused natively on the pinned 8.4.13.1 server.",
          rejects: ["CREATE PROCEDURE cov_pr() BEGIN SELECT 1; DECLARE cov_v INT; END"],
        },
      ),
      item(
        "SET local_var_name = expr [, local_var_name = expr] ... (local variable and parameter assignment)",
        doc("set-variable"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; SET cov_v = 1; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT; DECLARE cov_w INT; SET cov_v = 1, cov_w = 2; SELECT cov_v + cov_w; END",
          "CREATE PROCEDURE cov_pr(IN cov_p INT) BEGIN SET cov_p = cov_p + 1; SELECT cov_p; END",
        ],
        {
          note: "SET assigns stored program local variables and parameters as well as user and system variables (set-variable.html), and several assignments can be comma-separated. The session-level SET forms belong to session.ts (MYS).",
        },
      ),
      item(
        "DECLARE condition_name CONDITION FOR {mysql_error_code | SQLSTATE [VALUE] sqlstate_value}",
        doc("declare-condition"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cond CONDITION FOR 1051; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cond CONDITION FOR SQLSTATE '42S02'; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cond CONDITION FOR SQLSTATE VALUE '42S02'; SELECT 1; END",
        ],
        {
          note: "Error code 0 and SQLSTATE values starting with '00' mean success and must not be used (declare-condition.html). Rejection probe: a malformed SQLSTATE is a bad SQLSTATE error (ADR 0069 Decision 6.3, error 1407; signal.html) — refused natively on the pinned 8.4.13.1 server.",
          rejects: [
            "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cond CONDITION FOR SQLSTATE '4202'; SELECT 1; END",
          ],
        },
      ),
      item(
        "DECLARE {CONTINUE | EXIT | UNDO} HANDLER FOR condition_value [, ...] statement",
        doc("declare-handler"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION SET @cov_x = 1; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE EXIT HANDLER FOR SQLWARNING SET @cov_x = 1; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR NOT FOUND SET @cov_x = 1; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN SET @cov_x = 1; SET @cov_y = 2; END; SELECT 1; END",
        ],
        {
          note: "The handler statement is a simple statement or a BEGIN ... END compound statement (declare-handler.html). Rejection probes: UNDO is not supported (declare-handler.html), and a handler declared before a variable declaration violates the declaration order (declare.html; MSC-04 and MYO-08 list it) — both refused natively on the pinned 8.4.13.1 server. The SET @cov_ assignments in these probes and rejects are MYS-owned for MYO-01 counts (ADR 0072 Decision 8.1; ADR 0069 Decision 1.2), and are kept unsimplified.",
          rejects: [
            "CREATE PROCEDURE cov_pr() BEGIN DECLARE UNDO HANDLER FOR SQLEXCEPTION SET @cov_x = 1; SELECT 1; END",
            "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION SET @cov_x = 1; DECLARE cov_v INT; SELECT 1; END",
          ],
        },
      ),
      item(
        "DECLARE ... HANDLER FOR condition_value: {mysql_error_code | SQLSTATE [VALUE] sqlstate_value | condition_name | SQLWARNING | NOT FOUND | SQLEXCEPTION} [, ...]",
        doc("declare-handler"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR 1051 SET @cov_x = 1; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR SQLSTATE '42S02' SET @cov_x = 1; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR SQLSTATE VALUE '42S02' SET @cov_x = 1; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cond CONDITION FOR 1051; DECLARE CONTINUE HANDLER FOR cov_cond SET @cov_x = 1; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR 1051, SQLSTATE '42S02' SET @cov_x = 1; SELECT 1; END",
        ],
        {
          note: "One probe per condition_value form of the Synopsis, plus a list of several values (declare-handler.html); the condition_name form follows the declare-condition.html example. The SET @cov_ assignments in these probes are MYS-owned for MYO-01 counts (ADR 0072 Decision 8.1; ADR 0069 Decision 1.2), and are kept unsimplified.",
        },
      ),
      item(
        "DECLARE order: variables and conditions before cursors, cursors before handlers",
        doc("declare"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT; DECLARE cov_cond CONDITION FOR 1051; DECLARE cov_cur CURSOR FOR SELECT 1; DECLARE CONTINUE HANDLER FOR SQLEXCEPTION SET @cov_x = 1; SELECT cov_v; END",
        ],
        {
          note: "DECLARE is permitted only inside BEGIN ... END and must be at its start; variable and condition declarations come before cursor declarations, and cursor declarations before handler declarations (declare.html). The cursor-after-handler rejection probe sits with the cursor DECLARE item of the flow control and cursors section. The SET @cov_ assignment in this probe is MYS-owned for MYO-01 counts (ADR 0072 Decision 8.1; ADR 0069 Decision 1.2), and is kept unsimplified.",
        },
      ),
      item(
        "SELECT ... INTO var_name (routine-local INTO into a local variable or parameter, select-into.html)",
        doc("select-into"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT; SELECT a INTO cov_v FROM cov_ct; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr(OUT cov_p INT) BEGIN SELECT a INTO cov_p FROM cov_ct; SELECT cov_p; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT; SELECT a FROM cov_ct INTO cov_v; SELECT cov_v; END",
        ],
        {
          note: "var_list can be a stored program local variable or parameter, and INTO can appear before FROM or at the end of the SELECT (select-into.html); routine-local INTO is owned by MYO, while SELECT ... INTO OUTFILE/DUMPFILE and top-level INTO @var belong to MYS/MYQ. All three probes are accepted natively on the pinned 8.4.13.1 server.",
          setup: cursorTable,
        },
      ),
    ],
    title: "Compound statements: blocks and declarations",
  },
  {
    items: [
      item(
        "IF search_condition THEN statement_list [ELSEIF search_condition THEN statement_list] ... [ELSE statement_list] END IF",
        doc("if"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 1; IF cov_v = 1 THEN SELECT 1; END IF; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 1; IF cov_v = 1 THEN SELECT 1; ELSE SELECT 2; END IF; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 1; IF cov_v = 1 THEN SELECT 1; ELSEIF cov_v = 2 THEN SELECT 2; ELSE SELECT 3; END IF; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 1; IF cov_v = 1 THEN SELECT 1; ELSEIF cov_v = 2 THEN SELECT 2; ELSEIF cov_v = 3 THEN SELECT 3; ELSE SELECT 4; END IF; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 1; IF cov_v = 1 THEN SELECT 1; SELECT 2; ELSE SELECT 3; SELECT 4; END IF; SELECT cov_v; END",
        ],
        {
          note: "IF ... END IF with optional ELSEIF and ELSE (if.html); this is the IF statement, not the IF() function (if.html). An empty statement_list is not permitted (if.html), hence the rejection probe — refused natively on the pinned 8.4.13.1 server. The repeated-ELSEIF and multi-statement-branch probes are accepted natively on the pinned 8.4.13.1 server.",
          rejects: [
            "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 1; IF cov_v = 1 THEN END IF; SELECT cov_v; END",
          ],
        },
      ),
      item(
        "CASE case_value WHEN when_value THEN statement_list [WHEN ...] ... [ELSE statement_list] END CASE (simple CASE)",
        doc("case"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 1; CASE cov_v WHEN 1 THEN SELECT 1; WHEN 2 THEN SELECT 2; ELSE SELECT 3; END CASE; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 1; CASE cov_v WHEN 1 THEN SELECT 1; WHEN 2 THEN SELECT 2; END CASE; SELECT cov_v; END",
        ],
        {
          note: "The simple CASE statement compares case_value to each when_value (case.html); it is terminated with END CASE, not END, and has no ELSE NULL clause (case.html). The no-ELSE probe is accepted natively on the pinned 8.4.13.1 server (case.html: ELSE is optional).",
        },
      ),
      item(
        "CASE WHEN search_condition THEN statement_list [WHEN ...] ... [ELSE statement_list] END CASE (searched CASE)",
        doc("case"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 1; CASE WHEN cov_v > 0 THEN SELECT 1; WHEN cov_v < 0 THEN SELECT 2; ELSE SELECT 3; END CASE; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 1; CASE WHEN cov_v > 0 THEN SELECT 1; WHEN cov_v < 0 THEN SELECT 2; END CASE; SELECT cov_v; END",
        ],
        {
          note: "The searched CASE statement tests each WHEN search_condition (case.html). The no-ELSE probe is accepted natively on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "[begin_label :] LOOP statement_list END LOOP [end_label]",
        doc("loop"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN cov_loop: LOOP SELECT 1; LEAVE cov_loop; END LOOP cov_loop; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN LOOP SELECT 1; END LOOP; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN cov_loop: LOOP SELECT 1; SELECT 2; LEAVE cov_loop; END LOOP cov_loop; SELECT 1; END",
        ],
        {
          note: "LOOP repeats until a LEAVE (or RETURN in a function) exits it, and the label is optional (loop.html). The unlabeled probe would loop forever if it ever ran, but a routine body never runs at CREATE PROCEDURE. The multi-statement-body probe is accepted natively on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "[begin_label :] REPEAT statement_list UNTIL search_condition END REPEAT [end_label]",
        doc("repeat"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; REPEAT SET cov_v = cov_v + 1; UNTIL cov_v > 3 END REPEAT; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; REPEAT SET cov_v = cov_v + 1; SELECT cov_v; UNTIL cov_v > 3 END REPEAT; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; cov_rep: REPEAT SET cov_v = cov_v + 1; UNTIL cov_v > 3 END REPEAT cov_rep; SELECT cov_v; END",
        ],
        {
          note: "REPEAT runs its statement_list at least once, until the UNTIL condition is true (repeat.html). The multi-statement-body probe is accepted natively on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "[begin_label :] WHILE search_condition DO statement_list END WHILE [end_label]",
        doc("while"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; WHILE cov_v < 3 DO SET cov_v = cov_v + 1; END WHILE; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; cov_whl: WHILE cov_v < 3 DO SET cov_v = cov_v + 1; END WHILE cov_whl; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; WHILE cov_v < 2 DO SET cov_v = cov_v + 1; SELECT cov_v; END WHILE; SELECT cov_v; END",
        ],
        {
          note: "WHILE repeats while the search_condition is true (while.html). The multi-statement-body probe is accepted natively on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "ITERATE label",
        doc("iterate"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; cov_loop: LOOP SET cov_v = cov_v + 1; IF cov_v < 3 THEN ITERATE cov_loop; END IF; LEAVE cov_loop; END LOOP cov_loop; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; cov_rep: REPEAT SET cov_v = cov_v + 1; IF cov_v < 2 THEN ITERATE cov_rep; END IF; UNTIL cov_v > 3 END REPEAT cov_rep; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; cov_whl: WHILE cov_v < 4 DO SET cov_v = cov_v + 1; IF cov_v < 2 THEN ITERATE cov_whl; END IF; END WHILE cov_whl; SELECT cov_v; END",
        ],
        {
          note: "ITERATE restarts the labeled LOOP, REPEAT or WHILE and can appear only within one (iterate.html). Rejection probe: ITERATE of a label that does not exist is refused at CREATE (ADR 0069 Decision 6.3, error 1308) — refused natively on the pinned 8.4.13.1 server. The REPEAT and WHILE probes are accepted natively on the pinned 8.4.13.1 server.",
          rejects: [
            "CREATE PROCEDURE cov_pr() BEGIN cov_loop: LOOP ITERATE cov_nope; END LOOP cov_loop; SELECT 1; END",
          ],
        },
      ),
      item(
        "LEAVE label",
        doc("leave"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN cov_lab: BEGIN SELECT 1; LEAVE cov_lab; SELECT 2; END cov_lab; SELECT 3; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; cov_loop: LOOP SET cov_v = cov_v + 1; LEAVE cov_loop; END LOOP cov_loop; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; cov_rep: REPEAT SET cov_v = cov_v + 1; IF cov_v > 2 THEN LEAVE cov_rep; END IF; UNTIL cov_v > 5 END REPEAT cov_rep; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT DEFAULT 0; cov_whl: WHILE cov_v < 5 DO SET cov_v = cov_v + 1; IF cov_v = 3 THEN LEAVE cov_whl; END IF; END WHILE cov_whl; SELECT cov_v; END",
        ],
        {
          note: "LEAVE exits the labeled BEGIN ... END or loop construct; on the outermost block label it exits the program (leave.html). Rejection probe: LEAVE of a label that does not exist is refused at CREATE (ADR 0069 Decision 6.3, error 1308) — refused natively on the pinned 8.4.13.1 server. The REPEAT and WHILE probes are accepted natively on the pinned 8.4.13.1 server (leave.html).",
          rejects: ["CREATE PROCEDURE cov_pr() BEGIN LEAVE cov_nope; SELECT 1; END"],
        },
      ),
      item(
        "RETURN expr (stored functions only)",
        doc("return"),
        [
          "CREATE FUNCTION cov_fn() RETURNS INT DETERMINISTIC BEGIN RETURN 1; END",
          "CREATE FUNCTION cov_fn(cov_p INT) RETURNS INT DETERMINISTIC BEGIN IF cov_p > 0 THEN RETURN cov_p; ELSE RETURN 0; END IF; END",
        ],
        {
          note: "RETURN terminates a stored function and gives its value, and a function must have at least one RETURN (return.html). It is probed inside CREATE FUNCTION because RETURN is not used in procedures, triggers or events (return.html) — hence the rejection probes, both refused natively on the pinned 8.4.13.1 server (ADR 0069 Decision 6.3, errors 1313 and 1320). A function body may not return a result set, so these bodies hold no bare SELECT.",
          rejects: [
            "CREATE PROCEDURE cov_pr() BEGIN RETURN 1; END",
            "CREATE FUNCTION cov_fn() RETURNS INT DETERMINISTIC BEGIN DECLARE cov_v INT; SET cov_v = 1; END",
          ],
        },
      ),
      item(
        "DECLARE cursor_name CURSOR FOR select_statement",
        doc("declare-cursor"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cur CURSOR FOR SELECT a FROM cov_ct; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cur CURSOR FOR SELECT a, b FROM cov_ct WHERE a > 0; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cur CURSOR FOR WITH cov_cte AS (SELECT a FROM cov_ct) SELECT a FROM cov_cte; SELECT 1; END",
        ],
        {
          note: "The cursor's SELECT cannot have an INTO clause, and cursor declarations must come after variable and condition declarations and before handler declarations (declare-cursor.html) — hence the rejection probes, both refused natively on the pinned 8.4.13.1 server. The SELECT is not executed at CREATE PROCEDURE. The WITH-source cursor probe is accepted natively on the pinned 8.4.13.1 server (with.html). The SET @cov_ assignment in the cursor-after-handler rejection is MYS-owned for MYO-01 counts (ADR 0072 Decision 8.1; ADR 0069 Decision 1.2), and is kept unsimplified.",
          rejects: [
            "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT; DECLARE cov_cur CURSOR FOR SELECT a INTO cov_v FROM cov_ct; SELECT 1; END",
            "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION SET @cov_x = 1; DECLARE cov_cur CURSOR FOR SELECT a FROM cov_ct; SELECT 1; END",
          ],
          setup: cursorTable,
        },
      ),
      item(
        "OPEN cursor_name",
        doc("open"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cur CURSOR FOR SELECT a FROM cov_ct; OPEN cov_cur; SELECT 1; END",
        ],
        {
          note: "OPEN opens a previously declared cursor (open.html); the body never runs at CREATE PROCEDURE. Rejection probe: OPEN of an undeclared cursor is refused at CREATE (ADR 0069 Decision 6.3, error 1324) — refused natively on the pinned 8.4.13.1 server.",
          rejects: ["CREATE PROCEDURE cov_pr() BEGIN OPEN cov_cur; SELECT 1; END"],
          setup: cursorTable,
        },
      ),
      item(
        "FETCH [[NEXT] FROM] cursor_name INTO var_name [, var_name] ...",
        doc("fetch"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT; DECLARE cov_cur CURSOR FOR SELECT a FROM cov_ct; OPEN cov_cur; FETCH cov_cur INTO cov_v; CLOSE cov_cur; SELECT cov_v; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT; DECLARE cov_w INT; DECLARE cov_cur CURSOR FOR SELECT a, b FROM cov_ct; OPEN cov_cur; FETCH NEXT FROM cov_cur INTO cov_v, cov_w; CLOSE cov_cur; SELECT cov_v + cov_w; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_v INT; DECLARE cov_cur CURSOR FOR SELECT a FROM cov_ct; OPEN cov_cur; FETCH FROM cov_cur INTO cov_v; CLOSE cov_cur; SELECT cov_v; END",
        ],
        {
          note: "FETCH takes the next row into as many variables as the SELECT retrieves columns, with the optional NEXT FROM keywords (fetch.html); when no row is left it raises the NOT FOUND condition (SQLSTATE '02000'). The FETCH FROM probe (FROM without NEXT) is accepted natively on the pinned 8.4.13.1 server (fetch.html Synopsis: [[NEXT] FROM]).",
          setup: cursorTable,
        },
      ),
      item(
        "CLOSE cursor_name",
        doc("close"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cur CURSOR FOR SELECT a FROM cov_ct; OPEN cov_cur; CLOSE cov_cur; SELECT 1; END",
        ],
        {
          note: "CLOSE closes an open cursor, and a cursor left open is closed at the end of its BEGIN ... END block (close.html). Closing a cursor that is not open errors when the body runs, not at CREATE PROCEDURE.",
          setup: cursorTable,
        },
      ),
    ],
    title: "Compound statements: flow control and cursors",
  },
  {
    items: [
      item(
        "SIGNAL {SQLSTATE [VALUE] sqlstate_value | condition_name} (inside a stored program)",
        doc("signal"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN SIGNAL SQLSTATE '45000'; END",
          "CREATE PROCEDURE cov_pr() BEGIN SIGNAL SQLSTATE VALUE '45000'; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cond CONDITION FOR SQLSTATE '45000'; SIGNAL cov_cond; END",
        ],
        {
          note: "Probed inside a routine body, which never runs at CREATE PROCEDURE, so any SQLSTATE class is accepted there; an SQLSTATE value must not start with '00' (signal.html). A condition_name must be associated with an SQLSTATE value, not a MySQL error code (declare-condition.html) — hence the rejection probe, refused natively on the pinned 8.4.13.1 server.",
          rejects: [
            "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cond CONDITION FOR 1051; SIGNAL cov_cond; END",
          ],
        },
      ),
      item(
        "SIGNAL ... SET signal_information_item [, signal_information_item] ...",
        doc("signal"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cov error'; END",
          "CREATE PROCEDURE cov_pr() BEGIN SIGNAL SQLSTATE '01000' SET MESSAGE_TEXT = 'cov warning', MYSQL_ERRNO = 1000; END",
          "CREATE PROCEDURE cov_pr() BEGIN SIGNAL SQLSTATE '45000' SET CLASS_ORIGIN = 'cov', SUBCLASS_ORIGIN = 'cov', CONSTRAINT_CATALOG = 'cov', CONSTRAINT_SCHEMA = 'cov', CONSTRAINT_NAME = 'cov', CATALOG_NAME = 'cov', SCHEMA_NAME = 'cov', TABLE_NAME = 'cov', COLUMN_NAME = 'cov', CURSOR_NAME = 'cov'; END",
          "CREATE PROCEDURE cov_pr() BEGIN SIGNAL SQLSTATE '45000' SET CLASS_ORIGIN = 'cov', SUBCLASS_ORIGIN = 'cov', MESSAGE_TEXT = 'cov', MYSQL_ERRNO = 1000, CONSTRAINT_CATALOG = 'cov', CONSTRAINT_SCHEMA = 'cov', CONSTRAINT_NAME = 'cov', CATALOG_NAME = 'cov', SCHEMA_NAME = 'cov', TABLE_NAME = 'cov', COLUMN_NAME = 'cov', CURSOR_NAME = 'cov'; END",
        ],
        {
          note: "Probes cover the condition_information_item_name values of the Synopsis, which the manual's own example combines (signal.html); each item may appear only once in the SET clause — hence the rejection probe, refused natively on the pinned 8.4.13.1 server. The full twelve-item SET probe (MESSAGE_TEXT and MYSQL_ERRNO added to the ten) is accepted natively on the pinned 8.4.13.1 server.",
          rejects: [
            "CREATE PROCEDURE cov_pr() BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a', MESSAGE_TEXT = 'b'; END",
          ],
        },
      ),
      item(
        "SIGNAL ... SET signal_information_item = simple_value_specification (parameter, local variable, user variable, system variable, literal with charset introducer)",
        doc("signal"),
        [
          "CREATE PROCEDURE cov_pr(IN cov_msg VARCHAR(64)) BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = cov_msg; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_msg VARCHAR(64) DEFAULT 'cov'; SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = cov_msg; END",
          "CREATE PROCEDURE cov_pr() BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = @cov_msg; END",
          "CREATE PROCEDURE cov_pr() BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = @@version; END",
          "CREATE PROCEDURE cov_pr() BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = _utf8mb4'cov'; END",
        ],
        {
          note: "simple_value_specification designators can be parameters, local variables, user variables, system variables or literals, and a character literal may include a _charset introducer (signal.html); the same designators are shared with RESIGNAL. All five probes are accepted natively on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "SIGNAL SQLSTATE '01...' at top level (warning class)",
        doc("signal"),
        ["SIGNAL SQLSTATE '01000'", "SIGNAL SQLSTATE '01000' SET MESSAGE_TEXT = 'cov warning'"],
        {
          note: "At top level a class-'01' SIGNAL raises a warning and the statement succeeds; any other class fails when run, so the other classes are probed inside routine bodies above (ADR 0069 Decision 6.6) — native-confirmed on the pinned 8.4.13.1 server: the class-01 probes succeed with a warning. Classes 02 and 45 at top level remain to confirm natively (MYO-01).",
        },
      ),
      item(
        "RESIGNAL [condition_value] [SET signal_information_item [, ...]] (inside a condition handler)",
        doc("resignal"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN RESIGNAL; END; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN RESIGNAL SET MESSAGE_TEXT = 'cov'; END; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN RESIGNAL SQLSTATE '45001' SET MESSAGE_TEXT = 'cov'; END; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN RESIGNAL SQLSTATE VALUE '45001'; END; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_cond CONDITION FOR SQLSTATE '45000'; DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN RESIGNAL cov_cond; END; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN RESIGNAL SET MESSAGE_TEXT = 'cov', MYSQL_ERRNO = 1000; END; SELECT 1; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_msg VARCHAR(64) DEFAULT 'cov'; DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN RESIGNAL SET MESSAGE_TEXT = cov_msg, MYSQL_ERRNO = @@max_allowed_packet; END; SELECT 1; END",
        ],
        {
          note: "RESIGNAL alone, with new signal information, and with a condition value (resignal.html). All forms require a condition handler context and fail when run outside one, so RESIGNAL is probed inside handlers only; a top-level RESIGNAL cannot be a positive probe. All seven handler probes are accepted natively on the pinned 8.4.13.1 server, including SQLSTATE VALUE, named-condition, multiple-SET-items and shared designators; the top-level behaviour remains to confirm natively (MYO-01; ADR 0069 Decision 6.6).",
        },
      ),
      item(
        "GET [CURRENT] DIAGNOSTICS statement_information_item [, ...] (at top level)",
        doc("get-diagnostics"),
        [
          "GET DIAGNOSTICS @cov_n = NUMBER",
          "GET CURRENT DIAGNOSTICS @cov_n = NUMBER, @cov_rc = ROW_COUNT",
        ],
        {
          note: "GET [CURRENT] DIAGNOSTICS is permitted outside handler context as a MySQL extension (get-diagnostics.html), and without CURRENT the current diagnostics area is used. At top level the targets are user variables, local variables existing only inside stored programs.",
        },
      ),
      item(
        "GET CURRENT DIAGNOSTICS CONDITION condition_number condition_information_item (at top level, MySQL extension)",
        doc("get-diagnostics"),
        ["GET CURRENT DIAGNOSTICS CONDITION 1 @cov_msg = MESSAGE_TEXT"],
        {
          note: "GET [CURRENT] DIAGNOSTICS ... CONDITION is permitted outside handler context (get-diagnostics.html); an out-of-range condition number only warns, so the probe succeeds when no condition exists. The probe is accepted natively on the pinned 8.4.13.1 server.",
        },
      ),
      item(
        "GET [CURRENT] DIAGNOSTICS statement_information_item with stored program local variable targets",
        doc("get-diagnostics"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_n INT; GET DIAGNOSTICS cov_n = NUMBER; SELECT cov_n; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_n INT; DECLARE cov_rc INT; GET CURRENT DIAGNOSTICS cov_n = NUMBER, cov_rc = ROW_COUNT; SELECT cov_n + cov_rc; END",
        ],
        {
          note: "Targets can be stored program local variables declared with DECLARE, parameters or user variables (get-diagnostics.html).",
        },
      ),
      item(
        "GET [CURRENT | STACKED] DIAGNOSTICS CONDITION condition_number condition_information_item [, ...] (inside a handler)",
        doc("get-diagnostics"),
        [
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_msg VARCHAR(64); DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN GET CURRENT DIAGNOSTICS CONDITION 1 cov_msg = MESSAGE_TEXT; END; SIGNAL SQLSTATE '45000'; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_msg VARCHAR(64); DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN GET DIAGNOSTICS CONDITION 1 cov_msg = MESSAGE_TEXT; END; SIGNAL SQLSTATE '45000'; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_msg VARCHAR(64); DECLARE cov_state VARCHAR(5); DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN GET STACKED DIAGNOSTICS CONDITION 1 cov_state = RETURNED_SQLSTATE, cov_msg = MESSAGE_TEXT; END; SIGNAL SQLSTATE '45000'; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_i INT DEFAULT 1; DECLARE cov_msg VARCHAR(64); DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN GET CURRENT DIAGNOSTICS CONDITION cov_i cov_msg = MESSAGE_TEXT; END; SIGNAL SQLSTATE '45000'; END",
          "CREATE PROCEDURE cov_pr(OUT cov_msg VARCHAR(64)) BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN GET CURRENT DIAGNOSTICS CONDITION 1 cov_msg = MESSAGE_TEXT; END; SIGNAL SQLSTATE '45000'; END",
          "CREATE PROCEDURE cov_pr(IN cov_i INT) BEGIN DECLARE cov_msg VARCHAR(64); DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN GET CURRENT DIAGNOSTICS CONDITION cov_i cov_msg = MESSAGE_TEXT; END; SIGNAL SQLSTATE '45000'; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_msg VARCHAR(64); DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN GET CURRENT DIAGNOSTICS CONDITION @cov_i cov_msg = MESSAGE_TEXT; END; SIGNAL SQLSTATE '45000'; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_msg VARCHAR(64); DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN GET CURRENT DIAGNOSTICS CONDITION @@max_allowed_packet cov_msg = MESSAGE_TEXT; END; SIGNAL SQLSTATE '45000'; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_msg VARCHAR(64); DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN GET CURRENT DIAGNOSTICS CONDITION _utf8mb4'1' cov_msg = MESSAGE_TEXT; END; SIGNAL SQLSTATE '45000'; END",
          "CREATE PROCEDURE cov_pr() BEGIN DECLARE cov_co VARCHAR(64); DECLARE cov_so VARCHAR(64); DECLARE cov_err INT; DECLARE cov_cc VARCHAR(64); DECLARE cov_cs VARCHAR(64); DECLARE cov_cn VARCHAR(64); DECLARE cov_cat VARCHAR(64); DECLARE cov_sch VARCHAR(64); DECLARE cov_tab VARCHAR(64); DECLARE cov_col VARCHAR(64); DECLARE cov_cur VARCHAR(64); DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN GET CURRENT DIAGNOSTICS CONDITION 1 cov_co = CLASS_ORIGIN, cov_so = SUBCLASS_ORIGIN, cov_err = MYSQL_ERRNO, cov_cc = CONSTRAINT_CATALOG, cov_cs = CONSTRAINT_SCHEMA, cov_cn = CONSTRAINT_NAME, cov_cat = CATALOG_NAME, cov_sch = SCHEMA_NAME, cov_tab = TABLE_NAME, cov_col = COLUMN_NAME, cov_cur = CURSOR_NAME; END; SIGNAL SQLSTATE '45000'; END",
        ],
        {
          note: "STACKED reads the second diagnostics area, available only in a condition handler; outside one it errors when run, so it is probed inside a handler (get-diagnostics.html). condition_number can be a literal, a local variable, a parameter, a user variable, a system variable or a character literal with a charset introducer, and a number outside 1..NUMBER only warns; targets can be parameters, local variables or user variables. RETURNED_SQLSTATE is a GET DIAGNOSTICS item, not a SIGNAL one (get-diagnostics.html Synopsis). The bodies never run at CREATE PROCEDURE. All ten probes are accepted natively on the pinned 8.4.13.1 server, including the simple no-CURRENT handler probe, the parameter target, the parameter, user-variable, system-variable and charset-literal condition numbers and the eleven-item probe (CLASS_ORIGIN, SUBCLASS_ORIGIN, MYSQL_ERRNO, CONSTRAINT_CATALOG, CONSTRAINT_SCHEMA, CONSTRAINT_NAME, CATALOG_NAME, SCHEMA_NAME, TABLE_NAME, COLUMN_NAME, CURSOR_NAME).",
        },
      ),
    ],
    title: "Conditions and diagnostics",
  },
];
