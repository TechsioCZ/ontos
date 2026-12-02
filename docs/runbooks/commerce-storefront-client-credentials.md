# Runbook: Storefront Client credentials

Owner: `app/apps/shell-super-app`. Design:
[Commerce Storefront API](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#storefront-client-identity).

A human operator performs every step, never an agent. The secret goes only to the storefront
backend's secret store. Never put it, or an access token, in a ticket, chat, log, URL or browser
bundle.

A Storefront Client is one `service` Principal of one Tenant for one Storefront Application.
`client_id` is the Principal ID and `client_secret` is its managed API key. Never share one client
between applications or Tenants.

## Which Storefront a client serves

The binding of a client Principal to its Tenant, Storefront application and Selling Legal Entities is a
**Storefront Registry record**, not deployment configuration: adding or removing an e-shop is the command below, and
needs no deployment. One Principal has one binding, an application has at most one active client, and a revoked
binding is final, so a client that is ended is replaced by a **new** Principal, never bound again. Shell reads the
record on every token request and every exchange. If Registry cannot answer, the token endpoint and every exchange
answer 503; a Principal Registry does not bind, or one that lacks the lookup workload (see
[the command](#register-and-revoke-a-client)), is refused as `unauthorized_client`.

## Every secret and configuration value of the Storefront API

One list of what the Commerce Storefront API added to a deployment. An operator sets every value; an
agent never does. "Secret" means a value to keep out of tickets, chat, logs and the browser. Counters and
limits are **per instance**: N instances together admit N times a limit that says "per instance".

| Value | Read by | Kind | Rotation or change effect | Per-instance limit |
| --- | --- | --- | --- | --- |
| Storefront client binding | Shell (reads), Storefront Registry (owns) | Registry record, not configuration | Changed only by the register and revoke Actions; see [Which Storefront a client serves](#which-storefront-a-client-serves). | none |
| `ONTOS_STOREFRONT_TOKEN_LIMITS` | Shell | JSON, not secret | Read at start; a change needs a Shell restart and resets the counters. A malformed value makes the token endpoint unavailable (503). | The counters are per Shell instance (`requestsPerSource`, `failedAttemptsPerSource`, `requestsTotal`); trusted proxy count `forwardedForHops` is a deployment fact. |
| `ONTOS_STOREFRONT_ROUTE_LIMITS` | Commerce Storefront API edge | JSON, not secret | Read at start; a missing, invalid or too small entry answers 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE` for that route only. Raise it before or with a release that adds routes. | `deadlineMillis`, `maxBodyBytes` and `maxOwnerAttempts` hold for one request; none is shared across instances. |
| `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT` | Edge | optional number, default 32 | Read at start; `0` or an unusable value answers 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`. | Requests in flight per Storefront Client **on one instance**. |
| `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT` | Edge | optional JSON, default 300 per 5 s | Read at start; an unusable value answers 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`. | Request rate per Storefront Client **to one instance**. |
| `ONTOS_STOREFRONT_CURSOR_KEY` | Edge | **secret**, 32 random bytes in base64 | Replacing it invalidates only the Product list cursors already issued (at most 30 minutes old). Every instance needs the same value. Without a usable value the Product list answers 503. | none |
| `ONTOS_PURCHASING_CONTEXT_KEY` | Commerce Customer Context (and its worker, and the outbox worker host) | **secret**, 32 random bytes in base64 | See [ADR-0035](../adr/0035-display-price-before-a-cart.md); there is no default and no unsealed context. | none |
| `COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS` | Commerce Customer Context | JSON grants, not secret | Absent or unreadable grants nobody, so customer routes fail closed. Removing a grant stops that workload from verifying sessions after a restart. | none |
| `ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS` | Availability | JSON, not secret | One entry per Tenant; a Tenant without one gets no stock conclusion. | none |
| `delegation-revalidate` grants (entries of `ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT.grants` on Shell and of `COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS` on Customer Context) and the revalidation Principal's managed key | Shell, Customer Context | grant entries plus one managed API key | Removing an entry turns the delegation off, and disabling the key stops the Tenant's delegations; nobody needs to keep the key's value. See [Delegating a signed-in customer](#delegating-a-signed-in-customer-between-owners). | none |

## Deployment configuration (Shell)

- `ONTOS_STOREFRONT_TOKEN_LIMITS`: JSON object; every member is required.

  ```json
  {
    "maxBodyBytes": 4096,
    "windowSeconds": 60,
    "requestsPerSource": 120,
    "failedAttemptsPerSource": 10,
    "requestsTotal": 600,
    "forwardedForHops": 1
  }
  ```

  `forwardedForHops` is the number of trusted proxies that append to `x-forwarded-for` in front of
  Shell, from 1 to 8. `0` is rejected and makes the token endpoint unavailable (503): the server
  runtime gives Shell no peer address, so a deployment without such a proxy cannot tell callers
  apart. Verify the number against the real ingress before release. Too high a value, or a Shell
  reachable without those proxies, lets a caller choose its own source and escape the per-source
  limits (only `requestsTotal` still holds). Requests without that hop share one budget, where one
  caller's failures lock out all of them. Counters are per Shell instance. The numbers above are
  placeholders, not measured values.

## Deployment configuration (Commerce Storefront API edge)

- `ONTOS_GATEWAY_MODULE_API_KEY`: the edge's own module credential, issued as every module credential
  ([Deployment](../../app/docs/architecture/DEPLOYMENT.md#module-credentials-and-bindings)) and bound to
  `commerce-storefront-api` in `ONTOS_GATEWAY_MODULE_BINDINGS`. Every release changes the binding.
- `ONTOS_STOREFRONT_ROUTE_LIMITS`: JSON object with one entry per route the edge declares
  (`app/verticals/commerce-storefront-api/api/ingress/channel-routes.ts`), no default:

  ```json
  { "context.read": { "deadlineMillis": 10000, "maxBodyBytes": 0, "maxOwnerAttempts": 2 } }
  ```

  `maxBodyBytes` of a saved address change must cover its JSON body; a change body over 65536 bytes is
  dropped before authentication whatever the value says.

  A missing or incomplete value answers every route 503. `maxOwnerAttempts` is at least the route's
  declared owner calls, and for `products.list`, which repeats them while it fills a page, at
  least 49 (the registry call and 4 candidate pages of 12 calls). A smaller value also answers every
  route 503. An existing value with a smaller number must be raised **before or with** the release; a
  local `.env` keeps its old value until you change it. Set numbers from measurement; `pnpm env:local:ensure` writes local ones.

  The `deadlineMillis` of `products.list` also bounds its candidate scan: a further candidate page
  starts only if one lasting as long as the last would end within three quarters of it. The first
  page is never cut short and grows with `limit`, so set it to at least twice the measured time of a
  one-page `limit=50` request (50 Catalog-ready Products; locally about 2.5 times a default page), with
  headroom for concurrent visitors, otherwise requests time out. A short deadline also makes pages
  with fewer than `limit` Products and a `nextCursor` more frequent.

  A release that adds routes needs their keys in this value **before or with** the release, here
  `products.list` and `products.detail`. A missing key stops every route, not only the new ones.

- `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT`: optional positive whole number, default `32`: the most
  requests one Storefront Client (one application of one Tenant, with all its Sellers) may have in
  flight **on one instance** of the edge. N instances admit up to N times as many together. A request
  over it answers 429 `REQUEST_LIMIT_EXCEEDED` with `Retry-After: 1` and calls no owner; the edge log
  then has `Commerce storefront client limit reached`, which tells it apart from other 429 answers.
  An absent value uses the default; `0` or any other unusable value answers every route 503.
  `zerops.yaml` does not declare it, so a deployment there runs on the default until the variable is
  set on the edge service. The default is not measured: size it from load measurement, together with
  the number of instances and the owners' capacity.

- `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT`: optional JSON `{ "requests": 300, "windowSeconds": 5 }`
  (the default; `requests` 1 to 1000000, `windowSeconds` 1 to 3600): how many requests one Storefront
  Client may send at once **to one instance**, got back evenly over the window. N instances admit up
  to N times the rate together. A request over it answers 429 `REQUEST_LIMIT_EXCEEDED` with
  `Retry-After` and calls no owner; the edge log then has
  `Commerce storefront client request rate reached`. An absent value uses the default; an unusable one
  answers every route 503. `zerops.yaml` does not declare it, so a deployment there runs on the
  default until the variable is set on the edge service. The default is not measured.
  All visitors of a storefront share its allowance, and a revoked but unexpired token still spends it.
  Requests without a valid token are not counted; limit those at the ingress.

- `ONTOS_STOREFRONT_CURSOR_KEY`: secret, 32 random bytes in base64 (`openssl rand -base64 32`), no
  default. It seals the anonymous Product list cursor. Set it before or with the release; without a
  usable value the Product list answers 503 and the other routes work. In Zerops it is a `migrator`
  secret that only the edge references. All instances need the same value. Replacing it only
  invalidates cursors already issued (at most 30 minutes old).

- `DATABASE_URL`: used only for the module-state gate.
- `ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL`: the Commerce Customer Context API base
  (`…/commerce-customer-context-api`) where the edge asks which customer session a presented cookie
  proves. Never taken from a request. Zerops generates it; without it every customer route answers 503.

## Anonymous Product routes

`GET /storefront/v1/products` and `/products/{productId}` need, besides the edge values above:

1. **Assortment's module binding.** Assortment calls Storefront Registry, Market Catalog and Catalog
   while it answers. It needs its module credential (`ONTOS_GATEWAY_MODULE_API_KEY`, in Zerops
   `ONTOS_GATEWAY_MODULE_API_KEY_ASSORTMENT`) and its entry in `ONTOS_GATEWAY_MODULE_BINDINGS`, updated
   with every release like the edge's.
2. **Module activation** for the Tenant: `commerce.storefront-api`, `commerce.storefront-registry`,
   `commerce.market-catalog`, `commerce.catalog` and `commerce.assortment`.
3. **Storefront workload.** The storefront Principal's `commerce.storefront-client` binding is what
   Assortment and Catalog admit; no grant or membership is needed.
4. **Data.** A Current B2C application, an eligible Market associated with it, Catalog-ready Products
   and, for the selling company, canonical Assortment visibility rules with at least one ALLOW.
   Without an applicable rule both routes answer 503. Staff publish them as
   [below](#staff-publish-and-revoke-visibility-rules).

## Availability on Product detail

`GET /storefront/v1/products/{productId}` asks Availability when the request names `variantId`,
`quantity` and `unitId`
([design](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#availability-on-product-detail)).
Set these **before or with** the release:

1. **Route limit.** `products.detail` in `ONTOS_STOREFRONT_ROUTE_LIMITS` needs `maxOwnerAttempts` of
   at least 7, availability and [price](#display-price) together. A smaller value answers every route
   503.
2. **Availability database.** Run the `availability` migration stream (gateway assertion redemptions).
3. **Availability's module binding.** Its module credential (`ONTOS_GATEWAY_MODULE_API_KEY`, in Zerops
   `ONTOS_GATEWAY_MODULE_API_KEY_AVAILABILITY`) and its entry in `ONTOS_GATEWAY_MODULE_BINDINGS`,
   updated with every release.
4. **Customer Configuration.** `ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS` on the Availability
   service (Zerops: a `migrator` variable):
   `[{ "tenantId": "<tenant uuid>", "customerConfigurationId": "<Inventory customer configuration>" }]`,
   exactly one entry per Tenant. A Tenant without one gets no stock conclusion.
5. **Module activation** for the Tenant: `commerce.availability` and `commerce.inventory`.
6. **Storefront workload.** The same `commerce.storefront-client` binding; Availability and Inventory
   admit no other subject.

Customer Context also needs its purchasing context key, Pricing's currency support and a Purchase
Currency policy to issue the context. Until the missing Catalog and Assortment operations exist, every requested availability is
answered `INDETERMINATE` with `AVAILABILITY_INDETERMINATE`, and the edge log has
`The optional availability was not answered`.

## Display price

No amount is resolvable yet, see
[what is missing](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#price). The Product detail asks Pricing when the request names `variantId`, `quantity` and `unitId`, and
`GET /storefront/v1/retail-profiles/{profileId}/products/{productId}/price` prices a signed-in Retail
customer ([design](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#price)). Set these
**before or with** the release:

1. **Route limits.** `products.detail` needs `maxOwnerAttempts` of at least 7, and the new key
   `retail-product-price.read` at least 7 with a deadline for several relays (locally 30000). A
   missing key or a smaller number answers every route 503.
2. **Modules active** for the Tenant: `commerce.pricing`, `commerce.customer-context`,
   `commerce.market-catalog` and `commerce.catalog`. Pricing's database migrations are applied.
3. **Pricing's module binding.** Pricing calls Customer Context, Catalog and Market Catalog while it
   answers: its module credential, Shell gateway URL and entry in `ONTOS_GATEWAY_MODULE_BINDINGS`,
   updated with every release.
4. **Customer Context** purchasing context key (`ONTOS_PURCHASING_CONTEXT_KEY`), a Current Purchase
   Currency policy with both an allowed-currency constraint and a default for the company, and
   Pricing's supported currencies.
5. **Pricing data:** a Current price of the Variant for the Market, Channel and currency.
6. **Anonymous price:** the storefront Principal's `commerce.storefront-client` binding is what the
   owners admit; no grant is needed.
7. **Signed-in price:** the customer holds `commerce.customer-context.customer-purchasing-context.read`
   and `commerce.pricing.decision.read` (their portal roles), and the operator switched on the
   [Pricing relay](#display-price-pricing-to-customer-context-catalog-and-market-catalog), after its
   security review. Without it the signed-in route answers without a Pricing decision.

## Staff: publish and revoke visibility rules

A staff person does these steps over HTTP; there is no screen for them. "Shop" below means the
selling company's `B2C` channel across **all** its storefronts. Meaning and limits:
[design](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#staff-administration-of-visibility-rules).

### Permissions

The Tenant needs `commerce.assortment` and `commerce.catalog` active, and Assortment needs its module
credential, its binding and `ONTOS_SHELL_GATEWAY_BASE_URL` (Product and Category rules ask Catalog
through Shell). Give the person two Role assignments in Access administration:

| Assignment            | Capabilities                                                                                                                                                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenant context        | `commerce.assortment.rule.create`, `commerce.assortment.rule-revision.create`, `commerce.assortment.rule.retire`                                                                                                                       |
| Tenant context        | `commerce.catalog.assortment-product-classification-batch-v1.read`, `commerce.catalog.assortment-category-existence-v1.read` (needed only to hide by Product or Category)                                                              |
| Each selling company  | `commerce.assortment.applicability-binding.create`, `commerce.assortment.applicability-binding.end`, `commerce.assortment.applicability-binding.replace`, `commerce.assortment.configuration.read`                                       |
| Each selling company  | the field groups `commerce.assortment.applicability-binding.customer-subject`, `commerce.assortment.applicability-binding.policy-detail`, `commerce.assortment.applicability-binding-replacement.customer-subject`, `commerce.assortment.applicability-binding-replacement.policy-detail` |

An existing Tenant does not receive new capabilities by itself, also not through "Plný přístup",
which covers what existed when it was granted. Adopt them in Novinky v oprávněních into a Role first,
in particular the two Catalog reads, which are new in this release.

### Calling

1. Use the person's **own** API key (`POST /shell-super-app-api/auth/identity/api-keys/self` from
   their signed-in session). A browser session cannot make Rule commands: its gateway assertion
   carries the selected company, which they refuse.
2. Before each request get a gateway context:
   `POST /shell-super-app-api/auth/api-key/gateway-context` with header `x-api-key` and body
   `{"audience":"assortment","compositionRevision":"<current>","legalEntityId":"<company>"}`. Omit
   `legalEntityId` for Create Rule, Create Rule Revision and Retire Rule; state it for every Binding
   command and read. `<current>` is the composition revision of the running release, the value
   `ONTOS_GATEWAY_MODULE_BINDINGS` pins. A signed-in session with a company selected reads it from
   `GET /shell-super-app-api/shell/composition`. A stale one is 409.
3. Send the request to `<Shell origin><apiBaseUrl of the context>` followed by
   `/assortment/actions/<command>` or `/reads/configuration`, with `Authorization: Bearer <token>`,
   `x-ontos-composition-revision: <compositionRevision of the context>`, an `x-correlation-id`,
   `Content-Type: application/json` and, for a command, `Idempotency-Key`. Repeat the same key only
   for the same intent.

### Commands

A resource reference carries `moduleId`, `resourceType`, `resourceId` and `tenantId`. A Rule Revision
reference has another shape (`ownerModuleId`, `revision`, `sourceRef`): send it back exactly as a
command answered it. Every command body
carries a `reason` and a `provenanceRef`. **Keep every reference a command answers: there is no list
read**, so a lost reference cannot be found again over HTTP.

| Intent                     | Command                                       | Body besides `reason` and `provenanceRef`                                                                                                                            |
| -------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| State a rule               | `create-rule`                                 | `effect` (`ALLOW`/`DENY`), `purpose: "VISIBILITY"`, `selector`, a new `stableCode`                                                                                     |
| Put it in force            | `create-applicability-binding`                | `audience: {"kind":"SHARED"}`, `commercialScope`, `effectiveFrom`, `ruleRevisionRef` (the answered `initialRuleRevisionRef`)                                           |
| Take it out of force       | `end-applicability-binding`                   | `applicabilityBindingRef`, `effectiveAt`, `expectedBasisFingerprint`                                                                                                   |
| Change what a rule says    | `create-rule-revision`                        | `stableRuleRef`, `expectedLatestRevision`, `effect`, `purpose`, `selector`                                                                                             |
| Put the new Revision live  | `replace-applicability-binding`               | `existingBindingRef`, `expectedExistingBasisFingerprint`, `effectiveAt` and the equal `proposedEffectiveFrom`, `proposedAudience`, `proposedCommercialScope`, `proposedRuleRevisionRef` |
| Close a rule to new use    | `retire-rule`                                 | `stableRuleRef`, `effectiveAt`, `expectedBasisFingerprint`                                                                                                             |

- `selector` is `{"kind":"ALL"}`, `{"kind":"PRODUCT","productRef":{…}}`
  (`commerce.catalog` / `commerce.catalog.product`) or `{"kind":"CATEGORY","categoryRef":{…}}`
  (`commerce.catalog` / `commerce.catalog.product-category`).
- `commercialScope` is exactly a `channelRef` (`commerce.channel` / `commerce.channel.channel`, id
  `B2C`) and a `sellingLegalEntityRef` (`core.identity` / `core.identity.legal-entity`, the company
  of the gateway context).
- `expectedBasisFingerprint` is the `basisFingerprint` that `/reads/configuration` with body
  `{"resource":{…}}` answers for that Binding or Rule. Read it just before the command.
- Create, End and Replace Binding accept only an instant that is **not later than now**; nothing can
  be scheduled. State a time slightly in the past if your clock may run ahead.
- Retire Rule accepts a later `effectiveAt`, but the Rule takes no new Revision or Binding from the
  moment the command commits, and there is no way to undo a retirement. State the current time.

### What to expect

1. "Show all": `create-rule` `ALLOW` `ALL`, then bind it. While **no** Binding at all applies, both
   anonymous Product routes answer 503.
2. "Hide": `create-rule` `DENY` for a Product or Category, then bind it. "Unhide": **end that
   Binding**.
3. Retiring a Rule does **not** stop its Binding; the Product stays hidden or shown until the Binding
   is ended. A retired Rule takes no new Revision or Binding and can no longer be read.
4. A new Revision changes **nothing** until the Binding is replaced.
5. Ending the last Binding makes the Product routes answer 503. Ending the last "allow" while a
   "hide" is still bound does not: the list answers 200 with nothing listed. The same happens when
   only a "hide" has been published.
6. Two rules of equal specificity with opposite effects (for example `ALLOW` `ALL` and `DENY` `ALL`)
   are both accepted and leave the Products undecided, so they are not listed. End one.
7. An ended Binding can no longer be read.

| Answer | Typical cause                                                                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------------ |
| 400    | A malformed body or header                                                                                               |
| 403    | A missing capability, an unknown Product or Category, another company, an ended Binding, or a new Revision or Retire of a retired Rule                   |
| 409    | `assortment_policy_stale_basis` (read again), `assortment_policy_lifecycle_conflict` (a later instant, or two concurrent changes), `assortment_policy_conflict` (a Binding of a retired Rule, used `stableCode`, later `effectiveFrom`) |
| 503    | Catalog or another authority did not answer; retry with the same `Idempotency-Key`                                       |

**Residual risk.** The policy Actions' permission, Current and audit controls apply to requests that
go through them. The database routines that write policy do not: any holder of the shared runtime
database login can call them for any Tenant. The repository is public; protect that login
accordingly
([design](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#residual-database-risk-of-the-policy-routines)).

## Deployment configuration (signed-in customer routes)

Public routes need none of this. The customer routes need all of it; each missing part fails closed.

1. **Commerce Portal realm** on Customer Context: see
   [portal-auth fresh deployment](./commerce-portal-auth-fresh-deploy.md). `zerops.yaml` sets no
   `COMMERCE_PORTAL_AUTH_*` value, so a Zerops deployment has no realm until an operator adds them.
2. **`COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS`** on Customer Context: which workload may ask the
   realm to verify a session, one grant per Tenant and storefront. Absent or unreadable grants nobody,
   and so does a `providerEndpointAudience` other than `commerce-customer-context`.

   ```json
   {
     "providerEndpointAudience": "commerce-customer-context",
     "grants": [
       {
         "commerceAuthenticationNamespaceId": "ontos.commerce.portal.better-auth.v1",
         "operation": "commerce-portal-authentication.verify-external-authentication.v1",
         "receivingAudience": "commerce-customer-context",
         "tenantId": "<tenant uuid>",
         "workloadAuthenticationNamespaceId": "ontos.staff.better-auth.v1",
         "workloadPrincipalId": "<storefront service principal uuid>"
       }
     ]
   }
   ```

3. **`ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT`** on Shell. `zerops.yaml` does not set it; without
   it Shell has no external identity and every customer request is refused.
   `providerOrigin` is the Customer Context origin without a path; `attesterPrincipalId` is the stable
   Principal ID the deployment names as the namespace's trusted attester. A malformed value stops Shell
   from starting.

   ```json
   {
     "attesterPrincipalId": "<principal uuid>",
     "authenticationNamespaceId": "ontos.commerce.portal.better-auth.v1",
     "providerEndpointAudience": "commerce-customer-context",
     "providerOrigin": "http://commercecustomercontext:4101",
     "grants": [
       {
         "operation": "gateway-context",
         "receivingAudience": "commerce-customer-context",
         "targetAudience": "commerce-customer-context",
         "targetAuthenticationNamespaceId": "ontos.commerce.portal.better-auth.v1",
         "tenantId": "<tenant uuid>",
         "workloadAuthenticationNamespaceId": "ontos.staff.better-auth.v1",
         "workloadPrincipalId": "<storefront service principal uuid>"
       }
     ]
   }
   ```

4. **Workload binding `core.identity-provider`** for the storefront Principal in its Tenant, next to
   `commerce.storefront-client`. Shell reads the customer's Principal Auth Binding as that Principal;
   without it every customer request answers `PROFILE_ACCESS_DENIED`. Register both with
   [`--identity-provider`](#register-and-revoke-a-client).

The customer's own data is not configuration: an Active Principal Auth Binding of its portal subject
in the Tenant (`provider` `better-auth`) and a Retail Portal Profile Binding, which also gives it its
portal role in the selling company.

A Tenant keeps the Retail portal role it already has: a release never rewrites it. In such a Tenant,
adopt the new capabilities into that role
([Authorization](../../app/docs/architecture/AUTHORIZATION.md#rules-for-module-authors)), here
`commerce.customer-context.portal-access-subjects.read` (`GET /storefront/v1/me`) and
`commerce.customer-context.retail-consent-binding.read`. Until then `/me` answers
`PROFILE_ACCESS_DENIED` to that Tenant's customers.

Counterparty representatives (`B2B`) get their portal role in the selling company from their first
`ACTIVE` Counterparty Commerce Access grant. A Tenant that already has the Counterparty portal role
adopts `commerce.customer-context.portal-counterparty-subjects.read` the same way, and Customer
Context needs its `portal-counterparty-subjects` migration before the new build starts. The storefront
application must be registered for Channel `B2B`.

The route limit keys of these routes begin with `counterparty-profile.`, `counterparty-address-book.`,
`counterparty-access.` and `counterparty-access-change.`. They replace the earlier unmounted
`counterparty.access.*`, `counterparty.address*` and `counterparty.profile.read` keys, so every
existing `ONTOS_STOREFRONT_ROUTE_LIMITS` value, a local `.env` included, needs the new keys **before or
with** the release.

The payment term routes need `payment.term-catalog` in the release and active in the Tenant: the edge
asks its Current catalog read as the storefront workload to name the held terms. Their route limit
keys begin with `retail-payment-terms.` and
`counterparty-payment-terms.`; they replace the earlier unmounted `retail-profile.payment-terms.read`
and `counterparty.payment-terms.read` keys, so add them **before or with** the release. A terms read
makes up to three owner calls.

### Uncertain change resolution

A release with these routes needs the route limit keys `retail-change-resolution.resolve`,
`counterparty-change-resolution.profile` and `counterparty-change-resolution.access` in
`ONTOS_STOREFRONT_ROUTE_LIMITS`, **before or with** the release: a missing key stops every route.
Each needs `maxOwnerAttempts` of at least 2 and, with a change body, a `maxBodyBytes` that covers it.

Customer Context answers them from one governed Read, opened by one capability of a portal role:

| Capability                                                 | Portal roles that hold it                                                                                 |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `commerce.customer-context.customer-change-commit.read`    | `commerce.customer-context.retail-customer`, `commerce.customer-context.counterparty-customer`            |

The published release must carry it. A Tenant that already has one of these portal roles keeps it
as it is, so adopt the new capability into that role, as above; until then these routes answer
`PROFILE_ACCESS_DENIED` to that Tenant's customers. No new delegation grant, workload binding or
module credential is needed.

## Before the first deployment of this release

Any Principal that holds, or ever held, a `commerce.storefront-client` workload binding becomes
token-only: direct API-key calls, including enrollment Actions, answer 403. Before deploying, list
those Principals in the target database, whatever the binding status:

```sql
select rolsuper or rolbypassrls from pg_roles where rolname = current_user;

select tenant_id, principal_id, status
from core.access_workload_bindings
where workload_key = 'commerce.storefront-client'
order by tenant_id, principal_id;
```

The first query must answer `true`. The table forces row-level security, so any other role can
return no rows although some exist. Deploy only after every listed Principal is confirmed to be a
storefront client. Move any other caller of such a Principal to a different Principal first.

## Roll back

The release before this one accepts a storefront client's secret as an ordinary `x-api-key`, so a
rollback would let it call owners directly, around the Commerce Storefront API. **Before rolling
Shell back past this release, revoke every managed key of every storefront client**, that is, of
every Principal the query above lists, whether or not its Registry binding is still active:

1. `POST /shell-super-app-api/auth/identity/api-keys/managed/list` for the Principal.
2. Revoke each key with `POST /shell-super-app-api/auth/identity/api-keys/managed/status`.
3. List again: every binding is `revoked` and none shows `cleanupPending: true`.

Roll back only then. After rolling forward again, issue new keys.

Also **remove every `delegation-revalidate` grant** from the external identity deployment before rolling
back past the release that added it: an older Shell does not know the operation and does not start.

## Provision a client

1. In the Tenant, run `core.identity.create-non-human-principal`
   (`POST /shell-super-app-api/auth/identity/principals`) with `kind: service`. Record the
   Principal ID: this is `client_id`.
2. Activate the modules `commerce.storefront-api` and `commerce.storefront-registry` for the Tenant, and have
   the application and its Channels registered in Storefront Registry (`register-storefront-application`).
3. [Register the client](#register-and-revoke-a-client) for that Principal and application **before**
   issuing a key. From then on the Principal's keys are accepted only by the token endpoint, even after
   the client is ended.
4. Issue a managed API key (`POST /shell-super-app-api/auth/identity/api-keys/managed`). The
   response carries the secret once. Confirm `cleanupPending: false`.
5. For Product browsing also complete [the anonymous Product routes](#anonymous-product-routes).
6. For customer (protected) operations, also complete
   [the signed-in customer configuration](#deployment-configuration-signed-in-customer-routes).

## Register and revoke a client

An operator command, not an HTTP route of its own. It calls Storefront Registry's Actions through Shell's API-key
gateway **as the operator**, so the record names the operator's Principal and no free-text name exists. The operator
needs a managed API key of their own in the client's Tenant, passed only as `ONTOS_OPERATOR_API_KEY` (never a flag),
the Registry capabilities `commerce.storefront-registry.storefront-client-binding.register` and `.revoke`
(**critical** risk, granted to a Role), and `commerce.storefront-registry` active in the Tenant. The Core workload
bindings are written afterwards over the administrative database identity, so run the command from a checkout of the
deployed release with `DATABASE_ADMIN_URL` and `DATABASE_URL` set, as the
[dead-delivery commands](../../app/docs/architecture/DEPLOYMENT.md#dead-outbox-deliveries-during-a-composition-drain).
The administrative role must bypass row security (the first query under
[Before the first deployment](#before-the-first-deployment-of-this-release)); otherwise it sees no
rows and answers that the Tenant and Principal do not exist.

```sh
ONTOS_OPERATOR_API_KEY=… mise exec -- pnpm storefront:client register \
  --shell-origin https://<shell> --tenant-id <uuid> --principal-id <uuid> \
  --storefront-app-id <registry application id> --legal-entity-id <uuid> [--legal-entity-id <uuid> …] \
  --reason <why> [--identity-provider]
ONTOS_OPERATOR_API_KEY=… mise exec -- pnpm storefront:client revoke \
  --shell-origin https://<shell> --tenant-id <uuid> --principal-id <uuid> \
  --expected-revision <n> --reason <why>
```

`register` first asks Core whether the Principal may be a client, so nothing final is recorded for one that
cannot be. It then records the binding in Registry as the operator, and binds in Core `commerce.storefront-client`,
`commerce.storefront-registry.storefront-client` (the workload with which the client reads its own binding) and,
with `--identity-provider`, `core.identity-provider` for a storefront with signed-in customers. It prints the
binding **revision**, which `revoke` needs as `--expected-revision`: a binding changed since is refused. It refuses,
and writes nothing, when:

- the Tenant is not active, or the Principal is not an active `service` Principal of that Tenant;
- the Principal runs another workload, which for a Principal that never was a Storefront Client
  includes `core.identity-provider`;
- the Principal never was a Storefront Client but has an API key that is not revoked. Being a client
  is permanent and would cut off whatever uses that key, so create a new Principal;
- the operator's API key belongs to another Tenant than `--tenant-id`;
- Registry refuses: the application is not registered, already has an active client, or the Principal is bound
  elsewhere or was revoked.

Repeating `register` with the same application and companies changes nothing in Registry. A client registered
before the lookup workload existed gets that workload by repeating `register` once; until then the token endpoint
refuses it as `unauthorized_client`. `--rebind-revoked` is gone: a revoked client is final in Registry.

`revoke` makes the Registry binding final first, so the token endpoint stops at once, then ends the Core workloads,
also for a disabled Principal or Tenant. If the second step fails, repeat the command: the Registry step changes
nothing the second time. It does not revoke keys.

Each run that changes something in Core adds one `core.audit_events` row
(`core.identity.storefront-client-workloads.registered` or `.revoked`) with the operator **Principal** the Registry
Action recorded, the reason, the database login and the binding IDs; Registry's revision history carries the same
operator.

The local development seed also binds its own `service` client. Do not declare these workloads in
the stage accounts file: its `workloads` entry binds only that file's account Principals, which are
`human`. Such a binding makes no working client, turns the account's API keys token-only, and
`revoke` refuses it. Use this command in stage too.

## Verify

Run from the storefront backend or an operator host, never a browser. Pass the secret from the
secret store without writing it to shell history.

```sh
curl -sS -X POST "$SHELL_ORIGIN/shell-super-app-api/auth/oauth2/token" \
  --user "$CLIENT_ID:$CLIENT_SECRET" \
  --data grant_type=client_credentials
```

Add `--data legal_entity_id=<uuid>` when the binding lists several companies. A success carries
`token_type: Bearer` and `expires_in: 300`; discard the token.

| Answer                        | Meaning                                                                 |
| ----------------------------- | ----------------------------------------------------------------------- |
| 401 `invalid_client`          | Wrong, disabled, expired or revoked secret, or another `client_id`      |
| 400 `unauthorized_client`     | Not enrolled, inactive Principal, workload, company or module state     |
| 400 `invalid_request`         | Company not in the binding or required, or a malformed request          |
| 429 `temporarily_unavailable` | Rate or failed-attempt limit; wait `Retry-After`                        |
| 503 `temporarily_unavailable` | A required authority or configuration is unreadable; not a client fault |

## Rotate

`client_id` does not change.

1. `POST /shell-super-app-api/auth/identity/api-keys/managed/rotate` with the `principalId`, the
   `oldAuthBindingId` and a reason. Hand the new secret to the storefront backend.
2. The old secret is refused from the moment the call returns: the replacement is bound and the old
   binding revoked in one Core transaction, and a failed call leaves the old binding as it was.
   `cleanupPending: true` means only that the old provider key is still enabled. Rotation is
   complete once a status read
   (`POST /shell-super-app-api/auth/identity/api-keys/managed/list`) shows no pending cleanup;
   repeat the status change of the old binding
   (`POST /shell-super-app-api/auth/identity/api-keys/managed/status`) until it does.
3. Confirm with the verify call that the old secret now answers `401 invalid_client` and the new one
   issues a token.

A token obtained with a replaced secret stops at its next exchange once the old binding is revoked.

## Revoke or suspend

Each of these stops the next request, including requests with an unexpired token:

- revoke the managed API key (one credential);
- disable the Principal (`POST /shell-super-app-api/auth/identity/principal-status`; the client);
- deactivate `commerce.storefront-api` for the Tenant;
- suspend the application or withdraw a Channel in Storefront Registry. The edge enforces this;
  Shell does not ask the Registry, so the token endpoint still issues tokens, and a delegated second
  hop for a signed-in customer is not refused for this reason within the source assertion's window.

Setting `commerce.storefront-api` to `read_only` or `deprecated` does not stop a client: tokens are
still issued and reads served, while the edge refuses changes.

[Revoking the client](#register-and-revoke-a-client) ends it for good: a new client is a new Principal. It does
not return the key to direct API use.

For a leaked secret, revoke the key first, then rotate.

## Delegating a signed-in customer between owners

Off by default ([ADR-0034](../adr/0034-delegation-for-signed-in-shop-customers.md)). Its one published
use is the signed-in customer's display price, and it needs the security review named in the ADR before it
is switched on. Each Tenant then needs all of the following; each missing part fails closed.

1. **A revalidation Principal:** a new service Principal with one managed API key. It exists only for
   this: give it no workload binding, role or other grant, and never enrol its key as a module
   credential. Nobody needs to keep the key secret value. Disabling the key stops the Tenant's
   delegations.
2. **Shell,** in `ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT.grants`, one entry for each destination
   (`commerce-customer-context`, `catalog`, `commerce-market-catalog`), each with
   `"sourceAudience": "pricing"` added to this shape:

   ```json
   {
     "operation": "delegation-revalidate",
     "receivingAudience": "commerce-customer-context",
     "targetAudience": "<destination>",
     "targetAuthenticationNamespaceId": "ontos.commerce.portal.better-auth.v1",
     "tenantId": "<tenant id>",
     "workloadAuthenticationNamespaceId": "ontos.staff.better-auth.v1",
     "workloadPrincipalId": "<revalidation Principal id>"
   }
   ```

3. **Customer Context,** one entry of `COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS.grants` for the
   same Principal, so the realm answers it.
4. The storefront's own `gateway-context` entry with `"targetAudience": "pricing"`.

Removing a `delegation-revalidate` grant (a deployment change) turns the delegation off.

### Display price: Pricing to Customer Context, Catalog and Market Catalog

Off until an operator switches it on by name
([ADR-0035](../adr/0035-display-price-before-a-cart.md)), **after** a security review of the relay. A
`delegation-revalidate` entry without `sourceAudience`, including one already granted for
`commerce-customer-context`, never admits Pricing. Beside the list above:

- Pricing's module credential (`ONTOS_GATEWAY_MODULE_API_KEY`), Shell gateway URL and its entry in
  `ONTOS_GATEWAY_MODULE_BINDINGS`, updated every release;
- a published release that carries `commerce.pricing.decision.read`. A customer whose Retail binding
  was activated before it did has no Pricing customer role and gets no signed-in price until the
  binding is activated again; no operator backfill exists.

Removing an entry with `"sourceAudience": "pricing"` switches that relay off again and leaves the
other entries as they are. An older Shell does not know `sourceAudience` and does not start with it.

