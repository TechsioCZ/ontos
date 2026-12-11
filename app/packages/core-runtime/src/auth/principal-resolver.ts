import { and, eq } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Clock, Context, Effect, Layer, Schema } from 'effect';

import { admissionQuestion, rememberedAdmissionRead } from '../access/enforcement/admission-reads.ts';
import { CoreDatabase } from '../db/client.ts';
import type { PrincipalKind } from '../db/schema.ts';
import { actionInvocations, auditEvents, principalAuthBindings, principals, tenants } from '../db/schema.ts';
import type { CoreDatabaseExecutor } from '../db/types.ts';
import type { PrincipalResolutionError } from './principal-resolver-errors.ts';
import {
  PrincipalBindingAmbiguousError,
  PrincipalBindingInactiveError,
  PrincipalBindingMissingError,
  PrincipalInactiveError,
  PrincipalResolverUnavailableError,
  TenantInactiveError,
} from './principal-resolver-errors.ts';

export interface AvailableTenant {
  readonly name: string;
  readonly tenantId: string;
}

export interface ResolvedPrincipalIdentity {
  readonly authBindingId: string;
  readonly displayName: string;
  readonly principalId: string;
  readonly principalKind: PrincipalKind;
  readonly tenantId: string;
}

export interface ApiKeyBindingAdministration {
  readonly providerSubjectId: string;
  readonly status: 'active' | 'disabled' | 'revoked';
}

const ApiKeyBindingStatusSchema = Schema.Literals(['active', 'disabled', 'revoked']);
const isApiKeyBindingStatus = Schema.is(ApiKeyBindingStatusSchema);

const ProviderSubjectIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).pipe(
  Schema.brand('ProviderSubjectId'),
);

export const ProviderSubjectSchema = Schema.Struct({
  provider: Schema.Literal('better_auth'),
  providerSubjectId: ProviderSubjectIdSchema,
  subjectType: Schema.Literals(['user', 'api_key']),
});

export interface ProviderSubject {
  readonly provider: 'better_auth';
  readonly providerSubjectId: string;
  readonly subjectType: 'api_key' | 'user';
}

const EvidencePrincipalIdSchema = Schema.String.pipe(Schema.brand('PrincipalId'));
const SupportImpersonationStartedEvidenceSchema = Schema.Struct({
  checkpoint: Schema.Literal('started'),
  originalPrincipalId: EvidencePrincipalIdSchema,
  reason: Schema.String,
  sessionRef: Schema.String,
  targetPrincipalId: EvidencePrincipalIdSchema,
});

export interface PrincipalResolutionRecord {
  readonly authBindingId: string;
  readonly bindingCreatedAt: Date;
  readonly bindingRevokedAt: Date | null;
  readonly bindingStatus: string;
  readonly displayName: string;
  readonly principalId: string;
  readonly principalKind: PrincipalKind;
  readonly principalStatus: string;
  readonly tenantId: string;
  readonly tenantName: string;
  readonly tenantStatus: string;
}

type PrincipalResolutionRecordLoadResult = Effect.Effect<readonly PrincipalResolutionRecord[], EffectDrizzleQueryError>;

interface PrincipalResolutionRecordReader<Result extends PrincipalResolutionRecordLoadResult> {
  readonly load: (subject: ProviderSubject, tenantId?: string) => Result;
}

type PrincipalResolutionRecordRepository = PrincipalResolutionRecordReader<PrincipalResolutionRecordLoadResult>;

const unavailable = (reason: string, cause?: unknown): PrincipalResolverUnavailableError =>
  new PrincipalResolverUnavailableError({ cause, reason });

const loadPrincipalResolutionRecords = <Result extends PrincipalResolutionRecordLoadResult>(
  repository: PrincipalResolutionRecordReader<Result>,
  subject: ProviderSubject,
  tenantId?: string,
): Effect.Effect<readonly PrincipalResolutionRecord[], PrincipalResolverUnavailableError> =>
  repository
    .load(subject, tenantId)
    .pipe(Effect.mapError((cause) => unavailable('Unable to resolve the authenticated principal', cause)));

const compareText = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
};

