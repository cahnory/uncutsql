import { constants } from "node:fs";
import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { hashMigrationPair } from "@uncutsql/core";
import type { EnumAnswer, LossAnswer } from "@uncutsql/core";

import type { SchemaLock } from "./lock.ts";

const isMigrationId = (id: number) => Number.isSafeInteger(id) && id > 0;

/** Fixed names of a draft in the migrations directory (ADR 0045 Decision 3). */
export const draftNames = {
  decisions: "draft.decisions.json",
  down: "draft.down.sql",
  up: "draft.up.sql",
} as const;

export function pairNames(id: number) {
  if (!isMigrationId(id)) {
    throw new RangeError(`Invalid migration ID: ${id}`);
  }
  const stem = String(id).padStart(6, "0");
  return { down: `${stem}.down.sql`, up: `${stem}.up.sql` };
}

export function baselinePairNames(id: number) {
  const { down, up } = pairNames(id);
  return { down: `baseline-${down}`, up: `baseline-${up}` };
}

interface PairPaths {
  readonly downPath: string;
  readonly upPath: string;
}

interface ListedPair extends PairPaths {
  readonly baseline: boolean;
  readonly id: number;
}

type HistoryLock = Pick<SchemaLock, "baseline" | "lastMigrationId">;

export async function listMigrationPairs(
  directory: string,
  lock?: HistoryLock,
): Promise<ListedPair[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const groups = new Map<
    string,
    {
      baseline: boolean;
      downPath?: string;
      id: number;
      names: ReturnType<typeof pairNames>;
      upPath?: string;
    }
  >();
  for (const entry of entries) {
    const match = /^(baseline-)?([0-9]+)\.(up|down)\.sql$/.exec(entry.name);
    if (!match) {
      continue;
    }
    const baseline = match[1] !== undefined;
    const id = Number(match[2]);
    if (!isMigrationId(id)) {
      continue;
    }
    const names = baseline ? baselinePairNames(id) : pairNames(id);
    const half = match[3] === "up" ? "up" : "down";
    if (entry.name !== names[half]) {
      continue;
    }

    const path = join(directory, entry.name);
    if (!entry.isFile()) {
      throw new Error(`${path}: migration half is not a regular file`);
    }
    await access(path, constants.R_OK).catch((cause: unknown) => {
      throw new Error(`${path}: migration half is not readable`, { cause });
    });

    const pair = groups.get(names.up) ?? { baseline, id, names };
    if (half === "up") {
      pair.upPath = path;
    } else {
      pair.downPath = path;
    }
    groups.set(names.up, pair);
  }

  const pairs: ListedPair[] = [];
  const baselineId = lock?.baseline?.id;
  const tip = lock?.lastMigrationId ?? 0;
  let nextId = (baselineId ?? 0) + 1;
  let baselineFound = false;
  const sorted = [...groups.values()].sort(
    (a, b) => a.id - b.id || Number(b.baseline) - Number(a.baseline),
  );
  for (const { baseline, downPath, id, names, upPath } of sorted) {
    const expected = baseline ? id === baselineId : id > (baselineId ?? 0) && id <= tip;
    if (!upPath || !downPath) {
      if (expected) {
        throw new Error(
          `Missing migration half: ${join(directory, upPath ? names.down : names.up)}`,
        );
      }
      throw new Error(`Orphan migration half: ${upPath ?? downPath}`);
    }
    if (!expected) {
      throw new Error(`Lock/history mismatch: unexpected pair ${names.up} and ${names.down}`);
    }
    if (baseline) {
      baselineFound = true;
    } else {
      if (id !== nextId) {
        throw absentPair(pairNames(nextId));
      }
      nextId++;
    }
    pairs.push({ baseline, downPath, id, upPath });
  }
  if (baselineId !== undefined && !baselineFound) {
    throw absentPair(baselinePairNames(baselineId));
  }
  if (nextId <= tip) {
    throw absentPair(pairNames(nextId));
  }
  return pairs;
}

function absentPair({ down, up }: ReturnType<typeof pairNames>) {
  return new Error(`Lock/history mismatch: expected pair ${up} and ${down} is absent`);
}

const unavailablePrefix = "-- uncutsql-down unavailable: ";

export function unavailableDown(reason: string): string {
  const line = reason.replace(/[\r\n]+/g, " ");
  if (!line.trim()) {
    throw new Error("Unavailable down reason is blank");
  }
  return `${unavailablePrefix}${line}\n`;
}

export const decisionsPrefix = "-- uncutsql-decisions: ";

/** A decisions line, newline included; U+2028 and U+2029 are escaped so it stays one line. */
export const decisionsLine = (document: unknown) =>
  `${decisionsPrefix}${JSON.stringify(document).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029")}\n`;

/** The JSON of up's decisions line (line 2), if it has one. */
export const upDecisionsJson = (up: string) => {
  const line = up.split("\n")[1];
  return line?.startsWith(decisionsPrefix) ? line.slice(decisionsPrefix.length) : undefined;
};

export const lineJson = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
};

/** The answers of a decisions line's JSON: table and column entries, and enum ones. */
export const lineEntries = (json: string | undefined): (EnumAnswer | LossAnswer)[] => {
  const decisions = (lineJson(json ?? "") as { decisions?: unknown } | undefined)?.decisions;
  return Array.isArray(decisions)
    ? decisions.filter(
        (item): item is EnumAnswer | LossAnswer =>
          typeof item === "object" &&
          item !== null &&
          ("table" in item || "enum" in item) &&
          "resolution" in item,
      )
    : [];
};

export function parseDown(
  text: string,
): { decisions?: string; sql: string } | { reason: string; text: string } {
  if (text.startsWith(unavailablePrefix)) {
    const reason = text.slice(unavailablePrefix.length, -1);
    if (!text.endsWith("\n") || !reason.trim() || /[\r\n]/.test(reason)) {
      throw new Error("Malformed unavailable down record");
    }
    return { reason, text };
  }
  if (!text.trim()) {
    throw new Error("Blank down file");
  }
  if (text.startsWith(decisionsPrefix)) {
    // The first line holds the decisions as one JSON line; the whole text stays executable SQL.
    const end = text.indexOf("\n");
    const decisions = end === -1 ? "" : text.slice(decisionsPrefix.length, end);
    if (!decisions.trim() || decisions.includes("\r")) {
      throw new Error("Malformed down decisions line");
    }
    if (text.slice(end + 1).startsWith(unavailablePrefix)) {
      throw new Error("Malformed down file: an unavailable record cannot follow a decisions line");
    }
    return { decisions, sql: text };
  }
  return { sql: text };
}

export async function readMigrationPair({ downPath, upPath }: PairPaths) {
  const [upBytes, downBytes] = await Promise.all([readFile(upPath), readFile(downPath)]);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const up = decoder.decode(upBytes);
  const down = decoder.decode(downBytes);
  return { down, downPath, sha256: hashMigrationPair(up, down), up, upPath };
}
