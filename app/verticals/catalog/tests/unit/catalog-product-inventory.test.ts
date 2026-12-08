import {
  CatalogProductInventoryEpochSchema,
  CatalogProductInventoryItemSchema,
  CatalogProductInventoryRequestSchema,
  CatalogProductInventoryResponseSchema,
} from '@app/catalog-selection-contracts/catalog-product-inventory';
import { DateTime, Effect, Option, Schema } from 'effect';
import { ReadHandlerUnavailable, ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { expect, it } from 'effect-rstest';

import {
  catalogProductInventoryRead,
  readCatalogProductInventory,
} from '../../src/api/catalog-product-inventory.read.ts';
import { productDetailRead } from '../../src/api/product-detail.read.ts';
import { catalogProductInventoryUnavailable } from '../../src/persistence/catalog-product-inventory.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const item = (id: string, lifecycle = 'ACTIVE', currentRevision = 1) =>
  Schema.decodeUnknownSync(CatalogProductInventoryItemSchema)({
    currentRevision,
    lifecycle,
    productRef: { moduleId: 'commerce.catalog', resourceId: id, resourceType: 'commerce.catalog.product', tenantId },
  });
const draft = item('22222222-2222-4222-8222-222222222222', 'DRAFT');
const active = item('33333333-3333-4333-8333-333333333333');
const retired = item('44444444-4444-4444-8444-444444444444', 'RETIRED');
const rows = [draft, active, retired];
const request = Schema.decodeUnknownSync(CatalogProductInventoryRequestSchema);

it('preserves exact bigint epochs and rejects malformed, overflowing and lossy values', () => {
  const decode = Schema.decodeUnknownSync(CatalogProductInventoryEpochSchema);
  for (const value of ['0', '9007199254740993', '9223372036854775807']) {
    expect(decode(value)).toBe(value);
  }
  for (const value of ['', '01', '-1', '1.0', 'x', '9223372036854775808', 1]) {
    expect(() => decode(value)).toThrow();
  }
  for (const limit of [0, 101, 1.5]) {
    expect(() => request({ kind: 'root', limit })).toThrow();
  }
});

it.effect('pages after the last emitted UUID, retaining lifecycle and per-page revision observations', () =>
  Effect.gen(function* pagination() {
    const root = yield* readCatalogProductInventory(request({ kind: 'root', limit: 2 }), {
      snapshot: () => Effect.succeed({ epoch: '9007199254740993', items: rows }),
      tenantId,
    });
    expect(root.kind).toBe('page');
    if (root.kind !== 'page' || root.position.kind !== 'more') {
      return yield* Effect.die('Expected first interval');
    }
    expect(root.items.map((row) => row.lifecycle)).toEqual(['DRAFT', 'ACTIVE']);
    expect(root.position.cursor.afterProductId).toBe(rows[1]?.productRef.resourceId);
    expect(root.basis.epochScope).toBe('product_identity_and_lifecycle');
    const next = yield* readCatalogProductInventory(
      { cursor: root.position.cursor, kind: 'after', limit: 2 },
      {
        snapshot: (input) => {
          expect(input.afterProductId).toBe(rows[1]?.productRef.resourceId);
          return Effect.succeed({
            epoch: root.basis.epoch,
            items: [item(retired.productRef.resourceId, 'RETIRED', 7)],
          });
        },
        tenantId,
      },
    );
    expect(next.kind).toBe('page');
    if (next.kind === 'page') {
      expect(next.items[0]?.currentRevision).toBe(7);
      expect(next.position.kind).toBe('suffix_exhausted');
      expect(next.coverage).toBe('identity_lifecycle_interval');
      expect(next.basis.revisionSemantics).toBe('observed_in_page_snapshot');
      expect(Schema.decodeUnknownSync(Schema.toType(CatalogProductInventoryResponseSchema))(next)).toEqual(next);
    }
    return null;
  }),
);

it.effect('restarts ordinary progress on changed population/lifecycle without returning mixed rows', () =>
  Effect.gen(function* changed() {
    const root = yield* readCatalogProductInventory(request({ kind: 'root', limit: 1 }), {
      snapshot: () => Effect.succeed({ epoch: '1', items: rows }),
      tenantId,
    });
    if (root.kind !== 'page' || root.position.kind !== 'more') {
      return yield* Effect.die('Expected continuation');
    }
    const next = yield* readCatalogProductInventory(
      { cursor: root.position.cursor, kind: 'after', limit: 1 },
      { snapshot: () => Effect.succeed({ epoch: '2', items: rows }), tenantId },
    );
    expect(next).toEqual({ basis: { ...root.basis, epoch: '2' }, kind: 'restart', reason: 'inventory_changed' });
    return null;
  }),
);

it.effect('distinguishes empty ROOT from arbitrary empty SUFFIX without whole-inventory evidence', () =>
  Effect.gen(function* emptyIntervals() {
    const services = { snapshot: () => Effect.succeed({ epoch: '0', items: [] }), tenantId };
    const root = yield* readCatalogProductInventory(request({ kind: 'root', limit: 1 }), services);
    if (root.kind !== 'page') {
      return yield* Effect.die('Expected empty root interval');
    }
    const suffix = yield* readCatalogProductInventory(
      request({
        cursor: { afterProductId: retired.productRef.resourceId, basis: root.basis },
        kind: 'after',
        limit: 1,
      }),
      services,
    );
    expect(root.interval).toEqual({ kind: 'root' });
    if (suffix.kind === 'page') {
      expect(suffix.interval).toEqual({ afterProductId: retired.productRef.resourceId, kind: 'after' });
      expect(suffix.position.kind).toBe('suffix_exhausted');
      expect(suffix).not.toHaveProperty('complete');
    }
    return null;
  }),
);

it.effect('refuses a foreign cursor before querying and never turns owner outage into zero', () =>
  Effect.gen(function* refusal() {
    const root = yield* readCatalogProductInventory(request({ kind: 'root', limit: 1 }), {
      snapshot: () => Effect.succeed({ epoch: '0', items: [] }),
      tenantId,
    });
    if (root.kind !== 'page') {
      return yield* Effect.die('Expected root');
    }
    const foreign = request({
      cursor: {
        afterProductId: draft.productRef.resourceId,
        basis: { ...root.basis, tenantId: draft.productRef.resourceId },
      },
      kind: 'after',
      limit: 1,
    });
    const refused = yield* readCatalogProductInventory(foreign, {
      snapshot: () => Effect.die('Foreign cursor must not reach SQL'),
      tenantId,
    }).pipe(Effect.flip);
    expect(Schema.is(ReadPermissionDenied)(refused)).toBe(true);
    const outage = yield* readCatalogProductInventory(request({ kind: 'root', limit: 1 }), {
      snapshot: () => Effect.fail(catalogProductInventoryUnavailable()),
      tenantId,
    }).pipe(Effect.flip);
    expect(Schema.is(ReadHandlerUnavailable)(outage)).toBe(true);
    return null;
  }),
);

const gatewayAt = DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-02T18:00:00Z'));
const principalId = '55555555-5555-4555-8555-555555555555';
const titleWorkload = 'commerce.search.product-title-projection';
const storefrontWorkload = 'commerce.storefront-client';
const searchAppId = 'commerce-search';
const titleJobKey = 'commerce.search.rebuild-product-title-projection-worker';
const carriers = [catalogProductInventoryRead.descriptor, productDetailRead.descriptor];
const denied = 'DENIED';
const allowed = 'ALLOWED';

const gateWith = (keys: readonly string[], kind: 'service' | 'system') =>
  makeAccessDecisionService({
    authorityFor: () => ({
      readCells: () => Effect.die('a machine caller must not read human grants'),
      readConnection: () => Effect.succeedNone,
      readScope: () => Effect.succeedNone,
      readTeamIds: () => Effect.succeed([]),
    }),
    check: { checkBulk: () => Effect.die('a machine caller must not check human grants') },
    decisionLog: { record: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed([]) },
    principalKinds: { readKind: () => Effect.succeed(Option.some(kind)) },
    workloadBindings: {
      readActiveWorkloadKeys: (query) =>
        Effect.succeed(new Set(query.principalId === principalId && query.tenantId === tenantId ? keys : [])),
    },
  });

const titleWorkerScope = (declarationKey: string, entrypointKey: string) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authContextRef: `job:${titleJobKey}:run:1`,
        authMethod: 'system',
        principalId,
        tenantId,
      }),
      correlationId: 'title-projection-worker',
    },
    'c'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: '66666666-6666-4666-8666-666666666666',
      bindingIncarnation: '77777777-7777-4777-8777-777777777777',
      declarationKey,
      entrypointKey,
      jobKey: titleJobKey,
      legalEntityScope: 'forbidden',
      originalOwnerBindingIncarnation: '88888888-8888-4888-8888-888888888888',
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: '99999999-9999-4999-8999-999999999999',
      originalWorkloadKey: titleWorkload,
      runReference: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      schemaVersion: '1',
      sourceAppId: searchAppId,
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workerKey: titleJobKey,
      workerModuleKey: 'commerce.search',
      workloadKey: titleWorkload,
    }),
  );

