import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import { AccessScopeIdSchema, LegalEntityIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { onlyThroughAvailability } from '../../src/api/availability-relayed-workload.ts';
import { catalogToStockBindingResolutionRead } from '../../src/api/catalog-to-stock-binding-resolution.read.ts';
import { currentRelevantStockPositionSetRead } from '../../src/api/current-relevant-stock-position-set.read.ts';
import { currentStockEvidenceForAvailabilityRead } from '../../src/api/current-stock-evidence-for-availability.read.ts';
import { inventoryBackendConfigurationCurrentRead } from '../../src/api/inventory-backend-configuration-current.read.ts';
import { stockSharingEligibilityResolutionRead } from '../../src/api/stock-sharing-eligibility-resolution.read.ts';

const reads = [
  catalogToStockBindingResolutionRead,
  currentRelevantStockPositionSetRead,
  currentStockEvidenceForAvailabilityRead,
  inventoryBackendConfigurationCurrentRead,
  stockSharingEligibilityResolutionRead,
];

describe("Availability's calls of the Inventory reads", () => {
  it("admit the storefront and publication workloads, and a relayed person only on that person's own Inventory rights", () => {
    for (const { descriptor } of reads) {
      expect(descriptor.accessActor).toMatchObject({
        // Customer Context states the Inventory-qualified context from the Tenant's backend configuration only.
        callers:
          descriptor === inventoryBackendConfigurationCurrentRead.descriptor
            ? ['availability', 'commerce-customer-context']
            : ['availability'],
        subject: 'rights',
        subjectWorkloads: ['commerce.storefront-client', 'commerce.channel-publication.owner-reads'],
      });
      expect(descriptor.accessDeclaration?.key).toMatch(/^commerce\.inventory\./u);
    }
  });
});

const uuid = (prefix: string) => `${prefix}-0000-4000-8000-000000000000`;
const tenantId = uuid('10000000');
const builder = uuid('20000000');
const seller = uuid('30000000');
const ownerReads = 'commerce.channel-publication.owner-reads';
const instant = '2030-01-01T00:00:00.000Z';

type InventoryRead = (typeof reads)[number];

/** The call as an owner trusts it: the builder's registered claim, naming the app the Shell says asks under it. */
const relayedByBuilder = (read: InventoryRead, sourceAppId: string, workloadKey = ownerReads) => {
  const { accessDeclaration, entrypoint, legalEntityScope, schemaVersion } = read.descriptor;
  const company = legalEntityScope === 'required' ? { legalEntityId: seller } : {};
  return trustVerifiedGatewayPrincipalContext(
    {
      authContextRef: `job:commerce.channel-publication.revision-builder:run:${uuid('40000000')}`,
      authMethod: 'system' as const,
      correlationId: 'inventory-availability-relay',
      principalId: builder,
      tenantId,
      ...company,
    },
    'c'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: uuid('50000000'),
      bindingIncarnation: uuid('60000000'),
      declarationKey: accessDeclaration?.key,
      entrypointKey: entrypoint.entrypointKey,
      jobKey: 'commerce.channel-publication.revision-builder',
      legalEntityScope,
      originalOwnerBindingIncarnation: uuid('70000000'),
      originalPrincipalId: builder,
      originalWorkloadBindingIncarnation: uuid('80000000'),
      originalWorkloadKey: workloadKey,
      runReference: uuid('40000000'),
      schemaVersion,
      sourceAppId,
      sourceBuildMarker: `${sourceAppId}-build`,
      sourceMode: 'worker',
      workloadKey,
      ...company,
    }),
  );
};

/** Core's real access gate; only the builder's principal kind, workload binding and tenant scope are scripted. */
const gateOutcome = (
  carrier: Parameters<ReturnType<typeof makeAccessDecisionService>['decide']>[0]['carrier'],
  read: InventoryRead,
  scope: OperationalScope,
) =>
  makeAccessDecisionService({
    authorityFor: () => ({
      readCells: () => Effect.succeed([]),
      readCellsMany: (queries) => Effect.succeed(queries.map(() => [])),
      readCompanyOwnership: () => Effect.succeed(true),
      readConnection: () => Effect.succeedNone,
      readScope: () =>
        Effect.succeed(
          Option.some({
            deadlines: [],
            holderDeadlines: [],
            scope: { _tag: 'TenantContext' as const, tenantId: TenantIdSchema.make(tenantId) },
            scopeId: AccessScopeIdSchema.make(uuid('90000000')),
            tenantId: TenantIdSchema.make(tenantId),
          }),
        ),
      readTeamIds: () => Effect.succeed([]),
    }),
    check: { checkBulk: () => Effect.die('A workload subject must not request human grants') },
    decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) },
    principalKinds: { readKind: () => Effect.succeed(Option.some('service' as const)) },
    workloadBindings: {
      readWorkloadAuthority: () =>
        Effect.succeed({
          activeCompanyIds: new Set([LegalEntityIdSchema.make(seller)]),
          workloadKeys: new Set([ownerReads]),
        }),
    },
  })
    .decide({
      carrier,
      legalEntityScope: read.descriptor.legalEntityScope,
      now: new Date(instant),
      scope,
    })
    .pipe(Effect.map(({ outcome }) => outcome));

/** Whether the guard around each of the five Reads refuses the caller before anything is read. */
const refuses = (scope: OperationalScope) =>
  onlyThroughAvailability(scope, () => Effect.void).pipe(
    Effect.match({ onFailure: Schema.is(ReadPermissionDenied), onSuccess: () => false }),
  );

describe('the publication builder relayed by Availability', () => {
  it.effect('passes Core’s gate on each Inventory read, which refuses it without the declared workload', () =>
    Effect.gen(function* gate() {
      for (const read of reads) {
        const relayed = relayedByBuilder(read, 'availability');
        expect(yield* gateOutcome(read.descriptor, read, relayed)).toBe('ALLOWED');
        const { accessWorkload: _declared, ...undeclared } = read.descriptor;
        expect(yield* gateOutcome(undeclared, read, relayed)).toBe('DENIED');
        expect(
          yield* gateOutcome(read.descriptor, read, relayedByBuilder(read, 'availability', 'commerce.other')),
        ).toBe('DENIED');
      }
    }),
  );

  it.effect('reads no stock under a claim that names another asking app', () =>
    Effect.gen(function* directClaim() {
      for (const read of reads) {
        expect(yield* refuses(relayedByBuilder(read, 'availability'))).toBe(false);
        expect(yield* refuses(relayedByBuilder(read, 'channel-publication'))).toBe(true);
      }
    }),
  );
});
