import { inventoryRegistration } from '../../vertical.registration.ts';
import {
  ReadPermissionDenied,
  allowOwnerAuthorizationOverlay,
  defineDatabaseIdentityEnrollment,
} from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { mapStockSharingEligibilityResolutionDomainError } from '../../api/stock-sharing-eligibility-resolution-read-server.ts';
import {
  StockSharingEligibilityResolutionDomainUnavailableProblemSchema,
  StockSharingEligibilityResolutionRequestSchema,
  StockSharingEligibilityResolutionResponseSchema,
} from '../../shared/apis/stock-sharing-eligibility-resolution.ts';
import {
  StockSharingEligibilityDecisionSchema,
  StockSharingEligibilitySchema,
} from '../../shared/domain/stock-sharing-eligibility.ts';
import type { StockSharingEligibilityPersistence } from '../../shared/domain/stock-sharing-eligibility.ts';
import { StockSharingEligibilityUnavailable } from '../../shared/domain/stock-sharing-eligibility-unavailable.ts';
import { stockSharingEligibilityResolutionRead } from '../../src/api/stock-sharing-eligibility-resolution.read.ts';
import { makeStockSharingEligibilityEvaluator } from '../../src/services/stock-sharing-eligibility-service.ts';
import {
  runReadOwnerSteps,
  getReadPermissionTargetResolver,
} from '../../../../packages/core-runtime/src/reads/definition.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { openModuleEntrypointGateway } from '../../../../packages/core-runtime/tests/support/open-module-entrypoint-gateway.ts';
import { makeTestBoundAccessGate } from '../../../../packages/core-runtime/src/testing/access-gate.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const positionId = '33333333-3333-4333-8333-333333333333';
const configurationId = '44444444-4444-4444-8444-444444444444';
const relationId = '55555555-5555-4555-8555-555555555555';
const observedAt = '2026-09-25T10:00:00.000Z';
const commerceContextEvidenceRef = 'commerce-owner:context:current:1';
const installAndReadScopeSql =
  "select current_user::text as role, set_config('ontos.tenant_id', $1, true) as tenant_id, set_config('ontos.legal_entity_id', $2, true) as legal_entity_id";
const scope = {
  authBindingId: '66666666-6666-4666-8666-666666666666',
  authContextRef: 'better-auth-session:stock-sharing-resolution-test',
  authMethod: 'session' as const,
  correlationId: 'stock-sharing-resolution-test',
  legalEntityId,
  principalId: '77777777-7777-4777-8777-777777777777',
  tenantId,
};
const principal = {
  authBindingId: scope.authBindingId,
  authContextRef: scope.authContextRef,
  authMethod: scope.authMethod,
  legalEntityId,
  principalId: scope.principalId,
  tenantId,
};
const positionRef = {
  moduleId: 'commerce.inventory',
  resourceId: positionId,
  resourceType: 'commerce.inventory.stock-position',
  tenantId,
} as const;
const sharingScope = {
  customerConfigurationId: 'customer-configuration-primary',
  ownerConfigurationRef: {
    moduleId: 'commerce.inventory',
    resourceId: configurationId,
    resourceType: 'commerce.inventory.inventory-backend-configuration',
    tenantId,
  },
  positionRef,
} as const;
const request = Schema.decodeUnknownSync(StockSharingEligibilityResolutionRequestSchema)({
  commerceContextEvidence: {
    channel: 'B2C',
    commerceMarketRef: {
      moduleId: 'commerce.market-catalog',
      resourceId: 'market-cz',
      resourceType: 'commerce.market-catalog.market',
      tenantId,
    },
    customerConfigurationId: 'customer-configuration-primary',
    evidenceRef: commerceContextEvidenceRef,
    observedAt,
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
    status: 'CURRENT_OWNER_VERIFIED',
    storefrontRef: { appId: 'storefront-primary', tenantId },
    tenantId,
  },
  scopes: [sharingScope],
});
const decision = Schema.decodeUnknownSync(StockSharingEligibilityDecisionSchema)({
  applicableRelationRefs: [
    {
      moduleId: 'commerce.inventory',
      resourceId: relationId,
      resourceType: 'commerce.inventory.stock-sharing-eligibility',
      tenantId,
    },
  ],
  contextEvidenceRef: commerceContextEvidenceRef,
  outcome: 'ELIGIBLE',
  positionRef,
  rule: 'POSITIVE_CURRENT_RELATION_UNION',
});
const relation = Schema.decodeUnknownSync(StockSharingEligibilitySchema)({
  commerceValidation: {
    evidenceRef: 'commerce-owner:relation-validation:1',
    observedAt,
    verification: 'OWNER_VERIFIED_CURRENT',
  },
  effectivePeriod: { from: observedAt, to: null },
  lifecycle: 'CURRENT',
  ref: decision.applicableRelationRefs[0],
  revision: 1,
  scope: sharingScope,
  subject: {
    channel: 'B2C',
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
  },
});
const unusedPersistenceOperation = () => Effect.die('Unused Stock Sharing Eligibility persistence operation');
const evaluationPersistence: StockSharingEligibilityPersistence = {
  findByRef: unusedPersistenceOperation,
  insertCurrent: unusedPersistenceOperation,
  listCurrent: () => Effect.succeed([relation]),
  readHistory: unusedPersistenceOperation,
  saveRevision: unusedPersistenceOperation,
};

