# PR #2211 (D22 Messaging Adapter) — spec vs code audit

- **Spec:** issue #1598 and its sub-issues #1600–#1682 (46 leaves under 10 parents) and #1752, plus the cross-issue #1405 and the D22 addendum in #326. Both the issue bodies **and** the binding issue comments ("GOLD", "Závazný dodatek", R1–R9 decision, sanity/execution-scope comments) were read.
- **Code:** PR #2211 `feat(communications): D22 Messaging Adapter (#1598)`, merged 2026-12-07 as one squash commit `24eeb00751`. It changes 592 files, +159 591 / −4 176 lines; about 100k of the added lines are generated Drizzle `snapshot.json`.
- **Owner rulings:** the 15 rulings and decisions recorded by the implementer (`.codex/plans/issue-1598-messaging-adapter/evidence/design.md` §8, rulings 1–15 and OD-2…OD-6) were taken as given. A mismatch covered by a ruling is still listed, tagged **RULING-ACCEPTED**, and normally kept at T3. A ruling covers only what it literally says.
- **Date:** 2026-12-08.
- **Method:** nine read-only lanes.
  - **A–H** checked the acceptance criteria per parent: A covered 22.0/22.1, B 22.2, C 22.3, D 22.4, E 22.5, F 22.6 with #1405/#326, G 22.7/22.8, and H 22.9 with #1752 and the PR body.
  - **X** mapped every changed file to the issue or ruling that justifies it.
  - Lanes A–G ran a second pass against the binding comments. Some findings were raised, lowered or withdrawn as a result.
  - The merged list below removes duplicates. Bracketed IDs such as `[D-02]` point into the raw lane files in [`pr-2211-d22-audit-raw/`](pr-2211-d22-audit-raw/), which hold the full spec quotes, line references, a per-AC coverage table and the proposed fix for each item.
- **Limits:** static reading only. No test, build or CI run was executed. Before publishing, the auditor re-checked these claims in the code:
  - H-01: there is no evidence report, and the PR body claims "Fully met 47/47 … #1682 closes only with this PR".
  - H-03: `privacy-eligibility-gate.ts:106-111` refuses every non-binding subject.
  - X-03: the published contracts still list `APPROVED_RECIPIENT_DISCOVERY`.
  - D-13: the suppression migration ignores the provider account.

## Tier legend

| Tier | Meaning |
| --- | --- |
| **T1 Critical** | A hard prohibition in the spec is broken, a security/privacy requirement is not met, or an acceptance result is reported as met when the code cannot support it |
| **T2 Major** | A required behaviour is missing, incomplete or wrong, or a required scenario has no code/test |
| **T3 Minor** | Smaller deviations, secondary gaps, ruling-accepted residuals, doc inaccuracies |
| **T4 Extra** | Code no issue asks for ("hallucinated" scope). Marked harmless, risky, or conflicting with an exclusion |

Type tags: `MISMATCH` (contradicts the spec) · `MISSING` · `INCOMPLETE` · `INCORRECT` · `FALSE-CLAIM` (docs, tests or the PR text say something the code does not support) · `EXTRA`.

## Summary

| Tier | Count |
| --- | --- |
| T1 | 1 |
| T2 | 11 |
| T3 | 44 (12 of them RULING-ACCEPTED in full or in part) |
| T4 | 10 |

**Headline.** The core transport mechanics hold up well. The hard D22 prohibitions are met in code and tests:
- no blind re-send after an unknown outcome;
- no fallback to a second provider or account;
- one call permit per attempt, committed before the provider call;
- the attempt's provider binding is kept across configuration rotation;
- no addresses, tokens or bodies in logs, errors or stored rows;
- no backfill on activation;
- the real Resend adapter is wired in production.

The concurrency, restart and late-answer scenarios are tested with two workers and injected crashes. The problems cluster in five places:

1. **Acceptance honesty.** The #1682 evidence report (per scenario: commit, run, environment, providerMode, PASS/FAIL/BLOCKED/NOT_RUN, mapped to the #1411 rows, with a handover to #1427 ACT-06) does not exist. Even so, the PR says "Fully met 47/47" and that #1682 closes with the PR. The PR's own `MESSAGING_ADAPTER.md` says "No end-to-end proof … Not run". **(T1-1)**
2. **Privacy semantics.** An acknowledgement can still mark an External Obligation ACHIEVED. #1677 has no D22-side part. #1752 was implemented by deleting D21's source-processing Privacy path, so only pre-verification subjects can ever be ALLOWED. **(T2-3, T2-4, T2-5)**
3. **Provider evidence correctness.** Two bounce problems:
   - The bounce subtype mapping is inverted: `Permanent/NoEmail` is recorded as a provider drop.
   - The address block ignores the provider account. A bounce via account X blocks account Y, and a delivery via Y lifts the block, which the GOLD comments forbid in both directions. **(T2-6, T2-7)**
4. **Public webhook hardening.** The route has no effective body-size, rate or concurrency limit. A 5xx span carries the raw `svix-signature`, which is latent while no span exporter exists. **(T2-1, T2-2)**
5. **Invitation chain vs owner decisions and the #326 exclusion.**
   - Staff inviters are held to the company-tie rule, against the "staff keep the Party-read rule" decision.
   - The protected release is not bound by the owner to the proof's own intent or attempt.
   - Create/Resend now refuse a delivery method that #326 still publishes, although the #326 addendum says Create/Resend "se nemění" (do not change). **(T2-8, T2-9, T2-10)**

The remaining items are many stale or contradictory statements in `MESSAGING_ADAPTER.md`, `resend.md` and `DEPLOYMENT.md`, a few smaller behavioural gaps, and unrequested platform changes. The riskiest of those is the relaxed `schemaVersion` guard for generated module reads.

---

## T1 — Critical

