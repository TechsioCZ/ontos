# Communications in the demo release

The shared host serves the module. Deployment alone does not enrol a Tenant, send mail or replay old events.
The module publishes no staff-search resource types. Read message history through its governed history operations.

## Cloudflare Email Service

The Messaging Adapter and the demo dispatcher use one transport, `@app/email-delivery/cloudflare`. It submits
once to the account's fixed Cloudflare API URL. A queued or delivered recipient and a message id prove acceptance,
not inbox delivery. A lost response, timeout, redirect, ambiguous status or inconsistent receipt leaves the attempt
unknown. Do not retry it or switch it to the other route. Cloudflare has no Resend idempotency key or webhook.

Configure the `communications` owner in `ONTOS_OWNER_SECRETS_JSON` **before** enabling any source:

- `ONTOS_COMMUNICATIONS_HANDOFF_CREDENTIALS`: the managed relay key for each enrolled Tenant.
- `ONTOS_COMMUNICATIONS_CONTENT_DIGEST_KEY`: a key and reference as in the
  [adapter configuration](../../docs/architecture/MESSAGING_ADAPTER.md#configuration-1638).
- `ONTOS_COMMUNICATIONS_PROVIDER_SENDERS`: one sender per Tenant. Set `provider` to `cloudflare`,
  `accountRef` and `apiKeyAccountRef` to the same 32-character lowercase hexadecimal Cloudflare account id,
  `apiKey` to the Email Sending token, `from` to a verified sender, and supply `tenantId`, `configurationRef`
  and `environment`. Do not supply `endpoint`. Sharing an account requires `sharedAccount` on every participating
  entry. Resend entries keep their existing endpoint and callback checks. The host's `CLOUDFLARE_EMAIL_ACCOUNT_ID`
  and `CLOUDFLARE_EMAIL_API_TOKEN` alone grant no Tenant permission to send.

## Cutover

1. Apply the owner and Portal Auth migrations. Activate Communications, Customer Context, Privacy and, for
   counterparty invitations, Party Registry. Follow the [enrolment and workload binding steps](../../docs/architecture/DEPLOYMENT.md#module-credentials-and-bindings)
   and verify all required principals and Privacy policies before routing mail. The host derives the internal API bases.
2. Counterparty invitations use only the Customer Context invitation relay. Configure `COMMERCE_INVITATION_PROOF_SEAL_KEY`,
   `ONTOS_COMMERCE_INVITATION_RELAY_CREDENTIALS`, `ONTOS_COMMERCE_INVITATION_COMPANY_NAMES` and
   `ONTOS_COMMERCE_INVITATION_CLAIM_LINK_TEMPLATES`. Configure the relevant Privacy owner's
   `ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS` and `ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES`.
3. Portal Auth verification, password reset and one-time codes stay on `DIRECT` until the relay is ready. Set
   `COMMERCE_PORTAL_AUTH_COMMUNICATION_RELAY_API_KEY` and switch the Customer Context owner's
   `COMMERCE_PORTAL_AUTH_EMAIL_ROUTE` to `COMMUNICATIONS` for the worker before the API, or together in the shared host.
   Never enable two senders for one issuance. To reverse, switch the API first and retain the relay key until committed
   requests drain. Never backfill from the dispatcher ledger.

Staff invitations are not counterparty invitations. Staff invitations, order updates, rent reminders, facility agenda
notifications and storefront inquiries still have only the dispatcher: none is a type in the Communications catalog.
