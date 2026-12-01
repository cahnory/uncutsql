// The VS Code extension (apps/vscode): versioned by changesets like the npm packages, but published to
// the VS Code Marketplace and Open VSX instead of npm. It stays "private": true so changesets never
// publishes it to npm; its version is released when a registry does not have it yet.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { root } from "./workspace.ts";

export const extensionDir = join(root, "apps/vscode");

const manifest = JSON.parse(readFileSync(join(extensionDir, "package.json"), "utf8")) as {
  name: string;
  publisher: string;
  version: string;
};

export const extension = {
  /** `publisher.name`, the identifier both registries use. */
  id: `${manifest.publisher}.${manifest.name}`,
  name: manifest.name,
  publisher: manifest.publisher,
  /** The git tag and GitHub release of this version, named like the npm packages' ones. */
  tag: `${manifest.name}@${manifest.version}`,
  version: manifest.version,
};

export type Registry = "marketplace" | "open-vsx";

export const registryNames: Record<Registry, string> = {
  marketplace: "VS Code Marketplace",
  "open-vsx": "Open VSX",
};

/** The versions the VS Code Marketplace has, or undefined when the extension is not there at all. */
export async function marketplaceVersions(): Promise<string[] | undefined> {
  const response = await fetch(
    "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery",
    {
      body: JSON.stringify({
        filters: [{ criteria: [{ filterType: 7, value: extension.id }] }],
        // IncludeVersions
        flags: 1,
      }),
      headers: {
        Accept: "application/json;api-version=3.0-preview.1",
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  if (!response.ok) {
    throw Error(`The VS Code Marketplace query failed (${response.status})`);
  }
  const body = (await response.json()) as {
    results: { extensions: { versions: { version: string }[] }[] }[];
  };
  const found = body.results[0]?.extensions[0];
  return found?.versions.map((v) => v.version);
}

/** Whether Open VSX has `version` (or any version, without one) of the extension. */
export async function openVsxHas(version?: string): Promise<boolean> {
  const path = [extension.publisher, extension.name, version].filter(Boolean).join("/");
  const response = await fetch(`https://open-vsx.org/api/${path}`);
  if (response.status === 404) {
    return false;
  }
  if (!response.ok) {
    throw Error(`The Open VSX query failed (${response.status})`);
  }
  return true;
}

/** The registries that do not have this version yet. Version 0.0.0 was never released: none. */
export async function missingRegistries(): Promise<Registry[]> {
  if (extension.version === "0.0.0") {
    return [];
  }
  const missing: Registry[] = [];
  if (!(await marketplaceVersions())?.includes(extension.version)) {
    missing.push("marketplace");
  }
  if (!(await openVsxHas(extension.version))) {
    missing.push("open-vsx");
  }
  return missing;
}

/**
 * Why `registry` would refuse a publication from this workflow, or null. The Marketplace check makes
 * the trusted-publishing exchange `vsce publish --oidc` makes; Open VSX checks the OVSX_PAT token.
 */
export async function publishingProblem(registry: Registry): Promise<string | null> {
  if (registry === "marketplace") {
    const require = createRequire(join(root, "package.json"));
    const { getOIDCCredential } = require("@vscode/vsce/out/oidc.js") as {
      getOIDCCredential: (publisher: string) => Promise<string>;
    };
    try {
      await getOIDCCredential(extension.publisher);
      return null;
    } catch (error) {
      return `no trusted publishing policy for this workflow on publisher "${extension.publisher}" (${error instanceof Error ? error.message : String(error)})`;
    }
  }
  if (!process.env.OVSX_PAT) {
    return "the OVSX_PAT secret is not set in the release environment";
  }
  try {
    execFileSync("pnpm", ["exec", "ovsx", "verify-pat", extension.publisher], {
      cwd: root,
      stdio: "pipe",
    });
    return null;
  } catch (error) {
    const output = (error as { stderr?: Buffer }).stderr?.toString().trim();
    return `OVSX_PAT cannot publish to the "${extension.publisher}" namespace${output ? ` (${output})` : ""}`;
  }
}

/** Packages the extension into `outFile`, with README links pointing at this version's tag. */
export function packageExtension(outFile: string): void {
  const tree = `https://github.com/cahnory/uncutsql/blob/${encodeURIComponent(extension.tag)}/apps/vscode`;
  const raw = `https://github.com/cahnory/uncutsql/raw/${encodeURIComponent(extension.tag)}/apps/vscode`;
  execFileSync(
    "pnpm",
    [
      "exec",
      "vsce",
      "package",
      "--no-dependencies",
      // CHANGELOG.md is in "files" but exists only once changesets has released a version.
      "--allow-unused-files-pattern",
      "--baseContentUrl",
      tree,
      "--baseImagesUrl",
      raw,
      "--out",
      outFile,
    ],
    { cwd: extensionDir, stdio: "inherit" },
  );
}

export function publishExtension(registry: Registry, vsix: string): void {
  const [command, args] =
    registry === "marketplace"
      ? ["vsce", ["publish", "--oidc", "--packagePath", vsix]]
      : ["ovsx", ["publish", vsix]];
  execFileSync("pnpm", ["exec", command, ...args], { cwd: root, stdio: "inherit" });
}
