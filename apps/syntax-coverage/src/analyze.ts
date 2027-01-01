import { Effect, Result } from "effect";

import { NotModelledYet, OpaqueStatement, replayProbesAfter } from "@uncutsql/core";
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

/** Replays the probes after one setup: `replayer(setup, options)(probe)` is `replayProbe`'s result for both. */
type Replayer = (
  setup: string,
  options?: { readonly oneDocument?: boolean },
) => (probe: string) => Effect.Effect<ProbeReplay, Error>;

type ProbeReplayer = ReturnType<Replayer>;

/**
 * `dialect` with its setup work memoised for the probes that go through `replayProbe` (SQLite, and
 * the one-document path): `replayProbe` parses the setup, combines it alone and replays that for
 * every probe. Results are the same, computed once.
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

/**
 * A replayer for the forms of one dialect. PostgreSQL replays each setup once through `replayAfter`;
 * SQLite and MySQL have none and replay each probe with `replayProbe`.
 */
const replayers = {
  mysql: () => {
    const cached = withSetupCache(mysql, parsers.mysql);
    return (setup, options) => replayProbesAfter(cached, setup, options);
  },
  postgresql: () => {
    const cached = withSetupCache(postgresql, parsers.postgresql);
    return (setup, options) => replayProbesAfter(cached, setup, options);
  },
  sqlite: () => {
    const cached = withSetupCache(sqlite, parsers.sqlite);
    return (setup, options) => replayProbesAfter(cached, setup, options);
  },
} satisfies Record<Catalog["dialect"], () => Replayer>;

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

/**
 * ADR 0055 Decision 1.2 and ADR 0077 Decisions 5.1 and 5.3: a `temp` view or trigger that still reads
 * an attached schema when its document ends is refused by design. The code alone does not identify
 * it: replay also uses `DependentObject` for renames and dropped columns, which stay defects.
 */
const endOfDocumentRefusal =
  /^CREATE (?:VIEW|TRIGGER) .+?: it reads database .+?, which is detached at the end of the document; drop it before$/;

/** Whether a diagnostic is a refusal the ADR keeps by design, not a defect. */
const isRefusedByDesign = (code: string, message: string): boolean =>
  code === OpaqueStatement ||
  code === ignoredIfNotExists ||
  (code === "DependentObject" && endOfDocumentRefusal.test(message));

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
      const outcome: ModelOutcome = isRefusedByDesign(first.code, first.message)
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

type Render = (sql: string) => string;

/** Replays one probe; a failure or a defect is its outcome, so one probe never stops a run. */
const replayOutcome = (replay: ProbeReplayer, probe: string, render: Render): ProbeModel => {
  try {
    const result = Effect.runSync(Effect.result(replay(render(probe))));
    return Result.isSuccess(result) ? classify(result.success) : failureOf(result.failure);
  } catch (error) {
    return failureOf(error);
  }
};

/**
 * Replayers by setup text and one-document flag, so forms that share a setup (the expression setup)
 * replay it once; the flag is the first line of the key.
 */
const replaysBySetup = new WeakMap<() => Replayer, Map<string, ProbeReplayer>>();

const replayFor = (item: Item, newReplay: () => Replayer, render: Render): ProbeReplayer => {
  const setup = render(item.setup ?? "");
  const oneDocument = item.oneDocument === true;
  const bySetup = replaysBySetup.get(newReplay) ?? new Map<string, ProbeReplayer>();
  replaysBySetup.set(newReplay, bySetup);
  const key = `${oneDocument}\n${setup}`;
  const hit = bySetup.get(key);
  if (hit) {
    return hit;
  }
  const created = newReplay()(setup, oneDocument ? { oneDocument: true } : undefined);
  bySetup.set(key, created);
  return created;
};

/** Model outcomes of the probes of one form; a setup that does not replay blocks all of them. */
const modelOf = (
  item: Item,
  parsed: readonly boolean[],
  newReplay: () => Replayer,
  render: Render,
): readonly ProbeModel[] => {
  const replay = replayFor(item, newReplay, render);
  let blocked: ProbeModel | undefined;
  return item.probes.map((probe, index) => {
    if (!parsed[index]) {
      return { outcome: "not parsed" };
    }
    if (blocked) {
      return blocked;
    }
    const model = replayOutcome(replay, probe, render);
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
