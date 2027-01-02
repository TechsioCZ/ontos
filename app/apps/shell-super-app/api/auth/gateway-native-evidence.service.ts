import { symmyCustomerExportWorkload, symmySourceNameOwnershipCallAllows } from '../symmy/native-evidence-policy.ts';
import { resolveReceiverExecutorEnrollment } from '@app/core-runtime/modules/manifest';
import type {
  DispatchContract,
  DispatchSelection,
  GatewayNativeEvidenceOperations,
  NativeAssertionInput,
  NativeRecoveryInput,
  NativeWorkloadInput,
  OriginalAction,
  RecoverySource,
  RouteSourceWorkloads,
  WorkloadSubject,
} from './gateway-native-evidence.ts';
import { OntosModuleIdSchema, recoverSqlTransactionError } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import { internalWorkloadPrincipalId } from '@app/core-runtime/auth/module-credentials';
import { selectWorkloadExecutors } from '@app/core-runtime/access/enforcement';
import { RegisteredGatewayWorkloadSchema } from '@app/core-runtime/auth/system-principal-context-provenance';
import type {
  RegisteredGatewayInvitationHandoff,
  RegisteredGatewayWorkload,
  RegisteredGatewayRouteScope,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CoreDatabase } from '@app/core-runtime/db/client';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect, Layer, Match, Option, Predicate, Schema } from 'effect';
import type { ShellInstalledCatalog } from '../modules/installed-module-catalog.ts';
import { GatewayDelegationError, delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import {
  gatewayRegisteredAdmissionOperationContractAllows,
  gatewayRegisteredWorkerOperationContractAllows,
} from './gateway-delegation-policy.ts';
import type { GatewayRegisteredWorkloadRule } from './gateway-delegation-policy.ts';
import type { PaymentRouteWorkload } from './gateway-payment-route-errors.ts';
import { PaymentRouteWorkloadSchema, forbidden, unavailable } from './gateway-payment-route-errors.ts';
import {
  registeredAssertionPrincipalEligibility,
  registeredRecoveryReceiverStatement,
} from './gateway-native-enrollment-sql.service.ts';
import { GatewayNativeEvidence } from './gateway-native-evidence.ts';
import { INVITATION_EVIDENCE, invitationHandoffSigned, invitationRouteOf } from './gateway-invitation-route-scope.ts';

type InstalledContract = ShellInstalledCatalog['contracts'][number];
const paymentSourceWorkload = 'payment.source-ingress';
/** This new original Read remains authorized only in its currently registered company. */
const originalCustomerExportCompany = (legalEntityId: string) => sql`exists (
  select 1 from core.access_workload_company_bindings original_company
  join core.legal_entities original_legal_entity
    on original_legal_entity.tenant_id=original_company.tenant_id
    and original_legal_entity.legal_entity_id=original_company.legal_entity_id
    and original_legal_entity.status='active'
  where original_company.tenant_id=original_binding.tenant_id
    and original_company.workload_binding_id=original_binding.binding_id
    and original_company.status='active' and original_company.legal_entity_id=${legalEntityId}::uuid
)`;
/** Every export receiver, SYSTEM included, needs its own exact binding registered for this company. */
const nativeExportCompanyRegistration = (bindingAlias: 'b' | 'current_source', legalEntityId: string) => {
  const binding = sql.raw(bindingAlias);
  return sql`exists (
    select 1 from core.access_workload_company_bindings receiver_company
    join core.legal_entities receiver_legal_entity
      on receiver_legal_entity.tenant_id=receiver_company.tenant_id
      and receiver_legal_entity.legal_entity_id=receiver_company.legal_entity_id
      and receiver_legal_entity.status='active'
    where receiver_company.tenant_id=${binding}.tenant_id
      and receiver_company.workload_binding_id=${binding}.binding_id
      and receiver_company.status='active' and receiver_company.legal_entity_id=${legalEntityId}::uuid
  )`;
};
/** Payment admission needs both its ingress workload and current source-owner authority, even after ingress. */
const originalPaymentAuthority = (principal: 'p' | 'original', workload: SQL) => {
  const original = sql.raw(principal);
  const paymentWorkloads = sql.join(
    PaymentRouteWorkloadSchema.literals.map((key) => sql`${key}`),
    sql`, `,
  );
  return sql`(
    ${workload} not in (${paymentWorkloads}) or exists (
      select 1 from core.access_workload_bindings original_payment_source
      where original_payment_source.tenant_id=${original}.tenant_id
        and original_payment_source.principal_id=${original}.principal_id
        and original_payment_source.workload_key=${paymentSourceWorkload}
        and original_payment_source.status='active'
    )
  )`;
};
/** A finite receiver contract may project a verified company-scoped source into a tenant-only operation. */
const targetWorkloadScope = ({
  // Only the invitation owner compares it: a follow-up call of that owner is about no handoff, so no receiver of one
  // has to know the field (#2380).
  invitationHandoff: _sourceInvitationHandoff,
  ...workload
}: RegisteredGatewayWorkload): RegisteredGatewayWorkload => {
  if (workload.legalEntityScope !== 'forbidden') {
    return workload;
  }
  const { legalEntityId: _sourceLegalEntityId, ...tenantWorkload } = workload;
  return tenantWorkload;
};

const recoveryRunReference = (source: RecoverySource): string =>
  Match.value(source).pipe(
    Match.tag('Worker', (worker) => worker.deliveryId),
    Match.tag('HistoricalDelivery', (delivery) => delivery.deliveryId),
    Match.tag('Admission', (admission) => admission.actionInvocationId),
    Match.exhaustive,
  );

const recoveryMode = (source: RecoverySource): RegisteredGatewayWorkload['sourceMode'] =>
  Match.value(source).pipe(
    Match.tag('Worker', () => 'worker' as const),
    Match.tag('HistoricalDelivery', () => 'historical_delivery' as const),
    Match.tag('Admission', () => 'admission' as const),
    Match.exhaustive,
  );

const recoveryWorkloadScope = (
  source: RecoverySource,
  moduleKey: string,
  workload: RegisteredGatewayWorkload,
): RegisteredGatewayWorkload => {
  const scoped = source.legalEntityId === undefined ? workload : { ...workload, legalEntityId: source.legalEntityId };
  return Match.value(source).pipe(
    Match.tag('Worker', (worker) => ({
      ...scoped,
      claimId: worker.claimId,
      workerKey: worker.workerKey,
      workerModuleKey: moduleKey,
    })),
    Match.tag('HistoricalDelivery', (delivery) => ({
      ...scoped,
      workerKey: delivery.workerKey,
      workerModuleKey: moduleKey,
    })),
    Match.tag('Admission', () => scoped),
    Match.exhaustive,
  );
};

const makeSelectOnwardNativeReadReceiver = (database: CoreDatabase['Service']) => {
  const receiverSchema = Schema.Struct({
    bindingIncarnation: Schema.String.check(Schema.isUUID()),
    principalId: TrustedPrincipalContextSchema.fields.principalId,
  });
  /** Redemption of the source's signed native binding and original admission precedes independent receiver selection. */
  return Effect.fn('GatewayDelegation.selectOnwardNativeReadReceiver')(function* select(input: {
    readonly principal: TrustedPrincipalContext;
    readonly routeScope: RegisteredGatewayRouteScope;
    readonly workloadKey: string;
  }) {
    const native = input.routeScope.nativeReadReceiver;
    const company = input.routeScope.legalEntityId;
    if (
      native === undefined ||
      company === undefined ||
      native.enrollmentLegalEntityId !== company ||
      (native.originalWorkloadKey === symmyCustomerExportWorkload) !==
        (input.routeScope.routeKey === 'adminCustomerExport')
    ) {
      return yield* delegationForbidden('workload_binding_not_active')();
    }
    const tenant = input.principal.tenantId;
    // Alias arguments are private constants, never request-controlled SQL.
    const eligible = (
      principalAlias: 'source_principal' | 'receiver',
      bindingAlias: 'current_source' | 'b',
      key: string,
    ) => {
      const p = sql.raw(principalAlias);
      const b = sql.raw(bindingAlias);
      const systemCount = sql`(
        select count(*) from core.access_workload_bindings sb
        join core.principals sp on sp.tenant_id=sb.tenant_id and sp.principal_id=sb.principal_id
          and sp.kind='system' and sp.status='active'
        where sb.tenant_id=${tenant}::uuid and sb.workload_key=${key} and sb.status='active'
      )`;
      const nativeEligibility = sql`(
        (${p}.kind='system' and ${systemCount}=1) or (
          ${systemCount}=0 and ${p}.kind='service' and ${p}.platform_role='internal_workload'
          and ${p}.principal_id=${internalWorkloadPrincipalId({ legalEntityId: company, tenantId: tenant, workloadKey: key })}::uuid
          and exists (
            select 1 from core.access_workload_company_bindings cb
            where cb.tenant_id=${b}.tenant_id and cb.workload_binding_id=${b}.binding_id
              and cb.status='active' and cb.legal_entity_id=${company}::uuid
          )
        )
      )`;
      return native.originalWorkloadKey === symmyCustomerExportWorkload
        ? sql`${nativeEligibility} and ${nativeExportCompanyRegistration(bindingAlias, company)}`
        : nativeEligibility;
    };
    const rows = yield* database.executor
      .transaction(
        Effect.fn('GatewayDelegation.onwardNativeReadEvidence')(function* evidence(transaction) {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id', ${tenant}, true), set_config('ontos.legal_entity_id', '', true)`,
            'objects',
          );
          return yield* transaction.execute(
            sql`
          select receiver.principal_id as "principalId", b.incarnation as "bindingIncarnation"
          from core.access_workload_bindings b
          join core.tenants t on t.tenant_id=b.tenant_id and t.status='active'
          join core.legal_entities company on company.tenant_id=t.tenant_id
            and company.legal_entity_id=${company}::uuid and company.status='active'
          join core.principals receiver on receiver.tenant_id=t.tenant_id
            and receiver.principal_id=b.principal_id and receiver.status='active'
          join core.principals source_principal on source_principal.tenant_id=t.tenant_id
            and source_principal.principal_id=${input.principal.principalId}::uuid and source_principal.status='active'
          join core.access_workload_bindings current_source on current_source.tenant_id=t.tenant_id
            and current_source.principal_id=source_principal.principal_id and current_source.status='active'
            and current_source.workload_key=${native.workloadKey}
            and current_source.incarnation=${native.bindingIncarnation}::uuid
          join core.principals original on original.tenant_id=t.tenant_id
            and original.principal_id=${native.originalPrincipalId}::uuid
            and original.kind='integration' and original.status='active'
          join core.access_workload_bindings original_binding on original_binding.tenant_id=t.tenant_id
            and original_binding.principal_id=original.principal_id and original_binding.status='active'
            and original_binding.workload_key=${native.originalWorkloadKey}
            and original_binding.incarnation=${native.originalWorkloadBindingIncarnation}::uuid
            ${native.originalWorkloadKey === symmyCustomerExportWorkload ? sql`and ${originalCustomerExportCompany(company)}` : sql``}
          where b.tenant_id=${tenant}::uuid and b.workload_key=${input.workloadKey} and b.status='active'
            and ${eligible('source_principal', 'current_source', native.workloadKey)}
            and ${eligible('receiver', 'b', input.workloadKey)}
          limit 2`,
            'objects',
          );
        }),
      )
      .pipe(
        recoverSqlTransactionError,
        Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
        Effect.flatMap((records) =>
          Schema.decodeUnknownEffect(Schema.Array(receiverSchema))(records).pipe(
            Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
          ),
        ),
      );
    const [receiver] = rows;
    if (rows.length !== 1 || receiver === undefined) {
      return yield* delegationForbidden('workload_binding_not_active')();
    }
    return receiver;
  });
};

