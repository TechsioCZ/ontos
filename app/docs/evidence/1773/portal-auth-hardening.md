# Portal Auth hardening: password reset and second-factor enrollment

Scope: `app/verticals/commerce-customer-context`. The published Commerce Storefront REST interface is
unchanged.

## Behaviour

- A completed password reset retires everything else still pending for the account in the same
  transaction that records the completion: other reset links and pending two-factor sign-in
  challenges. A retired link answers a plain invalid token and opens no reconciliation row. Requesting
  a new link still leaves earlier unexpired links valid.
- `send-otp`, `verify-otp` and `verify-totp` serve pending sign-in challenges and enrolled sessions. A
  signed-in account without a second factor is refused with the declared `mfa_rejected` problem.
  `confirm-enable`, with its fresh-authentication check, is the only way to enroll.

## Verification

- New integration tests in `portal-auth-recovery.test.ts` and `portal-auth-mfa.test.ts`. The refusal
  tests failed before the change and pass after it; the enrolled and sign-in challenge control passes
  both before and after.

## Limits

- Two resets submitted at the same time with two different links can both complete.
- If the completion transaction fails, or the provider's answer is lost after the password changed, the
  other links and pending two-factor sign-in challenges stay valid until they expire.
