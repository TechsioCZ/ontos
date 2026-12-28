import {
  DEFAULT_CART_INACTIVITY_POLICY,
  cartInactivityClassOf,
  decideCartInactivity,
  decideCartRestoration,
  lastIntentChangeAt,
  planCartRetention,
} from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import type { CartRestorationInput } from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import { DateTime } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { counterpartyHolder, guestHolder, retailHolder } from '../support/cart-draft-fixture.ts';

const at = (iso: string) => DateTime.makeUnsafe(new Date(iso));
const t0 = at('2026-01-01T00:00:00.000Z');
const plusDays = (days: number, extraMs = 0) =>
  DateTime.makeUnsafe(DateTime.toEpochMillis(t0) + days * 86_400_000 + extraMs);

const decideAt = (kind: 'COUNTERPARTY' | 'GUEST' | 'RETAIL', now: DateTime.Utc) =>
  decideCartInactivity({ class: kind, lastIntentChangeAt: t0, now });

describe('Cart inactivity boundary (#1978)', () => {
  for (const [kind, days] of [
    ['GUEST', 30],
    ['RETAIL', 90],
    ['COUNTERPARTY', 90],
  ] as const) {
    it(`closes a ${kind} Cart exactly at ${days} days, not before`, () => {
      expect(decideAt(kind, plusDays(days, -1)).state).toBe('ACTIVE');
      expect(decideAt(kind, plusDays(days)).state).toBe('EXPIRED');
      expect(decideAt(kind, plusDays(days, 1)).state).toBe('EXPIRED');
    });
  }

  it('takes the class from the holder and keeps the defaults configurable', () => {
    expect(cartInactivityClassOf(guestHolder)).toBe('GUEST');
    expect(cartInactivityClassOf(retailHolder)).toBe('RETAIL');
    expect(cartInactivityClassOf(counterpartyHolder)).toBe('COUNTERPARTY');
    const short = { ...DEFAULT_CART_INACTIVITY_POLICY, GUEST: 7 };
    expect(
      decideCartInactivity({ class: 'GUEST', lastIntentChangeAt: t0, now: plusDays(7), policy: short }).state,
    ).toBe('EXPIRED');
    // A configuration that is not a positive whole number of days never closes a Cart on a made-up period.
    expect(
      decideCartInactivity({
        class: 'GUEST',
        lastIntentChangeAt: t0,
        now: plusDays(400),
        policy: { ...short, GUEST: 0 },
      }).state,
    ).toBe('ACTIVE');
  });

  it('starts inactivity at the last change of intent, not at a technical update, replay or re-pricing', () => {
    const changed = at('2026-02-01T00:00:00.000Z');
    const technical = at('2026-03-01T00:00:00.000Z');
    const replay = at('2026-03-15T00:00:00.000Z');
    expect(
      lastIntentChangeAt([
        { intentFingerprint: 'B', recordedAt: replay },
        { intentFingerprint: 'B', recordedAt: technical },
        { intentFingerprint: 'B', recordedAt: changed },
        { intentFingerprint: 'A', recordedAt: t0 },
      ]),
    ).toEqual(changed);
    // The last item removed leaves an empty Cart whose intent really changed: the clock restarts there.
    expect(
      lastIntentChangeAt([
        { intentFingerprint: '[]', recordedAt: plusDays(89) },
        { intentFingerprint: 'A', recordedAt: t0 },
      ]),
    ).toEqual(plusDays(89));
    expect(lastIntentChangeAt([])).toBeUndefined();
  });
});

const protectedAccess = (
  session: 'INVALID' | 'UNVERIFIABLE' | 'VALID',
  grant: 'GRANTED' | 'REVOKED' | 'UNVERIFIABLE',
) => ({ grant, kind: 'PROTECTED', session }) as const;
const guest = (continuity: 'EXPIRED' | 'LOST' | 'REVOKED' | 'UNVERIFIABLE' | 'VALID') =>
  ({ continuity, kind: 'GUEST' }) as const;
const found = (overrides: Partial<Extract<CartRestorationInput['stored'], { state: 'FOUND' }>> = {}) =>
  ({
    content: 'PRESENT',
    holder: 'GUEST',
    inactivity: 'ACTIVE',
    state: 'FOUND',
    status: 'OPEN',
    ...overrides,
  }) as const;
const restoration = (input: Partial<CartRestorationInput>) =>
  decideCartRestoration({ access: guest('VALID'), core: 'AVAILABLE', stored: found(), ...input });