const storefrontCallerScope = Effect.fn('storefrontCallerScope')(function* storefrontCallerScope() {
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    authContextRef: 'better-auth-api-key:storefront-title',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    principalId,
    tenantId,
  });
  return trustVerifiedGatewayPrincipalContext(
    { ...principal, correlationId: 'storefront-title' },
    'c'.repeat(64),
    undefined,
    { appId: searchAppId, buildMarker: 'caller-build', principalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
  );
});

it('keeps the human access declarations and admits only the registered title projection workload', () => {
  expect(catalogProductInventoryRead.descriptor.legalEntityScope).toBe('forbidden');
  expect(catalogProductInventoryRead.descriptor.entrypoint.authorization.kind).toBe('protected');
  expect(catalogProductInventoryRead.descriptor.accessDeclaration).toEqual({
    key: 'commerce.catalog.catalog-product-inventory.read',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'catalog-product-inventory', level: 'basic' },
    risk: 'sensitive',
    selectors: [],
  });
  expect(productDetailRead.descriptor.accessDeclaration).toEqual({
    key: 'commerce.catalog.product-detail.read',
    kind: 'read',
    modes: ['run'],
    placement: { group: 'product', level: 'basic' },
    risk: 'routine',
    selectors: [],
  });
  expect(catalogProductInventoryRead.descriptor.accessWorkload).toEqual({
    reason: 'The registered Commerce Search title projection enumerates the current Catalog Product inventory',
    workloads: [titleWorkload],
  });
  expect(productDetailRead.descriptor.accessWorkload).toEqual({
    reason: 'The registered Commerce Search title projection reads the current Catalog Product translation',
    workloads: [titleWorkload],
  });
  for (const carrier of carriers) {
    expect(carrier.accessActor).toBeUndefined();
  }
});

