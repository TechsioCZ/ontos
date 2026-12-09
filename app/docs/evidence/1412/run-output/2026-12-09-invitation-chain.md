# Invitation chain verification, 9 December 2026

Run for lane srest-13 of the REST rework ([ADR-0037](../../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md))
on branch `srest/13-invitation-chain`, to unblock acceptance row ACT-06 of [#1427](../acceptance.md): real create,
resend, revoke and claim; one-time, expiry and replay; the grantor's current authority; explicit #300 grants; recovery of
a partial grant; the original safe delivery; evidence after commit. CREATED is not DELIVERED, CLAIMED or GRANTED.
The lane adds tests and test support only. No production code was changed, and no defect was found in it. These are
local laptop runs, not a deployment. They change no status in the acceptance evidence; the grade of ACT-06 stays for
the product owner.

## Setup

- A private PostgreSQL 18.6 (`localhost:5551`) and SpiceDB v1.57.0 (gRPC 50551, HTTP 8551, memory datastore) in
  containers `ontos-srest13-db` and `ontos-srest13-spicedb`, migrated with the tree's own migrations and removed
  afterwards. `ontos_postgres_data` and other sessions' containers were not touched.
- Non-secret CI development values, with `ONTOS_CI_WORKER_SLOT=12` (slot 3 collided on the loopback fixture ports with
  another session's run). Every run went under `caffeinate -i` and `timeout`, one composed file at a time from
  `apps/shell-super-app`, with the private SpiceDB restarted before each file. The TLS certificate of the run lives
  outside the worktree.

## (a) Composed suites

| File                                                | Result | Passed / failed | Seconds | Covers                                                                                                         |
| --------------------------------------------------- | ------ | --------------- | ------- | -------------------------------------------------------------------------------------------------------------- |
| commerce-storefront-invitation-chain (new)          | pass   | 1 / 0           | 115     | seven named cases on one world: chain, newcomer, revoked, rotation, unverified, expired, grantor (table below) |
| commerce-storefront-invitation-claim-recovery (new) | pass   | 1 / 0           | 68      | a claim that fails after its first grant, and a claim whose reply is lost (table below)                        |
| commerce-storefront-invitation-acceptance           | pass   | 1 / 0           | 95      | unchanged by this lane, run for regression of the shared world                                                 |
| commerce-storefront-invitations                     | pass   | 1 / 0           | 83      | unchanged by this lane, run for regression of the shared world                                                 |

Each new file is one test whose cases run in sequence on one world, each under its own name: a failure prints
`FAILED CASE: <name>`. During the lane the chain test failed several times on its way to this state, and each was a
test assumption corrected after observing the owner, not a defect:

- the first administrator's bootstrap grant answers `CONFLICT` to a second administrator, silently; the second one is
  written by the owner's own routine with `p_bootstrap = false`;
- an acceptance by a customer whose grantor lost `counterparty.access.manage` is `403 ACTION_PERMISSION_DENIED`;
- the sign-in realm rate-limits to five a minute, so the chain waits it out;
- after the redeem phase committed, the proof is VERIFIED and the owner's release answers `CLAIMED`, not a second copy
  of the proof (see "Observations").

## (b) Checks

| Check                                                                   | Result                                                                       |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Typecheck: Shell integration tests, Customer Context tests              | clean (only the known `@modern-js/codesmith` TS7016 noise in `node_modules`) |
| `pnpm lint` (oxlint, effect diagnostics, semantic lint), no suppression | 0 findings                                                                   |
| knip (`quality-audit.mts --tool knip`)                                  | 0 remaining records                                                          |

Customer Context unit tests were not run: no file of the vertical's `src` or of any production package changed, only its
test support `invitation-owner-reads.spec.ts`, which gained an optional deployment parameter (its own snapshot and
runtime login), with the old behaviour as the default. `invitation-communications-world.spec.ts` and
`scripts/integration/invitation-communications-transport.test.mts` are its other users; the latter needs compiled
build output that this worktree does not have, so it was not run. Their typings are unchanged.

## (c) ACT-06 evidence: test and what is real

Tests are in `apps/shell-super-app/tests/integration/`. "Chain" is `commerce-storefront-invitation-chain.test.ts`, "recovery" is
`commerce-storefront-invitation-claim-recovery.test.ts`; the case name is the name printed on failure.

| ACT-06 evidence item                                                 | Test (case)                              | Real                                                                                                                                                                                                                                                                                                                              | Double                                                                     |
| -------------------------------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Real create by an authorised inviter                                 | chain (the chain)                        | `POST` over the storefront API, edge, Customer Context Action, Party Registry contact reads, SpiceDB, PostgreSQL                                                                                                                                                                                                                  | D3 (Party rows by SQL)                                                     |
| CREATED is not DELIVERED, CLAIMED or GRANTED                         | chain (the chain)                        | `created.notices` is `INVITATION_DELIVERY_UNCONFIRMED`; the invitee holds no grant row and no Counterparty on `/me`; the proof is unreleased and unredeemed                                                                                                                                                                       | none                                                                       |
| Original safe delivery: reference only, no secret, after commit      | chain (the chain)                        | the delivery-requested outbox message is committed with the Action, names the proof reference, and no outbox row mentions the secret                                                                                                                                                                                              | none                                                                       |
| Owner's release records the recipient; secret is released from it    | chain (the chain)                        | Customer Context's `counterparty-invitation-release` Read through Core's Read runtime, gate and PostgreSQL; `recipient_digest` is written by the release                                                                                                                                                                          | D1 (workload context, grant engine), D2 (company name, link, address fact) |
| Releasing again yields the original proof, never a new one           | chain (the chain)                        | second release returns the identical claim                                                                                                                                                                                                                                                                                        | D1, D2                                                                     |
| Claim by a different signed-in customer with the verified address    | chain (the chain), chain (newcomer)      | real sign-in, `PUT /storefront/v1/invitations/{id}/acceptance`, both phases of the owner's acceptance; newcomer has no role in the company                                                                                                                                                                                        | D3                                                                         |
| Explicit #300 grants: exactly the invited permissions, on `/me`      | chain (the chain), chain (newcomer)      | owner grant rows equal the two invited permissions; `/me` shows the Counterparty with exactly them                                                                                                                                                                                                                                | none                                                                       |
| One-time: used secret opens nothing for anybody                      | chain (the chain)                        | the used proof answers another person `404 INVITATION_NOT_FOUND`; the release answers `REFUSED CLAIMED`                                                                                                                                                                                                                           | D1                                                                         |
| Replay: same key and new key answer the same acceptance              | chain (the chain); recovery (lost reply) | `Idempotent-Replayed: true` for the same key; a new key answers the same body; grant rows stay at two                                                                                                                                                                                                                             | none                                                                       |
| Other principal                                                      | chain (the chain)                        | a signed-in customer with another address: `403 INVITATION_RECIPIENT_MISMATCH`, nothing redeemed, then the real invitee still accepts                                                                                                                                                                                             | none                                                                       |
| Unverified e-mail                                                    | chain (unverified)                       | the edge answers `401` before the owner is asked, the proof stays unspent, acceptance works after the address is verified again                                                                                                                                                                                                   | none                                                                       |
| Expiry                                                               | chain (expired)                          | a short-lived invitation (the owner caps it at 7 days, in the future); after the owner's database clock passes it: `422 INVITATION_EXPIRED`, no grant                                                                                                                                                                             | D1 for the release before expiry                                           |
| Revoked before claim                                                 | chain (revoked)                          | revoke over the API, then acceptance is `404`, nothing granted, the release answers no more                                                                                                                                                                                                                                       | D1                                                                         |
| Resend rotation                                                      | chain (rotation)                         | resend over the API: second delivery message; the new proof differs; the old one is `SUPERSEDED` at the release and `404` at the acceptance                                                                                                                                                                                       | D1, D2                                                                     |
| Grantor's current authority                                          | chain (grantor)                          | the other administrator revokes `counterparty.access.manage` over the API; `AUTHORITY_LOST` at the release before the accept; the accept is `403 ACTION_PERMISSION_DENIED`, nothing granted, proof unconsumed                                                                                                                     | D1                                                                         |
| Partial grant, part 1: a claim failing midway leaves nothing         | recovery (midway)                        | a database trigger fails the second grant row inside the owner's claim transaction: `503`, zero grant rows, no Counterparty on `/me`, invitation `PENDING`, proof VERIFIED and unconsumed, release refuses a second copy                                                                                                          | D4 (the injected fault, as a trigger on the owner table)                   |
| Partial grant, part 1: recovery by the same request                  | recovery (midway)                        | with the fault removed, the same request under the same Idempotency-Key and secret is `200` with the two invited grants, once; a further repeat stays at two rows                                                                                                                                                                 | D4                                                                         |
| Partial grant, part 2: indeterminate commit resolves to the original | recovery (lost reply)                    | the storefront's view of the owner's `200` is replaced by `503` by an interceptor: `ACTION_COMMIT_UNCONFIRMED`; the owner had committed (grants exist, invocation `succeeded`); the repeat under the same key is `Idempotent-Replayed` with the original body, two grant rows, one invocation; another key is the same acceptance | D5 (the lost reply)                                                        |
| Secrets stay out of logs                                             | chain, recovery                          | the evidence ledger holds the e-mails, the proof and the seal secret; none appears in any process log or Shell log                                                                                                                                                                                                                | none                                                                       |

### Doubles

- **D1. Communications workload.** The release is asked in process, the way Communications asks it, over the case
  database and the world's own snapshot. The workload's signed context is sealed by the test (no deployment signs it in
  this world), its claimed delivery is scripted, and the grant engine of the Read gate answers "has" for every check.
- **D2. Facts of the release that need other owners:** the approved company name, the claim-link template
  (`https://portal.example.test/claim#`), "claim link configured", "contact tied to the company", and the original
  address. The address is read from the very Party Registry contact row the invitation was created for.
- **D3. Party Registry rows** (the organisation, its contact points, the Counterparty) are written by SQL as the owner
  would write them. The Counterparty profile, the representatives and the first administrator's grants go through the
  owner's own routines, and the second administrator through the owner's grant routine with `p_bootstrap = false`.
  Portal accounts are real realm accounts.
- **D4. The injected fault** is a `before insert` trigger on `counterparty_commerce_access_grants`, created and dropped
  by the test.
- **D5. The lost reply** is an interceptor on the storefront's call to the Customer Context owner over HTTP; the owner
  itself is not touched.

## What cannot be expressed

The owner commits the claim and every intended #300 grant in one transaction
(`access-persistence.ts` `claimInvitation`, migration `20261105033911_owner-final-access-state`; O67-Q1). So these
required scenarios of #326 cannot be built without faking owner state:

1. **"Two grants succeed and the third returns indeterminate"**, as committed state. There is no committed state with
   some grants and no claim. What the tests prove instead is the strongest the atomic owner allows: a failure after the
   first grant leaves nothing (zero rows, claim unfinished), and an indeterminate commit resolves to the original
   all-or-nothing result without duplicates.
2. **"Revoked while #338 has already committed some grants"**, as a race on committed partial grants. With no partial
   commit, there is nothing for a revoke to interleave with; the closest, a revoke before the claim and a lost
   authority of the grantor before the claim, are both tested and refuse with nothing granted.
3. **A commit-loss relay on the owner's own COMMIT** (the connection lost after the owner's commit, from inside the
   owner process) is not in these files. The lost reply is simulated one hop out, at the storefront's call to the owner,
   which gives the same observable outcome for the storefront. The relay in `postgres-commit-loss-relay.ts` exists for
   Action tests; composing it into this world was not attempted.

Whether #326 should be read as satisfied by the atomic owner, or whether a non-atomic grant is expected, is a question
for the owner and the product owner; the tests do not decide it.

## Observations

- After the redeem phase committed (the proof is VERIFIED to the claimant), a refused or failed claim leaves the proof
  VERIFIED and unconsumed, and the owner's release answers `CLAIMED` instead of releasing a second copy. This keeps the
  secret single-use, but it also means that a claim lost after redeem is recovered by the same customer repeating the
  same request, never by a new delivery. That is what the recovery test relies on. A product decision may still want a
  resend after such a loss.
- After a grantor loses `counterparty.access.manage`, the release reports `AUTHORITY_LOST` only before the redeem; once
  the accept has redeemed the proof, the release reports `CLAIMED`.
- The acceptance of an invitation whose grantor lost authority is `403 ACTION_PERMISSION_DENIED`, not `INVITATION_NOT_AUTHORIZED`.
