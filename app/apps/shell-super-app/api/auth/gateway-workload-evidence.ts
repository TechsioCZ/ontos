import { CoreDatabase } from '@app/core-runtime/db/client';
import { OntosModuleIdSchema, recoverSqlTransactionError } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import { RegisteredGatewayWorkloadSchema } from '@app/core-runtime/auth/system-principal-context-provenance';
import type {
  RegisteredGatewayInvitationHandoff,
  RegisteredGatewayWorkload,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { sql } from 'drizzle-orm';
import { Effect, Match, Option, Schema } from 'effect';

import type { ShellInstalledCatalog } from '../modules/installed-module-catalog.ts';
import {
  gatewayExecutorJobKey,
  gatewayRegisteredAdmissionOperationContractAllows,
  gatewayRegisteredOperationContractAllows,
  gatewayRegisteredWorkerOperationContractAllows,
} from './gateway-delegation-policy.ts';
import type { GatewayModuleBinding, GatewayRegisteredWorkloadRule } from './gateway-delegation-policy.ts';
import type { GatewayDelegationRequestPayload } from './gateway-delegation-issuer.ts';
import { GatewayDelegationError, delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import { INVITATION_EVIDENCE, invitationHandoffSigned, invitationRouteOf } from './gateway-invitation-route-scope.ts';

type WorkloadSubject = Extract<
  GatewayDelegationRequestPayload['subject'],
  { readonly _tag: 'RegisteredWorkload' | 'RegisteredAdmission' }
>;
type WorkerSubject = Extract<WorkloadSubject, { readonly _tag: 'RegisteredWorkload' }>;
const workloadFields = RegisteredGatewayWorkloadSchema.fields;
const actionKeySchema = Schema.NonEmptyString.pipe(
  Schema.brand('GatewaySourceActionKey'),
  Schema.decodeTo(Schema.String),
);
const legalEntityIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('GatewayLegalEntityId'),
  Schema.decodeTo(Schema.String),
);
const RowSchema = Schema.Struct({
  actionInvocationId: workloadFields.admissionInvocationId,
  bindingIncarnation: Schema.String.check(Schema.isUUID()),
  principalId: TrustedPrincipalContextSchema.fields.principalId,
});
const claimRowsSchema = Schema.Array(
  Schema.Struct({
    actionInvocationId: workloadFields.admissionInvocationId,
    consumerModuleKey: OntosModuleIdSchema,
    producerModuleKey: OntosModuleIdSchema,
    topic: Schema.NonEmptyString,
    workerKey: OntosModuleIdSchema,
  }),
);
const originalRowSchema = Schema.Struct({
  actionKey: actionKeySchema,
  bindingIncarnation: Schema.String.check(Schema.isUUID()),
  legalEntityId: Schema.OptionFromNullOr(legalEntityIdSchema),
  ownerBindingIncarnation: Schema.String.check(Schema.isUUID()),
  principalId: TrustedPrincipalContextSchema.fields.principalId,
  workloadKey: workloadFields.workloadKey,
});
type OriginalRow = typeof originalRowSchema.Type;
type SourceContract = ShellInstalledCatalog['contracts'][number];
const subjectMatchesRule = (subject: WorkloadSubject, rule: GatewayRegisteredWorkloadRule): boolean =>
  Match.value(subject).pipe(
    Match.tag(
      'RegisteredWorkload',
      (worker) => rule.workerKey === worker.workerKey && rule.sourceActionKey === undefined,
    ),
    Match.tag(
      'RegisteredAdmission',
      (admission) => rule.sourceActionKey === admission.sourceActionKey && rule.workerKey === undefined,
    ),
    Match.exhaustive,
  );
const sourceActionKeyOf = (subject: WorkloadSubject): Option.Option<string> =>
  Match.value(subject).pipe(
    Match.tag('RegisteredWorkload', Option.none<string>),
    Match.tag('RegisteredAdmission', (admission) => Option.some(admission.sourceActionKey)),
    Match.exhaustive,
  );
const runReferenceOf = (subject: WorkloadSubject): string =>
  Match.value(subject).pipe(
    Match.tag('RegisteredWorkload', (worker) => worker.deliveryId),
    Match.tag('RegisteredAdmission', (admission) => admission.actionInvocationId),
    Match.exhaustive,
  );
const originalIsAllowed = (
  original: OriginalRow,
  source: SourceContract,
  actionKey: Option.Option<string>,
): boolean => {
  const actions = new Set(source.manifest.originatorActions);
  return (
    actions.has(original.actionKey) &&
    (Option.isNone(actionKey) || original.actionKey === actionKey.value) &&
    source.manifest.publicSurface.actions.some(
      (action) =>
        action.actionKey === original.actionKey &&
        action.accessWorkload?.workloads.some((key) => key === original.workloadKey) === true,
    )
  );
};
const admissionAuthContextMatches = (subject: WorkloadSubject, authContextRef: string | undefined): boolean =>
  Match.value(subject).pipe(
    Match.tag('RegisteredWorkload', () => true),
    Match.tag(
      'RegisteredAdmission',
      (admission) =>
        admission.expectedAuthContextRef === undefined || admission.expectedAuthContextRef === authContextRef,
    ),
    Match.exhaustive,
  );

const isDeliveryId = Schema.is(Schema.String.check(Schema.isUUID()));
/** The issuing Action of one traced proof. */
const issuedRowsSchema = Schema.Array(
  Schema.Struct({
    issueActionInvocationId: workloadFields.admissionInvocationId,
    proofReference: Schema.NonEmptyString,
  }),
).check(Schema.isMaxLength(1));
/** The intent of one handoff delivery, and the run of the source delivery that submitted it. */
const acceptedRowsSchema = Schema.Array(
  Schema.Struct({
    intentId: Schema.NonEmptyString.pipe(Schema.brand('GatewayInvitationIntentId'), Schema.decodeTo(Schema.String)),
    sourceDeliveryId: Schema.NonEmptyString.pipe(
      Schema.brand('GatewayInvitationSourceDeliveryId'),
      Schema.decodeTo(Schema.String),
    ),
  }),
).check(Schema.isMaxLength(1));

/**
 * A source worker's delivery of one relayed proof reference (or the owner's outcome observer's delivery of its own,
 * debt-free copy, each worker only on its own topic), traced to the company-scoped Action that issued exactly that
 * proof: its own record names the company, and its own committed delivery message names the same invitation, proof,
 * Counterparty, Storefront and instants as the relayed reference.
 */
const invitationIssuedForCompany = (tenantId: string, legalEntityId: string, deliveryId: string) => sql`
  select issued.action_invocation_id::text as "issueActionInvocationId",
    im.payload_json ->> 'proofReference' as "proofReference"
  from core.outbox_deliveries d
  join core.outbox_messages m on m.outbox_message_id = d.outbox_message_id and m.tenant_id = ${tenantId}::uuid
  join core.domain_events e on e.domain_event_id = m.domain_event_id and e.tenant_id = m.tenant_id
  join core.action_invocations relay on relay.tenant_id = e.tenant_id
    and relay.action_invocation_id = e.action_invocation_id and relay.status = 'succeeded'
    and relay.action_key = ${INVITATION_EVIDENCE.relayAction}
  join core.domain_events ie on ie.tenant_id = m.tenant_id and ie.subject_module_key = ${INVITATION_EVIDENCE.customerContext}
    and ie.subject_resource_type = m.payload_json #>> '{delivery,invitationRef,resourceType}'
    and ie.subject_resource_id = m.payload_json #>> '{delivery,invitationRef,resourceId}'
  join core.action_invocations issued on issued.tenant_id = ie.tenant_id
    and issued.action_invocation_id = ie.action_invocation_id
    and issued.action_invocation_id::text = m.payload_json #>> '{delivery,issueActionInvocationId}'
    and issued.status = 'succeeded' and issued.legal_entity_id = ${legalEntityId}::uuid
    and issued.action_key in (${INVITATION_EVIDENCE.issueActions[0]}, ${INVITATION_EVIDENCE.issueActions[1]})
  join core.outbox_messages im on im.tenant_id = ie.tenant_id and im.domain_event_id = ie.domain_event_id
    and im.producer_module_key = ${INVITATION_EVIDENCE.customerContext}
    and im.topic = ${INVITATION_EVIDENCE.deliveryRequestedTopic}
  where d.outbox_delivery_id = ${deliveryId}::uuid
    and ((d.worker_key = ${INVITATION_EVIDENCE.sourceWorker} and m.topic = ${INVITATION_EVIDENCE.relayedReferenceTopic})
      or (d.worker_key = ${INVITATION_EVIDENCE.outcomeWorker} and m.topic = ${INVITATION_EVIDENCE.observationTopic}))
    and d.consumer_module_key = ${INVITATION_EVIDENCE.customerContext}
    and m.producer_module_key = ${INVITATION_EVIDENCE.customerContext}
    and m.payload_json #>> '{delivery,legalEntityId}' = ${legalEntityId}
    and im.payload_json ->> 'legalEntityId' = ${legalEntityId}
    and im.payload_json ->> 'proofReference' = m.payload_json #>> '{delivery,proofReference}'
    and im.payload_json -> 'invitationRef' = m.payload_json #> '{delivery,invitationRef}'
    and im.payload_json -> 'counterpartyRef' = m.payload_json #> '{delivery,counterpartyRef}'
    and im.payload_json ->> 'storefrontId' is not distinct from m.payload_json #>> '{delivery,storefrontId}'
    and im.payload_json ->> 'issuedAt' = m.payload_json #>> '{delivery,issuedAt}'
    and im.payload_json ->> 'expiresAt' = m.payload_json #>> '{delivery,expiresAt}'
  limit 1
`;

/**
 * A handoff delivery the relay queued for one intent, traced to the submit that accepted that intent in the same
 * company: the answer is the source worker's delivery which submitted it, which must itself prove the company.
 */
const invitationIntentAcceptedForCompany = (tenantId: string, legalEntityId: string, deliveryId: string) => sql`
  select substr(accepted.auth_context_ref, ${INVITATION_EVIDENCE.sourceRunPrefix.length + 1}) as "sourceDeliveryId",
    pe.subject_resource_id as "intentId"
  from core.outbox_deliveries d
  join core.outbox_messages m on m.outbox_message_id = d.outbox_message_id and m.tenant_id = ${tenantId}::uuid
  join core.domain_events e on e.domain_event_id = m.domain_event_id and e.tenant_id = m.tenant_id
  join core.action_invocations relay on relay.tenant_id = e.tenant_id
    and relay.action_invocation_id = e.action_invocation_id and relay.status = 'succeeded'
    and relay.action_key = ${INVITATION_EVIDENCE.handoffRelayAction}
  join core.domain_events pe on pe.tenant_id = m.tenant_id
    and pe.subject_module_key = ${INVITATION_EVIDENCE.intentModule}
    and pe.subject_resource_type = ${INVITATION_EVIDENCE.intentResourceType}
    and pe.subject_resource_id = m.payload_json ->> 'intentId'
    and pe.producer_module_key = ${INVITATION_EVIDENCE.intentModule}
    and pe.event_type = ${INVITATION_EVIDENCE.intentPreparedEvent}
  join core.action_invocations accepted on accepted.tenant_id = pe.tenant_id
    and accepted.action_invocation_id = pe.action_invocation_id and accepted.status = 'succeeded'
    and accepted.action_key = ${INVITATION_EVIDENCE.submitAction} and accepted.auth_method = 'system'
    and accepted.legal_entity_id = ${legalEntityId}::uuid
    and starts_with(accepted.auth_context_ref, ${INVITATION_EVIDENCE.sourceRunPrefix})
  where d.outbox_delivery_id = ${deliveryId}::uuid and d.worker_key = ${INVITATION_EVIDENCE.handoffWorker}
    and d.consumer_module_key = ${INVITATION_EVIDENCE.intentModule}
    and m.producer_module_key = ${INVITATION_EVIDENCE.intentModule}
    and m.topic = ${INVITATION_EVIDENCE.handoffRequestedTopic}
    and m.payload_json ->> 'legalEntityId' = ${legalEntityId}
  limit 1
`;

/** The one row a proof query answered, or none; an unreadable answer is unavailable, never a proof. */
const evidenceRowOf = <Row, Failure>(
  rowsSchema: Schema.ConstraintDecoder<readonly Row[]>,
  rows: Effect.Effect<unknown, Failure>,
) =>
  rows.pipe(
    Effect.mapError(delegationUnavailable),
    Effect.flatMap((answered) =>
      Schema.decodeUnknownEffect(rowsSchema)(answered).pipe(Effect.mapError(delegationUnavailable)),
    ),
    Effect.map(([row]) => row),
  );

const workerSubjectOf = (subject: WorkloadSubject): Option.Option<WorkerSubject> =>
  Match.value(subject).pipe(
    Match.tag('RegisteredWorkload', (worker) => Option.some(worker)),
    Match.tag('RegisteredAdmission', () => Option.none()),
    Match.exhaustive,
  );

/**
 * A company the originating Action never had is admitted only for a tenant-wide original on the reviewed invitation
 * chain, and only for the company Core recorded on the Action that issued the invitation.
 */
const invitationCallOf = (
  subject: WorkloadSubject,
  original: OriginalRow,
  rule: GatewayRegisteredWorkloadRule,
  audience: string,
  sourceAppId: string,
) => {
  const worker = Option.getOrUndefined(workerSubjectOf(subject));
  const route =
    worker === undefined || Option.isSome(original.legalEntityId)
      ? undefined
      : invitationRouteOf({
          audience,
          declarationKey: rule.declarationKey,
          entrypointKey: rule.entrypointKey,
          originalActionKey: original.actionKey,
          schemaVersion: rule.schemaVersion,
          sourceAppId,
          workerKey: worker.workerKey,
          workloadKey: rule.workloadKey,
        });
  return route === undefined || worker === undefined ? undefined : { route, worker };
};

/** What the release is told of the handoff it serves, when this deployment signs it (#2380). */
const signedHandoffOf = Effect.fnUntraced(function* signedHandoffOf(
  route: NonNullable<ReturnType<typeof invitationRouteOf>>,
  accepted: { readonly intentId: string } | undefined,
  issued: Omit<RegisteredGatewayInvitationHandoff, 'intentId'>,
) {
  return accepted !== undefined && route.signsHandoff === true && (yield* invitationHandoffSigned)
    ? Option.some<RegisteredGatewayInvitationHandoff>({ intentId: accepted.intentId, ...issued })
    : Option.none<RegisteredGatewayInvitationHandoff>();
});

const completeWorkload = (
  subject: WorkloadSubject,
  moduleKey: string,
  admitted: RegisteredGatewayWorkload,
  invitationHandoff: Option.Option<RegisteredGatewayInvitationHandoff>,
): RegisteredGatewayWorkload => {
  const workload = Option.match(invitationHandoff, {
    onNone: () => admitted,
    onSome: (handoff) => ({ ...admitted, invitationHandoff: handoff }),
  });
  const scoped = subject.legalEntityId === undefined ? workload : { ...workload, legalEntityId: subject.legalEntityId };
  return Match.value(subject).pipe(
    Match.tag('RegisteredWorkload', (worker) => ({
      ...scoped,
      claimId: worker.claimId,
      workerKey: worker.workerKey,
      workerModuleKey: moduleKey,
    })),
    Match.tag('RegisteredAdmission', () => scoped),
    Match.exhaustive,
  );
};

/** Independently proves a current durable delivery, exact source/destination contract and one enrolled system actor. */
export const admitRegisteredGatewayWorkload = Effect.fn('GatewayDelegation.admitRegisteredWorkload')(
  function* admitRegisteredWorkload(input: {
    readonly audience: string;
    readonly binding: GatewayModuleBinding;
    readonly installed: ShellInstalledCatalog;
    readonly subject: WorkloadSubject;
  }) {
    const { binding, installed, subject } = input;
    const source = installed.contracts.find((contract) => contract.deployment.appId === binding.sourceAppId);
    const destination = installed.contracts.find((contract) => contract.deployment.appId === input.audience);
    const candidates = (binding.registeredWorkloads ?? []).filter(
      (rule) =>
        rule.recoveryOf === undefined &&
        rule.allowRecoverySource !== true &&
        rule.audience === input.audience &&
        subjectMatchesRule(subject, rule) &&
        rule.declarationKey === subject.declarationKey,
    );
    const [rule] = candidates;
    if (
      candidates.length !== 1 ||
      rule === undefined ||
      source === undefined ||
      destination === undefined ||
      binding.compositionRevision !== installed.composition.revision ||
      binding.sourceBuildMarker !== source.deployment.buildMarker
    ) {
      return yield* delegationForbidden();
    }
    if (
      subject.operationRequirementKey === undefined &&
      !gatewayRegisteredOperationContractAllows(source, destination, rule, subject.legalEntityId)
    ) {
      return yield* delegationForbidden();
    }
    const database = yield* CoreDatabase;
    return yield* database.executor
      .transaction(
        Effect.fn('GatewayDelegation.workloadEvidence')(function* workloadEvidence(transaction) {
          yield* transaction
            .execute(
              sql`select set_config('ontos.tenant_id', ${subject.tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
              'objects',
            )
            .pipe(recoverSqlTransactionError, Effect.mapError(delegationUnavailable));
          const runReference = runReferenceOf(subject);
          const actionInvocationId = yield* Match.value(subject).pipe(
            Match.tag('RegisteredAdmission', (admission) => Effect.succeed(admission.actionInvocationId)),
            Match.tag(
              'RegisteredWorkload',
              Effect.fn('GatewayDelegation.workerAdmission')(function* workerAdmission(worker: WorkerSubject) {
                const claims = yield* transaction
                  .execute(
                    sql`
        select e.action_invocation_id as "actionInvocationId", d.worker_key as "workerKey", d.consumer_module_key as "consumerModuleKey", m.producer_module_key as "producerModuleKey", m.topic
        from core.outbox_deliveries d
        join core.outbox_messages m on m.outbox_message_id = d.outbox_message_id
        join core.domain_events e on e.domain_event_id = m.domain_event_id and e.tenant_id = m.tenant_id
        where d.outbox_delivery_id = ${runReference}::uuid
          and d.worker_key = ${worker.workerKey} and d.consumer_module_key = ${source.manifest.module.id}
          and m.producer_module_key = ${source.manifest.module.id} and m.tenant_id = ${worker.tenantId}::uuid
          and d.status = 'processing' and d.claimed_by = ${worker.claimId} and d.claim_expires_at > now()
        limit 2
      `,
                    'objects',
                  )
                  .pipe(
                    recoverSqlTransactionError,
                    Effect.mapError(delegationUnavailable),
                    Effect.flatMap((rows) =>
                      Schema.decodeUnknownEffect(claimRowsSchema)(rows).pipe(Effect.mapError(delegationUnavailable)),
                    ),
                  );
                const [claim] = claims;
                if (claims.length !== 1 || claim === undefined) {
                  return yield* delegationForbidden();
                }
                if (
                  worker.operationRequirementKey !== undefined &&
                  !gatewayRegisteredWorkerOperationContractAllows(source, destination, rule, worker.legalEntityId, {
                    ...claim,
                    requirementKey: worker.operationRequirementKey,
                  })
                ) {
                  return yield* delegationForbidden();
                }
                return claim.actionInvocationId;
              }),
            ),
            Match.exhaustive,
          );
          const systems = yield* transaction
            .execute(
              sql`
      select b.incarnation as "bindingIncarnation", p.principal_id as "principalId", ${actionInvocationId} as "actionInvocationId"
      from core.access_workload_bindings b
      join core.tenants t on t.tenant_id = b.tenant_id and t.status = 'active'
      join core.principals p on p.tenant_id = b.tenant_id and p.principal_id = b.principal_id and p.kind = 'system' and p.status = 'active'
        and p.system_workload_key = coalesce(${gatewayExecutorJobKey(installed, rule.jobKey)}::text, p.system_workload_key)
      where b.tenant_id = ${subject.tenantId}::uuid and b.workload_key = ${rule.workloadKey} and b.status = 'active'
      limit 2
    `,
              'objects',
            )
            .pipe(
              recoverSqlTransactionError,
              Effect.mapError(delegationUnavailable),
              Effect.flatMap((rows) =>
                Schema.decodeUnknownEffect(Schema.Array(RowSchema))(rows).pipe(Effect.mapError(delegationUnavailable)),
              ),
            );
          const [row] = systems;
          if (
            systems.length !== 1 ||
            row === undefined ||
            (subject.expectedPrincipalId !== undefined && row.principalId !== subject.expectedPrincipalId)
          ) {
            return yield* delegationForbidden();
          }
          // The admitted integration identity outlives ingress credential rotation. Only its current
          // registered source workload and active Principal govern fresh effects.
          const originals = yield* transaction
            .execute(
              sql`
      select i.action_key as "actionKey", i.principal_id as "principalId", i.legal_entity_id as "legalEntityId",
        b.workload_key as "workloadKey", b.incarnation as "bindingIncarnation", ob.incarnation as "ownerBindingIncarnation"
      from core.action_invocations i
      join core.principals p on p.tenant_id = i.tenant_id and p.principal_id = i.principal_id
        and p.kind = 'integration' and p.status = 'active'
      join core.access_workload_bindings b on b.tenant_id = p.tenant_id and b.principal_id = p.principal_id and b.status = 'active'
      join core.access_workload_bindings ob on ob.tenant_id = p.tenant_id and ob.principal_id = p.principal_id and ob.status = 'active' and ob.workload_key = ${rule.workloadKey}
      where i.tenant_id = ${subject.tenantId}::uuid and i.action_invocation_id = ${row.actionInvocationId}::uuid and i.status = 'succeeded'
    `,
              'objects',
            )
            .pipe(
              recoverSqlTransactionError,
              Effect.mapError(delegationUnavailable),
              Effect.flatMap((result) =>
                Schema.decodeUnknownEffect(Schema.Array(originalRowSchema))(result).pipe(
                  Effect.mapError(delegationUnavailable),
                ),
              ),
            );
          const actionKey = sourceActionKeyOf(subject);
          const eligible = originals.filter((original) => originalIsAllowed(original, source, actionKey));
          const [original] = eligible;
          if (eligible.length !== 1 || original === undefined) {
            return yield* delegationForbidden();
          }
          // The proof this handoff was traced to; signed only for the one Read that compares it (#2380).
          let invitationHandoff = Option.none<RegisteredGatewayInvitationHandoff>();
          if (
            subject.legalEntityId !== undefined &&
            Option.getOrUndefined(original.legalEntityId) !== subject.legalEntityId
          ) {
            const { legalEntityId } = subject;
            const call = invitationCallOf(subject, original, rule, input.audience, binding.sourceAppId);
            if (call === undefined) {
              return yield* delegationForbidden();
            }
            const { route, worker } = call;
            const accepted =
              route.hop === 'SOURCE'
                ? undefined
                : yield* evidenceRowOf(
                    acceptedRowsSchema,
                    transaction
                      .execute(
                        invitationIntentAcceptedForCompany(worker.tenantId, legalEntityId, worker.deliveryId),
                        'objects',
                      )
                      .pipe(recoverSqlTransactionError),
                  );
            const sourceDeliveryId = route.hop === 'SOURCE' ? worker.deliveryId : accepted?.sourceDeliveryId;
            if (!isDeliveryId(sourceDeliveryId)) {
              return yield* delegationForbidden();
            }
            const issued = yield* evidenceRowOf(
              issuedRowsSchema,
              transaction
                .execute(invitationIssuedForCompany(worker.tenantId, legalEntityId, sourceDeliveryId), 'objects')
                .pipe(recoverSqlTransactionError),
            );
            if (issued === undefined) {
              return yield* delegationForbidden();
            }
            invitationHandoff = yield* signedHandoffOf(route, accepted, issued);
          }
          const admissionContractAllows = Match.value(subject).pipe(
            Match.tag('RegisteredWorkload', () => true),
            Match.tag(
              'RegisteredAdmission',
              (admission) =>
                admission.operationRequirementKey === undefined ||
                gatewayRegisteredAdmissionOperationContractAllows(source, destination, rule, admission.legalEntityId, {
                  admissionActionKey: original.actionKey,
                  requirementKey: admission.operationRequirementKey,
                }),
            ),
            Match.exhaustive,
          );
          if (!admissionContractAllows) {
            return yield* delegationForbidden();
          }
          if (subject.legalEntityId !== undefined) {
            const companies = yield* transaction
              .execute(
                sql`select legal_entity_id from core.legal_entities where tenant_id = ${subject.tenantId}::uuid and legal_entity_id = ${subject.legalEntityId}::uuid and status = 'active'`,
                'objects',
              )
              .pipe(recoverSqlTransactionError, Effect.mapError(delegationUnavailable));
            if (companies.length !== 1) {
              return yield* delegationForbidden();
            }
          }
          const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
            authContextRef: `job:${rule.jobKey}:run:${runReference}`,
            authMethod: 'system',
            principalId: row.principalId,
            tenantId: subject.tenantId,
          }).pipe(Effect.mapError(delegationForbidden));
          if (!admissionAuthContextMatches(subject, principal.authContextRef)) {
            return yield* delegationForbidden();
          }
          const workload: RegisteredGatewayWorkload = {
            admissionInvocationId: actionInvocationId,
            bindingIncarnation: row.bindingIncarnation,
            declarationKey: rule.declarationKey,
            entrypointKey: rule.entrypointKey,
            jobKey: rule.jobKey,
            legalEntityScope: rule.legalEntityScope,
            originalOwnerBindingIncarnation: original.ownerBindingIncarnation,
            originalPrincipalId: original.principalId,
            originalWorkloadBindingIncarnation: original.bindingIncarnation,
            originalWorkloadKey: original.workloadKey,
            runReference,
            schemaVersion: rule.schemaVersion,
            sourceAppId: binding.sourceAppId,
            sourceBuildMarker: binding.sourceBuildMarker,
            sourceMode: Match.value(subject).pipe(
              Match.tag('RegisteredWorkload', () => 'worker' as const),
              Match.tag('RegisteredAdmission', () => 'admission' as const),
              Match.exhaustive,
            ),
            workloadKey: rule.workloadKey,
          };
          return {
            principal,
            sourceKey: runReference,
            workload: completeWorkload(subject, source.manifest.module.id, workload, invitationHandoff),
          };
        }),
      )
      .pipe(
        recoverSqlTransactionError,
        Effect.mapError((cause) => (Schema.is(GatewayDelegationError)(cause) ? cause : delegationUnavailable(cause))),
      );
  },
);
