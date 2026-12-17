# Symmy for Akros: preparing one more item (OntOS operator)

Symmy's developers read the API at `/api/symmy/v1/docs` (Scalar) and `/api/symmy/v1/openapi.json` on the deployment
they send to. That page is generated from the routes' own schemas; its guide and examples live in
[`apps/shell-super-app/api/symmy/docs.ts`](../../apps/shell-super-app/api/symmy/docs.ts). This page is only for the
OntOS side.

## Customer upload readiness

`POST /api/symmy/v1/customers/batch` requires the Symmy integration principal for the AKROS company to hold the
non-internal `privacy.core.source-processing-intake` workload binding registered for that company. The customer
authority bootstrap grants it when the demo fixtures are enabled and retires any bootstrap-owned integration binding to
`privacy.core.source-processing-check`. That check workload belongs to Privacy's platform-internal receiver: an
integration bound to it is classified as an internal workload and its tenant-issued API key is refused with
`workload_key_not_platform_issued`. Deployments that do not run the demo bootstrap register the intake workload through
`core.identity.register-integration-workloads` in the AKROS company context with the integration principal and
`workloadKeys: ["privacy.core.source-processing-intake"]`.

The customers route must also enroll every owner operation the plan of each customer kind needs; a kind the route
cannot plan is refused whole with `403 SymmyRouteDeniedProblem`, `reason: route_operation_not_enrolled`, and the
service log names the missing operations (`missingOperations`). A person needs `party.registry.create-party` and `commerce.customer-context.ensure-retail-customer-profile`;
an organization (also one sent with only `businessName`) additionally needs `party.registry.update-party`,
`party.registry.counterparty-customer-onboard` and `commerce.customer-context.create-counterparty-purchasing-profile`.
The customer authority bootstrap enrolls them and, on every boot, appends to its own earlier customers route the
operations it lacks (one `replace` enrollment record by `ontos:stage:symmy-demo-customer-authority:v1`). A customers
route an operator enrolled is left alone: enable it again from the company's Integrace card, which enrolls the whole
inventory.

A person, and a contact or saved address of any customer, is personal data: the admission first admits its Privacy
subject (`privacy.core.admit-source-processing-subject`), which requires an active Privacy source-processing
authorization of the customers route (`symmy-akros` / `akros-erp` / route `5158ef08-…`) granting `integration.symmy`
`CUSTOMER_SOURCE_INTAKE` and listing both identities the intake runs as: the integration principal (`api_key`) and the
native Privacy receiver, the one holder of `privacy.core.source-processing-check` (`system`). Privacy checks every
contact and address as that receiver; an authorization without it answers `AUTHORITY_NOT_CURRENT` for each, which Symmy
reads as `503`, `reason: privacy_authority_not_current`. The owner decided on 2026-12-17 that this processing
is authorized on every environment, so the customer authority bootstrap records it
([`symmy-demo-privacy-authority.mts`](../../scripts/demo/symmy-demo-privacy-authority.mts)): the AKROS company as
controller, the ERP customer synchronisation purpose, legal basis CONTRACT, evidence
`ontos-owner-decision:2026-12-17:symmy-akros-customer-import`. It keeps an ACTIVE authorization that already admits the
intake for both identities, ends (with reason `akros-symmy-privacy-authority:superseded:…`) one that grants the
integration the intake but omits the receiver and records the complete one, and refuses an operator's authorization that
does not grant the intake at all; a boot that cannot record it fails the release (`app-boot-stages.sh verify`).

