// pnpm release:checklist: the npm steps a release needs before it can publish, as Markdown for the
// release pull request. Run on the release branch (versions bumped): every public package whose version
// is not on npm is in the release. Each one must exist on npm, and npm must trust the Release workflow
// to publish it; a package whose versions all lack provenance was never published from CI, so its
// trusted publisher is most likely not set up.
import { execFileSync, spawnSync } from "node:child_process";

import {
  extension,
  marketplaceVersions,
  missingRegistries,
  openVsxHas,
  registryNames,
} from "./extension.ts";
import { githubAction, githubActionTagMissing } from "./github-action.ts";
import { root, workspacePackages } from "./workspace.ts";

const repository = process.env.GITHUB_REPOSITORY ?? repositoryFromRemote();
const [owner, repo] = repository.split("/");

interface Status {
  fromCi: boolean;
  name: string;
  onNpm: boolean;
  version: string;
}

const npmJson = (args: string[]): unknown => {
  const result = spawnSync("npm", ["view", ...args, "--json"], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    if (/E404/.test(result.stderr)) {
      return undefined;
    }
    throw Error(`npm view ${args.join(" ")} failed:\n${result.stderr}`);
  }
  return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
};

const releases: Status[] = [];
for (const pkg of workspacePackages()) {
  if (pkg.private || !pkg.version) {
    continue;
  }
  const versions = npmJson([pkg.name, "versions"]) as string[] | string | undefined;
  const published = versions === undefined ? [] : Array.isArray(versions) ? versions : [versions];
  if (published.includes(pkg.version)) {
    continue;
  }
  const real = published.filter((v) => !v.endsWith("-stage"));
  const fromCi = real.some((v) => npmJson([`${pkg.name}@${v}`, "dist.attestations"]) !== undefined);
  releases.push({ fromCi, name: pkg.name, onNpm: published.length > 0, version: pkg.version });
}

const toCreate = releases.filter((r) => !r.onNpm);
const toTrust = releases.filter((r) => !r.fromCi);
const lines = ["## Before merging", ""];
if (!toCreate.length && !toTrust.length) {
  lines.push(
    `Nothing to do on npm: every package in this release (${releases.map((r) => `\`${r.name}@${r.version}\``).join(", ") || "none"}) was already published from CI.`,
  );
} else {
  lines.push(
    "Do these on [npmjs.com](https://www.npmjs.com) **at most 2 days before merging**: a new trusted publisher expires if nothing is published within 2 days. If the release has to wait longer, recreate it then. The Release workflow checks each package before publishing any, and stops without publishing if one is not ready.",
    "",
  );
  if (toCreate.length) {
    lines.push(
      "**Create these packages** with `pnpm release:placeholders`, run locally while logged in to npm: npm cannot create an empty package, so it publishes `0.0.0-placeholder.0` of each missing one under the `placeholder` dist-tag (npm asks for two-factor authentication):",
      "",
      ...toCreate.map((r) => `- [ ] \`${r.name}\``),
      "",
    );
  }
  lines.push(
    "**Set up trusted publishing** for these packages (never published from CI yet). On each package's settings page, add a trusted publisher:",
    "",
    ...toTrust.map((r) => `- [ ] [\`${r.name}\`](https://www.npmjs.com/package/${r.name}/access)`),
    "",
    "| Setting | Value |",
    "| --- | --- |",
    "| Publisher | GitHub Actions |",
    `| Organization or user | \`${owner}\` |`,
    `| Repository | \`${repo}\` |`,
    "| Workflow filename | `release.yml` |",
    "| Environment name | `release` |",
    "| Allowed actions | **npm publish** (not only staged publishing) |",
  );
}
const extensionRegistries = await missingRegistries();
if (extensionRegistries.length) {
  lines.push(
    "",
    `**VS Code extension**: \`${extension.name}@${extension.version}\` goes to the ${extensionRegistries.map((r) => registryNames[r]).join(" and ")}.`,
  );
  const firstTime = [];
  if (extensionRegistries.includes("marketplace") && !(await marketplaceVersions())) {
    firstTime.push(
      `- [ ] VS Code Marketplace: create the publisher \`${extension.publisher}\` if needed, and add a trusted publishing policy on its Trusted Publishing page: repository owner \`${owner}\`, repository \`${repo}\`, workflow \`release.yml\`, environment \`release\``,
    );
  }
  if (extensionRegistries.includes("open-vsx") && !(await openVsxHas())) {
    firstTime.push(
      `- [ ] Open VSX: create the namespace \`${extension.publisher}\` and store a token as the \`OVSX_PAT\` secret of the \`release\` environment`,
    );
  }
  lines.push(
    "",
    firstTime.length
      ? `First publication there; see "The VS Code extension" in docs/releasing.md:\n\n${firstTime.join("\n")}`
      : "Nothing to do: the Release workflow publishes it with trusted publishing (Marketplace) and the `OVSX_PAT` secret (Open VSX).",
  );
}
if (githubActionTagMissing()) {
  lines.push(
    "",
    `**GitHub action**: \`${githubAction.tag}\` is tagged, \`${githubAction.majorTag}\` moves to it, and its GitHub release is created.`,
    "",
    `- [ ] To list it on the GitHub Marketplace, edit the release \`${githubAction.tag}\` after Release and tick **Publish this Action to the GitHub Marketplace** (the first time, accept the Marketplace Developer Agreement). See "The GitHub action" in docs/releasing.md.`,
  );
}
lines.push(
  "",
  "## After merging",
  "",
  "Merging starts the **Release** workflow: open its run in the Actions tab and approve the `release` environment (**Review deployments**). It publishes the versions below, pushes their tags and creates their GitHub releases.",
  "",
  "Delete the `changeset-release/main` branch whenever you like once this pull request is merged: Release publishes from `main`, and the next Prepare release recreates the branch.",
  "",
  `_Written by the Prepare release workflow ([docs/releasing.md](https://github.com/${repository}/blob/main/docs/releasing.md))._`,
);
console.log(lines.join("\n"));

function repositoryFromRemote(): string {
  const url = execFileSync("git", ["remote", "get-url", "origin"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const match = /github\.com[:/](.+?)(?:\.git)?$/.exec(url);
  if (!match) {
    throw Error(`Cannot tell the GitHub repository from the origin remote: ${url}`);
  }
  return match[1]!;
}
