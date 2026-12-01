// pnpm release:placeholders (by hand, logged in to npm): creates on npm the public packages that are not
// there yet, so their trusted publishers can be set up before the release.
//
// npm cannot create an empty package, even in an organization: a package exists once a version is
// published. Each missing package gets `0.0.0-placeholder.0` under the `placeholder` dist-tag, with only
// a package.json and a README that points to the first release. npm also points `latest` at it until
// the release publishes a real version. npm asks for two-factor authentication in the browser; ticking
// "skip for 5 minutes" avoids one prompt per package. Packages already on npm are skipped, so a rerun
// only publishes what is missing.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { root, workspacePackages } from "./workspace.ts";

const VERSION = "0.0.0-placeholder.0";

const onNpm = (name: string) => {
  const result = spawnSync("npm", ["view", name, "version"], { cwd: root, encoding: "utf8" });
  if (result.status === 0) {
    return true;
  }
  if (/E404/.test(result.stderr)) {
    return false;
  }
  throw Error(`npm view ${name} failed:\n${result.stderr}`);
};

const missing = workspacePackages().filter((pkg) => !pkg.private && !onNpm(pkg.name));
if (!missing.length) {
  console.log("Every public package is already on npm.");
  process.exit(0);
}

for (const pkg of missing) {
  const dir = mkdtempSync(join(tmpdir(), "placeholder-"));
  try {
    writeFileSync(
      join(dir, "package.json"),
      `${JSON.stringify(
        {
          description: `Placeholder reserving the name; install a version of ${pkg.name} above 0.0.0.`,
          name: pkg.name,
          publishConfig: { access: "public" },
          repository: {
            directory: relative(root, pkg.dir),
            type: "git",
            url: "git+https://github.com/cahnory/uncutsql.git",
          },
          version: VERSION,
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(dir, "README.md"),
      `# ${pkg.name}\n\nThis version only reserves the name. Install a later version; see [UncutSQL](https://github.com/cahnory/uncutsql).\n`,
    );
    console.log(`Publishing ${pkg.name}@${VERSION}`);
    const result = spawnSync("npm", ["publish", "--tag", "placeholder"], {
      cwd: dir,
      stdio: "inherit",
    });
    if (result.status !== 0) {
      throw Error(`npm publish failed for ${pkg.name}; rerun to continue from it.`);
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}
console.log(
  `Created ${missing.map((pkg) => pkg.name).join(", ")}. Set up their trusted publishers next.`,
);
