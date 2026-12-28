import type {
  DatabaseColumn,
  DatabaseTable,
  SchemaValue,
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

const expressionNode = (value: SchemaValue | undefined) =>
  typeof value === "object" && value !== null && "kind" in value ? value : undefined;

// These defaults yield a non-NULL value without evaluating general SQL expressions.
const defaultStorage = (value: NonNullable<ReturnType<typeof expressionNode>>) => {
  switch (value.kind) {
    case "StringLiteral":
      return typeof value.value === "string" ? "text" : undefined;
    case "KeywordLiteral":
      return value.value === "CURRENT_DATE" ||
        value.value === "CURRENT_TIME" ||
        value.value === "CURRENT_TIMESTAMP"
        ? "text"
        : undefined;
    case "BlobLiteral":
      return typeof value.value === "string" && /^(?:[0-9a-f]{2})*$/i.test(value.value)
        ? "binary"
        : undefined;
    case "NumericLiteral":
    case "UnaryExpression": {
      const signed = value.kind === "UnaryExpression";
      if (signed && value.operator !== "+" && value.operator !== "-") {
        return undefined;
      }
      const operand = signed ? expressionNode(value.operand) : value;
      if (
        operand?.kind !== "NumericLiteral" ||
        typeof operand.value !== "string" ||
        !/^[0-9](?:_?[0-9])*$/.test(operand.value)
      ) {
        return undefined;
      }
      const digits = operand.value.replaceAll("_", "").replace(/^0+/, "") || "0";
      // Out-of-range decimal integers may become REAL. Keep their policy conditional.
      const limit =
        signed && value.operator === "-" ? "9223372036854775808" : "9223372036854775807";
      return digits.length < limit.length || (digits.length === limit.length && digits <= limit)
        ? "integer"
        : undefined;
    }
    default:
      return undefined;
  }
};

const resolveDefault = (
  column: DatabaseColumn,
  type: SemanticColumn["type"],
): { kind: SemanticColumn["default"]; usable: boolean } => {
  const constraint = column.constraints.findLast(({ kind }) => kind === "Default");
  if (!constraint) {
    return { kind: known("none"), usable: false };
  }
  const value = expressionNode(constraint.properties.value);
  if (!value) {
    return { kind: unknown, usable: false };
  }
  if (value.kind === "NullLiteral") {
    return { kind: known("null"), usable: false };
  }

  const storage = defaultStorage(value);
  const declared = type.declared.status === "known" ? type.declared.value?.kind : undefined;
  const usable =
    storage !== undefined &&
    type.enforcement.status === "known" &&
    (type.enforcement.value !== "enforced" ||
      declared === storage ||
      (storage === "integer" && (declared === "text" || declared === "real")));
  return { kind: known("expression"), usable };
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

export type WritePolicies = Pick<SemanticColumn, "insert" | "update">;

export const resolveWrites = (
  notNull: boolean,
  replaceNull: boolean,
  { kind: defaultValue, usable }: ReturnType<typeof resolveDefault>,
): WritePolicies => {
  let omission: SemanticColumn["insert"]["omission"] = known(
    usable || !notNull ? "allowed" : "required",
  );
  let explicitNull: SemanticColumn["update"]["explicitNull"] = known(
    notNull ? "rejected" : "accepted",
  );
  if (defaultValue.status !== "known") {
    omission = unknown;
    if (notNull && replaceNull) {
      explicitNull = unknown;
    }
  } else if (defaultValue.value === "expression") {
    if (!usable) {
      omission = conditional(
        "Omission depends on the default expression evaluating to a permitted value.",
      );
    }
    if (notNull && replaceNull) {
      explicitNull = usable
        ? known("generates-value")
        : conditional(
            "NOT NULL ON CONFLICT REPLACE depends on the default expression yielding a permitted non-NULL value.",
          );
    }
  }
  return {
    insert: { allowed: known(true), explicitNull, omission },
    update: { allowed: known(true), explicitNull },
  };
};

export const rowidWrites: WritePolicies = {
  insert: {
    allowed: known(true),
    explicitNull: known("generates-value"),
    omission: known("allowed"),
  },
  update: { allowed: known(true), explicitNull: known("rejected") },
};
export const computedWrites: WritePolicies = {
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
    const type = rowid ? rowidColumnType : resolveColumnType(column, table.options);
    const defaultValue = resolveDefault(column, type);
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
      default: defaultValue.kind,
      identity: { key: column.key, table: table.identity },
      identityGeneration: known(rowid ? "by-default" : "none"),
      insert: writes.insert,
      name: column.name,
      readNullable: known(!notNull),
      type,
      update: writes.update,
    };
  });
};
