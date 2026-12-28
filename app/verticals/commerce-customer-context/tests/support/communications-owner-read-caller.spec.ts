import { randomUUID } from 'node:crypto';

import {
  ContextAccessLive,
  OwnerAuthorizationOverlay,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { ActiveApplicationCompositionService, TrustedPrincipalContext } from '@app/core-runtime';
import {
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
} from '@app/core-runtime/actions/runtime-wiring';
import {
  AccessDecisionGate,
  AccessDecisionLive,
  AccessDecisionLog,
  AccessIntent,
  AccessPrincipalKindSourceLive,
  AccessWorkloadBindingSourceLive,
  DecisionCheck,
  LegalEntityCandidates,
} from '@app/core-runtime/access/enforcement';
import { AccessScopeIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import type { RegisteredGatewayInvitationHandoff } from '@app/core-runtime/auth/system-principal-context-provenance';
import { inertAccessEnforcementPorts } from '@app/core-runtime/testing/access-gate';
import type { CoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Effect, Layer, Option, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { makeCommerceCustomerContextOwnerAuthorizationOverlay } from '../../src/persistence/owner-authorization-overlay.ts';

/**
 * TEST-ONLY wiring of Core's REAL Read runtime of this owner for its Communications-only Reads, and the context the Shell
 * would sign for a registered Communications workload call. The grant engine is scripted (every check answers "has") and
 * the context is sealed here instead of by the Shell; everything else of the gate is Core's own over PostgreSQL.
 */

export const INVITATION_ASSESS_KEY = 'commerce.customer-context.communications-invitation-assessment';
export const INVITATION_RELEASE_KEY = 'commerce.customer-context.communications-invitation-release';
export const ASSESS_KEY = 'commerce.customer-context.communications-source-assessment';
export const RELEASE_KEY = 'commerce.customer-context.communications-protected-release';
/** The key under which the integration principal that started the delivery was admitted. */
export const ORIGIN_KEY = 'communications.core.handoff-relay';
export const PREPARE_WORKER = 'communications.core.prepare-message-handoff';
export const RECONCILE_WORKER = 'communications.core.reconcile-provider-evidence';
const JOB = 'communications.core.message-handoff';

export const ownerReadRegistrations = {
  assessment: {
    declarationKey: 'commerce.customer-context.portal-auth-issuance-source.read',
    entrypointKey: 'commerce.customer-context.api.portal-auth-issuance-source',
    // the reshaped answer is published as version 2 (AD-7)
    schemaVersion: '2',
    workloadKey: ASSESS_KEY,
  },
  invitationAssessment: {
    declarationKey: 'commerce.customer-context.counterparty-invitation-assessment.read',
    entrypointKey: 'commerce.customer-context.api.counterparty-invitation-assessment',
    workloadKey: INVITATION_ASSESS_KEY,
  },
  invitationRelease: {
    declarationKey: 'commerce.customer-context.counterparty-invitation-release.read',
    entrypointKey: 'commerce.customer-context.api.counterparty-invitation-release',
    workloadKey: INVITATION_RELEASE_KEY,
  },
  release: {
    declarationKey: 'commerce.customer-context.portal-auth-protected-release.read',
    entrypointKey: 'commerce.customer-context.api.portal-auth-protected-release',
    workloadKey: RELEASE_KEY,
  },
} as const;
export type OwnerReadName = keyof typeof ownerReadRegistrations;

export interface ReaderPrincipal {
  /** Empty for a principal that has no session or API key binding. */
  readonly authBindingId: string;
  /** The workload keys the principal holds, each with the incarnation of its binding. */
  readonly bindings: Readonly<Record<string, string>>;
  readonly principalId: string;
}

export const readerPrincipal = (
  keys: readonly string[],
  principalId: string = randomUUID(),
  authBindingId = '',
): ReaderPrincipal => ({
  authBindingId,
  bindings: Object.fromEntries(keys.map((key) => [key, randomUUID()])),
  principalId,
});

/** One claimed delivery of a Communications worker, which a worker call of that worker must name. */
export const claimDelivery = Effect.fn('OwnerReadsSupport.claimDelivery')(function* claim(
  tenantId: string,
  workerKey: string,
) {
  const sql = yield* PgClient.PgClient;
  const [eventId, messageId] = [randomUUID(), randomUUID()];
  const deliveryId: string = randomUUID();
  const claimId = `admission-claim-${deliveryId}`;
  yield* sql`insert into core.domain_events (domain_event_id, tenant_id, producer_module_key, event_type, subject_module_key, subject_resource_type, subject_resource_id)
    values (${eventId}::uuid, ${tenantId}::uuid, 'communications.core', 'communications.core.admission-fixture.v1', 'communications.core', 'communications.core.message-intent', ${deliveryId})`;
  yield* sql`insert into core.outbox_messages (outbox_message_id, tenant_id, domain_event_id, producer_module_key, topic)
    values (${messageId}::uuid, ${tenantId}::uuid, ${eventId}::uuid, 'communications.core', 'communications.core.admission-fixture.v1')`;
  yield* sql`insert into core.outbox_deliveries (outbox_delivery_id, outbox_message_id, worker_key, consumer_module_key, status, claimed_by, claimed_at, claim_expires_at)
    values (${deliveryId}::uuid, ${messageId}::uuid, ${workerKey}, 'communications.core', 'processing', ${claimId}, now(), now() + interval '10 minutes')`;
  return { claimId, deliveryId, workerKey };
});

export type ClaimedDelivery = Effect.Success<ReturnType<typeof claimDelivery>>;

/** The principals one Communications call chain needs: the handoff job and the integration principal that started it. */
export const seedReaderPrincipals = Effect.fn('OwnerReadsSupport.seedPrincipals')(function* seed(
  tenantId: string,
  principals: readonly (ReaderPrincipal & {
    readonly kind: 'human' | 'integration' | 'system';
    readonly subjectType: '' | 'api_key' | 'user';
    /** The job a `system` principal records it is enrolled for; a fixture job of its own unless named. */
    readonly systemWorkloadKey?: string;
  })[],
) {
  const sql = yield* PgClient.PgClient;
  for (const seeded of principals) {
    const systemWorkloadKey =
      seeded.kind === 'system' ? (seeded.systemWorkloadKey ?? `fixture.job.${seeded.principalId}`) : null;
    yield* sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status, system_workload_key)
      values (${seeded.principalId}::uuid, ${tenantId}::uuid, ${seeded.kind}, 'FICTIONAL', 'active', ${systemWorkloadKey})`;
    if (seeded.subjectType !== '') {
      yield* sql`insert into core.principal_auth_bindings
        (principal_auth_binding_id, tenant_id, principal_id, provider, subject_type, provider_subject_id, status, authentication_namespace_id)
        values (${seeded.authBindingId}::uuid, ${tenantId}::uuid, ${seeded.principalId}::uuid, 'better_auth', ${seeded.subjectType}, ${seeded.principalId}, 'active', ${STAFF_AUTHENTICATION_NAMESPACE_ID})`;
    }
    for (const [workloadKey, incarnation] of Object.entries(seeded.bindings)) {
      yield* sql`insert into core.access_workload_bindings (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
        values (${randomUUID()}::uuid, ${tenantId}::uuid, ${seeded.principalId}::uuid, ${workloadKey}, ${incarnation}::uuid, 'active')`;
    }
  }
});

export interface WorkloadCall {
  readonly delivery?: ClaimedDelivery;
  readonly mode?: 'admission' | 'worker';
  readonly overrides?: Readonly<Record<string, RegisteredGatewayInvitationHandoff | string>>;
  readonly read: OwnerReadName;
  readonly subject?: ReaderPrincipal;
}

/** The Tenant facts a signed workload context states. */
export interface ReaderTenant {
  readonly handoffRelay: ReaderPrincipal;
  readonly handoffSystem: ReaderPrincipal;
  readonly legalEntityId: string;
  readonly prepare: ClaimedDelivery;
  readonly revision: string;
  readonly tenantId: string;
}

export const readerContext = (input: Omit<typeof TrustedPrincipalContextSchema.Encoded, 'authContextRef'>) =>
  Schema.decodeSync(TrustedPrincipalContextSchema)({ authContextRef: `fixture:${randomUUID()}`, ...input });

/** The context the Shell signs for a registered Communications workload call. */
export const asWorkload = (tenant: ReaderTenant, call: WorkloadCall): TrustedPrincipalContext => {
  const { delivery = tenant.prepare, mode = 'worker', overrides = {}, read, subject = tenant.handoffSystem } = call;
  const target = ownerReadRegistrations[read];
  // the invitation Reads require the company of the intent; Auth's are Tenant-wide
  const company = read.startsWith('invitation') ? { legalEntityId: tenant.legalEntityId } : {};
  const claimed =
    mode === 'worker'
      ? {
          claimId: delivery.claimId,
          runReference: delivery.deliveryId,
          workerKey: delivery.workerKey,
          workerModuleKey: 'communications.core',
        }
      : { runReference: randomUUID() };
  const bindingIncarnation = subject.bindings[target.workloadKey] ?? randomUUID();
  const workload = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
    admissionInvocationId: randomUUID(),
    bindingIncarnation,
    declarationKey: target.declarationKey,
    entrypointKey: target.entrypointKey,
    jobKey: JOB,
    legalEntityScope: read.startsWith('invitation') ? 'required' : 'optional',
    ...company,
    originalOwnerBindingIncarnation: bindingIncarnation,
    originalPrincipalId: tenant.handoffRelay.principalId,
    originalWorkloadBindingIncarnation: tenant.handoffRelay.bindings[ORIGIN_KEY],
    originalWorkloadKey: ORIGIN_KEY,
    schemaVersion: 'schemaVersion' in target ? target.schemaVersion : '1',
    sourceAppId: 'communications',
    sourceBuildMarker: 'fixture-build',
    sourceMode: mode,
    workloadKey: target.workloadKey,
    ...claimed,
    ...overrides,
  });
  return trustVerifiedGatewayPrincipalContext(
    Schema.decodeSync(TrustedPrincipalContextSchema)({
      authContextRef: `job:${JOB}:run:${workload.runReference}`,
      authMethod: 'system',
      principalId: subject.principalId,
      tenantId: tenant.tenantId,
    }),
    tenant.revision,
    undefined,
    undefined,
    workload,
    undefined,
    undefined,
    undefined,
    'registered_workload',
  );
};

/**
 * Core resolves a subject's scope before it decides a delegated call's actor, so the scripted intent answers that one question
 * (the Tenant scope, no membership end); every grant question stays unanswered.
 */
const scopeOnlyIntent = Layer.succeed(AccessIntent, {
  authorityFor: (scope) => ({
    ...inertAccessEnforcementPorts().intent.authorityFor(scope),
    readScope: ({ holders }) => {
      const tenantId = TenantIdSchema.make(scope.tenantId);
      return Effect.succeed(
        Option.some({
          deadlines: [],
          holderDeadlines: holders.map((holder) => ({ deadlines: [], holder })),
          scope: { _tag: 'TenantContext' as const, tenantId },
          scopeId: AccessScopeIdSchema.make(randomUUID()),
          tenantId,
        }),
      );
    },
  }),
});

const accessPorts = Layer.mergeAll(
  scopeOnlyIntent,
  Layer.succeed(AccessDecisionLog, { record: () => Effect.void, recordAll: () => Effect.void }),
  Layer.succeed(LegalEntityCandidates, { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) }),
  Layer.succeed(DecisionCheck, {
    checkBulk: (items) => Effect.succeed(items.map(() => ({ permissionship: 'has' as const }))),
  }),
  AccessPrincipalKindSourceLive,
  AccessWorkloadBindingSourceLive,
);

/** Core's real Read runtime of this owner over one database and one approved Application Composition. */
export const readRuntimeOver = (
  persistence: Layer.Layer<CoreDatabase>,
  composition: Layer.Layer<ActiveApplicationCompositionService>,
  {
    // A suite that grants a person (the worst case) wraps Core's decision service; by default it is Core's own.
    decisions = Layer.effect(AccessDecisionGate, AccessDecisionGate),
    // The build this process is deployed as; by default the one its source names.
    deployment = ultramodernApiMarker,
  }: {
    readonly decisions?: Layer.Layer<AccessDecisionGate, never, AccessDecisionGate>;
    readonly deployment?: Parameters<typeof makeReadRuntimeLive>[0];
  } = {},
) => {
  const access = decisions.pipe(
    Layer.provide(AccessDecisionLive),
    Layer.provideMerge(accessPorts),
    Layer.provide(persistence),
  );
  const moduleState = ModuleStateGateLive.pipe(
    Layer.provide(TenantModuleStateServiceLive.pipe(Layer.provide(persistence))),
  );
  return makeReadRuntimeLive(deployment, commerceCustomerContextRegistration).pipe(
    Layer.provide(composition),
    // the owner registration also reads other verticals, so its host must be able to route there; neither Read here does
    Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer)))),
    Layer.provide(
      Layer.mergeAll(
        Layer.sync(OwnerAuthorizationOverlay, makeCommerceCustomerContextOwnerAuthorizationOverlay),
        persistence,
        ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleState)),
        OperationalScopeResolverLive.pipe(Layer.provide(Layer.mergeAll(persistence, ContextAccessLive, access))),
        ContextAccessLive,
        access,
      ),
    ),
    Layer.provide(NodeCrypto.layer),
  );
};
