# Lane E — issues #1598 (global rules), #1605, #1656, #1657, #1658, #1659, #1660

Static read of worktree `24eeb00751`. Code paths: `app/verticals/communications/src/handoff/process-intent-handoff.ts`,
`src/domain/recovery/retry-eligibility.ts`, `src/domain/history/{delivery-result,timeline,diagnosis,unknown-effect}.ts`,
`src/recovery/reconcile-provider-evidence.ts`, migrations `drizzle/20261130104502_*`, `20261130104504_*`, `20261130123846_*`
(plus the pre-existing D21 routines `worker_begin_retry_attempt` and `worker_link_retry_attempt`), `app/packages/messaging-adapter/src/transport.ts`,
`app/packages/email-delivery/src/resend.ts`, `app/packages/core-runtime/src/generated-reads/delivery-state.ts`, `core-route.ts`,
`module-operation-execution.ts`, `app/verticals/communications/src/api/message-history-core-delivery.ts`, docs `MESSAGING_ADAPTER.md` and `resend.md`,
tests `call-boundary*.test.ts`, `unknown-outcome-redelivery.test.ts`.

## Coverage

| Issue | AC / requirement (short) | Verdict |
|---|---|---|
| #1598 | Lost answer does not cause a blind second copy | MET (Communications route; DB routines `worker_begin_retry_attempt`/`worker_link_retry_attempt` require a proven basis; `worker_authorize_call` one permit) |
| #1598 | D22 can tell accepted / refused / later delivered / unknown | MET with E-01 (a never-called attempt is reported as `PROVIDER_SUBMITTED`/unknown) |
| #1598 | No second provider, no replacement messaging platform | MET (one sender per Tenant, `transport.ts:174-187`; `PROVIDER_MISMATCH` in ingest). Core delivery-state Read is ruling 11 (see E-08) |
| #1605 | Every interruption point has a known state, possible effect, allowed next step | MET (`MESSAGING_ADAPTER.md:259-268`, `:906-914`), except E-01 |
| #1605 | Timeout, empty local answer, DLQ redrive are never permission to resend | MET (`resend.ts:219-245`, `callHandoff` `process-intent-handoff.ts:795-815`, tests `unknown-outcome-redelivery.test.ts:112-208`) |
| #1605 | Proven non-acceptance returns to D21's approved continuation decision | MET / RULING-ACCEPTED (E-03) |
| #1605 | Undecidable state has a safe, explainable path | PARTIAL (E-01, E-05) |
| #1605 | No duplication of #1403 business recovery, no downstream activation | MET |
| #1656 AC1 | Concurrency/interruption matrix | MET (`MESSAGING_ADAPTER.md:231-288`) |
| #1656 AC2 | Re-taking the same item creates no new intent | MET (deterministic `attemptIdOf(intentId, n)`, `worker_begin_attempt` EXISTS) |
| #1656 AC3 | Takeover after lease never permits another submission when the earlier effect cannot be excluded | MET (`worker_authorize_call` WINDOW_CLOSED, PREPARED never called again; `call-boundary.test.ts:159-254`). Over-conservative where the effect CAN be excluded: E-01 |
| #1656 AC4 | Local lock vs provider idempotence vs authority described | MET (`MESSAGING_ADAPTER.md:231-288`, `transport.ts:20-25`) |
| #1656 AC5 | Tests: two workers and restart after possible acceptance | MET (`call-boundary.test.ts:69-156`, `:256-326`, `unknown-outcome-redelivery.test.ts`) |
| #1656 | Old worker cannot overwrite newer result | MET (`worker_finish_attempt` only from PREPARED; late ACCEPTED appended as observation, `process-intent-handoff.ts:1053-1108`) |
| #1656 | No exactly-once claim from DB transaction | MET (docs say so explicitly) |
| #1657 AC1 | Every ambiguous case is uncertain, never auto-failure | MET (`resend.ts:229-245`: 409/5xx/redirect/timeout/transport → unknown; `delivery-result.ts:60-71`) |
| #1657 AC2 | Example timeout-after-acceptance; no second send, no failover | MET (tests above; RULING-ACCEPTED ruling 4 for "within what the provider offers") |
| #1657 AC3 | Later proof of acceptance only extends history of the original attempt | MET (`ingest_provider_observation` appends; attempt row untouched) |
| #1657 AC4 | No reconciliation possible → explicitly unresolved state + 22.5.5 | MET (`EFFECT_UNKNOWN_RECONCILIATION_REQUIRED`, `diagnosis.ts:114-116`) — RULING-ACCEPTED ruling 4 |
| #1657 AC5 | Any new communication only via an existing owner flow | MET (Explicit Resend of unknown original refused `RESEND_ORIGINAL_EFFECT_UNKNOWN`, test `unknown-outcome-redelivery.test.ts:277`) |
| #1657 | No new attempt / new idempotency key / provider change because of uncertainty | MET (`worker_link_retry_attempt` basis kinds; key `ontos-attempt-<attemptId>` `transport.ts:150`) |
| #1658 AC1 | Positive retry case + negative expiry/revocation/permission change/unavailable Current check | MET / RULING-ACCEPTED (ruling 4 & 10, fictional recovery rule; gates re-asked in `askOwners`/`confirmContinuation`, `process-intent-handoff.ts:1343-1415`) |
| #1658 AC2 | Generic transport/server error without proof never allows retry | MET (`resend.ts:229-245`; `retry-eligibility.ts:98-108`) |
| #1658 AC3 | Old positive Privacy/source check is not reused | MET (`retry-eligibility.ts:19-22`, `confirmContinuation`) |
| #1658 AC4 | Original address not replaced by current profile contact | MET (protected release of the original binding; lane for #1632 owns detail) |
| #1658 AC5 | D21 keeps reason and result of the decision | MET (`attempt_retry_links.reason_code/basis_kind`, `intent_recovery_evaluations`) |
| #1658 | Adapter must not bypass recovery policy with its own error category | RULING-ACCEPTED, E-03 |
| #1659 AC1 | Provider capability matrix with traceable authority | PARTIAL: `resend.md:11-26` exists; the "Resend (current)" column in `MESSAGING_ADAPTER.md` contradicts the code (E-04) |
| #1659 AC2 | SMTP Message-ID never treated as dedupe guarantee | MET (`MESSAGING_ADAPTER.md:865-866`) |
| #1659 AC3 | Behaviour after dedupe window, on content change, reconciliation outage | MET (`resend.md:34-56`) |
| #1659 AC4 | Missing safe rule stops automatic send, no unbounded repeat | MET for unknown outcomes; for proven non-submission the bound is Core's generic budget per redrive (E-03, ruling) |
| #1659 AC5 | Demo port has explicit fix list | MET (`MESSAGING_ADAPTER.md:856-886`) |
| #1659 | Rate-limit handling, reconciliation query limits | PARTIAL (E-06) |
| #1660 AC1 | Example of definitively untraceable result without false delivered/failed | MET (`unknown-outcome-redelivery.test.ts:210-280`) |
| #1660 AC2 | Authorised worker understands stop reason and permitted steps | PARTIAL (E-01 wrong reason for never-called attempts; E-05) |
| #1660 AC3 | DLQ redrive / restart / manual overwrite cannot authorise resend | MET (redrive re-evaluates; no manual mark; tests `:112-208`) |
| #1660 AC4 | New explicit resend only via original owner, new identity linked to original | MET (D21 `resendOf`, refused while unknown) |
| #1660 AC5 | Exposed evidence holds no raw secrets / unbounded content | MET (`delivery-state.ts` facts only; `OutboxDeliveryFactSchema` has no payload/error) |
| #1660 / ruling 11 | Tenant-scoped, read-only Core Read of Outbox delivery state | MET (`delivery-state.ts:132-180` SELECT only, tenant + own module bound by Core `core-route.ts`, `bindsCaller`) — see E-08 for an unused unindexed form |
| #1598 (comment D22-R2, BR-06) | Proven no-request ≠ unclear provider effect; durable attempt + route/account binding before any possible effect; no owner stop disguised as provider rejection | MET (`worker_bind_attempt` + `worker_authorize_call` committed before the call, `call-boundary.test.ts:124-156`; owner stops are `intent_handoff_stops`, not `REJECTED`) |
| #1598 (comment D22-R9, BR-12) | Original route kept; missing Communications credential never switches a historical operation to DIRECT | MET (`commerce-customer-context/src/portal-auth/communications/email-route.ts:10-24`, `:82-107` `DIRECT_UNLESS_REQUESTED` blocks once Auth's outbox holds a request) |
| #1598 (comment BR-08) | No resend via same/other provider, new key, DIRECT fallback or redirect after unknown | MET (see #1657 rows) |
| #1605 (comment GOLD F6, AC4) | #1654 settlement gap: public ingest → worker must settle conflicts from committed evidence, not `input.evidence` | MET (`recovery/reconcile-provider-evidence.ts:77-99` now settles from stored `facts.conflicts`); with Resend no conflict is ever settled (`app/docs/integrations/resend.md:75` "no conflict of Resend evidence is ever settled") — RULING-ACCEPTED ruling 7 |
| #1605 (comment GOLD F12) | Core lease/budget, business limit, provider rate/quota, dedupe window kept apart; retry-after verified | PARTIAL (`resend.md:28-37` separates them; retry-after/quota: E-06) |
| #1605 (comment dodatek AC2) | Fault scenarios between preparation, Current release, durable boundary and call | MET (`call-boundary*.test.ts`, faults at BEGIN/PERMIT/ANSWER) |
| #1605 (comment dodatek BDD "Přerušení přípravy versus možný send") | Processing provably before the provider boundary gets a documented preparation stop; the unclear one stays unknown | PARTIAL (E-01, E-02) |
| #1605 (comment dodatek AC5) | Continuation only from D21 history/policy and a NEW Current release; no cache across restart/attempt | MET (`askRelease` per attempt `process-intent-handoff.ts:1390`; test `unknown-outcome-redelivery.test.ts:373` "each attempt asked its own protected release") |
| #1656 (comment dodatek AC1) | Owner boundary separates preparation and provider phase; durable attempt/account binding and the executor's permit precede any effect | MET (`worker_bind_attempt`, `worker_authorize_call`; `call-boundary.test.ts:124-156`) |
| #1656 (comment dodatek AC2) | Fault injection: concurrent preparation, interruption after release, unclear begin, stale worker before call, crash after possible call; no second submission and no false no-request | MET for "no second submission" (`call-boundary.test.ts:69-326`); "no false no-request" respected — see E-01 for the opposite error (a provable no-request kept as unknown) |
| #1656 (comment dodatek BDD "Stale worker má hotovou zprávu") | Call guard stops a stale worker even with correct attempt id and payload | MET (`worker_authorize_call` WINDOW_CLOSED/ALREADY_AUTHORIZED; `call-boundary.test.ts:159-254`) |
| #1656 (comment dodatek BDD "Nejasný ack před providerem") | Lost ack after restart without proof of non-request → no preparation status as no-request, no blind send | MET (`call-boundary.test.ts:256-283`); E-01 argues the closed window + absent permit IS such proof |
| #1656 (comment GOLD F5) | Call bounded by remaining lease; timeout/cancel never proof of non-acceptance | MET (`callHandoff` `process-intent-handoff.ts:795-815` → `INDETERMINATE timeout`); E-02 for tiny budgets |
| #1656 (comment GOLD F7, AC4) | Lost finish ack → durable evidence check, not another call; late acceptance appended to original attempt | MET (`RESULT_NOT_SAVED`, PREPARED never re-called; `recordLateAnswer` `process-intent-handoff.ts:1053-1076`) |
| #1657 (comment GOLD AC1) | Real supported mechanism to obtain qualified evidence for the original attempt | PARTIAL / RULING-ACCEPTED ruling 4 (only the Resend webhook, mounted per OD-2 but not registered; no lookup) — E-05 |
| #1657 (comment GOLD AC2, G) | Timeout, missing receipt, outage, 409 idempotency conflict → no new submission/failover | MET (`resend.ts:229-245`; tests `packages/messaging-adapter/tests/unit/transport-outcome.test.ts:82-89`, `packages/email-delivery/tests/unit/unknown-outcome.test.ts:37-45`) |
| #1657 (comment GOLD F1, F6) | Send endpoint never used as a lookup; no COMMUNICATIONS→DIRECT fallback | MET (no lookup code; `resend.md` "the send endpoint is not used to look anything up"; `email-route.ts`) |
| #1657 (comment GOLD F5) | NON_ACCEPTANCE_PROVEN only with basis RECONCILIATION and decisive proof | MET (contract `app/packages/communications-contracts/src/message-handoff.ts:134`; Resend mapping never emits it, `app/packages/messaging-adapter/src/resend-callback.ts` contains no `NON_ACCEPTANCE_PROVEN`) |
| #1658 (comment GOLD F3, dodatek rule 5) | "D21 followUpOf nepovažuje chybějící deployment config za automaticky časově řešitelný retry"; no-request continuation stays the existing narrow path | MISMATCH, RULING-ACCEPTED — E-03 (PR added `CONFIGURATION_DUE`) |
| #1658 (comment GOLD AC3, F8) | NONE, exhausted limit, permanent/unclassified refusal halt; Auth types stay NONE | MET (`retry-eligibility.ts:84-90`, `:113-121`) |
| #1658 (comment dodatek BDD "Batch není cache") | New evaluation re-asks Current questions, sharing only inside that evaluation | MET (`askRelease` per evaluation, `process-intent-handoff.ts:1390`) |
| #1658 (comment dodatek BDD "Přípravný stop nemění Auth retry policy") | Auth NONE + proven provider non-acceptance: available protected values alone never allow another attempt | MET (`retry-eligibility.ts:113-114` HALT `NO_RECOVERY_RULE` after `REJECTED`) |
| #1658 (comment dodatek AC6) | Real public ingest → owner recovery → new release → guarded call | MET within ruling 4/10 (`reconcileAndEvaluate` `reconcile-provider-evidence.ts:170`; `reconciliation.test.ts`); no Resend path ever yields non-acceptance |
| #1659 (comment GOLD AC2) | Tests: idempotency expiry, changed payload, 409, missing receipt, 429/quota, unavailable reconciliation → no new send | MET (`unknown-outcome-redelivery.test.ts:210-280`, `transport-outcome.test.ts:80-89`, `reconciliation.test.ts:353`); quota pinned as `rate_limited` — E-06 |
| #1659 (comment GOLD F7, G) | 429 may be rate limit or quota: verify semantics; respect retry-after | PARTIAL — E-06 |
| #1659 (comment GOLD F8, G) | Core budget exhausted before business limit → visible technical halt/DLQ, redrive with same guards | MET (`CORE_DELIVERY_DEAD` via Core read, `resend.md:178-190`) |
| #1659 (comment GOLD F9, AC4) | No invented universal recovery numbers, no polling loop | MET for recovery (`no-invented-recovery-numbers.test.ts`); diagnostic threshold E-09 |
| #1660 (comment GOLD F2, AC6) | Operator AND source owner can tell unresolved effect, failure, missing policy, limit, technical unavailability; source owner gets the relevant outcome | PARTIAL — E-10 (source outcome feed shows neither Core state nor `configuration`) |
| #1660 (comment GOLD AC7) | Tests: undecidable effect, late evidence, DLQ redrive, unauthorized resend refused | MET (`unknown-outcome-redelivery.test.ts:112-280`, `late-provider-answer.test.ts`, `resend-admission.test.ts`) |
| #1660 (comment GOLD F7, AC4) | Explicit Resend refused for unknown/contradictory/pending original | MET (`RESEND_ORIGINAL_EFFECT_UNKNOWN`, `unknown-outcome-redelivery.test.ts:277`) |
| #1660 (comment GOLD BDD "operator investigates") | Scoped permission shows the known facts and stop reason, no secret/body | PARTIAL — E-05 (field group held by no role) |

