import type { Catalog } from "../../src/catalog.ts";

const reference = "https://dev.mysql.com/doc/refman/8.4/en/restart.html";

const catalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        {
          cleanup: "DO 0;",
          form: "RESTART",
          ownServer: "RESTART exits 16 and the supervisor starts a replacement",
          probes: ["RESTART;"],
          reference,
        },
      ],
      title: "own server restart",
    },
  ],
};

export default catalog;
