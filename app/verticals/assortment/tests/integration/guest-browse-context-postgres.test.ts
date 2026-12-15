import { randomUUID } from 'node:crypto';

import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { sql } from 'drizzle-orm';
import {
  ASSORTMENT_REQUEST_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  loadDatabaseIdentityConnections,
} from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  AssortmentGuestBrowseFactsSchema,
  issueAssortmentGuestBrowseContext,
} from '../../src/services/guest-browse-context.repository.ts';
import type { AssortmentGuestBrowseFacts } from '../../src/services/guest-browse-context.repository.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { guestVisibilityFixture, identityConnectionString } from '../support/guest-visibility-fixture.ts';
import type { GuestVisibilityDatabases, GuestVisibilityFixture } from '../support/guest-visibility-fixture.ts';

/** The administrative login and the Assortment request login, with the clients its gateway scope grants need. */
const guestVisibilityDatabases = Effect.gen(function* guestVisibilityDatabases() {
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

const factsOf = Schema.decodeSync(AssortmentGuestBrowseFactsSchema);
const facts = factsOf({
  channelResourceId: 'B2C',
  marketAssociationRevision: 2,
  marketDefinitionRevisionResourceId: randomUUID(),
  marketOwnerRevision: 'market-eligibility:v1:7',
  marketResourceId: randomUUID(),
  storefrontAppId: 'guest-shop',
  storefrontOwnerRevision: 'storefront-application:guest-shop:r3:g7',
  storefrontResourceId: randomUUID(),
});

const issue = (fixture: GuestVisibilityFixture, context: AssortmentGuestBrowseFacts) =>
  fixture.asRuntime((transaction) => issueAssortmentGuestBrowseContext(transaction, context));

it.live('issues one immutable context per verified fact set, isolated by Tenant and Seller', () =>
  Effect.scoped(
    Effect.gen(function* guestBrowseContexts() {
      const databases = yield* guestVisibilityDatabases;
      const { admin, runtime } = databases;
      const fixture = guestVisibilityFixture(databases);
      const otherSeller = guestVisibilityFixture(databases);
      const stored = (tenantId: string) =>
        admin
          .execute<{ readonly contexts: number }>(
            sql`select count(*)::integer as contexts from assortment.assortment_guest_browse_contexts where tenant_id = ${tenantId}`,
            'objects',
          )
          .pipe(Effect.map(([row]) => row?.contexts));

      const first = yield* issue(fixture, facts);
      expect(first.resourceType).toBe('commerce.assortment.guest-browse-context');
      expect(yield* issue(fixture, facts)).toEqual(first);
      expect(yield* stored(fixture.tenantId)).toBe(1);

      // Any changed owner fact is another context; the first one stays as it was issued.
      const revised = yield* issue(
        fixture,
        factsOf({ ...facts, storefrontOwnerRevision: 'storefront-application:guest-shop:r4:g8' }),
      );
      expect(revised.resourceId).not.toBe(first.resourceId);
      expect(yield* stored(fixture.tenantId)).toBe(2);

      // The same facts under another Tenant and Seller name another context.
      expect((yield* issue(otherSeller, facts)).resourceId).not.toBe(first.resourceId);
      expect(yield* stored(fixture.tenantId)).toBe(2);

      const mutation = yield* admin
        .execute(
          sql`update assortment.assortment_guest_browse_contexts set market_owner_revision = 'changed' where tenant_id = ${fixture.tenantId}`,
          'objects',
        )
        .pipe(Effect.flip);
      expect(mutation).toBeDefined();
      const runtimeRead = yield* runtime
        .execute(sql`select * from assortment.assortment_guest_browse_contexts`, 'objects')
        .pipe(Effect.flip);
      expect(runtimeRead).toBeDefined();
    }),
  ),
);