### T1-1 [MISSING / FALSE-CLAIM] No D22 acceptance evidence report exists, yet the PR reports #1682 (and 47/47) as met
*[H-01, H-09]*
- **Spec:**
  - #1682 GOLD F–H and addendum AC-D1..D4 ask for one record per scenario: "Scenario identity | Issue, scenario ID, acceptance criterion a relevantní #1411 řádek … Verze … Běh … Prostředí … providerMode … Stav PASS / FAIL / BLOCKED / NOT_RUN". They also ask for a "Mapování na autoritativní #1411 | E13 … E14 … E18 … E23 … E25 … E21/E22 … E26" and a statement of "#1427 ACT-06 přebírá…". Finally, "Uvést, která konkrétní implementovaná D22 issues lze uzavřít" (list which issues may be closed).
  - #1612 and #1679 ask for the same matrix.
  - Root #1598 FINAL GOLD H.8: "Každý scenario evidence item má identity, commit/build, test/příkaz, skutečný čas/prostředí/providerMode … a PASS/FAIL/BLOCKED/NOT_RUN".
  - The execution-scope comment: "#1682 NOW je konkrétní evidence deliverable".
- **Code and docs:**
  - The PR adds no evidence document. `app/docs/evidence/` has only `1094` and `1412`.
  - `E13|E25|ACT-06|#1411|NOT_RUN` appear nowhere in the D22 docs.
  - `providerMode` appears only in two test headers.
  - The PR body gives only unit/integration totals, yet states "Implemented 47/47 … Fully met 47/47 … #1682 (record evidence and hand over) closes only with this PR".
  - The merged docs say the opposite: `app/docs/architecture/MESSAGING_ADAPTER.md:976` "End-to-end acceptance and live provider evidence belong to #1612 (#1678 to #1682). Not run." and `:1055` "No end-to-end proof of the composed path".
- **Rulings:** none covers this. Ruling 15 accepts only the CI-only suites for #1682 item 3. The 2026-12-04 block says "#1682 is not moved by these rulings".
- **Effect:**
  - The root acceptance (H.8) and #1682 are unmet. #1612 and #1679 are also incomplete.
  - Nobody can tell which scenario passed in which provider mode without reading 30+ test files.
  - The "47/47 fully met" headline is not supported.
- **Fix:**
  - Add `app/docs/evidence/1598/acceptance.md`, following the `app/docs/evidence/1412/` convention.
  - Give one row per scenario of #1678–#1681, #1611 and #1752: id, AC, #1411 row, test `file:line` or command, commit `24eeb00751`, CI run and date, `providerMode`, the substituted boundaries, expected and observed result, and the status.
  - Mark live, inbox and Resend rows `NOT_RUN`. Mark production rows blocked by OD-6 or by the Privacy values `BLOCKED`, with their owner.
  - Add a separate #1427 ACT-06 handover and the list of closable issues.
  - Fix the stale lines `:976` and `:1055`.

---

## T2 — Major

### T2-1 [INCOMPLETE] Public provider webhook is live without effective body-size, rate or concurrency protection
*[D-01]*
- **Spec:** #1651 "Stanovit bezpečné zacházení s velikostí a strukturou vstupu" (define safe handling of input size and structure). OD-2 approved mounting the route "signature checked". It did not approve dropping the protection.
- **Code:**
  - `app/verticals/communications/api/index.ts:166-176` mounts the route unconditionally.
  - `api/provider-webhook/handlers.ts:57-72` checks a 64 KiB cap on the stream.
  - The doc itself admits that the BFF "reads the whole body of every JSON request into memory before routing, so the 64 KiB cap limits what is verified … not what is buffered" and that "the route has no rate or concurrency limit" (`MESSAGING_ADAPTER.md:576-585`, gap row `:1052`).
  - Refusals are logged per request.
- **Effect:** an unauthenticated public route in every deployment, even with no endpoint registered at Resend. It exposes memory and log-flood DoS.
- **Fix:**
  - Reject over-cap `content-length` and chunked bodies before the body parser runs, for example with a path-scoped middleware or a per-route body limit.
  - Configure ingress rate and concurrency limits for the path (`zerops.yaml`/topology), or keep the route behind a flag that defaults to off until they exist.
  - Rate-limit the refusal logs.

### T2-2 [INCOMPLETE] A 5xx server span of the webhook carries the raw request, including `svix-signature`
*[D-08]*
- **Spec:**
  - #1651 GOLD F6: "Nezveřejnit signing secret, použitelné signature/replay materiály".
  - GOLD AC5: "běžné error/trace paths neodhalí credentials nebo raw PII/payload".
- **Code:**
  - On 503 (`handlers.ts:100-114`), Effect's HTTP tracer puts the request object into the failed span.
  - The `RedactedNames` annotation (`shared/provider-webhook-api.ts:36`) does not apply there, as `MESSAGING_ADAPTER.md:567-570` admits.
- **Ruling:** PARTIAL. Ruling 9 accepts the span residual for #1636 AC1 only, not for #1651 AC5/F6.
- **Effect:** the leak is latent because no span exporter exists. It becomes real once an exporter is configured. It is T2 rather than T1 only because it is latent.
- **Fix:** redact or replace the failure value of this route's server span, or disable request tracing for the route. Add a canary test. Make HR-40/HR-46 a hard gate before any exporter is added.

### T2-3 [INCORRECT] An acknowledgement or a human claim can still mark a Privacy External Obligation ACHIEVED
*[G-01, H-05]*
- **Spec:**
  - #1677 AC1: "Provider acknowledgement v testu nemůže vytvořit achieved/complete outcome".
  - #1677 addendum AC-D1: "Ack-only, human-confirmation-only a zapsaný receipt bez skutečné effect evidence nesmějí vést k achieved".
  - #1611 addendum AC-D2.
  - #1752 AC7: "Receipt s pouhým ack nebo lidským tvrzením bez effectu nedokončí opatření".
  - #1598 R8 and S9: "ack, lidské tvrzení či zápis receipt nejsou provedení".
- **Code:**
  - `app/verticals/privacy/shared/domain/external-obligations.ts:88-125, 166-185`: `ACHIEVED`/`PARTIAL` needs only one `evidenceRefs` entry that the obligation does not already hold.
  - References are untyped strings, and `MESSAGING_ADAPTER.md:224` concedes "nothing proves that a new one evidences an effect".
  - A first record `{executionStatus:'ACHIEVED', evidenceRefs:['provider-ack-123']}` passes.
  - The only test (`external-obligation-revisions-postgres.test.ts:221-236`) covers an ack that the obligation already held.
  - The evidence has no effect time, so a late receipt after a new Legal Hold cannot be told apart.
