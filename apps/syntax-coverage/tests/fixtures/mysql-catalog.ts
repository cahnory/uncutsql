import type { Catalog } from "../../src/catalog.ts";

const reference = "https://dev.mysql.com/doc/refman/8.4/en/sql-statements.html";

const catalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        { form: "modelled", probes: ["CREATE TABLE cov_modelled (a INT);"], reference },
        { form: "not parsed", probes: ["SELECT 11;"], reference },
        {
          form: "defect",
          probes: ["CREATE TABLE cov_defect (a INT) CHARACTER SET latin2;"],
          reference,
        },
        {
          form: "blocked by setup",
          probes: ["CREATE TABLE cov_blocked (a INT);"],
          reference,
          setup: "SET @cov_setup = 1;",
        },
      ],
      title: "model outcomes",
    },
    {
      items: [
        {
          form: "fresh database",
          probes: ["CREATE TABLE cov_refresh (a INT);", "CREATE TABLE cov_refresh (a BIGINT);"],
          reference,
        },
        {
          form: "fresh session",
          probes: [
            "CREATE TEMPORARY TABLE cov_session (a INT);",
            "CREATE TEMPORARY TABLE cov_session (a BIGINT);",
          ],
          reference,
        },
      ],
      title: "isolation",
    },
    {
      items: [
        {
          form: "START TRANSACTION",
          openTransaction: true,
          probes: ["ROLLBACK;"],
          reference,
          setup: "START TRANSACTION;",
        },
        {
          form: "BEGIN",
          openTransaction: true,
          probes: ["ROLLBACK WORK;"],
          reference,
          setup: "BEGIN;",
        },
        {
          form: "XA START",
          openTransaction: true,
          probes: ["XA END 'cov_tx'; XA PREPARE 'cov_tx'; XA COMMIT 'cov_tx';"],
          reference,
          setup: "XA START 'cov_tx';",
        },
      ],
      title: "transactions",
    },
    {
      items: [
        {
          cleanup: "DROP USER cov_cleanup@localhost; SET @cov_cleanup = 0;",
          form: "account cleanup",
          probes: ["SELECT 12;"],
          reference,
          setup: "SET @cov_cleanup = 1; CREATE USER cov_cleanup@localhost IDENTIFIED BY 'cov';",
        },
      ],
      title: "cleanup",
    },
    {
      items: [
        {
          form: "rejection probe",
          probes: ["CREATE TABLE cov_reject_ok (a INT);"],
          reference,
          rejects: ["THIS IS NOT SQL;"],
          setup: "CREATE TABLE cov_reject (a INT);",
        },
      ],
      title: "rejection",
    },
    {
      items: [
        {
          cleanup:
            "ALTER UNDO TABLESPACE cov_fixture_undo_a SET INACTIVE;\nDROP UNDO TABLESPACE cov_fixture_undo_a",
          cleanupStatements: [
            "ALTER UNDO TABLESPACE cov_fixture_undo_a SET INACTIVE",
            "DROP UNDO TABLESPACE cov_fixture_undo_a",
          ],
          form: "undo setup and cleanup barriers",
          probes: ["ALTER UNDO TABLESPACE cov_fixture_undo_a SET ACTIVE"],
          reference,
          setup:
            "CREATE UNDO TABLESPACE cov_fixture_undo_a ADD DATAFILE 'cov_fixture_undo_a.ibu';\nALTER UNDO TABLESPACE cov_fixture_undo_a SET INACTIVE",
          setupStatements: [
            "CREATE UNDO TABLESPACE cov_fixture_undo_a ADD DATAFILE 'cov_fixture_undo_a.ibu'",
            "ALTER UNDO TABLESPACE cov_fixture_undo_a SET INACTIVE",
          ],
        },
        {
          cleanup: "DROP UNDO TABLESPACE cov_fixture_undo_b",
          cleanupStatements: ["DROP UNDO TABLESPACE cov_fixture_undo_b"],
          form: "undo pre-cleanup barrier",
          probes: ["ALTER UNDO TABLESPACE cov_fixture_undo_b SET INACTIVE"],
          reference,
          setup: "CREATE UNDO TABLESPACE cov_fixture_undo_b ADD DATAFILE 'cov_fixture_undo_b.ibu'",
          setupStatements: [
            "CREATE UNDO TABLESPACE cov_fixture_undo_b ADD DATAFILE 'cov_fixture_undo_b.ibu'",
          ],
        },
      ],
      title: "undo barriers",
    },
    {
      items: [
        {
          form: "LOAD DATA [LOCAL] INFILE workspace",
          nativeFiles: { inputs: { "cov_data.tsv": "1\tone\n2\ttwo\n" } },
          probes: [
            "LOAD DATA INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_files",
            "LOAD DATA LOCAL INFILE '{{secureFilePriv}}/cov_data.tsv' INTO TABLE cov_files",
          ],
          reference,
          setup: "CREATE TABLE cov_files (a INT PRIMARY KEY, b VARCHAR(20));",
        },
        {
          form: "INTO OUTFILE fresh workspace",
          nativeFiles: { outputs: ["cov_out.txt"] },
          probes: [
            "SELECT a FROM cov_files INTO OUTFILE '{{secureFilePriv}}/cov_out.txt'",
            "SELECT b FROM cov_files INTO OUTFILE '{{secureFilePriv}}/cov_out.txt'",
          ],
          reference,
          setup:
            "CREATE TABLE cov_files (a INT PRIMARY KEY, b VARCHAR(20));\nINSERT INTO cov_files VALUES (1, 'one');",
        },
      ],
      title: "file workspaces",
    },
    {
      items: [
        {
          form: "SHUTDOWN",
          ownServer: "SHUTDOWN stops the disposable server",
          probes: ["SHUTDOWN;"],
          reference,
        },
      ],
      title: "own server",
    },
  ],
};

export default catalog;