const eligibleRecords = (
  records: readonly PrincipalResolutionRecord[],
): Effect.Effect<readonly PrincipalResolutionRecord[], PrincipalResolutionError> => {
  if (records.length === 0) {
    return Effect.fail(new PrincipalBindingMissingError());
  }

  const activeBindings = records.filter(
    (record) => record.bindingStatus === 'active' && record.bindingRevokedAt === null,
  );
  if (activeBindings.length === 0) {
    return Effect.fail(new PrincipalBindingInactiveError());
  }

  const activePrincipals = activeBindings.filter((record) => record.principalStatus === 'active');
  if (activePrincipals.length === 0) {
    return Effect.fail(new PrincipalInactiveError());
  }

  const activeTenants = activePrincipals.filter((record) => record.tenantStatus === 'active');
  if (activeTenants.length === 0) {
    return Effect.fail(new TenantInactiveError());
  }

  const tenantIds = new Set(activeTenants.map((record) => record.tenantId));
  if (tenantIds.size !== activeTenants.length) {
    return Effect.fail(new PrincipalBindingAmbiguousError());
  }

  return Effect.succeed(activeTenants);
};

const toResolvedIdentity = (record: PrincipalResolutionRecord): ResolvedPrincipalIdentity => ({
  authBindingId: record.authBindingId,
  displayName: record.displayName,
  principalId: record.principalId,
  principalKind: record.principalKind,
  tenantId: record.tenantId,
});

const eligibleHumanRecords = (
  records: readonly PrincipalResolutionRecord[],
): Effect.Effect<readonly PrincipalResolutionRecord[], PrincipalResolutionError> =>
  eligibleRecords(records).pipe(
    Effect.flatMap((eligible) => {
      const humans = eligible.filter((record) => record.principalKind === 'human');
      return humans.length === 0 ? Effect.fail(new PrincipalInactiveError()) : Effect.succeed(humans);
    }),
  );

export const classifyAvailableTenants = (
  records: readonly PrincipalResolutionRecord[],
): Effect.Effect<readonly AvailableTenant[], PrincipalResolutionError> =>
  eligibleHumanRecords(records).pipe(
    Effect.map((eligible) =>
      eligible
        .map((record) => ({
          name: record.tenantName,
          tenantId: record.tenantId,
        }))
        .toSorted((left, right) => compareText(left.name, right.name) || compareText(left.tenantId, right.tenantId)),
    ),
  );

const listAvailableTenantsFromRepository = <Result extends PrincipalResolutionRecordLoadResult>(
  repository: PrincipalResolutionRecordReader<Result>,
  betterAuthUserId: string,
): Effect.Effect<readonly AvailableTenant[], PrincipalResolutionError> =>
  loadPrincipalResolutionRecords(repository, {
    provider: 'better_auth',
    providerSubjectId: betterAuthUserId,
    subjectType: 'user',
  }).pipe(Effect.flatMap(classifyAvailableTenants));

export const classifyDefaultPrincipal = (
  records: readonly PrincipalResolutionRecord[],
): Effect.Effect<ResolvedPrincipalIdentity, PrincipalResolutionError> =>
  eligibleHumanRecords(records).pipe(
    Effect.map((eligible) =>
      eligible.toSorted(
        (left, right) =>
          left.bindingCreatedAt.getTime() - right.bindingCreatedAt.getTime() ||
          compareText(left.tenantId, right.tenantId),
      ),
    ),
    Effect.flatMap(([first]) =>
      first === undefined ? Effect.fail(new PrincipalBindingMissingError()) : Effect.succeed(toResolvedIdentity(first)),
    ),
  );

export const classifySelectedPrincipal = (
  records: readonly PrincipalResolutionRecord[],
  selectedTenantId: string,
): Effect.Effect<ResolvedPrincipalIdentity, PrincipalResolutionError> =>
  eligibleHumanRecords(records).pipe(
    Effect.flatMap((eligible) => {
      const selected = eligible.find((record) => record.tenantId === selectedTenantId);
      return selected === undefined
        ? Effect.fail(new PrincipalBindingMissingError())
        : Effect.succeed(toResolvedIdentity(selected));
    }),
  );

export const classifyApiKeyPrincipal = Effect.fn('PrincipalResolver.classifyApiKeyPrincipal')(
  function* classifyApiKeyPrincipalEffect(records: readonly PrincipalResolutionRecord[]) {
    const eligible = yield* eligibleRecords(records);
    const [only] = eligible;
    if (eligible.length !== 1 || only === undefined) {
      return yield* new PrincipalBindingAmbiguousError();
    }
    if (!['human', 'service', 'integration', 'agent'].includes(only.principalKind)) {
      return yield* new PrincipalInactiveError();
    }
    return toResolvedIdentity(only);
  },
);

