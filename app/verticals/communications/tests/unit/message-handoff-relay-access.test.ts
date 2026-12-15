import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import type { AccessDecisionPorts } from '@app/core-runtime/access/enforcement';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { relayMessageHandoffAction } from '../../src/actions/relay-message-handoff.action.ts';
import { prepareMessageHandoffWorker } from '../../src/workers/prepare-message-handoff.worker.ts';
import { requestMessageHandoffWorker } from '../../src/workers/request-message-handoff.worker.ts';
import { communicationsManifest } from '../../vertical.manifest.ts';

/**
 * [#1618] Who may ask for the first evaluation of a prepared intent: ONLY the registered handoff relay workload, decided
 * by Core's real access decision service from the workload registry (scripted here, as Core's registry answers it).
 */
const RELAY = 'communications.core.handoff-relay';
const PRINCIPAL = '77777777-7777-4777-8777-0000000000f1';
const TENANT = '11111111-1111-4111-8111-0000000000f1';
const OTHER_TENANT = '22222222-2222-4222-8222-0000000000f1';

const principalIn = (tenantId: string, authMethod: 'api_key' | 'session'): OperationalScope => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '99999999-9999-4999-8999-0000000000f1',
    authContextRef: 'fixture:handoff-relay',
    authMethod,
    principalId: PRINCIPAL,
    tenantId,
  }),
  correlationId: 'handoff-relay-access',
});

const neverAsked = (port: string) => Effect.die(`the workload path asked ${port}`);

const decide = (kind: 'agent' | 'human' | 'integration', keys: readonly string[], scope: OperationalScope) => {
  const ports: AccessDecisionPorts = {
    authorityFor: () => ({
      readCells: () => neverAsked('the grant cells'),
      readCellsMany: () => neverAsked('the grant cells'),
      readCompanyOwnership: () => neverAsked('company ownership'),
      readConnection: () => neverAsked('a connection'),
      readScope: () => neverAsked('the scope'),
      readTeamIds: () => neverAsked('the teams'),
    }),
    check: { checkBulk: () => neverAsked('the grant engine') },
    decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) },
    principalKinds: { readKind: () => Effect.succeed(Option.some(kind)) },
    workloadBindings: {
      readWorkloadAuthority: ({ principalId, tenantId }) =>
        Effect.succeed({
          activeCompanyIds: new Set(),
          workloadKeys: new Set(principalId === PRINCIPAL && tenantId === TENANT ? keys : []),
        }),
    },
  };
  return makeAccessDecisionService(ports)
    .decide({
      carrier: relayMessageHandoffAction.descriptor,
      legalEntityScope: relayMessageHandoffAction.descriptor.legalEntityScope,
      now: new Date('2026-11-30T12:00:00.000Z'),
      scope,
    })
    .pipe(Effect.map(({ outcome, reasons }) => [outcome, ...reasons.map(({ code }) => code)]));
};

describe('Who may run the handoff relay Action (#1618)', () => {
  it.effect('admits the integration principal bound to the relay workload in its Tenant', () =>
    Effect.gen(function* admitted() {
      expect(yield* decide('integration', [RELAY], principalIn(TENANT, 'api_key'))).toEqual([
        'ALLOWED',
        'allow.workload',
      ]);
    }),
  );

  it.effect('refuses a person, an unbound key, another workload and another Tenant', () =>
    Effect.gen(function* refused() {
      expect(yield* decide('human', [RELAY], principalIn(TENANT, 'session'))).toEqual(['DENIED', 'deny.workload_only']);
      expect(yield* decide('integration', [], principalIn(TENANT, 'api_key'))).toEqual([
        'DENIED',
        'deny.workload_unbound',
      ]);
      expect((yield* decide('agent', [], principalIn(TENANT, 'api_key')))[0]).toBe('DENIED');
      expect(
        yield* decide('integration', ['communications.core.messaging-adapter'], principalIn(TENANT, 'api_key')),
      ).toEqual(['DENIED', 'deny.workload_unbound']);
      expect(yield* decide('integration', [RELAY], principalIn(OTHER_TENANT, 'api_key'))).toEqual([
        'DENIED',
        'deny.workload_unbound',
      ]);
    }),
  );

  it('is a Tenant-wide, idempotent workload Action no person can be granted, with its own originator entry', () => {
    const { accessDeclaration, accessWorkload, idempotency, legalEntityScope } = relayMessageHandoffAction.descriptor;
    expect([accessDeclaration, accessWorkload?.workloads, idempotency, legalEntityScope]).toEqual([
      undefined,
      [RELAY],
      'required',
      'forbidden',
    ]);
    expect(communicationsManifest.originatorActions).toContain(relayMessageHandoffAction.descriptor.actionKey);
  });

  it('puts the relay between the prepared intent and the pre-handoff worker', () => {
    expect([requestMessageHandoffWorker.descriptor.topic, prepareMessageHandoffWorker.descriptor.topic]).toEqual([
      'communications.core.message-intent-prepared.v1',
      'communications.core.message-handoff-requested.v1',
    ]);
  });
});
