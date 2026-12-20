import { basename, resolve } from "node:path";

import { log, note, select, text } from "@clack/prompts";
import { Effect } from "effect";

import {
  ConfigurationError,
  discoverInitConfigs,
  isJsonConfig,
  resolveStructuralConfig,
} from "../config.ts";
import { planSetup, writeSetup } from "../init.ts";
import officialPlugins from "../official-plugins.json" with { type: "json" };
import { promptIO, withConversation } from "./conversation.ts";
import type { PromptError } from "./conversation.ts";

const experimentalPlugins = "https://github.com/cahnory/uncutsql#experimental-plugins";

/** The name an official experimental package is accepted by (ADR 0040 Decision 6). */
const experimentalName = (kind: "dialect" | "driver", specifier: string | undefined) =>
  officialPlugins.find((plugin) =>
    kind === "dialect" ? plugin.dialect === specifier : plugin.drivers.includes(specifier ?? ""),
  )?.experimental;

export const initProject = (options: Parameters<typeof resolveStructuralConfig>[0], cwd: string) =>
  withConversation("Initialization cancelled.", (ui) =>
    Effect.gen(function* () {
      let step = 0;
      const numbered = (message: string) => `${++step}/6 ${message}`;
      const ask = (label: string, fallback = "") =>
        Effect.gen(function* () {
          if (ui.line) {
            return (
              (yield* ui.answer(yield* ui.line(`${label}${fallback ? ` [${fallback}]` : ""}: `))) ||
              fallback
            );
          }
          const answer = yield* ui.answer(
            yield* promptIO(() =>
              text({
                defaultValue: fallback,
                message: label,
                output: ui.output,
                placeholder: fallback,
                validate: (value) =>
                  value?.trim() || fallback ? undefined : "Enter a name or path.",
              }),
            ),
          );
          return answer.trim() || fallback;
        });
      const display = (label: string, value: string) =>
        (label === "Dialect" || label === "Driver") &&
        experimentalName(label === "Dialect" ? "dialect" : "driver", value) !== undefined
          ? `${value} (experimental)`
          : value;
      const choose = (
        label: string,
        values: string[],
        isConfig = false,
      ): Effect.Effect<string | undefined, PromptError> =>
        Effect.gen(function* () {
          const question = numbered(
            isConfig ? "Choose a config file" : `Choose a ${label.toLowerCase()} module`,
          );
          if (!ui.line) {
            const custom = { kind: "custom" } as const;
            const later = { kind: "later" } as const;
            const choice = yield* ui.answer(
              yield* promptIO(() =>
                select<string | typeof custom | typeof later>({
                  message: question,
                  options: [
                    ...values.map((value) => ({ label: display(label, value), value })),
                    { label: isConfig ? "Custom filename…" : "Custom module…", value: custom },
                    ...(isConfig ? [] : [{ label: "Configure later", value: later }]),
                  ],
                  output: ui.output,
                }),
              ),
            );
            if (typeof choice === "string") {
              return choice;
            }
            return choice.kind === "later"
              ? undefined
              : yield* ask(
                  isConfig
                    ? "Custom config filename"
                    : `Custom ${label.toLowerCase()} module name or path`,
                );
          }
          ui.output.write(`${question}\n`);
          values.forEach((name, index) =>
            ui.output.write(`  ${index + 1}) ${display(label, name)}\n`),
          );
          while (true) {
            const answer = isConfig
              ? yield* ask("Choose a number or enter a custom filename", "1")
              : yield* ask("Choose a number, type a custom module, or press Enter to skip");
            if (!/^\d+$/.test(answer)) {
              return answer || undefined;
            }
            const choice = values[Number(answer) - 1];
            if (choice) {
              return choice;
            }
            ui.output.write("Enter a listed number or a custom value.\n");
          }
        });
      const preset = (key: keyof typeof options, value?: string) => {
        if (value !== undefined) {
          const from = options[key] === undefined ? "config" : `--${key}`;
          const message = numbered(`Use ${key} ${value} (already set in ${from})`);
          if (ui.line) {
            ui.output.write(message + "\n");
          } else {
            log.step(message, { output: ui.output });
          }
        }
        return value;
      };
      const filename =
        preset("config", options.config) ??
        (yield* Effect.gen(function* () {
          const configs = yield* discoverInitConfigs(cwd);
          return configs.length
            ? yield* choose("Config", configs, true)
            : yield* ask(numbered("Config filename"), "uncutsql.config.json");
        }));
      // Structural exception: init resolves without loading plugins, because setup must work
      // before the plugins are installed and init never consumes the managed scope. The default
      // public resolveConfig is validated; init and editor discovery are the structural
      // exceptions (the editor walk is src/projectConfig.ts in apps/vscode).
      const selected = yield* resolveStructuralConfig({ ...options, config: filename }, cwd, true);
      const configPath = selected.source?.path ?? resolve(cwd, filename || "uncutsql.config.json");
      if (
        !selected.source &&
        (!isJsonConfig(configPath) || basename(configPath) === "package.json")
      ) {
        return yield* new ConfigurationError({
          message: "Choose a standalone .json or .jsonc file for the new configuration.",
        });
      }
      // Asked in this order: the driver choices depend on the dialect, migrations follow the schema.
      const dialect =
        preset("dialect", selected.dialect?.specifier) ??
        (yield* choose(
          "Dialect",
          officialPlugins.map((plugin) => plugin.dialect),
        ));
      const driver =
        preset("driver", selected.driver?.specifier) ??
        (yield* choose(
          "Driver",
          officialPlugins.find((plugin) => plugin.dialect === dialect)?.drivers ?? [
            ...new Set(officialPlugins.flatMap((plugin) => plugin.drivers)),
          ],
        ));
      const schema =
        preset("schema", selected.schema) ??
        (yield* ask(numbered("Schema file or directory"), "schema.uncut.sql"));
      const migrations =
        preset("migrations", selected.migrations) ??
        (yield* ask(numbered("Migrations directory"), "migrations"));
      const answers = { dialect, driver, migrations, schema };
      // ADR 0040 Decision 6: one confirmation accepts the experimental dialect and driver chosen.
      const acceptances = {
        experimentalDialect: experimentalName("dialect", answers.dialect),
        experimentalDriver: experimentalName("driver", answers.driver),
      };
      const pending = (["experimentalDialect", "experimentalDriver"] as const).filter(
        (key) =>
          acceptances[key] !== undefined &&
          (options[key] ?? selected.config[key]) !== acceptances[key],
      );
      if (pending.length) {
        const modules = pending.map((key) =>
          key === "experimentalDialect" ? answers.dialect : answers.driver,
        );
        const caution =
          `${modules.join(" and ")} ${modules.length > 1 ? "are" : "is"} experimental: ` +
          "a proof of concept with partial coverage that can break between releases.\n" +
          `See ${experimentalPlugins}`;
        if (ui.line) {
          ui.output.write(caution + "\n");
        } else {
          note(caution, "Experimental", { output: ui.output });
        }
        if (!(yield* ui.confirm("Use it anyway?", false))) {
          return "Initialization cancelled.\n";
        }
      }
      const plan = yield* planSetup(selected, options, cwd, configPath, {
        ...answers,
        ...Object.fromEntries(pending.map((key) => [key, acceptances[key]])),
      });
      const preview = [
        `${plan.source ? (plan.updated === undefined ? "Reuse" : "Update") : "Create"} ${plan.configPath}`,
        `${plan.starter ? "Create empty schema" : "Use existing schema"}: ${plan.starter ?? plan.schemaPath}`,
        `Migrations directory: ${plan.migrationsPath}`,
      ].join("\n");
      if (ui.line) {
        ui.output.write(preview + "\n");
      } else {
        note(preview, "Setup preview", { output: ui.output });
      }
      if (!(yield* ui.confirm(numbered("Initialize project?"), false))) {
        return "Initialization cancelled.\n";
      }
      yield* writeSetup(plan);
      return (
        "Project initialized.\n" +
        (filename ? `Use --config ${JSON.stringify(filename)} with future commands.\n` : "")
      );
    }),
  );
