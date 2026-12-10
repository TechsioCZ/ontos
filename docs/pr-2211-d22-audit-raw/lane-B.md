# Lane B — issues #1598 (global rules, lane focus), #1602, #1631, #1632, #1633, #1634, #1636

Worktree: `$S/wt` at 24eeb00751. Static reading only. Invitation-specific address/proof paths
(`counterparty-invitation-owner.ts`) are left to the invitation lane; here #1632/#1633 are checked on the
Portal Auth path, which is the one #1633 names.

## Coverage

| Issue | AC / requirement (short) | Verdict |
|---|---|---|
| #1598 | D22 receives prepared input; D21 coordinates preparation and Current release; D22 does not render, choose recipient or ask owners | MET — `packages/messaging-adapter/src/transport.ts:20-25,136-187` does no owner call or rendering; rendering in `verticals/communications/src/handoff/prepare-submission.ts:189-253` |
| #1598 | One provider only, no second-provider fallback, email only (no SMS/push activated) | MET — `transport.ts:37-40` builds Resend only; `PreparedSubmission.channel: 'email'` (`communications-contracts/src/prepared-submission.ts:44`) |
| #1598 | Attachments (#1668) stay LATER | MET — attachment cannot be typed; a cleared attachment stops `DOCUMENT_ATTACHMENT_UNSUPPORTED` (`process-intent-handoff.ts:1373-1376`) |
| #1602 | D22 validates and transports the prepared content; no second renderer; protected slots filled by D21 via public owner release | MET (see B-06 for where validation runs) |
| #1602 | Assembly repeatable against the same approved inputs, meaning not changed | MET — pinned revision + digest held (`template-revision-domain.service.ts:504-545`; `process-intent-handoff.ts:1222-1226`) |
| #1602 | Incomplete/invalid message never leaves as "successful" | MET — `prepare-submission.ts:198-252`, `owner-slots.ts:34-51`; MESSAGE_INVALID carries `PROVIDER_NOT_ASKED` and HALTs (`retry-eligibility.ts:94-96`) |
| #1631 | Send the exact pinned revision + digest; never latest | MET — `languageGate` loads by `pin.revisionId` (`process-intent-handoff.ts:509-537`); digest recomputed and compared (`template-revision-domain.service.ts:541-545`); tests `pinned-template-preparation.test.ts:117-460`, `prepared-submission-handoff.test.ts:764` |
| #1631 | Original language incl. approved fallback; a later change does not rewrite the intent | MET — stored `languageDecision` used; mode re-checked after owner calls (`process-intent-handoff.ts:1222-1226`; tests `pinned-template-preparation.test.ts:325-360`) |
| #1631 | Unavailable / mismatched revision → clear no-send, no substitute text | MET — `TEMPLATE_PIN` proven stops (`pinned_template_revision_unavailable`, `_identity_mismatch`, `_invalidated_unsafe`, `_content_mismatch`) |
| #1631 | D22 does no fallback rendering | MET — `transport.ts` only serializes |
| #1632 | Original endpoint bound to intent, recipient and owner reference | MET — `release-checks.ts:65-98` (binding echo, recipientRef, contactRef/snapshot, mask) |
| #1632 | Real address delivered via a supported route (not the empty owner-facts value) | MET — Auth protected release Read `portal-auth-protected-release.read.ts:49-103`, consumer `portal-auth-owner.ts:378-433`; production composed `composition/owner-ports.ts:94-116` |
| #1632 | Profile change does not redirect the old intent | MET — address is Auth's issuance-held endpoint (`protected-handoff.ts:228-252`); test `scripts/integration/auth-communications-password-reset.test.mts:330` (CI-only, ruling 15) |
| #1632 | No direct SQL / generic current-contact lookup by the adapter | MET — adapter makes no owner call; Communications uses only the published Read |
| #1632 | Unavailable original address → stop with safe reason | MET — Auth `NOT_RESUMABLE` → `SOURCE_NOT_RESUMABLE` proven stop; unreachable Auth → `PROTECTED_RELEASE_UNAVAILABLE` unproven |
| #1633 | Only the approved slot of each of the three Auth flows | MET — `protected-handoff.ts:234-247`, `portal-auth-owner.ts:309-329` |
| #1633 | Current Auth verdict right before the last stoppable boundary | MET with residual B-04 (RULING-ACCEPTED, ruling 2) |
| #1633 | Invalid / superseded / unavailable → no-send, no substitute secret | MET — ledger probe `communications-ledger-probe.ts:26-69`; `reissueVerificationEmail` removed (no hits outside tests) |
| #1633 | Protected content kept apart from general intent history | MET — release is in memory, `Redacted`; never stored (`protected-release.ts:10-15`, canary test) |
| #1634 | Distinct outcomes for bad content, revision mismatch, refusal, owner unavailable | MET — `PROTECTED_RELEASE_INCOMPLETE` / `PROTECTED_RELEASE_UNAVAILABLE` / `TEMPLATE_PIN` / `TEMPLATE_CONTENT` / `SOURCE_*`; history keeps the cause (`timeline.ts:81`, `diagnosis.ts:52`); note B-07 |
| #1634 | Prove where the provider was certainly not asked | MET — pre-attempt stops create no attempt; `preparation-stops.test.ts:332-343` asserts `handoff.calls == []`; `MESSAGE_INVALID.proof = PROVIDER_NOT_ASKED` |
| #1634 | Assembly failure never confused with an unknown post-handoff outcome | MET — bind defect rolls back (`prepare-submission.ts:307-313`); submit defect only is `INDETERMINATE` |
| #1634 | "Nový pokus neurčuje D22; vyhodnotí jej #1403" | B-03 (RULING-ACCEPTED) |
| #1636 | No live tokens, raw addresses or personalized bodies in ordinary logs / intent / history | MET — closed log codes (`defect-containment.ts:9-27`), safe causes (`safe-cause.ts:43-62`), `storeUnavailable` (`handoff-errors.ts:14-18`), HttpClient tracer disabled for the provider call (`transport.ts:87-88`), HMAC content digest (`content-digest.ts:53-86`); grep of new non-test code for `log*/annotateLogs` found only ids, closed codes, statuses |
| #1636 | Spans | B-05 (RULING-ACCEPTED, ruling 9) |
| #1636 | Safe metadata still links event to the attempt | MET — logs carry tenant/intent/attempt ids |
| #1636 | Approved protected copies only, no uncontrolled archive | MET — Auth's sealed value is the approved copy; Communications stores no body; no new address/body column in migrations |
| docs | Architecture doc matches code | B-01, B-02 |
| #1598 (comment) | BR-06: closed outcomes keep their meaning; post-attempt preparation stops are not turned into a fake refusal or a generic placeholder | B-09; B-06 (attachment branch) |
| #1598 (comment) | BR-08 and decision §3: "D21 approved Auth typy dnes mají recovery NONE a resend NOT_ALLOWED"; no relaxation of the no-blind-retry rule | B-03 (RULING-ACCEPTED; conflicts with this binding rule) |
| #1598 (comment) | R1: D22 gets prepared content; provider-specific validation and serialization stay in D22; no stored secret envelope | MET (validation placement B-06) |
| #1598 (comment) | R2: durable attempt + account binding + call guard before any effect | MET — `beginAttempt` stores the binding in the attempt transaction (`process-intent-handoff.ts:1262-1271`); the permit is taken in `authorizeCall` (`:1162-1196`) |
| #1598 (comment) | R3: the safe Auth assessment carries no address; the protected release carries address + slot after a Current check; no empty placeholder posing as an address | MET — `BoundEndpoint` has no address, `ReleasedEndpoint` has `Redacted` (`domain/recipient/original-binding.ts:105-118`); no empty-`Redacted` endpoint left in non-test code |
| #1598 (comment) | Acceptance 4.1/4.3: a new release after waiting or restart; owner unavailable before the effect is a preparation stop | MET — release asked per attempt (`process-intent-handoff.ts:1390`); `PROTECTED_RELEASE_UNAVAILABLE` stop |
| #1631 (comment) | GOLD F3 and addendum 3: a pin without a digest gets no invented historical digest | MET — the row digest is verified and never written back (`template-revision-domain.service.ts:498-545`; test `pinned-template-preparation.test.ts:186-240`) |
| #1631 (comment) | F6: a PENDING-APPROVER seed is not an activated revision; seed only → stop | MET — seeds feed only the review Read (`built-in-template-default-domain.service.ts:120`; `built-in-template-defaults.ts:12-17`) |
| #1631 (comment) | Addendum 1: D22 does not read the template store or render | MET — `messaging-adapter` has no template access |
| #1631 (comment) | Addendum 2 / BDD: an earlier structure validation does not bypass a later unsafe invalidation | MET — `languageGate` runs again in `beginAttempt` and `authorizeCall`; tests `pinned-template-preparation.test.ts:292-325` |
| #1632 (comment) | Addendum 2 / AC3: safe facts typed apart from a transport-ready address | MET (same evidence as R3) |
| #1632 (comment) | Addendum 3 / BDD: release for A while the profile says B → only A or a refusal | MET — Auth releases the issuance-held endpoint (`protected-handoff.ts:228-252`) |
| #1633 (comment) | Addendum AC2: one release checks Current validity and the exact binding for this intent/attempt/content | MET for flow/issuance/recipient/slot; intent/attempt/content checked only on the caller side — B-08 |
| #1633 (comment) | GOLD AC4 / addendum AC4: positive and negative completion for text AND html; no secret in the subject | MET — `owner-slots.ts:34-51`; `tests/unit/owner-slot-completion.test.ts`; `pinned-template-preparation.test.ts:463-494` |
| #1633 (comment) | F5: the owner value is not read as markup or a new link | MET — HTML escaped (`owner-slots.ts:47`) |
| #1633 (comment) | BDD: Auth refuses at release after a positive assessment → the owner reason is recorded and the provider is not asked | MET — `auth-communications-password-reset.test.mts:586-614` (CI-only) |
| #1634 (comment) | Addendum rule 5: NOT_ATTEMPTED / UNAVAILABLE configuration / MESSAGE_INVALID are not used as general placeholder preparation states | B-09, B-06 |
| #1634 (comment) | AC3: a D21-owned contract truthfully records post-attempt/pre-submission stops with their cause | B-09 |
| #1634 (comment) | Rule 3 / BDD: a crash at the effect boundary stays unknown; two workers cannot both call | MET at this lane's depth (permit and `recordNeverCalled` in `authorizeCall`); deeper check belongs to the #1656 lane |
| #1634 (comment) | GOLD table: malformed own message after the attempt → MESSAGE_INVALID + PROVIDER_NOT_ASKED | MET — `transport.ts:67-73` (this is where submit-time validation is correct; B-06 is narrowed accordingly) |
| #1636 (comment) | AC2 (addendum): tests cover the whole preparation, owner release and transport path, including errors, timeouts, serialization and the non-Redacted subject/to | MET on the Communications side (`protected-evidence-canary.test.ts:60-80,719-808`); Auth release-side failure paths untested — B-10 |
| #1636 (comment) | Addendum AC4: the prepared input is transient, exact-bound, not a bearer; no new store or body archive | MET — no Schema on `PreparedSubmission` (`prepared-submission.ts:18-21`); `submit` only for the same identities (`transport.ts:133-161`) |
| #1636 (comment) | F2: no protected values in correlation keys or URLs | MET — idempotency key `ontos-attempt-<attemptId>`, tags are ids only (`transport.ts:112-116,150`) |

