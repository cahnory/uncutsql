// The probe catalog: every syntax form of an engine, each with example statements that the engine
// accepts. A form is covered when the dialect parses all of its probes, partial when it parses
// some, and missing when it parses none.

/** One syntax form: a statement, a clause, an option or one alternative of a rule. */
export interface Item {
  /** PostgreSQL and MySQL: SQL run on the admin connection after each probe, for server-wide objects. */
  readonly cleanup?: string;
  /** What the form is, as the engine documentation names it (`CREATE TABLE … STRICT`). */
  readonly form: string;
  readonly note?: string;
  /**
   * The setup leaves a transaction or a savepoint open on the engine. Setup and probe then replay
   * as one migration document (ADR 0055 Decision 2.2). Checked on the engine where it can be.
   */
  readonly openTransaction?: true;
  /** MySQL only: why every probe needs a disposable server of its own. */
  readonly ownServer?: string;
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
      if (item.openTransaction && item.setup === undefined) {
        problems.push(`openTransaction without setup in ${where}`);
      }
      if (item.ownServer !== undefined && item.skipNative !== undefined) {
        problems.push(`ownServer with skipNative in ${where}`);
      }
      if (item.ownServer !== undefined && catalog.dialect !== "mysql") {
        problems.push(`ownServer outside the MySQL catalog in ${where}`);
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
