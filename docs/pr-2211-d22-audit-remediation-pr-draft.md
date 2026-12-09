Refs #1598

Fixes what a spec-versus-code audit of the merged D22 Messaging Adapter (PR #2211, squash `24eeb00751`) found, and replaces the claim "Fully met 47/47 … #1682 closes with this PR". **That claim is withdrawn.** PR #2211 is merged and its text is not edited; this text is the correction.

One PR holds all of it: 85 commits on `main` (`24eeb00751`, nothing newer on `main` when this was opened). Lanes were merged into the branch with a few merge commits.

## What the audit found
66 findings: 1 critical, 11 major, 44 minor, 10 extra. The audit is `docs/pr-2211-d22-spec-vs-code-audit.md`; the twelve decisions the user took on 2026-12-08 are in `docs/pr-2211-d22-audit-decisions.md` (AD-1 to AD-12). Per finding: status, commits, proving tests and the honest residual gap are in `app/docs/evidence/1598/acceptance.md`.

## Where the numbers stand (not "47/47")
Of the 66 findings: **41 fixed, 9 partial, 6 open, 6 covered by an owner ruling (gap row, no code change), 4 need no action.** The fixed rows are proven by unit or database tests on this branch, not by a live run. "Implemented 47/47 · Fully met 47/47" is not supported and is not restated. #1682 does **not** close with this PR: its per-scenario matrix (#1678 to #1681, #1611, #1752 against the #1411 rows) and the #1427 ACT-06 handover are not written.

## How to review
Linear lanes, in this order; each is one reviewable group of commits.
1. **Webhook ingress** (T2-1, T2-2): body limit before buffering, throttled refusal logs, no server span, route mounted only with a flag (default off).
2. **Provider submission** (T3-20, T3-21, T3-22, T3-29, T4-6, T2-11): endpoint allowlist, environment in the idempotency key, key-account declaration, at most two signing secrets, per-entry isolation of a bad webhook entry, long receipt ids.
3. **Attempt lifecycle** (T3-2, T3-3, T3-7, T3-8, T3-12 to T3-15, T3-36, T3-37): unpermitted attempts close after their window, time left for the call, causes kept, documents checked against their pins, a final Current read before the call permit.
4. **Provider evidence** (T2-6, T2-7, T3-26, T3-27, T3-28, T3-30): permanent bounces are `BOUNCED_PERMANENT`, the address block is per provider account (AD-4), `dropCause` removed (AD-5), a signed unreadable event is not retried.
5. **Privacy** (T2-3, T2-4, T2-5, T3-39, T3-41, T3-32): typed obligation evidence (AD-6), the source-processing consumer restored for `SOURCE_ASSERTED` and `PARTY_TARGET` (AD-1), the channel is evaluated, the provider-side obligation handed over (AD-11), the sealed-proof retention obligation published (AD-12).
6. **Invitations** (T2-9, T2-10, T3-31, T3-33, T3-34): staff keep the Party-read rule, Create and Resend accept every published binding again (AD-2), hops wait while the invitation is valid, a refused Party Registry caller is denied rather than "unavailable", an unconfirmed source is kept apart from an outage.
7. **Portal Auth** (T3-10, T3-11, T3-17, T3-18, T3-42): the verification continuation is a read-only observation (AD-3), the DIRECT replay is restored, the release is bound to Auth's own record of intent and content, canaries and qualified-delivery tests.
8. **Platform** (T4-1 to T4-4, T4-7, T3-43): versions above 1 approved with strict negative tests (AD-7), `bindsCaller` kept and pinned (AD-8), the unindexed backlog form removed, "possibly stalled" without a number of its own, dead requirement keys removed, `portal-auth-issuance-source` published as `schemaVersion '2'`.
9. **Docs and evidence**: the acceptance report, the decision register, corrected `MESSAGING_ADAPTER.md`, `DEPLOYMENT.md`, `resend.md` and the Customer Context README.
10. **Test fixes** made when the integrated tree showed stale tests (not code changes).

## Needs a deployment plan
- **Privacy and Communications deploy together.** New subject kinds, `CHANNEL_NOT_COVERED` and the `privacy-owner-coverage`, `record-external-obligation` and source-processing Reads at version 2 are refused by the other side at version 1. Relay principals holding `communications.core.request-source` need the new workload `privacy.core.communications-source-processing-check`, or every message for a source record or a Party target ends unavailable. Policies need `channelRefs`; an older policy configuration fails to decode.
- **Commerce and Communications deploy together** for `portal-auth-issuance-source` version 2. There is no v1 fallback. **Two `@generated` files were edited by hand** because the generator (`scripts/scaffolding/module-api/core-read.mts`) still writes `'1'`; regenerating reverts them (a unit test pins version 2).
- **Migrations** (forward only): Communications `20261208193243`, `20261208220400`, `20261208220449`, `20261208221736`; Privacy `20261208203228` (moves ACHIEVED or PARTIAL obligations that held only untyped references to `INDETERMINATE` and prints their count as a NOTICE: record it); Customer Context `20261208202150`; Portal Auth `20261208222349` and `20261208223741`. Migrate Communications before the adapter. The drop-cause migration lifts an append-only guard for one rewrite and restores it in the same migration.
- **Auth columns:** `verification_possible_submissions`, `verification_refused_submissions` and `verification_send_claimed` are kept as unused legacy columns so a rolling deploy and a rollback work. Drop them in a later release.
- **The provider webhook is off by default** (`ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED`, exactly `true`). Do not turn it on before ingress rate and concurrency limits exist; the code limit is only the body size.
- A webhook entry with three or more signing secrets now stops its Tenant at load; a Resend endpoint outside the Resend API origin is refused at load.
- Old Permanent/NoEmail bounces stay `DROPPED_BY_PROVIDER` in history; Auth requests submitted before the deploy keep the earlier behaviour until they expire.

## Not proven or not done
- **No live proof of any kind.** Every provider boundary is a mock or a labelled double (user ruling 2026-12-02). Live, inbox and Resend rows are `NOT_RUN`. The callback `tags` shape, the bounce subtype names and the quota error names were never checked against real Resend.
- **Open:** T2-8 (the protected release is not bound by Shell to the proof's intent; needs a platform contract), T3-6 (the source owner's outcome feed has no Core delivery state), T3-9 (an enrollment replay of a held issuance never converges in production), T3-5 and T3-24 (an operator procedure and a runbook line, no code), T3-38 (the document boundary against a stand-in).
- **Partial:** T2-4 and T3-32 (descriptors and an open obligation, nothing recorded in Privacy's ledger), T3-4 (quota, retry-after and the 409 kind are logged, not stored), T3-12 (a malformed message is proven before any permit but still records an attempt), T3-22 (the key-account check is opt-in), T3-26 (only `reached_daily_quota` is mapped; other `email.failed` reasons and delays are logged), T3-44 and T4-4.
- **Remaining races:** the bind-time block uses blocks read earlier, so a delivery in between can still stop a message for good; an indivisible group can still partly deliver when a sibling's bounce lands late; a relay that never committed leaves no expiry record; an attempt whose callback arrives before its binding ends `UNBOUND` and the callback is lost.
- **Owner rulings stay in force and are listed as gaps, not fixed:** T3-1, T3-16, T3-19, T3-25, T3-35, T3-40. The evidence kind and issuer on a Privacy obligation are a declared claim, not proof.
- Some stale code comments and two test titles named by the audit are not corrected (docs lane only); they are listed in the evidence report.
- **`pnpm check` is not fully green, and not because of this branch's code:** `typecheck` and `lint` stop on the `[lang]` route-type errors in the catalog, inventory and privacy `page.tsx` files, and `module-entrypoints:check` stops at the Symmy adapter importing a private Customer Context file. Both come from files this branch does not change (checked by diff against `24eeb00751`, not by a clean build). Everything else in the check passes, including `api:check`, `i18n:boundaries`, `check:module-contracts`, `lint:repository-policy` and `lint:suppressions`.
- **A pnpm patch of a dependency is part of this PR** (`app/patches/@bleedingdev__modern-js-code-tools@3.11.3-ultramodern.17.patch`, registered in `pnpm-workspace.yaml`). The API checker rejected the layer that keeps the public webhook route out of server spans (a failed span would hold the request, `svix-signature` included). The patch accepts exactly one merge of `Layer.succeed(HttpMiddleware.TracerDisabledWhen)`, with negative tests. A version bump of that tool drops the patch silently; no upstream change exists yet.
- **`no-nullable-schema-field` baseline 62 to 63:** the invitation release row's `contact_rule` is a plain nullable fact like its siblings (a scoped routine decodes the type side of its schema, so an Option transform breaks every release). Reviewers should accept this one suppression.
- Not written: a gateway HTTP test of the sealed-proof retention Read (the existing coverage does not exercise the gateway admission path), and per-entry isolation of a bad `ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS` value (one bad entry takes the whole value down, which fails closed).
- The git hooks did not run automatically on these commits (a global hooks path); their checks were run by hand with `lefthook run pre-commit`.

## Verified locally (PostgreSQL, SpiceDB)
On the final local head `e407cb9b37` (clean tree, Docker VM clock skew 0 s, a fresh database per suite): unit Communications 1309, Customer Context 1794, Privacy 633, messaging-adapter 281, portal-auth-contracts 9, communications-contracts 119, core-runtime 2259, all passed. Integration: whole Customer Context 382 passed (2 skipped), root auth, communications and invitation suites 124 passed, whole Communications 625 passed. Privacy integration 120 and the Core outbox read 4 passed on the previous head; only a Customer Context file changed after. Not run: integration suites of unrelated verticals, and the shell-super-app and availability unit packages. The Docker VM clock can run behind the host and break call-window tests: check `docker run --rm alpine date -u` against the host before DB suites.

No human has reviewed this code. A security review of the webhook ingress, the Privacy evidence change and the platform changes (`bindsCaller`, versions above 1) is still needed.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
