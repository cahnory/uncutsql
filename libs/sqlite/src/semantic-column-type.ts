import type {
  DatabaseColumn,
  DatabaseTable,
  SemanticColumnType,
  SemanticFact,
  SemanticValueDomain,
} from "@uncutsql/core";
import { uppercaseAscii } from "@uncutsql/core/utils";

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });
const unknown = { status: "unknown" } as const;

const integer = {
  kind: "integer",
  maximum: "9223372036854775807",
  minimum: "-9223372036854775808",
  precision: { digits: 64, radix: 2 },
} as const satisfies SemanticValueDomain;
// Every column stores ±Infinity as a REAL, and NaN as NULL (ADR 0052 probe P3).
const infinities = ["Infinity", "-Infinity"] as const;
const real = {
  kind: "real",
  nonFinite: infinities,
  precision: { digits: 53, radix: 2 },
} as const satisfies SemanticValueDomain;
const text = { kind: "text" } as const;
const binary = { kind: "binary" } as const;
const allValues = [integer, real, text, binary] as const;

/** The class of the text a numeric affinity does not read as a number, and so keeps. */
export const nonNumericClass = "sqlite:non-numeric";
const nonNumericText = { class: nonNumericClass, kind: "text" } as const;
// What each numeric affinity leaves intact (ADR 0048 Decision 7).
const numericValues = [integer, real, nonNumericText, binary] as const;
const realValues = [real, nonNumericText, binary] as const;

const strictDomains = {
  BLOB: binary,
  INT: integer,
  INTEGER: integer,
  REAL: real,
  TEXT: text,
} as const;

const typeNames = (name: string) => {
  // SQLite tries to dequote the whole span for built-in names. Custom types scan the
  // resulting span, or the contents of its first quoted token if it is still quoted.
  if (/^["'`[]/.test(name) && name.length >= 3 && !/["'`[]/.test(name.slice(1, -1))) {
    const dequoted = name.slice(1, -1);
    return { affinity: dequoted, standard: dequoted };
  }
  const leadingQuote = /^(?:"(?:[^"]|"")*"|'(?:[^']|'')*'|`(?:[^`]|``)*`|\[[^\]]*\])/.exec(
    name,
  )?.[0];
  return { affinity: leadingQuote?.slice(1, -1) ?? name, standard: name };
};

// SQLite strips an unquoted trailing GENERATED ALWAYS from the type span.
export const normalizedDeclaration = (dataType: string | null) =>
  uppercaseAscii(dataType ?? "").replace(/(?:^|[\t\n\f\r ]+)GENERATED[\t\n\f\r ]+ALWAYS$/, "");

export const isIntegerDeclaration = (dataType: DatabaseColumn["dataType"]): boolean =>
  typeof dataType === "string" && typeNames(normalizedDeclaration(dataType)).standard === "INTEGER";

type ColumnAffinity = "integer" | "real" | "numeric" | "text" | "blob";

const affinityOf = (declaration: string, affinity: string): ColumnAffinity => {
  if (affinity.includes("INT")) {
    return "integer";
  }
  if (/CHAR|CLOB|TEXT/.test(affinity)) {
    return "text";
  }
  if (declaration === "" || affinity.includes("BLOB")) {
    return "blob";
  }
  if (/REAL|FLOA|DOUB/.test(affinity)) {
    return "real";
  }
  return "numeric";
};

/** Affinity without STRICT's special handling of ANY. */
export const columnAffinity = (dataType: string | null): ColumnAffinity => {
  const declaration = normalizedDeclaration(dataType);
  return affinityOf(declaration, typeNames(declaration).affinity);
};

/** A text declaration's domain, with its first type argument as length when a positive integer. */
const declaredText = (declaration: string): SemanticValueDomain => {
  const argument = /\(([^()]*)\)$/.exec(declaration)?.[1]?.split(",")[0]!.trim() ?? "";
  const length = /^\+?\d+$/.test(argument) ? Number(argument) : 0;
  return length >= 1 && Number.isSafeInteger(length) ? { ...text, maxLength: length } : text;
};

export const rowidColumnType: SemanticColumnType = {
  declared: known(integer),
  enforcement: known("enforced"),
  possibleValues: known([integer]),
};

/** Resolve the declaration and table mode. Key-specific restrictions are composed separately. */
export const resolveColumnType = (
  { dataType }: Pick<DatabaseColumn, "dataType">,
  options: DatabaseTable["options"],
): SemanticColumnType => {
  const unresolved = { declared: unknown, enforcement: unknown, possibleValues: unknown };
  if (dataType !== null && typeof dataType !== "string") {
    return unresolved;
  }
  const declaration = normalizedDeclaration(dataType);
  const { affinity, standard } = typeNames(declaration);
  if (options["sqlite:STRICT"] === true) {
    if (standard === "ANY") {
      return {
        declared: known(null),
        enforcement: known("unconstrained"),
        possibleValues: known(allValues),
      };
    }
    if (Object.hasOwn(strictDomains, standard)) {
      const domain = strictDomains[standard as keyof typeof strictDomains];
      return {
        declared: known(domain),
        enforcement: known("enforced"),
        possibleValues: known([domain]),
      };
    }
    // A parsed schema can retain declarations that native SQLite rejects in STRICT mode.
    return declaration === "" ? { ...unresolved, declared: known(null) } : unresolved;
  }

  if (declaration === "") {
    return {
      declared: known(null),
      enforcement: known("unconstrained"),
      possibleValues: known(allValues),
    };
  }
  const resolvedAffinity = affinityOf(declaration, affinity);
  if (resolvedAffinity === "integer") {
    return {
      declared: known(integer),
      enforcement: known("advisory"),
      possibleValues: known(numericValues),
    };
  }
  if (resolvedAffinity === "text") {
    return {
      declared: known(declaredText(declaration)),
      enforcement: known("advisory"),
      possibleValues: known([text, binary]),
    };
  }
  if (resolvedAffinity === "blob") {
    return {
      declared: known(binary),
      enforcement: known("unconstrained"),
      possibleValues: known(allValues),
    };
  }
  if (resolvedAffinity === "real") {
    return {
      declared: known(real),
      enforcement: known("advisory"),
      possibleValues: known(realValues),
    };
  }
  // NUMERIC affinity prefers integer or approximate real values. Declared dimensions
  // grant no fixed decimal precision or scale.
  return {
    declared: known({ kind: "real", nonFinite: infinities }),
    enforcement: known("advisory"),
    possibleValues: known(numericValues),
  };
};