- **Ruling:** none. Ruling 8 covers only the approval/Legal Hold gate (AC-D3), and ruling 5 covers only the Privacy values.
- **Fix:**
  - Type the evidence: `kind: ACKNOWLEDGEMENT | APPROVAL | EXECUTION_EFFECT`, plus issuer, target or holder, and `observedAt`.
  - Require an `EXECUTION_EFFECT` from the role holder or owner of the exact target for `ACHIEVED`/`PARTIAL`, on the first record and on every revision.
  - Consider reusing Privacy's existing `OwnerExecutionOutcome` path.
  - Add an ack-only first-record test.
  - The code is Privacy-owned, so it needs Privacy owner sign-off.

### T2-4 [INCOMPLETE] #1677 has no D22-side part: no provider Privacy-request statuses and no documented provider limits
*[G-02]*
- **Spec:**
  - #1677: "D22 musí do existujícího Privacy procesu vracet to, co konkrétní provider skutečně provedl". It also says "Pro každého známého relevantního role holdera evidovat vlastní rozsah a outcome" and "Pokud provider výsledek neumí doložit, přiznat omezení a odpovědnou další práci".
  - #1677 D–E (comment): "předat otevřenou povinnost s odpovědným ownerem".
  - GOLD: "HTTP 200 / queue receipt | Acknowledgement pouze dle skutečného doloženého kontraktu".
- **Code:**
  - All the #1677 work is in Privacy's obligation ledger, whose Action admits no module or workload (`privacy/tests/unit/external-obligations.test.ts:282-287`). So no D22 path feeds it.
  - The only provider-side statement is the constant `providerSideDispositionEvidence: 'NOT_HELD_BY_COMMUNICATIONS'` (`communications-contracts/src/apis/privacy-owner-coverage.ts`).
  - Neither `resend.md` nor `MESSAGING_ADAPTER.md` (§External copies `:695-733`) says what Resend keeps, whether it can delete or restrict, or what can be proven.
- **Ruling:** partly. Ruling 5 covers the stand-in Privacy values only. The provider-capability statement and the handoff are not covered, and ruling 8 is AC-D3 only.
- **Fix:**
  - Add a "Privacy requests at the provider" section to `resend.md`, citing Resend's retention and deletion capabilities. State the limit and name the next owner.
  - Add a closed per-holder status to the coverage Read, for example `providerMeasureCapability: NONE_DOCUMENTED`.
  - Hand Privacy an open obligation with a responsible owner.

### T2-5 [INCORRECT / EXTRA-REGRESSION] #1752 was built by deleting D21's source-processing Privacy path; only pre-verification subjects can ever be ALLOWED
*[H-03, X-01]*
- **Spec:**
  - #1752 D1: "Použít existující Privacy canonical intended-use reference nebo ji úzce doplnit pro schválený D21 message type".
  - #1752 E: "Plošný redesign Privacy, Auth, Core, D21…" is out of scope.
  - #1598 R acceptance 4.2: the reference serves "všechny odpovídající schválené operace v jejím vlastním scope".
  - D22-R4 allows replacing the source declaration with reference + dynamic facts. It does not allow dropping subject kinds, and `PRIVACY_BINDING` is only one `SubjectLocator` variant.
- **Code:**
  - `app/verticals/communications/src/integrations/privacy-eligibility-gate.ts:106-111` returns `Indeterminate({ cause: 'CONTEXT_NOT_SUPPORTED' })` for every subject other than `PRIVACY_BINDING`. *(verified)*
  - The previous `SOURCE_PROCESSING` question, `executeSourceProcessingEligibilityWithAuthorization` and `privacy.core.source-processing-eligibility.read` usage were deleted, which leaves dead code on the Privacy side.
  - The document Privacy test (`document-privacy-intended-use.test.ts:72-128`) routes documents through a *pre-verification* binding.
- **Effect:**
  - A message to a verified Party (`PARTY_TARGET`) or a located source record (`SOURCE_ASSERTED`) can never be ALLOWED, whatever Privacy would answer.
  - This removes a D21 capability, and no issue asks for that.
- **Fix:** restore the source-processing consumer for `SOURCE_ASSERTED`/`PARTY_TARGET`, carrying the intended-use reference alongside it. Otherwise get an explicit PO ruling that D22 supports only pre-verification subjects, and record it in #1396/#1752. Switch the document test to the subject kind a document recipient really has.

### T2-6 [MISMATCH] A permanent bounce via provider account X blocks sends via Y, and a delivery via Y lifts it
*[D-13]*
- **Spec:**
  - #1655 GOLD F9: "account-level block z X se nesmí automaticky stát globálním zákazem adresy ani být automaticky zrušen delivery přes Y … přesnou aplikovatelnost určuje D21 #1396, nikoli D22 odhadem".
  - GOLD AC5 requires account-swap tests.
  - #1604 GOLD AC7: "Žádná plošná cross-account/snapshot blokace". F10: "Historical account X restriction se nepřenáší automaticky na Y".
- **Code:**
  - `app/verticals/communications/drizzle/20261130171818_match-suppression-contact-evidence/migration.sql:1-36` says "The provider key is deliberately not compared". The latest `DELIVERY_PROVEN`/`BOUNCED_PERMANENT` across all accounts decides.
  - There is no test of "bounce X → send Y" or "bounce X → delivery Y → send".
  - The doc justifies the rule with "#1655 AC5" (`MESSAGING_ADAPTER.md:676-681`).
- **Fix:** scope the block to the original `provider_key` (account and environment), or get an explicit #1396 owner ruling that a recipient-server bounce is address-level across accounts. Add both account-swap tests.

### T2-7 [INCORRECT] Bounce subtype mapping is inverted: `Permanent/NoEmail` (and a subtype-less permanent bounce) becomes `DROPPED_BY_PROVIDER`
*[D-02, D-07]*
- **Spec:**
  - #1653 GOLD F3: "DELIVERY_FAILED / BOUNCED_PERMANENT při doloženém permanentním odmítnutí; jinou klasifikaci použít jen podle skutečné provider evidence".
  - #1655: a bounce must be "využitelné stávajícími pravidly" (usable by the existing rules).
