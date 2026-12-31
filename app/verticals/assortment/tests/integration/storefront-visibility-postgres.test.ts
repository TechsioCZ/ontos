import { randomUUID } from 'node:crypto';

import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import {
  StorefrontVisibilityProductIdSchema,
  StorefrontVisibilityVariantIdSchema,
} from '@app/assortment-storefront-contracts/storefront-visibility';
import type { StorefrontVisibilityProductId } from '@app/assortment-storefront-contracts/storefront-visibility';
import {
  ASSORTMENT_REQUEST_IDENTITY,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  loadDatabaseIdentityConnections,
} from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { DateTime, Deferred, Effect, Fiber, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { runStorefrontProductListing } from '../../src/api/storefront-product-listing.read.ts';
import { runStorefrontProductVisibility } from '../../src/api/storefront-product-visibility.read.ts';
import { AssortmentGuestPurchaseContextSchema } from '../../shared/domain/decision-contracts.ts';
import { readAssortmentGuestVisibilityCandidatesV1 } from '../../src/services/guest-candidates.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { guestVisibilityFixture, identityConnectionString } from '../support/guest-visibility-fixture.ts';
import type { GuestVisibilityDatabases, GuestVisibilityFixture } from '../support/guest-visibility-fixture.ts';
import { ownerWorld, visibilityContext } from '../support/storefront-visibility-owners.ts';
import type {
  CatalogProductFact,
  OwnerWorld,
  VisibilityContextOptions,
} from '../support/storefront-visibility-owners.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/** The administrative login and the Assortment request login, with the clients its gateway scope grants need. */
const connections = Effect.gen(function* storefrontVisibilityDatabases() {
  const identities = yield* loadDatabaseIdentityConnections({
    enrollment: defineDatabaseIdentityEnrollment([]),
    envPath: '/dev/null',
  });
  const adminClient = yield* makeTestPgClient(identities.admin.connectionString);
  const issuer = yield* makeTestPgClient(yield* identityConnectionString(identities, SHELL_GATEWAY_ISSUER_IDENTITY));
  const request = yield* makeTestPgClient(yield* identityConnectionString(identities, ASSORTMENT_REQUEST_IDENTITY));
  const [admin, runtime] = yield* Effect.all(
    [makeTestDatabaseFromClient(adminClient, coreRelations), makeTestDatabaseFromClient(request, coreRelations)],
    { concurrency: 1 },
  );
  const sealed: GuestVisibilityDatabases = { admin, gateway: { admin: adminClient, issuer }, runtime };
  return sealed;
});

const productId = () => Schema.decodeSync(StorefrontVisibilityProductIdSchema)(randomUUID());

const evidenceRows = (databases: GuestVisibilityDatabases, fixture: GuestVisibilityFixture) =>
  databases.admin
    .execute<{ readonly outcome: string; readonly product: string; readonly sets: string }>(
      sql`select outcome, request_json #>> '{productRef,resourceId}' as product,
            (select string_agg(item ->> 'scope', ',' order by item ->> 'scope')
               from jsonb_array_elements(decision_json #> '{evidence,setCompleteness}') as item) as sets
          from assortment.assortment_decision_evidence
          where tenant_id = ${fixture.tenantId} order by recorded_at`,
      'objects',
    )
    .pipe(Effect.orDie);

const listing = (
  fixture: GuestVisibilityFixture,
  options: VisibilityContextOptions,
  productIds: readonly StorefrontVisibilityProductId[],
) =>
  runStorefrontProductListing({ productIds }, visibilityContext(fixture, options)).pipe(
    Effect.map(({ result }) => result),
  );

const detail = (
  fixture: GuestVisibilityFixture,
  options: VisibilityContextOptions,
  id: StorefrontVisibilityProductId,
) =>
  runStorefrontProductVisibility({ productId: id }, visibilityContext(fixture, options)).pipe(
    Effect.map(({ result }) => result),
  );

const worldOf = (world: OwnerWorld): VisibilityContextOptions => ({ world: () => world });

const refusalOf = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  request.pipe(
    Effect.flip,
    Effect.map((failure) => {
      if (Schema.is(ReadHandlerUnavailable)(failure)) {
        return 'UNAVAILABLE';
      }
      return Schema.is(ReadPermissionDenied)(failure) ? 'DENIED' : failure;
    }),
  );

it.live('discloses only finally revalidated ELIGIBLE Products and records detail outcomes alone', () =>
  Effect.scoped(
    Effect.gen(function* disclosure() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      const [shown, denied, marketDenied, storefrontDenied, conflicted, absent] = [
        productId(),
        productId(),
        productId(),
        productId(),
        productId(),
        productId(),
      ];
      const all = [shown, denied, marketDenied, storefrontDenied, conflicted, absent];
      const options = worldOf(ownerWorld({ products: new Map([[absent, 'ABSENT']]) }));

      // Nothing is visible without an explicit rule: with no applicable one the whole request fails.
      yield* fixture.bind({ effect: 'ALLOW', market: randomUUID() });
      expect(yield* refusalOf(listing(fixture, options, all))).toBe('UNAVAILABLE');
      expect(yield* refusalOf(detail(fixture, options, shown))).toBe('UNAVAILABLE');
      expect(yield* refusalOf(listing(fixture, options, []))).toBe('UNAVAILABLE');

      yield* fixture.bind({ effect: 'ALLOW' });
      // A page without a Product is answered for the same Market, once the request itself is verified.
      expect(yield* listing(fixture, options, [])).toEqual({
        channel: 'B2C',
        disclosableProductIds: [],
        marketId: fixture.marketId,
        outcome: 'EVALUATED',
      });
      yield* fixture.bind({ effect: 'DENY', selector: { productId: denied } });
      yield* fixture.bind({ effect: 'DENY', market: fixture.marketId, selector: { productId: marketDenied } });
      yield* fixture.bind({
        effect: 'DENY',
        selector: { productId: storefrontDenied },
        storefront: fixture.storefrontApplicationId,
      });
      yield* fixture.bind({ effect: 'ALLOW', selector: { productId: conflicted } });
      yield* fixture.bind({ effect: 'DENY', selector: { productId: conflicted } });

      expect(yield* listing(fixture, options, all)).toEqual({
        channel: 'B2C',
        disclosableProductIds: [shown],
        marketId: fixture.marketId,
        outcome: 'EVALUATED',
      });
      expect(yield* evidenceRows(databases, fixture)).toEqual([]);

      expect(yield* detail(fixture, options, shown)).toEqual({
        channel: 'B2C',
        marketId: fixture.marketId,
        outcome: 'DISCLOSABLE',
      });
      // Hidden by rule, hidden by conflict and absent answer identically.
      const hidden = yield* Effect.forEach(
        [denied, marketDenied, storefrontDenied, conflicted, absent],
        (id) => detail(fixture, options, id),
        { concurrency: 1 },
      );
      for (const answer of hidden) {
        expect(answer).toEqual({ outcome: 'NOT_DISCLOSABLE' });
      }
      expect(yield* evidenceRows(databases, fixture)).toEqual([
        { outcome: 'ELIGIBLE', product: shown, sets: 'commerce.assortment.ordinary-candidates' },
        { outcome: 'INELIGIBLE', product: denied, sets: 'commerce.assortment.ordinary-candidates' },
        { outcome: 'INELIGIBLE', product: marketDenied, sets: 'commerce.assortment.ordinary-candidates' },
        { outcome: 'INELIGIBLE', product: storefrontDenied, sets: 'commerce.assortment.ordinary-candidates' },
      ]);
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('applies CATEGORY rules only to a classification Catalog can prove', () =>
  Effect.scoped(
    Effect.gen(function* categories() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      const parent = randomUUID();
      const child = randomUUID();
      const [inChild, outside, unclassifiable] = [productId(), productId(), productId()];
      const world = ownerWorld({
        categoryParents: new Map([[child, parent]]),
        products: new Map<string, CatalogProductFact>([
          [inChild, [child]],
          [unclassifiable, 'UNCLASSIFIABLE'],
        ]),
      });
      yield* fixture.bind({ effect: 'ALLOW' });
      const unfenced = worldOf(ownerWorld({ classificationProven: false }));
      // Without a CATEGORY rule the classification proof is not material; existence still is.
      expect(yield* detail(fixture, unfenced, outside)).toMatchObject({ outcome: 'DISCLOSABLE' });

      yield* fixture.bind({ effect: 'DENY', selector: { categoryId: parent } });
      expect(yield* listing(fixture, worldOf(world), [inChild, outside, unclassifiable])).toMatchObject({
        disclosableProductIds: [outside],
      });
      expect(yield* detail(fixture, worldOf(world), inChild)).toEqual({ outcome: 'NOT_DISCLOSABLE' });
      expect(yield* detail(fixture, worldOf(world), unclassifiable)).toEqual({ outcome: 'NOT_DISCLOSABLE' });
      expect(yield* refusalOf(listing(fixture, unfenced, [outside]))).toBe('UNAVAILABLE');

      // The narrower Category wins over its ancestor, which needs each referenced Category's own chain.
      yield* fixture.bind({ effect: 'ALLOW', selector: { categoryId: child } });
      expect(yield* detail(fixture, worldOf(world), inChild)).toMatchObject({ outcome: 'DISCLOSABLE' });
      const rows = yield* evidenceRows(databases, fixture);
      expect(rows.slice(-2)).toEqual([
        {
          outcome: 'INELIGIBLE',
          product: inChild,
          sets: 'catalog.category-classification,commerce.assortment.ordinary-candidates',
        },
        {
          outcome: 'ELIGIBLE',
          product: inChild,
          sets: 'catalog.category-classification,commerce.assortment.ordinary-candidates',
        },
      ]);
    }),
  ).pipe(withStandInDatabaseClock),
);

/** Everything the ledger holds for one Tenant, as stored. */
const ledger = (databases: GuestVisibilityDatabases, fixture: GuestVisibilityFixture) =>
  databases.admin
    .execute<{ readonly record: string }>(
      sql`select to_jsonb(evidence)::text as record from assortment.assortment_decision_evidence as evidence
          where tenant_id = ${fixture.tenantId} order by recorded_at`,
      'objects',
    )
    .pipe(
      Effect.map((rows) => rows.map(({ record }) => record)),
      Effect.orDie,
    );

it.live('records each distinct set of decision facts once, however often it is requested', () =>
  Effect.scoped(
    Effect.gen(function* boundedEvidence() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      const id = productId();
      const ask = (world: Partial<OwnerWorld> = {}) => detail(fixture, worldOf(ownerWorld(world)), id);
      yield* fixture.bind({ effect: 'ALLOW' });

      // Repeats, one after another and at once, add nothing and change nothing.
      yield* ask();
      const first = yield* ledger(databases, fixture);
      expect(first).toHaveLength(1);
      yield* ask();
      yield* Effect.all([ask(), ask(), ask(), ask()], { concurrency: 'unbounded' });
      expect(yield* ledger(databases, fixture)).toEqual(first);

      // A changed owner proof is a new record beside the old one.
      yield* ask({ marketRevision: 2 });
      const second = yield* ledger(databases, fixture);
      expect(second).toHaveLength(2);
      expect(second.slice(0, 1)).toEqual(first);
      // The original facts again are the original record.
      yield* ask();
      expect(yield* ledger(databases, fixture)).toEqual(second);

      // Any policy change is a new fence generation, so a new record, even when the outcome stays.
      yield* fixture.bind({ channel: 'B2B', effect: 'DENY' });
      expect(yield* ask()).toMatchObject({ outcome: 'DISCLOSABLE' });
      const third = yield* ledger(databases, fixture);
      expect(third).toHaveLength(3);
      expect(third.slice(0, 2)).toEqual(second);

      // A changed outcome is a new record and no earlier one is reinterpreted.
      const deny = yield* fixture.bind({ effect: 'DENY', selector: { productId: id } });
      expect(yield* ask()).toEqual({ outcome: 'NOT_DISCLOSABLE' });
      yield* deny.end();
      expect(yield* ask()).toMatchObject({ outcome: 'DISCLOSABLE' });
      expect((yield* evidenceRows(databases, fixture)).map(({ outcome }) => outcome)).toEqual([
        'ELIGIBLE',
        'ELIGIBLE',
        'ELIGIBLE',
        'INELIGIBLE',
        'ELIGIBLE',
      ]);
      expect((yield* ledger(databases, fixture)).slice(0, 3)).toEqual(third);
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('never blocks a policy writer, however long or often anonymous requests read the policy', () =>
  Effect.scoped(
    Effect.gen(function* writerProgress() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      const id = productId();
      const trustedContext = fixture.trustedContext(DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'));
      const subject = yield* Schema.decodeEffect(AssortmentGuestPurchaseContextSchema)({
        guestEvidence: {
          evidenceRef: {
            moduleId: 'commerce.assortment',
            resourceId: `v1-${'0'.repeat(64)}`,
            resourceType: 'commerce.assortment.guest-browse-context',
            tenantId: fixture.tenantId,
          },
          ownerModuleId: 'commerce.assortment',
        },
        kind: 'GUEST_PURCHASE_CONTEXT',
      });
      /** The proof of the set as the Assortment request login reads it now. */
      const candidates = (transaction: ScopedTransactionExecutor) =>
        readAssortmentGuestVisibilityCandidatesV1(transaction, {
          productRefs: [fixture.productRef(id)],
          subject,
          trustedContext,
        }).pipe(Effect.map(([set]) => set?.completeness.evidence.proof.evidenceRef.resourceId));
      yield* fixture.bind({ effect: 'ALLOW' });

      // A DENY commits while a reading transaction is still open, and that transaction then sees it.
      const read = yield* Deferred.make<boolean>();
      const written = yield* Deferred.make<boolean>();
      const openReader = yield* fixture
        .asRuntime((transaction) =>
          Effect.gen(function* readTwiceAroundAWrite() {
            const before = yield* candidates(transaction);
            yield* Deferred.succeed(read, true);
            yield* Deferred.await(written);
            return [before, yield* candidates(transaction)];
          }),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(read);
      yield* fixture.bind({ effect: 'DENY', selector: { productId: id } });
      yield* Deferred.succeed(written, true);
      const [before, after] = yield* Fiber.join(openReader);
      expect(before).not.toEqual(after);

      // Readers whose transactions overlap without a gap leave the writer room too.
      const looping = yield* Effect.forEach(
        [1, 2, 3, 4],
        () => fixture.asRuntime(candidates).pipe(Effect.forever, Effect.forkChild),
        { concurrency: 'unbounded' },
      );
      yield* Effect.forEach([1, 2, 3, 4, 5], () => fixture.bind({ channel: 'B2B', effect: 'DENY' }), {
        concurrency: 1,
        discard: true,
      });
      yield* Fiber.interruptAll(looping);
      expect(yield* detail(fixture, worldOf(ownerWorld()), id)).toEqual({ outcome: 'NOT_DISCLOSABLE' });
    }),
  ).pipe(withStandInDatabaseClock),
);

// Each change lands after the attempt observed that owner and before the attempt revalidates it.
const ownerChanges = [
  { change: { applicationRevision: 2 }, during: 'classification-observe', field: 'applicationRevision' },
  { change: { marketRevision: 2 }, during: 'classification-observe', field: 'marketRevision' },
  { change: { categoryRevision: 2 }, during: 'classification-verify', field: 'categoryRevision' },
] as const;

/** Owner facts that change once, during the first matching call. */
const changingOnce = ({ change, during }: (typeof ownerChanges)[number]): VisibilityContextOptions => {
  let current = ownerWorld();
  return {
    onCall: (owner, previous) =>
      Effect.sync(() => {
        if (owner === during && previous === 0) {
          current = ownerWorld(change);
        }
      }),
    world: () => current,
  };
};

/** An owner fact that changes again under every attempt. */
const changingAlways = ({ during, field }: (typeof ownerChanges)[number]): VisibilityContextOptions => {
  let revision = 1;
  return {
    onCall: (owner) =>
      Effect.sync(() => {
        if (owner === during) {
          revision += 1;
        }
      }),
    world: () => ownerWorld({ [field]: revision }),
  };
};

const retriesOnce = (
  fixture: GuestVisibilityFixture,
  id: StorefrontVisibilityProductId,
  change: (typeof ownerChanges)[number],
) =>
  Effect.gen(function* oneChange() {
    expect(yield* listing(fixture, changingOnce(change), [id])).toMatchObject({ disclosableProductIds: [id] });
    expect(yield* refusalOf(detail(fixture, changingAlways(change), id))).toBe('UNAVAILABLE');
  });

/** Each revalidation call is answered only once all three are waiting, so asking them in turn would never end. */
const answeringRevalidationTogether = (all: Deferred.Deferred<true>): VisibilityContextOptions => {
  const world = ownerWorld();
  const waiting = new Set<string>();
  return {
    onCall: (owner, previous) => {
      const revalidates = owner === 'classification-verify' || (owner !== 'classification-observe' && previous === 1);
      if (!revalidates) {
        return Effect.void;
      }
      waiting.add(owner);
      return (waiting.size === 3 ? Deferred.succeed(all, true) : Effect.void).pipe(
        Effect.andThen(Deferred.await(all)),
        Effect.asVoid,
      );
    },
    world: () => world,
  };
};

it.live('revalidates its three owner facts at once', () =>
  Effect.scoped(
    Effect.gen(function* concurrentRevalidation() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      const id = productId();
      yield* fixture.bind({ effect: 'ALLOW' });
      const together = answeringRevalidationTogether(yield* Deferred.make<true>());
      expect(yield* listing(fixture, together, [id])).toMatchObject({ disclosableProductIds: [id] });
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('discards an attempt whose proofs changed and publishes nothing it cannot revalidate', () =>
  Effect.scoped(
    Effect.gen(function* concurrentChange() {
      const databases = yield* connections;
      const id = productId();
      const base = ownerWorld();
      const start = () => {
        const fixture = guestVisibilityFixture(databases);
        return fixture.bind({ effect: 'ALLOW' }).pipe(Effect.as(fixture));
      };

      // A DENY nobody saw is committed between the read and the publication: the attempt is discarded.
      const unseen = yield* start();
      const insertedDeny: VisibilityContextOptions = {
        onCall: (owner, previous) =>
          owner === 'classification-verify' && previous === 0
            ? unseen.bind({ effect: 'DENY', selector: { productId: id } }).pipe(Effect.asVoid, Effect.orDie)
            : Effect.void,
        world: () => base,
      };
      expect(yield* detail(unseen, insertedDeny, id)).toEqual({ outcome: 'NOT_DISCLOSABLE' });
      expect(yield* evidenceRows(databases, unseen)).toMatchObject([{ outcome: 'INELIGIBLE' }]);

      // One changed owner fact costs one retry; a fact that keeps changing ends the request.
      const fixture = yield* start();
      yield* Effect.forEach(ownerChanges, (change) => retriesOnce(fixture, id, change), {
        concurrency: 1,
        discard: true,
      });
      expect(yield* evidenceRows(databases, fixture)).toEqual([]);

      // Policy that changes under every attempt exhausts the bounded retry without evidence.
      const churning = yield* start();
      const churn: VisibilityContextOptions = {
        onCall: (owner) =>
          owner === 'classification-verify'
            ? churning.bind({ channel: 'B2B', effect: 'DENY' }).pipe(Effect.asVoid, Effect.orDie)
            : Effect.void,
        world: () => base,
      };
      expect(yield* refusalOf(detail(churning, churn, id))).toBe('UNAVAILABLE');
      expect(yield* evidenceRows(databases, churning)).toEqual([]);
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('answers the public B2B Channel from SHARED rules alone and states who may buy there', () =>
  Effect.scoped(
    Effect.gen(function* publicB2b() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      const [shown, hidden, counterpartyOnly] = [productId(), productId(), productId()];
      const variantId = yield* Schema.decodeEffect(StorefrontVisibilityVariantIdSchema)(randomUUID());
      const stated = ownerWorld({ applicationChannels: ['B2B'], publicChannels: ['B2B'] });
      const ask = (question: Omit<Parameters<typeof runStorefrontProductVisibility>[0], 'channel'>, world = stated) =>
        runStorefrontProductVisibility(
          { ...question, channel: 'B2B' },
          visibilityContext(fixture, worldOf(world)),
        ).pipe(Effect.map(({ result }) => result));

      yield* fixture.bind({ channel: 'B2B', effect: 'ALLOW', selector: { productId: shown } });
      yield* fixture.bind({ channel: 'B2B', effect: 'DENY', selector: { productId: hidden } });
      yield* fixture.bind({
        channel: 'B2B',
        counterpartyId: randomUUID(),
        effect: 'ALLOW',
        selector: { productId: counterpartyOnly },
      });
      const disclosable = { channel: 'B2B', marketId: fixture.marketId, outcome: 'DISCLOSABLE' };
      expect(yield* ask({ productId: shown })).toEqual(disclosable);
      expect(yield* ask({ productId: hidden })).toEqual({ outcome: 'NOT_DISCLOSABLE' });
      expect(yield* ask({ productId: counterpartyOnly })).toEqual({ outcome: 'NOT_DISCLOSABLE' });

      // Seeing an offer is not buying it: a Counterparty's permission to buy answers nobody else.
      const bought = { productId: shown, purchase: { variantId } };
      yield* fixture.bind({
        channel: 'B2B',
        counterpartyId: randomUUID(),
        effect: 'ALLOW',
        purpose: 'PURCHASE',
        selector: { productId: shown },
      });
      expect(yield* ask(bought)).not.toMatchObject({ purchase: 'ELIGIBLE' });
      yield* fixture.bind({ channel: 'B2B', effect: 'ALLOW', purpose: 'PURCHASE', selector: { productId: shown } });
      expect(yield* ask(bought)).toEqual({ ...disclosable, purchase: 'ELIGIBLE' });
      yield* fixture.bind({ channel: 'B2B', effect: 'DENY', purpose: 'PURCHASE', selector: { variantId } });
      expect(yield* ask(bought)).toEqual({ ...disclosable, purchase: 'NOT_ELIGIBLE' });

      // An application that does not state the Channel public shows nothing to anyone.
      for (const publicChannels of [[], ['B2C'] as const]) {
        const unstated = ownerWorld({ applicationChannels: ['B2B', 'B2C'], publicChannels });
        expect(yield* refusalOf(ask({ productId: shown }, unstated))).toBe('DENIED');
      }
      expect(yield* refusalOf(ask({ productId: shown }, ownerWorld({ applicationChannels: ['B2B'] })))).toBe('DENIED');
      expect(yield* evidenceRows(databases, fixture)).toEqual([]);
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('refuses every request whose requester, owners or configuration cannot be verified', () =>
  Effect.scoped(
    Effect.gen(function* refusals() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      const id = productId();
      yield* fixture.bind({ effect: 'ALLOW' });

      const outages = yield* Effect.forEach(
        ['application', 'market', 'classification'] as const,
        (unavailable) => refusalOf(detail(fixture, worldOf(ownerWorld({ unavailable })), id)),
        { concurrency: 1 },
      );
      expect(outages).toEqual(['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE']);

      expect(yield* refusalOf(detail(fixture, worldOf(ownerWorld({ applicationChannels: ['B2B'] })), id))).toBe(
        'DENIED',
      );
      expect(yield* detail(fixture, worldOf(ownerWorld({ marketOutcome: 'MARKET_SELECTION_REQUIRED' })), id)).toEqual({
        outcome: 'MARKET_SELECTION_REQUIRED',
      });
      const closedMarket = worldOf(ownerWorld({ marketOutcome: 'MARKET_NOT_ACTIVE' }));
      for (const page of [[id], []]) {
        expect(yield* listing(fixture, closedMarket, page)).toEqual({ outcome: 'MARKET_UNAVAILABLE' });
      }

      // A relayed person or customer, or a request without a verified Storefront, is never a Guest.
      const context = visibilityContext(fixture, worldOf(ownerWorld()));
      const { trustedStorefrontId: _trustedStorefrontId, ...withoutStorefront } = context.scope;
      for (const scope of [{ ...context.scope, authMethod: 'session' as const }, withoutStorefront]) {
        expect(yield* refusalOf(runStorefrontProductVisibility({ productId: id }, { ...context, scope }))).toBe(
          'DENIED',
        );
      }

      // One stored rule spelled in a way nobody can compare fails everything for the Seller.
      yield* fixture.bind({ effect: 'DENY', legacy: true, market: 'cz-market' });
      expect(yield* refusalOf(listing(fixture, worldOf(ownerWorld()), [id]))).toBe('UNAVAILABLE');
      expect(yield* evidenceRows(databases, fixture)).toEqual([]);
    }),
  ).pipe(withStandInDatabaseClock),
);