/** The principal a Better Auth API key resolves to. */
const BetterAuthApiKeyQuestion =
  admissionQuestion<Effect.Success<ReturnType<typeof classifyApiKeyPrincipal>>>('better-auth-api-key');

/** One active managed API key binding of a Current service Principal in this resolver's namespace. */
export interface ServicePrincipalApiKey {
  readonly authBindingId: string;
  readonly providerKeyId: string;
}

export interface PrincipalResolverService {
  /** The staff namespace is supplied by trusted deployment composition. */
  readonly authenticationNamespaceId: string;
  readonly listAvailableTenants: (
    betterAuthUserId: string,
  ) => Effect.Effect<readonly AvailableTenant[], PrincipalResolutionError>;
  readonly loadApiKeyBindingForAdministration: (input: {
    readonly authBindingId: string;
    readonly principalId: string;
    readonly tenantId: string;
  }) => Effect.Effect<ApiKeyBindingAdministration, PrincipalResolutionError>;
  readonly resolveApiKeyBindingSubject: (input: {
    readonly authBindingId: string;
    readonly principalId: string;
    readonly tenantId: string;
  }) => Effect.Effect<string, PrincipalResolutionError>;
  readonly resolveBetterAuthApiKey: (
    betterAuthApiKeyId: string,
  ) => Effect.Effect<ResolvedPrincipalIdentity, PrincipalResolutionError>;
  readonly resolveBetterAuthUserForPrincipal: (input: {
    readonly principalId: string;
    readonly tenantId: string;
  }) => Effect.Effect<string, PrincipalResolutionError>;
  readonly resolveBetterAuthUserForTenant: (
    betterAuthUserId: string,
    tenantId: string,
  ) => Effect.Effect<ResolvedPrincipalIdentity, PrincipalResolutionError>;
  readonly resolveDefaultBetterAuthUser: (
    betterAuthUserId: string,
  ) => Effect.Effect<ResolvedPrincipalIdentity, PrincipalResolutionError>;
  /**
   * The provider subject recorded on one exact external user binding, only while the binding, its human Principal
   * and the Tenant are active. The caller names the external namespace the binding must belong to.
   */
  readonly resolveExternalUserBindingSubject: (input: {
    readonly authBindingId: string;
    readonly authenticationNamespaceId: string;
    readonly principalId: string;
    readonly tenantId: string;
  }) => Effect.Effect<string, PrincipalResolutionError>;
  readonly resolveProviderSubject: (
    subject: ProviderSubject,
    tenantId?: string,
  ) => Effect.Effect<ResolvedPrincipalIdentity, PrincipalResolutionError>;
  readonly resolveServicePrincipalApiKeys: (input: {
    readonly principalId: string;
    readonly tenantId: string;
  }) => Effect.Effect<readonly ServicePrincipalApiKey[], PrincipalResolutionError>;
  readonly verifySupportImpersonationStarted: (input: {
    readonly actionId: string;
    readonly originalPrincipalId: string;
    readonly reason: string;
    readonly sessionId: string;
    readonly targetPrincipalId: string;
    readonly tenantId: string;
  }) => Effect.Effect<boolean, PrincipalResolverUnavailableError>;
}

export class PrincipalResolver extends Context.Service<PrincipalResolver, PrincipalResolverService>()(
  '@app/core-runtime/auth/principal-resolver/PrincipalResolver',
) {}

export interface PrincipalResolverConfiguration {
  /** A validated deployment registration value; request data never supplies this value. */
  readonly authenticationNamespaceId: string;
}

