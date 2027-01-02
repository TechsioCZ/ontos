// What a price definition proves of the schedule it was stored in, before its transaction commits. Storage is asked through
// the real routine call and decoder, and its answers are scripted; the PostgreSQL suites prove the routines themselves.
import { BulkOwnerActionItemKeySchema } from '@app/shared-contracts/bulk-owner-action';
import { TrustedPrincipalContextSchema, scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { DefinePricePayloadSchema } from '../../shared/actions/define-price.ts';
import {
  applyPriceDefinition,
  defineSupersedingSameSource,
  failOnDependencyOutage,
} from '../../src/actions/define-price.action.ts';
import type { DefinePriceActionServices } from '../../src/actions/define-price.action.ts';
import { handleDefinePricesBulk } from '../../src/actions/define-prices-bulk.action.ts';
import { PricePersistenceUnavailable, pricePersistenceForScope } from '../../src/services/price-persistence.service.ts';
import { preparePriceSourceEvidence } from '../../src/services/price-source-provenance.service.ts';
import { agreeingPriceOwners } from '../support/agreeing-price-owners.fixture.ts';
import { priceKey, sourceAssertionFor } from '../support/standing-price-source-policy.fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const id = (index: number) => `f5000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const principalId = id(3);
const started = '2026-11-10T00:00:00.000Z';
const changedAt = '2026-11-15T00:00:00.000Z';
const now = '2026-11-20T00:00:00.000Z';
const identityKey = priceKey({ legalEntityId, tenantId, unitId: id(4) }, { productId: id(5), variantId: id(6) });
const monetaryAmount = { amount: '199.90', currencyCode: 'CZK' };
const priceRef = {
  moduleId: 'commerce.pricing' as const,
  resourceId: id(7),
  resourceType: 'commerce.pricing.price' as const,
  tenantId,
};
const payload = Schema.decodeSync(DefinePricePayloadSchema)({
  effectiveFrom: started,
  identityKey,
  monetaryAmount,
  priceRef,
  reason: 'Import the ERP Price.',
  sourceAssertion: sourceAssertionFor(identityKey, { effectiveAt: started, sourceAssertionId: id(8) }),
});
const trustedOperationAt = DateTime.toDateUtc(DateTime.makeUnsafe(now));
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: id(9),
    authContextRef: 'session:price-definition-schedule-proof',
    authMethod: 'session',
    legalEntityId,
    principalId,
    tenantId,
  }),
  correlationId: 'price-definition-schedule-proof',
};
const evidenceOf = (sourceAssertion: typeof payload.sourceAssertion) => {
  const prepared = preparePriceSourceEvidence({
    actingPrincipalId: principalId,
    effectiveFrom: sourceAssertion.timing.ownerBusinessEffectiveAt,
    identityKey,
    monetaryAmount,
    sourceAssertion,
    tenantId,
    trustedOperationAt,
  });
  if (prepared.outcome !== 'READY_FOR_CANONICAL_WRITE') {
    throw new Error('Expected ready source evidence');
  }
  return prepared.evidence;
};
const earlier = '2026-11-05T00:00:00.000Z';
const earlierEvidence = evidenceOf(
  sourceAssertionFor(identityKey, { effectiveAt: earlier, sourceAssertionId: id(18) }),
);

const revision = {
  effectiveFrom: started,
  monetaryAmount,
  monetaryBoundary: 'PRE_TAX',
  revision: 1,
  revisionId: id(10),
};
const link = { ...revision, identityKey, priceRef };
type Reply = Readonly<Record<string, Schema.Json>>;
interface Stored {
  readonly evidence?: Schema.Json;
  readonly link?: Reply;
  readonly outcome?: 'CREATED' | 'REUSED';
  readonly revision?: Reply;
}
/** An accepted answer of `define_price_v3`, with what is changed in each of its parts. */
const accepted = (changed: Stored = {}) => ({
  definition: { identityKey, priceRef, revision: { ...revision, ...changed.revision } },
  outcome: changed.outcome ?? 'CREATED',
  provenance: {
    canonicalLink: { ...link, ...changed.link },
    evidence: changed.evidence ?? evidenceOf(payload.sourceAssertion),
    provenanceRef: id(11),
  },
});

