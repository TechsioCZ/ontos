# Czech ARES evidence lookup by IČO

> [!IMPORTANT] This document owns the ARES provider protocol, normalized evidence, and adapter resilience. Party identity, matching, correction, and canonical writes follow [Party Registry](../architecture/PARTY_REGISTRY.md). ARES never writes Party state directly.

## Ownership

ARES is an External Evidence Provider. It can supply observations about a Czech economic subject, but it is not the System of Record for an OntOS Party.

The `party.registry` MicroVertical owns Party Matching and Party Create decisions, accepted `ICO` and `CZ_DIC` Official Identifier, name and registered-address assertions, and conflict, confirmation, and Party Correction decisions. The owner-local Direct Provider Adapter (`verticals/party-registry/src/integrations/ares/`) owns the provider protocol and its translation into bounded evidence.

Connector Registry owns a provider-issued record correlation when OntOS must retain one. ARES record identifiers are not Party Official Identifiers merely because they are stable at the provider.

## Evidence and authority

A provider field's presence in the response does not authorize Party Registry to apply it. The Party contract owns the allowlist and fact-specific authority policy.

A cache changes transport cost, not fact authority. Cached evidence remains external evidence with its original `observedAt` and must pass the same Party policy as a fresh response.

Authentication and CORS assumptions stay private to the adapter so provider changes do not alter Party contracts. The adapter must respect the current [official operating conditions](https://ares.gov.cz/stranky/podminky-provozu).

## Canonical apply boundary

```text
Party Candidate or existing Party flow
  -> generated governed ARES lookup Read
  -> owner-local Direct Provider Adapter
  -> normalized AresSubjectEvidence
  -> user or Party policy evaluates individual facts
  -> standard Party Registry Actions apply accepted facts
  -> Party state, audit, events, outbox, and Action success commit atomically
```

A conflict with a current authoritative assertion produces confirmation, ambiguity, or Party Correction work. There is no ARES-specific mutation Action or cross-module shared transaction.

V1 may prefill an explicit user-confirmed Party flow. Unattended bulk apply, automatic correction, automatic merge, and whole-response overwrite remain excluded until their fact-specific policies and behavioral conflict tests exist.

## Optional provider research

ARES also exposes source-specific public-register and trade-licensing routes and code-list routes. They are not part of the V1 Party lookup contract. Add one only when a concrete owning business fact requires it, then preserve its source-specific meaning and history rather than flattening it into the consolidated subject response.

Official references: [OpenAPI document](https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/v3/api-docs), [Swagger UI](https://ares.gov.cz/swagger-ui/), [developer information](https://ares.gov.cz/stranky/vyvojar-info), [API changelog](https://ares.gov.cz/stranky/changelog-api), [search help](https://ares.gov.cz/stranky/napoveda-ekonomicke-subjekty).
