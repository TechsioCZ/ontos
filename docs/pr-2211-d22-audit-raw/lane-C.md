# Lane C — issues #1598 (global rules), #1603, #1638, #1641, #1643, #1649, #1650

Worktree: `$S/wt` at 24eeb00751. Static reading only. The code under review is mainly
`app/packages/messaging-adapter/src/{configuration,transport,provider-reference,content-digest}.ts`,
`app/packages/email-delivery/src/resend.ts`,
`app/verticals/communications/src/integrations/resend/resend-submission.service.ts`,
`app/verticals/communications/src/handoff/process-intent-handoff.ts`, and migration
`20261130104504_enforce-attempt-binding-and-call-permit`. The tests read were the messaging-adapter
unit tests, the email-delivery unit tests, `verticals/communications/tests/integration/messaging-adapter-submission.test.ts`
and `call-boundary.test.ts`.

**Pass 2 (2026-12-08):** this pass read the binding spec comments for 1598, 1603, 1638, 1641, 1643,
1649 and 1650 (`$S/comments/*.md`). These are the GOLD comments, the 2026-11-29 addenda and the root
R1–R9 decision. Rows that come from them are marked "(comment)". Changes:

- C-01: lowered. GOLD #1638 explicitly makes a refused credential a post-request result.
- C-02: raised to T2. GOLD #1650 says independently qualified acceptance must not be discarded.
- C-04: extended with GOLD #1649 F3.
- C-05: withdrawn. The GOLD BDD is met by ignoring the override.
- C-08: narrowed. The endpoint part moved to the new C-11.
- New findings C-09 to C-11.

Overall: lane C's core is well built and wired into production. The worker host composes the real
adapter (`owner-ports.ts:110-115`, `worker-host/entry.ts:70`), and the host's fetch client has
`redirect: 'manual'` and no retry layer. There is one provider request per attempt. The binding is
committed before the call, and so is the one call permit. There is no fallback to a second provider
or account. No hard prohibition is broken. All findings are T3 or T4.

## Coverage

