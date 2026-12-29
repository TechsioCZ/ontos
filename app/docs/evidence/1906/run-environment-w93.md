# Run environment and result of the enrollment lane (w93, #1998, #325)

Code commit `88f6b5d478` (clean tree; the evidence commit that follows touches only this folder). Throwaway native services (Docker did
not answer): PostgreSQL 17.11 (Homebrew, port 5993, `pnpm db:migrate`), SpiceDB v1.57.0 memory datastore restarted before every
invocation (ports 50993/8993), the `docker exec ... pg_dump|pg_restore` shim, `ULTRAMODERN_SOURCE_REVISION` set to the commit, `nice -n 10`,
one worker, one invocation at a time, the machine loaded by other lanes (load average 7-18). The reference Storefront was built by the run
itself (`modern build --deploy-target node`).

| Test                                                                                                                    | Result at `88f6b5d478`   |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `tests/integration/commerce-storefront-enrollment.test.ts` (enroll, verify, roles, sign in at the realm, `me`)          | PASS                     |
| `tests/integration/commerce-storefront-cart-signin-browser.test.ts`: `i2.signin.enrollment` and the 12 sign-in journeys | 13 PASSED in the browser |

The first full run (`086c0e3350`) recorded `i2.signin.enrollment` FAILED (the test read the customer's roles after the last journey had revoked
the binding: fixed in `88f6b5d478`) and `lifecycle`, `transfer-empty`, `second-device` FAILED on 20 s Playwright timeouts of the Cart page on a
machine at load average 12-18; the same three passed in the run on `88f6b5d478` and in the earlier single-journey runs.

## What the owners make now, and what is still SQL

| Fact of the Retail customer                                                                   | Made by                                                                                               | Issue        |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------ |
| Application origins that admit the shopper                                                    | Storefront Registry `register-storefront-application`, `revise-storefront-application`                | #2244 / #325 |
| Account row and its password hash                                                             | Commerce Portal realm (`POST /customer-enrollments` through D24, then `enrollment/start`)             | #325         |
| The verification mail and its link                                                            | the realm over `RESEND_API_URL` (captured by the suite)                                               | #325         |
| Email verified                                                                                | the realm (the shopper follows the link)                                                              | #325         |
| Party                                                                                         | Party Registry (candidate submission by the continuation)                                             | #325         |
| Retail profile, its binding to the Principal                                                  | Customer Context (`ensure-retail-customer-profile`, `bind-retail-portal-profile` by the continuation) | #325         |
| Portal roles                                                                                  | Core, at that binding                                                                                 | #325         |
| **Principal (`core.principals`) and Principal Auth Binding (`core.principal_auth_bindings`)** | **SQL** (owner Core identity, #337 / #325)                                                            | gap below    |
| The binding's own revocation (`binding-revoked`)                                              | Customer Context's in-process service (no HTTP route carries the customer's session to that Action)   | #1998        |
| The account that holds no role (`no-role`)                                                    | SQL (`seedPortalIdentity`)                                                                            | #1998        |
| Owner seeds: stock, display price, Commerce Quantity rule, TAX state                          | SQL                                                                                                   | #1906        |

## The gap that keeps the Principal and Auth Binding in SQL (owner Core identity / shell-auth, #337, #325): not changed

Customer Context's continuation reads Core's identity API for the new account's Principal Auth Binding (`bindings/read`, 200 `NOT_FOUND`),
then reserves one (`bindings/reserve`), and Core answers `400 ExternalIdentityInvalidProblem`. Cause, found by logging the Shell's
admission: the Shell asks the portal realm about the reservation (`makeProviderRequest` in
`apps/shell-super-app/api/auth/external-identity/commerce-admission-observation.ts`) with `sessionRef` = the request's `authenticationRef`,
and `CommercePortalAuthVerificationRequestSchema` requires `better-auth-session:ontos.commerce.portal.better-auth.v1:<session id>`; the
continuation presents the Attempt's derived reference (`retailSelfEnrollmentEvidenceReference`, a UUID,
`verticals/commerce-customer-context/src/enrollment/orchestration/preparation-subject.ts`). Even with a well-formed reference the realm's
verification (`provider/verification.ts`) looks the session up and finds none for an account that has not signed in; the Shell never sets
`enrollmentAttemptId` on the request. No change was made: it needs a Core/shell-auth decision (see the question in the report). The world
writes the one Principal and Auth Binding of the exact provider subject the realm created, active, and the owner then finds it by its own read.

## Not proven

- The Core identity reservation and activation by the owners (above).
- A repeat of the enrollment start (`200 EXISTING`, `Idempotent-Replayed`), a refused origin, a wrong or expired verification link, an
  unverified account that tries to sign in, the realm's budgets (`429`): owner tests exist, no composed proof is added here.
- The mail provider itself: the realm's mail goes to a capture of the Resend endpoint served over https with a certificate made for the run.
- An `EXISTING_ACCOUNT` enrollment and the Counterparty invitation enrollment.
