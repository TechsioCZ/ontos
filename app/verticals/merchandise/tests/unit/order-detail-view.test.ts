import { Cause } from 'effect';
import { expect, it } from 'effect-rstest';
import { orderNavigationFailureKey } from '../../src/routes/[lang]/prodej/objednavky/order-navigation.ts';

it('gives a timed-out order page its own message and every other failure the generic one', () => {
  expect(orderNavigationFailureKey(new Cause.TimeoutError())).toBe('detail.navigationTimeout');
  expect(orderNavigationFailureKey(new Cause.UnknownError('navigation failed'))).toBe('detail.navigationFailed');
});
