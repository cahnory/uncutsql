import { Effect } from "effect";

import {
  combineSchemaParts,
  loadMapper,
  mapProfiles,
  resolveConfiguredSchema,
} from "@uncutsql/cli";
import type { LoadedDialectModule, resolveConfig } from "@uncutsql/cli";
import type { DynamicMapperPlugin, LanguageService } from "@uncutsql/core";

import type { IndexEntry } from "./index.ts";

/** A configuration as the CLI resolves it. */
export type ResolvedConfig = Effect.Success<ReturnType<typeof resolveConfig>>;

/** What the extension knows about a mapping; a mapper's output is never read. */
interface MappingSummary {
  readonly profiles: readonly { readonly name: string; readonly ok: boolean }[];
  readonly stale: boolean;
  /** Counts the successful mappings of the configuration; tests use it to see a recompute. */
  readonly version: number;
}

interface MappingProject {
  readonly config: ResolvedConfig;
  readonly path: string;
  readonly service: LanguageService;
}

interface State {
  /** Resolves when the scheduled computation, and any rescheduled one, has finished. */
  done: { promise: Promise<void>; resolve: () => void } | undefined;
  /** The last successful mapping. */
  last: MappingSummary | undefined;
  project: MappingProject;
  result: MappingSummary | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const DEBOUNCE_MS = 250;

type Loaded = LoadedDialectModule | undefined;

/**
 * Maps every configured mapper profile on the schema as currently edited, once per
 * configuration (ADR 0043, Decisions 3, 3a and 6). Nothing here reads a mapper's
 * output or a dialect's AST: ASTs go from the language service to the dialect of the
 * same module. A configuration with no dialect or no mappers is not mapped.
 */
export function createMapping(options: {
  entries: (project: MappingProject) => Promise<readonly IndexEntry[]>;
  /** The dialect module of a configuration; undefined when it failed to load (already reported). */
  moduleFor: (project: MappingProject) => Promise<Loaded>;
  warnOnce: (key: string, message: string) => void;
}) {
  const states = new Map<string, State>();
  // Mapper loads, keyed like language services by configuration directory and specifier.
  const mappers = new Map<string, Promise<DynamicMapperPlugin | undefined>>();

  function mapperFor(selection: { directory: string; specifier: string }) {
    const key = selection.directory + "\0" + selection.specifier;
    let mapper = mappers.get(key);
    if (!mapper) {
      mapper = Effect.runPromise(
        loadMapper(selection as Parameters<typeof loadMapper>[0]).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              options.warnOnce(key + "\0mapper", error.message);
              return undefined;
            }),
          ),
        ),
      );
      mappers.set(key, mapper);
    }
    return mapper;
  }

  async function compute(state: State) {
    const { project } = state;
    const { config } = project;
    const profiles = Object.entries(config.mappers);
    if (!config.dialect || profiles.length === 0) {
      state.result = undefined;
      return;
    }
    const loaded = await options.moduleFor(project);
    if (!loaded) {
      state.result = undefined;
      return;
    }
    if ("dialectError" in loaded) {
      options.warnOnce(
        config.directory + "\0" + config.dialect.specifier + "\0dialect",
        loaded.dialectError.message,
      );
      state.result = undefined;
      return;
    }
    const plugins: { mapper: DynamicMapperPlugin; name: string; options: unknown }[] = [];
    for (const [name, profile] of profiles) {
      const mapper = await mapperFor(profile.plugin);
      if (!mapper) {
        state.result = undefined;
        return;
      }
      plugins.push({ mapper, name, options: profile.options });
    }
    const entries = await options.entries(project);
    const keep = () => {
      state.result = state.last && { ...state.last, stale: true };
    };
    if (entries.length === 0 || entries.some((entry) => entry.analysis.diagnostics.length > 0)) {
      keep();
      return;
    }
    const { dialect } = loaded;
    try {
      const mapped = await Effect.runPromise(
        Effect.gen(function* () {
          const parts: unknown[] = [];
          for (const entry of entries) {
            // Only a service that never sets `ast` falls back to the dialect's parser.
            parts.push(
              entry.analysis.ast ?? (yield* dialect.parse(entry.textBetween(0, Infinity))),
            );
          }
          const ast = yield* combineSchemaParts(dialect, parts);
          const semantic = yield* resolveConfiguredSchema(
            dialect,
            ast,
            config.config.managedSchemas,
          );
          return yield* mapProfiles(semantic.schema, plugins);
        }),
      );
      state.last = {
        profiles: mapped.map((entry) => ({ name: entry.name, ok: !("error" in entry.result) })),
        stale: false,
        version: (state.last?.version ?? 0) + 1,
      };
      state.result = state.last;
    } catch (error) {
      console.error(error);
      keep();
    }
  }

  async function flush(state: State) {
    state.timer = undefined;
    try {
      await compute(state);
    } catch (error) {
      console.error(error);
    }
    // An edit during the computation scheduled another one, which settles `done`.
    if (!state.timer) {
      state.done?.resolve();
      state.done = undefined;
    }
  }

  function schedule(state: State, delay: number) {
    if (!state.done) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => (resolve = done));
      state.done = { promise, resolve };
    }
    clearTimeout(state.timer);
    state.timer = setTimeout(() => void flush(state), delay);
  }

  const keyOf = (project: MappingProject) => project.config.directory;

  /** Registers a project seen by the editor; the first mapping is computed at once. */
  function track(project: MappingProject) {
    const state = states.get(keyOf(project));
    if (state) {
      state.project = project;
      return;
    }
    const created: State = {
      done: undefined,
      last: undefined,
      project,
      result: undefined,
      timer: undefined,
    };
    states.set(keyOf(project), created);
    schedule(created, 0);
  }

  return {
    /** A configuration changed: drop loads and results. Open projects are tracked again on refresh. */
    clear() {
      for (const state of states.values()) {
        clearTimeout(state.timer);
        state.done?.resolve();
        state.done = undefined;
      }
      states.clear();
      mappers.clear();
    },
    dispose() {
      this.clear();
    },
    /** The project's schema or configuration may have changed: recompute after the debounce. */
    invalidate() {
      for (const state of states.values()) {
        schedule(state, DEBOUNCE_MS);
      }
    },
    /** The current mapping of a project, after pending debounces. */
    async summary(project: MappingProject): Promise<MappingSummary | undefined> {
      track(project);
      const state = states.get(keyOf(project))!;
      while (state.done) {
        await state.done.promise;
      }
      return state.result;
    },
    track,
  };
}
