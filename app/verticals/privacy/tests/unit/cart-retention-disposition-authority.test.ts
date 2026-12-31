import {
  CART_RECORD_CONTENT_SCOPE_NAMES,
  CART_RECORD_CONTENT_SCOPE_REFS,
  CART_RECORD_CONTENT_SCOPE_REF_BY_NAME,
  isCartRecordContentScopeRef,
} from '@app/privacy-contracts/domain/cart-record-content-scopes';
import { Context, Layer, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  RetentionEvaluationSchema,
  validateDispositionDecisionAuthorityResult,
} from '../../shared/domain/privacy-retention-disposition.ts';
import { PrivacyActionRejected } from '../../src/actions/privacy-operation-action-support.ts';
import { recordDispositionDecisionFromAuthoritativeEvaluation } from '../../src/actions/record-disposition-decision.action.ts';
import {
  RetentionDispositionAuthority,
  RetentionDispositionAuthorityGovernedLive,
  RetentionDispositionAuthorityUnavailableLive,
  makeCartRetentionDispositionAuthority,
} from '../../src/actions/privacy-retention-disposition-authority.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1978 / #1781 part B: the Cart's Record Content Scopes get a governed disposition authority that states what the
 * Retention Rule decided and invents nothing. These evaluations are fabricated by this test; no Retention Rule value
 * exists in the product, and none is written anywhere that production wiring can reach.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000002';
const principalId = '30000000-0000-4000-8000-000000000003';
const asOf = '2026-12-22T10:00:00.000Z';

const evaluationOf = (
  outcome: 'ANONYMIZE' | 'DELETE' | 'RESTRICT' | 'RETAIN',
  status: 'BLOCKED' | 'COMPLETED' | 'READY',
  contentScopeRefs: readonly string[] = [CART_RECORD_CONTENT_SCOPE_REFS[0]],
) =>
  Schema.decodeUnknownSync(RetentionEvaluationSchema)({
    blockerRefs: status === 'BLOCKED' ? ['legal-hold:evidence-1'] : [],
    contentScopeRefs,
    controllerRef: 'controller:techsio',
    evaluatedAt: '2026-12-22T09:00:00.000Z',
    evaluationRef: 'retention-work:cart:1',
    evidenceRefs: ['evidence:cart-retention:1'],
    outcome,
    policyRef: 'policy:cart-retention',
    policyVersion: 1,
    provenanceRef: 'provenance:cart-retention:1',
    ruleRef: 'rule:cart-items',
    ruleVersion: 1,
    ruleVersionId: 'rule-version:cart-items:1',
    status,
  });

const request = { decisionRef: 'decision:cart:1', evaluationRef: 'retention-work:cart:1' } as const;
const contextFor = (evaluation: ReturnType<typeof evaluationOf>) => ({
  actionInvocationId: '40000000-0000-4000-8000-000000000004',
  asOf,
  evaluation,
  legalEntityId,
  principalId,
  tenantId,
});
const resolveWith = (layer: Layer.Layer<RetentionDispositionAuthority>, evaluation: ReturnType<typeof evaluationOf>) =>
  Layer.build(layer).pipe(
    Effect.map(Context.get(RetentionDispositionAuthority)),
    Effect.flatMap((authority) => authority.resolve(request, contextFor(evaluation))),
  );
const accepted = (
  result: Effect.Success<ReturnType<typeof resolveWith>>,
  evaluation: ReturnType<typeof evaluationOf>,
) =>
  validateDispositionDecisionAuthorityResult(request, result, evaluation, principalId, tenantId, legalEntityId, asOf);

