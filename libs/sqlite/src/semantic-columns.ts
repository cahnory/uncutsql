import type {
  DatabaseColumn,
  DatabaseTable,
  SemanticColumn,
  SemanticFact,
  SemanticKey,
} from "@uncutsql/core";

import {
  isIntegerDeclaration,
  resolveColumnType,
  rowidColumnType,
} from "./semantic-column-type.ts";

const known = <T>(value: T): SemanticFact<T> => ({ status: "known", value });
const conditional = (reason: string) => ({ reason, status: "conditional" }) as const;
const unknown = { status: "unknown" } as const;

const resolveDefault = (column: DatabaseColumn): SemanticColumn["default"] => {
  const constraint = column.constraints.findLast(({ kind }) => kind === "Default");
  if (!constraint) {
    return known("none");
  }
  const { value } = constraint.properties;
  if (typeof value !== "object" || value === null || !("kind" in value)) {
    return unknown;
  }
  return known(value.kind === "NullLiteral" ? "null" : "expression");
};

const resolveComputed = (column: DatabaseColumn): SemanticColumn["computed"] => {
  const constraint = column.constraints.find(({ kind }) => kind === "Generated");
  if (!constraint) {
    return known(null);
  }
  const { storage } = constraint.properties;
  if (storage === undefined || storage === "VIRTUAL") {
    return known({ storage: known("virtual") });
  }
  return known({ storage: storage === "STORED" ? known("stored") : unknown });
};

type WritePolicies = Pick<SemanticColumn, "insert" | "update">;

const resolveWrites = (
  notNull: boolean,
  replaceNull: boolean,
  defaultValue: SemanticColumn["default"],
): WritePolicies => {
  const omission: SemanticColumn["insert"]["omission"] =
    defaultValue.status !== "known"
      ? unknown
      : defaultValue.value === "expression"
        ? conditional("Omission depends on the default expression evaluating to a permitted value.")
        : known(notNull ? "required" : "allowed");
  let explicitNull: SemanticColumn["update"]["explicitNull"] = known(
    notNull ? "rejected" : "accepted",
  );
  if (notNull && replaceNull) {
    if (defaultValue.status !== "known") {
      explicitNull = unknown;
    } else if (defaultValue.value === "expression") {
      explicitNull = conditional(
        "NOT NULL ON CONFLICT REPLACE depends on the default expression yielding a permitted non-NULL value.",
      );
    }
  }
  return {
    insert: { allowed: known(true), explicitNull, omission },
    update: { allowed: known(true), explicitNull },
  };
};

const rowidWrites: WritePolicies = {
  insert: {
    allowed: known(true),
    explicitNull: known("generates-value"),
    omission: known("allowed"),
  },
  update: { allowed: known(true), explicitNull: known("rejected") },
};
const computedWrites: WritePolicies = {
  insert: { allowed: known(false), explicitNull: known("rejected"), omission: known("allowed") },
  update: { allowed: known(false), explicitNull: known("rejected") },
};

/** Compose column declarations with the resolved keys for this structural table. */
export const resolveTableColumns = (
  table: DatabaseTable,
  keys: readonly SemanticKey[],
): readonly SemanticColumn[] => {
  const primary = keys.find(({ kind }) => kind === "primary")?.columns ?? [];
  const withoutRowid = table.options["sqlite:WITHOUT ROWID"] === true;
  const strictPrimary = withoutRowid || table.options["sqlite:STRICT"] === true;
  const rowidCandidate = !withoutRowid && primary.length === 1 ? primary[0] : undefined;

  return table.columns.map((column): SemanticColumn => {
    // DESC disqualifies the inline declaration only. AUTOINCREMENT affects
    // value selection, while every rowid alias can allocate an omitted value.
    const rowid =
      column.key === rowidCandidate &&
      isIntegerDeclaration(column.dataType) &&
      !column.constraints.some(
        ({ kind, properties }) => kind === "PrimaryKey" && properties.order === "DESC",
      );
    const notNullConstraint = column.constraints.findLast(({ kind }) => kind === "NotNull");
    const notNull =
      rowid || notNullConstraint !== undefined || (strictPrimary && primary.includes(column.key));
    const defaultValue = resolveDefault(column);
    const computed = resolveComputed(column);
    const generated = computed.status === "known" && computed.value !== null;
    const writes = generated
      ? computedWrites
      : rowid
        ? rowidWrites
        : resolveWrites(
            notNull,
            notNullConstraint?.properties.onConflict === "REPLACE",
            defaultValue,
          );

    return {
      computed,
      default: defaultValue,
      identity: { key: column.key, table: table.identity },
      identityGeneration: known(rowid ? "by-default" : "none"),
      insert: writes.insert,
      name: column.name,
      readNullable: known(!notNull),
      type: rowid ? rowidColumnType : resolveColumnType(column, table.options),
      update: writes.update,
    };
  });
};
