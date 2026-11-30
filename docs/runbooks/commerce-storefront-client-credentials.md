# Runbook: Storefront Client credentials

Owner: `app/apps/shell-super-app`. Design:
[Commerce Storefront API](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#storefront-client-identity).

A human operator performs every step, never an agent. The secret goes only to the storefront
backend's secret store. Never put it, or an access token, in a ticket, chat, log, URL or browser
bundle.

A Storefront Client is one `service` Principal of one Tenant for one Storefront Application.
`client_id` is the Principal ID and `client_secret` is its managed API key. Never share one client
between applications or Tenants.

## Deployment configuration (Shell)

Both values are required. In Zerops they are `migrator` service variables that only `shellsuperapp`
references; `pnpm env:local:ensure` writes local defaults.

- `ONTOS_STOREFRONT_CLIENT_BINDINGS`: JSON array, `[]` when no client is enrolled.

  ```json
  [
    {
      "tenantId": "<tenant uuid>",
      "principalId": "<service principal uuid>",
      "storefrontAppId": "<Storefront Registry application id>",
      "sellingLegalEntityIds": ["<legal entity uuid>"]
    }
  ]
  ```

  Identifiers are lower-case. One Principal appears once, and one application of a Tenant has one
  client. An unknown member or a malformed value makes the token endpoint and every token exchange
  unavailable (503).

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
   Without an applicable rule both routes answer 503.

   **Open gap, also on `main`.** Staff cannot create, replace, end or retire these rules in a
   deployment: the policy Actions have no database write path for the runtime role, and Assortment's
   own owner Current check answers unavailable (`action_permission_check_failed`). Until both are
   resolved a deployment has no supported way to publish or revoke them
   ([design](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#anonymous-assortment-visibility)).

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
   without it every customer request answers `PROFILE_ACCESS_DENIED`. Registration has the same
   operator gap as the storefront workload (below).

The customer's own data is not configuration: an Active Principal Auth Binding of its portal subject
in the Tenant (`provider` `better-auth`) and a Retail Portal Profile Binding, which also gives it its
portal role in the selling company.

A Tenant keeps the Retail portal role it already has: a release never rewrites it. In such a Tenant,
adopt the new capabilities into that role
([Authorization](../../app/docs/architecture/AUTHORIZATION.md#rules-for-module-authors)), here
`commerce.customer-context.portal-access-subjects.read` (`GET /storefront/v1/me`) and
`commerce.customer-context.retail-consent-binding.read`. Until then `/me` answers
`PROFILE_ACCESS_DENIED` to that Tenant's customers.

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
every Principal the query above lists, whether or not it is still in
`ONTOS_STOREFRONT_CLIENT_BINDINGS`:

1. `POST /shell-super-app-api/auth/identity/api-keys/managed/list` for the Principal.
2. Revoke each key with `POST /shell-super-app-api/auth/identity/api-keys/managed/status`.
3. List again: every binding is `revoked` and none shows `cleanupPending: true`.

Roll back only then. After rolling forward again, issue new keys.

## Provision a client

1. In the Tenant, run `core.identity.create-non-human-principal`
   (`POST /shell-super-app-api/auth/identity/principals`) with `kind: service`. Record the
   Principal ID: this is `client_id`.
2. Register the Core workload binding `commerce.storefront-client` for that Principal **before**
   issuing a key. From then on the Principal's keys are accepted only by the token endpoint, even
   if the binding is later revoked. Stage registers it through the `workloads` entry of the stage
   accounts file. There is no operator API for this binding elsewhere; a deployment without such a
   path cannot enrol a client.
3. Issue a managed API key (`POST /shell-super-app-api/auth/identity/api-keys/managed`). The
   response carries the secret once. Confirm `cleanupPending: false`.
4. Add the entry to `ONTOS_STOREFRONT_CLIENT_BINDINGS` and deploy Shell.
5. Activate the module `commerce.storefront-api` for the Tenant and register the application and
   its Channels in Storefront Registry. For Product browsing also complete
   [the anonymous Product routes](#anonymous-product-routes).
6. For customer (protected) operations, also complete
   [the signed-in customer configuration](#deployment-configuration-signed-in-customer-routes).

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
2. Rotation is **not complete** while the response or a status read
   (`POST /shell-super-app-api/auth/identity/api-keys/managed/list`) shows `cleanupPending: true`
   or the old binding is not `revoked`. Until then the old secret may still obtain tokens. Repeat
   the revocation of the old binding
   (`POST /shell-super-app-api/auth/identity/api-keys/managed/status`) and read the status again.
3. Confirm with the verify call that the old secret now answers `401 invalid_client` and the new one
   issues a token.

A token obtained with a replaced secret stops at its next exchange once the old binding is revoked.

## Revoke or suspend

Each of these stops the next request, including requests with an unexpired token:

- revoke the managed API key (one credential);
- disable the Principal (`POST /shell-super-app-api/auth/identity/principal-status`; the client);
- deactivate `commerce.storefront-api` for the Tenant;
- suspend the application or withdraw a Channel in Storefront Registry. The edge enforces this;
  Shell does not ask the Registry, so the token endpoint still issues tokens.

Revoking the `commerce.storefront-client` workload binding would also stop the client, but there is
**no operator path** to do it. Revoke the key or disable the Principal instead.

Removing the binding entry also stops the client, but only after a deployment. It does not return
the key to direct API use.

For a leaked secret, revoke the key first, then rotate.