- **Code:**
  - `app/packages/messaging-adapter/src/resend-callback.ts:235-249` maps only `Permanent/General` to `BOUNCED_PERMANENT`. Everything else becomes a drop, including a bounce with no subtype (`:246`).
  - Unit tests lock this in.
  - The doc table at `MESSAGING_ADAPTER.md:636-642` repeats it and also omits the emitted `dropCause: PROVIDER_SUPPRESSION_LIST`.
- **Effect:**
  - The history shows "dropped by provider" for a recipient-server rejection.
  - The #1396 block reacts only to `BOUNCED_PERMANENT`, so it never stops later messages to a non-existent address.
- **Fix:**
  - Default a permanent bounce to `BOUNCED_PERMANENT`. Use a drop only for the proven suppression subtypes.
  - Update the tests and the doc table.
  - Add a forward migration so that a redelivered event stored under the old mapping becomes `DUPLICATE` rather than an unsettleable `CONFLICT`.

### T2-8 [INCOMPLETE] The invitation proof's protected release is not bound by the owner/Shell to the intent or attempt of that proof
*[F-02]*
- **Spec:**
  - #1606: "jedinému oprávněnému provider handoffu" (the single authorised provider handoff).
  - #1663: "Worker nedostane možnost pročítat ostatní pozvánky" (the worker must not be able to read other invitations).
  - #1662 addendum 2.4: "nejde o … univerzální token ani oprávnění pro jiný proof".
  - #1606 addendum 2.4: the handoff is not a bearer right.
  - #1598 R1: no new bearer token.
- **Code:**
  - `packages/counterparty-invitation-contracts/src/apis/counterparty-invitation-release.ts:19-36`: `binding {attemptId, intentId, templateContentDigest}` is only echoed back (`counterparty-invitation-owner-answers.service.ts:272`).
  - The Shell HANDOFF hop proof (`apps/shell-super-app/api/auth/gateway-workload-evidence.ts`, `invitationIntentAcceptedForCompany`) checks only that the handoff's intent was accepted in the same company.
- **Effect:**
  - A handoff for intent A in company X can fetch the raw claim link and original address of proof B in the same company, provided it names B's exact IDs.
  - Communications does check the echo, so a correct D21 build does not cross proofs. The owner-side property is still missing.
- **Fix:** in the Shell HANDOFF evidence, join the accepted intent's source occurrence (the proof reference) to the requested `proofReference`, or have the owner check it. Add a negative test that the release of proof B under intent A is refused.

### T2-9 [MISMATCH] Staff inviters are held to the company-tie rule; the owner's "staff keep the Party-read rule" never takes effect
*[F-01]*
- **Spec:** owner decision 2026-12-02: portal administrators may use only contacts tied to their own company, and "Staff keep the Party-read rule". #1405 C: "oprávnění kontroluje původní owner" (the original owner checks authority).
- **Code:**
  - `app/verticals/commerce-customer-context/src/integrations/invitation-contact-access.ts:224-240, 259-267` selects the rule by whether the inviter holds `counterparty.access.manage`, not by the kind of principal.
  - The README admits that the Party-read branch is "the fallback only" (`README.md:277-279`).
  - Release requires the tie for every invitation (`invitation-message-facts.ts:48-51`, `counterparty-invitation-owner-answers.service.ts:208-210, 254-256`) and requires manage (`counterparty-invitation-release.service.ts:76-99`).
- **Effect:**
  - Staff cannot invite through a contact they may read that is not tied to the company.
  - An invitation created through the Party-read branch is sealed, relayed and submitted, but its release always returns `AUTHORITY_LOST`, so it can never be sent.
- **Fix:** select the rule by principal kind (portal customer vs staff). Record which rule admitted the contact, and ask `contactTied` at release only for tie-admitted invitations. Add a composed staff-inviter test.

### T2-10 [EXTRA / MISMATCH with #326 exclusion] Create and Resend now refuse `APPROVED_RECIPIENT_DISCOVERY` and any delivery reference not shaped `<uuid>:<revision>`
*[X-03, F-05]*
- **Spec:**
  - #326 D22 addendum, point 6: "Create/resend/revoke/claim … se nemění".
  - #1598 E and the #1606 comment: #326 alone owns create/resend/revoke/claim.
  - #1405 E: create, resend, revoke and claim are out of scope.
  - Only D22-R6 (atomic outbox reference in the owner transaction) and the "inviters" ruling authorise changes to those Actions.
- **Code:**
  - `commerce-customer-context/shared/domain/invitation-contact-reference.ts:10-29`, `src/actions/invitation-action-support.ts:43-56`, `create-counterparty-access-invitation.action.ts:61,77` and `resend-counterparty-access-invitation.action.ts:84-85` refuse the method.
  - The #326 domain contract, the persistence schema and the DB checks (`schema.ts:1918,2038`, `access-persistence.ts:117`) still publish it. So does the D24 storefront contract (`commerce-storefront-api-contracts/src/counterparty-invitation.ts:30-33`). *(verified)*
- **Effect:** a published method is refused with `invitation_invalid`. Invitations stored with another reference format can no longer be resent. This is a #326 lifecycle policy change made in a D22 PR.
- **Fix:** get a #326/D24 owner decision. Either remove the method from every published contract and migrate or document the existing rows, or accept it in the Action and stop only the message.

### T2-11 [INCOMPLETE] A provider acceptance whose id exceeds 256 characters is discarded, including a signed, tag-correlated callback
*[C-02]*
- **Spec:**
  - #1650 GOLD G: "Pokud acceptance lze nezávisle kvalifikovaně doložit, nezahodit ji kvůli reprezentaci".
  - #1650 AC2 and #1603 GOLD F9: "Qualified acceptance se neztratí při representation failure".
- **Code:**
  - `email-delivery/src/resend.ts:215-217,274-279`: a long receipt id gives `INDETERMINATE`, which GOLD G allows when the evidence is insufficient.
  - `messaging-adapter/src/provider-reference.ts:9,21-24` produces no reference above 256 characters.
  - `resend-callback.ts:298-301` rejects a signed `email.sent`/`email.delivered` as `EVENT_UNREADABLE`, although its tags identify the exact attempt and `providerRef` is optional.
