// Corpus manifest: loading, validation and file integrity checks.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

import { Data, Effect } from "effect";

import { isRecord } from "@uncutsql/core/utils";

export const kinds = ["ddl", "pg_dump"] as const;
export type CorpusKind = (typeof kinds)[number];

const origins = [
  "application",
  "prisma",
  "rails",
  "django",
  "drizzle",
  "typeorm",
  "other",
] as const;
type CorpusOrigin = (typeof origins)[number];

/** The license policy: permissive SPDX identifiers only. */
const permissiveLicenses = [
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "PostgreSQL",
  "CC0-1.0",
  "Unlicense",
] as const;

const nativeStatuses = ["valid", "invalid", "unverified"] as const;
type NativeStatus = (typeof nativeStatuses)[number];

/** The result of loading an entry into native PostgreSQL. */
export interface NativeResult {
  /** `valid`: statement counts; `invalid`: first failing location and server message; `unverified`: missing extensions. */
  readonly detail?: string;
  /** `server_version` of the server that loaded the entry. */
  readonly server: string;
  readonly status: NativeStatus;
}

const extractStatuses = ["round-trips", "omissions", "fails"] as const;
type ExtractStatus = (typeof extractStatuses)[number];

/** The result of the extract stage on an entry that loads natively (ADR 0031 Decision 9). */
export interface ExtractCheck {
  /** `omissions`: counts per category and the first lines; `fails`: the step and its first difference. */
  readonly detail?: string;
  /** `server_version` of the server that loaded the entry. */
  readonly server: string;
  readonly status: ExtractStatus;
}

interface CorpusFile {
  readonly path: string;
  readonly sha256: string;
}

export interface CorpusEntry {
  /** Extract stage status, written by `report --native` for entries that load. */
  readonly extract?: ExtractCheck;
  readonly files: readonly CorpusFile[];
  readonly id: string;
  readonly kind: CorpusKind;
  readonly license: string;
  readonly licenseFile: string;
  /** The namespaces the extract stage manages; absent: every user namespace. */
  readonly managedSchemas?: readonly string[];
  /** Native PostgreSQL load status, written by `report --native`. */
  readonly native?: NativeResult;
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

/** An invalid manifest or entry, or an entry file that is missing or altered. */
class ManifestError extends Data.TaggedError("ManifestError")<{ readonly message: string }> {}

/** A relative path that stays inside its entry directory. */
const isEntryPath = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  !isAbsolute(value) &&
  !normalize(value).startsWith("..");

const entryFields = new Set([
  "extract",
  "files",
  "id",
  "kind",
  "license",
  "licenseFile",
  "managedSchemas",
  "native",
  "notes",
  "origin",
  "postgresVersion",
  "revision",
  "source",
]);

const validateEntry = (value: unknown, index: number): Effect.Effect<CorpusEntry, ManifestError> =>
  Effect.gen(function* () {
    const id = isRecord(value) && typeof value.id === "string" ? value.id : undefined;
    const fail = (problem: string) =>
      new ManifestError({
        message: `Corpus manifest entry ${id === undefined ? `#${index}` : JSON.stringify(id)}: ${problem}`,
      });
    if (!isRecord(value)) {
      return yield* fail("must be an object");
    }
    if (id === undefined || !/^[a-z0-9][a-z0-9._-]*$/.test(id)) {
      return yield* fail("id must be a lowercase directory name (a-z, 0-9, '.', '_', '-')");
    }
    for (const key of Object.keys(value)) {
      if (!entryFields.has(key)) {
        return yield* fail(`unknown field ${JSON.stringify(key)}`);
      }
    }
    const text = (field: string) => {
      const item = value[field];
      return typeof item !== "string" || item.length === 0
        ? Effect.fail(fail(`${field} must be a non-empty string`))
        : Effect.succeed(item);
    };
    const kind = yield* text("kind");
    if (!(kinds as readonly string[]).includes(kind)) {
      return yield* fail(`kind must be one of ${kinds.join(", ")}`);
    }
    const origin = yield* text("origin");
    if (!(origins as readonly string[]).includes(origin)) {
      return yield* fail(`origin must be one of ${origins.join(", ")}`);
    }
    const license = yield* text("license");
    if (!(permissiveLicenses as readonly string[]).includes(license)) {
      return yield* fail(
        `license ${license} is not in the permissive list (${permissiveLicenses.join(", ")})`,
      );
    }
    const licenseFile = yield* text("licenseFile");
    if (!isEntryPath(licenseFile)) {
      return yield* fail("licenseFile must be a relative path inside the entry directory");
    }
    if (!Array.isArray(value.files) || value.files.length === 0) {
      return yield* fail("files must be a non-empty array");
    }
    const files = yield* Effect.forEach(value.files as unknown[], (file, position) =>
      !isRecord(file) ||
      !isEntryPath(file.path) ||
      typeof file.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(file.sha256)
        ? Effect.fail(
            fail(
              `files[${position}] must be { path, sha256 } with a relative path and a lowercase hex sha256`,
            ),
          )
        : Effect.succeed<CorpusFile>({ path: file.path, sha256: file.sha256 }),
    );
    if (value.notes !== undefined && typeof value.notes !== "string") {
      return yield* fail("notes must be a string when present");
    }
    const result = (field: string, statuses: readonly string[]) => {
      const item = value[field];
      return item !== undefined &&
        (!isRecord(item) ||
          Object.keys(item).some((key) => !["detail", "server", "status"].includes(key)) ||
          !(statuses as readonly unknown[]).includes(item.status) ||
          typeof item.server !== "string" ||
          item.server.length === 0 ||
          (item.detail !== undefined && typeof item.detail !== "string"))
        ? Effect.fail(
            fail(
              `${field} must be { status: ${statuses.join(" | ")}, server, detail? } when present`,
            ),
          )
        : Effect.succeed(item);
    };
    const native = yield* result("native", nativeStatuses);
    const extract = yield* result("extract", extractStatuses);
    const managed = value.managedSchemas;
    if (
      managed !== undefined &&
      (!Array.isArray(managed) ||
        !managed.every((name) => typeof name === "string" && name.length > 0) ||
        new Set(managed).size !== managed.length ||
        !managed.includes("public"))
    ) {
      return yield* fail(
        'managedSchemas must be an array of distinct schema names that includes "public"',
      );
    }
    return {
      files,
      id,
      kind: kind as CorpusKind,
      license,
      licenseFile,
      origin: origin as CorpusOrigin,
      postgresVersion: yield* text("postgresVersion"),
      revision: yield* text("revision"),
      source: yield* text("source"),
      ...(extract === undefined ? {} : { extract: extract as unknown as ExtractCheck }),
      ...(managed === undefined ? {} : { managedSchemas: managed as string[] }),
      ...(native === undefined ? {} : { native: native as unknown as NativeResult }),
      ...(value.notes === undefined ? {} : { notes: value.notes as string }),
    };
  });

/** Validates parsed `manifest.json` content; errors name the offending entry. */
export const validateManifest = (
  value: unknown,
): Effect.Effect<readonly CorpusEntry[], ManifestError> =>
  Effect.gen(function* () {
    if (!isRecord(value) || !Array.isArray(value.entries)) {
      return yield* new ManifestError({
        message: "Corpus manifest must be an object with an entries array",
      });
    }
    const entries = yield* Effect.forEach(value.entries, validateEntry);
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.id)) {
        return yield* new ManifestError({
          message: `Corpus manifest entry ${JSON.stringify(entry.id)}: duplicate id`,
        });
      }
      seen.add(entry.id);
    }
    return entries;
  });