describe('Cart restoration (#1977)', () => {
  it('restores the OPEN Cart for valid access and says nothing else', () => {
    expect(restoration({})).toEqual({ outcome: 'RESTORED' });
  });

  it('keeps Guest session validity, Cart inactivity and Core availability apart', () => {
    // A lost, expired or revoked Guest continuity never reaches the Cart, and reveals nothing about its existence.
    for (const continuity of ['LOST', 'EXPIRED', 'REVOKED'] as const) {
      expect(restoration({ access: guest(continuity) })).toEqual({
        outcome: 'NOT_RESTORABLE',
        reason: 'NOT_AVAILABLE',
      });
    }
    expect(restoration({ access: guest('LOST'), stored: { state: 'NONE' } })).toEqual(
      restoration({ access: guest('LOST'), stored: found() }),
    );
    // A live session does not revive an expired Cart.
    expect(restoration({ stored: found({ inactivity: 'EXPIRED' }) })).toEqual({
      outcome: 'NOT_RESTORABLE',
      reason: 'CART_EXPIRED',
    });
    // A Core outage and an unverifiable authority are not an absence.
    expect(restoration({ core: 'UNAVAILABLE', stored: { state: 'NONE' } })).toEqual({
      outcome: 'UNVERIFIABLE',
      reason: 'CORE_UNAVAILABLE',
    });
    expect(restoration({ access: guest('UNVERIFIABLE'), stored: { state: 'NONE' } })).toEqual({
      outcome: 'UNVERIFIABLE',
      reason: 'AUTHORITY_UNAVAILABLE',
    });
  });

  it('never reopens a CLOSED Cart, even with valid access and a fresh inactivity clock', () => {
    expect(restoration({ stored: found({ status: 'CLOSED' }) })).toEqual({
      outcome: 'NOT_RESTORABLE',
      reason: 'CART_CLOSED',
    });
    expect(restoration({ stored: found({ inactivity: 'EXPIRED', status: 'CLOSED' }) })).toEqual({
      outcome: 'NOT_RESTORABLE',
      reason: 'CART_CLOSED',
    });
  });

  it('separates removed content from unavailable content and from no Cart', () => {
    expect(restoration({ stored: found({ content: 'REMOVED' }) })).toEqual({
      outcome: 'NOT_RESTORABLE',
      reason: 'CONTENT_REMOVED',
    });
    expect(restoration({ stored: found({ content: 'UNAVAILABLE' }) })).toEqual({
      outcome: 'UNVERIFIABLE',
      reason: 'CONTENT_UNAVAILABLE',
    });
    expect(restoration({ stored: { state: 'NONE' } })).toEqual({ outcome: 'NOT_RESTORABLE', reason: 'NO_OPEN_CART' });
  });

  it('never turns an invalid protected session into a Guest access, nor a Guest access into a Principal Cart', () => {
    expect(
      restoration({ access: protectedAccess('INVALID', 'GRANTED'), stored: found({ holder: 'PRINCIPAL' }) }),
    ).toEqual({
      outcome: 'NOT_RESTORABLE',
      reason: 'NOT_AVAILABLE',
    });
    expect(
      restoration({ access: protectedAccess('VALID', 'REVOKED'), stored: found({ holder: 'PRINCIPAL' }) }),
    ).toEqual({
      outcome: 'NOT_RESTORABLE',
      reason: 'NOT_AVAILABLE',
    });
    expect(
      restoration({ access: protectedAccess('VALID', 'UNVERIFIABLE'), stored: found({ holder: 'PRINCIPAL' }) }),
    ).toEqual({
      outcome: 'UNVERIFIABLE',
      reason: 'AUTHORITY_UNAVAILABLE',
    });
    expect(
      restoration({ access: protectedAccess('VALID', 'GRANTED'), stored: found({ holder: 'PRINCIPAL' }) }),
    ).toEqual({
      outcome: 'RESTORED',
    });
    expect(restoration({ access: guest('VALID'), stored: found({ holder: 'PRINCIPAL' }) })).toEqual({
      outcome: 'NOT_RESTORABLE',
      reason: 'NOT_AVAILABLE',
    });
  });
});

describe('Cart retention evaluation (#1978)', () => {
  it('blocks every scope and claims no erasure while the Privacy decision is unavailable', () => {
    const plan = planCartRetention({ answer: { status: 'UNAVAILABLE' }, protectedScopes: [] });
    expect(plan.erasureClaimed).toBe(false);
    expect(plan.dispositions.length).toBeGreaterThan(0);
    expect(plan.dispositions.every((entry) => entry.state === 'BLOCKED_UNRESOLVED')).toBe(true);
    expect(plan.dispositions.some((entry) => entry.state === 'MEASURE_ALLOWED')).toBe(false);
  });

  it('allows a measure only for a decided scope, protects the recovery links and honours Legal Hold', () => {
    const plan = planCartRetention({
      answer: {
        decisions: [
          { legalHold: false, measure: 'DELETE', scope: 'SELECTION_HISTORY' },
          { legalHold: false, measure: 'DELETE', scope: 'ENCODED_CART' },
          { legalHold: true, measure: 'DELETE', scope: 'DIAGNOSTICS' },
          { legalHold: false, measure: 'RETAIN', reason: 'evidence of effect', scope: 'PRICE_CONFIRMATIONS' },
          { legalHold: false, measure: 'RETAIN', scope: 'QUANTITY_PREPARATIONS' },
        ],
        status: 'DECIDED',
      },
      protectedScopes: [{ because: 'FINAL_CANDIDATE_RECOVERY', scope: 'ENCODED_CART' }],
    });
    const stateOf = (scope: string) => plan.dispositions.find((entry) => entry.scope === scope)?.state;
    expect(stateOf('SELECTION_HISTORY')).toBe('MEASURE_ALLOWED');
    expect(stateOf('ENCODED_CART')).toBe('MINIMAL_EVIDENCE_PROTECTED');
    expect(stateOf('DIAGNOSTICS')).toBe('HELD_BY_LEGAL_HOLD');
    expect(stateOf('PRICE_CONFIRMATIONS')).toBe('RETAINED');
    expect(stateOf('QUANTITY_PREPARATIONS')).toBe('BLOCKED_UNRESOLVED');
    expect(stateOf('CATALOG_POPULATION_COPY')).toBe('BLOCKED_UNRESOLVED');
    expect(plan.erasureClaimed).toBe(false);
  });
});
