# Lane D — issues #1598 (global rules), #1604, #1651, #1652, #1653, #1654, #1655

Static reading of worktree `24eeb00751`. Main code read: `app/packages/messaging-adapter/src/{resend-callback,webhook-routes,signing-secret,provider-reference,transport}.ts`,
`app/verticals/communications/{api/provider-webhook/handlers.ts,shared/provider-webhook-api.ts,shared/api.ts,api/index.ts}`,
`app/verticals/communications/src/integrations/resend/{resend-webhook.service,resend-evidence-ingest,resend-webhook-routes}.ts`,
`src/actions/ingest-provider-observation.action.ts`, `src/history/provider-observations.ts`, migrations
`20261130171818_match-suppression-contact-evidence`, `20261205124136_observation-drop-cause`, `20261205140742_observation-replay-drop-cause`,
`src/domain/history/{timeline,delivery-result}.ts`, the tests named below, and `app/docs/architecture/MESSAGING_ADAPTER.md` §Provider callbacks,
`app/docs/integrations/resend.md`, `app/docs/architecture/DEPLOYMENT.md:358-364`.

## Coverage

| Issue | AC / requirement (short) | Verdict |
|---|---|---|
| #1598 | Callback never causes a blind re-send / second provider | MET: ingest routine never creates/finishes an attempt (`provider-observations.ts:18-22`, migration `20261205140742…:5-95`); route never sends |
| #1598 | No PII/secret/body in logs or replies | MET for logs/replies (`handlers.ts:23-41`, `resend-webhook.service.ts:56-102`); span residual → D-08 (T2; ruling 9 covers #1636 only) |
| #1604 | Distinguish acceptance / delivery / bounce / undeliverable / unknown | MET with deviations D-02, D-05 |
| #1604 | Path verified result → exact attempt → public D21 op, no 2nd history | MET (`resend-evidence-ingest.ts:69-113` runs the owner's `ingest-provider-observation` Action in-process) |
| #1604 | Earlier true facts kept on later bounce / conflict | MET (append-only; `CONFLICT` keeps first row, migration `…140742:51-62`) |
| #1604 | Acceptance examples: one attempt, several attempts of one intent, same external id in different accounts | MET (`provider-callback-handoff.test.ts:752`, `resend-callback.test.ts:174`) |
| #1651 | Real provider method (Svix HMAC over `id.timestamp.body`), raw bytes | MET (`resend-callback.ts:131-165`; test `provider-callback-handoff.test.ts:340`) |
| #1651 | Cases: valid sig, changed body, missing config, wrong account, repeat | MET (`resend-callback.test.ts:63-150`, `resend-webhook.test.ts:85-185`) |
| #1651 | Timestamp window / replay justified, legitimate redelivery kept | MET (±5 min on signed time only; replay = same `svix-id` → same invocation key / `DUPLICATE`) |
| #1651 | Unverified input cannot change attempt or suppress | MET |
| #1651 | No trust fallback by IP/URL/free tenant id | MET (route entry is the only scope source; tag tenant must agree, `resend-callback.ts:284-292`) |
| #1651 | Safe handling of input size/structure | INCOMPLETE → D-01 |
| #1651 | Secret rotation, diagnostics without secrets | MET (`webhook-routes.ts:7-17,50-93`; two secrets accepted) |
| #1652 | Correlation table with authority of each value | MET (doc `MESSAGING_ADAPTER.md:613-624`) |
| #1652 | Binding from trusted config + original attempt evidence, not free callback field | MET (tags are server-written and only a claim; DB re-checks tenant/intent/attempt, provider key, provider ref: migration `…140742:20-87`) |
| #1652 | Unknown binding stays unassigned, no guess by address/time/subject | MET (`UNCORRELATED`, `UNBOUND`) |
| #1652 | Foreign tenant/binding: no change, no existence leak | MET (`FOREIGN_TENANT`/`UNBOUND` both 200; `provider-callback-handoff.test.ts:792`) |
| #1652 | Old observation stays on old attempt | MET (attempt from tag; test `…:752`) |
| #1652 | Temporary holding of not-yet-bound notice | RULING-ACCEPTED → D-04 |
| #1652 | No legal-entity scope on ingest | MET (`ingest-provider-observation.action.ts:96`) |
| #1653 | Map of provider events → #1402 evidence, what it does not prove | MET with D-02, D-05, D-07 |
| #1653 | No invented suppression/rejection/unknown observation tags | MET for kinds; contract extension D-06 |
| #1653 | Acceptance ≠ delivery/read/invitation/grant | MET (`email.sent` → `ACCEPTANCE_PROVEN` only) |
| #1653 | Unknown new provider states stay unsupported | MET (`UNSUPPORTED_EVENT`, `UNQUALIFIED_BOUNCE`; test `resend-callback.test.ts:252-285`) |
| #1653 | "If provider offers no proof, say so" | MET (doc: no Resend event proves non-acceptance) |
| #1654 | Callback before response / lost response | MET (`provider-callback-handoff.test.ts:542,578`) |
| #1654 | Same event = one effect; two different events not merged | MET |
| #1654 | Provider time vs OntOS receipt time | MET (`observedAt` = payload `created_at`, `recorded_at` = DB clock) |
| #1654 | Reversed order / contradictory evidence without "last write wins"; ambiguous conflict visible as unresolved | MET per GOLD F4/F5 (owner recordedSeq rule); D-03 withdrawn |
| #1654 | Bounded holding of unassignable evidence | RULING-ACCEPTED (ruling 7) → D-04 |
| #1655 | Uses existing `ingest-provider-observation`, permission scope of caller | MET (workload-only Action, in-process under enrolled system principal) |
| #1655 | Idempotent handover; D21 outage repaired by redelivery, not by re-send | MET (503 on not-taken-over; Core idempotency key = content hash); recovery only via Resend retry (ruling 7) |
| #1655 | Ack of callback separate from "Communications recorded it" | MET (200 only after committed Action; committed refusals logged `PROVIDER_EVIDENCE_NOT_RECORDED`) |
| #1655 | Bounce/suppression no change to Privacy, directory or foreign tenant | MET (`handoff-provider-suppression.test.ts` new cases) but see D-02 |
| #1655 | Missing contract named as handoff at owner | PARTIAL → D-05, D-06 |
| OD-2 | Public route mounted, signature checked | MET (`api/index.ts:166-176`, `shared/api.ts:55`); security residuals D-01, D-08, D-09 |
| #1598 (comment) | GOLD H3: tests follow owner persistence and real transport calls (duplicate/conflict/early/late callback, provider switch) | MET (`provider-callback-handoff.test.ts` runs native PG + production HTTP assembly) |
| #1598 (comment) | BR-07: verified callback, D22 ack and D21 committed ingest are separate | MET |
| #1604 (comment) | GOLD AC5: Core invocation dedupe does not hide a domain conflict; production settlement proven by a public-boundary test | MET (`resend-webhook.service.ts:44-48` content-derived key; `provider-observation-ingest.test.ts:556` public Action → worker → resolution) |
| #1604 (comment) | GOLD AC7: no blanket cross-account/snapshot block | snapshots MET (migration `20261130171818`); accounts → D-13 |
| #1651 (comment) | GOLD AC2: modified body, invalid/missing sig, timestamp, wrong account/secret, missing config, malformed/oversized/unsupported | MET (`resend-callback.test.ts:63-150,252-300`; 413 over HTTP `provider-callback-handoff.test.ts:416`) |
| #1651 (comment) | GOLD AC3: legitimate redelivery / historical event with fresh signature → no duplicate observation, no new attempt | MET (`resend-callback.test.ts:304`, `provider-callback-handoff.test.ts:305`) |
| #1651 (comment) | GOLD F6/AC5: no usable signature/replay material in error/trace paths | → D-08 (raised to T2) |
| #1651 (comment) | GOLD F7: rotation in exact endpoint scope; no open-ended list of historical/revoked secrets | → D-11 |
| #1652 (comment) | GOLD AC1/F3: pre-submission binding exists before a possible effect; tag correlation documented | MET (call permit refuses an attempt without binding, migration `20261130104504…:110-111`; tags `transport.ts:113-115`) |
| #1652 (comment) | GOLD F8: do not let the first callback create the provider authority when the binding is missing | → D-12 |
| #1652 (comment) | GOLD AC4: correlation tag has no secret/PII | MET (UUIDs only) |
| #1653 (comment) | GOLD F3: `email.bounced` → BOUNCED_PERMANENT on a proven permanent rejection; other classes only per evidence | → D-02 (confirmed by GOLD) |
| #1653 (comment) | GOLD F3/AC3: `email.failed` qualified by reason/phase, `delivery_delayed` kept as an owner gap; positive and negative scenarios | → D-05 |
| #1653 (comment) | GOLD F5/F9: no SUPPRESSED-like tag outside the owner contract; the contract gap is solved by #1402/#1396 | → D-06 |
| #1654 (comment) | GOLD F3/AC2: a new signing timestamp is not a new observedAt | MET (`observedAt` = payload `created_at`, `resend-callback.ts:310-311`) |
| #1654 (comment) | GOLD F4/F5: conclusive headline by attempt number + recordedSeq (owner rule), not the provider timestamp; D22 adds no alternative last-write-wins | MET → D-03 withdrawn |
| #1654 (comment) | GOLD F7/AC5: public ingest → outbox → worker settles a recorded reconciliation after a conflict | MET (`reconcile-provider-evidence.ts:77-99` settles from stored facts; test `provider-observation-ingest.test.ts:556`) |
| #1654 (comment) | GOLD F9/AC1/AC6: recoverable, bounded pending evidence | RULING-ACCEPTED (ruling 7) → D-04 |
| #1655 (comment) | GOLD F4/AC3: invocation key lets different content reach D21 as CONFLICT; production client path | MET (`resend-webhook.service.ts:39-48`; test `resend-webhook.test.ts:189`) |
| #1655 (comment) | GOLD AC2: six outcomes + Core authorization/invocation conflict, unavailable, unclear commit | MET (`resend-webhook.test.ts:210`, `resend-evidence-ingest.test.ts:84-108`) |
| #1655 (comment) | GOLD F5: Core duplicate is not assumed RECORDED | MET (`ALREADY_COMMITTED` kept apart, `resend-evidence-ingest.ts:40-43,97-99`) |
| #1655 (comment) | GOLD F6: authentic unsupported event may be safely closed | MET (IGNORED → 200) |
| #1655 (comment) | GOLD F9/AC5: provider-block scope must not merge two account/environment routes; X's block not global, not lifted by delivery via Y; tests for account swap | → D-13 |

