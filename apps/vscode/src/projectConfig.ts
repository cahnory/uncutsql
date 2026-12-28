import { dirname } from "node:path";

import type { ResolvedConfig } from "@uncutsql/cli";

import type { UncutSQL } from "./uncutsql.ts";

/** The installation API the configuration walk needs. */
export type ConfigInstallation = Pick<UncutSQL, "resolveConfig" | "runPromise">;

/** The nearest configuration above `directory` inside `root`, if any. */
export const findProjectConfig = async (
  installationFor: (directory: string) => Promise<ConfigInstallation>,
  directory: string,
  root: string,
): Promise<ResolvedConfig | undefined> => {
  for (let current = directory; ; current = dirname(current)) {
    const installation = await installationFor(current);
    const config = await installation.runPromise(installation.resolveConfig({}, current));
    if (config.configured) {
      return config;
    }
    if (current === root || current === dirname(current)) {
      return undefined;
    }
  }
};
