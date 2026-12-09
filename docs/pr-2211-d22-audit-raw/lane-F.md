# Lane F — issues #1598 (global rules), #1606, #1661, #1662, #1663, #1664, #1665, cross #1405, #326 D22 addendum

Static reading of worktree `$S/wt` at 24eeb00751. Paths are relative to the repo root.

## Coverage

| Issue | AC / requirement (short) | Verdict |
|---|---|---|
| #1606 | Path from sealed staging to owner confirmation to one authorized handoff is described and built | MET (`drizzle/20261130155414…`, `…161203…`, `counterparty-invitation-release.service.ts`, `communications/src/integrations/counterparty-invitation-owner.ts`). Single-attempt binding is echo-only, see F-02 |
| #1606 | Raw proof never stored as plain text and never in generic request, history, preview or log | MET (CHECK `ccc_invitation_claim_proofs_sealed_ck`; AES-GCM seal; `invitation-communications-transport.test.mts` row and log scans) |
| #1606 | Commit, transport acceptance, claim and grants are separate facts | MET (transport test "acceptance is a transport fact: no claim, no grant") |
| #1606 | #326 stays the only owner of create/resend/revoke/claim; D22 does not call staging | MET. #326 Create/Resend contracts were changed, see F-05 |
| #1661 | First staging, replay of the same input, conflict of the same identity | MET (`stage_invitation_claim_proof_delivery` REPLAYED / INVALID by digest; `counterparty-invitation-sealed-staging-postgres.test.ts:74`) |
| #1661 | Stored proof unreadable without the protected path; not in outbox payload or log | MET (`invitation-proof-sealer.ts`, reference-only payload `invitation-action-support.ts:60-79`) |
| #1661 | Staging does not start a provider submission | MET (the staged reference goes to the relay, then intake; the release is judged again later) |
| #1661 | Missing store or key leads to safe non-execution with no plaintext fallback | MET (`counterpartyInvitationProofSealerLive` falls back to the unavailable sealer, and Create rolls back; test at `…sealed-staging-postgres.test.ts:170`) |
| #1661 | Handling of the material after it stops being usable follows owner and Privacy rules | F-04 |
| #1662 | Exact public owner verdict on the committed/current invitation/proof/action binding | MET (`read_invitation_proof_release`, the release Read) |
| #1662 | Wrong tenant, invitation, proof, invocation or recipient is refused with no substitute match | MET (BINDING_MISMATCH; another tenant or company gets UNCONFIRMED, which also releases nothing) |
| #1662 | Owner-check timeout, missing evidence and rollback never lead to a send | MET (`counterparty-invitation-owner.ts:384-394`; rollback tests) |
| #1662 | Queue presence or another operation's success is not commit evidence | MET. The release itself is not bound to the asking intent, see F-02 |
| #1662 | Source, recipient, Privacy and permission still valid before the last stoppable handoff | MET (gates run before the release in `process-intent-handoff.ts:1390`; the release re-checks authority, contact and tie) |
| #1663 | Map of what the public owner contract offers; additions named under #326 | MET (`counterparty-invitation-contracts`, README "Communications asks through two Reads") |
| #1663 | Caller cannot confirm another tenant, pick a substitute invitation or widen its rights | MET in substance (`isReaderOf` exact workload, Legal Entity scope, exact ids). Proof-level binding is missing, see F-02 |
| #1663 | Definitive refusal is distinct from unavailability and from a commit that is not yet provable | MET at the owner contract (REFUSED / UNCONFIRMED / 503). The D21 consumer collapses two of them, see F-08 |
| #1663 | No direct DB access as a substitute | MET |
| #1664 | Matrix: worker before commit, commit after the first query, rollback, owner unavailable, restart | MET (`invitation-communications-transport.test.mts` "[negative race, #1664]", rollback cases, `support/invitation-restart-worker.spec.mts`, release-postgres tests) |
| #1664 | No submission without an exact committed confirmation | MET |
| #1664 | Temporary invisibility does not irreversibly discard a still-valid handoff | PARTIAL, see F-03 (source hops end `dead` after about 15 s) |
| #1664 | Re-verification creates no new protected item or proof | MET (the release routine is read-only and STABLE) |
| #1664 | No arbitrary time after which commit is assumed; waiting respects owner validity | MET (`occurrence.validUntil = expiresAt`, `communication-request.ts:51`) |
| #1665 | Expired, revoked, claimed and rotated proofs, and lost inviter authority, are covered | MET (EXPIRED / REVOKED / CLAIMED / SUPERSEDED / AUTHORITY_LOST plus CONTACT_*; `…release-postgres.test.ts` "refuses a revoked, rotated, expired or redeemed proof…") |
| #1665 | A definitive verdict stops further release; pending or unknown stays distinct | MET |
| #1665 | No extension, no substitute proof, no Principal or grant | MET (the release test asserts no grant or claim is created) |
| #1665 | Safe history keeps the real steps and the stop reason | MET (`INVITATION_STOPS` mapping; owner outcome recorded by the observer, ruling 13) |
| #1405 | AC-01 … AC-12 (lane-relevant parts: AC-04, 05, 06, 07, 08, 09, 11) | MET, with stand-ins accepted by rulings 13 and 14 (F-09) |
| #1405 / owner decision | Inviter rule: portal admins use only own-company contacts; staff keep the Party-read rule | F-01 |
| #326 D22-R6 addendum | Owner-local committed issuance, atomic sealed staging plus outbox reference, public Current release of the same original proof; private staging replay is not the release contract | MET |
| #1598 global | No second invitation owner, no D22 invitation decisions, no downstream activation | MET. Scope additions are listed in F-10 |

