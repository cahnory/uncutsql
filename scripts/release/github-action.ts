// The GitHub action (apps/github-action, metadata in the root action.yml, ADR 0076): versioned by
// changesets like the npm packages but never published to npm ("private": true). A version is
// released as the tags `v<version>` and `v<major>` (moved), and a GitHub release that can be listed
// on the GitHub Marketplace, which only lists the action of a repository's root action.yml.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { root } from "./workspace.ts";

export const githubActionDir = join(root, "apps/github-action");

const { version } = JSON.parse(readFileSync(join(githubActionDir, "package.json"), "utf8")) as {
  version: string;
};

export const githubAction = {
  /** The moving tag users pin: `v0` while the action is 0.x. */
  majorTag: `v${version.split(".")[0]}`,
  tag: `v${version}`,
  version,
};

/** Whether this version is versioned (not 0.0.0) and its tag is not on origin yet. */
export const githubActionTagMissing = () =>
  githubAction.version !== "0.0.0" &&
  !execFileSync("git", ["ls-remote", "--tags", "origin", `refs/tags/${githubAction.tag}`], {
    cwd: root,
    encoding: "utf8",
  }).trim();
