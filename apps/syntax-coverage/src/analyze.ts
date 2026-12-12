import { Effect, Result } from "effect";

import { NotModelledYet, OpaqueStatement, replayProbe } from "@uncutsql/core";
import type { ProbeReplay } from "@uncutsql/core";
import { dialect as postgresql } from "@uncutsql/postgresql";
import { dialect as sqlite } from "@uncutsql/sqlite";

import type { Catalog, Item } from "./catalog.ts";

export type Status = "covered" | "missing" | "partial";

/** What replaying a parsed probe after its setup gave (ADR 0055 Decision 1). */
export type ModelOutcome =
  | "blocked by setup"
  | "defect"
  | "modelled"
  | "not modelled yet"
  | "not parsed"
  | "refused by design";

export interface ProbeModel {
  readonly code?: string;
  readonly message?: string;
  readonly outcome: ModelOutcome;
  /** 1-based statement of the setup that failed, for `blocked by setup`. */
  readonly setupStatement?: number;
}

export interface ItemResult {
  readonly item: Item;
  /** Per probe, in catalog order: its model outcome. */
  readonly model: readonly ProbeModel[];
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

/** The effect of replaying `probe` after `setup`, by the entry point of the dialect. */
type Replay = (
  setup: string,
  probe: string,
  options?: { readonly oneDocument?: boolean },
) => Effect.Effect<ProbeReplay, Error>;

const replayers = {
  postgresql: (setup, probe, options) => replayProbe(postgresql, setup, probe, options),
  sqlite: (setup, probe, options) => replayProbe(sqlite, setup, probe, options),
} satisfies Record<Catalog["dialect"], Replay>;

const failureOf = (error: unknown): ProbeModel => {
  const tag = (error as { _tag?: unknown } | null)?._tag;
  return {
    ...(typeof tag === "string" ? { code: tag } : {}),
    message: error instanceof Error ? error.message : String(error),
    outcome: "defect",
  };
};

/** ADR 0036: `IF NOT EXISTS` over a different object is refused, so the engine's skip is not silent. */
const ignoredIfNotExists = "IgnoredIfNotExists";

/** The outcome of a replay that parsed both documents, from its first diagnostic. */
const classify = (replay: ProbeReplay): ProbeModel => {
  switch (replay._tag) {
    case "SetupUnparsed":
      return { message: replay.message, outcome: "blocked by setup" };
    case "ProbeUnparsed":
      return { message: replay.message, outcome: "not parsed" };
    case "SetupFailed": {
      const first = replay.diagnostics[0]!;
      return {
        code: first.code,
        message: first.message,
        outcome: "blocked by setup",
        ...(first.statement === undefined ? {} : { setupStatement: first.statement + 1 }),
      };
    }
    case "Replayed": {
      const first = replay.diagnostics[0];
      if (!first) {
        return { outcome: "modelled" };
      }
      const outcome: ModelOutcome =
        first.code === OpaqueStatement || first.code === ignoredIfNotExists
          ? "refused by design"
          : first.code === NotModelledYet
            ? "not modelled yet"
            : "defect";
      return { code: first.code, message: first.message, outcome };
    }
  }
};

/** Replays one probe; a failure or a defect is its outcome, so one probe never stops a run. */
const replayOutcome = (replay: Replay, item: Item, probe: string): ProbeModel => {
  try {
    const result = Effect.runSync(
      Effect.result(
        replay(item.setup ?? "", probe, item.openTransaction ? { oneDocument: true } : undefined),
      ),
    );
    return Result.isSuccess(result) ? classify(result.success) : failureOf(result.failure);
  } catch (error) {
    return failureOf(error);
  }
};

/** Model outcomes of the probes of one form; a setup that does not replay blocks all of them. */
const modelOf = (item: Item, parsed: readonly boolean[], replay: Replay): readonly ProbeModel[] => {
  let blocked: ProbeModel | undefined;
  return item.probes.map((probe, index) => {
    if (!parsed[index]) {
      return { outcome: "not parsed" };
    }
    if (blocked) {
      return blocked;
    }
    const model = replayOutcome(replay, item, probe);
    if (model.outcome === "blocked by setup") {
      blocked = model;
    }
    return model;
  });
};

export const statusOf = (parsed: readonly boolean[]): Status =>
  parsed.every(Boolean) ? "covered" : parsed.some(Boolean) ? "partial" : "missing";

/** Parses and replays every probe of `catalog` with its dialect. */
export const analyzeCatalog = (catalog: Catalog): SectionResult[] => {
  const parse = parsers[catalog.dialect];
  const replay = replayers[catalog.dialect];
  return catalog.sections.map((section) => ({
    items: section.items.map((item) => {
      const parsed = item.probes.map((probe) => parses(parse, probe));
      const refused = (item.rejects ?? []).map((reject) => !parses(parse, reject));
      return {
        item,
        model: modelOf(item, parsed, replay),
        parsed,
        refused,
        status: statusOf(parsed),
      };
    }),
    title: section.title,
  }));
};