| #1606 (comment) | Addendum AC-D1..D4: atomic sealed staging plus reference outbox in the owner transaction; one public Current release; D22 never calls staging nor reads REPLAYED/INVALID | MET (`drizzle/20261130155414…`, release Read; Communications adapter calls only the two Reads) |
| #1606 (comment) | Addendum 2.4: the handoff is bound to the original intent/attempt/recipient/content and is not a bearer right | PARTIAL, see F-02 |
| #1606, #1661–#1665 (comment) | Addendum §5 "zákaz automatické destrukce"; #1598 R1–R9 §3 no automatic destructive Privacy operation | MET (nothing deletes or clears automatically). Retention rule itself is missing, see F-04 |
| #1661 (comment) | GOLD table: first / repeat / conflict / storage unavailable / key missing / no submission | MET (`…sealed-staging-postgres.test.ts:74, 170`; sealer unit tests) |
| #1661 (comment) | Addendum AC-D1..D3 (plaintext never in outbox payload; staging is not a release) | MET |
| #1662 (comment) | GOLD "test for every outcome"; BDD "Current eligibility cannot be proven" leads to no send | MET (release-postgres tests per verdict; `counterparty-invitation-owner.ts:384-394`) |
| #1662 (comment) | Addendum 2.4 "nejde o uložené ALLOWED, univerzální token ani oprávnění pro jiný proof" | INCOMPLETE, see F-02 |
| #1663 (comment) | GOLD: release bound to the exact Legal Entity (unlike #1622); the release is not a general raw-proof read; no approved message means no submission | MET for LE scope and no-message stop (`counterparty-invitation-release.read.ts` `legalEntityScope: 'required'`; `approved-registry.ts`). Proof-level binding see F-02 |
| #1664 (comment) | GOLD BDD "same invocation retried with another proof" refused; Addendum AC-D1..D4 | MET (`…release-postgres.test.ts` retry after rollback with another proof) |
| #1664 (comment) | GOLD: no indefinite retention of usable material; definitive invalidity is not a licence for destructive intervention | INCOMPLETE, see F-04 |
| #1664 / #1598 BR-09 (comment) | "neodesílat ani předčasně nezahazovat potenciálně platnou sealed položku" | PARTIAL, see F-03 |
| #1665 (comment) | Addendum AC-D1..D3; GOLD "invitation-created event carries intendedPermissions, must not be used as content" | MET (message content is built only from the reference-only delivery message and the release; copy has no Permission placeholder, `invitation-copy-draft.ts:14-16, 69`) |
| #326 D22 addendum (comment) | Acceptance 1–6 (rollback → no committed work; unconfirmed ≠ INVALID; revoked/expired/claimed/rotated/authority lost stop; single public result; accepted ≠ CLAIMED) | MET |
| #1598 R1–R9 (comment) | R1 no new bearer token; §4 item 5 invitation release only through the #326 public owner release | MET for the route; R1 see F-02 |
| #1405 (comment) | GOLD AC-02 / INV-COM-02 / INV-COM-13 (PO 1B): company name only, no Permission set; name of the exact inviting scope | MET (`invitation-copy-draft.ts:37-54`; names keyed by tenant + Legal Entity, `invitation-message-facts.ts:54-55, 104-107`) |
| #1405 (comment) | GOLD AC-11: a missing owner-verified company name stops the message, no substitute name | MET (`invitation-message-facts.ts` "no default and no fallback"; transport test [AC-11]) |
| #1405 (comment) | GOLD AC-04 / D.5 / D22 addendum: public committed/current release; pending commit is not-sent and not INVALID | MET at the owner; the consumer merges causes, see F-08 |
| #1405 (comment) | GOLD AC-06 / INV-COM-07: original recipient, never re-routed to the Current profile | MET (`contact-point-original-email` exact revision only) |
| #1405 (comment) | GOLD INV-COM-12: not-sent/failure evidence returns to #326 without a fictitious rollback | MET (`observe-counterparty-invitation-communication-outcome.worker.ts`; `drizzle/20261205110559…` outcomes SENT / NOT_SENT / FAILED / PENDING / UNCERTAIN / NOT_SUBMITTED). F-10 adjusted |
| #1405 (comment) | D22 addendum acceptance 2: after an unverifiable commit, return of authority allows the original recovery | PARTIAL: Communications retries until `validUntil`; the source hops do not, see F-03 |
| #1405 (comment) | GOLD AC-08 / INV-COM-11: retry never changes proof or expiry; a new business resend is a new #326 request | MET (release routine read-only; Resend is a #326 Action that supersedes the proof) |

