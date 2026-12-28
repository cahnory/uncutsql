// The probe catalog: every syntax form of an engine, each with example statements that the engine
// accepts. A form is covered when the dialect parses all of its probes, partial when it parses
// some, and missing when it parses none.

/** Files a MySQL native probe needs in its fresh {{secureFilePriv}} workspace. */
export interface NativeFiles {
  /** Flat relative fixture names and their UTF-8 contents, written before setup. */
  readonly inputs?: Readonly<Record<string, string>>;
  /** Flat relative files that must exist and be non-empty after a positive probe. */
  readonly outputs?: readonly string[];
}

/** One syntax form: a statement, a clause, an option or one alternative of a rule. */
export interface Item {
  /** PostgreSQL and MySQL: SQL run on the admin connection after each probe, for server-wide objects. */
  readonly cleanup?: string;
  /**
   * MySQL only: `cleanup` as individual statements, without trailing semicolons. mysql-native.ts
   * runs them one by one, waiting after each — and once before — until no undo tablespace is
   * still truncating (waitForUndoTruncation). catalogProblems checks that they join back to
   * `cleanup` with ";\n", so every consumer of `cleanup` still sees the same SQL.
   */
  readonly cleanupStatements?: readonly string[];
  /** What the form is, as the engine documentation names it (`CREATE TABLE … STRICT`). */
  readonly form: string;
  /** MySQL only: fixtures and expected outputs in the fresh {{secureFilePriv}} workspace. */
  readonly nativeFiles?: NativeFiles;
  readonly note?: string;
  /**
   * The setup leaves session state the probe uses on the engine: an open transaction or savepoint,
   * a prepared statement or an open cursor (PostgreSQL); an open transaction or a database attached
   * beyond `main` and `temp` (SQLite). Setup and probe then replay as one document (ADR 0075
   * Decision 6.6, ADR 0077 Decision 5.3, ADR 0055 Decision 2.2). Checked on the engine where it can be.
   */
  readonly oneDocument?: true;
  /** MySQL only: why every probe needs a disposable server of its own. */
  readonly ownServer?: string;
  /** MySQL only: additional mysqld arguments for each disposable ownServer probe. */
  readonly ownServerArgs?: readonly string[];
  /**
   * Example SQL, one per variant the engine grammar distinguishes (each optional keyword, each
   * alternative). Each probe is valid on the engine after `setup`. Only probes are parsed.
   */
  readonly probes: readonly string[];
  /** The engine documentation of the form. */
  readonly reference: string;
  /**
   * Rejection probes: single statements the engine refuses after `setup`, which the dialect's
   * parser must refuse too. A refusal that only replay gives is not one. They do not count in
   * coverage.
   */
  readonly rejects?: readonly string[];
  /** SQL run on the engine before each probe, never parsed: the objects the probe needs. */
  readonly setup?: string;
  /**
   * MySQL only: `setup` as individual statements, without trailing semicolons, run one by one
   * with the undo-truncation barrier after each (see cleanupStatements). catalogProblems checks
   * that they join back to `setup` with ";\n", so the analyzer, which replays `setup`, always
   * sees the same SQL.
   */
  readonly setupStatements?: readonly string[];
  /** Why the native check cannot run these probes (a missing file, extension or privilege). */
  readonly skipNative?: string;
}

export interface Section {
  readonly items: readonly Item[];
  readonly title: string;
}

export interface Catalog {
  readonly dialect: "mysql" | "postgresql" | "sqlite";
  /** The engine and version the catalog describes. */
  readonly engine: string;
  readonly sections: readonly Section[];
}

/** Portable file identity: case and canonical-Unicode aliases collide even on filesystems that
 * normalize or fold case, so catalogs and the native runtime must reject them before writing. */
export const nativeFileIdentity = (name: string): string =>
  name.normalize("NFC").toLowerCase().normalize("NFC");

const invalidNativeFile = (name: string): boolean =>
  name.length === 0 ||
  name === "." ||
  name === ".." ||
  name.includes("/") ||
  name.includes("\\") ||
  name.includes("\0") ||
  /^[A-Za-z]:/.test(name);

const itemSqlTexts = (item: Item): readonly string[] => [
  ...(item.cleanup === undefined ? [] : [item.cleanup]),
  ...(item.cleanupStatements ?? []),
  ...item.probes,
  ...(item.rejects ?? []),
  ...(item.setup === undefined ? [] : [item.setup]),
  ...(item.setupStatements ?? []),
];

/**
 * `sections` as `count` contiguous parts of whole sections, in order, with about as many probes
 * each. Contiguous, because neighbouring sections share setups, and a setup used in two parts is
 * replayed twice. No part is empty when there are at least `count` sections.
 */