const supportRootRef = {
  moduleId: 'commerce.pricing' as const,
  resourceId: id(12),
  resourceType: 'commerce.pricing.currency-support' as const,
  tenantId,
};
const supportRevisionRef = {
  moduleId: 'commerce.pricing' as const,
  resourceId: id(13),
  resourceType: 'commerce.pricing.currency-support-revision' as const,
  supportRootId: supportRootRef.resourceId,
  tenantId,
};
/** The services of one definition over a storage that answers `reply`. */
const servicesOver = Effect.fn('PriceDefinitionScheduleProof.servicesOver')(function* servicesOver(reply: Reply) {
  const transaction = scopedRoutineInvokerFromTransaction(() => Effect.succeed([{ payload: reply }]), scope);
  const persistence = yield* pricePersistenceForScope(transaction, scope);
  return {
    ...agreeingPriceOwners(identityKey, now),
    assessExternalPriceInput: (request) => Effect.succeed(preparePriceSourceEvidence(request)),
    define: defineSupersedingSameSource(persistence.define),
    loadCurrencySupport: () =>
      Effect.succeed({
        _tag: 'current',
        current: {
          currentnessEvidence: {
            evaluatedAt: started,
            evaluationMode: 'CURRENT_WITH_REVALIDATION',
            observedAt: started,
            revalidatedAt: started,
            scheduleRevision: 1,
            supportRevisionRef,
            supportRootRef,
          },
          effectivePeriod: { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null },
          generation: 1,
          observedAt: started,
          pricingRevision: 'pricing-currency-support:1',
          scheduleRevision: 1,
          supportedCurrencies: ['CZK'],
          supportRevisionRef,
          supportRootRef,
        },
      }),
  } satisfies DefinePriceActionServices;
});

/** What a single definition ends with: a result, which its transaction commits, or the failure that rolls it back. */
const single = (reply: Reply) =>
  servicesOver(reply).pipe(
    Effect.flatMap((services) =>
      applyPriceDefinition(
        payload,
        {
          actingPrincipalId: principalId,
          actionInvocationId: id(14),
          legalEntityId,
          requestCorrelationId: scope.correlationId,
          tenantId,
          trustedOperationAt,
        },
        services,
      ),
    ),
    Effect.flatMap(failOnDependencyOutage),
    Effect.result,
  );

const itemKey = BulkOwnerActionItemKeySchema.make('price-0');
/** The same of a bulk definition of this one Price. */
const bulk = (reply: Reply) =>
  servicesOver(reply).pipe(
    Effect.flatMap((services) =>
      handleDefinePricesBulk(
        { items: [{ itemKey, payload }] },
        {
          actionInvocationId: id(14),
          addDomainEvent: () => Effect.sync(() => Object.create(null)),
          addOutboxMessage: () => Effect.void,
          compositionRevision: 'a'.repeat(64),
          recordAuditEvidence: () => Effect.void,
          recordDataAccess: () => Effect.void,
          scope,
          services: {
            attemptEach: (items, attempt) =>
              Effect.forEach(items, (item) => Effect.result(attempt(item)), { concurrency: 1 }),
            servicesOf: () => services,
          },
        },
      ),
    ),
    Effect.map(({ items: [answer] }) => (answer?.outcome === 'COMPLETED' ? answer.result : answer)),
    Effect.result,
  );

/** Both handlers' end of the same storage answer, which is one and the same. */
const endOf = Effect.fn('PriceDefinitionScheduleProof.endOf')(function* endOf(reply: Reply) {
  const alone = yield* single(reply);
  const inBulk = yield* bulk(reply);
  const end = Result.isSuccess(alone) ? alone.success : alone.failure;
  expect(Result.isSuccess(inBulk) ? inBulk.success : inBulk.failure).toEqual(end);
  return end;
}, withStandInDatabaseClock);
const unavailable = Schema.is(PricePersistenceUnavailable);

it.effect('rolls back an answer whose start, revision or revision id is not one and the same everywhere', () =>
  Effect.gen(function* inconsistentAnswers() {
    const wrong = {
      'another revision id in the definition': { revision: { revisionId: id(20) } },
      'another revision number in the definition': { revision: { revision: 2 } },
      'another revision number in the source link': { link: { revision: 2 } },
      'another start in both, not the one the source stated': {
        link: { effectiveFrom: changedAt },
        revision: { effectiveFrom: changedAt },
      },
      'another start in the definition': { revision: { effectiveFrom: changedAt } },
      'another start in the source link': { link: { effectiveFrom: changedAt } },
      'no revision number': { revision: { revision: 0 } },
    } satisfies Readonly<Record<string, Stored>>;
    for (const [name, changed] of Object.entries(wrong)) {
      for (const outcome of ['CREATED', 'REUSED'] as const) {
        expect(unavailable(yield* endOf(accepted({ ...changed, outcome }))), `${outcome}: ${name}`).toBe(true);
      }
    }
    // A whole, self-consistent fact of another start is none this call stored, but may be the one that stands already.
    const older = {
      evidence: earlierEvidence,
      link: { effectiveFrom: earlier },
      revision: { effectiveFrom: earlier },
    };
    expect(unavailable(yield* endOf(accepted({ ...older, outcome: 'CREATED' })))).toBe(true);
    expect(yield* endOf(accepted({ ...older, outcome: 'REUSED' }))).toMatchObject({
      change: 'REUSED',
      provenance: { canonicalLink: { effectiveFrom: earlier } },
    });
  }),
);
