// A public package must not depend on a private one: the private package is not on npm, so installing
// the public one would fail. Packages stay private until their milestone ships (docs/releasing.md).
import { workspacePackages } from "./workspace.ts";

const packages = workspacePackages();
const privateNames = new Set(packages.filter((p) => p.private).map((p) => p.name));
const problems = packages
  .filter((p) => !p.private)
  .flatMap((p) =>
    p.runtimeDependencies
      .filter((d) => privateNames.has(d))
      .map((d) => `${p.name} depends on private ${d}`),
  );

if (problems.length) {
  console.error(
    `Public packages depend on private ones, which are not published:\n${problems.map((p) => `  ${p}`).join("\n")}\n` +
      'Make the dependency public (see docs/releasing.md, "Publishing a new package"), or make the dependent private.',
  );
  process.exit(1);
}