## Findings

### F-01 [T2][MISMATCH] Staff inviters are held to the company-tie rule, so the owner's "staff keep the Party-read rule" decision never takes effect
- Issue/AC: owner decision (owner-rulings.md, "Invitation inviters"): customer (portal) administrators with the access-management right "may use only contacts tied to their own company … Staff keep the Party-read rule." #1405 C, "oprávnění kontroluje původní owner" (the source owner checks authority).
- Code: `app/verticals/commerce-customer-context/src/integrations/invitation-contact-access.ts:224-240, 259-267` chooses the rule by permission, not by kind of person. Any inviter who holds `counterparty.access.manage` for the Counterparty gets the tie rule; only someone without it gets the Party-read rule. The README admits the second branch never runs: `app/verticals/commerce-customer-context/README.md:277-279` says "The owner rule today requires `counterparty.access.manage` of every principal that runs Create or Resend, so this rule is the fallback only." Release then requires the tie for every invitation: `src/integrations/invitation-message-facts.ts:48-51`, `src/services/counterparty-invitation-owner-answers.service.ts:208-210, 254-256`. It also requires the inviter to hold manage: `src/services/counterparty-invitation-release.service.ts:76-99`.
- Gap: a staff administrator can never invite through a contact they may read that is not tied to the Counterparty's company. At Create they are classified as a "customer administrator". At release, `contactTied` refuses such a contact with `CONTACT_NOT_TIED`. An inviter without manage can create an invitation (Party-read branch), but its release always returns `AUTHORITY_LOST`. That invitation is sealed, relayed and submitted, yet can never be sent.
- Fix for the follow-up PR: decide the rule by the inviter's kind (portal customer principal against staff or internal principal, e.g. through the access-portal role or the Core principal kind), not by holding `counterparty.access.manage`. Record at issue which rule admitted the contact, on the proof row or in the sealed binding, and ask `contactTied` at release only for tie-admitted invitations. Add a composed test: a staff inviter who holds manage and uses a readable, untied contact gets a released message. Alternatively, get an explicit PO ruling that staff are also held to the tie.
- Confidence: HIGH · Ruling: none. This contradicts the literal owner decision.