A customer group's membership batch (`POST /customer-groups/{code}/customers/batch`) reads each member's current
customer profile, person or organization, under the same customers-route authorization: Commerce's
`customer-profile-source.read` (and Party's `EVIDENCE_READ` under it), signed as the native Privacy receiver for the
integration. The bootstrap therefore grants those reads on the customers route and records a second authorization for
the membership source (`erp-membership-v1:akros-erp`: the intake and Commerce's `customer-group-membership.write` and
`.recover`). Both list the integration (`api_key`), the native Privacy receiver and the Commerce source writer
(`system`); an authorization without the receiver refuses every member `403 GatewayForbiddenProblem`.

The same boot stage ends with a self-check through the runtime's own rules: every documented customer kind is enrolled
on the customers route, every owner call of the job worker selects exactly one executor the way the gateway does (a
system principal, or the company's canonical service principal where the receiver enrolls it for admission), and the
authorization admits the subject and grants the use to both identities. It fails the stage with
`customer-import-readiness: …` naming each gate that would refuse a customer. It evaluates at the boot's own time and
also fails naming every dated record the import depends on (the source-sync policy, the authorization's purpose
version, legal basis, controller and applicability policies, the integration's access assignments) that is not in force
or ends within 30 days (`authority_ending_soon: <record> ends at <date>`). The source-sync policy answers only the
per-use checks, and only while it is active and in force; otherwise the route's authorization decides. Under the same
owner decision it has no end: `akros-symmy-source-sync-v3` (`validUntil: null`) replaced v2, which lapsed on
2026-12-23T00:00Z. An organization sent without contacts or addresses needs no Privacy subject.

Every boot runs all Symmy bootstraps even when one fails, then fails the stage naming each failed one. Its last step
settles each Symmy job whose execution delivery went dead with steps unfinished
([`symmy-demo-dead-job-settlement.mts`](../../scripts/demo/symmy-demo-dead-job-settlement.mts)): the delivery is
released and the job settled as `settle-released-symmy-job.mts --apply` does, so Symmy reads it `completed_partial` or
`completed_none` (unfinished steps `denied`, those behind them `unsupported`) and sends the customer again. A job whose
owner calls need reconciliation is left and named in the boot log. A running delivery's last attempt settles every
step it could not finish, sent or not, as `unavailable`.

Symmy sends the product. Its price and stock are accepted only after the OntOS side runs these staff Actions, in this
order, once per ERP item. The one-time Akros setup (unit `ks`, warehouse location with its `LOCATION` correlation,
inventory backend `akros-erp`, currency CZK, the products, stock, customer-groups and three price-list route
enrollments and the integration principal's workloads) is already in place on the stage.

1. **Symmy** sends the product with its variant (`POST /products/batch`). A price sent before step 6 is not accepted.
   Read the `productRef` and `variantId` from `GET /admin/products`.
2. **Inventory › register-stock-item** (`/inventory/actions/register-stock-item`): `exactSelectionMeaning`
   `{"kind": "PRODUCT_VARIANT", "id": "catalog-variant:<variantId>"}` and the `ks` `unitRef`. Keep the `stockItemRef`.
3. **Inventory › establish-stock-position** (`/inventory/actions/establish-stock-position`): the backend's
   `ownerConfigurationRef` and `scope` = `stockItemRef`, the warehouse `stockLocationRef`,
   `customerConfigurationId: "akros"`, the `ks` `unitRef`. Keep the position `ref`.
4. **Inventory › establish-external-stock-correlation** (`/inventory/actions/establish-external-stock-correlation`):
   `externalKey` with `identifierKind: "ITEM"`, `externalValue: "<ERP variant id>"`, `namespace: "akros-erp"`,
   `externalScope: "akros"`, `customerConfigurationId: "akros"`, `issuer`
   `{"backendId": "akros-erp", "backendKind": "external_business_system"}`; `target` `{"_tag": "STOCK_ITEM", "ref":
   <stockItemRef>}`; `ownerEvidenceRef: "akros-erp:ITEM:<ERP variant id>"`.
5. **Inventory › establish-catalog-to-stock-binding** (`/inventory/actions/establish-catalog-to-stock-binding`):
   `candidate.catalogSelection` = the product and variant refs, the same `exactSelectionMeaning`, the `stockItem`
   from step 2; `evidence` `{"authority": "INVENTORY_BINDING_OWNER", "ownerEvidenceRef": "…"}`.
6. **Pricing › grant-external-price-source-authority** (`/pricing/actions/grant-external-price-source-authority`,
   in the Akros company context): `authority` `akros-erp-prices` v1, `mapping` `akros-symmy-products-price` v1,
   `effectivePeriod.effectiveFrom`, and one exact `exactIdentityKey`: `catalogSelection` (product + variant),
   `commercialScope` `{channelId: "B2C", marketId: <AKROS-CZ market id>, sellingLegalEntityId: <company id>}`,
   `currencyCode: "CZK"`, `priceGroupSelector: {"kind": "NO_GROUP"}`, `unitBasis` `{quantity: "1", unitRef: <ks>}`,
   plus `reason` and `verificationRef`. The answer is `{"outcome": "STORED"}`. One grant per exact key.
7. **Stock route:** a tenant administrator re-enables the `inventoryStockBatch` route through
   `integration.symmy.manage-symmy-routes` (`/symmy-integration/actions/manage-symmy-routes`, in the Akros company context):
   one `enable` change with the route's `settings.inventorySource` and the `expectedChangeToken` that
   `integration.symmy.api.symmy-company-routes` reports for the stored route. The Action refuses while the route has
   outstanding work and records the administrator and reason with the change.

8. **Price list price:** one more step 6 grant for each price of a list, per exact key: `mapping`
   `akros-symmy-price-lists-price` v1 and the list's price group as selector. Example (Akros stage),
   `example-grant-velkoobchod-AKROS-10001.json`, trimmed:

   ```json
   {
     "authority": { "sourceAuthorityRef": "akros-erp-prices", "sourceAuthorityVersion": "v1" },
     "mapping": { "mappingContractRef": "akros-symmy-price-lists-price", "mappingContractVersion": "v1" },
     "effectivePeriod": { "effectiveFrom": "2026-11-21T00:00:00.000Z" },
     "exactIdentityKey": {
       "catalogSelection": { "productRef": { "…": "…" }, "variantRef": { "…": "…" } },
       "commercialScope": {
         "channelId": "B2C",
         "marketId": "e57c614d-3911-5a52-941e-29168b1db5e4",
         "sellingLegalEntityId": "c0c78a3e-6e2a-57e0-9d0d-86253499fee7"
       },
       "currencyCode": "CZK",
       "priceGroupSelector": {
         "kind": "PRICE_GROUP",
         "priceGroupRef": {
           "moduleId": "pricing.price-group-catalog",
           "resourceId": "64cc6324-0de4-418d-bbec-7fe26077db8c",
           "resourceType": "pricing.price-group-catalog.price-group",
           "tenantId": "bceaa540-13eb-5508-9ac0-9ed7e40a2ee9"
         }
       },
       "unitBasis": { "quantity": "1", "unitRef": { "…": "…" } }
     },
     "reason": "AKROS demo: the AKROS ERP (through Symmy) is the price source of variant AKROS-10001-V1 in price list VELKOOBCHOD",
     "verificationRef": "akros-demo:erp-price-authority:velkoobchod:akros-10001-v1"
   }
   ```

Then tell Symmy the item is ready: its price (re-sent with a new key), its list prices and its stock rows are accepted.
