# Buyer VAT status and Symmy

**The ERP write and read-back are BLOCKED** for #2395 and #2396. The customer contract work in
[#1125](https://github.com/TechsioCZ/ontos/issues/1125) and
[#1128](https://github.com/TechsioCZ/ontos/issues/1128) has no confirmed VAT status field or sample message.
The [current customer batch schema](../../../apps/shell-super-app/api/symmy/customers-batch-request-contract.ts)
accepts no such field. A tax identifier cannot establish whether a company pays VAT.

## Check of the working AKROS demo

On 26 December 2026 we checked `demo/sales-crm` at `173e7b03e650b8ad6f575342dc3ad94d8836ecad`.
Its [customer batch schema](https://github.com/TechsioCZ/ontos/blob/173e7b03e650b8ad6f575342dc3ad94d8836ecad/app/apps/shell-super-app/api/symmy/customers-batch-request-contract.ts#L24-L82)
accepts customer IDs, contact and address data, dealer discounts and official identifiers.
The [organization examples](https://github.com/TechsioCZ/ontos/blob/173e7b03e650b8ad6f575342dc3ad94d8836ecad/app/verticals/symmy-integration/tests/unit/customer-intake-documented-customers.test.ts#L85-L101)
include IČO and DIČ. Neither the examples nor the [customer export](https://github.com/TechsioCZ/ontos/blob/173e7b03e650b8ad6f575342dc3ad94d8836ecad/app/apps/shell-super-app/api/symmy/customer-export-public-contract.ts#L7-L39)
state whether the buyer pays VAT. The [VAT import fixture](https://github.com/TechsioCZ/ontos/blob/173e7b03e650b8ad6f575342dc3ad94d8836ecad/app/scripts/integration/symmy-c14-tax-owner-conformance.test.mts#L30-L43)
declares the seller's regime and uses an internal test issuer.

The [customer plan](https://github.com/TechsioCZ/ontos/blob/173e7b03e650b8ad6f575342dc3ad94d8836ecad/app/verticals/symmy-integration/src/persistence/symmy-customer-plan.ts#L569-L591)
already resolves an enrolled source and legal entity. It orders profile assertions by the time OntOS received
the batch and derives a revision from the idempotency key. A delayed older declaration with a distinct key
could arrive last. Neither value establishes when an ERP VAT declaration took effect or which correction
supersedes it. We found no vendor-confirmed buyer status payload or omission and clearing rules in this branch.

## Verified behavior

The [import planner tests](../../../verticals/symmy-integration/tests/unit/symmy-customer-plan.test.ts)
exercise a company with IČO and DIČ but no VAT status. The plan makes no declaration to TAX.
The [Shell request tests](../../../apps/shell-super-app/tests/unit/symmy-customers-batch-request.test.ts)
exercise the public request contract. A real Symmy exchange was not run.

The [source selection](../../../verticals/tax/src/services/buyer-vat-status-source-authority.ts)
takes one ordered handover list per tenant from `ONTOS_TAX_BUYER_VAT_STATUS_SOURCES`.
Each declaration still belongs to the exact selling company and Counterparty. The setting is a JSON array.
For example, the following configuration makes the ERP authoritative from March 1.

```json
[
  {
    "tenantId": "0b0c3a3e-8a4f-4d1c-9d5e-2f6a7b8c9d01",
    "handovers": [{ "since": "2026-03-01T00:00:00.000Z", "source": "ERP_VIA_SYMMY" }]
  }
]
```

Manual administration applies before the first handover. Every subsequent entry must advance the time
and change the source. An invalid configuration makes the status unavailable. The
[PostgreSQL declaration test](../../../verticals/tax/tests/integration/buyer-vat-status-declaration-postgres.test.ts)
verified refusal of a manual declaration in the ERP period and preservation of the historical manual answer.
An ERP period without an ERP statement has no usable status. Enabling this setting before the integration
is available would block affected purchases. Configuration is deployment-managed. Editing past handovers
can change historical answers because there is no immutable configuration journal.

## What would unblock the import

Symmy needs to confirm anonymized payer and non-payer items for the existing
`POST /api/symmy/v1/customers/batch` route. The examples must establish the field path and type, allowed values
including unknown, omission versus null and empty values, validity dates and time zone, authorized ERP connection,
company identity, source ordering for retries and delayed messages, and the read-back shape.

Once confirmed, the batch processor can submit the resolved Counterparty and explicit status to TAX
under the authorized connection. A replay, a delayed earlier revision, a foreign source, an ambiguous company
and an omitted value must leave the current declaration unchanged. Until that is proven, the ERP cases
in #2175 remain blocked.
