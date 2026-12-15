import { randomUUID } from 'node:crypto';

import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import {
  ASSORTMENT_REQUEST_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  loadDatabaseIdentityConnections,
} from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  AssortmentOrdinaryResolutionInputSchema,
  resolveAssortmentOrdinary,
} from '../../shared/domain/ordinary-resolution.ts';
import { AssortmentGuestPurchaseContextSchema } from '../../shared/domain/decision-contracts.ts';
import type { AssortmentCompleteOrdinaryCandidateSetV1 } from '../../shared/domain/decision-set-query.ts';
import { readAssortmentGuestVisibilityCandidatesV1 } from '../../src/services/guest-visibility-candidates.ts';
import { guestVisibilityFixture, identityConnectionString } from '../support/guest-visibility-fixture.ts';
import type { GuestVisibilityDatabases, GuestVisibilityFixture } from '../support/guest-visibility-fixture.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';

const operationTime = DateTime.makeUnsafe('2030-01-01T00:00:00.000Z');

/** The administrative login and the Assortment request login, with the clients its gateway scope grants need. */
const databases = Effect.gen(function* guestVisibilityDatabases() {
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

const resolve = (set: AssortmentCompleteOrdinaryCandidateSetV1) => {
  const resolution = resolveAssortmentOrdinary(
    Schema.decodeUnknownSync(Schema.toType(AssortmentOrdinaryResolutionInputSchema))({
      candidates: set.candidates,
      completeness: set.completeness,
      decisionPurpose: 'VISIBILITY',
      factCurrentness: set.factCurrentness,
      subject: set.query.subject,
      target: set.query.target,
      tenantId: set.query.tenantId,
      trustedContext: set.query.trustedContext,
    }),
  );
  return resolution.kind === 'RESOLVED' ? resolution.outcome : resolution.kind;
};

const readAt = (fixture: GuestVisibilityFixture, at: DateTime.Utc, productIds: readonly string[]) =>
  Effect.gen(function* readCandidates() {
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
    return yield* fixture.asRuntime((transaction) =>
      readAssortmentGuestVisibilityCandidatesV1(transaction, {
        productRefs: productIds.map(fixture.productRef),
        subject,
        trustedContext: fixture.trustedContext(at),
      }),
    );
  });

const read = (fixture: GuestVisibilityFixture, ...productIds: string[]) => readAt(fixture, operationTime, productIds);

const outcomes = (fixture: GuestVisibilityFixture, ...productIds: string[]) =>
  read(fixture, ...productIds).pipe(Effect.map((sets) => sets.map(resolve)));

it.live('resolves anonymous visibility from the owner routine under the Assortment request login', () =>
  Effect.scoped(
    Effect.gen(function* resolveGuestVisibility() {
      const fixture = guestVisibilityFixture(yield* databases);
      const allowed = randomUUID();
      const denied = randomUUID();

      // A Tenant without any Assortment fact has no fence, so nothing about its set can be proved.
      expect(yield* Effect.flip(read(fixture, allowed))).toMatchObject({
        code: 'assortment_policy_persistence_unavailable',
      });

      // DENY rules that do not apply in this exact Commercial Scope are seen and left out.
      yield* fixture.bind({ channel: 'B2B', effect: 'DENY' });
      yield* fixture.bind({ effect: 'DENY', market: randomUUID() });
      yield* fixture.bind({ effect: 'DENY', storefront: randomUUID() });
      expect(yield* outcomes(fixture, allowed)).toEqual(['MISSING_CONFIGURATION']);

      yield* fixture.bind({ effect: 'ALLOW' });
      yield* fixture.bind({ effect: 'DENY', selector: { productId: denied } });
      expect(yield* outcomes(fixture, allowed, denied)).toEqual(['ELIGIBLE', 'INELIGIBLE']);
      // The applicable rules do not depend on the Product: they are materialized and proved once for the request.
      const [first, second] = yield* read(fixture, allowed, denied);
      expect(second?.candidates).toBe(first?.candidates);
      expect(second?.factCurrentness).toBe(first?.factCurrentness);
      expect(second?.completeness.evidence).toBe(first?.completeness.evidence);
      expect([first?.completeness.scope.target, second?.completeness.scope.target]).toEqual(
        [allowed, denied].map((id) => ({ kind: 'PRODUCT', productRef: fixture.productRef(id) })),
      );
      // The same facts asked about at another instant are the same set.
      const [later] = yield* readAt(fixture, DateTime.add(operationTime, { days: 1 }), [allowed]);
      expect(later?.completeness.evidence.proof).toEqual(first?.completeness.evidence.proof);

      const marketNarrowed = randomUUID();
      const storefrontNarrowed = randomUUID();
      yield* fixture.bind({ effect: 'ALLOW', selector: { productId: marketNarrowed } });
      const marketDeny = yield* fixture.bind({
        effect: 'DENY',
        market: fixture.marketId,
        selector: { productId: marketNarrowed },
      });
      yield* fixture.bind({ effect: 'ALLOW', selector: { productId: storefrontNarrowed } });
      yield* fixture.bind({
        effect: 'DENY',
        selector: { productId: storefrontNarrowed },
        storefront: fixture.storefrontApplicationId,
      });
      expect(yield* outcomes(fixture, marketNarrowed, storefrontNarrowed)).toEqual(['INELIGIBLE', 'INELIGIBLE']);
      yield* marketDeny.end();
      expect(yield* outcomes(fixture, marketNarrowed)).toEqual(['ELIGIBLE']);

      const conflicted = randomUUID();
      yield* fixture.bind({ effect: 'ALLOW', selector: { productId: conflicted } });
      yield* fixture.bind({ effect: 'DENY', selector: { productId: conflicted } });
      expect(yield* outcomes(fixture, conflicted, allowed)).toEqual(['CONFIGURATION_CONFLICT', 'ELIGIBLE']);
    }),
  ),
);

it.live('fails the whole read for any stored scope or selector it cannot compare with certainty', () =>
  Effect.scoped(
    Effect.gen(function* refuseUnrecognisedSpellings() {
      const product = randomUUID();
      const connections = yield* databases;
      yield* Effect.forEach(
        [
          // Each is a DENY that exact matching would silently drop, leaving the broad ALLOW to win.
          { effect: 'DENY', market: 'cz-market' },
          { effect: 'DENY', storefront: 'guest-shop' },
          { channel: 'b2c', effect: 'DENY' },
          { channel: 'retail', effect: 'DENY' },
          { effect: 'DENY', selector: { productId: product, resourceType: 'catalog.product' } },
          { effect: 'DENY', selector: { productId: product.toUpperCase() } },
          { effect: 'DENY', selector: { productId: 'SKU-1' } },
          // Even one that could not apply here: its meaning is unknown.
          { effect: 'ALLOW', market: 'cz-market' },
        ] as const,
        (unrecognised) =>
          Effect.gen(function* refuseOne() {
            const fixture = guestVisibilityFixture(connections);
            yield* fixture.bind({ effect: 'ALLOW' });
            expect(yield* outcomes(fixture, product)).toEqual(['ELIGIBLE']);
            yield* fixture.bind({ ...unrecognised, legacy: true });
            expect(yield* Effect.flip(read(fixture, product))).toMatchObject({
              reason: 'Assortment visibility configuration is not in the canonical scope form',
            });
          }),
        { concurrency: 1, discard: true },
      );
    }),
  ),
);