describe('Cart retention disposition authority', () => {
  it.effect('states exactly the outcome the governed rule gave a READY evaluation, for every Cart scope', () =>
    Effect.gen(function* decidesLikeTheRule() {
      for (const outcome of ['RETAIN', 'RESTRICT', 'ANONYMIZE', 'DELETE'] as const) {
        for (const scopeRef of CART_RECORD_CONTENT_SCOPE_REFS) {
          const evaluation = evaluationOf(outcome, 'READY', [scopeRef]);
          const result = yield* makeCartRetentionDispositionAuthority().resolve(request, contextFor(evaluation));
          expect(result.status).toBe('CURRENT');
          expect(result.decision).toMatchObject({ authorityRef: expect.stringContaining('commerce.cart'), outcome });
          expect(accepted(result, evaluation)).toBeUndefined();
        }
      }
    }),
  );

  it.effect(
    'never decides an evaluation a Legal Hold or Exception still protects: destructive is a conflict, retaining needs a new evaluation',
    () =>
      Effect.gen(function* blocked() {
        for (const outcome of ['RESTRICT', 'ANONYMIZE', 'DELETE'] as const) {
          const evaluation = evaluationOf(outcome, 'BLOCKED');
          const result = yield* makeCartRetentionDispositionAuthority().resolve(request, contextFor(evaluation));
          expect(result.status).toBe('CONFLICT');
          expect(accepted(result, evaluation)).toContain('conflict');
        }
        // a RETAIN that rests on a blocker is the hold's, not the rule's: it is decided on a new evaluation
        const retain = evaluationOf('RETAIN', 'BLOCKED');
        const kept = yield* makeCartRetentionDispositionAuthority().resolve(request, contextFor(retain));
        expect(kept.status).toBe('STALE');
        expect(accepted(kept, retain)).toContain('stale');
      }),
  );

  it.effect('does not decide again what was already executed', () =>
    Effect.gen(function* completed() {
      const evaluation = evaluationOf('DELETE', 'COMPLETED');
      const result = yield* makeCartRetentionDispositionAuthority().resolve(request, contextFor(evaluation));
      expect(result.status).toBe('STALE');
      expect(accepted(result, evaluation)).toContain('stale');
    }),
  );

  it.effect('governs only the Cart scopes; every other scope and the default wiring stay unavailable', () =>
    Effect.gen(function* unbound() {
      const cart = evaluationOf('DELETE', 'READY');
      const other = evaluationOf('DELETE', 'READY', ['customer.contact.email']);
      const mixed = evaluationOf('DELETE', 'READY', [CART_RECORD_CONTENT_SCOPE_REFS[0], 'customer.contact.email']);
      expect((yield* resolveWith(RetentionDispositionAuthorityGovernedLive, cart)).status).toBe('CURRENT');
      for (const refused of [other, mixed]) {
        const failure = yield* resolveWith(RetentionDispositionAuthorityGovernedLive, refused).pipe(Effect.flip);
        expect(failure.code).toBe('privacy_operation_persistence_unavailable');
        expect(
          (yield* makeCartRetentionDispositionAuthority().resolve(request, contextFor(refused)).pipe(Effect.flip)).code,
        ).toBe('privacy_operation_persistence_unavailable');
      }
      // the unconfigured authority still decides nothing, the Cart included
      const unconfigured = yield* resolveWith(RetentionDispositionAuthorityUnavailableLive, cart).pipe(Effect.flip);
      expect(unconfigured.code).toBe('privacy_operation_persistence_unavailable');
    }),
  );
});

describe('Cart Record Content Scope references', () => {
  it('states each Cart scope name under one reference, and governs no other reference', () => {
    expect(CART_RECORD_CONTENT_SCOPE_NAMES).toStrictEqual([
      'ENCODED_CART',
      'SELECTION_HISTORY',
      'CATALOG_POPULATION_COPY',
      'QUANTITY_PREPARATIONS',
      'PRICE_CONFIRMATIONS',
      'REPEAT_RESULTS',
      'DIAGNOSTICS',
    ]);
    const mapped = CART_RECORD_CONTENT_SCOPE_NAMES.map((name) => CART_RECORD_CONTENT_SCOPE_REF_BY_NAME[name]);
    expect(new Set(mapped).size).toBe(CART_RECORD_CONTENT_SCOPE_NAMES.length);
    expect(mapped.toSorted((left, right) => left.localeCompare(right))).toStrictEqual(
      CART_RECORD_CONTENT_SCOPE_REFS.toSorted((left, right) => left.localeCompare(right)),
    );
    expect(mapped.every(isCartRecordContentScopeRef)).toBe(true);
    // the names Privacy published before the Cart's own scopes were known are not the Cart's
    for (const old of ['commerce.cart.items', 'commerce.cart.choices', 'commerce.cart.audit-evidence']) {
      expect(isCartRecordContentScopeRef(old)).toBe(false);
    }
  });
});