it('declares an exact Position-scoped governed Read with typed decision output', () => {
  // The one gate decides the read's own scope-wide capability (O62); the read carries no legacy
  // permission target and no positional target resolver any more.
  expect(stockSharingEligibilityResolutionRead.descriptor.accessDeclaration).toMatchObject({
    key: 'commerce.inventory.stock-sharing-eligibility.resolve',
    kind: 'read',
    selectors: [],
  });
  expect(Object.keys(stockSharingEligibilityResolutionRead.descriptor)).not.toContain('permissionTarget');
  expect(getReadPermissionTargetResolver(stockSharingEligibilityResolutionRead)).toBeUndefined();
  expect(stockSharingEligibilityResolutionRead.descriptor.legalEntityScope).toBe('required');
  expect(stockSharingEligibilityResolutionRead.descriptor.evidencePolicy.captureMode).toBe('metadata_only');

  expect(
    Schema.is(StockSharingEligibilityResolutionResponseSchema)({ answers: [{ decision, outcome: 'ELIGIBLE' }] }),
  ).toBe(true);
});

it('refuses a Position from another Tenant in the declared request contract', () => {
  // Negative control for the guard the removed target resolver used to enforce by emptying its Tenant:
  // the payload schema refuses a Position and Inventory Backend configuration of two Tenants (O62 risk 4),
  // and the handler additionally answers POSITION_SCOPE_MISMATCH for a mismatch it still sees.
  expect(() =>
    Schema.decodeUnknownSync(StockSharingEligibilityResolutionRequestSchema)({
      ...request,
      scopes: [{ ...sharingScope, positionRef: { ...positionRef, tenantId: '99999999-9999-4999-8999-999999999999' } }],
    }),
  ).toThrow(Schema.SchemaError);
});

it.effect('returns only a proven positive-union decision and records result evidence', () =>
  Effect.gen(function* resolvePositiveUnion() {
    const calls: unknown[] = [];
    const evaluationService = makeStockSharingEligibilityEvaluator(evaluationPersistence);
    const result = yield* runReadOwnerSteps(stockSharingEligibilityResolutionRead, request, {
      readKey: stockSharingEligibilityResolutionRead.descriptor.readKey,
      scope,
      services: {
        evaluate: (input) => {
          calls.push(input);
          return evaluationService.evaluate(input);
        },
      },
    });

    expect(calls).toEqual([{ context: request.commerceContextEvidence, scope: sharingScope }]);
    expect(result).toEqual({
      evidence: { resultCount: 1 },
      result: { answers: [{ decision, outcome: 'ELIGIBLE' }] },
    });
  }),
);

it.effect('fails closed before evaluation when the trusted seller is not the selected Legal Entity', () =>
  Effect.gen(function* rejectCrossLegalEntityContext() {
    let evaluationCalls = 0;
    const evaluationService = makeStockSharingEligibilityEvaluator(evaluationPersistence);
    const crossLegalEntityRequest = yield* Schema.decodeUnknownEffect(StockSharingEligibilityResolutionRequestSchema)({
      ...request,
      commerceContextEvidence: {
        ...request.commerceContextEvidence,
        sellingLegalEntityRef: {
          moduleId: 'core.identity',
          resourceId: '88888888-8888-4888-8888-888888888888',
          resourceType: 'core.identity.legal-entity',
          tenantId,
        },
      },
    });
    const { result } = yield* runReadOwnerSteps(stockSharingEligibilityResolutionRead, crossLegalEntityRequest, {
      readKey: stockSharingEligibilityResolutionRead.descriptor.readKey,
      scope,
      services: {
        evaluate: (input) => {
          evaluationCalls += 1;
          return evaluationService.evaluate(input);
        },
      },
    });

    expect(result).toEqual({ answers: [{ outcome: 'NOT_ESTABLISHED', reasonCode: 'POSITION_SCOPE_MISMATCH' }] });
    expect(evaluationCalls).toBe(0);
  }),
);

