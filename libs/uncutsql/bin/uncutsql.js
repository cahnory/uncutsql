#!/usr/bin/env node
// The `uncutsql` package only reserves the name. Its command hands over to @uncutsql/cli when the
// project has it, so installing both never hides the real command; otherwise it says what to install.
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let cli;
try {
  cli = createRequire(join(process.cwd(), "package.json")).resolve("@uncutsql/cli/bin");
} catch {
  cli = undefined;
}

if (cli) {
  await import(pathToFileURL(cli).href);
} else {
  process.stderr.write(
    [
      "The uncutsql package only reserves the name. The uncutsql command is in @uncutsql/cli:",
      "",
      "  npm install --save-dev @uncutsql/cli @uncutsql/sqlite @uncutsql/sqlite-driver",
      "  npx uncutsql init",
      "",
      "Documentation: https://github.com/cahnory/uncutsql",
      "",
    ].join("\n"),
  );
  process.exitCode = 1;
}
