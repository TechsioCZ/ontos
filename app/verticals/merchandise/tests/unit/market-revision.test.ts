// The catalog head revision of a market command, through the owner's write path on a scripted connection: a real change
// advances it once, together with a rates sync still once, and a repeated command leaves it. PostgreSQL's own answer to
// "did a row change" is proven in tests/integration/market-revision-postgres.test.ts.
import { randomUUID } from 'node:crypto';

import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { MerchandiseCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import type { FetchedTaxRates } from '../../src/services/tax-rates.ts';
import { TEST_FETCHED_TAX } from '../support/tax-fixtures.ts';

const MARKET_ID = randomUUID();
const company = { legalEntityId: randomUUID(), tenantId: randomUUID() };
const REVISION = 7;

const configure = {
  _tag: 'ConfigureMarket',
  currency: 'EUR',
  exchangeRate: '0.04',
  marketCode: 'SK',
  marketId: MARKET_ID,
  offerMode: 'WHOLE_CATALOGUE',
  roundingMinor: 1,
} as const satisfies typeof MerchandiseCommandSchema.Encoded;
const offer = (offered: boolean) =>
  ({
    _tag: 'SetProductMarketOffer',
    marketId: MARKET_ID,
    offered,
    productId: 'p1',
  }) as const satisfies typeof MerchandiseCommandSchema.Encoded;
const offers = (offered: boolean) =>
  ({
    _tag: 'SetMarketProductOffers',
    marketId: MARKET_ID,
    offered,
    productIds: ['p1'],
  }) as const satisfies typeof MerchandiseCommandSchema.Encoded;
const remove = { _tag: 'RemoveMarket', marketId: MARKET_ID } as const satisfies typeof MerchandiseCommandSchema.Encoded;

interface Script {
  /** The company has the market of {@link configure}. */
  readonly configured: boolean;
  /** Tax's answer is new to this company, so the command also stores its rates. */
  readonly newRates?: boolean;
  /** Whether PostgreSQL reports a changed exception row. */
  readonly rowsChange?: boolean;
}

/** One market command by a page that read an older catalog revision; the statements it ran and the head after it. */
const run = Effect.fn('MarketRevisionTest.run')(function* run(
  command: typeof MerchandiseCommandSchema.Encoded,
  script: Script,
) {
  const statements: string[] = [];
  let revision = REVISION;
  const answer = (text: string): readonly object[] => {
    if (text.includes('set_config')) {
      return [{ legal_entity_id: company.legalEntityId, role: 'ontos_runtime', tenant_id: company.tenantId }];
    }
    if (text.startsWith('update "demo_merchandise"."catalog_heads"') && text.includes('set "revision"')) {
      revision += 1;
      return [{ revision }];
    }
    if (text.includes('missing_gross_probe')) {
      return [{ tiered: false, untiered: false }];
    }
    if (text.startsWith('select') && text.includes('from "demo_merchandise"."catalog_heads"')) {
      // Rows are read by position: aiChanges, checkpoint, featured ids, revision, settings, tax rates.
      return [{ a: null, b: null, c: [], d: revision, e: {}, f: null }];
    }
    if (text.startsWith('select') && text.includes('from "demo_merchandise"."market_settings"')) {
      return script.configured
        ? [
            {
              currency: configure.currency,
              exchangeRate: configure.exchangeRate,
              marketCode: configure.marketCode,
              marketId: MARKET_ID,
              offerMode: configure.offerMode,
              revision: 1,
              roundingMinor: configure.roundingMinor,
              updatedAt: '2026-11-01T10:00:00.000Z',
            },
          ]
        : [];
    }
    if (text.startsWith('select') && text.includes('from "demo_merchandise"."products"')) {
      return [{ id: 'p1' }];
    }
    return text.includes('"market_product_offers"') && text.includes('returning') && script.rowsChange === true
      ? [{ productId: 'p1' }]
      : [];
  };
  const db = yield* makeTestDatabase((text) =>
    Effect.sync(() => {
      statements.push(text);
      return answer(text);
    }),
  );
  const scope: OperationalScope = {
    ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId: randomUUID(),
      authContextRef: 'session:market-revision',
      authMethod: 'session',
      ...company,
      principalId: randomUUID(),
    })),
    correlationId: 'market-revision',
  };
  const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({ command, expectedRevision: 3 });
  const resourceId = randomUUID();
  const tax = {
    fetched: script.newRates === true ? TEST_FETCHED_TAX : Option.getOrUndefined(Option.none<FetchedTaxRates>()),
    refused: false,
  };
  const result = yield* db.transaction((tx) =>
    installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([])).pipe(
      Effect.flatMap((scoped) =>
        persistenceService(scoped, { prepared: { actionInvocationId: resourceId, payload, tax }, scope }),
      ),
      Effect.flatMap((services) => services.apply(payload.command, 3, resourceId)),
    ),
  );
  expect(result.revision).toBe(revision);
  return { advanced: revision - REVISION, statements };
});

it.live('a real market change advances the catalog revision once', () =>
  Effect.gen(function* realChanges() {
    for (const [command, script] of [
      [configure, { configured: false }],
      [{ ...configure, exchangeRate: '0.05' }, { configured: true }],
      [offer(false), { configured: true, rowsChange: true }],
      [offer(true), { configured: true, rowsChange: true }],
      [offers(false), { configured: true, rowsChange: true }],
      [offers(true), { configured: true, rowsChange: true }],
      [remove, { configured: true }],
    ] as const) {
      expect((yield* run(command, script)).advanced).toBe(1);
    }
  }),
);

it.live('a repeated market command leaves the catalog revision', () =>
  Effect.gen(function* repeated() {
    for (const command of [configure, offer(false), offer(true), offers(false), offers(true)]) {
      const { advanced, statements } = yield* run(command, { configured: true });
      expect(advanced).toBe(0);
      expect(statements.some((text) => text.startsWith('update'))).toBe(false);
    }
  }),
);

it.live('a market change that also stores new rates advances it once, and new rates alone still do', () =>
  Effect.gen(function* withRates() {
    expect((yield* run(offer(false), { configured: true, newRates: true, rowsChange: true })).advanced).toBe(1);
    expect((yield* run(offer(false), { configured: true, newRates: true })).advanced).toBe(1);
  }),
);