export const makePrincipalResolver = (
  database: {
    readonly executor: Pick<CoreDatabaseExecutor, 'insert' | 'select'>;
  },
  configuration: PrincipalResolverConfiguration,
): PrincipalResolverService => {
  const { authenticationNamespaceId } = configuration;
  /** Last audited denial for this resolver runtime, scoped to its database and authentication namespace. */
  const inactiveDenialAuditedAt = new Map<string, number>();
  const recordRepository: PrincipalResolutionRecordRepository = {
    load: (subject, tenantId) =>
      database.executor
        .select({
          authBindingId: principalAuthBindings.principalAuthBindingId,
          bindingCreatedAt: principalAuthBindings.createdAt,
          bindingRevokedAt: principalAuthBindings.revokedAt,
          bindingStatus: principalAuthBindings.status,
          displayName: principals.displayName,
          principalId: principals.principalId,
          principalKind: principals.kind,
          principalStatus: principals.status,
          tenantId: tenants.tenantId,
          tenantName: tenants.name,
          tenantStatus: tenants.status,
        })
        .from(principalAuthBindings)
        .innerJoin(
          principals,
          and(
            eq(principals.principalId, principalAuthBindings.principalId),
            eq(principals.tenantId, principalAuthBindings.tenantId),
          ),
        )
        .innerJoin(tenants, eq(tenants.tenantId, principalAuthBindings.tenantId))
        .where(
          and(
            eq(principalAuthBindings.provider, subject.provider),
            eq(principalAuthBindings.authenticationNamespaceId, authenticationNamespaceId),
            eq(principalAuthBindings.subjectType, subject.subjectType),
            eq(principalAuthBindings.providerSubjectId, subject.providerSubjectId),
            ...(tenantId === undefined ? [] : [eq(principalAuthBindings.tenantId, tenantId)]),
          ),
        ),
  };
  /**
   * Sales-demo people administration (accounts-admin lane): a request of a deactivated human account is rejected
   * below with `PrincipalInactiveError`; record that denial once per principal and minute in `core.audit_events`
   * so the administrator sees the rejected attempt in the audit trail. Failures to audit never change the outcome.
   */
  const recordInactiveHumanDenials = (records: readonly PrincipalResolutionRecord[], subject: ProviderSubject) =>
    Effect.forEach(
      records.filter(
        (record) =>
          record.principalKind === 'human' &&
          record.principalStatus === 'disabled' &&
          record.bindingStatus === 'active' &&
          record.bindingRevokedAt === null,
      ),
      (record) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => {
            const last = inactiveDenialAuditedAt.get(record.principalId) ?? 0;
            if (now - last < 60_000) {
              return Effect.void;
            }
            inactiveDenialAuditedAt.set(record.principalId, now);
            return database.executor
              .insert(auditEvents)
              .values({
                auditProfile: 'sensitive',
                authBindingId: record.authBindingId,
                authMethod: subject.subjectType === 'api_key' ? 'api_key' : 'session',
                eventType: 'authn.rejected',
                evidenceJson: { reason: 'principal_disabled', subjectType: subject.subjectType },
                outcome: 'denied',
                outcomeCode: 'principal_inactive',
                outcomeStage: 'authn',
                principalId: record.principalId,
                targetModuleKey: 'core.identity',
                targetResourceId: record.principalId,
                targetResourceType: 'principal',
                tenantId: record.tenantId,
              })
              .pipe(Effect.ignore);
          }),
        ),
      { concurrency: 1, discard: true },
    );
  const loadRecords = (subject: ProviderSubject, tenantId?: string) =>
    loadPrincipalResolutionRecords(recordRepository, subject, tenantId).pipe(
      Effect.tap((records) => recordInactiveHumanDenials(records, subject)),
    );
  const loadApiKeyBindingSubject = (input: {
    readonly authBindingId: string;
    readonly principalId: string;
    readonly tenantId: string;
  }) =>
    database.executor
      .select({
        providerSubjectId: principalAuthBindings.providerSubjectId,
        revokedAt: principalAuthBindings.revokedAt,
        status: principalAuthBindings.status,
      })
      .from(principalAuthBindings)
      .where(
        and(
          eq(principalAuthBindings.principalAuthBindingId, input.authBindingId),
          eq(principalAuthBindings.tenantId, input.tenantId),
          eq(principalAuthBindings.principalId, input.principalId),
          eq(principalAuthBindings.authenticationNamespaceId, authenticationNamespaceId),
          eq(principalAuthBindings.subjectType, 'api_key'),
        ),
      )
      .limit(1)
      .pipe(
        Effect.mapError((cause) => unavailable('Unable to resolve the API key binding', cause)),
        Effect.map(([record]) => record),
      );

  /** The binding, Principal and Tenant facts of the bindings of one exact Principal in one namespace. */
  const loadPrincipalBindings = (input: {
    readonly authenticationNamespaceId: string;
    readonly principalId: string;
    readonly subjectType: ProviderSubject['subjectType'];
    readonly tenantId: string;
  }) =>
    database.executor
      .select({
        authBindingId: principalAuthBindings.principalAuthBindingId,
        bindingRevokedAt: principalAuthBindings.revokedAt,
        bindingStatus: principalAuthBindings.status,
        principalKind: principals.kind,
        principalStatus: principals.status,
        providerSubjectId: principalAuthBindings.providerSubjectId,
        tenantStatus: tenants.status,
      })
      .from(principalAuthBindings)
      .innerJoin(
        principals,
        and(
          eq(principals.principalId, principalAuthBindings.principalId),
          eq(principals.tenantId, principalAuthBindings.tenantId),
        ),
      )
      .innerJoin(tenants, eq(tenants.tenantId, principalAuthBindings.tenantId))
      .where(
        and(
          eq(principalAuthBindings.tenantId, input.tenantId),
          eq(principalAuthBindings.principalId, input.principalId),
          eq(principalAuthBindings.authenticationNamespaceId, input.authenticationNamespaceId),
          eq(principalAuthBindings.subjectType, input.subjectType),
        ),
      )
      .pipe(Effect.mapError((cause) => unavailable('Unable to resolve the principal bindings', cause)));

  /** The bindings of a Principal of one kind that are active together with the Principal and the Tenant. */
  const currentBindingsOf = Effect.fn('PrincipalResolver.currentBindings')(function* currentBindings(
    input: Parameters<typeof loadPrincipalBindings>[0],
    principalKind: PrincipalKind,
  ) {
    const records = yield* loadPrincipalBindings(input);
    if (records.length === 0) {
      return yield* new PrincipalBindingMissingError();
    }
    const active = records.filter((record) => record.bindingStatus === 'active' && record.bindingRevokedAt === null);
    if (active.length === 0) {
      return yield* new PrincipalBindingInactiveError();
    }
    if (active.some((record) => record.principalStatus !== 'active' || record.principalKind !== principalKind)) {
      return yield* new PrincipalInactiveError();
    }
    if (active.some((record) => record.tenantStatus !== 'active')) {
      return yield* new TenantInactiveError();
    }
    return active;
  });

  return {
    authenticationNamespaceId,
    listAvailableTenants: (betterAuthUserId) => listAvailableTenantsFromRepository(recordRepository, betterAuthUserId),
    loadApiKeyBindingForAdministration: (input) =>
      loadApiKeyBindingSubject(input).pipe(
        Effect.flatMap(
          (
            record,
          ): Effect.Effect<
            ApiKeyBindingAdministration,
            PrincipalBindingInactiveError | PrincipalBindingMissingError
          > => {
            if (record === undefined) {
              return Effect.fail(new PrincipalBindingMissingError());
            }
            if (isApiKeyBindingStatus(record.status)) {
              return Effect.succeed({
                providerSubjectId: record.providerSubjectId,
                status: record.status,
              });
            }
            return Effect.fail(new PrincipalBindingInactiveError());
          },
        ),
      ),
    resolveApiKeyBindingSubject: (input) =>
      loadApiKeyBindingSubject(input).pipe(
        Effect.flatMap(
          (record): Effect.Effect<string, PrincipalBindingInactiveError | PrincipalBindingMissingError> => {
            if (record === undefined) {
              return Effect.fail(new PrincipalBindingMissingError());
            }
            if (record.status !== 'active' || record.revokedAt !== null) {
              return Effect.fail(new PrincipalBindingInactiveError());
            }
            return Effect.succeed(record.providerSubjectId);
          },
        ),
      ),
    // One admission (a gateway mint) resolves a key once (`rememberedAdmissionRead`), however often it asks.
    resolveBetterAuthApiKey: (betterAuthApiKeyId) =>
      rememberedAdmissionRead(
        BetterAuthApiKeyQuestion,
        [betterAuthApiKeyId],
        false,
        loadRecords({
          provider: 'better_auth',
          providerSubjectId: betterAuthApiKeyId,
          subjectType: 'api_key',
        }).pipe(Effect.flatMap(classifyApiKeyPrincipal)),
      ),
    resolveBetterAuthUserForPrincipal: (input) =>
      database.executor
        .select({
          providerSubjectId: principalAuthBindings.providerSubjectId,
          revokedAt: principalAuthBindings.revokedAt,
          status: principalAuthBindings.status,
        })
        .from(principalAuthBindings)
        .innerJoin(
          principals,
          and(
            eq(principals.tenantId, principalAuthBindings.tenantId),
            eq(principals.principalId, principalAuthBindings.principalId),
          ),
        )
        .where(
          and(
            eq(principalAuthBindings.tenantId, input.tenantId),
            eq(principalAuthBindings.principalId, input.principalId),
            eq(principalAuthBindings.authenticationNamespaceId, authenticationNamespaceId),
            eq(principalAuthBindings.provider, 'better_auth'),
            eq(principalAuthBindings.subjectType, 'user'),
            eq(principals.kind, 'human'),
            eq(principals.status, 'active'),
          ),
        )
        .pipe(
          Effect.mapError((cause) => unavailable('Unable to resolve the principal provider subject', cause)),
          Effect.flatMap(
            (records): Effect.Effect<string, PrincipalBindingAmbiguousError | PrincipalBindingMissingError> => {
              const active = records.filter((record) => record.status === 'active' && record.revokedAt === null);
              if (active.length === 0) {
                return Effect.fail(new PrincipalBindingMissingError());
              }
              const [only] = active;
              if (active.length !== 1 || only === undefined) {
                return Effect.fail(new PrincipalBindingAmbiguousError());
              }
              return Effect.succeed(only.providerSubjectId);
            },
          ),
        ),
    resolveBetterAuthUserForTenant: (betterAuthUserId, tenantId) =>
      loadRecords(
        {
          provider: 'better_auth',
          providerSubjectId: betterAuthUserId,
          subjectType: 'user',
        },
        tenantId,
      ).pipe(Effect.flatMap((records) => classifySelectedPrincipal(records, tenantId))),
    resolveDefaultBetterAuthUser: (betterAuthUserId) =>
      loadRecords({
        provider: 'better_auth',
        providerSubjectId: betterAuthUserId,
        subjectType: 'user',
      }).pipe(Effect.flatMap(classifyDefaultPrincipal)),
    resolveExternalUserBindingSubject: (input) =>
      currentBindingsOf({ ...input, subjectType: 'user' }, 'human').pipe(
        Effect.flatMap((records) => {
          const bound = records.find((record) => record.authBindingId === input.authBindingId);
          return bound === undefined
            ? Effect.fail(new PrincipalBindingInactiveError())
            : Effect.succeed(bound.providerSubjectId);
        }),
      ),
    resolveProviderSubject: (subject, tenantId) =>
      loadRecords(subject, tenantId).pipe(
        Effect.flatMap((records) => {
          if (subject.subjectType === 'api_key') {
            return classifyApiKeyPrincipal(records);
          }
          if (tenantId === undefined) {
            return classifyDefaultPrincipal(records);
          }
          return classifySelectedPrincipal(records, tenantId);
        }),
      ),
    resolveServicePrincipalApiKeys: (input) =>
      currentBindingsOf({ ...input, authenticationNamespaceId, subjectType: 'api_key' }, 'service').pipe(
        Effect.map((records) =>
          records.map((record) => ({
            authBindingId: record.authBindingId,
            providerKeyId: record.providerSubjectId,
          })),
        ),
      ),
    verifySupportImpersonationStarted: (input) =>
      database.executor
        .select({ evidence: auditEvents.evidenceJson })
        .from(actionInvocations)
        .innerJoin(
          auditEvents,
          and(
            eq(auditEvents.tenantId, actionInvocations.tenantId),
            eq(auditEvents.actionInvocationId, actionInvocations.actionInvocationId),
          ),
        )
        .where(
          and(
            eq(actionInvocations.tenantId, input.tenantId),
            eq(actionInvocations.principalId, input.originalPrincipalId),
            eq(actionInvocations.actionKey, 'core.identity.record-support-impersonation'),
            eq(actionInvocations.idempotencyKey, `${input.actionId}:started`),
            eq(actionInvocations.status, 'succeeded'),
            eq(auditEvents.eventType, 'action.executed'),
            eq(auditEvents.outcome, 'succeeded'),
          ),
        )
        .pipe(
          Effect.mapError((cause) => unavailable('Unable to verify the support impersonation lifecycle', cause)),
          Effect.map((records) =>
            records.some(({ evidence }) => {
              if (!Schema.is(SupportImpersonationStartedEvidenceSchema)(evidence)) {
                return false;
              }
              return (
                evidence.checkpoint === 'started' &&
                evidence.originalPrincipalId === input.originalPrincipalId &&
                evidence.reason === input.reason &&
                evidence.targetPrincipalId === input.targetPrincipalId &&
                evidence.sessionRef === `better-auth-session:${input.sessionId}`
              );
            }),
          ),
        ),
  };
};

const principalResolverLive = (configuration: PrincipalResolverConfiguration) =>
  Layer.effect(
    PrincipalResolver,
    CoreDatabase.pipe(Effect.map((database) => makePrincipalResolver(database, configuration))),
  );

export { principalResolverLive as PrincipalResolverLive };
