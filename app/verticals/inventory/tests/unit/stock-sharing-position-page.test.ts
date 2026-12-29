import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  StockSharingPositionSchema,
  StockSharingPositionPageRequestSchema,
  StockSharingPositionPageResponseSchema,
} from '../../shared/apis/stock-sharing-position-page.ts';
import { INVENTORY_READ_ITEMS_MAXIMUM } from '../../shared/inventory-launch-scope.ts';
import {
  readStockSharingPositionPage,
  stockSharingPositionPageRead,
} from '../../src/api/stock-sharing-position-page.read.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const scope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: '66666666-6666-4666-8666-666666666666',
    authContextRef: 'test:sharing-page',
    authMethod: 'api_key',
    correlationId: 'stock-sharing-position-page',
    legalEntityId,
    principalId: '77777777-7777-4777-8777-777777777777',
    tenantId,
  },
  'a'.repeat(64),
);
const ref = (kind: string, resourceId = tenantId) => ({
  moduleId: 'commerce.inventory',
  resourceId,
  resourceType: `commerce.inventory.${kind}`,
  tenantId,
});
const question = Schema.decodeUnknownSync(StockSharingPositionPageRequestSchema)({
  customerConfigurationId: 'akros',
  subject: {
    channel: 'B2C',
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
  },
});
const position = (index: number) => ({
  scope: {
    customerConfigurationId: 'akros',
    ownerConfigurationRef: ref('inventory-backend-configuration'),
    positionRef: ref('stock-position', `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`),
  },
  stockLocation: { active: true, displayName: 'Warehouse', ref: ref('stock-location') },
  unitRef: {
    moduleId: 'commerce.catalog',
    resourceId: tenantId,
    resourceType: 'commerce.catalog.product-unit',
    tenantId,
  },
});
const item = (index: number) =>
  index === 0 ? { ...position(index), currentRelationRef: ref('stock-sharing-eligibility') } : position(index);
const rows = Schema.decodeUnknownSync(Schema.Array(StockSharingPositionSchema))(
  Array.from({ length: INVENTORY_READ_ITEMS_MAXIMUM + 1 }, (_, i) => item(i)),
);
const { readKey } = stockSharingPositionPageRead.descriptor;
it.effect('uses the last returned Position as the cursor and does not assume sharing for missing relations', () =>
  Effect.gen(function* page() {
    const { evidence, result } = yield* readStockSharingPositionPage(question, {
      readKey,
      scope,
      services: { page: () => Effect.succeed(rows) },
    });
    expect(evidence.resultCount).toBe(INVENTORY_READ_ITEMS_MAXIMUM);
    expect(result.nextAfterPositionId).toBe(rows.at(-2)?.scope.positionRef.resourceId);
    expect(result.items[0]?.currentRelationRef).toEqual(ref('stock-sharing-eligibility'));
    expect(result.items[1]?.currentRelationRef).toBeUndefined();
    expect(Schema.is(StockSharingPositionPageResponseSchema)(result)).toBe(true);
    const next = yield* readStockSharingPositionPage(
      { ...question, afterPositionId: item(INVENTORY_READ_ITEMS_MAXIMUM - 1).scope.positionRef.resourceId },
      { readKey, scope, services: { page: () => Effect.succeed(rows.slice(-1)) } },
    );
    expect(next.result.nextAfterPositionId).toBeUndefined();
  }),
);
it.effect('refuses another seller before any Position lookup', () =>
  Effect.gen(function* deny() {
    const foreign = yield* Schema.decodeUnknownEffect(StockSharingPositionPageRequestSchema)({
      ...question,
      subject: {
        ...question.subject,
        sellingLegalEntityRef: { ...question.subject.sellingLegalEntityRef, resourceId: tenantId },
      },
    });
    const error = yield* Effect.flip(
      readStockSharingPositionPage(foreign, {
        readKey,
        scope,
        services: { page: () => Effect.die('unexpected read') },
      }),
    );
    expect(error.code).toBe('read_permission_denied');
  }),
);
