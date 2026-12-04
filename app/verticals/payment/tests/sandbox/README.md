# Provider sandbox conformance (#1159 level 4)

Opt-in run of the production GoPay, Stripe and Comgate adapters against the providers' real sandboxes. From `app/`:

```sh
mise exec -- pnpm --filter @app/payment test:sandbox
```

Set the provider's `ONTOS_C17_SANDBOX_*` variables (listed in `sandbox-harness.ts`); without them its scenarios
print `NOT RUN (credentials absent: …)` and are skipped, which is never a pass.

## Hosted pages

Hosted scenarios print the redirect URL and the instrument to use, then poll lookup for up to 15 minutes. Set
`ONTOS_C17_SANDBOX_HOSTED_URL_FILE` to have each page appended there as a JSON line `{provider, scenario, url}`
for a browser agent.

Only documented sandbox instruments can be completed by an automated browser:

- **GoPay, offline bank-transfer simulator:** choose bank transfer, then the offline transfer. Use the simulator's published fictitious payer account and the payment id as variable symbol. Do **not** pick an online bank: it redirects to the bank's real login and cannot be completed.
- **GoPay, card 5447 3800 0000 0006**, any future expiry, any 3-digit CVC: an amount ending 00 is approved, ending 04 is declined. Card payments can only be refunded in full, so the partial-refund scenario needs the bank transfer.
- **Stripe, card 4242 4242 4242 4242**, any future expiry, any CVC.

Sources: <https://help.gopay.com/en/articles/16847061-making-payments-in-the-test-environment>, <https://docs.stripe.com/testing>.