| Issue | AC / requirement (short) | Verdict |
|---|---|---|
| #1598 | A lost answer never triggers a blind re-send | MET: a PREPARED/INDETERMINATE attempt is never called again (`process-intent-handoff.ts:838-860`, `notBegunReason` → RECONCILIATION_REQUIRED). Test: `messaging-adapter-submission.test.ts:160-200` |
| #1598 | No second provider / fallback | MET: `configuration.ts:10-16, 211-228`; `transport.ts:174-187` answers UNAVAILABLE/configuration, never another entry |
| #1598 | D22 can show accepted / refused / later delivered / unknown | MET (submission side): `transport.ts:49-89` → published outcome. Accepted ≠ delivered (`delivery-result.ts:11-19`) |
| #1598 | Secrets and PII stay out of logs | MET for lane C: configuration logs only a closed code plus the variable name (`configuration.ts:80`). The refusal log has attemptId and status only (`transport.ts:75-79`). Client tracing is off (`transport.ts:88`) |
| #1603 AC1 | Caller cannot force a foreign endpoint, account or credential | MET: extra fields are ignored (C-05 withdrawn). Deployment-side endpoint: C-11 |
| #1603 AC2 | One submission's result is truthful and usable for later tracing | MET with residuals C-02 and C-04 |
| #1603 excl. | No own retry policy; no SMS, push or other providers | MET: the adapter has no retry (`transport.ts:20-25`). No SMS, push, SMTP or Cloudflare code was added |
| #1638 | Server-only config of account, sender and tenant binding | MET: `configuration.ts:18-78`, `resend-submission.service.ts:16-65` |
| #1638 | Config validated before handoff; safe result when it is missing | MET: `resolveProviderConfiguration`, documented in `MESSAGING_ADAPTER.md:346-384`. Tests: `configuration.test.ts`, `transport-binding.test.ts:58-105`, integration `:345-380` |
| #1638 | Approved credential rotation without exposing the secret | MET technically (rotation needs a restart, `DEPLOYMENT.md:361`). Operational gap: C-01 |
| #1638 AC1 | Unauthorized override of account, sender or endpoint is refused | MET: ignored = not accepted, per the GOLD BDD (C-05 withdrawn) |
| #1638 AC2 | Misconfiguration is told apart from an outage after possible handoff | MET literally (UNAVAILABLE/configuration vs INDETERMINATE/provider_unavailable). A rejected credential is REJECTED post-request, which the GOLD confirms. Runbook gap: C-01 |
| #1641 | Stable refs to tenant, intent, attempt and provider/account | MET: `delivery_attempt_bindings` (append-only trigger), `worker_bind_attempt` (`migration.sql:25-73`) |
| #1641 | Behaviour on rotation or route switch | MET, documented (`MESSAGING_ADAPTER.md:386-392, 718-732`) |
| #1641 | Lookup without storing past secrets | MET: the binding holds refs only (test `messaging-adapter-submission.test.ts:138-142`) |
| #1641 AC1 | A late result is not lost or given to a new attempt | MET: matched against the stored `provider_key`, else PROVIDER_MISMATCH (`migration.sql:290-296`). Test `:186-196`. Operational residual: C-07 |
| #1641 AC2 | A route switch alone triggers no new send | MET: test `messaging-adapter-submission.test.ts:161-198` |
| #1643 | Stable idempotency key from the attempt | MET: `ontos-attempt-<attemptId>`, and attemptId is deterministic (`transport.ts:150`, `identity.ts:172`) |
| #1643 | Same payload for the same attempt; a mismatch is refused | MET: the closure holds the content. The HMAC content digest is in the binding, and a second binding with another digest gets `BINDING_CONFLICT` (`migration.sql:50-62`; `call-boundary.test.ts:498-500`) |
| #1643 | Provider dedup limits stated; no exactly-once claim | MET: `resend.md:15`, `MESSAGING_ADAPTER.md:407-410` |
| #1649 | Map every transport result onto the D21 model | MET: `transport.ts:49-110`, `resend.ts:229-295`. Tests cover 2xx, 400/401/403/404/405/422, 429, 409×2, 408, 418, 500, 503, redirect, opaque redirect, non-JSON, missing/empty/too-long id, connection loss, timeout and defect (`transport-outcome.test.ts:64-124`). Residual: C-04 |
| #1649 AC1 | No post-send problem becomes PROVIDER_NOT_ASKED | MET: MESSAGE_INVALID only comes from `EmailDeliveryInvalidMessage` (raised before the request) or a bind-time document refusal. D21 accepts it only in `provesNoRequest` (`process-intent-handoff.ts:772-779`) |
| #1649 AC2 | Accepted is never delivered | MET: `delivery-result.ts:47-52` |
| #1649 | State what we know and don't, and the proof | MET: `MESSAGING_ADAPTER.md:47-72, 412-441`, `resend.md:37-55` |
| #1650 | One common representation or safe mapping | MET: `provider-reference.ts:21-30`, used for both the receipt and the callback (`resend-callback.ts:298`) |
| #1650 AC1 | Boundary lengths and bad characters behave clearly | MET for ≤256 characters (tests at 200, 201, 256, 257 and unsafe characters: `transport-outcome.test.ts:128-145`, `provider-reference.test.ts`). Over 256: C-02 |
| #1650 AC2 | A correlation error after acceptance is not MESSAGE_INVALID and causes no blind resend | MET: INDETERMINATE/response_invalid. But that loses an acceptance the provider proved: C-02 |
| #1598 (comment) R2 | The attempt and its route/account/environment are committed before any possible effect; no second send from a race or a stale worker | MET: `beginAttempt`, then `worker_bind_attempt`, then the `worker_authorize_call` permit, all before `submit` (`process-intent-handoff.ts:1216-1276, 1583-1597`) |
| #1598 (comment) BR-04 | Server-selected route; shared account only with authority; no automatic fallback | MET (see C-11 for the endpoint) |
| #1598 (comment) BR-06 | Truthful submission; an ID representation error loses no acceptance | Partly met: C-02 |
| #1598 (comment) acceptance 7 | A credential outage or route switch after an unclear send triggers no new direct send or reissue | MET for the adapter: no fallback. Rotation and switch test: `messaging-adapter-submission.test.ts:161-198` |
| #1603 (comment) addendum AC2 | The call uses D21-prepared, released content and server configuration in the same trusted scope; the caller cannot override or replace a missing release | MET: the closure from `bind` holds exactly the prepared message, and `sameCall` checks identity (`transport.ts:133-162`) |
| #1603 (comment) addendum AC4 | The same attempt keeps its key and payload; D22 creates no substitute content, secret or key | MET: a stored attempt is never called again. `BINDING_CONFLICT` on mismatch. Key is deterministic. Key scope: C-09 |
| #1603 (comment) addendum AC5 | Tests separate a D21 preparation stop, provider no-request, rejection, acceptance and unknown, including 409, timeout and an answer bound to another attempt | MET: `transport-outcome.test.ts:64-124`; integration `messaging-adapter-submission.test.ts:316-343`; `prepare-message-handoff.test.ts:273` ("a provider answer bound to another attempt is never trusted") |
| #1603 (comment) addendum BDD | Configuration changes after preparation: no silent request change and no new key | MET: the configuration is read once per process, and a stored attempt is never re-called after a restart |
| #1603 (comment) F9 / G | A qualified acceptance is not lost on a representation failure | Partly met: C-02 |
| #1638 (comment) GOLD F2 / G | A valid sender or HTTPS URL alone does not prove authority; prove the effective destination | Partly met: C-11 |
| #1638 (comment) GOLD G / F5 | A config the provider refuses gives a truthful post-request result, never "provider not asked" | MET: 401/403 → REJECTED (post-request). This is why C-01 was lowered |
| #1638 (comment) AC4 | Credentials never in payload, history or log; tests cover safe configuration and negative override attempts | MET: `transport-binding.test.ts:296-315`, `messaging-adapter-submission.test.ts:474-505` (leak checks) |
| #1638 (comment) AC5 / BDD | Rotation keeps the binding and starts no send | MET: `transport-binding.test.ts:138-153`, integration `:161-198` |
| #1638 (comment) BDD "override not accepted" | An override is not accepted and no unauthorized submission happens | MET by ignoring the override (C-05 withdrawn) |
| #1641 (comment) GOLD F4 | New credentials are used only after checking they belong to the same account scope | Gap: C-10 |
| #1641 (comment) GOLD F6 | A shared account does not decide the Tenant; correlation must be trusted | MET: the route gives the Tenant, and the tags must match it (`resend-callback.ts` FOREIGN_TENANT) |
| #1641 (comment) GOLD D / F7 | Historical lookup under currently valid authority; no lookup becomes a send | Not built (no lookup exists). RULING-ACCEPTED (ruling 4). No send path from lookup |
| #1641 (comment) AC1 / BDD lost response | The binding exists before any effect, also without a receipt | MET: `messaging-adapter-submission.test.ts:106-158, 161-198` |
| #1643 (comment) GOLD F1 | Intent, attempt and key identities stay distinct; a Technical Retry gets a new attempt and a new key | MET: the key comes from the attemptId, and a retry gets a new attemptNumber (`identity.ts:172`) |
| #1643 (comment) GOLD F2 / AC2 | The key is unique in the provider scope and never collides with another Tenant or attempt on the same account | Within one deployment MET (the Tenant is in `scopeKey`). Across deployments: C-09 |
| #1643 (comment) GOLD F3 / D | Material identity covers account, route, sender, recipient, subject, bodies, pin, language and documents | MET: `content-digest.ts:59-86` |
| #1643 (comment) addendum AC3 / AC4 / AC6 | Material match on the finished D21 input and binding; neither key nor transient content is send authority; no body archive | MET: an HMAC digest, no plaintext stored; the permit is the only call authority |
| #1643 (comment) GOLD AC5 | Provider limits documented; expiry is never non-acceptance | MET: `resend.md:15, 30`, `MESSAGING_ADAPTER.md:407-410` |
| #1649 (comment) GOLD F1 | The echoed Tenant, intent and attempt are verified; a wrong-bound answer is not proof of no send | MET: `takenAnswer` / `answerOfBound` (`process-intent-handoff.ts:734-770`) |
| #1649 (comment) GOLD F3 / AC2 | REJECTED only with proof; errors not classified by status family; 4xx and 429 are not automatic proof | Partly met: C-04 |
| #1649 (comment) GOLD F4 / AC3 | Both Resend 409s stay unknown, with safe conflict evidence; no key change; tests for both | MET: unknown, and `providerStatus: 409` is kept (`messaging-adapter-submission.test.ts:316-343`). The two 409 kinds are not told apart in the stored evidence (minor; part of C-04) |
| #1649 (comment) GOLD F5 | The old `classifyRejected` blanket mapping is fixed and tested | MET: `resend.ts:224-246` |
| #1649 (comment) addendum AC5 / BDD | D21 preparation stops differ from D22 local provider validation; an Auth refusal is never REJECTED or MESSAGE_INVALID | MET for D22: the adapter's MESSAGE_INVALID comes only from its own pre-request validation (the D21 side belongs to the #1634 lane) |
| #1650 (comment) GOLD F3 / AC4 | No truncation or lossy normalization; ids with a shared prefix stay distinct; the same id in two accounts stays two | MET: `provider-reference.test.ts:55-66`, `messaging-adapter-submission.test.ts:202-243` |
| #1650 (comment) GOLD AC1 | Boundary tests for 1, 200, 201, 256, over 256, empty and bad characters | MET: `provider-reference.test.ts:18-80`, `transport-outcome.test.ts:128-145` |
| #1650 (comment) GOLD G (over the parser limit) / F6 | Without enough evidence stay unknown; acceptance that can be independently qualified is not discarded | Gap: C-02 (signed callbacks are rejected) |
| #1650 (comment) GOLD F4 | No raw external id outside the safe identity in history | MET: the id is hashed |

