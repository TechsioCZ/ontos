import type { PublicationDisclosureRequest } from '@app/assortment-contracts/publication-disclosure';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  publicationDisclosureCalls,
  publicationDisclosureRead,
  runPublicationDisclosure,
} from '../../src/api/publication-disclosure.read.ts';
import type { PublicationDisclosureContext } from '../../src/api/publication-disclosure.read.ts';
import { publicationSystemScope, publicationWorkloadScope } from '../support/publication-disclosure.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = 'c1000000-0000-4000-8000-000000000000';
const changes: PublicationDisclosureRequest = { kind: 'changes' };

/** The read over an owner store that holds a generation and no rule. */
const contextOf = (scope: OperationalScope, storefrontClientAdmitted = true): PublicationDisclosureContext => {
  const standIn = makeExecutionStandIn(publicationDisclosureCalls, {
    answers: {},
    operationAt: DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
    services: () => ({
      readRules: () =>
        Effect.succeed({
          bindings: [],
          generation: Option.some('c8000000-0000-4000-8000-000000000000'),
          nextBoundary: Option.none(),
        }),
      storefrontClientAdmitted,
    }),
  });
  return { call: standIn.call, scope, transaction: standIn.transaction };
};

const admitted = (scope: OperationalScope, storefrontClientAdmitted = true) =>
  runPublicationDisclosure(changes, contextOf(scope, storefrontClientAdmitted)).pipe(
    Effect.match({ onFailure: ({ _tag }) => _tag, onSuccess: () => 'admitted' as const }),
  );

/** The scope Core builds for a call another module relays for an API client, as a storefront's is. */
const relayed = (appId: string, authMethod: 'api_key' | 'session' = 'api_key') =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...publicationSystemScope(tenantId),
      authBindingId: 'c9000000-0000-4000-8000-000000000000',
      authContextRef: 'better-auth-api-key:storefront',
      authMethod,
    },
    'a'.repeat(64),
    undefined,
    { appId, buildMarker: `${appId}-build`, principalId: publicationSystemScope(tenantId).principalId },
  );

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('admits a person, Availability’s relay and Channel Publication’s enrolled owner-reads worker only', () =>
    Effect.gen(function* publicationAdmission() {
      expect(yield* admitted({ ...publicationSystemScope(tenantId), authMethod: 'session' })).toBe('admitted');
      expect(yield* admitted(publicationWorkloadScope(tenantId))).toBe('admitted');
      // Availability relays the builder's question: the Shell keeps its workload and names the relaying app as source.
      expect(yield* admitted(publicationWorkloadScope(tenantId, { sourceAppId: 'availability' }))).toBe('admitted');
      expect(yield* admitted(relayed('availability'))).toBe('admitted');
      // Merchandise brings the staff member who previews homepage sections, never a storefront client
      expect(yield* admitted(relayed('merchandise', 'session'))).toBe('admitted');
      expect(publicationDisclosureRead.descriptor.accessActor).toMatchObject({
        callers: ['channel-publication', 'availability', 'merchandise'],
        subjectWorkloadCallers: ['channel-publication', 'availability'],
      });
      // a relayed key Core did not select as an enrolled storefront client is no storefront client
      expect(yield* admitted(relayed('availability'), false)).toBe('ReadPermissionDenied');
      for (const refused of [
        relayed('commerce-search'),
        relayed('merchandise'),
        publicationSystemScope(tenantId),
        { ...publicationSystemScope(tenantId), authMethod: 'api_key' as const },
        publicationWorkloadScope(tenantId, { workloadKey: 'commerce.search.catalog-projection' }),
        publicationWorkloadScope(tenantId, { sourceAppId: 'commerce-search' }),
      ]) {
        expect(yield* admitted(refused)).toBe('ReadPermissionDenied');
      }
    }).pipe(withStandInDatabaseClock),
  );
});
