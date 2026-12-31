import { PersistenceFailure } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { StorefrontDispatchTimeRequestSchema } from '@app/storefront-registry-contracts/storefront-dispatch-time';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Exit, Schema } from 'effect';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { getActionHandler } from '../../../../packages/core-runtime/src/actions/definition.ts';
import {
  SetStorefrontDispatchTimePayloadSchema,
  StorefrontDispatchTimeCommandRejected,
} from '../../shared/actions/set-storefront-dispatch-time.ts';
import { setStorefrontDispatchTimeAction } from '../../src/actions/set-storefront-dispatch-time.action.ts';
import { handleStorefrontDispatchTime } from '../../src/api/storefront-dispatch-time.read.ts';
import type { StorefrontAdministrationService } from '../../src/services/storefront-administration.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const operatorId = '22222222-2222-4222-8222-222222222222';
const applicationId = '33333333-3333-4333-8333-333333333333';
const scope: OperationalScope = {
  authMethod: 'session',
  correlationId: 'storefront-dispatch-time',
  principalId: operatorId,
  tenantId,
};
const payload = Schema.decodeSync(SetStorefrontDispatchTimePayloadSchema)({
  dispatchDays: 2,
  reason: 'Orders leave the warehouse in two days.',
  storefrontApplicationId: applicationId,
});
const unexpected = () => Effect.die('unexpected Storefront administration service call');
const unavailableServices: StorefrontAdministrationService = {
  bindClient: unexpected,
  claimHost: unexpected,
  register: unexpected,
  releaseHost: unexpected,
  revise: unexpected,
  revokeClient: unexpected,
  setDispatchTime: unexpected,
  transferHost: unexpected,
};

const handlerContext = (services: StorefrontAdministrationService) => {
  const { descriptor } = setStorefrontDispatchTimeAction;
  const collector = createActionCollector(
    descriptor.domainEvents,
    'commerce.storefront-registry',
    descriptor.accessEvidencePolicy,
    descriptor.auditEvidenceSchema,
  );
  return {
    collector,
    context: {
      actionInvocationId: '44444444-4444-4444-8444-444444444444',
      addDomainEvent: collector.addDomainEvent,
      addOutboxMessage: collector.addOutboxMessage,
      compositionRevision: 'test-composition-revision',
      recordAuditEvidence: collector.recordAuditEvidence,
      recordDataAccess: collector.recordDataAccess,
      scope,
      services,
    },
  };
};

const request = Schema.decodeSync(StorefrontDispatchTimeRequestSchema)({
  storefrontAppId: 'shop-cz',
  storefrontApplicationId: applicationId,
});
const stated = () => Effect.succeed({ outcome: 'NOT_STATED' } as const);
const down = () => Effect.fail(new PersistenceFailure({ cause: 'down', reason: 'down' }));

const readAs = (
  caller: OperationalScope,
  load: Parameters<typeof handleStorefrontDispatchTime>[1]['services']['load'],
) =>
  handleStorefrontDispatchTime(request, {
    readKey: 'commerce.storefront-registry.api.storefront-dispatch-time',
    scope: caller,
    services: { load },
  });

describe('Storefront dispatch time', () => {
  it('refuses a negative, fractional or missing number of days and a missing reason at the door', () => {
    const decode = Schema.decodeUnknownSync(SetStorefrontDispatchTimePayloadSchema);
    for (const dispatchDays of [-1, 1.5, 366, undefined]) {
      expect(() => decode({ ...payload, dispatchDays })).toThrow();
    }
    expect(() => decode({ ...payload, reason: '' })).toThrow();
    expect(() => decode({ ...payload, variantId: 'not-a-uuid' })).toThrow();
    expect(decode({ ...payload, dispatchDays: null }).dispatchDays).toBeNull();
  });

  it.effect('records the statement as the authenticated Principal and audits it', () =>
    Effect.gen(function* set() {
      const seen: { dispatchDays: number | null; principalId: string }[] = [];
      const { collector, context } = handlerContext({
        ...unavailableServices,
        setDispatchTime: (command) => {
          seen.push(command);
          return Effect.succeed({ _tag: 'stored', changed: true });
        },
      });
      const result = yield* getActionHandler(setStorefrontDispatchTimeAction)(payload, context);
      expect(seen).toMatchObject([{ dispatchDays: 2, principalId: operatorId }]);
      expect(result).toMatchObject({
        changed: true,
        dispatchDays: 2,
        storefrontApplicationRef: { resourceId: applicationId, tenantId },
      });
      expect(collector.snapshot().auditEvidence).toMatchObject({ dispatchDays: 2, operation: 'SET_DISPATCH_TIME' });
      expect(collector.snapshot().dataAccessEvents).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses an application that is unknown or retired with its own code', () =>
    Effect.gen(function* refuse() {
      for (const tag of ['application_not_found', 'application_retired'] as const) {
        const { context } = handlerContext({
          ...unavailableServices,
          setDispatchTime: () => Effect.succeed({ _tag: tag }),
        });
        const failure = yield* getActionHandler(setStorefrontDispatchTimeAction)(payload, context).pipe(Effect.flip);
        expect(Schema.is(StorefrontDispatchTimeCommandRejected)(failure) ? failure.code : undefined).toBe(tag);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers a person, answers UNAVAILABLE where it cannot read, and refuses an unclaimed API key', () =>
    Effect.gen(function* read() {
      expect((yield* readAs(scope, stated)).result).toEqual({ outcome: 'NOT_STATED' });
      expect((yield* readAs(scope, down)).result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
      const refused = yield* readAs({ ...scope, authMethod: 'api_key' }, stated).pipe(Effect.exit);
      expect(Exit.isFailure(refused)).toBe(true);
    }),
  );
});
