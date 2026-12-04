# Commerce Customer Context

The Commerce customer MicroVertical: customer profiles, counterparty access, purchasing policy, and
the Commerce Portal (authentication realm and enrollment).

## Optional deployment configuration

Two opt-in groups: the Commerce Portal authentication realm `COMMERCE_PORTAL_AUTH_*`
(`api/portal-auth/provider/config.ts`) and the Core identity transport `COMMERCE_CORE_IDENTITY_*`
(`api/portal-auth/provider/core-identity-client-config.ts`). Each file documents its variables.

A deployment that names none of a group's values never opted into it, and the vertical still serves
readiness and every business route: the corresponding routes answer a retryable `503` instead.
Naming only some of a group's values is a misconfiguration, not an opt-out, and is reported as one.
Enrollment needs both groups; a deployment that names only one keeps enrollment fail-closed.
The two groups rotate independently.
