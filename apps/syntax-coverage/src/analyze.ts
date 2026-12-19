import { Effect, Result } from "effect";

import { NotModelledYet, OpaqueStatement, replayProbe } from "@uncutsql/core";
import type { Dialect, ProbeReplay } from "@uncutsql/core";
import { dialect as mysql } from "@uncutsql/mysql";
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

const fromResult = <A, F>(result: Result.Result<A, F>) =>
  Result.isSuccess(result) ? Effect.succeed(result.success) : Effect.fail(result.failure);

/** `parse` memoised by source text: one parse per text, shared by the parse measure and the replay. */
const memoParse = <A, E>(parse: (sql: string) => Effect.Effect<A, E>) => {
  const memo = new Map<string, Result.Result<A, E>>();
  return (sql: string): Effect.Effect<A, E> => {
    const hit = memo.get(sql);
    if (hit) {
      return fromResult(hit);
    }
    return Effect.flatMap(Effect.result(parse(sql)), (result) => {
      memo.set(sql, result);
      return fromResult(result);
    });
  };
};

const parsers = {
  mysql: memoParse((sql: string) => mysql.parse(sql)),
  postgresql: memoParse((sql: string) => postgresql.parse(sql)),
  sqlite: memoParse((sql: string) => sqlite.parse(sql)),
};

/** The effect of replaying `probe` after `setup`, by the entry point of the dialect. */
type Replay = (
  setup: string,
  probe: string,
  options?: { readonly oneDocument?: boolean },
) => Effect.Effect<ProbeReplay, Error>;

/**
 * `dialect` with its setup work memoised for the probes of one form: `replayProbe` parses the
 * setup, combines it alone and replays that for every probe. Results are the same, computed once.
 */
const withSetupCache = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  parse: (source: string) => Effect.Effect<Ast, E>,
): Dialect<Ast, Plan, E, R> => {
  const combined = new WeakMap<object, Ast>();
  const structure = new WeakMap<object, Result.Result<unknown, unknown>>();
  const flows = new WeakMap<object, Result.Result<unknown, unknown>>();
  const cached = <A, F>(
    memo: WeakMap<object, Result.Result<unknown, unknown>>,
    ast: Ast,
    run: () => Effect.Effect<A, F, R>,
  ): Effect.Effect<A, F, R> => {
    if (typeof ast !== "object" || ast === null) {
      return run();
    }
    const hit = memo.get(ast);
    if (hit) {
      return fromResult(hit as Result.Result<A, F>) as Effect.Effect<A, F, R>;
    }
    return Effect.flatMap(Effect.result(run()), (result) => {
      memo.set(ast, result);
      return fromResult(result);
    });
  };
  return {
    ...dialect,
    combineSchemas: (parts) => {
      const part = parts[0];
      if (parts.length !== 1 || typeof part !== "object" || part === null) {
        return dialect.combineSchemas!(parts);
      }
      if (!combined.has(part)) {
        combined.set(part, dialect.combineSchemas!(parts));
      }
      return combined.get(part)!;
    },
    parse: (source) => parse(source) as ReturnType<typeof dialect.parse>,
    toDatabaseSchema: (ast, side, options) =>
      cached(structure, ast, () => dialect.toDatabaseSchema(ast, side, options)),
    ...(dialect.toDataFlow
      ? {
          toDataFlow: (ast: Ast, options?: Parameters<NonNullable<typeof dialect.toDataFlow>>[1]) =>
            cached(flows, ast, () => dialect.toDataFlow!(ast, options)),
        }
      : {}),
  };
};

/** A replay for the probes of one form: its setup work is done once. */
const replayers = {
  mysql: () => {
    const cached = withSetupCache(mysql, parsers.mysql);
    return (setup, probe, options) => replayProbe(cached, setup, probe, options);
  },
  postgresql: () => {
    const cached = withSetupCache(postgresql, parsers.postgresql);
    return (setup, probe, options) => replayProbe(cached, setup, probe, options);
  },
  sqlite: () => {
    const cached = withSetupCache(sqlite, parsers.sqlite);
    return (setup, probe, options) => replayProbe(cached, setup, probe, options);
  },
} satisfies Record<Catalog["dialect"], () => Replay>;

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

/**
 * Static stand-in for the native-only {{secondConnectionId}} token: the safe literal 1. The native
 * runner renders the real connection id into the probe; static analysis renders 1 instead, so the
 * token never reaches a dialect parser. Every other token is left byte-identical.
 */
const renderSecondConnectionId = (sql: string): string =>
  sql.replaceAll("{{secondConnectionId}}", "1");

/** SQLite and PostgreSQL keep their SQL byte-identical: the token is a MySQL harness concept. */
const identitySql = (sql: string): string => sql;

/** Replays one probe; a failure or a defect is its outcome, so one probe never stops a run. */
const replayOutcome = (
  replay: Replay,
  item: Item,
  probe: string,
  render: (sql: string) => string,
): ProbeModel => {
  try {
    const result = Effect.runSync(
      Effect.result(
        replay(
          render(item.setup ?? ""),
          render(probe),
          item.openTransaction ? { oneDocument: true } : undefined,
        ),
      ),
    );
    return Result.isSuccess(result) ? classify(result.success) : failureOf(result.failure);
  } catch (error) {
    return failureOf(error);
  }
};

/** Replays by setup text, so forms that share a setup (the expression setup) do its work once. */
const replaysBySetup = new WeakMap<() => Replay, Map<string, Replay>>();

const replayFor = (setup: string, newReplay: () => Replay): Replay => {
  const bySetup = replaysBySetup.get(newReplay) ?? new Map<string, Replay>();
  replaysBySetup.set(newReplay, bySetup);
  const hit = bySetup.get(setup);
  if (hit) {
    return hit;
  }
  const created = newReplay();
  bySetup.set(setup, created);
  return created;
};

/** Model outcomes of the probes of one form; a setup that does not replay blocks all of them. */
const modelOf = (
  item: Item,
  parsed: readonly boolean[],
  newReplay: () => Replay,
  render: (sql: string) => string,
): readonly ProbeModel[] => {
  const replay = replayFor(render(item.setup ?? ""), newReplay);
  let blocked: ProbeModel | undefined;
  return item.probes.map((probe, index) => {
    if (!parsed[index]) {
      return { outcome: "not parsed" };
    }
    if (blocked) {
      return blocked;
    }
    const model = replayOutcome(replay, item, probe, render);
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
  const newReplay = replayers[catalog.dialect];
  // Static analysis only: the native runner renders the real id, here the token becomes the literal
  // 1 before parse and replay. MySQL only; SQLite/PostgreSQL and every other token stay identical.
  const render = catalog.dialect === "mysql" ? renderSecondConnectionId : identitySql;
  return catalog.sections.map((section) => ({
    items: section.items.map((item) => {
      const parsed = item.probes.map((probe) => parses(parse, render(probe)));
      const refused = (item.rejects ?? []).map((reject) => !parses(parse, render(reject)));
      return {
        item,
        model: modelOf(item, parsed, newReplay, render),
        parsed,
        refused,
        status: statusOf(parsed),
      };
    }),
    title: section.title,
  }));
};
