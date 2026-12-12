// The pure Markdown renderer of one catalog's coverage report.
import type { ItemResult, ModelOutcome, SectionResult, Status } from "./analyze.ts";
import type { Catalog } from "./catalog.ts";

interface Counts {
  readonly blocked: number;
  readonly covered: number;
  /** The sum over forms of the share of their probes that parse: each form weighs the same. */
  readonly credit: number;
  readonly defects: number;
  readonly forms: number;
  readonly missing: number;
  /** The sum over forms of the share of their probes modelled or refused by design. */
  readonly modelCredit: number;
  readonly modelled: number;
  readonly notModelled: number;
  readonly notParsed: number;
  readonly parsed: number;
  readonly partial: number;
  readonly probes: number;
  readonly refusedByDesign: number;
}

const countOutcome = (result: ItemResult, outcome: ModelOutcome) =>
  result.model.filter((probe) => probe.outcome === outcome).length;

/** Probes of a form that count as modelled: modelled, or refused by design. */
const modelOk = (result: ItemResult) =>
  countOutcome(result, "modelled") + countOutcome(result, "refused by design");

const count = (items: readonly ItemResult[]): Counts => {
  const of = (status: Status) => items.filter((result) => result.status === status).length;
  const total = (outcome: ModelOutcome) =>
    items.reduce((sum, result) => sum + countOutcome(result, outcome), 0);
  return {
    blocked: total("blocked by setup"),
    covered: of("covered"),
    credit: items.reduce(
      (sum, result) => sum + result.parsed.filter(Boolean).length / result.parsed.length,
      0,
    ),
    defects: total("defect"),
    forms: items.length,
    missing: of("missing"),
    modelCredit: items.reduce((sum, result) => sum + modelOk(result) / result.model.length, 0),
    modelled: total("modelled"),
    notModelled: total("not modelled yet"),
    notParsed: total("not parsed"),
    parsed: items.reduce((sum, result) => sum + result.parsed.filter(Boolean).length, 0),
    partial: of("partial"),
    probes: items.reduce((sum, result) => sum + result.parsed.length, 0),
    refusedByDesign: total("refused by design"),
  };
};

const share = (part: number, whole: number) =>
  whole === 0 ? "-" : `${((100 * part) / whole).toFixed(1)}%`;

/** A table cell: one line, pipes escaped. */
const cell = (text: string) => text.replace(/\s+/g, " ").trim().replaceAll("|", "\\|");

/** Inline code that survives backticks in the SQL. */
const code = (sql: string) => {
  const text = cell(sql);
  const fence = text.includes("`") ? "``" : "`";
  return `${fence}${text.startsWith("`") || text.endsWith("`") ? ` ${text} ` : text}${fence}`;
};

const anchor = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, "")
    .replaceAll(" ", "-");

const countsRow = (label: string, counts: Counts) =>
  `| ${label} | ${share(counts.credit, counts.forms)} | ${counts.forms} | ${counts.covered} | ${counts.partial} | ${counts.missing} | ${counts.parsed} / ${counts.probes} | ${share(counts.modelCredit, counts.forms)} | ${counts.modelled + counts.refusedByDesign} / ${counts.probes} | ${counts.refusedByDesign} | ${counts.notModelled} | ${counts.blocked} | ${counts.defects} |`;

const countsHeader = [
  "| Section | Coverage | Forms | Covered | Partial | Missing | Probes parsed | Modelled | Probes modelled | Refused by design | Not modelled yet | Blocked by setup | Defects |",
  "| ------- | -------- | ----- | ------- | ------- | ------- | ------------- | -------- | --------------- | ----------------- | ---------------- | ---------------- | ------- |",
];

const sectionLink = (title: string) => `[${cell(title)}](#${anchor(title)})`;

/** The rejection probes the dialect parses although the engine refuses them. */
const accepted = (section: SectionResult) =>
  section.items.flatMap((result) =>
    (result.item.rejects ?? [])
      .filter((_, index) => !result.refused[index])
      .map((sql) => ({ form: result.item.form, sql })),
  );

const rejectionSentence = (sections: readonly SectionResult[]): string => {
  const refused = sections.flatMap((section) => section.items.flatMap((result) => result.refused));
  const sentence = `Rejection probes: the dialect refuses ${refused.filter(Boolean).length} of ${refused.length}.`;
  const count = refused.filter((value) => !value).length;
  if (count === 0) {
    return sentence;
  }
  const where = sections
    .filter((section) => accepted(section).length > 0)
    .map((section) => sectionLink(section.title))
    .join(", ");
  return `${sentence} **${count} accepted**, in ${where}.`;
};

const modelDefects = (sections: readonly SectionResult[]): string => {
  const total = count(sections.flatMap((section) => section.items)).defects;
  if (total === 0) {
    return "Model defects: none.";
  }
  const where = sections
    .filter((section) => count(section.items).defects > 0)
    .map((section) => sectionLink(section.title))
    .join(", ");
  return `Model defects: **${total}**, in ${where}.`;
};

