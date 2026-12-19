import { randomUUID } from 'node:crypto';

import { WORKLOAD_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import type { publishComposition } from './production-composition.fixture.ts';

/**
 * TEST-ONLY: what a Portal Auth source-worker delivery looks like to the Communications HTTP boundary, shared by the
 * production HTTP suite and the worker host scenario.
 */
export const SOURCE_MODULE = 'commerce.customer-context';
export const REQUEST_SOURCE = 'communications.core.request-source';
export const SUBMIT_PATH = '/communications/actions/submit-communication-request';
const SOURCE_APP = 'commerce-customer-context';
const SOURCE_JOB = 'commerce.customer-context.submit-portal-auth-communication-request';
const SOURCE_ADMISSION_WORKLOAD = 'commerce.customer-context.source-write';

/**
 * What the Shell and Core establish when the Portal Auth source worker delivers a request, written here as the rows Core's gate
 * reads (the Shell issuing the assertion and Core's native admission Action are NOT run, so these rows are seeded):
 * - a real `system` principal of the Tenant bound to the registered workload `communications.core.request-source`
 *   (`bound: false` leaves it unregistered);
 * - the original integration principal of the source application with its admission and owner bindings, and the open
 *   execution fence of its original admission;
 * - the source's own claimed Outbox delivery that the worker runs in (`processing`, not expired).
 */
export const bindWorkload = (tenantId: string, principalId: string, workload: string, incarnation: string) =>
  sql`insert into core.access_workload_bindings (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
      values (${randomUUID()}::uuid, ${tenantId}::uuid, ${principalId}::uuid, ${workload}, ${incarnation}::uuid, 'active')`;

export const seedSourceWorkerDelivery = (
  core: Effect.Success<ReturnType<typeof publishComposition>>['core'],
  tenantId: string,
  options: { readonly bound: boolean },
) =>
  Effect.gen(function* seedWorker() {
    const ids = {
      admissionInvocationId: randomUUID(),
      claimId: `claim-${randomUUID()}`,
      deliveryId: randomUUID(),
      domainEventId: randomUUID(),
      messageId: randomUUID(),
      originalPrincipalId: randomUUID(),
      originalWorkloadIncarnation: randomUUID(),
      ownerIncarnation: randomUUID(),
      principalId: randomUUID(),
      workerIncarnation: randomUUID(),
    };
    yield* core.transaction((transaction) =>
      Effect.gen(function* insertRows() {
        for (const [principalId, kind] of [
          [ids.principalId, 'system'],
          [ids.originalPrincipalId, 'integration'],
        ] as const) {
          // A scenario seeds several workers in one Tenant, so each system principal records a job of its own.
          const systemWorkloadKey = kind === 'system' ? `fixture.source-worker.${principalId}` : null;
          yield* transaction.execute(
            sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status, system_workload_key)
                values (${principalId}::uuid, ${tenantId}::uuid, ${kind}, 'FICTIONAL source application principal', 'active', ${systemWorkloadKey})`,
            'objects',
          );
        }
        if (options.bound) {
          yield* transaction.execute(
            bindWorkload(tenantId, ids.principalId, REQUEST_SOURCE, ids.workerIncarnation),
            'objects',
          );
        }
        yield* transaction.execute(
          bindWorkload(tenantId, ids.originalPrincipalId, REQUEST_SOURCE, ids.ownerIncarnation),
          'objects',
        );
        yield* transaction.execute(
          bindWorkload(tenantId, ids.originalPrincipalId, SOURCE_ADMISSION_WORKLOAD, ids.originalWorkloadIncarnation),
          'objects',
        );
        yield* transaction.execute(
          sql`insert into core.source_execution_fences (tenant_id, admission_invocation_id, state)
              values (${tenantId}::uuid, ${ids.admissionInvocationId}::uuid, 'open')`,
          'objects',
        );
        yield* transaction.execute(
          sql`insert into core.action_invocations (action_invocation_id, tenant_id, principal_id, auth_method, auth_context_ref,
                action_key, status, request_hash, started_at, completed_at)
              values (${ids.admissionInvocationId}::uuid, ${tenantId}::uuid, ${ids.originalPrincipalId}::uuid, 'system',
                ${`job:${SOURCE_ADMISSION_WORKLOAD}:run:${ids.admissionInvocationId}`}, 'commerce.customer-context.fictional-source-write',
                'succeeded', ${'a'.repeat(64)}, now() - interval '1 minute', now() - interval '1 minute')`,
          'objects',
        );
        yield* transaction.execute(
          sql`insert into core.domain_events (domain_event_id, tenant_id, action_invocation_id, producer_module_key, event_type,
                subject_module_key, subject_resource_type, subject_resource_id, payload_json)
              values (${ids.domainEventId}::uuid, ${tenantId}::uuid, ${ids.admissionInvocationId}::uuid, ${SOURCE_MODULE},
                'commerce.customer-context.fictional-source-event.v1', ${SOURCE_MODULE}, 'commerce.customer-context.fictional-source',
                'fictional-1', '{}'::jsonb)`,
          'objects',
        );
        yield* transaction.execute(
          sql`insert into core.outbox_messages (outbox_message_id, tenant_id, domain_event_id, producer_module_key, topic, payload_json)
              values (${ids.messageId}::uuid, ${tenantId}::uuid, ${ids.domainEventId}::uuid, ${SOURCE_MODULE},
                'commerce.customer-context.fictional-source-event.v1', '{}'::jsonb)`,
          'objects',
        );
        yield* transaction.execute(
          sql`insert into core.outbox_deliveries (outbox_delivery_id, outbox_message_id, worker_key, consumer_module_key, status,
                attempts_count, claimed_by, claimed_at, claim_expires_at)
              values (${ids.deliveryId}::uuid, ${ids.messageId}::uuid, ${SOURCE_JOB}, ${SOURCE_MODULE}, 'processing', 1,
                ${ids.claimId}, now(), now() + interval '1 hour')`,
          'objects',
        );
      }),
    );
    return ids;
  });

export interface SourceWorkerCall {
  readonly compositionRevision: string;
  readonly seed: Effect.Success<ReturnType<typeof seedSourceWorkerDelivery>>;
  readonly sourceBuildMarker: string;
  readonly sourceModule: string;
  readonly tenantId: string;
  readonly workloadKey: string;
}

/** The claims of one Shell-shaped workload assertion (version 4) of that delivery; the Shell issuing it is NOT run. */
export const sourceWorkerClaims = (input: SourceWorkerCall) => {
  const { seed } = input;
  return {
    compositionRevision: input.compositionRevision,
    principal: {
      authContextRef: `job:${SOURCE_JOB}:run:${seed.deliveryId}`,
      authMethod: 'system',
      principalId: seed.principalId,
      tenantId: input.tenantId,
    },
    targetBuildMarker: ultramodernApiMarker.buildMarker,
    ver: WORKLOAD_GATEWAY_ASSERTION_VERSION,
    workload: {
      admissionInvocationId: seed.admissionInvocationId,
      bindingIncarnation: seed.workerIncarnation,
      claimId: seed.claimId,
      declarationKey: 'communications.core.communication-request.submit',
      entrypointKey: 'communications.core.submit-communication-request',
      jobKey: SOURCE_JOB,
      legalEntityScope: 'optional',
      originalOwnerBindingIncarnation: seed.ownerIncarnation,
      originalPrincipalId: seed.originalPrincipalId,
      originalWorkloadBindingIncarnation: seed.originalWorkloadIncarnation,
      originalWorkloadKey: SOURCE_ADMISSION_WORKLOAD,
      runReference: seed.deliveryId,
      schemaVersion: '1',
      sourceAppId: SOURCE_APP,
      sourceBuildMarker: input.sourceBuildMarker,
      sourceMode: 'worker',
      workerKey: SOURCE_JOB,
      workerModuleKey: input.sourceModule,
      workloadKey: input.workloadKey,
    },
  };
};
