// Market commands on PostgreSQL, through the owner's write path on the runtime role: every real change of a market or
// its offer moves the company's catalog revision by exactly one, a repeated command does not, and an open product edit
// is not refused because of it.
import { randomUUID } from 'node:crypto';

import {
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { MerchandiseCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import { catalogHeads, merchandiseRelations } from '../../src/database/schema.ts';
import { whereScope } from '../../src/services/merchandise-store.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { TEST_FETCHED_TAX } from '../support/tax-fixtures.ts';
import { at, catalogInput, decodeState, withMerchandise } from './support/merchandise-database.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';

type Command = typeof MerchandiseCommandSchema.Encoded;

const MARKET_ID = randomUUID();
const configure = {
  _tag: 'ConfigureMarket',
  currency: 'EUR',
  exchangeRate: '0.04',
  marketCode: 'SK',
  marketId: MARKET_ID,
  offerMode: 'WHOLE_CATALOGUE',
  roundingMinor: 1,
} as const satisfies Command;
const offer = (offered: boolean): Command => ({
  _tag: 'SetProductMarketOffer',
  marketId: MARKET_ID,
  offered,
  productId: 'p1',
});
const offers = (offered: boolean): Command => ({
  _tag: 'SetMarketProductOffers',
  marketId: MARKET_ID,
  offered,
  productIds: ['p1', 'p2'],
});

/** Staff writes of one company as the runtime role; each answers how far it moved the stored catalog revision. */
const staffOf = Effect.fn('MarketRevisionTest.staffOf')(function* staffOf({ db, scope: company }: MerchandiseFixture) {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 1 }),
    merchandiseRelations,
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
  const headRevision = db
    .select({ revision: catalogHeads.revision })
    .from(catalogHeads)
    .where(whereScope(catalogHeads, company))
    .pipe(Effect.map(([head]) => head?.revision ?? 0));
  const moves = Effect.fn('MarketRevisionTest.moves')(function* moves(command: Command, readAt?: number) {
    const before = yield* headRevision;
    const expectedRevision = readAt ?? before;
    const payload = yield* Schema.decodeEffect(MerchandiseCommandPayloadSchema)({ command, expectedRevision });
    const resourceId = randomUUID();
    const tax = { fetched: TEST_FETCHED_TAX, refused: false };
    const result = yield* runtime.transaction((tx) =>
      installOperationalScope(tx, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((scoped) =>
          persistenceService(scoped, { prepared: { actionInvocationId: resourceId, payload, tax }, scope }),
        ),
        Effect.flatMap((services) => services.apply(payload.command, expectedRevision, resourceId)),
      ),
    );
    const after = yield* headRevision;
    expect(result.revision).toBe(after);
    return after - before;
  });
  return { headRevision, moves };
});

const marketRevision = Effect.fn('MarketRevisionTest.marketRevision')(function* marketRevision(
  fixture: MerchandiseFixture,
) {
  const { headRevision, moves } = yield* staffOf(fixture);
  yield* moves({ _tag: 'SyncTaxRates' });
  const opened = yield* headRevision;
  const steps: readonly (readonly [Command, number])[] = [
    [configure, 1],
    [configure, 0],
    [{ ...configure, exchangeRate: '0.05' }, 1],
    [offer(true), 0],
    [offer(false), 1],
    [offer(false), 0],
    // Only p2 is new here: one change of several products is one revision.
    [offers(false), 1],
    [offers(false), 0],
    [offers(true), 1],
    [offers(true), 0],
    [{ _tag: 'RemoveMarket', marketId: MARKET_ID }, 1],
  ];
  for (const [command, expected] of steps) {
    expect(yield* moves(command)).toBe(expected);
  }
  // A product edit opened before all of it names the product's own version and is still accepted.
  const edit: Command = { _tag: 'UpdateProduct', expectedUpdatedAt: at, id: 'p1', patch: { name: 'Nový název' } };
  expect(yield* moves(edit, opened)).toBe(1);
}, Effect.scoped);

const firstRates = Effect.fn('MarketRevisionTest.firstRates')(function* firstRates(fixture: MerchandiseFixture) {
  yield* fixture.db.update(catalogHeads).set({ taxRates: null }).where(whereScope(catalogHeads, fixture.scope));
  const { moves } = yield* staffOf(fixture);
  expect(yield* moves(configure)).toBe(1);
}, Effect.scoped);

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('a real market change moves the catalog revision by one, a repeated command does not', () =>
    withMerchandise(decodeState(catalogInput), marketRevision),
  );
  suite.effect('a market change that also stores the first rates moves it by one', () =>
    withMerchandise(decodeState(catalogInput), firstRates),
  );
});
