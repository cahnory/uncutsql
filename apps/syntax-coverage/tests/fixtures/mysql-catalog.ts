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
