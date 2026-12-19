import type { Catalog } from "../../src/catalog.ts";

const reference = "https://dev.mysql.com/doc/refman/8.4/en/clone-plugin-local.html";

/** The destination must be absolute and must not exist before the probe. */
export const cloneCatalog = (cloneDirectory: string): Catalog => ({
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        {
          form: "CLONE LOCAL DATA DIRECTORY",
          ownServer: "CLONE writes a disposable data directory without replacing the source",
          probes: [`CLONE LOCAL DATA DIRECTORY = '${cloneDirectory.replaceAll("'", "''")}';`],
          reference,
          setup: "INSTALL PLUGIN clone SONAME 'mysql_clone.so';",
        },
      ],
      title: "own server clone",
    },
  ],
});
