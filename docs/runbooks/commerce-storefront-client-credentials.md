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
record on every token request and every exchange; only anonymous storefront searches (`search.list`, `search.full`,
`search.suggestions`) share one read per calling credential and client for up to five seconds, and read Commerce
Search with a *storefront search read* assertion that lives at most five seconds and is reused by the edge and
Search within that life ([ADR-0034](../adr/0034-commerce-storefront-api-edge.md#amendment-11-december-2026-the-storefront-search-read),
amended 11 December 2026). So a revoked credential or binding may keep serving reads for up to five seconds;
a change stops at the next request. Suspending or retiring the Storefront application stops searches at
the next request too. Every other read may still use the previous registration, its origin list included, for up to
five seconds; a change reads it every time. If Registry cannot answer, the token endpoint and every exchange
answer 503; a Principal Registry does not bind is refused as `unauthorized_client`. So is one that lacks an
active storefront-client workload. A Principal that **does** hold that workload while Registry refuses its binding
Read (the lookup workload, a Registry grant or the Registry release is missing or misconfigured) is a deployment
fault, not an unbound client: it answers 503, with the log record `StorefrontClientRegistryMisconfigured` (no
secret in it). Repeating [the command](#register-and-revoke-a-client) restores a missing lookup workload.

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
| `ONTOS_STOREFRONT_CLIENT_LIMITS` | Edge | optional JSON, default none | Read at start; an unusable value answers 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`. | In-flight limit and request rate of named Storefront Clients **on one instance**, replacing the two defaults above for those clients only. |
| `ONTOS_STOREFRONT_CURSOR_KEY` | Edge | **secret**, 32 random bytes in base64 | Replacing it invalidates only the Product list cursors already issued (at most 30 minutes old). Every instance needs the same value. Without a usable value the Product list answers 503. | none |
| `ONTOS_PURCHASING_CONTEXT_KEY` | Commerce Customer Context (and its worker, and the outbox worker host) | **secret**, 32 random bytes in base64 | See [ADR-0036](../adr/0036-display-price-before-a-cart.md); there is no default and no unsealed context. | none |
| `COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS` | Commerce Customer Context | JSON grants, not secret | Absent or unreadable grants nobody, so customer routes fail closed. Removing a grant stops that workload from verifying sessions after a restart. | none |
| `COMMERCE_PORTAL_AUTH_TRUSTED_TENANT_ID`, `COMMERCE_CORE_IDENTITY_BASE_URL`, `COMMERCE_TENANT_CREDENTIALS` | Commerce Customer Context | Tenant UUID, Shell API base, **secret** per-Tenant `coreIdentityApiKey` | Signed-in listing requires the [matching Shell `read` grant](./commerce-portal-auth-fresh-deploy.md#signed-in-retail-listing-preflight). | none |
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

  A missing or unusable entry answers 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE` on that route only; every
  other route keeps serving (a missing or unparsable value as a whole fails every route). `maxOwnerAttempts`
  must cover the owner calls of the selected operation, and for `products.list`, which repeats them while it fills a
  page, at least 49 (the registry call and 4 candidate pages of 12 calls). A smaller value answers that
  route 503 in the same way. An existing value with a smaller number must be raised **before or with** the release; a
  local `.env` keeps its old value until you change it. Set numbers from measurement; `pnpm env:local:ensure` writes local ones.

  The `deadlineMillis` of `products.list` also bounds its candidate scan: a further candidate page
  starts only if one lasting as long as the last would end within three quarters of it. The first
  page is never cut short and grows with `limit`, so set it to at least twice the measured time of a
  one-page `limit=50` request (50 Catalog-ready Products; locally about 2.5 times a default page), with
  headroom for concurrent visitors, otherwise requests time out. A short deadline also makes the
  declared 503 `PRODUCT_DATA_UNAVAILABLE`, which the list answers instead of a short page, more frequent.

  A release that adds routes needs their keys in this value **before or with** the release. The REST release
  (ADR-0037) adds `products.price` (at least 6 owner attempts), `products.availability` (5), the Content keys
  `contents.read`, `contents.list`, `contents.changes` (4 each), `contents.product-read` and
  `contents.variant-read` (6 each), `counterparty-invitation.revoke` (2) and
  `retail-payment-term-preference.clear` (3), and no longer reads `retail-change-resolution.resolve`,
  `counterparty-change-resolution.profile` and `counterparty-change-resolution.access`. `products.detail`
  needs only 3 now. A route without its key answers 503; no other route is affected.

  The payment term preference set and the invitation create and new delivery (8 December 2026) add
  `retail-payment-term-preference.set` (at least 3), `counterparty-invitation.create` and
  `counterparty-invitation.deliver` (2 each).

  Set `search.list` to **at least 3** owner attempts (Registry, Customer Context for a Retail selection,
  then Search), or **at least 8** to enable `retail.pricing: "one_unit"` (also two purchasing contexts,
  Pricing alternatives, renewed proof and Search). A budget of 3–7 still serves ordinary listings.
  `search.full` and `search.suggestions` need at least 2 each (Registry, Search) for Guests. A
  [business buyer](#business-buyer-search) on the `B2B` Channel needs **at least 3** on all three Search routes
  (Registry, Customer Context proof, Search); a route set to 2 keeps serving Guests and refuses buyers with
  `503 STOREFRONT_CONFIGURATION_UNAVAILABLE`, recorded as `configurationReason: buyer_owner_attempts` (a missing
  or unreadable route entry is recorded as `route_limits`). Their `maxBodyBytes` bounds the JSON question.
  [Signed-in Retail listings](#signed-in-retail-listing) and business buyers never share the Guest assertion or
  binding cache.

- `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT`: optional positive whole number, default `32`: the most
  requests one Storefront Client (one application of one Tenant, with all its Sellers) may have in
  flight **on one instance** of the edge. N instances admit up to N times as many together. A request
  over it answers 429 `REQUEST_LIMIT_EXCEEDED` with `Retry-After: 1` and calls no owner; the edge log
  then has `Commerce storefront client limit reached`, which tells it apart from other 429 answers.
  An absent value uses the default; `0` or any other unusable value answers every route 503
  `STOREFRONT_CONFIGURATION_UNAVAILABLE`, because the limit is client-wide.
  `zerops.yaml` does not declare it, so a deployment there runs on the default until the variable is
  set on the edge service. The default is not measured: size it from load measurement, together with
  the number of instances and the owners' capacity.

- `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT`: optional JSON `{ "requests": 300, "windowSeconds": 5 }`
  (the default; `requests` 1 to 1000000, `windowSeconds` 1 to 3600): how many requests one Storefront
  Client may send at once **to one instance**, got back evenly over the window. N instances admit up
  to N times the rate together. A request over it answers 429 `REQUEST_LIMIT_EXCEEDED` with
  `Retry-After` and calls no owner; the edge log then has
  `Commerce storefront client request rate reached`. An absent value uses the default; an unusable one
  answers every route 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`, because the limit is client-wide. `zerops.yaml` does not declare it, so a deployment there runs on the
  default until the variable is set on the edge service. The default is not measured.
  All visitors of a storefront share its allowance, and a revoked but unexpired token still spends it.
  Requests without a valid token are not counted; limit those at the ingress.

- `ONTOS_STOREFRONT_CLIENT_LIMITS`: optional JSON array
  `[{ "tenantId", "storefrontAppId", "inFlight", "requestRate": { "requests", "windowSeconds" } }]`: the
  in-flight limit and request rate of each named Storefront Client (the Tenant and application of its
  verified token), in place of `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT` and
  `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT` for that client only; every other client keeps those. The
  Search capacity job runs its dedicated client through such an entry, so the defaults of real shops are
  never raised for a measurement (`scripts/bench/search-foundation/seed.mts` prints the entry). An absent
  value names no client; an unusable one answers every route 503 `STOREFRONT_CONFIGURATION_UNAVAILABLE`.

- `ONTOS_STOREFRONT_CURSOR_KEY`: secret, 32 random bytes in base64 (`openssl rand -base64 32`), no
  default. It seals the anonymous Product list cursor. Set it before or with the release; without a
  usable value the Product list answers 503 and the other routes work. In Zerops it is a `migrator`
  secret that only the edge references. All instances need the same value. Replacing it only
  invalidates cursors already issued (at most 30 minutes old).

- `DATABASE_URL`: used only for the module-state gate.
- `ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL`: the Commerce Customer Context API base
  (`…/commerce-customer-context-api`) where the edge asks which customer session a presented cookie
  proves. Never taken from a request. Zerops generates it; without it every customer route answers 503.

## Sizing the limits

Every limit above ships as a local placeholder. On 2 December 2026 the relative cost of the routes was measured on a
developer laptop (method, commands and all numbers in
[RD-10](../../app/docs/evidence/1412/deployment-and-core-contracts.md#measured-on-a-laptop-2-december-2026-relative-cost-only)).
**These are measurements of relative cost, not production capacity and not an SLA.** The first deployment's operator
still owns the thresholds (RD-10 stays blocked on that deployment) and reruns the harness against its own stack. What
the laptop gives them:

- **Cost per route.** Uncontended, one request took about 840 ms (anonymous Product list, typical shop), 710 ms
  (detail), 360 ms (`context.read`), 290 ms (address add with `Idempotency-Key`) and 39 ms (token endpoint). A list of
  a shop that hides 110 of 120 Products took 3.3 s. Assortment (about 430 ms a call) and Customer Context (100 to 200
  ms) are the dearest owner calls; every other call took 40 to 60 ms.
- **The knee.** Every route reached its ceiling at about three requests in flight; more in flight only raised the
  latency in proportion (the list answered in 9.6 s at 32 in flight). Set `ONTOS_STOREFRONT_MAX_IN_FLIGHT_PER_CLIENT` to
  two to three times the knee you measure, not to a number that merely looks generous; the laptop's suggestion is 8, the
  shipped default is 32.
- **Rate.** `ONTOS_STOREFRONT_REQUEST_RATE_PER_CLIENT` should be about 1.5 times the highest per-second ceiling of any
  route (laptop: 10.5 per second, so 80 per 5 s; the shipped 300 per 5 s never bound). The in-flight limit is the one
  that protects the owners.
- **Deadlines.** `deadlineMillis` of a route should be at least twice its p99 at the in-flight limit you chose (laptop
  at 8 in flight: list 2.8 s, detail 2.2 s, context and address change 1.1 s). The shipped 10 s is generous, not unsafe.
  A scan-heavy list (110 hidden of 120) took 12.8 s at 8 in flight, so such a shop gets shorter pages, not errors.
- **Bodies.** The largest change body the contracts allow (an address with six 300-character fields written as `\u`
  escapes) is about 11 KB: keep `maxBodyBytes` at 16384. A token request is under 100 bytes; 512 suffices for
  `ONTOS_STOREFRONT_TOKEN_LIMITS.maxBodyBytes`.
- **Token limits.** The token endpoint served 52 requests per second at saturation (3100 per 60 s) and a token lives
  300 s. `requestsTotal` should stay under half of the ceiling you measure for the window; 600 per 60 s does on the
  laptop.
- **PostgreSQL connections: size them first.** The owners' pools grew to 105 connections at 32 Product lists in flight
  (about 20 idle plus 2.6 per request in flight) and did not shrink: with the default `max_connections` of 100 the
  shipped in-flight limit made lists answer 503 `ASSORTMENT_VERIFICATION_UNAVAILABLE`, `PRODUCT_DATA_UNAVAILABLE` or
  `AUTHORIZATION_UNAVAILABLE`, and later cheap reads too. Provision `max_connections` for about 20 + 2.6 × (in-flight
  limit × clients × edge instances), plus the other applications on the server.
- **Staff writes on Variants.** The anonymous reads take shared locks on a Product's Variants with `NOWAIT`. While a
  staff write holds a Variant row of a visible Product the lists that meet it answer 503 `PRODUCT_DATA_UNAVAILABLE`
  (23 % of lists at 8 in flight for a write that commits at once, 85 % for one that holds the row 150 ms), and the write
  waits for the lists' shared locks (p99 from 10 ms to 0.1 to 1.8 s at 8 to 32 lists in flight). Schedule bulk Variant
  writes away from storefront peaks, or lower the in-flight limit while they run.

## Anonymous Product routes

`GET /storefront/v1/products`, `/products/{productId}` and its Variant price and availability need, besides the
edge values above:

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
   Without an applicable rule both routes answer 503. How rules are published is outside D24
   ([above](#visibility-rules)).

## Availability of a Variant

`GET /storefront/v1/products/{productId}/variants/{variantId}/availability` asks Availability about the stated
`quantity` and `unitId`
([design](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#availability-of-a-variant)).
Set these **before or with** the release:

1. **Route limit.** `products.availability` in `ONTOS_STOREFRONT_ROUTE_LIMITS` needs `maxOwnerAttempts` of
   at least 5. A smaller value answers that route 503.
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

An amount is answered only while Pricing holds a Current decision for a Catalog meaning that states a
validity, which for a plain Variant is Catalog's 5 to 10 minute lease, a rule the Catalog owner has not yet
reviewed ([Catalog's validity lease](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#catalogs-validity-lease)).
`GET /storefront/v1/products/{productId}/variants/{variantId}/price` prices an anonymous visitor, and
`GET /storefront/v1/retail-profiles/{profileId}/products/{productId}/variants/{variantId}/price` a signed-in Retail
customer ([design](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#price)). Set these
**before or with** the release:

1. **Route limits.** `products.price` needs `maxOwnerAttempts` of at least 6, and
   `retail-product-price.read` at least 7 with a 10000 deadline. A
   missing key or a smaller number answers that route 503.
2. **Modules active** for the Tenant: `commerce.pricing`, `commerce.customer-context`,
   `commerce.market-catalog` and `commerce.catalog`. Pricing's database migrations are applied.
3. **Pricing's module binding.** Pricing calls Customer Context, Catalog, Market Catalog and Promotion (when installed) while it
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

## Visibility rules

Staff administration of visibility rules is not part of D24 and is not published by this release (the
product owner moved it out; the work is kept on the local branch `d24/assortment-policy-routines`).
The Rule and Binding Actions are the ones `main` already has: they write the Assortment policy tables
directly and no storefront document describes them. Visibility policy for a Tenant is therefore
provisioned by the owner, not by this runbook.

## Deployment configuration (signed-in customer routes)

Guest requests need none of this. Customer routes and `search.list` with `retail` need all of it.

1. **Commerce Portal realm** on Customer Context: see
   [portal-auth fresh deployment](./commerce-portal-auth-fresh-deploy.md). `zerops.yaml` does not
   set the three realm admission keys.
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

Set `products.detail`, `contents.read` and `contents.list` in `ONTOS_STOREFRONT_ROUTE_LIMITS`
to 51 owner attempts each for up to eight alternatives. The minimum is 12 for product details and 11 for each content operation. Allow 2 for `context.read`, 50 for `products.list` and 8 each
for `contents.product-read` and `contents.variant-read`.
Remove the former host lookup, address lookup and guest issuance limits. The scoped Content positions (`contentScope=CHANNEL|STOREFRONT`) are keyed by
`ONTOS_STOREFRONT_CURSOR_KEY`: rotating it makes every scoped position a storefront holds refused, and the storefront
restarts its Content feed from `0`. Publishing Content for a Channel or Storefront also needs the staff capability
`commerce.storefront-registry.storefront-application.read-current` for the publisher, because Content confirms the
Storefront through the Registry when a selection changes.

The payment term routes need `payment.term-catalog` in the release and active in the Tenant: the edge
asks its Current catalog read as the storefront workload to name the held terms. Their route limit
keys begin with `retail-payment-terms.` and
`counterparty-payment-terms.`; they replace the earlier unmounted `retail-profile.payment-terms.read`
and `counterparty.payment-terms.read` keys, so add them **before or with** the release. A terms read
makes up to three owner calls.

### Business buyer search

On the `B2B` Channel, `product-searches`, `searches` and `search-suggestions` answer only a signed-in
representative searching for one company: `b2b: { counterpartyId, marketId }` and `Ontos-Customer-Session`
on every page. The edge asks Customer Context for a discovery proof under the representative's own session;
Commerce Search serves only that company's index. No prices.

1. **Preflight.** In `ONTOS_STOREFRONT_ROUTE_LIMITS`, set `maxOwnerAttempts` ≥ 3 for `search.list`,
   `search.full` and `search.suggestions`; 2 gives buyers `503 STOREFRONT_CONFIGURATION_UNAVAILABLE`
   (`configurationReason: buyer_owner_attempts` in the request record) and still serves Guests. The Storefront
   application must allow the `B2B` Channel. Keep the Storefront Client's `gateway-context` grant targeting
   `commerce-customer-context`, as for [Retail](#signed-in-retail-listing).
2. **Check access.** Core applies the template of `commerce.customer-context.counterparty-customer`
   (Zástupce odběratele) only when it creates the Tenant's Role, so **an existing Counterparty Role gains
   `commerce.customer-context.issue-storefront-discovery-proof.read` only by adoption**. Adopt the pending item
   in **Novinky** (`/{lang}/access/changes`) for that Counterparty Role alone, or use the **Role** editor
   (`/{lang}/access/roles`), exactly as for the Retail Role above: one added `run` / `all` cell, the affected
   holders, no other change; then check a holder in **Proč?**. Without it every buyer is refused
   `403 PROFILE_ACCESS_DENIED`.
3. **Check the grants.** Each company needs an ACTIVE Counterparty purchasing profile, not under
   reconciliation, and each representative an ACTIVE `counterparty.profile.read` grant for that company,
   Counterparty-wide or for this storefront; Market restrictions must admit the requested Market. That is what
   enrols the company for Search's company index and what Customer Context checks on every request; a missing
   grant is `403 PROFILE_ACCESS_DENIED`.
4. **Verify** from the backend with `Ontos-Channel: B2B`: company A's representative finds a Product only A may
   see on all three routes, company B's representative and a B2C Guest do not, and a revoked grant answers
   `403 PROFILE_ACCESS_DENIED` on the next request.

### Signed-in Retail listing

Only `POST /storefront/v1/product-searches` (`search.list`, B2C) accepts `retail`. This is a public
Product listing only: no private visibility. Prices require explicit opt-in and separate customer
permissions. On B2C, Full Search and suggestions remain Guest-only; a company's search on B2B is
[below](#business-buyer-search).

1. **Preflight.** In `ONTOS_STOREFRONT_ROUTE_LIMITS`, check `maxOwnerAttempts` ≥ 3 for `search.list`
   **even for Guest**; 2 gives `503 STOREFRONT_CONFIGURATION_UNAVAILABLE`. Keep the Storefront
   Client's `gateway-context` grant targeting `commerce-customer-context` above. Separately verify
   [CCC's trusted Tenant, Core identity key and namespace `read` grant](./commerce-portal-auth-fresh-deploy.md#signed-in-retail-listing-preflight).
   Search receives the storefront workload and a fresh proof, not the customer session; it needs
   no customer `gateway-context` or `delegation-revalidate` grant.
2. **Check access.** Verify the published catalog includes
   `commerce.customer-context.issue-storefront-discovery-proof.read`. Core applies the template for
   `commerce.customer-context.retail-customer` (Zákazník e-shopu) only when creating the Tenant's Role.
   **An existing Retail Role gains no new access automatically**, even on a new binding. If the cell
   is missing, an authorized administrator can adopt the pending item in **Novinky** (`/{lang}/access/changes`)
   only for that Retail Role. Deselect every other Role. If the item is absent or cannot target just
   that Role, use the **Role** editor (`/{lang}/access/roles`) with edit authority instead. In either
   preview verify exactly one added `run` / `all` cell for this capability, the affected holders and
   no other changes. Confirm only that diff. Check the new revision and an existing holder's effective
   access in **Proč?**.
3. **Check the data.** Use an active Retail profile with the customer's active binding and current
   `retail.profile.read`, a permitted Market and the matching seller and Storefront. Check the full Catalog receipt (one complete page of
   1–30 observed Products, including those not indexed) and the serving generation’s exact indexed inventory.
   Signed-in Assortment must prove public inclusion or exclusion for each observed Product. Every approved
   Product must be indexed. Only approved IDs enter facets, matching, typo correction, ordering and pagination;
   `[]` is valid only when all exclusions are proven. Missing inventory or evidence, an unindexed approval or
   changed approval at release gives `503 SEARCH_UNAVAILABLE`. Reducing `limit` cannot fix it.
4. **Verify two pages** from the backend. Use a query matching two Products, `limit: 1`, the client
   Bearer token, `Ontos-Channel: B2C`, the live portal cookie in `Ontos-Customer-Session` and
   `retail: { retailProfileId, marketId }` in the JSON question. Repeat with `nextCursor` as `cursor`,
   keeping the session, locale and selectors. Expect `200` and a fresh proof internally on each page.
   A session header alone selects Guest.
5. **Verify refusals.** Keep `retail` but omit the session on continuation: expect
   `401 CUSTOMER_SESSION_REQUIRED`. An invalid session gives `401 CUSTOMER_SESSION_INVALID`; denial
   at proof issuance gives `403 PROFILE_ACCESS_DENIED`. An unavailable proof issuer gives
   `503 CUSTOMER_DATA_UNAVAILABLE`. Never retry as Guest or treat a failed check as an empty result.
   On `409 SEARCH_RESTART_REQUIRED`, restart signed in without the cursor.
6. **Optional one-unit prices.** Check the [display price prerequisites](#display-price) for modules,
   purchasing contexts, data and the Pricing relay. For listings the customer needs
   `commerce.customer-context.customer-purchasing-context.read` and the separate
   `commerce.pricing.customer-alternatives` role (`commerce.pricing.alternatives.read`), not the single
   decision role. Customer Context grants that role for the active binding and `retail.profile.read`
   grant revision, and revokes that source when either ends. Check existing holders explicitly: adopting
   discovery access or replaying an existing activation does not backfill this role. If missing, an authorized
   operator must regrant `retail.profile.read` for the intended binding or activate a new binding with that
   permission. Verify effective access before testing. With `maxOwnerAttempts` ≥ 8, add `pricing: "one_unit"`
   inside `retail` without a cursor. Choose a complete result of 1–24 Products and at most 30 selections
   with Current prices. Verify the pre-tax display amounts against each exact Variant, package and Unit.
   Never retry a refusal as Guest or interpret a missing amount as zero.

### Cart: the customer's own first hop at four owners

A signed-in Cart request (read, checkout entry and every change) asks Assortment, Availability, Pricing and TAX once each
for an admission of the candidate (`admit-purchase-candidate`, E29 Q2) with a fresh credential of **the customer**, issued
from the same verified Customer Session for that owner's audience. The owner records who asked about which candidate and
context for 300 seconds and relays nothing; its fact-finding Read then answers the storefront workload only for a customer it
admitted itself. A Guest makes none of these calls.

The Shell issues that credential only on the storefront's own `gateway-context` entry for the owner's audience, so the
operator adds one entry per audience next to those of Customer Context and the Cart:

| `targetAudience` | Why                                                 |
| ---------------- | --------------------------------------------------- |
| `assortment`     | the customer's admission of the candidate           |
| `availability`   | the customer's admission of the candidate           |
| `pricing`        | the customer's admission of the candidate           |
| `tax`            | the customer's admission of the candidate           |

Each entry has the shape of the Customer Context entry above, with that audience as `targetAudience`. **No
`delegation-revalidate` entry belongs to these four:** the customer's credential is never relayed from the edge to a second
module, so the Shell refuses a relay of it toward Customer Context or any other owner. Without an entry the Cart answers the
owner's refusal as an unavailable owner and changes nothing. Beside the entries, each of the four owners registers the
Commerce portal namespace for its own audience in its release, and the signed-in routes of the Cart each allow four more
`maxOwnerAttempts` than before (for example `cart-changes.add` 81 and `carts.read` 79 at the minimum; `app/.env.example` states every key).

### Repeated changes

A change that got no answer is repeated with the same `Idempotency-Key`; before each saved address and
Counterparty access change the edge asks Customer Context what it recorded under that key
([design](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#repeating-a-change)). Customer Context answers
from one governed Read, opened by one capability of a portal role:

| Capability                                              | Portal roles that hold it                                                                      |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `commerce.customer-context.customer-change-commit.read` | `commerce.customer-context.retail-customer`, `commerce.customer-context.counterparty-customer` |

The published release must carry it. A Tenant that already has one of these portal roles keeps it
as it is, so adopt the new capability into that role, as above; until then every saved address and access change
answers `ACTION_PERMISSION_DENIED` to that Tenant's customers. No new delegation grant, workload binding or
module credential is needed.

### Content routes

The five Content routes read published Content as the storefront workload, for the Tenant only. They need the
`commerce.content` module active for the Tenant with its migrations applied, the storefront Principal's
`commerce.storefront-client` binding, which Content admits as the anonymous Product owners do (no grant or
membership), and Content's own deployment configuration. The Product and Variant routes and every text that names a Product also ask Assortment and Catalog, as
the anonymous Product routes do.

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

Registry does not read Core's Principals or Legal Entities, so it cannot check that the `--legal-entity-ids` belong
to the Tenant: it records the ids as the operator names them. The Principal is checked by Core before anything is
recorded, as above; a Legal Entity that is not an active company of the Tenant is refused at the token endpoint and
on every exchange (`unauthorized_client`), never accepted. Check the ids before registering.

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

## Grant and revoke Registry address reads

Use a separate service principal for Search and for Channel Publication in each Tenant.
Each needs an active API key and the Core workload `commerce.storefront-registry.address-reader`.
This checkout has no supported service-workload enrollment command. If the binding is missing,
stop and request enrollment from the Core identity owner. The acceptance fixture creates test
identities directly and is unsuitable for deployment. Never substitute a Storefront Client key.

1. Confirm the application and principal belong to the same Tenant. Use distinct principal
   UUIDs for Search and Publication. Record the approved host and path prefix pairs under
   `routing.siteScopes` for Publication.
2. With the `commerce.storefront-registry.storefront-reader.manage` capability, invoke the
   Registry `manage-storefront-reader` Action with a fresh idempotency key. Supply
   `application` (tenantId, storefrontAppId, storefrontApplicationId), `readerPrincipalId`,
   `purpose` (`SEARCH` or `PUBLICATION`), `operation` (`GRANT`), `reason` and `expectedRevision`.
   Use zero for the first grant. Retain the returned revision separately for each application
   and purpose. Revoke the active grant before replacing its principal.
3. After commit, obtain a fresh Registry assertion through Shell.
   Follow the [Registry read contract](../../app/docs/architecture/STOREFRONT_ADDRESS_CONSUMER_API.md).
   Confirm Search can read `LINKS` but cannot read inventory. Confirm Publication sees only
   approved current areas in `PROFILE`. Test denial for an unrelated application and an
   unapproved inventory prefix. Never log keys, assertions or private inventory.
4. To withdraw access, use the same Action with `REVOKE`, the current principal, the last
   returned revision and a new idempotency key. Verify immediate denial with a fresh assertion.
   Retain the invocation ID, revision and audit record. For a compromised key, also have the
   identity owner revoke the credential. Revoking one application grant leaves others intact.

## Allow the browser origins of a storefront

Which `Origin` values the Storefront API accepts for an application is part of its Storefront Registry registration
([ADR-0039](../adr/0039-storefront-access-is-allowlisted-by-registry-registration.md), still proposed), not
deployment configuration. A browser never calls the API itself: it calls the storefront's own backend, which holds
the client secret and the access token. A backend that sends no `Origin` needs no origin listed. One that forwards
the shopper's `Origin`, as the customer enrollment requires, needs the shopper-facing origin listed. A listed origin
grants nothing else and is no reason to hand a token to a browser. Read the current revision with the
`storefront-applications` read, then state the whole new set with `revise-storefront-application` against that
revision (the MCP connection of the Tenant exposes both; in approval mode the change is a proposal a person
approves in Shell). Each origin is exactly what a browser sends, `https://host[:port]` without a path or a
trailing slash; at most 20.

Verify the actual request from the storefront backend or an operator host: a valid `OPTIONS` preflight returns
`204` for any well-formed origin and does not check the session or registration. A valid `GET /storefront/v1/markets`
with a listed `Origin` answers `200` with `Access-Control-Allow-Origin`; with `Origin: https://evil.example` it answers `403`
`ORIGIN_NOT_ALLOWED` without CORS headers. The Commerce Portal realm still checks its own
`COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS`, so a new shopper origin goes on both lists.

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
  Shell reads the client's binding from the Registry on every token request and exchange, but does not ask it whether
  the application is current or which Channels it allows, so the token endpoint still issues tokens, and a delegated second
  hop for a signed-in customer is not refused for this reason within the source assertion's window.

Setting `commerce.storefront-api` to `read_only` or `deprecated` does not stop a client: tokens are
still issued and reads served, while the edge refuses changes.

[Revoking the client](#register-and-revoke-a-client) ends it for good: a new client is a new Principal. It does
not return the key to direct API use.

For a leaked secret, revoke the key first, then rotate.

## Delegating a signed-in customer between owners

Off by default ([ADR-0035](../adr/0035-delegation-for-signed-in-shop-customers.md)). Its published uses
are the signed-in customer's [display price](#display-price-pricing-to-customer-context-catalog-and-market-catalog),
a Retail [payment term preference](#payment-term-preference-customer-context-to-payment-term-catalog), a
Counterparty [invitation's contact](#invitation-contact-customer-context-to-party-registry) and a Retail
customer's [own Consent](#own-consent-privacy-to-customer-context). Pricing's relay needs the security review named in
the ADR before it is switched on. The other three pairs were signed off by the Product Owner on 8 December 2026 (chat
approval in the implementing session; a Product Owner sign-off, not an independent security audit), so the operator's
grant is their only switch. Each pair is switched on by itself: a
`delegation-revalidate` entry admits only the source module it names in `sourceAudience`, and an entry that
names no source admits no relay. Each Tenant then needs all of the following; each missing part fails closed.

1. **A revalidation Principal:** a new service Principal with one managed API key. It exists only for
   this: give it no workload binding, role or other grant, and never enrol its key as a module
   credential. Nobody needs to keep the key secret value. Disabling the key stops the Tenant's
   delegations.
2. **Shell,** in `ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT.grants`, one entry for each pair the
   Tenant switches on, naming its source module and its destination:

   ```json
   {
     "operation": "delegation-revalidate",
     "receivingAudience": "<the deployment's providerEndpointAudience>",
     "sourceAudience": "<source module>",
     "targetAudience": "<destination>",
     "targetAuthenticationNamespaceId": "ontos.commerce.portal.better-auth.v1",
     "tenantId": "<tenant id>",
     "workloadAuthenticationNamespaceId": "ontos.staff.better-auth.v1",
     "workloadPrincipalId": "<revalidation Principal id>"
   }
   ```

3. **Customer Context,** one entry of `COMMERCE_PORTAL_VERIFICATION_WORKLOAD_GRANTS.grants` for the
   same Principal, so the realm answers it.
4. The storefront's own `gateway-context` entry with `"targetAudience"` the source module.

Removing a `delegation-revalidate` grant (a deployment change) turns that pair off. An entry left from an
earlier release without `sourceAudience` admits nothing: replace it with one that names its source, or
remove it.

### Display price: Pricing to Customer Context, Catalog and Market Catalog

Off until an operator switches it on by name
([ADR-0036](../adr/0036-display-price-before-a-cart.md)), **after** a security review of the relay: one
entry for each required destination (`commerce-customer-context`, `catalog`, `commerce-market-catalog`,
`promotion` when installed), each with `"sourceAudience": "pricing"`, and the storefront's `gateway-context`
entry for `pricing`. The separate Promotion pair was retained by the Product Owner on 19 December 2026 but is
**not security-signed-off**. Do not add its grant until the conditions in
[ADR-0035](../adr/0035-delegation-for-signed-in-shop-customers.md#amendment-19-december-2026-pricing-to-promotion)
are satisfied and the named security review is recorded. Do not enable a broader relay for Cart. A
`delegation-revalidate` entry without `sourceAudience`, including one already granted for
`commerce-customer-context`, never admits Pricing. Beside the list above:

- Pricing's module credential (`ONTOS_GATEWAY_MODULE_API_KEY`), Shell gateway URL and its entry in
  `ONTOS_GATEWAY_MODULE_BINDINGS`, updated every release;
- a published release that carries `commerce.pricing.decision.read`. A customer whose Retail binding
  was activated before it did has no Pricing customer role and gets no signed-in price until the
  binding is activated again; no operator backfill exists.

Removing an entry with `"sourceAudience": "pricing"` switches that relay off again and leaves the
other entries as they are. An older Shell does not know `sourceAudience` and does not start with it.

### Payment term preference: Customer Context to Payment Term Catalog

Restored on 8 December 2026 (ADR-0035 amendment) for `PUT retail-profiles/{profileId}/payment-term-preference`; off
until an operator grants it; the pair was signed off by the Product Owner on 8 December 2026 (chat approval in the implementing session; a Product Owner sign-off, not an independent security audit). Beside the list above, with the same
revalidation Principal and its Customer Context realm entry:

- one `delegation-revalidate` entry with `"targetAudience": "payment-term-catalog"` and
  `"sourceAudience": "commerce-customer-context"` (an entry naming no source, or Pricing, never admits Customer
  Context);
- the storefront's `gateway-context` entry with `"targetAudience": "commerce-customer-context"`, which every
  signed-in route already needs;
- Customer Context's module credential and its entry in `ONTOS_GATEWAY_MODULE_BINDINGS`, as for any of its calls.

Without the entry the set answers the owner's refusal and changes nothing; the read and the clear are not affected.
Removing the entry switches the relay off again.

### Invitation contact: Customer Context to Party Registry

Off until an operator switches it on by name (ADR-0035,
[amendment of 8 December 2026](../adr/0035-delegation-for-signed-in-shop-customers.md#amendment-8-december-2026-customer-context-to-party-registry-for-an-invitations-contact)),
and signed off by the Product Owner on 8 December 2026 (chat approval in the implementing session; a Product Owner sign-off, not an independent security audit). It serves the storefront's invitation create and new delivery
(`POST …/counterparties/{counterpartyId}/invitations` and `…/invitations/{invitationId}/deliveries`):
Customer Context asks Party Registry, as the inviting customer, whether the named e-mail contact belongs to
the Counterparty's company. Beside the list above:

- one `delegation-revalidate` entry with `"sourceAudience": "commerce-customer-context"` and
  `"targetAudience": "party-registry"`; an entry for `party-registry` that names no source, or another
  source, never admits it;
- the storefront's `gateway-context` entry for `commerce-customer-context`, which every signed-in route
  already needs;
- Customer Context's `COMMERCE_INVITATION_PROOF_SEAL_KEY`.

Without the entry the Shell refuses the relay, Customer Context cannot ask Party Registry, and a create
or a new delivery answers `503` `ACTION_SERVICE_UNAVAILABLE`. Removing the entry switches the relay off
again and leaves Pricing's entries as they are.

### Cart: a signed-in customer's Voucher choice at Promotion (default off)

A signed-in customer's typed Voucher Code, and any Voucher choice a signed-in Cart holds, is refused (403
`ACTION_PERMISSION_DENIED`) before any owner is asked unless the operator switched it on. It is off until the owner and security
review of Promotion's three admissions (the customer's own `admit-purchase-candidate`, the storefront workload's
`confirm-voucher-choices` and the narrowed `verify-promotion-proof`) is recorded on the issue. To switch it on, in this order:

1. The storefront's own `gateway-context` entry with `"targetAudience": "promotion"`, beside the entries above (Promotion is
   installed beside Pricing; its module credential and entry in `ONTOS_GATEWAY_MODULE_BINDINGS` are those it already needs to
   ask Customer Context to verify a purchase-purpose context). The one entry serves the storefront workload's credential and the
   customer's own, as for the four owners above. **No `delegation-revalidate` entry belongs to it:** the customer's credential is
   never relayed from the edge to a second module, and the Pricing to Promotion entry (`"sourceAudience": "pricing"`) is not
   used for a Voucher and is not widened.
2. The capability `commerce.promotion.admit-purchase-candidate.read` granted to the shop customers who may use a Voucher, the
   customer's own first hop; without it Promotion answers 403 `deny.insufficient_grant`, stores nothing and the Cart refuses.
3. `ONTOS_STOREFRONT_SIGNED_IN_VOUCHERS=true` on the edge (see [Deployment](../../app/docs/architecture/DEPLOYMENT.md)), and the
   route limits raised as stated there.

Removing the switch (or the entry, or the capability) returns the refusal at once and changes nothing already held. A Guest is
not affected by any of the three. Until the monetary basis a Voucher needs has an owner (the B2C GROSS basis and the B2B basis
facts), Promotion answers a held Voucher with the class `PROMOTION_BASIS_MISSING`, which is not an outage.

### Own Consent: Privacy to Customer Context

Off until an operator switches it on by name (ADR-0035,
[amendment of 8 December 2026](../adr/0035-delegation-for-signed-in-shop-customers.md#amendment-8-december-2026-privacy-to-customer-context)),
and signed off by the Product Owner on 8 December 2026 (chat approval in the implementing session; a Product Owner sign-off, not an independent security audit). It serves the storefront's own Consent routes
(`GET retail-profiles/{profileId}/consents` and `PUT …/consents/{consentId}`): Privacy asks Customer Context, as the
signed-in customer, for their own Retail binding to the profile and its `retail.consent.manage` permission. Beside
the list above:

- one `delegation-revalidate` entry with `"sourceAudience": "privacy"` and
  `"targetAudience": "commerce-customer-context"`; an entry for `commerce-customer-context` that names no source, or
  Pricing, never admits Privacy;
- the storefront's `gateway-context` entry with `"targetAudience": "privacy"`;
- Privacy's module credential (`ONTOS_GATEWAY_MODULE_API_KEY`) and its entry in `ONTOS_GATEWAY_MODULE_BINDINGS`;
- a published release that carries Privacy's portal role `privacy.core.consent-subject`. A Retail binding activated
  before that has no role until an operator holding `commerce.customer-context.consent-portal-roles.assign` runs
  Customer Context's `commerce.customer-context.assign-consent-portal-roles` page by page
  ([rollout](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#own-marketing-consent)).

On STABLE and DEV the release switches this pair on for the AKROS tenant only: `ops/zerops-stable/gha-bootstrap.mjs`
creates the revalidation Principal `commerce-consent-relay` with one key (its value is discarded) and writes both entries.
To switch it off, disable or revoke that key: the Shell refuses the relay at once, and the next release removes the
entries and issues no new key. To switch it on again, issue the Principal a key and release.

Without the entry the Shell refuses the relay, Privacy cannot confirm the customer's binding, and both routes refuse
and change nothing. Removing the entry switches the relay off again and leaves the other entries as they are.
