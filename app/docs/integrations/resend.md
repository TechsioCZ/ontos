# Resend: capability limits and recovery

Provider documentation read: 2026-11-30. Nothing here was tried against Resend: no live call, key,
webhook or inbox. Test doubles and green CI are not provider evidence.

> [!IMPORTANT] This document owns what Resend can and cannot tell about a submission, and what
> Communications does when it cannot tell. Transport answers are in
> [Messaging Adapter](../architecture/MESSAGING_ADAPTER.md). No capability below grants a send: only
> Communications (D21) decides a next attempt.

## What the provider documents

| Capability                   | Resend documents                                                                                                                                                                                                                                                                              | What it does not give                                                                                                                               |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Idempotency key][idem]      | Up to 256 characters, kept 24 hours. Same key and payload: the first response, nothing sent again. Changed payload: 409 `invalid_idempotent_request`, whose [error text][errors] scopes the use of the key to the HTTP method and endpoint. In progress: 409 `concurrent_idempotent_requests` | Account or team scope of the key is not stated. No lookup by key. No answer about a first request without sending a request. Nothing after 24 hours |
| [Retrieve a sent email][get] | By the provider's email id; the answer carries `last_event`, tags and the message itself                                                                                                                                                                                                      | Needs the id, which is what a lost response lacks. `last_event` is a snapshot, not a provider event                                                 |
| [List sent emails][list]     | Pages of references by an id cursor                                                                                                                                                                                                                                                           | No tags in the list, no filter by key or tag                                                                                                        |
| [Request logs][logs]         | The list names endpoint, method, status and user agent; one [retrieved log][log] adds the request and response bodies                                                                                                                                                                         | Bodies carry data of real people. Not an evidence source here                                                                                       |
| [Webhooks][retries]          | Automatic retries (at once, 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 10 h), manual replay, and an endpoint that keeps failing is disabled                                                                                                                                                          | No evidence once retries end and nobody replays                                                                                                     |
| [Tags][tags]                 | ASCII letters, numbers, underscores and dashes, up to 75 per email, returned in webhook events                                                                                                                                                                                                | No search by tag                                                                                                                                    |
| [Rate limit][limits]         | 10 requests per second per team by default, over all its API keys; `ratelimit-*` and `retry-after` headers; 429                                                                                                                                                                               | Capacity only. It says nothing about an earlier request                                                                                             |
| [Quotas][limits]             | 429 `daily_quota_exceeded` (free plan, UTC day) and `monthly_quota_exceeded`                                                                                                                                                                                                                  | The same status as the rate limit                                                                                                                   |
| Proof that nothing was sent  | **Nothing.** No documented answer states that an earlier request was not accepted and never will be                                                                                                                                                                                           | An empty list, a 404, a missing event, an expired key or a lost account proves nothing                                                              |

## Limits that stay apart

| Limit                   | Value and owner                                                                       | It is never                               |
| ----------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------- |
| Core worker lease       | 30 000 ms, the generated worker default; also bounds the one provider call            | Proof that the call had no effect         |
| Core redelivery budget  | The generated retry policy of the worker (`outbox-worker-defaults.ts`)                | A business retry count                    |
| Approved recovery limit | `maxAttempts` of an approved type's recovery rule; every approved type today has none | A number of Core deliveries               |
| Idempotency window      | Resend, 24 hours. No code reads or waits for it                                       | Send authority or proof of non-acceptance |
| Rate limit and quotas   | Resend, per team and plan. No code paces itself by them                               | A send cadence                            |

Communications adds no scheduler, polling loop, timer or provider lookup.

## What happens when the outcome is not known

