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

  A missing or incomplete value answers every route 503. `maxOwnerAttempts` is at least the route's
  declared owner calls. Set numbers from measurement; `pnpm env:local:ensure` writes local ones.

- `DATABASE_URL`: used only for the module-state gate.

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
   its Channels in Storefront Registry.
6. For customer (protected) operations, also add the storefront Principal's per-Tenant
   `gateway-context` grant to the Shell external identity configuration and to Commerce
   verification.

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
