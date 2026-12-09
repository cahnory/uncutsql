// What a published package needs before a release can publish it:
// - no dependency on a private package: the private package is not on npm, so installing the public one
//   would fail. Packages stay private until their milestone ships (docs/releasing.md).
// - the MIT license: `"license": "MIT"` and a LICENSE file next to package.json, the only place npm and
//   vsce take it from. The VS Code extension is private (not on npm) but published to its registries.
// - no CHANGELOG.md before the first version: changesets writes it when a release pull request versions
//   the package. Release starts on any push to main that changes a CHANGELOG.md, so a hand-made one
//   merged with a new package starts a release that would publish 0.0.0 (docs/releasing.md).
import { existsSync } from "node:fs";
import { join } from "node:path";

import { extension } from "./extension.ts";
import { workspacePackages } from "./workspace.ts";

const packages = workspacePackages();
const privateNames = new Set(packages.filter((p) => p.private).map((p) => p.name));
const dependencyProblems = packages
  .filter((p) => !p.private)
  .flatMap((p) =>
    p.runtimeDependencies
      .filter((d) => privateNames.has(d))
      .map((d) => `${p.name} depends on private ${d}`),
  );
const licenseProblems = packages
  .filter((p) => !p.private || p.name === extension.name)
  .flatMap((p) => [
    ...(p.license === "MIT" ? [] : [`${p.name}: "license" is not "MIT"`]),
    ...(existsSync(join(p.dir, "LICENSE"))
      ? []
      : [`${p.name}: no LICENSE file (copy the root one)`]),
  ]);
const changelogProblems = packages
  .filter((p) => p.version === "0.0.0" && existsSync(join(p.dir, "CHANGELOG.md")))
  .map((p) => `${p.name}: CHANGELOG.md at version 0.0.0 (remove it: changesets writes it)`);

if (dependencyProblems.length) {
  console.error(
    `Public packages depend on private ones, which are not published:\n${dependencyProblems.map((p) => `  ${p}`).join("\n")}\n` +
      'Make the dependency public (see docs/releasing.md, "Publishing a new package"), or make the dependent private.',
  );
}
if (licenseProblems.length) {
  console.error(
    `Published packages without their license:\n${licenseProblems.map((p) => `  ${p}`).join("\n")}`,
  );
}
if (changelogProblems.length) {
  console.error(
    `Unversioned packages with a changelog, which would start the Release workflow:\n${changelogProblems.map((p) => `  ${p}`).join("\n")}`,
  );
}
if (dependencyProblems.length || licenseProblems.length || changelogProblems.length) {
  process.exit(1);
}
