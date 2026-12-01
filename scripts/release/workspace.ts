// The workspace packages, as the release scripts see them.
import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const root = resolve(import.meta.dirname, "../..");

export interface WorkspacePackage {
  dir: string;
  license: string | undefined;
  name: string;
  private: boolean;
  /** Names in dependencies, peerDependencies and optionalDependencies: what an install pulls in. */
  runtimeDependencies: string[];
  version: string | undefined;
}

export function workspacePackages(): WorkspacePackage[] {
  return globSync(["libs/*/package.json", "apps/*/package.json"], { cwd: root }).map((file) => {
    const manifest = JSON.parse(readFileSync(join(root, file), "utf8")) as {
      dependencies?: Record<string, string>;
      license?: string;
      name: string;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      private?: boolean;
      version?: string;
    };
    return {
      dir: join(root, dirname(file)),
      license: manifest.license,
      name: manifest.name,
      private: manifest.private === true,
      runtimeDependencies: Object.keys({
        ...manifest.dependencies,
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
      }),
      version: manifest.version,
    };
  });
}
