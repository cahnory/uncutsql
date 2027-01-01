import type { Catalog } from "../../src/catalog.ts";

const reference = "https://dev.mysql.com/doc/refman/8.4/en/xa-statements.html";

const catalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        {
          form: "prepared XA leak",
          probes: ["SELECT 14;"],
          reference,
          setup: "XA START 'cov_leak_xa'; XA END 'cov_leak_xa'; XA PREPARE 'cov_leak_xa';",
        },
        {
          form: "XA after restore",
          probes: ["SELECT 15;"],
          reference,
          setup:
            "XA START 'cov_leak_xa'; XA END 'cov_leak_xa'; XA PREPARE 'cov_leak_xa'; XA COMMIT 'cov_leak_xa';",
        },
      ],
      title: "xa",
    },
  ],
};

export default catalog;
