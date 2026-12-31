import { randomUUID } from 'node:crypto';

import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { StorefrontPurchaseEligibilityRequestSchema } from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import type { StorefrontPurchaseEligibilityRequest } from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import {
  ASSORTMENT_REQUEST_IDENTITY,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  loadDatabaseIdentityConnections,
} from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { runStorefrontPurchaseEligibility } from '../../src/api/storefront-purchase-eligibility.read.ts';
import { guestVisibilityFixture, identityConnectionString } from '../support/guest-visibility-fixture.ts';
import type { GuestVisibilityDatabases, GuestVisibilityFixture } from '../support/guest-visibility-fixture.ts';
import { ownerWorld, purchaseContext } from '../support/storefront-visibility-owners.ts';
import type { OwnerWorld, VisibilityContextOptions } from '../support/storefront-visibility-owners.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/** The administrative login and the Assortment request login, with the clients its gateway scope grants need. */
const connections = Effect.gen(function* storefrontPurchaseDatabases() {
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

/** One exact Selection, Unit and Quantity of the fixture's Tenant. */
const questionOf = (
  fixture: GuestVisibilityFixture,
  ids: Readonly<{ productId: string; variantId: string }>,
  packageDefinitionId?: string,
) => {
  const ref = (resourceType: string, resourceId: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType,
    tenantId: fixture.tenantId,
  });
  const selection = {
    productRef: ref('commerce.catalog.product', ids.productId),
    variantRef: ref('commerce.catalog.variant', ids.variantId),
  };
  const definition =
    packageDefinitionId === undefined ? undefined : ref('commerce.catalog.package-definition', packageDefinitionId);
  return Schema.decodeUnknownSync(StorefrontPurchaseEligibilityRequestSchema)({
    items: [
      {
        amount: '2',
        selection:
          definition === undefined
            ? selection
            : {
                ...selection,
                packageOption: { contentRevision: { resourceRef: definition, revision: 1 }, optionRef: definition },
              },
        unitRef: ref('commerce.catalog.product-unit', randomUUID()),
      },
    ],
    marketId: fixture.marketId,
  });
};

const subject = () => ({ productId: randomUUID(), variantId: randomUUID() });

const ask = (
  fixture: GuestVisibilityFixture,
  options: VisibilityContextOptions,
  question: StorefrontPurchaseEligibilityRequest,
) =>
  runStorefrontPurchaseEligibility(question, purchaseContext(fixture, options)).pipe(
    Effect.map(({ result }) => result.answers),
  );

/** The answer to a question about one item. */
const askOne = (...asked: Parameters<typeof ask>) => ask(...asked).pipe(Effect.map(([answer]) => answer));

const worldOf = (world: OwnerWorld): VisibilityContextOptions => ({ world: () => world });
const current = worldOf(ownerWorld());

const evidenceRows = (databases: GuestVisibilityDatabases, fixture: GuestVisibilityFixture) =>
  databases.admin
    .execute<{ readonly id: string; readonly outcome: string }>(
      sql`select decision_evidence_id::text as id, outcome from assortment.assortment_decision_evidence
          where tenant_id = ${fixture.tenantId} and request_json ->> 'decisionPurpose' = 'PURCHASE'
          order by recorded_at`,
      'objects',
    )
    .pipe(Effect.orDie);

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

const UNDECIDED = { outcome: 'INDETERMINATE' } as const;
const UNAVAILABLE = { outcome: 'UNAVAILABLE' } as const;

it.live('makes nothing purchasable until an owner publishes a PURCHASE rule, and records only decisions', () =>
  Effect.scoped(
    Effect.gen(function* defaultClosed() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      const bought = subject();
      const question = questionOf(fixture, bought);

      // With no configuration at all nothing can even be proved, so the request fails whole.
      expect(yield* refusalOf(askOne(fixture, current, question))).toBe('UNAVAILABLE');
      // A VISIBILITY rule only: showing a Product permits no purchase.
      yield* fixture.bind({ effect: 'ALLOW' });
      expect(yield* askOne(fixture, current, question)).toEqual(UNDECIDED);
      // A PURCHASE rule of another Market, Storefront, Product or Variant says nothing about this Selection.
      yield* fixture.bind({ effect: 'ALLOW', market: randomUUID(), purpose: 'PURCHASE' });
      yield* fixture.bind({ effect: 'ALLOW', purpose: 'PURCHASE', storefront: randomUUID() });
      expect(yield* askOne(fixture, current, question)).toEqual(UNDECIDED);
      yield* fixture.bind({ effect: 'ALLOW', purpose: 'PURCHASE', selector: { productId: randomUUID() } });
      yield* fixture.bind({ effect: 'ALLOW', purpose: 'PURCHASE', selector: { variantId: randomUUID() } });
      expect(yield* askOne(fixture, current, question)).toEqual(UNDECIDED);
      expect(yield* evidenceRows(databases, fixture)).toEqual([]);

      yield* fixture.bind({ effect: 'ALLOW', purpose: 'PURCHASE', selector: { productId: bought.productId } });
      const eligible = yield* askOne(fixture, current, question);
      expect(eligible).toMatchObject({ outcome: 'ELIGIBLE' });
      const [row] = yield* evidenceRows(databases, fixture);
      expect(eligible).toMatchObject({ decisionEvidenceId: row?.id });
      // The same facts are one record; it is decided again each time.
      expect(yield* askOne(fixture, current, question)).toMatchObject({ decisionEvidenceId: row?.id });

      // This Tenant's rules do not reach another one, whose own configuration has no PURCHASE rule.
      const foreign = guestVisibilityFixture(databases);
      yield* foreign.bind({ effect: 'ALLOW' });
      expect(yield* askOne(foreign, current, questionOf(foreign, bought))).toEqual(UNDECIDED);

      // The narrower Variant DENY wins and is the owner's own refusal.
      const denial = yield* fixture.bind({
        effect: 'DENY',
        purpose: 'PURCHASE',
        selector: { variantId: bought.variantId },
      });
      expect(yield* askOne(fixture, current, question)).toMatchObject({ outcome: 'INELIGIBLE' });
      yield* denial.end();
      expect(yield* askOne(fixture, current, question)).toMatchObject({ outcome: 'ELIGIBLE' });

      // Rules that conflict decide nothing.
      yield* fixture.bind({ effect: 'DENY', purpose: 'PURCHASE', selector: { productId: bought.productId } });
      expect(yield* askOne(fixture, current, question)).toEqual(UNDECIDED);
      expect((yield* evidenceRows(databases, fixture)).map(({ outcome }) => outcome)).toContain('INELIGIBLE');
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('decides only a plain Variant that Catalog states Current, over facts that stay Current', () =>
  Effect.scoped(
    Effect.gen(function* catalogAndCurrentness() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      const bought = subject();
      const question = questionOf(fixture, bought);
      yield* fixture.bind({ effect: 'ALLOW', purpose: 'PURCHASE' });

      expect(yield* askOne(fixture, worldOf(ownerWorld({ meaning: 'SELECTION_NOT_CURRENT' })), question)).toEqual(
        UNDECIDED,
      );
      expect(yield* askOne(fixture, worldOf(ownerWorld({ marketOutcome: 'MARKET_NOT_ACTIVE' })), question)).toEqual(
        UNDECIDED,
      );
      // A Package Option is no plain Variant, whatever the rules say.
      const packaged = questionOf(fixture, bought, randomUUID());
      expect(yield* askOne(fixture, current, packaged)).toEqual(UNDECIDED);
      expect(yield* evidenceRows(databases, fixture)).toEqual([]);

      for (const unavailable of ['application', 'market'] as const) {
        expect(yield* refusalOf(askOne(fixture, worldOf(ownerWorld({ unavailable })), question))).toBe('UNAVAILABLE');
      }
      expect(yield* askOne(fixture, worldOf(ownerWorld({ unavailable: 'meaning' })), question)).toEqual(UNAVAILABLE);
      // A signed-in session is not a storefront's own anonymous request.
      const context = purchaseContext(fixture, current);
      const asPerson = runStorefrontPurchaseEligibility(question, {
        ...context,
        scope: { ...context.scope, authMethod: 'session' },
      });
      expect(yield* refusalOf(asPerson)).toBe('DENIED');

      // A Catalog revision that moves once is decided again; one that keeps moving is never decided.
      let revision = 1;
      const moving = (changes: number): VisibilityContextOptions => ({
        onCall: (owner, previous) =>
          Effect.sync(() => {
            if (owner === 'meaning' && previous > 0 && previous <= changes) {
              revision += 1;
            }
          }),
        world: () => ownerWorld({ meaningRevision: revision }),
      });
      expect(yield* askOne(fixture, moving(1), question)).toMatchObject({ outcome: 'ELIGIBLE' });
      expect(yield* askOne(fixture, moving(10), question)).toEqual(UNAVAILABLE);

      const beforeRefusals = yield* evidenceRows(databases, fixture);
      let meaningCall = 0;
      const changing = (facts: (call: number) => Partial<OwnerWorld>): VisibilityContextOptions => ({
        onCall: (owner, previous) =>
          Effect.sync(() => {
            if (owner === 'meaning') {
              meaningCall = previous;
            }
          }),
        world: () => ownerWorld(facts(meaningCall)),
      });
      const movingId = changing((call) => ({ meaningId: `opaque:${call}` }));
      expect(yield* askOne(fixture, movingId, question)).toEqual(UNAVAILABLE);
      const reordered = changing((call) => ({ meaningSources: call % 2 === 0 ? ['a', 'b'] : ['b', 'a'] }));
      expect(yield* askOne(fixture, reordered, question)).toEqual(UNAVAILABLE);

      for (const invalidCall of [0, 1]) {
        for (const timing of ['future', 'expired'] as const) {
          const invalid = changing((call) =>
            call % 2 === invalidCall
              ? {
                  meaningTimes: (now) =>
                    timing === 'future'
                      ? { assessedAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })) }
                      : {
                          assessedAt: DateTime.formatIso(DateTime.subtract(now, { hours: 2 })),
                          validUntil: DateTime.formatIso(DateTime.subtract(now, { hours: 1 })),
                        },
                }
              : {},
          );
          expect(yield* askOne(fixture, invalid, question)).toEqual(UNAVAILABLE);
        }
      }
      expect(yield* evidenceRows(databases, fixture)).toEqual(beforeRefusals);

      // Distinct live assessments of the same opaque meaning are still one decision.
      const refreshed = changing((call) => ({
        meaningId: 'opaque:stable',
        meaningTimes: (now) => ({
          assessedAt: DateTime.formatIso(call === 0 ? DateTime.subtract(now, { seconds: 1 }) : now),
          validUntil: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
        }),
      }));
      expect(yield* askOne(fixture, refreshed, question)).toMatchObject({ outcome: 'ELIGIBLE' });
      expect(meaningCall).toBe(1);

      // A DENY committed while the owners are asked again is in the answer, not behind it.
      const late: VisibilityContextOptions = {
        onCall: (owner, previous) =>
          owner === 'meaning' && previous === 1
            ? fixture
                .bind({ effect: 'DENY', purpose: 'PURCHASE', selector: { productId: bought.productId } })
                .pipe(Effect.orDie, Effect.asVoid)
            : Effect.void,
        world: () => ownerWorld(),
      };
      expect(yield* askOne(fixture, late, question)).toMatchObject({ outcome: 'INELIGIBLE' });
    }),
  ).pipe(withStandInDatabaseClock),
);