it.effect('denies the exact Stock Position before owner services are resolved', () =>
  Effect.gen(function* denyBeforeOwnerResolution() {
    const stages: string[] = [];
    const gate = makeTestBoundAccessGate();
    const database = {
      executor: yield* makeTestDatabase((text, params) => {
        // A session-setting role installs its scope and reads back the connected role in one statement.
        if (text === installAndReadScopeSql) {
          expect(params).toEqual([tenantId, legalEntityId]);
          return Effect.succeed([{ legal_entity_id: legalEntityId, role: 'ontos_runtime', tenant_id: tenantId }]);
        }
        return Effect.succeed([]);
      }),
    };
    const runtime = makeReadRuntime(
      database,
      openModuleEntrypointGateway,
      { resolve: () => Effect.succeed(scope) },
      {
        // The gate is the only authority: the retired target checks are never consulted (O62).
        legalEntities: ({ legalEntityIds }) =>
          Effect.succeed(legalEntityIds.map((key) => ({ decision: 'allowed' as const, key }))),
        modules: ({ moduleIds }) => Effect.succeed(moduleIds.map((key) => ({ decision: 'allowed' as const, key }))),
        ownerPermissions: () => Effect.die('The gate decides; no legacy owner target is checked'),
        resources: () => Effect.die('The gate decides; no legacy resource target is checked'),
        tenants: ({ tenantIds }) => Effect.succeed(tenantIds.map((key) => ({ decision: 'allowed' as const, key }))),
      },
      {
        accessDecision: gate.bound,
        databaseIdentities: defineDatabaseIdentityEnrollment([]),
        onStage: (stage) => {
          stages.push(stage);
        },

        ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
        ownerRegistration: inventoryRegistration,
      },
    );

    const failure = yield* runtime
      .runRead({
        input: request,
        principal,
        registration: stockSharingEligibilityResolutionRead,
        transport: { correlationId: scope.correlationId },
      })
      .pipe(Effect.flip);

    expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
    expect(gate.accessDecision.askedDecisions).toHaveLength(1);
    expect(gate.accessDecision.askedDecisions[0]?.carrier.accessDeclaration?.key).toBe(
      'commerce.inventory.stock-sharing-eligibility.resolve',
    );
    expect(stages).not.toContain('scope_installed');
    expect(stages).not.toContain('handler_executed');
    expect(stages).not.toContain('evidence_persisted');
  }),
);

it.effect('states for each Position why sharing is not established, and fails as a whole only when unavailable', () =>
  Effect.gen(function* rejectPerPosition() {
    const otherPosition = { ...positionRef, resourceId: '99999999-9999-4999-8999-999999999999' };
    const asked = yield* Schema.decodeUnknownEffect(StockSharingEligibilityResolutionRequestSchema)({
      ...request,
      scopes: [{ ...sharingScope, positionRef: otherPosition }, sharingScope],
    });
    const { evaluate } = makeStockSharingEligibilityEvaluator({
      ...evaluationPersistence,
      listCurrent: (scoped) =>
        Effect.succeed(scoped.positionRef.resourceId === positionRef.resourceId ? [relation] : []),
    });
    const context = { readKey: stockSharingEligibilityResolutionRead.descriptor.readKey, scope };
    expect(
      yield* runReadOwnerSteps(stockSharingEligibilityResolutionRead, asked, { ...context, services: { evaluate } }),
    ).toEqual({
      evidence: { resultCount: 1 },
      result: {
        answers: [
          { outcome: 'NOT_ESTABLISHED', reasonCode: 'NO_APPLICABLE_CURRENT_RELATION' },
          { decision, outcome: 'ELIGIBLE' },
        ],
      },
    });
    const unavailable = new StockSharingEligibilityUnavailable({
      code: 'stock_sharing_eligibility_unavailable',
      reason: 'Stock Sharing Eligibility persistence or owner validation is temporarily unavailable',
    });
    const outage = yield* runReadOwnerSteps(stockSharingEligibilityResolutionRead, asked, {
      ...context,
      services: { evaluate: () => Effect.fail(unavailable) },
    }).pipe(Effect.flip);
    expect(Schema.is(StockSharingEligibilityUnavailable)(outage)).toBe(true);
  }),
);

it('maps persistence or owner-proof unavailability to a sanitized typed retryable failure', () => {
  const privateReason = 'private database endpoint detail';
  const failure = new StockSharingEligibilityUnavailable({
    code: 'stock_sharing_eligibility_unavailable',
    reason: 'Stock Sharing Eligibility persistence or owner validation is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { value: privateReason });
  const problem = mapStockSharingEligibilityResolutionDomainError(failure);

  expect(Schema.is(StockSharingEligibilityResolutionDomainUnavailableProblemSchema)(problem)).toBe(true);
  expect(problem).toMatchObject({
    reasonCode: 'stock_sharing_eligibility_unavailable',
    retryable: true,
    status: 503,
  });
  expect(JSON.stringify(problem)).not.toContain(privateReason);
});
