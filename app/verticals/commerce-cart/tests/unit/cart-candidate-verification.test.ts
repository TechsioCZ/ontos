import { CatalogSelectionSchema, ProductUnitRefSchema } from '@app/catalog-selection-contracts';
import { candidateDigestOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { VerifyChangeCandidateRequest } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartChangeCandidateMaterial } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartAdditionSchema, CartScopeSchema } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { VerifyPurchasePurposeContextResponse } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import { CartRefSchema } from '@app/commerce-cart-contracts/resources/cart';
import { NodeCrypto } from '@effect/platform-node';
import { Deferred, Effect, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { openCartCandidateReceipt } from '../../src/services/cart-candidate-receipt.ts';
import {
  verifyingOwnerPorts,
  verifyContextFor,
  verifyPurchaseCandidate,
} from '../../src/services/cart-candidate-verification.service.ts';
import type { CandidateOwnerCalls } from '../../src/services/cart-candidate-verification.service.ts';
import { contextRef } from '../support/cart-owner-fixtures.ts';
import { ownerEvidenceOf, scriptedOwners } from '../support/cart-owner-wire.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const sle = '30000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-0000000000a1';
const key = Redacted.make(new Uint8Array(32).fill(3));
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});
const scope: CartScope = Schema.decodeUnknownSync(CartScopeSchema)({
  channelId: 'B2C',
  holder: {
    kind: 'PRINCIPAL',
    principalId,
    purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
  },
  marketId: '60000000-0000-4000-8000-000000000001',
  sellingLegalEntityId: sle,
  storefrontId: '70000000-0000-4000-8000-000000000001',
  tenantId,
});
const addition = Schema.decodeUnknownSync(CartAdditionSchema)({
  quantity: {
    amount: '2',
    unitRef: Schema.decodeUnknownSync(ProductUnitRefSchema)(
      ref('commerce.catalog.product-unit', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
    ),
  },
  selection: Schema.decodeUnknownSync(CatalogSelectionSchema)({
    productRef: ref('commerce.catalog.product', '55555555-5555-4555-8555-555555555555'),
    variantRef: ref('commerce.catalog.variant', '66666666-6666-4666-8666-000000000001'),
  }),
});

const request = (change: VerifyChangeCandidateRequest['change'], operation: 'PREPARE' | 'READ' = 'PREPARE') =>
  ({
    base: { kind: 'NO_OPEN_CART' },
    change,
    contextRef,
    operation,
    ownerEvidence: {},
    scope,
  }) satisfies VerifyChangeCandidateRequest;

const materialOf = (input: VerifyChangeCandidateRequest): CartChangeCandidateMaterial => ({
  base: input.base,
  change: input.change,
  operation: input.operation,
  scope: input.scope,
  version: 'cart-change-candidate.v1',
});

const checkoutGrant = (checkoutAuthority: 'PREPARE' | 'SUBMIT' | undefined) =>
  checkoutAuthority === undefined ? {} : { checkoutAuthority };

/** The Customer Context answer for a context issued to `subject`, bound to exactly the candidate asked about. */
const contextCalls =
  (
    subject: { readonly principalId: string; readonly subjectResourceId: string },
    overrides: {
      readonly candidateDigest?: string;
      readonly checkoutAuthority?: 'PREPARE' | 'SUBMIT';
      readonly validTo?: string;
    } = {},
  ): CandidateOwnerCalls['context'] =>
  (verifyRequest) =>
    Effect.succeed({
      _tag: 'Ok',
      value: {
        _tag: 'PURCHASE_CONTEXT_VERIFIED',
        evidence: {
          candidateDigest: overrides.candidateDigest ?? verifyRequest.request.candidateDigest,
          ...checkoutGrant(overrides.checkoutAuthority),
          contextRef: verifyRequest.contextRef,
          contextRevision: 'purchase-purpose.v1',
          currentness: {
            evaluatedAt: '2026-12-22T10:00:00.000Z',
            validFrom: '2026-12-22T10:00:00.000Z',
            validTo: overrides.validTo ?? '2999-12-31T00:00:00.000Z',
          },
          operation: verifyRequest.request.operation,
          purpose: 'PURCHASE',
          scope: verifyRequest.request.scope,
          subjectAuthority: { kind: 'PROFILE', permission: 'retail.cart.read', ...subject },
        },
      },
    });

const holder = { principalId, subjectResourceId: 'profile-1' };
const callsWith = (context: CandidateOwnerCalls['context']): CandidateOwnerCalls => ({
  assortment: () => Effect.succeed({ _tag: 'Unavailable', reason: 'test', retryable: true }),
  availability: () => Effect.succeed({ _tag: 'Unavailable', reason: 'test', retryable: true }),
  catalog: () => Effect.succeed({ _tag: 'Unavailable', reason: 'test', retryable: true }),
  context,
  currency: () => Effect.succeed({ _tag: 'Unavailable', reason: 'test', retryable: true }),
  paymentTerms: () => Effect.succeed({ _tag: 'Unavailable', reason: 'test', retryable: true }),
  pricing: () => Effect.succeed({ _tag: 'Unavailable', reason: 'test', retryable: true }),
  quantity: () => Effect.succeed({ _tag: 'Unavailable', reason: 'test', retryable: true }),
  tax: () => Effect.succeed({ _tag: 'Unavailable', reason: 'test', retryable: true }),
});
const state = {};

it.effect('verifies Pricing and TAX independently but never accepts Tax in place of current, matching terms', () =>
  Effect.gen(function* independentVerifiers() {
    const occurrenceId = '99999999-9999-4999-8999-000000000001';
    const { quantity, selection } = addition;
    const world = {
      amount: quantity.amount,
      candidateDigest: 'a'.repeat(64),
      contextRef,
      ids: [occurrenceId],
      marketId: scope.marketId,
      principalId,
      profileResourceId: holder.subjectResourceId,
      scope,
      selection,
      tenantId,
      unitRef: quantity.unitRef,
    };
    const evidence = ownerEvidenceOf(world);
    const evaluate = (calls: CandidateOwnerCalls) =>
      verifyingOwnerPorts(calls, {
        candidateDigest: world.candidateDigest,
        context: { disclosure: 'CONTENT', status: 'VERIFIED' },
        contextRef,
        evidence,
        operation: 'PREPARE',
        scope,
        validTo: Date.UTC(2999, 11, 31),
      }).ports.pricing.evaluate({
        candidateMaterial: 'candidate',
        contextRef,
        occurrences: [{ material: true, occurrenceId, requested: quantity, resulting: quantity, selection }],
        scope,
      });
    const owners = scriptedOwners(world);
    const taxAnswered = yield* Deferred.make<true>();
    // Pricing cannot return first. Both verifications must run without either consuming the other's answer.
    const answer = yield* evaluate({
      ...owners,
      pricing: (ask) => Deferred.await(taxAnswered).pipe(Effect.andThen(() => owners.pricing(ask))),
      tax: (ask) => owners.tax(ask).pipe(Effect.tap(() => Deferred.succeed(taxAnswered, true))),
    });
    expect(answer).toMatchObject({ merchandiseTax: 'VERIFIED', status: 'PRICED' });
    expect(yield* evaluate(scriptedOwners(world, { pricing: 'STALE' }))).toEqual({ status: 'UNAVAILABLE' });
    // Once Pricing refuses, a stalled TAX must neither delay nor outlive that refusal.
    const refused = scriptedOwners(world, { pricing: 'MISMATCH' });
    const taxStarted = yield* Deferred.make<true>();
    const taxStopped = yield* Deferred.make<true>();
    const refusal = yield* evaluate({
      ...refused,
      pricing: (ask) => Deferred.await(taxStarted).pipe(Effect.andThen(() => refused.pricing(ask))),
      tax: () =>
        Deferred.succeed(taxStarted, true).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(taxStopped, true)),
        ),
    });
    expect(refusal).toEqual({ reason: 'NOT_PURCHASABLE', status: 'REJECTED' });
    expect(yield* Deferred.isDone(taxStopped)).toBe(true);
    const other = scriptedOwners(world, {}, { amount: '99', termsRef: `pricing:terms:${'e'.repeat(64)}` });
    expect(yield* evaluate({ ...owners, tax: other.tax })).toMatchObject({
      merchandiseTax: 'NOT_ESTABLISHED',
      status: 'PRICED',
    });
  }).pipe(withStandInDatabaseClock),
);

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('names the context owner when the verified subject is not the holder of the claimed scope', () =>
    Effect.gen(function* foreignSubject() {
      const input = request({ kind: 'REMOVE', occurrenceId: '99999999-9999-4999-8999-000000000001' });
      const digest = yield* candidateDigestOf(materialOf(input));
      const other = yield* verifyContextFor(
        callsWith(
          contextCalls({ principalId: '20000000-0000-4000-8000-0000000000b2', subjectResourceId: 'profile-1' }),
        ),
        { candidateDigest: digest, contextRef, operation: 'PREPARE', scope },
      );
      expect(other.answer.status).toBe('MISMATCH');
      const profile = yield* verifyContextFor(
        callsWith(contextCalls({ principalId, subjectResourceId: 'profile-other' })),
        { candidateDigest: digest, contextRef, operation: 'PREPARE', scope },
      );
      expect(profile.answer.status).toBe('MISMATCH');
      const rightful = yield* verifyContextFor(callsWith(contextCalls(holder)), {
        candidateDigest: digest,
        contextRef,
        operation: 'PREPARE',
        scope,
      });
      expect(rightful.answer).toEqual({ disclosure: 'CONTENT', status: 'VERIFIED' });
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('refuses a context bound to another candidate or already past its end', () =>
    Effect.gen(function* staleOrForeignContext() {
      const input = request({ kind: 'REMOVE', occurrenceId: '99999999-9999-4999-8999-000000000001' });
      const digest = yield* candidateDigestOf(materialOf(input));
      const foreign = yield* verifyContextFor(callsWith(contextCalls(holder, { candidateDigest: 'f'.repeat(64) })), {
        candidateDigest: digest,
        contextRef,
        operation: 'PREPARE',
        scope,
      });
      expect(foreign.answer.status).toBe('MISMATCH');
      const ended = yield* verifyContextFor(callsWith(contextCalls(holder, { validTo: '1960-01-01T00:00:00.000Z' })), {
        candidateDigest: digest,
        contextRef,
        operation: 'PREPARE',
        scope,
      });
      expect(ended.answer.status).toBe('NOT_AUTHORIZED');
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('seals a context-only receipt for a removal that opens only for exactly that candidate', () =>
    Effect.gen(function* removalReceipt() {
      const input = request({ kind: 'REMOVE', occurrenceId: '99999999-9999-4999-8999-000000000001' });
      const answer = yield* verifyPurchaseCandidate({
        calls: callsWith(contextCalls(holder)),
        key,
        request: input,
        state,
      });
      expect(answer.status).toBe('VERIFIED');
      if (answer.status !== 'VERIFIED') {
        return;
      }
      const binding = { sellingLegalEntityId: sle, storefrontId: scope.storefrontId, tenantId };
      const digest = yield* candidateDigestOf(materialOf(input));
      const opened = yield* openCartCandidateReceipt(key, binding, {
        contextRef,
        digest,
        operation: 'PREPARE',
        receipt: answer.candidateReceipt,
      });
      expect(Option.isSome(opened) && opened.value.catalog).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect(
    'seals a context-only receipt for the replay of a recorded change, whatever Cart it is judged against (#1973)',
    () =>
      Effect.gen(function* replayReceipt() {
        // The change names a line the Cart no longer holds, at a revision it has moved past: judged now it is a conflict.
        const held = {
          ...request({ kind: 'REMOVE', occurrenceId: '99999999-9999-4999-8999-000000000001' }),
          base: {
            cartRef: yield* Schema.decodeUnknownEffect(CartRefSchema)({
              moduleId: 'commerce.cart',
              resourceId: '88888888-8888-4888-8888-000000000001',
              resourceType: 'commerce.cart.cart',
              tenantId,
            }),
            kind: 'OPEN_CART',
            revision: 3,
          },
        } as const satisfies VerifyChangeCandidateRequest;
        const change = {
          ...held,
          change: {
            kind: 'CHANGE',
            occurrenceId: '99999999-9999-4999-8999-000000000001',
            quantity: addition.quantity,
          },
        } as const satisfies VerifyChangeCandidateRequest;
        expect(
          yield* verifyPurchaseCandidate({ calls: callsWith(contextCalls(holder)), key, request: change, state }),
          'judged against the Cart as it is, the change is a conflict',
        ).toEqual({ status: 'CONFLICT' });
        const replay = yield* verifyPurchaseCandidate({
          calls: callsWith(contextCalls(holder)),
          key,
          request: { ...change, replay: true },
          state,
        });
        expect(replay.status).toBe('VERIFIED');
        if (replay.status !== 'VERIFIED') {
          return;
        }
        const binding = { sellingLegalEntityId: sle, storefrontId: scope.storefrontId, tenantId };
        const digest = yield* candidateDigestOf(materialOf(change));
        const opened = yield* openCartCandidateReceipt(key, binding, {
          contextRef,
          digest,
          operation: 'PREPARE',
          receipt: replay.candidateReceipt,
        });
        // It states no owner answer: an Action that would write on it finds every owner unavailable.
        expect(Option.isSome(opened) && opened.value.catalog).toEqual([]);
        expect(Option.isSome(opened) && opened.value.pricing).toBeUndefined();
        // The replay is never seen by the receipt of another candidate, and it asks the purchasing context like any other.
        const other = yield* openCartCandidateReceipt(key, binding, {
          contextRef,
          digest: 'f'.repeat(64),
          operation: 'PREPARE',
          receipt: replay.candidateReceipt,
        });
        expect(Option.isNone(other)).toBe(true);
        const refusedContext = yield* verifyPurchaseCandidate({
          calls: callsWith(() =>
            Effect.succeed({
              _tag: 'Ok',
              value: { _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED', reason: 'PERMISSION_NOT_HELD' },
            }),
          ),
          key,
          request: { ...change, replay: true },
          state,
        });
        expect(refusedContext).toEqual({ owner: 'PURCHASING_CONTEXT', status: 'REJECTED' });
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect('asks one CART_VALIDATION question and accepts only one Catalog answer', () =>
    Effect.gen(function* independentPreparation() {
      const invalid = { reason: 'SELECTION_INVALID', status: 'INVALID' } as const;
      for (const items of [[invalid], [], [invalid, invalid]]) {
        const questions: Parameters<CandidateOwnerCalls['catalog']>[0][] = [];
        const answer = yield* verifyPurchaseCandidate({
          calls: {
            ...callsWith(contextCalls(holder)),
            catalog: (batch) => {
              questions.push(batch);
              return Effect.succeed({ _tag: 'Ok', value: { items } });
            },
          },
          key,
          request: request({ additions: [addition], kind: 'ADD' }),
          state,
        });
        expect(questions).toEqual([
          { items: [{ amount: '2', purpose: 'CART_VALIDATION', selection: addition.selection }] },
        ]);
        expect(answer).toEqual({ owner: 'CATALOG', status: items.length === 1 ? 'REJECTED' : 'UNVERIFIABLE' });
      }
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('seals no receipt for an addition while an owner without a verification Read gives no answer', () =>
    Effect.gen(function* additionNeedsEveryOwner() {
      const answer = yield* verifyPurchaseCandidate({
        calls: callsWith(contextCalls(holder)),
        key,
        request: request({ additions: [addition], kind: 'ADD' }),
        state,
      });
      // Catalog is called and unavailable here, so it stops the candidate before any other owner is asked.
      expect(answer).toEqual({ owner: 'CATALOG', status: 'UNVERIFIABLE' });
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('answers the context owner, with no receipt, when the context is refused or cannot be verified', () =>
    Effect.gen(function* contextRefusal() {
      const refused = (value: VerifyPurchasePurposeContextResponse) =>
        callsWith(() => Effect.succeed({ _tag: 'Ok', value }));
      const input = request({ kind: 'REMOVE', occurrenceId: '99999999-9999-4999-8999-000000000001' });
      expect(
        yield* verifyPurchaseCandidate({
          calls: refused({ _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED', reason: 'PERMISSION_NOT_HELD' }),
          key,
          request: input,
          state,
        }),
      ).toEqual({ owner: 'PURCHASING_CONTEXT', status: 'REJECTED' });
      expect(
        yield* verifyPurchaseCandidate({
          calls: refused({ _tag: 'PURCHASE_CONTEXT_UNAVAILABLE', reason: 'OWNER_UNAVAILABLE', retryable: true }),
          key,
          request: input,
          state,
        }),
      ).toEqual({ owner: 'PURCHASING_CONTEXT', status: 'UNVERIFIABLE' });
      expect(
        yield* verifyPurchaseCandidate({
          calls: callsWith(() => Effect.succeed({ _tag: 'Unavailable', reason: 'outage', retryable: true })),
          key,
          request: input,
          state,
        }),
      ).toEqual({ owner: 'PURCHASING_CONTEXT', status: 'UNVERIFIABLE' });
    }),
  );

  suite.effect('reports a conflict when the Cart is no longer at the revision the candidate was based on', () =>
    Effect.gen(function* conflict() {
      const cartRef = yield* Schema.decodeUnknownEffect(CartRefSchema)({
        moduleId: 'commerce.cart',
        resourceId: '99999999-9999-4999-8999-000000000009',
        resourceType: 'commerce.cart.cart',
        tenantId,
      });
      const answer = yield* verifyPurchaseCandidate({
        calls: callsWith(contextCalls(holder)),
        key,
        request: {
          ...request({ additions: [addition], kind: 'ADD' }),
          base: { cartRef, kind: 'OPEN_CART', revision: 4 },
        },
        state,
      });
      expect(answer).toEqual({ status: 'CONFLICT' });
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect(
    'seals only the Checkout permission Customer Context verified for this read, including a downgrade',
    () =>
      Effect.gen(function* checkoutPermission() {
        const input = request({ kind: 'READ' }, 'READ');
        const digest = yield* candidateDigestOf(materialOf(input));
        for (const grant of [{ checkoutAuthority: 'SUBMIT' }, { checkoutAuthority: 'PREPARE' }, {}] as const) {
          const answer = yield* verifyPurchaseCandidate({
            calls: callsWith(contextCalls(holder, grant)),
            key,
            request: input,
            state,
          });
          expect(answer.status).toBe('VERIFIED');
          if (answer.status !== 'VERIFIED') {
            return;
          }
          const proof = yield* openCartCandidateReceipt(
            key,
            { sellingLegalEntityId: sle, storefrontId: scope.storefrontId, tenantId },
            {
              contextRef,
              digest,
              operation: 'READ',
              receipt: answer.candidateReceipt,
            },
          );
          expect(Option.isSome(proof) && proof.value.checkoutAuthority).toBe(
            'checkoutAuthority' in grant ? grant.checkoutAuthority : undefined,
          );
        }
      }).pipe(withStandInDatabaseClock),
  );
});
