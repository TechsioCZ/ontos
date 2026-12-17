# Symmy for Akros (OntOS operator)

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
cannot plan is refused whole with `403 GatewayForbiddenProblem` ("The current principal cannot use this integration
operation."). A person needs `party.registry.create-party` and `commerce.customer-context.ensure-retail-customer-profile`;
an organization (also one sent with only `businessName`) additionally needs `party.registry.update-party`,
`party.registry.counterparty-customer-onboard` and `commerce.customer-context.create-counterparty-purchasing-profile`.
The customer authority bootstrap enrolls them and, on every boot, appends to its own earlier customers route the
operations it lacks (one `replace` enrollment record by `ontos:stage:symmy-demo-customer-authority:v1`). A customers
route an operator enrolled is left alone: enable it again from the company's Integrace card, which enrolls the whole
inventory.

A person, and a contact or saved address of any customer, is personal data: the admission first admits its Privacy
subject (`privacy.core.admit-source-processing-subject`), which requires an active Privacy source-processing
authorization of the customers route (`symmy-akros` / `akros-erp` / route `5158ef08-…`) granting `integration.symmy`
`CUSTOMER_SOURCE_INTAKE` to the integration principal (`api_key`). The owner decided on 2026-12-17 that this processing
is authorized on every environment, so the customer authority bootstrap records it
([`symmy-demo-privacy-authority.mts`](../../scripts/demo/symmy-demo-privacy-authority.mts)): the AKROS company as
controller, the ERP customer synchronisation purpose, legal basis CONTRACT, evidence
`ontos-owner-decision:2026-12-17:symmy-akros-customer-import`. It keeps an operator's ACTIVE authorization that already
grants the intake and refuses one that does not; a boot that cannot record it fails the release
(`app-boot-stages.sh verify`). Without it such a customer is refused whole with the same `403`, and the service log says
`refusal: 'privacy_subject_admission'`. The source-sync policy answers only the per-use checks. An
organization sent without contacts or addresses needs no Privacy subject.

## Product, price and stock readiness

A new ERP item needs no per-item OntOS Action. Products, base prices, price-list prices and stock rows of new items are
accepted under the standing source policies that the stage release bootstrap
[`symmy-demo-source-policies.mts`](../../scripts/demo/symmy-demo-source-policies.mts) installs: it reads the company's
backend, unit, warehouse and commercial dimensions from existing owner records, replaces the product and stock source
enrollment and reactivates the stock route that the legacy-scope migration retired. Symmy sends the product with
`POST /products/batch` and then its stock and list prices; the rules it follows are in the public guide.

The stage stock source is qualified by namespace `akros-erp`, external scope `akros`, customer configuration `akros`
and issuer `{"backendId": "akros-erp", "backendKind": "external_business_system"}`.
