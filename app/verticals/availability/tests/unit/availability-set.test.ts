import { AvailabilitySetRequestSchema } from '@app/availability-contracts/current-availability-values';
import type { AvailabilitySetRequest } from '@app/availability-contracts/current-availability-values';
import { ReadHandlerUnavailable, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Effect, Layer, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { AvailabilityConsumerOwner } from '../../shared/domain/availability-consumer-owner-port.ts';
import { availabilityMaterialOwners } from '../../shared/domain/availability-currentness.ts';
import {
  AvailabilityOwnerEvidenceUnavailable,
  AvailabilityOwnerEvidenceUnverifiable,
} from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilityPurchasingContextOwner } from '../../shared/domain/availability-purchasing-context-owner.ts';
import { AvailabilityStockInputSchema } from '../../shared/domain/availability-source-authority.ts';
import { availabilityConsumerCurrentnessLive } from '../../src/services/availability-consumer-contract.service.ts';
import { openAvailabilitySetRounds } from '../../src/services/availability-set-rounds.ts';
import { availabilitySetService } from '../../src/services/availability-set.service.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';

const seller = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const foreignTenant = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const rawBase = makeCurrentnessInput(['3'], '1');
const baseSubject = {
  ...rawBase.subject,
  purchasingContext: {
    contextVerification: {
      ...rawBase.subject.purchasingContext.contextVerification,
      evidence: {
        ...rawBase.subject.purchasingContext.contextVerification.evidence,
        verifiedScope: {
          ...rawBase.subject.purchasingContext.contextVerification.evidence.verifiedScope,
          legalEntityId: seller,
        },
      },
      request: {
        ...rawBase.subject.purchasingContext.contextVerification.request,
        purchasingContext: {
          ...rawBase.subject.purchasingContext.contextVerification.request.purchasingContext,
          sellingLegalEntityId: seller,
        },
      },
    },
  },
};
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    authContextRef: 'session:test',
    authMethod: 'session',
    legalEntityId: seller,
    principalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    tenantId: baseSubject.selection.productRef.tenantId,
  }),
  correlationId: 'availability-set-test',
};
const contextResolutionRef = baseSubject.purchasingContext.contextVerification.request.purchasingContext.contextRef;
const baseUnitRef = baseSubject.quantity.unitRef;

const selectionWith = (
  productSuffix: number,
  variantSuffix: number,
  tenantId = baseSubject.selection.productRef.tenantId,
) => ({
  ...baseSubject.selection,
  productRef: {
    ...baseSubject.selection.productRef,
    resourceId: `22222222-2222-4222-8222-${String(productSuffix).padStart(12, '0')}`,
    tenantId,
  },
  variantRef: {
    ...baseSubject.selection.variantRef,
    resourceId: `33333333-3333-4333-8333-${String(variantSuffix).padStart(12, '0')}`,
    tenantId,
  },
});
const baseSelection = baseSubject.selection;
const secondSelection = selectionWith(2, 2);
const thirdSelection = selectionWith(3, 3);
const fourthSelection = selectionWith(4, 4);
const foreignSelection = selectionWith(9, 9, foreignTenant);
const foreignUnitRef = {
  ...baseUnitRef,
  resourceId: '44444444-4444-4444-8444-444444444449',
  tenantId: foreignTenant,
};

const setRequest = (items: AvailabilitySetRequest['items']): AvailabilitySetRequest =>
  Schema.decodeUnknownSync(AvailabilitySetRequestSchema)({ contextResolutionRef, items });

const currentnessInputFor = (selection: typeof baseSelection, amounts: readonly string[]) => {
  const input = makeCurrentnessInput(amounts, '1');
  const subject = { ...input.subject, selection };
  const stockInput = Schema.decodeUnknownSync(AvailabilityStockInputSchema)({
    ...input.stockInput,
    positions: input.stockInput.positions.map((entry) => ({
      ...entry,
      binding: { ...entry.binding, catalogSelection: selection },
    })),
  });
  return {
    ...input,
    ownerQualification: { ...input.ownerQualification, stockInput, subject },
    policy: { ...input.policy, subject },
    stockInput,
    subject,
  };
};