- **Effect:** the attempt stays unknown for good. Practical impact is low, because Resend ids are UUIDs today.
- **Fix:** hash any non-empty id up to a DoS bound such as 4 KiB, or emit the observation without `providerRef`. Add 257- and 4096-character tests on both paths.

---

## T3 — Minor

Grouped by theme. Full text, quotes and fixes are in the raw lane files.

### Recovery and retry semantics
| ID | Type | Finding | Where | Ruling |
| --- | --- | --- | --- | --- |
| T3-1 *[A-02, B-03, E-03]* | MISMATCH | After a proven non-submission (`NOT_ATTEMPTED`, `UNAVAILABLE/configuration`, `REJECTED`), a new attempt starts automatically, including for Auth types with recovery `NONE`/resend `NOT_ALLOWED`. It is bounded only by Core's generic budget (5 per redrive). The PR also turned `followUpOf` from `NONE` into `CONFIGURATION_DUE`. This conflicts with #1616 AC3/AC4, #1634 rule 5, #1598 BR-08 and #1658 GOLD F3. If the ruling is withdrawn, this is T1. | `retry-eligibility.ts:81-93`, `process-intent-handoff.ts:1484-1486`, `outbox-worker-defaults.ts:16-24` | RULING-ACCEPTED (#1634 OD, ruling 10) |
| T3-2 *[E-01]* | INCORRECT | An attempt left PREPARED that never got a call permit is shown as "submitted / effect unknown" forever. The durable permit table, read after the DB window has closed, proves nothing was sent, so the message (for example a password reset) is stuck while the history says the opposite. Fix: close it `NOT_ATTEMPTED` based on the permit table and the DB clock. | `call-boundary.test.ts:256-283`, `process-intent-handoff.ts` | none |
| T3-3 *[E-02]* | INCOMPLETE | The provider call starts with any remaining budget above 0 ms. A slow owner phase therefore produces an unknown outcome that cannot be resolved. Require at least the transport timeout, or refuse with `NO_TIME_LEFT`. | `process-intent-handoff.ts:1593-1599, 795-815` | none |
| T3-4 *[E-06, C-04]* | INCOMPLETE | Every 429 is `rate_limited`: a daily or monthly quota is treated like a per-second limit and `retry-after` is dropped. Refusal is decided by status code alone, without reading Resend's error name. The two kinds of 409 are not told apart in the evidence. This conflicts with #1659 F7, #1605 F12 and #1649 GOLD F3/AC2. | `email-delivery/src/resend.ts:224-246`, `transport-outcome.test.ts:80` | none |
| T3-5 *[E-05]* | INCOMPLETE | For an unknown outcome the history's only next step, `RECORD_QUALIFIED_EVIDENCE`, has no operator action in production: the webhook is not registered at Resend and there is no lookup. | `diagnosis.ts:114-116` | partly (ruling 4) |
| T3-6 *[E-10]* | INCOMPLETE | The source owner's outcome feed has no reason field. A dead or broken-configuration message shows as in progress, and "call in flight" cannot be told apart from "unresolvable" (#1660 F2/AC6). | `source-outcome.ts:52`, `core-delivery-facts.ts` | none |
| T3-7 *[B-07]* | MISMATCH | An "incomplete message" shares the `SOURCE_AUTHORITY_UNAVAILABLE` category with "owner unavailable", and both are retried as unproven stops (#1634). | `release-checks.ts:16-28` | none |
| T3-8 *[B-09]* | MISMATCH | A template stop at the call boundary (`TEMPLATE_GATE`/`BLOCKED`/`WINDOW_CLOSED`) is stored on the attempt only as `NOT_ATTEMPTED / CALL_NOT_AUTHORIZED`. The real cause is only logged, against #1634 AC3 and #1598 BR-06. | `process-intent-handoff.ts:1138-1178`, `message-handoff.ts:21-23` | none |
| T3-9 *[H-06]* | INCOMPLETE | In production an enrollment replay never converges, because the API wires an unavailable outcome transport. Convergence is proven only with a test transport. This is the gap #1612 GOLD G lists under #1678: it was made safe but not closed. | `commerce-customer-context/api/index.ts:491-503` | none |

### OD-4 (Portal Auth verification re-send)
| ID | Type | Finding | Where | Ruling |
| --- | --- | --- | --- | --- |
| T3-10 *[A-01, X-05]* | MISMATCH | OD-4 was built differently from the approved "exact change", which was a read-only observation with no provider call. The continuation still calls `sendVerificationEmail` when Auth's new counter says "never submitted", and it reads FOUND before the user verifies. Auth gained three columns (`verification_possible_submissions`, `verification_refused_submissions`, `verification_send_claimed`) in two migrations: a second send record outside D21 (#1615). The approved "same count on both routes" test exists only for DIRECT. #1598 GOLD G lists "DIRECT verification replay vrací ISSUE" as an open risk. | `portal-auth-account-creation-reconciliation.ts:51-111`, `verification-replay.ts:193-245`, `drizzle-portal-auth/20261201085647_*`, `20261201095128_*` | partly (OD-4: the stop only) |
| T3-11 *[X-04]* | MISMATCH | The DIRECT Portal Auth route no longer re-sends the verification link on an enrollment replay. #1681 keeps the existing DIRECT path. This is probably covered by the resend ruling, but not literally. | `api/portal-auth/provider/account-create.ts:229-290` | probably (OD-4 / resend) |

### Message assembly and the transport boundary
| ID | Type | Finding | Where | Ruling |
| --- | --- | --- | --- | --- |
| T3-12 *[B-06]* | INCORRECT | Format validation (address, subject, control characters, size) runs only in `submit`, after the attempt and the call permit are committed. A malformed message uses up an attempt. The contract comment claims that `bind` can prove `MESSAGE_INVALID`. | `messaging-adapter/src/transport.ts:170-187`, `prepared-submission.ts:91-99` | none |
| T3-13 *[C-06]* | MISMATCH | A non-link document is refused with `field: 'text'`, which names the wrong field. | `transport.ts:179-186` | none |
| T3-14 *[G-12]* | INCOMPLETE | D22 does not check prepared documents against their pin before submission: revision 1, a `core.media.asset` reference, `ORIGINAL_RECIPIENT` scope, unique slots, and that the link belongs to the pinned Asset (#1666 addendum). | `transport.ts:171-186` | none |
| T3-15 *[G-13]* | INCOMPLETE | The last Current reading (Privacy, document, recipient) runs in `planAttempt`, before `beginAttempt` and the call-permit transaction. A right revoked in that window is missed (#1608 F, #1598 R5, #1667 GOLD). | `process-intent-handoff.ts:1384-1404` | none (ruling 2 is Auth-only) |
| T3-16 *[B-04]* | INCOMPLETE | Auth's validity verdict is not re-read between the protected release and the provider call (#1633 AC5). | `process-intent-handoff.ts:1390, 1162-1281` | RULING-ACCEPTED (ruling 2) |
| T3-17 *[B-08]* | INCOMPLETE | Auth's protected release does not itself check which intent, attempt or content it serves; it only echoes them back (#1633 addendum AC2). | `portal-auth/communications/protected-handoff.ts:228-252`, `owner-facts.ts:118-136` | none |
| T3-18 *[B-10]* | INCOMPLETE | No leak or canary test covers the Auth side of the protected release on failure paths (#1636 addendum AC2). | Auth release store/sealer tests | none |
| T3-19 *[B-05]* | INCOMPLETE | Span redaction rests on containment, with no exporter-level guarantee. | `defect-containment.ts:29-69` | RULING-ACCEPTED (ruling 9) |

### Provider configuration and submission
| ID | Type | Finding | Where | Ruling |
| --- | --- | --- | --- | --- |
| T3-20 *[C-11]* | MISMATCH | The per-sender `endpoint` accepts any https host, which then receives the tenant's Resend API key and the full message. #1638/#1603 GOLD: a valid HTTPS URL is not proof of an approved destination. Restrict it to the Resend origin or a reviewed allowlist. | `messaging-adapter/src/configuration.ts` | none |
| T3-21 *[C-09]* | INCOMPLETE | The idempotency key names only the attempt, not the environment. Two deployments sharing a Resend account, for example staging restored from production, can collide within 24 h (#1643 GOLD F2). | messaging-adapter key builder | none |
| T3-22 *[C-10]* | INCOMPLETE | A rotated key is not checked against the `accountRef` it is declared under (#1641 GOLD F4). | `configuration.ts:115-140` | none |
| T3-23 *[C-01]* | INCOMPLETE | 401/403 is correctly a final REJECTED, but there is no rotation runbook for the order in which to replace, restart and revoke. A key revoked before the restart loses every message in that window. | `resend.md`, `DEPLOYMENT.md` | none |
| T3-24 *[C-07]* | INCOMPLETE | Late callbacks after an account switch depend only on a runbook line. Nothing detects that a former account's webhook route was removed. | `webhook-routes.ts` | none |

### Provider webhook and evidence
| ID | Type | Finding | Where | Ruling |
| --- | --- | --- | --- | --- |
| T3-25 *[D-04]* | INCOMPLETE | There is no bounded store for not-yet-assignable evidence. Unassignable callbacks are acknowledged with 200 and dropped, and the evidence is lost if Resend gives up (#1654 AC1/AC6, #1652). The residual is missing from the gap table. | `resend-webhook.service.ts:71-101` | RULING-ACCEPTED (ruling 7) |
| T3-26 *[D-05]* | MISSING | `email.failed` and `email.delivery_delayed` are ignored. There is no qualification by reason, no positive tests (#1653 GOLD AC3), and no named handoff to #1402/#1396 in the gap table (AC6). | `resend-callback.ts:195,326-329` | none |
| T3-27 *[D-06]* | MISMATCH | D22 added `dropCause: PROVIDER_SUPPRESSION_LIST` to the #1402 owner contract, with two migrations, without a recorded #1402/#1396 decision. #1653 GOLD F5/F9 and #1655 F8 forbid this. | `communications-contracts/src/message-handoff.ts`, migrations `20261205124136_*`, `20261205140742_*` | none |
| T3-28 *[D-09]* | INCORRECT | An authentic but unreadable event gets a 400, so Resend retries a poison event, which counts toward endpoint auto-disable. The `tags` shape was never checked against real Resend. | `resend-callback.ts:206-212, 271-272`, `handlers.ts:102` | partly (live-evidence ruling) |
| T3-29 *[D-11]* | INCOMPLETE | Signing-secret rotation accepts an unbounded list of secrets per route (#1651 GOLD F7). Cap the list at 2. | `webhook-routes.ts:32-39` | none |
| T3-30 *[D-12]* | INCOMPLETE | For an attempt with no stored binding and no call permit, the first callback becomes its provider authority (#1652 GOLD F8). Exposure is low for attempts on the new path. | migration `20261205140742_*:64-93` | none |

### Invitations (#1606, #1405, #326)
| ID | Type | Finding | Where | Ruling |
| --- | --- | --- | --- | --- |
| T3-31 *[F-03]* | MISMATCH | The relay, Privacy-bind and submit hops give up after about 15 s of outage (`dead`, operator redrive) instead of waiting while the invitation is valid (#1664, BR-09, #1405 D22 addendum acceptance 2). | `request-counterparty-invitation-communication.worker.ts:30-47`, `submit-…-request.worker.ts:68-119` | none (G1 covers Communications intake only) |
| T3-32 *[F-04]* | INCOMPLETE | Sealed proof material stays decryptable indefinitely, with no named owner or Privacy retention rule or handoff (#1661, #1664). Automatic destruction is correctly absent, as the comments forbid it. | migration `20261130155414_*:3-4`, CCC `README.md:243` | none |
| T3-33 *[F-06]* | INCORRECT | Party Registry `contact-point-counterparty-link` turns its own permission denial into a retryable 503 "unavailable". | `party-registry/src/api/contact-point-counterparty-link.read.ts:106-116` | none |
| T3-34 *[F-08]* | INCOMPLETE | D21 records "not committed yet" (`UNCONFIRMED`) and "owner down" under the same stop reason. | `communications/src/integrations/counterparty-invitation-owner.ts:60-63, 222-224, 270-272` | none |
| T3-35 *[F-09]* | INCOMPLETE | Production invitation delivery cannot run end to end: there is no claim page, no company names or claim templates, the copy is `PENDING-APPROVER`, and the seal key stays unset until OD-6. | CCC `README.md:243-267`, `invitation-message-facts.ts:54-61` | RULING-ACCEPTED (rulings 13, 14) |

### Documents, external copies, operations and Privacy facts
| ID | Type | Finding | Where | Ruling |
| --- | --- | --- | --- | --- |
| T3-36 *[G-05]* | INCORRECT | An approved attachment first asks the document owner and only then stops as unsupported. If the owner is down, the stop becomes "owner unavailable" and Core keeps redelivering a message that can never be sent. | `process-intent-handoff.ts:1366-1376`, `prepare-submission.ts:135-148` | none |
| T3-37 *[G-04]* | INCORRECT | The diagnostic names the wrong responsible owner for `DOCUMENT_RECIPIENT_MISMATCH` and `DOCUMENT_LINK_SLOT_OMITTED`. | `history/diagnosis.ts:31-41, 58-63` | none |
| T3-38 *[G-07]* | INCOMPLETE | The document boundary is proven only against a stand-in. The owner answer has no Tenant echo, and any https URL is accepted as the link. | `document-owner.ts:71-76`, `disclosure.ts:151-…` | partly (ruling 3) |
| T3-39 *[G-10]* | INCOMPLETE | A move to another account of the same provider is labelled `PRIOR_PROVIDER`, so it looks like a provider replacement (#1671). | `communications-contracts/src/privacy-owner/outcome.ts` | none |
| T3-40 *[G-09, G-11]* | INCOMPLETE | In production every external-copy holder is `unresolvedHolder`, because no Processing Relationship source exists. #1677 AC-D3 has no approval or Legal Hold gate on the obligation receipt. | `privacy-owner-inputs.ts:42-57`, `record-external-obligation.action.ts` | RULING-ACCEPTED (rulings 5, 8) |
| T3-41 *[H-04]* | INCOMPLETE | Privacy echoes the `channel` fact but never evaluates it. A question with `sms` against an e-mail policy is ALLOWED (#1752 D2/AC2, #1598 R4). | `privacy/src/services/pre-verification-binding.service.ts:206-276` | none |
| T3-42 *[H-11]* | INCOMPLETE | None of the three Auth flows has a test of qualified delivery: "delivered" while the Auth operation is still open (#1598 GOLD H.2, #1612 GOLD I, #1678). | `auth-communications-adapter.test.mts` | none |
| T3-43 *[X-09]* | MISMATCH | The published Auth Read `portal-auth-issuance-source` changed its response shape incompatibly (`state` → `verdict`, new `FOREIGN_RECIPIENT`, `issuanceRef` moved) but still declares `schemaVersion '1'`. | `portal-auth-contracts/src/apis/portal-auth-issuance-source.ts:28-70` | partly (comment D22-R3 allows the reshape, not the version) |

### Docs, comments, test names and the PR text (FALSE-CLAIM)
| ID | Finding | Where |
| --- | --- | --- |
| T3-44 *[A-03, A-04, A-05, A-07, B-01, B-02, C-03, D-07, E-04, E-07, F-07, G-03, G-08, H-02, H-07, H-08, H-09, X-07]* | One consolidated clean-up of the handover docs. #1682 and #1613 AC4 require that another person can tell the real scope without guessing, so every item below is a spec miss: <br>• "Resend (current)" column: "any other 4xx = rejected" contradicts `resend.ts:224-246` (`MESSAGING_ADAPTER.md:807,815-816`).<br>• "Communications submits nothing today" / "production has no adapter" / "no protected release" (`MESSAGING_ADAPTER.md:83`, `DEPLOYMENT.md:1082`, `protected-release.ts:112-118`) is false: the real adapter and release are wired.<br>• `DEPLOYMENT.md:380`: ingest is "blocked" by the binding writer. It runs under a system enrolment.<br>• "Awaiting product-owner confirmation" (`MESSAGING_ADAPTER.md:931-938, 949-952, 971, 1050`; `unknown-outcome-redelivery.test.ts:350`) for decisions already made on 2026-12-01/02.<br>• `:226` says the #1670 copy facts are "not delivered"; they are (`:695-733`).<br>• `:117`: "no approved type marks an owner-supplied value". The invitation `companyName` does.<br>• `:760`: "three message types". There are four.<br>• `:1051` and `requirement-keys.ts:5-9`: "unmerged invitation lane". It merged in this PR.<br>• Two `@app/email-delivery` defects listed with owner "none" (`:1048-1049`).<br>• `resend.md:121`: a configuration repair "sends nothing". The next Core redelivery sends.<br>• `owner-runtime-configuration.mts:229-238`: contradictory seal-key and relay comments.<br>• Mapping table missing `dropCause`.<br>• `submit-…-request.worker.ts:49-53`: "no reader of outcomes yet". The observer is in this PR.<br>• `invitation-communications-transport.test.mts:49-50,865`: says Privacy cannot bind an invitee. The production worker does (`:88-103`).<br>• Test title "a new Asset" never assigns one (`document-handoff.test.ts:95-110`).<br>• PR body: "#1405, #1662-#1682" mislabels the ranges; "Fully met 47/47" (see T1-1). | see the cells |

---

## T4 — Extra (not requested by any issue)

| ID | Finding | Assessment |
| --- | --- | --- |
| T4-1 *[X-02, H-10]* | The repository-wide generated-module-API guard was relaxed from `schemaVersion: '1'` to any `/^[1-9]\d{0,3}$/`, and its negative test was weakened (attacker input `'2'` → `'0'`). This was done only to bump the message-history Reads to v2. `app/scripts/generated-module-api-boundary.mts:2558-2607`, `module-entrypoint-boundaries-part-2.test.mts:195`. | **Risky.** A platform governance change with no ruling. The PR body asks for platform review, but none is recorded. Split it out, or get platform-owner approval. |
| T4-2 *[X-08]* | A generic Core "caller-bound read" route mechanism (`bindsCaller: true`) was added for the single outbox delivery-state Read. `core-runtime/src/execution/core-route.ts:76-90`, `module-operation-execution.ts:189-209`. | Beyond the literal scope of ruling 11, which covers the read, not a new route kind. Needs platform review. |
| T4-3 *[E-08]* | The Core delivery-state Read has an unindexed "backlog" form (no `subjectResourceIds`, a full scan per Tenant) that no caller uses. `core-runtime/src/generated-reads/delivery-state.ts:121-131`. | Harmless today; remove it or index it. |
| T4-4 *[E-09]* | The "stalled delivery" thresholds (60 s / 90 s) are derived from Core's redelivery defaults. `outbox-worker-defaults.ts:26-41`. | Harmless; it is an invented number with no spec source. |
| T4-5 *[C-08]* | `sharedAccount` configuration for providers. `messaging-adapter/src/configuration.ts:41-50, 94-127`. | Harmless. |
| T4-6 *[D-10]* | Every sender is blocked when its webhook route is missing (`PROVIDER_SENDER_WITHOUT_WEBHOOK`). One malformed `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS` entry stops sending for every tenant. `configuration.ts:142-151, 182-206`. | Risky coupling of outbound to inbound configuration. Fail-closed and defensible, but needs owner confirmation. |
| T4-7 *[A-08, X-06]* | Owner-ask requirement declarations `reconcile-evidence-*` for a worker that asks no owner. One of them (`reconcile-evidence-invitation-assessment`) is new. `communications/src/handoff/requirement-keys.ts:56-57, 75-76, 107-108`. | Harmless dead config; its stated justification ("unmerged lane") is stale. Remove it. |
| T4-8 *[A-09]* | The public `POST /api/portal-auth/send-verification-email` endpoint. | Approved by the user on 2026-12-01, so covered by a ruling. It conflicts with BR-08 (`resend NOT_ALLOWED`) only if that rule is read broadly. |
| T4-9 *[F-10]* | Invitation features beyond #1606/#1661–#1665: Shell route scope, Party Registry contact reads, invitee Privacy bind, `CONTACT_NOT_TIED` re-check, history-visibility Read. | All covered by rulings (OD-5, invitation suppliers, inviters, ruling 13). The outcome observer is required by #1405 INV-COM-12 and is not extra. |
| T4-10 *[X-10]* | Test and guard changes: lint baseline +13 `no-nullable-schema-field`; narrow allowances in `no-destruction-guard` and `no-invented-recovery-numbers`; removed document unit tests that are re-covered in integration. | Reviewed: the lint change matches the D2 ruling, and the rest are narrow and justified. No skipped tests or `@ts-ignore`. Listed for completeness only. |

---

## What was checked and found MET (abridged)

So that the follow-up PR does not reopen settled areas, these were verified as meeting the spec, with the binding comments taken into account:
- **#1613–#1615:** the shared mailer was taken over. SMTP and Cloudflare were assessed and not adopted. Demo planning was kept out of the transport.
- **#1617:** the public `prepared-submission` contract carries tenant, intent and attempt without private imports.
- **#1619:** missing configuration is reported truthfully and never as "accepted".
- **#1622:** ingest runs under the enrolled `communications.core.messaging-adapter` principal, and a foreign tenant is refused.
- **#1631–#1633, #1636:**
  - The exact template revision and language are used. No historical digest is invented, and the seed copy is never used as an activated template.
  - The original address comes from the owner. The protected value is held in memory and bound to one attempt.
  - The privacy scan is clean: no address, token, link, code, subject or body in logs, errors, stored rows or migrations.
- **#1638, #1641, #1643, #1649, #1650:**
  - Account and sender are controlled by the server. The binding and the one-time call permit are committed before the call.
  - Every listed provider status maps truthfully: 409, 5xx, timeout and malformed answers are unknown and never "not sent".
  - No new key or resend after a restart.
- **#1651–#1655:**
  - The Svix signature is checked over raw bytes in constant time, with two secrets during rotation and a ±5 min window.
  - Tenant, account and environment come only from the route entry, and the DB re-checks the correlation.
  - A duplicate has no second effect. The route answers 200 only after the ingest commits.
  - A reconciliation after a conflict settles through the public ingest. Contradictory events are ordered by attempt and `recordedSeq` per the #1654 GOLD.
- **#1656–#1659:** no second submission under concurrency, crash or restart (the stale-worker guard is tested). No lookup through the send endpoint and no fallback to DIRECT. Protected values are asked again for each attempt.
- **#1660/#1672 (ruling 11):** the Core outbox delivery-state Read is read-only and limited to one Tenant, and Core fixes which module is calling. The diagnostics are projection-only.
- **#1661–#1665:**
  - The sealed proof and its reference-only outbox message commit atomically. Replay is idempotent and a conflicting replay is refused.
  - With no seal key, nothing is created and there is no plaintext fallback.
  - Release is a separate, read-only, company-scoped owner check that keeps refused, unconfirmed and unavailable apart.
  - Expired, revoked, claimed, rotated and lost-right proofs all stop.
  - The uncommitted, rollback and restart races are tested, and no claim or grant is ever created.
- **#1666–#1669:** none of the #1668 prohibitions is broken (no attachment sending). A changed Asset stops the retry, as #1669 GOLD requires.
- **#1670, #1671:** the certainty states are present, and a late callback goes to the old provider.
- **#1679, #1681:** concurrency, repetition and failure tests count real transport calls. The route is pinned. There is no backfill: the new migrations add columns and functions only. No "production ready" claim is made.

## Suggested order for the follow-up PR

1. **Acceptance and claims:** T1-1, the evidence report and corrected counts, together with the T3-44 doc clean-up.
2. **Security and privacy:** T2-1 webhook ingress limits, T2-2 span redaction, T2-3 typed obligation evidence, T3-20 endpoint allowlist.
3. **Provider evidence correctness:** T2-6 account-scoped block, T2-7 bounce mapping plus migration, T2-11 long-id acceptance, T3-26 `email.failed`/`delivery_delayed`, T3-29 secret cap.
4. **Decisions to take to the PO or owners before coding:**
   - T2-5: the #1752 subject scope.
   - T2-9: the staff inviter rule.
   - T2-10: the #326 delivery methods.
   - T3-10: the OD-4 variant.
   - T4-1/T4-2: platform guard and Core route.
   - T3-27: the #1402 `dropCause`.
5. **Remaining behavioural T3s:** T3-2, T3-3, T3-4, T3-6, T3-8, T3-12 to T3-15, T3-31, T3-33, T3-36, and T2-4/T2-8.
