import { randomUUID } from 'node:crypto';

import {
  ASSORTMENT_REQUEST_IDENTITY,
  defineDatabaseIdentityEnrollment,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  loadDatabaseIdentityConnections,
} from '@app/core-runtime';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { PublicationDisclosureRequest } from '@app/assortment-contracts/publication-disclosure';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { publicationDisclosureCalls, runPublicationDisclosure } from '../../src/api/publication-disclosure.read.ts';
import type { PublicationDisclosureContext } from '../../src/api/publication-disclosure.read.ts';
import { publicationRulesOver } from '../../src/services/publication-disclosure.service.ts';
import type { PublicationDisclosureServices } from '../../src/services/publication-disclosure.service.ts';
import { guestVisibilityFixture, identityConnectionString } from '../support/guest-visibility-fixture.ts';
import type { GuestVisibilityDatabases, GuestVisibilityFixture } from '../support/guest-visibility-fixture.ts';
import { publicationWorkloadScope } from '../support/publication-disclosure.ts';
import { classificationAnswer, ownerWorld } from '../support/storefront-visibility-owners.ts';
import type { OwnerWorld } from '../support/storefront-visibility-owners.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const databases = Effect.gen(function* publicationDatabases() {
  const connections = yield* loadDatabaseIdentityConnections({
    enrollment: defineDatabaseIdentityEnrollment([]),
    envPath: '/dev/null',
  });
  const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
  const issuer = yield* makeTestPgClient(yield* identityConnectionString(connections, SHELL_GATEWAY_ISSUER_IDENTITY));
  const request = yield* makeTestPgClient(yield* identityConnectionString(connections, ASSORTMENT_REQUEST_IDENTITY));
  const [admin, runtime] = yield* Effect.all(
    [makeTestDatabaseFromClient(adminClient, coreRelations), makeTestDatabaseFromClient(request, coreRelations)],
    { concurrency: 1 },
  );
  const sealed: GuestVisibilityDatabases = { admin, gateway: { admin: adminClient, issuer }, runtime };
  return sealed;
});

/** One real Tenant-scoped transaction of the Assortment request login over the real owner store. */
const ownerTransaction = <A, E, R>(
  fixture: GuestVisibilityFixture,
  body: (services: PublicationDisclosureServices) => Effect.Effect<A, E, R>,
) =>
  fixture
    .asTenantRuntime((scoped) => body({ ...publicationRulesOver(scoped), storefrontClientAdmitted: false }))
    .pipe(Effect.catchTag(['SqlError', 'OperationContextUnavailable'], Effect.die));

/** The read's capabilities around real Tenant-scoped transactions of the Assortment request login. */
const contextOf = (fixture: GuestVisibilityFixture, world: OwnerWorld): PublicationDisclosureContext => {
  const standIn = makeExecutionStandIn(publicationDisclosureCalls, {
    answers: { classification: (request) => classificationAnswer(world, fixture.tenantId, request) },
    operationAt: DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
    services: () => null,
  });
  return {
    call: standIn.call,
    scope: publicationWorkloadScope(fixture.tenantId),
    transaction: (body) =>
      standIn.transaction((_none, facts) => ownerTransaction(fixture, (services) => body(services, facts))),
  };
};

const ask = (fixture: GuestVisibilityFixture, request: PublicationDisclosureRequest, world = ownerWorld()) =>
  runPublicationDisclosure(request, contextOf(fixture, world)).pipe(Effect.map(({ result }) => result));

const scopeOf = ({ legalEntityId, marketId }: GuestVisibilityFixture) => ({
  marketId,
  sellingLegalEntityId: legalEntityId,
});

const productsOf = (
  fixture: GuestVisibilityFixture,
  productIds: readonly string[],
  overrides: { readonly channel?: 'B2B' | 'B2C'; readonly sellers?: readonly GuestVisibilityFixture[] } = {},
  world?: OwnerWorld,
) =>
  ask(
    fixture,
    {
      channel: overrides.channel ?? 'B2C',
      kind: 'products',
      productIds,
      scopes: (overrides.sellers ?? [fixture]).map(scopeOf),
      storefrontApplicationId: fixture.storefrontApplicationId,
    },
    world,
  ).pipe(
    Effect.map((answer) =>
      answer.kind === 'products' ? answer.products.map(({ outcome }) => outcome) : [answer.kind],
    ),
  );

