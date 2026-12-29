import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { StorefrontDefaultsRequestSchema } from '../../shared/apis/storefront-defaults.ts';
import { readStorefrontDefaults, storefrontDefaultsRead } from '../../src/api/storefront-defaults.read.ts';
import { storefrontDefaultPolicy } from '../../src/services/storefront-defaults.ts';

const id = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
const input = Schema.decodeUnknownSync(StorefrontDefaultsRequestSchema)({
  marketId: id(3),
  purpose: 'PURCHASE',
  sellerId: id(2),
  stableCode: 'b2c-shop',
  storefrontApplicationId: id(4),
  tenantId: id(1),
});
const at = DateTime.makeUnsafe('2026-09-28T09:00:00.000Z');
const row = {
  effect: 'ALLOW',
  endsAt: null,
  marketId: input.marketId,
  purpose: input.purpose,
  retiredAt: null,
  revision: 1,
  revisionId: id(5),
  selector: 'ALL',
  stableCode: input.stableCode,
  startsAt: DateTime.toDateUtc(at),
  storefrontApplicationId: input.storefrontApplicationId,
};

it('separates missing, resumable and current defaults without re-opening withdrawn or ambiguous policies', () => {
  expect(storefrontDefaultPolicy(input, [], at)).toEqual({ state: 'MISSING' });
  expect(
    storefrontDefaultPolicy(input, [{ ...row, marketId: null, startsAt: null, storefrontApplicationId: null }], at),
  ).toMatchObject({
    ruleRevisionRef: { revision: '1', sourceRef: { resourceId: id(5), tenantId: input.tenantId } },
    state: 'UNBOUND',
  });
  expect(storefrontDefaultPolicy(input, [row], at)).toEqual({ state: 'CURRENT' });
  for (const rows of [
    [row, row],
    [{ ...row, marketId: null }],
    [{ ...row, storefrontApplicationId: id(8) }],
    [{ ...row, purpose: 'VISIBILITY' }],
    [{ ...row, selector: 'PRODUCT' }],
    [{ ...row, revision: 2 }],
    [{ ...row, effect: 'DENY' }],
    [{ ...row, stableCode: 'other' }],
    [{ ...row, retiredAt: row.startsAt }],
    [{ ...row, endsAt: row.startsAt }],
    [{ ...row, startsAt: new Date('2099-01-01T00:00:00Z') }],
  ]) {
    expect(storefrontDefaultPolicy(input, rows, at)).toEqual({ state: 'BLOCKED' });
  }
});
it.effect('refuses another tenant or seller before inspecting its rules', () =>
  Effect.gen(function* deny() {
    const scope = trustVerifiedGatewayPrincipalContext(
      {
        authBindingId: id(7),
        authContextRef: 'test:defaults',
        authMethod: 'api_key',
        correlationId: 'defaults',
        legalEntityId: input.sellerId,
        principalId: id(6),
        tenantId: input.tenantId,
      },
      'a'.repeat(64),
    );
    for (const other of [
      { ...input, tenantId: id(9) },
      { ...input, sellerId: id(9) },
    ]) {
      const error = yield* Effect.flip(
        readStorefrontDefaults(yield* Schema.decodeUnknownEffect(StorefrontDefaultsRequestSchema)(other), {
          readKey: storefrontDefaultsRead.descriptor.readKey,
          scope,
          services: { inspect: () => Effect.die('unexpected read') },
        }),
      );
      expect(error.code).toBe('read_permission_denied');
    }
  }),
);
