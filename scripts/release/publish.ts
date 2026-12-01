// pnpm release:publish (CI, on a merged release pull request): publishes the versions that are not on
// npm yet, pushes their tags and creates their GitHub releases.
//
// Everything is checked before anything is published, so a release never stops halfway: a package that
// does not exist on npm yet cannot be published by CI (npm trusted publishing is configured per existing
// package), so its presence fails the release up front with what to do.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { root, workspacePackages } from "./workspace.ts";

interface PlanEntry {
  kind: string;
  name: string;
  version: string;
}

const run = (command: string, args: string[]) =>
  execFileSync(command, args, { cwd: root, stdio: "inherit" });

const planFile = join(mkdtempSync(join(tmpdir(), "release-")), "plan.json");
run("pnpm", ["exec", "changeset", "publish-plan", "--output", planFile]);
const releases = (JSON.parse(readFileSync(planFile, "utf8")) as { plan: PlanEntry[][] }).plan
  .flat()
  .filter((entry) => entry.kind === "publish");

if (!releases.length) {
  console.log("Nothing to publish: every public package's version is already on npm.");
  process.exit(0);
}

const brandNew = releases.filter((release) => {
  const view = spawnSync("npm", ["view", release.name, "name"], { cwd: root, encoding: "utf8" });
  if (view.status === 0) {
    return false;
  }
  if (/E404|Not Found/.test(view.stderr)) {
    return true;
  }
  throw Error(`Could not look up ${release.name} on npm:\n${view.stderr}`);
});
if (brandNew.length) {
  console.error(
    `These packages are not on npm yet, so CI cannot publish them:\n${brandNew.map((r) => `  ${r.name}`).join("\n")}\n` +
      'Nothing was published. Publish each one once by hand, then set up its trusted publisher (docs/releasing.md, "Publishing a new package"), and rerun this workflow.',
  );
  process.exit(1);
}

run("pnpm", ["exec", "changeset", "publish"]);

const dirs = new Map(workspacePackages().map((p) => [p.name, p.dir]));
for (const { name, version } of releases) {
  const tag = `${name}@${version}`;
  run("git", ["push", "origin", `refs/tags/${tag}`]);
  run("gh", [
    "release",
    "create",
    tag,
    "--title",
    tag,
    "--notes",
    changelogSection(dirs.get(name)!, version),
  ]);
}

/** The entries of `version` in the package's CHANGELOG.md, written by changesets. */
function changelogSection(dir: string, version: string): string {
  const changelog = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
  const start = changelog.indexOf(`\n## ${version}\n`);
  if (start < 0) {
    return `See ${version} in the package's CHANGELOG.md.`;
  }
  const body = changelog.slice(start + `\n## ${version}\n`.length);
  const end = body.search(/\n## /);
  return (end < 0 ? body : body.slice(0, end)).trim();
}
