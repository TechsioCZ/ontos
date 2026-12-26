import { CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { disclosureOnPath } from '@app/commerce-cart-contracts/domain/cart-disclosure';
import { expect, it } from 'effect-rstest';
import { mapRepeatOrderIntoCartActionProblem } from '../../api/repeat-order-into-cart-action-problems.ts';
import { mapTransferGuestCartActionProblem } from '../../api/transfer-guest-cart-action-problems.ts';

const rejected = (code: CartChangeRejected['code']) =>
  new CartChangeRejected({
    code,
    reason: 'internal reason that must not leave the owner',
    verdicts: [{ outcome: 'UNVERIFIABLE', owner: 'PRICING', reason: 'OWNER_UNAVAILABLE' }],
  });

const actions = [
  ['transfer', mapTransferGuestCartActionProblem],
  ['repeat', mapRepeatOrderIntoCartActionProblem],
] as const;

for (const [name, map] of actions) {
  it(`keeps a refusal, a conflict and a retryable outage apart on the ${name} Action (#1934, #1976)`, () => {
    expect(map(rejected('cart_authority_denied'))).toMatchObject({ status: 403 });
    expect(map(rejected('cart_revision_conflict'))).toMatchObject({ status: 409 });
    expect(map(rejected('cart_change_rejected'))).toMatchObject({ status: 422 });
    const outage = map(rejected('cart_change_unverifiable'));
    expect(outage).toMatchObject({ retryable: true, status: 503 });
    // only the closed verdict line is given as a reason, never the owner's own text
    expect(JSON.stringify(outage)).not.toContain('internal reason');
    expect(map(rejected('cart_population_unavailable'))).toMatchObject({ retryable: true, status: 503 });
  });
}

it('lets a caller that may only prepare see no Cart content on a read (#1979)', () => {
  expect(disclosureOnPath('ACKNOWLEDGEMENT_ONLY', 'READ')).toBe('NOTHING');
  expect(disclosureOnPath('CONTENT', 'READ')).toBe('CONTENT');
  expect(disclosureOnPath('ACKNOWLEDGEMENT_ONLY', 'ERROR')).toBe('ACKNOWLEDGEMENT_ONLY');
});