it.live('decides each Selection of a set as it is decided alone, and records it once, whoever records it first', () =>
  Effect.scoped(
    Effect.gen(function* wholeSet() {
      const databases = yield* connections;
      const fixture = guestVisibilityFixture(databases);
      const [allowed, denied, ended, down] = [subject(), subject(), subject(), subject()];
      yield* fixture.bind({ effect: 'ALLOW', purpose: 'PURCHASE' });
      yield* fixture.bind({ effect: 'DENY', purpose: 'PURCHASE', selector: { variantId: denied.variantId } });
      const world = worldOf(
        ownerWorld({
          meaningByVariant: new Map([
            [ended.variantId, { meaning: 'SELECTION_NOT_CURRENT' }],
            [down.variantId, { unavailable: 'meaning' }],
          ]),
        }),
      );
      const questions = [allowed, denied, ended, down].map((ids) => questionOf(fixture, ids));
      const setOf = (parts: typeof questions) => ({
        items: parts.flatMap(({ items }) => items),
        marketId: fixture.marketId,
      });

      // Both orders at once, while neither decision has a record yet: neither request may wait for the other forever.
      const asked = Schema.decodeUnknownEffect(Schema.toType(StorefrontPurchaseEligibilityRequestSchema));
      const [together, reversed] = yield* Effect.all(
        [
          ask(fixture, world, yield* asked(setOf(questions))),
          ask(fixture, world, yield* asked(setOf(questions.toReversed()))),
        ],
        { concurrency: 2 },
      );
      expect(together).toMatchObject([{ outcome: 'ELIGIBLE' }, { outcome: 'INELIGIBLE' }, UNDECIDED, UNAVAILABLE]);
      const evidenceOf = (answers: typeof together) =>
        answers.flatMap((answer) => ('decisionEvidenceId' in answer ? [answer.decisionEvidenceId] : []));
      expect(evidenceOf(reversed).toReversed()).toEqual(evidenceOf(together));
      const recorded = yield* evidenceRows(databases, fixture);
      expect(recorded.map(({ id }) => id).toSorted()).toEqual(evidenceOf(together).toSorted());

      // Asked alone, each Selection rests on the same facts, and so on the same record.
      const alone = yield* Effect.forEach(questions, (question) => askOne(fixture, world, question), {
        concurrency: 1,
      });
      expect(alone.map((answer) => ({ ...answer, decidedAt: null }))).toEqual(
        together.map((answer) => ({ ...answer, decidedAt: null })),
      );
      expect(yield* evidenceRows(databases, fixture)).toHaveLength(2);
    }),
  ).pipe(withStandInDatabaseClock),
);
