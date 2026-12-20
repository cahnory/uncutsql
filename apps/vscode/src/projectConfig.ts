import { dirname } from "node:path";

import type { ResolvedConfig } from "@uncutsql/cli";

import type { UncutSQL } from "./uncutsql.ts";

/** The installation API the configuration walk needs. */
export type ConfigInstallation = Pick<UncutSQL, "resolveStructuralConfig" | "runPromise">;

/**
 * The nearest configuration above `directory` inside `root`, if any. Each level resolves
 * structurally through the installation's `resolveStructuralConfig`: the editor walk performs no
 * DIALECT-DEPENDENT managed-schema validation — malformed structural lists still fail early, and
 * a defined list is validated only when a path consumes the dialect through `loadDialectModule`
 * (moduleFor/serviceFor in extension.ts), which keeps the exact languageService on
 * `{ dialectError, languageService }`. Structural resolution loads no PLUGINS — JavaScript and
 * TypeScript configuration files may still be imported — and without a list nothing loads here
 * either. No freshness guarantee is claimed for the cached module loads.
 */
export const findProjectConfig = async (
  installationFor: (directory: string) => Promise<ConfigInstallation>,
  directory: string,
  root: string,
): Promise<ResolvedConfig | undefined> => {
  for (let current = directory; ; current = dirname(current)) {
    const installation = await installationFor(current);
    const config = await installation.runPromise(installation.resolveStructuralConfig({}, current));
    if (config.configured) {
      return config;
    }
    if (current === root || current === dirname(current)) {
      return undefined;
    }
  }
};