## Findings

### B-01 [T3][FALSE-CLAIM] Stale comment says production has no protected release
- Issue/AC: #1602 — "chráněná místa doplňuje D21 prostřednictvím public owner release" (D21 fills protected slots through the public owner release); #1632/#1633 production path.
- Code: `app/verticals/communications/src/domain/handoff/protected-release.ts:112-118` — the doc comment on `unavailableProtectedReleaseLayer` says "The only production composition today: no source owner publishes a release, so every release is unavailable and nothing is prepared for the transport."
- Gap: Production composes `productionProtectedReleaseLive` → `sourceProtectedReleaseLayer` over the Portal Auth and invitation Reads (`app/verticals/communications/src/composition/owner-ports.ts:89-116`). `unavailableProtectedReleaseLayer` is used only in `tests/integration/prepared-submission-handoff.test.ts:25,644`. A reader would conclude the release path is not wired.
- Fix for the follow-up PR: Rewrite the comment as "a test/fallback composition that releases nothing", or move the layer into test support.
- Confidence: HIGH · Ruling: none

### B-02 [T3][FALSE-CLAIM] MESSAGING_ADAPTER.md still lists decided owner questions as open, and a stale "no type" claim
- Issue/AC: #1634 (automatic new attempt) and #1633 (no Auth ask between the release and the call); #1631 owner-supplied values.
- Code: `app/docs/architecture/MESSAGING_ADAPTER.md:931-938` ("**Awaiting product-owner confirmation.** … The product owner has not confirmed that reading."), `:971` ("See the open confirmation above."), `:1050` gap row ("Accepted limit, for the product owner to confirm: Auth is last asked by the protected release …"); `:116-117` "Only a `text` placeholder marked `ownerSupplied` gets a value from the source owner … No approved type marks one today."
- Gap: The owner confirmed both points (owner-rulings: "#1634 / OD … CONFIRMED by the user, keep"; ruling 2 "#1633: no further Auth ask between release and provider call is accepted"). Also, the invitation type does mark one: `app/verticals/communications/src/domain/catalog/approved-registry.ts:134` (`companyName`, `ownerSupplied: true, required: true`). The doc misstates both the decision record and the behaviour.
- Fix for the follow-up PR: Record both rulings with their dates and drop "awaiting/for the product owner to confirm". Replace line 117 with "Only the invitation type marks one (`companyName`)."
- Confidence: HIGH · Ruling: none (doc accuracy; the behaviour itself is in B-03 and B-04)

