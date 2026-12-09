import { makeTypeScriptFileGenerator } from "@uncutsql/typescript";

import { renderZodModule } from "./zod-module.ts";

export const generator = makeTypeScriptFileGenerator({
  defaultFileName: "schemas.ts",
  displayName: "Zod",
  name: "zod",
  render: renderZodModule,
});
