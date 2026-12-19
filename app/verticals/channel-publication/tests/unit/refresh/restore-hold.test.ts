import { ConfigProvider, Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  parseRestoreHold,
  RESTORE_HOLD_VARIABLE,
  restoreHoldLiveOver,
  restoreHoldVerdict,
  RestoreHold,
} from '../../../src/refresh/restore-hold.ts';

/* The restore hold of #2244: what a deployment's key holds, lifts and cannot be read as (shape of Core Media's hold). */

const ONE = '11111111-1111-4111-8111-111111111111';
const TWO = '22222222-2222-4222-8222-222222222222';
const REF = 'CHG-2201';

const verdict = (text: string | undefined, tenantId = ONE) => restoreHoldVerdict(parseRestoreHold(text), tenantId);

const hold = (text: string) =>
  Effect.gen(function* serviceOf() {
    return yield* RestoreHold;
  }).pipe(Effect.provide(restoreHoldLiveOver(ConfigProvider.fromUnknown({ [RESTORE_HOLD_VARIABLE]: text }))));

describe('restore hold key', () => {
  it('holds nothing when the key is unset, empty or blank', () => {
    for (const text of [undefined, '', '  \n ']) {
      expect(verdict(text)).toBe('allowed');
    }
  });

  it('holds the named Tenant and only it, and every Tenant for `*`', () => {
    expect(verdict(`[{"tenantId":"${ONE}"}]`)).toBe('held');
    expect(verdict(`[{"tenantId":"${ONE}"}]`, TWO)).toBe('allowed');
    expect(verdict('[{"tenantId":"*"}]', TWO)).toBe('held');
    expect(verdict(`[{"tenantId":"${ONE.toUpperCase()}"}]`)).toBe('held');
  });

  it('lifts only with a reconciliation reference, and an own entry wins over `*`', () => {
    expect(verdict(`[{"tenantId":"${ONE}","reconciliationRef":"${REF}"}]`)).toBe('allowed');
    expect(verdict(`[{"tenantId":"*"},{"tenantId":"${ONE}","reconciliationRef":"${REF}"}]`)).toBe('allowed');
    expect(verdict(`[{"tenantId":"*"},{"tenantId":"${ONE}","reconciliationRef":"${REF}"}]`, TWO)).toBe('held');
    expect(verdict(`[{"tenantId":"*","reconciliationRef":"${REF}"},{"tenantId":"${ONE}"}]`)).toBe('held');
  });

  it('holds every Tenant for a key it cannot read exactly', () => {
    const unreadable = [
      'not json',
      '{"tenantId":"*"}',
      '[{"tenantId":"*"}',
      '[{"tenantId":"not-a-uuid"}]',
      `[{"tenantId":"${ONE}","reconciliationRef":""}]`,
      `[{"tenantId":"${ONE}","reconciliationRef":"x y"}]`,
      `[{"tenantId":"${ONE}","extra":true}]`,
      // The last duplicate key would win in a JSON parser and turn a hold into a lift.
      `[{"tenantId":"${ONE}","tenantId":"*","reconciliationRef":"${REF}"}]`,
      `[{"tenantId":"${ONE}","reconciliationRef":"${REF}","reconciliationRef":"${REF}"}]`,
      `[{"tenant\\u0049d":"${ONE}"}]`,
      // A Tenant that is both held and lifted.
      `[{"tenantId":"${ONE}"},{"tenantId":"${ONE}","reconciliationRef":"${REF}"}]`,
      '[{"tenantId":"*"},{"tenantId":"*"}]',
    ];
    for (const text of unreadable) {
      expect([verdict(text, ONE), verdict(text, TWO)], text).toEqual(['config_invalid', 'config_invalid']);
    }
  });

  it.effect('is read from the deployment environment once when the layer is built', () =>
    Effect.gen(function* boot() {
      const held = yield* hold(`[{"tenantId":"${ONE}"}]`);
      expect([yield* held.holds(ONE), yield* held.holds(TWO)]).toEqual([true, false]);
      expect(held.verdictOf(ONE)).toBe('held');
      const broken = yield* hold('not json');
      expect([yield* broken.holds(ONE), yield* broken.holds(TWO)]).toEqual([true, true]);
      expect(broken.verdictOf(TWO)).toBe('config_invalid');
      // A reference the deployment never replaced with its value states nothing.
      const unresolved = yield* hold(['$', '{', 'RESTORE_HOLD', '}'].join(''));
      expect(yield* unresolved.holds(ONE)).toBe(false);
      const none = yield* Effect.gen(function* noKey() {
        return yield* RestoreHold;
      }).pipe(Effect.provide(restoreHoldLiveOver(ConfigProvider.fromUnknown({}))));
      expect(yield* none.holds(ONE)).toBe(false);
    }),
  );
});
