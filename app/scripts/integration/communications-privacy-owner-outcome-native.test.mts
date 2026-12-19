import { randomUUID } from 'node:crypto';

import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { issueGatewayContext } from '@app/shared-contracts';
import type { SessionGatewayContextRequest } from '@app/shared-contracts';
import {
  executeRecordOwnerExecutionEvidenceWithAuthorization,
  executeSetLanguagePolicyWithAuthorization,
} from '@app/communications/api/client';
import { scopePartRefs } from '@app/communications/privacy-owner/inventory';
import { executeTemplateRevisionListWithAuthorization } from '../../verticals/communications/src/api/template-revision-list-client.ts';
import { executeDispatchPrivacyMeasureWithAuthorization } from '@app/privacy/api/client';
import { PrivacyMeasureHandoffSchema } from '@app/privacy/domain/privacy-measure-handoff';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { expect, it } from 'effect-rstest';
import { Duration, Effect, Exit, Layer, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { makeTestTenantRoleAccess } from '../../packages/core-runtime/src/testing/tenant-access-roles.ts';
import { decideOne, step } from '../../verticals/communications/tests/support/history-world.ts';
import { handoffDouble } from '../../verticals/communications/tests/support/intake-fixtures.ts';
import { intakeWorld } from '../../verticals/communications/tests/support/intake-world.ts';
import { makeRuntimeDatabase } from '../../verticals/communications/tests/support/persistence.fixture.ts';
import {
  buildProductOwner,
  buildProductWorker,
  encodeProductComposition,
  nativePorts,
  publishedComposition,
  publishedOwnerContracts,
  startProductOwner,
  startProductWorker,
} from './support/symmy-c14-product-runtime.mts';
import { startPrivacyReportRelay } from './support/symmy-privacy-report-relay.mts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

const DISPATCH = 'privacy.core.privacy-measure.dispatch';
const RECORD_OUTCOME = 'privacy.core.owner-execution-outcome.record';
const RECEIPT_READ = 'communications.core.privacy-owner-execution-outcome.read';
const EVIDENCE_RECORD = 'communications.core.owner-execution-evidence.record';
/** The Communications HTTP prefix every request of this test goes to. */
const COMMUNICATIONS_API = '/communications-api';
const EVIDENCE_ACTION = 'communications.core.record-owner-execution-evidence';
/** The permission of another company-free Action of the same audience, which the Action-bound assertion must not run. */
const LANGUAGE_POLICY_SET = 'communications.core.language-policy.set';
/** The permission of an `optional`-scope Read of the same audience, which the marked assertion must not open. */
const TEMPLATE_READ = 'communications.core.template-revision.read';
const RECEIVE_WORKER = 'communications.core.receive-privacy-measure';
const CONTINUATION_WORKER = 'communications.core.report-privacy-owner-outcome';
const FIRST_EVIDENCE = 'FICTIONAL-evidence-1';
/** One fictional recipient per measure, so each measure's targets are all the content its own subject has. */
const recipients = { first: 'customer-1', second: 'customer-2', third: 'customer-3' } as const;

class OwnerOutcomeNativeFailure extends Schema.TaggedError<OwnerOutcomeNativeFailure>()('OwnerOutcomeNativeFailure', {
  reason: Schema.String,
}) {}

const observeUntil = <A, E, R>(reason: string, observation: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  Effect.gen(function* observe() {
    for (;;) {
      const observed = yield* observation;
      if (done(observed)) {
        return observed;
      }
      yield* Effect.sleep(Duration.millis(100));
    }
  }).pipe(
    Effect.timeoutOrElse({ duration: Duration.seconds(70), orElse: () => new OwnerOutcomeNativeFailure({ reason }) }),
  );

const outcomeRows = Schema.Array(
  Schema.Struct({ attempt: Schema.Int, reason: Schema.OptionFromNullOr(Schema.String), status: Schema.String }),
);
const deliveryRows = Schema.Tuple([
  Schema.Struct({ failures: Schema.Int, succeeded: Schema.Int, unfinished: Schema.Int }),
]);
const handoffRows = Schema.Tuple([Schema.Struct({ fingerprint: Schema.String })]);

const communicationsApp = 'communications';
const privacyApp = 'privacy';
const communicationsRelay = 'communications-relay';
const privacyRelay = 'privacy-relay';

/** The real Shell, Privacy and Communications processes of this worktree over one isolated native database. */
const makeFixture = Effect.fn('CommunicationsPrivacyOutcomeNative.fixture')(function* makeFixture() {
  const ports = yield* nativePorts([communicationsApp, privacyApp, communicationsRelay, privacyRelay]);
  const portOf = (key: string) =>
    Effect.fromNullishOr(ports.get(key)).pipe(
      Effect.mapError(() => new OwnerOutcomeNativeFailure({ reason: `No port for ${key}` })),
    );
  const privacyOrigin = `http://127.0.0.1:${yield* portOf(privacyApp)}`;
  const communicationsOrigin = `http://127.0.0.1:${yield* portOf(communicationsApp)}`;
  // Each owner reaches the other through the Composition backend, so those requests cross these relays.
  const reportRelay = yield* startPrivacyReportRelay({
    ownerOrigin: privacyOrigin,
    port: yield* portOf(privacyRelay),
  });
  const receiptRelay = yield* startPrivacyReportRelay({
    lossPath: '/reads/privacy-owner-execution-outcome',
    ownerOrigin: communicationsOrigin,
    port: yield* portOf(communicationsRelay),
  });
  const contracts = yield* publishedOwnerContracts([communicationsApp, privacyApp]);
  const { snapshot } = yield* publishedComposition(contracts, {
    communications: `http://127.0.0.1:${yield* portOf(communicationsRelay)}/`,
    privacy: `http://127.0.0.1:${yield* portOf(privacyRelay)}/`,
  });
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'implementation-1096-registered-workload-gateway',
  });
  const adminConnectionString = Redacted.make(isolated.connections.admin.connectionString);
  const admin = yield* PgClient.make({ url: adminConnectionString });
  const shell = yield* makeApiKeyGatewayNativeFixture({
    additionalRelaySources: [{ sourceAppId: privacyApp }],
    ownedDatabase: isolated,
    productionGate: true,
    relaySource: { sourceAppId: communicationsApp },
    snapshotJson: yield* encodeProductComposition(snapshot),
  });
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const tenantSlug = `owner-outcome-${tenantId}`;
  yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale)
    values(${tenantId},'INTERNAL owner outcome fixture',${tenantSlug},'active','en')`;
  yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
    values(${legalEntityId},${tenantId},'INTERNAL Privacy governance','CZ','INTERNAL_ONLY','active')`;
  const bind = (principalId: string, subjectType: 'api_key' | 'user', subjectId: string) =>
    admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
      values(${randomUUID()},${tenantId},${principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth',${subjectType},${subjectId},'active')`;
  const seedPrincipal = Effect.fn('CommunicationsPrivacyOutcomeNative.principal')(function* seed(
    kind: 'human' | 'integration' | 'service' | 'system',
    providerUserId?: string,
  ) {
    const principalId = randomUUID();
    const systemWorkloadKey = kind === 'system' ? 'internal-fixture.owner-outcome-job' : null;
    yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key)
      values(${principalId},${tenantId},${kind},'active','INTERNAL owner outcome fixture',${systemWorkloadKey})`;
    if (providerUserId !== undefined) {
      yield* bind(principalId, 'user', providerUserId);
    }
    return { principalId, tenantId };
  });
  const human = yield* seedPrincipal('human', shell.providerUserId);
  yield* seedPrincipal('system');
  for (const module of snapshot.composition.modules) {
    yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenantId},${module.moduleId},'active')`;
  }
  const spiceDb = yield* loadSpiceDbConfig({ envPath: '/dev/null' });
  // The dispatching human holds exactly the two Privacy capabilities, in the governance company only.
  yield* grantTestTenantRoleAccess({
    adminConnectionString,
    assignmentScope: 'companies',
    holders: [{ capabilityKeys: [DISPATCH, RECORD_OUTCOME], principalId: human.principalId }],
    legalEntityIds: [legalEntityId],
    spiceDb,
    tenantId,
  });
  const roles = yield* makeTestTenantRoleAccess({
    adminConnectionString,
    legalEntityIds: [legalEntityId],
    principalId: human.principalId,
    spiceDb,
    tenantId,
  });
  // Communications decides both of these Tenant-wide; each starts ungranted so the refusal is observable.
  const receiptRole = yield* roles.capabilityRole([RECEIPT_READ]);
  const evidenceRole = yield* roles.capabilityRole([EVIDENCE_RECORD]);
  const templateReadRole = yield* roles.capabilityRole([TEMPLATE_READ]);
  const languagePolicyRole = yield* roles.capabilityRole([LANGUAGE_POLICY_SET]);

  if (shell.relaySourceProviderUserId === undefined) {
    return yield* new OwnerOutcomeNativeFailure({ reason: 'The Communications module issuer was not provisioned' });
  }
  // The Shell fixture issues module keys only after one source integration key of this Tenant is bound.
  const integration = yield* seedPrincipal('integration');
  const sourceKey = yield* shell.issueFixtureProviderKey({ ...integration, issuerPrincipalId: human.principalId });
  yield* bind(integration.principalId, 'api_key', sourceKey.providerKeyId);
  yield* sourceKey.acknowledgeBinding;
  const keys = new Map<string, string>();
  const communicationsIssuer = yield* seedPrincipal('human', shell.relaySourceProviderUserId);
  const communicationsPrincipal = yield* seedPrincipal('service');
  const communicationsKey = yield* shell.issueFixtureRelaySourceProviderKey({
    ...communicationsPrincipal,
    issuerPrincipalId: communicationsIssuer.principalId,
  });
  yield* bind(communicationsPrincipal.principalId, 'api_key', communicationsKey.providerKeyId);
  yield* communicationsKey.acknowledgeBinding;
  keys.set(communicationsApp, Redacted.value(communicationsKey.secret));
  for (const provider of shell.additionalRelaySourceProviderUsers) {
    const issuer = yield* seedPrincipal('human', provider.providerUserId);
    const principal = yield* seedPrincipal('service');
    const key = yield* shell.issueFixtureModuleProviderKey({
      ...principal,
      issuerPrincipalId: issuer.principalId,
      sourceAppId: provider.sourceAppId,
    });
    yield* bind(principal.principalId, 'api_key', key.providerKeyId);
    yield* key.acknowledgeBinding;
    keys.set(provider.sourceAppId, Redacted.value(key.secret));
  }

  const environment = {
    APP_ENV_PATH: '/dev/null',
    DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
    DATABASE_URL: isolated.connections.runtime.connectionString,
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
    ONTOS_C14_TRACE_PROBLEMS: 'true',
    ONTOS_GATEWAY_ISSUER: shell.issuer,
    ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
    ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
  };
  const diagnostics: Effect.Effect<string>[] = [];
  for (const appId of [communicationsApp, privacyApp] as const) {
    const contract = contracts.find(({ deployment }) => deployment.appId === appId);
    const moduleKey = keys.get(appId);
    if (contract === undefined || moduleKey === undefined) {
      return yield* new OwnerOutcomeNativeFailure({ reason: `The ${appId} deployment or credential is missing` });
    }
    const owner = yield* startProductOwner({
      artifacts: yield* buildProductOwner(contract),
      contract,
      environment: { ...environment, ONTOS_GATEWAY_MODULE_API_KEY: moduleKey },
      port: yield* portOf(appId),
      prefix: `/${appId}-api`,
    });
    diagnostics.push(owner.diagnostic);
    if (appId === communicationsApp) {
      const worker = yield* startProductWorker(yield* buildProductWorker(contract), {
        ...environment,
        ONTOS_C14_WORKER_CLAIM_OWNER: `INTERNAL_OWNER_OUTCOME_${randomUUID()}`,
        ONTOS_GATEWAY_MODULE_API_KEY: moduleKey,
      });
      diagnostics.push(worker.diagnostic);
    }
  }

  // Real Communications content in this Tenant: the owner's own intake and pre-handoff step, over the isolated database.
  const world = yield* intakeWorld(yield* makeRuntimeDatabase(isolated.connections), {
    recipients: Object.values(recipients),
    tenantId,
  });
  const handoffOf = Effect.fn('CommunicationsPrivacyOutcomeNative.handoff')(function* handoffOf(
    label: keyof typeof recipients,
  ) {
    const recipient = recipients[label];
    const { intentId, requestId } = yield* decideOne(world, recipient, `FICTIONAL-occurrence-${label}`);
    yield* step(world, handoffDouble(), intentId);
    return yield* Schema.decodeUnknownEffect(PrivacyMeasureHandoffSchema)({
      contentScopeRefs: ['communications.core.history'],
      controllerObligationRef: null,
      dispositionDecision: 'RESTRICT',
      expectedEvidenceRefs: [],
      idempotencyKey: `FICTIONAL-idempotency-${label}`,
      kind: 'RESTRICT',
      measureId: `FICTIONAL-measure-${label}`,
      ownerScope: {
        controllerRef: 'FICTIONAL-controller',
        requestedScopePartRefs: [...scopePartRefs],
        requestedScopeRef: 'FICTIONAL-requested-scope',
        trustedLookups: [
          {
            _tag: 'SUBJECT_REFERENCE',
            lookupRef: `FICTIONAL-lookup-${recipient}`,
            moduleId: 'fixture.party',
            resourceId: recipient,
            resourceType: 'fixture.recipient',
          },
        ],
      },
      owningCapability: 'communications.core',
      preconditionRefs: [],
      requestedAt: '2026-11-19T10:00:00.000Z',
      requestedResult: 'restrict message metadata',
      resourceRefs: [`communications.core.request:${requestId}`, `communications.core.intent:${intentId}`],
      right: 'ERASURE',
      sourceDecisionRef: `FICTIONAL-decision-${label}`,
      sourceDecisionRevision: 1,
      subjectRef: `FICTIONAL-subject-${recipient}`,
      taskId: `FICTIONAL-task-${label}`,
      tenantId,
    });
  });
  /** The signed-in person's own browser request to the Shell's session endpoint. */
  const signedInGateway = Effect.fn('CommunicationsPrivacyOutcomeNative.sessionGateway')(function* sessionGateway(
    request: Omit<SessionGatewayContextRequest, 'compositionRevision'>,
  ) {
    const session = yield* shell.fixtureHumanSession();
    return yield* issueGatewayContext(
      { ...request, compositionRevision: snapshot.composition.revision },
      { baseUrl: `${shell.baseUrl}/shell-super-app-api`, cookie: Redacted.value(session.cookie) },
    );
  });
  /** The Shell's company-free assertion of the person, with what it says about them. */
  const tenantAssertion = Effect.gen(function* companyFreeAssertion() {
    const issued = yield* signedInGateway({ audience: communicationsApp, tenantActionKey: EVIDENCE_ACTION });
    const claims = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(
        Schema.Struct({
          principal: Schema.Struct({
            legalEntityId: Schema.optionalKey(Schema.Unknown),
            tenantActionKey: Schema.optionalKey(Schema.String.pipe(Schema.brand('TenantActionKey'))),
            tenantContextOnly: Schema.optionalKey(Schema.Boolean),
          }),
        }),
      ),
    )(Buffer.from(issued.token.split('.')[1] ?? '', 'base64url').toString());
    return { principal: claims.principal, token: issued.token };
  });
  /** A second company of the person, so a new look at the session finds several and none selected. */
  const addSecondCompany = Effect.gen(function* secondCompany() {
    const second = randomUUID();
    yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
      values(${second},${tenantId},'INTERNAL second company','CZ','INTERNAL_SECOND','active')`;
    yield* grantTestTenantRoleAccess({
      adminConnectionString,
      assignmentScope: 'companies',
      holders: [{ capabilityKeys: [DISPATCH], principalId: human.principalId }],
      legalEntityIds: [second],
      spiceDb,
      tenantId,
    });
  });
  const optionsFor = (origin: string, prefix: string, idempotencyKey: string) => ({
    baseUrl: new URL(prefix, origin),
    compositionRevision: snapshot.composition.revision,
    idempotencyKey,
  });
  const dispatch = Effect.fn('CommunicationsPrivacyOutcomeNative.dispatch')(function* dispatch(
    handoff: typeof PrivacyMeasureHandoffSchema.Type,
    idempotencyKey: string,
  ) {
    const gateway = yield* shell.issueFixtureSetupGateway({ audience: privacyApp, legalEntityId });
    return yield* executeDispatchPrivacyMeasureWithAuthorization(
      { handoff },
      `Bearer ${gateway.token}`,
      `INTERNAL_OWNER_OUTCOME:${handoff.measureId}`,
      optionsFor(privacyOrigin, '/privacy-api', idempotencyKey),
    );
  });
  const outcomes = (measureId: string) =>
    admin`select attempt, outcome_record->>'reason' as reason, status from privacy.owner_execution_outcomes
      where tenant_id=${tenantId} and measure_id=${measureId} order by attempt`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(outcomeRows)),
    );
  const deliveries = (workerKey: string, measureId: string) =>
    admin`select count(*) filter(where a.error_message is not null)::integer as failures,
      count(distinct d.outbox_delivery_id) filter(where d.status='done')::integer as succeeded,
      count(distinct d.outbox_delivery_id) filter(where d.status<>'done')::integer as unfinished
      from core.outbox_deliveries d join core.outbox_messages m on m.outbox_message_id=d.outbox_message_id
      left join core.outbox_attempts a on a.outbox_delivery_id=d.outbox_delivery_id
      where m.tenant_id=${tenantId} and d.worker_key=${workerKey}
        and coalesce(m.payload_json->'handoff'->>'measureId', m.payload_json->>'measureId')=${measureId}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(deliveryRows)),
      Effect.map(([row]) => row),
    );
  /** One human confirmation over the Communications HTTP API, against the handoff the owner itself recorded. */
  const confirm = Effect.fn('CommunicationsPrivacyOutcomeNative.confirm')(function* confirm(
    handoff: typeof PrivacyMeasureHandoffSchema.Type,
    evidenceRef: string,
    idempotencyKey: string,
  ) {
    const [recorded] =
      yield* admin`select handoff_fingerprint as fingerprint from communications.privacy_measure_handoffs
      where tenant_id=${tenantId} and idempotency_key=${handoff.idempotencyKey}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(handoffRows)),
      );
    const issued = yield* tenantAssertion;
    const result = yield* executeRecordOwnerExecutionEvidenceWithAuthorization(
      {
        evidenceRef,
        handoffFingerprint: recorded.fingerprint,
        idempotencyKey: handoff.idempotencyKey,
        phase: 'COMPLETED',
        results: handoff.resourceRefs.map((contentRef) => ({ contentRef, result: 'RESTRICTED' as const })),
      },
      `Bearer ${issued.token}`,
      `INTERNAL_OWNER_OUTCOME:${evidenceRef}`,
      optionsFor(communicationsOrigin, COMMUNICATIONS_API, idempotencyKey),
    );
    // Anything but a stored answer, such as an approval proposal, is a failure of this run.
    return 'outcome' in result ? result.outcome : yield* new OwnerOutcomeNativeFailure({ reason: 'Not recorded' });
  });
  const diagnose = Effect.gen(function* diagnose() {
    const attempts =
      yield* admin`select d.worker_key, d.status, d.attempts_count, (select a.error_message from core.outbox_attempts a
        where a.outbox_delivery_id=d.outbox_delivery_id order by a.started_at desc limit 1) as last_error
        from core.outbox_deliveries d join core.outbox_messages m on m.outbox_message_id=d.outbox_message_id
        where m.tenant_id=${tenantId} order by d.created_at limit 20`;
    const invocations =
      yield* admin`select action_key, status from core.action_invocations where tenant_id=${tenantId} order by started_at desc limit 20`;
    yield* Effect.logError({
      attempts,
      invocations,
      owners: yield* Effect.all(diagnostics, { concurrency: 1 }),
      shell: yield* shell.gatewayDiagnostics(),
    });
  });
  const readTemplates = (token: string) =>
    executeTemplateRevisionListWithAuthorization(
      {},
      `Bearer ${token}`,
      'INTERNAL_OWNER_OUTCOME:templates',
      optionsFor(communicationsOrigin, COMMUNICATIONS_API, 'INTERNAL-templates'),
    );
  const setLanguagePolicy = (token: string) =>
    executeSetLanguagePolicyWithAuthorization(
      { mode: 'A' },
      `Bearer ${token}`,
      'INTERNAL_OWNER_OUTCOME:language-policy',
      optionsFor(communicationsOrigin, COMMUNICATIONS_API, 'INTERNAL-language-policy'),
    );
  return {
    addSecondCompany,
    confirm,
    deliveries,
    diagnose,
    dispatch,
    evidenceRole,
    handoffOf,
    languagePolicyRole,
    legalEntityId,
    outcomes,
    readTemplates,
    receiptRelay,
    receiptRole,
    reportRelay,
    setLanguagePolicy,
    signedInGateway,
    templateReadRole,
    tenantAssertion,
  };
});

const received = { attempt: 1, reason: Option.some('HOLD_APPLICABILITY_NOT_ASSESSED'), status: 'RECEIVED' };
const unverifiable = {
  attempt: 2,
  reason: Option.some('OWNER_RESTRICTION_ENFORCEMENT_NOT_VERIFIABLE'),
  status: 'INDETERMINATE',
};

it.live(
  'INTERNAL a real Privacy owner records the outcome a real Communications owner reports, under current authority and through outages',
  () =>
    Effect.scoped(
      Effect.gen(function* realOwnerOutcome() {
        const fixture = yield* makeFixture();
        yield* Effect.addFinalizer((exit) =>
          Exit.isFailure(exit)
            ? fixture.diagnose.pipe(Effect.catchCause(() => Effect.logError('diagnostic unavailable')))
            : Effect.void,
        );
        const failedOnce = (workerKey: string, measureId: string) =>
          observeUntil(
            `No refused delivery of ${workerKey}`,
            fixture.deliveries(workerKey, measureId),
            ({ failures }) => failures > 0,
          );
        const settled = (workerKey: string, measureId: string, count: number) =>
          observeUntil(
            `Delivery of ${workerKey} did not settle`,
            fixture.deliveries(workerKey, measureId),
            ({ succeeded, unfinished }) => succeeded === count && unfinished === 0,
          );

        // DENIED, then granted: Privacy may not read the owner's receipt without the human's current Tenant-wide grant.
        const first = yield* fixture.handoffOf('first');
        yield* fixture.dispatch(first, 'INTERNAL-dispatch-first');
        yield* failedOnce(RECEIVE_WORKER, first.measureId);
        expect(yield* fixture.outcomes(first.measureId)).toEqual([]);
        yield* fixture.receiptRole.grant();
        yield* settled(RECEIVE_WORKER, first.measureId, 1);
        expect(yield* fixture.outcomes(first.measureId)).toEqual([received]);

        // WITHOUT THE CAPABILITY: the Shell asserts the person, and the owner still refuses the confirmation.
        expect(
          yield* Effect.flip(fixture.confirm(first, FIRST_EVIDENCE, 'INTERNAL-evidence-1-ungranted')),
        ).toMatchObject({ status: 403 });
        yield* fixture.evidenceRole.grant();

        // ONLY COMPANY-FREE: the person holds the Read, and the marked assertion still does not run it.
        yield* fixture.templateReadRole.grant();
        const assertion = yield* fixture.tenantAssertion;
        expect(assertion.principal).toEqual({ tenantActionKey: EVIDENCE_ACTION, tenantContextOnly: true });
        expect(yield* Effect.flip(fixture.readTemplates(assertion.token))).toMatchObject({ status: 403 });

        // ONLY THE NAMED ACTION: another company-free Action the person holds is refused under the same assertion
        // (with the key removed from the Shell or ignored by Core, this Action is served and the test fails).
        yield* fixture.languagePolicyRole.grant();
        // A fresh assertion: the receiver redeems each one once, and a replay answers 401 before the check.
        const replacement = yield* fixture.tenantAssertion;
        expect(yield* Effect.flip(fixture.setLanguagePolicy(replacement.token))).toMatchObject({ status: 403 });

        // COMPANY-FREE ONLY: the Shell asserts no company for any Action that does not refuse one, or with one named.
        const refusedRequests = [
          { audience: communicationsApp, tenantActionKey: 'communications.core.submit-communication-request' },
          { audience: privacyApp, tenantActionKey: 'privacy.core.record-owner-execution-outcome' },
          { audience: privacyApp, tenantActionKey: EVIDENCE_ACTION },
          { audience: communicationsApp, legalEntityId: fixture.legalEntityId, tenantActionKey: EVIDENCE_ACTION },
        ];
        for (const request of refusedRequests) {
          expect(yield* Effect.flip(fixture.signedInGateway(request))).toMatchObject({ status: 403 });
        }
        // REVOKED: a later confirmation is stored by the owner, but Privacy records nothing until the grant is current.
        yield* fixture.receiptRole.revoke();
        expect(yield* fixture.confirm(first, FIRST_EVIDENCE, 'INTERNAL-evidence-1')).toBe('RECORDED');
        yield* failedOnce(CONTINUATION_WORKER, first.measureId);
        expect(yield* fixture.outcomes(first.measureId)).toEqual([received]);
        yield* fixture.receiptRole.grant();
        yield* settled(CONTINUATION_WORKER, first.measureId, 1);
        expect(yield* fixture.outcomes(first.measureId)).toEqual([received, unverifiable]);

        // DUPLICATE: the same confirmation and the same dispatch again add no outcome and no delivery.
        expect(yield* fixture.confirm(first, FIRST_EVIDENCE, 'INTERNAL-evidence-1-again')).toBe('EXISTS');
        yield* fixture.dispatch(first, 'INTERNAL-dispatch-first');
        expect(yield* fixture.outcomes(first.measureId)).toEqual([received, unverifiable]);
        expect(yield* fixture.deliveries(RECEIVE_WORKER, first.measureId)).toMatchObject({ succeeded: 1 });
        expect(yield* fixture.deliveries(CONTINUATION_WORKER, first.measureId)).toMatchObject({ succeeded: 1 });

        // LOST RESPONSE: Privacy commits the report but the owner never hears of it, and the redelivery commits nothing more.
        yield* fixture.reportRelay.lose(true);
        const second = yield* fixture.handoffOf('second');
        yield* fixture.dispatch(second, 'INTERNAL-dispatch-second');
        yield* failedOnce(RECEIVE_WORKER, second.measureId);
        expect(yield* fixture.outcomes(second.measureId)).toEqual([received]);
        yield* fixture.reportRelay.lose(false);
        yield* settled(RECEIVE_WORKER, second.measureId, 1);
        expect(yield* fixture.outcomes(second.measureId)).toEqual([received]);
        expect((yield* fixture.reportRelay.reports).some(({ lost, status }) => lost && status === 200)).toBe(true);

        // CONCURRENT: two submissions of one confirmation store it once and report one next attempt.
        const submissions = yield* Effect.all(
          ['a', 'b'].map((submission) =>
            fixture.confirm(second, 'FICTIONAL-evidence-2', `INTERNAL-evidence-2-${submission}`),
          ),
          { concurrency: 2 },
        );
        expect(submissions.toSorted()).toEqual(['EXISTS', 'RECORDED']);
        yield* settled(CONTINUATION_WORKER, second.measureId, 1);
        expect(yield* fixture.outcomes(second.measureId)).toEqual([received, unverifiable]);

        // OUTAGE: while the owner receipt cannot be read Privacy records nothing; the redelivery records it once.
        yield* fixture.receiptRelay.lose(true);
        const third = yield* fixture.handoffOf('third');
        yield* fixture.dispatch(third, 'INTERNAL-dispatch-third');
        yield* failedOnce(RECEIVE_WORKER, third.measureId);
        expect(yield* fixture.outcomes(third.measureId)).toEqual([]);
        yield* fixture.receiptRelay.lose(false);
        yield* settled(RECEIVE_WORKER, third.measureId, 1);
        expect(yield* fixture.outcomes(third.measureId)).toEqual([received]);

        // SEVERAL COMPANIES, NONE SELECTED: no company assertion exists, and the confirmation is still recorded.
        yield* fixture.addSecondCompany;
        expect(yield* Effect.flip(fixture.signedInGateway({ audience: communicationsApp }))).toMatchObject({
          status: 401,
        });
        expect(yield* fixture.confirm(third, 'FICTIONAL-evidence-3', 'INTERNAL-evidence-3')).toBe('RECORDED');
        yield* settled(CONTINUATION_WORKER, third.measureId, 1);
        expect(yield* fixture.outcomes(third.measureId)).toEqual([received, unverifiable]);
      }),
    ).pipe(Effect.provide(services)),
  600_000,
);
