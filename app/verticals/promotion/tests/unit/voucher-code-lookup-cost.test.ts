import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { promotionPersistenceFactory } from '../../src/services/persistence.service.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const sellerId = '44444444-4444-4444-8444-444444444444';
const actorId = '22222222-2222-4222-8222-222222222222';
const promotionId = '77777777-7777-4777-8777-777777777777';
const voucherId = '88888888-8888-4888-8888-888888888888';
const recordedAt = '2026-12-01T09:00:00.000Z';
const operationAt = '2026-12-20T10:00:00.000Z';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '33333333-3333-4333-8333-333333333333',
    authContextRef: 'session:voucher-code-lookup-cost',
    authMethod: 'session',
    legalEntityId: sellerId,
    principalId: actorId,
    tenantId,
  }),
  correlationId: 'voucher-code-lookup-cost',
};

const meaning = {
  activation: 'VOUCHER',
  benefit: { kind: 'PERCENTAGE', percentage: '10' },
  displayName: 'Cart voucher',
  effectivePeriod: { from: '2026-12-01T09:00:00.000Z', to: '2027-12-01T09:00:00.000Z' },
  eligibility: {
    commercialScopes: [{ channelId: 'B2C', marketId: 'cz', sellingLegalEntityId: sellerId }],
  },
  family: 'CART_VOUCHER',
  target: 'MERCHANDISE_CART',
};

const attribution = { actionInvocationId: actorId, actorPrincipalId: actorId, reason: 'Test fixture', recordedAt };
const voucher = { disabled: false, normalizedCode: 'leto10', promotionId, voucherId };

const lookup = Effect.fn('VoucherTest.lookup')(function* lookup(
  code: string,
  binding: 'known' | 'unknown' | 'orphaned',
) {
  const statements: { readonly params: readonly unknown[]; readonly text: string }[] = [];
  const database = yield* makeTestDatabase((text, params) => {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/u.test(text)) {
      return Effect.succeed([]);
    }
    if (text.startsWith('select current_user')) {
      return Effect.succeed([{ legal_entity_id: sellerId, role: 'ontos_runtime', tenant_id: tenantId }]);
    }
    statements.push({ params: [...params], text });
    if (text.includes('transaction_timestamp()')) {
      return Effect.succeed([{ at: operationAt }]);
    }
    if (text.includes('from "promotion"."vouchers"')) {
      return Effect.succeed(binding === 'unknown' ? [] : [voucher]);
    }
    if (text.includes('from "promotion"."promotion_drafts"')) {
      return Effect.succeed(
        binding === 'orphaned'
          ? []
          : [
              {
                meaning,
                predecessorPromotionId: null,
                promotionId,
                tenantId,
                updatedAt: recordedAt,
                version: 1,
                ...attribution,
              },
            ],
      );
    }
    if (text.includes('from "promotion"."published_promotions"')) {
      return Effect.succeed([
        { meaning, predecessorPromotionId: null, promotionId, tenantId, version: 2, ...attribution },
      ]);
    }
    if (text.includes('from "promotion"."lifecycle_facts"')) {
      return Effect.succeed([]);
    }
    return Effect.die(`Unexpected Promotion query: ${text}`);
  });
  const state = yield* database.transaction((transaction) =>
    installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
      Effect.flatMap((scoped) => promotionPersistenceFactory(scoped, scope)),
      Effect.flatMap((persistence) => persistence.loadVoucherCodeState(code)),
    ),
  );
  return { state, statements };
});

it.effect('looks a Voucher code up by its unique key and reads only its bound Promotion', () =>
  Effect.gen(function* lookupCost() {
    const { state, statements } = yield* lookup(' LeTO10 ', 'known');
    expect(state.at).toEqual(DateTime.makeUnsafe(operationAt));
    expect(state.vouchers).toEqual([voucher]);
    expect(state.promotions).toHaveLength(1);
    expect(state.promotions[0]).toMatchObject({ promotionId, status: 'PUBLISHED', technicalVersion: 2 });
    // Owner statements only, excluding transaction control and installation of the principal's scope.
    expect(statements).toHaveLength(5);
    const [clock, voucherRead, ...promotionReads] = statements;
    expect(clock?.params).toEqual([tenantId, 1, 1000, tenantId, 1, 1000]);
    expect(voucherRead?.text).toContain('"promotion"."vouchers"."normalized_code" =');
    expect(voucherRead?.text).toContain('left join "promotion"."voucher_disable_facts"');
    expect(voucherRead?.params).toEqual([tenantId, 'leto10', 1]);
    expect(
      promotionReads.map(({ text }) => /from "promotion"\."(?<table>[^"]+)"/u.exec(text)?.groups?.['table']),
    ).toEqual(['promotion_drafts', 'published_promotions', 'lifecycle_facts']);
    for (const read of promotionReads) {
      expect(read.params).toEqual([tenantId, promotionId]);
    }
  }),
);

it.effect('distinguishes malformed, absent and orphaned codes without loading unrelated owner state', () =>
  Effect.gen(function* misses() {
    const malformed = yield* lookup('   ', 'known');
    expect(malformed.statements).toHaveLength(1);
    expect(malformed.state.vouchers).toEqual([]);
    const unknown = yield* lookup('absent', 'unknown');
    expect(unknown.statements).toHaveLength(2);
    expect(unknown.state).toEqual(malformed.state);
    const orphaned = yield* lookup('leto10', 'orphaned');
    expect(orphaned.statements).toHaveLength(3);
    expect(orphaned.state.vouchers).toEqual([voucher]);
    expect(orphaned.state.promotions).toEqual([]);
  }),
);
