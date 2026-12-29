# Buyer VAT status from Symmy for AKROS

Symmy confirmed that ABRA holds this flag as a boolean named `vatpayor`. The
[customer batch endpoint](../../../apps/shell-super-app/api/symmy/customers-batch-request-contract.ts)
accepts it on `POST /api/symmy/v1/customers/batch` as an optional `customers[].vatPayer`.

```json
{
  "customers": [
    { "kind": "ORGANIZATION", "customerId": "org-1", "businessName": "Example A", "vatPayer": true },
    { "kind": "ORGANIZATION", "customerId": "org-2", "businessName": "Example B", "vatPayer": false }
  ]
}
```

Send `true` for a VAT payer and `false` for a non-payer. Omit the field to leave the last
statement unchanged. Without any statement the status stays unknown. The API rejects `null`,
strings, numbers and the field on a `PERSON`. Neither IČO nor DIČ implies a status.
The change concerns import only. The customer export is unchanged.

## Operating the E33 import

The [planner](../../../verticals/symmy-integration/src/persistence/symmy-customer-plan.ts) adds
a TAX write only for an explicit flag. Party and Commerce must resolve the same buyer on the
same item. The worker supplies the original admission time, record, source and route. The sender
supplies no effective date. Keep the original idempotency key on retry. An older admitted
batch processed late cannot overwrite a newer statement. A new request containing old ERP
data is indistinguishable from a genuine correction without an upstream sequence.

1. Deploy the migrations and both module contracts. Check that the company-scoped customer
   route already supports organization onboarding and purchasing profiles.
2. Enroll the authorized partner principal for `commerce.tax.symmy-buyer-vat-status`
   in stage accounts, bootstrap the accounts and refresh enrollment for the worker
   `integration.symmy.execute-symmy-job`. Existing routes receive no automatic grant.
3. Advance the customer route revision. Add the following effect to the same CUSTOMER source
   as the Party creation step. Check the [route enrollment](../../../verticals/symmy-integration/src/ops/symmy-route-enrollment.ts)
   dry run, apply the reviewed request and verify it.

```json
{
  "effectKey": "buyer-vat-status",
  "operation": {
    "moduleId": "commerce.tax",
    "entrypointKey": "commerce.tax.import-buyer-vat-status",
    "schemaVersion": "1"
  }
}
```

4. Coordinate the source switch before sending the first batch. In the TAX deployment setting
   `ONTOS_TAX_BUYER_VAT_STATUS_SOURCES`, append a handover to the tenant's history. Use the
   route's issuer, namespace and effective source route ID. Preserve earlier handovers.
   This example illustrates the configuration shape.

```json
[
  {
    "tenantId": "0b0c3a3e-8a4f-4d1c-9d5e-2f6a7b8c9d01",
    "handovers": [
      {
        "since": "2026-03-01T00:00:00.000Z",
        "source": "ERP_VIA_SYMMY",
        "issuerId": "example-erp",
        "sourceNamespace": "customers",
        "routeId": "9dddf816-0711-46f8-9d72-0635e4d693ad"
      }
    ]
  }
]
```

TAX defaults to manual administration. Source selection applies to the tenant, and declarations
remain scoped to the selling company and Counterparty. The ERP period starts with unknown
status. Missing data can block checkout until the first statement arrives. Editing past handovers
can change historical answers. There is no immutable configuration journal.

## Verification boundary

The [request tests](../../../apps/shell-super-app/tests/unit/symmy-customers-batch-request.test.ts),
[plan tests](../../../verticals/symmy-integration/tests/unit/symmy-customer-plan.test.ts) and
[worker tests](../../../verticals/symmy-integration/tests/unit/party-commerce-adapters.test.ts)
cover admission, omission, both booleans and mismatched buyer receipts. The worker tests use
the generated HTTP client with scripted peers. The [TAX PostgreSQL tests](../../../verticals/tax/tests/integration/buyer-vat-status-declaration-postgres.test.ts)
cover source selection, receipt ordering and retained history. No live Symmy exchange, production
enrollment or live B2B checkout was exercised. The AKROS demo branch stores the same input on
its Commerce profile and has its own integration tests.
