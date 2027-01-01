import type { Catalog } from "../../src/catalog.ts";

const reference = "https://dev.mysql.com/doc/refman/8.4/en/shutdown.html";

const catalog: Catalog = {
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        {
          form: "SHUTDOWN rejection",
          ownServer: "SHUTDOWN stops the disposable server",
          probes: ["DO 0;"],
          reference,
          rejects: ["SHUTDOWN;"],
        },
      ],
      title: "own server rejection",
    },
  ],
};

export default catalog;
