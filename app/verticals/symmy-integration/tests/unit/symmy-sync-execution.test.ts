import { capturePrivateSymmySyncAdmission } from '../../api/admit-symmy-sync-action-server.ts';
import { SymmySyncAdmissionResponseSchema } from '../../shared/apis/symmy-sync-admission.ts';
import { symmySyncAdmissionRead } from '../../src/api/symmy-sync-admission.read.ts';
import { SymmySyncAdmissionPrivateReceipt } from '../../src/services/symmy-sync-admission-private-receipt.ts';
import { Effect, Option, Result, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';
import { AdmitSymmySyncResultSchema } from '../../shared/actions/admit-symmy-sync.ts';
import { SymmyEffectAdapters } from '../../src/services/symmy-effect-adapters.service.ts';
import {
  executeSymmySyncAdmission,
  selectSymmySyncOriginalInvocation,
  SymmySyncOriginalInvocationFacts,
} from '../../src/services/symmy-sync-execution.service.ts';
import { symmyJobWorkerUnavailable } from '../../src/services/symmy-job-worker-error.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const effectId = '10000000-0000-4000-8000-000000000002';
const principalId = '10000000-0000-4000-8000-000000000003';
const admissionId = '10000000-0000-4000-8000-000000000004';
const nativeId = '10000000-0000-4000-8000-000000000005';
const routeId = '10000000-0000-4000-8000-000000000006';
const itemId = '10000000-0000-4000-8000-000000000007';
const requestHash = 'a'.repeat(64);
const authContextRef = `job:integration.symmy.execute-symmy-job:run:${admissionId}`;
const admitted = Schema.decodeUnknownSync(AdmitSymmySyncResultSchema)({
  admissionId,
  plan: {
    items: [
      {
        effects: [
          {
            authContextRef,
            effectKey: 'group-create',
            executorBindingIncarnation: '10000000-0000-4000-8000-000000000008',
            executorPrincipalId: principalId,
            intent: {
              _tag: 'CustomerGroupCreate',
              payload: {
                businessCode: 'INTERNAL',
                description: 'Internal group',
                initialState: 'ACTIVE',
                meaningKey: 'INTERNAL_GROUP',
                membershipCriteria: 'Explicit internal source criteria',
                name: 'Internal group',
                purpose: 'Internal classification',
                reason: 'Explicit source definition',
                source: {
                  definitionEvidence: { kind: 'SOURCE_RECORD', reference: 'internal:group-1', revision: 'source-1' },
                  effectId,
                  issuer: 'INTERNAL',
                  mappingRevision: 'mapping-1',
                  namespace: 'groups',
                  order: 1,
                  recordId: 'group-1',
                  revision: 'source-1',
                  route: { id: routeId, revision: 'route-1' },
                  sourceCode: 'INTERNAL',
                },
              },
            },
            itemId,
            ref: {
              effectId,
              mappingVersion: 'mapping-1',
              occurrence: {
                occurrenceId: 'group-occurrence',
                record: {
                  entityKind: 'CUSTOMER_GROUP',
                  issuerId: 'INTERNAL',
                  route: { integrationRouteId: routeId, tenantId },
                  sourceNamespace: 'groups',
                  sourceRecordId: 'group-1',
                },
              },
              operation: {
                entrypointKey: 'commerce.customer-context.create-customer-group',
                moduleId: 'commerce.customer-context',
                schemaVersion: '1',
              },
              routeRevision: 'route-1',
            },
            requestHash,
          },
        ],
        itemId,
        itemKey: 'group',
        unsupportedBranches: [],
      },
    ],
  },
  replayed: false,
  tenantId,
});
const [firstItem] = admitted.plan.items;
const [first] = firstItem.effects;
assert.isDefined(first);
const query = {
  actionKey: first.ref.operation.entrypointKey,
  authContextRef,
  idempotencyKey: effectId,
  originalPrincipalId: principalId,
  requestHash,
};
const refreshed = (hash = requestHash) =>
  Schema.decodeUnknownSync(Schema.toType(AdmitSymmySyncResultSchema))({
    ...admitted,
    plan: {
      ...admitted.plan,
      items: admitted.plan.items.map((item) => ({
        ...item,
        effects: item.effects.map((effect) => ({
          ...effect,
          originalInvocationId: nativeId,
          originalInvocationStatus: 'succeeded',
          requestHash: hash,
        })),
      })),
    },
    replayed: true,
  });

const uuid = (prefix: string, index: number) => `${prefix}-0000-4000-8000-${String(index).padStart(12, '0')}`;

describe('a synchronous effect the owner already holds', () => {
  it.effect('answers accepted_no_change without any owner adapter or executor', () =>
    Effect.gen(function* keptAssignment() {
      const kept = Schema.decodeUnknownSync(Schema.toType(AdmitSymmySyncResultSchema))({
        ...admitted,
        plan: {
          ...admitted.plan,
          items: [
            {
              ...firstItem,
              effects: [
                {
                  effectKey: 'price-list-assignment',
                  intent: { _tag: 'NoOwnerWrite', status: 'accepted_no_change' },
                  itemId,
                  ref: first.ref,
                },
              ],
            },
          ],
        },
      });
      const result = yield* executeSymmySyncAdmission(kept, 'b'.repeat(64), 1).pipe(
        Effect.provideService(SymmySyncOriginalInvocationFacts, { read: () => Effect.succeedNone }),
        Effect.provideService(SymmyEffectAdapters, { adapters: [] }),
      );
      expect(result.items[0]?.effects).toMatchObject([{ effectId, status: 'accepted_no_change' }]);
    }),
  );
});

describe('a synchronous price list assignment the owner held at admission', () => {
  it.effect('is read again by its owner adapter, without a pinned executor, also on a repeated request', () =>
    Effect.gen(function* readAgain() {
      const kept = Schema.decodeUnknownSync(Schema.toType(AdmitSymmySyncResultSchema))({
        ...admitted,
        plan: {
          ...admitted.plan,
          items: [
            {
              ...firstItem,
              effects: [
                {
                  effectKey: 'price-list-assignment',
                  intent: {
                    _tag: 'NoOwnerWrite',
                    keptAssignment: {
                      priceGroupRef: {
                        moduleId: 'pricing.price-group-catalog',
                        resourceId: nativeId,
                        resourceType: 'pricing.price-group-catalog.price-group',
                        tenantId,
                      },
                      request: {
                        issuer: 'INTERNAL',
                        mappingRevision: 'mapping-1',
                        namespace: 'customers',
                        profileRefs: [
                          {
                            kind: 'RETAIL',
                            moduleId: 'commerce.customer-context',
                            resourceId: nativeId,
                            resourceType: 'commerce.customer-context.retail-customer-profile',
                            tenantId,
                          },
                        ],
                        recordType: 'CUSTOMER',
                        route: { id: routeId, revision: 'route-1' },
                      },
                    },
                    status: 'accepted_no_change',
                  },
                  itemId,
                  ref: first.ref,
                },
              ],
            },
          ],
        },
        replayed: true,
      });
      const result = yield* executeSymmySyncAdmission(kept, 'b'.repeat(64), 1).pipe(
        Effect.provideService(SymmySyncOriginalInvocationFacts, { read: () => Effect.succeedNone }),
        Effect.provideService(SymmyEffectAdapters, {
          adapters: [
            {
              execute: (input) =>
                Effect.succeed({
                  effectId: input.effect.ref.effectId,
                  owner: input.effect.ref.operation.moduleId,
                  status: 'conflict' as const,
                }),
              operation: first.ref.operation,
              recover: () => Effect.fail(symmyJobWorkerUnavailable()),
            },
          ],
        }),
      );
      expect(result.items[0]?.effects).toMatchObject([{ effectId, status: 'conflict' }]);
    }),
  );
});

describe('synchronous item concurrency', () => {
  it.effect('writes independent items side by side and still answers them in request order', () =>
    Effect.gen(function* sideBySide() {
      const several = Schema.decodeUnknownSync(Schema.toType(AdmitSymmySyncResultSchema))({
        ...admitted,
        plan: {
          ...admitted.plan,
          items: Array.from({ length: 6 }, (_item, index) => ({
            ...firstItem,
            effects: firstItem.effects.map((effect) => ({
              ...effect,
              itemId: uuid('30000000', index),
              ref: { ...effect.ref, effectId: uuid('20000000', index) },
            })),
            itemId: uuid('30000000', index),
            itemKey: `row-${index}`,
          })),
        },
      });
      let running = 0;
      let most = 0;
      const result = yield* executeSymmySyncAdmission(several, 'b'.repeat(64), 3).pipe(
        Effect.provideService(SymmySyncOriginalInvocationFacts, { read: () => Effect.succeedNone }),
        Effect.provideService(SymmyEffectAdapters, {
          adapters: [
            {
              execute: (input) =>
                Effect.gen(function* slowOwner() {
                  running += 1;
                  most = Math.max(most, running);
                  // Earlier items yield more often, so a result ordered by completion would come back reversed.
                  const position = several.plan.items.findIndex((planned) => planned.itemId === input.effect.itemId);
                  yield* Effect.forEach(Array.from({ length: 6 - position }), () => Effect.yieldNow, { discard: true });
                  running -= 1;
                  return {
                    effectId: input.effect.ref.effectId,
                    owner: input.effect.ref.operation.moduleId,
                    status: 'accepted_change' as const,
                  };
                }),
              operation: first.ref.operation,
              recover: () => Effect.fail(symmyJobWorkerUnavailable()),
            },
          ],
        }),
      );
      expect(result.items.map((answered) => answered.itemId)).toEqual(
        several.plan.items.map((planned) => planned.itemId),
      );
      expect(most).toBe(3);
    }),
  );
});

describe('synchronous fresh original invocation facts', () => {
  it.effect('distinguishes failure before owner dispatch from a possibly committed write', () =>
    Effect.gen(function* ownerFailureBoundary() {
      for (const dispatchPossible of [false, true]) {
        const result = yield* executeSymmySyncAdmission(admitted, 'b'.repeat(64), 1).pipe(
          Effect.provideService(SymmySyncOriginalInvocationFacts, { read: () => Effect.succeedNone }),
          Effect.provideService(SymmyEffectAdapters, {
            adapters: [
              {
                execute: (input) =>
                  Effect.gen(function* failOwner() {
                    if (dispatchPossible) {
                      yield* input.recordOwnerRequest({
                        authContextRef,
                        executorPrincipalId: principalId,
                        requestHash,
                      });
                    }
                    return yield* symmyJobWorkerUnavailable();
                  }),
                operation: first.ref.operation,
                recover: () => Effect.fail(symmyJobWorkerUnavailable()),
              },
            ],
          }),
        );
        expect(result.items[0].effects[0].status).toBe(dispatchPossible ? 'indeterminate' : 'unavailable');
      }
    }),
  );
  it.effect('reads the just-committed current native identity instead of reusing the pre-admission snapshot', () =>
    Effect.gen(function* actualFreshCapability() {
      const stages: string[] = [];
      const result = yield* executeSymmySyncAdmission(admitted, 'b'.repeat(64), 1).pipe(
        Effect.provideService(SymmySyncOriginalInvocationFacts, {
          read: (requested) =>
            Effect.gen(function* freshRead() {
              stages.push('fresh-governed-read');
              return yield* selectSymmySyncOriginalInvocation(admitted, refreshed(), requested);
            }),
        }),
        Effect.provideService(SymmyEffectAdapters, {
          adapters: [
            {
              execute: (input) =>
                Effect.gen(function* nativeAck() {
                  stages.push('native-ack');
                  const fact = yield* input.readOriginalActionInvocation(query);
                  expect(Option.getOrUndefined(fact)).toEqual({ actionInvocationId: nativeId, status: 'succeeded' });
                  return {
                    effectId: first.ref.effectId,
                    owner: first.ref.operation.moduleId,
                    status: 'accepted_change',
                  };
                }),
              operation: first.ref.operation,
              recover: () => Effect.fail(symmyJobWorkerUnavailable()),
            },
          ],
        }),
      );
      expect(result.items[0].effects[0].status).toBe('accepted_change');
      expect(stages).toEqual(['native-ack', 'fresh-governed-read']);
      expect(first.originalInvocationId).toBeUndefined();
    }),
  );
  it.effect('rejects a changed plan or native request fingerprint without replacing the admitted intent', () =>
    Effect.gen(function* unchangedPlan() {
      const changed = yield* selectSymmySyncOriginalInvocation(admitted, refreshed('c'.repeat(64)), query).pipe(
        Effect.result,
      );
      expect(Result.isFailure(changed)).toBe(true);
      const wrongActor = yield* selectSymmySyncOriginalInvocation(admitted, refreshed(), {
        ...query,
        originalPrincipalId: '10000000-0000-4000-8000-000000000099',
      }).pipe(Effect.result);
      expect(Result.isFailure(wrongActor)).toBe(true);
    }),
  );
  it.effect('reports absence without inventing a business original invocation identifier', () =>
    Effect.gen(function* absence() {
      const actual = yield* selectSymmySyncOriginalInvocation(admitted, { ...admitted, replayed: true }, query);
      expect(Option.isNone(actual)).toBe(true);
    }),
  );
});

describe('private synchronous admission receipt capture', () => {
  it.effect('keeps the governed public contract minimal while consuming private data after its successful read', () =>
    Effect.gen(function* privateAfterCommit() {
      expect(symmySyncAdmissionRead.descriptor.resultSchema).toBe(SymmySyncAdmissionResponseSchema);
      const publicResponse = Schema.decodeUnknownSync(symmySyncAdmissionRead.descriptor.resultSchema)(admitted);
      expect(publicResponse).toEqual({ admissionId: admitted.admissionId, replayed: admitted.replayed });
      const receipt = yield* capturePrivateSymmySyncAdmission(
        Effect.gen(function* committedRead() {
          const capture = yield* SymmySyncAdmissionPrivateReceipt;
          yield* capture.capture(admitted);
          return publicResponse;
        }),
      );
      expect(receipt).toEqual(admitted);
      const [receiptEffect] = receipt.plan.items[0].effects;
      assert.isDefined(receiptEffect);
      expect(receiptEffect.ref.effectId).toBe(effectId);
    }),
  );
  it.effect('discards captured data if the governed read fails before completing', () =>
    Effect.gen(function* noFailedContinuation() {
      let continued = false;
      const result = yield* capturePrivateSymmySyncAdmission(
        Effect.gen(function* rolledBackRead() {
          const capture = yield* SymmySyncAdmissionPrivateReceipt;
          yield* capture.capture(admitted);
          return yield* symmyJobWorkerUnavailable();
        }),
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            continued = true;
          }),
        ),
        Effect.result,
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(continued).toBe(false);
    }),
  );
  it.effect('fails closed when no private owner receipt accompanied the successful minimal read', () =>
    Effect.gen(function* absentPrivateData() {
      const result = yield* capturePrivateSymmySyncAdmission(
        Effect.succeed({ admissionId: admitted.admissionId, replayed: admitted.replayed }),
      ).pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
    }),
  );
  it.effect('refuses a public result identifying a different captured admission', () =>
    Effect.gen(function* noCrossAdmissionCapture() {
      const response = Schema.decodeUnknownSync(SymmySyncAdmissionResponseSchema)({
        admissionId: '10000000-0000-4000-8000-000000000099',
        replayed: false,
      });
      const result = yield* capturePrivateSymmySyncAdmission(
        Effect.gen(function* mismatchedRead() {
          const capture = yield* SymmySyncAdmissionPrivateReceipt;
          yield* capture.capture(admitted);
          return response;
        }),
      ).pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
    }),
  );
});
