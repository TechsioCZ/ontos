import {
  ReadPermissionDenied,
  TrustedPrincipalContextSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { admitCoreSearchStaffRegistration } from '@app/core-runtime/search/foundation/contracts';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { storefrontApplicationResourceDescriptor } from '../../shared/resources/storefront-application.ts';
import { currentStorefrontApplicationRead } from '../../src/api/current-storefront-application.read.ts';
import { storefrontRegistryManifest } from '../../vertical.manifest.ts';
import { storefrontRegistryRegistration } from '../../vertical.registration.ts';

const moduleId = storefrontRegistryManifest.module.id;

/** The staff search registrations exactly as the deployment contract publishes them. */
const registrations = projectOntosStaffSearchRegistrations(storefrontRegistryManifest) ?? [];

/*
 * F-3/F-4/F-8: a Storefront application is a Tenant record without a legal entity, read by Read
 * Current Storefront Application under its `optional` company scope. That read is a detail read of
 * one application by its app id: Storefront Registry has no governed LIST read of applications, so
 * the unit binds none and is exact lookup only, never indexed. The governed exact lookup is proven
 * below against the real Read lifecycle.
 */
describe('Storefront Registry staff search registration', () => {
  it('declares every resource type of the module, so no unit is adopted by omission', () => {
    const declared = storefrontRegistryManifest.publicSurface.resourceTypes.map(({ key }) => key);
    const registered = registrations.map(({ unit }) => unit.resourceType);
    expect(registered).toEqual(declared);
    expect(registered).toEqual([storefrontApplicationResourceDescriptor.key]);
  });

  it('keeps the Storefront application exact lookup only: it binds no governed LIST read', () => {
    const [registration] = registrations;
    expect(registration?.unit).toEqual({
      moduleId,
      resourceType: storefrontApplicationResourceDescriptor.key,
      writerModuleKey: moduleId,
    });
    expect(registration?.declaration.legalEntityScope).toBe(
      currentStorefrontApplicationRead.descriptor.legalEntityScope,
    );
    expect(currentStorefrontApplicationRead.descriptor.accessKind).toBe('detail');
    expect(registration?.listRead).toBeUndefined();
    expect(registration === undefined ? undefined : admitCoreSearchStaffRegistration(registration)).toEqual({
      kind: 'exact-lookup-only',
      reason: 'the unit binds no governed list read',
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
