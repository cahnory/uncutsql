import { mkdir, stat } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

import { Effect } from "effect";

import type { resolveConfig } from "./config.ts";
import { hasCode, tryFileSystem } from "./file-system.ts";
import { configUpdate, saveConfigUpdate } from "./init-config.ts";
import { writeNew } from "./publication.ts";
import { schemaFiles } from "./schema-files.ts";
import { ConfigurationError } from "./shared-config.ts";

const inspect = (path: string) =>
  tryFileSystem(() => stat(path)).pipe(
    Effect.catchIf(hasCode("ENOENT"), () => Effect.succeed(undefined)),
  );
const refuse = (message: string) => Effect.fail(new ConfigurationError({ message }));

type Settings = Effect.Success<ReturnType<typeof resolveConfig>>;
export const planSetup = (
  selected: Settings,
  options: Parameters<typeof resolveConfig>[0],
  cwd: string,
  configPath: string,
  answers: {
    dialect: string | undefined;
    driver: string | undefined;
    experimentalDialect?: string | undefined;
    experimentalDriver?: string | undefined;
    migrations: string;
    schema: string;
  },
) =>
  Effect.gen(function* () {
    const { dialect, driver, experimentalDialect, experimentalDriver, migrations, schema } =
      answers;
    const { config, directory, source } = selected;
    if (schema === "-") {
      return yield* refuse("Choose a filesystem path for the schema.");
    }
    const schemaPath = resolve(directory, schema);
    const migrationsPath = resolve(directory, migrations);
    const schemaEntry = yield* inspect(schemaPath);
    const schemaDirectory =
      schemaEntry?.isDirectory() ?? (schema.endsWith(sep) || !extname(schema));
    if (schemaEntry && !schemaEntry.isDirectory() && !schemaEntry.isFile()) {
      return yield* refuse(`Expected a schema file or directory at ${schemaPath}`);
    }
    const starter = schemaDirectory ? join(schemaPath, "schema.uncut.sql") : schemaPath;
    const migrationEntry = yield* inspect(migrationsPath);
    if (migrationEntry && !migrationEntry.isDirectory()) {
      return yield* refuse(`Expected a migrations directory at ${migrationsPath}`);
    }
    if (
      starter === migrationsPath ||
      migrationsPath.startsWith(starter + sep) ||
      (!source && configPath.startsWith(starter + sep)) ||
      [starter, migrationsPath].some(
        (path) => path === configPath || path.startsWith(configPath + sep),
      )
    ) {
      return yield* refuse("Choose distinct paths for config, schema files and migrations.");
    }
    const needsStarter =
      !schemaEntry ||
      (schemaDirectory && !(yield* tryFileSystem(() => schemaFiles(schemaPath))).length);
    const pluginPath = (flag: string | undefined, answer: string | undefined) => {
      if (!flag?.startsWith(".") || directory === cwd) {
        return answer;
      }
      const path = relative(directory, resolve(cwd, flag));
      return path.startsWith(".." + sep) || path === ".." ? path : "./" + path;
    };
    const savedPath = (previous: string | undefined, path: string) =>
      previous && resolve(directory, previous) === path
        ? previous
        : relative(directory, path) || ".";
    const fields = {
      dialect: pluginPath(options.dialect, dialect),
      driver: pluginPath(options.driver, driver),
      experimentalDialect,
      experimentalDriver,
      migrations: savedPath(config.migrations, migrationsPath),
      schema: savedPath(config.schema, schemaPath),
    };
    const changes = Object.fromEntries(
      Object.entries(fields).filter(
        ([key, value]) => value !== undefined && config[key as keyof typeof fields] !== value,
      ),
    );
    const updated = Object.keys(changes).length ? yield* configUpdate(source, changes) : undefined;
    return {
      configPath,
      migrationsPath,
      schemaPath,
      source,
      starter: needsStarter ? starter : undefined,
      updated,
    };
  });

export const writeSetup = ({
  configPath,
  migrationsPath,
  source,
  starter,
  updated,
}: Effect.Success<ReturnType<typeof planSetup>>) =>
  Effect.gen(function* () {
    if (starter) {
      yield* tryFileSystem(() => mkdir(dirname(starter), { recursive: true }));
      yield* writeNew(starter, "");
    }
    yield* tryFileSystem(() => mkdir(migrationsPath, { recursive: true }));
    if (updated !== undefined) {
      if (source) {
        yield* saveConfigUpdate(source, updated);
      } else {
        yield* tryFileSystem(() => mkdir(dirname(configPath), { recursive: true }));
        yield* writeNew(configPath, updated);
      }
    }
  });
