# Channel Publication backend handoff (#1744)

What a later consumer, for example a screen in the existing OntOS Admin (D28.2, #1836/#1901), can call and what it may
conclude from the answers. Status date: 2026-12-12, branch `feat/d27-delivery`. No screen, facade, role or second
transport is part of this; a screen needs its own product decision. Nothing is deployed, and no operation was run
against a real owner: with the production composition no Publication Target can be created (see
[Missing contracts](#missing-contracts)). The design is in [Channel Publication](CHANNEL_PUBLICATION.md), the owner
gaps in [the gap register](CHANNEL_PUBLICATION_GAPS.md).

## Completion overview (#1710)

Read on 2026-12-12 from the parent issues and the 30 leaf evidence files. "D27 layer" means with test owners; it is never
an integrated PASS. The parent issues stay open.

| Level                  | State                                                                                                                                                                                                                                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Specification          | #1710, the parents #1711 to #1718 and the leaves #1719 to #1748, with their binding comments                                                                                                                                                                                                                                                   |
| Implemented scope      | Code, tests or a document exist for all 30 leaves. #1739 has no incremental path. After the #2244 regrade of the leaf files, #1724 is fully met at the D27 layer, 28 leaves are met at the D27 layer with a BLOCKED_UPSTREAM part (address Reads of the OntOS Registry) and #1745 is mostly blocked; none is an integrated PASS                |
| Integration evidence   | None. Every proof is local: PostgreSQL, SpiceDB and a test-owned serving boundary. No CI run, no deployment, no real owner, no real recipient                                                                                                                                                                                                  |
| Blocked work, upstream | Owner reads and admission (#1722), the address Reads of the OntOS Registry (D25; #2244 section 3.F, #1575, #1576), which do not exist yet, the rest of the catalog release for existing Tenants (#2219, #2223), retention rules (#586, #587, #595)                                                                                             |
| Waiting on a decision  | incremental processing (#1739), sitemap withdrawal on a retired application only, alert recipient                                                                                                                                                                                                                                              |
| Open in D27            | The shared-address rule has limits for unreadable and unasked addresses (#1731); a restore nobody announced with the restore hold is not detected, and the reservation of addresses after a restore is the address owner's (BLOCKED_UPSTREAM, #1741, #1747, #2244); recipient field rules and validators are not fully verified (#1714, #1732) |
| Downstream acceptance  | #1745 to #1748 record what a local run shows. D45 (#879, #903), D46 (#880, #904, #174) and D47 (#881, #905) are not started                                                                                                                                                                                                                    |

The evidence per leaf is in `app/docs/evidence/1710/`, the gaps per owner in
[the gap register](CHANNEL_PUBLICATION_GAPS.md).

## Calling

- Actions are `POST /channel-publication/actions/<name>` and Reads are `POST /reads/<name>` under this module's API
  base (`/channel-publication-api`), with the existing Shell gateway assertion. An Action needs an `Idempotency-Key`.
- Typed clients: `execute<Name>` from `@app/channel-publication/api/client` for Actions and
  `@app/channel-publication/api/<name>/client` for Reads. Request and response schemas are in
  `shared/operator-contracts.ts` and `shared/diagnostic-contracts.ts`, the `HttpApi` contracts in `shared/apis/`.
  Every contract is `schemaVersion` `1`. An Action key is `commerce.channel-publication.<name>`, a Read key
  `commerce.channel-publication.api.<name>`.
- Scope: every operator operation has `legalEntityScope: 'forbidden'`. It runs in the Tenant, and a company selected
  in the caller's session is ignored; it neither blocks nor widens a call. The selling legal entity of a feed is
  context data of the target, not the caller's company.
- Authority: the caller's Principal needs an Assignment of a Role revision that adopted the capability, and the module
  has to be active for the Tenant. Declaring a capability grants nothing and the module ships no business Role. Every
  Read and change of one target declares it as its record, so a role can be limited to named targets through Core's
  targets grants; one that names none reaches every target of the Tenant.
- A `sensitive` or `critical` Action may answer `403 action_approval_required` to a caller who may only propose it.

## Refusals common to the operations

| Status | Meaning                                                                                         | What the consumer may do                                     |
| ------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 400    | The request does not match the schema                                                           | Correct the request                                          |
| 401    | No usable authentication                                                                        | Sign in again                                                |
| 403    | `action_permission_denied`, `module_state_denied` or `action_approval_required`                 | Nothing changed                                              |
| 404    | `target_not_found`: unknown in this Tenant, which includes another Tenant's target              | Nothing changed                                              |
| 409    | The view was outdated, or the request conflicts with stored state or with its idempotency key   | Read again, then decide                                      |
| 422    | The request is well formed and not allowed for this target, including `action_policy_denied`    | Nothing changed                                              |
| 428    | An Action without an idempotency key                                                            | Send one                                                     |
| 503    | A store, an owner or the access check could not answer; `lifecycle_persistence_unavailable` too | Retry the same key later; see the unknown-outcome case below |

## Actions

All are staff Actions with the capability `commerce.channel-publication.<capability>`, and Core records each
invocation with metadata only. "Version" and "epoch" are the values the caller last read; an outdated one is refused
with 409. An accepted change that needs a new file returns `refreshIntentId`: it is a recorded request, not an
issuance.

| Action                        | Capability (risk)                        | Input                                                                                                                              | Outcome                                                                                               | Refusals of its own                                                                                                                                                                                                                           |
| ----------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create-target`               | `target.create` (sensitive)              | `context` (sitemap or feed), `displayName?`, `registration?`                                                                       | `targetId`, `output`, `intentState`, `activationEpoch`, `configurationVersion`, `refreshIntentId?`    | 409 `publication_target_already_exists`, `registration_change_conflict`, `registration_scope_claimed`; 422 `publication_context_refused`, `recipient_registration_invalid`; 503 `context_verification_unavailable`, `public_key_unavailable`  |
| `update-configuration`        | `configuration.update` (sensitive)       | `targetId`, version, `displayName?` (null removes), `registration?`, `selectConfigurations?`, `deselectConfigurations?` (100 each) | `configurationVersion`, `outcome` `UPDATED` or `UNCHANGED`, `invalidated`, `refreshIntentId?`         | 409 `configuration_version_conflict`, `registration_change_conflict`, `registration_scope_claimed`; 422 `configuration_value_refused`, `recipient_registration_invalid`, `target_is_not_a_feed`; 503 `configuration_verification_unavailable` |
| `set-category-mapping`        | `category-mapping.set` (sensitive)       | `targetId`, version, `categoryId`, `mapping` (null removes)                                                                        | as above                                                                                              | 409 `configuration_version_conflict`; 422 `configuration_value_refused`, `target_is_not_a_feed`; 503 `configuration_verification_unavailable`                                                                                                 |
| `set-offer-override`          | `offer-override.set` (sensitive)         | `targetId`, version, `selection`, `override` (null removes)                                                                        | as above                                                                                              | as `set-category-mapping`                                                                                                                                                                                                                     |
| `change-exclusion`            | `exclusion.change` (sensitive)           | `targetId`, version, `selection`, `excluded`                                                                                       | as above; an exclusion stops the served file until it is rebuilt                                      | 409 `configuration_version_conflict`; 422 `target_is_not_a_feed`                                                                                                                                                                              |
| `set-refresh-interval`        | `refresh-interval.set` (routine)         | `targetId`, `expectedScheduleVersion`, `intervalSeconds` (900 to 604,800)                                                          | `intervalSeconds`, `scheduleVersion`, `outcome`                                                       | 409 `refresh_schedule_version_conflict`                                                                                                                                                                                                       |
| `activate-feed`               | `feed.activate` (sensitive)              | `targetId`, epoch, `output`                                                                                                        | `outcome` `ACTIVATED` or `ALREADY_ACTIVE`, `activationEpoch`, `refreshIntentId?`                      | 409 `activation_epoch_conflict`, `target_output_conflict`; 422 `registration_not_held`, `target_is_not_a_feed`, `publication_context_refused`, `action_policy_denied` (sitemap); 503 `context_verification_unavailable`                       |
| `deactivate-feed`             | `feed.deactivate` (sensitive)            | `targetId`, epoch, `output`                                                                                                        | `WITHDRAWN` or `ALREADY_WITHDRAWN` with `withdrawalId`, or `NOT_WITHDRAWN` with `reason`              | 409 `target_output_conflict`; 422 `action_policy_denied` (sitemap), `target_is_not_a_feed`                                                                                                                                                    |
| `request-manual-refresh`      | `manual-refresh.request` (routine)       | `targetId`, epoch                                                                                                                  | `outcome` `REQUESTED`, `refreshIntentId`; a manual request no attempt has taken yet is answered again | 409 `activation_epoch_conflict`; 422 `target_not_active`, `target_is_not_a_feed`                                                                                                                                                              |
| `recover-target`              | `target.recover` (sensitive)             | `targetId`, epoch                                                                                                                  | `IN_PROGRESS`, `ALREADY_CURRENT`, `REFRESH_REQUESTED` or `REAUTHORIZED` (withdrawn sitemap only)      | 409 `activation_epoch_conflict`, `target_lifecycle_withdrawn`; 422 `target_not_active`, `publication_context_refused`; 503 `context_verification_unavailable`                                                                                 |
| `attest-registration-release` | `registration-release.attest` (critical) | `targetId`, `attestationRef`                                                                                                       | `RELEASED` or `ALREADY_RELEASED`, `releasedOfferKeys`                                                 | 409 `target_lifecycle_active`; 422 `registration_not_held`, `target_is_not_a_feed`                                                                                                                                                            |

`STALE_EPOCH`, `EPOCH_NOT_REACHED` and `NOTHING_TO_WITHDRAW` are the reasons of `NOT_WITHDRAWN`. A sitemap has no
operator disable and needs no activation: creating its target is the intent to publish it. The system withdraws it only
when the Storefront Registry states its application retired; `recover-target` authorizes it again.

### Internal Actions

A person is refused with 403 whatever permissions they hold; only the named workload is admitted. A consumer never
calls these.

| Action                    | Workload (`commerce.channel-publication.…`) | Input                                                                                                                   | Outcome                                                           | State on 2026-12-12                                                      |
| ------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `issue-revision`          | `revision-builder`                          | `revisionId`, `expectedPublishedRevisionId?`                                                                            | `ISSUED` or `ALREADY_ISSUED`, `issuanceId`, `stillPublished`      | The build worker runs it in process after staging                        |
| `withdraw-target`         | `withdrawal-worker`                         | `targetId`, epoch                                                                                                       | `WITHDRAWN`, `ALREADY_WITHDRAWN` or `NOT_WITHDRAWN` with `reason` | The build worker runs it for a sitemap whose application is retired      |
| `admit-scheduled-refresh` | `refresh-scheduler`                         | `targetId`                                                                                                              | `ADMITTED`, `NOT_ACTIVE` or `NOT_DUE`, with `activationEpoch`     | The module's scheduler runs it in process; needs the Tenant's enrollment |
| `record-invalidation`     | `signal-intake`                             | `owner`, `reason` (`OWNER_SIGNAL` or `REVOCATION`), `signalKey`, `subjectKey?`, `storefrontApplicationId`, `observedAt` | `invalidatedTargetIds`, `alreadyRecorded`                         | The signal intake runs it on a refused feed                              |

The worker `build-revision` consumes the message a creation, a change, a manual request or an admitted schedule
announces, so a manual refresh and a scheduled one pass through the same build and issuance. The worker
`confirm-withdrawal` consumes the message a withdrawal announces and decides whether it is `COMPLETE`.

## Reads

Capability `commerce.channel-publication.<name>.read`, risk routine, evidence metadata only. Refusals: 401, 403, 404
`target_not_found` (all but `list-targets`) and 503.

| Read                | Input                                         | Answers                                                                                                                                                                                                                                                                                                       |
| ------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list-targets`      | `pageSize?` (1 to 100), `after?`              | Targets of the Tenant the caller's access filter allows, with context, intent, configuration version and whether a revision is published; `next` when more follow                                                                                                                                             |
| `target-detail`     | `targetId`                                    | Commercial context, owner evidence references, active settings (bounded, with `entriesOmitted`), refresh schedule, registration, public document key where the deployment can derive it                                                                                                                       |
| `status-summary`    | `targetId`                                    | Intent, what stored state says about serving, published revision (50 evidence references, the rest in `evidenceOmitted`), last issuance, latest attempt with `failureReason` and `failureDetail`, open refresh requests, withdrawal and history                                                               |
| `problem-groups`    | `targetId`, `itemKeyOffset?` (0 to 1,000,000) | Reasons with guidance, item keys of every affected item (20 per group per page, `nextItemKeyOffset` when a group has more) and counts, each marked exact or a lower bound; `itemChanges` since the pass before (`NEW`, `CHANGED`, `UNCHANGED`, `ENDED`, `UNVERIFIED`); `coverage`; offers the Tenant excluded |
| `item-explanation`  | `targetId`, `item`                            | `NOTHING_PUBLISHED`, `EXCLUDED_BY_TENANT`, `AWAITING_REFRESH`, `HELD_BACK_IN_LATEST_ATTEMPT` or `NOT_DETERMINED`, with findings, `change` since the pass before and `inPublishedRevision`                                                                                                                     |
| `operation-outcome` | `targetId`, one recorded operation            | What became of an `Activation` epoch, a `Configuration` version, a `Refresh` request or a `Withdrawal`, or `NotFound`; whether the caller requested it                                                                                                                                                        |

A Read never changes anything and has no field for a price or a credential. `target-detail` returns the derived public
document key and owner evidence references, and `status-summary` and findings return diagnostic text the builder
states. A port's free text is not copied by the sitemap and offer paths, and stored diagnostic and evidence text that
carries an address, a host or a credential shape is withheld (`[withheld]`). That filter matches patterns: an owner
adapter still has to send codes and fixed texts, not its error messages.

## What an operator needs and where it is

| Need                                  | Operation                                                                                                              |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Find a target                         | `list-targets`, `target-detail`                                                                                        |
| See the real state                    | `status-summary`                                                                                                       |
| Find problems, understand one item    | `problem-groups`, `item-explanation`                                                                                   |
| Create and configure                  | `create-target`, `update-configuration`                                                                                |
| Category mapping, override, exclusion | `set-category-mapping`, `set-offer-override`, `change-exclusion`                                                       |
| Frequency                             | `set-refresh-interval`                                                                                                 |
| Start and stop a feed                 | `activate-feed`, `deactivate-feed`, then `operation-outcome` for the withdrawal                                        |
| Refresh a feed by hand                | `request-manual-refresh`, then `operation-outcome` for the returned id                                                 |
| Unclear result                        | `operation-outcome`, `status-summary`, then `recover-target`                                                           |
| Fix source data                       | `guidance` names the owning domain and next step. The source owner's own operation fixes it, not D27                   |
| Address of a feed                     | `<public base URL>/channel-publication/public/<target-detail.publicDocumentKey>`; no key without the deployment secret |
| Address of a sitemap                  | `https://<site host><path prefix>/sitemap.xml` of the Storefront Application, once it relays the target's document     |
| A released recipient registration     | `attest-registration-release`, after the recipient no longer reads the source for that target                          |

## Reading the outcomes

- **Created** is not activated or issued. A new feed is `NEVER_ACTIVATED`.
- **Waiting or running**: intent `ACTIVE` with an open refresh request, or the latest attempt `RUNNING`.
- **Candidate built** is not issued: `latestRevision.issued` is `false`. **Issued** is `published` and `lastIssuance`.
- **Serving**: `NOT_REFUSED_BY_STORED_STATE` says only that nothing stored withholds the revision. The restore hold and
  the public route are checked where a request is served.
- **Recipient acknowledgement**: `receipt` is `RECEIPT_UNKNOWN` unless an acknowledgement of exactly that revision is
  recorded. Nothing records one today.
- **Problems**: `certainty` `CONFIRMED` is an owner's established fact, `UNVERIFIED` an owner that could not confirm,
  `TENANT_CHOICE` the Tenant's own setting. The owning domain `NOT_ESTABLISHED` means no owner is named for the code.
  `coverage` `NOT_ATTEMPTED` or `NOT_RECORDED` means unknown, never zero.
- **What was observed**: `coverage` names the attempt's configuration version and activation epoch. `basis`
  `SUPERSEDED` says the target changed since (configuration, epoch, intent or an invalidation): the findings describe
  that attempt, an item answers `AWAITING_REFRESH`, and neither says the item is in or out of the next file.
- **Withdrawal**: `COMPLETE` only when every controlled path is proven stopped. It says nothing about removal at the
  source or at the recipient.

## Lost response and recovery

- The same `Idempotency-Key` with the same request answers the stored result and runs nothing twice. The same key with
  another request is a 409.
- Where Core no longer returns a stored result, for example because access changed since, it answers that the Action is
  already committed, without a body, or refuses. That does not say the original did nothing: read
  `operation-outcome` or `status-summary`. `tests/integration/acceptance/authorization-replay.test.ts` runs this after the caller's permissions are removed: the replay answers 409 `action_already_committed` without a result, and a new request answers 403.
- A 503 that says the commit is indeterminate is resolved (`RESOLVE_COMMIT`) before another attempt.
- A new request with a new key is judged on the version or epoch it names, so it cannot overwrite a newer decision or
  revive a withdrawn feed. `recover-target` reads what actually happened before it requests anything.

## Audit

Core records the invocation, the Principal, the Action and its outcome. D27 keeps the Principal with what the request
made: the intent event, the configuration version, the refresh request, the withdrawal and the registration release.
No historical file or raw owner payload is archived.

## Missing contracts

| Missing                                                                            | Effect for a consumer                                                                                                       | Owner                                        |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Owner reads for context, offers, prices, availability, addresses, content and more | No target can be created (`create-target` answers 503 `context_verification_unavailable`), activated or built in production | Listed per input in the gap register (#1722) |
| Derivation of a target's public address (`PublicKeyPort`)                          | `create-target` answers 503 `public_key_unavailable` once owners confirm the context                                        | Deployment decision (#1736)                  |
| Confirmation of a Catalog category (`CatalogCategoryConfirmationPort`)             | A new category mapping answers 503                                                                                          | Catalog                                      |
| Public document route                                                              | No recipient URL                                                                                                            | Boundary approval (#1736)                    |
| Operator publication of the later Catalog Release, then Adoption in Novinky        | Until both happen an existing Tenant has no staff access                                                                    | #1553                                        |
| Core list access for a subset of targets, and detail access below the whole Tenant | Two operators of one Tenant cannot see different targets                                                                    | Core                                         |
| Address and Content verification per application                                   | Address scope and Content stay unverified                                                                                   | #1575, #1576, #2230, #2231, #2232            |
