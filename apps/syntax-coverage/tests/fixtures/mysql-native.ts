import type { Catalog } from "../../src/catalog.ts";

const reference = "https://dev.mysql.com/doc/refman/8.4/en/sql-statements.html";

/** Three items: one intentional sweep leak, one cleanup after restoration, one ownServer probe. */
const catalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        {
          form: "sweep failure",
          probes: ["CREATE USER cov_leak@localhost;"],
          reference,
        },
        {
          cleanup: "DROP USER cov_leak@localhost;",
          form: "cleanup",
          probes: ["SELECT 12;"],
          reference,
          setup: "CREATE USER cov_leak@localhost;",
        },
        {
          form: "own server",
          ownServer: "SHUTDOWN stops the disposable server",
          probes: ["SHUTDOWN;"],
          reference,
        },
      ],
      title: "native",
    },
  ],
};

export default catalog;
