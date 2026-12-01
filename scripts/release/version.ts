// pnpm release:version: applies the pending changesets (version bumps and changelogs).
// Below 1.0, a breaking change is a minor bump: a changeset asking for `major` on a 0.x package is
// turned into `minor` first, and its entry is labelled **Breaking:** so the change stays visible.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { root, workspacePackages } from "./workspace.ts";

const versions = new Map(workspacePackages().map((p) => [p.name, p.version ?? ""]));
const changesetDir = join(root, ".changeset");
const BREAKING = "**Breaking:** ";

for (const name of readdirSync(changesetDir).filter(
  (f) => f.endsWith(".md") && f !== "README.md",
)) {
  const file = join(changesetDir, name);
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(readFileSync(file, "utf8"));
  if (!match) {
    continue;
  }
  let downgraded = false;
  // Front matter lines look like `"@uncutsql/core": major`.
  const header = match[1]!.replace(
    /^(\s*["']?)([^"'\s:][^"'\s]*)(["']?\s*:\s*)major\s*$/gm,
    (line, open: string, pkg: string, separator: string) => {
      if (!versions.get(pkg)?.startsWith("0.")) {
        return line;
      }
      downgraded = true;
      return `${open}${pkg}${separator}minor`;
    },
  );
  if (!downgraded) {
    continue;
  }
  const summary = match[2]!.trimStart();
  writeFileSync(
    file,
    `---\n${header}\n---\n\n${summary.startsWith(BREAKING) ? summary : BREAKING + summary}`,
  );
  console.log(`${name}: major → minor (below 1.0), labelled Breaking`);
}

execFileSync("pnpm", ["exec", "changeset", "version"], { cwd: root, stdio: "inherit" });
// Changesets writes the changelogs and manifests in its own style; keep them as `pnpm check:format` wants.
execFileSync("pnpm", ["fix:format"], { cwd: root, stdio: "inherit" });
