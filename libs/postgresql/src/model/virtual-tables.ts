import type { DatabaseVirtualTable } from "@uncutsql/core";

/** The refusal of a model with virtual tables (ADR 0077 Decision 6.1). */
export const virtualTablesUnsupported = (items: readonly DatabaseVirtualTable[]): string =>
  items
    .map(
      (item) =>
        `Virtual table ${item.name} cannot be written: the PostgreSQL subset has no virtual tables`,
    )
    .join("; ");
