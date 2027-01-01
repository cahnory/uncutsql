import type { Catalog } from "../../src/catalog.ts";

const reference = "https://dev.mysql.com/doc/refman/8.4/en/clone-plugin-local.html";
const installClone = "INSTALL PLUGIN clone SONAME 'mysql_clone.so';";

const catalogWithProbe = (probe: string, setup: string): Catalog => ({
  dialect: "mysql",
  engine: "MySQL 8.4",
  sections: [
    {
      items: [
        {
          form: "CLONE LOCAL DATA DIRECTORY",
          ownServer: "CLONE writes a disposable data directory without replacing the source",
          probes: [probe],
          reference,
          setup,
        },
      ],
      title: "own server clone",
    },
  ],
});

/** The destination must be absolute and must not exist before the probe. */
export const cloneCatalog = (cloneDirectory: string, setup = installClone): Catalog =>
  catalogWithProbe(
    `CLONE LOCAL DATA DIRECTORY = '${cloneDirectory.replaceAll("'", "''")}';`,
    setup,
  );

/** The harness supplies and removes the token-based destination inside the disposable server. */
export const cloneTokenCatalog = (setup = installClone): Catalog =>
  catalogWithProbe("CLONE LOCAL DATA DIRECTORY = '{{cloneDirectory}}';", setup);