const makeValidateCurrentHuman = (database: CoreDatabase['Service']) =>
  Effect.fn('OrganizationGovernanceEvidence.currentHuman')(function* human(principal: TrustedPrincipalContext) {
    yield* database.executor
      .transaction(
        Effect.fn('OrganizationGovernanceEvidence.nativeHuman')(function* native(transaction) {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id',${principal.tenantId},true),set_config('ontos.legal_entity_id',${principal.legalEntityId ?? ''},true)`,
            'objects',
          );
          const namespace =
            principal.authenticationNamespaceId === undefined
              ? sql`true`
              : sql`b.authentication_namespace_id=${principal.authenticationNamespaceId}`;
          const rows = yield* transaction.execute(
            sql`
      select p.principal_id
      from core.principals p
      join core.tenants t on t.tenant_id=p.tenant_id and t.status='active'
      join core.principal_auth_bindings b on b.tenant_id=p.tenant_id and b.principal_id=p.principal_id
        and b.principal_auth_binding_id=${principal.authBindingId}::uuid and b.status='active' and b.revoked_at is null
      join core.legal_entities l on l.tenant_id=p.tenant_id and l.legal_entity_id=${principal.legalEntityId}::uuid and l.status='active'
      where p.tenant_id=${principal.tenantId}::uuid and p.principal_id=${principal.principalId}::uuid
        and p.kind='human' and p.status='active' and ${namespace}
        and b.subject_type=${principal.authMethod === 'session' ? 'user' : 'api_key'}
      limit 2`,
            'objects',
          );
          if (rows.length !== 1) {
            return yield* delegationForbidden('organization_governance_not_admitted')();
          }
          return yield* Effect.void;
        }),
      )
      .pipe(
        recoverSqlTransactionError,
        Effect.mapError((cause) =>
          Schema.is(GatewayDelegationError)(cause)
            ? cause
            : delegationUnavailable('source_evidence_unavailable')(cause),
        ),
      );
  });

const makeValidatePaymentRoutePrincipal = (database: CoreDatabase['Service']) =>
  Effect.fn('PaymentRouteScope.validatePrincipal')(function* validatePrincipal(
    candidate: TrustedPrincipalContext,
    requestedWorkload: PaymentRouteWorkload,
  ) {
    const workload = yield* Schema.decodeUnknownEffect(PaymentRouteWorkloadSchema)(requestedWorkload).pipe(
      Effect.mapError(forbidden),
    );
    const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(candidate).pipe(
      Effect.mapError(forbidden),
    );
    if (
      principal.authMethod !== 'api_key' ||
      principal.legalEntityId !== undefined ||
      principal.authBindingId === undefined ||
      principal.authContextRef === undefined ||
      !principal.authContextRef.startsWith('better-auth-api-key:')
    ) {
      return yield* Effect.fail(forbidden());
    }
    const providerKeyId = principal.authContextRef.slice('better-auth-api-key:'.length);
    const eligible = yield* database.executor
      .transaction(
        Effect.fn('PaymentRouteScope.nativeIdentity')(function* nativeIdentity(transaction) {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id', ${principal.tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
            'objects',
          );
          return yield* transaction.execute(
            sql`
      select p.principal_id
      from core.principals p
      join core.tenants t on t.tenant_id=p.tenant_id and t.status='active'
      join core.principal_auth_bindings a on a.tenant_id=p.tenant_id and a.principal_id=p.principal_id
        and a.principal_auth_binding_id=${principal.authBindingId}::uuid and a.status='active' and a.revoked_at is null
        and a.subject_type='api_key' and a.provider='better_auth' and a.provider_subject_id=${providerKeyId}
        and a.authentication_namespace_id=${principal.authenticationNamespaceId ?? ''}
      where p.tenant_id=${principal.tenantId}::uuid and p.principal_id=${principal.principalId}::uuid
        and p.kind='integration' and p.status='active'
        and exists(select 1 from core.access_workload_bindings w where w.tenant_id=p.tenant_id and w.principal_id=p.principal_id
          and w.status='active' and w.workload_key=${workload})
        and exists(select 1 from core.access_workload_bindings s where s.tenant_id=p.tenant_id and s.principal_id=p.principal_id
          and s.status='active' and s.workload_key=${paymentSourceWorkload})
      limit 2`,
            'objects',
          );
        }),
      )
      .pipe(recoverSqlTransactionError, Effect.mapError(unavailable));
    if (eligible.length !== 1) {
      return yield* Effect.fail(forbidden());
    }
    return principal;
  });