### F-02 [T2][INCOMPLETE] The protected release is not bound by the owner to the intent or attempt of that proof. The "one attempt" binding is echo-only (tier raised from T3 by the binding comments)
- Issue/AC: #1606 "jedinému oprávněnému provider handoffu" (to the single authorized provider handoff). #1662 "Pouhá přítomnost ve frontě, trace ID nebo úspěch jiné operace nejsou commit evidence" (queue presence, a trace ID or another operation's success is not commit evidence). #1663 "Worker nedostane možnost pročítat ostatní pozvánky" (the worker must not be able to read other invitations). (comment) #1662 addendum 2.4: "nejde o uložené ALLOWED, univerzální token ani oprávnění pro jiný proof" (not a stored ALLOWED, a universal token or a right for another proof). (comment) #1606 addendum 2.4: the handoff is bound to the original intent/attempt/recipient/content and is not a bearer right. (comment) #1663 addendum: the release is not a general raw-proof read. (comment) #1598 R1: no new bearer token.
- Code: `packages/counterparty-invitation-contracts/src/apis/counterparty-invitation-release.ts:19-36`: `binding {attemptId, intentId, templateContentDigest}` is only echoed (`services/counterparty-invitation-owner-answers.service.ts:272`). The Shell HANDOFF hop proof `apps/shell-super-app/api/auth/gateway-workload-evidence.ts` (`invitationIntentAcceptedForCompany`) checks only that the handoff delivery's intent was accepted in the same company. It never checks that the intent is about the proof named in the Read request.
- Gap: a `prepare-message-handoff` delivery for intent A in company X can get the raw claim link and the original address of any other committed proof B in company X, provided it names B's exact ids. The owner keeps no record of which attempt received a release. The risk is limited to the trusted Communications module, but the "for ONE attempt" claim in the contract comments is not enforced.
- Fix: in the Shell HANDOFF route evidence, also join the accepted intent's source occurrence (the `occurrenceId` equals the proof reference) to the Read request's `proofReference`. Or have the owner check that the asked proof equals the relayed reference of the source delivery the Shell traced. Add a negative test: release of proof B under the handoff of intent A is forbidden.
- Note: D21 binds its own question and checks the echo (`communications/src/domain/handoff/release-checks.ts`), so a correct Communications build does not cross proofs. The gap is that the owner and the Shell do not enforce it; the comments make "no right for another proof" an owner-side property.
- Confidence: MEDIUM · Ruling: none (OD-5 approves the company scope, not proof-level binding).

### F-03 [T3][MISMATCH] Source-side hops give up after about 15 s of outage (delivery `dead`, operator redrive), not "wait for a verifiable result"
- Issue/AC: #1664 "Pouhá dočasná neviditelnost nezpůsobí nevratné odhození stále potenciálně platného předání" (temporary invisibility must not irreversibly discard a still-valid handoff). (comment) #1598 FINAL GOLD BR-09: "neodesílat ani předčasně nezahazovat potenciálně platnou sealed položku" (do not send, and do not prematurely discard, a potentially valid sealed item). (comment) #326/#1405 D22 addendum acceptance 2: "návrat autority umožní korektní původní recovery" (the return of authority allows the correct original recovery). In the same spirit, owner ruling G1: a Privacy question that fails "must be retried until the request expires".
- Code: `app/verticals/commerce-customer-context/README.md:218-226` ("Neither submitting worker defers a delivery … five attempts, 1, 2, 4 and 8 seconds apart, then `dead`"). `src/workers/request-counterparty-invitation-communication.worker.ts:30-47` and `src/workers/submit-counterparty-invitation-communication-request.worker.ts:68-119` (Privacy bind, then submit; any unavailability fails the delivery).
- Gap: if the relay, the Privacy bind or the Communications intake is unavailable for longer than about 15 s, a REQUIRED invitation message is never requested until an operator redrives the dead delivery. Nothing retries automatically within the invitation's validity. The README records this as a deliberate departure from the frozen design 3.8 (release-publication blocking).
- Fix: put the reference hop on a debt-free deferrable message (as the observer already is), or defer within `expiresAt` without completion debt. Or get a PO ruling that accepts manual redrive. Either way, add an operator alert or diagnostic for a dead invitation delivery.
- Tier stays T3: a `dead` delivery keeps the sealed item and can be redriven, so nothing is irreversibly discarded, but recovery depends on an operator, not on the return of authority.
- Confidence: MEDIUM · Ruling: none (G1 literally covers Communications intake, not the source-side bind).

