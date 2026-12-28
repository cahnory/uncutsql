import type { DatabaseVirtualTable } from "@uncutsql/core";

/** The refusal of a model with virtual tables (ADR 0077 Decision 6.1), under a profile's name. */
export const virtualTablesUnsupported = (
  items: readonly DatabaseVirtualTable[],
  subsetName: string,
): string =>
  items
    .map(
      (item) =>
        `Virtual table ${item.name} cannot be written: the ${subsetName} subset has no virtual tables`,
    )
    .join("; ");