const makeValidateRoutePrincipal = (database: CoreDatabase['Service']) =>
  Effect.fn('SymmyRouteScope.validatePrincipal')(function* validatePrincipal(
    candidate: TrustedPrincipalContext,
    source: RouteSourceWorkloads,
  ) {
    const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(candidate).pipe(
      Effect.mapError(delegationForbidden('symmy_route_not_admitted')),
    );
    if (
      principal.authMethod !== 'api_key' ||
      principal.legalEntityId !== undefined ||
      principal.authBindingId === undefined ||
      principal.authContextRef === undefined ||
      !principal.authContextRef.startsWith('better-auth-api-key:')
    ) {
      return yield* delegationForbidden('symmy_route_not_admitted')();
    }
    const providerKeyId = principal.authContextRef.slice('better-auth-api-key:'.length);
    const eligible = yield* database.executor
      .transaction(
        Effect.fn('SymmyRouteScope.nativeIdentity')(function* nativeIdentity(transaction) {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id', ${principal.tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
            'objects',
          );
          return yield* transaction.execute(
            sql`
      select p.principal_id
      from core.principals p
      join core.tenants t on t.tenant_id=p.tenant_id and t.status='active'
      join core.principal_auth_bindings a on a.tenant_id=p.tenant_id and a.principal_id=p.principal_id
        and a.principal_auth_binding_id=${principal.authBindingId}::uuid and a.status='active' and a.revoked_at is null
        and a.subject_type='api_key' and a.provider='better_auth' and a.provider_subject_id=${providerKeyId}
        and a.authentication_namespace_id=${principal.authenticationNamespaceId ?? ''}
      where p.tenant_id=${principal.tenantId}::uuid and p.principal_id=${principal.principalId}::uuid
        and p.kind='integration' and p.status='active'
        and exists(select 1 from core.access_workload_bindings w where w.tenant_id=p.tenant_id and w.principal_id=p.principal_id
          and w.status='active' and (w.workload_key=${source.preferred} or w.workload_key=${source.secondary ?? null}))
      limit 2`,
            'objects',
          );
        }),
      )
      .pipe(recoverSqlTransactionError, Effect.mapError(delegationUnavailable('symmy_route_unavailable')));
    if (eligible.length !== 1) {
      return yield* delegationForbidden('symmy_route_not_admitted')();
    }
    return principal;
  });

const makeSelectNativeReadReceiver = (database: CoreDatabase['Service']) => {
  const nativeReadRowSchema = Schema.Struct({
    bindingIncarnation: Schema.String.check(Schema.isUUID()),
    originalWorkloadBindingIncarnation: Schema.String.check(Schema.isUUID()),
    originalWorkloadKey: RegisteredGatewayWorkloadSchema.fields.workloadKey,
    principalId: TrustedPrincipalContextSchema.fields.principalId,
  });
  return Effect.fn('SymmyRouteScope.selectNativeReadReceiver')(function* select(
    principal: TrustedPrincipalContext,
    legalEntityId: string | undefined,
    workloadKey: string,
    source: RouteSourceWorkloads,
  ) {
    if (
      (source.preferred === symmyCustomerExportWorkload &&
        (legalEntityId === undefined || source.secondary !== undefined)) ||
      source.secondary === symmyCustomerExportWorkload
    ) {
      return yield* delegationForbidden('symmy_route_not_admitted')();
    }
    const systemCount = sql`(
    select count(*) from core.access_workload_bindings sb
    join core.principals sp on sp.tenant_id=sb.tenant_id and sp.principal_id=sb.principal_id
      and sp.kind='system' and sp.status='active'
    where sb.tenant_id=${principal.tenantId}::uuid and sb.workload_key=${workloadKey} and sb.status='active'
  )`;
    const service =
      legalEntityId === undefined
        ? sql`false`
        : sql`
    receiver.kind='service' and receiver.platform_role='internal_workload'
    and receiver.principal_id=${internalWorkloadPrincipalId({
      legalEntityId,
      tenantId: principal.tenantId,
      workloadKey,
    })}::uuid
    and exists (
      select 1 from core.access_workload_company_bindings cb
      join core.legal_entities le on le.tenant_id=cb.tenant_id and le.legal_entity_id=cb.legal_entity_id and le.status='active'
      where cb.tenant_id=b.tenant_id and cb.workload_binding_id=b.binding_id and cb.status='active'
        and cb.legal_entity_id=${legalEntityId}::uuid
    )`;
    const rows = yield* database.executor
      .transaction(
        Effect.fn('SymmyRouteScope.nativeReadEvidence')(function* nativeReadEvidence(transaction) {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id', ${principal.tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
            'objects',
          );
          return yield* transaction.execute(
            sql`
        select receiver.principal_id as "principalId", b.incarnation as "bindingIncarnation",
          original_binding.workload_key as "originalWorkloadKey",
          original_binding.incarnation as "originalWorkloadBindingIncarnation"
        from core.access_workload_bindings b
        join core.tenants t on t.tenant_id=b.tenant_id and t.status='active'
        join core.principals receiver on receiver.tenant_id=b.tenant_id and receiver.principal_id=b.principal_id and receiver.status='active'
        join core.principals original on original.tenant_id=t.tenant_id and original.principal_id=${principal.principalId}::uuid
          and original.kind='integration' and original.status='active'
        join core.principal_auth_bindings original_auth on original_auth.tenant_id=original.tenant_id
          and original_auth.principal_id=original.principal_id
          and original_auth.principal_auth_binding_id=${principal.authBindingId}::uuid
          and original_auth.status='active' and original_auth.revoked_at is null
          and original_auth.provider='better_auth' and original_auth.subject_type='api_key'
          and original_auth.provider_subject_id=${principal.authContextRef?.slice('better-auth-api-key:'.length) ?? ''}
          and original_auth.authentication_namespace_id=${principal.authenticationNamespaceId ?? ''}
        join core.access_workload_bindings original_binding on original_binding.tenant_id=original.tenant_id
          and original_binding.principal_id=original.principal_id and original_binding.status='active'
          and (original_binding.workload_key=${source.preferred} or (
            original_binding.workload_key=${source.secondary ?? null}
            and not exists(select 1 from core.access_workload_bindings preferred
              where preferred.tenant_id=original.tenant_id and preferred.principal_id=original.principal_id
                and preferred.workload_key=${source.preferred} and preferred.status='active')
          ))
          ${source.preferred === symmyCustomerExportWorkload && legalEntityId !== undefined ? sql`and ${originalCustomerExportCompany(legalEntityId)} and ${nativeExportCompanyRegistration('b', legalEntityId)}` : sql``}
        where b.tenant_id=${principal.tenantId}::uuid and b.workload_key=${workloadKey} and b.status='active'
          and ((receiver.kind='system' and ${systemCount}=1) or (${systemCount}=0 and ${service}))
          and (${legalEntityId ?? null}::uuid is null or exists(
            select 1 from core.legal_entities company where company.tenant_id=t.tenant_id
              and company.legal_entity_id=${legalEntityId ?? null}::uuid and company.status='active'))
        limit 2`,
            'objects',
          );
        }),
      )
      .pipe(
        recoverSqlTransactionError,
        Effect.mapError(delegationUnavailable('symmy_route_unavailable')),
        Effect.flatMap((records) =>
          Schema.decodeUnknownEffect(Schema.Array(nativeReadRowSchema))(records).pipe(
            Effect.mapError(delegationUnavailable('symmy_route_unavailable')),
          ),
        ),
      );
    const [receiver] = rows;
    if (rows.length !== 1 || receiver === undefined) {
      return yield* delegationForbidden('symmy_route_not_admitted')();
    }
    return receiver;
  });
};

