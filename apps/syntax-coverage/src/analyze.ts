import { Effect, Result } from "effect";

import { dialect as postgresql } from "@uncutsql/postgresql";
import { dialect as sqlite } from "@uncutsql/sqlite";

import type { Catalog, Item } from "./catalog.ts";

export type Status = "covered" | "missing" | "partial";

export interface ItemResult {
  readonly item: Item;
  /** Per probe, in catalog order: whether the dialect parses it. */
  readonly parsed: readonly boolean[];
  /** Per rejection probe, in catalog order: whether the dialect refuses it. */
  readonly refused: readonly boolean[];
  readonly status: Status;
}

export interface SectionResult {
  readonly items: readonly ItemResult[];
  readonly title: string;
}

/** Whether the dialect parses `sql`; a defect counts as a refusal so one probe cannot stop a run. */
const parses = (parse: (sql: string) => Effect.Effect<unknown, unknown>, sql: string): boolean => {
  try {
    return Result.isSuccess(Effect.runSync(Effect.result(parse(sql))));
  } catch {
    return false;
  }
};

const parsers = {
  postgresql: (sql: string) => postgresql.parse(sql),
  sqlite: (sql: string) => sqlite.parse(sql),
} satisfies Record<Catalog["dialect"], (sql: string) => Effect.Effect<unknown, unknown>>;

export const statusOf = (parsed: readonly boolean[]): Status =>
  parsed.every(Boolean) ? "covered" : parsed.some(Boolean) ? "partial" : "missing";

/** Parses every probe of `catalog` with its dialect. */
export const analyzeCatalog = (catalog: Catalog): SectionResult[] => {
  const parse = parsers[catalog.dialect];
  return catalog.sections.map((section) => ({
    items: section.items.map((item) => {
      const parsed = item.probes.map((probe) => parses(parse, probe));
      const refused = (item.rejects ?? []).map((reject) => !parses(parse, reject));
      return { item, parsed, refused, status: statusOf(parsed) };
    }),
    title: section.title,
  }));
};