export const splitSections = (
  sections: readonly Section[],
  count: number,
): (readonly Section[])[] => {
  const weights = sections.map((section) =>
    section.items.reduce((sum, item) => sum + item.probes.length, 0),
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let end = 0;
  let before = 0;
  return Array.from({ length: count }, (_, part) => {
    const start = end;
    // Each later part keeps at least one section.
    const last = sections.length - (count - part - 1);
    const target = (total * (part + 1)) / count;
    // Takes a first section, then each one that brings the running total closer to the target.
    while (
      end < sections.length &&
      (part === count - 1 ||
        end === start ||
        (end < last && Math.abs(before + weights[end]! - target) < Math.abs(before - target)))
    ) {
      before += weights[end]!;
      end += 1;
    }
    return sections.slice(start, end);
  });
};

/** Catalog mistakes: duplicate forms or probes, empty items. Empty when the catalog is sound. */
export const catalogProblems = (catalog: Catalog): string[] => {
  const problems: string[] = [];
  const probes = new Map<string, string>();
  const sections = new Set<string>();
  for (const section of catalog.sections) {
    if (sections.has(section.title)) {
      problems.push(`duplicate section "${section.title}"`);
    }
    sections.add(section.title);
    const forms = new Set<string>();
    for (const item of section.items) {
      const where = `${section.title} / ${item.form}`;
      if (forms.has(item.form)) {
        problems.push(`duplicate form ${where}`);
      }
      forms.add(item.form);
      if (item.probes.length === 0) {
        problems.push(`no probe in ${where}`);
      }
      if (item.oneDocument && item.setup === undefined) {
        problems.push(`oneDocument without setup in ${where}`);
      }
      if (item.ownServer !== undefined && item.skipNative !== undefined) {
        problems.push(`ownServer with skipNative in ${where}`);
      }
      if (item.ownServer !== undefined && catalog.dialect !== "mysql") {
        problems.push(`ownServer outside the MySQL catalog in ${where}`);
      }
      if (item.ownServerArgs !== undefined) {
        if (catalog.dialect !== "mysql") {
          problems.push(`ownServerArgs outside the MySQL catalog in ${where}`);
        }
        if (item.ownServer === undefined) {
          problems.push(`ownServerArgs without ownServer in ${where}`);
        }
        if (item.ownServerArgs.some((arg) => arg.length === 0)) {
          problems.push(`empty ownServerArgs in ${where}`);
        }
      }
      if (item.nativeFiles !== undefined) {
        if (catalog.dialect !== "mysql") {
          problems.push(`nativeFiles outside the MySQL catalog in ${where}`);
        }
        const paths = new Map<string, { readonly kind: string; readonly name: string }>();
        for (const [kind, names] of [
          ["input", Object.keys(item.nativeFiles.inputs ?? {})],
          ["output", item.nativeFiles.outputs ?? []],
        ] as const) {
          for (const name of names) {
            if (invalidNativeFile(name)) {
              problems.push(`invalid native ${kind} path ${JSON.stringify(name)} in ${where}`);
            }
            const key = nativeFileIdentity(name);
            const other = paths.get(key);
            if (other !== undefined) {
              problems.push(
                `native ${kind} path ${JSON.stringify(name)} duplicates ${other.kind} ${JSON.stringify(other.name)} in ${where}`,
              );
            } else {
              paths.set(key, { kind, name });
            }
          }
        }
      }
      for (const token of ["{{cloneDirectory}}", "{{probeDataDirectory}}"]) {
        if (item.ownServer === undefined && itemSqlTexts(item).some((sql) => sql.includes(token))) {
          problems.push(`${token} without ownServer in ${where}`);
        }
      }
      for (const [statements, text, label] of [
        [item.cleanupStatements, item.cleanup, "cleanup"],
        [item.setupStatements, item.setup, "setup"],
      ] as const) {
        if (statements === undefined) {
          continue;
        }
        if (catalog.dialect !== "mysql") {
          problems.push(`${label}Statements outside the MySQL catalog in ${where}`);
        }
        if (text === undefined) {
          problems.push(`${label}Statements without ${label} in ${where}`);
        } else if (text !== statements.join(";\n")) {
          problems.push(`${label} does not match ${label}Statements in ${where}`);
        }
      }
      const texts = [
        ...item.probes.map((sql) => ({ kind: "probe", sql })),
        ...(item.rejects ?? []).map((sql) => ({ kind: "rejection probe", sql })),
      ];
      for (const { kind, sql } of texts) {
        const key = sql.trim();
        const other = probes.get(key);
        if (other !== undefined) {
          problems.push(`${kind} of ${where} repeats one of ${other}: ${key}`);
        }
        probes.set(key, where);
      }
    }
  }
  return problems;
};