const makeLoadDispatchRow = (database: CoreDatabase['Service']) =>
  Effect.fn('GatewayNativeEvidence.loadDispatchRow')(function* load<A, I>(
    input: DispatchSelection,
    contract: DispatchContract,
    schema: Schema.Codec<A, I>,
    admits: (row: A) => boolean,
  ) {
    return yield* database.executor
      .transaction(
        Effect.fn('GatewayNativeEvidence.dispatchTransaction')(function* native(transaction) {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id',${input.tenantId},true),set_config('ontos.legal_entity_id','',true)`,
            'objects',
          );
          const selection =
            input.deliveryId === undefined
              ? sql`i.action_invocation_id=${input.dispatchInvocationId}::uuid`
              : sql`d.outbox_delivery_id=${input.deliveryId}::uuid`;
          const rows = yield* transaction.execute(
            sql`
      select i.action_invocation_id as "dispatchInvocationId",i.principal_id as "principalId",i.tenant_id as "tenantId",i.legal_entity_id as "governanceLegalEntityId",
        e.domain_event_id as "domainEventId",m.outbox_message_id as "messageId",d.outbox_delivery_id as "deliveryId",e.subject_resource_id as "measureId",
        e.payload_json as "eventPayload",m.payload_json as "messagePayload",d.claimed_by as "claimId",
        (d.status='processing' and d.claim_expires_at>now()) as "claimActive"
      from core.action_invocations i
      join core.principals p on p.tenant_id=i.tenant_id and p.principal_id=i.principal_id and p.kind='human'
      join core.tenants t on t.tenant_id=i.tenant_id and t.status='active'
      join core.legal_entities l on l.tenant_id=i.tenant_id and l.legal_entity_id=i.legal_entity_id and l.status='active'
      join core.domain_events e on e.tenant_id=i.tenant_id and e.action_invocation_id=i.action_invocation_id and e.legal_entity_id=i.legal_entity_id
      join core.outbox_messages m on m.tenant_id=e.tenant_id and m.domain_event_id=e.domain_event_id
      join core.outbox_deliveries d on d.outbox_message_id=m.outbox_message_id
      where i.tenant_id=${input.tenantId}::uuid and i.action_key=${contract.actionKey} and i.status='succeeded' and ${selection}
        and e.producer_module_key=${contract.producerModuleId} and e.subject_module_key=${contract.producerModuleId} and e.subject_resource_type=${contract.resourceType}
        and e.event_type=${contract.topic} and m.topic=${contract.topic} and m.producer_module_key=${contract.producerModuleId}
        and d.consumer_module_key=${contract.consumerModuleId} and d.worker_key=${contract.workerKey}
      limit 2`,
            'objects',
          );
          const parsed = yield* Schema.decodeUnknownEffect(Schema.Array(schema), { onExcessProperty: 'error' })(
            rows,
          ).pipe(Effect.mapError(delegationUnavailable('source_evidence_unavailable')));
          const [row] = parsed;
          if (parsed.length !== 1 || row === undefined || !admits(row)) {
            return yield* delegationForbidden('privacy_dispatch_not_admitted')();
          }
          return row;
        }),
      )
      .pipe(
        recoverSqlTransactionError,
        Effect.mapError((cause) =>
          Schema.is(GatewayDelegationError)(cause)
            ? cause
            : delegationUnavailable('source_evidence_unavailable')(cause),
        ),
      );
  });

const requireReceiverEnrollment = (
  receiver: InstalledContract,
  operation: Parameters<typeof resolveReceiverExecutorEnrollment>[1],
  use: Parameters<typeof resolveReceiverExecutorEnrollment>[2],
) =>
  Option.match(resolveReceiverExecutorEnrollment(receiver, operation, use), {
    onNone: delegationForbidden('registered_operation_refused'),
    onSome: Effect.succeed,
  });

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
    issueActionInvocationId: RegisteredGatewayWorkloadSchema.fields.admissionInvocationId,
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
    and issued.action_key in (${sql.join(
      INVITATION_EVIDENCE.issueActions.map((actionKey) => sql`${actionKey}`),
      sql`, `,
    )})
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
    Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
    Effect.flatMap((answered) =>
      Schema.decodeUnknownEffect(rowsSchema)(answered).pipe(
        Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
      ),
    ),
    Effect.map(([row]) => row),
  );

const workerSubjectOf = (
  subject: WorkloadSubject,
): Option.Option<Extract<WorkloadSubject, { readonly _tag: 'RegisteredWorkload' }>> =>
  Match.value(subject).pipe(
    Match.tag('RegisteredWorkload', (worker) => Option.some(worker)),
    Match.tag('RegisteredAdmission', () => Option.none()),
    Match.exhaustive,
  );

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