## Findings

### C-01 [T3][INCOMPLETE] A rejected credential or sender (401/403) is a final message failure, with no safe rotation runbook (lowered in pass 2)
- Issue/AC:
  - #1638 "Umožnit schválenou rotaci credentials bez zveřejnění tajemství" (allow approved credential rotation).
  - (comment) #1638 GOLD G: "Rotace klíče mezi přípravou a předáním: použít pouze stále schválenou konfiguraci … nebo zastavit" (between preparation and handoff, use only still-approved configuration, or stop).
  - (comment) #1638 GOLD G: "Konfigurace je syntakticky validní, ale provider ji odmítne: pravdivý post-request výsledek" (a configuration the provider refuses gives a truthful post-request result).
  - (comment) #1638 GOLD F5: "Provider odmítnutí credentials … se vyhodnotí podle skutečné evidence v #1649".
- Code:
  - `app/packages/email-delivery/src/resend.ts:229-245`: 401 and 403 become `EmailDeliveryRejected('provider_rejected')`.
  - `app/packages/messaging-adapter/src/transport.ts:74-79`: that becomes `REJECTED/provider_rejected`. Only the `PROVIDER_SUBMISSION_REFUSED` log line keeps the status.
  - `app/verticals/communications/tests/integration/messaging-adapter-submission.test.ts:474-505` asserts the delivery is `done` and the intent `FAILED`.
  - The keys are read only when the worker starts (`DEPLOYMENT.md:361`).
