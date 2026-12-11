import {
  ReadPermissionDenied,
  TrustedPrincipalContextSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import {
  CurrentStorefrontApplicationRequestSchema,
  StorefrontApplicationIdSchema,
} from '@app/storefront-registry-contracts';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { StorefrontApplicationRecordIdSchema } from '../../shared/apis/list-storefront-applications.ts';
import { storefrontApplicationResourceDescriptor } from '../../shared/resources/storefront-application.ts';
import { listStorefrontApplicationsRead } from '../../src/api/list-storefront-applications.read.ts';
import { storefrontApplicationStaffIndexEntry } from '../../src/services/storefront-application-staff-index.service.ts';
import { currentStorefrontApplicationRead } from '../../src/api/current-storefront-application.read.ts';
import { storefrontRegistryManifest } from '../../vertical.manifest.ts';
import { storefrontRegistryRegistration } from '../../vertical.registration.ts';

const moduleId = storefrontRegistryManifest.module.id;

/** The staff search registrations exactly as the deployment contract publishes them. */
const registrations = projectOntosStaffSearchRegistrations(storefrontRegistryManifest) ?? [];

/*
 * F-3/F-4/F-8: a Storefront application is a Tenant record without a legal entity, listed under the staff LIST read
 * `commerce.storefront-registry.storefront-application.list` (`optional` company scope, no row selector), so the unit
 * is indexed. The governed exact lookup by app id stays proven below against the real Read lifecycle.
 */
describe('Storefront Registry staff search registration', () => {
  it('declares every resource type of the module, so no unit is adopted by omission', () => {
    const declared = storefrontRegistryManifest.publicSurface.resourceTypes.map(({ key }) => key);
    const registered = registrations.map(({ unit }) => unit.resourceType);
    expect(registered).toEqual(declared);
    expect(registered).toEqual([storefrontApplicationResourceDescriptor.key]);
  });

  it('indexes the Storefront application under its staff LIST read', () => {
    const [registration] = registrations;
    expect(registration?.unit).toEqual({
      moduleId,
      resourceType: storefrontApplicationResourceDescriptor.key,
      writerModuleKey: moduleId,
    });
    expect(listStorefrontApplicationsRead.descriptor.accessKind).toBe('list');
    expect(registration?.declaration.legalEntityScope).toBe(listStorefrontApplicationsRead.descriptor.legalEntityScope);
    expect(registration?.listRead?.accessDeclaration.key).toBe(
      'commerce.storefront-registry.storefront-application.list',
    );
    expect(registration === undefined ? undefined : admitCoreSearchStaffRegistration(registration)).toEqual({
      kind: 'indexed',
    });
  });

  it('indexes what the application list shows, versioned by the current revision', () => {
    const shown = { display: true, match: true };
    const storefrontApplicationId = Schema.decodeSync(StorefrontApplicationRecordIdSchema)(
      '6f9619ff-8b86-4011-b42d-00c04fc964ff',
    );
    const storefrontAppId = Schema.decodeSync(StorefrontApplicationIdSchema)('shop-cz');
    expect(
      storefrontApplicationStaffIndexEntry({
        allowedChannels: ['B2B', 'B2C'],
        lifecycle: 'ACTIVE',
        storefrontAppId,
        storefrontApplicationId,
        version: '2',
      }),
    ).toStrictEqual({
      fields: {
        allowedChannels: { grants: shown, value: 'B2B B2C' },
        lifecycle: { grants: shown, value: 'ACTIVE' },
        storefrontAppId: { grants: shown, value: 'shop-cz' },
      },
      listAccess: { recordKey: storefrontApplicationId },
      resourceId: storefrontApplicationId,
      title: 'shop-cz',
      version: '2',
    });
  });
});

const tenantId = '11111111-1111-4111-8111-111111111111';
const compositionRevision = 'a'.repeat(64);
const at = '2026-09-22T10:00:00.000Z';
const storefrontAppId = 'shop-cz';
const staff = trustVerifiedGatewayPrincipalContext(
  Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '22222222-2222-4222-8222-222222222222',
    authContextRef: 'session:storefront-application-exact-lookup',
    authMethod: 'session',
    principalId: '33333333-3333-4333-8333-333333333333',
    tenantId,
  }),
  compositionRevision,
);
const current = {
  allowedChannels: ['B2C', 'B2B'],
  allowedOrigins: [],
  effectiveFrom: '2026-09-01T00:00:00.000Z',
  effectiveTo: null,
  generation: 4,
  lifecycle: 'ACTIVE',
  observedAt: '2026-09-22T09:59:59.000Z',
  revision: 2,
  storefrontApplicationId: 'cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd',
};
const request = Schema.decodeSync(CurrentStorefrontApplicationRequestSchema)({
  effectiveAt: at,
  requestedChannel: 'B2C',
  storefrontAppId,
  tenantId,
});

/** One direct staff call of the exact lookup through the real Read lifecycle and access gate. */
const lookUp = Effect.fn('StorefrontApplicationExactLookupTest.lookUp')(function* lookUp(access: 'allowed' | 'denied') {
  const harness = yield* makeReadTestHarness({
    access,
    compositionRevision,
    executeOwnerQuery: ({ sql }) => {
      expect(sql).toContain('read_current_storefront_application');
      return Effect.succeed([{ payload: { _tag: 'found', current } }]);
    },
    operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(at)),
    ownerAuthorizationDecision: 'allowed',
    ownerRegistration: storefrontRegistryRegistration,
    scope: { ...staff, correlationId: 'storefront-application-exact-lookup' },
  });
  const result = yield* harness.runtime
    .runRead({
      input: request,
      principal: staff,
      registration: currentStorefrontApplicationRead,
      transport: { correlationId: 'storefront-application-exact-lookup' },
    })
    .pipe(Effect.result);
  return { ownerQueries: harness.snapshot().ownerQueries.length, result };
});

it.layer(NodeCrypto.layer)('Storefront application exact lookup', (suite) => {
  suite.effect('returns the current application to a direct staff caller holding the read-current grant', () =>
    Effect.gen(function* authorizedLookup() {
      const { ownerQueries, result } = yield* lookUp('allowed');
      expect(ownerQueries).toBe(1);
      expect(Result.isSuccess(result)).toBe(true);
      expect(Result.getOrUndefined(result)).toMatchObject({
        allowedChannels: current.allowedChannels,
        lifecycle: 'ACTIVE',
        outcome: 'CURRENT',
        storefrontAppId,
        tenantId,
      });
    }),
  );

  suite.effect('refuses a direct staff caller the gate denies the grant, before any owner query', () =>
    Effect.gen(function* deniedLookup() {
      const { ownerQueries, result } = yield* lookUp('denied');
      expect(ownerQueries).toBe(0);
      expect(Result.isFailure(result) && Schema.is(ReadPermissionDenied)(result.failure)).toBe(true);
    }),
  );
});
