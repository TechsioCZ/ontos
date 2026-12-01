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

| Situation                                             | What Communications records and does                                                               |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Lost, unreadable or timed out answer; missing receipt | Unknown. No further submission, also under an approved recovery rule                               |
| A provider error answered as `provider_unavailable`   | The same, whatever status it carries (a 409 conflict or in-flight request included)                |
| Idempotency window expired                            | Nothing changes. Unknown stays unknown                                                             |
| 429, rate limit or quota                              | `REJECTED` / `rate_limited`. Without an approved rule: halted (`NO_RECOVERY_RULE`)                 |
| No webhook, endpoint disabled, retries exhausted      | Nothing is derived. A later qualified observation still binds to the original attempt              |
| Provider account replaced or no longer accessible     | Nothing is asked of another account. The original binding stays                                    |
| Core redelivery budget exhausted                      | The delivery is `dead` and redrivable. A redrive evaluates the history again and keeps every guard |

**A later decision has to handle quotas first.** The transport answers a quota 429 like a rate limit,
which recovery classes as temporary. No approved type has a recovery rule, so nothing is retried today.
If an owner approves one, Core would redeliver after its short backoff and could spend the rule's limit
against a quota that resets only at the next day or month. Classify quota answers apart before that.

Which HTTP status becomes which outcome is the adapter's mapping. A status that is not a documented
refusal must not be answered as `REJECTED`, which Communications reads as proven non-acceptance.

## How evidence arrives

Only qualified observations end the doubt, through the one `ingest-provider-observation` Action. With
Resend the only acquisition path D22 plans is its webhook: deliveries, the provider's own retries and an
operator's manual replay. **No webhook route is mounted today** (#1651 to #1655, and the inbound
boundary needs approval), so no Resend evidence reaches Communications yet. Obtaining evidence is never
a submission: the send endpoint is not used to look anything up, and reconciliation has no Messaging
Adapter in its requirements.

Communications records what is evidenced and lets the same intent continue only after a proven
non-acceptance, an approved recovery rule and every Current gate. An observation conflict is settled only
by a reconciliation of the same attempt, recorded after it and not disputed itself, that proves the
disputed acceptance or non-acceptance, and only while the attempt's evidence does not contradict itself.
Any other conflict stays unresolved and keeps blocking: no reconciliation can prove a delivery or a bounce.

Resend cannot prove non-acceptance, so with this provider an unknown outcome ends only with positive
evidence or stays unknown. Its planned webhook mapping records provider events only, never a
reconciliation, so **no conflict of Resend evidence is ever settled**.

## The unresolved outcome

The history Reads show it for as long as it is true, from the stored facts:

- `EFFECT_UNKNOWN_RECONCILIATION_REQUIRED` among the headline reasons,
  `responsibleCapability: MESSAGING_ADAPTER` and `permittedNextStep: RECORD_QUALIFIED_EVIDENCE`, for an
  unknown, unanswered, contradicted or disputed effect. A disputed non-acceptance reads as
  `INDETERMINATE`, never as `FAILED`;
- on the detail, under `communications.core.message-history-provider-correlation.read`: per attempt the
  original provider, account, environment, safe provider reference and last observation. No role holds
  this permission until its owner adopts it.

What an operator may do: redrive a `dead` delivery and, once a webhook route exists, replay the event in
Resend. Neither sends an unresolved message. There is no resend button and no way to mark an attempt as not accepted by hand.
An Explicit Resend of an unresolved original is refused (`RESEND_ORIGINAL_EFFECT_UNKNOWN`). A new source
occurrence is the source owner's own decision, never a recovery step.

Provider lookups and logs return personal data. None is built, and nothing archives a provider payload.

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
