import type { Catalog } from "../../src/catalog.ts";

const reference = "https://dev.mysql.com/doc/refman/8.4/en/kill.html";

const catalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        {
          form: "rejection transport",
          probes: ["SELECT 17;"],
          reference,
          rejects: ["KILL CONNECTION_ID();"],
        },
        { form: "after rejection transport", probes: ["SELECT 18;"], reference },
      ],
      title: "rejection transport",
    },
  ],
};

export default catalog;
