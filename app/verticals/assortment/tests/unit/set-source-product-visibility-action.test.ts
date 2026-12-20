import type { DomainEvent, DomainEventReference, OperationalScope, OutboxMessage } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { handleSetSourceProductVisibility } from '../../src/actions/set-source-product-visibility.action.ts';
import type { SourceVisibilityChanges } from '../../src/services/source-product-visibility.service.ts';
import { SetSourceProductVisibilityPayloadSchema } from '../../shared/domain/source-product-visibility.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const scope = {
  authContextRef: 'better-auth-session:source-visibility-test',
  authMethod: 'session',
  correlationId: 'source-visibility-test',
  legalEntityId: '30000000-0000-4000-8000-000000000001',
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId,
} satisfies OperationalScope;
const marketId = '40000000-0000-4000-8000-000000000001';
const payload = Schema.decodeUnknownSync(SetSourceProductVisibilityPayloadSchema)({
  productId: '50000000-0000-4000-8000-000000000001',
  reason: 'Source statement',
  scopes: [{ channelId: 'B2C', marketId, offered: true }],
  sourceEffectId: '60000000-0000-4000-8000-000000000001',
  sourceRef: 'abra/products',
});
const [scopeStated] = payload.scopes;

const unchanged: SourceVisibilityChanges = {
  createdBindings: [],
  createdRules: [],
  effectiveAt: DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
  endedBindingIds: [],
  provenanceRef: 'source-visibility:abra/products',
};
const changed: SourceVisibilityChanges = {
  ...unchanged,
  createdBindings: [
    {
      bindingId: '70000000-0000-4000-8000-000000000001',
      revisionNumber: 1,
      ruleRevisionId: '80000000-0000-4000-8000-000000000001',
      scope: scopeStated,
    },
  ],
  createdRules: [
    {
      effect: 'ALLOW',
      meaningFingerprint: 'a'.repeat(64),
      revisionNumber: 1,
      ruleRevisionId: '80000000-0000-4000-8000-000000000001',
      stableCode: 'source-visibility.abc.allow.1',
      stableRuleId: '90000000-0000-4000-8000-000000000001',
    },
  ],
  endedBindingIds: ['70000000-0000-4000-8000-000000000002'],
};

const run = (changes: SourceVisibilityChanges) => {
  const audit: unknown[] = [];
  const events: string[] = [];
  const outbox: OutboxMessage[] = [];
  // The production collector owns this opaque reference; this handler unit harness never dereferences it.
  const eventReference: DomainEventReference = Schema.decodeUnknownSync(Schema.Any)({});
  const context = {
    actionInvocationId: 'action-invocation-1',
    addDomainEvent: (event: DomainEvent) => {
      events.push(event.eventType);
      return Effect.succeed(eventReference);
    },
    addOutboxMessage: (_reference: DomainEventReference, message: OutboxMessage) => {
      outbox.push(message);
      return Effect.void;
    },
    compositionRevision: 'a'.repeat(64),
    recordAuditEvidence: (evidence: Readonly<Record<string, Schema.Json>>) => {
      audit.push(evidence);
      return Effect.void;
    },
    recordDataAccess: () => Effect.void,
    scope,
    services: { apply: () => Effect.succeed(changes) },
  };
  return handleSetSourceProductVisibility(payload, context).pipe(
    Effect.map((result) => ({ audit, events, outbox, result })),
  );
};

describe('Set source Product visibility', () => {
  it.effect('publishes each new rule, ended and new Binding and settles the effect as changed', () =>
    Effect.gen(function* changedStatement() {
      const { audit, events, outbox, result } = yield* run(changed);
      expect(events).toEqual([
        'commerce.assortment.rule-created.v1',
        'commerce.assortment.binding-ended.v1',
        'commerce.assortment.binding-created.v1',
      ]);
      expect(outbox).toHaveLength(3);
      expect(audit).toEqual([
        {
          bindingsCreated: 1,
          bindingsEnded: 1,
          productId: payload.productId,
          rulesCreated: 1,
          sourceRef: 'abra/products',
        },
      ]);
      expect(result).toEqual({ sourceEffectSettlement: { changed: true, key: payload.sourceEffectId } });
    }),
  );

  it.effect('publishes nothing for a statement Assortment already holds', () =>
    Effect.gen(function* unchangedStatement() {
      const { events, result } = yield* run(unchanged);
      expect(events).toEqual([]);
      expect(result.sourceEffectSettlement.changed).toBe(false);
    }),
  );
});
