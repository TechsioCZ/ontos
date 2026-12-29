import { createHash, randomUUID } from 'node:crypto';

import { makeFinalCartCandidateWire } from '@app/commerce-cart-finalization-contracts/testing/final-cart-candidate';
import type { FinalCartCandidateRequest } from '@app/commerce-cart-finalization-contracts/final-cart-candidate';
import { defineDatabaseIdentityEnrollment, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { CART_RECORD_CONTENT_SCOPES } from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { finalCartCandidateService } from '../../src/services/final-cart-candidate.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import {
  l1bHarness,
  l1bTestLive,
  legalEntityId,
  noCart,
  principalA,
  principalB,
  variant,
} from '../support/cart-l1b-harness.ts';
import { readyAnswer } from '../support/cart-owner-fixtures.ts';
import type { CartPrivacyRetentionPorts } from '../../src/services/cart-retention-sequence.ts';

/*
 * E29 #1929, #1993, #2086, K6: the approved v1 Final Cart Candidate keeps its meaning and both its recovery reads with a
 * decimal prospective quantity. Nothing of the #2086 path is changed here: the candidate is recorded as the owner's own
 * table holds it, and read back by the recovery of its source revision and by its exact reference and hash. The quantity
 * the buyer asked for and the quantity Catalog prepared stay side by side, exactly, as the candidate froze them.
 */
const services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};

const trustedFor = (tenantId: string, principalId: string, withActor: boolean): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeSync(TrustedPrincipalContextSchema)({
        authBindingId: '10000000-0000-4000-8000-000000000001',
        authContextRef: 'final-candidate-recovery-test',
        authMethod: 'session',
        legalEntityId,
        principalId,
        tenantId,
      }),
      correlationId: 'final-candidate-recovery-test',
    },
    'c'.repeat(64),
    undefined,
    withActor ? { appId: 'commerce-order', buildMarker: 'test-build', principalId: randomUUID() } : undefined,
  );