## Findings

### D-01 [T2][INCOMPLETE] Public webhook is live without effective body-size, rate or concurrency protection
- Issue/AC: #1651 — "Stanovit bezpečné zacházení s velikostí a strukturou vstupu" (define safe handling of input size and structure); OD-2 approved mounting the route "signature checked" only.
- Code: `app/verticals/communications/api/provider-webhook/handlers.ts:57-72` counts bytes from `request.stream` and checks `content-length`; `handlers.ts:18-21` leaves "how often anyone may call" to the ingress. `api/index.ts:166-176` mounts the route in the production assembly unconditionally. The implementer's own doc states the BFF "reads the whole body of every JSON request into memory before routing, so the 64 KiB cap limits what is verified and decoded, not what is buffered" and "the route has no rate or concurrency limit" (`app/docs/architecture/MESSAGING_ADAPTER.md:576-585`, gap table `:1052`; `DEPLOYMENT.md:363`). Each anonymous request also re-parses the route variable and logs on refusal (`resend-webhook-routes.ts:7-21`, `resend-webhook.service.ts:92-94`).
- Gap: the 64 KiB cap does not bound memory; there is no rate/concurrency/slow-body bound in the repo; "set ingress limits before registering at Resend" is only prose. The route answers anonymous requests as soon as a deployment runs, whether or not a Resend endpoint is registered. Effect: memory and log-flood DoS surface on an unauthenticated public path.
- Fix for the follow-up PR: reject over-cap `content-length` (and chunked bodies over the cap) before the framework buffers them, e.g. a path-scoped middleware ahead of the BFF body parser or a framework body limit for this route. Configure ingress body/rate/concurrency limits for this path in `app/zerops.yaml` / topology, or keep the route unmounted (a config flag that defaults to off) until they exist. Rate-limit or sample the refusal logs.
- Confidence: HIGH (the docs admit it; code confirms there is no limiter) · Ruling: none (OD-2 covers mounting, not the missing protection; the doc's "Platform owner" handoff has no recorded owner ruling)

### D-02 [T2][INCORRECT] A hard bounce for a non-existent address (`Permanent`/`NoEmail`) is recorded as a provider drop, not `BOUNCED_PERMANENT`
- Issue/AC: #1653 — "netvrdil více, než poskytovatel skutečně prokázal … Samostatně popsat … bounce, suppression, trvalé odmítnutí" (state exactly what the provider proved; describe bounce, suppression and permanent rejection separately); #1655 — bounce must be "využitelné stávajícími pravidly" (usable by the existing rules).
- Code: `app/packages/messaging-adapter/src/resend-callback.ts:235-249`. Only `Permanent` + `General` becomes `BOUNCED_PERMANENT`. Every other permanent subtype, including `NoEmail`, becomes `DROPPED_BY_PROVIDER`. The test locks this in (`app/packages/messaging-adapter/tests/unit/resend-callback.test.ts`, case "a Permanent NoEmail bounce" → `failedWith('DROPPED_BY_PROVIDER')`). The doc table repeats it (`MESSAGING_ADAPTER.md:638-639`).
- Gap: Resend's bounce taxonomy (the SES model) defines `Permanent/NoEmail` as the recipient server stating that the address does not exist. That is the clearest address-level hard bounce. `Permanent/General` is the "unspecified" one. The mapping inverts the two. Effects: (a) the history shows "dropped by provider" for a recipient-server rejection; (b) the #1396 provider block, which reacts only to `BOUNCED_PERMANENT` (migration `20261130171818_match-suppression-contact-evidence/migration.sql:30-34`), never stops later messages to a non-existent address.
- Fix for the follow-up PR: map `Permanent/NoEmail` to `BOUNCED_PERMANENT` and confirm the rest against the Resend bounce page (`MessageRejected` is a recipient-server rejection of the content, not a provider drop; it may need a contract value from #1402). Update the test and doc table. A redelivered event that was stored under the old mapping would then come back as a `CONFLICT` that Resend evidence can never settle (`resend.md:73-75`), so add a forward migration that accepts it as `DUPLICATE`, like `observation-replay-drop-cause`.
- Confidence: MEDIUM (provider docs not fetched in this static audit; the mapping itself is HIGH) · Ruling: none
- Follow-up pass (comment): #1653 GOLD F3 maps `email.bounced` to "DELIVERY_FAILED / BOUNCED_PERMANENT při doloženém permanentním odmítnutí; jinou klasifikaci použít jen podle skutečné provider evidence, včetně rozlišení provider suppression" (a proven permanent rejection is BOUNCED_PERMANENT; another class only on real evidence, such as the suppression subtypes). The code inverts the default: every permanent bounce except `General` becomes a drop, including one without a subtype (`resend-callback.ts:246`; test case "a Permanent bounce without a subtype" → `DROPPED_BY_PROVIDER`). The GOLD confirms the finding independently of the provider docs. Confidence raised to HIGH; tier stays T2.

### D-03 [WITHDRAWN after comments — was T3] (kept for traceability)
- #1654 GOLD F4 says "Pro conclusive delivery headline používá attempt number a recordedSeq, nikoliv provider timestamp samotný" (the conclusive headline uses attempt number and recordedSeq, not the provider timestamp). GOLD F5 says "Dvě conclusive delivery-class observations se interpretují podle D21 owner pravidel" (two conclusive delivery-class observations are interpreted by the D21 owner rules). The recordedSeq ordering in `timeline.ts:408-424` is therefore the specified owner rule, and D22 added no alternative last-write-wins. Both facts are preserved and `outOfOrder` is flagged. No finding. The cross-account side of "a later delivery lifts a block" is D-13.

### D-03-original (superseded text) Contradictory delivery facts are decided by ingestion order, not flagged as unresolved
- Issue/AC: #1654 — "Pokrýt opožděná, mimo pořadí doručená a obsahově rozporná oznámení bez obecného pravidla „poslední zápis vyhrává“" (cover late, reordered and contradictory notices without a "last write wins" rule) and "Nejednoznačný konflikt je viditelný jako nevyřešený" (an ambiguous conflict shows as unresolved).
- Code: conflicts are detected only for the same `(attempt, providerKey, observationKey, kind)` (migration `20261205140742…:37-62`). A `DELIVERY_PROVEN` and a permanent `DELIVERY_FAILED` for the same e-mail come as different `svix-id`s, so both are recorded. The headline then takes whichever was ingested last (`app/verticals/communications/src/domain/history/timeline.ts:25-29,408-424,472-474`). The provider block takes the latest by `recorded_seq` too (migration `20261130171818…:22-36`: "a later DELIVERY_PROVEN lifts it"). Only `outOfOrder` on timeline entries hints at the reversal.
- Gap: Resend retries failed webhook deliveries (5 s, 5 min, 30 min, …), so a `delivered` delivery that fails and is retried can arrive after the `bounced` event. The headline then reads `DELIVERED`, `needsReconciliation` stays false, and the block is lifted. Effectively last-ingested wins. The rule is in the D21 projection, which existed before this PR, but D22 #1654 owns the scenario "two contradictory proofs".
- Fix for the follow-up PR: treat "a delivery and a conclusive failure for the same attempt/providerRef" as a contradiction (`INDETERMINATE` + `EFFECT_UNKNOWN_RECONCILIATION_REQUIRED`) unless one is ordered by a provider-proven sequence. Or record it as a named handoff on #1402 and add a reversed-order integration test (bounce then delivered) that asserts the chosen behaviour.
- Confidence: MEDIUM · Ruling: none

### D-04 [T3][INCOMPLETE] No bounded store for not-yet-assignable evidence; unassignable callbacks are acknowledged and dropped
- Issue/AC: #1654 — "Stanovit omezené bezpečné uchování dosud nepřiřaditelné evidence a následné přiřazení pouze po prokázání vazby" (bounded safe holding of evidence that cannot be assigned yet); #1652 — "Popsat bezpečné dočasné zacházení s oznámením, jehož vazba se ještě nepropsala" (describe safe temporary handling of a notice whose binding is not stored yet).
- Code: `resend-webhook.service.ts:96-101` (IGNORED → 200) and `:71-77` (`UNBOUND`/`PROVIDER_MISMATCH`/`NOT_SUBMITTED`/`CONFLICT` committed → 200, log only). There is no store; pending evidence exists only in Resend's retry (`MESSAGING_ADAPTER.md:656-661`).
- Gap: evidence is lost once Resend gives up. Acknowledged-but-unbound evidence can only come back through a manual Resend replay. Because the attempt is committed before the call (#1656), an `UNBOUND` today is permanent rather than "not yet propagated", so the practical risk is low.
- Fix for the follow-up PR: none required by the ruling. Keep the residual in the gap table (it is in prose only, not in `MESSAGING_ADAPTER.md:1039-1055`).
- Confidence: HIGH · Ruling: RULING-ACCEPTED (ruling 7, 2026-12-04, #1654 AC1/AC6)

### D-05 [T3][MISSING] `email.failed` / `email.delivery_delayed` have no observation and are not a named handoff to #1402
- Issue/AC: #1655 — "Neznámý či nepodporovaný provider stav nepřekládat na smyšlený důkaz; nutné doplnění smlouvy patří #1402" (an unsupported state must not be invented; the needed contract addition belongs to #1402) and AC "Chybějící veřejný kontrakt je pojmenovaná návaznost u původního vlastníka" (a missing contract is a named handoff to the owner).
- Code: `resend-callback.ts:195,326-329` ignores them (`UNSUPPORTED_EVENT`, test `resend-callback.test.ts:263-279`). The doc mentions the gap only in prose (`MESSAGING_ADAPTER.md:644-646`). It is missing from the "Gaps and their owners" table (`:1039-1055`) and from `resend.md`.
- Gap: a send that Resend later reports as failed stays `PROVIDER_ACCEPTED` in the history indefinitely, with no tracked owner action.
- Fix for the follow-up PR: add a gap row (owner #1402/#1396). Propose the contract value, e.g. a `DELIVERY_FAILED` class for a provider-reported send failure after acceptance, if #1402 agrees.
- Confidence: HIGH (code/doc), MEDIUM (effect) · Ruling: none
- Follow-up pass (comment): #1653 GOLD F3 says `email.failed` should be qualified by reason and phase: "DELIVERY_FAILED / DROPPED_BY_PROVIDER pouze je-li doložen drop po přijetí" (only when a drop after acceptance is proven). `email.delivery_delayed` "bez odpovídajícího existujícího kind zachovat jako nepokrytou technickou evidence / owner gap" (with no matching kind, keep it as uncovered evidence / an owner gap). GOLD AC3 asks for positive and negative qualification scenarios for delay, failed and suppressed. GOLD AC6 asks that uncovered meanings be "explicitně handed off na #1402/#1396/#1655" (explicitly handed off). The code never looks at the `email.failed` reason, so no failed event can ever become a qualified drop. Only negative tests exist (`resend-callback.test.ts:263-279`). The handoff exists only as one sentence in prose. Tier stays T3; fix also: read the `email.failed` reason and map a proven after-acceptance drop to `DROPPED_BY_PROVIDER`, with positive and negative tests.

### D-06 [T3][MISMATCH] D22 extended the #1402 owner contract with a suppression cause (`dropCause: PROVIDER_SUPPRESSION_LIST`)
- Issue/AC: #1653 — "Suppression, rejection ani unknown se nesmějí vymyslet jako nové observation tagy" (suppression must not be invented as a new observation tag); #1655 — "Provider suppression zohlednit jen v přesném doloženém významu podporovaném owner kontraktem … nutné doplnění smlouvy patří #1402" (use provider suppression only in the meaning the owner contract supports; contract additions belong to #1402).
- Code: `app/packages/communications-contracts/src/message-handoff.ts` (new `ProviderDropCauseSchema`, `dropCause` on `DELIVERY_FAILED`); DB check and replay rule in migrations `20261205124136_observation-drop-cause` and `20261205140742_observation-replay-drop-cause`; producer `resend-callback.ts:224-246`; timeline `timeline.ts:283-287`.
- Gap: it is a field, not a new kind, and #1672 AC needs "provider suppression" to be distinguishable. Still, the published owner contract and its DB constraints were changed in the D22 delivery, and no owner ruling for HR-35 is recorded in `owner-rulings.md`. It also creates an ordering hazard (`DEPLOYMENT.md:364`: mixed-version releases produce `CONFLICT`s).
- Fix for the follow-up PR: record the #1402 owner acceptance of the field (or move it under a #1402 issue). Keep the deploy-order note.
- Confidence: MEDIUM · Ruling: none
- Follow-up pass (comment): #1653 GOLD F5 says "nevymýšlet observation tag REJECTED, UNKNOWN, SUPPRESSED nebo DELAYED mimo owner contract" (invent no such tag outside the owner contract). GOLD F9 and #1655 GOLD F8 say "Potřebný přesný Current provider-fact contract doplní D21 #1396/#1402 v owner scope; nevytvářet provizorní druhý status model" (D21 #1396/#1402 adds the needed provider-fact contract in owner scope). The addition is inside the owner contract file but was made by the D22 delivery without a recorded #1402/#1396 decision. Still T3, confidence MEDIUM.

### D-07 [T3][FALSE-CLAIM] The mapping table in MESSAGING_ADAPTER.md omits the suppression cause the code emits
- Issue/AC: #1653 — "Mapovací tabulka obsahuje zdroj důkazu, přesný význam …" (the mapping table states the evidence source and exact meaning).
- Code: `app/docs/architecture/MESSAGING_ADAPTER.md:636-642` says `email.suppressed` → `DELIVERY_FAILED, DROPPED_BY_PROVIDER` and "`Permanent` otherwise → `DROPPED_BY_PROVIDER`". The code emits `dropCause: PROVIDER_SUPPRESSION_LIST` for `email.suppressed` and for `Permanent/Suppressed|OnAccountSuppressionList` (`resend-callback.ts:224-246`). `resend.md:125-131` is correct.
- Fix for the follow-up PR: add the `dropCause` rows to the table (and fix the D-02 rows).
- Confidence: HIGH · Ruling: none

### D-08 [T2][INCOMPLETE] (raised from T3 after comments) A 5xx server span of the webhook carries the raw request, including `svix-signature`
- Follow-up pass (comment): #1651 GOLD F6 says "Nezveřejnit signing secret, použitelné signature/replay materiály … ani raw exception v běžném logu" (do not expose the signing secret or usable signature/replay material). GOLD AC5 says "běžné error/trace paths neodhalí credentials nebo raw PII/payload" (ordinary error and trace paths reveal no credentials or raw PII/payload). Ruling 9 literally accepts this residual for #1636 AC1 only, so it does not cover #1651 AC5. The leak is latent (no exporter), so T2 rather than T1. Fix: redact or replace the failure value of the webhook's server span (or disable tracing of the request object for this route) before any exporter is added, and add a canary test.
- Issue/AC: #1598/#1636 (no secrets in evidence); #1651 — "diagnostiku bez zveřejnění tajemství" (diagnostics without exposing the secret).
- Code: the route answers 503 for not-taken-over or a defect (`handlers.ts:100-114`). The doc states Effect's HTTP tracer puts the request object, signature included, into the failed span and that the `RedactedNames` annotation (`shared/provider-webhook-api.ts:36`) does not apply to it (`MESSAGING_ADAPTER.md:567-570`).
- Gap: latent leak, inactive while no span exporter exists.
- Fix for the follow-up PR: keep HR-40/HR-46 as a gate before any exporter is added.
- Confidence: HIGH (self-documented) · Ruling: PARTIAL — ruling 9 accepts it for #1636 AC1 only; not covered for #1651 AC5/F6

### D-09 [T3][INCORRECT] An authentic but unreadable event is answered 400, so Resend retries a poison event and a payload-shape change fails every callback
- Issue/AC: #1651 — "bezpečné zacházení s … strukturou vstupu a s neznámým typem události" (safe handling of input structure and unknown event types).
- Code: `resend-callback.ts:271-272,326,330` → `EVENT_UNREADABLE` → `handlers.ts:102` → 400. The tags are decoded as an object (`resend-callback.ts:206-212`), which was never checked against real Resend (doc `MESSAGING_ADAPTER.md:625-627`).
- Gap: a signed event that is authentic but can never be read is redelivered through the whole retry schedule and counts toward endpoint auto-disable. If Resend's real `tags` shape differs (for example an array), every correlated event fails, and once the endpoint is disabled the evidence of all tenants on it is lost.
- Fix for the follow-up PR: acknowledge an authentic, permanently unreadable event (200 plus a closed log code, like `IGNORED`) and keep non-2xx for transient failures only. Accept both tag shapes or confirm the shape from the provider contract.
- Confidence: LOW-MEDIUM · Ruling: partly LIVE EVIDENCE ruling (no live run); the 400-vs-ack choice is not covered

### D-10 [T4][EXTRA] The sender is gated on the webhook route list (sending stops when the callback config is wrong)
- Issue/AC: no #1651/#1652 AC asks that a send be refused when its webhook route is missing. #1652 only asks that the bindings be listed.
- Code: `app/packages/messaging-adapter/src/configuration.ts:142-151,182-206` (`PROVIDER_SENDER_WITHOUT_WEBHOOK`); `DEPLOYMENT.md:362` ("An empty or unreadable value stops every sender").
- Assessment: intentional and fail-closed (prevents sends whose callbacks would be refused), but it couples outbound availability to inbound configuration. One malformed entry in `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS` stops every tenant's sending. Risky but defensible; the #1638 lane should confirm that the owner wants it.
- Confidence: HIGH · Ruling: none

## Findings added in the follow-up pass (from GOLD comments)

### D-11 [T3][INCOMPLETE] Signing-secret rotation accepts an unbounded list of secrets per route
- Issue/AC: #1651 GOLD F7 (comment) — "Podporovaný přechod musí být doložen skutečným provider mechanismem; neakceptovat neurčitý seznam historických či revoked tajemství" (the supported transition must follow the provider's real mechanism; do not accept an open-ended list of historical or revoked secrets).
- Code: `app/packages/messaging-adapter/src/webhook-routes.ts:32-39`. `signingSecrets: Schema.NonEmptyArray(...)` has no upper bound, and every listed secret is tried (`resend-callback.ts:153,157`). Only the doc says "list the old and the new one, then remove the old one" (`MESSAGING_ADAPTER.md:591-592`).
- Gap: nothing stops an operator from leaving revoked secrets listed indefinitely, and a leaked old secret then keeps verifying. The provider's rotation keeps the old secret valid only for a limited overlap.
- Fix for the follow-up PR: cap `signingSecrets` at 2 (current + previous) in the schema, refuse the entry otherwise (closed log code), and add a test.
- Confidence: HIGH (code) · Ruling: none

### D-12 [T3][INCOMPLETE] When an attempt has no stored binding, the first callback becomes its provider authority
- Issue/AC: #1652 GOLD F8 (comment) — "Při chybějící původní provider vazbě nespoléhat na to, že první callback sám vytvoří správnou autoritu" (when the original provider binding is missing, do not let the first callback create the authority). GOLD F2 says binding comes from #1641 pre-effect evidence. #1604 GOLD G says "Current ingest může znát první provider identity až z první observation; D22 musí doložit original-attempt binding nezávisle" (ingest may learn the first provider identity only from the first observation; D22 must prove the binding independently).
- Code: ingest routine `app/verticals/communications/drizzle/20261205140742_observation-replay-drop-cause/migration.sql:64-93`. `PROVIDER_MISMATCH` is returned only if a binding row exists with ANOTHER key, or attempt/observation evidence disagrees. With no `delivery_attempt_bindings` row and no answer evidence, any provider key and ref is `RECORDED`, and that observation then binds later ones (`:80-87`). The call permit does require a binding (`20261130104504…:110-111`), so for attempts made through the new path this is theoretical.
- Gap: attempts that exist without a binding row (prepared before the binding migration, or never permitted) are still open to "first callback wins". The ingest does not refuse evidence for an attempt that provably never got a call permit.
- Fix for the follow-up PR: in the ingest routine, answer `UNBOUND` (or `NOT_SUBMITTED`) when the attempt has neither a binding row nor a call permit, and add a test for an attempt without a binding.
- Confidence: MEDIUM (practical exposure LOW) · Ruling: none

### D-13 [T2][MISMATCH] A permanent bounce through provider account X blocks sends through Y, and a delivery through Y lifts it
- Issue/AC: #1655 GOLD F9 (comment) — "Doložit, že … dvě provider account/environment trasy nejsou neoprávněně sloučeny; account-level block z X se nesmí automaticky stát globálním zákazem adresy ani být automaticky zrušen delivery přes Y. Pokud evidence skutečně prokazuje širší recipient/channel omezení, jeho přesnou aplikovatelnost určuje D21 #1396, nikoli D22 odhadem" (prove that two account/environment routes are not merged; X's block must not automatically become a global address ban nor be lifted automatically by a delivery via Y; if the evidence proves a wider restriction, #1396 decides its applicability, not D22 by estimate). GOLD AC5 asks for tests of "provider/account swap … permanent bounce … pozdější relevantní delivery". #1604 GOLD AC7 says "Žádná plošná cross-account/snapshot blokace" (no blanket cross-account/snapshot blocking); #1604 GOLD F10 says "Historical account X restriction se nepřenáší automaticky na Y" (an account X restriction is not carried over to Y automatically).
- Code: `app/verticals/communications/drizzle/20261130171818_match-suppression-contact-evidence/migration.sql:1-6` says "The provider key is deliberately not compared … a fact about the address whichever account sent to it". The latest `DELIVERY_PROVEN`/`BOUNCED_PERMANENT` by `recorded_seq` across all accounts decides (`:20-36`). Tests: `handoff-provider-suppression.test.ts:168` covers only an account-level DROP across accounts. No test covers a permanent bounce via X followed by a send via Y, or a delivery via Y lifting X's bounce. The PR made this cross-account rule inside the D21/#1396 owner read and justified it with "#1655 AC5" (`MESSAGING_ADAPTER.md:676-681`).
- Gap: the behaviour is the opposite of the GOLD default in both directions, and it was decided by D22 rather than by #1396. The required account-swap tests are missing.
- Fix for the follow-up PR: scope the provider block to the original `provider_key` (account/environment), or get an explicit #1396 owner ruling that a recipient-server permanent bounce is address-level across accounts and record it. In either case add the two account-swap tests (bounce X → send Y; bounce X → delivery Y → send).
- Confidence: HIGH (code and comment), MEDIUM (whether a recipient-server bounce counts as "account-level") · Ruling: none
