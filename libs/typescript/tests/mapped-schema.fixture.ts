import { createTypeScriptBrandIdentity, typeScriptApplicationContract } from "@uncutsql/typescript";
import type {
  TypeScriptApplicationSchema,
  TypeScriptNonNullValueType,
  TypeScriptValueType,
} from "@uncutsql/typescript";

const table = { catalog: "app.data", name: "accounts", schema: "billing" };
const accountId = { key: "id", table };
const activityView = { ...table, name: "account activity" };
const number = { kind: "primitive", name: "number" } as const;
const account = { id: "account-key-type", kind: "named" } as const;
const nullableAccount = {
  kind: "union",
  members: [account, { kind: "null" }],
} as const satisfies TypeScriptValueType;
const instant = {
  kind: "external",
  reference: { exportName: "Instant", moduleSpecifier: "example-clock" },
} as const satisfies TypeScriptNonNullValueType;

export const mappedSchema = {
  brand: { kind: "string", name: "~uncutsql/brand" },
  contract: typeScriptApplicationContract,
  diagnostics: [
    {
      code: "unsupported-view",
      message: "Omit the view because its output has no mapped representation.",
      severity: "warning",
      subjects: [{ identity: activityView, kind: "relation" }],
    },
  ],
  dialect: "postgresql",
  namedTypes: [
    {
      id: account.id,
      name: "AccountId",
      value: {
        base: number,
        identity: createTypeScriptBrandIdentity({ column: accountId, kind: "column" }),
        kind: "brand",
      },
    },
  ],
  relations: [
    {
      columns: [
        {
          database: { declared: { status: "unknown" } },
          identity: accountId,
          insert: { allowed: true, omission: "allowed", value: account },
          propertyName: "ID",
          select: account,
          update: { allowed: false },
        },
        {
          database: { declared: { status: "unknown" } },
          identity: { key: "parent.id", table },
          insert: { allowed: true, omission: "required", value: nullableAccount },
          propertyName: "Parent.ID",
          select: nullableAccount,
          update: { allowed: true, omission: "allowed", value: account },
        },
        {
          database: { declared: { status: "unknown" } },
          identity: { key: "created at", table },
          insert: { allowed: false },
          propertyName: "Created At",
          select: { kind: "date", name: "Date" },
          update: { allowed: false },
        },
        {
          database: { declared: { status: "unknown" } },
          identity: { key: "changed at", table },
          insert: { allowed: true, omission: "required", value: instant },
          propertyName: "Changed At",
          select: { kind: "date", name: "Date" },
          update: {
            allowed: true,
            omission: "allowed",
            value: { kind: "primitive", name: "string" },
          },
        },
        {
          database: { declared: { status: "unknown" } },
          identity: { key: "data", table },
          insert: { allowed: false },
          propertyName: "Data",
          select: {
            kind: "union",
            members: [
              { kind: "binary", name: "Uint8Array" },
              { kind: "literal", value: "missing" },
              { kind: "null" },
            ],
          },
          update: { allowed: false },
        },
      ],
      foreignKeys: [],
      identity: table,
      keys: [],
      kind: "table",
      propertyName: "Accounts",
      status: "mapped",
    },
    {
      columnNames: ["ID"],
      identity: activityView,
      kind: "view",
      name: "Account Activity",
      status: "unsupported",
    },
  ],
} as const satisfies TypeScriptApplicationSchema;