it.live(
  'recovers the frozen final Cart candidate with its exact decimal quantity by both reads, also after the retention evaluation of the closed Cart (#1929, #1993, #1978, K6)',
  () =>
    Effect.gen(function* recoversDecimalCandidate() {
      const h = yield* l1bHarness(services);
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const added = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '2.537'), {
        catalog: { prepare: ({ amount, selection }) => Effect.succeed(readyAnswer(selection, amount, '2.54')) },
      });
      const [closedResult] = yield* h.closeCart(principalA, scope, added.cartRef, added.revision);
      const [rows] = yield* h.admin.withTransaction(
        Effect.gen(function* revisionIds() {
          const found = yield* h.admin<{
            readonly revision_id: string;
            readonly revision_number: number;
          }>`select revision_id, revision_number::int as revision_number from commerce_cart.cart_revisions where tenant_id = ${h.tenantId} and cart_id = ${added.cartRef.resourceId} order by revision_number`;
          return [found];
        }),
      );
      const source =
        rows?.find(({ revision_number }) => revision_number === 1) ??
        (yield* Effect.die('The Cart holds no source revision'));
      const closing =
        rows?.find(({ revision_number }) => revision_number === 2) ??
        (yield* Effect.die('The Cart holds no closing revision'));
      const candidateId = randomUUID();
      const wire = makeFinalCartCandidateWire({
        buyerPrincipalId: principalA,
        candidateHash: 'a'.repeat(64),
        candidateId,
        legalEntityId,
        tenantId: h.tenantId,
      });
      const [fixtureLine] = wire.pricing.decision.lines;
      const line = fixtureLine ?? (yield* Effect.die('The candidate fixture holds one line'));
      const { candidateHash: _placeholder, ...material } = {
        ...wire,
        finalCartRevision: { cartRef: added.cartRef, revision: 2, revisionId: closing.revision_id },
        pricing: {
          ...wire.pricing,
          decision: {
            ...wire.pricing.decision,
            lines: [
              {
                ...line,
                catalog: {
                  ...line.catalog,
                  divisible: true,
                  quantity: {
                    ...line.catalog.quantity,
                    changed: true,
                    notice: 'ROUNDED',
                    requested: '2.537',
                    resulting: '2.54',
                    step: '0.01',
                  },
                },
                pricingBasis: { ...line.pricingBasis, quantity: '2.54' },
              },
            ],
          },
        },
        sourceCart: { cartRef: added.cartRef, revision: 1, revisionId: source.revision_id },
      };
      // The table holds the material text, its SHA-256 and the candidate that states both, as the owner records them.
      const materialJson = JSON.stringify(material);
      const candidateHash = createHash('sha256').update(materialJson).digest('hex');
      const encoded = { ...material, candidateHash };
      yield* h.admin.withTransaction(
        Effect.gen(function* recordCandidate() {
          yield* h.admin`alter table commerce_cart.final_cart_candidates disable trigger user`;
          yield* h.admin`insert into commerce_cart.final_cart_candidates
          (action_invocation_id, buyer_principal_id, candidate_hash, candidate_id, cart_id, encoded_candidate,
           final_revision_id, legal_entity_id, material_json, source_revision_id, tenant_id)
          values (${randomUUID()}, ${principalA}, ${candidateHash}, ${candidateId}, ${added.cartRef.resourceId},
            ${JSON.stringify(encoded)}::jsonb, ${closing.revision_id}, ${legalEntityId}, ${materialJson}, ${source.revision_id}, ${h.tenantId})`;
          yield* h.admin`alter table commerce_cart.final_cart_candidates enable trigger user`;
        }),
      );
      const read = (principalId: string, withActor: boolean, request: FinalCartCandidateRequest) =>
        h.database.transaction((transaction) => {
          const operational = trustedFor(h.tenantId, principalId, withActor);
          return installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
            Effect.flatMap((executor) => finalCartCandidateService(executor, operational)),
            Effect.flatMap((service) => service.read(request)),
          );
        });
      const candidateRef = {
        moduleId: 'commerce.cart',
        resourceId: candidateId,
        resourceType: 'commerce.cart.final-cart-candidate',
        tenantId: h.tenantId,
      } as const;
      const recovery = {
        recovery: {
          kind: 'SOURCE_CART_REVISION',
          sourceCart: { cartRef: added.cartRef, revision: 1, revisionId: source.revision_id },
        },
      } as const;
      const byRecovery = yield* read(principalA, false, recovery);
      const byReference = yield* read(principalA, true, { candidateHash, candidateRef });
      for (const candidate of [byRecovery, byReference]) {
        const [frozen] = candidate.pricing.decision.lines;
        // The exact request and the Catalog-prepared quantity are both kept, as decimals, never as numbers.
        expect(frozen?.catalog.quantity.requested).toBe('2.537');
        expect(frozen?.catalog.quantity.resulting).toBe('2.54');
        expect(frozen?.pricingBasis.quantity).toBe('2.54');
        expect(candidate.candidateHash).toBe(candidateHash);
        expect(candidate.sourceCart.revision).toBe(1);
        expect(candidate.finalCartRevision.revision).toBe(2);
      }
      expect(byRecovery).toEqual(byReference);
      // Only the recorded buyer recovers it, and a candidate reference needs a verified calling module.
      expect(yield* read(principalB, false, recovery).pipe(Effect.flip)).toMatchObject({
        code: 'cart_permission_denied',
      });
      expect(yield* read(principalA, false, { candidateHash, candidateRef }).pipe(Effect.flip)).toMatchObject({
        code: 'cart_permission_denied',
      });
      expect(
        yield* read(principalA, true, { candidateHash: 'f'.repeat(64), candidateRef }).pipe(Effect.flip),
      ).toMatchObject({ code: 'cart_not_found' });
      // The retention evaluation of the closed Cart: Privacy (a stand-in, its operations are not wired in production) allows
      // DELETE of every scope. The scopes the candidate is recovered from stay protected, the others are allowed, and
      // both recovery reads give the same candidate afterwards.
      const closedCart = closedResult?.cart ?? (yield* Effect.die('The closing returned no Cart'));
      const deleteEverything: CartPrivacyRetentionPorts = {
        enqueueEvaluation: () => Effect.succeed({ evaluationRef: 'evaluation-1', status: 'ENQUEUED' }),
        recordDecision: () =>
          Effect.succeed({
            decisions: CART_RECORD_CONTENT_SCOPES.map((scopeName) => ({
              legalHold: false,
              measure: 'DELETE' as const,
              scope: scopeName,
            })),
            status: 'DECIDED',
          }),
        recordOutcome: () => Effect.succeed({ status: 'RECORDED' }),
      };
      const plan = yield* h.inLifecycle(
        principalA,
        (lifecycle) => lifecycle.evaluateRetention(closedCart),
        deleteEverything,
      );
      const stateOf = (name: string) => plan.dispositions.find((disposition) => disposition.scope === name)?.state;
      expect(stateOf('ENCODED_CART')).toBe('MINIMAL_EVIDENCE_PROTECTED');
      expect(stateOf('SELECTION_HISTORY')).toBe('MINIMAL_EVIDENCE_PROTECTED');
      // Every other evidence type, the diagnostic records included, is judged by Privacy's own decision for its scope.
      for (const other of [
        'CATALOG_POPULATION_COPY',
        'QUANTITY_PREPARATIONS',
        'PRICE_CONFIRMATIONS',
        'REPEAT_RESULTS',
        'DIAGNOSTICS',
      ]) {
        expect(stateOf(other)).toBe('MEASURE_ALLOWED');
      }
      expect(plan.erasureClaimed).toBe(false);
      expect(yield* read(principalA, false, recovery)).toEqual(byRecovery);
      expect(yield* read(principalA, true, { candidateHash, candidateRef })).toEqual(byReference);
    }).pipe(Effect.provide(l1bTestLive), Effect.scoped),
);
