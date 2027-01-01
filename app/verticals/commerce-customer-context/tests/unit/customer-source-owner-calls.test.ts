import {
  defineDatabaseIdentityEnrollment,
  defineTenantModuleEntrypoint,
  loadCheckedActiveApplicationComposition,
  OntosOperationContractSchema,
  ReadHandlerUnavailable,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import {
  RegisteredGatewayRouteScopeSchema,
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import {
  makeModuleContractFixture,
  makeOwnerApplicationCompositionFixture,
} from '@app/core-runtime/testing/module-contract';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { getReadHandler, getReadServiceFactory } from '@app/core-runtime/testing/reads';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { SourceAdmissionSetRequestSchema } from '@app/party-registry/apis/source-admission-set';
import { SourceCounterpartyAdmissionRequestSchema } from '@app/party-registry/apis/source-counterparty-admission';
import { SourcePersonOccurrenceRequestSchema } from '@app/party-registry/apis/source-person-admission';
import { SourceProcessingEligibilityRequestSchema } from '@app/privacy-contracts/source-processing-eligibility';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import { SourceProcessingEligibilitySetRequestSchema } from '@app/privacy-contracts/source-processing-eligibility-set';
import { privacyOwnerDescriptors } from '@app/privacy/testing/owner-descriptors';
import {
  GatewayDelegatedContextRequestSchema,
  GatewayNativeRouteReadSubjectSchema,
  GatewayRegisteredAssertionSubjectSchema,
} from '@app/shared-contracts';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { ConfigProvider, Effect, Layer, Predicate, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { withModuleOperationExecution } from '../../../../packages/core-runtime/src/modules/module-operation-execution.ts';
import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';
import { CustomerProfileSourceRequestSchema } from '../../shared/apis/customer-profile-source.ts';
import type { CustomerProfileSourceFurtherResultSchema } from '../../shared/apis/customer-profile-source.ts';
import { CustomerProfileSourcePageRequestSchema } from '../../shared/apis/customer-profile-source-page.ts';
import { customerProfileSourcePageRead } from '../../src/api/customer-profile-source-page.read.ts';
import { customerProfileSourceRead } from '../../src/api/customer-profile-source.read.ts';
import { commerceSourceProcessingEligibilityLive } from '../../src/integrations/source-processing-eligibility.ts';
import { commerceSourceProfileOwnerProofLive } from '../../src/integrations/source-profile-owner-proof.ts';
import { commerceCustomerContextRegisteredWorkloadCalls } from '../../src/registered-workload-calls.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const UNIT = 128;
const at = '2026-11-23T12:00:00.000Z';
// The one tenant and company whose source-sync decisions Privacy's contract can carry.
const tenantId = 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9';
const legalEntityId = 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7';
const otherId = 'ab000000-0000-4000-8000-000000000009';
const id = (index: number) => `ab100000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const ref = <const Module extends string, const Kind extends string>(
  moduleId: Module,
  kind: Kind,
  resourceId: string,
) => ({ moduleId, resourceId, resourceType: `${moduleId}.${kind}` as const, tenantId });
const route = { id: 'source-route', revision: 'r1' };
const authority = { issuer: 'erp', mappingRevision: 'v1', namespace: 'customers', recordType: 'CUSTOMER', route };

type Stored = typeof CustomerProfileSourceFurtherResultSchema.Encoded;
/**
 * What the owner holds for a record, by the name of its kind: `missing` has no profile, `foreign` buys from another
 * company, `outside` belongs to another tenant, and every name with `company` is a Counterparty.
 */
const storedCustomer = (recordId: string): Stored => {
  if (recordId.startsWith('missing')) {
    return { _tag: 'ABSENT' };
  }
  const index = Number(recordId.split('-').at(-1));
  const partyRef = ref('party.registry', 'party', id(index));
  const seller = recordId.startsWith('foreign') ? otherId : legalEntityId;
  const tenant = recordId.startsWith('outside') ? otherId : tenantId;
  const profile = {
    moduleId: 'commerce.customer-context',
    resourceId: id(index),
    tenantId: tenant,
  } as const;
  return {
    _tag: 'CURRENT',
    item: {
      icoAuthority: 'PERSONAL',
      partyRef,
      partySourceReference: {
        occurrenceId: `party-${recordId}`,
        recordId,
        source: { issuer: 'erp', namespace: 'customers', recordType: 'CUSTOMER', routeRef: route.id },
      },
      profile: recordId.includes('company')
        ? {
            profileRef: {
              ...profile,
              kind: 'COUNTERPARTY',
              resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
            },
            revision: 1,
            state: 'ACTIVE',
            subject: { counterpartyRef: ref('party.registry', 'counterparty', id(index)), kind: 'COUNTERPARTY' },
          }
        : {
            profileRef: {
              ...profile,
              kind: 'RETAIL',
              resourceType: 'commerce.customer-context.retail-customer-profile',
            },
            revision: 1,
            state: 'ACTIVE',
            subject: {
              kind: 'RETAIL',
              partyRef,
              sellingLegalEntityRef: ref('core.identity', 'legal-entity', seller),
            },
          },
      source: {
        ...authority,
        effectId: `effect-${recordId}`,
        occurrenceId: `customer-${recordId}`,
        order: 1,
        recordId,
        revision: '1',
      },
    },
  };
};
const askedSchema = Schema.Struct({
  value: Schema.Struct({
    furtherRecordIds: CustomerProfileSourceRequestSchema.members[0].fields.furtherRecordIds,
    recordId: CustomerProfileSourceRequestSchema.members[0].fields.recordId,
  }),
});
/** The owner's answer for the records it is asked for, and for a page the records `page` names. */
const ownerDatabase = (page: readonly string[]) =>
  Effect.scoped(
    Effect.flatMap(
      Layer.build(
        scriptedPgClientLayer(
          Effect.succeed(
            testSqlConnection((query, params) =>
              Effect.gen(function* ownerDatabaseProgram() {
                if (query.includes('current_user::text as role')) {
                  return [
                    {
                      legal_entity_id: legalEntityId,
                      operation_at: new Date(at),
                      role: 'ontos_runtime',
                      tenant_id: tenantId,
                    },
                  ];
                }
                if (/^(?:BEGIN|COMMIT|ROLLBACK)/u.test(query)) {
                  return [];
                }
                if (query.includes('read_customer_profile_source_page')) {
                  const items = page
                    .map(storedCustomer)
                    .flatMap((stored) => (Predicate.isTagged(stored, 'CURRENT') ? [stored.item] : []));
                  return [{ outcome: 'AVAILABLE', result: { count: items.length, items } }];
                }
                const { furtherRecordIds, recordId } = (yield* Schema.decodeUnknownEffect(askedSchema)(
                  params.find(Schema.is(askedSchema)),
                ).pipe(Effect.orDie)).value;
                const own = storedCustomer(recordId);
                const result =
                  furtherRecordIds === undefined
                    ? own
                    : { ...own, furtherResults: furtherRecordIds.map(storedCustomer) };
                return [{ outcome: 'AVAILABLE', result }];
              }),
            ),
          ),
        ).pipe(Layer.provide(Reactivity.layer)),
      ),
      (context) => Effect.provideContext(testCoreDatabase, context),
    ),
  );

/** Privacy's decision of one request: it refuses every record named `refused`. */
const decided = (request: SourceProcessingEligibilityRequest, allowed = true) =>
  !allowed || request.source?.recordId.startsWith('refused') === true
    ? { evaluatedAt: at, outcome: 'DENIED', reason: 'PROTECTED_MATERIAL' }
    : {
        authorityIncarnation: 'akros-symmy-source-sync-v3',
        authorityRevision: 'v3',
        evaluatedAt: at,
        evidence: {
          _tag: 'SOURCE_SYNC_PROCESSING_POLICY',
          consumerModuleId: request.consumerModuleId,
          dataUse: 'SOURCE_CUSTOMER_SYNC',
          legalEntityId,
          operation: request.operation,
          policyId: 'akros-symmy-source-sync-v3',
          policyRevision: 'v3',
          purpose: 'CUSTOMER_IMPORT',
          source: request.source,
          target: request.target,
          tenantId,
          trustedDecisionTime: at,
          validUntil: null,
        },
        outcome: 'ALLOWED',
      };
/** Party's admission of one customer: a `merged` one is no longer current, a `guarded` one Party itself refuses. */
const admitted = (item: (typeof SourceAdmissionSetRequestSchema.Type)['items'][number]) => {
  if (/^(?:merged|guarded)/u.test(item.sourceReference.recordId)) {
    return { outcome: 'NOT_ADMISSIBLE' };
  }
  return item.kind === 'PERSON'
    ? {
        outcome: 'SOURCE_PERSON_CURRENT',
        partyRef: item.partyRef,
        partyRevision: 1,
        sourceActionInvocationId: id(1),
        sourceDecisionRef: ref('party.registry', 'party-match-decision', id(2)),
      }
    : {
        counterpartyRef: item.counterpartyRef,
        counterpartyRevision: 'b'.repeat(64),
        currentCustomerRoleRef: ref('party.registry', 'counterparty-role-period', id(3)),
        currentCustomerRoleRevision: 'c'.repeat(64),
        legalEntityRef: ref('core.identity', 'legal-entity', legalEntityId),
        outcome: 'CUSTOMER_CURRENT',
        partyRef: ref('party.registry', 'party', item.counterpartyRef.resourceId),
        partyRevision: 1,
      };
};
const OwnerSchema = Schema.Literals(['admission-set', 'admission', 'eligibility-set', 'eligibility']);
type Owner = typeof OwnerSchema.Type;
const requirement = 'commerce.customer-context.requirement.customer-profile-source';
const requirements = {
  admission: [`${requirement}-counterparty`, `${requirement}-party`],
  'admission-set': [`${requirement}-admissions`],
  eligibility: [`${requirement}-privacy`],
  'eligibility-set': [`${requirement}-privacy-set`],
} satisfies Record<Owner, readonly string[]>;
const sourceRead = 'commerce.customer-context.source-read';
const ownerPaths = {
  'party.registry.api.source-admission-set': 'source-admission-set',
  'party.registry.api.source-counterparty-admission': 'source-counterparty-admission',
  'party.registry.api.source-person-admission': 'source-person-admission',
  'privacy.core.api.source-processing-eligibility': 'source-processing-eligibility',
  'privacy.core.api.source-processing-eligibility-set': 'source-processing-eligibility-set',
} as const;
const AskedSubjectSchema = Schema.Union([
  Schema.toType(GatewayRegisteredAssertionSubjectSchema),
  Schema.toType(GatewayNativeRouteReadSubjectSchema),
]);
/**
 * The one operation the gateway signs for a subject: that of the only call this module registers for the subject's
 * requirement, in the subject's own mode. A recovery and a live call never stand in for each other.
 */
const signedOperation = (audience: string, subject: typeof AskedSubjectSchema.Type) => {
  const declared = (commerceCustomerContextManifest.requirements?.operations ?? []).filter(
    ({ key }) => key === subject.operationRequirementKey,
  );
  const recovering = 'recoveryRequestHash' in subject && subject.recoveryRequestHash !== undefined;
  const rules = commerceCustomerContextRegisteredWorkloadCalls.filter(
    (rule) =>
      rule.audience === audience &&
      rule.entrypointKey === declared[0]?.provider.entrypointKey &&
      rule.schemaVersion === declared[0].provider.schemaVersion &&
      'sourceWorkloadKey' in rule &&
      rule.sourceWorkloadKey === sourceRead &&
      ('allowRecoverySource' in rule && rule.allowRecoverySource) === recovering &&
      (!('declarationKey' in subject) || rule.declarationKey === subject.declarationKey),
  );
  return declared.length === 1 && rules.length === 1
    ? Object.entries(ownerPaths).find(([entrypointKey]) => entrypointKey === rules[0]?.entrypointKey)?.[1]
    : undefined;
};
/** The Shell gateway, Party and Privacy behind the real clients, and every governed call each of them was sent. */
const owners = (answers: { readonly privacySetAllows?: boolean } = {}) => {
  const calls: { readonly owner: Owner; readonly recordIds: readonly string[] }[] = [];
  const delegated: string[] = [];
  const carriers = new Set<string>();
  /** The credentials not spent yet, each for one operation and, where its carrier binds one, one exact request. */
  const credentials = new Map<string, { readonly path: string; readonly requestHash: string | undefined }>();
  const answer = (path: string, body: Schema.Json): Response => {
    if (path === 'source-processing-eligibility') {
      const request = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)(body);
      calls.push({ owner: 'eligibility', recordIds: [request.source?.recordId ?? ''] });
      return Response.json(decided(request));
    }
    if (path === 'source-processing-eligibility-set') {
      const { requests } = Schema.decodeUnknownSync(SourceProcessingEligibilitySetRequestSchema)(body);
      calls.push({ owner: 'eligibility-set', recordIds: requests.map(({ source }) => source?.recordId ?? '') });
      return Response.json({ decisions: requests.map((request) => decided(request, answers.privacySetAllows)) });
    }
    if (path === 'source-admission-set') {
      const { items } = Schema.decodeUnknownSync(SourceAdmissionSetRequestSchema)(body);
      const recordIds = items.map(({ sourceReference }) => sourceReference.recordId);
      calls.push({ owner: 'admission-set', recordIds });
      // One customer Party refuses fails the whole set, as it does in Party.
      return recordIds.some((recordId) => recordId.startsWith('guarded'))
        ? new Response(null, { status: 503 })
        : Response.json({ items: items.map((item) => ({ kind: item.kind, result: admitted(item) })) });
    }
    const item =
      path === 'source-person-admission'
        ? { ...Schema.decodeUnknownSync(SourcePersonOccurrenceRequestSchema)(body), kind: 'PERSON' as const }
        : {
            ...Schema.decodeUnknownSync(SourceCounterpartyAdmissionRequestSchema)(body),
            kind: 'COUNTERPARTY' as const,
          };
    calls.push({ owner: 'admission', recordIds: [item.sourceReference.recordId] });
    return Response.json(admitted(item));
  };
  const issue = (body: Schema.Json): Response => {
    const asked = Schema.decodeUnknownSync(GatewayDelegatedContextRequestSchema)(body);
    const subject = Schema.decodeUnknownSync(AskedSubjectSchema)(asked.subject);
    const path = signedOperation(asked.audience, subject);
    if (path === undefined) {
      return new Response(null, { status: 403 });
    }
    const requestHash = Predicate.isTagged(subject, 'NativeRouteRead')
      ? subject.requestHash
      : subject.recoveryRequestHash;
    delegated.push(subject.operationRequirementKey ?? '');
    carriers.add(requestHash === undefined ? subject._tag : `${subject._tag} of one request`);
    const token = `unit-only-owner-assertion-${delegated.length}`;
    credentials.set(`Bearer ${token}`, { path, requestHash });
    return Response.json({
      apiBaseUrl: `/${asked.audience}-api`,
      compositionRevision: asked.compositionRevision,
      expiresAt: 2_000_000_000,
      token,
    });
  };
  const fetch: typeof globalThis.fetch = (input, init) => {
    const sent = new Request(input, init);
    const path = new URL(sent.url).pathname.split('/').at(-1) ?? '';
    return sent
      .json()
      .then(Schema.decodeUnknownSync(Schema.Json))
      .then((body) => {
        if (path === 'gateway-context') {
          return issue(body);
        }
        const authorization = sent.headers.get('authorization') ?? '';
        const credential = credentials.get(authorization);
        credentials.delete(authorization);
        return credential?.path === path &&
          (credential.requestHash === undefined || credential.requestHash === computeCanonicalValueHash(body))
          ? answer(path, body)
          : new Response(null, { status: 401 });
      });
  };
  const callsTo = (owner: Owner) => calls.filter((call) => call.owner === owner);
  return {
    asked: () => calls.flatMap(({ recordIds }) => recordIds),
    /** The records each call to one owner operation named. */
    calls: (owner: Owner) => callsTo(owner).map(({ recordIds }) => recordIds),
    /** How the caller's authority reached the gateway. */
    carriers,
    cost: () => ({
      party: callsTo('admission').length + callsTo('admission-set').length,
      privacy: callsTo('eligibility').length + callsTo('eligibility-set').length,
    }),
    delegated,
    fetch,
    records: (owner: Owner) => new Set(callsTo(owner).flatMap(({ recordIds }) => recordIds)),
  };
};

const party = makeModuleContractFixture({ appId: 'party-registry', moduleId: 'party.registry' });
const partyRead = (name: string, operationKey: string) =>
  Schema.decodeUnknownSync(OntosOperationContractSchema)({
    apiKey: `party.registry.${name}`,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: `party.registry.api.${name}`,
      moduleKey: 'party.registry',
      role: 'api',
    }),
    operationKey,
    schemaVersion: '1',
  });
const composition = makeOwnerApplicationCompositionFixture({
  additionalOwners: [
    { appId: 'privacy', descriptors: privacyOwnerDescriptors },
    {
      appId: party.deployment.appId,
      descriptors: {
        actions: [],
        moduleId: party.manifest.module.id,
        operationContracts: [
          partyRead('source-admission-set', 'sourceAdmissionSet.execute'),
          partyRead('source-counterparty-admission', 'sourceCounterpartyAdmission.execute'),
          partyRead('source-person-admission', 'sourcePersonAdmission.execute'),
        ],
        outboxSubscriptions: [],
        shellContributions: party.manifest.publicSurface.shellContributions,
      },
    },
  ],
  appId: 'commerce-customer-context',
  ownerRegistration: commerceCustomerContextRegistration,
});
const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authContextRef: 'job:symmy:run:owner-calls',
  authMethod: 'system',
  principalId: id(4),
  tenantId,
});
/** The registered call of one source read this module serves. */
const workloadOf = (read: 'customer-profile-source' | 'customer-profile-source-page') =>
  Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
    admissionInvocationId: id(5),
    bindingIncarnation: id(6),
    declarationKey: `commerce.customer-context.${read}.read`,
    entrypointKey: `commerce.customer-context.api.${read}`,
    jobKey: 'integration.symmy.execute-symmy-job',
    legalEntityId,
    legalEntityScope: 'required',
    originalOwnerBindingIncarnation: id(7),
    originalPrincipalId: id(8),
    originalWorkloadBindingIncarnation: id(9),
    originalWorkloadKey: 'integration.symmy-admit',
    runReference: id(10),
    schemaVersion: '1',
    sourceAppId: 'symmy-integration',
    sourceBuildMarker: 'fixture-build',
    sourceMode: 'worker',
    workloadKey: sourceRead,
  });
/** The same call when the job recovers an earlier effect. */
const recoveryOf = (read: Parameters<typeof workloadOf>[0]) =>
  Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
    ...workloadOf(read),
    recovery: {
      originalActionInvocationId: id(11),
      originalActionKey: 'commerce.customer-context.apply-customer-group-membership-source',
      originalAuthContextRef: 'job:symmy:run:original',
      originalIdempotencyKey: 'original-effect',
      originalPrincipalId: id(8),
      originalRequestHash: 'a'.repeat(64),
      requestHash: 'b'.repeat(64),
    },
  });
/** The Shell's own read of the customers of a membership request, sealed to the route the partner called. */
const membershipRoute = Schema.decodeUnknownSync(RegisteredGatewayRouteScopeSchema)({
  legalEntityId,
  nativeReadReceiver: {
    bindingIncarnation: id(6),
    enrollmentLegalEntityId: legalEntityId,
    originalPrincipalId: id(8),
    originalWorkloadBindingIncarnation: id(9),
    originalWorkloadKey: 'integration.symmy-admit',
    workloadKey: sourceRead,
  },
  operations: [{ entrypointKey: 'commerce.customer-context.api.customer-profile-source', schemaVersion: '1' }],
  principalId: principal.principalId,
  routeCode: 'WHOLESALE',
  routeId: id(12),
  routeKey: 'customerGroupCustomersBatch',
  routeRevision: 'r1',
  sourceRouteId: id(13),
  sourceRouteRevision: 'r1',
  tenantId,
});
/** Whose authority the read runs with: a job's live call, a job's recovery or the Shell under the partner's route. */
const CallerSchema = Schema.Literals(['job', 'membership route', 'recovery']);
type Caller = typeof CallerSchema.Type;
/** The registered call the caller makes; the Shell under a route makes none. */
const callerWorkload = (read: Parameters<typeof workloadOf>[0], caller: Caller) =>
  ({ job: [workloadOf(read)], 'membership route': [], recovery: [recoveryOf(read)] })[caller][0];
const layers = Layer.mergeAll(
  commerceSourceProcessingEligibilityLive.pipe(Layer.provide(nodeCryptoLayer)),
  commerceSourceProfileOwnerProofLive.pipe(Layer.provide(nodeCryptoLayer)),
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: 'true',
      ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.invalid/shell-super-app-api',
    }),
  ),
  Layer.effectDiscard(holdTestModuleCredentials({ 'commerce-customer-context': 'unit-only-module-credential' })),
);
const setup = Layer.build(layers);
const prepare = Effect.fn('OwnerCallsTest.prepare')(function* prepare(
  read: Parameters<typeof workloadOf>[0],
  page: readonly string[] = [],
  caller: Caller = 'job',
) {
  yield* TestClock.setTime(Date.parse(at));
  const { applicationComposition } = yield* composition;
  const { catalog, snapshot } = yield* loadCheckedActiveApplicationComposition(applicationComposition);
  const { revision } = snapshot.composition;
  const scope = trustVerifiedGatewayPrincipalContext(
    { ...principal, correlationId: 'owner-calls', legalEntityId },
    revision,
    { assertion: Redacted.make('unit-only-source-assertion'), audience: 'commerce-customer-context' },
    undefined,
    callerWorkload(read, caller),
    caller === 'membership route' ? membershipRoute : undefined,
  );
  const execution = {
    loadCatalog: Effect.succeed(catalog),
    ownerRegistration: commerceCustomerContextRegistration,
    phase: 'execution' as const,
    revision,
    scope,
  };
  return { database: yield* ownerDatabase(page), execution, revision, scope };
});
const prepareRead = Effect.fn('OwnerCallsTest.prepareRead')(function* prepareRead(
  peer: ReturnType<typeof owners>,
  caller?: Caller,
) {
  const { database, execution, revision, scope } = yield* prepare('customer-profile-source', [], caller);
  return Effect.fn('OwnerCallsTest.read')(function* read(recordIds: readonly string[]) {
    const [recordId, ...furtherRecordIds] = recordIds;
    const input = yield* Schema.decodeUnknownEffect(CustomerProfileSourceRequestSchema)(
      furtherRecordIds.length === 0
        ? { ...authority, mode: 'CURRENT', recordId }
        : { ...authority, furtherRecordIds, mode: 'CURRENT', recordId },
    );
    return yield* database
      .transaction((transaction) =>
        Effect.gen(function* governed() {
          const scoped = yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
          const services = yield* getReadServiceFactory(customerProfileSourceRead)(scoped, scope, revision);
          return yield* withModuleOperationExecution(
            { ...execution, registration: customerProfileSourceRead },
            getReadHandler(customerProfileSourceRead)(input, {
              readKey: customerProfileSourceRead.descriptor.readKey,
              scope,
              services,
            }),
          );
        }),
      )
      .pipe(Effect.provideService(FetchHttpClient.Fetch, peer.fetch));
  });
});
const readPage = Effect.fn('OwnerCallsTest.readPage')(function* readPage(
  recordIds: readonly string[],
  peer: ReturnType<typeof owners>,
) {
  const { database, execution, revision, scope } = yield* prepare('customer-profile-source-page', recordIds);
  const input = yield* Schema.decodeUnknownEffect(CustomerProfileSourcePageRequestSchema)({
    ...authority,
    limit: 100,
    offset: 0,
  });
  return yield* database
    .transaction((transaction) =>
      Effect.gen(function* governed() {
        const scoped = yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
        const services = yield* getReadServiceFactory(customerProfileSourcePageRead)(scoped, scope, revision);
        return yield* withModuleOperationExecution(
          { ...execution, registration: customerProfileSourcePageRead },
          getReadHandler(customerProfileSourcePageRead)(input, {
            readKey: customerProfileSourcePageRead.descriptor.readKey,
            scope,
            services,
          }),
        );
      }),
    )
    .pipe(Effect.provideService(FetchHttpClient.Fetch, peer.fetch));
});
/** What a read of each customer alone answers: its own unproved record is that read's unavailable problem. */
const readAlone = Effect.fn('OwnerCallsTest.readAlone')(function* readAlone(
  recordIds: readonly string[],
  peer: ReturnType<typeof owners>,
  caller?: Caller,
) {
  const read = yield* prepareRead(peer, caller);
  return yield* Effect.forEach(
    recordIds,
    (recordId) =>
      read([recordId]).pipe(
        Effect.catch((error) => {
          expect(error).toBeInstanceOf(ReadHandlerUnavailable);
          return Effect.succeed({ evidence: { resultCount: 0 }, result: { _tag: 'UNAVAILABLE' as const } });
        }),
      ),
    { concurrency: 4 },
  );
});
const readTogether = Effect.fn('OwnerCallsTest.readTogether')(function* readTogether(
  recordIds: readonly string[],
  peer: ReturnType<typeof owners>,
  caller?: Caller,
) {
  const read = yield* prepareRead(peer, caller);
  const { evidence, result } = yield* read(recordIds);
  if (!('furtherResults' in result) || result.furtherResults === undefined) {
    return yield* Effect.die('A read of further records answers each of them');
  }
  const { furtherResults, ...own } = result;
  return { evidence, results: [own, ...furtherResults] };
});
const recordsOf = (kinds: readonly string[], length = UNIT) =>
  Array.from({ length }, (_, index) => `${kinds[index % kinds.length]}-${index}`);
const named = (records: Iterable<string>, kind: RegExp) => [...records].filter((recordId) => kind.test(recordId));
const mixed = [
  'person',
  'company',
  'refused',
  'refused-company',
  'missing',
  'foreign',
  'outside',
  'merged',
  'merged-company',
];
/** Reads `recordIds` together and each alone, and proves both disclose and record the same. */
const compareWithAlone = Effect.fn('OwnerCallsTest.compareWithAlone')(function* compareWithAlone(
  recordIds: readonly string[],
  together: ReturnType<typeof owners>,
  caller?: Caller,
) {
  const single = owners();
  const alone = yield* readAlone(recordIds, single, caller);
  const { evidence, results } = yield* readTogether(recordIds, together, caller);
  expect(results).toHaveLength(recordIds.length);
  for (const [index, recordId] of recordIds.entries()) {
    expect({ recordId, result: results[index] }).toEqual({ recordId, result: alone[index]?.result });
  }
  expect(evidence).toMatchObject({
    resultCount: alone.reduce((count, answer) => count + (answer.evidence.resultCount ?? 0), 0),
  });
  return { results, single };
});

/** Proves the set calls for a caller other than the job, under the one `carrier` its requests travel with. */
const provesCarrier = Effect.fn('OwnerCallsTest.provesCarrier')(function* provesCarrier(
  caller: Caller,
  carrier: string,
) {
  const recordIds = recordsOf(['person', 'company']);
  const together = owners();
  const { results, single } = yield* compareWithAlone(recordIds, together, caller);
  expect(results.every(Predicate.isTagged('CURRENT'))).toBe(true);
  expect(single.cost()).toEqual({ party: UNIT, privacy: UNIT });
  expect(together.cost()).toEqual({ party: 2, privacy: 1 });
  expect(together.carriers).toEqual(new Set([carrier]));
  yield* compareWithAlone(recordsOf(mixed), owners(), caller);
});

describe('the governed calls a read of many source customers makes to Party and Privacy', () => {
  it.effect('proves 128 eligible customers with 2 Party calls and 1 Privacy call instead of 128 of each', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* eligible() {
          const recordIds = recordsOf(['person', 'company']);
          const together = owners();
          const { results, single } = yield* compareWithAlone(recordIds, together);
          expect(results.every(Predicate.isTagged('CURRENT'))).toBe(true);
          expect(single.cost()).toEqual({ party: UNIT, privacy: UNIT });
          expect(together.cost()).toEqual({ party: 2, privacy: 1 });
          expect(together.calls('eligibility-set')).toEqual([recordIds]);
          expect(new Set(together.calls('admission-set').map(({ length }) => length))).toEqual(new Set([100, 28]));
          expect(together.records('admission-set')).toEqual(new Set(recordIds));
          // Every governed call spends an assertion of its own, issued for this read's own requirement.
          expect(together.delegated).toHaveLength(3);
          expect(new Set(together.delegated)).toEqual(
            new Set([...requirements['admission-set'], ...requirements['eligibility-set']]),
          );
          expect(new Set(single.delegated)).toEqual(new Set([...requirements.admission, ...requirements.eligibility]));
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('proves them so for the Shell under the membership route', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.provideContext(provesCarrier('membership route', 'NativeRouteRead of one request'), services),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('proves them so for a job that recovers', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.provideContext(provesCarrier('recovery', 'RegisteredAssertion of one request'), services),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('answers every customer of a mixed unit as a read of that customer alone', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* mixedUnit() {
          const recordIds = recordsOf(mixed);
          const together = owners();
          const { results } = yield* compareWithAlone(recordIds, together);
          const tags = new Map(
            recordIds.map((recordId, index) => [recordId.replace(/-\d+$/u, ''), results[index]?._tag]),
          );
          expect(Object.fromEntries(tags)).toEqual({
            company: 'CURRENT',
            foreign: 'UNAVAILABLE',
            merged: 'UNAVAILABLE',
            'merged-company': 'UNAVAILABLE',
            missing: 'ABSENT',
            outside: 'UNAVAILABLE',
            person: 'CURRENT',
            refused: 'REFUSED',
            'refused-company': 'REFUSED',
          });
          // Party's set is never asked for a customer Privacy refuses, and no owner for one outside the caller's scope.
          expect(named(together.records('admission-set'), /^refused/u)).toEqual([]);
          expect(named(together.records('admission'), /^refused-\d/u)).toEqual([]);
          expect(named(together.asked(), /^(?:missing|outside)/u)).toEqual([]);
          // Only customers the sets left out were asked for alone.
          expect(named(together.records('eligibility'), /^(?:person|company)/u)).toEqual([]);
          expect(named(together.records('admission'), /^(?:person|company)/u)).toEqual([]);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('judges alone only the customers of the Party set that failed', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* failedSet() {
          const recordIds = [...recordsOf(['person', 'company'], UNIT - 1), 'guarded-127'];
          const together = owners();
          const { results } = yield* compareWithAlone(recordIds, together);
          expect(results.filter(Predicate.isTagged('CURRENT'))).toHaveLength(UNIT - 1);
          const last = new Set(recordIds.slice(100));
          expect(together.calls('admission-set')).toHaveLength(2);
          expect(together.records('admission')).toEqual(last);
          expect(together.records('eligibility')).toEqual(last);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('takes no refusal from a Privacy set: every customer it refuses is asked for alone', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* refusedSet() {
          const recordIds = recordsOf(['person', 'company', 'refused']);
          const together = owners({ privacySetAllows: false });
          const { results } = yield* compareWithAlone(recordIds, together);
          expect(results.filter(Predicate.isTagged('REFUSED'))).toHaveLength(Math.floor(UNIT / 3));
          expect(results.filter(Predicate.isTagged('CURRENT'))).toHaveLength(UNIT - Math.floor(UNIT / 3));
          expect(together.calls('eligibility-set')).toHaveLength(1);
          expect(together.calls('admission-set')).toHaveLength(0);
          expect(together.calls('eligibility')).toHaveLength(UNIT);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('fails the read for its own unproved customer and answers its own refused one', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* ownRecord() {
          for (const own of ['merged-0', 'foreign-0', 'outside-0']) {
            const read = yield* prepareRead(owners());
            expect(yield* read([own, 'person-1']).pipe(Effect.flip)).toBeInstanceOf(ReadHandlerUnavailable);
          }
          const { results } = yield* compareWithAlone(['refused-0', 'person-1', 'company-2'], owners());
          expect(results).toMatchObject([{ _tag: 'REFUSED' }, { _tag: 'CURRENT' }, { _tag: 'CURRENT' }]);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('still fails a whole customer page for one customer Privacy refuses in its set', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* refusedPage() {
          const allowed = owners();
          const { evidence } = yield* readPage(['person-0', 'company-1', 'merged-2'], allowed);
          expect(evidence).toMatchObject({ resultCount: 2 });
          expect(allowed.cost()).toEqual({ party: 1, privacy: 1 });
          const refused = readPage(['person-0', 'refused-1', 'company-2'], owners());
          expect(yield* refused.pipe(Effect.flip)).toBeInstanceOf(ReadHandlerUnavailable);
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );
});