const makeAdmitWorkload = (database: CoreDatabase['Service']) => {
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
  const decodeClaimRows = Schema.decodeUnknownEffect(claimRowsSchema);
  const originalRowSchema = Schema.Struct({
    actionKey: actionKeySchema,
    bindingIncarnation: Schema.String.check(Schema.isUUID()),
    legalEntityId: Schema.OptionFromNullOr(legalEntityIdSchema),
    ownerBindingIncarnation: Schema.String.check(Schema.isUUID()),
    principalId: TrustedPrincipalContextSchema.fields.principalId,
    workloadKey: workloadFields.workloadKey,
  });
  type OriginalRow = typeof originalRowSchema.Type;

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

  type SourceContract = ShellInstalledCatalog['contracts'][number];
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
  type EvidenceTransaction = Parameters<Parameters<CoreDatabase['Service']['executor']['transaction']>[0]>[0];
  /** The active system holder of the receiving workload; a company service holder only when its enrollment admits one. */
  const workloadSystems = Effect.fn('GatewayDelegation.workloadSystems')(function* workloadSystems(
    transaction: EvidenceTransaction,
    { executorJobKey, rule, subject }: NativeWorkloadInput,
    enrollmentMode: 'system' | 'system-or-canonical-company-service',
    actionInvocationId: string,
  ) {
    const executors = yield* selectWorkloadExecutors(transaction, {
      enrollmentMode,
      executorJobKey,
      legalEntityId: subject.legalEntityId,
      tenantId: subject.tenantId,
      workloadKey: rule.workloadKey,
    }).pipe(Effect.mapError(delegationUnavailable('source_evidence_unavailable')));
    return yield* Schema.decodeUnknownEffect(Schema.Array(RowSchema))(
      executors.map((executor) => ({ ...executor, actionInvocationId })),
    ).pipe(Effect.mapError(delegationUnavailable('source_evidence_unavailable')));
  });

  return Effect.fn('GatewayNativeEvidence.admitWorkload')(function* admit(input: NativeWorkloadInput) {
    const { binding, destination, rule, source, subject } = input;
    if (!symmySourceNameOwnershipCallAllows(input)) {
      return yield* delegationForbidden('conditional_requirement_refused')();
    }
    return yield* database.executor
      .transaction(
        Effect.fn('GatewayDelegation.workloadEvidence')(function* workloadEvidence(transaction) {
          yield* transaction
            .execute(
              sql`select set_config('ontos.tenant_id', ${subject.tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
              'objects',
            )
            .pipe(recoverSqlTransactionError, Effect.mapError(delegationUnavailable('source_evidence_unavailable')));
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
                    Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
                    Effect.flatMap(decodeClaimRows),
                    Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
                  );
                const [claim] = claims;
                if (claims.length !== 1 || claim === undefined) {
                  return yield* delegationForbidden('workload_source_not_admitted')();
                }
                if (
                  worker.operationRequirementKey !== undefined &&
                  !gatewayRegisteredWorkerOperationContractAllows(source, destination, rule, worker.legalEntityId, {
                    ...claim,
                    requirementKey: worker.operationRequirementKey,
                  })
                ) {
                  return yield* delegationForbidden('conditional_requirement_refused')();
                }
                return claim.actionInvocationId;
              }),
            ),
            Match.exhaustive,
          );
          const enrollment = yield* requireReceiverEnrollment(destination, rule, 'admission');
          const systems = yield* workloadSystems(transaction, input, enrollment.enrollmentMode, actionInvocationId);
          const [row] = systems;
          if (
            systems.length !== 1 ||
            row === undefined ||
            (subject.expectedPrincipalId !== undefined && row.principalId !== subject.expectedPrincipalId)
          ) {
            return yield* delegationForbidden('workload_binding_not_active')();
          }
          // The admitted integration identity outlives ingress credential rotation. Only its current
          // registered source workload, owner authority and active Principal govern fresh effects.
          const originals = yield* transaction
            .execute(
              sql`
      select i.action_key as "actionKey", i.principal_id as "principalId", i.legal_entity_id as "legalEntityId",
        b.workload_key as "workloadKey", b.incarnation as "bindingIncarnation", ob.incarnation as "ownerBindingIncarnation"
      from core.action_invocations i
      join core.principals p on p.tenant_id = i.tenant_id and p.principal_id = i.principal_id
        and p.kind = 'integration' and p.status = 'active'
      join core.access_workload_bindings b on b.tenant_id = p.tenant_id and b.principal_id = p.principal_id and b.status = 'active'
      join core.access_workload_bindings ob on ob.tenant_id = p.tenant_id
        and ob.principal_id = ${row.principalId}::uuid and ob.incarnation = ${row.bindingIncarnation}::uuid
        and ob.status = 'active' and ob.workload_key = ${rule.workloadKey}
      where i.tenant_id = ${subject.tenantId}::uuid and i.action_invocation_id = ${row.actionInvocationId}::uuid and i.status = 'succeeded'
        and ${originalPaymentAuthority('p', sql`b.workload_key`)}
    `,
              'objects',
            )
            .pipe(
              recoverSqlTransactionError,
              Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
              Effect.flatMap((result) =>
                Schema.decodeUnknownEffect(Schema.Array(originalRowSchema))(result).pipe(
                  Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
                ),
              ),
            );
          const actionKey = sourceActionKeyOf(subject);
          const eligible = originals.filter((original) => originalIsAllowed(original, source, actionKey));
          const [original] = eligible;
          if (eligible.length !== 1 || original === undefined) {
            return yield* delegationForbidden('workload_source_not_admitted')();
          }
          // The proof this handoff was traced to; signed only for the one Read that compares it (#2380).
          let invitationHandoff = Option.none<RegisteredGatewayInvitationHandoff>();
          if (
            subject.legalEntityId !== undefined &&
            Option.getOrUndefined(original.legalEntityId) !== subject.legalEntityId
          ) {
            const { legalEntityId } = subject;
            const call = invitationCallOf(subject, original, rule, destination.deployment.appId, binding.sourceAppId);
            if (call === undefined) {
              return yield* delegationForbidden('workload_source_not_admitted')();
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
              return yield* delegationForbidden('workload_source_not_admitted')();
            }
            const issued = yield* evidenceRowOf(
              issuedRowsSchema,
              transaction
                .execute(invitationIssuedForCompany(worker.tenantId, legalEntityId, sourceDeliveryId), 'objects')
                .pipe(recoverSqlTransactionError),
            );
            if (issued === undefined) {
              return yield* delegationForbidden('workload_source_not_admitted')();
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
            return yield* delegationForbidden('conditional_requirement_refused')();
          }
          if (subject.legalEntityId !== undefined) {
            const companies = yield* transaction
              .execute(
                sql`select legal_entity_id from core.legal_entities where tenant_id = ${subject.tenantId}::uuid and legal_entity_id = ${subject.legalEntityId}::uuid and status = 'active'`,
                'objects',
              )
              .pipe(recoverSqlTransactionError, Effect.mapError(delegationUnavailable('source_evidence_unavailable')));
            if (companies.length !== 1) {
              return yield* delegationForbidden('legal_entity_not_active')();
            }
          }
          const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
            authContextRef: `job:${rule.jobKey}:run:${runReference}`,
            authMethod: 'system',
            principalId: row.principalId,
            tenantId: subject.tenantId,
          }).pipe(Effect.mapError(delegationForbidden('source_evidence_malformed')));
          if (!admissionAuthContextMatches(subject, principal.authContextRef)) {
            return yield* delegationForbidden('workload_source_not_admitted')();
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
        Effect.mapError((cause) =>
          Schema.is(GatewayDelegationError)(cause)
            ? cause
            : delegationUnavailable('source_evidence_unavailable')(cause),
        ),
      );
  });
};

const makeAdmitAssertion = (database: CoreDatabase['Service']) =>
  Effect.fn('GatewayNativeEvidence.admitAssertion')(function* admit(input: NativeAssertionInput) {
    const { binding, destination, rule, source, sourceAccess, sourcePrincipal, subject, workload } = input;
    const receiverEnrollment = yield* requireReceiverEnrollment(destination, rule, 'assertion');
    const sourceEnrollment = yield* requireReceiverEnrollment(
      source,
      { ...workload, audience: source.deployment.appId },
      'assertion',
    );
    return yield* database.executor
      .transaction(
        Effect.fn('GatewayDelegation.registeredAssertionEvidence')(function* evidence(transaction) {
          yield* transaction
            .execute(
              sql`select set_config('ontos.tenant_id', ${sourcePrincipal.tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
              'objects',
            )
            .pipe(Effect.mapError(delegationUnavailable('source_evidence_unavailable')));
          const originalAuthority =
            workload.recovery === undefined
              ? sql`
        join core.principals original on original.tenant_id=t.tenant_id and original.principal_id=${workload.originalPrincipalId}::uuid and original.kind='integration' and original.status='active'
        join core.access_workload_bindings admission on admission.tenant_id=t.tenant_id and admission.principal_id=original.principal_id and admission.workload_key=${workload.originalWorkloadKey} and admission.incarnation=${workload.originalWorkloadBindingIncarnation}::uuid and admission.status='active'
          and ${originalPaymentAuthority('original', sql`${workload.originalWorkloadKey}`)}
        join core.access_workload_bindings owner on owner.tenant_id=t.tenant_id and owner.binding_id=receiver.binding_id and owner.principal_id=receiver.principal_id and owner.workload_key=${rule.workloadKey} and owner.status='active'
        join core.access_workload_bindings source_owner on source_owner.tenant_id=t.tenant_id and source_owner.binding_id=current_source.binding_id and source_owner.principal_id=source_principal.principal_id and source_owner.workload_key=${workload.workloadKey} and source_owner.incarnation=${workload.originalOwnerBindingIncarnation}::uuid and source_owner.status='active'
          `
              : sql``;
          const ownerBindingExpression = workload.recovery === undefined ? sql`owner.incarnation` : sql`null::uuid`;
          const rows = yield* transaction
            .execute(
              sql`
        select receiver.principal_id as "principalId", receiver.incarnation as "bindingIncarnation", ${ownerBindingExpression} as "ownerBindingIncarnation"
        from core.access_workload_bindings receiver
        join core.principals receiver_principal on receiver_principal.tenant_id=receiver.tenant_id and receiver_principal.principal_id=receiver.principal_id and receiver_principal.status='active'
        join core.tenants t on t.tenant_id=receiver.tenant_id and t.status='active'
        join core.principals source_principal on source_principal.tenant_id=t.tenant_id and source_principal.principal_id=${sourcePrincipal.principalId}::uuid and source_principal.status='active'
        join core.access_workload_bindings current_source on current_source.tenant_id=t.tenant_id and current_source.principal_id=${sourcePrincipal.principalId}::uuid and current_source.workload_key=${workload.workloadKey} and current_source.incarnation=${workload.bindingIncarnation}::uuid and current_source.status='active'
        ${originalAuthority}
        where receiver.tenant_id=${sourcePrincipal.tenantId}::uuid and receiver.workload_key=${rule.workloadKey} and receiver.status='active'
          and ${registeredAssertionPrincipalEligibility({
            enrollmentMode: receiverEnrollment.enrollmentMode,
            executorJobKey: input.executorJobKey,
            side: 'receiver',
            tenantId: sourcePrincipal.tenantId,
            workloadKey: rule.workloadKey,
            // The installed rule may project to a tenant-only read; executor enrollment remains in the source company.
            legalEntityId: workload.legalEntityId,
          })}
          and ${registeredAssertionPrincipalEligibility({
            enrollmentMode: sourceEnrollment.enrollmentMode,
            executorJobKey: input.sourceJobKey,
            legalEntityId: workload.legalEntityId,
            side: 'source',
            tenantId: sourcePrincipal.tenantId,
            workloadKey: workload.workloadKey,
          })}
          and (${workload.sourceMode} <> 'worker' or trust.registered_workload_delivery_is_active(${workload.runReference}::uuid, ${workload.claimId ?? ''}, ${workload.workerKey ?? ''}, ${workload.workerModuleKey ?? ''}, ${sourcePrincipal.tenantId}::uuid))
          and (${workload.legalEntityId ?? null}::uuid is null or exists(select 1 from core.legal_entities l where l.tenant_id=t.tenant_id and l.legal_entity_id=${workload.legalEntityId ?? null}::uuid and l.status='active'))
        limit 2
      `,
              'objects',
            )
            .pipe(
              Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
              Effect.flatMap((result) =>
                Schema.decodeUnknownEffect(
                  Schema.Array(
                    Schema.Struct({
                      bindingIncarnation: Schema.String.check(Schema.isUUID()),
                      ownerBindingIncarnation: Schema.OptionFromNullOr(Schema.String.check(Schema.isUUID())),
                      principalId: TrustedPrincipalContextSchema.fields.principalId,
                    }),
                  ),
                )(result).pipe(Effect.mapError(delegationUnavailable('source_evidence_unavailable'))),
              ),
            );
          const [row] = rows;
          if (
            rows.length !== 1 ||
            row === undefined ||
            (subject.expectedPrincipalId !== undefined && row.principalId !== subject.expectedPrincipalId)
          ) {
            return yield* delegationForbidden('workload_binding_not_active')();
          }
          const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
            authContextRef: `job:${rule.jobKey}:run:${workload.runReference}`,
            authMethod: 'system',
            principalId: row.principalId,
            tenantId: sourcePrincipal.tenantId,
          }).pipe(Effect.mapError(delegationForbidden('source_evidence_malformed')));
          const targetWorkload = targetWorkloadScope({
            ...workload,
            bindingIncarnation: row.bindingIncarnation,
            declarationKey: rule.declarationKey,
            entrypointKey: rule.entrypointKey,
            jobKey: rule.jobKey,
            legalEntityScope: rule.legalEntityScope,
            schemaVersion: rule.schemaVersion,
            sourceAppId: binding.sourceAppId,
            sourceBuildMarker: binding.sourceBuildMarker,
            workloadKey: rule.workloadKey,
          });
          if (workload.recovery !== undefined) {
            if (subject.recoveryRequestHash === undefined) {
              return yield* delegationForbidden('registered_workload_unmatched')();
            }
            const {
              originalOwnerBindingIncarnation: _originalOwnerBindingIncarnation,
              originalWorkloadBindingIncarnation: _originalWorkloadBindingIncarnation,
              originalWorkloadKey: _originalWorkloadKey,
              ...historicalWorkload
            } = targetWorkload;
            return {
              principal,
              sourceAccess,
              sourceKey: workload.runReference,
              workload: {
                ...historicalWorkload,
                recovery: { ...workload.recovery, requestHash: subject.recoveryRequestHash },
              },
            };
          }
          if (Option.isNone(row.ownerBindingIncarnation)) {
            return yield* delegationForbidden('workload_binding_not_active')();
          }
          return {
            principal,
            sourceAccess,
            sourceKey: workload.runReference,
            workload: {
              ...targetWorkload,
              originalOwnerBindingIncarnation: row.ownerBindingIncarnation.value,
            },
          };
        }),
      )
      .pipe(
        recoverSqlTransactionError,
        Effect.mapError((cause) =>
          Schema.is(GatewayDelegationError)(cause)
            ? cause
            : delegationUnavailable('source_evidence_unavailable')(cause),
        ),
      );
  });

const makeAdmitRecovery = (database: CoreDatabase['Service']) => {
  const workloadFields = RegisteredGatewayWorkloadSchema.fields;
  const sourceActionKeySchema = Schema.NonEmptyString.pipe(
    Schema.brand('GatewaySourceActionKey'),
    Schema.decodeTo(Schema.String),
  );
  const legalEntityIdSchema = Schema.String.check(Schema.isUUID()).pipe(
    Schema.brand('GatewayRecoveryLegalEntityId'),
    Schema.decodeTo(Schema.String),
  );
  const sourceRowsSchema = Schema.Array(
    Schema.Struct({
      actionInvocationId: workloadFields.admissionInvocationId,
      actionKey: sourceActionKeySchema,
      deliveryEvidence: Schema.optionalKey(
        Schema.Struct({
          consumerModuleKey: OntosModuleIdSchema,
          producerModuleKey: OntosModuleIdSchema,
          topic: Schema.NonEmptyString,
          workerKey: OntosModuleIdSchema,
        }),
      ),
      historicalEvidence: Schema.optionalKey(Schema.Json),
      legalEntityId: Schema.OptionFromNullOr(legalEntityIdSchema),
      principalId: TrustedPrincipalContextSchema.fields.principalId,
    }),
  );
  const ownerRowsSchema = Schema.Array(Schema.Struct({ actionInvocationId: workloadFields.admissionInvocationId }));
  const systemRowsSchema = Schema.Array(
    Schema.Struct({
      bindingIncarnation: Schema.String.check(Schema.isUUID()),
      principalId: TrustedPrincipalContextSchema.fields.principalId,
    }),
  );

  type SourceRow = (typeof sourceRowsSchema.Type)[number];

  const conditionalRecoveryContractAllows = (input: {
    readonly admission: SourceRow;
    readonly destination: InstalledContract;
    readonly proof: RecoverySource;
    readonly requirementKey: string;
    readonly rule: GatewayRegisteredWorkloadRule;
    readonly source: InstalledContract;
  }): boolean => {
    const { admission, destination, proof, requirementKey, rule, source } = input;
    const delivery = admission.deliveryEvidence;
    const workerAllows = () =>
      delivery !== undefined &&
      gatewayRegisteredWorkerOperationContractAllows(source, destination, rule, proof.legalEntityId, {
        ...delivery,
        requirementKey,
      });
    return Match.value(proof).pipe(
      Match.tag('Worker', workerAllows),
      Match.tag('HistoricalDelivery', workerAllows),
      Match.tag('Admission', () =>
        gatewayRegisteredAdmissionOperationContractAllows(source, destination, rule, proof.legalEntityId, {
          admissionActionKey: admission.actionKey,
          requirementKey,
        }),
      ),
      Match.exhaustive,
    );
  };

  const sourceAdmissionIsDeclared = (row: SourceRow, source: InstalledContract, proof: RecoverySource): boolean => {
    const permitted =
      source.manifest.originatorActions?.some((actionKey) => actionKey === row.actionKey) === true &&
      source.manifest.publicSurface.actions.some((action) => action.actionKey === row.actionKey);
    return (
      permitted &&
      Match.value(proof).pipe(
        Match.tag('Worker', () => true),
        Match.tag('HistoricalDelivery', () => true),
        Match.tag('Admission', (admission) => row.actionKey === admission.sourceActionKey),
        Match.exhaustive,
      )
    );
  };

  /** Owner scope is determined by its historical Action contract, independently of the receipt Read. */
  const originalCompanyOf = (action: OriginalAction, admission: SourceRow): Option.Option<string> =>
    action.legalEntityScope === 'forbidden' ? Option.none() : admission.legalEntityId;

  const recoveryCompanyMatches = (
    action: OriginalAction,
    admission: SourceRow,
    proof: RecoverySource,
    rule: GatewayRegisteredWorkloadRule,
  ): boolean => {
    const ownerCompany = originalCompanyOf(action, admission);
    if (action.legalEntityScope === 'required' && Option.isNone(ownerCompany)) {
      return false;
    }
    if (rule.legalEntityScope === 'forbidden') {
      return proof.legalEntityId === undefined;
    }
    if (rule.legalEntityScope === 'optional') {
      return proof.legalEntityId === Option.getOrUndefined(ownerCompany);
    }
    const requiredCompany = Option.orElse(ownerCompany, () => admission.legalEntityId);
    return Option.isSome(requiredCompany) && proof.legalEntityId === requiredCompany.value;
  };

  return Effect.fn('GatewayNativeEvidence.admitRecovery')(function* admit(input: NativeRecoveryInput) {
    const { binding, destination, historical, originalAction, recoveryOf, rule, source, subject } = input;
    const runReference = recoveryRunReference(subject.source);
    return yield* database.executor
      .transaction(
        Effect.fn('GatewayDelegation.recoveryEvidence')(function* recoveryEvidence(transaction) {
          const { source: proof } = subject;
          yield* transaction
            .execute(
              sql`select set_config('ontos.tenant_id', ${proof.tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
              'objects',
            )
            .pipe(Effect.mapError(delegationUnavailable('source_evidence_unavailable')));
          const sourceStatement = Match.value(proof).pipe(
            Match.tag(
              'Worker',
              (worker) => sql`
          select i.action_invocation_id as "actionInvocationId", i.action_key as "actionKey", i.legal_entity_id as "legalEntityId", i.principal_id as "principalId",
            jsonb_build_object('consumerModuleKey',d.consumer_module_key,'producerModuleKey',m.producer_module_key,'topic',m.topic,'workerKey',d.worker_key) as "deliveryEvidence"
          from core.outbox_deliveries d
          join core.outbox_messages m on m.outbox_message_id=d.outbox_message_id
          join core.domain_events e on e.domain_event_id=m.domain_event_id and e.tenant_id=m.tenant_id
          join core.action_invocations i on i.tenant_id=m.tenant_id and i.action_invocation_id=e.action_invocation_id and i.status='succeeded'
          join core.principals p on p.tenant_id=i.tenant_id and p.principal_id=i.principal_id and p.kind='integration'
          where d.outbox_delivery_id=${worker.deliveryId}::uuid and d.worker_key=${worker.workerKey} and d.claimed_by=${worker.claimId}
            and d.consumer_module_key=${source.manifest.module.id} and m.producer_module_key=${source.manifest.module.id}
            and m.tenant_id=${worker.tenantId}::uuid and d.status='processing' and d.claim_expires_at>now()
          limit 2`,
            ),
            Match.tag(
              'HistoricalDelivery',
              (delivery) => sql`
          select i.action_invocation_id as "actionInvocationId", i.action_key as "actionKey", i.legal_entity_id as "legalEntityId", i.principal_id as "principalId",
            jsonb_build_object('consumerModuleKey',d.consumer_module_key,'producerModuleKey',m.producer_module_key,'topic',m.topic,'workerKey',d.worker_key) as "deliveryEvidence",
            jsonb_build_object('eventPayload',e.payload_json,'messagePayload',m.payload_json,'subjectResourceId',e.subject_resource_id,'subjectResourceType',e.subject_resource_type,'topic',m.topic) as "historicalEvidence"
          from core.outbox_deliveries d
          join core.outbox_messages m on m.outbox_message_id=d.outbox_message_id
          join core.domain_events e on e.domain_event_id=m.domain_event_id and e.tenant_id=m.tenant_id
          join core.action_invocations i on i.tenant_id=m.tenant_id and i.action_invocation_id=e.action_invocation_id and i.status='succeeded'
          join core.principals p on p.tenant_id=i.tenant_id and p.principal_id=i.principal_id and p.kind='integration'
          where d.outbox_delivery_id=${delivery.deliveryId}::uuid and d.worker_key=${delivery.workerKey}
            and d.consumer_module_key=${historical.moduleId} and m.producer_module_key=${historical.moduleId}
            and e.producer_module_key=${historical.moduleId} and e.subject_module_key=${historical.moduleId}
            and m.topic=${historical.topic} and e.event_type=${historical.topic}
            and m.tenant_id=${delivery.tenantId}::uuid and e.legal_entity_id is not distinct from i.legal_entity_id
          limit 2`,
            ),
            Match.tag(
              'Admission',
              (admission) => sql`
          select i.action_invocation_id as "actionInvocationId", i.action_key as "actionKey", i.legal_entity_id as "legalEntityId", i.principal_id as "principalId"
          from core.action_invocations i
          join core.principals p on p.tenant_id=i.tenant_id and p.principal_id=i.principal_id and p.kind='integration'
          where i.tenant_id=${admission.tenantId}::uuid and i.action_invocation_id=${admission.actionInvocationId}::uuid
            and i.action_key=${admission.sourceActionKey} and i.status='succeeded'
          limit 2`,
            ),
            Match.exhaustive,
          );
          const admissions = yield* transaction.execute(sourceStatement, 'objects').pipe(
            Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
            Effect.flatMap((rows) =>
              Schema.decodeUnknownEffect(sourceRowsSchema, { onExcessProperty: 'error' })(rows).pipe(
                Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
              ),
            ),
          );
          const checks = yield* Effect.forEach(
            admissions,
            (row) =>
              row.historicalEvidence === undefined
                ? Effect.succeed(!Predicate.isTagged(proof, 'HistoricalDelivery'))
                : historical.agrees(row.historicalEvidence),
            { concurrency: 1 },
          );
          const [admission] = admissions;
          if (
            admissions.length !== 1 ||
            admission === undefined ||
            !sourceAdmissionIsDeclared(admission, source, proof) ||
            checks[0] !== true ||
            !recoveryCompanyMatches(originalAction, admission, proof, rule)
          ) {
            return yield* delegationForbidden('workload_source_not_admitted')();
          }
          if (
            subject.operationRequirementKey !== undefined &&
            !conditionalRecoveryContractAllows({
              admission,
              destination,
              proof,
              requirementKey: subject.operationRequirementKey,
              rule,
              source,
            })
          ) {
            return yield* delegationForbidden('conditional_requirement_refused')();
          }
          // An optional-company Action ran in the scope its caller chose, and the caller states that same scope for its
          // recovery (already held to the admission's company or none above): a tenant-only original is never looked
          // up under the admission's company.
          const ownerLegalEntityId =
            originalAction.legalEntityScope === 'optional'
              ? proof.legalEntityId
              : Option.getOrUndefined(originalCompanyOf(originalAction, admission));
          const originalAuthContextRef = `job:${recoveryOf.jobKey}:run:${runReference}`;
          const originals = yield* transaction
            .execute(
              sql`
        select i.action_invocation_id as "actionInvocationId"
        from core.action_invocations i
        where i.tenant_id=${proof.tenantId}::uuid and i.principal_id=${subject.originalPrincipalId}::uuid
          and i.action_key=${subject.originalActionKey} and i.idempotency_key=${subject.originalIdempotencyKey}
          and i.request_hash=${subject.originalRequestHash} and i.auth_method='system' and i.auth_context_ref=${originalAuthContextRef}
          and i.legal_entity_id is not distinct from ${ownerLegalEntityId ?? null}::uuid
        limit 2`,
              'objects',
            )
            .pipe(
              Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
              Effect.flatMap((rows) =>
                Schema.decodeUnknownEffect(ownerRowsSchema)(rows).pipe(
                  Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
                ),
              ),
            );
          const [original] = originals;
          if (originals.length !== 1 || original === undefined) {
            return yield* delegationForbidden('recovery_original_unmatched')();
          }
          const enrollment = yield* requireReceiverEnrollment(destination, rule, 'recovery');
          const systems = yield* transaction
            .execute(
              registeredRecoveryReceiverStatement({
                enrollmentMode: enrollment.enrollmentMode,
                executorJobKey: input.executorJobKey,
                legalEntityId: proof.legalEntityId,
                tenantId: proof.tenantId,
                workloadKey: rule.workloadKey,
              }),
              'objects',
            )
            .pipe(
              Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
              Effect.flatMap((rows) =>
                Schema.decodeUnknownEffect(systemRowsSchema)(rows).pipe(
                  Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
                ),
              ),
            );
          const [system] = systems;
          if (
            systems.length !== 1 ||
            system === undefined ||
            (subject.expectedPrincipalId !== undefined && system.principalId !== subject.expectedPrincipalId)
          ) {
            return yield* delegationForbidden('workload_binding_not_active')();
          }
          const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
            authContextRef: `job:${rule.jobKey}:run:${runReference}`,
            authMethod: 'system',
            principalId: system.principalId,
            tenantId: proof.tenantId,
          }).pipe(Effect.mapError(delegationForbidden('source_evidence_malformed')));
          const workload: RegisteredGatewayWorkload = {
            admissionInvocationId: admission.actionInvocationId,
            bindingIncarnation: system.bindingIncarnation,
            declarationKey: rule.declarationKey,
            entrypointKey: rule.entrypointKey,
            jobKey: rule.jobKey,
            legalEntityScope: rule.legalEntityScope,
            originalPrincipalId: admission.principalId,
            recovery: {
              originalActionInvocationId: original.actionInvocationId,
              originalActionKey: subject.originalActionKey,
              originalAuthContextRef,
              originalIdempotencyKey: subject.originalIdempotencyKey,
              originalPrincipalId: subject.originalPrincipalId,
              originalRequestHash: subject.originalRequestHash,
              requestHash: subject.requestHash,
            },
            runReference,
            schemaVersion: rule.schemaVersion,
            sourceAppId: binding.sourceAppId,
            sourceBuildMarker: binding.sourceBuildMarker,
            sourceMode: recoveryMode(proof),
            workloadKey: rule.workloadKey,
          };
          return {
            principal,
            sourceKey: runReference,
            workload: recoveryWorkloadScope(proof, source.manifest.module.id, workload),
          };
        }),
      )
      .pipe(
        recoverSqlTransactionError,
        Effect.mapError((cause) =>
          Schema.is(GatewayDelegationError)(cause)
            ? cause
            : delegationUnavailable('source_evidence_unavailable')(cause),
        ),
      );
  });
};

const makeLoadContinuationRow = (database: CoreDatabase['Service']) =>
  Effect.fn('GatewayNativeEvidence.loadContinuationRow')(function* load<A, I>(
    input: {
      readonly consumer: { readonly moduleKey: string };
      readonly continuation: { readonly actionKey: string; readonly topic: string; readonly workerKey: string };
      readonly deliveryId: string;
      readonly tenantId: string;
    },
    schema: Schema.Codec<A, I>,
  ) {
    const { consumer, continuation } = input;
    return yield* database.executor
      .transaction(
        Effect.fn('PrivacyDispatchEvidence.continuationTransaction')(function* native(transaction) {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id',${input.tenantId},true),set_config('ontos.legal_entity_id','',true)`,
            'objects',
          );
          const rows = yield* transaction.execute(
            sql`
      select d.outbox_delivery_id as "deliveryId",m.payload_json as "payload",d.claimed_by as "claimId",
        (d.status='processing' and d.claim_expires_at>now()) as "claimActive"
      from core.outbox_deliveries d
      join core.outbox_messages m on m.outbox_message_id=d.outbox_message_id
      join core.domain_events e on e.domain_event_id=m.domain_event_id and e.tenant_id=m.tenant_id
      join core.action_invocations i on i.action_invocation_id=e.action_invocation_id and i.tenant_id=m.tenant_id
      join core.principals p on p.tenant_id=i.tenant_id and p.principal_id=i.principal_id and p.kind='human'
      join core.tenants t on t.tenant_id=i.tenant_id and t.status='active'
      where d.outbox_delivery_id=${input.deliveryId}::uuid and m.tenant_id=${input.tenantId}::uuid
        and i.action_key=${continuation.actionKey} and i.status='succeeded'
        and e.producer_module_key=${consumer.moduleKey} and m.producer_module_key=${consumer.moduleKey}
        and m.topic=${continuation.topic} and d.consumer_module_key=${consumer.moduleKey}
        and d.worker_key=${continuation.workerKey}
      limit 2`,
            'objects',
          );
          const parsed = yield* Schema.decodeUnknownEffect(Schema.Array(schema), {
            onExcessProperty: 'error',
          })(rows).pipe(Effect.mapError(delegationForbidden('privacy_dispatch_not_admitted')));
          const [row] = parsed;
          if (parsed.length !== 1 || row === undefined) {
            return yield* delegationForbidden('privacy_dispatch_not_admitted')();
          }
          return row;
        }),
      )
      .pipe(
        recoverSqlTransactionError,
        Effect.mapError((cause) =>
          Schema.is(GatewayDelegationError)(cause)
            ? cause
            : delegationUnavailable('source_evidence_unavailable')(cause),
        ),
      );
  });

/** Captures database custody once. Operations expose only fixed native admission facts. */
export const GatewayNativeEvidenceLive = Layer.effect(
  GatewayNativeEvidence,
  Effect.gen(function* prepareNativeEvidence() {
    const database = yield* CoreDatabase;
    return {
      admitAssertion: makeAdmitAssertion(database),
      admitRecovery: makeAdmitRecovery(database),
      admitWorkload: makeAdmitWorkload(database),
      loadContinuationRow: makeLoadContinuationRow(database),
      loadDispatchRow: makeLoadDispatchRow(database),
      selectNativeReadReceiver: makeSelectNativeReadReceiver(database),
      selectOnwardNativeReadReceiver: makeSelectOnwardNativeReadReceiver(database),
      validateCurrentHuman: makeValidateCurrentHuman(database),
      validatePaymentRoutePrincipal: makeValidatePaymentRoutePrincipal(database),
      validateRoutePrincipal: makeValidateRoutePrincipal(database),
    } satisfies GatewayNativeEvidenceOperations;
  }),
);
