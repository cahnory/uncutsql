import type { DataStatementUse } from "./dialect.ts";
import { sha256Hex } from "./migration-checksum.ts";

/**
 * The statement keys of the data statements of one file, in file order (ADR 0046 Decision 3):
 * `<sha256 hex of the print>.<occurrence>`, the occurrence counted from 1 among equal prints.
 * The file (`up` or `down`) is recorded next to the key by the caller.
 */
export function dataStatementKeys(uses: readonly Pick<DataStatementUse, "print">[]): string[] {
  const seen = new Map<string, number>();
  return uses.map(({ print }) => {
    const hash = sha256Hex(print);
    const occurrence = (seen.get(hash) ?? 0) + 1;
    seen.set(hash, occurrence);
    return `${hash}.${occurrence}`;
  });
}
