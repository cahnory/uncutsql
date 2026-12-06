import { isDeepStrictEqual } from "node:util";

import { Effect } from "effect";

import {
  combineSchemaParts,
  loadMapper,
  mapProfiles,
  resolveConfiguredSchema,
} from "@uncutsql/cli";
import type { LoadedDialectModule, resolveConfig } from "@uncutsql/cli";
import type {
  DynamicMapperPlugin,
  LanguageService,
  MappedProfile,
  MapperSubjectDescription,
  SemanticSubject,
} from "@uncutsql/core";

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

/** A mapper diagnostic, read from the diagnostics envelope alone (ADR 0043, Decision 5). */
export interface MapperProblem {
  readonly message: string;
  readonly profile: string;
  readonly severity: "error" | "warning";
  /** The declaration subject the diagnostic's first subject denotes; absent when it has none. */
  readonly subject: SemanticSubject | undefined;
}

/** A mapping with its mapped schemas; only `describe` uses them, and only through the mapper. */
interface Snapshot extends MappingSummary {
  readonly mapped: readonly MappedProfile[];
  readonly problems: readonly MapperProblem[];
}

/** Every profile's diagnostics; a failure without diagnostics is one error with its message. */
function problemsOf(mapped: readonly MappedProfile[]): MapperProblem[] {
  return mapped.flatMap(({ name, result }) => {
    const diagnostics =
      "error" in result
        ? result.error.diagnostics?.length
          ? result.error.diagnostics
          : [
              {
                message: result.error.message,
                severity: "error" as const,
                subjects: [],
              },
            ]
        : result.diagnostics;
    return diagnostics.map(({ message, severity, subjects }) => {
      const first = subjects[0];
      return {
        message,
        profile: name,
        severity,
        subject: first
          ? first.kind === "column"
            ? { column: first.identity }
            : { table: first.identity }
          : undefined,
      };
    });
  });
}

/** What one or more profiles make of a subject; profiles with identical descriptions are merged. */
export interface ProfileDescription {
  readonly description: MapperSubjectDescription;
  readonly profiles: readonly string[];
  readonly stale: boolean;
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
  last: Snapshot | undefined;
  project: MappingProject;
  result: Snapshot | undefined;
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
  /**
   * Called after each computation with the problems of a current mapping, or `undefined` when the
   * project is not mapped. Not called while the mapping is stale: the last problems stay.
   */
  publish: (project: MappingProject, problems: readonly MapperProblem[] | undefined) => void;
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
    await run(state);
    if (!state.result?.stale) {
      options.publish(state.project, state.result?.problems);
    }
  }

  async function run(state: State) {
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
        mapped,
        problems: problemsOf(mapped),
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
    /**
     * What each requested profile (all when `only` is absent, else those listed, in that order)
     * makes of a subject, merged when identical. A profile that failed to map, has no `describe`,
     * describes nothing or throws gets no entry.
     */
    async describe(
      project: MappingProject,
      subject: SemanticSubject,
      only?: readonly string[],
    ): Promise<ProfileDescription[]> {
      const found = await this.summary(project);
      if (!found) {
        return [];
      }
      const byName = new Map(found.mapped.map((entry) => [entry.name, entry]));
      const names = only ?? found.mapped.map((entry) => entry.name);
      const sections: { description: MapperSubjectDescription; profiles: string[] }[] = [];
      for (const name of new Set(names)) {
        const entry = byName.get(name);
        if (!entry || "error" in entry.result || !entry.mapper.describe) {
          continue;
        }
        let description: MapperSubjectDescription | undefined;
        try {
          description = entry.mapper.describe(entry.result.schema, subject);
        } catch {
          continue;
        }
        if (!description) {
          continue;
        }
        const same = sections.find((section) =>
          isDeepStrictEqual(section.description, description),
        );
        if (same) {
          same.profiles.push(name);
        } else {
          sections.push({ description, profiles: [name] });
        }
      }
      return sections.map((section) => ({ ...section, stale: found.stale }));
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
    async summary(project: MappingProject): Promise<Snapshot | undefined> {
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