- Gap (re-assessed in pass 2):
  - The GOLD explicitly makes a refused credential a truthful post-request result. So REJECTED is spec-conformant, and AC2 is met.
  - What remains is operational. No runbook gives a safe rotation order for the sender API key or the digest key. Revoking the old key at Resend before the worker and API restart turns every message in that window into a final provider refusal.
  - With Auth types on recovery `NONE`, those e-mails are lost. Redriving them is a D21 recovery matter (#1403), not a D22 mapping error.
- Fix for the follow-up PR:
  - Document the rotation order in `DEPLOYMENT.md`: add the new key at Resend, update the secret, restart the worker and API, check, then revoke the old key. Do the same for the digest key (new `ref`).
  - Optionally have the D21 owner decide whether a credential refusal (Resend `name` `invalid_api_key`, `restricted_api_key`, `missing_api_key`) gets its own reason so recovery can treat it apart. That would be a contract change owned by D21.
- Confidence: HIGH (behaviour), LOW (spec breach) · Ruling: none

### C-02 [T2][INCOMPLETE] An acceptance whose provider id is over 256 characters is discarded on both paths, including independently qualified signed callbacks (raised in pass 2)
- Issue/AC:
  - #1650 "neztratit již přijaté předání" (do not lose an accepted handoff).
  - (comment) #1650 GOLD G: "ID přesahuje podporovanou délku transportního parseru …: pokud chybí dostatečná acceptance evidence, zachovat unknown. **Pokud acceptance lze nezávisle kvalifikovaně doložit, nezahodit ji kvůli reprezentaci.**" (if acceptance can be independently qualified, do not discard it because of the representation).
  - (comment) #1650 AC2: "Kvalifikovaná acceptance se neztratí … při interní representation failure; později ji lze pravdivě přiřadit přesnému původnímu attemptu" (a qualified acceptance is not lost on a representation failure).
  - (comment) #1603 GOLD F9: "Qualified acceptance se neztratí při representation failure".
- Code:
  - `app/packages/email-delivery/src/resend.ts:215-217` reads the receipt id with `isMaxLength(256)`. A longer one gives `INDETERMINATE/response_invalid` (`:274-279`). Per the GOLD G row this part is allowed (unknown when the evidence is insufficient).
  - `app/packages/messaging-adapter/src/provider-reference.ts:9,21-24` gives no reference over 256.
  - `app/packages/messaging-adapter/src/resend-callback.ts:298-301` rejects a signed, tag-correlated `email.sent` or `email.delivered` event as `EVENT_UNREADABLE`, even though tags (`ontos_attempt`, `ontos_intent`, `ontos_tenant`) already identify the exact attempt, and `ProviderObservationInput.providerRef` is optional (`message-handoff.ts:172`).
- Gap: the independent, qualified evidence the GOLD says must not be discarded (an authentic callback, correlated by tags in the route's Tenant) is thrown away only because its `email_id` exceeds an internal length limit. The attempt stays unknown for good: no lookup exists, and every redelivery of the callback is refused the same way. Practical impact is low, because Resend ids are UUIDs today, but the GOLD names this exact edge.
- Fix for the follow-up PR:
  - In `providerReferenceOf`, hash any non-empty id up to a DoS bound such as 4 KiB.
  - Or, in `readResendCallback`, emit the observation without `providerRef` when the id cannot be represented, so the tag correlation still records it.
  - Make `ResendResponseSchema` consistent with this, so a 2xx with a long id is `ACCEPTED` with a `sha256:` reference.
  - Tests: 257 and 4096 characters on both the submit and the callback paths, and a callback of an over-limit id recorded against the tagged attempt.
- Confidence: HIGH (code), LOW (practical impact) · Ruling: none

### C-03 [T3][FALSE-CLAIM] The docs say Communications "submits nothing today", but the real adapter is composed and wired to deployment secrets
- Issue/AC:
  - #1598 "D21 produkční handoff používá unavailable …". The PR replaced that unavailable handoff.
  - (comment) #1598 GOLD G (first row): "produkční D21 MessageHandoff je unavailable" is dated evidence of the starting state.
- Code:
  - `app/docs/architecture/MESSAGING_ADAPTER.md:83-84`: "`COMMUNICATIONS`: Auth hands them to Communications, which submits nothing today".
  - `app/docs/architecture/DEPLOYMENT.md:1082-1083`: "Today Communications submits nothing in production … so this route sends no e-mail yet".
  - Against this: `app/verticals/communications/src/composition/owner-ports.ts:110-115` composes `resendMessageHandoffLayerFrom`, and `app/zerops.yaml:1226-1229, 1824-1827` wire the sender and digest secrets.
- Gap: both files are new in this PR and repeat the pre-D22 state. Once the provider secrets exist, this route sends e-mail. An operator may switch `COMMUNICATIONS` on believing it is inert.
- Fix for the follow-up PR: say instead that it sends through the Messaging Adapter once the `ONTOS_COMMUNICATIONS_PROVIDER_*` secrets exist. Until then every message is recorded `UNAVAILABLE/configuration` and stays redrivable.
- Confidence: MEDIUM · Ruling: none

### C-04 [T3][INCOMPLETE] Refusals are decided by the HTTP status number alone; a quota 429 is merged with a transient rate limit, and the two 409 kinds are not told apart
- Issue/AC:
  - #1649 "Namapovat všechny výsledky … Zachovat rozdíl" (map every result and keep the distinctions).
  - (comment) #1649 GOLD F3: "Obecná třída 4xx ani status 429 nejsou automaticky důkazem pro celý attempt bez skutečného scope/evidence" (neither the 4xx class nor 429 is automatic proof for the whole attempt).
  - (comment) #1649 GOLD AC2: "Provider errors se neklasifikují pouze podle HTTP status family" (errors are not classified by status family alone).
  - (comment) #1649 GOLD F4: keep the "safe konflikt/in-flight evidence".
- Code:
  - `app/packages/email-delivery/src/resend.ts:229-246` classifies by exact status. The response body (Resend's `name`) is never read: 400/401/403/404/405/422 are REJECTED and every 429 is `rate_limited`.
  - Test `transport-outcome.test.ts:79-80` locks `daily_quota_exceeded` as `rate_limited`.
  - `app/docs/integrations/resend.md:50-53` itself says: "Classify quota answers apart before that."
  - Both 409s are stored as `UNAVAILABLE/provider_unavailable` with `providerStatus: 409` and nothing to tell `invalid_idempotent_request` from `concurrent_idempotent_requests`.
- Gap:
  - Exact-status mapping is better than the old family mapping, and with one request per attempt a Resend refusal of that request is the attempt's refusal. But any 4xx from something that is not Resend still becomes "proven non-acceptance". That can be a proxy, or the host of a configured custom `endpoint` (C-11). Nothing in the body is checked to confirm the refusal is Resend's.
  - The quota/rate-limit and the two 409 distinctions the provider gives are dropped. This residual is known and documented.
- Fix for the follow-up PR:
  - Read the Resend error `name` in `classifyRefused`. Use REJECTED only for a documented `name` matching the status; otherwise `UNAVAILABLE/provider_unavailable` (unknown).
  - Add a closed `quota_exceeded` reason, or a D21 rule that quota is never retried automatically.
  - Optionally keep a closed `conflictKind` for 409 in the stored evidence.
  - Tests: a 4xx with a non-Resend body, and the quota names.
- Confidence: HIGH · Ruling: none

### C-05 [WITHDRAWN in pass 2] An attempted override of account, sender or endpoint is ignored, not refused
- (comment) #1638 GOLD BDD "Caller attempts to override provider configuration … Then the override is not accepted And no unauthorized submission occurs", and AC1 "bez caller-controlled override".
- Ignoring the override (`transport.ts:118-131`; test `transport-binding.test.ts:296-315`) satisfies "not accepted". The submission that follows uses only the approved configuration, so it is authorized. Withdrawn; no fix needed.

### C-06 [T3][MISMATCH] A non-link document is refused with `field: 'text'`
- Issue/AC:
  - #1649 "Pro každý stav vysvětlit, co víme … a jaký důkaz máme" (say what we know and the proof).
  - (comment) #1649 GOLD F7: "MESSAGE_INVALID … pouze při skutečném lokálním malformed message … povolený field/reason" (only for a real local malformed message, with an allowed field and reason).
- Code: `app/packages/messaging-adapter/src/transport.ts:179-186` answers `MESSAGE_INVALID/PROVIDER_NOT_ASKED`, `field: 'text'`, `reason: 'invalid_format'`, when a document is not a `LINK`.
- Gap: the stored evidence names the text body as the invalid field, but the cause is a document form (an attachment).
- Fix for the follow-up PR: add a `documents` (or `attachment`) member to `HandoffMessageInvalidSchema.field` and to the email-delivery mirror, and use it here. Or record a dedicated closed reason.
- Confidence: HIGH · Ruling: none

### C-07 [T3][INCOMPLETE] Late callbacks after an account switch depend only on a runbook line; nothing detects a removed route of a former account
- Issue/AC:
  - #1641 AC1 "Pozdní výsledek se neztratí … jen kvůli změně konfigurace" (a late result is not lost because the configuration changed).
  - (comment) #1641 GOLD G: "V pondělí submission přes účet X, v úterý nový účet Y, ve středu kvalifikovaný callback z X: korelovat k původnímu attemptu" (a qualified callback from the old account must still be correlated to the original attempt).
- Code:
  - `app/packages/messaging-adapter/src/configuration.ts:145-153` cross-checks only the current senders against `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS`.
  - `MESSAGING_ADAPTER.md:590-591`: "Keep the entry of a former account while its callbacks can still arrive."
- Gap: if the former account's route entry is removed, signed callbacks for attempts still open on that account are refused. Resend gives up after its retries, and the evidence is lost. Nothing warns that stored bindings with an open effect name an account that has no route.
- Fix for the follow-up PR: at start (or in the history waiting-work Read), raise a closed code or `responsibleCapability` reason when a non-final attempt's binding `providerKey` has no route. Add a test.
- Confidence: MEDIUM · Ruling: none

### C-08 [T4][EXTRA] `sharedAccount` and webhook-route gating of senders (endpoint part moved to C-11 in pass 2)
- Issue/AC: #1638 asks for supported server settings for account, sender and tenant binding. (comment) #1638 GOLD F3 allows a shared account "pouze při schválení" (only when approved).
- Code: `app/packages/messaging-adapter/src/configuration.ts:41-50, 94-127` (`sharedAccount`); `:145-153` (`PROVIDER_SENDER_WITHOUT_WEBHOOK` blocks sending).
- Assessment: both are harmless and protective. `sharedAccount` is the explicit approval the GOLD asks for, and the gating supports #1641 and #1652. Kept as T4 only because no issue names these exact mechanisms.
- Confidence: HIGH · Ruling: none

### C-09 [T3][INCOMPLETE] The idempotency key names only the attempt, so it is not unique in the provider scope across deployments (new in pass 2)
- Issue/AC:
  - (comment) #1643 GOLD F2: "Klíč je stabilní, opaque, **jednoznačný v relevantním provider scope** … Stejná identity nesmí kolidovat s jiným Tenantem či attemptem používajícím stejný provider účet" (unique in the provider scope; must not collide with another Tenant or attempt on the same account).
  - (comment) #1643 GOLD D: "z identity konkrétního Delivery Attemptu a příslušného scope" (from the attempt identity and its scope).
- Code:
  - `app/packages/messaging-adapter/src/transport.ts:150`: `idempotencyKey: \`ontos-attempt-${message.attemptId}\``.
  - The attemptId is a deterministic UUIDv5 of (intentId, number) (`app/verticals/communications/src/domain/intake/identity.ts:172-175`).
  - The intentId is deterministic from tenant scope, source module, purpose and occurrence (`identity.ts:33-40`, `original-binding.ts:61-68`).
  - `MESSAGING_ADAPTER.md:1046` says the Resend key scope is unproven.
- Gap: within one deployment the key is unique (the Tenant is in the scope key). Two deployments that hold the same Tenant ids and occurrence ids derive identical keys, for example a staging database restored from production, or a re-seeded environment. If they share a Resend team, within 24 hours Resend answers the second deployment with the first one's response: a false `ACCEPTED` carrying the other deployment's id, with no e-mail sent. Or it answers 409. Neither `environment` nor `accountRef` is part of the key, although both are in the binding.
- Fix for the follow-up PR: derive the key from the attempt and its provider scope, for example `ontos-<environment>-<attemptId>`, or a digest of `providerKey` plus attemptId, staying within 256 characters. Document that environments sharing a Resend team need distinct `environment` values. Add a unit test that two environments give different keys for the same attempt.
- Confidence: MEDIUM (needs a shared Resend team between deployments) · Ruling: none

### C-10 [T3][INCOMPLETE] A rotated credential is not checked against the account it is declared for (new in pass 2)
- Issue/AC:
  - (comment) #1641 GOLD F4: "Nové credentials se použijí jen po schválení a **ověření, že skutečně přísluší ke stejnému oprávněnému scope**. Secret sám není identita accountu" (new credentials are used only after checking they belong to the same approved scope).
  - (comment) #1638 GOLD J: the current config "sama nedokládá schválenou tenant/account vazbu. Tato mezera je explicitně součástí vývojové akceptace" (the config alone does not prove the tenant/account binding; closing this gap is part of acceptance).
- Code: `app/packages/messaging-adapter/src/configuration.ts:115-140` refuses one key under two `accountRef`s and checks the key's format only. The `accountRef` is the operator's assertion, and nothing ties the key to it.
- Gap: a key of account Y entered under `accountRef` X (a rotation mistake) is accepted. Submissions then go through Y while the binding, `providerKey`, the external-copy holder and the expected callback route all say X. Y's callbacks arrive on Y's route (or none) and are refused as `PROVIDER_MISMATCH` or unrouted, so evidence is lost and the Privacy holder is wrong. The integration test for rotation (`messaging-adapter-submission.test.ts:161-198`) uses doubles, so the binding cannot detect this.
- Fix for the follow-up PR:
  - Either add a start-time check against the provider (for example, the configured sender domain must be visible to the key through Resend's domains API), logging a closed code and giving that Tenant no sender when it fails.
  - Or document it as an operator check in the rotation runbook (C-01) and get explicit product-owner acceptance that the operator's declaration is the proof.
- Confidence: MEDIUM · Ruling: none

### C-11 [T3][MISMATCH] The per-sender `endpoint` accepts any https host; there is no proof the effective destination is approved (moved from C-08 and raised in pass 2)
- Issue/AC:
  - (comment) #1638 GOLD F2: "Ani validní e-mailová adresa odesílatele či **HTTPS URL samy nedokládají oprávnění použít daný účet a cíl**. D22 nesmí odeslat obsah či credentials na neautorizovaný skutečný destination" (a valid HTTPS URL alone does not prove the right to use that destination).
  - (comment) #1603 GOLD G: "D22 musí doložit oprávněný effective destination" (D22 must prove the effective destination is authorized).
  - (comment) #1638 GOLD G: "Skutečný provider endpoint je mimo schválenou konfiguraci: zastavit před nepovoleným disclosure" (stop before disclosing to an endpoint outside the approved configuration).
- Code:
  - `app/packages/messaging-adapter/src/configuration.ts:45` (`endpoint: Schema.optionalKey(Schema.String)`) and `:130-140`.
  - `app/packages/email-delivery/src/resend.ts:137-146` checks only `https:` and no userinfo.
- Gap: any https host in the deployment variable receives the tenant's Resend API key (the `authorization` header) and the full message. Only the syntax is validated, which is exactly what the GOLD says is not proof. Redirects are already blocked (MET). Production has no stated need for a non-Resend endpoint.
- Fix for the follow-up PR: allow only the Resend API origin (`https://api.resend.com`) by default. Allow a different host only through a separately named, reviewed allowlist variable or a test-only build flag, and refuse any other entry with a closed `PROVIDER_SENDER_UNUSABLE`-style code. Add a negative test.
- Confidence: HIGH (code), MEDIUM (spec reading) · Ruling: none

## Not findings (checked)
- 409 (both idempotency answers), 408, 451 and 5xx → `UNAVAILABLE/provider_unavailable` with status. D21 reads that as an unknown effect (`delivery-result.ts:57-61`), which is truthful, as #1649 GOLD F4 and F5 require.
- A redirect is never followed (`resend.ts:33, 338-343`), and the host client also sets `redirect: 'manual'` (`worker-host/entry.ts:79-80`).
- `UNAVAILABLE/configuration` from inside `submit` is unreachable in practice: the configuration is validated when built (`configuration.ts:130-140`). If it did occur, it is still truthful, because no request is made.
- With Zerops always referencing the secrets, an uncreated `SENDERS` or `DIGEST_KEY` secret gives `UNAVAILABLE/configuration` (redrivable), not the final `NO_ADAPTER_CONFIGURED`. This is deliberate and documented (`DEPLOYMENT.md:361`).
- (comment) #1643 addendum restart BDD: a restarted worker never re-calls a PREPARED attempt, so it creates no new key and does no archive lookup (`notBegunReason` → RECONCILIATION_REQUIRED). Continuing is D21's choice.
- (comment) #1649 GOLD F1: an answer bound to another attempt is INDETERMINATE (`process-intent-handoff.ts:734-770`; test `prepare-message-handoff.test.ts:273`).