### B-03 [T3][MISMATCH] New attempts start automatically after a proven non-submission, including for Auth types with recovery `NONE`
- Issue/AC: #1634 — "Nový pokus neurčuje D22; vyhodnotí jej #1403 podle platné policy." (D22 does not decide a new attempt; #1403 does, under the valid policy.) The addendum, quoted in the doc, says Communications adds no automatic retry and does not change Auth `NONE` / `NOT_ALLOWED`.
- Code: `app/docs/architecture/MESSAGING_ADAPTER.md:931-938` describes it; `app/verticals/communications/src/domain/recovery/retry-eligibility.ts`. Each Core redelivery after `NOT_ATTEMPTED` / `UNAVAILABLE configuration` / `REJECTED` starts a new attempt with a new release, up to the worker retry budget (5), and again after each redrive. These attempts do not count against an approved limit. Pinned by `tests/integration/unknown-outcome-redelivery.test.ts`.
- Gap: Without the ruling this is a new-attempt decision made outside the #1403 policy, for types whose policy is `NONE`. A broken configuration alone triggers it (doc :969-970).
- (comment) The binding comments make the conflict explicit:
  - #1598 GOLD D22-BR-08: "D21 approved Auth typy dnes mají recovery NONE a resend NOT_ALLOWED; fiktivní test approval není production policy" (Auth types have recovery NONE and resend NOT_ALLOWED; a fictional test approval is not production policy).
  - #1598 decision §3: "Aktuální Auth NONE / NOT_ALLOWED zůstává" (the current Auth NONE / NOT_ALLOWED stays).
  - #1634 addendum rule 5: "nepřidává automatický retry ani nemění Auth NONE/NOT_ALLOWED" (adds no automatic retry and does not change Auth NONE/NOT_ALLOWED).
  - #1634 GOLD F8: "Známý lokální stop sám o sobě neuděluje další attempt" (a known local stop does not by itself grant another attempt).

  So the code contradicts a hard root rule. Only the later explicit owner ruling keeps it at T3. If that ruling is ever withdrawn, this becomes a T1 hard-prohibition breach.
