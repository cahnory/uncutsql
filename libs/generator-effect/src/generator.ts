import { makeTypeScriptFileGenerator } from "@uncutsql/typescript";

import { renderEffectModule } from "./effect-module.ts";

export const generator = makeTypeScriptFileGenerator({
  defaultFileName: "models.ts",
  displayName: "Effect SQL",
  name: "effect",
  render: renderEffectModule,
});