const sha256 = (content: Buffer | string): string =>
  createHash("sha256").update(content).digest("hex");

const readManifest = (corpus: string): Effect.Effect<unknown, ManifestError> =>
  Effect.try({
    catch: (cause) =>
      new ManifestError({ message: `Cannot read corpus manifest: ${(cause as Error).message}` }),
    try: (): unknown => JSON.parse(readFileSync(join(corpus, "manifest.json"), "utf8")),
  });

/** What `report --native` records for an entry. */
export interface EntryResult {
  /** Absent when the entry did not load, which removes a recorded `extract`. */
  readonly extract?: ExtractCheck;
  readonly native: NativeResult;
}

const written = ({ detail, server, status }: ExtractCheck | NativeResult) => ({
  ...(detail === undefined ? {} : { detail }),
  server,
  status,
});

/**
 * Sets the `native` and `extract` fields of the entries in `results` in
 * `<corpus>/manifest.json`. Other fields keep their order; a new field goes last. The output is
 * two-space JSON, as oxfmt keeps it.
 */
export const writeNativeResults = (
  corpus: string,
  results: ReadonlyMap<string, EntryResult>,
): Effect.Effect<void, ManifestError> =>
  Effect.gen(function* () {
    const manifest = yield* readManifest(corpus);
    yield* validateManifest(manifest);
    for (const entry of (manifest as { entries: Record<string, unknown>[] }).entries) {
      const result = results.get(entry.id as string);
      if (result !== undefined) {
        entry.native = written(result.native);
        if (result.extract === undefined) {
          delete entry.extract;
        } else {
          entry.extract = written(result.extract);
        }
      }
    }
    writeFileSync(join(corpus, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  });

/** Loads `<corpus>/manifest.json` and every entry's files, verifying their sha256. */
export const loadCorpus = (corpus: string): Effect.Effect<readonly LoadedEntry[], ManifestError> =>
  Effect.flatMap(Effect.flatMap(readManifest(corpus), validateManifest), (entries) =>
    Effect.forEach(entries, (entry) =>
      Effect.gen(function* () {
        const directory = join(corpus, entry.id);
        const fail = (problem: string) =>
          new ManifestError({ message: `Corpus entry ${JSON.stringify(entry.id)}: ${problem}` });
        if (!existsSync(join(directory, entry.licenseFile))) {
          return yield* fail(`license file ${entry.licenseFile} is missing`);
        }
        const files = yield* Effect.forEach(entry.files, (file) => {
          const path = join(directory, file.path);
          if (!existsSync(path)) {
            return Effect.fail(fail(`file ${file.path} is missing`));
          }
          const content = readFileSync(path);
          const actual = sha256(content);
          return actual === file.sha256
            ? Effect.succeed({ path: file.path, text: content.toString("utf8") })
            : Effect.fail(
                fail(`file ${file.path} sha256 mismatch (manifest ${file.sha256}, file ${actual})`),
              );
        });
        return { entry, files };
      }),
    ),
  );
