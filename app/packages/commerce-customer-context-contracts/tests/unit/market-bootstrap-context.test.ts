import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { MarketBootstrapContextViewSchema } from '../../src/market-bootstrap-context.ts';

const tuple = {
  channel: 'B2C',
  marketRef: { resourceId: 'market-1' },
  sellingLegalEntityRef: { resourceId: 'seller-1' },
} as const;

it.effect('keeps owner evidence out of the consumer view of an answer', () =>
  Effect.gen(function* dropsOwnerEvidence() {
    const view = yield* Schema.decodeUnknownEffect(MarketBootstrapContextViewSchema)({
      eligibleMarketResponse: { completenessEvidence: {}, outcome: 'ELIGIBLE_MARKET_TUPLES', tuples: [tuple] },
      marketResolution: { outcome: 'MARKET_NOT_ACTIVE', reason: 'owner diagnostic' },
      policyEvidence: { status: 'MISSING' },
    });
    expect(view).toStrictEqual({
      eligibleMarketResponse: { outcome: 'ELIGIBLE_MARKET_TUPLES', tuples: [tuple] },
      marketResolution: { outcome: 'MARKET_NOT_ACTIVE' },
    });
  }),
);

it.effect('refuses an owner outcome this view does not know', () =>
  Effect.gen(function* refusesUnknownOutcome() {
    const failure = yield* Schema.decodeUnknownEffect(MarketBootstrapContextViewSchema)({
      eligibleMarketResponse: { outcome: 'ELIGIBLE_MARKET_TUPLES', tuples: [] },
      marketResolution: { outcome: 'MARKET_GUESSED' },
    }).pipe(Effect.flip);
    expect(Schema.isSchemaError(failure)).toBe(true);
  }),
);