it.live('discloses a Product only where the public rules of every stated seller admit it', () =>
  Effect.scoped(
    Effect.gen(function* disclosesByEverySeller() {
      const sealed = yield* databases;
      const first = guestVisibilityFixture(sealed);
      const second = guestVisibilityFixture(sealed, {
        marketId: first.marketId,
        storefrontApplicationId: first.storefrontApplicationId,
        tenantId: first.tenantId,
      });
      const listed = randomUUID();
      const hidden = randomUUID();
      yield* first.bind({ effect: 'ALLOW' });
      yield* first.bind({ effect: 'DENY', selector: { productId: hidden } });

      expect(yield* productsOf(first, [listed, hidden])).toEqual(['DISCLOSED', 'NOT_DISCLOSED']);
      // The second seller has no rule yet, so an address both sell under is not listed.
      expect(yield* productsOf(first, [listed], { sellers: [first, second] })).toEqual(['NOT_DISCLOSED']);
      yield* second.bind({ effect: 'ALLOW' });
      expect(yield* productsOf(first, [listed, hidden], { sellers: [first, second] })).toEqual([
        'DISCLOSED',
        'NOT_DISCLOSED',
      ]);
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('answers public B2B from the SHARED rules of the B2B Channel alone, never from a Counterparty’s rights', () =>
  Effect.scoped(
    Effect.gen(function* publicB2b() {
      const fixture = guestVisibilityFixture(yield* databases);
      const productId = randomUUID();
      yield* fixture.bind({ effect: 'ALLOW' });
      yield* fixture.bind({ channel: 'B2B', counterpartyId: randomUUID(), effect: 'ALLOW' });

      // Neither the B2C rule nor a right of one Counterparty publishes anything to the public B2B Channel.
      expect(yield* productsOf(fixture, [productId], { channel: 'B2B' })).toEqual(['NOT_DISCLOSED']);
      yield* fixture.bind({ channel: 'B2B', effect: 'ALLOW', selector: { productId } });
      expect(yield* productsOf(fixture, [productId], { channel: 'B2B' })).toEqual(['DISCLOSED']);
      yield* fixture.bind({ counterpartyId: randomUUID(), effect: 'DENY', selector: { productId } });
      expect(yield* productsOf(fixture, [productId])).toEqual(['DISCLOSED']);
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('proves category rules from the Catalog classification and publishes only an admitted category', () =>
  Effect.scoped(
    Effect.gen(function* categoryRules() {
      const fixture = guestVisibilityFixture(yield* databases);
      const productId = randomUUID();
      const [closed, open, other] = [randomUUID(), randomUUID(), randomUUID()];
      const category = (categoryId: string) =>
        ask(fixture, {
          categoryId,
          channel: 'B2C',
          kind: 'category',
          scopes: [scopeOf(fixture)],
          storefrontApplicationId: fixture.storefrontApplicationId,
        }).pipe(Effect.map((answer) => (answer.kind === 'category' ? answer.outcome : answer.kind)));
      yield* fixture.bind({ effect: 'ALLOW' });
      expect(yield* category(other)).toBe('DISCLOSED');
      yield* fixture.bind({ effect: 'DENY', selector: { categoryId: closed } });
      yield* fixture.bind({ effect: 'ALLOW', selector: { categoryId: open } });

      expect([yield* category(open), yield* category(closed), yield* category(other)]).toEqual([
        'DISCLOSED',
        'NOT_DISCLOSED',
        'NOT_DISCLOSED',
      ]);
      const inClosed = ownerWorld({ products: new Map([[productId, [closed]]]) });
      expect(yield* productsOf(fixture, [productId], {}, inClosed)).toEqual(['NOT_DISCLOSED']);
      const inOpen = ownerWorld({ products: new Map([[productId, [open]]]) });
      expect(yield* productsOf(fixture, [productId], {}, inOpen)).toEqual(['DISCLOSED']);
      const unproven = ownerWorld({ classificationProven: false, products: new Map([[productId, [open]]]) });
      expect(yield* productsOf(fixture, [productId], {}, unproven)).toEqual(['INDETERMINATE']);
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('signals a rule written or started since the position it gave', () =>
  Effect.scoped(
    Effect.gen(function* changeSignal() {
      const fixture = guestVisibilityFixture(yield* databases);
      const productId = randomUUID();
      const changes = (since?: Extract<PublicationDisclosureRequest, { kind: 'changes' }>['since']) =>
        ask(fixture, since === undefined ? { kind: 'changes' } : { kind: 'changes', since }).pipe(
          Effect.flatMap((answer) =>
            answer.kind === 'changes' ? Effect.succeed(answer) : Effect.die(new Error(answer.kind)),
          ),
        );
      yield* fixture.bind({ effect: 'ALLOW' });
      const first = yield* changes();
      expect(first.changed).toBe(true);
      expect(first.position.validUntil).toBeUndefined();
      expect((yield* changes(first.position)).changed).toBe(false);

      // A rule that only starts later changes nothing now and bounds how long the position stays valid.
      const startsAt = '2099-01-01T00:00:00.000Z';
      yield* fixture.bind({ effect: 'DENY', effectiveFrom: startsAt, selector: { productId } });
      const second = yield* changes(first.position);
      expect(second.changed).toBe(true);
      expect(second.position.validUntil).toEqual(yield* Schema.decodeEffect(Schema.DateTimeUtcFromString)(startsAt));
      expect(yield* productsOf(fixture, [productId])).toEqual(['DISCLOSED']);
      expect((yield* changes(second.position)).changed).toBe(false);
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('answers what anyone may buy from the SHARED PURCHASE rules alone, never from visibility', () =>
  Effect.scoped(
    Effect.gen(function* publicPurchase() {
      const fixture = guestVisibilityFixture(yield* databases);
      const [productId, blocked, variantId] = [randomUUID(), randomUUID(), randomUUID()];
      const purchase = (asked: string) =>
        ask(fixture, {
          channel: 'B2C',
          kind: 'purchase',
          productId: asked,
          scopes: [scopeOf(fixture)],
          storefrontApplicationId: fixture.storefrontApplicationId,
          variantId,
        }).pipe(Effect.map((answer) => (answer.kind === 'purchase' ? answer.outcome : answer.kind)));
      // Everyone may see it, and nobody has said that anyone may buy it.
      yield* fixture.bind({ effect: 'ALLOW' });
      expect(yield* purchase(productId)).toBe('NOT_ELIGIBLE');
      yield* fixture.bind({ effect: 'ALLOW', purpose: 'PURCHASE' });
      yield* fixture.bind({ effect: 'DENY', purpose: 'PURCHASE', selector: { productId: blocked } });
      yield* fixture.bind({ counterpartyId: randomUUID(), effect: 'DENY', purpose: 'PURCHASE' });
      expect([yield* purchase(productId), yield* purchase(blocked)]).toEqual(['ELIGIBLE', 'NOT_ELIGIBLE']);
      // A rule of the purchase purpose publishes nothing and hides nothing.
      expect(yield* productsOf(fixture, [productId, blocked])).toEqual(['DISCLOSED', 'DISCLOSED']);
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('lets a Variant or Package Option rule decide its own target and leaves every other answer standing', () =>
  Effect.scoped(
    Effect.gen(function* variantRules() {
      const fixture = guestVisibilityFixture(yield* databases);
      const [productId, sold, withdrawn] = [randomUUID(), randomUUID(), randomUUID()];
      const purchase = (variantId: string) =>
        ask(fixture, {
          channel: 'B2C',
          kind: 'purchase',
          productId,
          scopes: [scopeOf(fixture)],
          storefrontApplicationId: fixture.storefrontApplicationId,
          variantId,
        }).pipe(Effect.map((answer) => (answer.kind === 'purchase' ? answer.outcome : answer.kind)));
      yield* fixture.bind({ effect: 'ALLOW' });
      yield* fixture.bind({ effect: 'ALLOW', purpose: 'PURCHASE' });
      yield* fixture.bind({ effect: 'DENY', purpose: 'PURCHASE', selector: { variantId: withdrawn } });
      yield* fixture.bind({ effect: 'DENY', purpose: 'PURCHASE', selector: { packageOptionId: randomUUID() } });
      expect([yield* purchase(sold), yield* purchase(withdrawn)]).toEqual(['ELIGIBLE', 'NOT_ELIGIBLE']);
      expect(yield* productsOf(fixture, [productId])).toEqual(['DISCLOSED']);
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('states nothing for a Tenant whose rules have no generation yet', () =>
  Effect.scoped(
    Effect.gen(function* noGeneration() {
      const fixture = guestVisibilityFixture(yield* databases);
      expect((yield* ask(fixture, { kind: 'changes' })).kind).toBe('indeterminate');
      expect(yield* productsOf(fixture, [randomUUID()])).toEqual(['indeterminate']);
    }),
  ).pipe(withStandInDatabaseClock),
);