## Findings

### E-01 [T3][INCORRECT] A PREPARED attempt that never got a call permit is reported as "submitted / effect unknown" forever, although the code's own permit boundary proves nothing was sent; the message is stuck with no path forward (tier lowered after the GOLD comments)
- Issue/AC: #1598 "D22 umí doložit, zda poskytovatel zprávu převzal, odmítl, … nebo výsledek neznáme" and glossary "Provider Submission: Skutečné předání requestu" (only a real request is a submission); #1658 "Definovat důkaz prokázaného nepřijetí a jeho vazbu na konkrétní pokus" (define proof of non-submission per attempt); #1605 "Každý důležitý bod přerušení má popsaný známý stav, možný externí účinek a povolený další krok"; #1660 "Oprávněný pracovník rozumí důvodu zastavení a dostupným schváleným krokům".
- Code:
  - The call is made only by the one holder and only after `worker_authorize_call` COMMITTED a `delivery_attempt_calls` row (`process-intent-handoff.ts:1162-1202`, `:1587-1601`; comment `:1570-1580`). After `prepared_at + lease` the routine can never write a permit (`drizzle/20261130123846_enforce-call-permit-stops/migration.sql:66-74`, WINDOW_CLOSED). So "no permit row and window closed" means provably no request.
  - Yet the step classifies such an attempt as `PREPARED_WITHOUT_PERMIT` (`process-intent-handoff.ts:942-954`) and fails the delivery until `dead`, with `PreparedWithoutCallPermit` claiming "It proves neither that nothing was sent nor that something was" (`src/handoff/prepared-without-call-permit.ts:3-7`).
  - History maps every `PREPARED` attempt to `status: PROVIDER_SUBMITTED`, `technical: SUBMISSION_STARTED`, `effect: UNKNOWN` without reading `authorizedAt` (`src/domain/history/delivery-result.ts:82-87`, `timeline.ts:479-484`; `authorizedAt` is decoded in `history/stored-intent-facts.ts:29` but never used by history). Diagnosis then shows `EFFECT_UNKNOWN_RECONCILIATION_REQUIRED` / `RECORD_QUALIFIED_EVIDENCE` (`diagnosis.ts:114-116`).
  - Nothing ever settles it: `worker_close_unanswered_attempt` runs only after a `NON_ACCEPTANCE_PROVEN` observation (`recovery/reconcile-provider-evidence.ts:105-118`), ignores the permit table and writes `INDETERMINATE no_answer_recorded` (`drizzle/20261130104504_…/migration.sql:189-233`). Resend never produces evidence for a request that was never made.
  - Tests lock the behaviour: `call-boundary.test.ts:256-283` ("lost acknowledgement of the begin", "crash before the call permit") assert the attempt stays `PREPARED` forever, "no no-request claim".