- Fix for the follow-up PR: No code change, because the ruling keeps it. Write the ruling into the doc (B-02), saying that it overrides #1598 BR-08 / §3 and #1634 addendum rule 5. Keep the test that pins the cap.
- Confidence: HIGH · Ruling: RULING-ACCEPTED (owner-rulings "#1634 / OD … CONFIRMED by the user, keep"; ruling 10 for #1658)

### B-04 [T3][INCOMPLETE] Auth's Current verdict is not re-read between the release and the provider call
- Issue/AC: #1633 — "D21 koordinuje Current Auth verdict těsně před poslední zastavitelnou disclosure hranicí" (Current Auth verdict right before the last stoppable disclosure boundary).
- Code: The release is asked in `planAttempt` (`app/verticals/communications/src/handoff/process-intent-handoff.ts:1390`). For a message without documents no further owner reading follows (`:1392-1393`). `beginAttempt` (`:1216-1281`) and `authorizeCall` (`:1162-1196`) then run their own transactions before `submit`. Only the template/language gate is re-checked there.
- Gap: If a link or code is spent, superseded or revoked in that interval, it can still be sent. Auth remains the authority on use, so the effect is a dead link, not a second valid secret.
- Fix for the follow-up PR: None required under the ruling. Optionally record the interval bound (lease) in the doc.
- Confidence: HIGH · Ruling: RULING-ACCEPTED (ruling 2: "#1633: no further Auth ask between release and provider call is accepted")

### B-05 [T3][INCOMPLETE] Span coverage of #1636 rests on containment and has no exporter-level guarantee
- Issue/AC: #1636 AC1 — "Běžné logy a intent/history data neobsahují živé tokeny, raw … adresy ani personalizované tělo." (Ordinary logs and intent/history data hold no live tokens, raw addresses or personalized bodies.)
- Code: Defects are replaced before spans close (`app/verticals/communications/src/domain/handoff/defect-containment.ts:29-69`; `portal-auth-owner.ts:378-402`). The provider HttpClient span is disabled (`app/packages/messaging-adapter/src/transport.ts:87-88`). The canary scans captured spans (`tests/integration/protected-evidence-canary.test.ts:719-807`). The Auth protected-release HTTP call still uses the normal `http.client` span (URL and headers, with the authorization header redacted by the client).
- Gap: No span exporter exists. Header redaction and safe-cause handling are not enforced at an exporter, and no canary with a raw cause exists yet (HR-40/HR-46).
- Fix for the follow-up PR: Keep it as a handoff. Before any exporter is configured, add exporter-side redaction and a canary with a raw cause.
- Confidence: MEDIUM · Ruling: RULING-ACCEPTED (ruling 9, 2026-12-04)

### B-06 [T3][INCORRECT] Transport-format validation runs only in `submit`, after the attempt is begun and the call permit committed; the contract says `bind` can prove `MESSAGE_INVALID`
- Issue/AC: #1602 — "D22 dostává prepared input, kontroluje transportní formát a chrání obsah" (D22 receives the prepared input and checks its transport format). #1634 — "Každý uvedený problém má jasný no-send výsledek" (each problem has a clear no-send outcome).
- Code: `app/packages/messaging-adapter/src/transport.ts:170-187`. `bindWith` checks only the tenant sender and that documents are links. Address, subject header rules, control characters and size limits are checked only inside `sendWithResend` → `validateMessage` (`app/packages/email-delivery/src/resend.ts:158-188,253-259`), which runs from `submit`. `app/packages/communications-contracts/src/prepared-submission.ts:91-99,108` says binding can prove "the message is invalid" without I/O. The attachment case also reports `field: 'text'` (`transport.ts:181-186`), which is not the failing field.
- Gap: A message that is malformed every time (for example, an owner value with a control character in the subject, or a subject over 998 characters) passes `bind`. It is then recorded as a begun attempt with a call permit, and only `submit` returns `MESSAGE_INVALID` / `PROVIDER_NOT_ASKED`, which HALTs. The outcome is still truthful (nothing is sent), but an attempt is spent and the preparation-stop path that #1634 describes is not used. The published contract text overstates what `bind` checks.
- (comment) This is narrowed after reading the comments. The #1634 GOLD outcome table maps "Vlastní malformed message, provider nebyl osloven" (own malformed message, provider not asked) after the attempt to `MESSAGE_INVALID` with `PROVIDER_NOT_ASKED`, so the submit-time placement is allowed. What remains:
  - (a) the contract comment overclaims what `bind` proves;
  - (b) the attachment branch uses `MESSAGE_INVALID field:'text' reason:'invalid_format'` for "attachment unsupported". #1634 addendum rule 5 and #1598 BR-06 forbid using `MESSAGE_INVALID` as a placeholder for a case that is not a malformed field. Communications stops attachments earlier (`process-intent-handoff.ts:1373-1376`), so the branch is defensive and unreachable from the composed path.
- Fix for the follow-up PR: Correct the `NotSubmittedOutcome` / `bind` doc comment. Replace the attachment branch with an outcome that does not misuse `MESSAGE_INVALID`, or treat it as a defect, since the caller already guarantees links only. Running the pure email validation in `bind` is optional.
- Confidence: MEDIUM · Ruling: none

### B-07 [T3][MISMATCH] "Incomplete message" shares the owner-unavailable category and is retried as an unproven stop
- Issue/AC: #1634 — "Chybějící placeholder, nesprávná revize a dočasně nedostupný vlastník jsou různé problémy." (A missing placeholder, a wrong revision and a temporarily unavailable owner are different problems.) Example: a reset e-mail left without a link returns "obsah nelze dokončit" (content cannot be completed).
- Code: `app/verticals/communications/src/domain/handoff/release-checks.ts:16-28`. `RELEASE_INCOMPLETE` and `RELEASE_UNAVAILABLE` both use `category: 'SOURCE_AUTHORITY_UNAVAILABLE', proven: false` and differ only by `cause`. `prepare-submission.ts:218-220,233-235,246-247` use it for a missing or whitespace-wrapped released value, and for a slot left unfilled.
- Gap: The cause codes are distinct in history and diagnosis (`timeline.ts:81`, `diagnosis.ts:52`), so the AC is formally met. But anything keyed on category or `proven` (recovery, redelivery, the next step `CURRENT_GATES_REEVALUATION`) treats "the owner released an incomplete set" the same as "the owner was unreachable". An owner that is always incomplete burns Core redeliveries until `dead` instead of producing a clear content stop.
- Fix for the follow-up PR: Give `PROTECTED_RELEASE_INCOMPLETE` its own category (for example `CONTENT_INCOMPLETE`), or document explicitly why it is unproven and retried. Ensure the diagnosis names it as content that cannot be completed.
- (comment) The #1634 addendum AC1 says the preparation must "samostatně rozliší missing content … owner refusal a owner unavailable" (tell apart missing content, owner refusal and owner unavailable). The #1634 GOLD G example: "Chybí reset link … Pokud je důkaz absence provider requestu, předat ho s příčinou" (if a reset link is missing and absence of a request is proven, report it with its cause). The cause codes satisfy this. The category overlap stays a T3 observation.
- Confidence: LOW · Ruling: none

### B-08 [T3][INCOMPLETE] (comment) Auth's protected release is not bound by Auth to the intent, attempt or content; the binding is only echoed
- Issue/AC: #1633 addendum AC2 — "Jeden release ověří aktuální Auth platnost i přesný binding a uvolní pouze původní adresu/slot pro tento intent/attempt/content. Jiný flow, slot, recipient nebo issuance nemají přístup." (One release checks Current validity and the exact binding, and releases only for this intent/attempt/content.) #1636 addendum rule 2: the protected payload is limited to the concrete intent/attempt/recipient/content.
- Code: `app/verticals/commerce-customer-context/src/portal-auth/communications/protected-handoff.ts:228-252` checks only slot, issuance, `providerSubjectId` and flow. `owner-facts.ts:118-136` echoes `binding` (`attemptId`, `intentId`, `templateContentDigest`) back unchecked. Only Communications compares the echo (`app/verticals/communications/src/domain/handoff/release-checks.ts:70-76`). Auth admits only the `prepare-message-handoff` worker (`portal-auth-protected-release.read.ts:59-63`).
- Gap: For a given issuance, any attempt or intent id the admitted worker sends gets the same secret. The "exact intent/attempt/content" part of the binding is enforced by the caller, not by the owner. Auth has no record of the intent, so this is an inherent limit, not an exploitable path outside the admitted workload.
- Fix for the follow-up PR: Record the limit in `MESSAGING_ADAPTER.md` (Auth binds flow/issuance/recipient/slot; Communications binds intent/attempt/content). Or let Auth hold the Communications intent reference it learned from the submit decision (owner-facts already receive the decision) and refuse a release for another intent.
- Confidence: MEDIUM · Ruling: none

### B-09 [T3][MISMATCH] (comment) A template stop at the call boundary is stored on the attempt as `NOT_ATTEMPTED / CALL_NOT_AUTHORIZED`, and its cause is only logged
- Issue/AC:
  - #1634 addendum AC3: "D21-owned kontrakt a skutečná call boundary oddělí preparation/release od provider effectu … všechny původní no-request/unknown acceptance scénáře jsou pravdivě reprezentovatelné" (the contract and call boundary separate preparation from effect; every no-request scenario is truthfully representable).
  - #1634 GOLD AC3: "Owner gap nesmí zůstat skrytý v generickém unavailable" (the owner gap must not hide in a generic unavailable).
  - #1634 addendum rule 5 and #1602 GOLD F7: "NOT_ATTEMPTED znamená nezapojený adapter" (NOT_ATTEMPTED means no adapter is wired).
  - #1598 BR-06: "Post-attempt preparation stops nepřevádět na falešné odmítnutí či generický invalid" (do not turn post-attempt preparation stops into a fake refusal or a generic invalid).
- Code:
  - `app/verticals/communications/src/handoff/process-intent-handoff.ts:1175-1178`: when `languageGate` fails after the attempt was begun (unsafe invalidation, mode tightened, policy unreadable), `refuseCall(..., { refusal: 'TEMPLATE_GATE' })`.
  - `:1138-1154`: `refuseCall` stores `outcome: { kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED' }`; the refusal code (`TEMPLATE_GATE` / `BLOCKED` / `WINDOW_CLOSED`) goes only into a `CALL_REFUSED` log line (`:1143`). The comment at `:1177` says "the redelivered evaluation records the real stop".
  - `app/packages/communications-contracts/src/message-handoff.ts:21-23` extends the closed `NOT_ATTEMPTED` with `CALL_NOT_AUTHORIZED` and claims it is "never of a message stopped during its preparation". A template invalidation found at this point is exactly such a stop.
- Gap: The attempt's durable record says only "call not authorized". The template cause lives in a log and in a later intent-level stop, and that stop exists only if the redelivered evaluation still fails the gate. For a transient cause (policy unreadable, then readable) the attempt keeps a generic reason. The attempt-level contract therefore cannot say why this attempt was refused, which is the gap #1634 AC3 asks D21 to close. Nothing is sent and nothing is reported as a provider refusal, so this is not a truthfulness breach of the provider outcome.
- Fix for the follow-up PR: Store the closed refusal code with the attempt (for example `call_refusal` = `TEMPLATE_GATE` | `BLOCKED` | `WINDOW_CLOSED` beside the `NOT_ATTEMPTED` row), or record the template stop in the same transaction as the refusal. Show it in the history. Correct the contract comment at `message-handoff.ts:21-23`.
- Confidence: MEDIUM · Ruling: none (not covered by ruling 4/10, which concern provider lookup and the retry rule)

### B-10 [T3][INCOMPLETE] (comment) No leak test covers the Auth side of the protected release on failure paths
- Issue/AC: #1636 addendum AC2 — "Testy pokryjí celý D21 preparation/owner release/D22 transport včetně chyb před provider fází, serialization, timeoutu a non-Redacted subject/to." (Tests cover the whole preparation / owner release / transport path, including errors before the provider phase, serialization, timeouts and the non-Redacted subject/to.) #1636 addendum BDD: an exception holding a protected value leaves only a safe reason and correlation in logs and durable stop evidence.
- Code:
  - Communications side, covered: `app/verticals/communications/tests/integration/protected-evidence-canary.test.ts:60-80,719-808` scans Communications and Core tables, logs, spans and output. It runs Communications' adapters of the Auth Reads over a scripted transport.
  - Auth success path, covered: `app/scripts/integration/auth-communications-password-reset.test.mts:135-157` (CI-only).
  - Auth failure paths, not covered: Auth's own Read server (`app/verticals/commerce-customer-context/src/api/portal-auth-protected-release.read.ts:33-57`, which attaches a failure as `cause`), `protected-handoff.ts:228-252` (store, sealer and ledger-probe failures) and `owner-facts.ts:118-137`. Their tests (`tests/unit/portal-auth-protected-release-read.test.ts:116-220`, `portal-auth-protected-handoff.test.ts`) check verdicts only, not logs, spans or errors.
- Gap: The code sanitizes (`withSafeCause` in `portal-auth-communication-store.ts:37` and `communications-ledger-probe.ts:38-39`). But the owner-release half of the path named by AC2 has no canary proving that a store, sealer or decode failure while a secret and address are in hand leaves nothing in Auth's logs, spans or Read problem. AC2 asks for that test, not only for safe code.
- Fix for the follow-up PR: Add a canary test in `commerce-customer-context`. Run the protected-release Read with a store, sealer and ledger probe that fail or die carrying the address, link and code. Capture logs, spans and the HTTP problem body, and assert none of the canaries appear.
- Confidence: MEDIUM · Ruling: none (ruling 9 covers only the missing span exporter, not missing tests)

## Checked and found clean (no finding)
- No new log, annotation, error or stored row carries a recipient address, token, link, code, subject or body. Checked: every `Effect.log*` / `annotateLogs` added in non-test code; `safeCauseOf`, `failedBecause`, `withSafeCause`; communications and portal-auth migrations; `ProviderBindingSchema` (references, HMAC digest, `ontos-attempt-<id>` key only); the Resend callback parser, which reads no `to` / `subject`.
- Protected release request and response: references only in the request; `RedactedFromValue` in the response; Read evidence `metadata_only` (`portal-auth-protected-release.read.ts:82-85`); only the `prepare-message-handoff` worker may ask (`:59-63`; `portal-auth-owner.ts:387`).
- Owner slots are filled in one pass, never in the subject, and escaped in HTML (`owner-slots.ts:22-51`). A released value is never re-read as a slot.
