import type { Catalog } from "../../src/catalog.ts";

const reference = "https://dev.mysql.com/doc/refman/8.4/en/alter-user.html";

const catalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        {
          form: "password mutation",
          probes: ["ALTER USER root@localhost IDENTIFIED BY 'cov_new_password';"],
          reference,
        },
        { form: "after restore", probes: ["SELECT 13;"], reference },
      ],
      title: "mutation",
    },
  ],
};

export default catalog;
