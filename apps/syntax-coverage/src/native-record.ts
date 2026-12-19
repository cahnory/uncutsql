// Native records and report sentences, shared by the server engines without running the CLI.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { Catalog } from "./catalog.ts";

export type ServerDialect = Exclude<Catalog["dialect"], "sqlite">;

export interface NativeRecord {
  readonly digest: string;
  readonly server: string;
}

export const digest = (catalog: Catalog) =>
  createHash("sha256").update(JSON.stringify(catalog)).digest("hex");

export const nativeRecordPath = (dialect: ServerDialect) =>
  resolve(import.meta.dirname, `../catalogs/${dialect}/native.json`);

export const readNativeRecord = (dialect: ServerDialect): NativeRecord | undefined => {
  const path = nativeRecordPath(dialect);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as NativeRecord) : undefined;
};

const skipped = (catalog: Catalog) =>
  catalog.sections
    .flatMap((section) => section.items)
    .filter((item) => item.skipNative !== undefined)
    .reduce((sum, item) => sum + item.probes.length + (item.rejects?.length ?? 0), 0);

const except = (catalog: Catalog) => {
  const count = skipped(catalog);
  return count === 0
    ? ""
    : `, except ${count} probe${count === 1 ? "" : "s"} that cannot run there (see \`skipNative\` in the catalog)`;
};

/** The native sentence of a report; SQLite and PostgreSQL keep their existing wording. */
export const nativeSentence = (
  catalog: Catalog,
  record: NativeRecord | undefined,
  command: string,
): string => {
  if (catalog.dialect === "sqlite") {
    return `Every report run checks the probes on node:sqlite${except(catalog)}.`;
  }
  const engine = catalog.dialect === "mysql" ? "MySQL" : "PostgreSQL";
  return record?.digest === digest(catalog)
    ? `The probes were checked on ${engine} ${record.server}${except(catalog)}.`
    : `The probes changed since the last check on ${engine}: run \`${command} --native\`.`;
};

/** The registered server catalogs selected by `--native [--dialect <name>]`, or the CLI error. */
export const selectNativeCatalogs = <T extends Catalog>(
  catalogs: readonly T[],
  dialect: string | undefined,
): { readonly catalogs: readonly T[] } | { readonly error: string } => {
  const servers = catalogs.filter((catalog) => catalog.dialect !== "sqlite");
  if (dialect === undefined) {
    return { catalogs: servers };
  }
  if (dialect === "sqlite") {
    return { error: "--dialect sqlite is not a server catalog" };
  }
  if (dialect !== "mysql" && dialect !== "postgresql") {
    return { error: `unknown dialect "${dialect}"` };
  }
  const selected = servers.filter((catalog) => catalog.dialect === dialect);
  return selected.length === 0
    ? { error: `no ${dialect} catalog is registered for --native` }
    : { catalogs: selected };
};