const proofFor = (
  evidence: Parameters<typeof AvailabilityConsumerOwner.Service.verify>[0]['evidence'],
  useBoundary: Parameters<typeof AvailabilityConsumerOwner.Service.verify>[0]['useBoundary'],
) => ({
  _tag: 'VALID' as const,
  coherence: 'OWNER_VERIFIED_COHERENT' as const,
  evidence,
  materialEvidence: availabilityMaterialOwners.map((owner) => ({
    businessAt: '2026-10-05T12:00:00.000Z',
    contractRef: `${owner}-contract`,
    evidenceRef: `${owner}-proof`,
    invalidationConditions: ['OWNER_MATERIAL_CHANGE'],
    observedAt: '2026-10-05T12:00:00.000Z',
    owner,
    sourceRevisionRefs: ['R1'],
    validFrom: '2026-10-05T12:00:00.000Z',
  })),
  subject: evidence.subject,
  useBoundary,
});

const ownerWith = (
  readCurrent: typeof AvailabilityConsumerOwner.Service.readCurrent,
): typeof AvailabilityConsumerOwner.Service => ({
  readCurrent,
  resolve: () =>
    Effect.fail(
      new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'unused purchasing context resolution' }),
    ),
  verify: ({ evidence, useBoundary }) => Effect.succeed(proofFor(evidence, useBoundary)),
});

const contextResolver = (resolved: typeof baseSubject.purchasingContext = baseSubject.purchasingContext) => {
  let calls = 0;
  const port: AvailabilityPurchasingContextOwner = {
    attest: () => Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'COMMERCE_PURCHASING_CONTEXT' })),
    resolve: () => {
      calls += 1;
      return Effect.succeed(resolved);
    },
  };
  return { calls: () => calls, port };
};

const run = (
  request: AvailabilitySetRequest,
  purchasingContext: AvailabilityPurchasingContextOwner,
  owner: typeof AvailabilityConsumerOwner.Service,
  executionScope = scope,
) =>
  Effect.gen(function* resolveDecision() {
    const ports = yield* Layer.build(
      availabilityConsumerCurrentnessLive.pipe(Layer.provide(Layer.succeed(AvailabilityConsumerOwner, owner))),
    );
    return yield* availabilitySetService(
      request,
      { purchasingContext, rounds: openAvailabilitySetRounds() },
      executionScope,
    ).pipe(Effect.provideContext(ports));
  });

