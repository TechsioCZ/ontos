import { RetentionClassificationResponseSchema } from '@app/privacy-contracts/retention-classification';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { Context, Layer, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { PublicationTenantIdSchema } from '../../../src/domain/identifiers.ts';
import { OwnerReadAuthority } from '../../../src/owners/authority.ts';
import type { OwnerCallAcquirer } from '../../../src/owners/clients.ts';
import { retentionRulesPortWith } from '../../../src/owners/privacy/retention-rules.ts';
import { ownerReadDestinations } from '../../../src/owners/requirements.ts';
import { retentionCheckWorkload } from '../../../src/owners/workload.ts';
import { RetentionRulesPort } from '../../../src/ports/retention-rules.ts';
import { expectTagged } from '../../support/tagged.ts';
import { legalEntity } from '../domain/fixtures.ts';

/*
 * What Privacy is asked about this module's records, and what its answer means (#1734). Every answer is encoded by the
 * owner's own schema.
 */

const id = (digit: number) =>
  `${String(digit).repeat(8)}-${String(digit).repeat(4)}-4${String(digit).repeat(3)}-8${String(digit).repeat(3)}-${String(digit).repeat(12)}`;
const scopeRef = 'commerce.channel-publication.record:REVISION';

const delivery: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: id(1),
  compositionRevision: 'composition',
  deliveryId: id(3),
  domainEventId: id(5),
  messageId: id(4),
  producerModuleKey: 'commerce.channel-publication',
  tenantId: Schema.decodeUnknownSync(PublicationTenantIdSchema)(id(6)),
  tenantSequenceNo: 1n,
  topic: 'commerce.channel-publication.refresh-admitted.v1',
  workerKey: 'commerce.channel-publication.build-revision',
};

const ask = (answer: Schema.Json) => {
  const asked: { readonly body: unknown; readonly path: string }[] = [];
  const delegated: Parameters<OwnerCallAcquirer>[0][] = [];
  const acquire: OwnerCallAcquirer = (request) =>
    Effect.sync(() => {
      delegated.push(request);
      return {
        apiBaseUrl: 'https://owner.test/api',
        authorization: 'Bearer test' as const,
        compositionRevision: 'composition',
        expiresAt: 0,
      };
    });
  const fetch: typeof globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    return request.json().then((body) => {
      asked.push({ body, path: new URL(request.url).pathname.split('/').at(-1) ?? '' });
      return Response.json(answer);
    });
  };
  const outcome = Layer.build(retentionRulesPortWith(acquire)).pipe(
    Effect.map(Context.get(RetentionRulesPort)),
    Effect.flatMap((port) => port.statuses(legalEntity, [scopeRef])),
    Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery' as const, context: delivery })),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  );
  return { asked, delegated, outcome };
};

const answered = (answer: Schema.Json) => {
  Schema.decodeUnknownSync(RetentionClassificationResponseSchema)(answer);
  return answer;
};

describe('Retention rules of this module (#1734)', () => {
  it.effect('asks Privacy within the Controller under the retention workload alone', () =>
    Effect.gen(function* stated() {
      const scopes = [{ contentScopeRef: scopeRef, status: 'NO_APPROVED_RULE' }];
      const world = ask(answered({ observedAt: '2026-03-01T00:00:00.000Z', outcome: 'ANSWERED', scopes }));
      const outcome = yield* world.outcome;
      expectTagged(outcome, 'Answered');
      expect(outcome).toMatchObject({ scopes });
      expect(world.asked).toEqual([{ body: { contentScopeRefs: [scopeRef] }, path: 'retention-classification' }]);
      expect(world.delegated).toMatchObject([
        {
          audience: 'privacy',
          legalEntityScope: 'subject',
          subject: {
            declarationKey: ownerReadDestinations.retentionRules.declarationKey,
            legalEntityId: legalEntity,
          },
        },
      ]);
      expect(ownerReadDestinations.retentionRules.workloadKey).toBe(retentionCheckWorkload);
    }),
  );

  it.effect('states nothing where Privacy cannot answer', () =>
    Effect.gen(function* unstated() {
      expectTagged(yield* ask(answered({ outcome: 'UNAVAILABLE', retryable: true })).outcome, 'Unverifiable', {
        reason: 'OWNER_UNAVAILABLE',
      });
      expectTagged(yield* ask({ outcome: 'ANSWERED' }).outcome, 'Unverifiable');
    }),
  );
});