### F-04 [T3][INCOMPLETE] No named owner/Privacy retention rule for sealed proof material after the proof stops being usable (fix revised by the binding comments)
- Issue/AC: #1661 "Zacházení s materiálem po ukončení jeho použitelnosti respektuje stávající owner a Privacy pravidla" (the material must be handled per owner and Privacy rules once it is no longer usable). #1664, out of scope: "Nekonečné uchovávání použitelného materiálu mimo owner a Privacy pravidla" (no indefinite retention of usable material outside owner and Privacy rules). Against that: (comment) addendum §5 of #1606/#1661–#1665 "zákaz automatické destrukce" (automatic destruction is forbidden); (comment) #1598 R1–R9 §3 "Žádné povolení automatických destruktivních Privacy operací" (no automatic destructive Privacy operations are approved); (comment) #1664 GOLD: definitive invalidity is "nikoliv automatické oprávnění k destruktivnímu zásahu do historie nebo evidence" (not an automatic licence for destructive intervention in history or evidence).
- Code: `drizzle/20261130155414_counterparty-invitation-sealed-staging/migration.sql:3-4` ("No trigger or sweep clears the sealed value"). `README.md:243`. `delivery_state` stays `STAGED` forever and `sealed_delivery_material` is never set to NULL on expiry, revoke, claim or rotation.
- Gap: every sealed proof, including expired, revoked, consumed and superseded ones, stays decryptable with the deployment key indefinitely. Not clearing automatically is correct under the comments; what is missing is the owner/Privacy rule the material is kept under, or a named handoff for it. The README presents "no job clears sealed values" as final, not as a pending decision.
- Fix (revised): do NOT clear on state transitions or with an automatic sweep. Record in the #326 README and the issue a named owner/Privacy retention handoff for unusable sealed material (who decides, under which Privacy rule, with human confirmation), and keep the material unreleasable meanwhile (it already is: the release routine refuses every non-PENDING proof). The first-pass fix is withdrawn.
- Confidence: MEDIUM · Ruling: none.

### F-05 [T3][MISMATCH] Create and Resend now refuse every delivery method except `VERIFIED_CONTACT_POINT` `<uuid>:<revision>`, which narrows the #326 creation contract the published schema still advertises
- Issue/AC: #326 Creation: "delivery endpoint or approved recipient-discovery method sufficient to deliver the invitation secret". #1606: "Zachovat #326 jako jediného vlastníka create/resend…" (keep #326 as the only owner of create/resend).
- Code: `src/actions/invitation-action-support.ts:43-56` (`validateInvitationDelivery`), `shared/domain/invitation-contact-reference.ts:3-29`. Called from `src/actions/create-counterparty-access-invitation.action.ts` and `…resend…action.ts`. `shared/domain/invitation-contract.ts:32` still lists `APPROVED_RECIPIENT_DISCOVERY`.
- Gap: a D22 transport PR changes #326 Create behaviour. Every `APPROVED_RECIPIENT_DISCOVERY` invitation is now `invitation_invalid`, but the Action payload schema still accepts it. The owner ruling approves the Party Registry supplier, not removal of the other method.
- Fix: either keep accepting `APPROVED_RECIPIENT_DISCOVERY` and let the message stop with `CONTACT_NOT_CURRENT` at assessment, or remove the literal from the published payload schema under a #326 decision. Record it as a #326 contract change.
- Confidence: MEDIUM · Ruling: partial ("Invitation suppliers APPROVED" covers the Contact Point read only).

### F-06 [T3][INCORRECT] Party Registry `contact-point-counterparty-link` turns its own admission denial into 503 Unavailable
- Issue/AC: #1663 "Je rozlišeno definitivní odmítnutí od nedostupnosti" (a definitive refusal is distinct from unavailability). This Read backs the inviter rule and the release-time tie.
- Code: `app/verticals/party-registry/src/api/contact-point-counterparty-link.read.ts:106-116`. `Effect.mapError` comes after `admitContactPointCounterpartyLinkCaller(...).pipe(Effect.andThen(...))`, so a `ReadPermissionDenied` becomes `ReadHandlerUnavailable`. Compare `contact-point-original-email.read.ts:127-128`, which maps only the persistence failure.
- Gap: a wrongly admitted caller gets a retryable 503, not 403. On the Customer Context side (`invitation-contact-access.ts:163`; `invitation-message-facts.ts:276`) this reads as "Party Registry unavailable". Create answers unavailable rather than refused, and the release is retried rather than stopped.
- Fix: move the `mapError` onto `context.services.link(input)` only, and add a unit test that a non-Customer Context caller gets `ReadPermissionDenied`.
- Confidence: HIGH · Ruling: none.