const runAction = (evaluation: ReturnType<typeof evaluationOf>) => {
  const recorded: string[] = [];
  const action = Layer.build(RetentionDispositionAuthorityGovernedLive).pipe(
    Effect.map(Context.get(RetentionDispositionAuthority)),
    Effect.flatMap((authority) =>
      recordDispositionDecisionFromAuthoritativeEvaluation(
        { request },
        {
          actionInvocationId: contextFor(evaluation).actionInvocationId,
          scope: {
            authMethod: 'session',
            correlationId: 'cart-retention-action',
            legalEntityId,
            principalId,
            tenantId,
          },
          services: {
            authority,
            recordDispositionDecision: (_tenant, _legalEntity, _invocation, value) =>
              Effect.sync(() => {
                recorded.push(value.decision.outcome);
                return value.decision;
              }),
            resolveRetentionEvaluation: () => Effect.succeed(evaluation),
          },
        },
      ),
    ),
  );
  return { action, recorded };
};
// The Action decides as of its own clock, so the evaluations are old enough for any clock.
const early = (outcome: 'DELETE' | 'RETAIN', status: 'BLOCKED' | 'COMPLETED' | 'READY', scopes?: readonly string[]) =>
  Schema.decodeUnknownSync(RetentionEvaluationSchema)({
    ...evaluationOf(outcome, status, scopes),
    evaluatedAt: '1969-12-31T23:00:00.000Z',
  });
const rejectionOf = (evaluation: ReturnType<typeof early>) =>
  Effect.gen(function* rejected() {
    const { action, recorded } = runAction(evaluation);
    const failure = yield* Effect.flip(action);
    expect(recorded).toStrictEqual([]);
    return failure;
  });

describe('Record disposition decision Action with the production authority', () => {
  it.effect('records a READY decision of a Cart scope', () =>
    Effect.gen(function* decided() {
      const { action, recorded } = runAction(early('DELETE', 'READY'));
      expect(yield* action).toMatchObject({ outcome: 'DELETE' });
      expect(recorded).toStrictEqual(['DELETE']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses, with its specific reason, every evaluation the rule cannot decide now', () =>
    Effect.gen(function* refused() {
      const conflict = yield* rejectionOf(early('DELETE', 'BLOCKED'));
      expect(Schema.is(PrivacyActionRejected)(conflict)).toBe(true);
      expect(conflict).toMatchObject({ reason: 'Retention Disposition governance is conflict' });
      // the contradiction of a protected RETAIN: no decision until a new evaluation
      expect(yield* rejectionOf(early('RETAIN', 'BLOCKED'))).toMatchObject({
        reason: 'Retention Disposition governance is stale',
      });
      expect(yield* rejectionOf(early('DELETE', 'COMPLETED'))).toMatchObject({
        reason: 'Retention Disposition governance is stale',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('fails as unavailable for a scope that is not the Cart, mixed scopes included', () =>
    Effect.gen(function* foreign() {
      for (const scopes of [
        ['customer.contact.email'],
        [CART_RECORD_CONTENT_SCOPE_REFS[0], 'customer.contact.email'],
      ]) {
        expect(yield* rejectionOf(early('DELETE', 'READY', scopes))).toMatchObject({
          code: 'privacy_operation_persistence_unavailable',
        });
      }
    }).pipe(withStandInDatabaseClock),
  );
});
