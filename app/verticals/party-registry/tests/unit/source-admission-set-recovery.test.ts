import { loadCheckedActiveApplicationComposition, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OntosRegisteredWorkloadCallInput } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { makeOwnerApplicationCompositionFixture } from '@app/core-runtime/testing/module-contract';
import { SourceProcessingEligibilitySetRequestSchema } from '@app/privacy-contracts/source-processing-eligibility-set';
import { privacyOwnerDescriptors } from '@app/privacy/testing/owner-descriptors';
import { GatewayDelegatedContextRequestSchema, GatewayRegisteredAssertionSubjectSchema } from '@app/shared-contracts';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { ConfigProvider, Effect, Layer, Predicate, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { withModuleOperationExecution } from '../../../../packages/core-runtime/src/modules/module-operation-execution.ts';
import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';
import { sourceAdmissionSetRead } from '../../src/api/source-admission-set.read.ts';
import { partyRegistryRegisteredWorkloadCalls } from '../../src/registered-workload-calls.ts';
import {
  checkPartyClientSourcePrivacySet,
  withPartyClientSourcePrivacyRequirement,
} from '../../src/services/party-client-source-privacy.service.ts';
import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const at = '2026-11-23T12:00:00.000Z';
// The one tenant and company whose source-sync decisions Privacy's contract can carry.
const tenantId = 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9';
const legalEntityId = 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7';
const id = (index: number) => `ab200000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const admissionSet = 'party.registry.api.source-admission-set';
const setRequirement = 'party.registry.requirement.api.source-admission-set-source-privacy-set';
const composition = makeOwnerApplicationCompositionFixture({
  additionalOwners: [{ appId: 'privacy', descriptors: privacyOwnerDescriptors }],
  appId: 'party-registry',
  ownerRegistration: partyRegistryBackendRegistration,
});
/** The registered call that asked Party for the admission set: a job's live call, or its recovery. */
const liveWorkload = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
  admissionInvocationId: id(1),
  bindingIncarnation: id(2),
  declarationKey: 'party.registry.source-admission-set.read',
  entrypointKey: admissionSet,
  jobKey: 'integration.symmy.execute-symmy-job',
  legalEntityId,
  legalEntityScope: 'required',
  originalOwnerBindingIncarnation: id(3),
  originalPrincipalId: id(4),
  originalWorkloadBindingIncarnation: id(5),
  originalWorkloadKey: 'integration.symmy-admit',
  runReference: id(7),
  schemaVersion: '1',
  sourceAppId: 'commerce-customer-context',
  sourceBuildMarker: 'fixture-build',
  sourceMode: 'worker',
  workloadKey: 'party.registry.source-read',
});
const recoveryWorkload = Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
  ...liveWorkload,
  recovery: {
    originalActionInvocationId: id(6),
    originalActionKey: 'commerce.customer-context.apply-customer-group-membership-source',
    originalAuthContextRef: 'job:symmy:run:original',
    originalIdempotencyKey: 'original-effect',
    originalPrincipalId: id(4),
    originalRequestHash: 'a'.repeat(64),
    requestHash: 'b'.repeat(64),
  },
});

/** Privacy behind the gateway, which signs a call only under the one rule `rules` holds for the source's own mode. */
const privacyBehind = (rules: readonly OntosRegisteredWorkloadCallInput[]) => {
  const seen: { readonly recordIds: readonly string[]; readonly requestHash: string | undefined }[] = [];
  let requestHash: string | undefined;
  const issue = (body: Schema.Json) => {
    const asked = Schema.decodeUnknownSync(GatewayDelegatedContextRequestSchema)(body);
    const subject = Schema.decodeUnknownSync(Schema.toType(GatewayRegisteredAssertionSubjectSchema))(asked.subject);
    expect(subject.operationRequirementKey).toBe(setRequirement);
    requestHash = subject.recoveryRequestHash;
    const matching = rules.filter(
      (rule) =>
        rule.audience === asked.audience &&
        rule.declarationKey === subject.declarationKey &&
        rule.sourceWorkloadKey === 'party.registry.source-read' &&
        (rule.allowRecoverySource === true) === (requestHash !== undefined),
    );
    return matching.length === 1
      ? Response.json({
          apiBaseUrl: '/privacy-api',
          compositionRevision: asked.compositionRevision,
          expiresAt: 2_000_000_000,
          token: 'unit-only-owner-assertion',
        })
      : new Response(null, { status: 403 });
  };
  const decide = (body: Schema.Json) => {
    const { requests } = Schema.decodeUnknownSync(SourceProcessingEligibilitySetRequestSchema)(body);
    // A recovery authorizes the exact Read it names, so the hash the gateway signed is that of this body.
    expect(requestHash ?? computeCanonicalValueHash(body)).toBe(computeCanonicalValueHash(body));
    seen.push({ recordIds: requests.map(({ source }) => source?.recordId ?? ''), requestHash });
    return Response.json({
      decisions: requests.map((request) =>
        request.source?.recordId === 'refused'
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
            },
      ),
    });
  };
  const fetch: typeof globalThis.fetch = (input, init) => {
    const sent = new Request(input, init);
    return sent
      .json()
      .then(Schema.decodeUnknownSync(Schema.Json))
      .then((body) => (new URL(sent.url).pathname.endsWith('/gateway-context') ? issue(body) : decide(body)));
  };
  return { fetch, seen };
};
const layers = Layer.mergeAll(
  nodeCryptoLayer,
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: 'true',
      ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.invalid/shell-super-app-api',
    }),
  ),
  Layer.effectDiscard(holdTestModuleCredentials({ 'party-registry': 'unit-only-module-credential' })),
  TestClock.layer(),
);
const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authContextRef: 'job:symmy:run:admission-set',
  authMethod: 'system',
  principalId: id(8),
  tenantId,
});
/** The Privacy phase of one admission set, exactly as the governed Read of the set runs it. */
const check = Effect.fn('SourceAdmissionSetRecoveryTest.check')(function* check(
  recovering: boolean,
  fetch: typeof globalThis.fetch,
) {
  yield* TestClock.setTime(Date.parse(at));
  const { applicationComposition } = yield* composition;
  const { catalog, snapshot } = yield* loadCheckedActiveApplicationComposition(applicationComposition);
  const { revision } = snapshot.composition;
  const scope = trustVerifiedGatewayPrincipalContext(
    { ...principal, correlationId: 'admission-set', legalEntityId },
    revision,
    { assertion: Redacted.make('unit-only-source-assertion'), audience: 'party-registry' },
    undefined,
    recovering ? recoveryWorkload : liveWorkload,
  );
  return yield* withModuleOperationExecution(
    {
      loadCatalog: Effect.succeed(catalog),
      ownerRegistration: partyRegistryBackendRegistration,
      phase: 'execution',
      registration: sourceAdmissionSetRead,
      revision,
      scope,
    },
    checkPartyClientSourcePrivacySet(
      scope,
      ['current', 'refused', 'other'].map((recordId) => ({
        assertion: {
          occurrenceId: `occurrence-${recordId}`,
          recordId,
          source: { issuer: 'erp', namespace: 'customers', recordType: 'CUSTOMER', routeRef: 'source-route' },
        },
        intent: { operation: 'EVIDENCE_READ' as const },
      })),
    ).pipe(withPartyClientSourcePrivacyRequirement(admissionSet)),
  ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
});

it.layer(layers)('the Privacy call of a source admission set', (suite) => {
  suite.effect('is made once for a live call and once for a recovery, each under its own registered call', () =>
    Effect.gen(function* recovery() {
      for (const recovering of [false, true]) {
        const privacy = privacyBehind(partyRegistryRegisteredWorkloadCalls);
        const [current, refused, other] = yield* check(recovering, privacy.fetch);
        expect(Predicate.isTagged(current, 'SOURCE_SYNC_PROCESSING_ALLOWED')).toBe(true);
        expect(refused).toBe('DENIED');
        expect(other).toMatchObject({ evidence: { source: { recordId: 'other' } } });
        expect(privacy.seen.map(({ recordIds }) => recordIds)).toEqual([['current', 'refused', 'other']]);
        expect(privacy.seen[0]?.requestHash !== undefined).toBe(recovering);
      }
      // The live call never serves a recovery: without a recovery call of its own the whole set is unavailable.
      const live = privacyBehind(
        partyRegistryRegisteredWorkloadCalls.filter((rule) => !('allowRecoverySource' in rule)),
      );
      expect(yield* check(true, live.fetch).pipe(Effect.flip)).toMatchObject({ code: 'party_persistence_unavailable' });
      expect(live.seen).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );
});
