import type {
  Brand,
  TypeScriptApplicationSchema,
  TypeScriptInsert,
  TypeScriptNonNullValueType,
  TypeScriptUpdate,
  TypeScriptValueType,
} from "@uncutsql/typescript";

import type { AccountId, ParentId } from "./consumer-a.typecheck.ts";
import type { BillingAccount, ShippingAccount } from "./consumer-b.typecheck.cjs";
import { mappedSchema } from "./mapped-schema.fixture.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<A extends true> = A;

declare const billingAccount: BillingAccount;
declare const distinctAccount: ShippingAccount;
declare const nullableParent: ParentId;

const _account: AccountId = billingAccount;
const _billing: BillingAccount = _account;
const _parent: ParentId = null;
// @ts-expect-error A nullable brand needs narrowing before use as a non-null account.
const _nonNull: AccountId = nullableParent;
// @ts-expect-error The accounts have different qualified identities.
const _wrongAccount: AccountId = distinctAccount;
// @ts-expect-error An unverified base value has no brand.
const _unbranded: AccountId = 42;

// A string key gives the Brand the generated modules declare; the default stays the symbol.
type DeclaredBrand<Base, Identity extends string> = Base & {
  readonly "~uncutsql/brand": Identity;
};
type _StringKey = Assert<
  Equal<Brand<number, "account", "~uncutsql/brand">, DeclaredBrand<number, "account">>
>;
declare const declared: DeclaredBrand<number, "account">;
// @ts-expect-error The symbol and the string key are distinct properties.
const _symbolBrand: Brand<number, "account"> = declared;

const [id, parent, created, changed] = mappedSchema.relations[0].columns;
type _OptionalId = Assert<Equal<typeof id.insert.omission, "allowed">>;
type _RequiredNullableParent = Assert<Equal<typeof parent.insert.omission, "required">>;
type _NullableParent = Assert<Equal<(typeof parent.insert.value.members)[1]["kind"], "null">>;
type _NonNullableParentUpdate = Assert<Equal<typeof parent.update.value.kind, "named">>;
type _GeneratedColumn = Assert<Equal<typeof created.insert.allowed, false>>;
type _DateRead = Assert<Equal<typeof changed.select.kind, "date">>;
type _ExternalInsert = Assert<Equal<typeof changed.insert.value.reference.exportName, "Instant">>;
type _StringUpdate = Assert<Equal<typeof changed.update.value.name, "string">>;

declare const insert: TypeScriptInsert;
if (!insert.allowed) {
  // @ts-expect-error A prohibited insert has no value type.
  const _value = insert.value;
}
declare const update: TypeScriptUpdate;
if (update.allowed) {
  const _omission: "allowed" = update.omission;
}
// @ts-expect-error Undefined cannot encode omission in a mapped value.
const _undefinedValue: TypeScriptValueType = { kind: "literal", value: undefined };
// @ts-expect-error A nullable union belongs outside the brand base.
const _badBase: TypeScriptNonNullValueType = parent.insert.value;
// @ts-expect-error External references need import metadata.
const _rawCode: TypeScriptValueType = { kind: "external", reference: "import('clock').Instant" };

declare const schema: TypeScriptApplicationSchema;
type _Version = Assert<Equal<typeof schema.contract.version, 4>>;
for (const relation of schema.relations) {
  if (relation.status !== "mapped") {
    const _name: string = relation.identity.name;
    // @ts-expect-error Unsupported relations carry identity and diagnostics, with no fabricated types.
    const _columns = relation.columns;
  }
}