interface Entry {
  readonly form: string;
  readonly note?: string;
  readonly sql: string;
}

const details = (summary: string, probes: readonly Entry[]): string[] =>
  probes.length === 0
    ? []
    : [
        "",
        `<details><summary>${summary}</summary>`,
        "",
        ...probes.map(
          ({ form, note, sql }) =>
            `- ${cell(form)}: ${code(sql)}${note === undefined || note === "" ? "" : ` — ${cell(note)}`}`,
        ),
        "",
        "</details>",
      ];

/** The probes of a section with a given model outcome, with the note that explains it. */
const withOutcome = (
  section: SectionResult,
  outcome: ModelOutcome,
  note: (probe: ItemResult["model"][number]) => string,
): Entry[] =>
  section.items.flatMap((result) =>
    result.item.probes.flatMap((sql, index) => {
      const probe = result.model[index];
      return probe?.outcome === outcome ? [{ form: result.item.form, note: note(probe), sql }] : [];
    }),
  );

const codeAndMessage = (probe: ItemResult["model"][number]) =>
  [probe.code, probe.message].filter((part) => part !== undefined && part !== "").join(": ");

const blockedNote = (probe: ItemResult["model"][number]) =>
  `${probe.setupStatement === undefined ? "" : `setup statement ${probe.setupStatement}: `}${probe.message ?? ""}`;

const modelStatus = (result: ItemResult): string => {
  const ok = modelOk(result);
  return ok === result.model.length ? "modelled" : ok === 0 ? "not modelled" : "partial";
};

const sectionBlock = (section: SectionResult): string[] => {
  const lines = [
    `## ${section.title}`,
    "",
    "| Form | Status | Parsed | Model | Modelled |",
    "| ---- | ------ | ------ | ----- | -------- |",
  ];
  for (const result of section.items) {
    const parsed = result.parsed.filter(Boolean).length;
    lines.push(
      `| [${cell(result.item.form)}](${result.item.reference}) | ${result.status} | ${parsed} / ${result.parsed.length} | ${modelStatus(result)} | ${modelOk(result)} / ${result.model.length} |`,
    );
  }
  const unparsed = section.items.flatMap((result) =>
    result.item.probes
      .filter((_, index) => !result.parsed[index])
      .map((sql) => ({ form: result.item.form, sql })),
  );
  lines.push(
    ...details("Probes not parsed yet", unparsed),
    ...details("Model defects", withOutcome(section, "defect", codeAndMessage)),
    ...details("Probes not modelled yet", withOutcome(section, "not modelled yet", codeAndMessage)),
    ...details("Probes blocked by setup", withOutcome(section, "blocked by setup", blockedNote)),
    ...details("Refused by design", withOutcome(section, "refused by design", codeAndMessage)),
    ...details("Rejection probes accepted", accepted(section)),
    "",
  );
  return lines;
};

/** `native`: one sentence on how the probes were checked against the engine. */
export const renderReport = (
  catalog: Catalog,
  sections: readonly SectionResult[],
  native: string,
  command: string,
): string => {
  const all = count(sections.flatMap((section) => section.items));
  const lines = [
    `# ${catalog.engine} syntax coverage`,
    "",
    `Generated by \`${command}\` from \`apps/syntax-coverage/catalogs/${catalog.dialect}\`; do not edit by hand. See [the harness](../../apps/syntax-coverage/DEVELOPMENT.md) for the method.`,
    "",
    `Each form of the ${catalog.engine} grammar has example statements (probes) that the engine accepts. A form is covered when the dialect parses all of its probes, partial when it parses some, missing when it parses none. Coverage weighs every form the same: each counts for the share of its probes that parse. A probe is modelled when replay applies it after its form's setup, the setup as a schema and the probe as a migration with its data flows (setup and probe as one migration document when the setup leaves a transaction open), without \`NotModelledYet\`; refusals kept by design (\`OpaqueStatement\`, and \`IgnoredIfNotExists\` over a different object, ADR 0036) count as modelled and are listed. Modelled weighs every form the same, like coverage. Rejection probes are statements the engine refuses and the dialect must refuse too; they do not count in coverage. ${native}`,
    "",
    "## Summary",
    "",
    `Coverage: **${share(all.credit, all.forms)}**. Of ${all.forms} forms, ${all.covered} are covered, ${all.partial} partial and ${all.missing} missing; ${all.parsed} of ${all.probes} probes parse.`,
    "",
    `Modelled: **${share(all.modelCredit, all.forms)}**. Of ${all.probes} probes, ${all.modelled} are modelled, ${all.refusedByDesign} refused by design, ${all.notModelled} not modelled yet, ${all.blocked} blocked by setup and ${all.defects} defects; ${all.notParsed} do not parse.`,
    "",
    rejectionSentence(sections),
    "",
    modelDefects(sections),
    "",
    ...countsHeader,
    ...sections.map((section) => countsRow(sectionLink(section.title), count(section.items))),
    countsRow("**All**", all),
    "",
    ...sections.flatMap(sectionBlock),
  ];
  return `${lines.join("\n").trimEnd()}\n`;
};