| Situation                                             | What Communications records and does                                                                                                |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Lost, unreadable or timed out answer; missing receipt | Unknown. No further submission, also under an approved recovery rule                                                                |
| A provider error answered as `provider_unavailable`   | The same, whatever status it carries (a 409 conflict or in-flight request included)                                                 |
| Idempotency window expired                            | Nothing changes. Unknown stays unknown                                                                                              |
| 429, per-second rate limit                            | `REJECTED` / `rate_limited` (the wait Resend asks for is logged, not stored). Without an approved rule: halted (`NO_RECOVERY_RULE`) |
| 429, daily or monthly quota (by Resend's error name)  | `REJECTED` / `provider_rejected` (the quota kind is logged, not stored). Without an approved rule: halted                           |
| No webhook, endpoint disabled, retries exhausted      | Nothing is derived. A later qualified observation still binds to the original attempt                                               |
| Provider account replaced or no longer accessible     | Nothing is asked of another account. The original binding stays                                                                     |
| Core redelivery budget exhausted                      | The delivery is `dead` and redrivable. A redrive evaluates the history again and keeps every guard                                  |

**Quotas are told apart from the rate limit.** The transport reads Resend's error name: a
`daily_quota_exceeded` or `monthly_quota_exceeded` 429 is answered `provider_rejected`, a per-second limit and a 429 whose
name is not documented stay `rate_limited`. The stored outcome holds only the closed reason: the quota kind, the
`retry-after` wait and the kind of a 409 idempotency conflict (`invalid_idempotent_request` or
`concurrent_idempotent_requests`) reach the log line and not the history (gap in the
[acceptance evidence](../evidence/1598/acceptance.md#gap-table)). No approved type has a recovery rule, so nothing is
retried today; an owner who approves one decides whether `provider_rejected` of a quota may be retried at all.

Which HTTP status becomes which outcome is the adapter's mapping. A status that is not a documented
refusal must not be answered as `REJECTED`, which Communications reads as proven non-acceptance.

## How evidence arrives

After a lost answer, the Resend webhook is the only implemented source of new provider events. It handles
deliveries, provider retries and manual replay through `ingest-provider-observation`. The route defaults to off.
[Deployment](../architecture/DEPLOYMENT.md#module-credentials-and-bindings) covers registration, the
`ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED` flag and required ingress controls. No approved environment
or live registration was supplied for [#2381](../evidence/2378/2381.md#prerequisites-of-real-reception).
Never use the send endpoint for a lookup. Reconciliation has no Messaging Adapter in its requirements.

Communications records what is evidenced and lets the same intent continue only after a proven
non-acceptance, an approved recovery rule and every Current gate. An observation conflict is settled only
by a reconciliation of the same attempt, recorded after it and not disputed itself, that proves the
disputed acceptance or non-acceptance, and only while the attempt's evidence does not contradict itself.
Any other conflict stays unresolved and keeps blocking: no reconciliation can prove a delivery or a bounce.

Resend can refuse a submission outright. After an unknown answer, no Resend event proves non-acceptance.
The webhook records provider events only. It cannot settle an evidence conflict by reconciliation.

## The unresolved outcome

The history Reads show it for as long as it is true, from the stored facts:

- `EFFECT_UNKNOWN_RECONCILIATION_REQUIRED` among the headline reasons,
  `responsibleCapability: MESSAGING_ADAPTER` and `permittedNextStep: RECORD_QUALIFIED_EVIDENCE`, for an
  unknown, unanswered, contradicted or disputed effect. A disputed non-acceptance reads as
  `INDETERMINATE`, never as `FAILED`;
- on the detail, under `communications.core.message-history-provider-correlation.read`: per attempt the
  original provider, account and environment, plus the safe provider reference and last observation when
  available, including the failure class of a bounce or drop. The Full access template includes this
  permission. No narrower role has been decided.

An authorised operator can redrive a `dead` delivery or replay a Resend webhook event as described below.
Neither sends an unresolved message. There is no resend button or manual override for non-acceptance.
An Explicit Resend of an unresolved original is refused (`RESEND_ORIGINAL_EFFECT_UNKNOWN`). A new source
occurrence is the source owner's own decision, never a recovery step.

**Checking an unresolved attempt before and after replay (#2381).** A 200 acknowledges the callback.
It does not prove that Communications recorded an observation. Neither does a quiet log.

1. Require an approved environment, registered endpoint, ingress limits, active adapter enrolment and an
   authorised operator with access to the original Resend account. Check that the enabled route in
   `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS` matches the original sender, Tenant, account and environment.
2. Open the authorised message detail (`communications.core.message-history.read`). Check the original
   attempt number, submission, `PROVIDER_OBSERVED` entries, headline and unresolved reasons. Use the additional
   correlation permission above to check the binding, safe provider reference if present and last observation.
   The detail omits raw attempt IDs. Require an exact match to the original `ontos_tenant`, `ontos_intent` and
   `ontos_attempt` tags in the dashboard. An attempt number alone cannot establish that match.
3. Replay only the matching webhook event. Read the same detail again and compare all those facts. The last
   observation by recording order can be acceptance even when delivery is already proven. A dispute can remain
   open beside a positive fact. A submission answer can establish acceptance or refusal without a callback.
4. If access, correlation or evidence is missing, or facts conflict, keep the case open with Communications.
   Never guess from address, subject or time. **Do not send again while uncertain**, even with the same key.
   The product owner, operations and Communications still need to assign lookup, replay and missing-event roles.

The adapter ignores missing tags or tags naming another Tenant. A qualified tuple matching no attempt
for that Tenant and intent can yield `UNBOUND`. So can a historical attempt with no binding, call permit
or provider identity in its answer. Current handoff commits the binding when it begins a callable attempt.

A committed `UNBOUND` records no observation and logs `PROVIDER_EVIDENCE_NOT_RECORDED`. Under the same enrolled
Principal, replay of the same qualified content returns `ALREADY_COMMITTED` internally, even if a binding now exists.
The route answers 200 without another refusal log. There is no local payload archive. Treat dashboard data and
provider logs as personal data.

## Waiting work in the history

Every message whose headline `attention` is not `NO_FAILURE` names its reason, the capability that owns
that reason (`responsibleCapability`) and one `permittedNextStep`. All of it is derived on each Read
(`domain/history/diagnosis.ts`); nothing is stored, acted on or authorized by it. "A next step is
present" means the message needs attention; it no longer means that the effect is unresolved.

| Stored facts                                         | Reason shown                                                             | Next step                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------- |
| No evaluation recorded, Core's delivery not read     | `HANDOFF_NOT_EVALUATED`                                                  | `INSPECT_CORE_DELIVERY`         |
| No evaluation recorded, Core's delivery waits/runs   | `CORE_DELIVERY_WAITING`, `_DEFERRED`, `_IN_PROGRESS`                     | `AWAIT_CORE_DELIVERY`           |
| No evaluation recorded, Core's delivery is `dead`    | `CORE_DELIVERY_DEAD`                                                     | `REDRIVE_CORE_DELIVERY`         |
| No evaluation recorded, Core's delivery released     | `CORE_DELIVERY_RELEASED`                                                 | `SOURCE_OWNER_DECIDES`          |
| No request possible: broken provider configuration   | `configuration`                                                          | `REPAIR_PROVIDER_CONFIGURATION` |
| No adapter composed in this deployment               | `NO_ADAPTER_CONFIGURED`                                                  | `COMPOSE_MESSAGING_ADAPTER`     |
| Refused call permit, provider refusal                | The attempt's closed reason                                              | `CURRENT_RECOVERY_ELIGIBILITY`  |
| Non-acceptance proven by reconciliation              | `NON_ACCEPTANCE_PROVEN`                                                  | `CURRENT_RECOVERY_ELIGIBILITY`  |
| Stop that proved nothing                             | The stop's code                                                          | `CURRENT_GATES_REEVALUATION`    |
| Proven stop, halted recovery, message never sendable | The stop, recovery or decision code                                      | `SOURCE_OWNER_DECIDES`          |
| Permanent bounce or provider drop after acceptance   | `BOUNCED_PERMANENT` or `DROPPED_BY_PROVIDER` (suppression list included) | `SOURCE_OWNER_DECIDES`          |
| Soft bounce                                          | `BOUNCED_TRANSIENT`                                                      | `RECORD_QUALIFIED_EVIDENCE`     |
| Unknown, contradicted or disputed                    | `EFFECT_UNKNOWN_RECONCILIATION_REQUIRED` if unresolved                   | `RECORD_QUALIFIED_EVIDENCE`     |

Repairing the configuration or composing the adapter is not itself a send, but the next Core redelivery of the
message evaluates it again and sends it once every Current gate holds. When Core's delivery of the message
ended `dead` meanwhile, the headline adds `CORE_DELIVERY_DEAD` after the reason and keeps its step; the
delivery still needs its own operator redrive.

**What a bounce and a provider event prove (#1653, AD-5).** A `Permanent` bounce is the recipient server's permanent
rejection and is recorded `BOUNCED_PERMANENT` whatever its subtype says, `NoEmail` and a missing subtype included; only
a subtype that names the provider's own suppression list (`Suppressed`, `OnAccountSuppressionList`) and the
`email.suppressed` event are recorded `DROPPED_BY_PROVIDER`. A `Transient` or `Temporary` bounce is
`BOUNCED_TRANSIENT`; a bounce of any other type is reported unqualified and recorded as nothing. `email.failed` is a
drop only for the documented reason `reached_daily_quota`; any other reason, and `email.delivery_delayed`, are
authentic but unqualified evidence: they are logged and change no attempt. The owner contract (#1402) carries **no drop
cause**: the provider's subtype stays in the provider's own evidence, and a drop by its suppression list reads as any other
`DROPPED_BY_PROVIDER`. A suppression known before the send stays the stop `PROVIDER_SUPPRESSED`. The #1396 address block
reacts to `BOUNCED_PERMANENT`, **per provider account and environment**: a bounce through account X does not block
sends through Y, and a delivery through Y does not lift it. Rows stored before this change keep their class: a permanent
`NoEmail` bounce the earlier mapping recorded as a drop stays `DROPPED_BY_PROVIDER` and does not block; a redelivery of
that event answers `DUPLICATE` and keeps the first record (migrations `20261208220400` and `20261208220449`). An
authentic event whose body cannot be read is logged and answered 200: Resend is not asked to retry a poison event. An
event refused as `UNBOUND` is covered by [the replay check](#the-unresolved-outcome).

**The backlog list.** The list takes `attention` (one or more of the published attention values) as the
backlog filter of its exact scope; `decidedAt` and `lastEventAt` give the age. The store narrows the rows
each value can need (the unresolved conflicts, the unproven stops, the attempts whose answer leaves the
effect unknown, and so on) and the one derived headline decides the rest. A filtered Read scans at most
`MESSAGE_HISTORY_MAX_SCAN_PAGES` (5) pages of `limit` rows. It returns a page that holds `limit` rows or
the end of the scope; when it spends the budget first it returns what it found, the `nextCursor` and
`scanBudgetSpent: true`, so an empty page with a cursor always says why. Request-level outcomes (a required
type that decided `NO_MESSAGE` or left a slot unresolved) have no attention; the source outcome feed carries
them, and a filtered list leaves them out.

**Versions.** Both history Reads and their operation references are schema `2` (D7). Their responses carry
what a strict decoder of schema `1` refuses: new closed values (`AWAIT_CORE_DELIVERY`, `REDRIVE_CORE_DELIVERY`,
the timeline kind `CORE_DELIVERY_STATE` and the `CORE_DELIVERY_*` reasons) and optional fields (`coreDeliveries`, a
timeline entry's `coreDelivery`). The generated-module-API guard accepts a version above 1 (AD-7, approved), but only as a
plain positive version that equals the operation's published version, so the bump is declared at both ends and
published in the module contract; a caller pinned to schema `1` is answered "no such operation",
never a response it cannot read.

**Core's delivery of a message (#1660, #1672).** Both history Reads ask Core's published delivery-state
Read (`coreOperations.outboxDeliveryState`) for the messages they return, after their own transaction. That
Core Read is no capability: it answers only the calling module's own deliveries, and the history Read's own
permission (`communications.core.message-history.list` or `.read`) is what shows them to a person, so no
Role adopts anything for it and nothing is granted from code. Core binds Communications as the calling
module and runs the Read tenant-wide, so the answer holds only Communications' own deliveries of its own
intents in the caller's Tenant: state, attempts, age and the Outbox message and worker, never a payload or an
error text. Each item then carries `coreDeliveries` (the relay is `HANDOFF_RELAY`, the evaluation
`HANDOFF_PREPARATION`), a message with no evaluation names the most urgent unfinished delivery as its reason
(table above), and the detail timeline ends with one `CORE_DELIVERY_STATE` fact per delivery that is not
completed.

A delivery is stuck when it is dead or released, or when it has not moved when Core said it would, judged
per state from what Core publishes: a waiting delivery whose `nextAttemptAt` passed more than a minute ago, or
a running one whose attempt began (`stateSince`) more than its lease and a minute ago (30 s + 60 s with the
generated defaults: the minute is the workers' longest backoff; the numbers are Core's own generated defaults,
`OUTBOX_WORKER_DUE_SLACK_MS` takes them from the policy and Communications chose none). A deferred delivery whose `nextAttemptAt` is
still ahead is never stuck, and the time its message entered the Outbox counts for nothing, so a delivery an
operator just redrove waits again with a fresh budget and is not stuck. The minute assumes the Outbox worker
host polls well within it: its poll interval (`OUTBOX_WORKER_POLL_INTERVAL_MS`, default 1 second, up to an
hour) is configuration of the worker host, which the history Read does not see. With a host that polls less
often than once a minute, a delivery that is only waiting for the next poll, or whose lease ended and is only
waiting to be taken again, shows as possibly stalled and its message under `NEEDS_REEVALUATION` until that poll. A possibly stalled one adds
`CORE_DELIVERY_POSSIBLY_STALLED` and the step `INSPECT_CORE_DELIVERY`. A message still in progress whose delivery is
stuck has `attention: NEEDS_REEVALUATION` in the history, so the backlog filter lists it. Only a filter on
`IN_PROGRESS` or `NEEDS_REEVALUATION` depends on that: such a list reads each scanned page in its own
transaction, asks Core about that page's messages in progress by their ids (at most 50 per call), and only then
filters on the same value its items show; every other filter calls Core only to decorate the page it returns.
A page Core cannot answer for makes such a list unavailable (503), never a backlog that hides a stuck message;
how many dead or released deliveries the Tenant holds elsewhere does not matter. The
source outcome feed reads no Core state and keeps its own attention. When Core does not answer an
unfiltered list or a detail, the history comes without `coreDeliveries` and still says
`INSPECT_CORE_DELIVERY`. A redrive itself stays the Core dead-delivery command
([Deployment](../architecture/DEPLOYMENT.md#dead-outbox-deliveries-during-a-composition-drain)), which runs
through the administrative database identity.

## Key and secret rotation

The API key of a sender is read when the worker that submits starts. Order: create the new key at Resend (same account);
put it in `ONTOS_COMMUNICATIONS_PROVIDER_SENDERS`; restart the worker host; **then** revoke the old key. Revoked first,
every message prepared before the restart gets a 401/403, which is a final `REJECTED` of that attempt, so the messages of
that window need a new attempt where their type's recovery rule allows one. A signing secret rotates the same way: list
the new one beside the old one (at most two per route entry), restart, switch the endpoint's secret at Resend, then
remove the old one. After a switch of a tenant to another provider account keep the former account's route entry for as
long as it has unsettled attempts: a callback is verified against the route of the account the attempt was bound to, and
nothing detects that the entry was removed ([deployment runbook](../architecture/DEPLOYMENT.md)).

## Privacy requests at the provider

Provider documentation read: 2026-12-08, official Resend pages only. Nothing was asked of Resend and
no request was tried. This states what a Privacy Measure (#1677) can and cannot reach at Resend.

| Question               | Resend documents                                                                                                                                                                                                                                                                                                           |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What it keeps          | "Email and log data is retained for 30 days" on the Free, Pro and Scale plans while the account is active; Enterprise has "flexible data retention" ([GDPR](https://resend.com/security/gdpr), [pricing](https://resend.com/pricing)). Backups "are persisted for 7 days" ([security](https://resend.com/security))        |
| After the account ends | Remaining customer data "is deleted within 90 days of account termination" ([GDPR](https://resend.com/security/gdpr), [DPA](https://resend.com/legal/dpa) Exhibit A)                                                                                                                                                       |
| Delete one sent email  | "There is no API endpoint to delete an individual email." Specific sent emails can be removed before the retention window ends only by contacting Resend with their email ids ([GDPR](https://resend.com/security/gdpr)). [Cancel](https://resend.com/docs/api-reference/emails/cancel-email) only stops a scheduled email |
| Restrict processing    | No self-service restriction of sent email. Resend is the processor for customer email ([DPA](https://resend.com/legal/dpa) 2.1); the customer answers data subject requests, and Resend notifies and assists on request (DPA 7.1, 7.2)                                                                                     |
| Proof of the result    | None for a single email or log. A certification of deletion is given "only upon Customer's request", under the SCC deletion clauses (DPA 2.4)                                                                                                                                                                              |

Contacts and audiences have their own [delete](https://resend.com/docs/api-reference/contacts/delete-contact)
endpoint. Communications sends no contact or audience data, and that endpoint says nothing about
sent-email history.

### The manual process

**Do not request erasure of a current or former copy until all prerequisites are met.** Never use live data for
acceptance. Under [AD-11](../../../docs/pr-2211-d22-audit-decisions.md), Communications (the D22 owner) asks the
provider manually and hands the result to Privacy. Privacy owns the process, assesses evidence and alone records
the obligation through `privacy.core.record-external-obligation`.

1. **Privacy identifies the original disclosure.** Use the authorised Communications
   [coverage Read](../architecture/MESSAGING_ADAPTER.md#external-copies-and-provider-changes-1670-1671).
   Match the attempt, original provider, account and environment to the Processing Relationship and legal role
   holder at the time of handover. The technical `holderRef` cannot establish either. Keep each relationship,
   holder and affected scope distinct, including subprocessors. A switch changes none of the earlier duties.
   The `providerSideObligation` descriptor names Privacy's ledger as `statusAuthority`. Coverage establishes
   neither the existence nor the status of an obligation.
2. **Privacy establishes the current obligation.** Check the latest authorised Action result in the same Tenant
   and Legal Entity for the dispatched measure. There is no separate ledger Read. If the prior state cannot be
   established, stop and escalate to Privacy. Never infer absence from a missing result.
   - Use revision 1 only for a confirmed new duty. For a pending erasure, record `executionStatus: PENDING`,
     the Processing Relationship, role holder, affected scopes, original account and environment in the provenance,
     and `communications.core` as `responsibleOwnerRef`. An unknown holder requires a reason. Stop and escalate
     if the relationship or holder is unresolved. A revision cannot replace either.
   - For an existing duty, keep its ID, creation time, measure, subject, source decision and revision, required
     result, relationship, role holder, responsible owner and scope set. Carry forward original provenance,
     partial progress and every evidence entry. Each [update](../../verticals/privacy/src/persistence/privacy-operation-postgres-repository.ts)
     advances the current revision by exactly one. On conflict, reconcile with Privacy before proceeding.
3. **Before any request, Communications checks authority with Privacy.** Require the approved owner procedure,
   an authorised operator with access to the original account and correlation data, and an exact match to the
   open erasure target (Tenant, controller, subject, measure, task, decision revision, holder, scope and provider
   email IDs). Require current approval and human confirmation of that operation and current Legal Hold and
   retention clearance for those targets. Dispatch alone cannot show this. Keep evidence of these checks for
   Privacy to assess against the actual effect. If anything is missing, blocked or uncertain, **stop and refer
   the open step to Privacy**. Reconcile any unknown prior outcome before considering a repeat.
4. **Communications checks `providerMeasureCapability`.** For Resend (`MANUAL_REQUEST_NO_PROOF_DOCUMENTED`),
   contact support only for the cleared email IDs under the **original** account. Never substitute today's sender.
   For `NONE_DOCUMENTED` (including a subprocessor), stop and escalate to Privacy. Communications must first
   establish an approved procedure for that holder.
5. **Communications hands over the actual answer or lack of proof.** Give Privacy safe references, issuer,
   exact target and observation time where available. Distinguish acknowledgement, refusal, no answer and
   evidence of an effect. Privacy records the result or unresolved reason on the same obligation. An
   `ACKNOWLEDGEMENT` shows receipt only. Leave pending or partial execution open. A ticket, `200`, promise,
   human approval, plan expiry or local result proves no erasure. Qualified delivery can satisfy a separate
   notification or forwarding step. Escalate missing proof to Privacy for a decision on the open scope.
   Resend documents no proof for a single email or log.
6. **Privacy assesses each target and checks the returned revision and status.** An `EXECUTION_EFFECT` is a
   declaration. Count it only if Privacy can verify the holder's or responsible owner's authority and actual
   result for this operation, decision revision, time and target, including the checks in step 3. Proof for A
   alone can support `PARTIAL` when B remains open. `ACHIEVED` requires proof for every affected scope or a
   new effect reference for the holder as a whole verified to cover all of them on this obligation. Preserve
   every other duty. Use the returned Privacy state. An evidence entry alone closes nothing.

**Limits and open decisions.** [#1677 §2 and AC-D1–4](https://github.com/TechsioCZ/ontos/issues/1677#issuecomment-7253860134)
and [#1410](https://github.com/TechsioCZ/ontos/issues/1410#issuecomment-7253935632) require these checks.
The [Action](../../verticals/privacy/src/actions/record-external-obligation.action.ts) and
[ledger rules](../../verticals/privacy/shared/domain/external-obligations.ts) check declared evidence fields.
[AD-6](../../../docs/pr-2211-d22-audit-decisions.md) did not establish issuer authenticity or Privacy sign-off.
[Ruling 8](../architecture/MESSAGING_ADAPTER.md#production-prerequisites-and-owner-inputs) accepted missing approval
and Legal Hold checks on the receipt. The write also lacks a retention check. No retention exception follows.

- Privacy still needs to confirm the historical bindings (#1670), acceptable proof and issuer verification, how
  the current checks are evidenced, notification-only treatment, how to verify prior state and how to handle
  unprovable cases. No deadline is assumed. See [retention inputs](../evidence/2348/2351.md).
- The named operator, deputy, escalation path and role adoption for
  `communications.core.message-history-provider-correlation.read` remain open with the product owner.
  AD-11 names a module. It grants no person access.

## Proof and limits

With labelled doubles, on PostgreSQL, under `verticals/communications/tests/integration/`:
`reconciliation.test.ts`, `provider-observation-ingest.test.ts`, `technical-retry.test.ts`,
`unknown-outcome-redelivery.test.ts` and `message-history-access.test.ts`. Live provider behaviour,
including everything in the first table, is not run.

[idem]: https://resend.com/docs/dashboard/emails/idempotency-keys
[get]: https://resend.com/docs/api-reference/emails/retrieve-email
[list]: https://resend.com/docs/api-reference/emails/list-emails
[logs]: https://resend.com/docs/api-reference/logs/list-logs
[log]: https://resend.com/docs/api-reference/logs/retrieve-log
[errors]: https://resend.com/docs/api-reference/errors
[retries]: https://resend.com/docs/webhooks/retries-and-replays
[tags]: https://resend.com/docs/dashboard/emails/tags
[limits]: https://resend.com/docs/api-reference/rate-limit
