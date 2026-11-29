import { makeTypeScriptFileGenerator } from "@uncutsql/typescript";

import { renderDatabaseModule } from "./database-module.ts";

export const generator = makeTypeScriptFileGenerator({
  defaultFileName: "database.ts",
  displayName: "Kysely",
  name: "kysely",
  render: renderDatabaseModule,
});
