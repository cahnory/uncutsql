// pnpm release:publish (CI, on a merged release pull request): publishes the versions that are not on
// npm yet, and the VS Code extension's version to the registries that do not have it (extension.ts),
// pushes their tags and creates their GitHub releases. A new version of the GitHub action
// (github-action.ts) gets its tags and its GitHub release.
//
// Everything is checked before anything is published, so a release never stops halfway: for each
// package, npm must accept this workflow as its trusted publisher, and each registry the extension goes
// to must accept this workflow too. A package that is not on npm yet, or a missing or expired trusted
// publisher or token, fails the release up front with what to do. So does a package still at 0.0.0:
// no release pull request versioned it, so this run was not started by one.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  extension,
  extensionDir,
  missingRegistries,
  packageExtension,
  publishExtension,
  publishingProblem,
  registryNames,
} from "./extension.ts";
import { githubAction, githubActionDir, githubActionTagMissing } from "./github-action.ts";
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

const extensionRegistries = await missingRegistries();
const extensionTagMissing =
  extension.version !== "0.0.0" &&
  !execFileSync("git", ["ls-remote", "--tags", "origin", `refs/tags/${extension.tag}`], {
    cwd: root,
    encoding: "utf8",
  }).trim();

const actionTagMissing = githubActionTagMissing();

if (!releases.length && !extensionRegistries.length && !extensionTagMissing && !actionTagMissing) {
  console.log(
    "Nothing to publish: every public package's version is on npm, the extension's is on its registries, and the GitHub action's is tagged.",
  );
  process.exit(0);
}

const refused = [];
for (const release of releases) {
  const problem =
    release.version === "0.0.0"
      ? "still at 0.0.0: run Prepare release and merge its pull request to version it"
      : await trustedPublishingProblem(release.name);
  if (problem) {
    refused.push(`  ${release.name}: ${problem}`);
  }
}
for (const registry of extensionRegistries) {
  const problem = await publishingProblem(registry);
  if (problem) {
    refused.push(`  ${extension.id} on ${registryNames[registry]}: ${problem}`);
  }
}
if (refused.length) {
  console.error(
    `These packages would be refused from this workflow:\n${refused.join("\n")}\n` +
      'Nothing was published. Set them up as in docs/releasing.md ("Publishing a new package" or "The VS Code extension"), then rerun this workflow.',
  );
  process.exit(1);
}

if (releases.length) {
  run("pnpm", ["exec", "changeset", "publish"]);
}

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

if (extensionRegistries.length || extensionTagMissing) {
  const vsix = join(
    mkdtempSync(join(tmpdir(), "extension-")),
    `${extension.name}-${extension.version}.vsix`,
  );
  packageExtension(vsix);
  for (const registry of extensionRegistries) {
    publishExtension(registry, vsix);
  }
  if (extensionTagMissing) {
    run("git", ["tag", extension.tag]);
    run("git", ["push", "origin", `refs/tags/${extension.tag}`]);
    run("gh", [
      "release",
      "create",
      extension.tag,
      "--title",
      extension.tag,
      "--notes",
      changelogSection(extensionDir, extension.version),
      vsix,
    ]);
  }
}

if (actionTagMissing) {
  // The major tag moves to this version: workflows using `@v<major>` get it.
  run("git", ["tag", githubAction.tag]);
  run("git", ["tag", "--force", githubAction.majorTag]);
  run("git", ["push", "origin", `refs/tags/${githubAction.tag}`]);
  run("git", ["push", "--force", "origin", `refs/tags/${githubAction.majorTag}`]);
  run("gh", [
    "release",
    "create",
    githubAction.tag,
    "--title",
    `GitHub action ${githubAction.tag}`,
    "--notes",
    changelogSection(githubActionDir, githubAction.version),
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

/**
 * Asks npm for a publish token for `name` the way `npm publish` does with trusted publishing: the
 * workflow's GitHub OIDC token, exchanged at the registry. Returns why npm refuses, or null. It cannot
 * see whether direct publishing is allowed (a stage-only trusted publisher passes this check).
 */
async function trustedPublishingProblem(name: string): Promise<string | null> {
  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    return "no GitHub OIDC token here: release:publish runs in the Release workflow (permissions: id-token: write)";
  }
  const idResponse = await fetch(
    `${requestUrl}&audience=${encodeURIComponent("npm:registry.npmjs.org")}`,
    {
      headers: { Authorization: `Bearer ${requestToken}` },
    },
  );
  if (!idResponse.ok) {
    throw Error(`GitHub refused the OIDC token request (${idResponse.status})`);
  }
  const { value: idToken } = (await idResponse.json()) as { value: string };
  const exchange = await fetch(
    `https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/${name.replace("/", "%2F")}`,
    { headers: { Authorization: `Bearer ${idToken}` }, method: "POST" },
  );
  if (exchange.status === 201) {
    return null;
  }
  if (exchange.status === 404) {
    return "not on npm yet (create it in the npm organization, with trusted publishing for this workflow)";
  }
  return `no trusted publisher for this workflow, or it expired (npm answered ${exchange.status})`;
}