describe('Availability set service', () => {
  it.effect('answers available, owner-unavailable and foreign items with exact stock and no foreign owner read', () =>
    Effect.gen(function* mixedSet() {
      const seen: string[] = [];
      const unavailableEvidenceSelection = secondSelection;
      const owner = ownerWith(({ subject }) => {
        seen.push(subject.selection.productRef.resourceId);
        if (subject.selection.productRef.resourceId === baseSelection.productRef.resourceId) {
          return Effect.succeed(currentnessInputFor(baseSelection, ['3']));
        }
        if (subject.selection.productRef.resourceId === unavailableEvidenceSelection.productRef.resourceId) {
          return Effect.fail(new AvailabilityOwnerEvidenceUnavailable({ owner: 'INVENTORY' }));
        }
        return Effect.fail(new AvailabilityOwnerEvidenceUnverifiable({ owner: 'CATALOG' }));
      });
      const { calls, port } = contextResolver();
      const response = yield* run(
        setRequest([
          { selection: baseSelection, unitRef: baseUnitRef },
          { selection: unavailableEvidenceSelection, unitRef: baseUnitRef },
          { selection: foreignSelection, unitRef: foreignUnitRef },
        ]),
        port,
        owner,
      );
      expect(calls()).toBe(1);
      expect(seen).toEqual([baseSelection.productRef.resourceId, unavailableEvidenceSelection.productRef.resourceId]);
      expect(seen).not.toContain(foreignSelection.productRef.resourceId);
      expect(response.evaluatedAt).toBe(baseSubject.purchasingContext.contextVerification.request.operationTime);
      expect(response.items[0]).toEqual({
        available: { amount: '3', unitRef: baseUnitRef },
        selection: baseSelection,
        state: 'IN_STOCK',
        unitRef: baseUnitRef,
      });
      expect(response.items[1]).toEqual({
        selection: unavailableEvidenceSelection,
        state: 'UNKNOWN',
        unitRef: baseUnitRef,
      });
      expect(response.items[1]).not.toHaveProperty('available');
      expect(response.items[2]).toEqual({ selection: foreignSelection, state: 'UNKNOWN', unitRef: foreignUnitRef });
      expect(response.items[2]).not.toHaveProperty('available');
    }),
  );
  it.effect('resolves the purchasing context exactly once for three items', () =>
    Effect.gen(function* onceResolved() {
      const owner = ownerWith(({ subject }) => Effect.succeed(currentnessInputFor(subject.selection, ['3'])));
      const { calls, port } = contextResolver();
      const response = yield* run(
        setRequest([
          { selection: baseSelection, unitRef: baseUnitRef },
          { selection: secondSelection, unitRef: baseUnitRef },
          { selection: thirdSelection, unitRef: baseUnitRef },
        ]),
        port,
        owner,
      );
      expect(calls()).toBe(1);
      expect(response.items.map((item) => item.state)).toEqual(['IN_STOCK', 'IN_STOCK', 'IN_STOCK']);
    }),
  );
  it.effect('refuses a purchasing context for another storefront with ReadHandlerUnavailable', () =>
    Effect.gen(function* otherStorefront() {
      let reads = 0;
      const owner = ownerWith(() => {
        reads += 1;
        return Effect.succeed(currentnessInputFor(baseSelection, ['3']));
      });
      const otherContext = {
        ...baseSubject.purchasingContext,
        dimensions: {
          ownerRef: baseSubject.purchasingContext.contextVerification.evidence.ownerRef,
          ownerRevisionRef: baseSubject.purchasingContext.contextVerification.evidence.ownerRevisionRef,
          storefrontRef: 'storefront-b',
        },
      };
      const { port } = contextResolver(otherContext);
      const executionScope = {
        ...scope,
        ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
          ...scope,
          trustedStorefrontId: 'storefront-a',
        })),
      };
      const failure = yield* run(
        setRequest([{ selection: baseSelection, unitRef: baseUnitRef }]),
        port,
        owner,
        executionScope,
      ).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
      expect(reads).toBe(0);
    }),
  );
  it.effect('keeps answer items in request order', () =>
    Effect.gen(function* ordered() {
      const amounts = new Map([
        [baseSelection.productRef.resourceId, ['3']],
        [secondSelection.productRef.resourceId, ['1']],
        [thirdSelection.productRef.resourceId, ['2']],
      ]);
      const owner = ownerWith(({ subject }) =>
        Effect.succeed(
          currentnessInputFor(subject.selection, amounts.get(subject.selection.productRef.resourceId) ?? ['0']),
        ),
      );
      const { port } = contextResolver();
      const items = [
        { selection: thirdSelection, unitRef: baseUnitRef },
        { selection: baseSelection, unitRef: baseUnitRef },
        { selection: secondSelection, unitRef: baseUnitRef },
      ];
      const response = yield* run(setRequest(items), port, owner);
      expect(response.items.map((item) => item.selection)).toEqual(items.map((item) => item.selection));
      expect(response.items.map((item) => (item.available === undefined ? undefined : item.available.amount))).toEqual([
        '2',
        '3',
        '1',
      ]);
    }),
  );
  it.effect('gives an unknown product the same UNKNOWN shape as a foreign item', () =>
    Effect.gen(function* unknownProduct() {
      const seen: string[] = [];
      const owner = {
        ...ownerWith(({ subject }) => {
          seen.push(subject.selection.productRef.resourceId);
          return Effect.succeed(currentnessInputFor(subject.selection, ['0']));
        }),
        verify: () => Effect.succeed({ _tag: 'UNPROVEN' as const, reason: 'CATALOG_NOT_STATED' }),
      };
      const { port } = contextResolver();
      const result = yield* run(
        setRequest([
          { selection: fourthSelection, unitRef: baseUnitRef },
          { selection: foreignSelection, unitRef: foreignUnitRef },
        ]),
        port,
        owner,
      ).pipe(Effect.result);
      expect(Result.isSuccess(result)).toBe(true);
      if (Result.isSuccess(result)) {
        const [unknownAnswer, foreignAnswer] = result.success.items;
        if (unknownAnswer === undefined || foreignAnswer === undefined) {
          throw new Error('Expected one answer per requested item');
        }
        expect(seen).not.toContain(foreignSelection.productRef.resourceId);
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((resourceId) => resourceId === fourthSelection.productRef.resourceId)).toBe(true);
        expect(unknownAnswer).toEqual({ selection: fourthSelection, state: 'UNKNOWN', unitRef: baseUnitRef });
        expect(foreignAnswer).toEqual({ selection: foreignSelection, state: 'UNKNOWN', unitRef: foreignUnitRef });
        expect(unknownAnswer).not.toHaveProperty('available');
        expect(foreignAnswer).not.toHaveProperty('available');
        expect(Object.keys(unknownAnswer).toSorted()).toEqual(['selection', 'state', 'unitRef']);
        expect('available' in unknownAnswer).toBe(false);
      }
    }),
  );
});