### F-07 [T3][FALSE-CLAIM] Stale comments contradict the delivered code
- Code: `src/workers/submit-counterparty-invitation-communication-request.worker.ts:49-53` says "The owner keeps no record of message outcomes … this module has no reader of it yet". The PR adds the outcome observer (`src/workers/observe-counterparty-invitation-communication-outcome.worker.ts`) and the `communication_outcome` columns with `record_invitation_communication_outcome` (`drizzle/20261205110559_…`). `app/scripts/integration/invitation-communications-transport.test.mts:50` says "(Privacy publishes no way to bind an invitee)". `app/verticals/privacy/shared/domain/pre-verification-binding.ts:26` and the Shell route `privacy.core.bind-pre-verification-subject` (`gateway-invitation-route-scope.ts:93-99`) do bind the invitee.
- Fix: correct both comments.
- Confidence: HIGH · Ruling: none.

### F-08 [T3][INCOMPLETE] The D21 consumer reports "not committed yet" and "owner down" with the same stop reason
- Issue/AC: #1663 "Je rozlišeno definitivní odmítnutí od nedostupnosti a dosud neprokazatelného commitu" (a definitive refusal is distinct from unavailability and from a commit that is not yet provable). #1405 G: "Commit … zatím nelze potvrdit … nejistota není definitivní invalidita" (an unconfirmed commit is uncertainty, not definitive invalidity).
- Code: `app/verticals/communications/src/integrations/counterparty-invitation-owner.ts:60-63, 222-224, 270-272, 363` maps `UNCONFIRMED` to `OWNER_UNAVAILABLE` / `PROTECTED_RELEASE_UNAVAILABLE`, the same as a transport failure.
- Gap: this is safe (nothing is sent), but history and diagnostics cannot tell an uncommitted or rolled-back source from an outage. The owner contract makes the distinction; the consumer drops it.
- Fix: carry a distinct non-proven cause such as `SOURCE_UNCONFIRMED` in the recovery stop reason and in the diagnostic read.
- Confidence: LOW · Ruling: none.

### F-09 [T3][INCOMPLETE] Production invitation delivery cannot run end to end
- Code: `README.md:243-246` ("Leave the secret unset … until OD-6 is closed"), `README.md:267` ("The claim page it points to does not exist yet"). `src/integrations/invitation-message-facts.ts:54-61`: no company names or claim templates are configured by default. `invitation-copy-draft.ts:18`: copy is `PENDING-APPROVER`. Privacy values are stand-ins.
- Gap: with the documented deployment, Create answers unavailable. Even with a key, no message can be completed without the names, the template and the binding writer.
- Fix: none in code. Keep these as named production handoffs and do not claim #326/#1405 production completion.
- Confidence: HIGH · Ruling: RULING-ACCEPTED (rulings 1, 13, 14; OD-6 to the platform).

### F-10 [T4][EXTRA] Invitation features beyond #1606/#1661-#1665, all covered by owner rulings
- `counterparty-invitation-history-visibility` Read, its contract, client and server, and the portal role capability `…counterparty-invitation-history-visibility.read` (`src/portal-access/portal-roles.ts:96`). Ruling 13 covers it ("history Read for company-scoped messages"). It serves the #1405 D.9 safe history (consumer `communications/src/integrations/counterparty-history-visibility.ts`), but no AC names a portal-facing visibility Read. Harmless.
- (Changed after the comment pass) The outcome observer worker, observation topic, `record_invitation_communication_outcome` migration and Shell `outcomeRoute` are NOT extra: #1405 GOLD INV-COM-12 requires not-sent/failure evidence to return to #326, and the 29 Nov execution-scope note gives #1405 its own "intent/history/recovery" integration. Only note: it is a polling worker that runs until expiry plus one hour, which adds load.
- Inviter contact authority at Create/Resend (`invitation-contact-access.ts`) and two new Party Registry Reads (`contact-point-original-email`, `contact-point-counterparty-link`). The inviter and supplier rulings cover these. See F-01, F-05 and F-06 for defects inside them.
- Shell invitation route scope (`gateway-invitation-route-scope.ts`, `gateway-workload-evidence.ts`). OD-5 option B covers it. Risky by nature (company scope from Core records), but reviewed.
- The relay Action plus self-outbox hop (`relay-counterparty-invitation-communication.action.ts`). This is an extra Customer Context Action that no issue lists. It is required by the OD-5 credential model. Harmless.
- None of these conflicts with the #1598, #1606 or #1663 exclusions: no second invitation API family, no general invitation read, no raw-proof operator read.
- Confidence: HIGH · Ruling: RULING-ACCEPTED (13, inviters, suppliers, OD-5).
