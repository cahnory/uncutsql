// What core concludes about the values SQLite's data flows assign. Shared by
// `data-flow-values.test.ts` and `conformance/fit-differential.ts`.
import { Effect } from "effect";

import { checkDataFlows, domainOf, fitsInto } from "@uncutsql/core";
import type { DataFlow } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));

export const flows = (sql: string) => Effect.runSync(dialect.toDataFlow!(parse(sql)));

/** The fit of the first assignment, or of `column`'s. */
export const fitOf = ({ assignments, domains }: DataFlow, column?: string) => {
  const found = column ? assignments.find((item) => item.column === column)! : assignments[0]!;
  return fitsInto(
    domainOf(
      found.value,
      (ref) =>
        domains!.reads.find(
          (item) => item.column.column === ref.column && item.column.table.name === ref.table.name,
        )?.holds,
    ),
    domains!.targets.find((item) => item.column === found.column)!.accepts,
  )._tag;
};

/** The checks of `migration` run over `before`. */
export const checked = (
  before: string,
  migration: string,
  fitGuard?: Parameters<typeof checkDataFlows>[0]["fitGuard"],
) => {
  const all = flows(`${before}\n${migration}`);
  const model = (sql: string) => Effect.runSync(dialect.toDatabaseSchema(parse(sql)));
  return checkDataFlows({
    after: model(`${before}\n${migration}`),
    answers: [],
    ...(fitGuard ? { fitGuard } : {}),
    flows: all.slice(parse(before).length),
    schema: model(before),
    typeChange: dialect.typeChange,
  });
};
