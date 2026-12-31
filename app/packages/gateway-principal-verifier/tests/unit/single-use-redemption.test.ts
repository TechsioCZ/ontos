import { GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { makeSingleUseRedemption } from '../../src/testing/single-use-redemption.ts';

const issuedAt = 1_800_000_000;
const assertion = {
  audience: 'catalog',
  expiresAtEpochSeconds: issuedAt + GATEWAY_ASSERTION_TTL_SECONDS,
  issuer: 'https://shell.example.test',
  jti: '11111111-1111-4111-8111-111111111111',
};

it.effect('takes an assertion once and only while it is usable, as the real ledgers do', () =>
  Effect.gen(function* standInLedger() {
    const outcomeAt = Effect.fnUntraced(function* outcomeAt(second: number, times: number) {
      yield* TestClock.setTime(second * 1000);
      const ledger = makeSingleUseRedemption();
      return yield* Effect.forEach(
        Array.from({ length: times }),
        () => ledger.consume(assertion).pipe(Effect.match({ onFailure: () => 'refused', onSuccess: () => 'taken' })),
        { concurrency: 1 },
      );
    });
    const end = assertion.expiresAtEpochSeconds + GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS;
    expect(yield* outcomeAt(issuedAt - GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS - 1, 1)).toEqual(['refused']);
    expect(yield* outcomeAt(issuedAt, 2)).toEqual(['taken', 'refused']);
    expect(yield* outcomeAt(end - 1, 1)).toEqual(['taken']);
    expect(yield* outcomeAt(end, 1)).toEqual(['refused']);
  }),
);
