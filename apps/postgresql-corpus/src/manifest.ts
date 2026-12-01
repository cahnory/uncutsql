// Corpus manifest: loading, validation and file integrity checks.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

export const kinds = ["ddl", "pg_dump"] as const;
export type CorpusKind = (typeof kinds)[number];

export const origins = [
  "application",
  "prisma",
  "rails",
  "django",
  "drizzle",
  "typeorm",
  "other",
] as const;
export type CorpusOrigin = (typeof origins)[number];

/** The license policy: permissive SPDX identifiers only. */
export const permissiveLicenses = [
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "PostgreSQL",
  "CC0-1.0",
  "Unlicense",
] as const;

export interface CorpusFile {
  readonly path: string;
  readonly sha256: string;
}

export interface CorpusEntry {
  readonly files: readonly CorpusFile[];
  readonly id: string;
  readonly kind: CorpusKind;
  readonly license: string;
  readonly licenseFile: string;
  /** Native PostgreSQL load status, filled by a later task. */
  readonly native?: string;
  readonly notes?: string;
  readonly origin: CorpusOrigin;
  readonly postgresVersion: string;
  readonly revision: string;
  readonly source: string;
}

export interface LoadedFile {
  readonly path: string;
  readonly text: string;
}

export interface LoadedEntry {
  readonly entry: CorpusEntry;
  /** Files in manifest order, verified against their sha256. */
  readonly files: readonly LoadedFile[];
}

export class ManifestError extends Error {
  override readonly name = "ManifestError";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A relative path that stays inside its entry directory. */
const isEntryPath = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  !isAbsolute(value) &&
  !normalize(value).startsWith("..");

const entryFields = new Set([
  "files",
  "id",
  "kind",
  "license",
  "licenseFile",
  "native",
  "notes",
  "origin",
  "postgresVersion",
  "revision",
  "source",
]);

const validateEntry = (value: unknown, index: number): CorpusEntry => {
  const id = isRecord(value) && typeof value.id === "string" ? value.id : undefined;
  const fail = (problem: string): never => {
    throw new ManifestError(
      `Corpus manifest entry ${id === undefined ? `#${index}` : JSON.stringify(id)}: ${problem}`,
    );
  };
  if (!isRecord(value)) {
    return fail("must be an object");
  }
  if (id === undefined || !/^[a-z0-9][a-z0-9._-]*$/.test(id)) {
    fail("id must be a lowercase directory name (a-z, 0-9, '.', '_', '-')");
  }
  for (const key of Object.keys(value)) {
    if (!entryFields.has(key)) {
      fail(`unknown field ${JSON.stringify(key)}`);
    }
  }
  const text = (field: string) => {
    const item = value[field];
    if (typeof item !== "string" || item.length === 0) {
      return fail(`${field} must be a non-empty string`);
    }
    return item;
  };
  const kind = text("kind");
  if (!(kinds as readonly string[]).includes(kind)) {
    fail(`kind must be one of ${kinds.join(", ")}`);
  }
  const origin = text("origin");
  if (!(origins as readonly string[]).includes(origin)) {
    fail(`origin must be one of ${origins.join(", ")}`);
  }
  const license = text("license");
  if (!(permissiveLicenses as readonly string[]).includes(license)) {
    fail(`license ${license} is not in the permissive list (${permissiveLicenses.join(", ")})`);
  }
  const licenseFile = text("licenseFile");
  if (!isEntryPath(licenseFile)) {
    fail("licenseFile must be a relative path inside the entry directory");
  }
  if (!Array.isArray(value.files) || value.files.length === 0) {
    fail("files must be a non-empty array");
  }
  const files = (value.files as unknown[]).map((file, position): CorpusFile => {
    if (
      !isRecord(file) ||
      !isEntryPath(file.path) ||
      typeof file.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(file.sha256)
    ) {
      return fail(
        `files[${position}] must be { path, sha256 } with a relative path and a lowercase hex sha256`,
      );
    }
    return { path: file.path, sha256: file.sha256 };
  });
  for (const field of ["native", "notes"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      fail(`${field} must be a string when present`);
    }
  }
  return {
    files,
    id: id!,
    kind: kind as CorpusKind,
    license,
    licenseFile,
    origin: origin as CorpusOrigin,
    postgresVersion: text("postgresVersion"),
    revision: text("revision"),
    source: text("source"),
    ...(value.native === undefined ? {} : { native: value.native as string }),
    ...(value.notes === undefined ? {} : { notes: value.notes as string }),
  };
};

/** Validates parsed `manifest.json` content; errors name the offending entry. */
export const validateManifest = (value: unknown): readonly CorpusEntry[] => {
  if (!isRecord(value) || !Array.isArray(value.entries)) {
    throw new ManifestError("Corpus manifest must be an object with an entries array");
  }
  const entries = value.entries.map(validateEntry);
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) {
      throw new ManifestError(`Corpus manifest entry ${JSON.stringify(entry.id)}: duplicate id`);
    }
    seen.add(entry.id);
  }
  return entries;
};

export const sha256 = (content: Buffer | string): string =>
  createHash("sha256").update(content).digest("hex");

/** Loads `<corpus>/manifest.json` and every entry's files, verifying their sha256. */
export const loadCorpus = (corpus: string): readonly LoadedEntry[] => {
  const manifestPath = join(corpus, "manifest.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (cause) {
    throw new ManifestError(`Cannot read corpus manifest: ${(cause as Error).message}`);
  }
  return validateManifest(parsed).map((entry) => {
    const directory = join(corpus, entry.id);
    const fail = (problem: string): never => {
      throw new ManifestError(`Corpus entry ${JSON.stringify(entry.id)}: ${problem}`);
    };
    if (!existsSync(join(directory, entry.licenseFile))) {
      fail(`license file ${entry.licenseFile} is missing`);
    }
    const files = entry.files.map((file) => {
      const path = join(directory, file.path);
      if (!existsSync(path)) {
        return fail(`file ${file.path} is missing`);
      }
      const content = readFileSync(path);
      const actual = sha256(content);
      if (actual !== file.sha256) {
        fail(`file ${file.path} sha256 mismatch (manifest ${file.sha256}, file ${actual})`);
      }
      return { path: file.path, text: content.toString("utf8") };
    });
    return { entry, files };
  });
};
