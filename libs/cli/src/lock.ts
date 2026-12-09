import { createHash } from "node:crypto";
import { join } from "node:path";

import { Data, Effect } from "effect";

import { decodeDatabaseSchema, validateDatabase } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";
import { stableJson } from "@uncutsql/core/utils";

import { baselinePairNames, parseDown, readMigrationPair } from "./migration-pair.ts";

export class GenerationError extends Data.TaggedError("GenerationError")<{
  readonly message: string;
}> {}
export interface SchemaLock {
  readonly baseline?: { readonly checkpoint: string; readonly id: number; readonly sha256: string };
  readonly database: DatabaseSchema;
  readonly dialect: string;
  readonly formatVersion: 3;
  readonly lastMigrationId: number;
  readonly lastMigrationSha256: string;
}
/** The consumer owns lock metadata; core validates the embedded database model. */
export const decodeLock = (
  source: string,
  dialect?: string,
): Effect.Effect<SchemaLock, GenerationError> =>
  Effect.gen(function* () {
    const value: unknown = yield* Effect.try({
      catch: () => new GenerationError({ message: "Lock file is not valid JSON" }),
      try: () => JSON.parse(source),
    });
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return yield* Effect.fail(new GenerationError({ message: "Invalid lock file object" }));
    }
    const item = value as Record<string, unknown>;
    if (
      Object.keys(item).some(
        (key) =>
          ![
            "baseline",
            "formatVersion",
            "dialect",
            "lastMigrationId",
            "lastMigrationSha256",
            "database",
          ].includes(key),
      ) ||
      item.formatVersion !== 3 ||
      typeof item.dialect !== "string" ||
      typeof item.lastMigrationId !== "number" ||
      !Number.isSafeInteger(item.lastMigrationId) ||
      item.lastMigrationId < 1 ||
      typeof item.lastMigrationSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(item.lastMigrationSha256)
    ) {
      return yield* Effect.fail(
        new GenerationError({
          message: "Unsupported or malformed lock format (expected version 3)",
        }),
      );
    }
    if (dialect !== undefined && item.dialect !== dialect) {
      return yield* Effect.fail(
        new GenerationError({
          message: `Lock dialect ${JSON.stringify(item.dialect)} does not match ${JSON.stringify(dialect)}`,
        }),
      );
    }
    const baseline = item.baseline as SchemaLock["baseline"];
    if (
      baseline !== undefined &&
      (!baseline ||
        typeof baseline !== "object" ||
        !Number.isSafeInteger(baseline.id) ||
        baseline.id < 2 ||
        baseline.id > item.lastMigrationId ||
        typeof baseline.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(baseline.sha256) ||
        typeof baseline.checkpoint !== "string" ||
        !/^[a-f0-9]{64}$/.test(baseline.checkpoint) ||
        (baseline.id === item.lastMigrationId && baseline.checkpoint !== item.lastMigrationSha256))
    ) {
      return yield* Effect.fail(new GenerationError({ message: "Malformed compacted baseline" }));
    }
    const database = yield* decodeDatabaseSchema(item.database).pipe(
      Effect.mapError(
        (error) => new GenerationError({ message: `Invalid lock database: ${error.message}` }),
      ),
    );
    const diagnostics = validateDatabase(database, "before");
    if (diagnostics.length) {
      return yield* Effect.fail(
        new GenerationError({ message: diagnostics.map((item) => item.message).join("\n") }),
      );
    }
    return {
      ...(baseline && { baseline }),
      database,
      dialect: item.dialect,
      formatVersion: 3,
      lastMigrationId: item.lastMigrationId,
      lastMigrationSha256: item.lastMigrationSha256,
    };
  });

export const schemaDigest = (database: DatabaseSchema) =>
  createHash("sha256").update(stableJson(database), "utf8").digest("hex");

/** The chain header line of an up file: `-- uncutsql-chain v1 <parent|root> <schema digest>`. */
export const chainHeaderPattern = /^-- uncutsql-chain v1 (root|[a-f0-9]{64}) ([a-f0-9]{64})$/;

const invalid = (message: string) => Effect.fail(new GenerationError({ message }));

/** Hash the exact generated UTF-8 text, rejecting malformed byte sequences. */
export const readMigrationFile = (
  directory: string,
  names: { down: string; up: string },
  tip?: SchemaLock,
) =>
  Effect.gen(function* () {
    const filename = join(directory, names.up);
    const {
      down: text,
      sha256,
      up: sql,
    } = yield* readMigrationPair({ downPath: join(directory, names.down), upPath: filename });
    if (tip && sha256 !== tip.lastMigrationSha256) {
      return yield* invalid(`${filename}: content does not match the lock's migration hash`);
    }
    const match = chainHeaderPattern.exec(sql.split("\n", 1)[0]!);
    if (!match) {
      return yield* invalid(`${filename}: invalid migration chain header`);
    }
    if (tip && match[2] !== schemaDigest(tip.database)) {
      return yield* invalid(`${filename}: schema snapshot does not match the migration lock`);
    }
    const down = yield* Effect.fromResult(parseDown(text)).pipe(
      Effect.mapError((message) => new GenerationError({ message })),
    );
    return { down, parent: match[1], schemaHash: match[2]!, sha256, sql };
  });

export const readCompactedBaseline = (directory: string, lock: SchemaLock) =>
  Effect.gen(function* () {
    const baseline = lock.baseline!;
    const names = baselinePairNames(baseline.id);
    const path = join(directory, names.up);
    const tip =
      baseline.id === lock.lastMigrationId
        ? { ...lock, lastMigrationSha256: baseline.sha256 }
        : undefined;
    const file = yield* readMigrationFile(directory, names, tip);
    if (file.sha256 !== baseline.sha256 || file.parent !== "root") {
      return yield* invalid(`${path}: invalid baseline checksum or parent`);
    }
    return file;
  });