it.effect(
  'admits the bound title worker and refuses an unbound worker and the per-request Commerce Search caller',
  () =>
    Effect.gen(function* machineCallers() {
      const storefrontScope = yield* storefrontCallerScope();
      const decisions = yield* Effect.all(
        carriers.flatMap((carrier) => {
          const declarationKey = carrier.accessDeclaration?.key ?? '';
          const decide = (scope: typeof storefrontScope, gate: ReturnType<typeof gateWith>) =>
            gate.decide({ carrier, legalEntityScope: carrier.legalEntityScope, now: gatewayAt, scope });
          const workerScope = titleWorkerScope(declarationKey, carrier.entrypoint.entrypointKey);
          return [
            decide(workerScope, gateWith([titleWorkload], 'system')),
            decide(workerScope, gateWith([], 'system')),
            decide(storefrontScope, gateWith([storefrontWorkload], 'service')),
          ];
        }),
      );
      const titleWorkerAdmission = [allowed, 'allow.workload'];
      const unboundWorkerRefusal = [denied, 'deny.workload_unbound'];
      const searchCallerRefusal = [denied, 'deny.actor_forbidden'];
      expect(decisions.map(({ outcome, reasons }) => [outcome, ...reasons.map(({ code }) => code)])).toEqual([
        titleWorkerAdmission,
        unboundWorkerRefusal,
        searchCallerRefusal,
        titleWorkerAdmission,
        unboundWorkerRefusal,
        searchCallerRefusal,
      ]);
    }),
);