- Gap: a worker crash or lost BEGIN acknowledgement between begin and permit (a normal restart case of #1656) leaves e.g. a password-reset e-mail permanently unsent, while the history and source feed say it was submitted with an unknown effect and point the operator at evidence that can never arrive. That is a false submission fact, and a proven non-submission is not handed to D21's continuation (#1658).
- Fix for the follow-up PR: add a routine (or extend `worker_close_unanswered_attempt`) that, under the intent lock, finishes a `PREPARED` attempt as `NOT_ATTEMPTED` / `CALL_NOT_AUTHORIZED` when (a) its binding row exists (post-#1656 attempt, so legacy unbound rows stay unknown), (b) no `delivery_attempt_calls` row exists and (c) `clock_timestamp() >= prepared_at + lease`; call it from the step where it now returns `PREPARED_WITHOUT_PERMIT` after the window. In history, map `PREPARED` without `authorizedAt` to `PREPARED` (not `PROVIDER_SUBMITTED`). Replace the two `call-boundary.test.ts` cases with: after the window the attempt becomes `NOT_ATTEMPTED`, the next delivery begins attempt 2 through `PRIOR_NOT_ATTEMPTED` with Current gates, exactly one provider call in total. Correct `prepared-without-call-permit.ts` and `MESSAGING_ADAPTER.md:265-267`.
- Comments (follow-up pass): the binding text pulls both ways. Against the fix: the #1598 domain model "Po restartu existuje lokální PREPARED záznam bez rozhodného provider výsledku → Stav záznamu neprokazuje absenci requestu" and "Proven No-request — _Avoid_: prokázáno pouze názvem PREPARED"; #1656 dodatek BDD "Nejasný ack před providerem … nevydá preparation status za no-request". For the fix: #1656 dodatek rule 3 "Pre-effect preparation stop je známá absence pouze tehdy, pokud ji skutečná boundary dokládá" (a preparation stop is a known absence when the real boundary proves it); #1656 GOLD G "Po commitu attemptu, před call: Jen doložený no-request…"; #1605 dodatek BDD "jedno prokazatelně před provider boundary … první má doložený přípravný stop". The code DOES keep the spec's letter (PREPARED is never read as no-request by name or by the worker's own memory). The finding is only that the durable permit boundary (no `delivery_attempt_calls` row after the DB window closed) is exactly the "skutečná boundary" proof the dodatek allows, and the code ignores it. The `PROVIDER_SUBMITTED` label for an attempt that never held a permit stays a false submission fact under the #1598 glossary either way. Hence T3, not T2.
- Fix note: the fix must decide from the durable permit table and the DB clock only, never from the worker's own state or the PREPARED name, so it does not violate the "Nejasný ack" BDD.
- Confidence: MEDIUM (logic HIGH; whether the owner wants the permit table read as proof is a judgement) · Ruling: none

### E-02 [T3][INCOMPLETE] The provider call is started with any positive remaining budget, so a slow owner phase manufactures an unknown outcome that can never be resolved
- Issue/AC: #1657 "Zakázat automatické založení nového pokusu … pouze kvůli nejistotě" together with #1605 "Vymezit, kdy může adapter bezpečně pokračovat a kdy nejprve musí zjistit, zda poskytovatel už zprávu přijal" (avoid creating doubt where it can be avoided); #1659 "Určit … následný postup po vyčerpání dostupných možností".
- Code: `process-intent-handoff.ts:1593-1599` refuses only when `remainingMs <= 0`; `callHandoff` (`:795-815`) then cuts the call at `remainingMs` and records `INDETERMINATE` / `timeout`. The window starts at `startedAt` before all owner calls (`:1655-1672`), and "Communications bounds no release, source or document call itself" (`MESSAGING_ADAPTER.md:323-324`). The Resend transport needs up to 10 s (`resend.ts:22`).
- Gap: with e.g. 50 ms left the request is sent, Resend may accept it, the answer is cut, and with Resend (no lookup) the message stays unresolved forever; a clean `NO_TIME_LEFT` refusal (proven non-submission, intent continues) was available instead.
- Fix: refuse with `NO_TIME_LEFT` unless the remaining budget covers the transport's own declared per-submission timeout (expose it from the adapter binding, e.g. `ProviderBinding.callTimeoutMs`, so no new invented number appears in Communications); add a test with a stalled owner that leaves less than the transport timeout.
- Comments: #1605 dodatek BDD "Přerušení přípravy versus možný send" (a processing provably before the provider boundary must end as a documented preparation stop, not as an unknown) and #1656 GOLD F5 (the call is bounded by the remaining lease) — the code honours the bound but turns an avoidable preparation stop into a permanent unknown.
- Confidence: MEDIUM · Ruling: none

### E-03 [T3][MISMATCH] An adapter-chosen category (`configuration`, `NOT_ATTEMPTED`) starts new attempts without any approved recovery rule, bounded only by Core's generic redelivery budget (5 per redrive)
- Issue/AC: #1658 "adapter nesmí vlastní chybovou kategorií obejít schválenou recovery policy"; #1659 "Počet pokusů, časování a konec automatické obnovy odvodit ze schváleného owner workflow … nikoli z univerzálních defaultů".
- Code: `retry-eligibility.ts:81-93` (`NOT_ATTEMPTED` → `CONTINUE` with `PRIOR_NOT_ATTEMPTED` for policy `NONE`); `process-intent-handoff.ts:1484-1486` (`CONFIGURATION_DUE` fails the delivery so Core redelivers); `outbox-worker-defaults.ts:16-24` (`maxAttempts: 5`); test `unknown-outcome-redelivery.test.ts:349-381` (Auth-like type with `NONE` gets 5 attempts, then 5 more after a redrive, each with its own protected release).
- Comments: #1658 GOLD F3 "D21 followUpOf nepovažuje chybějící deployment config za automaticky časově řešitelný retry" (D21's follow-up does not treat a missing deployment configuration as a retry that resolves itself with time) and #1658 dodatek rule 5 "No-request continuation zůstává dosavadní úzkou owner cestou". The PR changed exactly that: before it, `followUpOf` returned `NONE` for every non-`REJECTED` answer (`git show 24eeb00751^:app/verticals/communications/src/handoff/process-intent-handoff.ts:954-976`, `if (state !== 'REJECTED' …) return 'NONE'`); now `UNAVAILABLE configuration` returns `CONFIGURATION_DUE` (`process-intent-handoff.ts:1484-1486`), which fails the delivery (`HandoffConfigurationUnavailable`) so Core redelivers it on its backoff, creating a new attempt with a new protected release each time.
- Gap: the count and cadence of these automatic attempts come from Core's generated defaults, not an owner rule, contrary to the GOLD baseline. No request is made, so no duplicate e-mail can result.
- Fix: none required by the ruling; optionally record the continuation reason explicitly as "proven non-submission (owner ruling #1634)" in the retry link, and update the docs (E-07).
- Confidence: HIGH · Ruling: RULING-ACCEPTED (#1634 / OD "automatic new attempt after a PROVEN non-submission, also for Auth types without a retry rule: CONFIRMED, keep")

### E-04 [T3][FALSE-CLAIM] The provider matrix's "Resend (current)" column contradicts the shipped refusal mapping
- Issue/AC: #1659 AC1 "Existuje provider matice schopností, omezení a nepodporovaných případů s dohledatelnou autoritou".
- Code: `app/docs/architecture/MESSAGING_ADAPTER.md:815-816` says Resend `Rejected` = "429 and any other 4xx", `Unavailable` = "5xx". `app/packages/email-delivery/src/resend.ts:229-245` maps only 400/401/403/404/405/422 → `provider_rejected`, 429 → `rate_limited`; every other 4xx (409 idempotency conflicts included) → `provider_unavailable` (unknown). The column also mixes pre-PR main behaviour with the PR's new redirect handling (`:817`).
- Gap: the one matrix that names the in-scope provider tells a reader that a 409 is a proven refusal, which the code (correctly) treats as unknown. A later port that follows the doc would re-introduce an unsafe retry.
- Fix: rewrite the Resend column from `resend.ts:224-245` (list the six refusal statuses, 429, "every other 4xx and 5xx: unknown", redirect: unknown), or replace it with a link to `resend.md`.
- Confidence: HIGH · Ruling: none

### E-05 [T3][INCOMPLETE] For an unresolved outcome the only "permitted next step" has no operator action in production
- Issue/AC: #1660 "Stanovit, jak lze doplnit nový důkaz a kdo může požádat o existující source-owned obnovu" (how new evidence can be added); AC2 "Oprávněný pracovník rozumí důvodu zastavení a dostupným schváleným krokům".
- Code: `diagnosis.ts:114-116` → `RECORD_QUALIFIED_EVIDENCE`; the only evidence path is the Resend webhook (`resend.md:57-77`, operator steps `:90-92`), which is mounted but not registered at Resend (`MESSAGING_ADAPTER.md:1053`, gap table). The attempt-level detail (`providerCorrelation`) is behind `communications.core.message-history-provider-correlation.read`, which "No role holds … until its owner adopts it" (`resend.md:84-88`; `topology/authorization-catalog.json:15931`).
- Gap: an operator is told to record evidence but has no means to (no manual evidence entry, no registered webhook), and in production no role can see which attempt/provider/reference is affected. Ruling 4 accepts "unknown stays unknown" for #1657/#1658 only; ruling 11 covers only the Core read.
- Fix: either name a concrete operator procedure (register the endpoint + replay in Resend, with the role that may read `providerCorrelation`) in the history's step vocabulary and `DEPLOYMENT.md`, or record the gap as an explicit owner handoff on #1660 instead of counting it met.
- Confidence: MEDIUM · Ruling: none (partly covered by ruling 4 only for #1657/#1658)

### E-06 [T3][INCOMPLETE] Rate limit and quota are not handled as the provider documents them
- Issue/AC: #1659 "Určit podmínky a limity reconciliation dotazů, zpracování rate limitu a následný postup po vyčerpání dostupných možností".
- Code: `resend.ts:239-241` maps every 429 to `rate_limited`, discarding `retry-after` and the quota codes; `resend.md:49-54` itself says "A later decision has to handle quotas first".
- Comments: #1659 GOLD F7 "429 může znamenat rate limit nebo quota condition; ověřit konkrétní semantics" and "rate-limit headers včetně retry-after slouží k respektování skutečné provider API kapacity"; #1605 GOLD F12 "retry-after vyžaduje ověření skutečného deploymentu". The unit test pins the conflation instead: `packages/messaging-adapter/tests/unit/transport-outcome.test.ts:80` expects `429 daily_quota_exceeded` → `rejected('rate_limited')`.
- Gap: daily/monthly quota is indistinguishable from a per-second rate limit; under any future approved rule Core's 1–60 s backoff would spend the attempt limit against a quota that resets next day. Harmless today only because no type has a rule.
- Fix: classify `daily_quota_exceeded` / `monthly_quota_exceeded` apart (a closed reason that halts, `PERMANENT` or `REFUSAL_UNCLASSIFIED`), and carry nothing else; add unit cases.
- Confidence: HIGH (code), effect LOW today · Ruling: none

### E-07 [T3][FALSE-CLAIM] Docs and a test still say the proven-non-submission continuation "awaits product-owner confirmation"
- Issue/AC: #1658 AC5 / #1605 (the decision and its authority must be traceable).
- Code: `app/docs/architecture/MESSAGING_ADAPTER.md:931-938` ("**Awaiting product-owner confirmation.** … The product owner has not confirmed that reading"), `:949-952` ("See the open confirmation above"); `verticals/communications/tests/integration/unknown-outcome-redelivery.test.ts:350` ("PINNED, AWAITING PRODUCT-OWNER CONFIRMATION").
- Gap: the owner confirmed it (owner-rulings: "#1634 / OD … CONFIRMED by the user, keep"). The docs present a decided rule as open.
- Fix: replace both texts with the ruling (date, scope: proven non-submission only, Auth `NONE` types included).
- Confidence: HIGH · Ruling: RULING-ACCEPTED (the behaviour); the stale text is not covered

### E-08 [T4][EXTRA] The Core delivery-state Read publishes an unindexed "backlog" form that no caller needs
- Issue/AC: ruling 11 "build the tenant-scoped, read-only Core read of outbox delivery state"; #1605 exclusion "Zavádění další frontové platformy bez doložené potřeby".
- Code: `app/packages/core-runtime/src/generated-reads/delivery-state.ts:121-131` (`subjectResourceIds` optional; without it the query walks every event of the type in the Tenant and sorts on an expression "which no index serves"); `sdk/core-operations.ts` `OutboxDeliveryStateRequestSchema.subjectResourceIds` optional. The only caller always names ids (`verticals/communications/src/api/message-history-core-delivery.ts:19-28`, `:62-67`).
- Gap: beyond what ruling 11 needs; any module can call the published operation in-process and trigger a full-type scan per request (bounded only by a 30 s timeout). Isolation is correct (module and Tenant bound by Core, `core-route.ts`, `module-operation-execution.ts` `bindsCaller`), so this is cost, not a leak.
- Fix: make `subjectResourceIds` required (drop the backlog form and its `cursor` for it) until a caller with a supporting index exists.
- Confidence: HIGH · Ruling: RULING-ACCEPTED (ruling 11) for the Read itself; the backlog form goes beyond it. Harmless-to-low risk.

### E-09 [T4][EXTRA] "Stalled delivery" threshold derived from Core's redelivery defaults
- Issue/AC: #1605 "Připravit pravidla recovery … bez vymyšlených společných počtů a časových limitů".
- Code: `verticals/communications/src/handoff/outbox-worker-defaults.ts:26-41` (`OUTBOX_WORKER_DUE_SLACK_MS` = 60 s, `OUTBOX_WORKER_RUNNING_LIMIT_MS` = 90 s) used by the history to set `CORE_DELIVERY_STALLED` / `NEEDS_REEVALUATION`.
- Gap: diagnostic only (authorises nothing), but it assumes a worker poll interval it cannot read; with `OUTBOX_WORKER_POLL_INTERVAL_MS` > 60 s healthy deliveries show as stalled (documented in `resend.md:170-178`).
- Fix: none required; optionally read the poll interval from the Core read's answer or label the state "possibly stalled".
- Confidence: HIGH · Ruling: none. Harmless.

### E-10 [T3][INCOMPLETE] The source owner's outcome feed cannot tell a dead / broken-configuration message from one in progress
- Issue/AC: #1660 GOLD F2 "Oprávněný operátor nebo source owner musí umět odlišit unresolved effect, skutečně prokázaný permanent/temporary failure, missing policy, recovery limit a technickou nedostupnost" (operator or source owner must be able to tell these apart); AC6 "Source owner dostane relevantní outcome pro jeho schválené workflow" (comment).
- Code: the history Reads add `configuration`, `CORE_DELIVERY_DEAD` and `NEEDS_REEVALUATION` (`app/verticals/communications/src/domain/history/diagnosis.ts:89`, `app/verticals/communications/src/history/core-delivery-facts.ts:21-23`, `:68`), but "The source outcome feed shows neither and still carries no reason, so a source with a required message cannot see it from the feed" (`app/docs/architecture/MESSAGING_ADAPTER.md:926-929`) and "The source outcome feed reads no Core state and keeps its own attention" (`app/docs/integrations/resend.md:184`). In `domain/history/source-outcome.ts:52` `PROVIDER_SUBMITTED` and `INDETERMINATE` both become `UNKNOWN`, and a dead `configuration` message stays `PREPARED` / in progress.
- Gap: a source owner with a required message (e.g. Auth, invitation #326) gets "in progress" for a message whose delivery is dead because the provider configuration is broken, and the same `UNKNOWN` for "call in flight" and "effect unresolvable". It cannot start its own workflow (#1403 required-failure handoff) from the feed.
- Fix: carry the derived headline reason and `permittedNextStep` (already computed by `diagnosisOf`) on each feed item, and at least `CORE_DELIVERY_DEAD` for a message whose delivery is dead, through the same Core delivery-state Read the history uses; add a feed test for the broken-configuration and unresolved cases.
- Confidence: HIGH (doc states it; code consistent) · Ruling: none (ruling 11 built the Core read for the history; it says nothing about the feed)
